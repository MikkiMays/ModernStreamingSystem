package store_test

import (
	"bytes"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Запись по доказательству (шаг 5, Ruling 33): личность и посещение пишутся от имени человека по его initData или
// сессии и в той же транзакции проверяют, не отозвано ли выданное в тот момент.

// freeKey — ключ отзыва, под которым тесты ничего не отзывают.
var freeKey = bytes.Repeat([]byte{0x01}, 32)

// unrevoked — доказательство, которое никто не отзывал: с ним тесты заводят людей и посещения.
func unrevoked() store.Issue { return store.Issue{UserKey: freeKey, At: time.Now()} }

// waitsForLocks ждёт, пока на замках в базе теста не встанут n запросов.
func waitsForLocks(t *testing.T, address string, n int) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		if count(t, address, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`) >= n {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("на замках не встали %d запроса за 20 с", n)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// peopleRows, visitRows — сколько строк человека и его посещений в учёте.
func peopleRows(t *testing.T, address string, userID int64) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.people WHERE user_id = $1", userID)
}

func visitRows(t *testing.T, address string, userID int64) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.visits WHERE user_id = $1", userID)
}

func TestEnsureIdentityRefusesRevokedIssue(t *testing.T) {
	// Личность заводится по initData. Человек удалил данные после его выдачи — ErrRevoked, и строки человека не
	// остаётся; выданное в миг отзыва — тоже отозвано, позже — нет; отзыв — у человека, чужой ключ он не трогает.
	s, address := migratedAt(t)
	ctx := t.Context()
	before := time.Now().Truncate(time.Microsecond)
	if err := s.Revoke(ctx, annaKey, before); err != nil {
		t.Fatal(err)
	}
	anna := store.Person{UserID: annaID, FirstName: "Анна", Username: "anna", LanguageCode: "ru"}
	for name, issued := range map[string]time.Time{
		"за час до отзыва":   before.Add(-time.Hour),
		"за секунду":         before.Add(-time.Second),
		"в миг отзыва":       before,
		"без времени выдачи": {},
	} {
		identity, err := s.EnsureIdentity(ctx, anna, store.Issue{UserKey: annaKey, At: issued})
		if !errors.Is(err, store.ErrRevoked) || identity != nil {
			t.Fatalf("%s: EnsureIdentity = %x, %v; ждали ErrRevoked", name, identity, err)
		}
		if got := peopleRows(t, address, annaID); got != 0 {
			t.Fatalf("%s: отозванное доказательство завело человека (%d строк)", name, got)
		}
	}
	// Чужой ключ того же времени — не отозван.
	if _, err := s.EnsureIdentity(ctx, store.Person{UserID: borisID, FirstName: "Борис"},
		store.Issue{UserKey: borisKey, At: before.Add(-time.Hour)}); err != nil {
		t.Fatalf("чужой ключ: %v", err)
	}
	// Выдано после отзыва — человек открыл Cord заново.
	fresh := store.Issue{UserKey: annaKey, At: before.Add(time.Second)}
	identity, err := s.EnsureIdentity(ctx, anna, fresh)
	if err != nil || len(identity) != store.IdentitySize {
		t.Fatalf("после отзыва: %x, %v", identity, err)
	}
	// Человек есть, а пришло прежнее доказательство (запрос, начатый до стирания): профиль не правится, личность не
	// отдаётся.
	stale := store.Issue{UserKey: annaKey, At: before.Add(-time.Second)}
	got, err := s.EnsureIdentity(ctx, store.Person{UserID: annaID, FirstName: "Прежняя", Username: "old"}, stale)
	if !errors.Is(err, store.ErrRevoked) || got != nil {
		t.Fatalf("прежнее доказательство при новом человеке: %x, %v; ждали ErrRevoked", got, err)
	}
	if person, _, found, err := s.Identity(ctx, annaID); err != nil || !found || person != anna {
		t.Fatalf("после отозванной записи человек %+v, %v, %v; ждали прежнего %+v", person, found, err, anna)
	}
	// Ключ не той длины — ошибка программы, а не «не отозвано».
	if _, err := s.EnsureIdentity(ctx, store.Person{UserID: veraID, FirstName: "Вера"},
		store.Issue{UserKey: []byte("короткий"), At: time.Now()}); err == nil || errors.Is(err, store.ErrRevoked) {
		t.Fatalf("короткий ключ: %v, ждали ошибку", err)
	}
	if got := peopleRows(t, address, veraID); got != 0 {
		t.Fatalf("с негодным ключом человек записан (%d строк)", got)
	}
}

// heldErase запускает «Удалить мои данные» Анны и останавливает его посреди транзакции: строка человека уже под его
// замком, а стирание картинки ждёт соединения теста, что держит её строку. release отпускает картинку — стирание
// доходит до конца; done — его итог.
func heldErase(t *testing.T, s *store.Store, address string, now time.Time) (release func(), done chan error) {
	t.Helper()
	put(t, s, store.MediaPerson, strconv.FormatInt(annaID, 10), "AQADanna", "image/jpeg", jpeg)
	conn := connect(t, address)
	for _, sql := range []string{"BEGIN",
		"SELECT 1 FROM telegram.media WHERE kind = 'person' AND ref = '8000000002' FOR UPDATE"} {
		if code := exec(t, conn, sql); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	done = make(chan error, 1)
	go func() { done <- s.Erase(t.Context(), annaID, annaKey, at(now)) }()
	waitsForLocks(t, address, 1)
	return func() {
		t.Helper()
		if code := exec(t, conn, "COMMIT"); code != "" {
			t.Fatalf("COMMIT: %s", code)
		}
	}, done
}

// finished — итог вызова, что шёл в своей горутине: не дольше 20 с.
func finished(t *testing.T, what string, done chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(20 * time.Second):
		t.Fatalf("%s: не закончилось за 20 с", what)
		return nil
	}
}

func TestEnsureIdentityDuringEraseIsRefused(t *testing.T) {
	// Ruling 33, настоящее чередование: «Удалить мои данные» идёт (строка человека под его замком), а запрос двери,
	// прошедший проверку отзыва раньше, доходит до записи личности. Запись ждёт стирания на строке человека,
	// дожидается его фиксации — и отказывает: проверка отзыва стоит в той же транзакции после записи. Без неё вставка
	// завела бы только что стёртого человека заново.
	s, address := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: annaID, FirstName: "Анна", Username: "anna"}
	was := identified(t, s, anna)
	now := time.Now().Truncate(time.Microsecond)
	issued := store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)}
	release, erased := heldErase(t, s, address, now)

	asked := make(chan error, 1)
	go func() {
		_, err := s.EnsureIdentity(ctx, anna, issued)
		asked <- err
	}()
	// Стирание ждёт картинку, запись личности — стирание.
	waitsForLocks(t, address, 2)
	release()
	if err := finished(t, "стирание", erased); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if err := finished(t, "запись личности", asked); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("запись личности, ждавшая стирание: %v; ждали ErrRevoked", err)
	}
	if got := peopleRows(t, address, annaID); got != 0 {
		t.Fatalf("стёртый человек заведён заново (%d строк)", got)
	}
	// То же доказательство после стирания — отказ; выданное позже — новый человек с новой личностью.
	if _, err := s.EnsureIdentity(ctx, anna, issued); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("прежнее доказательство после стирания: %v", err)
	}
	again, err := s.EnsureIdentity(ctx, anna, store.Issue{UserKey: annaKey, At: now.Add(time.Second)})
	if err != nil || bytes.Equal(again, was) {
		t.Fatalf("после стирания: %v, личность прежняя — %v", err, bytes.Equal(again, was))
	}
}

func TestEnsureIdentityBeforeEraseIsErased(t *testing.T) {
	// Обратный порядок: запись личности взяла строку человека первой (правит профиль), стирание ждёт её — и стирает
	// человека вместе с этой правкой. Исход один: после «Удалить мои данные» человека нет.
	s, address := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: annaID, FirstName: "Анна"}
	identified(t, s, anna)
	now := time.Now().Truncate(time.Microsecond)
	// Запись личности в полёте изображает соединение теста: строка человека под замком правки.
	conn := connect(t, address)
	for _, sql := range []string{"BEGIN",
		"UPDATE telegram.people SET first_name = 'Аня' WHERE user_id = 8000000002"} {
		if code := exec(t, conn, sql); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	erased := make(chan error, 1)
	go func() { erased <- s.Erase(ctx, annaID, annaKey, at(now)) }()
	waitsForLocks(t, address, 1)
	if code := exec(t, conn, "COMMIT"); code != "" {
		t.Fatalf("COMMIT: %s", code)
	}
	if err := finished(t, "стирание", erased); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if got := peopleRows(t, address, annaID); got != 0 {
		t.Fatalf("после стирания человек остался (%d строк)", got)
	}
}

func TestVisitRefusesRevokedIssue(t *testing.T) {
	// Посещение пишется по сессии или initData. Человек удалил данные и открыл Cord заново — он новый: запрос по
	// прежнему доказательству (ждал Telegram, пока шло стирание) посещения ему не оставляет — внешний ключ такую
	// запись пропустил бы, человек-то снова есть.
	s, address := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: annaID, FirstName: "Анна"}
	identified(t, s, anna)
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "group", Title: "Беседа",
		Status: store.ChatActive}); err != nil {
		t.Fatal(err)
	}
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Truncate(time.Microsecond)
	stale := store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)}
	if err := s.Visit(ctx, annaID, place.ID, stale); err != nil {
		t.Fatalf("посещение до стирания: %v", err)
	}
	if err := s.Erase(ctx, annaID, annaKey, at(now)); err != nil {
		t.Fatal(err)
	}
	fresh := store.Issue{UserKey: annaKey, At: now.Add(time.Second)}
	if _, err := s.EnsureIdentity(ctx, anna, fresh); err != nil {
		t.Fatalf("открыл Cord заново: %v", err)
	}
	for name, issue := range map[string]store.Issue{
		"выдано до стирания":    stale,
		"выдано в миг стирания": {UserKey: annaKey, At: now},
	} {
		if err := s.Visit(ctx, annaID, place.ID, issue); !errors.Is(err, store.ErrRevoked) {
			t.Fatalf("%s: Visit = %v; ждали ErrRevoked", name, err)
		}
		if got := visitRows(t, address, annaID); got != 0 {
			t.Fatalf("%s: новому человеку записано посещение (%d строк)", name, got)
		}
	}
	// Новое доказательство — посещение есть; прежнее поверх него времени открытия не двигает.
	if err := s.Visit(ctx, annaID, place.ID, fresh); err != nil {
		t.Fatalf("посещение нового человека: %v", err)
	}
	run(t, address, "UPDATE telegram.visits SET last_at = '2026-01-01', member_at = '2026-01-01' WHERE user_id = $1",
		annaID)
	if err := s.Visit(ctx, annaID, place.ID, stale); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("прежнее доказательство поверх посещения: %v", err)
	}
	if got := count(t, address, `SELECT count(*) FROM telegram.visits WHERE user_id = $1 AND last_at = '2026-01-01'
		AND member_at = '2026-01-01'`, annaID); got != 1 {
		t.Fatal("отозванное доказательство сдвинуло время посещения")
	}
	// Чужой ключ и негодный ключ.
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	if err := s.Visit(ctx, borisID, place.ID, store.Issue{UserKey: borisKey, At: now.Add(-time.Hour)}); err != nil {
		t.Fatalf("чужой ключ: %v", err)
	}
	if err := s.Visit(ctx, borisID, place.ID, store.Issue{At: now}); err == nil || errors.Is(err, store.ErrRevoked) {
		t.Fatalf("без ключа: %v, ждали ошибку", err)
	}
}

func TestVisitDuringEraseIsRefused(t *testing.T) {
	// Настоящее чередование: стирание идёт (строка человека под его замком), запись посещения ждёт её по внешнему
	// ключу и после фиксации стирания отказывает — человека нет (23503) или доказательство отозвано. Посещения не
	// остаётся.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "group", Title: "Беседа",
		Status: store.ChatActive}); err != nil {
		t.Fatal(err)
	}
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Truncate(time.Microsecond)
	release, erased := heldErase(t, s, address, now)
	visited := make(chan error, 1)
	go func() {
		visited <- s.Visit(ctx, annaID, place.ID, store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)})
	}()
	waitsForLocks(t, address, 2)
	release()
	if err := finished(t, "стирание", erased); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	err = finished(t, "посещение", visited)
	var pg *pgconn.PgError
	if !errors.Is(err, store.ErrRevoked) && !(errors.As(err, &pg) && pg.Code == foreignKey) {
		t.Fatalf("посещение, ждавшее стирание: %v; ждали ErrRevoked или отказ внешнего ключа", err)
	}
	if got := visitRows(t, address, annaID); got != 0 {
		t.Fatalf("после стирания посещений %d", got)
	}
}
