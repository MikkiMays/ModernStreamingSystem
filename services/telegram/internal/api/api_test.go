package api

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// secret — общий тестовый INTERNAL_SECRET (образец ключей ядра и служб).
const secret = "a-test-internal-secret-of-32-chars"

// vector2022 — подпись эталона https://docs.telegram-mini-apps.com/platform/init-data над урезанной строкой: подпись
// настоящая, но чужая и над другими полями.
const vector2022 = "query_id=AAHdF6IQAAAAAN0XohDhrOrc&user=%7B%22id%22%3A279058397%7D&auth_date=1662771648" +
	"&hash=c501b71e775f74ce10e377dea85a7ea24ecd640b223ea86dfe453e0eaed2e2b2"

// now — часы API в тестах.
var now = time.Unix(1765300000, 0)

// newAPI — API на тестовом токене и секрете; ready — с подключённой «базой» (пустой Backend: до него доходит только
// опознанный запрос — такому тесту нужен учёт, withLedger).
func newAPI(t *testing.T, token string, ready bool) *API {
	t.Helper()
	a := New(Options{BotToken: config.Secret(token), InternalSecret: config.Secret(secret),
		Now: func() time.Time { return now }})
	if ready {
		a.Attach(&Backend{})
	}
	return a
}

// withLedger даёт API настоящий учёт (своя пустая база): запрос с годными initData или сессией проверяется на отзыв
// (шаг 5) — без учёта до обработчика он не дойдёт.
func withLedger(t *testing.T, a *API) {
	t.Helper()
	st, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	a.Attach(&Backend{Store: st})
}

// problem — тело отказа API.
type problem struct {
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

// call — запрос к API: метод, путь, заголовки «Имя: значение».
func call(t *testing.T, h http.Handler, method, path string, headers ...string) (*httptest.ResponseRecorder, problem) {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader("{}"))
	for _, header := range headers {
		name, value, _ := strings.Cut(header, ": ")
		r.Header.Add(name, value)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	var p problem
	_ = json.Unmarshal(w.Body.Bytes(), &p)
	return w, p
}

// door — свежая дверь беседы от человека 8000000002.
func door(opened time.Time) string {
	return webapptest.Door(webapptest.Token, opened, map[string]any{"id": 8000000002, "first_name": "Анна"},
		"pAAAAAAAAAAAAAAAAAAAAAA")
}

// sessionFor — сессия, подписанная ключом API.
func sessionFor(s webapp.Session) string {
	return webapp.Sign(keys.Derive(secret, keys.Session), s)
}

func TestRealIPOnlyWithInternalSecret(t *testing.T) {
	a := newAPI(t, webapptest.Token, true)
	serviceKey := keys.Text(secret, keys.Service)
	for _, c := range []struct {
		name    string
		headers map[string][]string
		want    string
	}{
		{"шлюз", map[string][]string{"X-Internal-Secret": {secret}, "X-Real-IP": {"203.0.113.7"}}, "203.0.113.7"},
		{"шлюз, IPv6", map[string][]string{"X-Internal-Secret": {secret}, "X-Real-IP": {"2001:DB8::1"}},
			"2001:db8::1"},
		{"шлюз, IPv4 в IPv6", map[string][]string{"X-Internal-Secret": {secret},
			"X-Real-IP": {"::ffff:203.0.113.7"}}, "203.0.113.7"},
		{"без секрета", map[string][]string{"X-Real-IP": {"203.0.113.7"}}, ""},
		{"чужой секрет", map[string][]string{"X-Internal-Secret": {"forged"}, "X-Real-IP": {"203.0.113.7"}}, ""},
		{"секрет с хвостом", map[string][]string{"X-Internal-Secret": {secret + "x"}, "X-Real-IP": {"203.0.113.7"}},
			""},
		{"начало секрета", map[string][]string{"X-Internal-Secret": {secret[:10]}, "X-Real-IP": {"203.0.113.7"}},
			""},
		{"пустой секрет", map[string][]string{"X-Internal-Secret": {""}, "X-Real-IP": {"203.0.113.7"}}, ""},
		// Ключ службы — заявление службы ядру, а не шлюза службе: служба Telegram верит только шлюзу.
		{"ключ службы вместо секрета", map[string][]string{"X-Internal-Secret": {serviceKey},
			"X-Real-IP": {"203.0.113.7"}}, ""},
		{"ключ службы своим заголовком", map[string][]string{"X-Service-Secret": {serviceKey},
			"X-Real-IP": {"203.0.113.7"}}, ""},
		{"шлюз без адреса", map[string][]string{"X-Internal-Secret": {secret}}, ""},
		{"шлюз, не адрес", map[string][]string{"X-Internal-Secret": {secret}, "X-Real-IP": {"not-an-ip"}}, ""},
		{"шлюз, адрес с портом", map[string][]string{"X-Internal-Secret": {secret},
			"X-Real-IP": {"203.0.113.7:4000"}}, ""},
		{"шлюз, два адреса", map[string][]string{"X-Internal-Secret": {secret},
			"X-Real-IP": {"203.0.113.7", "198.51.100.9"}}, ""},
		{"X-Forwarded-For не в счёт", map[string][]string{"X-Internal-Secret": {secret},
			"X-Forwarded-For": {"203.0.113.7"}}, ""},
	} {
		r := httptest.NewRequest(http.MethodPost, Prefix+"app/session", nil)
		r.RemoteAddr = "127.0.0.1:50000"
		for name, values := range c.headers {
			for _, value := range values {
				r.Header.Add(name, value)
			}
		}
		if got := a.ClientIP(r); got != c.want {
			t.Errorf("%s: адрес %q, ждали %q", c.name, got, c.want)
		}
	}
}

func TestOffWithoutBotOrDatabase(t *testing.T) {
	opened := now.Add(-10 * time.Second)
	for name, a := range map[string]*API{
		"нет токена":  newAPI(t, "", true),
		"нет базы":    newAPI(t, webapptest.Token, false),
		"нет обоих":   newAPI(t, "", false),
		"после Close": func() *API { a := newAPI(t, webapptest.Token, true); a.Attach(nil); return a }(),
	} {
		for _, route := range []struct{ path, auth string }{
			{"app/session", "tma " + door(opened)},
			{"app/enter", "Session " + sessionFor(webapp.Session{UserID: 1, Exp: now.Add(time.Hour)})},
			{"app/places/current/meeting", "Session " + sessionFor(webapp.Session{UserID: 1, Exp: now.Add(time.Hour)})},
			{"app/place", "Session " + sessionFor(webapp.Session{UserID: 1, Exp: now.Add(time.Hour)})},
		} {
			w, p := call(t, a, http.MethodPost, Prefix+route.path, "Authorization: "+route.auth)
			if w.Code != http.StatusServiceUnavailable || p.Code != "TG_OFF" || p.Detail == "" {
				t.Errorf("%s, %s: %d %+v, ждали 503 TG_OFF", name, route.path, w.Code, p)
			}
		}
	}
}

func TestInitDataRefusedAtTheDoor(t *testing.T) {
	a := newAPI(t, webapptest.Token, true)
	good := door(now.Add(-10 * time.Second))
	for name, auth := range map[string]string{
		"нет заголовка":        "",
		"чужая схема":          "Bearer " + good,
		"пустая":               "tma ",
		"старше часа":          "tma " + door(now.Add(-time.Hour-time.Second)),
		"из будущего":          "tma " + door(now.Add(2*time.Minute)),
		"подделка":             "tma " + strings.Replace(good, "%D0%90", "%D0%91", 1),
		"чужой бот":            "tma " + webapptest.Door("1:other", now, map[string]any{"id": 1}, ""),
		"чужая подпись 2022":   "tma " + vector2022,
		"сессия вместо строки": "Session " + sessionFor(webapp.Session{UserID: 1, Exp: now.Add(time.Hour)}),
	} {
		var headers []string
		if auth != "" {
			headers = append(headers, "Authorization: "+auth)
		}
		w, p := call(t, a, http.MethodPost, Prefix+"app/session", headers...)
		if w.Code != http.StatusUnauthorized || p.Code != "TG_INIT_DATA" {
			t.Errorf("%s: %d %+v, ждали 401 TG_INIT_DATA", name, w.Code, p)
		}
		if strings.Contains(w.Body.String(), "Анна") || strings.Contains(w.Body.String(), "8000000002") {
			t.Errorf("%s: в отказе видно содержимое initData: %s", name, w.Body)
		}
	}
	// Схема — без учёта регистра, как у любого Authorization. Проверенная строка доходит до обработчика.
	withLedger(t, a)
	h := a.withInitData("session", func(w http.ResponseWriter, _ *http.Request, _ *Backend, _ webapp.InitData) {
		w.WriteHeader(http.StatusNoContent)
	})
	for _, scheme := range []string{"tma ", "TMA ", "Tma "} {
		if w, p := call(t, h, http.MethodPost, Prefix+"app/session", "Authorization: "+scheme+good); w.Code !=
			http.StatusNoContent {
			t.Errorf("%q: %d %+v, ждали обработчик", scheme, w.Code, p)
		}
	}
}

func TestSessionRefusedWithoutToken(t *testing.T) {
	a := newAPI(t, webapptest.Token, true)
	withLedger(t, a)
	good := webapp.Session{UserID: 8000000002, PlaceID: "pAAAAAAAAAAAAAAAAAAAAAA", Exp: now.Add(webapp.SessionTTL)}
	expired := good
	expired.Exp = now
	for _, path := range []string{"app/enter", "app/places/current/meeting", "app/place"} {
		for name, auth := range map[string]string{
			"нет заголовка":       "",
			"чужая схема":         "Bearer " + sessionFor(good),
			"пустая":              "Session ",
			"срок вышел":          "Session " + sessionFor(expired),
			"чужой ключ":          "Session " + webapp.Sign(keys.Derive(secret, keys.Service), good),
			"мусор":               "Session not-a-token",
			"initData вместо неё": "tma " + door(now),
		} {
			var headers []string
			if auth != "" {
				headers = append(headers, "Authorization: "+auth)
			}
			w, p := call(t, a, http.MethodPost, Prefix+path, headers...)
			if w.Code != http.StatusUnauthorized || p.Code != "TG_SESSION" {
				t.Errorf("%s, %s: %d %+v, ждали 401 TG_SESSION", path, name, w.Code, p)
			}
		}
		h := a.withSession(path, func(w http.ResponseWriter, _ *http.Request, _ *Backend, _ webapp.Session) {
			w.WriteHeader(http.StatusNoContent)
		})
		for _, scheme := range []string{"Session ", "session "} {
			if w, p := call(t, h, http.MethodPost, Prefix+path, "Authorization: "+scheme+sessionFor(good)); w.Code !=
				http.StatusNoContent {
				t.Errorf("%s, %q: %d %+v, ждали обработчик", path, scheme, w.Code, p)
			}
		}
	}
}

func TestHandlersGetCheckedData(t *testing.T) {
	// Обработчик получает проверенное: человека из initData и сессию — с теми полями, что подписаны.
	a := newAPI(t, webapptest.Token, true)
	withLedger(t, a)
	var gotData webapp.InitData
	h := a.withInitData("session", func(w http.ResponseWriter, _ *http.Request, _ *Backend, data webapp.InitData) {
		gotData = data
		w.WriteHeader(http.StatusNoContent)
	})
	r := httptest.NewRequest(http.MethodPost, Prefix+"app/session", nil)
	r.Header.Set("Authorization", "tma "+door(now.Add(-time.Minute)))
	h(httptest.NewRecorder(), r)
	if gotData.User.ID != 8000000002 || gotData.User.FirstName != "Анна" || gotData.StartParam !=
		"pAAAAAAAAAAAAAAAAAAAAAA" {
		t.Fatalf("обработчик получил %+v", gotData)
	}

	want := webapp.Session{UserID: 8000000002, PlaceID: "pAAAAAAAAAAAAAAAAAAAAAA", Exp: now.Add(time.Hour)}
	var gotSession webapp.Session
	hs := a.withSession("enter", func(w http.ResponseWriter, _ *http.Request, _ *Backend, s webapp.Session) {
		gotSession = s
		w.WriteHeader(http.StatusNoContent)
	})
	r = httptest.NewRequest(http.MethodPost, Prefix+"app/enter", nil)
	r.Header.Set("Authorization", "Session "+sessionFor(want))
	hs(httptest.NewRecorder(), r)
	if gotSession.UserID != want.UserID || gotSession.PlaceID != want.PlaceID || !gotSession.Exp.Equal(want.Exp) {
		t.Fatalf("обработчик получил %+v, ждали %+v", gotSession, want)
	}
}

func TestStrangersKeyedByNetwork(t *testing.T) {
	// Аудит SEC-006: отказы без опознания считаются по сети /64 у IPv6 — смена адреса в своей сети не даёт новых 30
	// отказов и не заливает журнал; соседняя сеть — своя корзина. IPv4 — по адресу.
	a := newAPI(t, webapptest.Token, true)
	from := func(ip string) (*httptest.ResponseRecorder, problem) {
		return call(t, a, http.MethodPost, Prefix+"app/session", "Authorization: tma garbage",
			"X-Internal-Secret: "+secret, "X-Real-IP: "+ip)
	}
	for i := range 30 {
		if w, p := from(fmt.Sprintf("2001:db8:1:2::%x", i+1)); w.Code != http.StatusUnauthorized ||
			p.Code != "TG_INIT_DATA" {
			t.Fatalf("отказ %d: %d %+v, ждали 401 TG_INIT_DATA", i+1, w.Code, p)
		}
	}
	w, p := from("2001:db8:1:2:ffff:ffff:ffff:ffff")
	if w.Code != http.StatusTooManyRequests || p.Code != "TG_RATE_LIMIT" || w.Header().Get("Retry-After") == "" {
		t.Fatalf("31-й из той же сети /64: %d %+v, ждали 429 TG_RATE_LIMIT", w.Code, p)
	}
	if w, p := from("2001:db8:1:3::1"); w.Code != http.StatusUnauthorized || p.Code != "TG_INIT_DATA" {
		t.Fatalf("соседняя сеть /64: %d %+v, ждали 401 TG_INIT_DATA", w.Code, p)
	}
	for i := range 30 {
		if w, p := from("198.51.100.1"); w.Code != http.StatusUnauthorized {
			t.Fatalf("IPv4, отказ %d: %d %+v", i+1, w.Code, p)
		}
	}
	if w, p := from("198.51.100.1"); w.Code != http.StatusTooManyRequests || p.Code != "TG_RATE_LIMIT" {
		t.Fatalf("IPv4, 31-й: %d %+v, ждали 429", w.Code, p)
	}
	if w, p := from("198.51.100.2"); w.Code != http.StatusUnauthorized || p.Code != "TG_INIT_DATA" {
		t.Fatalf("IPv4, соседний адрес: %d %+v, ждали 401 — по адресу, а не по сети", w.Code, p)
	}
}

func TestBodyIsLimited(t *testing.T) {
	// Шлюз режет тело на 64 КиБ; служба держит тот же предел сама — на петлю можно прийти и мимо шлюза.
	a := newAPI(t, webapptest.Token, true)
	withLedger(t, a)
	var readErr error
	var read int
	h := a.withSession("enter", func(w http.ResponseWriter, r *http.Request, _ *Backend, _ webapp.Session) {
		var body []byte
		body, readErr = io.ReadAll(r.Body)
		read = len(body)
	})
	token := sessionFor(webapp.Session{UserID: 1, Exp: now.Add(time.Hour)})
	for size, fits := range map[int]bool{MaxBody: true, MaxBody + 1: false} {
		r := httptest.NewRequest(http.MethodPost, Prefix+"app/enter", strings.NewReader(strings.Repeat("x", size)))
		r.Header.Set("Authorization", "Session "+token)
		readErr, read = nil, 0
		h(httptest.NewRecorder(), r)
		var tooLarge *http.MaxBytesError
		if fits && (readErr != nil || read != size) {
			t.Errorf("тело %d байт: прочитано %d, %v; ждали целиком", size, read, readErr)
		}
		if !fits && !errors.As(readErr, &tooLarge) {
			t.Errorf("тело %d байт: ошибка %v, ждали http.MaxBytesError", size, readErr)
		}
	}
}

func TestRefusalsAreTheContract(t *testing.T) {
	// Коды и статусы — контракт с Mini App (план шага 3, задача 4; TG_BOT_NOT_ADMIN — шаг 3.1; коды привязки и гостевые
	// пропуска — шаг 4б) и с сайтом (шаг 6: вход через Telegram и полка аккаунта — ещё три): веб показывает экран по
	// коду.
	want := map[string]int{
		"TG_INIT_DATA": 401, "TG_SESSION": 401, "TG_NOT_MEMBER": 403, "TG_NOT_ADMIN": 403, "TG_BOT_NOT_ADMIN": 403,
		"TG_PLACE_UNKNOWN": 404, "TG_PLACE_GONE": 410, "TG_NO_MEETING": 404, "TG_ALREADY_BOUND": 409,
		"TG_MEETING_GONE": 410, "TG_RATE_LIMIT": 429, "TG_OFF": 503, "TG_CODE_INVALID": 404, "TG_CODE_EXPIRED": 410,
		"TG_PASS_UNKNOWN": 404, "TG_PASS_USED": 410, "TG_PASS_EXPIRED": 410, "TG_MEETING_IDLE": 409,
		"TG_WEB_SESSION": 401, "TG_WEB_ORIGIN": 403, "TG_SHELF_FULL": 409, "TG_CODE_MISMATCH": 409,
	}
	if len(want) != 18+3+1 {
		t.Fatalf("в контракте %d отказов, ждали 22: 18 до шага 6, три его и один шага 6.1", len(want))
	}
	if len(refusals) != len(want) {
		t.Fatalf("отказов %d, ждали %d", len(refusals), len(want))
	}
	for _, r := range refusals {
		if status, ok := want[r.Code]; !ok || status != r.Status {
			t.Errorf("%s: статус %d, ждали %d", r.Code, r.Status, want[r.Code])
		}
		if r.Detail == "" || strings.ContainsAny(r.Detail, "{}") {
			t.Errorf("%s: текст %q — нужна готовая фраза по-русски", r.Code, r.Detail)
		}
	}
}

func TestRefusalShape(t *testing.T) {
	w := httptest.NewRecorder()
	refuse(w, refuseRateLimit, 61200*time.Millisecond)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "62" {
		t.Fatalf("%d, Retry-After %q; ждали 429 и 62", w.Code, w.Header().Get("Retry-After"))
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/problem+json" {
		t.Fatalf("Content-Type %q", ct)
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["code"] != "TG_RATE_LIMIT" || body["detail"] != refuseRateLimit.Detail || len(body) != 2 {
		t.Fatalf("тело %v, ждали {code, detail}", body)
	}
	w = httptest.NewRecorder()
	refuse(w, refuseNotMember, 0)
	if w.Code != http.StatusForbidden || w.Header().Get("Retry-After") != "" {
		t.Fatalf("%d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
}

func TestUnknownRoutes(t *testing.T) {
	a := newAPI(t, webapptest.Token, true)
	if w, _ := call(t, a, http.MethodGet, Prefix+"app/session"); w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET app/session: %d, ждали 405", w.Code)
	}
	if w, _ := call(t, a, http.MethodPost, Prefix+"app/nope"); w.Code != http.StatusNotFound {
		t.Errorf("POST app/nope: %d, ждали 404", w.Code)
	}
}

func TestAPIPrintsNoSecrets(t *testing.T) {
	a := newAPI(t, webapptest.Token, true)
	key := base64.RawURLEncoding.EncodeToString(keys.Derive(secret, keys.Session))
	revocation := base64.RawURLEncoding.EncodeToString(keys.Derive(secret, keys.Revocation))
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%d", "%x"} {
		text := fmt.Sprintf(verb, a)
		for _, leak := range []string{webapptest.Token, secret, key, revocation} {
			if strings.Contains(text, leak) {
				t.Fatalf("%s: в выводе API виден секрет: %s", verb, text)
			}
		}
	}
}
