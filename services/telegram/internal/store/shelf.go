package store

// Полка аккаунта (шаг 6, spec §7.12): встречи, сохранённые человеком, вошедшим через Telegram. Право войти во встречу
// держит ядро (`room_identities`), здесь — только список и последние известные название и код: главная показывает
// полку и тогда, когда ядро молчит. Тексты ошибок — без номеров людей и встреч: ошибки уходят в журнал.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// ShelfMax — столько встреч помещается на полке аккаунта: продуктового предела нет, это потолок от автомата.
const ShelfMax = 500

// shelfAliasMax — столько знаков в своём названии встречи (ограничение таблицы shelf).
const shelfAliasMax = 80

var (
	// ErrShelfFull — на полке нет места новым встречам запроса: больше ShelfMax не помещается. Ничего не записано.
	ErrShelfFull = errors.New("полка: больше встреч не помещается")
	// ErrShelfAlias — своё название не годится: длиннее 80 знаков или не текст. Ничего не записано.
	ErrShelfAlias = errors.New("полка: своё название не годится")
)

// ShelfSeen — встреча, какой её назвало ядро: номер, название и код (пустые — нет).
type ShelfSeen struct {
	RoomID, Title, Code string
}

// ShelfRow — строка полки: встреча (номер — UUID строчными), когда сохранена и когда в неё последний раз входили с
// полки (у только что сохранённой — время сохранения), закреплена ли, своё название (пусто — нет) и последние
// известные название и код встречи.
type ShelfRow struct {
	RoomID             string
	SavedAt, EnteredAt time.Time
	Pinned             bool
	Alias, Title, Code string
}

// shelfColumns — столбцы строки полки в порядке scanShelf.
const shelfColumns = "room_id::text, saved_at, entered_at, pinned, coalesce(alias, ''), coalesce(title, ''), " +
	"coalesce(code, '')"

// scanShelf читает строку полки из строки с shelfColumns.
func scanShelf(row pgx.Row) (ShelfRow, error) {
	var r ShelfRow
	err := row.Scan(&r.RoomID, &r.SavedAt, &r.EnteredAt, &r.Pinned, &r.Alias, &r.Title, &r.Code)
	return r, err
}

// shelfRoom — номер встречи, каким его хранит полка: UUID в виде 8-4-4-4-12, строчными (так его пишет ядро и отдаёт
// база); false — это не UUID. Проверка здесь, а не в базе: негодный номер — не сбой запроса, а «такой встречи нет».
func shelfRoom(id string) (string, bool) {
	if len(id) != 36 {
		return "", false
	}
	for i := range len(id) {
		c := id[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return "", false
			}
		default:
			if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
				return "", false
			}
		}
	}
	return strings.ToLower(id), true
}

// shelfSeen раскладывает встречи rooms по столбцам для unnest: номера (как у shelfRoom), названия и коды, без
// повторов — у повтора в счёт идёт первый. valid — все ли номера годны; негодные пропущены.
func shelfSeen(rooms []ShelfSeen) (ids, titles, codes []string, valid bool) {
	valid = true
	known := make(map[string]bool, len(rooms))
	for _, r := range rooms {
		id, ok := shelfRoom(r.RoomID)
		if !ok {
			valid = false
			continue
		}
		if known[id] {
			continue
		}
		known[id] = true
		ids, titles, codes = append(ids, id), append(titles, r.Title), append(codes, r.Code)
	}
	return ids, titles, codes, valid
}

// ShelfPut кладёт встречи rooms на полку человека userID в момент now и возвращает их строки в порядке запроса (без
// повторов) и сколько из них новых. Новая строка сохранена и «посещена» сейчас; уже лежащая остаётся как есть (время,
// закреп, своё название) и узнаёт название и код из запроса — названные: пустое название или код известных не
// стирает (главная без ядра показывает полку по последним известным). Запись идёт по доказательству issue (сессия
// сайта).
//
// Одной транзакцией, по порядку. Строка человека — под замок FOR NO KEY UPDATE (правило замков человека — у
// withPerson): записи одного человека идут по очереди, и счёт встреч точен; «Удалить мои данные» (Erase) либо ждёт
// конца записи и стирает и эти строки, либо идёт первым — и человека нет: ErrRevoked, а не отказ внешнего ключа. Новые
// встречи не помещаются в ShelfMax — ErrShelfFull, и не записано ничего: ни новые, ни названия прежних. Повтор уже
// лежащих — не ошибка и на полной полке. Последней командой — отзыв доказательства (ErrRevoked; правило — у
// unrevoked). Номер встречи не UUID — ошибка без записи.
func (s *Store) ShelfPut(ctx context.Context, userID int64, rooms []ShelfSeen, now time.Time, issue Issue) (
	rows []ShelfRow, added int, err error) {
	ids, titles, codes, valid := shelfSeen(rooms)
	if !valid {
		return nil, 0, errors.New("полка: номер встречи — не UUID")
	}
	if len(ids) == 0 {
		return nil, 0, nil
	}
	err = s.guarded(ctx, issue, func(tx pgx.Tx) error {
		var one int
		err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR NO KEY UPDATE", userID).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRevoked
		}
		if err != nil {
			return err
		}
		var total, known int
		err = tx.QueryRow(ctx, `
			SELECT count(*), count(*) FILTER (WHERE room_id = ANY($2::text[]::uuid[])) FROM shelf
			WHERE user_id = $1`, userID, ids).Scan(&total, &known)
		if err != nil {
			return err
		}
		added = len(ids) - known
		if added > 0 && total+added > ShelfMax {
			return ErrShelfFull
		}
		put, err := tx.Query(ctx, `
			INSERT INTO shelf (user_id, room_id, saved_at, entered_at, title, code)
			SELECT $1::bigint, n.room::uuid, $5::timestamptz, $5::timestamptz, nullif(n.title, ''), nullif(n.code, '')
			FROM unnest($2::text[], $3::text[], $4::text[]) AS n(room, title, code)
			ON CONFLICT (user_id, room_id) DO UPDATE
				SET title = coalesce(excluded.title, shelf.title), code = coalesce(excluded.code, shelf.code)
			RETURNING `+shelfColumns, userID, ids, titles, codes, now)
		if err != nil {
			return err
		}
		stored, err := pgx.CollectRows(put, func(row pgx.CollectableRow) (ShelfRow, error) { return scanShelf(row) })
		if err != nil {
			return err
		}
		byRoom := make(map[string]ShelfRow, len(stored))
		for _, row := range stored {
			byRoom[row.RoomID] = row
		}
		rows = make([]ShelfRow, 0, len(ids))
		for _, id := range ids {
			row, ok := byRoom[id]
			if !ok {
				return errors.New("запись не вернула строку встречи")
			}
			rows = append(rows, row)
		}
		return nil
	})
	for _, refusal := range []error{ErrRevoked, ErrShelfFull} {
		if errors.Is(err, refusal) {
			return nil, 0, refusal
		}
	}
	if err != nil {
		return nil, 0, fmt.Errorf("полка: %w", err)
	}
	return rows, added, nil
}

// shelfNoted — условие «название или код строки s отличаются от названных ядром» для ShelfNote: параметры — человек
// и столбцы unnest (номера, названия, коды) под именем n.
const shelfNoted = `s.user_id = $1 AND s.room_id = n.room::uuid
	AND (s.title IS DISTINCT FROM nullif(n.title, '') OR s.code IS DISTINCT FROM nullif(n.code, ''))`

// ShelfNote записывает последние известные название и код встреч rows — ответ ядра о полке человека userID. Правятся
// только лежащие на полке; о прочих встречах, с негодным номером и человеку вне учёта — ничего, и это не ошибка.
//
// Зовётся каждым опросом главной, а названия меняются редко: сначала — чтение без замков, и только если что-то
// отличается — запись под замком строки человека (несколько его строк разом; правило — у withPerson).
func (s *Store) ShelfNote(ctx context.Context, userID int64, rows []ShelfSeen) error {
	ids, titles, codes, _ := shelfSeen(rows)
	if len(ids) == 0 {
		return nil
	}
	var stale bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM shelf AS s, unnest($2::text[], $3::text[], $4::text[]) AS n(room, title, code)
			WHERE `+shelfNoted+`)`, userID, ids, titles, codes).Scan(&stale)
	if err != nil {
		return fmt.Errorf("названия полки: %w", err)
	}
	if !stale {
		return nil
	}
	err = s.withPerson(ctx, userID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE shelf AS s SET title = nullif(n.title, ''), code = nullif(n.code, '')
			FROM unnest($2::text[], $3::text[], $4::text[]) AS n(room, title, code)
			WHERE `+shelfNoted, userID, ids, titles, codes)
		return err
	})
	if err != nil {
		return fmt.Errorf("названия полки: %w", err)
	}
	return nil
}

// ShelfEntered отмечает, что человек userID вошёл во встречу roomID с полки в момент now: по последнему входу идёт
// порядок полки. Назад время не идёт (отставшие часы второй службы); строки нет — ничего, и это не ошибка.
func (s *Store) ShelfEntered(ctx context.Context, userID int64, roomID string, now time.Time) error {
	id, ok := shelfRoom(roomID)
	if !ok {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE shelf SET entered_at = greatest(entered_at, $3) WHERE user_id = $1 AND room_id = $2::uuid`,
		userID, id, now)
	if err != nil {
		return fmt.Errorf("вход с полки: %w", err)
	}
	return nil
}

// ShelfEdit правит строку полки человека userID у встречи roomID и возвращает её: pinned — закрепить или открепить,
// alias — своё название (пустое — снять); nil — не трогать. Оба nil — строка как есть, без записи. false — строки
// нет (и номер встречи не UUID). Своё название длиннее 80 знаков или не текст — ErrShelfAlias без записи.
func (s *Store) ShelfEdit(ctx context.Context, userID int64, roomID string, pinned *bool, alias *string) (
	ShelfRow, bool, error) {
	id, ok := shelfRoom(roomID)
	if !ok {
		return ShelfRow{}, false, nil
	}
	name := ""
	if alias != nil {
		name = *alias
		if utf8.RuneCountInString(name) > shelfAliasMax || !utf8.ValidString(name) || strings.ContainsRune(name, 0) {
			return ShelfRow{}, false, ErrShelfAlias
		}
	}
	var row ShelfRow
	var err error
	if pinned == nil && alias == nil {
		row, err = scanShelf(s.pool.QueryRow(ctx,
			"SELECT "+shelfColumns+" FROM shelf WHERE user_id = $1 AND room_id = $2::uuid", userID, id))
	} else {
		row, err = scanShelf(s.pool.QueryRow(ctx, `
			UPDATE shelf SET pinned = coalesce($3::boolean, pinned),
				alias = CASE WHEN $4::boolean THEN nullif($5::text, '') ELSE alias END
			WHERE user_id = $1 AND room_id = $2::uuid
			RETURNING `+shelfColumns, userID, id, pinned, alias != nil, name))
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return ShelfRow{}, false, nil
	}
	if err != nil {
		return ShelfRow{}, false, fmt.Errorf("строка полки: %w", err)
	}
	return row, true, nil
}

// ShelfDrop убирает встречи roomIDs с полки человека userID («Убрать из аккаунта»; встречи, которых в ядре больше
// нет). Чего на полке нет, негодные номера и человек вне учёта — ничего, и это не ошибка. Несколько строк человека
// разом — под замком его строки (правило — у withPerson).
func (s *Store) ShelfDrop(ctx context.Context, userID int64, roomIDs ...string) error {
	ids := make([]string, 0, len(roomIDs))
	for _, roomID := range roomIDs {
		if id, ok := shelfRoom(roomID); ok {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	err := s.withPerson(ctx, userID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "DELETE FROM shelf WHERE user_id = $1 AND room_id = ANY($2::text[]::uuid[])", userID, ids)
		return err
	})
	if err != nil {
		return fmt.Errorf("уборка с полки: %w", err)
	}
	return nil
}

// Shelf — полка человека userID: закреплённые, затем по последнему входу, свежие первыми (при равном — по номеру
// встречи). Человека нет или полка пуста — пустой список.
func (s *Store) Shelf(ctx context.Context, userID int64) ([]ShelfRow, error) {
	rows, err := s.pool.Query(ctx, "SELECT "+shelfColumns+` FROM shelf
		WHERE user_id = $1 ORDER BY pinned DESC, entered_at DESC, room_id`, userID)
	if err != nil {
		return nil, fmt.Errorf("полка: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ShelfRow, error) { return scanShelf(row) })
	if err != nil {
		return nil, fmt.Errorf("полка: %w", err)
	}
	return list, nil
}

// ShelfHas — лежит ли встреча roomID на полке человека userID; номер не UUID — не лежит.
func (s *Store) ShelfHas(ctx context.Context, userID int64, roomID string) (bool, error) {
	id, ok := shelfRoom(roomID)
	if !ok {
		return false, nil
	}
	var has bool
	err := s.pool.QueryRow(ctx,
		"SELECT EXISTS (SELECT 1 FROM shelf WHERE user_id = $1 AND room_id = $2::uuid)", userID, id).Scan(&has)
	if err != nil {
		return false, fmt.Errorf("строка полки: %w", err)
	}
	return has, nil
}

// ShelfCount — сколько встреч на полке человека userID.
func (s *Store) ShelfCount(ctx context.Context, userID int64) (int, error) {
	var n int
	if err := s.pool.QueryRow(ctx, "SELECT count(*) FROM shelf WHERE user_id = $1", userID).Scan(&n); err != nil {
		return 0, fmt.Errorf("счёт полки: %w", err)
	}
	return n, nil
}

// RoomPlaces — места действующих привязок встреч roomIDs: встреча → номер места (у встречи привязка одна —
// bindings_one_place). Встречи без привязки и со снятой в ответе нет; ответ не nil и для пустого списка. Одна встреча
// — RoomBinding.
func (s *Store) RoomPlaces(ctx context.Context, roomIDs []string) (map[string]string, error) {
	places := map[string]string{}
	if len(roomIDs) == 0 {
		return places, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT b.room_id, b.place_id FROM bindings AS b
		WHERE b.room_id = ANY($1::text[]) AND b.revoked_at IS NULL`, roomIDs)
	if err != nil {
		return nil, fmt.Errorf("места встреч: %w", err)
	}
	var room, place string
	_, err = pgx.ForEachRow(rows, []any{&room, &place}, func() error {
		places[room] = place
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("места встреч: %w", err)
	}
	return places, nil
}
