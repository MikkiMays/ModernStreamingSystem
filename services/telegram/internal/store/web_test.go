package store_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Учёт входа на сайте (шаг 6): попытки входа и сессии устройств. Хэши попытки и сессии в тестах — tokenOf(n), хэш
// якоря браузера — guestOf(n): по 32 байта, как SHA-256 у службы.

// day — сутки.
const day = 24 * time.Hour

// moment — «сейчас» теста с точностью базы (микросекунды), в UTC: время, записанное в учёт, читается тем же.
func moment() time.Time { return time.Now().UTC().Truncate(time.Microsecond) }

// attempt — попытка входа n, начатая в момент now.
func attempt(n int, now time.Time) store.WebLogin {
	return store.WebLogin{StateHash: tokenOf(n), BindingHash: guestOf(n), Verifier: "verifier", Nonce: "nonce",
		ReturnTo: "home", ExpiresAt: now.Add(store.WebLoginTTL)}
}

// started — когда начата попытка login, если её срок — обычный (WebLoginTTL).
func started(login store.WebLogin) time.Time { return login.ExpiresAt.Add(-store.WebLoginTTL) }

// startLogin заводит попытку входа в момент её начала; отказ роняет тест.
func startLogin(t *testing.T, s *store.Store, login store.WebLogin) {
	t.Helper()
	if err := s.StartWebLogin(t.Context(), login, started(login)); err != nil {
		t.Fatalf("StartWebLogin: %v", err)
	}
}

// takeLogin забирает попытку входа n якорем binding в момент now.
func takeLogin(t *testing.T, s *store.Store, n, binding int, now time.Time) (store.WebLogin, bool) {
	t.Helper()
	login, found, err := s.TakeWebLogin(t.Context(), tokenOf(n), guestOf(binding), now)
	if err != nil {
		t.Fatalf("TakeWebLogin: %v", err)
	}
	return login, found
}

// openSession открывает человеку сессию n в момент now; отказ роняет тест.
func openSession(t *testing.T, s *store.Store, userID int64, n int, now time.Time) {
	t.Helper()
	if err := s.OpenWebSession(t.Context(), tokenOf(n), userID, now, unrevoked()); err != nil {
		t.Fatalf("OpenWebSession %d: %v", n, err)
	}
}

// session — сессия n в момент now.
func session(t *testing.T, s *store.Store, n int, now time.Time) (store.WebSession, bool) {
	t.Helper()
	got, found, err := s.WebSession(t.Context(), tokenOf(n), now)
	if err != nil {
		t.Fatalf("WebSession %d: %v", n, err)
	}
	return got, found
}

// sessionRows, loginRows — сколько сессий у человека и сколько попыток входа в учёте.
func sessionRows(t *testing.T, address string, userID int64) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.web_sessions WHERE user_id = $1", userID)
}

func loginRows(t *testing.T, address string) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.web_logins")
}

func TestWebLoginIsTakenOnce(t *testing.T) {
	// Попытка входа одноразовая: возврат от Telegram забирает её одной командой, и второй возврат с тем же `state`
	// её уже не находит. Забирает её только браузер, начавший вход (якорь из его cookie): чужой, зная `state`, попытку
	// не гасит. Через 10 минут попытки нет.
	if store.WebLoginTTL != 10*time.Minute {
		t.Fatalf("WebLoginTTL = %s, ждали 10 минут", store.WebLoginTTL)
	}
	s, address := migratedAt(t)
	now := moment()
	want := store.WebLogin{StateHash: tokenOf(1), BindingHash: guestOf(1), Verifier: "проверочная-строка",
		Nonce: "одноразовое-слово", ReturnTo: "settings", ExpiresAt: now.Add(store.WebLoginTTL)}
	startLogin(t, s, want)

	// Чужой браузер (другой якорь) и чужой `state` попытку не находят — и не гасят.
	if got, found := takeLogin(t, s, 1, 2, now); found {
		t.Fatalf("попытку забрал чужой якорь: %+v", got)
	}
	if got, found := takeLogin(t, s, 2, 1, now); found {
		t.Fatalf("попытку забрал чужой state: %+v", got)
	}
	got, found := takeLogin(t, s, 1, 1, now.Add(time.Minute))
	if !found || !bytes.Equal(got.StateHash, want.StateHash) || !bytes.Equal(got.BindingHash, want.BindingHash) ||
		got.Verifier != want.Verifier || got.Nonce != want.Nonce || got.ReturnTo != want.ReturnTo ||
		!got.ExpiresAt.Equal(want.ExpiresAt) {
		t.Fatalf("TakeWebLogin = %+v, %v; ждали %+v", got, found, want)
	}
	if got, found := takeLogin(t, s, 1, 1, now.Add(time.Minute)); found {
		t.Fatalf("попытка забрана второй раз: %+v", got)
	}
	if rows := loginRows(t, address); rows != 0 {
		t.Fatalf("после входа в учёте %d попыток, ждали ни одной", rows)
	}

	// Просроченная: в миг срока и позже её нет, секундой раньше — есть.
	startLogin(t, s, attempt(3, now))
	for _, late := range []time.Duration{store.WebLoginTTL, store.WebLoginTTL + time.Second, 24 * time.Hour} {
		if got, found := takeLogin(t, s, 3, 3, now.Add(late)); found {
			t.Fatalf("попытка забрана через %s после начала: %+v", late, got)
		}
	}
	if _, found := takeLogin(t, s, 3, 3, now.Add(store.WebLoginTTL-time.Second)); !found {
		t.Fatal("попытка не найдена за секунду до срока")
	}
}

func TestWebLoginRefusesBadAttempt(t *testing.T) {
	// Куда вернуть после входа — слово из списка, а не адрес; хэши — ровно 32 байта; проверочная строка, одноразовое
	// слово и срок обязательны. Негодная попытка — ошибка, и строки нет.
	s, address := migratedAt(t)
	now := moment()
	for name, spoil := range map[string]func(*store.WebLogin){
		"адрес вместо слова":     func(l *store.WebLogin) { l.ReturnTo = "https://example.org/" },
		"без слова возврата":     func(l *store.WebLogin) { l.ReturnTo = "" },
		"короткий хэш state":     func(l *store.WebLogin) { l.StateHash = l.StateHash[:31] },
		"без хэша якоря":         func(l *store.WebLogin) { l.BindingHash = nil },
		"без проверочной строки": func(l *store.WebLogin) { l.Verifier = "" },
		"без одноразового слова": func(l *store.WebLogin) { l.Nonce = "" },
		"без срока":              func(l *store.WebLogin) { l.ExpiresAt = time.Time{} },
	} {
		login := attempt(1, now)
		spoil(&login)
		if err := s.StartWebLogin(t.Context(), login, now); err == nil {
			t.Errorf("%s: попытка принята", name)
		}
	}
	if rows := loginRows(t, address); rows != 0 {
		t.Fatalf("негодные попытки оставили %d строк", rows)
	}
	// Хэш не той длины у возврата — ошибка программы, а не «попытки нет».
	if _, _, err := s.TakeWebLogin(t.Context(), tokenOf(1)[:8], guestOf(1), now); err == nil {
		t.Error("короткий хэш state у возврата: ошибки нет")
	}
	if _, _, err := s.TakeWebLogin(t.Context(), tokenOf(1), nil, now); err == nil {
		t.Error("возврат без хэша якоря: ошибки нет")
	}
	// Вторая попытка с тем же `state` — отказ базы, первая цела.
	startLogin(t, s, attempt(1, now))
	if err := s.StartWebLogin(t.Context(), attempt(1, now), now); err == nil {
		t.Error("вторая попытка с тем же state принята")
	}
	if _, found := takeLogin(t, s, 1, 1, now); !found {
		t.Fatal("первая попытка пропала после отказа второй")
	}
}

func TestStartWebLoginChecksExpiry(t *testing.T) {
	// Срок попытки — позже «сейчас» и не дальше WebLoginTTL: попытка без будущего или на сутки вперёд — ошибка
	// программы, и строки нет (preflight шага 6, Ruling 8 проверки задачи 4).
	s, address := migratedAt(t)
	now := moment()
	for n, c := range []struct {
		name    string
		expires time.Time
	}{
		{"срок — сейчас", now},
		{"срок в прошлом", now.Add(-time.Second)},
		{"срок дальше 10 минут", now.Add(store.WebLoginTTL + time.Microsecond)},
		{"срок через сутки", now.Add(24 * time.Hour)},
		{"срок — начало счёта лет", time.Unix(0, 0)},
	} {
		login := attempt(n+1, now) // у каждой свой state: отказ — от срока, а не от повтора
		login.ExpiresAt = c.expires
		if err := s.StartWebLogin(t.Context(), login, now); err == nil {
			t.Errorf("%s: попытка принята", c.name)
		}
	}
	if rows := loginRows(t, address); rows != 0 {
		t.Fatalf("попытки с негодным сроком оставили %d строк", rows)
	}
	// Края годного: через микросекунду и ровно через WebLoginTTL.
	for n, expires := range []time.Time{now.Add(time.Microsecond), now.Add(store.WebLoginTTL)} {
		login := attempt(n+10, now)
		login.ExpiresAt = expires
		if err := s.StartWebLogin(t.Context(), login, now); err != nil {
			t.Errorf("срок %s от начала: %v", expires.Sub(now), err)
		}
	}
}

func TestWebLoginIsNotPrinted(t *testing.T) {
	// Попытка входа, случайно напечатанная fmt, slog или encoding/json, не выдаёт ни проверочной строки PKCE, ни
	// одноразового слова, ни хэшей: с проверочной строкой и перехваченным кодом вход заканчивает чужой.
	login := store.WebLogin{StateHash: bytes.Repeat([]byte{0xA1}, 32), BindingHash: bytes.Repeat([]byte{0xB2}, 32),
		Verifier: "verifier-VERIFIER-fake", Nonce: "nonce-NONCE-fake", ReturnTo: "settings",
		ExpiresAt: time.Unix(1_800_000_000, 0).UTC()}
	hidden := []string{login.Verifier, login.Nonce, "a1a1a1", "b2b2b2", "A1A1A1", "B2B2B2", "161 161", "178 178",
		"oaGhoa", "srKysr"}
	var texts []string
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%d", "%x"} {
		texts = append(texts, fmt.Sprintf(verb, login), fmt.Sprintf(verb, &login),
			fmt.Sprintf(verb, struct{ Login store.WebLogin }{login}))
	}
	raw, err := json.Marshal(struct{ Login store.WebLogin }{login})
	if err != nil {
		t.Fatal(err)
	}
	texts = append(texts, string(raw))
	for _, handler := range []func(*bytes.Buffer) slog.Handler{
		func(b *bytes.Buffer) slog.Handler { return slog.NewJSONHandler(b, nil) },
		func(b *bytes.Buffer) slog.Handler { return slog.NewTextHandler(b, nil) },
	} {
		var out bytes.Buffer
		log := slog.New(handler(&out))
		log.Info("попытка", "login", login, "pointer", &login, "any", any(login))
		log.Info("попытка", slog.Any("group", struct{ Login store.WebLogin }{login}))
		texts = append(texts, out.String())
	}
	for _, text := range texts {
		for _, secret := range hidden {
			if strings.Contains(text, secret) {
				t.Fatalf("в выводе попытки входа видно скрываемое (%q): %s", secret, text)
			}
		}
	}
	// Что видно — куда вернуть и срок: по ним попытку узнают в журнале.
	if text := fmt.Sprint(login); !strings.Contains(text, "settings") {
		t.Fatalf("в выводе попытки нет слова возврата: %s", text)
	}
}

func TestPruneWebLogins(t *testing.T) {
	s, address := migratedAt(t)
	now := moment()
	startLogin(t, s, attempt(1, now.Add(-store.WebLoginTTL-time.Second))) // истекла секунду назад
	startLogin(t, s, attempt(2, now.Add(-store.WebLoginTTL)))             // истекает в этот миг
	startLogin(t, s, attempt(3, now.Add(-store.WebLoginTTL+time.Minute))) // ещё минуту жива
	if err := s.PruneWebLogins(t.Context(), now); err != nil {
		t.Fatalf("PruneWebLogins: %v", err)
	}
	if rows := loginRows(t, address); rows != 1 {
		t.Fatalf("после чистки %d попыток, ждали одну живую", rows)
	}
	if _, found := takeLogin(t, s, 3, 3, now); !found {
		t.Fatal("чистка унесла живую попытку")
	}
}

func TestWebSessionLifetime(t *testing.T) {
	// Сессия устройства живёт 30 суток без захода и 180 суток всего. Заход продлевает её, но запись — не чаще раза в
	// час: тогда же обёртка ставит cookie заново (Renewed).
	if store.WebSessionIdle != 30*day || store.WebSessionMax != 180*day || store.WebSessionsPerPerson != 10 {
		t.Fatalf("сроки сессии: %s без захода, %s всего, %d устройств; ждали 30 и 180 суток, 10 устройств",
			store.WebSessionIdle, store.WebSessionMax, store.WebSessionsPerPerson)
	}
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	start := moment()

	// Без захода: на 29-е сутки жива, в миг срока и на 31-е — мертва (и заход её не оживляет).
	openSession(t, s, annaID, 1, start)
	openSession(t, s, annaID, 2, start)
	got, found := session(t, s, 1, start.Add(29*day))
	if !found || got.UserID != annaID || !got.CreatedAt.Equal(start) {
		t.Fatalf("на 29-е сутки: %+v, %v; ждали сессию Анны от %s", got, found, start)
	}
	for _, late := range []time.Duration{30 * day, 30*day + time.Second, 31 * day} {
		if got, found := session(t, s, 2, start.Add(late)); found {
			t.Fatalf("через %s без захода сессия жива: %+v", late, got)
		}
	}
	if _, found := session(t, s, 2, start.Add(time.Minute)); !found {
		t.Fatal("сессия, которую спросили после срока, стёрта: стирает её чистка, а не чтение")
	}

	// Заходы раз в неделю: каждый продлевает на 30 суток, но не дальше 180 суток от входа.
	openSession(t, s, annaID, 3, start)
	for week := 1; week <= 25; week++ {
		now := start.Add(time.Duration(week) * 7 * day)
		want := now.Add(store.WebSessionIdle)
		if limit := start.Add(store.WebSessionMax); want.After(limit) {
			want = limit
		}
		got, found := session(t, s, 3, now)
		if !found || !got.Renewed || !got.ExpiresAt.Equal(want) || !got.CreatedAt.Equal(start) {
			t.Fatalf("неделя %d: %+v, %v; ждали продление до %s", week, got, found, want)
		}
	}
	if got, found := session(t, s, 3, start.Add(180*day-time.Second)); !found ||
		!got.ExpiresAt.Equal(start.Add(180*day)) {
		t.Fatalf("за секунду до 180 суток: %+v, %v; ждали живую со сроком в 180 суток", got, found)
	}
	for _, late := range []time.Duration{180 * day, 180*day + time.Second, 181 * day} {
		if got, found := session(t, s, 3, start.Add(late)); found {
			t.Fatalf("через %s от входа сессия жива: %+v", late, got)
		}
	}

	// Запись захода — не чаще раза в час.
	openSession(t, s, annaID, 4, start)
	for _, step := range []struct {
		after   time.Duration
		renewed bool
		seen    time.Duration
	}{
		{0, false, 0},
		{30 * time.Minute, false, 0},
		{time.Hour, false, 0}, // ровно час — ещё не «старше часа»
		{time.Hour + time.Second, true, time.Hour + time.Second},
		{time.Hour + 2*time.Second, false, time.Hour + time.Second},
		{2 * time.Hour, false, time.Hour + time.Second},
		{2*time.Hour + 2*time.Second, true, 2*time.Hour + 2*time.Second},
	} {
		got, found := session(t, s, 4, start.Add(step.after))
		want := start.Add(step.seen).Add(store.WebSessionIdle)
		if !found || got.Renewed != step.renewed || !got.ExpiresAt.Equal(want) {
			t.Fatalf("заход через %s: %+v, %v; ждали Renewed = %v и срок %s", step.after, got, found, step.renewed,
				want)
		}
	}
	var seen time.Time
	scan(t, address, "SELECT seen_at FROM telegram.web_sessions WHERE token_hash = $1", []any{tokenOf(4)}, &seen)
	if want := start.Add(2*time.Hour + 2*time.Second); !seen.Equal(want) {
		t.Fatalf("seen_at = %s, ждали время последнего записанного захода %s", seen, want)
	}

	// Неизвестная сессия и хэш не той длины.
	if got, found := session(t, s, 99, start); found {
		t.Fatalf("неизвестная сессия найдена: %+v", got)
	}
	if _, _, err := s.WebSession(t.Context(), []byte("короткий"), start); err == nil {
		t.Fatal("хэш сессии не той длины: ошибки нет")
	}
}

func TestCloseWebSession(t *testing.T) {
	// «Выйти» гасит вход только на этом устройстве; повтор ничего не ломает.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	openSession(t, s, annaID, 1, now)
	openSession(t, s, annaID, 2, now)
	for range 2 {
		if err := s.CloseWebSession(t.Context(), tokenOf(1)); err != nil {
			t.Fatalf("CloseWebSession: %v", err)
		}
	}
	if got, found := session(t, s, 1, now); found {
		t.Fatalf("закрытая сессия жива: %+v", got)
	}
	if _, found := session(t, s, 2, now); !found || sessionRows(t, address, annaID) != 1 {
		t.Fatal("«Выйти» на одном устройстве погасило вход на другом")
	}
}

func TestPruneWebSessions(t *testing.T) {
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	openSession(t, s, annaID, 1, now.Add(-store.WebSessionIdle-time.Second)) // истекла секунду назад
	openSession(t, s, annaID, 2, now.Add(-store.WebSessionIdle))             // истекает в этот миг
	openSession(t, s, annaID, 3, now.Add(-store.WebSessionIdle+time.Minute)) // ещё минуту жива
	if err := s.PruneWebSessions(t.Context(), now); err != nil {
		t.Fatalf("PruneWebSessions: %v", err)
	}
	if rows := sessionRows(t, address, annaID); rows != 1 {
		t.Fatalf("после чистки %d сессий, ждали одну живую", rows)
	}
	if _, found := session(t, s, 3, now); !found {
		t.Fatal("чистка унесла живую сессию")
	}
}

func TestEleventhDeviceDropsOldest(t *testing.T) {
	// У человека не больше десяти устройств: одиннадцатое вытесняет самое давнее. Чужие сессии не в счёт.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	start := moment()
	openSession(t, s, borisID, 100, start.Add(-time.Hour))
	for n := 1; n <= store.WebSessionsPerPerson; n++ {
		openSession(t, s, annaID, n, start.Add(time.Duration(n)*time.Minute))
	}
	now := start.Add(time.Hour)
	for n := 1; n <= store.WebSessionsPerPerson; n++ {
		if _, found := session(t, s, n, now); !found {
			t.Fatalf("десять устройств: сессии %d нет", n)
		}
	}
	openSession(t, s, annaID, 11, now)
	if got, found := session(t, s, 1, now); found {
		t.Fatalf("самое давнее устройство осталось после одиннадцатого: %+v", got)
	}
	for n := 2; n <= 11; n++ {
		if _, found := session(t, s, n, now); !found {
			t.Fatalf("после одиннадцатого устройства пропала сессия %d", n)
		}
	}
	if rows := sessionRows(t, address, annaID); rows != store.WebSessionsPerPerson {
		t.Fatalf("у Анны %d сессий, ждали %d", rows, store.WebSessionsPerPerson)
	}
	if _, found := session(t, s, 100, now); !found {
		t.Fatal("одиннадцатое устройство Анны вытеснило сессию Бориса")
	}
	// Вход с часами, отставшими от прежних сессий (вторая служба при выкатке), не вытесняет сам себя.
	openSession(t, s, annaID, 12, start.Add(-time.Hour))
	if _, found := session(t, s, 12, start); !found {
		t.Fatal("сессия, открытая отставшими часами, вытеснена тем же входом")
	}
	if rows := sessionRows(t, address, annaID); rows != store.WebSessionsPerPerson {
		t.Fatalf("после входа с отставшими часами у Анны %d сессий, ждали %d", rows, store.WebSessionsPerPerson)
	}
}

func TestExpiredSessionsTakeNoDevicePlace(t *testing.T) {
	// Истёкшая сессия места среди десяти не занимает: иначе одиннадцатый вход вытеснил бы живое устройство (самое
	// давнее по входу), оставив мёртвые строки.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	start := moment()
	for n := 1; n <= store.WebSessionsPerPerson; n++ {
		openSession(t, s, annaID, n, start.Add(time.Duration(n)*time.Minute))
	}
	// Первым устройством заходят на 20-е сутки — оно живо до 50-х; остальные девять истекают на 30-е.
	if got, found := session(t, s, 1, start.Add(20*day)); !found || !got.Renewed {
		t.Fatalf("заход на 20-е сутки: %+v, %v", got, found)
	}
	now := start.Add(40 * day)
	openSession(t, s, annaID, 11, now)
	if _, found := session(t, s, 1, now); !found {
		t.Fatal("живое устройство вытеснено, хотя девять сессий истекли")
	}
	if rows := sessionRows(t, address, annaID); rows != 2 {
		t.Fatalf("у Анны %d сессий, ждали две: живую прежнюю и новую", rows)
	}
}

func TestDevicesAtOnceKeepTheLimit(t *testing.T) {
	// Несколько входов одного человека разом (вкладки, две службы при выкатке): устройств всё равно не больше десяти —
	// входы идут по очереди на строке человека.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	start := moment()
	for n := 1; n <= store.WebSessionsPerPerson; n++ {
		openSession(t, s, annaID, n, start.Add(time.Duration(n)*time.Second))
	}
	const extra = 6
	errs := make([]error, extra)
	var wg sync.WaitGroup
	for i := range extra {
		wg.Go(func() {
			errs[i] = s.OpenWebSession(t.Context(), tokenOf(100+i), annaID, start.Add(time.Hour), unrevoked())
		})
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("вход %d: %v", i, err)
		}
	}
	if rows := sessionRows(t, address, annaID); rows != store.WebSessionsPerPerson {
		t.Fatalf("после входов разом у Анны %d сессий, ждали %d", rows, store.WebSessionsPerPerson)
	}
	for i := range extra {
		if _, found := session(t, s, 100+i, start.Add(time.Hour)); !found {
			t.Fatalf("новая сессия %d вытеснена", i)
		}
	}
}

func TestOpenWebSessionRevoked(t *testing.T) {
	// Сессия открывается по доказательству входа (время выдачи токена Telegram). Человек удалил данные позже — отказ,
	// и строки нет; вошёл заново после удаления — сессия есть. Человека в учёте нет — тот же отказ, а не сбой
	// внешнего ключа.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	before := moment()
	if err := s.Revoke(ctx, annaKey, before); err != nil {
		t.Fatal(err)
	}
	for name, issued := range map[string]time.Time{
		"за час до отзыва": before.Add(-time.Hour),
		"в миг отзыва":     before,
	} {
		err := s.OpenWebSession(ctx, tokenOf(1), annaID, before, store.Issue{UserKey: annaKey, At: issued})
		if !errors.Is(err, store.ErrRevoked) {
			t.Fatalf("%s: OpenWebSession = %v, ждали ErrRevoked", name, err)
		}
		if rows := sessionRows(t, address, annaID); rows != 0 {
			t.Fatalf("%s: отозванное доказательство оставило %d сессий", name, rows)
		}
	}
	fresh := store.Issue{UserKey: annaKey, At: before.Add(time.Second)}
	if err := s.OpenWebSession(ctx, tokenOf(1), annaID, before, fresh); err != nil {
		t.Fatalf("после отзыва: %v", err)
	}
	// Отозванный вход не вытесняет прежние устройства: вся запись откатывается.
	for n := 2; n <= store.WebSessionsPerPerson; n++ {
		if err := s.OpenWebSession(ctx, tokenOf(n), annaID, before.Add(time.Duration(n)*time.Second), fresh); err != nil {
			t.Fatal(err)
		}
	}
	stale := store.Issue{UserKey: annaKey, At: before.Add(-time.Second)}
	if err := s.OpenWebSession(ctx, tokenOf(11), annaID, before.Add(time.Hour), stale); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("одиннадцатый вход по отозванному: %v", err)
	}
	if _, found := session(t, s, 1, before.Add(time.Hour)); !found || sessionRows(t, address, annaID) != 10 {
		t.Fatal("отозванный вход вытеснил прежнее устройство")
	}
	// Человека нет в учёте.
	err := s.OpenWebSession(ctx, tokenOf(20), borisID, before, store.Issue{UserKey: borisKey, At: before})
	if !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("сессия человеку, которого нет в учёте: %v; ждали ErrRevoked", err)
	}
	// Негодные хэш и ключ — ошибка программы.
	if err := s.OpenWebSession(ctx, tokenOf(21)[:5], annaID, before, fresh); err == nil ||
		errors.Is(err, store.ErrRevoked) {
		t.Fatalf("короткий хэш сессии: %v", err)
	}
	if err := s.OpenWebSession(ctx, tokenOf(21), annaID, before,
		store.Issue{UserKey: []byte("короткий"), At: before}); err == nil || errors.Is(err, store.ErrRevoked) {
		t.Fatalf("короткий ключ отзыва: %v", err)
	}
}

func TestOpenWebSessionDuringEraseIsRefused(t *testing.T) {
	// Настоящее чередование: «Удалить мои данные» идёт (строка человека под его замком), а возврат от Telegram,
	// начатый раньше, доходит до записи сессии. Запись ждёт стирания на строке человека, дожидается его — и
	// отказывает ErrRevoked: человека больше нет. Без замка строки человека вставка упала бы на внешнем ключе.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	openSession(t, s, annaID, 1, now.Add(-time.Hour))
	issued := store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)}
	release, erased := heldErase(t, s, address, now)

	opened := make(chan error, 1)
	go func() { opened <- s.OpenWebSession(t.Context(), tokenOf(2), annaID, now, issued) }()
	// Стирание ждёт картинку, запись сессии — стирание.
	waitsForLocks(t, address, 2)
	release()
	if err := finished(t, "стирание", erased); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if err := finished(t, "запись сессии", opened); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("запись сессии, ждавшая стирание: %v; ждали ErrRevoked", err)
	}
	if rows := count(t, address, "SELECT count(*) FROM telegram.web_sessions"); rows != 0 {
		t.Fatalf("после стирания в учёте %d сессий", rows)
	}
}

func TestEraseDropsWebSessionsAndShelf(t *testing.T) {
	// Review Focus 3: «Удалить мои данные» в Mini App, пока сайт открыт. Той же транзакцией, что стирает человека,
	// уходят его сессии на всех устройствах и вся полка аккаунта: сайт на следующем же запросе — «не вошёл». Чужое
	// цело.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	now := moment()
	openSession(t, s, annaID, 1, now)
	openSession(t, s, annaID, 2, now)
	openSession(t, s, borisID, 3, now)
	shelved(t, s, annaID, now, room(1), room(2), room(3))
	shelved(t, s, borisID, now, room(1))
	startLogin(t, s, attempt(50, now))

	if err := s.Erase(ctx, annaID, annaKey, at(now)); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if sessions, rows := sessionRows(t, address, annaID), shelfRows(t, address, annaID); sessions != 0 || rows != 0 {
		t.Fatalf("после «Удалить мои данные»: %d сессий и %d строк полки, ждали ноль и ноль", sessions, rows)
	}
	for n := 1; n <= 2; n++ {
		if got, found := session(t, s, n, now); found {
			t.Fatalf("сессия %d стёртого человека жива: %+v", n, got)
		}
	}
	if list := shelf(t, s, annaID); len(list) != 0 {
		t.Fatalf("полка стёртого человека: %+v", list)
	}
	if has, err := s.ShelfHas(ctx, annaID, room(1)); err != nil || has {
		t.Fatalf("ShelfHas стёртого человека = %v, %v", has, err)
	}
	// Борис цел: и сессия, и полка. Чужая попытка входа — тоже (она ничья, пока вход не кончился).
	if _, found := session(t, s, 3, now); !found {
		t.Fatal("стирание Анны погасило вход Бориса")
	}
	if list := shelf(t, s, borisID); len(list) != 1 || list[0].RoomID != room(1) {
		t.Fatalf("полка Бориса после стирания Анны: %+v", list)
	}
	if rows := loginRows(t, address); rows != 1 {
		t.Fatalf("попыток входа после стирания: %d, ждали одну", rows)
	}
	// Прежняя cookie после нового входа того же человека не оживает: строки её сессии нет.
	identity, err := s.EnsureIdentity(ctx, store.Person{UserID: annaID, FirstName: "Анна"},
		store.Issue{UserKey: annaKey, At: now.Add(time.Second)})
	if err != nil || len(identity) != store.IdentitySize {
		t.Fatalf("новый вход после стирания: %v", err)
	}
	if got, found := session(t, s, 1, now.Add(time.Minute)); found {
		t.Fatalf("прежняя сессия ожила после нового входа: %+v", got)
	}
	if list := shelf(t, s, annaID); len(list) != 0 {
		t.Fatalf("полка вернулась после нового входа: %+v", list)
	}
}
