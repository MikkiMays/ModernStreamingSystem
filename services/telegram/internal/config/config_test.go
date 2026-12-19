package config

import (
	"bytes"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"testing"
)

// env — окружение из словаря: так настройки проверяются без настоящих переменных процесса.
func env(pairs map[string]string) func(string) string {
	return func(name string) string { return pairs[name] }
}

// base — то, что служба берёт из `.env` ядра: без этого она не запускается.
func base() map[string]string {
	return map[string]string{
		"DATABASE_URL":      "jdbc:postgresql://127.0.0.1:5432/streaming",
		"DATABASE_USER":     "streaming",
		"DATABASE_PASSWORD": "p",
		"INTERNAL_SECRET":   "i",
	}
}

func TestJDBCAddressWithSeparateCredentials(t *testing.T) {
	cfg, err := Load(env(base()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	want := DBConfig{Host: "127.0.0.1", Port: 5432, Name: "streaming", User: "streaming", Password: "p"}
	if cfg.DB != want {
		t.Fatalf("DB = %+v, ждали %+v", cfg.DB, want)
	}
}

func TestPlainPostgresAddress(t *testing.T) {
	pairs := base()
	// Имя и пароль в самом адресе старше отдельных переменных — так базу называют тесты и CI.
	pairs["DATABASE_URL"] = "postgres://u:pw@db:6543/x?sslmode=disable"
	cfg, err := Load(env(pairs))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	want := DBConfig{Host: "db", Port: 6543, Name: "x", User: "u", Password: "pw"}
	if cfg.DB != want {
		t.Fatalf("DB = %+v, ждали %+v", cfg.DB, want)
	}
}

func TestAddressWithoutPortTakesTheStandardOne(t *testing.T) {
	pairs := base()
	pairs["DATABASE_URL"] = "postgresql://db.internal/streaming"
	cfg, err := Load(env(pairs))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.DB.Host != "db.internal" || cfg.DB.Port != 5432 || cfg.DB.Name != "streaming" {
		t.Fatalf("DB = %+v", cfg.DB)
	}
}

func TestBadAddressIsNamedWithoutItsPassword(t *testing.T) {
	for _, address := range []string{
		"mysql://u:topsecret@db/x",
		"postgres://u:topsecret@db:порт/x",
		"postgres://u:topsecret@db:5432",
		"postgres://u:topsecret@:5432/x",
	} {
		pairs := base()
		pairs["DATABASE_URL"] = address
		_, err := Load(env(pairs))
		if err == nil {
			t.Fatalf("%q: ждали ошибку", address)
		}
		if !strings.Contains(err.Error(), "DATABASE_URL") {
			t.Errorf("%q: в ошибке нет имени переменной: %v", address, err)
		}
		if strings.Contains(err.Error(), "topsecret") {
			t.Errorf("%q: пароль попал в текст ошибки: %v", address, err)
		}
	}
}

func TestDefaults(t *testing.T) {
	cfg, err := Load(env(base()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	checks := []struct{ name, got, want string }{
		{"Listen", cfg.Listen, "127.0.0.1:18400"},
		{"CoreURL", cfg.CoreURL, "http://127.0.0.1:8080"},
		{"APIURL", cfg.APIURL, "https://api.telegram.org"},
		{"MiniAppURL", cfg.MiniAppURL, "https://cord.online/tg"},
		{"Token", cfg.Token.Reveal(), ""},
		{"InternalSecret", cfg.InternalSecret.Reveal(), "i"},
	}
	for _, c := range checks {
		if c.got != c.want {
			t.Errorf("%s = %q, ждали %q", c.name, c.got, c.want)
		}
	}
	if len(cfg.Testers) != 0 {
		t.Errorf("Testers = %v, ждали пусто", cfg.Testers)
	}
	if cfg.Public {
		t.Error("Public = true, ждали false")
	}
	if cfg.BindOff {
		t.Error("BindOff = true, ждали false: привязка кодом выключается только явным «да»")
	}
	if cfg.GuestsOff {
		t.Error("GuestsOff = true, ждали false: гостевые пропуски выключаются только явным «да»")
	}
	if cfg.OwnerID != 0 {
		t.Errorf("OwnerID = %d, ждали 0: без TELEGRAM_OWNER_ID набора эмодзи нет", cfg.OwnerID)
	}
}

func TestOwnValuesComeFromTheEnvironment(t *testing.T) {
	pairs := base()
	pairs["CORD_ONLINE_TELEGRAM_BOT_TOKEN"] = " 123:abc "
	pairs["CORE_URL"] = "http://core:8080"
	pairs["TELEGRAM_LISTEN"] = "127.0.0.1:18401"
	pairs["TELEGRAM_API_URL"] = "http://127.0.0.1:9999"
	pairs["TELEGRAM_MINIAPP_URL"] = "https://example.test/tg"
	cfg, err := Load(env(pairs))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Token != "123:abc" || cfg.CoreURL != "http://core:8080" || cfg.Listen != "127.0.0.1:18401" ||
		cfg.APIURL != "http://127.0.0.1:9999" || cfg.MiniAppURL != "https://example.test/tg" {
		t.Fatalf("настройки не из окружения: listen %q, core %q, api %q, miniapp %q",
			cfg.Listen, cfg.CoreURL, cfg.APIURL, cfg.MiniAppURL)
	}
}

func TestPublicOnlyOnExplicitYes(t *testing.T) {
	for value, want := range map[string]bool{
		"yes": true, "1": true, "true": true, "on": true, " Yes ": true,
		"0": false, "нет": false, "": false, "false": false, "да": false,
	} {
		pairs := base()
		pairs["TELEGRAM_PUBLIC"] = value
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("%q: %v", value, err)
		}
		if cfg.Public != want {
			t.Errorf("TELEGRAM_PUBLIC=%q → %v, ждали %v", value, cfg.Public, want)
		}
	}
}

func TestBindOffOnlyOnExplicitYes(t *testing.T) {
	// TELEGRAM_BIND_OFF (шаг 4б, Р18): выдача кодов и привязка по коду гаснут без отката образа — только явным «да».
	for value, want := range map[string]bool{
		"yes": true, "1": true, "true": true, "on": true, " ON ": true,
		"0": false, "нет": false, "": false, "false": false, "off": false,
	} {
		pairs := base()
		pairs["TELEGRAM_BIND_OFF"] = value
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("%q: %v", value, err)
		}
		if cfg.BindOff != want {
			t.Errorf("TELEGRAM_BIND_OFF=%q → %v, ждали %v", value, cfg.BindOff, want)
		}
	}
}

func TestGuestsOffOnlyOnExplicitYes(t *testing.T) {
	// TELEGRAM_GUESTS_OFF (шаг 4б, Р18): выдача гостевых пропусков и вход гостя гаснут без отката образа — только
	// явным «да»; переключатель привязки от него не зависит.
	for value, want := range map[string]bool{
		"yes": true, "1": true, "true": true, "on": true, " ON ": true,
		"0": false, "нет": false, "": false, "false": false, "off": false,
	} {
		pairs := base()
		pairs["TELEGRAM_GUESTS_OFF"] = value
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("%q: %v", value, err)
		}
		if cfg.GuestsOff != want || cfg.BindOff {
			t.Errorf("TELEGRAM_GUESTS_OFF=%q → GuestsOff %v (ждали %v), BindOff %v", value, cfg.GuestsOff, want,
				cfg.BindOff)
		}
	}
}

func TestTesters(t *testing.T) {
	pairs := base()
	pairs["TELEGRAM_TESTERS"] = " 1, 2 ,"
	cfg, err := Load(env(pairs))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(cfg.Testers) != 2 || !cfg.Testers[1] || !cfg.Testers[2] {
		t.Fatalf("Testers = %v, ждали {1, 2}", cfg.Testers)
	}

	pairs["TELEGRAM_TESTERS"] = " 1, 2 ,x"
	_, err = Load(env(pairs))
	if err == nil || !strings.Contains(err.Error(), "TELEGRAM_TESTERS: не число") {
		t.Fatalf("ошибка = %v, ждали «TELEGRAM_TESTERS: не число»", err)
	}
}

func TestOwnerIDParsing(t *testing.T) {
	// Владелец набора эмодзи (вымышленный id): пусто — набора нет (0), кнопки без иконки; id — положительное число.
	for value, want := range map[string]int64{"": 0, "  ": 0, "100200300": 100200300, " 100200300 ": 100200300} {
		pairs := base()
		pairs["TELEGRAM_OWNER_ID"] = value
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("TELEGRAM_OWNER_ID=%q: %v", value, err)
		}
		if cfg.OwnerID != want {
			t.Errorf("TELEGRAM_OWNER_ID=%q → %d, ждали %d", value, cfg.OwnerID, want)
		}
	}
	// Не число и не id человека (у бесед id отрицательные) — ошибка с именем переменной, но без самого значения: это
	// id человека, ему не место в журнале.
	for _, value := range []string{"x100200300", "100200300x", "-100200300", "0", "100200300.5", "@owner100200300"} {
		pairs := base()
		pairs["TELEGRAM_OWNER_ID"] = value
		_, err := Load(env(pairs))
		if err == nil || !strings.Contains(err.Error(), "TELEGRAM_OWNER_ID") {
			t.Errorf("TELEGRAM_OWNER_ID=%q: ошибка = %v, ждали с именем переменной", value, err)
			continue
		}
		if strings.Contains(err.Error(), "100200300") {
			t.Errorf("TELEGRAM_OWNER_ID=%q: значение попало в текст ошибки: %v", value, err)
		}
	}
}

func TestMissingRequired(t *testing.T) {
	for _, name := range []string{"DATABASE_URL", "INTERNAL_SECRET", "DATABASE_USER"} {
		pairs := base()
		delete(pairs, name)
		_, err := Load(env(pairs))
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("без %s: ошибка = %v, ждали с именем переменной", name, err)
		}
	}
	// Без токена служба живёт: `/health` отвечает, опроса нет.
	pairs := base()
	delete(pairs, "CORD_ONLINE_TELEGRAM_BOT_TOKEN")
	if _, err := Load(env(pairs)); err != nil {
		t.Fatalf("без токена: %v", err)
	}
}

func TestConnStringHasSchema(t *testing.T) {
	db := DBConfig{Host: "127.0.0.1", Port: 5432, Name: "streaming", User: "streaming", Password: "p@ss/w:rd ?"}
	conn := db.ConnString("telegram")
	if !strings.Contains(conn, "search_path=telegram") {
		t.Fatalf("в строке нет search_path=telegram: схема не своя")
	}
	// Пароль с особыми знаками доходит до базы как есть, а не обрывает адрес.
	parsed, err := url.Parse(conn)
	if err != nil {
		t.Fatalf("строка не разбирается как адрес")
	}
	password, _ := parsed.User.Password()
	if password != db.Password.Reveal() || parsed.User.Username() != "streaming" || parsed.Host != "127.0.0.1:5432" ||
		parsed.Path != "/streaming" {
		t.Fatalf("строка собрана неверно: узел %q, база %q", parsed.Host, parsed.Path)
	}
}

func TestSecretsAreNotPrinted(t *testing.T) {
	const token, internal, password = "123456:bot-token-xyz", "internal-secret-xyz", "db-password-xyz"
	pairs := base()
	pairs["CORD_ONLINE_TELEGRAM_BOT_TOKEN"] = token
	pairs["INTERNAL_SECRET"] = internal
	pairs["DATABASE_PASSWORD"] = password
	cfg, err := Load(env(pairs))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	var journal, text bytes.Buffer
	slog.New(slog.NewJSONHandler(&journal, nil)).Info("настройки", "cfg", cfg, "db", cfg.DB, "token", cfg.Token)
	slog.New(slog.NewTextHandler(&text, nil)).Info("настройки", "cfg", cfg, "token", cfg.Token)
	values := []any{cfg.Token, cfg.InternalSecret, cfg, cfg.DB}
	places := map[string]string{
		"fmt":       fmt.Sprintf("%v %+v %#v", cfg, cfg, cfg),
		"fmt DB":    fmt.Sprintf("%v %+v %#v", cfg.DB, cfg.DB, cfg.DB),
		"fmt Token": fmt.Sprintf("%v %s %q %x %#v", cfg.Token, cfg.Token, cfg.Token, cfg.Token, cfg.Token),
		// «Неверный» глагол fmt не зовёт String: без Format он печатает `%!d(config.Secret=…)` с настоящим
		// значением — и у самого секрета, и у поля внутри Config. Аргументы — срезом: vet по статическому типу
		// отверг бы `%d` у строки, а проверяется здесь сам fmt. `%p` fmt разбирает раньше Format — ему секрет
		// не закрыть, этим глаголом настройки не печатаются.
		"fmt %d":    fmt.Sprintf("%d %d %d %d", values...),
		"fmt %x":    fmt.Sprintf("%x %X %x %x", values...),
		"fmt %q":    fmt.Sprintf("%q %q %q %+q", values...),
		"fmt %c":    fmt.Sprintf("%c %t %e %b", values...),
		"slog JSON": journal.String(),
		"slog text": text.String(),
	}
	for place, printed := range places {
		for _, secret := range []string{token, internal, password} {
			if strings.Contains(printed, secret) {
				t.Errorf("%s: секрет напечатан: %s", place, printed)
			}
		}
		if !strings.Contains(printed, "[скрыто]") {
			t.Errorf("%s: нет отметки [скрыто]: %s", place, printed)
		}
	}
	// Настоящее значение — только явным Reveal: заголовок ядра, адрес Bot API, строка подключения.
	if cfg.Token.Reveal() != token || cfg.InternalSecret.Reveal() != internal || cfg.DB.Password.Reveal() != password {
		t.Fatal("Reveal не отдаёт настоящее значение")
	}
	if !strings.Contains(cfg.DB.ConnString("telegram"), password) {
		t.Fatal("в строке подключения нет настоящего пароля")
	}
}
