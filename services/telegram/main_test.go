package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"

	httpapi "github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/api"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/emoji"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/profile"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// noApp — сервер службы без Mini App: тесты /health и /metrics.
var noApp = http.NotFoundHandler()

func get(t *testing.T, h http.Handler, path string) (int, string) {
	t.Helper()
	recorder := httptest.NewRecorder()
	h.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
	return recorder.Code, recorder.Body.String()
}

func TestHealthIsUpWhenNothingIsDown(t *testing.T) {
	code, body := get(t, handler(prometheus.NewRegistry(), func() string { return "" }, noApp), "/health")
	if code != http.StatusOK || strings.TrimSpace(body) != `{"status":"UP"}` {
		t.Fatalf("/health = %d %s, ждали 200 {\"status\":\"UP\"}", code, body)
	}
}

func TestHealthIsDownWithReason(t *testing.T) {
	code, body := get(t, handler(prometheus.NewRegistry(), func() string { return "база" }, noApp), "/health")
	if code != http.StatusServiceUnavailable || strings.TrimSpace(body) != `{"status":"DOWN","reason":"база"}` {
		t.Fatalf("/health = %d %s, ждали 503 {\"status\":\"DOWN\",\"reason\":\"база\"}", code, body)
	}
}

func TestMetricsServeTheRegistry(t *testing.T) {
	registry := newRegistry()
	code, body := get(t, handler(registry, func() string { return "" }, noApp), "/metrics")
	if code != http.StatusOK || !strings.Contains(body, "go_goroutines") {
		t.Fatalf("/metrics = %d, в ответе нет go_goroutines", code)
	}
}

func TestStartLogNamesTestersCountAndPublic(t *testing.T) {
	// По строке запуска видно, кому бот открыт: сколько проверяющих и включён ли TELEGRAM_PUBLIC, — но не их id и не
	// токен.
	var journal bytes.Buffer
	cfg := config.Config{Token: config.Secret("123:SECRET-token"), Testers: map[int64]bool{700100200: true,
		700100300: true}, Public: true}
	announce(slog.New(slog.NewJSONHandler(&journal, nil)), cfg, "127.0.0.1:18400")
	var line map[string]any
	if err := json.Unmarshal(journal.Bytes(), &line); err != nil {
		t.Fatalf("строка запуска не JSON: %v\n%s", err, journal.String())
	}
	if line["msg"] != "служба запущена" || line["listen"] != "127.0.0.1:18400" || line["bot"] != true ||
		line["testers"] != float64(2) || line["public"] != true {
		t.Fatalf("строка запуска %s, ждали listen, bot=true, testers=2, public=true", journal.String())
	}
	for _, hidden := range []string{"700100200", "700100300", "SECRET-token"} {
		if strings.Contains(journal.String(), hidden) {
			t.Fatalf("в строке запуска %q: %s", hidden, journal.String())
		}
	}

	journal.Reset()
	announce(slog.New(slog.NewJSONHandler(&journal, nil)), config.Config{}, "127.0.0.1:18400")
	if err := json.Unmarshal(journal.Bytes(), &line); err != nil {
		t.Fatal(err)
	}
	if line["bot"] != false || line["testers"] != float64(0) || line["public"] != false {
		t.Fatalf("без токена и проверяющих: %s, ждали bot=false, testers=0, public=false", journal.String())
	}
}

func TestStartLogNamesWebLoginWithoutValues(t *testing.T) {
	// Шаг 6: по строке запуска видно, на какой ступени вход на сайте (`web_login`), дошла ли до службы пара клиента
	// (`oidc`) и совпал ли Client ID с номером бота (`oidc_client_is_bot`; preflight, Ruling 17) — так пару проверяют,
	// не открывая `.local/telegram-online.env`. Самих значений в журнале нет. Значения здесь вымышленные.
	start := func(cfg config.Config) (map[string]any, string) {
		t.Helper()
		var journal bytes.Buffer
		announce(slog.New(slog.NewJSONHandler(&journal, nil)), cfg, "127.0.0.1:18400")
		var line map[string]any
		if err := json.Unmarshal(journal.Bytes(), &line); err != nil {
			t.Fatalf("строка запуска не JSON: %v\n%s", err, journal.String())
		}
		return line, journal.String()
	}

	line, text := start(config.Config{Token: "700100900:SECRET-token", OIDCClientID: "700100900",
		OIDCClientSecret: "client-SECRET-xyz", OIDCIssuer: "https://oauth.telegram.org",
		WebOrigin: "https://cord.online", WebLogin: config.WebLoginTesters, DeviceLogin: config.WebLoginTesters})
	// Шаг 6.1: ступень входа в приложениях по коду — своим словом.
	if line["web_login"] != "testers" || line["device_login"] != "testers" || line["oidc"] != true ||
		line["oidc_client_is_bot"] != true {
		t.Fatalf("строка запуска %s, ждали web_login=testers, oidc=true, oidc_client_is_bot=true", text)
	}
	for _, hidden := range []string{"700100900", "SECRET-token", "client-SECRET-xyz"} {
		if strings.Contains(text, hidden) {
			t.Fatalf("в строке запуска %q: %s", hidden, text)
		}
	}

	line, text = start(config.Config{Token: "700100900:SECRET-token", OIDCClientID: "cord-client-id",
		OIDCClientSecret: "client-SECRET-xyz", WebLogin: config.WebLoginOn})
	if line["web_login"] != "on" || line["oidc"] != true || line["oidc_client_is_bot"] != false {
		t.Fatalf("строка запуска %s, ждали web_login=on, oidc=true, oidc_client_is_bot=false", text)
	}
	if strings.Contains(text, "cord-client-id") || strings.Contains(text, "client-SECRET-xyz") {
		t.Fatalf("в строке запуска пара клиента: %s", text)
	}

	// Без пары клиента и без слова о входе: вход выключен, а не «пусто».
	line, text = start(config.Config{OIDCClientID: "cord-client-id"})
	if line["web_login"] != "off" || line["device_login"] != "off" || line["oidc"] != false || line["oidc_client_is_bot"] != false {
		t.Fatalf("строка запуска %s, ждали web_login=off, oidc=false, oidc_client_is_bot=false", text)
	}
}

func TestHealthcheckFollowsTheAnswer(t *testing.T) {
	for status, want := range map[int]int{http.StatusOK: 0, http.StatusServiceUnavailable: 1} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				http.NotFound(w, r)
				return
			}
			w.WriteHeader(status)
		}))
		if got := healthcheck(server.Listener.Addr().String()); got != want {
			t.Errorf("служба ответила %d: healthcheck = %d, ждали %d", status, got, want)
		}
		server.Close()
	}
	// Служба не слушает — тоже нездорова, а не зависание.
	closed, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := closed.Addr().String()
	closed.Close()
	if got := healthcheck(address); got != 1 {
		t.Errorf("служба не слушает: healthcheck = %d, ждали 1", got)
	}
}

func TestHealthcheckAsksThroughLoopback(t *testing.T) {
	for listen, want := range map[string]string{
		"127.0.0.1:18400": "127.0.0.1:18400",
		"0.0.0.0:18400":   "127.0.0.1:18400",
		":18400":          "127.0.0.1:18400",
		"[::]:18400":      "127.0.0.1:18400",
		"10.0.0.5:18400":  "10.0.0.5:18400",
	} {
		if got := loopback(listen); got != want {
			t.Errorf("loopback(%q) = %q, ждали %q", listen, got, want)
		}
	}
}

func TestServeStopsOnCancel(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, listener, handler(prometheus.NewRegistry(), func() string { return "" }, noApp))
	}()

	response, err := http.Get("http://" + listener.Addr().String() + "/health")
	if err != nil {
		t.Fatalf("служба не отвечает: %v", err)
	}
	io.Copy(io.Discard, response.Body)
	response.Body.Close()

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve после остановки: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("serve не остановился по отмене")
	}
}

func TestServerTimeouts(t *testing.T) {
	// Аудит SEC-004: тело без срока чтения держало бы соединение и память без конца (128 МиБ на службу); срок тела —
	// здесь, а не у шлюза (Ruling 10). Сроки — заголовки 5 с, весь запрос 10 с, ответ 45 с (создание встречи — до 30 с
	// работы с ядром), простой 3 минуты — дольше, чем шлюз держит соединение к службе без дела (2 минуты), иначе POST
	// изредка уходил бы в соединение, которое служба как раз закрыла; заголовки — не больше 32 КиБ.
	h := handler(prometheus.NewRegistry(), func() string { return "" }, noApp)
	server := newServer(h)
	if server.Handler == nil {
		t.Fatal("у сервера нет обработчика")
	}
	for name, c := range map[string]struct{ got, want time.Duration }{
		"ReadHeaderTimeout": {server.ReadHeaderTimeout, 5 * time.Second},
		"ReadTimeout":       {server.ReadTimeout, 10 * time.Second},
		"WriteTimeout":      {server.WriteTimeout, 45 * time.Second},
		"IdleTimeout":       {server.IdleTimeout, 3 * time.Minute},
	} {
		if c.got != c.want {
			t.Errorf("%s = %s, ждали %s", name, c.got, c.want)
		}
	}
	if server.MaxHeaderBytes != 32<<10 {
		t.Errorf("MaxHeaderBytes = %d, ждали %d", server.MaxHeaderBytes, 32<<10)
	}
}

// closedAddress — адрес, где никто не слушает.
func closedAddress(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	listener.Close()
	return address
}

func TestHealthWhenDatabaseDown(t *testing.T) {
	// Служба ещё не подключилась к базе — не готова.
	db := &database{}
	h := handler(prometheus.NewRegistry(), db.down, noApp)
	if code, body := get(t, h, "/health"); code != http.StatusServiceUnavailable ||
		strings.TrimSpace(body) != `{"status":"DOWN","reason":"база"}` {
		t.Fatalf("до подключения /health = %d %s, ждали 503 «база»", code, body)
	}

	// Подключилась, а база пропала: Open на закрытый порт не падает, Ready — ошибка, /health — 503 «база».
	s, err := store.Open(t.Context(), "postgres://cord:cord@"+closedAddress(t)+"/streaming")
	if err != nil {
		t.Fatalf("Open на закрытый порт: %v — служба должна жить и без базы", err)
	}
	defer s.Close()
	if err := s.Ready(t.Context()); err == nil {
		t.Fatal("Ready на закрытый порт — без ошибки")
	}
	db.ready.Store(s)
	if code, body := get(t, h, "/health"); code != http.StatusServiceUnavailable ||
		strings.TrimSpace(body) != `{"status":"DOWN","reason":"база"}` {
		t.Fatalf("база не отвечает: /health = %d %s, ждали 503 «база»", code, body)
	}
}

func TestConnectGivesUpOnlyOnStop(t *testing.T) {
	// Базы нет: connect повторяет и не падает, пока службу не остановят; тогда выходит без подключения.
	db := &database{}
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	done := make(chan struct{})
	go func() {
		db.connect(ctx, "postgres://cord:cord@"+closedAddress(t)+"/streaming", 20*time.Millisecond, time.Second)
		close(done)
	}()
	select {
	case <-done:
		if ctx.Err() == nil {
			t.Fatal("connect вышел, хотя службу не останавливали и база не появилась")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("connect не вышел после остановки службы")
	}
	if db.ready.Load() != nil {
		t.Fatal("без базы connect оставил подключение")
	}
	if reason := db.down(); reason != "база" {
		t.Fatalf("без базы down() = %q, ждали «база»", reason)
	}
}

// logs — журнал slog по умолчанию на время теста: connect пишет в него.
func logs(t *testing.T) *lockedBuffer {
	t.Helper()
	buffer := &lockedBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(buffer, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return buffer
}

// lockedBuffer — буфер, который пишут и читают из разных горутин.
type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

func TestConnectRetriesUnparsedAddress(t *testing.T) {
	// Адрес не разобран (сюда служба попасть не должна — config.Load его проверил): connect не уходит молча, оставив
	// вечный 503, а повторяет и пишет об этом в журнал, пока службу не остановят.
	journal := logs(t)
	db := &database{}
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	done := make(chan struct{})
	go func() {
		db.connect(ctx, "postgres://cord:cord@127.0.0.1:не-порт/streaming", 20*time.Millisecond, time.Second)
		close(done)
	}()
	select {
	case <-done:
		if ctx.Err() == nil {
			t.Fatal("connect вышел по неразобранному адресу, хотя службу не останавливали")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("connect не вышел после остановки службы")
	}
	if attempts := strings.Count(journal.String(), "адрес не разобран"); attempts < 2 {
		t.Fatalf("неразобранный адрес в журнале %d раз, ждали повторов:\n%s", attempts, journal)
	}
	if db.ready.Load() != nil {
		t.Fatal("с неразобранным адресом connect оставил подключение")
	}
}

func TestConnectBoundsEachAttempt(t *testing.T) {
	// База принимает соединение и молчит. Своё ожидание у pgx — connect_timeout (в адресе — минута), и без срока на
	// попытку connect висел бы на первой проверке всю минуту; со сроком — бросает её и пробует снова.
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	accepted := make(chan net.Conn, 16)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			conn, err := silent.Accept()
			if err != nil {
				return
			}
			select {
			case accepted <- conn:
			default:
				conn.Close()
			}
		}
	}()
	defer func() {
		silent.Close()
		<-stopped
		close(accepted)
		for conn := range accepted {
			conn.Close()
		}
	}()

	db := &database{}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() {
		db.connect(ctx, "postgres://cord:cord@"+silent.Addr().String()+"/streaming?connect_timeout=60",
			10*time.Millisecond, 200*time.Millisecond)
		close(done)
	}()
	deadline := time.After(3 * time.Second)
	held := []net.Conn{}
	for len(held) < 2 {
		select {
		case conn := <-accepted:
			held = append(held, conn)
		case <-deadline:
			t.Fatalf("за 3 с к молчащей базе %d попыток, ждали вторую после срока попытки 200 мс", len(held))
		}
	}
	for _, conn := range held {
		conn.Close()
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("connect не вышел после остановки службы")
	}
	if db.ready.Load() != nil {
		t.Fatal("молчащая база признана готовой")
	}
}

func TestServiceWaitsForTheDatabase(t *testing.T) {
	// База появляется, когда служба уже работает: /health сначала 503 «база», потом — 200, схема размечена.
	address, create := storetest.Missing(t)
	db := &database{}
	defer db.close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() {
		db.connect(ctx, address, 50*time.Millisecond, time.Second)
		close(done)
	}()
	h := handler(prometheus.NewRegistry(), db.down, noApp)

	time.Sleep(200 * time.Millisecond)
	if code, body := get(t, h, "/health"); code != http.StatusServiceUnavailable || !strings.Contains(body, "база") {
		t.Fatalf("базы ещё нет: /health = %d %s, ждали 503 «база»", code, body)
	}
	create()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("база появилась, а connect так и не подключился")
	}
	if code, body := get(t, h, "/health"); code != http.StatusOK {
		t.Fatalf("база есть: /health = %d %s, ждали 200", code, body)
	}
	if _, err := db.ready.Load().Offset(t.Context()); err != nil {
		t.Fatalf("после подключения схема не размечена: %v", err)
	}
}

func TestConnectFillsIdentityHashes(t *testing.T) {
	// Человека с личностью, но без хэша (его завела служба до шага 5, пока шла выкатка) служба дозаполняет при
	// подключении к базе — до того, как признаёт базу готовой.
	address := storetest.Database(t)
	s, err := store.Open(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	identity, err := s.EnsureIdentity(t.Context(), store.Person{UserID: 8000000002, FirstName: "Анна"},
		store.Issue{UserKey: make([]byte, 32), At: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(t.Context(), "UPDATE telegram.people SET identity_hash = NULL"); err != nil {
		t.Fatal(err)
	}

	db := &database{}
	defer db.close()
	db.connect(t.Context(), address, 50*time.Millisecond, time.Second)
	if db.ready.Load() == nil {
		t.Fatal("база не признана готовой")
	}
	var hash string
	if err := conn.QueryRow(t.Context(), "SELECT coalesce(identity_hash, '') FROM telegram.people").
		Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if want := store.IdentityHash(identity); hash != want {
		t.Fatalf("хэш личности после подключения %q, ждали %q", hash, want)
	}
}

// telegramConfig — настройки службы на тестовую базу, фальшивый Bot API и фальшивое ядро с пустой очередью
// обращений: с токеном служба пересылает обращения, и настоящее ядро этой машины тесты не трогают.
func telegramConfig(t *testing.T, token, apiURL string) config.Config {
	t.Helper()
	address, err := url.Parse(storetest.Database(t))
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(address.Port())
	if err != nil {
		t.Fatal(err)
	}
	password, _ := address.User.Password()
	core, _ := coreAPI(t, nil)
	return config.Config{
		Token:          config.Secret(token),
		APIURL:         apiURL,
		CoreURL:        core.URL,
		InternalSecret: config.Secret("a-test-internal-secret-of-32-chars"),
		DB: config.DBConfig{Host: address.Hostname(), Port: port, Name: strings.TrimPrefix(address.Path, "/"),
			User: address.User.Username(), Password: config.Secret(password)},
	}
}

// coreAPI — фальшивое ядро: запоминает запросы («МЕТОД путь») и отвечает routes, а без него (или если routes
// ответил false) — пустой очередью обращений на `GET /internal/support/outbox` и 404 на прочее.
func coreAPI(t *testing.T, routes func(w http.ResponseWriter, r *http.Request) bool) (*httptest.Server,
	func() []string) {
	t.Helper()
	var mu sync.Mutex
	var called []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		called = append(called, r.Method+" "+r.URL.Path)
		mu.Unlock()
		if routes != nil && routes(w, r) {
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/internal/support/outbox" {
			_, _ = io.WriteString(w, "[]")
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)
	return server, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), called...)
	}
}

// answer — ответ фальшивого Bot API: код HTTP и тело.
type answer struct {
	status int
	body   string
}

// me — ответ getMe: имя бота служба берёт при запуске — для набора эмодзи и ссылок дверей.
const me = `{"ok":true,"result":{"id":8000000001,"is_bot":true,"first_name":"Cord","username":"cord_online_bot",` +
	`"can_join_groups":true,"can_read_all_group_messages":false,"supports_inline_queries":false}}`

// fullSet — ответ getStickerSet: готовый набор Cord из восьми эмодзи.
func fullSet() string {
	stickers := make([]string, len(emoji.Names))
	for i := range stickers {
		stickers[i] = fmt.Sprintf(`{"file_id":"f%d","file_unique_id":"u%d","type":"custom_emoji","width":100,`+
			`"height":100,"is_animated":false,"is_video":false,"custom_emoji_id":"53683241706712020%02d"}`, i, i, i+1)
	}
	return `{"ok":true,"result":{"name":"cord_by_cord_online_bot","title":"Cord","sticker_type":"custom_emoji",` +
		`"stickers":[` + strings.Join(stickers, ",") + `]}}`
}

// botAPI — фальшивый Bot API: webhook нет, getUpdates — пустой список, getMe — me; прочие методы (оформление, набор
// эмодзи) — по очереди ответы из answers (и getMe тоже), а когда их нет — `true`; called — какие методы звали.
func botAPI(t *testing.T, onPoll func(), answers map[string][]answer) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var called []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method := path.Base(r.URL.Path)
		mu.Lock()
		called = append(called, method)
		next := answer{http.StatusOK, `{"ok":true,"result":true}`}
		if method == "getMe" {
			next.body = me
		}
		if queue := answers[method]; len(queue) > 0 {
			next, answers[method] = queue[0], queue[1:]
		}
		mu.Unlock()
		switch method {
		case "getWebhookInfo":
			_, _ = io.WriteString(w, `{"ok":true,"result":{"url":""}}`)
		case "getUpdates":
			onPoll()
			_, _ = io.WriteString(w, `{"ok":true,"result":[]}`)
		default:
			w.WriteHeader(next.status)
			_, _ = io.WriteString(w, next.body)
		}
	}))
	t.Cleanup(server.Close)
	return server, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), called...)
	}
}

func TestPollsWhenTokenIsSet(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	// Опрос дошёл до getUpdates — службу останавливают.
	server, called := botAPI(t, cancel, nil)
	db := &database{}
	defer db.close()
	registry := prometheus.NewRegistry()
	// Настройки — до горутины: без тестовой базы telegramConfig пропускает тест (t.Skip), а из чужой горутины
	// пропуск только её и завершил бы — done не закрылся бы, и тест упал бы через 20 с вместо пропуска.
	cfg := telegramConfig(t, "123:SECRET-token", server.URL)
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, registry, miniApp(cfg))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("опрос не остановился вместе со службой")
	}
	// Оформление идёт рядом, своей горутиной: порядок — только у вызовов опроса.
	if got, _ := split(called()); len(got) < 2 || got[0] != "getWebhookInfo" || got[1] != "getUpdates" {
		t.Fatalf("опрос звал %v, ждали getWebhookInfo, затем getUpdates", got)
	}
	families, err := registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, family := range families {
		found = found || family.GetName() == "cord_telegram_polling"
	}
	if !found {
		t.Fatal("в /metrics нет cord_telegram_polling")
	}
}

func TestNoPollingWithoutToken(t *testing.T) {
	server, called := botAPI(t, func() {}, nil)
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	cfg := telegramConfig(t, "", server.URL)
	core, asked := coreAPI(t, nil)
	cfg.CoreURL = core.URL
	app := miniApp(cfg)
	go func() {
		poll(t.Context(), cfg, db, prometheus.NewRegistry(), app)
		close(done)
	}()
	// Без токена — только база: после подключения poll выходит сам, без остановки службы.
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("без токена poll не вышел после подключения к базе")
	}
	if db.ready.Load() == nil {
		t.Fatal("без токена база не подключена")
	}
	if got := called(); len(got) != 0 {
		t.Fatalf("без токена Bot API звали %v", got)
	}
	// Без токена и пересылки обращений нет: нести их не с чем.
	if got := asked(); len(got) != 0 {
		t.Fatalf("без токена ядро спрашивали %v", got)
	}
	// И Mini App нет: initData проверить нечем — TG_OFF, хотя база подключена.
	if code, answer := enterMiniApp(t, app, cfg); code != http.StatusServiceUnavailable || answer != "TG_OFF" {
		t.Fatalf("без токена Mini App ответил %d %s, ждали 503 TG_OFF", code, answer)
	}
}

func TestPollHandsUpdatesToTheRouter(t *testing.T) {
	// Обработчик опроса — роутер, а не заглушка: на `/start` в личке от не проверяющего (TELEGRAM_TESTERS пуст)
	// бот отвечает «скоро».
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var mu sync.Mutex
	var sent []string
	polls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch path.Base(r.URL.Path) {
		case "getMe":
			_, _ = io.WriteString(w, me)
		case "getWebhookInfo":
			_, _ = io.WriteString(w, `{"ok":true,"result":{"url":""}}`)
		case "getUpdates":
			mu.Lock()
			polls++
			first := polls == 1
			mu.Unlock()
			if first {
				_, _ = io.WriteString(w, `{"ok":true,"result":[{"update_id":500,"message":{"message_id":1,`+
					`"chat":{"id":2002,"type":"private"},"from":{"id":2002,"is_bot":false,"first_name":"Незнакомец",`+
					`"language_code":"ru"},"text":"/start"}}]}`)
				return
			}
			// Второй круг: обновление первого уже обработано — службу останавливают.
			cancel()
			_, _ = io.WriteString(w, `{"ok":true,"result":[]}`)
		case "sendMessage":
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			sent = append(sent, string(body))
			mu.Unlock()
			_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
		default: // оформление бота
			_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
		}
	}))
	t.Cleanup(server.Close)
	cfg := telegramConfig(t, "123:SECRET-token", server.URL)
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, prometheus.NewRegistry(), miniApp(cfg))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("опрос не остановился вместе со службой")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], `"text":"Cord в Telegram скоро — загляните чуть позже."`) {
		t.Fatalf("на /start ушло %q, ждали один sendMessage «скоро»", sent)
	}
}

func TestPollRelaysSupportAndAnswersItsButtons(t *testing.T) {
	// С токеном служба и несёт обращения из очереди ядра владельцу, и отдаёт нажатия их кнопок обработчику
	// поддержки: статус меняет ядро, кнопки перерисовываются, нажатие получает ответ.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	const ticket = "0b6c2f4e-1a2b-4c3d-8e9f-001122334455"
	var mu sync.Mutex
	var calls []string
	queued := true
	core, asked := coreAPI(t, func(w http.ResponseWriter, r *http.Request) bool {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method + " " + r.URL.Path {
		case "GET /internal/support/outbox":
			if queued {
				_, _ = io.WriteString(w, `[{"id":"`+ticket+`","chat":"-100123","text":"Обращение"}]`)
			} else {
				_, _ = io.WriteString(w, "[]")
			}
		case "POST /internal/support/" + ticket + "/sent":
			queued = false
			w.WriteHeader(http.StatusNoContent)
		case "PUT /internal/support/" + ticket + "/status":
			_, _ = io.WriteString(w, `{"id":"`+ticket+`","number":"0B6C2F4E","status":"DONE"}`)
		default:
			return false
		}
		return true
	})
	polls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method := path.Base(r.URL.Path)
		mu.Lock()
		switch method {
		case "getUpdates":
			polls++
		case "sendMessage", "editMessageReplyMarkup", "answerCallbackQuery":
			calls = append(calls, method)
		}
		first := polls == 1
		// Обращение донесено, нажатие отвечено — службу останавливают.
		finished := slices.Contains(calls, "sendMessage") && slices.Contains(calls, "answerCallbackQuery")
		mu.Unlock()
		switch {
		case method == "getMe":
			_, _ = io.WriteString(w, me)
		case method == "getWebhookInfo":
			_, _ = io.WriteString(w, `{"ok":true,"result":{"url":""}}`)
		case method == "getUpdates" && first:
			_, _ = io.WriteString(w, `{"ok":true,"result":[{"update_id":600,"callback_query":{"id":"q1",`+
				`"from":{"id":7,"is_bot":false,"first_name":"Владелец"},"data":"support:`+ticket+`:done",`+
				`"message":{"message_id":55,"chat":{"id":-100123,"type":"private"}}}}]}`)
		case method == "getUpdates":
			if finished {
				cancel()
			}
			time.Sleep(10 * time.Millisecond)
			_, _ = io.WriteString(w, `{"ok":true,"result":[]}`)
		default:
			_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
		}
	}))
	t.Cleanup(server.Close)
	cfg := telegramConfig(t, "123:SECRET-token", server.URL)
	cfg.CoreURL = core.URL
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, prometheus.NewRegistry(), miniApp(cfg))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		mu.Lock()
		defer mu.Unlock()
		t.Fatalf("служба не донесла обращение или не ответила на нажатие: Bot API — %v, ядро — %v", calls, asked())
	}
	got := asked()
	for _, want := range []string{"GET /internal/support/outbox", "POST /internal/support/" + ticket + "/sent",
		"PUT /internal/support/" + ticket + "/status"} {
		if !slices.Contains(got, want) {
			t.Fatalf("ядро спрашивали %v, ждали и %s", got, want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Contains(calls, "editMessageReplyMarkup") {
		t.Fatalf("Bot API звали %v, ждали и перерисовку кнопок", calls)
	}
}

// split делит вызовы Bot API на вызовы опроса (getWebhookInfo, getUpdates) и прочие — оформления бота. getMe (имя
// бота при запуске) — ни то ни другое.
func split(calls []string) (polling, other []string) {
	for _, method := range calls {
		switch method {
		case "getMe":
		case "getWebhookInfo", "getUpdates":
			polling = append(polling, method)
		default:
			other = append(other, method)
		}
	}
	return polling, other
}

// tooManyRequests — отказ Telegram на смену имени после нескольких подряд: ждать час.
var tooManyRequests = answer{http.StatusTooManyRequests, `{"ok":false,"error_code":429,` +
	`"description":"Too Many Requests: retry after 3600","parameters":{"retry_after":3600}}`}

func TestProfileRefusalDoesNotBlockPolling(t *testing.T) {
	// Telegram отказал в смене имени на час (429): опрос всё равно идёт, остальное оформление в этот круг не шлётся,
	// отметки имени нет, и сразу оформление не повторяется — не раньше чем через час.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	// called нужен обработчику getUpdates раньше, чем botAPI его вернёт.
	var server *httptest.Server
	var called func() []string
	var after atomic.Int32
	server, called = botAPI(t, func() {
		// Два круга getUpdates после отказа в оформлении — опрос жив, службу останавливают.
		if _, other := split(called()); len(other) > 0 && after.Add(1) == 2 {
			cancel()
		}
	}, map[string][]answer{"setMyName": {tooManyRequests}})
	cfg := telegramConfig(t, "123:SECRET-token", server.URL)
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, prometheus.NewRegistry(), miniApp(cfg))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		polling, other := split(called())
		t.Fatalf("после отказа в оформлении опрос не дошёл до getUpdates или не остановился: опрос — %d вызовов, "+
			"оформление — %v", len(polling), other)
	}
	polling, other := split(called())
	if !slices.Equal(other, []string{"setMyName"}) {
		t.Fatalf("оформление звало %v, ждали один setMyName: круг обрывается на отказе, повтор — не сразу", other)
	}
	if len(polling) < 3 {
		t.Fatalf("опрос звал %v, ждали getWebhookInfo и getUpdates после отказа", polling)
	}
	var stamps map[string]string
	if _, err := db.ready.Load().State(t.Context(), "profile", &stamps); err != nil {
		t.Fatalf("State: %v", err)
	}
	if _, stamped := stamps["setMyName"]; stamped {
		t.Fatal("отказанный setMyName отмечен — при следующем запуске он не повторится")
	}
}

func TestDecorateRetriesAfterRefusal(t *testing.T) {
	// Сбой Telegram без retry_after: оформление повторяется через every, не раньше, и доходит до конца.
	server, called := botAPI(t, func() {}, map[string][]answer{"setMyName": {{http.StatusInternalServerError,
		`{"ok":false,"error_code":500,"description":"Internal Server Error"}`}}})
	s, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	api := botapi.New(server.URL, "123:SECRET-token", server.Client())
	const every = 300 * time.Millisecond
	started := time.Now()
	done := make(chan struct{})
	go func() {
		decorate(t.Context(), api, s, profile.Desired("https://cord.online/tg"), every)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatalf("оформление не дошло до конца после отказа; звали %v", called())
	}
	if elapsed := time.Since(started); elapsed < every {
		t.Fatalf("повтор через %s, ждали не раньше %s", elapsed, every)
	}
	if _, other := split(called()); len(other) != 12 || other[0] != "setMyName" || other[1] != "setMyName" {
		t.Fatalf("оформление звало %v, ждали отказанный setMyName, затем весь круг из 11 запросов", other)
	}
}

func TestRetryWaitHonoursTelegram(t *testing.T) {
	// Повтор оформления — не раньше чем через час, а если Telegram велел ждать дольше (429, retry_after), — через
	// столько.
	for _, c := range []struct {
		name string
		err  error
		want time.Duration
	}{
		{"сбой сети", errors.New("telegram: setMyName — тайм-аут"), time.Hour},
		{"429 на 20 с", &botapi.Error{Method: "setMyName", Code: 429, RetryAfter: 20 * time.Second}, time.Hour},
		{"429 на час", fmt.Errorf("оформление: %w", &botapi.Error{Code: 429, RetryAfter: time.Hour}), time.Hour},
		{"429 на 5 ч", fmt.Errorf("оформление: %w", &botapi.Error{Code: 429, RetryAfter: 5 * time.Hour}), 5 * time.Hour},
	} {
		if got := retryWait(c.err, time.Hour); got != c.want {
			t.Errorf("%s: повтор через %s, ждали %s", c.name, got, c.want)
		}
	}
}

func TestBotNameRetriesUntilTelegramAnswers(t *testing.T) {
	// Имя и номер бота — из getMe при запуске. Сбой Telegram и ответ без имени службу не роняют: повтор через паузу, с
	// каждым отказом подряд — вдвое; бот — когда Telegram его назвал. Токена в журнале нет.
	journal := logs(t)
	server, called := botAPI(t, func() {}, map[string][]answer{"getMe": {
		{http.StatusInternalServerError, `{"ok":false,"error_code":500,"description":"Internal Server Error"}`},
		{http.StatusOK, `{"ok":true,"result":{"id":8000000001,"is_bot":true,"first_name":"Cord"}}`},
		// Без номера бот не спросит свои права в беседе (getChatMember) — тоже повтор.
		{http.StatusOK, `{"ok":true,"result":{"is_bot":true,"first_name":"Cord","username":"cord_online_bot"}}`},
	}})
	api := botapi.New(server.URL, "123:SECRET-token", server.Client())
	const first = 50 * time.Millisecond
	started := time.Now()
	me, ok := whoami(t.Context(), api, first, time.Second)
	if !ok || me.Username != "cord_online_bot" || me.ID != 8000000001 {
		t.Fatalf("whoami = %+v, %v; ждали cord_online_bot с номером 8000000001", me, ok)
	}
	if elapsed := time.Since(started); elapsed < first+2*first+4*first {
		t.Fatalf("три повтора за %s, ждали паузы %s, %s и %s", elapsed, first, 2*first, 4*first)
	}
	if got := called(); !slices.Equal(got, []string{"getMe", "getMe", "getMe", "getMe"}) {
		t.Fatalf("звали %v, ждали четыре getMe: отказ, ответ без имени, без номера, бот", got)
	}
	if attempts := strings.Count(journal.String(), "имя бота не получено"); attempts != 3 {
		t.Fatalf("отказов в журнале %d, ждали 3:\n%s", attempts, journal)
	}
	if strings.Contains(journal.String(), "SECRET-token") {
		t.Fatalf("токен в журнале:\n%s", journal)
	}
}

func TestBotNameGivesUpOnlyOnStop(t *testing.T) {
	// Токен отозван (401 на каждый getMe): whoami повторяет, пока службу не остановят, и тогда выходит без имени.
	refusals := make([]answer, 1000)
	for i := range refusals {
		refusals[i] = answer{http.StatusUnauthorized, `{"ok":false,"error_code":401,"description":"Unauthorized"}`}
	}
	server, called := botAPI(t, func() {}, map[string][]answer{"getMe": refusals})
	api := botapi.New(server.URL, "123:SECRET-token", server.Client())
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	me, ok := whoami(ctx, api, 20*time.Millisecond, 40*time.Millisecond)
	if ok || me != (botapi.User{}) {
		t.Fatalf("whoami при 401 = %+v, %v; ждали выход без бота", me, ok)
	}
	if ctx.Err() == nil {
		t.Fatal("whoami вышел, хотя службу не останавливали")
	}
	if attempts := len(called()); attempts < 3 {
		t.Fatalf("getMe звали %d раз, ждали повторов", attempts)
	}
}

func TestEmojiWithoutOwnerIsSkipped(t *testing.T) {
	// Без TELEGRAM_OWNER_ID набора нет: в журнале «набор эмодзи не настроен», Telegram не спрашивают, горутина выходит
	// сразу — кнопки без иконки.
	journal := logs(t)
	server, called := botAPI(t, func() {}, nil)
	api := botapi.New(server.URL, "123:SECRET-token", server.Client())
	done := make(chan struct{})
	go func() {
		stock(t.Context(), api, nil, 0, "cord_online_bot", time.Hour)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("без владельца набора горутина эмодзи не вышла")
	}
	if got := called(); len(got) != 0 {
		t.Fatalf("без владельца набора Bot API звали %v", got)
	}
	if !strings.Contains(journal.String(), "набор эмодзи не настроен") {
		t.Fatalf("в журнале нет «набор эмодзи не настроен»:\n%s", journal)
	}
}

func TestEmojiRetriesAfterRefusal(t *testing.T) {
	// Сбой Telegram на getStickerSet: набор не создаётся (может, он есть), повтор — через every, не раньше; затем
	// номера готового набора — в базе, в журнале «набор эмодзи готов». Номера владельца в журнале нет.
	server, called := botAPI(t, func() {}, map[string][]answer{"getStickerSet": {
		{http.StatusInternalServerError, `{"ok":false,"error_code":500,"description":"Internal Server Error"}`},
		{http.StatusOK, fullSet()},
	}})
	s, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	journal := logs(t)
	api := botapi.New(server.URL, "123:SECRET-token", server.Client())
	const every = 300 * time.Millisecond
	started := time.Now()
	done := make(chan struct{})
	go func() {
		stock(t.Context(), api, s, 100200300, "cord_online_bot", every)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatalf("набор эмодзи не готов после отказа; звали %v", called())
	}
	if elapsed := time.Since(started); elapsed < every {
		t.Fatalf("повтор через %s, ждали не раньше %s", elapsed, every)
	}
	if got := called(); !slices.Equal(got, []string{"getStickerSet", "getStickerSet"}) {
		t.Fatalf("звали %v, ждали два getStickerSet: отказ, затем готовый набор", got)
	}
	ids, err := emoji.IDs(t.Context(), s)
	if err != nil || len(ids) != len(emoji.Names) || ids["cord"] != "5368324170671202001" {
		t.Fatalf("номера эмодзи в базе %v, %v; ждали восемь, cord — первый в наборе", ids, err)
	}
	if !strings.Contains(journal.String(), "набор эмодзи готов") {
		t.Fatalf("в журнале нет «набор эмодзи готов»:\n%s", journal)
	}
	if strings.Contains(journal.String(), "100200300") {
		t.Fatalf("номер владельца в журнале:\n%s", journal)
	}
}

func TestPollLearnsBotNameAndStocksEmoji(t *testing.T) {
	// С токеном служба при запуске спрашивает имя бота (getMe) — до опроса: оно нужно ссылкам дверей; в журнале —
	// bot_username. С владельцем набора — набор эмодзи `cord_by_<имя>` рядом с опросом.
	journal := logs(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	server, called := botAPI(t, func() {
		if strings.Contains(journal.String(), "набор эмодзи готов") {
			cancel()
		}
		time.Sleep(10 * time.Millisecond)
	}, map[string][]answer{"getStickerSet": {{http.StatusOK, fullSet()}}})
	cfg := telegramConfig(t, "123:SECRET-token", server.URL)
	cfg.OwnerID = 100200300
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, prometheus.NewRegistry(), miniApp(cfg))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatalf("набор эмодзи не готов или опрос не остановился; звали %v\n%s", called(), journal)
	}
	calls := called()
	asked, polled := slices.Index(calls, "getMe"), slices.Index(calls, "getWebhookInfo")
	if asked < 0 || polled < 0 || asked > polled {
		t.Fatalf("звали %v, ждали getMe до опроса", calls)
	}
	if !slices.Contains(calls, "getStickerSet") {
		t.Fatalf("звали %v, ждали и getStickerSet", calls)
	}
	if !strings.Contains(journal.String(), `"bot_username":"cord_online_bot"`) {
		t.Fatalf("в журнале нет bot_username:\n%s", journal)
	}
	ids, err := emoji.IDs(t.Context(), db.ready.Load())
	if err != nil || len(ids) != len(emoji.Names) {
		t.Fatalf("номера эмодзи в базе %v, %v; ждали восемь", ids, err)
	}
}

// enterMiniApp — Mini App открыт дверью беседы минуту назад (initData подписан токеном cfg): код ответа и код отказа.
func enterMiniApp(t *testing.T, h http.Handler, cfg config.Config) (int, string) {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/api/v1/telegram/app/session", strings.NewReader("{}"))
	r.Header.Set("Authorization", "tma "+webapptest.Door(cfg.Token.Reveal(), time.Now().Add(-time.Minute),
		map[string]any{"id": 8000000002, "first_name": "Анна"}, "pAAAAAAAAAAAAAAAAAAAAAA"))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	var refusal struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &refusal)
	return w.Code, refusal.Code
}

func TestMiniAppIsServedNextToHealth(t *testing.T) {
	// API Mini App — на том же сервере службы, что /health и /metrics (шлюз ведёт туда /api/v1/telegram/*). Пока
	// база не подключена, отвечать по существу нечем — TG_OFF; /health и /metrics — как были.
	cfg := config.Config{Token: config.Secret(webapptest.Token), InternalSecret: "a-test-internal-secret-of-32-chars"}
	h := handler(prometheus.NewRegistry(), func() string { return "база" }, miniApp(cfg))
	if code, answer := enterMiniApp(t, h, cfg); code != http.StatusServiceUnavailable || answer != "TG_OFF" {
		t.Fatalf("Mini App до базы: %d %s, ждали 503 TG_OFF", code, answer)
	}
	if code, body := get(t, h, "/health"); code != http.StatusServiceUnavailable || !strings.Contains(body, "база") {
		t.Fatalf("/health = %d %s", code, body)
	}
	if code, _ := get(t, h, "/metrics"); code != http.StatusOK {
		t.Fatalf("/metrics = %d", code)
	}
	// Прочих путей у сервера нет.
	if code, _ := get(t, h, "/api/v1/rooms"); code != http.StatusNotFound {
		t.Fatalf("/api/v1/rooms = %d, ждали 404", code)
	}
}

func TestMiniAppHubFollowsTheGate(t *testing.T) {
	// Хаб Mini App по настройкам открыт тем же, кому открыт бот: до запуска — проверяющим (TELEGRAM_TESTERS), после
	// (TELEGRAM_PUBLIC) — всем. Mini App открыт не дверью: проверяющему — hub: true, и он записан в учёт; прочим до
	// запуска — hub: false без записи.
	const tester, stranger int64 = 8000000002, 8000000005
	for _, c := range []struct {
		name   string
		public bool
		user   int64
		hub    bool
	}{
		{"до запуска, проверяющий", false, tester, true},
		{"до запуска, посторонний", false, stranger, false},
		{"после запуска, посторонний", true, stranger, true},
	} {
		st, err := store.Open(t.Context(), storetest.Database(t))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(st.Close)
		if err := st.Migrate(t.Context()); err != nil {
			t.Fatal(err)
		}
		cfg := config.Config{Token: config.Secret(webapptest.Token), InternalSecret: "a-test-internal-secret-of-32-chars",
			Testers: map[int64]bool{tester: true}, Public: c.public}
		app := miniApp(cfg)
		app.Attach(&httpapi.Backend{Store: st})
		r := httptest.NewRequest(http.MethodPost, "/api/v1/telegram/app/session", nil)
		r.Header.Set("Authorization", "tma "+webapptest.Door(cfg.Token.Reveal(), time.Now().Add(-time.Minute),
			map[string]any{"id": c.user, "first_name": "Анна"}, ""))
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		var answer struct {
			Hub *bool `json:"hub"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &answer); err != nil || w.Code != http.StatusOK || answer.Hub == nil ||
			*answer.Hub != c.hub {
			t.Errorf("%s: %d %s, ждали 200 и hub: %v", c.name, w.Code, w.Body, c.hub)
		}
		if _, _, known, err := st.Identity(t.Context(), c.user); err != nil || known != c.hub {
			t.Errorf("%s: человек в учёте с личностью — %v (%v), ждали %v", c.name, known, err, c.hub)
		}
	}
}

// namedDoors — двери мест бота с именем name (каталогу нужно только имя).
type namedDoors struct{ name string }

func (namedDoors) Refresh(context.Context, string) error { return nil }
func (namedDoors) Retitle(context.Context, string) error { return nil }
func (d namedDoors) BotUsername() string                 { return d.name }
func (namedDoors) SettleFlags(context.Context, string) (bool, error) {
	return false, nil
}
func (namedDoors) Unbind(context.Context, string, string, string) (store.Binding, bool, error) {
	return store.Binding{}, false, nil
}
func (namedDoors) Restore(context.Context, string) error { return nil }
func (namedDoors) Invite(context.Context, string, places.Invitation) error {
	return nil
}
func (namedDoors) NewTopic(context.Context, int64, string) (store.Place, store.Topic, error) {
	return store.Place{}, store.Topic{}, nil
}
func (namedDoors) ChatButton(context.Context, int64, int32, string) (string, error) { return "", nil }

func TestMiniAppBindOffFollowsConfig(t *testing.T) {
	// TELEGRAM_BIND_OFF доходит до API (шаг 4б): каталог говорит панели Cord, что привязки нет, а имя бота остаётся —
	// хабу для «Добавить Cord в беседу».
	for _, off := range []bool{false, true} {
		cfg := config.Config{Token: config.Secret(webapptest.Token), InternalSecret: "a-test-internal-secret-of-32-chars",
			BindOff: off}
		app := miniApp(cfg)
		app.Attach(&httpapi.Backend{Doors: namedDoors{"cord_online_bot"}})
		code, body := get(t, app, "/api/v1/telegram/catalog")
		want := fmt.Sprintf(`{"username":"cord_online_bot","ready":%v,"login":false,"device":false}`, !off)
		if code != http.StatusOK || strings.TrimSpace(body) != want {
			t.Errorf("TELEGRAM_BIND_OFF=%v: каталог %d %s, ждали %s", off, code, body, want)
		}
	}
}

func TestMiniAppWebLoginFollowsConfig(t *testing.T) {
	// Настройки входа на сайте доходят до API (шаг 6): ступень, источник сайта, пара клиента и проверяющие. Адрес
	// возврата собирается из источника сайта, пути API и `web/callback` — ровно тот, что внесён в BotFather. Значения
	// пары — вымышленные; к Telegram тест не ходит: начало входа только строит адрес.
	st, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	base := config.Config{Token: "700100900:AAfake", InternalSecret: "a-test-internal-secret-of-32-chars",
		OIDCClientID: "cord-client-FAKE", OIDCClientSecret: "client-SECRET-fake", OIDCIssuer: config.DefaultOIDCIssuer,
		WebOrigin: "https://cord.online", WebLogin: config.WebLoginOn, Testers: map[int64]bool{8000000002: true}}
	start := func(cfg config.Config) (int, string, string) {
		t.Helper()
		app := miniApp(cfg)
		app.Attach(&httpapi.Backend{Store: st})
		r := httptest.NewRequest(http.MethodPost, "/api/v1/telegram/web/login", strings.NewReader("{}"))
		r.Header.Set("Origin", "https://cord.online")
		r.Header.Set("X-Cord-Web", "1")
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		_, catalog := get(t, app, "/api/v1/telegram/catalog")
		return w.Code, w.Body.String(), catalog
	}

	code, body, catalog := start(base)
	var answer struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal([]byte(body), &answer); err != nil || code != http.StatusOK {
		t.Fatalf("начало входа: %d %s", code, body)
	}
	address, err := url.Parse(answer.URL)
	if err != nil || !strings.HasPrefix(answer.URL, "https://oauth.telegram.org/auth?") {
		t.Fatalf("адрес входа ведёт не к издателю из настроек")
	}
	if got := address.Query().Get("redirect_uri"); got != "https://cord.online/api/v1/telegram/web/callback" {
		t.Fatalf("адрес возврата %q, ждали https://cord.online/api/v1/telegram/web/callback", got)
	}
	if address.Query().Get("client_id") != "cord-client-FAKE" || strings.Contains(answer.URL, "client-SECRET-fake") {
		t.Fatal("в адресе входа не тот Client ID или виден секрет клиента")
	}
	if !strings.Contains(catalog, `"login":true`) {
		t.Fatalf("каталог при включённом входе: %s", catalog)
	}

	// Ступень testers: начать вход можно (кто входит, до возврата неизвестно), а каталог кнопку всем не показывает.
	testers := base
	testers.WebLogin = config.WebLoginTesters
	if code, body, catalog := start(testers); code != http.StatusOK || !strings.Contains(catalog, `"login":false`) {
		t.Fatalf("ступень testers: %d %s, каталог %s", code, body, catalog)
	}
	// Выключено (так и по умолчанию), нет пары клиента или источника сайта — входа нет.
	for name, edit := range map[string]func(*config.Config){
		"ступень off":        func(c *config.Config) { c.WebLogin = config.WebLoginOff },
		"ступень не названа": func(c *config.Config) { c.WebLogin = "" },
		"нет Client ID":      func(c *config.Config) { c.OIDCClientID = "" },
		"нет секрета":        func(c *config.Config) { c.OIDCClientSecret = "" },
	} {
		cfg := base
		edit(&cfg)
		code, body, catalog := start(cfg)
		if code != http.StatusServiceUnavailable || !strings.Contains(body, "TG_OFF") ||
			!strings.Contains(catalog, `"login":false`) {
			t.Errorf("%s: %d %s, каталог %s; ждали 503 TG_OFF и login: false", name, code, body, catalog)
		}
	}
	bare := base
	bare.WebOrigin = ""
	if code, body, catalog := start(bare); code != http.StatusForbidden || !strings.Contains(body, "TG_WEB_ORIGIN") ||
		!strings.Contains(catalog, `"login":false`) {
		t.Errorf("нет источника сайта: %d %s, каталог %s; ждали 403 TG_WEB_ORIGIN и login: false", code, body, catalog)
	}
}

func TestMiniAppGuestsOffFollowsConfig(t *testing.T) {
	// TELEGRAM_GUESTS_OFF доходит до API (шаг 4б, волна 2): двери гостя отвечают TG_OFF до тела; без переключателя
	// запрос доходит до разбора тела (пустое — 400). Адрес Mini App у выдачи пропуска — TestMiniAppGuestLinkFollowsConfig.
	for _, off := range []bool{false, true} {
		cfg := config.Config{Token: config.Secret(webapptest.Token), InternalSecret: "a-test-internal-secret-of-32-chars",
			MiniAppURL: "https://stand.example/tg", GuestsOff: off}
		app := miniApp(cfg)
		app.Attach(&httpapi.Backend{Doors: namedDoors{"cord_online_bot"}})
		r := httptest.NewRequest(http.MethodPost, "/api/v1/telegram/passes/look", strings.NewReader("{}"))
		r.Header.Set("X-Internal-Secret", cfg.InternalSecret.Reveal())
		r.Header.Set("X-Real-IP", "203.0.113.7")
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, r)
		want, code := http.StatusBadRequest, "INVALID_REQUEST"
		if off {
			want, code = http.StatusServiceUnavailable, "TG_OFF"
		}
		if rec.Code != want || !strings.Contains(rec.Body.String(), `"code":"`+code+`"`) {
			t.Errorf("TELEGRAM_GUESTS_OFF=%v: %d %s, ждали %d %s", off, rec.Code, rec.Body.String(), want, code)
		}
	}
}

func TestMiniAppGuestLinkFollowsConfig(t *testing.T) {
	// Ruling 22: адрес Mini App из настроек (TELEGRAM_MINIAPP_URL) доходит до выдачи пропуска (`POST app/passes`) — по
	// нему служба строит ссылку гостя (`<схема>://<узел>/g#…`, TestGuestPage). Без адреса выдача отвечает TG_OFF до тела
	// («адрес страницы гостя не настроен»); с ним запрос с сессией доходит до разбора тела (не JSON — 400). Выпади поле
	// по дороге из настроек в API — каждая выдача отвечала бы 503.
	st, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		address string
		status  int
		code    string
	}{
		{"https://stand.example/tg", http.StatusBadRequest, "INVALID_REQUEST"},
		{"", http.StatusServiceUnavailable, "TG_OFF"},
	} {
		cfg := config.Config{Token: config.Secret(webapptest.Token), InternalSecret: "a-test-internal-secret-of-32-chars",
			MiniAppURL: c.address}
		app := miniApp(cfg)
		app.Attach(&httpapi.Backend{Store: st, Doors: namedDoors{"cord_online_bot"}})
		origin := time.Now().Add(-time.Minute)
		session := webapp.Sign(keys.Derive(cfg.InternalSecret.Reveal(), keys.Session), webapp.Session{UserID: 8000000002,
			PlaceID: "place-of-test", Origin: origin, Exp: origin.Add(webapp.SessionTTL)})
		r := httptest.NewRequest(http.MethodPost, "/api/v1/telegram/app/passes", strings.NewReader("не JSON"))
		r.Header.Set("Authorization", "Session "+session)
		r.Header.Set("X-Internal-Secret", cfg.InternalSecret.Reveal())
		r.Header.Set("X-Real-IP", "203.0.113.7")
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, r)
		if rec.Code != c.status || !strings.Contains(rec.Body.String(), `"code":"`+c.code+`"`) {
			t.Errorf("TELEGRAM_MINIAPP_URL=%q: выдача %d %s, ждали %d %s", c.address, rec.Code, rec.Body.String(),
				c.status, c.code)
		}
	}
}

func TestPollOpensMiniApp(t *testing.T) {
	// Токен есть, база подключилась — Mini App отвечает по существу: проверенная дверь доходит до обработчика (места
	// из двери в учёте нет — TG_PLACE_UNKNOWN), а не TG_OFF.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	server, _ := botAPI(t, cancel, nil)
	cfg := telegramConfig(t, webapptest.Token, server.URL)
	app := miniApp(cfg)
	if code, answer := enterMiniApp(t, app, cfg); code != http.StatusServiceUnavailable || answer != "TG_OFF" {
		t.Fatalf("до опроса Mini App ответил %d %s, ждали 503 TG_OFF", code, answer)
	}
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, prometheus.NewRegistry(), app)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("опрос не остановился вместе со службой")
	}
	if code, answer := enterMiniApp(t, app, cfg); code != http.StatusNotFound || answer != "TG_PLACE_UNKNOWN" {
		t.Fatalf("после подключения базы Mini App ответил %d %s, ждали обработчик (404 TG_PLACE_UNKNOWN)", code,
			answer)
	}
}

func TestPollPrunesReplacedPictures(t *testing.T) {
	// С токеном и базой служба картинок идёт рядом с опросом: заменённые картинки старше store.MediaKeep вычищаются
	// сразу при запуске, действующие остаются. Опрос дошёл до getUpdates, а старая вычищена — службу останавливают.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var st atomic.Pointer[store.Store]
	var old string
	server, _ := botAPI(t, func() {
		if s := st.Load(); s != nil {
			if _, _, found, err := s.MediaByKey(t.Context(), old); err == nil && !found {
				cancel()
			}
		}
		time.Sleep(10 * time.Millisecond)
	}, nil)
	cfg := telegramConfig(t, webapptest.Token, server.URL)
	dsn := cfg.DB.ConnString(store.Schema)
	s, err := store.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	// Картинка человека кладётся только тому, кто есть в учёте.
	if err := s.UpsertPerson(t.Context(), store.Person{UserID: 8000000002, FirstName: "Анна"}); err != nil {
		t.Fatal(err)
	}
	put := func(stamp string) string {
		key, err := s.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: "8000000002", Stamp: stamp,
			ContentType: "image/jpeg", Bytes: []byte{0xFF, 0xD8, 0xFF, 0xE0}})
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	old = put("AgADold")
	live := put("AgADlive")
	conn, err := pgx.Connect(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(t.Context(), "UPDATE media SET replaced_at = now() - interval '8 days' WHERE key = $1",
		old); err != nil {
		t.Fatal(err)
	}
	st.Store(s)
	db := &database{}
	defer db.close()
	done := make(chan struct{})
	go func() {
		poll(ctx, cfg, db, prometheus.NewRegistry(), miniApp(cfg))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("заменённая картинка не вычищена или опрос не остановился")
	}
	if _, _, found, err := s.MediaByKey(t.Context(), old); err != nil || found {
		t.Fatalf("заменённая неделю назад: найдена %v, %v", found, err)
	}
	if _, _, found, err := s.MediaByKey(t.Context(), live); err != nil || !found {
		t.Fatalf("действующая: найдена %v, %v", found, err)
	}
}
