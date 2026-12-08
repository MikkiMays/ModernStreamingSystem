// Package config — настройки службы из окружения: те же переменные `.env`, что читает ядро, плюс свои.
//
// Токен бота и INTERNAL_SECRET здесь только читаются: ни значение, ни адрес базы с паролем не попадают
// в текст ошибки — ошибка настроек уходит в журнал.
package config

import (
	"errors"
	"fmt"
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
	Token          string
	CoreURL        string
	Listen         string
	APIURL         string
	MiniAppURL     string
	InternalSecret string
	DB             DBConfig
	// Testers — Telegram id тех, у кого бот остаётся в беседах, пока Cord в Telegram не открыт всем.
	Testers map[int64]bool
	// Public — бот остаётся в любой беседе; включается только явным «да».
	Public bool
}

// DBConfig — адрес общей базы продукта.
type DBConfig struct {
	Host     string
	Port     int
	Name     string
	User     string
	Password string
}

// ConnString — строка подключения pgx. `search_path` — только своя схема: таблицы ядра службе не видны.
// База — на той же машине, по петле: TLS не нужен.
func (d DBConfig) ConnString(schema string) string {
	address := url.URL{
		Scheme: "postgres",
		User:   url.UserPassword(d.User, d.Password),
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
	return Config{
		Token:          get("CORD_ONLINE_TELEGRAM_BOT_TOKEN"),
		CoreURL:        or("CORE_URL", "http://127.0.0.1:8080"),
		Listen:         or("TELEGRAM_LISTEN", DefaultListen),
		APIURL:         or("TELEGRAM_API_URL", "https://api.telegram.org"),
		MiniAppURL:     or("TELEGRAM_MINIAPP_URL", "https://cord.online/tg"),
		InternalSecret: secret,
		DB:             db,
		Testers:        testers,
		Public:         yes(get("TELEGRAM_PUBLIC")),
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
	db.User, db.Password = user, password
	if parsed.User != nil {
		db.User = parsed.User.Username()
		db.Password, _ = parsed.User.Password()
	}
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

// yes — «да» только явное: 1, true, yes или on.
func yes(value string) bool {
	switch strings.ToLower(value) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}
