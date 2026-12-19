// Package oidc — вход через Telegram на сайте (шаг 6): OpenID Connect, поток кода с PKCE. Служба сама собирает адрес
// входа, меняет код на токен и проверяет `id_token`; ядро про вход не знает (решение 1).
//
// Адреса Telegram закреплены его документацией и зашиты от издателя: вход `<издатель>/auth`, обмен
// `<издатель>/token`, ключи `<издатель>/.well-known/jwks.json`. Документ discovery служба не читает: адрес обмена, по
// которому уходит секрет клиента, из сети не берётся. Отдельного userinfo у Telegram нет — человек весь в токене.
//
// JWT и JWKS — стандартной библиотекой (`crypto/rsa`, `crypto/ecdsa`), без нового модуля (решение 3): только RS256 и
// ES256, и вид проверки выбирает ключ набора, а не заголовок токена, — подмена алгоритма (`none`, HS256 «открытым
// ключом как секретом») не проходит по построению: кода проверки для иных алгоритмов в пакете нет.
//
// В текст ошибки и в причину для журнала (Reason) не попадают код, state, nonce, проверочная строка, токен, пара
// клиента, номер и имя человека — только вид отказа и слово о причине из своего словаря. Ошибки net/http пакет не
// оборачивает, а заменяет своими: в них бывает адрес запроса. Ответ Telegram в ошибку не идёт никогда — в нём бывает
// присланное.
package oidc

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
)

const (
	// requestWait — срок одного запроса к Telegram, с чтением ответа: человек ждёт на странице возврата.
	requestWait = 8 * time.Second
	// maxAnswer — больше ответ не читается: ответ обмена и набор ключей — единицы КиБ.
	maxAnswer = 64 << 10
	// scope — что просим (решение 2): `openid` обязателен, `profile` несёт `id` — номер человека; телефон и
	// `telegram:bot_access` не просим.
	scope = "openid profile"
)

// Виды отказа Exchange — сверять через errors.Is. Причину словом для журнала отдаёт Reason.
var (
	// ErrUnavailable — Telegram не ответил: сеть, срок, 5xx, переадресация, ответ сверх предела, ключи не прочитаны.
	// Человеку — «не получилось, попробуйте ещё раз».
	ErrUnavailable = errors.New("oidc: Telegram не ответил")
	// ErrRefused — обмен кода отвергнут (4xx): код чужой, уже использован или протух, пара клиента не принята.
	ErrRefused = errors.New("oidc: обмен кода отвергнут")
	// ErrToken — Telegram ответил, но токен не принят: его нет, он не разобран или не прошёл проверку.
	ErrToken = errors.New("oidc: токен не принят")
)

// failure — отказ с причиной: вид (один из трёх выше) и слово из словаря пакета.
type failure struct {
	kind   error
	reason string
}

func (f *failure) Error() string { return f.kind.Error() + ": " + f.reason }

func (f *failure) Unwrap() error { return f.kind }

func unavailable(reason string) error { return &failure{kind: ErrUnavailable, reason: reason} }

func refused(reason string) error { return &failure{kind: ErrRefused, reason: reason} }

func rejected(reason string) error { return &failure{kind: ErrToken, reason: reason} }

// Reason — причина отказа Exchange словом, для журнала: какого поля токена нет или какое не сошлось, чем не ответил
// Telegram, каким кодом отверг обмен. Значений в ней нет — только слова пакета, статус HTTP и код отказа из RFC 6749.
// У успеха и чужой ошибки — пусто.
func Reason(err error) string {
	var f *failure
	if errors.As(err, &f) {
		return f.reason
	}
	return ""
}

// Config — настройки клиента.
type Config struct {
	// Issuer — издатель (config.OIDCIssuer): от него адреса Telegram, с ним сверяется `iss` токена.
	Issuer string
	// ClientID, ClientSecret — пара клиента от BotFather.
	ClientID     string
	ClientSecret config.Secret
	// BotID — номер бота (config.Config.BotID), можно пусто. Документация Telegram называет получателем токена
	// (`aud`) «Bot ID»: токен принимается, если `aud` — Client ID или этот номер (preflight шага 6, Ruling 17).
	BotID string
	// RedirectURI — адрес возврата: постоянная службы, одна и та же у входа и у обмена, из запроса не берётся никогда
	// (решение 10). Собирает её вызывающий: источник сайта (config.WebOrigin) + путь API + `web/callback`.
	RedirectURI string
	// HTTP — свой http.Client (тесты) или nil. Переданный не меняется: клиент берёт копию и запрещает в ней
	// переадресации.
	HTTP *http.Client
	// Now — часы (тесты) или nil — time.Now.
	Now func() time.Time
}

// Client — вход через Telegram от имени одного клиента. Безопасен для одновременных вызовов.
type Client struct {
	issuer, clientID, botID, redirectURI string
	secret                               config.Secret
	http                                 *http.Client
	now                                  func() time.Time
	// secure — издателю можно слать секрет клиента и код: его адрес — https (http — только у петли). Считается в New.
	secure bool
	// wait — срок одного запроса; меняют только тесты.
	wait time.Duration
	keys keyring
}

// New — клиент по настройкам. Косая черта в конце издателя отбрасывается: `iss` токена Telegram её не несёт.
func New(cfg Config) *Client {
	client := http.Client{}
	if cfg.HTTP != nil {
		client = *cfg.HTTP
	}
	// Telegram обмен не переадресует, а чужой узел получил бы секрет клиента, код и проверочную строку.
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &Client{
		secure:      secureIssuer(cfg.Issuer),
		issuer:      strings.TrimRight(cfg.Issuer, "/"),
		clientID:    cfg.ClientID,
		botID:       cfg.BotID,
		redirectURI: cfg.RedirectURI,
		secret:      cfg.ClientSecret,
		http:        &client,
		now:         now,
		wait:        requestWait,
		keys:        keyring{gate: make(chan struct{}, 1)},
	}
}

// budget — срок всего обмена (Exchange): два срока запроса. Обычный вход — два запроса (обмен и, на пустой памяти,
// ключи); очередь за ключами и перечитывание делят тот же срок.
func (c *Client) budget() time.Duration { return 2 * c.wait }

// Format — клиент, случайно напечатанный fmt или slog (любым глаголом), показывает только издателя. Без него `%v`
// вывел бы пару клиента: неэкспортированные поля fmt печатает отражением, мимо методов config.Secret.
func (c *Client) Format(f fmt.State, _ rune) {
	issuer := "нет"
	if c != nil {
		issuer = c.issuer
	}
	_, _ = fmt.Fprintf(f, "oidc.Client(%s)", issuer)
}

// Ready — пара клиента задана, и есть куда и откуда идти: адрес возврата и издатель, которому можно слать секрет
// клиента (secureIssuer). Без этого ни адрес входа, ни обмен не имеют смысла, и в сеть клиент не идёт.
func (c *Client) Ready() bool {
	return c.clientID != "" && c.secret != "" && c.secure && c.redirectURI != ""
}

// secureIssuer — адрес издателя годится: `https://узел`, а `http` — только у петли (подменный издатель на этой же
// машине); без имени с паролем, запроса и якоря. То же правило держит разбор настроек (config, TELEGRAM_OIDC_ISSUER);
// здесь оно — для клиента, собранного мимо него: издателю уходят секрет клиента, код входа и проверочная строка.
func secureIssuer(issuer string) bool {
	parsed, err := url.Parse(issuer)
	if err != nil || parsed.User != nil || parsed.Opaque != "" || parsed.RawQuery != "" || parsed.ForceQuery ||
		parsed.Fragment != "" || strings.Contains(issuer, "#") || parsed.Hostname() == "" {
		return false
	}
	switch strings.ToLower(parsed.Scheme) {
	case "https":
		return true
	case "http":
		host := strings.ToLower(parsed.Hostname())
		ip := net.ParseIP(host)
		return host == "localhost" || (ip != nil && ip.IsLoopback())
	}
	return false
}

// Attempt — попытка входа: три случайных значения, каждое — 32 байта `crypto/rand`, base64url без `=` (43 знака).
// State возвращается с человеком на адрес возврата и опознаёт попытку; Nonce уходит Telegram и должен вернуться в
// токене, если Telegram его кладёт; Verifier — проверочная строка PKCE: Telegram видит только её SHA-256
// (Challenge), а саму строку — лишь при обмене кода, напрямую от службы.
type Attempt struct {
	State, Nonce, Verifier string
}

// NewAttempt — новая попытка входа. Ошибка — только если у системы нет случайных чисел.
func NewAttempt() (Attempt, error) {
	var values [3]string
	for i := range values {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return Attempt{}, errors.New("oidc: случайных чисел нет")
		}
		values[i] = base64.RawURLEncoding.EncodeToString(raw)
	}
	return Attempt{State: values[0], Nonce: values[1], Verifier: values[2]}, nil
}

// Challenge — `code_challenge` PKCE по способу S256 (RFC 7636 §4.2): base64url без `=` от SHA-256 проверочной строки.
func Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// AuthURL — адрес входа у Telegram для попытки a: по нему уходит браузер человека. Параметры — ровно закреплённые
// документацией и `nonce`. Проверочной строки и секрета клиента в адресе нет. Звать — только при Ready: без пары
// клиента адрес никуда не ведёт.
func (c *Client) AuthURL(a Attempt) string {
	query := url.Values{
		"client_id":             {c.clientID},
		"redirect_uri":          {c.redirectURI},
		"response_type":         {"code"},
		"scope":                 {scope},
		"state":                 {a.State},
		"nonce":                 {a.Nonce},
		"code_challenge":        {Challenge(a.Verifier)},
		"code_challenge_method": {"S256"},
	}.Encode()
	// Пробел — `%20`, как в образце документации Telegram: `+` пробелом читает только разбор формы, `%20` — любой.
	// Настоящий плюс Encode уже записал как `%2B`.
	return c.issuer + "/auth?" + strings.ReplaceAll(query, "+", "%20")
}

// Person — кто вошёл, по проверенному токену. UserID — номер человека в Telegram (поле `id`, а не `sub`: у Telegram
// это разные значения); IssuedAt — когда Telegram выдал токен (`iat`): по нему сверяется отзыв (store.Issue).
// Имена — как прислал Telegram, только без пробелов по краям: чистит и режет их учёт.
type Person struct {
	UserID                int64
	First, Last, Username string
	IssuedAt              time.Time
}

// Exchange меняет код возврата code на токен попытки a и проверяет его: один запрос обмена и, если ключи Telegram
// не в памяти, один запрос ключей — каждый не дольше 8 с, а всё вместе, с очередью за ключами и их перечитыванием, —
// не дольше 16 с (budget): у вызывающего своего срока может не быть. Код у Telegram одноразов: повтор Exchange с тем
// же кодом кончится ErrRefused.
//
// Ошибки — ErrUnavailable, ErrRefused или ErrToken (errors.Is), причина для журнала — Reason.
func (c *Client) Exchange(ctx context.Context, code string, a Attempt) (Person, error) {
	// Без пары клиента и безопасного издателя в сеть идти не с чем и некуда; к тому же пустой Client ID «совпал» бы с
	// пустым `aud`.
	if !c.Ready() {
		return Person{}, unavailable("пара клиента не задана или издатель не по https")
	}
	if code == "" {
		return Person{}, refused("кода нет")
	}
	// Без проверочной строки обмен шёл бы без PKCE, без одноразового слова токен не сверить с попыткой.
	if a.Verifier == "" || a.Nonce == "" {
		return Person{}, refused("попытка без проверочной строки или одноразового слова")
	}
	ctx, cancel := context.WithTimeout(ctx, c.budget())
	defer cancel()
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {c.redirectURI},
		"client_id":     {c.clientID},
		"code_verifier": {a.Verifier},
	}
	status, raw, err := c.ask(ctx, http.MethodPost, "/token", form)
	if err != nil {
		return Person{}, err
	}
	switch {
	case status >= 200 && status <= 299:
	case status >= 400 && status <= 499:
		return Person{}, refused(refusal(status, raw))
	default:
		// 5xx — Telegram лежит; 3xx — переадресация, которую клиент не выполняет; прочее — не ответ обмена.
		return Person{}, unavailable(fmt.Sprintf("обмен: ответ %d", status))
	}
	var answer struct {
		IDToken string `json:"id_token"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return Person{}, rejected("ответ обмена не разобран")
	}
	if answer.IDToken == "" {
		return Person{}, rejected("в ответе обмена нет id_token")
	}
	return c.verify(ctx, answer.IDToken, a.Nonce)
}

// refusals — коды отказа обмена из RFC 6749 §5.2. По коду видно, что не так: `invalid_client` — пара клиента,
// `invalid_grant` — код (чужой, использован, протух, не та проверочная строка или адрес возврата).
var refusals = map[string]bool{
	"invalid_request": true, "invalid_client": true, "invalid_grant": true, "unauthorized_client": true,
	"unsupported_grant_type": true, "invalid_scope": true,
}

// refusal — причина отказа обмена: статус и код отказа, если он из словаря RFC. Иное слово в `error` и описание
// (`error_description`) — присланный текст: в журнал он не идёт, в нём бывает то, что служба сама отправила.
func refusal(status int, raw []byte) string {
	var answer struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(raw, &answer) == nil && refusals[answer.Error] {
		return fmt.Sprintf("обмен: отказ %d, %s", status, answer.Error)
	}
	return fmt.Sprintf("обмен: отказ %d", status)
}

// ask — один запрос к Telegram по пути path от издателя: срок wait (с чтением ответа), без переадресаций, ответ не
// больше maxAnswer. form — тело обмена кода; с ним уходит и опознание клиента (`Authorization: Basic` — способ
// `client_secret_basic`, как в документации Telegram). Запрос без формы (ключи) опознания не несёт.
func (c *Client) ask(ctx context.Context, method, path string, form url.Values) (int, []byte, error) {
	what := "ключи"
	var body io.Reader
	if form != nil {
		what, body = "обмен", strings.NewReader(form.Encode())
	}
	asked, cancel := context.WithTimeout(ctx, c.wait)
	defer cancel()
	request, err := http.NewRequestWithContext(asked, method, c.issuer+path, body)
	if err != nil {
		return 0, nil, unavailable(what + ": адрес издателя не разобран")
	}
	request.Header.Set("Accept", "application/json")
	if form != nil {
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		request.SetBasicAuth(c.clientID, c.secret.Reveal())
	}
	response, err := c.http.Do(request)
	if err != nil {
		return 0, nil, unavailable(what + ": " + cause(ctx, err))
	}
	defer func() { _ = response.Body.Close() }()
	// Остаток сверх предела не нужен: соединение просто закроется.
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer+1))
	if err != nil {
		return 0, nil, unavailable(what + ": " + cause(ctx, err))
	}
	if len(raw) > maxAnswer {
		return 0, nil, unavailable(fmt.Sprintf("%s: ответ больше %d КиБ", what, maxAnswer>>10))
	}
	return response.StatusCode, raw, nil
}

// cause — вид сетевого сбоя словами: журналу этого хватает, а текст ошибки net/http несёт адрес запроса. ctx —
// контекст обмена: вызывающий его прервал — так и сказано; срок вышел — у запроса или у всего обмена — тайм-аут.
func cause(ctx context.Context, err error) string {
	var dns *net.DNSError
	var certificate *tls.CertificateVerificationError
	var network net.Error
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		return "запрос прерван"
	case ctx.Err() != nil, errors.Is(err, context.DeadlineExceeded), errors.As(err, &network) && network.Timeout():
		return "тайм-аут"
	case errors.As(err, &dns):
		return "имя узла не найдено"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "соединение отвергнуто"
	case errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF), errors.Is(err, syscall.ECONNRESET):
		return "соединение оборвано"
	case errors.As(err, &certificate):
		return "сертификат издателя не принят"
	default:
		return "сбой сети"
	}
}
