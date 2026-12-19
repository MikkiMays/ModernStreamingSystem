// Package config — настройки службы из окружения: те же переменные `.env`, что читает ядро, плюс свои.
//
// Токен бота, INTERNAL_SECRET и пароль базы держит тип Secret: печатается он как «[скрыто]», настоящее значение —
// только явным Reveal. Ни значение, ни адрес базы с паролем не попадают и в текст ошибки — она уходит в журнал.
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
}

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
	return Config{
		Token:          Secret(get("CORD_ONLINE_TELEGRAM_BOT_TOKEN")),
		CoreURL:        or("CORE_URL", "http://127.0.0.1:8080"),
		Listen:         or("TELEGRAM_LISTEN", DefaultListen),
		APIURL:         or("TELEGRAM_API_URL", "https://api.telegram.org"),
		MiniAppURL:     or("TELEGRAM_MINIAPP_URL", "https://cord.online/tg"),
		InternalSecret: Secret(secret),
		DB:             db,
		Testers:        testers,
		Public:         yes(get("TELEGRAM_PUBLIC")),
		BindOff:        yes(get("TELEGRAM_BIND_OFF")),
		GuestsOff:      yes(get("TELEGRAM_GUESTS_OFF")),
		OwnerID:        owner,
	}, nil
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
