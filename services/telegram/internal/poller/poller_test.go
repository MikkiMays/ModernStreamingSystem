package poller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

// token — в виде настоящего токена бота; секретной части не место в журнале опроса.
const (
	token  = "123:SECRET-token"
	secret = "SECRET-token"
)

// conflict — ответ Telegram второму опросу того же бота (перекрытие при выкатке, второй контейнер).
const conflict = `{"ok":false,"error_code":409,` +
	`"description":"Conflict: terminated by other getUpdates request; make sure that only one bot instance is running"}`

// event — что опрос сделал: спросил webhook, getUpdates (n — offset, −1 — без него), уснул (d — на сколько,
// polling — метрика в этот миг), отдал обновление обработчику (n — update_id).
type event struct {
	kind    string
	n       int64
	d       time.Duration
	polling float64
}

func (e event) String() string {
	switch e.kind {
	case "poll":
		return fmt.Sprintf("getUpdates offset=%d", e.n)
	case "sleep":
		return fmt.Sprintf("sleep %s (polling=%v)", e.d, e.polling)
	case "handle":
		return fmt.Sprintf("handle %d (polling=%v)", e.n, e.polling)
	default:
		return e.kind
	}
}

// reply — ответ фальшивого Bot API: код и тело; drop — оборвать соединение без ответа (сбой сети).
type reply struct {
	status int
	body   string
	drop   bool
}

// ok — успешный ответ getUpdates с этими обновлениями.
func ok(updates ...string) reply {
	return reply{status: http.StatusOK, body: `{"ok":true,"result":[` + strings.Join(updates, ",") + `]}`}
}

// message — обновление с сообщением в личке.
func message(id int64, text string) string {
	return fmt.Sprintf(`{"update_id":%d,"message":{"message_id":%d,"chat":{"id":42,"type":"private"},`+
		`"from":{"id":42,"is_bot":false,"first_name":"Ника"},"text":%q}}`, id, id, text)
}

// params — что опрос прислал в getUpdates; указатели — чтобы отличить пропуск поля от нуля.
type params struct {
	Offset         *int64   `json:"offset"`
	Timeout        *int     `json:"timeout"`
	AllowedUpdates []string `json:"allowed_updates"`
}

// harness — фальшивый Bot API, тестовая база и журнал опроса. getWebhookInfo отвечает адресами из hooks по очереди
// (кончились — webhook нет), getUpdates — ответами из answers; когда ответы кончились, опрос останавливается.
type harness struct {
	t       *testing.T
	st      *store.Store
	address string
	api     *botapi.Client
	ctx     context.Context
	stop    context.CancelFunc

	mu      sync.Mutex
	hooks   []string
	answers []reply
	sent    []params
	events  []event
	journal bytes.Buffer
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{t: t, address: storetest.Database(t)}
	st, err := store.Open(t.Context(), h.address)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	h.st = st
	h.ctx, h.stop = context.WithCancel(t.Context())
	t.Cleanup(h.stop)
	server := httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(server.Close)
	h.api = botapi.New(server.URL, token, server.Client())
	return h
}

func (h *harness) serve(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/bot"+token {
		http.NotFound(w, r)
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	switch path.Base(r.URL.Path) {
	case "getWebhookInfo":
		h.events = append(h.events, event{kind: "webhook"})
		url := ""
		if len(h.hooks) > 0 {
			url, h.hooks = h.hooks[0], h.hooks[1:]
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true,
			"result": map[string]any{"url": url, "has_custom_certificate": false, "pending_update_count": 0}})
	case "getUpdates":
		var sent params
		if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
			h.t.Errorf("параметры getUpdates не разобраны: %v", err)
		}
		h.sent = append(h.sent, sent)
		offset := int64(-1)
		if sent.Offset != nil {
			offset = *sent.Offset
		}
		h.events = append(h.events, event{kind: "poll", n: offset})
		if len(h.answers) == 0 {
			// Сценарий кончился: служба останавливается, пока опрос ждёт обновлений.
			h.stop()
			_, _ = io.WriteString(w, `{"ok":true,"result":[]}`)
			return
		}
		answer := h.answers[0]
		h.answers = h.answers[1:]
		if answer.drop {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				conn.Close()
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(answer.status)
		_, _ = io.WriteString(w, answer.body)
	default:
		h.t.Errorf("неожиданный вызов %s", path.Base(r.URL.Path))
		http.NotFound(w, r)
	}
}

func (h *harness) record(e event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.events = append(h.events, e)
}

// Write — журнал опроса; пишет его горутина опроса, читает тест.
func (h *harness) Write(p []byte) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.journal.Write(p)
}

func (h *harness) log() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.journal.String()
}

func (h *harness) recorded() []event {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.events)
}

// poller — опрос с фальшивыми часами: пауза не ждёт, а записывается. Больше 20 пауз — опрос, видимо, крутится
// впустую: тест его останавливает.
func (h *harness) poller(handle Handler) *Poller {
	p := New(h.api, h.st, handle, slog.New(slog.NewJSONHandler(h, nil)))
	sleeps := 0
	p.sleep = func(ctx context.Context, d time.Duration) error {
		h.record(event{kind: "sleep", d: d, polling: testutil.ToFloat64(p.polling)})
		if sleeps++; sleeps > 20 {
			h.stop()
		}
		return ctx.Err()
	}
	return p
}

// handler — обработчик, что записывает каждое обновление и отвечает fail(id).
func (h *harness) handler(p **Poller, fail func(id int64) error) Handler {
	return func(_ context.Context, u botapi.Update) error {
		h.record(event{kind: "handle", n: u.UpdateID, polling: testutil.ToFloat64((*p).polling)})
		return fail(u.UpdateID)
	}
}

// run — Run до остановки; returned — Run вернулся, а не оборвался посреди (runtime.Goexit в обработчике).
func (h *harness) run(p *Poller) (err error, returned bool) {
	h.t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		err = p.Run(h.ctx)
		returned = true
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		h.t.Fatalf("опрос не остановился; события: %v", h.recorded())
	}
	return err, returned
}

// handled — update_id, отданные обработчику, по порядку.
func handled(events []event) []int64 {
	var ids []int64
	for _, e := range events {
		if e.kind == "handle" {
			ids = append(ids, e.n)
		}
	}
	return ids
}

// offsets — offset каждого getUpdates по порядку.
func offsets(events []event) []int64 {
	var list []int64
	for _, e := range events {
		if e.kind == "poll" {
			list = append(list, e.n)
		}
	}
	return list
}

func TestHandlesEachUpdateOnce(t *testing.T) {
	h := newHarness(t)
	h.answers = []reply{ok(message(5, "/start"), message(6, "привет"))}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	err, _ := h.run(p)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Run после остановки = %v, ждали context.Canceled", err)
	}
	events := h.recorded()
	if got := handled(events); !reflect.DeepEqual(got, []int64{5, 6}) {
		t.Fatalf("обработчик получил %v, ждали 5 и 6 по разу; события: %v", got, events)
	}
	// Смещения в базе ещё нет — первый запрос без offset, второй подтверждает 5 и 6.
	if got := offsets(events); !reflect.DeepEqual(got, []int64{-1, 7}) {
		t.Fatalf("offset в getUpdates = %v, ждали без offset, затем 7; события: %v", got, events)
	}
	for i, sent := range h.sent {
		if sent.Timeout == nil || *sent.Timeout != 50 ||
			!reflect.DeepEqual(sent.AllowedUpdates, []string{"message", "my_chat_member", "callback_query"}) {
			t.Errorf("getUpdates №%d: timeout %v, allowed_updates %v — ждали 50 и три вида", i+1, sent.Timeout,
				sent.AllowedUpdates)
		}
	}
	for _, e := range events {
		if e.kind == "handle" && e.polling != 1 {
			t.Errorf("во время обработки cord_telegram_polling = %v, ждали 1", e.polling)
		}
	}
	if offset, err := h.st.Offset(t.Context()); err != nil || offset != 7 {
		t.Fatalf("смещение в базе = %d, %v; ждали 7", offset, err)
	}
	if got := testutil.ToFloat64(p.updates.WithLabelValues("message")); got != 2 {
		t.Errorf("cord_telegram_updates_total{kind=message} = %v, ждали 2", got)
	}
	if got := testutil.ToFloat64(p.polling); got != 0 {
		t.Errorf("после остановки cord_telegram_polling = %v, ждали 0", got)
	}
}

func TestNoSecondRunAfterCrash(t *testing.T) {
	h := newHarness(t)
	h.answers = []reply{ok(message(5, "/start"), message(6, "привет"))}
	// Служба отметила 5, начала его обработку и упала: дальше обработчика ничего не выполнилось.
	var crashed *Poller
	crashed = h.poller(h.handler(&crashed, func(int64) error {
		runtime.Goexit()
		return nil
	}))
	if _, returned := h.run(crashed); returned {
		t.Fatal("опрос пережил «падение» в обработчике — сценарий не тот")
	}
	if got := handled(h.recorded()); !reflect.DeepEqual(got, []int64{5}) {
		t.Fatalf("до падения обработчик получил %v, ждали только 5", got)
	}
	if done, err := h.st.Handled(t.Context(), 5); err != nil || !done {
		t.Fatalf("5 до обработки не отмечен: %v, %v", done, err)
	}

	// Перезапуск: смещение до Telegram не дошло, он отдаёт 5 и 6 снова. 5 уже отмечен — второй раз не обрабатывается.
	h.mu.Lock()
	h.events = nil
	h.answers = []reply{ok(message(5, "/start"), message(6, "привет"))}
	h.mu.Unlock()
	var restarted *Poller
	restarted = h.poller(h.handler(&restarted, func(int64) error { return nil }))
	if err, _ := h.run(restarted); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run после остановки = %v", err)
	}
	events := h.recorded()
	if got := handled(events); !reflect.DeepEqual(got, []int64{6}) {
		t.Fatalf("после перезапуска обработчик получил %v, ждали только 6; события: %v", got, events)
	}
	if got := offsets(events); !reflect.DeepEqual(got, []int64{6, 7}) {
		t.Fatalf("offset после перезапуска = %v, ждали 6 (из базы), затем 7", got)
	}
}

func TestConflictWaitsAndRetries(t *testing.T) {
	h := newHarness(t)
	h.answers = []reply{{status: http.StatusConflict, body: conflict}, ok(message(5, "/start"))}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	err, returned := h.run(p)
	if !returned || !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v: опрос должен пережить 409 и выйти только по остановке", err)
	}
	events := h.recorded()
	kinds := make([]string, len(events))
	for i, e := range events {
		kinds[i] = e.kind
	}
	if want := []string{"webhook", "poll", "sleep", "poll", "handle", "poll"}; !reflect.DeepEqual(kinds, want) {
		t.Fatalf("события %v, ждали %v", events, want)
	}
	if pause := events[2]; pause.d < 5*time.Second || pause.polling != 0 {
		t.Fatalf("после 409: %v — ждали паузу не меньше 5 с и cord_telegram_polling 0", pause)
	}
	// Смещение не потерялось: после паузы — тот же offset, после обработки — следующий.
	if got := offsets(events); !reflect.DeepEqual(got, []int64{-1, -1, 6}) {
		t.Fatalf("offset = %v, ждали дважды без offset, затем 6", got)
	}
	if got := handled(events); !reflect.DeepEqual(got, []int64{5}) {
		t.Fatalf("обработчик получил %v, ждали 5", got)
	}
	if got := testutil.ToFloat64(p.errors.WithLabelValues("conflict")); got != 1 {
		t.Errorf("cord_telegram_poll_errors_total{reason=conflict} = %v, ждали 1", got)
	}
	journal := h.log()
	if !strings.Contains(journal, "409") {
		t.Errorf("в журнале нет отказа 409:\n%s", journal)
	}
	if strings.Contains(journal, secret) {
		t.Fatalf("в журнале токен:\n%s", journal)
	}
}

// ageOffset — смещение 1000, последний раз сдвинутое ago назад.
func (h *harness) ageOffset(ago time.Duration) {
	h.t.Helper()
	if _, err := h.st.MarkHandled(h.t.Context(), 999); err != nil {
		h.t.Fatal(err)
	}
	conn, err := pgx.Connect(h.t.Context(), h.address)
	if err != nil {
		h.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	_, err = conn.Exec(h.t.Context(),
		"UPDATE telegram.bot_state SET updated_at = now() - $1::bigint * interval '1 second' WHERE key = 'offset'",
		int64(ago/time.Second))
	if err != nil {
		h.t.Fatal(err)
	}
}

func TestStaleOffsetIsNotSent(t *testing.T) {
	h := newHarness(t)
	// Неделю обновлений не было: номер следующего Telegram выбрал наугад, и он меньше сохранённого смещения 1000.
	// С offset 1000 обновление 5 было бы «подтверждено» и потеряно — опрос шлёт getUpdates без offset.
	h.ageOffset(7 * 24 * time.Hour)
	h.answers = []reply{ok(message(5, "/start"))}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	if err, _ := h.run(p); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v", err)
	}
	events := h.recorded()
	if h.sent[0].Offset != nil {
		t.Fatalf("первый getUpdates с offset %d — устаревшее смещение не должно уходить", *h.sent[0].Offset)
	}
	if got := handled(events); !reflect.DeepEqual(got, []int64{5}) {
		t.Fatalf("обработчик получил %v, ждали 5; события: %v", got, events)
	}
	if got := offsets(events); !reflect.DeepEqual(got, []int64{-1, 6}) {
		t.Fatalf("offset = %v, ждали без offset, затем 6", got)
	}
}

func TestFreshOffsetIsSent(t *testing.T) {
	h := newHarness(t)
	h.ageOffset(time.Hour)
	h.answers = []reply{ok()}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	if err, _ := h.run(p); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v", err)
	}
	if got := offsets(h.recorded()); !reflect.DeepEqual(got, []int64{1000, 1000}) {
		t.Fatalf("offset = %v, ждали 1000 как есть", got)
	}
}

func TestHandlerErrorDoesNotStopPolling(t *testing.T) {
	const private = "мой адрес — улица Ленина, 5"
	h := newHarness(t)
	h.answers = []reply{ok(message(5, private), message(6, "привет"))}
	var p *Poller
	p = h.poller(h.handler(&p, func(id int64) error {
		if id == 5 {
			return errors.New("sendMessage не прошёл")
		}
		return nil
	}))

	if err, _ := h.run(p); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v", err)
	}
	events := h.recorded()
	if got := handled(events); !reflect.DeepEqual(got, []int64{5, 6}) {
		t.Fatalf("обработчик получил %v, ждали 5 и 6 — ошибка на 5 не останавливает опрос", got)
	}
	if got := offsets(events); !reflect.DeepEqual(got, []int64{-1, 7}) {
		t.Fatalf("offset = %v, ждали без offset, затем 7 — ошибка обработчика не повторяется", got)
	}
	if done, err := h.st.Handled(t.Context(), 5); err != nil || !done {
		t.Fatalf("5 после ошибки обработчика не отмечен: %v, %v", done, err)
	}
	journal := h.log()
	var line map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(journal), "\n") {
		var entry map[string]any
		if json.Unmarshal([]byte(raw), &entry) == nil && entry["update_id"] == float64(5) {
			line = entry
		}
	}
	if line == nil || line["kind"] != "message" ||
		!strings.Contains(fmt.Sprint(line["error"]), "sendMessage не прошёл") {
		t.Fatalf("в журнале нет записи об ошибке с видом и update_id 5:\n%s", journal)
	}
	if strings.Contains(journal, private) {
		t.Fatalf("в журнале текст сообщения:\n%s", journal)
	}
}

func TestHandlerPanicDoesNotStopPolling(t *testing.T) {
	// Обработчик паникует на 5: служба не падает, опрос обрабатывает 6 и идёт дальше. В журнале — вид, update_id и
	// тип паники, но не её значение: в нём бывает текст сообщения.
	const private = "мой адрес — улица Ленина, 5"
	h := newHarness(t)
	h.answers = []reply{ok(message(5, private), message(6, "привет"))}
	var p *Poller
	p = h.poller(h.handler(&p, func(id int64) error {
		if id == 5 {
			panic(errors.New("разбор упал на «" + private + "»"))
		}
		return nil
	}))

	err, returned := h.run(p)
	if !returned || !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v (вернулся: %v), ждали context.Canceled после остановки", err, returned)
	}
	events := h.recorded()
	if got := handled(events); !reflect.DeepEqual(got, []int64{5, 6}) {
		t.Fatalf("обработчик получил %v, ждали 5 и 6 — паника на 5 не останавливает опрос", got)
	}
	if got := offsets(events); !reflect.DeepEqual(got, []int64{-1, 7}) {
		t.Fatalf("offset = %v, ждали без offset, затем 7 — упавшее обновление не повторяется", got)
	}
	journal := h.log()
	var line map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(journal), "\n") {
		var entry map[string]any
		if json.Unmarshal([]byte(raw), &entry) == nil && entry["update_id"] == float64(5) {
			line = entry
		}
	}
	if line == nil || line["kind"] != "message" || line["panic"] != "*errors.errorString" {
		t.Fatalf("в журнале нет записи о панике с видом, update_id 5 и типом паники:\n%s", journal)
	}
	if strings.Contains(journal, private) || strings.Contains(journal, "разбор упал") {
		t.Fatalf("в журнале значение паники:\n%s", journal)
	}
}

func TestWebhookSetBlocksPolling(t *testing.T) {
	const hook = "https://example.org/hook/secret-path"
	h := newHarness(t)
	h.hooks = []string{hook, hook}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	if err, _ := h.run(p); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v", err)
	}
	events := h.recorded()
	// Пока webhook задан, getUpdates нет (Telegram ответил бы 409), а deleteWebhook опрос не зовёт: webhook ставил
	// не он. Ждёт минуту и спрашивает снова; сняли — опрос пошёл.
	want := []event{
		{kind: "webhook"}, {kind: "sleep", d: time.Minute},
		{kind: "webhook"}, {kind: "sleep", d: time.Minute},
		{kind: "webhook"}, {kind: "poll", n: -1},
	}
	if !reflect.DeepEqual(events, want) {
		t.Fatalf("события %v, ждали %v", events, want)
	}
	journal := h.log()
	if strings.Count(journal, "у бота задан webhook") != 2 {
		t.Errorf("в журнале не дважды «у бота задан webhook»:\n%s", journal)
	}
	// В адресе webhook бывает секрет (а то и токен): его в журнале нет.
	if strings.Contains(journal, "secret-path") {
		t.Fatalf("в журнале адрес webhook:\n%s", journal)
	}
}

func TestWebhookConflictRechecksWebhook(t *testing.T) {
	h := newHarness(t)
	// Webhook поставили, пока опрос шёл: getUpdates получает 409 про webhook — опрос снова ждёт, пока его снимут.
	h.hooks = []string{"", "https://example.org/hook"}
	h.answers = []reply{{status: http.StatusConflict, body: `{"ok":false,"error_code":409,` +
		`"description":"Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first"}`}}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	if err, _ := h.run(p); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v", err)
	}
	want := []event{
		{kind: "webhook"}, {kind: "poll", n: -1}, {kind: "sleep", d: 5 * time.Second},
		{kind: "webhook"}, {kind: "sleep", d: time.Minute},
		{kind: "webhook"}, {kind: "poll", n: -1},
	}
	if events := h.recorded(); !reflect.DeepEqual(events, want) {
		t.Fatalf("события %v, ждали %v", events, want)
	}
}

func TestErrorsWaitAndCountByReason(t *testing.T) {
	h := newHarness(t)
	h.answers = []reply{
		{status: http.StatusTooManyRequests,
			body: `{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 7","parameters":{"retry_after":7}}`},
		{status: http.StatusBadGateway, body: `{"ok":false,"error_code":502,"description":"Bad Gateway"}`},
		{drop: true},
		ok(message(5, "/start")),
		{status: http.StatusBadGateway, body: `{"ok":false,"error_code":502,"description":"Bad Gateway"}`},
	}
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	if err, returned := h.run(p); !returned || !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v: сбои опрос пережидает, а не выходит", err)
	}
	var pauses []time.Duration
	for _, e := range h.recorded() {
		if e.kind == "sleep" {
			pauses = append(pauses, e.d)
		}
	}
	// 429 — ровно retry_after; дальше пауза растёт с каждым сбоем подряд, а удачный круг её сбрасывает.
	want := []time.Duration{7 * time.Second, 10 * time.Second, 20 * time.Second, 5 * time.Second}
	if !reflect.DeepEqual(pauses, want) {
		t.Fatalf("паузы %v, ждали %v", pauses, want)
	}
	for reason, want := range map[string]float64{"retry_after": 1, "api": 2, "network": 1, "conflict": 0} {
		if got := testutil.ToFloat64(p.errors.WithLabelValues(reason)); got != want {
			t.Errorf("cord_telegram_poll_errors_total{reason=%s} = %v, ждали %v", reason, got, want)
		}
	}
	if got := handled(h.recorded()); !reflect.DeepEqual(got, []int64{5}) {
		t.Fatalf("обработчик получил %v, ждали 5", got)
	}
}

func TestDatabaseDownPausesPolling(t *testing.T) {
	h := newHarness(t)
	h.answers = []reply{ok(message(5, "/start"))}
	h.st.Close()
	var p *Poller
	p = h.poller(h.handler(&p, func(int64) error { return nil }))

	// Смещения не прочитать и отметить нечем — getUpdates не идёт, опрос ждёт.
	if err, returned := h.run(p); !returned || !errors.Is(err, context.Canceled) {
		t.Fatalf("Run = %v", err)
	}
	events := h.recorded()
	if got := offsets(events); len(got) != 0 {
		t.Fatalf("без базы getUpdates %v — ждали ни одного", got)
	}
	if got := testutil.ToFloat64(p.errors.WithLabelValues("database")); got < 2 {
		t.Fatalf("cord_telegram_poll_errors_total{reason=database} = %v, ждали повторов", got)
	}
}

func TestPrunesOldMarksDaily(t *testing.T) {
	h := newHarness(t)
	now := time.Now()
	p := New(h.api, h.st, func(context.Context, botapi.Update) error { return nil },
		slog.New(slog.NewJSONHandler(h, nil)))
	p.now = func() time.Time { return now }
	mark := func(id int64, days int) {
		t.Helper()
		conn, err := pgx.Connect(t.Context(), h.address)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close(context.Background())
		_, err = conn.Exec(t.Context(), "INSERT INTO telegram.handled_updates (update_id, handled_at) "+
			"VALUES ($1, now() - make_interval(days => $2))", id, days)
		if err != nil {
			t.Fatal(err)
		}
	}
	kept := func(id int64) bool {
		t.Helper()
		done, err := h.st.Handled(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		return done
	}

	mark(1, 8)
	mark(2, 6)
	p.prune(t.Context())
	if kept(1) || !kept(2) {
		t.Fatalf("после чистки: 1 (8 суток) = %v, 2 (6 суток) = %v; ждали, что останется только 2", kept(1), kept(2))
	}
	// Сутки не прошли — второй чистки нет.
	mark(3, 8)
	now = now.Add(23 * time.Hour)
	p.prune(t.Context())
	if !kept(3) {
		t.Fatal("чистка раньше чем через сутки")
	}
	now = now.Add(time.Hour)
	p.prune(t.Context())
	if kept(3) {
		t.Fatal("через сутки старая отметка не вычищена")
	}
}

func TestPrunesOldRevocationsDaily(t *testing.T) {
	// Отзыв сессий нужен, пока живы сессии, что он отзывает (потолок — 7 суток): строки старше 8 суток чистятся в том
	// же суточном круге, что отметки обновлений.
	h := newHarness(t)
	now := time.Now()
	p := New(h.api, h.st, func(context.Context, botapi.Update) error { return nil },
		slog.New(slog.NewJSONHandler(h, nil)))
	p.now = func() time.Time { return now }
	old, recent := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
	oldAt, recentAt := now.Add(-8*24*time.Hour-time.Minute), now.Add(-8*24*time.Hour+time.Minute)
	if err := h.st.Revoke(t.Context(), old, oldAt); err != nil {
		t.Fatal(err)
	}
	if err := h.st.Revoke(t.Context(), recent, recentAt); err != nil {
		t.Fatal(err)
	}
	kept := func(key []byte, issued time.Time) bool {
		t.Helper()
		revoked, err := h.st.Revoked(t.Context(), key, issued)
		if err != nil {
			t.Fatal(err)
		}
		return revoked
	}

	p.prune(t.Context())
	if kept(old, oldAt) || !kept(recent, recentAt) {
		t.Fatalf("после чистки: отзыв старше 8 суток — %v, моложе — %v; ждали, что останется только второй",
			kept(old, oldAt), kept(recent, recentAt))
	}
	// Сутки не прошли — второй чистки нет; прошли — отзыв, что стал старше 8 суток, вычищен.
	now = now.Add(23 * time.Hour)
	p.prune(t.Context())
	if !kept(recent, recentAt) {
		t.Fatal("чистка отзывов раньше чем через сутки")
	}
	now = now.Add(time.Hour)
	p.prune(t.Context())
	if kept(recent, recentAt) {
		t.Fatal("через сутки старый отзыв не вычищен")
	}
}

func TestPrunesWebLoginsAndSessionsHourly(t *testing.T) {
	// Вход на сайте (шаг 6): истёкшие попытки входа (10 минут) и сессии устройств чистятся раз в час — своим кругом,
	// не суточным: попытку заводит любой, кто нажал «Войти», и за сутки их набралось бы без счёта.
	h := newHarness(t)
	now := time.Now().Truncate(time.Microsecond)
	p := New(h.api, h.st, func(context.Context, botapi.Update) error { return nil },
		slog.New(slog.NewJSONHandler(h, nil)))
	p.now = func() time.Time { return now }
	const anna = 8000000002
	if err := h.st.UpsertPerson(t.Context(), store.Person{UserID: anna, FirstName: "Анна"}); err != nil {
		t.Fatal(err)
	}
	hash := func(n byte) []byte { return bytes.Repeat([]byte{n}, 32) }
	free := store.Issue{UserKey: hash(0xEE), At: now}
	// login, session — попытка входа, что истекает через left, и сессия, которой столько же осталось.
	login := func(n byte, left time.Duration) {
		t.Helper()
		if err := h.st.StartWebLogin(t.Context(), store.WebLogin{StateHash: hash(n), BindingHash: hash(n),
			Verifier: "verifier", Nonce: "nonce", ReturnTo: "home", ExpiresAt: now.Add(left)},
			now.Add(left-store.WebLoginTTL)); err != nil {
			t.Fatal(err)
		}
	}
	session := func(n byte, left time.Duration) {
		t.Helper()
		opened := now.Add(left - store.WebSessionIdle)
		if err := h.st.OpenWebSession(t.Context(), hash(n), anna, opened, free); err != nil {
			t.Fatal(err)
		}
	}
	rows := func() (logins, sessions int) {
		t.Helper()
		conn, err := pgx.Connect(t.Context(), h.address)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close(context.Background())
		err = conn.QueryRow(t.Context(), "SELECT (SELECT count(*) FROM telegram.web_logins), "+
			"(SELECT count(*) FROM telegram.web_sessions)").Scan(&logins, &sessions)
		if err != nil {
			t.Fatal(err)
		}
		return logins, sessions
	}

	session(1, 90*time.Minute)
	session(2, 30*time.Minute)
	login(1, -time.Second)
	login(2, 30*time.Minute)
	login(3, 90*time.Minute)
	session(3, -time.Second)
	p.prune(t.Context())
	if logins, sessions := rows(); logins != 2 || sessions != 2 {
		t.Fatalf("после чистки: %d попыток и %d сессий; ждали по две живые", logins, sessions)
	}
	// Час не прошёл — второй чистки нет; прошёл — истёкшее за это время вычищено.
	now = now.Add(59 * time.Minute)
	p.prune(t.Context())
	if logins, sessions := rows(); logins != 2 || sessions != 2 {
		t.Fatalf("чистка раньше чем через час: %d попыток и %d сессий", logins, sessions)
	}
	now = now.Add(time.Minute)
	p.prune(t.Context())
	if logins, sessions := rows(); logins != 1 || sessions != 1 {
		t.Fatalf("через час: %d попыток и %d сессий; ждали по одной живой", logins, sessions)
	}
	// Суточный круг (отметки, отзывы) идёт своим чередом: через час после первой чистки он не повторялся.
	if !p.pruned.Equal(now.Add(-time.Hour)) || !p.prunedWeb.Equal(now) {
		t.Fatalf("суточная чистка была %s, часовая — %s; ждали %s и %s", p.pruned, p.prunedWeb, now.Add(-time.Hour), now)
	}
}

func TestPrunesDeviceLoginsHourly(t *testing.T) {
	// Шаг 6.1: истёкшие коды входа приложений (10 минут) чистятся тем же часовым кругом, что попытки входа на сайте.
	h := newHarness(t)
	now := time.Now().Truncate(time.Microsecond)
	p := New(h.api, h.st, func(context.Context, botapi.Update) error { return nil },
		slog.New(slog.NewJSONHandler(h, nil)))
	p.now = func() time.Time { return now }
	hash := func(n, kind byte) []byte { return append(bytes.Repeat([]byte{kind}, 31), n) }
	code := func(n byte, left time.Duration) {
		t.Helper()
		issued := now.Add(left - store.DeviceLoginTTL)
		if err := h.st.StartDeviceLogin(t.Context(), store.DeviceLogin{DeviceHash: hash(n, 0xD0),
			CodeHash: hash(n, 0xD1), LinkHash: hash(n, 0xD2), Client: store.DeviceDesktop, CreatedAt: issued,
			ExpiresAt: now.Add(left)}, issued); err != nil {
			t.Fatal(err)
		}
	}
	rows := func() int {
		t.Helper()
		conn, err := pgx.Connect(t.Context(), h.address)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close(context.Background())
		var n int
		if err := conn.QueryRow(t.Context(), "SELECT count(*) FROM telegram.device_logins").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	code(1, -time.Second)
	code(2, 5*time.Minute)
	p.prune(t.Context())
	if n := rows(); n != 1 {
		t.Fatalf("после чистки кодов %d, ждали один живой", n)
	}
	now = now.Add(time.Hour)
	p.prune(t.Context())
	if n := rows(); n != 0 {
		t.Fatalf("через час кодов %d, ждали ни одного", n)
	}
}
