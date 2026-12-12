package store_test

import (
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// visitAt — первое и последнее открытие места человеком; found false — отметки нет.
func visitAt(t *testing.T, address string, userID int64, placeID string) (first, last time.Time, found bool) {
	t.Helper()
	var count int
	scan(t, address, "SELECT count(*) FROM telegram.visits WHERE user_id = $1 AND place_id = $2",
		[]any{userID, placeID}, &count)
	if count == 0 {
		return time.Time{}, time.Time{}, false
	}
	scan(t, address, "SELECT first_at, last_at FROM telegram.visits WHERE user_id = $1 AND place_id = $2",
		[]any{userID, placeID}, &first, &last)
	return first, last, true
}

func TestVisitTouchesLastAt(t *testing.T) {
	// «Открывал это место» (spec §7.2) — для хаба шага 5: первое открытие — вставка, следующие — только last_at.
	s, address := migratedAt(t)
	ctx := t.Context()
	chat, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	topic, _, err := s.EnsurePlace(ctx, -100, 7)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000002, FirstName: "Анна"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Visit(ctx, 8000000002, chat.ID); err != nil {
		t.Fatalf("Visit: %v", err)
	}
	first, last, found := visitAt(t, address, 8000000002, chat.ID)
	if !found || !first.Equal(last) {
		t.Fatalf("первое открытие: %v, %s, %s; ждали строку с first_at = last_at", found, first, last)
	}

	// Отметку отодвигаем на сутки назад: следующее открытие освежает last_at, а first_at остаётся.
	conn := connect(t, address)
	if code := exec(t, conn, `UPDATE telegram.visits SET first_at = first_at - interval '1 day',
		last_at = last_at - interval '1 day'`); code != "" {
		t.Fatalf("сдвиг отметки: %s", code)
	}
	if err := s.Visit(ctx, 8000000002, chat.ID); err != nil {
		t.Fatalf("второй Visit: %v", err)
	}
	again, touched, _ := visitAt(t, address, 8000000002, chat.ID)
	if !again.Equal(first.Add(-24*time.Hour)) || !touched.After(last.Add(-24*time.Hour)) {
		t.Fatalf("после второго открытия first_at %s (ждали %s), last_at %s (ждали позже %s)", again,
			first.Add(-24*time.Hour), touched, last.Add(-24*time.Hour))
	}
	// Другое место — своя строка.
	if err := s.Visit(ctx, 8000000002, topic.ID); err != nil {
		t.Fatal(err)
	}
	var count int
	scan(t, address, "SELECT count(*) FROM telegram.visits WHERE user_id = $1", []any{int64(8000000002)}, &count)
	if count != 2 {
		t.Fatalf("строк посещений %d, ждали 2", count)
	}

	// Человека или места нет в учёте — отказ базы, а не строка без хозяина.
	if err := s.Visit(ctx, 8000000099, chat.ID); err == nil {
		t.Fatal("посещение незнакомого человека записано")
	} else if strings.Contains(err.Error(), "8000000099") {
		t.Fatalf("в ошибке номер человека: %v", err)
	}
	if err := s.Visit(ctx, 8000000002, "pZZZZZZZZZZZZZZZZZZZZZZ"); err == nil {
		t.Fatal("посещение места не из учёта записано")
	}
}

func TestVisitGoesWithPerson(t *testing.T) {
	// «Удалить мои данные» (шаг 5) стирает человека — его «открывал» уходит вместе с ним; места и чужие отметки
	// остаются.
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range []int64{8000000002, 8000000003} {
		if _, err := s.EnsureIdentity(ctx, store.Person{UserID: user, FirstName: "X"}); err != nil {
			t.Fatal(err)
		}
		if err := s.Visit(ctx, user, place.ID); err != nil {
			t.Fatal(err)
		}
	}
	conn := connect(t, address)
	if code := exec(t, conn, "DELETE FROM telegram.people WHERE user_id = $1", int64(8000000002)); code != "" {
		t.Fatalf("удаление человека: %s", code)
	}
	if _, _, found := visitAt(t, address, 8000000002, place.ID); found {
		t.Fatal("посещения стёртого человека остались")
	}
	if _, _, found := visitAt(t, address, 8000000003, place.ID); !found {
		t.Fatal("с человеком ушли чужие посещения")
	}
	mustPlace(t, s, place.ID)
}

func TestVisitsAndBindingsIndexed(t *testing.T) {
	// Хаб шага 5 читает недавние места человека (visits_recent); события ядра о встрече находят её действующие
	// привязки по room_id без обхода истории (L12).
	_, address := migratedAt(t)
	for name, want := range map[string]string{
		"visits_recent":        "(user_id, last_at DESC)",
		"bindings_active_room": "(room_id) WHERE (revoked_at IS NULL)",
	} {
		var definition string
		scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = $1",
			[]any{name}, &definition)
		if !strings.HasSuffix(definition, want) {
			t.Errorf("индекс %s: %q, ждали на %s", name, definition, want)
		}
	}
}
