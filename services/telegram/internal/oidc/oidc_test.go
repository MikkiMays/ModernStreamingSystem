package oidc

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
)

// Вымышленная пара клиента и попытка входа: настоящие значения лежат в `.local/telegram-online.env` и в тесты не
// попадают. Слова подобраны так, чтобы их было видно в любом тексте, куда они просочатся.
const (
	testClientID     = "cord-client-ID-fake"
	testClientSecret = "client-SECRET-fake-xyz"
	testBotID        = "700100900"
	testRedirect     = "https://cord.online/api/v1/telegram/web/callback"
	testCode         = "auth-CODE-fake-123"
)

var testAttempt = Attempt{
	State:    "state-STATE-fake-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	Nonce:    "nonce-NONCE-fake-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	Verifier: "verifier-VERIFIER-fake-cccccccccccccccccccccc",
}

// Ключи издателя рождаются один раз на прогон: RSA 2048 под детектором гонок — секунды, а тестам хватает одних и
// тех же. Сетевых ключей здесь нет.
var testKeys = sync.OnceValue(func() (made struct {
	rsa, rsaOther, rsaShort *rsa.PrivateKey
	ec, ecOther             *ecdsa.PrivateKey
}) {
	var err error
	fail := func() {
		if err != nil {
			panic("ключи теста не родились: " + err.Error())
		}
	}
	made.rsa, err = rsa.GenerateKey(rand.Reader, 2048)
	fail()
	made.rsaOther, err = rsa.GenerateKey(rand.Reader, 2048)
	fail()
	made.rsaShort, err = rsa.GenerateKey(rand.Reader, 1024)
	fail()
	made.ec, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	fail()
	made.ecOther, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	fail()
	return made
})

func b64(raw []byte) string { return base64.RawURLEncoding.EncodeToString(raw) }

// jwk — запись набора ключей; extra дописывает или снимает (значением nil) поля — `use`, `alg`, `key_ops`.
type jwk map[string]any

func with(key jwk, extra map[string]any) jwk {
	out := jwk{}
	for name, value := range key {
		out[name] = value
	}
	for name, value := range extra {
		if value == nil {
			delete(out, name)
			continue
		}
		out[name] = value
	}
	return out
}

func rsaJWK(kid string, key *rsa.PublicKey) jwk {
	return jwk{"kty": "RSA", "kid": kid, "alg": "RS256", "n": b64(key.N.Bytes()),
		"e": b64(big.NewInt(int64(key.E)).Bytes())}
}

func ecJWK(kid string, key *ecdsa.PublicKey) jwk {
	point, err := key.Bytes() // 0x04 || X || Y
	if err != nil {
		panic(err)
	}
	return jwk{"kty": "EC", "kid": kid, "alg": "ES256", "crv": "P-256", "use": "sig", "x": b64(point[1:33]),
		"y": b64(point[33:65])}
}

// signer — подпись строки `заголовок.тело` токена.
type signer func(input string) []byte

func byRSA(key *rsa.PrivateKey) signer {
	return func(input string) []byte {
		digest := sha256.Sum256([]byte(input))
		signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
		if err != nil {
			panic(err)
		}
		return signature
	}
}

func byEC(key *ecdsa.PrivateKey) signer {
	return func(input string) []byte {
		digest := sha256.Sum256([]byte(input))
		r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
		if err != nil {
			panic(err)
		}
		signature := make([]byte, 64)
		r.FillBytes(signature[:32])
		s.FillBytes(signature[32:])
		return signature
	}
}

// mint — токен из заголовка, тела и подписи; nil-подпись — пустая третья часть.
func mint(header, claims map[string]any, sign signer) string {
	head, err := json.Marshal(header)
	if err != nil {
		panic(err)
	}
	body, err := json.Marshal(claims)
	if err != nil {
		panic(err)
	}
	input := b64(head) + "." + b64(body)
	if sign == nil {
		return input + "."
	}
	return input + "." + b64(sign(input))
}

// clock — часы теста: стоят, пока их не подвинут.
type clock struct {
	mu sync.Mutex
	at time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *clock) advance(by time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.at = c.at.Add(by)
}

// issuer — подменный Telegram на httptest: обмен кода и набор ключей. В сеть тесты не ходят.
type issuer struct {
	t      *testing.T
	server *httptest.Server
	clock  *clock

	mu        sync.Mutex
	keys      []jwk
	keysRaw   string // не пусто — тело ответа ключей как есть
	keysCode  int    // не 0 — статус ответа ключей
	keyAsks   int
	keysAuth  []string
	tokenAsks int
	lastAuth  string
	lastType  string
	lastForm  url.Values
	// answer — ответ обмена: по умолчанию 200 с токеном token.
	answer func(w http.ResponseWriter, r *http.Request)
	token  string
	// release закрывается в конце теста раньше сервера: молчащий ответ (hang) отпускается, и Close не ждёт его.
	release chan struct{}
}

// hang — обмен молчит, пока клиент не бросит запрос или не кончится тест.
func (i *issuer) hang(_ http.ResponseWriter, r *http.Request) {
	select {
	case <-r.Context().Done():
	case <-i.release:
	}
}

func newIssuer(t *testing.T) *issuer {
	t.Helper()
	keys := testKeys()
	i := &issuer{t: t, clock: &clock{at: time.Unix(1_800_000_000, 0)}, release: make(chan struct{})}
	i.keys = []jwk{rsaJWK("rsa-1", &keys.rsa.PublicKey), ecJWK("ec-1", &keys.ec.PublicKey)}
	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		i.mu.Lock()
		i.tokenAsks++
		i.lastAuth, i.lastType, i.lastForm = r.Header.Get("Authorization"), r.Header.Get("Content-Type"), r.PostForm
		answer, token := i.answer, i.token
		method := r.Method
		i.mu.Unlock()
		if method != http.MethodPost {
			http.Error(w, "ждали POST", http.StatusMethodNotAllowed)
			return
		}
		if answer != nil {
			answer(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "access-TOKEN-fake", "token_type": "Bearer",
			"expires_in": 3600, "id_token": token})
	})
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, r *http.Request) {
		i.mu.Lock()
		i.keyAsks++
		i.keysAuth = append(i.keysAuth, r.Header.Get("Authorization"))
		keys, raw, code := slices.Clone(i.keys), i.keysRaw, i.keysCode
		i.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if code != 0 {
			w.WriteHeader(code)
		}
		if raw != "" {
			_, _ = w.Write([]byte(raw))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": keys})
	})
	i.server = httptest.NewServer(mux)
	t.Cleanup(i.server.Close)
	t.Cleanup(func() { close(i.release) }) // раньше Close: уборка идёт с конца
	return i
}

// client — клиент службы к подменному издателю; edit правит настройки до New.
func (i *issuer) client(edit ...func(*Config)) *Client {
	cfg := Config{Issuer: i.server.URL, ClientID: testClientID, ClientSecret: config.Secret(testClientSecret),
		RedirectURI: testRedirect, HTTP: i.server.Client(), Now: i.clock.now}
	for _, change := range edit {
		change(&cfg)
	}
	return New(cfg)
}

// claims — тело токена, как в примере документации Telegram, выданного «сейчас» по часам теста; extra дописывает
// или снимает (значением nil) поля.
func (i *issuer) claims(extra map[string]any) map[string]any {
	now := i.clock.now().Unix()
	claims := map[string]any{
		"iss": i.server.URL, "aud": testClientID, "sub": "1234123412341234123", "iat": now, "exp": now + 3600,
		"id": 987654321, "name": "John Doe", "given_name": "John", "family_name": "Doe",
		"preferred_username": "johndoe", "picture": "https://cdn4.telesco.pe/file/x", "nonce": testAttempt.Nonce,
	}
	for name, value := range extra {
		if value == nil {
			delete(claims, name)
			continue
		}
		claims[name] = value
	}
	return claims
}

// rs256, es256 — годный токен ключами издателя с телом claims(extra).
func (i *issuer) rs256(extra map[string]any) string {
	return mint(map[string]any{"alg": "RS256", "typ": "JWT", "kid": "rsa-1"}, i.claims(extra), byRSA(testKeys().rsa))
}

func (i *issuer) es256(extra map[string]any) string {
	return mint(map[string]any{"alg": "ES256", "typ": "JWT", "kid": "ec-1"}, i.claims(extra), byEC(testKeys().ec))
}

func (i *issuer) give(token string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.token, i.answer = token, nil
}

func (i *issuer) answerWith(answer func(w http.ResponseWriter, r *http.Request)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.answer = answer
}

func (i *issuer) setKeys(keys ...jwk) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.keys = keys
}

func (i *issuer) asks() (token, keys int) {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.tokenAsks, i.keyAsks
}

// secrets — то, чему не место ни в тексте ошибки, ни в причине для журнала: код, попытка входа, пара клиента.
func secrets(tokens ...string) []string {
	return append([]string{testCode, testAttempt.Verifier, testAttempt.State, testAttempt.Nonce, testClientSecret,
		testClientID, base64.StdEncoding.EncodeToString([]byte(testClientID + ":" + testClientSecret))}, tokens...)
}

// clean — в ошибке и её причине нет ничего из hidden.
func clean(t *testing.T, what string, err error, hidden ...string) {
	t.Helper()
	if err == nil {
		return
	}
	for _, text := range []string{err.Error(), Reason(err), fmt.Sprintf("%v %+v %s %q", err, err, err, err)} {
		for _, secret := range hidden {
			if secret != "" && strings.Contains(text, secret) {
				t.Errorf("%s: в ошибке — то, чему в журнале не место (%d-й из скрываемых): %s", what,
					slices.Index(hidden, secret), text)
			}
		}
	}
}

func TestChallengeVector(t *testing.T) {
	// RFC 7636, приложение B.
	if got := Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"); got != "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" {
		t.Fatalf("Challenge = %q, ждали образец RFC 7636", got)
	}
}

func TestNewAttemptIsRandom(t *testing.T) {
	seen := map[string]bool{}
	for range 8 {
		a, err := NewAttempt()
		if err != nil {
			t.Fatalf("NewAttempt: %v", err)
		}
		for name, value := range map[string]string{"state": a.State, "nonce": a.Nonce, "verifier": a.Verifier} {
			raw, err := base64.RawURLEncoding.DecodeString(value)
			if err != nil || len(raw) != 32 || len(value) != 43 {
				t.Fatalf("%s: %d знаков, %d байт, ошибка %v; ждали 43 знака base64url без `=` от 32 байт", name,
					len(value), len(raw), err)
			}
			if seen[value] {
				t.Fatalf("%s повторился: значения не случайны", name)
			}
			seen[value] = true
		}
	}
}

func TestAuthURL(t *testing.T) {
	c := New(Config{Issuer: "https://oauth.telegram.org/", ClientID: testClientID,
		ClientSecret: config.Secret(testClientSecret), RedirectURI: testRedirect})
	address := c.AuthURL(testAttempt)
	if !strings.HasPrefix(address, "https://oauth.telegram.org/auth?") {
		t.Fatalf("адрес входа начинается не с https://oauth.telegram.org/auth?")
	}
	parsed, err := url.Parse(address)
	if err != nil {
		t.Fatalf("адрес входа не разобран")
	}
	want := url.Values{
		"client_id": {testClientID}, "redirect_uri": {testRedirect}, "response_type": {"code"},
		"scope": {"openid profile"}, "state": {testAttempt.State}, "nonce": {testAttempt.Nonce},
		"code_challenge": {Challenge(testAttempt.Verifier)}, "code_challenge_method": {"S256"},
	}
	got := parsed.Query()
	if len(got) != len(want) {
		t.Fatalf("в адресе входа %d параметров, ждали ровно %d", len(got), len(want))
	}
	for name, value := range want {
		if !slices.Equal(got[name], value) {
			t.Errorf("параметр %s не тот", name)
		}
	}
	// Пробел в scope — `%20`, как в образце документации Telegram: `+` пробелом читает только разбор формы.
	if !strings.Contains(parsed.RawQuery, "scope=openid%20profile") || strings.Contains(parsed.RawQuery, "+") {
		t.Errorf("scope в адресе входа записан не как openid%%20profile")
	}
	// Проверочная строка и секрет клиента в браузер не уходят.
	if strings.Contains(address, testAttempt.Verifier) || strings.Contains(address, testClientSecret) {
		t.Fatal("в адресе входа — проверочная строка или секрет клиента")
	}
}

func TestReady(t *testing.T) {
	full := Config{Issuer: "https://oauth.telegram.org", ClientID: "a", ClientSecret: "s", RedirectURI: testRedirect}
	if !New(full).Ready() {
		t.Fatal("пара клиента задана, а Ready — false")
	}
	for name, edit := range map[string]func(*Config){
		"нет Client ID":       func(c *Config) { c.ClientID = "" },
		"нет Client Secret":   func(c *Config) { c.ClientSecret = "" },
		"нет издателя":        func(c *Config) { c.Issuer = "" },
		"нет адреса возврата": func(c *Config) { c.RedirectURI = "" },
	} {
		cfg := full
		edit(&cfg)
		if New(cfg).Ready() {
			t.Errorf("%s, а Ready — true", name)
		}
	}
}

func TestExchangeHappy(t *testing.T) {
	for alg, token := range map[string]func(*issuer) string{
		"RS256": func(i *issuer) string { return i.rs256(nil) },
		"ES256": func(i *issuer) string { return i.es256(nil) },
	} {
		t.Run(alg, func(t *testing.T) {
			i := newIssuer(t)
			i.give(token(i))
			person, err := i.client().Exchange(context.Background(), testCode, testAttempt)
			if err != nil {
				t.Fatalf("Exchange: %v", err)
			}
			want := Person{UserID: 987654321, First: "John", Last: "Doe", Username: "johndoe",
				IssuedAt: i.clock.now()}
			if person.UserID != want.UserID || person.First != want.First || person.Last != want.Last ||
				person.Username != want.Username || !person.IssuedAt.Equal(want.IssuedAt) {
				t.Fatalf("человек не тот: имя %q %q, выдан %v; ждали John Doe, %v", person.First, person.Last,
					person.IssuedAt, want.IssuedAt)
			}

			i.mu.Lock()
			defer i.mu.Unlock()
			basic := "Basic " + base64.StdEncoding.EncodeToString([]byte(testClientID+":"+testClientSecret))
			if i.lastAuth != basic {
				t.Error("обмен не несёт Authorization: Basic пары клиента")
			}
			if i.lastType != "application/x-www-form-urlencoded" {
				t.Errorf("Content-Type обмена = %q", i.lastType)
			}
			form := url.Values{"grant_type": {"authorization_code"}, "code": {testCode},
				"redirect_uri": {testRedirect}, "client_id": {testClientID}, "code_verifier": {testAttempt.Verifier}}
			if len(i.lastForm) != len(form) {
				t.Errorf("в форме обмена %d полей, ждали ровно %d", len(i.lastForm), len(form))
			}
			for name, value := range form {
				if !slices.Equal(i.lastForm[name], value) {
					t.Errorf("поле формы %s не то", name)
				}
			}
			// Ключи спрашиваются без опознания: секрету клиента там делать нечего.
			if i.tokenAsks != 1 || i.keyAsks != 1 || i.keysAuth[0] != "" {
				t.Errorf("запросов обмена %d, ключей %d, опознание у ключей %q; ждали 1, 1 и без опознания",
					i.tokenAsks, i.keyAsks, i.keysAuth[0])
			}
		})
	}
}

func TestExchangeTelegramSilent(t *testing.T) {
	// Review Focus 5: Telegram не ответил на обмен кода — «не получилось, попробуйте ещё раз», а не вечное ожидание и
	// не разбор мусора.
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	defer other.Close()

	// answer — nil: обмен молчит (issuer.hang).
	cases := []struct {
		name   string
		answer func(w http.ResponseWriter, r *http.Request)
		want   error
	}{
		{"503", func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "upstream is down "+testCode, http.StatusServiceUnavailable)
		}, ErrUnavailable},
		{"рвёт соединение", func(w http.ResponseWriter, _ *http.Request) {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				_ = conn.Close()
			}
		}, ErrUnavailable},
		{"молчит дольше срока", nil, ErrUnavailable},
		{"шлёт 1 МиБ", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id_token":"` + strings.Repeat("a", 1<<20) + `"}`))
		}, ErrUnavailable},
		{"переадресация 307", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, other.URL+"/token", http.StatusTemporaryRedirect)
		}, ErrUnavailable},
		{"переадресация 302", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, other.URL+"/token?code="+testCode, http.StatusFound)
		}, ErrUnavailable},
		{"400", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"code ` + testCode + ` expired"}`))
		}, ErrRefused},
		{"401 чужой страницей", func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "<html>denied</html>", http.StatusUnauthorized)
		}, ErrRefused},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			i := newIssuer(t)
			answer := c.answer
			if answer == nil {
				answer = i.hang
			}
			i.answerWith(answer)
			client := i.client()
			client.wait = 300 * time.Millisecond // срок запроса: настоящие 8 с тест не ждёт
			started := time.Now()
			_, err := client.Exchange(context.Background(), testCode, testAttempt)
			if !errors.Is(err, c.want) {
				t.Fatalf("ошибка = %v, ждали %v", err, c.want)
			}
			for _, kind := range []error{ErrUnavailable, ErrRefused, ErrToken} {
				if kind != c.want && errors.Is(err, kind) {
					t.Fatalf("ошибка %v — сразу двух видов", err)
				}
			}
			if took := time.Since(started); took > 20*time.Second {
				t.Fatalf("ответа ждали %v: срок запроса не сработал", took)
			}
			if Reason(err) == "" {
				t.Error("у отказа нет причины для журнала")
			}
			if c.answer == nil && !strings.Contains(Reason(err), "тайм-аут") {
				t.Errorf("причина %q, ждали тайм-аут: срок вышел у запроса, вызывающий его не прерывал", Reason(err))
			}
			clean(t, c.name, err, secrets()...)
			if _, keys := i.asks(); keys != 0 {
				t.Errorf("ключи спрошены %d раз, хотя токена не было", keys)
			}
		})
	}
	if got := elsewhere.Load(); got != 0 {
		t.Fatalf("переадресация выполнена: чужой узел получил %d запросов (а с ними — секрет клиента и код)", got)
	}
}

func TestExchangeStopsWithTheCaller(t *testing.T) {
	// Вызывающий передумал (закрыл страницу возврата) — запрос к Telegram не висит до своего срока.
	i := newIssuer(t)
	i.answerWith(i.hang)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	started := time.Now()
	_, err := i.client().Exchange(ctx, testCode, testAttempt)
	if !errors.Is(err, ErrUnavailable) || !strings.Contains(Reason(err), "прерван") {
		t.Fatalf("ошибка = %v, ждали ErrUnavailable о прерванном запросе", err)
	}
	if took := time.Since(started); took > 6*time.Second {
		t.Fatalf("отмены ждали %v: запрос дожил до своего срока", took)
	}
}

func TestExchangeRefusalNamesOnlyKnownCodes(t *testing.T) {
	// Причина отказа обмена — код из RFC 6749 §5.2 (по нему видно, неверен секрет клиента или протух код) и статус.
	// Иное слово в `error` и описание — присланный текст: в причину не идут.
	for body, want := range map[string]string{
		`{"error":"invalid_client"}`:                                  "invalid_client",
		`{"error":"invalid_grant","error_description":"x"}`:           "invalid_grant",
		`{"error":"something ` + testCode + `"}`:                      "",
		`{"error":{"code":"invalid_grant"}}`:                          "",
		`not json ` + testAttempt.Verifier:                            "",
		`{"error":"INVALID_GRANT ` + testClientSecret + ` whatever"}`: "",
	} {
		i := newIssuer(t)
		i.answerWith(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(body))
		})
		_, err := i.client().Exchange(context.Background(), testCode, testAttempt)
		if !errors.Is(err, ErrRefused) {
			t.Fatalf("ответ %q: ошибка = %v, ждали ErrRefused", body, err)
		}
		reason := Reason(err)
		if !strings.Contains(reason, "400") {
			t.Errorf("ответ %q: в причине %q нет статуса", body, reason)
		}
		if want != "" && !strings.Contains(reason, want) {
			t.Errorf("ответ %q: в причине %q нет кода %s", body, reason, want)
		}
		if want == "" && strings.ContainsAny(strings.ToLower(reason), "_") {
			t.Errorf("ответ %q: в причину %q попало присланное слово", body, reason)
		}
		clean(t, body, err, secrets()...)
	}
}

func TestExchangeUnreadyAsksNobody(t *testing.T) {
	// Без пары клиента обмен не идёт в сеть: пустой Client ID иначе «совпал» бы с пустым `aud`.
	i := newIssuer(t)
	i.give(i.rs256(map[string]any{"aud": ""}))
	for name, edit := range map[string]func(*Config){
		"нет Client ID":     func(c *Config) { c.ClientID = "" },
		"нет Client Secret": func(c *Config) { c.ClientSecret = "" },
	} {
		_, err := i.client(edit).Exchange(context.Background(), testCode, testAttempt)
		if !errors.Is(err, ErrUnavailable) {
			t.Errorf("%s: ошибка = %v, ждали ErrUnavailable", name, err)
		}
	}
	// Пустой код — отказ без запроса: Telegram на него ответил бы тем же.
	if _, err := i.client().Exchange(context.Background(), "", testAttempt); !errors.Is(err, ErrRefused) {
		t.Errorf("пустой код: ошибка = %v, ждали ErrRefused", err)
	}
	if token, keys := i.asks(); token != 0 || keys != 0 {
		t.Fatalf("запросов обмена %d, ключей %d; ждали ни одного", token, keys)
	}
}

func TestNothingSecretInErrors(t *testing.T) {
	// Текст любой ошибки уходит в журнал: в нём нет ни кода, ни проверочной строки, ни state и nonce, ни пары
	// клиента, ни токена — даже когда Telegram (или тот, кто отвечает за него) повторяет их в своём ответе.
	echo := testCode + " " + testAttempt.Verifier + " " + testClientSecret + " " + testAttempt.Nonce
	i := newIssuer(t)
	good := i.rs256(nil)
	stale := i.rs256(map[string]any{"exp": i.clock.now().Unix() - 3600})
	foreign := mint(map[string]any{"alg": "RS256", "kid": "rsa-1"}, i.claims(nil), byRSA(testKeys().rsaOther))
	cases := map[string]func(w http.ResponseWriter, r *http.Request){
		"400 с повтором присланного": func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprintf(w, `{"error":%q,"error_description":%q}`, echo, echo)
		},
		"500 с повтором присланного": func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, echo, http.StatusInternalServerError)
		},
		"200 не JSON": func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(echo)) },
		"200 без токена": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = fmt.Fprintf(w, `{"access_token":%q}`, echo)
		},
		"переадресация с кодом": func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "/elsewhere?code="+url.QueryEscape(echo), http.StatusSeeOther)
		},
		"токен просрочен": func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"id_token": stale})
		},
		"токен чужим ключом": func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"id_token": foreign})
		},
		"токен из двух частей": func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"id_token": strings.Join(strings.Split(good, ".")[:2], ".")})
		},
		"токен не строкой": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = fmt.Fprintf(w, `{"id_token":{"value":%q}}`, good)
		},
	}
	for name, answer := range cases {
		i.answerWith(answer)
		_, err := i.client().Exchange(context.Background(), testCode, testAttempt)
		if err == nil {
			t.Fatalf("%s: ждали ошибку", name)
		}
		clean(t, name, err, secrets(good, stale, foreign, strings.Split(good, ".")[1], strings.Split(good, ".")[2])...)
	}
	// Адрес издателя не отвечает вовсе: net/http кладёт в свою ошибку адрес запроса — в нашу он не идёт.
	dead := httptest.NewServer(http.NotFoundHandler())
	address := dead.URL
	dead.Close()
	_, err := New(Config{Issuer: address, ClientID: testClientID, ClientSecret: config.Secret(testClientSecret),
		RedirectURI: testRedirect}).Exchange(context.Background(), testCode, testAttempt)
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("издатель не отвечает: ошибка = %v, ждали ErrUnavailable", err)
	}
	clean(t, "издатель не отвечает", err, append(secrets(), address, strings.TrimPrefix(address, "http://"))...)
}

func TestClientIsNotPrintedWithItsSecret(t *testing.T) {
	// Клиент, случайно напечатанный fmt или slog, не выдаёт пару клиента: неэкспортированные поля fmt печатает
	// отражением, мимо методов config.Secret.
	c := New(Config{Issuer: "https://oauth.telegram.org", ClientID: testClientID,
		ClientSecret: config.Secret(testClientSecret), RedirectURI: testRedirect, BotID: testBotID})
	values := []any{c, c, c, c}
	printed := fmt.Sprintf("%v %+v %#v %s", values...) + fmt.Sprintf("%d %x %q %c", values...)
	for _, secret := range []string{testClientSecret, testClientID, testBotID} {
		if strings.Contains(printed, secret) {
			t.Fatalf("клиент напечатан с парой клиента: %s", printed)
		}
	}
}
