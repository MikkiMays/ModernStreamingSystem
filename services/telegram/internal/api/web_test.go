package api

// Вход через Telegram на сайте (шаг 6, задача 5): попытка входа, возврат от Telegram, сессия устройства, выход.
// Telegram — подменный издатель на httptest (fakeIssuer): в сеть тесты не ходят. Пара клиента, код и люди —
// вымышленные; слова подобраны так, чтобы их было видно в любом тексте, куда они просочатся.

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/oidc"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

const (
	// siteOrigin — источник сайта мира (TELEGRAM_WEB_ORIGIN).
	siteOrigin = "https://cord.online"
	// siteClientID, siteClientSecret — вымышленная пара клиента.
	siteClientID     = "cord-site-client-FAKE"
	siteClientSecret = "site-client-SECRET-fake-xyz"
	// ninaID — человек, входящий на сайте; в учёте мира его нет, пока не войдёт.
	ninaID int64 = 8000000077
	// Имена cookie. Обе — `__Host-` на пути `/` (якорь — сверка П-5, сессия — решение контролёра 12 после проверки
	// задачи 5): cookie с этим префиксом ставит только сам сайт, соседнее имя `*.cord.online` свою не подложит.
	sessionCookieName = "__Host-cord-tg"
	loginCookieName   = "__Host-cord-tg-login"
)

// nina — кто входит, как его называет токен Telegram.
var nina = map[string]any{"id": ninaID, "given_name": "Нина", "family_name": "Ильина", "preferred_username": "nina_i"}

// tokenShape — значение cookie и `state`: 32 случайных байта в base64url без `=`.
var tokenShape = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// grant — согласие человека у Telegram: что вернётся в токене на этот код.
type grant struct {
	nonce, challenge string
	user             map[string]any
}

// fakeIssuer — подменный Telegram: страница согласия (approve — вместо неё), обмен кода `/token` с проверкой пары
// клиента, адреса возврата и PKCE, набор ключей `/.well-known/jwks.json`. Токен — ES256.
type fakeIssuer struct {
	t      *testing.T
	server *httptest.Server
	key    *ecdsa.PrivateKey
	clock  func() time.Time

	mu        sync.Mutex
	grants    map[string]grant
	seq       int
	tokenAsks int
	keyAsks   int
	// answer — не nil: ответ обмена вместо обычного.
	answer func(w http.ResponseWriter, r *http.Request)
	// edit — не nil: правка полей токена перед подписью.
	edit func(claims map[string]any)
	// keysDown — ключи не отдаются (503).
	keysDown bool
	// afterToken — не nil: зовётся после выдачи токена, до ответа службе (событие посреди входа).
	afterToken func()
	// issued — выданные токены: им не место в журнале.
	issued []string
}

func newFakeIssuer(t *testing.T, clock func() time.Time) *fakeIssuer {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	i := &fakeIssuer{t: t, key: key, clock: clock, grants: map[string]grant{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/token", i.token)
	mux.HandleFunc("/.well-known/jwks.json", i.keys)
	i.server = httptest.NewServer(mux)
	t.Cleanup(i.server.Close)
	return i
}

func rawURL(raw []byte) string { return base64.RawURLEncoding.EncodeToString(raw) }

func (i *fakeIssuer) keys(w http.ResponseWriter, _ *http.Request) {
	i.mu.Lock()
	i.keyAsks++
	down := i.keysDown
	i.mu.Unlock()
	if down {
		http.Error(w, "down", http.StatusServiceUnavailable)
		return
	}
	point, err := i.key.PublicKey.Bytes() // 0x04 || X || Y
	if err != nil {
		panic(err)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"keys": []any{map[string]any{"kty": "EC", "kid": "ec-site",
		"alg": "ES256", "crv": "P-256", "use": "sig", "x": rawURL(point[1:33]), "y": rawURL(point[33:65])}}})
}

func (i *fakeIssuer) token(w http.ResponseWriter, r *http.Request) {
	_ = r.ParseForm()
	i.mu.Lock()
	i.tokenAsks++
	answer, edit, after := i.answer, i.edit, i.afterToken
	code := r.PostForm.Get("code")
	granted, known := i.grants[code]
	delete(i.grants, code) // код одноразов
	i.mu.Unlock()
	if answer != nil {
		answer(w, r)
		return
	}
	refuse := func(status int, code string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
	}
	id, secret, basic := r.BasicAuth()
	sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
	switch {
	case r.Method != http.MethodPost:
		refuse(http.StatusMethodNotAllowed, "invalid_request")
		return
	case !basic || id != siteClientID || secret != siteClientSecret || r.PostForm.Get("client_id") != siteClientID:
		refuse(http.StatusUnauthorized, "invalid_client")
		return
	case !known || r.PostForm.Get("grant_type") != "authorization_code" ||
		r.PostForm.Get("redirect_uri") != siteOrigin+Prefix+"web/callback" || rawURL(sum[:]) != granted.challenge:
		refuse(http.StatusBadRequest, "invalid_grant")
		return
	}
	issued := i.clock().Unix()
	claims := map[string]any{"iss": i.server.URL, "aud": siteClientID, "sub": "sub-is-not-the-person", "iat": issued,
		"exp": issued + 3600, "nonce": granted.nonce}
	for name, value := range granted.user {
		claims[name] = value
	}
	if edit != nil {
		edit(claims)
	}
	head, _ := json.Marshal(map[string]any{"alg": "ES256", "typ": "JWT", "kid": "ec-site"})
	body, _ := json.Marshal(claims)
	input := rawURL(head) + "." + rawURL(body)
	digest := sha256.Sum256([]byte(input))
	x, y, err := ecdsa.Sign(rand.Reader, i.key, digest[:])
	if err != nil {
		panic(err)
	}
	signature := make([]byte, 64)
	x.FillBytes(signature[:32])
	y.FillBytes(signature[32:])
	idToken := input + "." + rawURL(signature)
	i.mu.Lock()
	i.issued = append(i.issued, idToken)
	i.mu.Unlock()
	if after != nil {
		after()
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "access-TOKEN-fake", "token_type": "Bearer",
		"expires_in": 3600, "id_token": idToken})
}

// approve — человек user согласился на странице Telegram, куда его привёл адрес входа auth: адрес сверен с тем, что
// закрепила документация, а ответ — путь возврата с кодом и тем же `state`.
func (i *fakeIssuer) approve(auth *url.URL, user map[string]any) (callback, code string) {
	i.t.Helper()
	query := auth.Query()
	if !strings.HasPrefix(auth.String(), i.server.URL+"/auth?") || query.Get("client_id") != siteClientID ||
		query.Get("redirect_uri") != siteOrigin+Prefix+"web/callback" || query.Get("response_type") != "code" ||
		query.Get("scope") != "openid profile" || query.Get("code_challenge_method") != "S256" ||
		!tokenShape.MatchString(query.Get("state")) || !tokenShape.MatchString(query.Get("nonce")) ||
		!tokenShape.MatchString(query.Get("code_challenge")) {
		i.t.Fatalf("адрес входа не тот, что ждёт Telegram: %d параметров", len(query))
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	i.seq++
	code = "auth-CODE-fake-" + strconv.Itoa(i.seq)
	i.grants[code] = grant{nonce: query.Get("nonce"), challenge: query.Get("code_challenge"), user: user}
	return Prefix + "web/callback?code=" + code + "&state=" + query.Get("state"), code
}

func (i *fakeIssuer) asks() (token, keys int) {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.tokenAsks, i.keyAsks
}

func (i *fakeIssuer) set(change func(i *fakeIssuer)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	change(i)
}

// site — мир с входом на сайте: API собран заново с клиентом входа к подменному издателю.
type site struct {
	*world
	tg *fakeIssuer
}

// newSite — мир со ступенью входа stage (`off`, `testers`, `on`); edit правит настройки API до сборки.
func newSite(t *testing.T, stage string, edit ...func(*Options)) *site {
	t.Helper()
	w := newWorld(t)
	tg := newFakeIssuer(t, w.clock)
	w.options.OIDC = oidc.New(oidc.Config{Issuer: tg.server.URL, ClientID: siteClientID,
		ClientSecret: config.Secret(siteClientSecret), RedirectURI: siteOrigin + Prefix + "web/callback",
		HTTP: tg.server.Client(), Now: w.clock})
	// Вход в приложениях по коду (шаг 6.1) — своя ступень; в мире сайта она по умолчанию та же, что у входа на сайте.
	w.options.WebLogin, w.options.DeviceLogin, w.options.WebOrigin = stage, stage, siteOrigin
	w.options.Tester = func(id int64) bool { _, ok := w.testers.Load(id); return ok }
	for _, change := range edit {
		change(&w.options)
	}
	w.restart()
	return &site{world: w, tg: tg}
}

// stage — служба поднята заново с другой ступенью входа (перезапуск с новым TELEGRAM_WEB_LOGIN); база та же.
func (s *site) stage(stage string) {
	s.t.Helper()
	s.options.WebLogin = stage
	s.restart()
}

// reply — ответ службы браузеру: сам ответ и cookie, которые он поставил или стёр (все строки Set-Cookie по порядку).
type reply struct {
	answer
	set []*http.Cookie
}

// cookie — cookie name из ответа; nil — такой нет. Одну cookie ответ ставит один раз, и всегда без Domain: и то и
// другое проверяется здесь же, на каждом ответе каждого теста.
func (r reply) cookie(name string) *http.Cookie {
	var found *http.Cookie
	for _, c := range r.set {
		if c.Domain != "" {
			panic("служба поставила cookie с Domain: " + c.Name)
		}
		if c.Name != name {
			continue
		}
		if found != nil {
			panic("служба поставила cookie дважды в одном ответе: " + name)
		}
		found = c
	}
	return found
}

// browser — браузер человека: помнит cookie службы и шлёт их обратно по пути, как настоящий. planted — cookie,
// оказавшиеся в запросе мимо службы (второе значение того же имени, мусор, чужое): уходят с каждым запросом.
type browser struct {
	s       *site
	ip      string
	jar     map[string]*http.Cookie
	planted []*http.Cookie
}

func (s *site) browser() *browser {
	return &browser{s: s, ip: personIP, jar: map[string]*http.Cookie{}}
}

// send — запрос браузера через шлюз; headers — «Имя: значение».
func (b *browser) send(method, target, body string, headers ...string) reply {
	b.s.t.Helper()
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", b.ip)
	for _, name := range slices.Sorted(maps.Keys(b.jar)) {
		if c := b.jar[name]; strings.HasPrefix(r.URL.Path, c.Path) {
			r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
		}
	}
	for _, c := range b.planted {
		r.AddCookie(c)
	}
	for _, header := range headers {
		name, value, _ := strings.Cut(header, ": ")
		r.Header.Add(name, value)
	}
	rec := httptest.NewRecorder()
	b.s.api.ServeHTTP(rec, r)
	out := reply{answer: answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}}
	_ = json.Unmarshal(rec.Body.Bytes(), &out.body)
	out.set = rec.Result().Cookies()
	for _, c := range out.set {
		if c.MaxAge < 0 {
			delete(b.jar, c.Name)
			continue
		}
		b.jar[c.Name] = c
	}
	return out
}

// ownHeaders — заголовки запроса со страницы Cord (решение 9): источник сайта и своя пометка.
var ownHeaders = []string{"Origin: " + siteOrigin, "X-Cord-Web: 1", "Content-Type: application/json"}

// own — запрос со страницы Cord.
func (b *browser) own(method, route, body string) reply {
	b.s.t.Helper()
	return b.send(method, Prefix+route, body, ownHeaders...)
}

// get — переход или запрос без изменения.
func (b *browser) get(target string) reply {
	b.s.t.Helper()
	return b.send(http.MethodGet, target, "")
}

// start — «Войти через Telegram»: `POST web/login`; ответ 200 обязателен. Возвращает адрес входа у Telegram.
func (b *browser) start(returnTo string) *url.URL {
	b.s.t.Helper()
	body := "{}"
	if returnTo != "" {
		body = `{"return":"` + returnTo + `"}`
	}
	r := b.own(http.MethodPost, "web/login", body)
	if r.status != http.StatusOK {
		b.s.t.Fatalf("начало входа: %d %s", r.status, r.raw)
	}
	text, _ := r.body["url"].(string)
	auth, err := url.Parse(text)
	if err != nil || text == "" {
		b.s.t.Fatalf("начало входа: адреса входа нет: %s", r.raw)
	}
	return auth
}

// landed — куда вернул возврат: ответ — всегда `303` на главную сайта без кэша и без адреса с кодом дальше; итог —
// значение `tg`, остальное — параметры адреса. Заодно — правило cookie попытки: возврат, забравший попытку (итоги
// `ok`, `cancelled`, `closed` и `failed` после неё), стирает её cookie; не нашедший своей попытки (`expired`) чужую
// cookie не трогает — иначе возврат первой вкладки гасил бы вход, начатый во второй.
func landed(t *testing.T, r reply) (string, url.Values) {
	t.Helper()
	if r.status != http.StatusSeeOther {
		t.Fatalf("возврат: %d %s; ждали 303", r.status, r.raw)
	}
	location := r.header.Get("Location")
	parsed, err := url.Parse(location)
	if err != nil || !strings.HasPrefix(location, siteOrigin+"/?tg=") || parsed.Path != "/" || parsed.Fragment != "" {
		t.Fatalf("возврат ведёт на %q; ждали главную сайта с итогом", location)
	}
	if got := r.header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("возврат: Cache-Control %q, ждали no-store", got)
	}
	if got := r.header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("возврат: Referrer-Policy %q, ждали no-referrer", got)
	}
	if r.body != nil || strings.Contains(r.raw, "{") {
		t.Fatalf("возврат ответил телом JSON: %s", r.raw)
	}
	result := parsed.Query().Get("tg")
	gone := r.cookie(loginCookieName)
	if gone != nil && (gone.MaxAge >= 0 || gone.Value != "" || gone.Path != "/" || !gone.Secure || !gone.HttpOnly) {
		t.Fatalf("возврат поставил cookie попытки, а не стёр её: %+v", gone)
	}
	switch result {
	case "ok", "cancelled", "closed":
		if gone == nil {
			t.Fatalf("возврат с итогом %s не стёр cookie попытки", result)
		}
	case "expired", "failed":
	default:
		t.Fatalf("итог возврата %q — не из списка", result)
	}
	return result, parsed.Query()
}

// anchorDropped — возврат стёр cookie попытки.
func anchorDropped(r reply) bool { return r.cookie(loginCookieName) != nil }

// askedPeople — о чьих фото спрашивали (без сброса, в отличие от take).
func (p *fakePictures) askedPeople() []int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.asked)
}

// enter — весь вход человека user в браузере b: итог обязан быть ok.
func (b *browser) enter(user map[string]any) {
	b.s.t.Helper()
	callback, _ := b.s.tg.approve(b.start(""), user)
	if result, _ := landed(b.s.t, b.get(callback)); result != "ok" {
		b.s.t.Fatalf("вход: итог %q, ждали ok", result)
	}
}

// sessionValue — значение cookie сессии в банке браузера (пусто — её нет).
func (b *browser) sessionValue() string {
	if c := b.jar[sessionCookieName]; c != nil {
		return c.Value
	}
	return ""
}

// me — `GET web/me` браузера.
func (b *browser) me() reply {
	b.s.t.Helper()
	return b.get(Prefix + "web/me")
}

// wantCookie — cookie службы с атрибутами из Global Constraints: HttpOnly, Secure, SameSite=Lax, без Domain и Expires.
func wantCookie(t *testing.T, c *http.Cookie, name, path string, maxAge int) {
	t.Helper()
	if c == nil {
		t.Fatalf("cookie %s не поставлена", name)
	}
	if c.Name != name || c.Path != path || c.MaxAge != maxAge || !c.HttpOnly || !c.Secure ||
		c.SameSite != http.SameSiteLaxMode || c.Domain != "" || !c.Expires.IsZero() ||
		!tokenShape.MatchString(c.Value) {
		t.Fatalf("cookie %s: путь %q, Max-Age %d, HttpOnly %v, Secure %v, SameSite %v, Domain %q, значение %d знаков; "+
			"ждали путь %q, Max-Age %d, HttpOnly, Secure, SameSite=Lax, без Domain", name, c.Path, c.MaxAge, c.HttpOnly,
			c.Secure, c.SameSite, c.Domain, len(c.Value), path, maxAge)
	}
}

// wantDropped — ответ стёр cookie сессии этого браузера: то же имя и путь `/`, без Domain.
func wantDropped(t *testing.T, what string, r reply) {
	t.Helper()
	c := r.cookie(sessionCookieName)
	if c == nil || c.MaxAge >= 0 || c.Value != "" || c.Path != "/" || c.Domain != "" || !c.HttpOnly || !c.Secure ||
		c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("%s: cookie сессии не стёрта: %+v", what, c)
	}
}

func hashOf(value string) []byte {
	sum := sha256.Sum256([]byte(value))
	return sum[:]
}

// sessions — сколько сессий сайта в учёте у человека.
func (s *site) sessions(userID int64) int {
	s.t.Helper()
	return s.rows("SELECT count(*) FROM telegram.web_sessions WHERE user_id = $1", userID)
}

// logins — сколько попыток входа в учёте.
func (s *site) logins() int {
	s.t.Helper()
	return s.rows("SELECT count(*) FROM telegram.web_logins")
}

func TestLoginStartsAttempt(t *testing.T) {
	// «Войти через Telegram»: служба отдаёт адрес входа у Telegram (страница уходит по нему сама, решение 6) и ставит
	// cookie попытки — якорь браузера. В учёте — одна попытка, и в ней нет ни `state`, ни якоря: только их SHA-256.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	r := b.own(http.MethodPost, "web/login", "")
	if r.status != http.StatusOK || len(r.body) != 1 {
		t.Fatalf("начало входа: %d %s; ждали 200 {url}", r.status, r.raw)
	}
	if got := r.header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control %q, ждали no-store", got)
	}
	address, _ := r.body["url"].(string)
	auth, err := url.Parse(address)
	if err != nil || !strings.HasPrefix(address, s.tg.server.URL+"/auth?") {
		t.Fatalf("адрес входа ведёт не к издателю")
	}
	query := auth.Query()
	want := map[string]string{"client_id": siteClientID, "redirect_uri": siteOrigin + Prefix + "web/callback",
		"response_type": "code", "scope": "openid profile", "code_challenge_method": "S256"}
	for name, value := range want {
		if query.Get(name) != value {
			t.Errorf("параметр %s адреса входа не тот", name)
		}
	}
	state, challenge, nonce := query.Get("state"), query.Get("code_challenge"), query.Get("nonce")
	for name, value := range map[string]string{"state": state, "code_challenge": challenge, "nonce": nonce} {
		if !tokenShape.MatchString(value) {
			t.Fatalf("%s адреса входа — %d знаков, ждали 43 знака base64url", name, len(value))
		}
	}
	if len(query) != 8 {
		t.Fatalf("в адресе входа %d параметров, ждали восемь", len(query))
	}

	// Cookie попытки — `__Host-` (П-5): без Domain, путь `/`, Secure; живёт 10 минут.
	anchor := r.cookie(loginCookieName)
	wantCookie(t, anchor, loginCookieName, "/", 600)
	if len(r.set) != 1 {
		t.Fatalf("начало входа поставило %d cookie, ждали одну — попытки", len(r.set))
	}
	if anchor.Value == state || anchor.Value == nonce {
		t.Fatal("якорь браузера совпал со state или nonce: он обязан быть отдельным случайным значением")
	}

	// Учёт: одна строка, ключ — SHA-256 от state, якорь — SHA-256 от значения cookie; самих значений нет нигде.
	if rows := s.logins(); rows != 1 {
		t.Fatalf("в учёте %d попыток, ждали одну", rows)
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_logins WHERE state_hash = $1 AND binding_hash = $2 "+
		"AND return_to = 'home' AND expires_at = $3", hashOf(state), hashOf(anchor.Value),
		s.clock().Add(10*time.Minute)); rows != 1 {
		t.Fatal("попытка в учёте — не под хэшами state и якоря, не «home» или не на 10 минут")
	}
	rawState, _ := base64.RawURLEncoding.DecodeString(state)
	rawAnchor, _ := base64.RawURLEncoding.DecodeString(anchor.Value)
	for name, value := range map[string]string{"state": state, "якорь": anchor.Value} {
		if rows := s.rows("SELECT count(*) FROM telegram.web_logins WHERE verifier = $1 OR nonce = $1 OR "+
			"encode(state_hash, 'escape') = $1 OR encode(binding_hash, 'escape') = $1", value); rows != 0 {
			t.Fatalf("в учёте лежит сам %s", name)
		}
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_logins WHERE state_hash IN ($1, $2) OR binding_hash IN "+
		"($1, $2)", rawState, rawAnchor); rows != 0 {
		t.Fatal("в учёте лежат байты state или якоря, а не их хэш")
	}
	// Проверочная строка PKCE в браузер не уходит: в адресе — только её SHA-256.
	var verifier string
	scanRow(t, s.address, "SELECT verifier FROM telegram.web_logins", &verifier)
	sum := sha256.Sum256([]byte(verifier))
	if rawURL(sum[:]) != challenge || strings.Contains(address, verifier) || strings.Contains(r.raw, verifier) {
		t.Fatal("code_challenge — не SHA-256 проверочной строки из учёта, или строка ушла в браузер")
	}

	// Куда вернуть — слово из списка (решение 10): `settings` принято, иное — отказ без попытки и без cookie.
	if r := s.browser().own(http.MethodPost, "web/login", `{"return":"settings"}`); r.status != http.StatusOK {
		t.Fatalf("return settings: %d %s", r.status, r.raw)
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_logins WHERE return_to = 'settings'"); rows != 1 {
		t.Fatal("попытка с return settings не записана")
	}
	for _, body := range []string{`{"return":"https://evil.example/"}`, `{"return":"/settings"}`, `{"return":7}`,
		`{"return":""}`, `{"return":["home"]}`, `{`, `[]`} {
		r := s.browser().own(http.MethodPost, "web/login", body)
		if r.status != http.StatusBadRequest || r.code() != "INVALID_REQUEST" || len(r.set) != 0 {
			t.Errorf("тело %s: %d %s, cookie %d; ждали 400 INVALID_REQUEST без cookie", body, r.status, r.raw, len(r.set))
		}
	}
	if rows := s.logins(); rows != 2 {
		t.Fatalf("после негодных тел в учёте %d попыток, ждали прежние две", rows)
	}
}

// scanRow читает одну строку запроса sql в dest.
func scanRow(t *testing.T, address, sql string, dest ...any) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if err := conn.QueryRow(t.Context(), sql).Scan(dest...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// execSQL выполняет запрос sql прямо в базе мира.
func execSQL(t *testing.T, address, sql string, args ...any) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func TestLoginNeedsOwnOrigin(t *testing.T) {
	// Решение 9: начать вход может только страница Cord — `Origin` ровно сайта и заголовок `X-Cord-Web: 1`.
	// `SameSite=Lax` одной не хватает: `admin.cord.online` и узлы `<id>.cord.online` для браузера — тот же сайт.
	s := newSite(t, config.WebLoginOn)
	for name, headers := range map[string][]string{
		"без Origin":           {"X-Cord-Web: 1"},
		"соседнее имя":         {"Origin: https://admin.cord.online", "X-Cord-Web: 1"},
		"узел":                 {"Origin: https://n1.cord.online", "X-Cord-Web: 1"},
		"без X-Cord-Web":       {"Origin: " + siteOrigin},
		"X-Cord-Web не 1":      {"Origin: " + siteOrigin, "X-Cord-Web: true"},
		"Origin null":          {"Origin: null", "X-Cord-Web: 1"},
		"http вместо https":    {"Origin: http://cord.online", "X-Cord-Web: 1"},
		"источник с портом":    {"Origin: " + siteOrigin + ":8443", "X-Cord-Web: 1"},
		"источник с косой":     {"Origin: " + siteOrigin + "/", "X-Cord-Web: 1"},
		"источник — начало":    {"Origin: " + siteOrigin + ".evil.example", "X-Cord-Web: 1"},
		"два Origin":           {"Origin: " + siteOrigin, "Origin: https://evil.example", "X-Cord-Web: 1"},
		"два X-Cord-Web":       {"Origin: " + siteOrigin, "X-Cord-Web: 1", "X-Cord-Web: 1"},
		"только Referer сайта": {"Referer: " + siteOrigin + "/", "X-Cord-Web: 1"},
	} {
		r := s.browser().send(http.MethodPost, Prefix+"web/login", "{}", headers...)
		if r.status != http.StatusForbidden || r.code() != "TG_WEB_ORIGIN" || len(r.body) != 2 || len(r.set) != 0 {
			t.Errorf("%s: %d %s, cookie %d; ждали 403 TG_WEB_ORIGIN без cookie", name, r.status, r.raw, len(r.set))
		}
		if got := r.header.Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: Cache-Control %q, ждали no-store", name, got)
		}
	}
	if rows := s.logins(); rows != 0 {
		t.Fatalf("чужие запросы завели %d попыток", rows)
	}
	// Начало входа — только POST: переходом по ссылке (GET) его не начать.
	if r := s.browser().send(http.MethodGet, Prefix+"web/login", "", ownHeaders...); r.status !=
		http.StatusMethodNotAllowed {
		t.Fatalf("GET web/login: %d, ждали 405", r.status)
	}
	// Служба без источника сайта (его не вывели из настроек) не верит никакому Origin — и пустому тоже.
	bare := newSite(t, config.WebLoginOn, func(o *Options) { o.WebOrigin = "" })
	for _, headers := range [][]string{{"X-Cord-Web: 1"}, {"Origin: ", "X-Cord-Web: 1"}, ownHeaders} {
		if r := bare.browser().send(http.MethodPost, Prefix+"web/login", "{}", headers...); r.status !=
			http.StatusForbidden || r.code() != "TG_WEB_ORIGIN" {
			t.Fatalf("служба без источника: %d %s; ждали 403 TG_WEB_ORIGIN", r.status, r.raw)
		}
	}
}

func TestLoginOffAndUnconfigured(t *testing.T) {
	// Вход выключен (ступень `off` — так и без переменной) или пары клиента нет — `503 TG_OFF`: кнопка на сайте
	// видит отказ, не уходя со страницы. Каталог при этом говорит `login: false`.
	for name, edit := range map[string]func(*Options){
		"ступень off":        func(o *Options) { o.WebLogin = config.WebLoginOff },
		"ступень не названа": func(o *Options) { o.WebLogin = "" },
		"незнакомая ступень": func(o *Options) { o.WebLogin = "maybe" },
		"клиента нет":        func(o *Options) { o.OIDC = nil },
		"пары клиента нет": func(o *Options) {
			o.OIDC = oidc.New(oidc.Config{Issuer: "https://oauth.telegram.org",
				RedirectURI: siteOrigin + Prefix + "web/callback"})
		},
	} {
		s := newSite(t, config.WebLoginOn, edit)
		r := s.browser().own(http.MethodPost, "web/login", "{}")
		if r.status != http.StatusServiceUnavailable || r.code() != "TG_OFF" || len(r.set) != 0 {
			t.Errorf("%s: %d %s, cookie %d; ждали 503 TG_OFF без cookie", name, r.status, r.raw, len(r.set))
		}
		if rows := s.logins(); rows != 0 {
			t.Errorf("%s: в учёте %d попыток", name, rows)
		}
		if got := s.catalogLogin(); got {
			t.Errorf("%s: каталог говорит login: true", name)
		}
	}
	// Служба не готова (базы нет) — тоже TG_OFF.
	s := newSite(t, config.WebLoginOn)
	s.api.Attach(nil)
	if r := s.browser().own(http.MethodPost, "web/login", "{}"); r.status != http.StatusServiceUnavailable ||
		r.code() != "TG_OFF" {
		t.Fatalf("служба без базы: %d %s; ждали 503 TG_OFF", r.status, r.raw)
	}

	// Предел начал входа — 20 с адреса за 10 минут (§5 сверки: за NAT оператора 10 — на грани): 21-й — 429.
	s = newSite(t, config.WebLoginOn)
	for n := range webLoginsPerIP {
		if r := s.browser().own(http.MethodPost, "web/login", "{}"); r.status != http.StatusOK {
			t.Fatalf("начало входа %d: %d %s", n+1, r.status, r.raw)
		}
	}
	r := s.browser().own(http.MethodPost, "web/login", "{}")
	if r.status != http.StatusTooManyRequests || r.code() != "TG_RATE_LIMIT" || r.header.Get("Retry-After") == "" ||
		len(r.set) != 0 {
		t.Fatalf("начало входа сверх предела: %d %s; ждали 429 TG_RATE_LIMIT с Retry-After и без cookie", r.status, r.raw)
	}
	if rows := s.logins(); rows != webLoginsPerIP {
		t.Fatalf("в учёте %d попыток, ждали %d", rows, webLoginsPerIP)
	}
	// Другой адрес — свой счёт; IPv6 считается сетью /64.
	other := s.browser()
	other.ip = "2001:db8:1:2::7"
	if r := other.own(http.MethodPost, "web/login", "{}"); r.status != http.StatusOK {
		t.Fatalf("начало входа с другого адреса: %d %s", r.status, r.raw)
	}
}

// catalogLogin — поле `login` каталога.
func (s *site) catalogLogin() bool {
	s.t.Helper()
	r := s.browser().get(Prefix + "catalog")
	login, ok := r.body["login"].(bool)
	if r.status != http.StatusOK || !ok || len(r.body) != 4 {
		s.t.Fatalf("каталог: %d %s; ждали {username, ready, login, device}", r.status, r.raw)
	}
	return login
}

func TestCatalogNamesLogin(t *testing.T) {
	// `login` каталога — вход открыт всем: ступень `on`, пара клиента задана, служба готова. На ступени `testers`
	// кнопку показывает только устройство с `?tg-preview=1` — каталог говорит false. От выключателя привязки кодом
	// (`ready`) поле не зависит.
	if s := newSite(t, config.WebLoginOn); !s.catalogLogin() {
		t.Fatal("ступень on, пара клиента есть: login false")
	}
	if s := newSite(t, config.WebLoginTesters); s.catalogLogin() {
		t.Fatal("ступень testers: login true")
	}
	s := newSite(t, config.WebLoginOn, func(o *Options) { o.BindOff = true })
	if r := s.browser().get(Prefix + "catalog"); r.body["login"] != true || r.body["ready"] != false {
		t.Fatalf("привязка выключена, вход включён: %s; ждали login true и ready false", r.raw)
	}
	s.api.Attach(nil)
	if s.catalogLogin() {
		t.Fatal("служба без базы: login true")
	}
}

func TestCallbackHappy(t *testing.T) {
	// Возврат от Telegram: код обменян, токен проверен, человек в учёте с личностью, сессия устройства открыта —
	// `303` на главную с `?tg=ok` и cookie сессии.
	s := newSite(t, config.WebLoginOn)
	s.pictures.set(ninaID, "PictureKeyOfVera000000")
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	r := b.get(callback)
	result, query := landed(t, r)
	if result != "ok" || len(query) != 1 {
		t.Fatalf("возврат: %q; ждали ровно ?tg=ok", r.header.Get("Location"))
	}
	if r.header.Get("Location") != siteOrigin+"/?tg=ok" {
		t.Fatalf("возврат ведёт на %q, ждали %s/?tg=ok", r.header.Get("Location"), siteOrigin)
	}
	// Cookie сессии — `__Host-`, путь `/`, 30 суток.
	session := r.cookie(sessionCookieName)
	wantCookie(t, session, sessionCookieName, "/", 2592000)
	if len(r.set) != 2 {
		t.Fatalf("возврат поставил %d cookie, ждали две: сессия и стёртая попытка", len(r.set))
	}

	// Человек — в учёте: номер из `id` токена (а не `sub`), имя из токена, личность заведена.
	person, identity, found, err := s.st.Identity(t.Context(), ninaID)
	if err != nil || !found || len(identity) != store.IdentitySize {
		t.Fatalf("личность вошедшего: найдена %v, %d байт, ошибка %v", found, len(identity), err)
	}
	if person.FirstName != "Нина" || person.LastName != "Ильина" || person.Username != "nina_i" {
		t.Fatalf("человек в учёте: %q %q @%q; ждали из токена", person.FirstName, person.LastName, person.Username)
	}
	// Сессия — в учёте под SHA-256 значения cookie, а не под самим значением.
	raw, _ := base64.RawURLEncoding.DecodeString(session.Value)
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE user_id = $1 AND token_hash = $2 AND "+
		"created_at = $3 AND expires_at = $4", ninaID, hashOf(session.Value), s.clock(),
		s.clock().Add(30*24*time.Hour)); rows != 1 {
		t.Fatal("сессии под хэшем cookie в учёте нет, или её сроки не те")
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE token_hash = $1 OR "+
		"encode(token_hash, 'escape') = $2", raw, session.Value); rows != 0 {
		t.Fatal("в учёте лежит само значение cookie сессии")
	}
	if rows := s.logins(); rows != 0 {
		t.Fatalf("после входа в учёте %d попыток, ждали ни одной", rows)
	}
	// Фото человека добывается в фоне: возврат его не ждал, но спрос ушёл.
	deadline := time.Now().Add(20 * time.Second)
	for !slices.Contains(s.pictures.askedPeople(), ninaID) {
		if time.Now().After(deadline) {
			t.Fatal("фото вошедшего не спросили")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Сессия работает: `GET web/me` — профиль вошедшего, без кэша.
	me := b.me()
	if me.status != http.StatusOK || me.body["name"] != "Нина Ильина" || me.body["username"] != "nina_i" ||
		me.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("web/me: %d %s", me.status, me.raw)
	}
	if strings.Contains(me.raw, strconv.FormatInt(ninaID, 10)) {
		t.Fatal("web/me выдал номер человека в Telegram")
	}

	// Вход из настроек: итог — ещё и `open=accounts`.
	settings := s.browser()
	callback, _ = s.tg.approve(settings.start("settings"), nina)
	r = settings.get(callback)
	if result, query := landed(t, r); result != "ok" || query.Get("open") != "accounts" || len(query) != 2 ||
		r.header.Get("Location") != siteOrigin+"/?tg=ok&open=accounts" {
		t.Fatalf("возврат из настроек: %q; ждали ?tg=ok&open=accounts", r.header.Get("Location"))
	}
	if rows := s.sessions(ninaID); rows != 2 {
		t.Fatalf("после двух входов у человека %d сессий, ждали две", rows)
	}
	// Личность прежняя: второй вход человека не заводит заново.
	if _, again, _, err := s.st.Identity(t.Context(), ninaID); err != nil || !bytes.Equal(again, identity) {
		t.Fatalf("второй вход сменил личность (ошибка %v)", err)
	}
}

func TestCallbackTwiceGivesExpired(t *testing.T) {
	// Review Focus 2: страницу возврата обновили или открыли повторно — попытка одноразовая: `expired`, второй сессии
	// нет, к Telegram второй раз не ходили.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	if result, _ := landed(t, b.get(callback)); result != "ok" || b.jar[loginCookieName] != nil {
		t.Fatalf("первый возврат: %q; ждали ok и стёртую cookie попытки", result)
	}
	first := b.sessionValue()
	again := b.get(callback)
	if result, query := landed(t, again); result != "expired" || len(query) != 1 {
		t.Fatalf("повтор возврата: %q; ждали ?tg=expired", again.header.Get("Location"))
	}
	if again.cookie(sessionCookieName) != nil {
		t.Fatal("повтор возврата поставил cookie сессии")
	}
	if rows := s.sessions(ninaID); rows != 1 || b.sessionValue() != first {
		t.Fatalf("после повтора возврата сессий %d (ждали одну), cookie сменилась: %v", rows, b.sessionValue() != first)
	}
	if asks, _ := s.tg.asks(); asks != 1 {
		t.Fatalf("обменов кода %d, ждали один: повтор возврата до Telegram не доходит", asks)
	}
	// Тот же адрес с прежней cookie попытки (её вернули из кэша браузера) — попытки в учёте уже нет.
	stale := s.browser()
	auth := stale.start("")
	anchor := *stale.jar[loginCookieName]
	callback, _ = s.tg.approve(auth, nina)
	landed(t, stale.get(callback))
	stale.jar[loginCookieName] = &anchor
	if result, _ := landed(t, stale.get(callback)); result != "expired" {
		t.Fatalf("повтор с возвращённой cookie попытки: %q, ждали expired", result)
	}
	if rows := s.sessions(ninaID); rows != 2 {
		t.Fatalf("сессий %d, ждали две: по одной на каждый настоящий вход", rows)
	}
}

func TestCallbackWithoutBindingCookie(t *testing.T) {
	// Review Focus 2: возврат открыт в другом браузере — cookie попытки там нет: `expired`, сессии нет, и попытка не
	// погашена — браузер, начавший вход, заканчивает его.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	elsewhere := s.browser()
	r := elsewhere.get(callback)
	if result, _ := landed(t, r); result != "expired" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("возврат в чужом браузере: %q, cookie сессии %v", result, r.cookie(sessionCookieName) != nil)
	}
	if rows := s.sessions(ninaID); rows != 0 {
		t.Fatal("возврат без cookie попытки открыл сессию")
	}
	if asks, _ := s.tg.asks(); asks != 0 {
		t.Fatal("возврат без cookie попытки дошёл до Telegram")
	}
	// Мусор вместо якоря — то же.
	junk := s.browser()
	junk.planted = []*http.Cookie{{Name: loginCookieName, Value: "not-an-anchor"}}
	if result, _ := landed(t, junk.get(callback)); result != "expired" {
		t.Fatalf("возврат с мусором в cookie попытки: %q", result)
	}
	if result, _ := landed(t, b.get(callback)); result != "ok" {
		t.Fatalf("свой браузер после чужих возвратов: %q, ждали ok — чужой попытку не гасит", result)
	}
}

func TestCallbackForeignState(t *testing.T) {
	// Review Focus 2: ссылку возврата подсунул посторонний — он начал вход у себя и отдал жертве свой адрес возврата
	// (свой `state` и код своего аккаунта). У жертвы своя cookie попытки, а `state` чужой: `expired`, сессии нет —
	// жертва не входит в аккаунт нападающего. Попытка нападающего при этом цела.
	s := newSite(t, config.WebLoginOn)
	attacker, victim := s.browser(), s.browser()
	attackerUser := map[string]any{"id": int64(8000000666), "given_name": "Мэллори"}
	planted, _ := s.tg.approve(attacker.start(""), attackerUser)
	victim.start("")
	r := victim.get(planted)
	if result, _ := landed(t, r); result != "expired" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("чужой state со своей cookie: %q, cookie сессии %v", result, r.cookie(sessionCookieName) != nil)
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions"); rows != 0 {
		t.Fatal("чужой адрес возврата открыл сессию")
	}
	if asks, _ := s.tg.asks(); asks != 0 {
		t.Fatal("чужой адрес возврата дошёл до Telegram: код нападающего обменян в браузере жертвы")
	}
	// state не по образцу и без state — то же, без обращения к учёту.
	for _, target := range []string{Prefix + "web/callback?code=x", Prefix + "web/callback?code=x&state=short",
		Prefix + "web/callback?code=x&state=" + strings.Repeat("a", 44),
		Prefix + "web/callback?code=x&state=" + strings.Repeat("a", 42) + "=",
		Prefix + "web/callback", Prefix + "web/callback?state=" + strings.Repeat("a", 43) + "&state=" +
			strings.Repeat("b", 43)} {
		fresh := s.browser()
		fresh.start("")
		if result, _ := landed(t, fresh.get(target)); result != "expired" {
			t.Errorf("%s: %q, ждали expired", target, result)
		}
	}
	// П-5: якорь — `__Host-`, соседнее имя его не подложит; а если в запросе оказалось два якоря (браузер без
	// поддержки префикса) — отказ: какой из них подложен, служба не знает.
	doubled := s.browser()
	callback, _ := s.tg.approve(doubled.start(""), nina)
	doubled.planted = []*http.Cookie{{Name: loginCookieName, Value: attacker.jar[loginCookieName].Value}}
	if result, _ := landed(t, doubled.get(callback)); result != "expired" {
		t.Fatalf("два якоря в запросе: %q, ждали expired", result)
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions"); rows != 0 {
		t.Fatal("запрос с двумя якорями открыл сессию")
	}
}

func TestCallbackDenied(t *testing.T) {
	// Review Focus 2: человек отказался у Telegram. Что именно приходит на адрес возврата, документация не говорит;
	// по OAuth — `error=access_denied` и `state` без кода: итог — `cancelled`, сессии нет, попытка погашена.
	s := newSite(t, config.WebLoginOn)
	for name, tail := range map[string]string{
		"error=access_denied": "&error=access_denied&error_description=The+user+denied",
		"без кода и ошибки":   "",
		"пустой код":          "&code=",
	} {
		b := s.browser()
		state := b.start("").Query().Get("state")
		target := Prefix + "web/callback?state=" + state + tail
		r := b.get(target)
		if result, query := landed(t, r); result != "cancelled" || len(query) != 1 || r.cookie(sessionCookieName) != nil {
			t.Fatalf("%s: %q; ждали ?tg=cancelled без сессии", name, r.header.Get("Location"))
		}
		// Попытка погашена: тот же state с кодом больше не принимается.
		if result, _ := landed(t, b.get(target+"&code=late")); result != "expired" {
			t.Fatalf("%s: код после отказа: %q, ждали expired", name, result)
		}
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions"); rows != 0 {
		t.Fatal("отказ человека открыл сессию")
	}
	if asks, _ := s.tg.asks(); asks != 0 {
		t.Fatal("отказ человека дошёл до обмена кода")
	}
	// Отказ с чужим state (без своей попытки) — `expired`, а не `cancelled`: чужая ссылка фразу не выбирает.
	if result, _ := landed(t, s.browser().get(Prefix+"web/callback?error=access_denied&state="+
		strings.Repeat("a", 43))); result != "expired" {
		t.Fatalf("отказ с чужим state: %q, ждали expired", result)
	}
}

func TestCallbackAfterTenMinutes(t *testing.T) {
	// Review Focus 2: прошло больше 10 минут — попытки нет: `expired`; за секунду до срока — вход.
	s := newSite(t, config.WebLoginOn)
	late, timely := s.browser(), s.browser()
	lateCallback, _ := s.tg.approve(late.start(""), nina)
	timelyCallback, _ := s.tg.approve(timely.start(""), nina)
	s.later(10*time.Minute - time.Second)
	if result, _ := landed(t, timely.get(timelyCallback)); result != "ok" {
		t.Fatalf("возврат за секунду до срока: %q, ждали ok", result)
	}
	s.later(time.Second)
	r := late.get(lateCallback)
	if result, _ := landed(t, r); result != "expired" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("возврат через 10 минут: %q; ждали expired без сессии", result)
	}
	if rows := s.sessions(ninaID); rows != 1 {
		t.Fatalf("сессий %d, ждали одну — от своевременного входа", rows)
	}
	if asks, _ := s.tg.asks(); asks != 1 {
		t.Fatalf("обменов кода %d, ждали один: просроченный возврат до Telegram не доходит", asks)
	}
}

func TestTwoTabsBothFinish(t *testing.T) {
	// Review Focus 2: вход начат в двух вкладках одного браузера. Вторая cookie попытки затирает первую: первая
	// вкладка получает `expired`, вторая — `ok`; ни одна не `500` и не JSON.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	first := b.start("")
	firstAnchor := b.jar[loginCookieName].Value
	second := b.start("settings")
	if b.jar[loginCookieName].Value == firstAnchor {
		t.Fatal("второй старт не сменил якорь браузера")
	}
	firstCallback, _ := s.tg.approve(first, nina)
	secondCallback, _ := s.tg.approve(second, nina)
	one := b.get(firstCallback)
	if result, _ := landed(t, one); result != "expired" || one.cookie(sessionCookieName) != nil || anchorDropped(one) {
		t.Fatalf("первая вкладка: %q (cookie попытки стёрта: %v); ждали expired без сессии, cookie второй вкладки цела",
			result, anchorDropped(one))
	}
	// Возврат первой вкладки cookie попытки не тронул: она — второй вкладки, и та входит.
	two := b.get(secondCallback)
	if result, query := landed(t, two); result != "ok" || query.Get("open") != "accounts" {
		t.Fatalf("вторая вкладка: %q; ждали ok с open=accounts", two.header.Get("Location"))
	}
	if rows := s.sessions(ninaID); rows != 1 {
		t.Fatalf("сессий %d, ждали одну", rows)
	}

	// Обратный порядок: вторая вкладка возвращается первой и входит; первая потом получает `expired`, и сессию второй
	// это не трогает.
	b = s.browser()
	first = b.start("")
	second = b.start("")
	firstCallback, _ = s.tg.approve(first, nina)
	secondCallback, _ = s.tg.approve(second, nina)
	if result, _ := landed(t, b.get(secondCallback)); result != "ok" {
		t.Fatalf("вторая вкладка первой: %q, ждали ok", result)
	}
	value := b.sessionValue()
	one = b.get(firstCallback)
	if result, _ := landed(t, one); result != "expired" || one.cookie(sessionCookieName) != nil ||
		b.sessionValue() != value {
		t.Fatalf("первая вкладка после второй: %q; ждали expired без новой сессии", result)
	}
	if rows := s.sessions(ninaID); rows != 2 {
		t.Fatalf("сессий %d, ждали две — по одной на каждый состоявшийся вход", rows)
	}
	// Сессия второй вкладки от возврата первой не пострадала.
	if me := b.me(); me.status != http.StatusOK {
		t.Fatalf("web/me после двух вкладок: %d %s", me.status, me.raw)
	}
}

func TestCallbackTelegramFails(t *testing.T) {
	// Review Focus 5: Telegram не ответил на обмен кода, отверг его, ответил мусором, сменил ключи или прислал токен
	// не для нас — «не получилось, попробуйте ещё раз» (`failed`), сессии нет, человека в учёте нет.
	for name, spoil := range map[string]func(i *fakeIssuer){
		"обмен 503": func(i *fakeIssuer) {
			i.answer = func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "down", http.StatusServiceUnavailable) }
		},
		"обмен отвергнут": func(i *fakeIssuer) {
			i.answer = func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
			}
		},
		"ответ — мусор": func(i *fakeIssuer) {
			i.answer = func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) }
		},
		"токена нет": func(i *fakeIssuer) {
			i.answer = func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"access_token":"a"}`)) }
		},
		"ключи не отдаются": func(i *fakeIssuer) { i.keysDown = true },
		"токен не нам":      func(i *fakeIssuer) { i.edit = func(c map[string]any) { c["aud"] = "another-client" } },
		"чужой издатель":    func(i *fakeIssuer) { i.edit = func(c map[string]any) { c["iss"] = "https://evil.example" } },
		"чужой nonce":       func(i *fakeIssuer) { i.edit = func(c map[string]any) { c["nonce"] = strings.Repeat("n", 43) } },
		"в токене нет id":   func(i *fakeIssuer) { i.edit = func(c map[string]any) { delete(c, "id") } },
		"токен протух":      func(i *fakeIssuer) { i.edit = func(c map[string]any) { c["exp"] = c["iat"].(int64) - 3600 } },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, config.WebLoginOn)
			s.tg.set(spoil)
			b := s.browser()
			callback, _ := s.tg.approve(b.start(""), nina)
			r := b.get(callback)
			if result, query := landed(t, r); result != "failed" || len(query) != 1 || r.cookie(sessionCookieName) != nil {
				t.Fatalf("возврат: %q; ждали ?tg=failed без сессии", r.header.Get("Location"))
			}
			if rows := s.rows("SELECT count(*) FROM telegram.web_sessions"); rows != 0 {
				t.Fatal("несостоявшийся вход открыл сессию")
			}
			if s.known(ninaID) {
				t.Fatal("несостоявшийся вход завёл человека в учёте")
			}
			// Причина — в журнале словом (без неё первый живой вход не скажет, чего не хватило), вид отказа — тоже.
			log := s.log.String()
			if !strings.Contains(log, `"action":"web-callback"`) || !strings.Contains(log, `"result":"failed"`) ||
				!regexp.MustCompile(`"reason":"[^"]+"`).MatchString(log) {
				t.Fatalf("в журнале нет причины несостоявшегося входа: %s", log)
			}
			// Уже вошедшие от Telegram не зависят — проверяется в TestWebSessionGuards; здесь — что повтор входа после
			// починки Telegram удаётся.
			s.tg.set(func(i *fakeIssuer) { i.answer, i.edit, i.keysDown = nil, nil, false })
			s.later(2 * time.Minute)
			b.enter(nina)
		})
	}
}

func TestSignedInDoesNotNeedTelegram(t *testing.T) {
	// Review Focus 5: Telegram лежит — уже вошедшие работают: сессия от него не зависит.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	b.enter(nina)
	tokens, keys := s.tg.asks()
	s.tg.server.Close()
	for range 3 {
		if me := b.me(); me.status != http.StatusOK {
			t.Fatalf("web/me при лежащем Telegram: %d %s", me.status, me.raw)
		}
	}
	if nowTokens, nowKeys := s.tg.asks(); nowTokens != tokens || nowKeys != keys {
		t.Fatal("запрос с сессией ходил к Telegram")
	}
}

func TestCallbackTestersOnly(t *testing.T) {
	// Решение 22: на ступени `testers` входят только проверяющие (TELEGRAM_TESTERS). Остальным — `closed`: ни
	// человека в учёте, ни сессии. Начать вход может любой — кто он, до возврата неизвестно.
	s := newSite(t, config.WebLoginTesters)
	const testerID int64 = 8000000088
	s.tester(testerID)
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	r := b.get(callback)
	if result, query := landed(t, r); result != "closed" || len(query) != 1 || r.cookie(sessionCookieName) != nil {
		t.Fatalf("не проверяющий: %q; ждали ?tg=closed без сессии", r.header.Get("Location"))
	}
	if s.known(ninaID) || s.sessions(ninaID) != 0 {
		t.Fatal("не проверяющий оказался в учёте или получил сессию")
	}
	if asked := s.pictures.askedPeople(); slices.Contains(asked, ninaID) {
		t.Fatal("у не проверяющего спросили фото")
	}
	tester := s.browser()
	tester.enter(map[string]any{"id": testerID, "given_name": "Тест"})
	if me := tester.me(); me.status != http.StatusOK || me.body["name"] != "Тест" {
		t.Fatalf("web/me проверяющего: %d %s", me.status, me.raw)
	}
	// Без списка проверяющих (Tester nil) ступень `testers` не пускает никого.
	none := newSite(t, config.WebLoginTesters, func(o *Options) { o.Tester = nil })
	nb := none.browser()
	callback, _ = none.tg.approve(nb.start(""), nina)
	if result, _ := landed(t, nb.get(callback)); result != "closed" {
		t.Fatalf("ступень testers без списка: %q, ждали closed", result)
	}
}

func TestCallbackWhenOff(t *testing.T) {
	// Вход выключили, пока человек был у Telegram (или служба не готова): возврат — `failed`, попытка не тронута,
	// к Telegram не ходили. Ответ — тот же `303`, без JSON и `500`.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	s.stage(config.WebLoginOff)
	r := b.get(callback)
	if result, _ := landed(t, r); result != "failed" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("возврат при выключенном входе: %q; ждали failed без сессии", result)
	}
	if asks, _ := s.tg.asks(); asks != 0 || s.logins() != 1 {
		t.Fatalf("выключенный вход ходил к Telegram (%d) или тронул попытку (осталось %d)", asks, s.logins())
	}
	s.stage(config.WebLoginOn)
	s.api.Attach(nil)
	if result, _ := landed(t, s.browser().get(callback)); result != "failed" {
		t.Fatalf("возврат без базы: %q, ждали failed", result)
	}
	// Служба без источника сайта: вести некуда, кроме главной того же узла.
	bare := newSite(t, config.WebLoginOn, func(o *Options) { o.WebOrigin = "" })
	out := bare.browser().get(Prefix + "web/callback?code=x&state=" + strings.Repeat("a", 43))
	if out.status != http.StatusSeeOther || out.header.Get("Location") != "/?tg=failed" {
		t.Fatalf("возврат у службы без источника: %d на %q; ждали 303 на /?tg=failed", out.status,
			out.header.Get("Location"))
	}
}

func TestCallbackLimits(t *testing.T) {
	// Возвратов — 20 с адреса за 10 минут: сверх — тот же `303` с `failed` (не 429 и не JSON: это переход человека),
	// без обращения к учёту и Telegram. Предел тратит только возврат, дошедший до учёта: со `state` и якорем по
	// образцу. Возврат без cookie попытки его не тратит — иначе любая страница сожгла бы человеку его 20 возвратов
	// картинками `<img src=…/web/callback>` (cookie `SameSite=Lax` с ними не идёт), и он не смог бы войти. Обменов
	// кода — не больше 60 в минуту на всю службу (Ruling 15 сверки): с нашей парой клиента Telegram засыпать нельзя.
	s := newSite(t, config.WebLoginOn)
	junk := Prefix + "web/callback?code=x&state=" + strings.Repeat("a", 43)
	for n := range 3 * webCallbacksPerIP {
		target := junk
		if n%2 == 1 {
			target = Prefix + "web/callback?code=x&state=short" // и state не по образцу — так же даром
		}
		if result, _ := landed(t, s.browser().get(target)); result != "expired" {
			t.Fatalf("возврат без cookie %d: %q, ждали expired", n+1, result)
		}
	}
	b := s.browser()
	b.enter(nina)
	if s.sessions(ninaID) != 1 {
		t.Fatal("после шестидесяти возвратов без cookie с того же адреса человек не вошёл")
	}
	// Журнал такими возвратами не заливается: о дешёвых отказах адреса — не больше пяти строк за 10 минут.
	cheap := strings.Count(s.log.String(), `"reason":"cookie попытки нет или она не по образцу"`) +
		strings.Count(s.log.String(), `"reason":"state нет или он не по образцу"`)
	if cheap != webCallbackNotesPerIP {
		t.Fatalf("строк журнала о возвратах без попытки — %d, ждали %d", cheap, webCallbackNotesPerIP)
	}

	// Возврат по образцу (state и якорь есть, попытки такой нет) доходит до учёта и предел тратит.
	s = newSite(t, config.WebLoginOn)
	for n := range webCallbacksPerIP {
		guess := s.browser()
		guess.planted = []*http.Cookie{{Name: loginCookieName, Value: rawURL(bytes.Repeat([]byte{byte(n)}, 32))}}
		if result, _ := landed(t, guess.get(junk)); result != "expired" {
			t.Fatalf("возврат %d: %q, ждали expired", n+1, result)
		}
	}
	b = s.browser()
	b.ip = "198.51.100.20"
	callback, _ := s.tg.approve(b.start(""), nina)
	b.ip = personIP
	if result, _ := landed(t, b.get(callback)); result != "failed" {
		t.Fatalf("возврат сверх предела адреса: %q, ждали failed", result)
	}
	if asks, _ := s.tg.asks(); asks != 0 || s.sessions(ninaID) != 0 || s.logins() != 1 {
		t.Fatalf("возврат сверх предела дошёл до Telegram, открыл сессию или тронул попытку (попыток %d)", s.logins())
	}
	// Предел — адреса, а не службы: с другого адреса та же попытка заканчивается входом.
	b.ip = "198.51.100.21"
	if result, _ := landed(t, b.get(callback)); result != "ok" {
		t.Fatalf("тот же возврат с другого адреса: %q, ждали ok", result)
	}

	// Предел обменов — на службу: с разных адресов.
	s = newSite(t, config.WebLoginOn)
	s.api.webExchanges = newLimiter(2, time.Minute)
	for n := range 3 {
		b := s.browser()
		b.ip = "198.51.100." + strconv.Itoa(30+n)
		callback, _ := s.tg.approve(b.start(""), map[string]any{"id": ninaID + int64(n), "given_name": "Нина"})
		want := "ok"
		if n == 2 {
			want = "failed"
		}
		if result, _ := landed(t, b.get(callback)); result != want {
			t.Fatalf("вход %d при пределе обменов 2: %q, ждали %q", n+1, result, want)
		}
	}
	if asks, _ := s.tg.asks(); asks != 2 {
		t.Fatalf("обменов кода %d, ждали два: третий — сверх предела службы", asks)
	}
}

func TestCallbackCodeLength(t *testing.T) {
	// Код возврата длиннее 2048 знаков к Telegram не уходит (у него код — десятки знаков): `failed` без обмена, а
	// попытка погашена. Код ровно в 2048 — уходит (и Telegram его отвергает: такого он не выдавал).
	s := newSite(t, config.WebLoginOn)
	for _, c := range []struct {
		length, asks int
	}{{2049, 0}, {64 << 8, 0}, {2048, 1}} {
		b := s.browser()
		state := b.start("").Query().Get("state")
		target := Prefix + "web/callback?state=" + state + "&code=" + strings.Repeat("c", c.length)
		r := b.get(target)
		if result, _ := landed(t, r); result != "failed" || r.cookie(sessionCookieName) != nil || !anchorDropped(r) {
			t.Fatalf("код в %d знаков: %q; ждали failed без сессии, cookie попытки стёрта", c.length, result)
		}
		if asks, _ := s.tg.asks(); asks != c.asks {
			t.Fatalf("код в %d знаков: обменов %d, ждали %d", c.length, asks, c.asks)
		}
	}
	if s.logins() != 0 {
		t.Fatalf("попыток в учёте %d: возврат с негодным кодом попытку не погасил", s.logins())
	}
}

func TestCallbackIsGetOnly(t *testing.T) {
	// Возврат — переход `GET`. `HEAD` (предпросмотр ссылки, проверка адреса) под маршрут `GET` тоже подходит и забрал
	// бы попытку, не показав человеку ничего: ему — `405`, попытка цела, и следом `GET` входит.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	r := b.send(http.MethodHead, callback, "")
	if r.status != http.StatusMethodNotAllowed || r.header.Get("Allow") != "GET" || len(r.set) != 0 ||
		r.header.Get("Location") != "" || r.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("HEAD возврата: %d, Allow %q, cookie %d, Location %q; ждали 405, Allow: GET, без cookie и перехода",
			r.status, r.header.Get("Allow"), len(r.set), r.header.Get("Location"))
	}
	if asks, _ := s.tg.asks(); asks != 0 || s.logins() != 1 {
		t.Fatalf("HEAD возврата дошёл до Telegram (%d) или забрал попытку (осталось %d)", asks, s.logins())
	}
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		if r := b.send(method, callback, "", ownHeaders...); r.status != http.StatusMethodNotAllowed {
			t.Fatalf("%s возврата: %d, ждали 405", method, r.status)
		}
	}
	if result, _ := landed(t, b.get(callback)); result != "ok" {
		t.Fatalf("GET после HEAD: %q, ждали ok", result)
	}
}

func TestReloginClosesTheOldSession(t *testing.T) {
	// Человек вошёл ещё раз в том же браузере (другим аккаунтом или тем же): прежняя сессия этого браузера закрыта —
	// иначе её строка жила бы ещё 30 суток и занимала одно из десяти устройств, а значение прежней cookie оставалось
	// бы входом. Другие устройства не тронуты.
	s := newSite(t, config.WebLoginOn)
	b, home := s.browser(), s.browser()
	b.enter(nina)
	home.enter(nina)
	old := b.sessionValue()
	b.enter(nina)
	if b.sessionValue() == old {
		t.Fatal("повторный вход оставил прежнее значение cookie")
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE token_hash = $1", hashOf(old)); rows != 0 {
		t.Fatal("строка прежней сессии браузера после повторного входа осталась в учёте")
	}
	if s.sessions(ninaID) != 2 {
		t.Fatalf("сессий %d, ждали две: новая этого браузера и второе устройство", s.sessions(ninaID))
	}
	replay := s.browser()
	replay.planted = []*http.Cookie{{Name: sessionCookieName, Value: old}}
	if r := replay.me(); r.status != http.StatusUnauthorized {
		t.Fatalf("прежняя cookie после повторного входа: %d, ждали 401", r.status)
	}
	if me := home.me(); me.status != http.StatusOK {
		t.Fatalf("второе устройство после повторного входа первого: %d %s", me.status, me.raw)
	}
	// Вошёл другой человек — прежняя сессия браузера (чужая для него) закрыта так же: браузер её больше не держит.
	other := map[string]any{"id": int64(8000000099), "given_name": "Олег"}
	current := b.sessionValue()
	b.enter(other)
	if s.sessions(ninaID) != 1 || s.sessions(8000000099) != 1 {
		t.Fatalf("после входа другого человека: у прежнего %d сессий, у нового %d; ждали по одной", s.sessions(ninaID),
			s.sessions(8000000099))
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE token_hash = $1", hashOf(current)); rows != 0 {
		t.Fatal("сессия прежнего человека в этом браузере не закрыта")
	}
	// Несостоявшийся вход прежнюю сессию не трогает: человек остаётся вошедшим.
	kept := b.sessionValue()
	s.tg.set(func(i *fakeIssuer) { i.keysDown = true })
	s.later(2 * time.Hour) // ключи Telegram в памяти службы — час
	callback, _ := s.tg.approve(b.start(""), nina)
	if result, _ := landed(t, b.get(callback)); result != "failed" {
		t.Fatalf("вход при молчащих ключах: %q, ждали failed", result)
	}
	if b.sessionValue() != kept || s.sessions(8000000099) != 1 {
		t.Fatal("несостоявшийся вход закрыл прежнюю сессию браузера")
	}
	if me := b.me(); me.status != http.StatusOK || me.body["name"] != "Олег" {
		t.Fatalf("web/me после несостоявшегося входа: %d %s", me.status, me.raw)
	}
	// Мусор и две cookie сессии входу не мешают — закрывать по ним нечего.
	s.tg.set(func(i *fakeIssuer) { i.keysDown = false })
	odd := s.browser()
	odd.planted = []*http.Cookie{{Name: sessionCookieName, Value: "garbage"}, {Name: sessionCookieName, Value: kept}}
	callback, _ = s.tg.approve(odd.start(""), nina)
	if result, _ := landed(t, odd.get(callback)); result != "ok" || s.sessions(8000000099) != 1 {
		t.Fatalf("вход с двумя cookie сессии в запросе: %q (сессий Олега %d); ждали ok, чужая сессия цела", result,
			s.sessions(8000000099))
	}
}

func TestFailedReloginDropsDeadCookie(t *testing.T) {
	// Волна правок А: человек входит ещё раз в том же браузере, прежняя сессия уже закрыта, а новая не открылась (учёт
	// не ответил). Значение прежней cookie больше ничего не открывает — ответ возврата её стирает, и браузер не носит
	// мёртвую cookie до следующего запроса.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	b.enter(nina)
	old := b.sessionValue()
	dbExec(t, s.address, `CREATE FUNCTION telegram.test_refuse_session() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'отказ' USING ERRCODE = '57014'; END $$`)
	dbExec(t, s.address, `CREATE TRIGGER test_refuse_session BEFORE INSERT ON telegram.web_sessions
		FOR EACH ROW EXECUTE FUNCTION telegram.test_refuse_session()`)
	callback, _ := s.tg.approve(b.start(""), nina)
	r := b.get(callback)
	if result, _ := landed(t, r); result != "failed" {
		t.Fatalf("вход при сбое учёта: %q, ждали failed", result)
	}
	wantDropped(t, "несостоявшийся повторный вход", r)
	if b.sessionValue() != "" {
		t.Fatal("браузер остался с cookie закрытой сессии")
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE token_hash = $1", hashOf(old)); rows != 0 {
		t.Fatal("строка прежней сессии осталась в учёте")
	}
	// Несостоявшийся вход без прежней cookie — стирать нечего: ответ cookie сессии не трогает.
	fresh := s.browser()
	callback, _ = s.tg.approve(fresh.start(""), nina)
	r = fresh.get(callback)
	if result, _ := landed(t, r); result != "failed" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("вход без прежней сессии при сбое учёта: %q, cookie сессии %+v", result, r.cookie(sessionCookieName))
	}
}

// probeMethods — методы, на которые probe вешает ручку под обёрткой.
var probeMethods = []string{http.MethodPatch, http.MethodPost, http.MethodPut, http.MethodDelete}

// probe вешает на API мира ручку `web/probe` под withWebSession на каждый изменяющий метод: она отдаёт, с чем обёртка
// пустила запрос. Своих изменяющих ручек под обёрткой в задаче 5 нет (они — в задаче 6), а правило источника — есть.
func (s *site) probe() {
	for _, method := range probeMethods {
		s.api.mux.HandleFunc(method+" "+Prefix+"web/probe", s.api.withWebSession("web-probe",
			func(w http.ResponseWriter, _ *http.Request, _ *Backend, session webapp.Session) {
				writeJSON(w, http.StatusOK, map[string]any{"user": session.UserID, "place": session.PlaceID,
					"origin": session.Origin.UnixMicro(), "exp": session.Exp.UnixMicro()})
			}))
	}
}

func TestWebSessionGuards(t *testing.T) {
	// Обёртка ручек сайта: без cookie, с мусором и с незнакомым значением — `401 TG_WEB_SESSION`, и cookie стёрта
	// (сайт тихо становится «не вошёл»). Такие отказы — в счёт отказов без опознания адреса: 31-й — 429.
	s := newSite(t, config.WebLoginOn)
	s.probe()
	signed := s.browser()
	signed.enter(nina)
	created := s.clock()
	unknown := rawURL(bytes.Repeat([]byte{7}, 32))
	cases := map[string][]*http.Cookie{
		"нет cookie":         nil,
		"мусор":              {{Name: sessionCookieName, Value: "garbage"}},
		"пустая":             {{Name: sessionCookieName, Value: ""}},
		"42 знака":           {{Name: sessionCookieName, Value: unknown[:42]}},
		"44 знака":           {{Name: sessionCookieName, Value: unknown + "A"}},
		"не base64url":       {{Name: sessionCookieName, Value: strings.Repeat("+", 43)}},
		"незнакомое":         {{Name: sessionCookieName, Value: unknown}},
		"значение якоря":     {{Name: loginCookieName, Value: signed.sessionValue()}},
		"под другим именем":  {{Name: "cord-tg", Value: signed.sessionValue()}},
		"хэш вместо cookie":  {{Name: sessionCookieName, Value: rawURL(hashOf(signed.sessionValue()))}},
		"сессия Mini App":    {{Name: sessionCookieName, Value: sessionFor(webapp.Session{UserID: ninaID, Exp: now.Add(time.Hour), Origin: now})}},
		"две cookie, обе не": {{Name: sessionCookieName, Value: unknown}, {Name: sessionCookieName, Value: unknown}},
	}
	refused := 0
	for name, cookies := range cases {
		b := s.browser()
		b.planted = cookies
		r := b.me()
		refused++
		if r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" || len(r.body) != 2 {
			t.Fatalf("%s: %d %s; ждали 401 TG_WEB_SESSION", name, r.status, r.raw)
		}
		wantDropped(t, name, r)
		if got := r.header.Get("Cache-Control"); got != "no-store" {
			t.Fatalf("%s: Cache-Control %q, ждали no-store", name, got)
		}
	}
	// `Authorization: Session …` Mini App ручкам сайта не доказательство, и наоборот: cookie сайта — не сессия Mini App.
	miniApp := "Authorization: Session " + sessionFor(webapp.Session{UserID: ninaID, Exp: now.Add(time.Hour), Origin: now})
	if r := s.browser().send(http.MethodGet, Prefix+"web/me", "", miniApp); r.status != http.StatusUnauthorized ||
		r.code() != "TG_WEB_SESSION" {
		t.Fatalf("web/me с сессией Mini App в заголовке: %d %s", r.status, r.raw)
	}
	refused++
	if r := signed.send(http.MethodGet, Prefix+"app/me", ""); r.status != http.StatusUnauthorized ||
		r.code() != "TG_SESSION" {
		t.Fatalf("app/me с cookie сайта: %d %s; ждали 401 TG_SESSION", r.status, r.raw)
	}
	refused++

	// Изменяющий запрос — только со страницы Cord (решение 9): без источника — `403 TG_WEB_ORIGIN`, и с действующей
	// сессией тоже — у каждого метода, кроме `GET` и `HEAD`.
	for _, method := range probeMethods {
		for name, headers := range map[string][]string{
			"без Origin":     {"X-Cord-Web: 1"},
			"соседнее имя":   {"Origin: https://admin.cord.online", "X-Cord-Web: 1"},
			"без X-Cord-Web": {"Origin: " + siteOrigin},
		} {
			r := signed.send(method, Prefix+"web/probe", "{}", headers...)
			refused++
			if r.status != http.StatusForbidden || r.code() != "TG_WEB_ORIGIN" || r.cookie(sessionCookieName) != nil {
				t.Fatalf("%s %s: %d %s; ждали 403 TG_WEB_ORIGIN, cookie не тронута", method, name, r.status, r.raw)
			}
		}
		if r := signed.own(method, "web/probe", "{}"); r.status != http.StatusOK || r.body["user"] != float64(ninaID) {
			t.Fatalf("%s со страницы Cord: %d %s; ждали 200", method, r.status, r.raw)
		}
	}
	if me := signed.me(); me.status != http.StatusOK || me.cookie(sessionCookieName) != nil {
		t.Fatalf("GET web/me без Origin: %d %s (cookie заново: %v); ждали 200 без новой cookie", me.status, me.raw,
			me.cookie(sessionCookieName) != nil)
	}
	if head := signed.send(http.MethodHead, Prefix+"web/me", ""); head.status != http.StatusOK {
		t.Fatalf("HEAD web/me без Origin: %d; ждали 200", head.status)
	}

	// 31-й отказ без опознания с адреса — 429; действующая сессия того же адреса при этом работает.
	for refused < strangersPerIP {
		if r := s.browser().me(); r.status != http.StatusUnauthorized {
			t.Fatalf("отказ %d: %d %s", refused+1, r.status, r.raw)
		}
		refused++
	}
	if r := s.browser().me(); r.status != http.StatusTooManyRequests || r.code() != "TG_RATE_LIMIT" {
		t.Fatalf("отказ сверх предела: %d %s; ждали 429 TG_RATE_LIMIT", r.status, r.raw)
	}
	if me := signed.me(); me.status != http.StatusOK {
		t.Fatalf("web/me вошедшего при исчерпанных отказах адреса: %d %s", me.status, me.raw)
	}

	// Обработчик получает сессию от её открытия, а не от этого запроса: по времени открытия сверяются отзывы.
	s.later(10 * time.Minute)
	ok := signed.own(http.MethodPatch, "web/probe", "{}")
	if ok.status != http.StatusOK || ok.body["user"] != float64(ninaID) || ok.body["place"] != "" ||
		ok.body["origin"] != float64(created.UnixMicro()) ||
		ok.body["exp"] != float64(created.Add(30*24*time.Hour).UnixMicro()) {
		t.Fatalf("PATCH со страницы Cord: %d %s; ждали сессию человека без места, от входа и на 30 суток", ok.status,
			ok.raw)
	}
}

func TestWebSessionLifetime(t *testing.T) {
	// Сессия живёт 30 суток без захода и 180 всего. Заход записывается не чаще раза в час — тогда cookie ставится
	// заново (срок в браузере идёт от последнего захода).
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	b.enter(nina)
	value := b.sessionValue()
	s.later(30 * time.Minute)
	if me := b.me(); me.status != http.StatusOK || me.cookie(sessionCookieName) != nil {
		t.Fatalf("заход через полчаса: %d, cookie заново: %v; ждали 200 без cookie", me.status,
			me.cookie(sessionCookieName) != nil)
	}
	s.later(31 * time.Minute)
	me := b.me()
	if me.status != http.StatusOK {
		t.Fatalf("заход через час: %d %s", me.status, me.raw)
	}
	renewed := me.cookie(sessionCookieName)
	wantCookie(t, renewed, sessionCookieName, "/", 2592000)
	if renewed.Value != value {
		t.Fatal("продление сменило значение cookie: сессия та же")
	}
	// 29 суток без захода — жива; ещё двое — нет.
	s.later(29 * 24 * time.Hour)
	if me := b.me(); me.status != http.StatusOK {
		t.Fatalf("заход через 29 суток: %d %s", me.status, me.raw)
	}
	s.later(31 * 24 * time.Hour)
	gone := b.me()
	if gone.status != http.StatusUnauthorized || gone.code() != "TG_WEB_SESSION" {
		t.Fatalf("заход через 31 сутки без захода: %d %s; ждали 401 TG_WEB_SESSION", gone.status, gone.raw)
	}
	wantDropped(t, "истёкшая сессия", gone)

	// Потолок 180 суток: у продления под самый потолок срок cookie — остаток жизни сессии, а не 30 суток.
	long := s.browser()
	long.enter(nina)
	for range 8 {
		s.later(20 * 24 * time.Hour)
		if me := long.me(); me.status != http.StatusOK {
			t.Fatalf("заход раз в 20 суток: %d %s", me.status, me.raw)
		}
	}
	s.later(19 * 24 * time.Hour) // 179 суток от входа
	last := long.me()
	if c := last.cookie(sessionCookieName); last.status != http.StatusOK || c == nil || c.MaxAge != 24*3600 {
		t.Fatalf("заход за сутки до потолка: %d, cookie %+v; ждали 200 и Max-Age в сутки", last.status, c)
	}
	s.later(24 * time.Hour)
	if r := long.me(); r.status != http.StatusUnauthorized {
		t.Fatalf("заход на 180-е сутки: %d %s; ждали 401", r.status, r.raw)
	}
}

func TestTwoSessionCookiesAreRefused(t *testing.T) {
	// Cookie сессии — `__Host-`: соседнее имя `*.cord.online` свою не подложит (раздел 5 сверки, п. 6; решение
	// контролёра 12). Защита в глубину осталась: если в запросе всё же две cookie сессии (браузер без поддержки
	// префикса), это отказ — какая из них чужая, служба не знает, и человек не должен оказаться в чужом аккаунте.
	s := newSite(t, config.WebLoginOn)
	attacker, victim := s.browser(), s.browser()
	attacker.enter(map[string]any{"id": int64(8000000666), "given_name": "Мэллори"})
	victim.enter(nina)
	foreign := attacker.sessionValue()
	for name, order := range map[string]func(b *browser){
		"чужая после своей": func(b *browser) { b.planted = []*http.Cookie{{Name: sessionCookieName, Value: foreign}} },
		"чужая перед своей": func(b *browser) {
			b.planted = []*http.Cookie{{Name: sessionCookieName, Value: b.sessionValue()}}
			b.jar[sessionCookieName] = &http.Cookie{Name: sessionCookieName, Value: foreign, Path: "/"}
		},
	} {
		b := s.browser()
		b.jar[sessionCookieName] = victim.jar[sessionCookieName]
		order(b)
		r := b.me()
		if r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" {
			t.Fatalf("%s: %d %s; ждали 401 TG_WEB_SESSION", name, r.status, r.raw)
		}
		if strings.Contains(r.raw, "Мэллори") || strings.Contains(r.raw, "Нина") {
			t.Fatalf("%s: ответ назвал человека: %s", name, r.raw)
		}
		wantDropped(t, name, r)
		if len(r.set) != 1 {
			t.Fatalf("%s: ответ поставил %d cookie, ждали одну — стёртую сессию (без Domain)", name, len(r.set))
		}
	}
	// Обе сессии в учёте целы: отказ — запросу, а не людям.
	if s.sessions(ninaID) != 1 || s.sessions(8000000666) != 1 {
		t.Fatal("отказ запросу с двумя cookie стёр сессию из учёта")
	}
}

func TestWebSessionSwitch(t *testing.T) {
	// Ruling 16 сверки: выключатель — серверный. `off` — ручки сайта отвечают `503 TG_OFF` и с действующей cookie
	// (сессии целы: включили обратно — работают); `testers` — так же сессии не проверяющего.
	s := newSite(t, config.WebLoginOn)
	const testerID int64 = 8000000088
	s.tester(testerID)
	b, tester := s.browser(), s.browser()
	b.enter(nina)
	tester.enter(map[string]any{"id": testerID, "given_name": "Тест"})

	s.stage(config.WebLoginOff)
	for name, who := range map[string]*browser{"вошедший": b, "проверяющий": tester, "без cookie": s.browser()} {
		r := who.me()
		if r.status != http.StatusServiceUnavailable || r.code() != "TG_OFF" || r.cookie(sessionCookieName) != nil {
			t.Fatalf("вход выключен, %s: %d %s; ждали 503 TG_OFF, cookie не тронута", name, r.status, r.raw)
		}
	}
	// Отказ выключенного входа не тратит отказы без опознания адреса (их 30 на адрес, общие с Mini App): вкладки
	// сайта, опрашивающие службу при выключенном входе, не запирают людям того же адреса вход в Mini App.
	for n := range 2 * strangersPerIP {
		if r := b.me(); r.status != http.StatusServiceUnavailable || r.code() != "TG_OFF" {
			t.Fatalf("вход выключен, запрос %d: %d %s; ждали 503 TG_OFF", n+1, r.status, r.raw)
		}
	}
	if ok, _, _ := s.api.strangers.peek("ip:"+personIP, s.clock()); !ok {
		t.Fatal("отказы выключенного входа исчерпали отказы без опознания адреса")
	}
	if r := s.browser().send(http.MethodGet, Prefix+"app/me", ""); r.status != http.StatusUnauthorized ||
		r.code() != "TG_SESSION" {
		t.Fatalf("Mini App с того же адреса после отказов выключенного входа: %d %s; ждали 401 TG_SESSION", r.status,
			r.raw)
	}
	s.stage(config.WebLoginTesters)
	if r := b.me(); r.status != http.StatusServiceUnavailable || r.code() != "TG_OFF" ||
		r.cookie(sessionCookieName) != nil {
		t.Fatalf("ступень testers, не проверяющий: %d %s; ждали 503 TG_OFF, cookie не тронута", r.status, r.raw)
	}
	if r := tester.me(); r.status != http.StatusOK {
		t.Fatalf("ступень testers, проверяющий: %d %s", r.status, r.raw)
	}
	if r := s.browser().me(); r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" {
		t.Fatalf("ступень testers, без cookie: %d %s; ждали 401 TG_WEB_SESSION", r.status, r.raw)
	}
	s.stage(config.WebLoginOn)
	if r := b.me(); r.status != http.StatusOK {
		t.Fatalf("вход снова включён: %d %s — сессия должна быть цела", r.status, r.raw)
	}
	// Выход работает на любой ступени: закрыть вход на устройстве можно всегда.
	s.stage(config.WebLoginOff)
	if r := b.own(http.MethodPost, "web/logout", ""); r.status != http.StatusNoContent || s.sessions(ninaID) != 0 {
		t.Fatalf("выход при выключенном входе: %d %s, сессий %d", r.status, r.raw, s.sessions(ninaID))
	}
}

func TestStageRefusalsDoNotFloodTheLog(t *testing.T) {
	// Волна правок А: ступень `off` (и `testers` для не проверяющего) — обычное состояние, а вкладка вошедшего
	// опрашивает службу раз в 15 секунд. Отказ ступени — строка журнала не на каждый запрос: с адреса — не больше
	// webCallbackNotesPerIP строк за 10 минут, как у дешёвых отказов возврата. Ответ при этом — тот же `503 TG_OFF`.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	b.enter(nina)
	lines := func() int { return strings.Count(s.log.String(), "вход на сайте выключен") }
	for _, stage := range []string{config.WebLoginOff, config.WebLoginTesters} {
		s.stage(stage)
		before := strings.Count(s.log.String(), `"code":"TG_OFF"`)
		for n := range 4 * webCallbackNotesPerIP {
			if r := b.me(); r.status != http.StatusServiceUnavailable || r.code() != "TG_OFF" {
				t.Fatalf("%s, запрос %d: %d %s; ждали 503 TG_OFF", stage, n+1, r.status, r.raw)
			}
		}
		if got := strings.Count(s.log.String(), `"code":"TG_OFF"`) - before; got < 1 || got > webCallbackNotesPerIP {
			t.Fatalf("%s: строк журнала об отказе ступени %d на %d запросов; ждали от одной до %d", stage, got,
				4*webCallbackNotesPerIP, webCallbackNotesPerIP)
		}
	}
	if lines() == 0 {
		t.Fatal("в журнале нет причины отказа ступени")
	}
}

func TestErasedPersonSessionIsRefused(t *testing.T) {
	// Review Focus 3: «Удалить мои данные» в Mini App, пока сайт открыт. Сайт на следующем же запросе — «не вошёл»:
	// `401 TG_WEB_SESSION` и стёртая cookie, без экрана ошибки.
	s := newSite(t, config.WebLoginOn)
	b, second := s.browser(), s.browser()
	b.enter(nina)
	second.enter(nina)
	if me := b.me(); me.status != http.StatusOK {
		t.Fatalf("web/me до удаления: %d %s", me.status, me.raw)
	}
	s.later(time.Minute)
	if err := s.st.Erase(t.Context(), ninaID, s.api.revocationKey(ninaID), s.clock); err != nil {
		t.Fatal(err)
	}
	for name, who := range map[string]*browser{"первое устройство": b, "второе устройство": second} {
		r := who.me()
		if r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" {
			t.Fatalf("%s после удаления: %d %s; ждали 401 TG_WEB_SESSION", name, r.status, r.raw)
		}
		wantDropped(t, name, r)
	}
	if rows := s.sessions(ninaID); rows != 0 {
		t.Fatalf("после удаления данных у человека %d сессий", rows)
	}

	// Второй слой (решение 8): строка сессии цела, а отзыв есть — так выглядит стирание, которое обёртка застала
	// посередине. Сессия, открытая до отзыва, не принимается; открытая после — работает.
	s.later(2 * time.Second)
	old := s.browser()
	old.enter(nina)
	s.later(time.Second)
	if err := s.st.Revoke(t.Context(), s.api.revocationKey(ninaID), s.clock()); err != nil {
		t.Fatal(err)
	}
	r := old.me()
	if r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" || s.sessions(ninaID) != 1 {
		t.Fatalf("сессия до отзыва: %d %s (строк %d); ждали 401 TG_WEB_SESSION при целой строке", r.status, r.raw,
			s.sessions(ninaID))
	}
	wantDropped(t, "отозванная сессия", r)
	s.later(2 * time.Second)
	fresh := s.browser()
	fresh.enter(nina)
	if me := fresh.me(); me.status != http.StatusOK {
		t.Fatalf("вход после удаления данных: %d %s — человек новый, вход ему открыт", me.status, me.raw)
	}
}

func TestLoginFinishedAfterEraseIsRefused(t *testing.T) {
	// Ruling 8 проверки задачи 4: доказательство входа — токен Telegram, и его момент — `iat`. Человек удалил данные,
	// пока шёл возврат (токен уже выдан): вход не заводит его заново и сессию не открывает — `failed`.
	s := newSite(t, config.WebLoginOn)
	first := s.browser()
	first.enter(nina)
	s.later(time.Minute)
	s.tg.set(func(i *fakeIssuer) {
		i.afterToken = func() {
			// Токен выдан; секундой позже человек нажал «Удалить мои данные»; служба дошла до учёта ещё секундой позже.
			s.later(time.Second)
			if err := s.st.Erase(context.Background(), ninaID, s.api.revocationKey(ninaID), s.clock); err != nil {
				t.Error(err)
			}
			s.later(time.Second)
		}
	})
	b := s.browser()
	callback, _ := s.tg.approve(b.start(""), nina)
	r := b.get(callback)
	if result, _ := landed(t, r); result != "failed" || r.cookie(sessionCookieName) != nil {
		t.Fatalf("вход, законченный после удаления данных: %q; ждали failed без сессии", result)
	}
	if s.known(ninaID) || s.sessions(ninaID) != 0 {
		t.Fatal("вход, законченный после удаления, завёл человека заново или открыл сессию")
	}
	if me := first.me(); me.status != http.StatusUnauthorized {
		t.Fatalf("прежняя сессия после удаления: %d", me.status)
	}
	// Новый вход — с новым токеном — открыт.
	s.tg.set(func(i *fakeIssuer) { i.afterToken = nil })
	s.later(time.Minute)
	s.browser().enter(nina)
}

func TestLogoutClosesOnlyThisDevice(t *testing.T) {
	// Review Focus 1: чужой компьютер — вошёл и нажал «Выйти». Строка сессии этого устройства стёрта (украденная
	// копия cookie больше ничего не открывает), cookie в браузере стёрта; второе устройство человека работает.
	s := newSite(t, config.WebLoginOn)
	foreign, home := s.browser(), s.browser()
	foreign.enter(nina)
	home.enter(nina)
	stolen := foreign.sessionValue()
	if s.sessions(ninaID) != 2 {
		t.Fatalf("сессий %d, ждали две", s.sessions(ninaID))
	}

	// Выход — запрос с изменением: только со страницы Cord (Ruling 6). Чужой сайт человека не разлогинит.
	for name, headers := range map[string][]string{
		"без Origin":     {"X-Cord-Web: 1"},
		"соседнее имя":   {"Origin: https://admin.cord.online", "X-Cord-Web: 1"},
		"без X-Cord-Web": {"Origin: " + siteOrigin},
	} {
		r := foreign.send(http.MethodPost, Prefix+"web/logout", "", headers...)
		if r.status != http.StatusForbidden || r.code() != "TG_WEB_ORIGIN" || len(r.set) != 0 {
			t.Fatalf("выход %s: %d %s; ждали 403 TG_WEB_ORIGIN, cookie не тронута", name, r.status, r.raw)
		}
	}
	if s.sessions(ninaID) != 2 || foreign.sessionValue() != stolen {
		t.Fatal("чужой запрос выхода закрыл сессию")
	}

	out := foreign.own(http.MethodPost, "web/logout", "")
	if out.status != http.StatusNoContent || out.raw != "" || out.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("выход: %d %s", out.status, out.raw)
	}
	wantDropped(t, "выход", out)
	if foreign.sessionValue() != "" {
		t.Fatal("после выхода cookie осталась в браузере")
	}
	if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE token_hash = $1", hashOf(stolen)); rows != 0 {
		t.Fatal("строка сессии вышедшего устройства осталась в учёте")
	}
	if s.sessions(ninaID) != 1 {
		t.Fatalf("после выхода сессий %d, ждали одну — второго устройства", s.sessions(ninaID))
	}
	// Украденная копия cookie вышедшего устройства — не вход.
	thief := s.browser()
	thief.planted = []*http.Cookie{{Name: sessionCookieName, Value: stolen}}
	if r := thief.me(); r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" {
		t.Fatalf("украденная cookie после выхода: %d %s; ждали 401 TG_WEB_SESSION", r.status, r.raw)
	}
	// Второе устройство работает.
	if me := home.me(); me.status != http.StatusOK || me.body["name"] != "Нина Ильина" {
		t.Fatalf("второе устройство после выхода первого: %d %s", me.status, me.raw)
	}
	// Повтор выхода и выход без сессии — тоже 204 и стёртая cookie.
	for name, who := range map[string]*browser{"повтор": foreign, "без сессии": s.browser()} {
		r := who.own(http.MethodPost, "web/logout", "")
		if r.status != http.StatusNoContent {
			t.Fatalf("выход (%s): %d %s; ждали 204", name, r.status, r.raw)
		}
		wantDropped(t, "выход ("+name+")", r)
	}
	// Мусор в cookie — 204 без обращения к учёту; человек при этом цел.
	junk := s.browser()
	junk.planted = []*http.Cookie{{Name: sessionCookieName, Value: "garbage"}}
	if r := junk.own(http.MethodPost, "web/logout", ""); r.status != http.StatusNoContent {
		t.Fatalf("выход с мусором в cookie: %d %s", r.status, r.raw)
	}
	if s.sessions(ninaID) != 1 || !s.known(ninaID) {
		t.Fatal("выход тронул чужое: сессию второго устройства или самого человека")
	}
	// Выход только POST.
	if r := home.send(http.MethodGet, Prefix+"web/logout", "", ownHeaders...); r.status != http.StatusMethodNotAllowed ||
		s.sessions(ninaID) != 1 {
		t.Fatalf("GET web/logout: %d, сессий %d; ждали 405 и целую сессию", r.status, s.sessions(ninaID))
	}
}

func TestLogoutWithTwoCookiesClosesOwn(t *testing.T) {
	// В запросе выхода две cookie сессии (при `__Host-` такого быть не должно — защита в глубину). Выход закрывает обе
	// названные сессии: своя закрыта наверняка, в каком бы порядке они ни пришли, а закрытие чужой человеку не вредит.
	s := newSite(t, config.WebLoginOn)
	attacker := s.browser()
	attacker.enter(map[string]any{"id": int64(8000000666), "given_name": "Мэллори"})
	foreign := attacker.sessionValue()
	for name, order := range map[string]func(b *browser){
		"чужая после своей": func(b *browser) { b.planted = []*http.Cookie{{Name: sessionCookieName, Value: foreign}} },
		"чужая перед своей": func(b *browser) {
			b.planted = []*http.Cookie{{Name: sessionCookieName, Value: b.sessionValue()}}
			b.jar[sessionCookieName] = &http.Cookie{Name: sessionCookieName, Value: foreign, Path: "/"}
		},
	} {
		victim := s.browser()
		victim.enter(nina)
		own := victim.sessionValue()
		order(victim)
		r := victim.own(http.MethodPost, "web/logout", "")
		if r.status != http.StatusNoContent {
			t.Fatalf("%s: выход %d %s", name, r.status, r.raw)
		}
		wantDropped(t, name, r)
		if len(r.set) != 1 {
			t.Fatalf("%s: выход поставил %d cookie, ждали одну — стёртую сессию (без Domain)", name, len(r.set))
		}
		if rows := s.rows("SELECT count(*) FROM telegram.web_sessions WHERE token_hash = $1", hashOf(own)); rows != 0 {
			t.Fatalf("%s: своя сессия после выхода осталась в учёте", name)
		}
	}
	if s.sessions(ninaID) != 0 {
		t.Fatalf("после выходов у человека %d сессий", s.sessions(ninaID))
	}
}

func TestLogoutLimitAndLedgerFailure(t *testing.T) {
	// Выход с cookie по образцу — запись в учёт от неопознанного: предел на адрес. Сверх него — 429, но cookie в
	// браузере стёрта всё равно. Учёт не ответил — `503 TG_OFF`, cookie стёрта: на этом устройстве входа больше нет.
	s := newSite(t, config.WebLoginOn)
	unknown := rawURL(bytes.Repeat([]byte{9}, 32))
	for n := range webLogoutsPerIP {
		b := s.browser()
		b.planted = []*http.Cookie{{Name: sessionCookieName, Value: unknown}}
		if r := b.own(http.MethodPost, "web/logout", ""); r.status != http.StatusNoContent {
			t.Fatalf("выход %d: %d %s", n+1, r.status, r.raw)
		}
	}
	b := s.browser()
	b.planted = []*http.Cookie{{Name: sessionCookieName, Value: unknown}}
	r := b.own(http.MethodPost, "web/logout", "")
	if r.status != http.StatusTooManyRequests || r.code() != "TG_RATE_LIMIT" {
		t.Fatalf("выход сверх предела: %d %s; ждали 429", r.status, r.raw)
	}
	wantDropped(t, "выход сверх предела", r)
	// Без cookie учёт не нужен — предел не тратится и не мешает.
	if r := s.browser().own(http.MethodPost, "web/logout", ""); r.status != http.StatusNoContent {
		t.Fatalf("выход без cookie при исчерпанном пределе: %d %s", r.status, r.raw)
	}

	s = newSite(t, config.WebLoginOn)
	signed := s.browser()
	signed.enter(nina)
	s.st.Close()
	r = signed.own(http.MethodPost, "web/logout", "")
	if r.status != http.StatusServiceUnavailable || r.code() != "TG_OFF" {
		t.Fatalf("выход при молчащем учёте: %d %s; ждали 503 TG_OFF", r.status, r.raw)
	}
	wantDropped(t, "выход при молчащем учёте", r)
	if log := s.log.String(); !strings.Contains(log, `"msg":"Сайт: сбой учёта"`) || strings.Contains(log, "Mini App") {
		t.Fatalf("сбой учёта у ручки сайта подписан в журнале не «Сайт»: %s", log)
	}
}

func TestWebRefusalsDropTheCookie(t *testing.T) {
	// Ruling 12 сверки: отказ `TG_WEB_SESSION` — откуда бы он ни вышел, из обёртки или из обработчика, — несёт
	// стёртую cookie сессии; прочие отказы cookie не трогают.
	rec := httptest.NewRecorder()
	refuse(rec, refuseWebSession, 0)
	dropped := rec.Result().Cookies()
	if len(dropped) != 1 || dropped[0].Name != sessionCookieName || dropped[0].MaxAge >= 0 || dropped[0].Path != "/" ||
		dropped[0].Domain != "" || !dropped[0].Secure || !dropped[0].HttpOnly {
		t.Fatalf("отказ TG_WEB_SESSION: cookie %+v; ждали стёртую cookie сессии", dropped)
	}
	for _, other := range refusals {
		if other.Code == refuseWebSession.Code {
			continue
		}
		rec := httptest.NewRecorder()
		refuse(rec, other, 0)
		if len(rec.Result().Cookies()) != 0 {
			t.Fatalf("отказ %s трогает cookie", other.Code)
		}
	}
	// Профиля у сессии нет (человека стёрли между обёрткой и обработчиком) — `web/me` отвечает отказом сайта, а не
	// отказом Mini App: веб тихо выходит только по `TG_WEB_SESSION`.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	b.enter(nina)
	execSQL(t, s.address, "UPDATE telegram.people SET identity = NULL, identity_hash = NULL WHERE user_id = $1",
		ninaID)
	r := b.me()
	if r.status != http.StatusUnauthorized || r.code() != "TG_WEB_SESSION" {
		t.Fatalf("web/me без профиля: %d %s; ждали 401 TG_WEB_SESSION", r.status, r.raw)
	}
	wantDropped(t, "web/me без профиля", r)
}

func TestNothingSecretInLog(t *testing.T) {
	// Журнал удачного и неудачного входа: ни кода, ни `state`, ни `nonce`, ни проверочной строки, ни токена, ни
	// значений cookie, ни номера человека, ни пары клиента. Только действие, итог и причина словом.
	s := newSite(t, config.WebLoginOn)
	var hidden []string
	remember := func(values ...string) {
		for _, value := range values {
			if value != "" {
				hidden = append(hidden, value, url.QueryEscape(value))
			}
		}
	}
	remember(siteClientID, siteClientSecret, strconv.FormatInt(ninaID, 10), "nina_i", "Ильина",
		base64.StdEncoding.EncodeToString([]byte(siteClientID+":"+siteClientSecret)))
	attempt := func(b *browser, returnTo string) (callback string) {
		auth := b.start(returnTo)
		query := auth.Query()
		anchor := b.jar[loginCookieName].Value
		var verifier, nonce string
		scanRow(t, s.address, "SELECT verifier, nonce FROM telegram.web_logins WHERE state_hash = '\\x"+
			fmt.Sprintf("%x", hashOf(query.Get("state")))+"'", &verifier, &nonce)
		callback, code := s.tg.approve(auth, nina)
		remember(query.Get("state"), query.Get("nonce"), query.Get("code_challenge"), anchor, verifier, nonce, code,
			rawURL(hashOf(query.Get("state"))), fmt.Sprintf("%x", hashOf(query.Get("state"))),
			fmt.Sprintf("%x", hashOf(anchor)))
		return callback
	}

	// Удачный вход, запрос с сессией, выход.
	b := s.browser()
	landed(t, b.get(attempt(b, "settings")))
	session := b.sessionValue()
	remember(session, fmt.Sprintf("%x", hashOf(session)), rawURL(hashOf(session)))
	b.me()
	b.own(http.MethodPost, "web/logout", "")
	// Неудачные: Telegram отверг обмен (и повторил в ответе присланное), токен не наш, повтор возврата, чужой
	// браузер, отказ человека, мусор в cookie сессии, чужой источник, две cookie.
	refusedBrowser := s.browser()
	refusedCallback := attempt(refusedBrowser, "")
	s.tg.set(func(i *fakeIssuer) {
		i.answer = func(w http.ResponseWriter, r *http.Request) {
			_ = r.ParseForm()
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"code ` + r.PostForm.Get("code") +
				` verifier ` + r.PostForm.Get("code_verifier") + ` client ` + siteClientID + `"}`))
		}
	})
	if result, _ := landed(t, refusedBrowser.get(refusedCallback)); result != "failed" {
		t.Fatalf("отвергнутый обмен: %q", result)
	}
	s.tg.set(func(i *fakeIssuer) { i.answer = nil; i.edit = func(c map[string]any) { c["aud"] = "another" } })
	wrong := s.browser()
	if result, _ := landed(t, wrong.get(attempt(wrong, ""))); result != "failed" {
		t.Fatalf("токен не нам: %q", result)
	}
	s.tg.set(func(i *fakeIssuer) { i.edit = nil })
	twice := s.browser()
	twiceCallback := attempt(twice, "")
	landed(t, twice.get(twiceCallback))
	remember(twice.sessionValue())
	landed(t, twice.get(twiceCallback))
	landed(t, s.browser().get(attempt(s.browser(), "")))
	// Две вкладки: возврат первой приходит с якорем второй — попытку ищут в учёте и не находят.
	tabs := s.browser()
	firstTab := attempt(tabs, "")
	attempt(tabs, "")
	remember(tabs.jar[loginCookieName].Value)
	if result, _ := landed(t, tabs.get(firstTab)); result != "expired" {
		t.Fatalf("первая вкладка из двух: %q", result)
	}
	denied := s.browser()
	deniedState := denied.start("").Query().Get("state")
	remember(deniedState, denied.jar[loginCookieName].Value)
	landed(t, denied.get(Prefix+"web/callback?error=access_denied&state="+deniedState))
	junk := s.browser()
	junk.planted = []*http.Cookie{{Name: sessionCookieName, Value: "garbage-COOKIE-value"}}
	junk.me()
	remember("garbage-COOKIE-value")
	doubled := s.browser()
	doubled.planted = []*http.Cookie{{Name: sessionCookieName, Value: twice.sessionValue()},
		{Name: sessionCookieName, Value: rawURL(bytes.Repeat([]byte{5}, 32))}}
	doubled.me()
	remember(rawURL(bytes.Repeat([]byte{5}, 32)))
	s.browser().send(http.MethodPost, Prefix+"web/login", "{}", "Origin: https://evil-ORIGIN.example", "X-Cord-Web: 1")
	remember("evil-ORIGIN")
	s.tg.mu.Lock()
	for _, token := range s.tg.issued {
		remember(token)
		remember(strings.Split(token, ".")...)
	}
	s.tg.mu.Unlock()

	log := s.log.String()
	for n, secret := range hidden {
		if strings.Contains(log, secret) {
			t.Fatalf("в журнале — то, чему в нём не место (%d-е из скрываемых, %d знаков)", n, len(secret))
		}
	}
	// А нужное в журнале есть: действие и итог входа, причина отказа Telegram словом и кодом RFC.
	for _, want := range []string{`"action":"web-login"`, `"action":"web-callback"`, `"result":"ok"`,
		`"result":"failed"`, `"result":"expired"`, `"result":"cancelled"`, `invalid_grant`, `"action":"web-logout"`,
		`TG_WEB_SESSION`, `TG_WEB_ORIGIN`} {
		if !strings.Contains(log, want) {
			t.Errorf("в журнале нет %s", want)
		}
	}
	// Строки ручек сайта подписаны «Сайт», а не «Mini App»: по журналу видно, откуда отказ.
	for _, want := range []string{`"msg":"Сайт: отказ"`, `"msg":"Сайт: вход"`, `"msg":"Сайт: вход не состоялся"`,
		`"msg":"Сайт"`} {
		if !strings.Contains(log, want) {
			t.Errorf("в журнале нет строки %s", want)
		}
	}
	if strings.Contains(log, "Mini App") {
		t.Error("строки ручек сайта подписаны в журнале «Mini App»")
	}
	// API, напечатанный целиком, не выдаёт пары клиента.
	for _, verb := range []string{"%v", "%+v", "%#v", "%s"} {
		if text := fmt.Sprintf(verb, s.api); strings.Contains(text, siteClientID) || strings.Contains(text, siteClientSecret) {
			t.Fatalf("%s: в выводе API видна пара клиента", verb)
		}
	}
}

func TestWebAnswersAreNotCached(t *testing.T) {
	// Все ответы `web/*` — `no-store`: ни удачные, ни отказы не оседают в кэше браузера и посредников.
	s := newSite(t, config.WebLoginOn)
	b := s.browser()
	b.enter(nina)
	for name, r := range map[string]reply{
		"web/me":               b.me(),
		"web/me без cookie":    s.browser().me(),
		"web/login":            s.browser().own(http.MethodPost, "web/login", "{}"),
		"web/login без Origin": s.browser().send(http.MethodPost, Prefix+"web/login", "{}"),
		"web/login, тело":      s.browser().own(http.MethodPost, "web/login", "{"),
		"web/callback":         s.browser().get(Prefix + "web/callback"),
		"web/logout":           b.own(http.MethodPost, "web/logout", ""),
		"web/logout, чужой":    s.browser().send(http.MethodPost, Prefix+"web/logout", ""),
	} {
		if got := r.header.Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: Cache-Control %q, ждали no-store", name, got)
		}
	}
}
