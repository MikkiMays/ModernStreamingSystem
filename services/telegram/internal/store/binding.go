package store

// Привязка существующей встречи Cord к месту (шаг 4б): коды привязки, привязка по коду, отвязка, снятие привязок
// ушедших мест, сверка флагов ядра и выбор беседы из лички. Кодов в базе нет — только их хэши (HMAC ключом
// `keys.BindCode`, их считает вызывающий): база в чужих руках не даёт привязать чужую встречу. Тексты ошибок — без
// встреч, мест, людей, кодов и хэшей: ошибки уходят в журнал.

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	// CodeKeep — столько строка кода живёт после выдачи (сам код — 10 минут): до чистки неверный ввод отличается от
	// устаревшего (TG_CODE_INVALID и TG_CODE_EXPIRED).
	CodeKeep = 24 * time.Hour
	// ChoiceKeep — столько живёт выбор беседы из лички: потом Chosen его не пишет, Choice не видит, а чистка стирает.
	ChoiceKeep = time.Hour
	// codeHashSize — длина хэша кода в байтах (HMAC-SHA256; ограничение таблицы bind_codes).
	codeHashSize = 32
)

var (
	// ErrCodeSpent — код не привязывает: использован, отменён или истёк. Ничего не записано.
	ErrCodeSpent = errors.New("код привязки: использован, отменён или истёк")
	// ErrCodeClash — хэш нового кода совпал с хэшем живого кода: выдать другой код. Ничего не записано, прежний код
	// встречи жив.
	ErrCodeClash = errors.New("код привязки: хэш совпал с живым кодом")
)

// BindCode — код привязки в учёте: номер, встреча, её название при выдаче (оно же прежнее название привязки), срок.
type BindCode struct {
	ID            int64
	RoomID, Title string
	ExpiresAt     time.Time
}

// codeColumns — столбцы кода в порядке scanCode.
const codeColumns = "id, room_id, title, expires_at"

// scanCode читает код из строки с codeColumns и, если есть, ещё столбцами extra.
func scanCode(row pgx.Row, extra ...any) (BindCode, error) {
	var c BindCode
	err := row.Scan(append([]any{&c.ID, &c.RoomID, &c.Title, &c.ExpiresAt}, extra...)...)
	return c, err
}

// liveCode — условие «код жив»: не использован, не отменён (так держат его хэш уникальные индексы) и не истёк.
const liveCode = "used_at IS NULL AND canceled_at IS NULL AND expires_at > now()"

// codeLockSQL — замок выдачи кодов встречи $1 до конца транзакции: выдачи и отмены одной встречи идут по очереди.
// Пространство — своё (два ключа int4), с замком миграций (один ключ bigint) не пересекается.
const codeLockSQL = "SELECT pg_advisory_xact_lock(hashtext('cord-telegram-bind-code'), hashtext($1))"

// readCommitted — уровень транзакций выдачи и отмены кода: под замком встречи каждая команда — со свежим снимком.
var readCommitted = pgx.TxOptions{IsoLevel: pgx.ReadCommitted}

// cancelCodeSQL — отмена живого кода встречи $1 (и истёкшего, ещё не отменённого: он держит свой хэш до чистки).
const cancelCodeSQL = `
	UPDATE bind_codes SET canceled_at = now() WHERE room_id = $1 AND used_at IS NULL AND canceled_at IS NULL`

// checkCodeHash — годится ли хэш кода базе: то же держит CHECK таблицы, но отказ здесь — с понятным текстом.
func checkCodeHash(hash []byte) error {
	if len(hash) != codeHashSize {
		return fmt.Errorf("код привязки: хэш %d байт — ждали %d", len(hash), codeHashSize)
	}
	return nil
}

// IssueCode выдаёт встрече roomID код с хэшами longHash и shortHash, живущий ttl (часы базы; не дольше CodeKeep —
// иначе чистка стёрла бы живой код), и возвращает его; title — название встречи в ядре сейчас. Одной транзакцией
// живой код встречи отменяется, новый заводится: у встречи не бывает двух живых кодов. Две выдачи одной встрече разом
// идут по очереди (замок встречи), живым остаётся код последней. Хэш совпал с хэшем живого кода другой встречи —
// ErrCodeClash, и ничего не меняется: прежний код встречи жив, вызывающий выдаёт другой код. С прежним кодом своей
// встречи хэш не сталкивается: отмена в той же транзакции освобождает его хэш раньше вставки.
//
// Уровень транзакции — READ COMMITTED явно (как и у CancelCode): под замком встречи каждая команда должна видеть,
// что записал сосед, ждавший замка раньше. При REPEATABLE READ по умолчанию у базы снимок брался бы до замка — отмена
// не видела бы код соседа, и вставка падала бы на уникальности живого кода встречи.
//
// Привязана ли встреча, IssueCode не проверяет (это делает вызывающий): код привязанной встречи не привяжет её второй
// раз — BindByCode ответит ErrRoomBound.
func (s *Store) IssueCode(ctx context.Context, roomID, title string, longHash, shortHash []byte,
	ttl time.Duration) (BindCode, error) {
	switch {
	case roomID == "":
		return BindCode{}, errors.New("код привязки: без встречи")
	case title == "":
		return BindCode{}, errors.New("код привязки: без названия встречи")
	case ttl < time.Microsecond:
		return BindCode{}, errors.New("код привязки: без срока")
	case ttl > CodeKeep:
		return BindCode{}, errors.New("код привязки: срок дольше хранения строки")
	}
	for _, hash := range [][]byte{longHash, shortHash} {
		if err := checkCodeHash(hash); err != nil {
			return BindCode{}, err
		}
	}
	var code BindCode
	err := pgx.BeginTxFunc(ctx, s.pool, readCommitted, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, codeLockSQL, roomID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, cancelCodeSQL, roomID); err != nil {
			return err
		}
		var err error
		code, err = scanCode(tx.QueryRow(ctx, `
			INSERT INTO bind_codes (room_id, long_hash, short_hash, title, expires_at)
			VALUES ($1, $2, $3, $4, now() + $5::bigint * interval '1 microsecond')
			RETURNING `+codeColumns, roomID, longHash, shortHash, title, ttl.Microseconds()))
		return err
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" &&
		(pg.ConstraintName == "bind_codes_live_long" || pg.ConstraintName == "bind_codes_live_short") {
		return BindCode{}, ErrCodeClash
	}
	if err != nil {
		return BindCode{}, fmt.Errorf("код привязки: %w", err)
	}
	return code, nil
}

// LiveCode — живой код встречи roomID (не использован, не отменён, не истёк); false — такого нет.
func (s *Store) LiveCode(ctx context.Context, roomID string) (BindCode, bool, error) {
	code, err := scanCode(s.pool.QueryRow(ctx,
		"SELECT "+codeColumns+" FROM bind_codes WHERE room_id = $1 AND "+liveCode, roomID))
	if errors.Is(err, pgx.ErrNoRows) {
		return BindCode{}, false, nil
	}
	if err != nil {
		return BindCode{}, false, fmt.Errorf("код привязки: %w", err)
	}
	return code, true, nil
}

// CancelCode отменяет живой код встречи roomID («Отмена» в панели Cord); кода нет — ничего. Под замком выдачи и при
// READ COMMITTED (как у IssueCode): отмена после выдачи гасит и только что выданный код.
func (s *Store) CancelCode(ctx context.Context, roomID string) error {
	err := pgx.BeginTxFunc(ctx, s.pool, readCommitted, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, codeLockSQL, roomID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, cancelCodeSQL, roomID)
		return err
	})
	if err != nil {
		return fmt.Errorf("отмена кода привязки: %w", err)
	}
	return nil
}

// BurnCode гасит (отменяет) код с хэшем hash — длинного (long) или короткого, — только если он жив, и говорит, погасил
// ли: так роутер гасит код из команды `/start@бот <код>` в беседе, которая встречу не привязала (команду видят
// участники беседы). Гасится именно этот код, а не живой код его встречи, как у CancelCode: им мог стать уже другой
// («Обновить код» в Cord после команды) — его гашение не трогает. Живой код с одним хэшем один (уникальные индексы
// живых), так что гасится не больше одной строки; истёкший, использованный и отменённый — false, ничего не меняется.
// Привязка этим кодом разом (BindByCode) и гашение берут одну строку: решает первый, второй видит её итог —
// использованный код не гасится, погашенный не привязывает. Уровень — READ COMMITTED явно (как у CancelCode): при
// умолчании базы REPEATABLE READ гашение, ждавшее привязку, падало бы с 40001, а не видело её итог.
func (s *Store) BurnCode(ctx context.Context, hash []byte, long bool) (bool, error) {
	if err := checkCodeHash(hash); err != nil {
		return false, err
	}
	column := "short_hash"
	if long {
		column = "long_hash"
	}
	var burned bool
	err := pgx.BeginTxFunc(ctx, s.pool, readCommitted, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "UPDATE bind_codes SET canceled_at = now() WHERE "+column+" = $1 AND "+liveCode, hash)
		burned = tag.RowsAffected() > 0
		return err
	})
	if err != nil {
		return false, fmt.Errorf("гашение кода привязки: %w", err)
	}
	return burned, nil
}

// CodeByHash — код по хэшу: длинного (long) или короткого. Строк с одним хэшем бывает несколько (уникален он только
// среди живых: тот же код может достаться другой встрече после использования прежнего) — берётся самая свежая; живой
// код всегда самый свежий из своих. found false — такого кода за срок хранения (CodeKeep) не выдавали; live false —
// выдавали, но он использован, отменён или истёк (Ruling 14: вызывающий отвечает «код устарел»).
func (s *Store) CodeByHash(ctx context.Context, hash []byte, long bool) (code BindCode, live bool, found bool,
	err error) {
	if err := checkCodeHash(hash); err != nil {
		return BindCode{}, false, false, err
	}
	column := "short_hash"
	if long {
		column = "long_hash"
	}
	code, err = scanCode(s.pool.QueryRow(ctx, "SELECT "+codeColumns+", "+liveCode+" FROM bind_codes WHERE "+
		column+" = $1 ORDER BY id DESC LIMIT 1", hash), &live)
	if errors.Is(err, pgx.ErrNoRows) {
		return BindCode{}, false, false, nil
	}
	if err != nil {
		return BindCode{}, false, false, fmt.Errorf("код привязки: %w", err)
	}
	return code, live, true, nil
}

// codeMethods — способы привязки кодом.
var codeMethods = map[string]bool{BoundCode: true, BoundQR: true, BoundCamera: true, BoundStartgroup: true}

// BindByCode привязывает место b.PlaceID к встрече кода codeID от имени человека b.BoundBy по доказательству issue и
// возвращает привязку с номером и временем из базы. Способ b.Method — один из способов кода (BoundCode, BoundQR,
// BoundCamera, BoundStartgroup). Встреча — из кода: b.RoomID пусто или совпадает с ней (иначе ошибка); b.PriorTitle и
// b.Title пусты — оба берутся из названия кода.
//
// Одной транзакцией, по порядку: код отмечен использованным, только если он жив (иначе ErrCodeSpent); привязка
// заведена (место занято — ErrBound, встреча уже у другого места — ErrRoomBound); последней командой — отзыв
// доказательства (ErrRevoked: админ удалил данные, пока шла привязка; правило — у unrevoked). Любая ошибка откатывает
// всё: код остаётся живым, привязки нет.
//
// Один код разом в двух местах: отметка кода берёт его строку под замок, вторая привязка ждёт первую и после её
// фиксации видит код использованным — ErrCodeSpent; первая откатилась (место занято) — вторая идёт. Строк людей
// привязка не трогает (bound_by — без внешнего ключа), так что правило замков человека (withPerson) её не касается.
func (s *Store) BindByCode(ctx context.Context, codeID int64, b Binding, issue Issue) (Binding, error) {
	if !codeMethods[b.Method] {
		return Binding{}, fmt.Errorf("привязка кодом: способ %q — не способ кода", b.Method)
	}
	var bound Binding
	err := s.guarded(ctx, issue, func(tx pgx.Tx) error {
		var room, title string
		err := tx.QueryRow(ctx, "UPDATE bind_codes SET used_at = now() WHERE id = $1 AND "+liveCode+
			" RETURNING room_id, title", codeID).Scan(&room, &title)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrCodeSpent
		}
		if err != nil {
			return err
		}
		ask := b
		switch {
		case ask.RoomID == "":
			ask.RoomID = room
		case ask.RoomID != room:
			return errors.New("код другой встречи")
		}
		if ask.PriorTitle == "" {
			ask.PriorTitle = title
		}
		if ask.Title == "" {
			ask.Title = title
		}
		bound, err = insertBinding(ctx, tx, ask)
		return err
	})
	for _, refusal := range []error{ErrCodeSpent, ErrBound, ErrRoomBound, ErrRevoked} {
		if errors.Is(err, refusal) {
			return Binding{}, refusal
		}
	}
	if err != nil {
		return Binding{}, fmt.Errorf("привязка кодом: %w", err)
	}
	return bound, nil
}

// RoomBinding — действующая привязка встречи roomID (у встречи она одна — bindings_one_place); false — встреча ни к
// какому месту не привязана.
func (s *Store) RoomBinding(ctx context.Context, roomID string) (Binding, bool, error) {
	b, err := scanBinding(s.pool.QueryRow(ctx,
		"SELECT "+bindingColumns+" FROM bindings AS b WHERE b.room_id = $1 AND b.revoked_at IS NULL", roomID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, false, nil
	}
	if err != nil {
		return Binding{}, false, fmt.Errorf("привязка встречи: %w", err)
	}
	return b, true, nil
}

// Unbind снимает действующую привязку места placeID к встрече roomID с причиной reason (одна из Revoked*) и
// возвращает её целиком: по прежнему названию (PriorTitle) вызывающий называет встречу снова. false — снимать нечего
// (место привязано к другой встрече или ни к какой): повторная отвязка ничего не ломает.
func (s *Store) Unbind(ctx context.Context, placeID, roomID, reason string) (Binding, bool, error) {
	if !revokeReasons[reason] {
		return Binding{}, false, fmt.Errorf("отвязка: причина %q не из списка", reason)
	}
	b, err := scanBinding(s.pool.QueryRow(ctx, `
		UPDATE bindings AS b SET revoked_at = now(), revoke_reason = $3
		WHERE b.place_id = $1 AND b.room_id = $2 AND b.revoked_at IS NULL
		RETURNING `+bindingColumns, placeID, roomID, reason))
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, false, nil
	}
	if err != nil {
		return Binding{}, false, fmt.Errorf("отвязка: %w", err)
	}
	return b, true, nil
}

// RevokeGoneBindings одной командой снимает действующие привязки мест беседы chatID, которые ушли (тему удалили, форум
// выключили, бот вышел) или чья беседа не `active`, и возвращает снятые по возрастанию номера. Причина — bot_removed у
// беседы `left` (бота удалили), иначе place_gone. Беседы нет в учёте — снимаются только ушедшие места. Снимать
// нечего — пустой список.
func (s *Store) RevokeGoneBindings(ctx context.Context, chatID int64) ([]Binding, error) {
	rows, err := s.pool.Query(ctx, `
		UPDATE bindings AS b SET revoked_at = now(),
			revoke_reason = CASE WHEN c.status = 'left' THEN $2 ELSE $3 END
		FROM places AS p LEFT JOIN chats AS c ON c.id = p.chat_id
		WHERE b.place_id = p.id AND p.chat_id = $1 AND b.revoked_at IS NULL
			AND (p.gone_at IS NOT NULL OR c.status <> 'active')
		RETURNING `+bindingColumns, chatID, RevokedBotRemoved, RevokedPlaceGone)
	if err != nil {
		return nil, fmt.Errorf("снятие привязок ушедших мест: %w", err)
	}
	return collectBindings(rows, "снятие привязок ушедших мест")
}

// ActiveBindings — все действующие привязки по возрастанию номера: сверка флагов ядра (раз в час).
func (s *Store) ActiveBindings(ctx context.Context) ([]Binding, error) {
	rows, err := s.pool.Query(ctx, "SELECT "+bindingColumns+" FROM bindings AS b WHERE b.revoked_at IS NULL")
	if err != nil {
		return nil, fmt.Errorf("действующие привязки: %w", err)
	}
	return collectBindings(rows, "действующие привязки")
}

// collectBindings — привязки из строк rows по возрастанию номера; what — для текста ошибки.
func collectBindings(rows pgx.Rows, what string) ([]Binding, error) {
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Binding, error) { return scanBinding(row) })
	if err != nil {
		return nil, fmt.Errorf("%s: %w", what, err)
	}
	slices.SortFunc(list, func(x, y Binding) int { return cmp.Compare(x.ID, y.ID) })
	return list, nil
}

// RoomsUnboundSince — встречи, чьи привязки сняты не раньше since, а действующей привязки у них нет: сверка снимает
// им флаги встречи беседы, если отвязка не дошла до ядра. По возрастанию номера встречи.
func (s *Store) RoomsUnboundSince(ctx context.Context, since time.Time) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT b.room_id FROM bindings AS b
		WHERE b.revoked_at >= $1
			AND NOT EXISTS (SELECT 1 FROM bindings AS a WHERE a.room_id = b.room_id AND a.revoked_at IS NULL)
		ORDER BY b.room_id`, since)
	if err != nil {
		return nil, fmt.Errorf("снятые привязки: %w", err)
	}
	rooms, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("снятые привязки: %w", err)
	}
	return rooms, nil
}

// checkRequest — годится ли номер запроса выбора беседы: Telegram ждёт request_id — положительное int32.
func checkRequest(requestID int32) error {
	if requestID <= 0 {
		return errors.New("выбор беседы: номер запроса не больше нуля")
	}
	return nil
}

// choiceFresh — условие «выбор не старше ChoiceKeep» (часы базы).
var choiceFresh = fmt.Sprintf("created_at > now() - interval '%d seconds'", int64(ChoiceKeep/time.Second))

// Choose отмечает, что человек userID попросил выбрать беседу под номером запроса requestID (кнопка request_chat в
// личке с ботом). Тот же номер заново — выбор сброшен, срок — заново. Человек — из учёта (внешний ключ): иначе —
// ошибка базы.
func (s *Store) Choose(ctx context.Context, userID int64, requestID int32) error {
	if err := checkRequest(requestID); err != nil {
		return err
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO chat_choices (user_id, request_id) VALUES ($1, $2)
		ON CONFLICT (user_id, request_id) DO UPDATE SET chat_id = NULL, created_at = now()`, userID, requestID)
	if err != nil {
		return fmt.Errorf("выбор беседы: %w", err)
	}
	return nil
}

// Chosen записывает выбранную беседу chatID (chat_shared) — только в существующий выбор этого человека с этим номером
// запроса, не старше ChoiceKeep: чужой номер, чужой человек и старый запрос не пишутся (false). Выбрал снова той же
// кнопкой — последний выбор.
func (s *Store) Chosen(ctx context.Context, userID int64, requestID int32, chatID int64) (bool, error) {
	if err := checkRequest(requestID); err != nil {
		return false, err
	}
	if chatID == 0 {
		return false, errors.New("выбор беседы: без беседы")
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE chat_choices SET chat_id = $3 WHERE user_id = $1 AND request_id = $2 AND `+choiceFresh,
		userID, requestID, chatID)
	if err != nil {
		return false, fmt.Errorf("выбор беседы: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

// Choice — выбор беседы человека userID по номеру запроса requestID: ok — человек такой запрос задавал (не старше
// ChoiceKeep); chatID — выбранная беседа, 0 — ещё не выбрана.
func (s *Store) Choice(ctx context.Context, userID int64, requestID int32) (chatID int64, ok bool, err error) {
	if err := checkRequest(requestID); err != nil {
		return 0, false, err
	}
	err = s.pool.QueryRow(ctx, `
		SELECT coalesce(chat_id, 0) FROM chat_choices WHERE user_id = $1 AND request_id = $2 AND `+choiceFresh,
		userID, requestID).Scan(&chatID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("выбор беседы: %w", err)
	}
	return chatID, true, nil
}

// PruneBinding стирает коды, выданные раньше now − CodeKeep, и выборы беседы, заведённые раньше now − ChoiceKeep. Часы
// — службы, как у прочих чисток.
func (s *Store) PruneBinding(ctx context.Context, now time.Time) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM bind_codes WHERE created_at < $1", now.Add(-CodeKeep)); err != nil {
		return fmt.Errorf("чистка кодов привязки: %w", err)
	}
	if _, err := s.pool.Exec(ctx, "DELETE FROM chat_choices WHERE created_at < $1", now.Add(-ChoiceKeep)); err != nil {
		return fmt.Errorf("чистка выборов беседы: %w", err)
	}
	return nil
}
