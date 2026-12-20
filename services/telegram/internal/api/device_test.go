package api

// Вход через Telegram в приложениях по коду устройства (шаг 6.1): приложение Windows или Android заводит код
// (`web/device`), человек подтверждает его на сайте или в Mini App, приложение опрашивает службу (`web/device/poll`) и
// на `ok` получает сессию сайта шага 6 — cookie ответа опроса. Мир — newSite (подменный Telegram, учёт на базе теста).

import (
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/devicecode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

const (
	// windowsAgent, androidAgent — User-Agent оболочек: Electron клиента Windows и WebView Capacitor.
	windowsAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) cord-desktop/1.4.0 " +
		"Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36"
	androidAgent = "Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UQ1A.240205.004; wv) AppleWebKit/537.36 (KHTML, like " +
		"Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36 CordApp/0.1"
)

var (
	deviceSecretShape = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	deviceShortShape  = regexp.MustCompile(`^[2-9A-HJ-NP-TV-Z]{4}-[2-9A-HJ-NP-TV-Z]{4}$`)
)

// app — браузер внутри оболочки приложения: тот же источник `https://cord.online`, своё слово клиента и User-Agent.
type app struct {
	*browser
	client, agent string
}

func (s *site) app(client, agent string) *app {
	return &app{browser: s.browser(), client: client, agent: agent}
}

// call — запрос со страницы Cord внутри приложения.
func (a *app) call(route, body string) reply {
	a.s.t.Helper()
	return a.send(http.MethodPost, Prefix+route, body,
		append(ownHeaders[:len(ownHeaders):len(ownHeaders)], "X-Cord-Client: "+a.client, "User-Agent: "+a.agent)...)
}

// issued — что приложение получило в ответ на `web/device`.
type issued struct {
	device, code, link, telegram string
	linkCode                     string
}

// start — `POST web/device`; ответ 200 обязателен.
func (a *app) start() issued {
	a.s.t.Helper()
	r := a.call("web/device", "{}")
	if r.status != http.StatusOK {
		a.s.t.Fatalf("выдача кода: %d %s", r.status, r.raw)
	}
	got := issued{}
	got.device, _ = r.body["device"].(string)
	got.code, _ = r.body["code"].(string)
	got.link, _ = r.body["link"].(string)
	got.telegram, _ = r.body["telegram"].(string)
	if parsed, err := url.Parse(got.link); err == nil {
		got.linkCode = parsed.Query().Get("code")
	}
	return got
}

// poll — `POST web/device/poll` секретом device: статус и интервал ответа.
func (a *app) poll(device string) (string, float64, reply) {
	a.s.t.Helper()
	r := a.call("web/device/poll", `{"device":"`+device+`"}`)
	if r.status != http.StatusOK {
		return "", 0, r
	}
	status, _ := r.body["status"].(string)
	interval, _ := r.body["interval"].(float64)
	return status, interval, r
}

// approveInLedger — код code одобрен человеком userID прямо в учёте (дверь подтверждения — задача 4).
func (s *site) approveInLedger(code string, userID int64) {
	s.t.Helper()
	canon, link, ok := devicecode.Parse(code)
	if !ok {
		s.t.Fatalf("код %q не разобран", code)
	}
	err := s.st.ApproveDeviceLogin(s.t.Context(), devicecode.Hash(s.api.deviceKey, canon, link), link, userID,
		store.Issue{UserKey: s.api.revocationKey(userID), At: s.clock()}, s.clock())
	if err != nil {
		s.t.Fatalf("одобрение в учёте: %v", err)
	}
}

func TestDeviceStart(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	r := s.app(store.DeviceDesktop, windowsAgent).call("web/device", "{}")
	if r.status != http.StatusOK || r.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("выдача кода: %d %s, Cache-Control %q", r.status, r.raw, r.header.Get("Cache-Control"))
	}
	device, _ := r.body["device"].(string)
	code, _ := r.body["code"].(string)
	link, _ := r.body["link"].(string)
	telegram, _ := r.body["telegram"].(string)
	if !deviceSecretShape.MatchString(device) || !deviceShortShape.MatchString(code) ||
		r.body["expiresIn"] != float64(600) || r.body["interval"] != float64(5) || len(r.body) != 6 {
		t.Fatalf("ответ выдачи не по форме: %s", r.raw)
	}
	page, err := url.Parse(link)
	if err != nil || page.Scheme+"://"+page.Host != siteOrigin || page.Path != "/device" || len(page.Query()) != 1 {
		t.Fatalf("ссылка подтверждения %q", link)
	}
	linkCode := page.Query().Get("code")
	if _, isLink, ok := devicecode.Parse(linkCode); !ok || !isLink {
		t.Fatalf("в ссылке не ссылочный код: %q", linkCode)
	}
	if telegram != "https://t.me/"+botName+"?startapp="+linkCode+"&mode=compact" {
		t.Fatalf("ссылка Mini App %q", telegram)
	}
	var client, platform string
	scanRow(t, s.address, "SELECT client, platform FROM telegram.device_logins", &client, &platform)
	if client != store.DeviceDesktop || platform != "Windows" {
		t.Fatalf("в учёте %q %q, ждали desktop Windows", client, platform)
	}
	s.app(store.DeviceAndroid, androidAgent).start()
	scanRow(t, s.address, "SELECT platform FROM telegram.device_logins WHERE client = 'android'", &platform)
	if platform != "Android 14" {
		t.Fatalf("система Android-приложения %q", platform)
	}
}

func TestDevicePlatformWords(t *testing.T) {
	for _, c := range []struct{ client, agent, want string }{
		{store.DeviceDesktop, windowsAgent, "Windows"},
		{store.DeviceDesktop, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/38", "macOS"},
		{store.DeviceDesktop, "Mozilla/5.0 (X11; Linux x86_64) Electron/38", "Linux"},
		{store.DeviceDesktop, "", ""},
		{store.DeviceAndroid, androidAgent, "Android 14"},
		{store.DeviceAndroid, "Mozilla/5.0 (Linux; Android 9; wv)", "Android 9"},
		{store.DeviceAndroid, "что-то своё", "Android"},
		{store.DeviceAndroid, "Mozilla/5.0 (Linux; Android 123456789; wv)", "Android"},
	} {
		if got := devicePlatform(c.client, c.agent); got != c.want {
			t.Errorf("devicePlatform(%s, %q) = %q, ждали %q", c.client, c.agent, got, c.want)
		}
	}
}

func TestDeviceStartGuards(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	if r := desktop.send(http.MethodPost, Prefix+"web/device", "{}", "X-Cord-Client: desktop"); r.status !=
		http.StatusForbidden || r.code() != refuseWebOrigin.Code {
		t.Fatalf("без источника: %d %s", r.status, r.raw)
	}
	for _, client := range []string{"web", "telegram", ""} {
		if r := s.app(client, windowsAgent).call("web/device", "{}"); r.status != http.StatusBadRequest {
			t.Fatalf("клиент %q: %d %s; ждали 400", client, r.status, r.raw)
		}
	}
	if rows := s.rows("SELECT count(*) FROM telegram.device_logins"); rows != 0 {
		t.Fatalf("отказы завели %d кодов", rows)
	}
	for range deviceStartsPerIP - 3 {
		desktop.start()
	}
	if r := desktop.call("web/device", "{}"); r.status != http.StatusTooManyRequests ||
		r.code() != refuseRateLimit.Code {
		t.Fatalf("сверх предела начал: %d %s", r.status, r.raw)
	}
	s.stage(config.WebLoginOff)
	s.later(time.Hour)
	if r := desktop.call("web/device", "{}"); r.status != http.StatusServiceUnavailable || r.code() != refuseOff.Code {
		t.Fatalf("ступень off: %d %s", r.status, r.raw)
	}
}

func TestDevicePollPending(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	if status, interval, r := desktop.poll(code.device); status != "pending" || interval != 5 ||
		r.header.Get("Cache-Control") != "no-store" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("опрос до решения: %q %v %s", status, interval, r.raw)
	}
	// Чужой секрет по образцу — `expired`, не по образцу — 400.
	if status, _, r := desktop.poll(webSecret()); status != "expired" {
		t.Fatalf("чужой секрет: %q %s", status, r.raw)
	}
	if _, _, r := desktop.poll("short"); r.status != http.StatusBadRequest {
		t.Fatalf("секрет не по образцу: %d %s", r.status, r.raw)
	}
	if r := desktop.send(http.MethodPost, Prefix+"web/device/poll", `{"device":"`+code.device+`"}`); r.status !=
		http.StatusForbidden {
		t.Fatalf("опрос не со страницы Cord: %d %s", r.status, r.raw)
	}
	s.later(store.DeviceLoginTTL)
	if status, _, r := desktop.poll(code.device); status != "expired" {
		t.Fatalf("опрос через 10 минут: %q %s", status, r.raw)
	}
}

func TestDevicePollPace(t *testing.T) {
	// Review Focus 1: опрос, вернувшийся из фона, спрашивает сразу — и не должен получить slow_down за то, что
	// предыдущий был недавно. Три опроса подряд проходят, четвёртый в ту же секунду — slow_down.
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	for i := range devicePaceCount {
		if status, _, r := desktop.poll(code.device); status != "pending" {
			t.Fatalf("опрос %d: %q %s", i+1, status, r.raw)
		}
	}
	if status, interval, r := desktop.poll(code.device); status != "slow_down" || interval != 10 {
		t.Fatalf("опрос сверх темпа: %q %v %s", status, interval, r.raw)
	}
	s.later(4 * time.Second)
	if status, _, r := desktop.poll(code.device); status != "pending" {
		t.Fatalf("опрос через 4 с: %q %s", status, r.raw)
	}
	// Темп — у кода, а не у адреса: второе приложение за тем же адресом опрашивает свой код как обычно.
	other := s.app(store.DeviceAndroid, androidAgent)
	second := other.start()
	if status, _, r := other.poll(second.device); status != "pending" {
		t.Fatalf("второе приложение: %q %s", status, r.raw)
	}
}

func TestDevicePollApprovedOpensSession(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	s.approveInLedger(code.code, ninaID)
	status, _, r := desktop.poll(code.device)
	if status != "ok" {
		t.Fatalf("опрос после одобрения: %q %s", status, r.raw)
	}
	wantCookie(t, r.cookie(sessionCookieName), sessionCookieName, "/", sessionCookieAge)
	if me := desktop.me(); me.status != http.StatusOK || me.body["name"] != "Нина" {
		t.Fatalf("web/me приложения: %d %s", me.status, me.raw)
	}
	if n := s.sessions(ninaID); n != 1 {
		t.Fatalf("сессий у Нины %d", n)
	}
	// Решение забрано: второй опрос — expired, второй сессии нет.
	if status, _, _ := desktop.poll(code.device); status != "expired" {
		t.Fatalf("второй опрос: %q", status)
	}
	if n := s.sessions(ninaID); n != 1 {
		t.Fatalf("после второго опроса сессий %d", n)
	}
}

func TestDevicePollDenied(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	canon, link, _ := devicecode.Parse(code.linkCode)
	if err := s.st.DenyDeviceLogin(t.Context(), devicecode.Hash(s.api.deviceKey, canon, link), link,
		s.clock()); err != nil {
		t.Fatal(err)
	}
	if status, _, r := desktop.poll(code.device); status != "denied" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("опрос после отказа: %q %s", status, r.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "expired" {
		t.Fatalf("второй опрос после отказа: %q", status)
	}
}

func TestDevicePollAfterErase(t *testing.T) {
	// Review Focus 4: одобрил и сразу «Удалить мои данные» — опрос сессию не открывает.
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	s.approveInLedger(code.code, ninaID)
	s.later(time.Second)
	if err := s.st.Erase(t.Context(), ninaID, s.api.revocationKey(ninaID), s.clock); err != nil {
		t.Fatal(err)
	}
	if status, _, r := desktop.poll(code.device); status != "expired" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("опрос после «Удалить мои данные»: %q %s", status, r.raw)
	}
	if n := s.sessions(ninaID); n != 0 {
		t.Fatalf("сессий у стёртой Нины %d", n)
	}
}

func TestDevicePollRevokedProof(t *testing.T) {
	// Одобрение пережило каскад (человек снова завёлся новым входом), но доказательство старше отзыва: сессии нет.
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	s.approveInLedger(code.code, ninaID)
	s.later(time.Second)
	if err := s.st.Revoke(t.Context(), s.api.revocationKey(ninaID), s.clock()); err != nil {
		t.Fatal(err)
	}
	if status, _, r := desktop.poll(code.device); status != "expired" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("опрос с отозванным доказательством: %q %s", status, r.raw)
	}
}

func TestDevicePollReplacesOldSession(t *testing.T) {
	// Приложение уже вошло как Нина, а новый код одобрил Борис: строка Нины закрыта, приложение — Борис.
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	s.person(memberID, "Борис", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	first := desktop.start()
	s.approveInLedger(first.code, ninaID)
	if status, _, _ := desktop.poll(first.device); status != "ok" {
		t.Fatalf("первый вход: %q", status)
	}
	second := desktop.start()
	s.approveInLedger(second.code, memberID)
	if status, _, _ := desktop.poll(second.device); status != "ok" {
		t.Fatalf("второй вход: %q", status)
	}
	if nina, boris := s.sessions(ninaID), s.sessions(memberID); nina != 0 || boris != 1 {
		t.Fatalf("сессий: Нина %d, Борис %d; ждали 0 и 1", nina, boris)
	}
	if me := desktop.me(); me.body["name"] != "Борис" {
		t.Fatalf("web/me после второго входа: %s", me.raw)
	}
}

func TestDevicePollWhenOff(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	s.approveInLedger(code.code, ninaID)
	s.stage(config.WebLoginOff)
	if _, _, r := desktop.poll(code.device); r.status != http.StatusServiceUnavailable || r.code() != refuseOff.Code {
		t.Fatalf("опрос на ступени off: %d %s", r.status, r.raw)
	}
	// Ступень вернули — решение ждало: опрос его забирает.
	s.stage(config.WebLoginOn)
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос после включения: %q", status)
	}
}

func TestDeviceCancel(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	if r := desktop.call("web/device/cancel", `{"device":"`+code.device+`"}`); r.status != http.StatusNoContent {
		t.Fatalf("отмена: %d %s", r.status, r.raw)
	}
	if rows := s.rows("SELECT count(*) FROM telegram.device_logins"); rows != 0 {
		t.Fatalf("после отмены строк %d", rows)
	}
	if r := desktop.call("web/device/cancel", `{"device":"`+code.device+`"}`); r.status != http.StatusNoContent {
		t.Fatalf("повтор отмены: %d %s", r.status, r.raw)
	}
	if r := desktop.call("web/device/cancel", `{"device":"x"}`); r.status != http.StatusBadRequest {
		t.Fatalf("отмена не по образцу: %d %s", r.status, r.raw)
	}
	if r := desktop.send(http.MethodPost, Prefix+"web/device/cancel", `{"device":"`+code.device+`"}`); r.status !=
		http.StatusForbidden {
		t.Fatalf("отмена не со страницы Cord: %d", r.status)
	}
}

// catalogDevice — поле `device` каталога.
func (s *site) catalogDevice() bool {
	s.t.Helper()
	r := s.browser().get(Prefix + "catalog")
	device, ok := r.body["device"].(bool)
	if r.status != http.StatusOK || !ok {
		s.t.Fatalf("каталог: %d %s; ждали поле device", r.status, r.raw)
	}
	return device
}

func TestDeviceCatalog(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	if !s.catalogDevice() {
		t.Fatal("ступень on: device false")
	}
	s.stage(config.WebLoginTesters)
	if s.catalogDevice() {
		t.Fatal("ступень testers: device true")
	}
	s.stage(config.WebLoginOff)
	if s.catalogDevice() {
		t.Fatal("ступень off: device true")
	}
}

func TestDeviceNothingSecretInLog(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	desktop.poll(code.device)
	s.approveInLedger(code.code, ninaID)
	_, _, r := desktop.poll(code.device)
	session := r.cookie(sessionCookieName)
	journal := s.log.String()
	for _, leak := range []string{code.device, code.code, strings.ReplaceAll(code.code, "-", ""), code.linkCode,
		session.Value, "8000000077"} {
		if strings.Contains(journal, leak) {
			t.Fatalf("в журнале %q:\n%s", leak, journal)
		}
	}
	if !strings.Contains(journal, `"action":"web-device"`) || !strings.Contains(journal, `"action":"web-device-poll"`) {
		t.Fatalf("в журнале нет действий входа по коду:\n%s", journal)
	}
}
