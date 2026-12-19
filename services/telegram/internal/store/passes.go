package store

// Гостевые пропуски (шаг 4б, волна 2): участник беседы выдаёт пропуск во встречу беседы, первый нажавший «Войти
// гостем» забирает его за своим устройством. Ни пропуска, ни ключа устройства гостя в базе нет — только их хэши (их
// считает вызывающий): база в чужих руках не пускает во встречу. Личность гостя (32 случайных байта, по ней ядро помнит
// гостя) хранит только служба. Тексты ошибок — без пропусков, хэшей, личностей, имён, людей и встреч: ошибки уходят в
// журнал.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// PassLife — срок первого входа по пропуску (часы базы): за 24 часа никто не вошёл — пропуск истёк. После входа он
	// живёт до закрытия встречи.
	PassLife = 24 * time.Hour
	// PassKeep — столько строка пропуска хранится после его конца: потом её стирает уборка.
	PassKeep = 30 * 24 * time.Hour
	// PassListMax — больше пропусков список (Passes) не отдаёт.
	PassListMax = 50
	// passHashSize — длина хэша пропуска и хэша ключа гостя в байтах (SHA-256; ограничение таблицы passes).
	passHashSize = 32
)

// Причина конца пропуска (passes.end_reason).
const (
	// PassRevoked — пропуск отозвал выдавший или админ беседы: гостя вывели.
	PassRevoked = "revoked"
	// PassUnbound — встречу отвязали от места: пропуск погас, сидящий гость досиживает.
	PassUnbound = "unbound"
	// PassClosed — встреча закрылась после входа гостя: в открытую заново пропуск не ведёт.
	PassClosed = "closed"
	// PassErased — выдавший удалил свои данные, а пропуск ещё не забрали.
	PassErased = "erased"
	// PassExpired — за PassLife по пропуску никто не вошёл.
	PassExpired = "expired"
	// PassIssuerLeft — выдавшего больше нет в беседе (вышел, исключили), а пропуск ещё не забрали: при заборе служба
	// спросила его членство (Ruling 24).
	PassIssuerLeft = "issuer_left"
)

// passReasons — причины конца, которые принимают EndPass и EndBindingPasses.
var passReasons = map[string]bool{PassRevoked: true, PassUnbound: true, PassClosed: true, PassErased: true,
	PassExpired: true, PassIssuerLeft: true}

var (
	// ErrPassBinding — пропуск не выдан: привязки, которой его выдают, нет или её сняли. Ничего не записано.
	ErrPassBinding = errors.New("пропуск: привязка снята")
	// ErrPassEnded — вход не записан: пропуск закончен (отозван, погас) или его нет.
	ErrPassEnded = errors.New("пропуск: закончен")
)

// ErrPassLimit — пропуск не выдан: суточный предел участника или встречи исчерпан. RetryAfter — через сколько
// освободится место (самый старый из засчитанных пропусков выйдет за сутки).
type ErrPassLimit struct {
	RetryAfter time.Duration
}

func (ErrPassLimit) Error() string {
	return "пропуск: суточный предел выдачи исчерпан"
}

// Pass — гостевой пропуск в учёте. ID — номер для списка и отзыва; TokenHash — хэш пропуска; BindingID — привязка,
// которой он выдан; IssuedBy и Inviter — кто выдал и его имя во встрече (пусто — выдавший удалил данные). Identity,
// KeyHash и ClaimedAt — у забранного: личность гостя, хэш ключа его устройства и когда забран. EnteredAt и GuestName —
// у вошедшего: первый удачный вход и имя, под которым ядро его впустило последним (до входа — пусто: имя, которое ядро
// не приняло, в учёт не ложится, Ruling 22). EndedAt и EndReason — конец (одна из Pass*). Нулевое время — «ещё нет».
//
// При чтении из учёта: PlaceID и RoomID — место и встреча привязки, Bound — привязка действует, Overdue — срок первого
// входа вышел (по часам базы), а входа не было.
type Pass struct {
	ID        string
	TokenHash []byte
	BindingID int64
	IssuedBy  int64
	Inviter   string
	IssuedAt  time.Time
	ExpiresAt time.Time
	Identity  []byte
	KeyHash   []byte
	ClaimedAt time.Time
	EnteredAt time.Time
	GuestName string
	EndedAt   time.Time
	EndReason string

	PlaceID string
	RoomID  string
	Bound   bool
	Overdue bool
}

// Claimed — пропуск забран устройством гостя.
func (p Pass) Claimed() bool { return !p.ClaimedAt.IsZero() }

// Ended — пропуск закончен.
func (p Pass) Ended() bool { return !p.EndedAt.IsZero() }

// passColumns — столбцы пропуска (таблица или CTE — под именем p, привязка — b) в порядке scanPass.
const passColumns = `p.id, p.token_hash, p.binding_id, p.issued_by, p.inviter, p.issued_at, p.expires_at, p.identity,
	p.key_hash, p.claimed_at, p.entered_at, p.guest_name, p.ended_at, p.end_reason, b.place_id, b.room_id,
	b.revoked_at IS NULL, p.entered_at IS NULL AND p.expires_at <= now()`

// passFrom — откуда читается пропуск с passColumns.
const passFrom = " FROM passes AS p JOIN bindings AS b ON b.id = p.binding_id "

// passChanged — чтение пропусков, которые только что записала команда в CTE p.
const passChanged = " SELECT " + passColumns + " FROM p JOIN bindings AS b ON b.id = p.binding_id"

// scanPass читает пропуск из строки с passColumns.
func scanPass(row pgx.Row) (Pass, error) {
	var p Pass
	var claimed, entered, ended *time.Time
	var reason *string
	err := row.Scan(&p.ID, &p.TokenHash, &p.BindingID, &p.IssuedBy, &p.Inviter, &p.IssuedAt, &p.ExpiresAt, &p.Identity,
		&p.KeyHash, &claimed, &entered, &p.GuestName, &ended, &reason, &p.PlaceID, &p.RoomID, &p.Bound, &p.Overdue)
	if err != nil {
		return Pass{}, err
	}
	p.ClaimedAt, p.EnteredAt, p.EndedAt = moment(claimed), moment(entered), moment(ended)
	if reason != nil {
		p.EndReason = *reason
	}
	return p, nil
}

// moment — время из столбца, что бывает NULL: NULL — нулевое время.
func moment(at *time.Time) time.Time {
	if at == nil {
		return time.Time{}
	}
	return *at
}

// collectPasses — пропуски из строк rows в порядке запроса; what — для текста ошибки.
func collectPasses(rows pgx.Rows, err error, what string) ([]Pass, error) {
	if err != nil {
		return nil, fmt.Errorf("%s: %w", what, err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Pass, error) { return scanPass(row) })
	if err != nil {
		return nil, fmt.Errorf("%s: %w", what, err)
	}
	return list, nil
}

// checkPassHash — годится ли хэш (пропуска, ключа гостя) или личность гостя базе: то же держит CHECK таблицы, но
// отказ здесь — с понятным текстом.
func checkPassHash(what string, value []byte) error {
	if len(value) != passHashSize {
		return fmt.Errorf("пропуск: %s %d байт — ждали %d", what, len(value), passHashSize)
	}
	return nil
}

// passWindow — условие «выдан за последние PassLife» (часы базы): по нему считаются суточные пределы.
var passWindow = fmt.Sprintf("issued_at > now() - interval '%d seconds'", int64(PassLife/time.Second))

// IssuePass выдаёт пропуск p (ID, TokenHash, BindingID, IssuedBy, Inviter; сроки ставит база: выдан сейчас, первый
// вход — за PassLife) от имени человека p.IssuedBy по доказательству issue и возвращает его из учёта.
//
// Одной транзакцией, по порядку. Строка выдавшего — под замок FOR KEY SHARE (правило замков человека — у withPerson):
// «Удалить мои данные» (Erase) либо ждёт конца выдачи и гасит и этот пропуск, либо идёт первым — и человека нет:
// ErrRevoked. Строка привязки — под замок FOR UPDATE: привязки нет или она снята — ErrPassBinding; выдачи одной
// встречи идут по очереди, и суточные пределы считаются точно. За последние PassLife пара (привязка, человек) выдала
// perMember пропусков или привязка — perMeeting (в счёт идут и законченные) — ErrPassLimit с RetryAfter: когда самый
// старый из засчитанных выйдет за сутки. Счёт — в базе: перезапуск службы пределы не обнуляет. Последней командой —
// отзыв доказательства (ErrRevoked; правило — у unrevoked). Любая ошибка откатывает всё.
func (s *Store) IssuePass(ctx context.Context, p Pass, perMember, perMeeting int, issue Issue) (Pass, error) {
	if err := checkPassHash("хэш пропуска", p.TokenHash); err != nil {
		return Pass{}, err
	}
	if perMember <= 0 || perMeeting <= 0 {
		return Pass{}, errors.New("пропуск: без суточного предела")
	}
	var issued Pass
	err := s.guarded(ctx, issue, func(tx pgx.Tx) error {
		var one int
		err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR KEY SHARE", p.IssuedBy).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRevoked
		}
		if err != nil {
			return err
		}
		err = tx.QueryRow(ctx, "SELECT 1 FROM bindings WHERE id = $1 AND revoked_at IS NULL FOR UPDATE",
			p.BindingID).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrPassBinding
		}
		if err != nil {
			return err
		}
		// Предел исчерпан, если в окне есть пропуск под номером «предел» с конца: он же и освободит место первым.
		var limit ErrPassLimit
		for _, bound := range []struct {
			where string
			args  []any
			count int
		}{
			{"binding_id = $1 AND issued_by = $2", []any{p.BindingID, p.IssuedBy}, perMember},
			{"binding_id = $1", []any{p.BindingID}, perMeeting},
		} {
			var wait int64
			err := tx.QueryRow(ctx, fmt.Sprintf(`
				SELECT (extract(epoch FROM issued_at - now()) * 1000000)::bigint FROM passes
				WHERE %s AND %s ORDER BY issued_at DESC OFFSET %d LIMIT 1`, bound.where, passWindow, bound.count-1),
				bound.args...).Scan(&wait)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			limit.RetryAfter = max(limit.RetryAfter, PassLife+time.Duration(wait)*time.Microsecond, time.Second)
		}
		if limit.RetryAfter > 0 {
			return limit
		}
		issued, err = scanPass(tx.QueryRow(ctx, `
			WITH p AS (
				INSERT INTO passes (id, token_hash, binding_id, issued_by, inviter, expires_at)
				VALUES ($1, $2, $3, $4, $5, now() + $6::bigint * interval '1 microsecond')
				RETURNING *
			)`+passChanged, p.ID, p.TokenHash, p.BindingID, p.IssuedBy, p.Inviter, PassLife.Microseconds()))
		return err
	})
	var limit ErrPassLimit
	switch {
	case errors.As(err, &limit):
		return Pass{}, limit
	case errors.Is(err, ErrRevoked):
		return Pass{}, ErrRevoked
	case errors.Is(err, ErrPassBinding):
		return Pass{}, ErrPassBinding
	case err != nil:
		return Pass{}, fmt.Errorf("выдача пропуска: %w", err)
	}
	return issued, nil
}

// PassesLeft — сколько пропусков ещё можно выдать за сутки: человеку userID по привязке bindingID (из perMember) и
// всей привязке (из perMeeting); меньше нуля не бывает. Счёт — как у IssuePass, без замка: это подсказка экрану, а
// предел держит выдача.
func (s *Store) PassesLeft(ctx context.Context, bindingID, userID int64, perMember, perMeeting int) (mine,
	meeting int, err error) {
	err = s.pool.QueryRow(ctx, `
		SELECT count(*) FILTER (WHERE issued_by = $2), count(*) FROM passes WHERE binding_id = $1 AND `+passWindow,
		bindingID, userID).Scan(&mine, &meeting)
	if err != nil {
		return 0, 0, fmt.Errorf("остаток пропусков: %w", err)
	}
	return max(perMember-mine, 0), max(perMeeting-meeting, 0), nil
}

// onePass — пропуск по условию where (одна строка); false — такого нет.
func (s *Store) onePass(ctx context.Context, where string, arg any) (Pass, bool, error) {
	p, err := scanPass(s.pool.QueryRow(ctx, "SELECT "+passColumns+passFrom+"WHERE "+where, arg))
	if errors.Is(err, pgx.ErrNoRows) {
		return Pass{}, false, nil
	}
	if err != nil {
		return Pass{}, false, fmt.Errorf("пропуск: %w", err)
	}
	return p, true, nil
}

// PassByToken — пропуск по хэшу tokenHash, какой бы он ни был (и законченный, и просроченный: вызывающий отличает
// «такого нет» от «больше не действует»); false — такого не выдавали или его строку уже стёрла уборка.
func (s *Store) PassByToken(ctx context.Context, tokenHash []byte) (Pass, bool, error) {
	if err := checkPassHash("хэш пропуска", tokenHash); err != nil {
		return Pass{}, false, err
	}
	return s.onePass(ctx, "p.token_hash = $1", tokenHash)
}

// PassByID — пропуск по номеру id (список, отзыв); false — такого нет.
func (s *Store) PassByID(ctx context.Context, id string) (Pass, bool, error) {
	return s.onePass(ctx, "p.id = $1", id)
}

// ClaimPass забирает пропуск id за устройством гостя: личность identity и хэш ключа устройства keyHash. Имени гостя
// забор не пишет — его пишет PassEntered, когда ядро гостя впустило (Ruling 22: имя, которое ядро отвергло, в списке
// пропусков не лежит). Забирает только пропуск, что ещё не забран, не закончен, не просрочен и чья привязка действует, —
// и только один раз: из двоих, нажавших разом, true получает один (вторая команда ждёт первую на строке и видит пропуск
// забранным). false — не забран: почему, вызывающий узнаёт, прочитав пропуск заново.
func (s *Store) ClaimPass(ctx context.Context, id string, identity, keyHash []byte) (bool, error) {
	if err := checkPassHash("личность гостя", identity); err != nil {
		return false, err
	}
	if err := checkPassHash("хэш ключа гостя", keyHash); err != nil {
		return false, err
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE passes SET identity = $2, key_hash = $3, claimed_at = now()
		WHERE id = $1 AND claimed_at IS NULL AND ended_at IS NULL AND expires_at > now()
			AND EXISTS (SELECT 1 FROM bindings AS b WHERE b.id = passes.binding_id AND b.revoked_at IS NULL)`,
		id, identity, keyHash)
	if err != nil {
		return false, fmt.Errorf("забор пропуска: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

// PassEntered отмечает удачный вход гостя по пропуску id в момент at под именем name. at — время входа по часам ядра
// (из его ответа): по нему ядро узнаёт, что встреча с тех пор закрывалась, и сравнивает его со своим же временем.
// Время первого входа пишется один раз — повторные входы его не двигают; имя — последнее, под которым гость вошёл.
// Пропуск тем временем закончен (отозвали, пока гость входил) или его нет — ErrPassEnded: вызывающий выводит гостя.
func (s *Store) PassEntered(ctx context.Context, id string, at time.Time, name string) error {
	tag, err := s.pool.Exec(ctx, `
		UPDATE passes SET entered_at = coalesce(entered_at, $2), guest_name = $3
		WHERE id = $1 AND claimed_at IS NOT NULL AND ended_at IS NULL`, id, at, name)
	if err != nil {
		return fmt.Errorf("вход по пропуску: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrPassEnded
	}
	return nil
}

// EndPass заканчивает пропуск id с причиной reason (одна из Pass*) и возвращает его, каким он стал: по личности
// вызывающий выводит гостя. false — заканчивать нечего: пропуска нет или он уже закончен (причина прежняя).
func (s *Store) EndPass(ctx context.Context, id, reason string) (Pass, bool, error) {
	if !passReasons[reason] {
		return Pass{}, false, fmt.Errorf("конец пропуска: причина %q не из списка", reason)
	}
	p, err := scanPass(s.pool.QueryRow(ctx, `
		WITH p AS (
			UPDATE passes SET ended_at = now(), end_reason = $2 WHERE id = $1 AND ended_at IS NULL RETURNING *
		)`+passChanged, id, reason))
	if errors.Is(err, pgx.ErrNoRows) {
		return Pass{}, false, nil
	}
	if err != nil {
		return Pass{}, false, fmt.Errorf("конец пропуска: %w", err)
	}
	return p, true, nil
}

// EndBindingPasses заканчивает с причиной reason все ещё не законченные пропуски привязки bindingID — и забранные:
// встречу отвязали — пропуски гаснут (гость, что сидит, досиживает: из встречи его выводит только отзыв).
func (s *Store) EndBindingPasses(ctx context.Context, bindingID int64, reason string) error {
	if !passReasons[reason] {
		return fmt.Errorf("конец пропусков привязки: причина %q не из списка", reason)
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE passes SET ended_at = now(), end_reason = $2 WHERE binding_id = $1 AND ended_at IS NULL`,
		bindingID, reason)
	if err != nil {
		return fmt.Errorf("конец пропусков привязки: %w", err)
	}
	return nil
}

// Passes — действующие пропуски привязки bindingID, свежие первыми, не больше PassListMax: не законченные и не
// просроченные. all — все (админу беседы), иначе — только выданные человеком userID.
func (s *Store) Passes(ctx context.Context, bindingID, userID int64, all bool) ([]Pass, error) {
	rows, err := s.pool.Query(ctx, "SELECT "+passColumns+passFrom+`
		WHERE p.binding_id = $1 AND ($3 OR p.issued_by = $2) AND p.ended_at IS NULL
			AND (p.entered_at IS NOT NULL OR p.expires_at > now())
		ORDER BY p.issued_at DESC, p.id LIMIT $4`, bindingID, userID, all, PassListMax)
	return collectPasses(rows, err, "пропуски встречи")
}

// ExpirePasses заканчивает (`expired`) пропуски, по которым за срок первого входа никто не вошёл, и возвращает их:
// забранным, но так и не вошедшим вызывающий забывает личность в ядре. Зовёт её уборка раз в час: сам вход просроченный
// пропуск не пускает и без неё.
func (s *Store) ExpirePasses(ctx context.Context) ([]Pass, error) {
	rows, err := s.pool.Query(ctx, `
		WITH p AS (
			UPDATE passes SET ended_at = now(), end_reason = $1
			WHERE ended_at IS NULL AND entered_at IS NULL AND expires_at <= now() RETURNING *
		)`+passChanged, PassExpired)
	return collectPasses(rows, err, "просроченные пропуски")
}

// EndUnboundPasses заканчивает (`unbound`) ещё не законченные пропуски снятых привязок: страховка уборки на случай,
// когда отвязка не довела своё (сбой между снятием привязки и концом её пропусков). Сколько закончено — в ответе.
func (s *Store) EndUnboundPasses(ctx context.Context) (int, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE passes AS p SET ended_at = now(), end_reason = $1 FROM bindings AS b
		WHERE b.id = p.binding_id AND b.revoked_at IS NOT NULL AND p.ended_at IS NULL`, PassUnbound)
	if err != nil {
		return 0, fmt.Errorf("пропуски снятых привязок: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// EnteredPasses — действующие пропуски, по которым гость входил, по возрастанию номера, после номера after (пусто — с
// начала), не больше limit: уборка спрашивает ядро об их встречах и заканчивает пропуски закрывшихся.
func (s *Store) EnteredPasses(ctx context.Context, after string, limit int) ([]Pass, error) {
	rows, err := s.pool.Query(ctx, "SELECT "+passColumns+passFrom+`
		WHERE p.entered_at IS NOT NULL AND p.ended_at IS NULL AND p.id > $1 ORDER BY p.id LIMIT $2`, after, limit)
	return collectPasses(rows, err, "пропуски вошедших гостей")
}

// EndedPasses — пропуски, законченные раньше before, давние первыми, не больше limit: их строки пора стирать
// (PrunePasses), а личности гостей — забыть в ядре.
func (s *Store) EndedPasses(ctx context.Context, before time.Time, limit int) ([]Pass, error) {
	rows, err := s.pool.Query(ctx, "SELECT "+passColumns+passFrom+`
		WHERE p.ended_at < $1 ORDER BY p.ended_at, p.id LIMIT $2`, before, limit)
	return collectPasses(rows, err, "давние пропуски")
}

// PrunePasses стирает строки законченных пропусков ids (действующие не трогает): их срок хранения вышел, и личности
// гостей ядро уже забыло.
func (s *Store) PrunePasses(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if _, err := s.pool.Exec(ctx, "DELETE FROM passes WHERE id = ANY($1) AND ended_at IS NOT NULL", ids); err != nil {
		return fmt.Errorf("чистка пропусков: %w", err)
	}
	return nil
}
