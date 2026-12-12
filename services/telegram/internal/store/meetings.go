package store

// Личности людей и привязки мест к встречам (шаг 3). Личность — 32 случайных байта: по ней ядро помнит участника
// каждой встречи; наружу, в журнал и в тексты ошибок она не выходит.

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// IdentitySize — длина личности в байтах (ограничение таблицы people).
const IdentitySize = 32

// Способ привязки и причина снятия (bindings.method, bindings.revoke_reason).
const (
	// BoundCreated — админ создал встречу места в Mini App.
	BoundCreated = "created"
	// RevokedRoomGone — встречи в ядре больше нет (ядро ответило 404 на вход).
	RevokedRoomGone = "room_gone"
)

// ErrBound — у места уже есть действующая привязка: вторая — отказ базы, а не тихая замена.
var ErrBound = errors.New("привязка: у места уже есть встреча")

// Binding — привязка места к встрече ядра: номер (ID), место, встреча и её название, способ, кто привязал.
type Binding struct {
	ID      int64
	PlaceID string
	RoomID  string
	Title   string
	Method  string
	BoundBy int64
}

// EnsureIdentity — личность человека p, при нужде заведённая (crypto/rand), и его профиль из Telegram — последний
// увиденный (имя, @username, язык). Личность, раз заведённая, не меняется: по ней ядро узнаёт участника.
func (s *Store) EnsureIdentity(ctx context.Context, p Person) ([]byte, error) {
	fresh := make([]byte, IdentitySize)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(fresh)
	var identity []byte
	err := s.pool.QueryRow(ctx, `
		INSERT INTO people (user_id, first_name, last_name, username, language_code, identity)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (user_id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name,
			username = excluded.username, language_code = excluded.language_code,
			identity = coalesce(people.identity, excluded.identity), updated_at = now()
		RETURNING identity`,
		p.UserID, p.FirstName, p.LastName, p.Username, p.LanguageCode, fresh).Scan(&identity)
	if err != nil {
		return nil, fmt.Errorf("личность: %w", err)
	}
	return identity, nil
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
	var b Binding
	err := s.pool.QueryRow(ctx, `
		SELECT id, place_id, room_id, title, method, bound_by FROM bindings
		WHERE place_id = $1 AND revoked_at IS NULL`, placeID).
		Scan(&b.ID, &b.PlaceID, &b.RoomID, &b.Title, &b.Method, &b.BoundBy)
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, false, nil
	}
	if err != nil {
		return Binding{}, false, fmt.Errorf("привязка: %w", err)
	}
	return b, true, nil
}

// Bind заводит действующую привязку b (ID — из базы, время — её). У места уже есть встреча — ErrBound; без названия
// привязка не заводится: его показывают дверь и Mini App.
func (s *Store) Bind(ctx context.Context, b Binding) (Binding, error) {
	if b.Title == "" {
		return Binding{}, errors.New("привязка: без названия встречи")
	}
	err := s.pool.QueryRow(ctx, `
		INSERT INTO bindings (place_id, room_id, title, method, bound_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
		b.PlaceID, b.RoomID, b.Title, b.Method, b.BoundBy).Scan(&b.ID)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" && pg.ConstraintName == "bindings_active_place" {
		return Binding{}, ErrBound
	}
	if err != nil {
		return Binding{}, fmt.Errorf("привязка: %w", err)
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
