package store_test

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Полка аккаунта (шаг 6): встречи, сохранённые человеком, вошедшим через Telegram.

// room — номер встречи n в тестах: UUID, как у ядра.
func room(n int) string { return fmt.Sprintf("0f8fad5b-d9cb-469f-a165-%012d", n) }

// seen — встреча n с названием и кодом, какими её назвало ядро.
func seen(n int) store.ShelfSeen {
	return store.ShelfSeen{RoomID: room(n), Title: fmt.Sprintf("Встреча %d", n), Code: fmt.Sprintf("код-%d", n)}
}

// shelved кладёт встречи на полку человека в момент now (без названий); отказ роняет тест.
func shelved(t *testing.T, s *store.Store, userID int64, now time.Time, rooms ...string) {
	t.Helper()
	list := make([]store.ShelfSeen, len(rooms))
	for i, id := range rooms {
		list[i] = store.ShelfSeen{RoomID: id}
	}
	if _, _, err := s.ShelfPut(t.Context(), userID, list, now, unrevoked()); err != nil {
		t.Fatalf("ShelfPut: %v", err)
	}
}

// shelf — полка человека по порядку.
func shelf(t *testing.T, s *store.Store, userID int64) []store.ShelfRow {
	t.Helper()
	list, err := s.Shelf(t.Context(), userID)
	if err != nil {
		t.Fatalf("Shelf: %v", err)
	}
	return list
}

// shelfIDs — номера встреч полки человека по порядку.
func shelfIDs(t *testing.T, s *store.Store, userID int64) []string {
	t.Helper()
	ids := []string{}
	for _, row := range shelf(t, s, userID) {
		ids = append(ids, row.RoomID)
	}
	return ids
}

// shelfRows — сколько строк полки у человека прямо в базе; shelfCount — то же ответом учёта.
func shelfRows(t *testing.T, address string, userID int64) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.shelf WHERE user_id = $1", userID)
}

func shelfCount(t *testing.T, s *store.Store, userID int64) int {
	t.Helper()
	n, err := s.ShelfCount(t.Context(), userID)
	if err != nil {
		t.Fatalf("ShelfCount: %v", err)
	}
	return n
}

// utc — строка полки с временами в UTC: так её можно сравнить с ожидаемой целиком (время теста — moment).
func utc(row store.ShelfRow) store.ShelfRow {
	row.SavedAt, row.EnteredAt = row.SavedAt.UTC(), row.EnteredAt.UTC()
	return row
}

// edit правит строку полки и возвращает её (времена — в UTC); её нет — тест падает.
func edit(t *testing.T, s *store.Store, userID int64, roomID string, pinned *bool, alias *string) store.ShelfRow {
	t.Helper()
	row, found, err := s.ShelfEdit(t.Context(), userID, roomID, pinned, alias)
	if err != nil || !found {
		t.Fatalf("ShelfEdit = %+v, %v, %v; ждали строку", row, found, err)
	}
	return utc(row)
}

func TestShelfPutIsIdempotentAndCapped(t *testing.T) {
	// Звезда вошедшего кладёт встречу на полку аккаунта. Повтор той же встречи — не ошибка: строка остаётся прежней и
	// узнаёт свежие название и код. На полке не больше ShelfMax встреч: лишняя — ErrShelfFull, и не записано ничего.
	if store.ShelfMax != 500 {
		t.Fatalf("ShelfMax = %d, ждали 500", store.ShelfMax)
	}
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	start := moment()

	rows, added, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(1)}, start, unrevoked())
	want := store.ShelfRow{RoomID: room(1), SavedAt: start, EnteredAt: start, Title: "Встреча 1", Code: "код-1"}
	if err != nil || added != 1 || len(rows) != 1 || utc(rows[0]) != want {
		t.Fatalf("первая звезда: %+v, %d, %v; ждали одну новую строку %+v", rows, added, err, want)
	}
	// Человек закрепил встречу и назвал по-своему; повтор звезды часом позже этого не трогает, как и времени.
	yes, alias := true, "Планёрка"
	edit(t, s, annaID, room(1), &yes, &alias)
	rows, added, err = s.ShelfPut(ctx, annaID,
		[]store.ShelfSeen{{RoomID: room(1), Title: "Новое название", Code: "новый-код"}}, start.Add(time.Hour),
		unrevoked())
	want = store.ShelfRow{RoomID: room(1), SavedAt: start, EnteredAt: start, Pinned: true, Alias: "Планёрка",
		Title: "Новое название", Code: "новый-код"}
	if err != nil || added != 0 || len(rows) != 1 || utc(rows[0]) != want {
		t.Fatalf("повтор звезды: %+v, %d, %v; ждали прежнюю строку с новым названием %+v", rows, added, err, want)
	}
	// Повтор в одном запросе — одна строка; ответ — в порядке запроса, прежние и новые вместе. Номер встречи
	// прописными — та же встреча.
	rows, added, err = s.ShelfPut(ctx, annaID,
		[]store.ShelfSeen{seen(2), seen(1), seen(2), {RoomID: strings.ToUpper(room(3))}}, start, unrevoked())
	if err != nil || added != 2 || len(rows) != 3 || rows[0].RoomID != room(2) || rows[1].RoomID != room(1) ||
		rows[2].RoomID != room(3) || !rows[1].Pinned || rows[1].Title != "Встреча 1" || rows[2].Title != "" {
		t.Fatalf("три встречи с повтором: %+v, %d, %v", rows, added, err)
	}
	if n := shelfCount(t, s, annaID); n != 3 {
		t.Fatalf("на полке %d встреч, ждали 3", n)
	}
	// Пустой запрос — ничего; не UUID — ошибка, и рядом стоящая встреча не записана.
	if rows, added, err := s.ShelfPut(ctx, annaID, nil, start, unrevoked()); err != nil || added != 0 || len(rows) != 0 {
		t.Fatalf("пустой запрос: %+v, %d, %v", rows, added, err)
	}
	if _, _, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(4), {RoomID: "не-встреча"}}, start,
		unrevoked()); err == nil || errors.Is(err, store.ErrShelfFull) || errors.Is(err, store.ErrRevoked) {
		t.Fatalf("номер встречи не UUID: %v; ждали ошибку", err)
	}
	if n := shelfCount(t, s, annaID); n != 3 {
		t.Fatalf("после негодного запроса на полке %d встреч, ждали 3", n)
	}

	// До предела без одной — одним запросом (перенос полки устройства).
	bulk := []store.ShelfSeen{}
	for n := 4; n < store.ShelfMax; n++ {
		bulk = append(bulk, seen(n))
	}
	if _, added, err := s.ShelfPut(ctx, annaID, bulk, start, unrevoked()); err != nil || added != len(bulk) {
		t.Fatalf("наполнение полки: %d, %v; ждали %d новых", added, err, len(bulk))
	}
	if n := shelfCount(t, s, annaID); n != store.ShelfMax-1 {
		t.Fatalf("на полке %d встреч, ждали %d", n, store.ShelfMax-1)
	}
	// Две новые не помещаются — не записана ни одна, и прежняя, шедшая тем же запросом, названия не сменила.
	_, _, err = s.ShelfPut(ctx, annaID, []store.ShelfSeen{{RoomID: room(2), Title: "Не записано"}, seen(500), seen(501)},
		start, unrevoked())
	if !errors.Is(err, store.ErrShelfFull) {
		t.Fatalf("две лишние встречи: %v; ждали ErrShelfFull", err)
	}
	if n := shelfRows(t, address, annaID); n != store.ShelfMax-1 {
		t.Fatalf("после отказа на полке %d встреч, ждали %d", n, store.ShelfMax-1)
	}
	if row := edit(t, s, annaID, room(2), nil, nil); row.Title != "Встреча 2" {
		t.Fatalf("отказ ErrShelfFull сменил название прежней встречи: %+v", row)
	}
	// Пятисотая помещается, пятьсот первая — нет; повтор лежащей на полной полке — не ошибка.
	if _, added, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(500)}, start, unrevoked()); err != nil ||
		added != 1 {
		t.Fatalf("пятисотая встреча: %d, %v", added, err)
	}
	if _, _, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(501)}, start, unrevoked()); !errors.Is(err,
		store.ErrShelfFull) {
		t.Fatalf("пятьсот первая встреча: %v; ждали ErrShelfFull", err)
	}
	rows, added, err = s.ShelfPut(ctx, annaID, []store.ShelfSeen{{RoomID: room(500), Title: "Та же"}}, start,
		unrevoked())
	if err != nil || added != 0 || len(rows) != 1 || rows[0].Title != "Та же" {
		t.Fatalf("повтор встречи на полной полке: %+v, %d, %v; ждали обновлённую строку без ошибки", rows, added, err)
	}
	if n := shelfCount(t, s, annaID); n != store.ShelfMax {
		t.Fatalf("на полке %d встреч, ждали %d", n, store.ShelfMax)
	}
	// Убрал одну — место есть. Предел — у каждого свой: полка Бориса пуста.
	if err := s.ShelfDrop(ctx, annaID, room(7)); err != nil {
		t.Fatal(err)
	}
	if _, added, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(501)}, start, unrevoked()); err != nil ||
		added != 1 {
		t.Fatalf("встреча на освободившееся место: %d, %v", added, err)
	}
	if _, added, err := s.ShelfPut(ctx, borisID, []store.ShelfSeen{seen(501)}, start, unrevoked()); err != nil ||
		added != 1 {
		t.Fatalf("встреча на полку Бориса при полной полке Анны: %d, %v", added, err)
	}
}

func TestShelfPutKeepsKnownTitle(t *testing.T) {
	// Решение контролёра 8: повтор звезды без названия или кода (ядро его не назвало) известных не стирает — главная
	// без ядра показывает полку по последним известным. Названное — заменяет; у новой строки пустое — пусто.
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	start := moment()
	if _, _, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(1), seen(2)}, start, unrevoked()); err != nil {
		t.Fatal(err)
	}
	rows, added, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{{RoomID: room(1)},
		{RoomID: room(2), Title: "Новое название"}, {RoomID: room(3)}}, start.Add(time.Hour), unrevoked())
	if err != nil || added != 1 || len(rows) != 3 {
		t.Fatalf("повтор без названий: %+v, %d, %v", rows, added, err)
	}
	if rows[0].Title != "Встреча 1" || rows[0].Code != "код-1" {
		t.Fatalf("пустые название и код стёрли известные: %+v", rows[0])
	}
	if rows[1].Title != "Новое название" || rows[1].Code != "код-2" {
		t.Fatalf("названное заменяет, неназванное остаётся: %+v", rows[1])
	}
	if rows[2].Title != "" || rows[2].Code != "" {
		t.Fatalf("новая строка без названия: %+v", rows[2])
	}
	if row := edit(t, s, annaID, room(1), nil, nil); row.Title != "Встреча 1" || row.Code != "код-1" {
		t.Fatalf("в учёте: %+v", row)
	}
}

func TestShelfPutRevoked(t *testing.T) {
	// Запись на полку идёт по доказательству (сессия сайта). Человек удалил данные позже его выдачи — ErrRevoked без
	// записи; человека в учёте нет — тот же отказ, а не сбой внешнего ключа.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	before := moment()
	if err := s.Revoke(ctx, annaKey, before); err != nil {
		t.Fatal(err)
	}
	stale := store.Issue{UserKey: annaKey, At: before.Add(-time.Minute)}
	if _, _, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(1)}, before, stale); !errors.Is(err,
		store.ErrRevoked) {
		t.Fatalf("запись по отозванному: %v; ждали ErrRevoked", err)
	}
	if n := shelfRows(t, address, annaID); n != 0 {
		t.Fatalf("отозванное доказательство оставило %d строк полки", n)
	}
	fresh := store.Issue{UserKey: annaKey, At: before.Add(time.Second)}
	if _, added, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(1)}, before, fresh); err != nil || added != 1 {
		t.Fatalf("запись после отзыва: %d, %v", added, err)
	}
	if _, _, err := s.ShelfPut(ctx, borisID, []store.ShelfSeen{seen(1)}, before,
		store.Issue{UserKey: borisKey, At: before}); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("полка человеку, которого нет в учёте: %v; ждали ErrRevoked", err)
	}
	if _, _, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(2)}, before,
		store.Issue{UserKey: []byte("короткий"), At: before}); err == nil || errors.Is(err, store.ErrRevoked) {
		t.Fatalf("короткий ключ отзыва: %v", err)
	}
}

func TestShelfPutDuringEraseIsRefused(t *testing.T) {
	// Настоящее чередование: «Удалить мои данные» идёт, а звезда, нажатая раньше (ядро уже связало личность), доходит
	// до записи на полку. Запись ждёт стирания на строке человека и отказывает ErrRevoked: строки полки без человека
	// не остаётся, и вызывающий отвязывает личность в ядре.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	shelved(t, s, annaID, now, room(1))
	issued := store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)}
	release, erased := heldErase(t, s, address, now)

	put := make(chan error, 1)
	go func() {
		_, _, err := s.ShelfPut(t.Context(), annaID, []store.ShelfSeen{seen(2)}, now, issued)
		put <- err
	}()
	// Стирание ждёт картинку, запись на полку — стирание.
	waitsForLocks(t, address, 2)
	release()
	if err := finished(t, "стирание", erased); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if err := finished(t, "запись на полку", put); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("запись на полку, ждавшая стирание: %v; ждали ErrRevoked", err)
	}
	if n := count(t, address, "SELECT count(*) FROM telegram.shelf"); n != 0 {
		t.Fatalf("после стирания на полке %d строк", n)
	}
}

func TestShelfPutsAtOnceKeepTheCap(t *testing.T) {
	// Звёзды одного человека разом (две вкладки, перенос и звезда): на полке всё равно не больше ShelfMax — записи идут
	// по очереди на строке человека.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	bulk := []store.ShelfSeen{}
	for n := 1; n < store.ShelfMax; n++ {
		bulk = append(bulk, seen(n))
	}
	if _, _, err := s.ShelfPut(t.Context(), annaID, bulk, now, unrevoked()); err != nil {
		t.Fatal(err)
	}
	const extra = 6
	errs := make([]error, extra)
	var wg sync.WaitGroup
	for i := range extra {
		wg.Go(func() {
			_, _, errs[i] = s.ShelfPut(t.Context(), annaID, []store.ShelfSeen{seen(1000 + i)}, now, unrevoked())
		})
	}
	wg.Wait()
	done, full := 0, 0
	for i, err := range errs {
		switch {
		case err == nil:
			done++
		case errors.Is(err, store.ErrShelfFull):
			full++
		default:
			t.Errorf("звезда %d: %v", i, err)
		}
	}
	if done != 1 || full != extra-1 {
		t.Fatalf("на последнее место: записано %d, отказано %d; ждали 1 и %d", done, full, extra-1)
	}
	if n := shelfRows(t, address, annaID); n != store.ShelfMax {
		t.Fatalf("на полке %d встреч, ждали %d", n, store.ShelfMax)
	}
}

func TestShelfOrder(t *testing.T) {
	// Порядок полки аккаунта: закреплённые, затем по последнему входу, свежие первыми. Своего порядка и групп нет.
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	start := moment()
	shelved(t, s, annaID, start, room(1))
	shelved(t, s, annaID, start.Add(time.Minute), room(2))
	shelved(t, s, annaID, start.Add(2*time.Minute), room(3), room(4))
	shelved(t, s, borisID, start, room(9), room(1))
	order := func(what string, want ...int) {
		t.Helper()
		ids := make([]string, len(want))
		for i, n := range want {
			ids[i] = room(n)
		}
		if got := shelfIDs(t, s, annaID); !slices.Equal(got, ids) {
			t.Fatalf("%s: полка %v, ждали %v", what, got, ids)
		}
	}
	// Только что сохранённая считается только что посещённой; сохранённые разом — по номеру.
	order("после сохранения", 3, 4, 2, 1)

	enter := func(n int, at time.Time) {
		t.Helper()
		if err := s.ShelfEntered(ctx, annaID, room(n), at); err != nil {
			t.Fatalf("ShelfEntered: %v", err)
		}
	}
	enter(1, start.Add(time.Hour))
	order("после входа в давнюю", 1, 3, 4, 2)
	enter(2, start.Add(2*time.Hour))
	order("после второго входа", 2, 1, 3, 4)
	// Вход, записанный отставшими часами, назад встречу не двигает; вход в чужую или убранную — ничего не заводит.
	enter(2, start.Add(-time.Hour))
	enter(9, start.Add(3*time.Hour))
	order("после входа отставшими часами", 2, 1, 3, 4)
	if list := shelf(t, s, annaID); !list[0].EnteredAt.Equal(start.Add(2*time.Hour)) || !list[0].SavedAt.Equal(
		start.Add(time.Minute)) {
		t.Fatalf("строка после входов: %+v; ждали вход через два часа, а сохранение — прежнее", list[0])
	}

	yes, no := true, false
	edit(t, s, annaID, room(4), &yes, nil)
	order("закреплённая — первой", 4, 2, 1, 3)
	edit(t, s, annaID, room(3), &yes, nil)
	order("две закреплённые — по входу", 3, 4, 2, 1)
	enter(4, start.Add(4*time.Hour))
	order("вход в закреплённую", 4, 3, 2, 1)
	edit(t, s, annaID, room(4), &no, nil)
	order("открепили", 3, 4, 2, 1)
	// Полка Бориса — своя: закрепы и входы Анны её не трогают.
	if got, want := shelfIDs(t, s, borisID), []string{room(1), room(9)}; !slices.Equal(got, want) {
		t.Fatalf("полка Бориса %v, ждали %v", got, want)
	}
}

func TestShelfEditNoteDrop(t *testing.T) {
	// Своё название и закреп — правка одной строки; название и код встречи — последние известные от ядра; «Убрать из
	// аккаунта» стирает строку.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	start := moment()
	if _, _, err := s.ShelfPut(ctx, annaID, []store.ShelfSeen{seen(1), seen(2), seen(3)}, start, unrevoked()); err != nil {
		t.Fatal(err)
	}
	shelved(t, s, borisID, start, room(1))

	// Без правок — строка как есть.
	want := store.ShelfRow{RoomID: room(1), SavedAt: start, EnteredAt: start, Title: "Встреча 1", Code: "код-1"}
	if row := edit(t, s, annaID, room(1), nil, nil); row != want {
		t.Fatalf("строка без правок: %+v, ждали %+v", row, want)
	}
	yes, alias, none := true, "Планёрка по вторникам", ""
	want.Alias = alias
	if row := edit(t, s, annaID, room(1), nil, &alias); row != want {
		t.Fatalf("своё название: %+v, ждали %+v", row, want)
	}
	want.Pinned = true
	if row := edit(t, s, annaID, room(1), &yes, nil); row != want {
		t.Fatalf("закреп не тронул своё название: %+v, ждали %+v", row, want)
	}
	want.Alias = ""
	if row := edit(t, s, annaID, room(1), nil, &none); row != want {
		t.Fatalf("пустое своё название снимает его: %+v, ждали %+v", row, want)
	}
	// 80 знаков — можно (знаки, а не байты), 81 — ошибка, и строка прежняя.
	long := strings.Repeat("я", 80)
	if row := edit(t, s, annaID, room(1), nil, &long); row.Alias != long {
		t.Fatalf("своё название в 80 знаков: %+v", row)
	}
	longer := long + "я"
	for name, bad := range map[string]string{"81 знак": longer, "нулевой байт": "План\x00", "не UTF-8": "План\xff"} {
		if _, _, err := s.ShelfEdit(ctx, annaID, room(1), &yes, &bad); !errors.Is(err, store.ErrShelfAlias) {
			t.Fatalf("своё название (%s): %v; ждали ErrShelfAlias", name, err)
		}
	}
	if row := edit(t, s, annaID, room(1), nil, nil); row.Alias != long || !row.Pinned {
		t.Fatalf("после отказа строка %+v; ждали прежнее название и закреп", row)
	}
	// Строки нет (чужая встреча, не встреча, чужой человек) — false без ошибки.
	for name, id := range map[string]string{"встречи нет на полке": room(9), "не UUID": "не-встреча"} {
		if row, found, err := s.ShelfEdit(ctx, annaID, id, &yes, &alias); err != nil || found {
			t.Fatalf("%s: ShelfEdit = %+v, %v, %v; ждали false", name, row, found, err)
		}
	}
	if row := edit(t, s, borisID, room(1), nil, nil); row.Pinned || row.Alias != "" {
		t.Fatalf("правка Анны задела полку Бориса: %+v", row)
	}

	// Название и код — последние известные от ядра: правятся у лежащих, о прочих — ничего; закреп и времена целы.
	if err := s.ShelfNote(ctx, annaID, []store.ShelfSeen{
		{RoomID: room(1), Title: "Новая планёрка", Code: "новый-код"},
		{RoomID: room(2), Title: "", Code: "код-2"},
		{RoomID: room(8), Title: "Чужая", Code: "чужой"},
		{RoomID: "не-встреча", Title: "Мусор"},
	}); err != nil {
		t.Fatalf("ShelfNote: %v", err)
	}
	want = store.ShelfRow{RoomID: room(1), SavedAt: start, EnteredAt: start, Pinned: true, Alias: long,
		Title: "Новая планёрка", Code: "новый-код"}
	if row := edit(t, s, annaID, room(1), nil, nil); row != want {
		t.Fatalf("после ответа ядра: %+v, ждали %+v", row, want)
	}
	if row := edit(t, s, annaID, room(2), nil, nil); row.Title != "" || row.Code != "код-2" {
		t.Fatalf("встреча без названия: %+v", row)
	}
	if row := edit(t, s, annaID, room(3), nil, nil); row.Title != "Встреча 3" {
		t.Fatalf("встреча, о которой ядро не говорило: %+v", row)
	}
	if n := shelfRows(t, address, annaID); n != 3 {
		t.Fatalf("ответ ядра о чужой встрече завёл строку: на полке %d, ждали 3", n)
	}
	if row := edit(t, s, borisID, room(1), nil, nil); row.Title != "" {
		t.Fatalf("ответ ядра Анне сменил название на полке Бориса: %+v", row)
	}
	// Тот же ответ ещё раз — без ошибки и без записи: главная спрашивает ядро каждым опросом, а строка, которой
	// нечего менять, не переписывается (версия строки в базе прежняя). Пустой ответ и человек вне учёта — ничего.
	version := func() string {
		t.Helper()
		var xmin string
		scan(t, address, "SELECT xmin::text FROM telegram.shelf WHERE user_id = $1 AND room_id = $2::uuid",
			[]any{annaID, room(2)}, &xmin)
		return xmin
	}
	was := version()
	if err := s.ShelfNote(ctx, annaID, []store.ShelfSeen{{RoomID: room(2), Code: "код-2"},
		{RoomID: room(1), Title: "Новая планёрка", Code: "новый-код"}}); err != nil {
		t.Fatal(err)
	}
	if now := version(); now != was {
		t.Fatalf("ответ ядра без новостей переписал строку полки: версия %s, была %s", now, was)
	}
	if err := s.ShelfNote(ctx, annaID, nil); err != nil {
		t.Fatal(err)
	}
	if err := s.ShelfNote(ctx, veraID, []store.ShelfSeen{seen(1)}); err != nil {
		t.Fatal(err)
	}

	// ShelfHas и «Убрать из аккаунта».
	for id, want := range map[string]bool{room(1): true, room(3): true, room(9): false, "не-встреча": false,
		strings.ToUpper(room(1)): true} {
		if has, err := s.ShelfHas(ctx, annaID, id); err != nil || has != want {
			t.Fatalf("ShelfHas(%s) = %v, %v; ждали %v", id, has, err, want)
		}
	}
	if err := s.ShelfDrop(ctx, annaID, room(2), room(9), "не-встреча", room(3)); err != nil {
		t.Fatalf("ShelfDrop: %v", err)
	}
	if got := shelfIDs(t, s, annaID); !slices.Equal(got, []string{room(1)}) {
		t.Fatalf("после «Убрать из аккаунта» полка %v, ждали одну встречу", got)
	}
	if n := shelfCount(t, s, annaID); n != 1 {
		t.Fatalf("ShelfCount = %d, ждали 1", n)
	}
	// Повтор, пустой список и человек вне учёта — без ошибки; полка Бориса цела.
	for _, ids := range [][]string{{room(2)}, nil} {
		if err := s.ShelfDrop(ctx, annaID, ids...); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.ShelfDrop(ctx, veraID, room(1)); err != nil {
		t.Fatal(err)
	}
	if n := shelfCount(t, s, borisID); n != 1 {
		t.Fatalf("на полке Бориса %d встреч, ждали 1", n)
	}
	if n := shelfCount(t, s, veraID); n != 0 {
		t.Fatalf("полка человека вне учёта: %d", n)
	}
}

func TestRoomPlaces(t *testing.T) {
	// Встреча полки, привязанная к беседе, открывается дорогой двери беседы (членство), а в списке аккаунта не
	// повторяется: учёт называет место её действующей привязки. Снятая привязка не в счёт.
	s, _ := migratedAt(t)
	ctx := t.Context()
	places := func(rooms ...string) map[string]string {
		t.Helper()
		got, err := s.RoomPlaces(ctx, rooms)
		if err != nil {
			t.Fatalf("RoomPlaces: %v", err)
		}
		return got
	}
	first := boundPlace(t, s, -100, room(1))
	second := boundPlace(t, s, -200, room(2))
	revoked := boundPlace(t, s, -300, room(3))
	if _, err := s.RevokeBinding(ctx, revoked.PlaceID, room(3), store.RevokedOwner); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{room(1): first.PlaceID, room(2): second.PlaceID}
	if got := places(room(1), room(2), room(3), room(4), room(1)); !maps.Equal(got, want) {
		t.Fatalf("места встреч %v, ждали %v", got, want)
	}
	// Отвязанную встречу привязали к другому месту — названо новое.
	topic, _, err := s.EnsurePlace(ctx, -100, 7)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind(ctx, store.Binding{PlaceID: topic.ID, RoomID: room(3), Title: "Тема", Method: store.BoundCode,
		BoundBy: annaID}); err != nil {
		t.Fatal(err)
	}
	if got := places(room(3)); !maps.Equal(got, map[string]string{room(3): topic.ID}) {
		t.Fatalf("место перепривязанной встречи %v, ждали %s", got, topic.ID)
	}
	// Ни одной встречи и ни одной привязанной — пустой ответ, не nil: по нему спрашивают без проверки.
	for _, rooms := range [][]string{nil, {}, {room(4), room(5)}} {
		if got := places(rooms...); got == nil || len(got) != 0 {
			t.Fatalf("места встреч %v для %v, ждали пустой ответ", got, rooms)
		}
	}
}
