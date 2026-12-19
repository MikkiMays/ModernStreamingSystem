package store

// Личности людей и привязки мест к встречам (шаг 3). Личность — 32 случайных байта: по ней ядро помнит участника
// каждой встречи; наружу, в журнал и в тексты ошибок она не выходит.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// IdentitySize — длина личности в байтах (ограничение таблицы people).
const IdentitySize = 32

// Способ привязки (bindings.method).
const (
	// BoundCreated — админ создал встречу места в Mini App.
	BoundCreated = "created"
	// BoundCode — админ ввёл код привязки из Cord в Mini App (шаг 4б).
	BoundCode = "code"
	// BoundQR — сканер Mini App прочёл QR кода привязки.
	BoundQR = "qr"
	// BoundCamera — камера телефона прочла QR, Telegram открыл Mini App и попросил выбрать беседу (requestChat).
	BoundCamera = "camera"
	// BoundStartgroup — ссылка `startgroup` с кодом: Telegram добавил бота в беседу и прислал в ней `/start` с кодом.
	BoundStartgroup = "startgroup"
)

// Причина снятия привязки (bindings.revoke_reason).
const (
	// RevokedRoomGone — встречи в ядре больше нет (ядро ответило 404 на вход).
	RevokedRoomGone = "room_gone"
	// RevokedAdmin — админ беседы отвязал встречу в Mini App.
	RevokedAdmin = "admin"
	// RevokedOwner — создатель встречи отвязал её в Cord (пропуском комнаты).
	RevokedOwner = "owner"
	// RevokedReplaced — админ сменил встречу места: прежнюю сняли ради новой.
	RevokedReplaced = "replaced"
	// RevokedBotRemoved — бота удалили из беседы места.
	RevokedBotRemoved = "bot_removed"
	// RevokedPlaceGone — место ушло при живой беседе: тему удалили, форум выключили.
	RevokedPlaceGone = "place_gone"
	// RevokedCoreFailed — ядро не приняло флаги встречи беседы сразу после привязки: привязка снята, а не оставлена
	// наполовину.
	RevokedCoreFailed = "core_failed"
)

// revokeReasons — причины снятия, которые принимает Unbind.
var revokeReasons = map[string]bool{RevokedRoomGone: true, RevokedAdmin: true, RevokedOwner: true,
	RevokedReplaced: true, RevokedBotRemoved: true, RevokedPlaceGone: true, RevokedCoreFailed: true}

var (
	// ErrBound — у места уже есть действующая привязка: вторая — отказ базы, а не тихая замена.
	ErrBound = errors.New("привязка: у места уже есть встреча")
	// ErrRoomBound — встреча уже привязана к другому месту: одна встреча — одно место (шаг 4б), второе — отказ базы.
	ErrRoomBound = errors.New("привязка: встреча уже у другого места")
)

// Binding — привязка места к встрече ядра: номер (ID), место, встреча и её название, прежнее название (PriorTitle:
// каким встреча звалась в ядре до привязки кодом — его ей вернёт отвязка; пусто у встречи, созданной местом), способ,
// кто привязал и когда (BoundAt — часы базы).
type Binding struct {
	ID         int64
	PlaceID    string
	RoomID     string
	Title      string
	PriorTitle string
	Method     string
	BoundBy    int64
	BoundAt    time.Time
}

// bindingColumns — столбцы привязки (таблица — под именем b) в порядке scanBinding.
const bindingColumns = "b.id, b.place_id, b.room_id, b.title, b.prior_title, b.method, b.bound_by, b.bound_at"

// scanBinding читает привязку из строки с bindingColumns.
func scanBinding(row pgx.Row) (Binding, error) {
	var b Binding
	err := row.Scan(&b.ID, &b.PlaceID, &b.RoomID, &b.Title, &b.PriorTitle, &b.Method, &b.BoundBy, &b.BoundAt)
	return b, err
}

// IdentityHash — хэш личности: hex SHA-256 строки `identity:` + base64url личности без `=`. Тем же правилом ядро
// называет сидящих во встрече (`TelegramController.identityHash`, общий образец — в тестах обоих), а `0009` заполнила
// хэши прежних людей; по нему служба узнаёт своих людей в снимке присутствия. Наружу и в журнал не выходит, как и
// сама личность.
func IdentityHash(identity []byte) string {
	sum := sha256.Sum256([]byte("identity:" + base64.RawURLEncoding.EncodeToString(identity)))
	return hex.EncodeToString(sum[:])
}

// EnsureIdentity — личность человека p, при нужде заведённая (crypto/rand), и его профиль из Telegram — последний
// увиденный (имя, @username, язык). Пустой язык прежнего не затирает: вход на сайте (шаг 6) языка Telegram не знает —
// токен его не несёт. Личность, раз заведённая, не меняется: по ней ядро узнаёт участника. Вместе с личностью пишется
// её хэш (IdentityHash); личность есть, а хэша нет (человека завела служба до шага 5) — он дописывается.
//
// Запись идёт по доказательству issue (initData человека) и в той же транзакции проверяет его отзыв (unrevoked):
// человек удалил данные после выдачи — ErrRevoked, и ни строки, ни правки профиля не остаётся. Так запрос, что
// прошёл проверку отзыва до стирания и ждал Telegram, не заводит стёртого заново.
func (s *Store) EnsureIdentity(ctx context.Context, p Person, issue Issue) ([]byte, error) {
	fresh := make([]byte, IdentitySize)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(fresh)
	var identity []byte
	var hash *string
	err := s.guarded(ctx, issue, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			INSERT INTO people (user_id, first_name, last_name, username, language_code, identity, identity_hash)
			VALUES ($1, $2, $3, $4, $5, $6, $7)
			ON CONFLICT (user_id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name,
				username = excluded.username,
				language_code = coalesce(nullif(excluded.language_code, ''), people.language_code),
				identity = coalesce(people.identity, excluded.identity),
				identity_hash = CASE WHEN people.identity IS NULL THEN excluded.identity_hash
					ELSE people.identity_hash END,
				updated_at = now()
			RETURNING identity, identity_hash`,
			p.UserID, p.FirstName, p.LastName, p.Username, p.LanguageCode, fresh, IdentityHash(fresh)).
			Scan(&identity, &hash)
	})
	if errors.Is(err, ErrRevoked) {
		return nil, ErrRevoked
	}
	if err != nil {
		return nil, fmt.Errorf("личность: %w", err)
	}
	if hash == nil {
		if err := s.fillIdentityHash(ctx, p.UserID, identity); err != nil {
			return nil, err
		}
	}
	return identity, nil
}

// fillIdentityHash дописывает человеку хэш его личности identity, если хэша ещё нет. Личность не меняется, так что
// два процесса службы пишут одно и то же; человека успели стереть — ничего.
func (s *Store) fillIdentityHash(ctx context.Context, userID int64, identity []byte) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE people SET identity_hash = $3 WHERE user_id = $1 AND identity = $2 AND identity_hash IS NULL`,
		userID, identity, IdentityHash(identity))
	if err != nil {
		return fmt.Errorf("хэш личности: %w", err)
	}
	return nil
}

// FillIdentityHashes дописывает хэш личности всем, у кого личность есть, а хэша нет, и возвращает, скольким. Таких
// заводит служба до шага 5: во время выкатки (её процесс ещё жив, а `0009` уже применена) и после отката. Зовётся при
// запуске службы — хэш считает тот же код, что и всегда, а не ещё одна запись формулы в SQL. По строке на человека,
// без общей транзакции: две службы разом не ждут друг друга.
func (s *Store) FillIdentityHashes(ctx context.Context) (int, error) {
	rows, err := s.pool.Query(ctx,
		"SELECT user_id, identity FROM people WHERE identity IS NOT NULL AND identity_hash IS NULL")
	if err != nil {
		return 0, fmt.Errorf("хэши личностей: %w", err)
	}
	type bare struct {
		userID   int64
		identity []byte
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (bare, error) {
		var b bare
		err := row.Scan(&b.userID, &b.identity)
		return b, err
	})
	if err != nil {
		return 0, fmt.Errorf("хэши личностей: %w", err)
	}
	for _, b := range list {
		if err := s.fillIdentityHash(ctx, b.userID, b.identity); err != nil {
			return 0, err
		}
	}
	return len(list), nil
}

// Identity — человек по номеру и его личность; false — человека нет или личности у него нет (Mini App не открывал).
func (s *Store) Identity(ctx context.Context, userID int64) (Person, []byte, bool, error) {
	var p Person
	var identity []byte
	err := s.pool.QueryRow(ctx, `
		SELECT user_id, first_name, last_name, username, language_code, identity FROM people
		WHERE user_id = $1 AND identity IS NOT NULL`, userID).
		Scan(&p.UserID, &p.FirstName, &p.LastName, &p.Username, &p.LanguageCode, &identity)
	if errors.Is(err, pgx.ErrNoRows) {
		return Person{}, nil, false, nil
	}
	if err != nil {
		return Person{}, nil, false, fmt.Errorf("личность: %w", err)
	}
	return p, identity, true, nil
}

// ActiveBinding — действующая привязка места; false — встречи у места нет.
func (s *Store) ActiveBinding(ctx context.Context, placeID string) (Binding, bool, error) {
	b, err := scanBinding(s.pool.QueryRow(ctx,
		"SELECT "+bindingColumns+" FROM bindings AS b WHERE b.place_id = $1 AND b.revoked_at IS NULL", placeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, false, nil
	}
	if err != nil {
		return Binding{}, false, fmt.Errorf("привязка: %w", err)
	}
	return b, true, nil
}

// Bind заводит действующую привязку b (ID и время — из базы). У места уже есть встреча — ErrBound, встреча уже у
// другого места — ErrRoomBound; без названия привязка не заводится: его показывают дверь и Mini App.
func (s *Store) Bind(ctx context.Context, b Binding) (Binding, error) {
	b, err := insertBinding(ctx, s.pool, b)
	if errors.Is(err, ErrBound) || errors.Is(err, ErrRoomBound) {
		return Binding{}, err
	}
	if err != nil {
		return Binding{}, fmt.Errorf("привязка: %w", err)
	}
	return b, nil
}

// rowQuerier — пул или транзакция: где выполнить запрос одной строки.
type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// insertBinding заводит привязку b в q и возвращает её с номером и временем из базы. Отказы базы — словами учёта:
// место занято — ErrBound, встреча у другого места — ErrRoomBound (как есть, без обёртки). Внутри транзакции отказ
// её обрывает: вызывающий возвращает его, и транзакция откатывается.
func insertBinding(ctx context.Context, q rowQuerier, b Binding) (Binding, error) {
	if b.Title == "" {
		return Binding{}, errors.New("без названия встречи")
	}
	err := q.QueryRow(ctx, `
		INSERT INTO bindings (place_id, room_id, title, prior_title, method, bound_by) VALUES ($1, $2, $3, $4, $5, $6)
		RETURNING id, bound_at`,
		b.PlaceID, b.RoomID, b.Title, b.PriorTitle, b.Method, b.BoundBy).Scan(&b.ID, &b.BoundAt)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		switch pg.ConstraintName {
		case "bindings_active_place":
			return Binding{}, ErrBound
		case "bindings_one_place":
			return Binding{}, ErrRoomBound
		}
	}
	if err != nil {
		return Binding{}, err
	}
	return b, nil
}

// RevokeBinding снимает действующую привязку места к встрече roomID с причиной reason; false — снимать нечего (место
// уже привязано к другой встрече или ни к какой): ответ ядра о старой встрече новую привязку не снимет.
func (s *Store) RevokeBinding(ctx context.Context, placeID, roomID, reason string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE bindings SET revoked_at = now(), revoke_reason = $3
		WHERE place_id = $1 AND room_id = $2 AND revoked_at IS NULL`,
		placeID, roomID, reason)
	if err != nil {
		return false, fmt.Errorf("снятие привязки: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

// RetitleBinding записывает новое название встречи roomID у действующей привязки места; false — место привязано не к
// ней (или название пустое — его не бывает).
func (s *Store) RetitleBinding(ctx context.Context, placeID, roomID, title string) (bool, error) {
	if title == "" {
		return false, nil
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE bindings SET title = $3 WHERE place_id = $1 AND room_id = $2 AND revoked_at IS NULL`,
		placeID, roomID, title)
	if err != nil {
		return false, fmt.Errorf("название привязки: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}
