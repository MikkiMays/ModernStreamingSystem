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
	// Вход на сайте (шаг 6): без своих переменных он выключен, пары клиента нет, издатель — Telegram, источник сайта —
	// начало адреса Mini App.
	if cfg.WebLogin != WebLoginOff || cfg.OIDCClientID != "" || cfg.OIDCClientSecret != "" ||
		cfg.OIDCIssuer != "https://oauth.telegram.org" || cfg.WebOrigin != "https://cord.online" {
		t.Errorf("вход на сайте: web_login %q, издатель %q, источник %q, пара клиента задана — %v; ждали off, "+
			"https://oauth.telegram.org, https://cord.online, нет", cfg.WebLogin, cfg.OIDCIssuer, cfg.WebOrigin,
			cfg.OIDCClientID != "" || cfg.OIDCClientSecret != "")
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

func TestWebLoginValuesComeFromTheEnvironment(t *testing.T) {
	// Имена переменных входа на сайте (шаг 6). Значения — вымышленные: настоящая пара клиента лежит в
	// `.local/telegram-online.env` и в тесты не попадает.
	pairs := base()
	pairs["TELEGRAM_OIDC_CLIENT_ID"] = " 700100 "
	pairs["TELEGRAM_OIDC_CLIENT_SECRET"] = " client-secret-xyz "
	pairs["TELEGRAM_OIDC_ISSUER"] = "https://oauth.example.test/"
	pairs["TELEGRAM_WEB_ORIGIN"] = "https://site.example.test"
	pairs["TELEGRAM_WEB_LOGIN"] = "testers"
	cfg, err := Load(env(pairs))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.OIDCClientID != "700100" || cfg.OIDCClientSecret.Reveal() != "client-secret-xyz" ||
		cfg.OIDCIssuer != "https://oauth.example.test" || cfg.WebOrigin != "https://site.example.test" ||
		cfg.WebLogin != WebLoginTesters {
		t.Fatalf("настройки входа не из окружения: издатель %q, источник %q, web_login %q", cfg.OIDCIssuer,
			cfg.WebOrigin, cfg.WebLogin)
	}
}

func TestWebLoginStages(t *testing.T) {
	// Решение 22: три ступени, пусто — выключено; иное слово — ошибка запуска, а не молчаливое «выключено»: опечатка
	// в `on` иначе выглядела бы как включённый вход, которого нет.
	for value, want := range map[string]string{
		"": WebLoginOff, "  ": WebLoginOff, "off": WebLoginOff, "testers": WebLoginTesters, "on": WebLoginOn,
		" ON ": WebLoginOn, "Testers": WebLoginTesters,
	} {
		pairs := base()
		pairs["TELEGRAM_WEB_LOGIN"] = value
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("TELEGRAM_WEB_LOGIN=%q: %v", value, err)
		}
		if cfg.WebLogin != want {
			t.Errorf("TELEGRAM_WEB_LOGIN=%q → %q, ждали %q", value, cfg.WebLogin, want)
		}
	}
	for _, value := range []string{"maybe", "yes", "1", "true", "да", "on,testers"} {
		pairs := base()
		pairs["TELEGRAM_WEB_LOGIN"] = value
		_, err := Load(env(pairs))
		if err == nil || !strings.Contains(err.Error(), "TELEGRAM_WEB_LOGIN") {
			t.Errorf("TELEGRAM_WEB_LOGIN=%q: ошибка = %v, ждали с именем переменной", value, err)
		}
	}
}

func TestDeviceLoginStages(t *testing.T) {
	// Шаг 6.1: вход в приложениях по коду — своя ступень, по умолчанию выключена; иное слово — ошибка запуска.
	for value, want := range map[string]string{
		"": WebLoginOff, "off": WebLoginOff, "testers": WebLoginTesters, " ON ": WebLoginOn, "Testers": WebLoginTesters,
	} {
		pairs := base()
		pairs["TELEGRAM_DEVICE_LOGIN"] = value
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("TELEGRAM_DEVICE_LOGIN=%q: %v", value, err)
		}
		if cfg.DeviceLogin != want {
			t.Errorf("TELEGRAM_DEVICE_LOGIN=%q → %q, ждали %q", value, cfg.DeviceLogin, want)
		}
	}
	for _, value := range []string{"maybe", "1", "true", "да"} {
		pairs := base()
		pairs["TELEGRAM_DEVICE_LOGIN"] = value
		if _, err := Load(env(pairs)); err == nil || !strings.Contains(err.Error(), "TELEGRAM_DEVICE_LOGIN") {
			t.Errorf("TELEGRAM_DEVICE_LOGIN=%q: ошибка = %v, ждали с именем переменной", value, err)
		}
	}
	// Источник сайта не https — вход по коду не включить: его сессия — та же cookie `__Host-` сайта.
	pairs := base()
	pairs["TELEGRAM_DEVICE_LOGIN"], pairs["TELEGRAM_WEB_ORIGIN"] = "on", "http://site.example.test"
	if _, err := Load(env(pairs)); err == nil {
		t.Fatal("вход по коду с источником http принят")
	}
}

func TestWebOriginDefaultsToTheMiniAppSite(t *testing.T) {
	// По умолчанию источник сайта — схема и узел TELEGRAM_MINIAPP_URL: путь, запрос и якорь отброшены.
	for miniApp, want := range map[string]string{
		"https://cord.online/tg":              "https://cord.online",
		"https://Example.Test:8443/tg/?a=1#b": "https://example.test:8443",
		"http://127.0.0.1:5173/tg":            "http://127.0.0.1:5173",
	} {
		pairs := base()
		pairs["TELEGRAM_MINIAPP_URL"] = miniApp
		cfg, err := Load(env(pairs))
		if err != nil {
			t.Fatalf("TELEGRAM_MINIAPP_URL=%q: %v", miniApp, err)
		}
		if cfg.WebOrigin != want {
			t.Errorf("TELEGRAM_MINIAPP_URL=%q → источник %q, ждали %q", miniApp, cfg.WebOrigin, want)
		}
	}
	// Свой TELEGRAM_WEB_ORIGIN старше адреса Mini App; косая черта в конце — не часть источника.
	pairs := base()
	pairs["TELEGRAM_WEB_ORIGIN"] = "https://Site.Example.Test/"
	cfg, err := Load(env(pairs))
	if err != nil || cfg.WebOrigin != "https://site.example.test" {
		t.Fatalf("TELEGRAM_WEB_ORIGIN: источник %q, ошибка %v; ждали https://site.example.test", cfg.WebOrigin, err)
	}
}

func TestWebOriginMustBeAnOrigin(t *testing.T) {
	// Названный источник — ровно `схема://узел[:порт]`: с ним сверяется заголовок Origin и из него строится адрес
	// возврата от Telegram. Путь, запрос, имя с паролем — ошибка запуска, а не источник «примерно такой».
	for _, value := range []string{
		"cord.online", "https://cord.online/tg", "https://cord.online?a=1", "https://u:p@cord.online",
		"ftp://cord.online", "https://", "https://cord.online#x", "//cord.online",
	} {
		pairs := base()
		pairs["TELEGRAM_WEB_ORIGIN"] = value
		_, err := Load(env(pairs))
		if err == nil || !strings.Contains(err.Error(), "TELEGRAM_WEB_ORIGIN") {
			t.Errorf("TELEGRAM_WEB_ORIGIN=%q: ошибка = %v, ждали с именем переменной", value, err)
		}
	}
	// Адрес Mini App, из которого источник не вывести, службу не роняет (бот и Mini App живут как жили), пока вход
	// выключен: источника просто нет. Включённый вход без источника — ошибка запуска.
	pairs := base()
	pairs["TELEGRAM_MINIAPP_URL"] = "tg-miniapp"
	cfg, err := Load(env(pairs))
	if err != nil || cfg.WebOrigin != "" {
		t.Fatalf("адрес Mini App без узла, вход выключен: источник %q, ошибка %v; ждали пусто и без ошибки",
			cfg.WebOrigin, err)
	}
	pairs["TELEGRAM_WEB_LOGIN"] = "on"
	if _, err := Load(env(pairs)); err == nil || !strings.Contains(err.Error(), "TELEGRAM_WEB_ORIGIN") {
		t.Fatalf("вход включён, источника нет: ошибка = %v, ждали с TELEGRAM_WEB_ORIGIN", err)
	}
}

func TestOIDCIssuerMustBeSecure(t *testing.T) {
	// Издателю уходят секрет клиента и код входа: адрес — только https; http — лишь у петли (стенд на этой же машине).
	for _, value := range []string{
		"http://oauth.example.test", "oauth.telegram.org", "https://", "https://u:p@oauth.example.test",
		"https://oauth.example.test?a=1", "https://oauth.example.test#x", "ftp://oauth.example.test",
	} {
		pairs := base()
		pairs["TELEGRAM_OIDC_ISSUER"] = value
		_, err := Load(env(pairs))
		if err == nil || !strings.Contains(err.Error(), "TELEGRAM_OIDC_ISSUER") {
			t.Errorf("TELEGRAM_OIDC_ISSUER=%q: ошибка = %v, ждали с именем переменной", value, err)
		}
	}
	for value, want := range map[string]string{
		"http://127.0.0.1:9000":           "http://127.0.0.1:9000",
		"http://localhost:9000/":          "http://localhost:9000",
		"http://[::1]:9000":               "http://[::1]:9000",
		"https://oauth.example.test/oidc": "https://oauth.example.test/oidc",
	} {
		pairs := base()
		pairs["TELEGRAM_OIDC_ISSUER"] = value
		cfg, err := Load(env(pairs))
		if err != nil || cfg.OIDCIssuer != want {
			t.Errorf("TELEGRAM_OIDC_ISSUER=%q → %q, ошибка %v; ждали %q", value, cfg.OIDCIssuer, err, want)
		}
	}
}

func TestOriginAndIssuerAreNormalised(t *testing.T) {
	// Источник сверяется с заголовком Origin знак в знак, издатель — с `iss` токена: запись в настройках приводится к
	// той, что пишут браузер и Telegram, — схема и узел строчными, порт по умолчанию (`:443` у https, `:80` у http)
	// отброшен, косой черты в конце нет (Ruling 5 проверки задачи 3).
	for value, want := range map[string]string{
		"HTTPS://Cord.Online:443/":   "https://cord.online",
		"https://cord.online:443":    "https://cord.online",
		"https://cord.online:8443":   "https://cord.online:8443",
		"https://CORD.online:0443":   "https://cord.online",
		"https://cord.online:08443":  "https://cord.online:8443",
		"https://[2001:DB8::1]:443/": "https://[2001:db8::1]",
		"https://[2001:db8::1]:8443": "https://[2001:db8::1]:8443",
	} {
		pairs := base()
		pairs["TELEGRAM_WEB_ORIGIN"] = value
		cfg, err := Load(env(pairs))
		if err != nil || cfg.WebOrigin != want {
			t.Errorf("TELEGRAM_WEB_ORIGIN=%q → %q, ошибка %v; ждали %q", value, cfg.WebOrigin, err, want)
		}
	}
	for miniApp, want := range map[string]string{
		"HTTPS://Cord.Online:443/tg": "https://cord.online",
		"HTTP://127.0.0.1:80/tg":     "http://127.0.0.1",
	} {
		pairs := base()
		pairs["TELEGRAM_MINIAPP_URL"] = miniApp
		cfg, err := Load(env(pairs))
		if err != nil || cfg.WebOrigin != want {
			t.Errorf("TELEGRAM_MINIAPP_URL=%q → источник %q, ошибка %v; ждали %q", miniApp, cfg.WebOrigin, err, want)
		}
	}
	for value, want := range map[string]string{
		"HTTPS://OAuth.Telegram.org:443/":      "https://oauth.telegram.org",
		"https://oauth.telegram.org:443":       "https://oauth.telegram.org",
		"https://OAUTH.example.test:8443/OIDC": "https://oauth.example.test:8443/OIDC",
		"https://oauth.example.test/oidc//":    "https://oauth.example.test/oidc",
		"HTTP://LocalHost:80/":                 "http://localhost",
	} {
		pairs := base()
		pairs["TELEGRAM_OIDC_ISSUER"] = value
		cfg, err := Load(env(pairs))
		if err != nil || cfg.OIDCIssuer != want {
			t.Errorf("TELEGRAM_OIDC_ISSUER=%q → %q, ошибка %v; ждали %q", value, cfg.OIDCIssuer, err, want)
		}
	}
}

func TestWebLoginNeedsHTTPSOrigin(t *testing.T) {
	// Cookie входа — `Secure` и `__Host-`: с источника http браузер их не примет, вход молча не работал бы. Включённый
	// вход с таким источником — ошибка запуска; выключенный службу не держит (стенд Mini App на http живёт как жил).
	for _, stage := range []string{"testers", "on"} {
		for name, pairs := range map[string]map[string]string{
			"свой источник http":   {"TELEGRAM_WEB_ORIGIN": "http://cord.online"},
			"свой источник, петля": {"TELEGRAM_WEB_ORIGIN": "http://127.0.0.1:5173"},
			"HTTP прописными":      {"TELEGRAM_WEB_ORIGIN": "HTTP://cord.online"},
			"из адреса Mini App":   {"TELEGRAM_MINIAPP_URL": "http://cord.online/tg"},
		} {
			all := base()
			for key, value := range pairs {
				all[key] = value
			}
			all["TELEGRAM_WEB_LOGIN"] = stage
			if _, err := Load(env(all)); err == nil || !strings.Contains(err.Error(), "TELEGRAM_WEB_ORIGIN") {
				t.Errorf("%s, вход %s: ошибка = %v, ждали с TELEGRAM_WEB_ORIGIN", name, stage, err)
			}
		}
		pairs := base()
		pairs["TELEGRAM_WEB_ORIGIN"], pairs["TELEGRAM_WEB_LOGIN"] = "https://cord.online", stage
		if _, err := Load(env(pairs)); err != nil {
			t.Errorf("источник https, вход %s: %v", stage, err)
		}
	}
	pairs := base()
	pairs["TELEGRAM_WEB_ORIGIN"] = "http://127.0.0.1:5173"
	if cfg, err := Load(env(pairs)); err != nil || cfg.WebOrigin != "http://127.0.0.1:5173" {
		t.Fatalf("источник http, вход выключен: %q, %v; ждали источник как есть и без ошибки", cfg.WebOrigin, err)
	}
}

func TestBotIDIsTheTokenHead(t *testing.T) {
	// Номер бота — часть токена до двоеточия (preflight, Ruling 17): Telegram называет его в `aud` токена входа.
	// Токен не по образцу — номера нет.
	for token, want := range map[string]string{
		"700100:AAbb-cc_dd": "700100", "": "", "без-двоеточия": "", ":AAbb": "", "70x100:AAbb": "", "-700100:AAbb": "",
	} {
		cfg := Config{Token: Secret(token)}
		if got := cfg.BotID(); got != want {
			t.Errorf("BotID при токене вида %q = %q, ждали %q", strings.SplitN(token, ":", 2)[0], got, want)
		}
	}
	// Client ID от BotFather совпал с номером бота — строка запуска скажет об этом словом, без значений.
	same := Config{Token: "700100:AAbb", OIDCClientID: "700100"}
	other := Config{Token: "700100:AAbb", OIDCClientID: "cord-client"}
	none := Config{Token: "700100:AAbb"}
	noBot := Config{OIDCClientID: "700100"}
	if !same.OIDCClientIsBot() || other.OIDCClientIsBot() || none.OIDCClientIsBot() || noBot.OIDCClientIsBot() {
		t.Fatalf("OIDCClientIsBot: совпал — %v, иной — %v, нет Client ID — %v, нет токена — %v; ждали true, false, "+
			"false, false", same.OIDCClientIsBot(), other.OIDCClientIsBot(), none.OIDCClientIsBot(),
			noBot.OIDCClientIsBot())
	}
	// Пара клиента задана — только когда есть и Client ID, и Client Secret.
	if (Config{OIDCClientID: "a"}).OIDCReady() || (Config{OIDCClientSecret: "s"}).OIDCReady() ||
		!(Config{OIDCClientID: "a", OIDCClientSecret: "s"}).OIDCReady() {
		t.Fatal("OIDCReady: ждали true только при обоих значениях пары")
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
	// Секрет клиента входа на сайте (шаг 6) — того же типа: вымышленное значение.
	const clientSecret = "oidc-client-secret-xyz"
	pairs := base()
	pairs["CORD_ONLINE_TELEGRAM_BOT_TOKEN"] = token
	pairs["INTERNAL_SECRET"] = internal
	pairs["DATABASE_PASSWORD"] = password
	pairs["TELEGRAM_OIDC_CLIENT_ID"] = "cord-client"
	pairs["TELEGRAM_OIDC_CLIENT_SECRET"] = clientSecret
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
		for _, secret := range []string{token, internal, password, clientSecret} {
			if strings.Contains(printed, secret) {
				t.Errorf("%s: секрет напечатан: %s", place, printed)
			}
		}
		if !strings.Contains(printed, "[скрыто]") {
			t.Errorf("%s: нет отметки [скрыто]: %s", place, printed)
		}
	}
	// Настоящее значение — только явным Reveal: заголовок ядра, адрес Bot API, строка подключения.
	if cfg.Token.Reveal() != token || cfg.InternalSecret.Reveal() != internal || cfg.DB.Password.Reveal() != password ||
		cfg.OIDCClientSecret.Reveal() != clientSecret {
		t.Fatal("Reveal не отдаёт настоящее значение")
	}
	if !strings.Contains(cfg.DB.ConnString("telegram"), password) {
		t.Fatal("в строке подключения нет настоящего пароля")
	}
}
