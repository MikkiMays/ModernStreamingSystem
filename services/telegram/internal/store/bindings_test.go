package store_test

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// exec выполняет команду прямо в базе (имена — с `telegram.`); вернёт код ошибки Postgres или пусто.
func exec(t *testing.T, conn *pgx.Conn, sql string, args ...any) string {
	t.Helper()
	_, err := conn.Exec(t.Context(), sql, args...)
	if err == nil {
		return ""
	}
	var pg *pgconn.PgError
	if !errors.As(err, &pg) {
		t.Fatalf("%s: %v", sql, err)
	}
	return pg.Code
}

// connect — своё соединение с базой теста.
func connect(t *testing.T, address string) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	return conn
}

const (
	uniqueViolation = "23505"
	checkViolation  = "23514"
	foreignKey      = "23503"
)

func TestBindingOneActivePerPlace(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	first, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := s.EnsurePlace(ctx, -100, 7)
	if err != nil {
		t.Fatal(err)
	}
	conn := connect(t, address)
	bind := func(place, room string) string {
		return exec(t, conn, `INSERT INTO telegram.bindings (place_id, room_id, method, bound_by) VALUES ($1, $2,
			'created', 8000000002)`, place, room)
	}

	if code := bind(first.ID, "room-1"); code != "" {
		t.Fatalf("первая привязка места: %s", code)
	}
	// У места одна действующая встреча: вторая привязка — отказ базы, а не тихая замена.
	if code := bind(first.ID, "room-2"); code != uniqueViolation {
		t.Fatalf("вторая действующая привязка места: код %q, ждали %s", code, uniqueViolation)
	}
	// Одна встреча — одно место (шаг 4б, 0010): та же встреча в другом месте (тема того же форума) — отказ базы.
	if code := bind(second.ID, "room-1"); code != uniqueViolation {
		t.Fatalf("та же встреча во втором месте: код %q, ждали %s", code, uniqueViolation)
	}
	if code := bind(second.ID, "room-5"); code != "" {
		t.Fatalf("привязка другого места: %s", code)
	}
	// Снятая привязка остаётся историей и место не держит.
	if code := exec(t, conn, `UPDATE telegram.bindings SET revoked_at = now(), revoke_reason = 'room_gone'
		WHERE place_id = $1`, first.ID); code != "" {
		t.Fatalf("снятие привязки: %s", code)
	}
	if code := bind(first.ID, "room-2"); code != "" {
		t.Fatalf("привязка после снятой: %s", code)
	}
	var total, active int
	scan(t, address, `SELECT count(*), count(*) FILTER (WHERE revoked_at IS NULL) FROM telegram.bindings
		WHERE place_id = $1`, []any{first.ID}, &total, &active)
	if total != 2 || active != 1 {
		t.Fatalf("у места %d привязок, действующих %d; ждали 2 и 1", total, active)
	}

	// Время привязки ставит база; причина снятия — только у снятой; место — только из учёта.
	var stamped bool
	scan(t, address, `SELECT bound_at > now() - interval '1 minute' FROM telegram.bindings WHERE place_id = $1
		AND revoked_at IS NULL`, []any{first.ID}, &stamped)
	if !stamped {
		t.Fatal("bound_at не поставлен")
	}
	if code := exec(t, conn, `INSERT INTO telegram.bindings (place_id, room_id, method, bound_by, revoke_reason)
		VALUES ($1, 'room-3', 'created', 1, 'room_gone')`, second.ID); code != checkViolation {
		t.Fatalf("причина без снятия: код %q, ждали %s", code, checkViolation)
	}
	if code := bind("pZZZZZZZZZZZZZZZZZZZZZZ", "room-4"); code != foreignKey {
		t.Fatalf("привязка места, которого нет: код %q, ждали %s", code, foreignKey)
	}
}

func TestPersonIdentity(t *testing.T) {
	s, address := migratedAt(t)
	conn := connect(t, address)
	insert := func(user int64, identity []byte) string {
		return exec(t, conn, "INSERT INTO telegram.people (user_id, identity) VALUES ($1, $2)", user, identity)
	}
	identity := bytes.Repeat([]byte{7}, 32)
	// Личности ещё нет у многих — у всех, кто не открывал Mini App.
	if insert(1, nil) != "" || insert(2, nil) != "" {
		t.Fatal("люди без личности не заведены")
	}
	if code := insert(3, identity); code != "" {
		t.Fatalf("человек с личностью: %s", code)
	}
	// Одна личность — один человек: по ней ядро узнаёт участника.
	if code := insert(4, identity); code != uniqueViolation {
		t.Fatalf("та же личность у второго: код %q, ждали %s", code, uniqueViolation)
	}
	for _, size := range []int{0, 16, 31, 33, 64} {
		if code := insert(int64(10+size), make([]byte, size)); code != checkViolation {
			t.Fatalf("личность %d байт: код %q, ждали %s — ровно 32", size, code, checkViolation)
		}
	}
	// Профиль из Telegram обновляется прежним путём и личность не трогает.
	if err := s.UpsertPerson(t.Context(), store.Person{UserID: 3, FirstName: "Анна"}); err != nil {
		t.Fatal(err)
	}
	var kept []byte
	scan(t, address, "SELECT identity FROM telegram.people WHERE user_id = 3", nil, &kept)
	if !bytes.Equal(kept, identity) {
		t.Fatalf("после UpsertPerson личность %x, ждали прежнюю", kept)
	}
}
