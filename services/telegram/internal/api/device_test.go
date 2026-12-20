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
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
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
		store.Issue{UserKey: s.api.revocationKey(userID), At: s.clock()}, s.clock(), time.Time{})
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

// ask — спрос или решение кода со страницы `/device` сайта (браузер с сессией сайта).
func (b *browser) ask(route, body string) reply {
	b.s.t.Helper()
	return b.own(http.MethodPost, "web/device/"+route, body)
}

// pickBody — «Подтвердить» по ссылочному коду: человек выбрал короткий код pick со своего экрана (ремедиация
// удалённого фишинга, ревью шага 6.1).
func pickBody(code, pick string) string {
	return `{"code":"` + code + `","approve":true,"pick":"` + pick + `"}`
}

// codeBody — тело спроса и решения: код и (у решения) одобрил ли.
func codeBody(code string, approve ...bool) string {
	if len(approve) == 0 {
		return `{"code":"` + code + `"}`
	}
	if approve[0] {
		return `{"code":"` + code + `","approve":true}`
	}
	return `{"code":"` + code + `","approve":false}`
}

func TestDeviceLookAndApproveOnSite(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceAndroid, androidAgent)
	code := desktop.start()
	site := s.browser()
	site.enter(nina)
	for _, typed := range []string{code.code, strings.ToLower(strings.ReplaceAll(code.code, "-", " ")), code.linkCode} {
		r := site.ask("look", codeBody(typed))
		// У любого спроса — ещё и три кода на выбор (choices; повторное ревью, H1).
		fields := 5
		if r.status != http.StatusOK || r.body["client"] != store.DeviceAndroid || r.body["platform"] != "Android 14" ||
			r.header.Get("Cache-Control") != "no-store" || len(r.body) != fields {
			t.Fatalf("спрос %q: %d %s", typed, r.status, r.raw)
		}
		created, _ := r.body["createdAt"].(string)
		if at, err := time.Parse(time.RFC3339, created); err != nil || !at.Equal(s.clock().Truncate(time.Second)) &&
			at.Sub(s.clock()).Abs() > time.Second {
			t.Fatalf("время выдачи %q", created)
		}
		if left, _ := r.body["expiresIn"].(float64); left < 590 || left > 600 {
			t.Fatalf("осталось %v с", r.body["expiresIn"])
		}
	}
	if r := site.ask("confirm", pickBody(code.linkCode, code.code)); r.status != http.StatusNoContent {
		t.Fatalf("подтверждение: %d %s", r.status, r.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос после подтверждения на сайте: %q", status)
	}
	if me := desktop.me(); me.body["name"] != "Нина Ильина" {
		t.Fatalf("приложение вошло не Ниной: %s", me.raw)
	}
}

func TestDeviceDenyOnSite(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	site := s.browser()
	site.enter(nina)
	if r := site.ask("confirm", codeBody(code.code, false)); r.status != http.StatusNoContent {
		t.Fatalf("отказ: %d %s", r.status, r.raw)
	}
	if status, _, r := desktop.poll(code.device); status != "denied" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("опрос после отказа: %q %s", status, r.raw)
	}
}

func TestDeviceConfirmTwice(t *testing.T) {
	// Review Focus 3: решённый код второй раз не решается — ни тем же человеком, ни другим, ни отказом.
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	site := s.browser()
	site.enter(nina)
	if r := site.ask("confirm", pickBody(code.code, code.code)); r.status != http.StatusNoContent {
		t.Fatalf("подтверждение: %d %s", r.status, r.raw)
	}
	for _, body := range []string{pickBody(code.code, code.code), codeBody(code.linkCode, false)} {
		if r := site.ask("confirm", body); r.status != http.StatusGone || r.code() != refuseCodeExpired.Code {
			t.Fatalf("второе решение %s: %d %s", body, r.status, r.raw)
		}
	}
	if r := site.ask("look", codeBody(code.code)); r.status != http.StatusGone || r.code() != refuseCodeExpired.Code {
		t.Fatalf("спрос решённого: %d %s", r.status, r.raw)
	}
}

func TestDeviceLookNeedsSession(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	stranger := s.browser()
	for _, route := range []string{"look", "confirm"} {
		if r := stranger.ask(route, codeBody(code.code, true)); r.status != http.StatusUnauthorized ||
			r.code() != refuseWebSession.Code {
			t.Fatalf("%s без сессии: %d %s", route, r.status, r.raw)
		}
	}
	site := s.browser()
	site.enter(nina)
	if r := site.send(http.MethodPost, Prefix+"web/device/confirm", codeBody(code.code, true)); r.status !=
		http.StatusForbidden || r.code() != refuseWebOrigin.Code {
		t.Fatalf("подтверждение не со страницы Cord: %d %s", r.status, r.raw)
	}
	if r := site.ask("confirm", codeBody(code.code)); r.status != http.StatusBadRequest {
		t.Fatalf("решение без approve: %d %s", r.status, r.raw)
	}
	if status, _, _ := s.app(store.DeviceDesktop, windowsAgent).poll(code.device); status != "pending" {
		t.Fatalf("после отказов код не ждёт: %q", status)
	}
}

func TestDeviceMisses(t *testing.T) {
	// Перебор короткого кода: промахи человека — 10 за 10 минут, дальше 429 и без учёта. «Не код» промахом не
	// считается: подобрать им нечего.
	s := newSite(t, config.WebLoginOn)
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	site := s.browser()
	site.enter(nina)
	for range 3 {
		if r := site.ask("look", codeBody("не код")); r.status != http.StatusNotFound ||
			r.code() != refuseCodeInvalid.Code {
			t.Fatalf("не код: %d %s", r.status, r.raw)
		}
	}
	wrongLink := devicecode.New()
	wrongShort := devicecode.Decoys(s.api.deviceShortKey, code.code, 1)[0]
	for i := range deviceMissesPerPerson {
		typed := wrongShort
		if i%2 == 0 {
			typed = wrongLink
		}
		if r := site.ask("look", codeBody(typed)); r.status != http.StatusNotFound ||
			r.code() != refuseCodeInvalid.Code {
			t.Fatalf("промах %d: %d %s", i+1, r.status, r.raw)
		}
	}
	if r := site.ask("look", codeBody(code.code)); r.status != http.StatusTooManyRequests ||
		r.code() != refuseRateLimit.Code || r.header.Get("Retry-After") == "" {
		t.Fatalf("сверх промахов: %d %s", r.status, r.raw)
	}
	// Промахи — у человека: другой человек код находит.
	other := s.browser()
	other.ip = "198.51.100.9"
	other.enter(map[string]any{"id": memberID, "given_name": "Борис"})
	if r := other.ask("look", codeBody(code.code)); r.status != http.StatusOK {
		t.Fatalf("другой человек: %d %s", r.status, r.raw)
	}
	// Через 10 минут промахи прощены, но код уже истёк — снова «не подошёл».
	s.later(10 * time.Minute)
	if r := site.ask("look", codeBody(code.code)); r.status != http.StatusNotFound {
		t.Fatalf("через 10 минут: %d %s", r.status, r.raw)
	}
}

func TestDeviceTries(t *testing.T) {
	// Спросы и решения человека — 30 за 10 минут, удачные тоже: страница не крутит спрос без конца.
	s := newSite(t, config.WebLoginOn)
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	site := s.browser()
	site.enter(nina)
	for i := range deviceTriesPerPerson {
		if r := site.ask("look", codeBody(code.code)); r.status != http.StatusOK {
			t.Fatalf("спрос %d: %d %s", i+1, r.status, r.raw)
		}
	}
	if r := site.ask("confirm", codeBody(code.code, true)); r.status != http.StatusTooManyRequests {
		t.Fatalf("сверх попыток: %d %s", r.status, r.raw)
	}
}

// miniApp — человек user в Mini App, открытом ссылкой входа по коду start минуту назад: `Authorization: tma …`.
func (s *site) miniApp(route string, user map[string]any, start, body string) answer {
	s.t.Helper()
	return s.request("app/device/"+route, "tma "+webapptest.Door(webapptest.Token, s.clock().Add(-time.Minute), user,
		start), body, true)
}

func TestDeviceMiniAppApprove(t *testing.T) {
	// Подтверждает человек, которого в учёте ещё нет: Mini App заводит его по initData, приложение входит им.
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	vera := map[string]any{"id": int64(8000000099), "first_name": "Вера", "last_name": "Котова", "language_code": "ru"}
	look := s.miniApp("look", vera, code.linkCode, codeBody(code.linkCode))
	if look.status != http.StatusOK || look.body["client"] != store.DeviceDesktop || look.body["platform"] != "Windows" {
		t.Fatalf("спрос в Mini App: %d %s", look.status, look.raw)
	}
	if a := s.miniApp("confirm", vera, code.linkCode, pickBody(code.linkCode, code.code)); a.status !=
		http.StatusNoContent {
		t.Fatalf("подтверждение в Mini App: %d %s", a.status, a.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос после Mini App: %q", status)
	}
	if me := desktop.me(); me.body["name"] != "Вера Котова" {
		t.Fatalf("приложение вошло не Верой: %s", me.raw)
	}
	// Без initData — 401 TG_INIT_DATA.
	if a := s.request("app/device/look", "", codeBody(code.linkCode), true); a.status != http.StatusUnauthorized ||
		a.code() != refuseInitData.Code {
		t.Fatalf("без initData: %d %s", a.status, a.raw)
	}
}

func TestDeviceMiniAppDeny(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	if a := s.miniApp("confirm", borisUser, code.linkCode, codeBody(code.linkCode, false)); a.status !=
		http.StatusNoContent {
		t.Fatalf("отказ в Mini App: %d %s", a.status, a.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "denied" {
		t.Fatalf("опрос после отказа в Mini App: %q", status)
	}
}

func TestDeviceMiniAppStages(t *testing.T) {
	s := newSite(t, config.WebLoginTesters)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	if a := s.miniApp("confirm", borisUser, code.linkCode, pickBody(code.linkCode, code.code)); a.status !=
		http.StatusServiceUnavailable ||
		a.code() != refuseOff.Code {
		t.Fatalf("непроверяющий на ступени testers: %d %s", a.status, a.raw)
	}
	s.tester(memberID)
	if a := s.miniApp("confirm", borisUser, code.linkCode, pickBody(code.linkCode, code.code)); a.status !=
		http.StatusNoContent {
		t.Fatalf("проверяющий на ступени testers: %d %s", a.status, a.raw)
	}
	s.stage(config.WebLoginOff)
	if a := s.miniApp("look", borisUser, code.linkCode, codeBody(code.linkCode)); a.status !=
		http.StatusServiceUnavailable {
		t.Fatalf("ступень off: %d %s", a.status, a.raw)
	}
}

func TestLoginReturnsToDevice(t *testing.T) {
	// Review Focus 5: вход начат со страницы `/device` — возврат ведёт туда же, и при удаче, и при отказе после
	// забранной попытки.
	s := newSite(t, config.WebLoginOn)
	site := s.browser()
	callback, _ := s.tg.approve(site.start(store.WebReturnDevice), nina)
	r := site.get(callback)
	if r.status != http.StatusSeeOther || r.header.Get("Location") != siteOrigin+"/device?tg=ok" {
		t.Fatalf("возврат после входа с /device: %d %q", r.status, r.header.Get("Location"))
	}
	if site.sessionValue() == "" {
		t.Fatal("сессии нет")
	}
	auth := s.browser()
	start := auth.start(store.WebReturnDevice)
	r = auth.get(Prefix + "web/callback?state=" + start.Query().Get("state") + "&error=access_denied")
	if r.status != http.StatusSeeOther || r.header.Get("Location") != siteOrigin+"/device?tg=cancelled" {
		t.Fatalf("отказ у Telegram со входа с /device: %d %q", r.status, r.header.Get("Location"))
	}
}
