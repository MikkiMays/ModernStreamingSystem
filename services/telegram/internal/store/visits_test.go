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
	if _, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000002, FirstName: "Анна"}, unrevoked()); err != nil {
		t.Fatal(err)
	}
	if err := s.Visit(ctx, 8000000002, chat.ID, unrevoked()); err != nil {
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
	if err := s.Visit(ctx, 8000000002, chat.ID, unrevoked()); err != nil {
		t.Fatalf("второй Visit: %v", err)
	}
	again, touched, _ := visitAt(t, address, 8000000002, chat.ID)
	if !again.Equal(first.Add(-24*time.Hour)) || !touched.After(last.Add(-24*time.Hour)) {
		t.Fatalf("после второго открытия first_at %s (ждали %s), last_at %s (ждали позже %s)", again,
			first.Add(-24*time.Hour), touched, last.Add(-24*time.Hour))
	}
	// Другое место — своя строка.
	if err := s.Visit(ctx, 8000000002, topic.ID, unrevoked()); err != nil {
		t.Fatal(err)
	}
	var count int
	scan(t, address, "SELECT count(*) FROM telegram.visits WHERE user_id = $1", []any{int64(8000000002)}, &count)
	if count != 2 {
		t.Fatalf("строк посещений %d, ждали 2", count)
	}

	// Человека или места нет в учёте — отказ базы, а не строка без хозяина.
	if err := s.Visit(ctx, 8000000099, chat.ID, unrevoked()); err == nil {
		t.Fatal("посещение незнакомого человека записано")
	} else if strings.Contains(err.Error(), "8000000099") {
		t.Fatalf("в ошибке номер человека: %v", err)
	}
	if err := s.Visit(ctx, 8000000002, "pZZZZZZZZZZZZZZZZZZZZZZ", unrevoked()); err == nil {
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
		if _, err := s.EnsureIdentity(ctx, store.Person{UserID: user, FirstName: "X"}, unrevoked()); err != nil {
			t.Fatal(err)
		}
		if err := s.Visit(ctx, user, place.ID, unrevoked()); err != nil {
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

// memberAt — когда членство человека в беседе места подтверждалось последний раз (visits.member_at).
func memberAt(t *testing.T, address string, userID int64, placeID string) time.Time {
	t.Helper()
	var at time.Time
	scan(t, address, "SELECT member_at FROM telegram.visits WHERE user_id = $1 AND place_id = $2",
		[]any{userID, placeID}, &at)
	return at
}

// ageVisits отодвигает все отметки посещений на сутки назад.
func ageVisits(t *testing.T, address string) {
	t.Helper()
	conn := connect(t, address)
	if code := exec(t, conn, `UPDATE telegram.visits SET first_at = first_at - interval '1 day',
		last_at = last_at - interval '1 day', member_at = member_at - interval '1 day'`); code != "" {
		t.Fatalf("сдвиг отметок: %s", code)
	}
}

func TestVisitTouchesMemberAt(t *testing.T) {
	// Открытие места дверью — и подтверждение членства: дверь пускает только участника беседы.
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000002, FirstName: "Анна"}, unrevoked()); err != nil {
		t.Fatal(err)
	}
	if err := s.Visit(ctx, 8000000002, place.ID, unrevoked()); err != nil {
		t.Fatalf("Visit: %v", err)
	}
	_, last, _ := visitAt(t, address, 8000000002, place.ID)
	if at := memberAt(t, address, 8000000002, place.ID); !at.Equal(last) {
		t.Fatalf("первое открытие: member_at %s, ждали время открытия %s", at, last)
	}
	ageVisits(t, address)
	if err := s.Visit(ctx, 8000000002, place.ID, unrevoked()); err != nil {
		t.Fatalf("второй Visit: %v", err)
	}
	_, touched, _ := visitAt(t, address, 8000000002, place.ID)
	if at := memberAt(t, address, 8000000002, place.ID); !at.Equal(touched) || !at.After(last.Add(-24*time.Hour)) {
		t.Fatalf("второе открытие: member_at %s, ждали время открытия %s", at, touched)
	}
}

func TestConfirmMemberTouchesWholeChat(t *testing.T) {
	// Telegram подтвердил, что человек в беседе, — подтверждены все его посещения в её местах, и только они; время
	// открытия подтверждение не двигает (порядок бесед в хабе — по открытиям).
	s, address := migratedAt(t)
	ctx := t.Context()
	var places [3]store.Place
	for i, at := range [][2]int64{{-100, 0}, {-100, 7}, {-200, 0}} {
		place, _, err := s.EnsurePlace(ctx, at[0], at[1])
		if err != nil {
			t.Fatal(err)
		}
		places[i] = place
	}
	for _, user := range []int64{8000000002, 8000000003} {
		if _, err := s.EnsureIdentity(ctx, store.Person{UserID: user, FirstName: "Человек"}, unrevoked()); err != nil {
			t.Fatal(err)
		}
		for _, place := range places {
			if err := s.Visit(ctx, user, place.ID, unrevoked()); err != nil {
				t.Fatal(err)
			}
		}
	}
	ageVisits(t, address)
	// before — подтверждения до вызова: у каждого посещения своё.
	type visit struct {
		user  int64
		place string
	}
	before := map[visit]time.Time{}
	for _, user := range []int64{8000000002, 8000000003} {
		for _, place := range places {
			before[visit{user, place.ID}] = memberAt(t, address, user, place.ID)
		}
	}
	_, opened, _ := visitAt(t, address, 8000000002, places[0].ID)

	if err := s.ConfirmMember(ctx, 8000000002, -100); err != nil {
		t.Fatalf("ConfirmMember: %v", err)
	}
	for at, old := range before {
		got := memberAt(t, address, at.user, at.place)
		if at.user == 8000000002 && at.place != places[2].ID {
			if !got.After(old.Add(time.Hour)) {
				t.Errorf("место беседы: member_at %s, ждали свежее прежнего %s", got, old)
			}
			continue
		}
		if !got.Equal(old) {
			t.Errorf("место другой беседы или посещение другого человека: member_at %s, ждали прежнее %s", got, old)
		}
	}
	if _, last, _ := visitAt(t, address, 8000000002, places[0].ID); !last.Equal(opened) {
		t.Errorf("подтверждение сдвинуло last_at: %s → %s", opened, last)
	}
	// Беседа без посещений и незнакомый человек — не ошибка и не новые строки.
	if err := s.ConfirmMember(ctx, 8000000002, -300); err != nil {
		t.Fatalf("ConfirmMember без посещений: %v", err)
	}
	if err := s.ConfirmMember(ctx, 8000000099, -100); err != nil {
		t.Fatalf("ConfirmMember незнакомца: %v", err)
	}
	var count int
	scan(t, address, "SELECT count(*) FROM telegram.visits", nil, &count)
	if count != 6 {
		t.Fatalf("строк посещений %d, ждали 6", count)
	}
}

func TestDropChatVisits(t *testing.T) {
	// Telegram ответил, что человек не в беседе: его посещения в её местах стираются — беседа пропадает из его хаба.
	s, address := migratedAt(t)
	ctx := t.Context()
	var places [3]store.Place
	for i, at := range [][2]int64{{-100, 0}, {-100, 7}, {-200, 0}} {
		place, _, err := s.EnsurePlace(ctx, at[0], at[1])
		if err != nil {
			t.Fatal(err)
		}
		places[i] = place
	}
	for _, user := range []int64{8000000002, 8000000003} {
		if _, err := s.EnsureIdentity(ctx, store.Person{UserID: user, FirstName: "Человек"}, unrevoked()); err != nil {
			t.Fatal(err)
		}
		for _, place := range places {
			if err := s.Visit(ctx, user, place.ID, unrevoked()); err != nil {
				t.Fatal(err)
			}
		}
	}

	if err := s.DropChatVisits(ctx, 8000000002, -100); err != nil {
		t.Fatalf("DropChatVisits: %v", err)
	}
	for i, want := range []bool{false, false, true} {
		if _, _, found := visitAt(t, address, 8000000002, places[i].ID); found != want {
			t.Errorf("место %d: посещение есть — %v, ждали %v", i+1, found, want)
		}
	}
	for i, place := range places {
		if _, _, found := visitAt(t, address, 8000000003, place.ID); !found {
			t.Errorf("место %d: стёрто посещение другого человека", i+1)
		}
	}
	// Повтор, беседа без посещений и незнакомый человек — не ошибка.
	for _, at := range [][2]int64{{8000000002, -100}, {8000000002, -300}, {8000000099, -100}} {
		if err := s.DropChatVisits(ctx, at[0], at[1]); err != nil {
			t.Fatalf("DropChatVisits(повтор или пусто): %v", err)
		}
	}
	// Человек и места остались: стираются только посещения.
	if _, found, err := s.Person(ctx, 8000000002); err != nil || !found {
		t.Fatalf("человек после стирания посещений: %v, %v", found, err)
	}
	if got := placesOf(t, address, -100); got != 2 {
		t.Fatalf("мест беседы %d, ждали 2", got)
	}
}
