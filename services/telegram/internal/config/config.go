// Package config — настройки службы из окружения: те же переменные `.env`, что читает ядро, плюс свои.
//
// Токен бота, INTERNAL_SECRET, пароль базы и секрет клиента входа на сайте держит тип Secret: печатается он как
// «[скрыто]», настоящее значение — только явным Reveal. Ни значение, ни адрес базы с паролем не попадают и в текст
// ошибки — она уходит в журнал.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/url"
	"strconv"
	"strings"
)

// DefaultListen — где служба слушает `/health` и `/metrics`, если TELEGRAM_LISTEN не задан. Им же пользуется
// `cord-telegram healthcheck`, которому остальные настройки не нужны.
const DefaultListen = "127.0.0.1:18400"

// Ступени включения входа на сайте (TELEGRAM_WEB_LOGIN, шаг 6, решение 22).
const (
	// WebLoginOff — входа нет; так и без переменной.
	WebLoginOff = "off"
	// WebLoginTesters — вход только проверяющим (TELEGRAM_TESTERS).
	WebLoginTesters = "testers"
	// WebLoginOn — вход всем.
	WebLoginOn = "on"
)

// DefaultOIDCIssuer — издатель токенов входа через Telegram, как он назван в его документации и в `iss` токена.
const DefaultOIDCIssuer = "https://oauth.telegram.org"

// Config — всё, что служба берёт из окружения.
type Config struct {
	// Token — токен `@cord_online_bot`; пустой — служба живёт без бота: `/health` отвечает, опроса нет.
	Token          Secret
	CoreURL        string
	Listen         string
	APIURL         string
	MiniAppURL     string
	InternalSecret Secret
	DB             DBConfig
	// Testers — Telegram id тех, у кого бот остаётся в беседах, пока Cord в Telegram не открыт всем.
	Testers map[int64]bool
	// Public — бот остаётся в любой беседе; включается только явным «да».
	Public bool
	// BindOff — привязка встречи Cord кодом выключена (TELEGRAM_BIND_OFF, шаг 4б): выдача кодов и привязка по коду
	// отвечают TG_OFF, а отвязка и вход работают; включается только явным «да». Так привязку гасят без отката образа.
	BindOff bool
	// GuestsOff — гостевые пропуски выключены (TELEGRAM_GUESTS_OFF, шаг 4б): выдача пропуска и вход гостя отвечают
	// TG_OFF, а отзыв пропусков и вход участников беседы работают; включается только явным «да». Так гостей гасят без
	// отката образа.
	GuestsOff bool
	// OwnerID — Telegram id владельца набора эмодзи Cord (набор Telegram заводит только на имя человека); 0 — набора
	// нет, кнопки без иконки.
	OwnerID int64
	// OIDCClientID, OIDCClientSecret — пара клиента входа через Telegram на сайте (TELEGRAM_OIDC_CLIENT_ID,
	// TELEGRAM_OIDC_CLIENT_SECRET; шаг 6): выдаёт BotFather. Без пары входа нет. В журнал не идёт ни то ни другое —
	// строка запуска называет только, есть ли пара.
	OIDCClientID     string
	OIDCClientSecret Secret
	// OIDCIssuer — издатель (TELEGRAM_OIDC_ISSUER), без косой черты в конце: от него адреса входа, обмена кода и
	// ключей, с ним сверяется `iss` токена. Только https — ему уходят секрет клиента и код; http — лишь у петли.
	OIDCIssuer string
	// WebOrigin — источник сайта, `схема://узел[:порт]` (TELEGRAM_WEB_ORIGIN; по умолчанию — схема и узел
	// TELEGRAM_MINIAPP_URL), как его пишет браузер: строчными, без порта по умолчанию. С ним сверяется `Origin`
	// запросов сайта, от него адрес возврата от Telegram. Пусто — из адреса Mini App его не вывести; с включённым
	// входом служба не запускается ни без источника, ни с источником http (cookie входа — `Secure`).
	WebOrigin string
	// WebLogin — ступень входа на сайте: WebLoginOff, WebLoginTesters или WebLoginOn.
	WebLogin string
	// DeviceLogin — ступень входа в приложениях по коду (шаг 6.1, TELEGRAM_DEVICE_LOGIN): те же слова, что у WebLogin,
	// по умолчанию — выключен. Сессия приложения — сессия сайта, поэтому вход по коду работает, только пока и вход на
	// сайте не `off`.
	DeviceLogin string
}

// OIDCReady — пара клиента входа на сайте задана целиком.
func (c Config) OIDCReady() bool { return c.OIDCClientID != "" && c.OIDCClientSecret != "" }

// BotID — номер бота: часть токена до двоеточия (`123456:AA…` — так токен устроен в Bot API); токена нет или он не
// такого вида — пусто. Документация входа называет получателем токена (`aud`) именно «Bot ID», а совпадает ли он с
// Client ID от BotFather, не говорит — вход принимает оба (preflight шага 6, Ruling 17).
func (c Config) BotID() string {
	head, _, found := strings.Cut(c.Token.Reveal(), ":")
	if !found || head == "" || len(head) > 19 {
		return ""
	}
	for _, sign := range head {
		if sign < '0' || sign > '9' {
			return ""
		}
	}
	return head
}

// OIDCClientIsBot — Client ID совпал с номером бота: строка запуска говорит это словом, без значений.
func (c Config) OIDCClientIsBot() bool { return c.OIDCClientID != "" && c.OIDCClientID == c.BotID() }

// DBConfig — адрес общей базы продукта.
type DBConfig struct {
	Host     string
	Port     int
	Name     string
	User     string
	Password Secret
}

// ConnString — строка подключения pgx. `search_path` — только своя схема: таблицы ядра службе не видны.
// База — на той же машине, по петле: TLS не нужен. В строке настоящий пароль — её не печатать.
func (d DBConfig) ConnString(schema string) string {
	address := url.URL{
		Scheme: "postgres",
		User:   url.UserPassword(d.User, d.Password.Reveal()),
		Host:   net.JoinHostPort(d.Host, strconv.Itoa(d.Port)),
		Path:   "/" + d.Name,
		RawQuery: url.Values{
			"search_path":      {schema},
			"sslmode":          {"disable"},
			"application_name": {"cord-telegram"},
		}.Encode(),
	}
	return address.String()
}

// Load читает настройки из env — в службе это os.Getenv, в тестах словарь.
func Load(env func(string) string) (Config, error) {
	get := func(name string) string { return strings.TrimSpace(env(name)) }
	or := func(name, fallback string) string {
		if value := get(name); value != "" {
			return value
		}
		return fallback
	}
	missing := func(name string) error { return fmt.Errorf("в окружении нет %s", name) }

	address := get("DATABASE_URL")
	if address == "" {
		return Config{}, missing("DATABASE_URL")
	}
	db, err := database(address, get("DATABASE_USER"), get("DATABASE_PASSWORD"))
	if err != nil {
		return Config{}, err
	}
	secret := get("INTERNAL_SECRET")
	if secret == "" {
		return Config{}, missing("INTERNAL_SECRET")
	}
	testers, err := testers(get("TELEGRAM_TESTERS"))
	if err != nil {
		return Config{}, err
	}
	owner, err := ownerID(get("TELEGRAM_OWNER_ID"))
	if err != nil {
		return Config{}, err
	}
	miniApp := or("TELEGRAM_MINIAPP_URL", "https://cord.online/tg")
	login, err := webLogin(get("TELEGRAM_WEB_LOGIN"))
	if err != nil {
		return Config{}, err
	}
	device, err := stage("TELEGRAM_DEVICE_LOGIN", get("TELEGRAM_DEVICE_LOGIN"))
	if err != nil {
		return Config{}, err
	}
	issuer, err := oidcIssuer(or("TELEGRAM_OIDC_ISSUER", DefaultOIDCIssuer))
	if err != nil {
		return Config{}, err
	}
	// Источник сайта: названный — обязан быть источником; не названный — начало адреса Mini App, а если из него
	// источника не вывести, входа просто нет (бот и Mini App от этого не зависят).
	site, named := "", get("TELEGRAM_WEB_ORIGIN")
	if named != "" {
		if site, err = webOrigin(named); err != nil {
			return Config{}, err
		}
	} else if parsed, err := url.Parse(miniApp); err == nil {
		site = origin(parsed)
	}
	if site == "" && login != WebLoginOff {
		return Config{}, errors.New("TELEGRAM_WEB_ORIGIN: вход на сайте включён, а источника сайта нет — ни своего, " +
			"ни из TELEGRAM_MINIAPP_URL")
	}
	// Cookie входа — `Secure` и `__Host-`: с источника http браузер их не примет, и вход молча не работал бы.
	if login != WebLoginOff && !strings.HasPrefix(site, "https://") {
		return Config{}, errors.New("TELEGRAM_WEB_ORIGIN: вход на сайте включён, а источник сайта — не https")
	}
	// Вход по коду ставит ту же cookie сессии сайта и строит ссылки подтверждения от источника сайта.
	if device != WebLoginOff && !strings.HasPrefix(site, "https://") {
		return Config{}, errors.New("TELEGRAM_WEB_ORIGIN: вход в приложениях включён, а источника сайта нет или он не https")
	}
	return Config{
		Token:          Secret(get("CORD_ONLINE_TELEGRAM_BOT_TOKEN")),
		CoreURL:        or("CORE_URL", "http://127.0.0.1:8080"),
		Listen:         or("TELEGRAM_LISTEN", DefaultListen),
		APIURL:         or("TELEGRAM_API_URL", "https://api.telegram.org"),
		MiniAppURL:     miniApp,
		InternalSecret: Secret(secret),
		DB:             db,
		Testers:        testers,
		Public:         yes(get("TELEGRAM_PUBLIC")),
		BindOff:        yes(get("TELEGRAM_BIND_OFF")),
		GuestsOff:      yes(get("TELEGRAM_GUESTS_OFF")),
		OwnerID:        owner,

		OIDCClientID:     get("TELEGRAM_OIDC_CLIENT_ID"),
		OIDCClientSecret: Secret(get("TELEGRAM_OIDC_CLIENT_SECRET")),
		OIDCIssuer:       issuer,
		WebOrigin:        site,
		WebLogin:         login,
		DeviceLogin:      device,
	}, nil
}

// webLogin — ступень входа на сайте: пусто — выключен. Иное слово — ошибка запуска, а не «выключен»: опечатка в
// `on` иначе молча оставила бы вход закрытым. Само слово в ошибку не идёт — как у прочих переменных.
func webLogin(value string) (string, error) { return stage("TELEGRAM_WEB_LOGIN", value) }

// stage — ступень `off`, `testers` или `on` из переменной name (вход на сайте, вход в приложениях): пусто —
// выключено, регистр не важен, иное слово — ошибка с именем переменной (само слово в ошибку не идёт).
func stage(name, value string) (string, error) {
	switch word := strings.ToLower(value); word {
	case "":
		return WebLoginOff, nil
	case WebLoginOff, WebLoginTesters, WebLoginOn:
		return word, nil
	}
	return "", errors.New(name + ": ждали off, testers или on")
}

// origin — источник адреса, как его пишет браузер в заголовке Origin: `схема://узел[:порт]` строчными, без пути и без
// порта по умолчанию (`:443` у https, `:80` у http; порт — числом, без нулей впереди). Не http(s), без узла или с
// портом не числом — пусто.
func origin(address *url.URL) string {
	scheme, host := strings.ToLower(address.Scheme), strings.ToLower(address.Hostname())
	if (scheme != "http" && scheme != "https") || host == "" {
		return ""
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]" // адрес IPv6
	}
	text := address.Port()
	if text == "" {
		return scheme + "://" + host
	}
	port, err := strconv.Atoi(text)
	if err != nil || port < 1 || port > 65535 {
		return ""
	}
	if (scheme == "https" && port == 443) || (scheme == "http" && port == 80) {
		return scheme + "://" + host
	}
	return scheme + "://" + host + ":" + strconv.Itoa(port)
}

// webOrigin — названный источник сайта: ровно источник, без имени с паролем, пути (кроме одной косой черты), запроса
// и якоря. С ним сверяется Origin и из него строится адрес возврата от Telegram — «примерно источник» здесь не годится.
func webOrigin(value string) (string, error) {
	invalid := errors.New("TELEGRAM_WEB_ORIGIN: ждали источник сайта — https://узел, без пути и запроса")
	parsed, err := url.Parse(value)
	if err != nil || parsed.User != nil || parsed.Opaque != "" || (parsed.Path != "" && parsed.Path != "/") ||
		parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || strings.Contains(value, "#") {
		return "", invalid
	}
	site := origin(parsed)
	if site == "" {
		return "", invalid
	}
	return site, nil
}

// oidcIssuer — адрес издателя без косой черты в конце. Ему служба шлёт секрет клиента и код входа, поэтому адрес —
// только https; http — лишь у петли (подменный издатель на этой же машине). Имени с паролем, запроса и якоря в
// адресе нет: от него строятся адреса входа, обмена и ключей. Схема и узел — строчными и без порта по умолчанию, как
// у источника (origin): с этим адресом знак в знак сверяется `iss` токена, а Telegram пишет себя именно так. Путь —
// как есть: его регистр значим.
func oidcIssuer(value string) (string, error) {
	invalid := errors.New("TELEGRAM_OIDC_ISSUER: ждали адрес издателя — https://узел, без запроса")
	parsed, err := url.Parse(value)
	if err != nil || parsed.User != nil || parsed.Opaque != "" || parsed.RawQuery != "" || parsed.ForceQuery ||
		parsed.Fragment != "" || strings.Contains(value, "#") || parsed.Hostname() == "" {
		return "", invalid
	}
	site := origin(parsed)
	switch {
	case strings.HasPrefix(site, "https://"):
	case strings.HasPrefix(site, "http://"):
		host := strings.ToLower(parsed.Hostname())
		if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return "", invalid
		}
	default:
		return "", invalid
	}
	return site + strings.TrimRight(parsed.EscapedPath(), "/"), nil
}

// database разбирает DATABASE_URL — как служба аналитики (`rust/insight/src/config.rs`). В `.env` адрес записан
// для ядра — `jdbc:postgresql://127.0.0.1:5432/streaming`, имя и пароль лежат отдельно (DATABASE_USER,
// DATABASE_PASSWORD). Принимается и обычный `postgres://имя:пароль@узел:порт/база` — так базу называют тесты и CI;
// имя и пароль в адресе старше отдельных переменных. Параметры после `?` не читаются.
func database(address, user, password string) (DBConfig, error) {
	// Текст ошибки разбора — без самого адреса: в нём бывает пароль, а ошибка уходит в журнал.
	invalid := errors.New("DATABASE_URL: не разобрать адрес базы")
	parsed, err := url.Parse(strings.TrimPrefix(address, "jdbc:"))
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") {
		return DBConfig{}, invalid
	}
	db := DBConfig{Host: parsed.Hostname(), Port: 5432, Name: strings.TrimPrefix(parsed.Path, "/")}
	if port := parsed.Port(); port != "" {
		if db.Port, err = strconv.Atoi(port); err != nil {
			return DBConfig{}, invalid
		}
	}
	if db.Host == "" || db.Name == "" || strings.Contains(db.Name, "/") {
		return DBConfig{}, invalid
	}
	if parsed.User != nil {
		user = parsed.User.Username()
		password, _ = parsed.User.Password()
	}
	db.User, db.Password = user, Secret(password)
	if db.User == "" {
		return DBConfig{}, errors.New("в окружении нет DATABASE_USER")
	}
	return db, nil
}

// testers — список id через запятую; пустые места между запятыми не в счёт.
func testers(list string) (map[int64]bool, error) {
	ids := map[int64]bool{}
	for _, item := range strings.Split(list, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		id, err := strconv.ParseInt(item, 10, 64)
		if err != nil {
			// Само значение не повторяется: это id людей, им не место в журнале.
			return nil, errors.New("TELEGRAM_TESTERS: не число")
		}
		ids[id] = true
	}
	return ids, nil
}

// ownerID — id владельца набора эмодзи; пусто — 0, набора нет. Id человека в Telegram — положительное число (у бесед —
// отрицательные): иное — ошибка, без самого значения — это id человека, ему не место в журнале.
func ownerID(value string) (int64, error) {
	if value == "" {
		return 0, nil
	}
	id, err := strconv.ParseInt(value, 10, 64)
	if err != nil || id <= 0 {
		return 0, errors.New("TELEGRAM_OWNER_ID: ждали id человека — положительное число")
	}
	return id, nil
}

// yes — «да» только явное: 1, true, yes или on.
func yes(value string) bool {
	switch strings.ToLower(value) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

// Secret — значение, которое нельзя печатать: токен бота, INTERNAL_SECRET, пароль базы. fmt (любым глаголом),
// slog и encoding/json видят вместо него «[скрыто]» — и в самой переменной, и внутри Config, так что случайно
// напечатанные настройки секретов не выдают.
type Secret string

// hidden — что видно вместо секрета в журнале, ошибке и выводе fmt.
const hidden = "[скрыто]"

// Reveal — настоящее значение; только там, где оно уходит по назначению: заголовок ядра, адрес Bot API,
// строка подключения к базе.
func (s Secret) Reveal() string { return string(s) }

func (Secret) String() string { return hidden }

// Format — для любого глагола fmt, а не только `%v %s %q %x`: при «неверном» глаголе (`%d`, `%c`, `%t`…) fmt
// String не зовёт и печатает `%!d(config.Secret=…)` с настоящим значением. Format fmt зовёт всегда — и у поля
// внутри Config тоже.
func (Secret) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, hidden) }

func (Secret) GoString() string { return hidden }

func (Secret) LogValue() slog.Value { return slog.StringValue(hidden) }

// MarshalJSON — JSON-обработчик slog печатает структуру через encoding/json, мимо String и LogValue её полей.
func (Secret) MarshalJSON() ([]byte, error) { return json.Marshal(hidden) }
