package store_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Учёт входа по коду устройства (шаг 6.1): приложение Windows или Android заводит код, человек подтверждает его на сайте
// или в Mini App, приложение забирает решение опросом. Хэши в тестах — по 32 байта: секрет опроса — deviceOf(n), хэш
// короткого кода — shortOf(n), ссылочного — linkOf(n).

func deviceOf(n int) []byte {
	return append(bytes.Repeat([]byte{0xD0}, 28), byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
}
func shortOf(n int) []byte {
	return append(bytes.Repeat([]byte{0xD1}, 28), byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
}
func linkOf(n int) []byte {
	return append(bytes.Repeat([]byte{0xD2}, 28), byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
}

// deviceLogin — код устройства n, заведённый в момент now приложением Windows.
func deviceLogin(n int, now time.Time) store.DeviceLogin {
	return store.DeviceLogin{DeviceHash: deviceOf(n), CodeHash: shortOf(n), LinkHash: linkOf(n),
		Client: store.DeviceDesktop, Platform: "Windows", CreatedAt: now, ExpiresAt: now.Add(store.DeviceLoginTTL)}
}

// startDevice заводит код устройства n в момент now; отказ роняет тест.
func startDevice(t *testing.T, s *store.Store, n int, now time.Time) store.DeviceLogin {
	t.Helper()
	login := deviceLogin(n, now)
	if err := s.StartDeviceLogin(t.Context(), login, now); err != nil {
		t.Fatalf("StartDeviceLogin %d: %v", n, err)
	}
	return login
}

// poll — опрос кода n в момент now.
func poll(t *testing.T, s *store.Store, n int, now time.Time) (store.DeviceLogin, bool) {
	t.Helper()
	got, found, err := s.PollDeviceLogin(t.Context(), deviceOf(n), now)
	if err != nil {
		t.Fatalf("PollDeviceLogin %d: %v", n, err)
	}
	return got, found
}

func deviceRows(t *testing.T, address string) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.device_logins")
}

func TestDeviceLoginLifecycle(t *testing.T) {
	// Код заведён; его находят и по короткому, и по ссылочному хэшу; одобрение пишет человека и момент доказательства;
	// опрос забирает решение один раз.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	startDevice(t, s, 1, now)

	for _, link := range []bool{false, true} {
		hash := shortOf(1)
		if link {
			hash = linkOf(1)
		}
		got, found, err := s.DeviceByCode(ctx, hash, link, now.Add(time.Minute))
		if err != nil || !found {
			t.Fatalf("DeviceByCode(link=%v) = %v, %v", link, found, err)
		}
		if got.Client != store.DeviceDesktop || got.Platform != "Windows" || got.State != store.DevicePending ||
			!got.CreatedAt.Equal(now) || !got.ExpiresAt.Equal(now.Add(store.DeviceLoginTTL)) {
			t.Fatalf("DeviceByCode(link=%v): %+v", link, got)
		}
	}
	// Ждёт — опрос отвечает строкой как есть и её не забирает.
	if got, found := poll(t, s, 1, now.Add(time.Minute)); !found || got.State != store.DevicePending {
		t.Fatalf("опрос до решения: %v %+v", found, got)
	}
	proof := now.Add(-time.Hour)
	if err := s.ApproveDeviceLogin(ctx, linkOf(1), true, annaID, store.Issue{UserKey: annaKey, At: proof},
		now.Add(2*time.Minute), time.Time{}); err != nil {
		t.Fatalf("ApproveDeviceLogin: %v", err)
	}
	got, found := poll(t, s, 1, now.Add(3*time.Minute))
	if !found || got.State != store.DeviceApproved || got.UserID != annaID || !got.ProofAt.Equal(proof) {
		t.Fatalf("опрос после одобрения: %v %+v", found, got)
	}
	if got, found := poll(t, s, 1, now.Add(3*time.Minute)); found {
		t.Fatalf("решение забрано дважды: %+v", got)
	}
	if rows := deviceRows(t, address); rows != 0 {
		t.Fatalf("после опроса в учёте %d строк", rows)
	}
}

func TestDeviceLoginDeny(t *testing.T) {
	s, _ := migratedAt(t)
	now := moment()
	startDevice(t, s, 2, now)
	if err := s.DenyDeviceLogin(t.Context(), shortOf(2), false, now); err != nil {
		t.Fatalf("DenyDeviceLogin: %v", err)
	}
	if got, found := poll(t, s, 2, now); !found || got.State != store.DeviceDenied || got.UserID != 0 {
		t.Fatalf("опрос после отказа: %v %+v", found, got)
	}
	if _, found := poll(t, s, 2, now); found {
		t.Fatal("отказ забран дважды")
	}
}

func TestDeviceLoginExpiry(t *testing.T) {
	// В миг ExpiresAt код мёртв: его не находят ни спрос, ни опрос, решить его нельзя.
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	login := startDevice(t, s, 3, now)
	end := login.ExpiresAt
	if _, found, err := s.DeviceByCode(ctx, shortOf(3), false, end); err != nil || found {
		t.Fatalf("истёкший код найден: %v %v", found, err)
	}
	if _, found := poll(t, s, 3, end); found {
		t.Fatal("опрос нашёл истёкший код")
	}
	if err := s.ApproveDeviceLogin(ctx, shortOf(3), false, annaID, unrevoked(), end, time.Time{}); !errors.Is(err,
		store.ErrDeviceGone) {
		t.Fatalf("одобрение истёкшего: %v", err)
	}
	if err := s.DenyDeviceLogin(ctx, shortOf(3), false, end); !errors.Is(err, store.ErrDeviceGone) {
		t.Fatalf("отказ истёкшему: %v", err)
	}
	// Миг раньше — жив.
	if _, found, err := s.DeviceByCode(ctx, shortOf(3), false, end.Add(-time.Microsecond)); err != nil || !found {
		t.Fatalf("живой код не найден: %v %v", found, err)
	}
}

func TestDeviceDecideOnce(t *testing.T) {
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	now := moment()
	startDevice(t, s, 4, now)
	if err := s.ApproveDeviceLogin(ctx, shortOf(4), false, annaID, unrevoked(), now, time.Time{}); err != nil {
		t.Fatalf("первое одобрение: %v", err)
	}
	if err := s.ApproveDeviceLogin(ctx, shortOf(4), false, borisID, unrevoked(), now, time.Time{}); !errors.Is(err,
		store.ErrDeviceGone) {
		t.Fatalf("второе одобрение: %v; ждали ErrDeviceGone", err)
	}
	if err := s.DenyDeviceLogin(ctx, linkOf(4), true, now); !errors.Is(err, store.ErrDeviceGone) {
		t.Fatalf("отказ после одобрения: %v; ждали ErrDeviceGone", err)
	}
	if got, _, _ := s.DeviceByCode(ctx, shortOf(4), false, now); got.State != store.DeviceApproved ||
		got.UserID != annaID {
		t.Fatalf("решение переписано: %+v", got)
	}
}

func TestDeviceTakenHash(t *testing.T) {
	s, _ := migratedAt(t)
	now := moment()
	startDevice(t, s, 5, now)
	twin := deviceLogin(6, now)
	twin.CodeHash = shortOf(5)
	if err := s.StartDeviceLogin(t.Context(), twin, now); !errors.Is(err, store.ErrDeviceTaken) {
		t.Fatalf("тот же короткий код: %v; ждали ErrDeviceTaken", err)
	}
	twin = deviceLogin(7, now)
	twin.LinkHash = linkOf(5)
	if err := s.StartDeviceLogin(t.Context(), twin, now); !errors.Is(err, store.ErrDeviceTaken) {
		t.Fatalf("тот же ссылочный код: %v; ждали ErrDeviceTaken", err)
	}
}

func TestDeviceApproveRevoked(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	now := moment()
	startDevice(t, s, 8, now)
	// Человека нет в учёте — ErrRevoked, строка ждёт.
	if err := s.ApproveDeviceLogin(ctx, shortOf(8), false, annaID, store.Issue{UserKey: annaKey, At: now},
		now, time.Time{}); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("одобрение без человека: %v; ждали ErrRevoked", err)
	}
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	if err := s.Revoke(ctx, annaKey, now); err != nil {
		t.Fatal(err)
	}
	if err := s.ApproveDeviceLogin(ctx, shortOf(8), false, annaID,
		store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)}, now, time.Time{}); !errors.Is(err,
		store.ErrRevoked) {
		t.Fatalf("одобрение отозванным доказательством: %v; ждали ErrRevoked", err)
	}
	if got, found, _ := s.DeviceByCode(ctx, shortOf(8), false, now); !found || got.State != store.DevicePending {
		t.Fatalf("после отказа строка не ждёт: %v %+v", found, got)
	}
	if rows := count(t, address, "SELECT count(*) FROM telegram.device_logins WHERE user_id IS NOT NULL"); rows != 0 {
		t.Fatalf("отозванное одобрение записалось: %d", rows)
	}
}

func TestDeviceEraseCascades(t *testing.T) {
	// «Удалить мои данные» между одобрением и опросом: строка уходит с человеком, опрос её не находит.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	startDevice(t, s, 9, now)
	startDevice(t, s, 10, now)
	if err := s.ApproveDeviceLogin(ctx, shortOf(9), false, annaID, unrevoked(), now, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if err := s.Erase(ctx, annaID, annaKey, at(now.Add(time.Second))); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if _, found := poll(t, s, 9, now.Add(2*time.Second)); found {
		t.Fatal("одобрение стёртого человека пережило «Удалить мои данные»")
	}
	if rows := deviceRows(t, address); rows != 1 {
		t.Fatalf("строк после стирания: %d, ждали одну чужую ждущую", rows)
	}
}

func TestDeviceStartValidates(t *testing.T) {
	s, address := migratedAt(t)
	now := moment()
	cases := map[string]func(l *store.DeviceLogin){
		"секрет не 32 байта":     func(l *store.DeviceLogin) { l.DeviceHash = l.DeviceHash[:31] },
		"короткий не 32 байта":   func(l *store.DeviceLogin) { l.CodeHash = nil },
		"ссылочный не 32 байта":  func(l *store.DeviceLogin) { l.LinkHash = append(l.LinkHash, 0) },
		"клиент не из списка":    func(l *store.DeviceLogin) { l.Client = "web" },
		"платформа длиннее 40":   func(l *store.DeviceLogin) { l.Platform = strings.Repeat("W", 41) },
		"срок не позже начала":   func(l *store.DeviceLogin) { l.ExpiresAt = now },
		"срок дальше 10 минут":   func(l *store.DeviceLogin) { l.ExpiresAt = now.Add(store.DeviceLoginTTL + time.Second) },
		"без времени начала":     func(l *store.DeviceLogin) { l.CreatedAt = time.Time{} },
		"уже решён при создании": func(l *store.DeviceLogin) { l.State = store.DeviceApproved },
	}
	for name, change := range cases {
		login := deviceLogin(20, now)
		change(&login)
		if err := s.StartDeviceLogin(t.Context(), login, now); err == nil {
			t.Fatalf("%s: код принят", name)
		}
	}
	if rows := deviceRows(t, address); rows != 0 {
		t.Fatalf("негодные коды записались: %d", rows)
	}
	android := deviceLogin(21, now)
	android.Client, android.Platform = store.DeviceAndroid, ""
	if err := s.StartDeviceLogin(t.Context(), android, now); err != nil {
		t.Fatalf("Android без платформы: %v", err)
	}
}

func TestDevicePruneAndCancel(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	now := moment()
	startDevice(t, s, 30, now)
	startDevice(t, s, 31, now.Add(-store.DeviceLoginTTL+time.Second))
	if err := s.CancelDeviceLogin(ctx, deviceOf(30)); err != nil {
		t.Fatalf("CancelDeviceLogin: %v", err)
	}
	if err := s.CancelDeviceLogin(ctx, deviceOf(99)); err != nil {
		t.Fatalf("отмена несуществующего: %v", err)
	}
	if _, found, _ := s.DeviceByCode(ctx, shortOf(30), false, now); found {
		t.Fatal("отменённый код найден")
	}
	startDevice(t, s, 32, now)
	if err := s.PruneDeviceLogins(ctx, now.Add(time.Second)); err != nil {
		t.Fatalf("PruneDeviceLogins: %v", err)
	}
	if rows := deviceRows(t, address); rows != 1 {
		t.Fatalf("после чистки строк %d, ждали одну живую", rows)
	}
}

func TestWebLoginReturnDevice(t *testing.T) {
	// Вход на сайте со страницы `/device` возвращает человека туда же: слово `device` учёт принимает.
	s, _ := migratedAt(t)
	now := moment()
	login := attempt(60, now)
	login.ReturnTo = store.WebReturnDevice
	startLogin(t, s, login)
	got, found := takeLogin(t, s, 60, 60, now)
	if !found || got.ReturnTo != store.WebReturnDevice {
		t.Fatalf("попытка с возвратом device: %v %+v", found, got)
	}
}

func TestDeviceLoginStringHidesHashes(t *testing.T) {
	login := deviceLogin(40, moment())
	login.UserID = annaID
	var journal bytes.Buffer
	slog.New(slog.NewJSONHandler(&journal, nil)).Info("x", "login", login, "nested", struct{ L store.DeviceLogin }{login})
	raw, _ := json.Marshal(login)
	for _, text := range []string{fmt.Sprintf("%v", login), fmt.Sprintf("%+v", login), fmt.Sprintf("%#v", login),
		fmt.Sprintf("%x", login), fmt.Sprintf("%v", struct{ L store.DeviceLogin }{login}), journal.String(),
		string(raw)} {
		for _, secret := range [][]byte{login.DeviceHash, login.CodeHash, login.LinkHash} {
			if strings.Contains(text, fmt.Sprintf("%x", secret[:8])) || strings.Contains(text, "208 208 208") ||
				strings.Contains(text, "0xd0") {
				t.Fatalf("в выводе хэш: %s", text)
			}
		}
		if strings.Contains(text, fmt.Sprint(annaID)) {
			t.Fatalf("в выводе номер человека: %s", text)
		}
	}
}

func TestSessionCeilingDoesNotGrow(t *testing.T) {
	// Ревью безопасности шага 6.1: сессия, открытая по одобрению сессией сайта, живёт не дольше одобрившей — иначе
	// вход по коду продлевал бы вход без Telegram сверх 180 суток цепочкой «одобрил сам себе».
	s, _ := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	ceiling := now.Add(10 * day)
	if err := s.OpenWebSessionUntil(t.Context(), tokenOf(70), annaID, now, unrevoked(), ceiling); err != nil {
		t.Fatalf("OpenWebSessionUntil: %v", err)
	}
	got, found := session(t, s, 70, now)
	if !found || !got.ExpiresAt.Equal(ceiling) || !got.Ceiling.Equal(ceiling) {
		t.Fatalf("сессия под потолком: %v %+v; ждали срок и потолок %s", found, got, ceiling)
	}
	// Заходы продлевают — но не дальше потолка.
	for at := now.Add(2 * time.Hour); at.Before(ceiling); at = at.Add(day) {
		got, found = session(t, s, 70, at)
		if !found || got.ExpiresAt.After(ceiling) {
			t.Fatalf("заход %s продлил сессию за потолок: %+v", at, got)
		}
	}
	if _, found := session(t, s, 70, ceiling); found {
		t.Fatal("сессия жива на потолке")
	}
	// Потолок в прошлом — сессии нет вовсе.
	if err := s.OpenWebSessionUntil(t.Context(), tokenOf(71), annaID, now, unrevoked(), now); !errors.Is(err,
		store.ErrSessionCeiling) {
		t.Fatalf("сессия с потолком в прошлом: %v", err)
	}
	// Без потолка — прежние 180 суток.
	openSession(t, s, annaID, 72, now)
	if got, _ := session(t, s, 72, now); !got.Ceiling.Equal(now.Add(store.WebSessionMax)) {
		t.Fatalf("потолок обычной сессии %s", got.Ceiling)
	}
}

func TestDeviceApprovalCarriesCeiling(t *testing.T) {
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	startDevice(t, s, 80, now)
	startDevice(t, s, 81, now)
	ceiling := now.Add(3 * day)
	if err := s.ApproveDeviceLogin(ctx, shortOf(80), false, annaID, unrevoked(), now, ceiling); err != nil {
		t.Fatal(err)
	}
	if got, _ := poll(t, s, 80, now); !got.Ceiling.Equal(ceiling) {
		t.Fatalf("потолок одобрения %s, ждали %s", got.Ceiling, ceiling)
	}
	// Одобрение свежим доказательством (Mini App) — без потолка.
	if err := s.ApproveDeviceLogin(ctx, shortOf(81), false, annaID, unrevoked(), now, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if got, _ := poll(t, s, 81, now); !got.Ceiling.IsZero() {
		t.Fatalf("у свежего одобрения потолок %s", got.Ceiling)
	}
}

func TestCloseAllWebSessions(t *testing.T) {
	// «Выйти везде»: все сессии человека закрыты, одобренный, но не забранный код — тоже, и выданное до этого мига
	// (сессии Mini App, initData, доказательства одобрения) отозвано. Чужое цело.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	now := moment()
	openSession(t, s, annaID, 90, now)
	openSession(t, s, annaID, 91, now)
	openSession(t, s, borisID, 92, now)
	startDevice(t, s, 93, now)
	if err := s.ApproveDeviceLogin(ctx, shortOf(93), false, annaID, unrevoked(), now, time.Time{}); err != nil {
		t.Fatal(err)
	}
	at := now.Add(time.Second)
	if err := s.CloseAllWebSessions(ctx, annaID, annaKey, at); err != nil {
		t.Fatalf("CloseAllWebSessions: %v", err)
	}
	if n := sessionRows(t, address, annaID); n != 0 {
		t.Fatalf("у Анны осталось %d сессий", n)
	}
	if n := sessionRows(t, address, borisID); n != 1 {
		t.Fatalf("у Бориса %d сессий, ждали одну", n)
	}
	if _, found := poll(t, s, 93, at); found {
		t.Fatal("одобренный код пережил «Выйти везде»")
	}
	if !revoked(t, s, annaKey, now) || revoked(t, s, annaKey, at.Add(time.Second)) {
		t.Fatal("отзыв «Выйти везде» не тот")
	}
}

func TestStartDeviceLoginSweepsExpired(t *testing.T) {
	// Выдача кода стирает истёкшие коды той же командой: таблицу не раздувает поток выдач между часовыми чистками.
	s, address := migratedAt(t)
	now := moment()
	startDevice(t, s, 100, now.Add(-store.DeviceLoginTTL-time.Second))
	startDevice(t, s, 101, now.Add(-time.Minute))
	startDevice(t, s, 102, now)
	if rows := deviceRows(t, address); rows != 2 {
		t.Fatalf("после выдачи строк %d, ждали две живые", rows)
	}
}

func TestCloseAllWaitsForThePerson(t *testing.T) {
	// Повторное ревью (L1): «Выйти везде» берёт строку человека FOR UPDATE первой командой — вход, что держит её (опрос
	// открывает сессию под FOR NO KEY UPDATE), кончается раньше, и его сессия уходит вместе с прочими, а не переживает
	// «Выйти везде».
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	now := moment()
	conn, err := pgx.Connect(ctx, address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "SELECT 1 FROM telegram.people WHERE user_id = $1 FOR NO KEY UPDATE", annaID); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.CloseAllWebSessions(ctx, annaID, annaKey, now) }()
	waitsForLock(t, address)
	// Вход в полёте дописывает сессию и кончается — «Выйти везде» ждало его и унесёт и её.
	if _, err := tx.Exec(ctx, `INSERT INTO telegram.web_sessions (token_hash, user_id, created_at, seen_at, expires_at)
		VALUES ($1, $2, $3, $3, $4)`, tokenOf(120), annaID, now, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("CloseAllWebSessions: %v", err)
	}
	if n := sessionRows(t, address, annaID); n != 0 {
		t.Fatalf("сессия входа в полёте пережила «Выйти везде»: %d", n)
	}
}
