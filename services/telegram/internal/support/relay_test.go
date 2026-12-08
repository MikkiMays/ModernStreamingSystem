package support

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
)

// Смысл тестов — тот же, что у `services/tests/test_support.py` (пересылка и кнопки службы Python); имена — в
// стиле Go. Ядро и Bot API — фальшивые, на httptest: настоящих Telegram и ядра тесты не трогают.

const (
	token  = "123:SECRET-token"
	secret = "a-test-internal-secret-of-32-chars"
	// ownerChat — чат поддержки: туда ядро доносит обращения и только оттуда принимает смену статуса.
	ownerChat = "-100123"
	// ownerChatID — он же числом, как его присылает Telegram в нажатии кнопки.
	ownerChatID int64 = -100123
)

// id — номер обращения n в виде UUID, как у ядра.
func id(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

// entry — обращение n из очереди ядра: в чат поддержки, текст «Обращение n».
func entry(n int) map[string]string {
	return map[string]string{"id": id(n), "chat": ownerChat, "text": fmt.Sprintf("Обращение %d", n)}
}

// fakeCore — ядро теста: очередь обращений (отметка убирает обращение из неё) и смена статуса кнопкой — только из
// ownerChat. down — очередь не читается (503), markDown — отметка не ставится (503), stall — смена статуса молчит,
// пока клиент не бросит запрос; missing — обращения, которых у ядра нет (404).
type fakeCore struct {
	t *testing.T

	mu       sync.Mutex
	outbox   []map[string]string
	calls    []string
	down     bool
	markDown bool
	stall    bool
	missing  map[string]bool
	// marking — что сделать, получив отметку, до ответа на неё.
	marking func()
}

func newCore(t *testing.T, tickets ...map[string]string) (*fakeCore, *core.Client) {
	t.Helper()
	c := &fakeCore{t: t, outbox: tickets, missing: map[string]bool{}}
	server := httptest.NewServer(http.HandlerFunc(c.serve))
	t.Cleanup(server.Close)
	return c, core.New(server.URL, secret, server.Client())
}

// unavailable — ядро, которое не ответит: адрес закрытого сервера.
func unavailable(t *testing.T) *core.Client {
	t.Helper()
	server := httptest.NewServer(http.NotFoundHandler())
	server.Close()
	return core.New(server.URL, secret, nil)
}

func (c *fakeCore) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	call := r.Method + " " + r.URL.Path
	if len(raw) > 0 {
		call += " " + canonical(c.t, raw)
	}
	c.mu.Lock()
	c.calls = append(c.calls, call)
	down, markDown, stall := c.down, c.markDown, c.stall
	c.mu.Unlock()
	refuse := func(status int, code, detail string) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": status, "code": code, "detail": detail})
	}
	busy := func() {
		refuse(http.StatusServiceUnavailable, "UNAVAILABLE", "Сервер встречи временно недоступен")
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/internal/support/"), "/")
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/internal/support/outbox":
		if down {
			busy()
			return
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		_ = json.NewEncoder(w).Encode(c.outbox)
	case r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "sent":
		if markDown {
			busy()
			return
		}
		c.mu.Lock()
		marking := c.marking
		c.mu.Unlock()
		if marking != nil {
			marking()
		}
		c.mu.Lock()
		c.outbox = slices.DeleteFunc(c.outbox, func(t map[string]string) bool { return t["id"] == parts[0] })
		c.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPut && len(parts) == 2 && parts[1] == "status":
		if stall {
			<-r.Context().Done()
			return
		}
		var change struct {
			Status string `json:"status"`
			Chat   string `json:"chat"`
		}
		_ = json.Unmarshal(raw, &change)
		c.mu.Lock()
		missing := c.missing[parts[0]]
		c.mu.Unlock()
		switch {
		case change.Chat != ownerChat:
			refuse(http.StatusForbidden, "FORBIDDEN", "Доступ закрыт или отозван")
		case missing:
			refuse(http.StatusNotFound, "NOT_FOUND", "Обращение не найдено")
		default:
			_ = json.NewEncoder(w).Encode(map[string]string{
				"id": parts[0], "number": strings.ToUpper(parts[0][:8]), "status": change.Status,
			})
		}
	default:
		c.t.Errorf("ядро: неожиданный запрос %s", call)
		http.NotFound(w, r)
	}
}

// take — запросы к ядру с прошлого take: «МЕТОД путь [канонический JSON тела]».
func (c *fakeCore) take() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	calls := c.calls
	c.calls = nil
	return calls
}

// queued — номера обращений, что ещё в очереди ядра.
func (c *fakeCore) queued() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var ids []string
	for _, t := range c.outbox {
		ids = append(ids, t["id"])
	}
	return ids
}

func (c *fakeCore) set(change func(c *fakeCore)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	change(c)
}

// fakeAPI — Bot API теста: запоминает вызовы («метод канонический-JSON») и отвечает `true`, отказом или обрывом —
// как решит respond (пустая строка — `true`, dropped — оборвать соединение, иначе — тело отказа с его error_code).
type fakeAPI struct {
	t *testing.T

	mu      sync.Mutex
	calls   []string
	texts   []string
	respond func(method string, params map[string]any) string
}

// dropped — ответ respond «оборвать соединение без ответа».
const dropped = "drop"

// refusal — отказ Telegram: чат не найден. Его текст не должен попасть в журнал.
const refusal = `{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}`

func newAPI(t *testing.T) (*fakeAPI, *botapi.Client) {
	t.Helper()
	a := &fakeAPI{t: t}
	server := httptest.NewServer(http.HandlerFunc(a.serve))
	t.Cleanup(server.Close)
	return a, botapi.New(server.URL, token, server.Client())
}

func (a *fakeAPI) serve(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/bot"+token {
		http.NotFound(w, r)
		return
	}
	method := path.Base(r.URL.Path)
	raw, _ := io.ReadAll(r.Body)
	var params map[string]any
	_ = json.Unmarshal(raw, &params)
	a.mu.Lock()
	a.calls = append(a.calls, method+" "+canonical(a.t, raw))
	if method == "sendMessage" {
		text, _ := params["text"].(string)
		a.texts = append(a.texts, text)
	}
	respond := a.respond
	a.mu.Unlock()
	answer := ""
	if respond != nil {
		answer = respond(method, params)
	}
	switch answer {
	case "":
		_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
	case dropped:
		connection, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			a.t.Errorf("соединение не перехвачено: %v", err)
			return
		}
		_ = connection.Close()
	default:
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(answer), &code)
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, answer)
	}
}

func (a *fakeAPI) take() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	calls := a.calls
	a.calls = nil
	return calls
}

// sent — тексты всех попыток sendMessage по порядку.
func (a *fakeAPI) sent() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.texts)
}

// refuseText — respond: отказать sendMessage, если refuse(текст).
func refuseText(refuse func(text string) bool) func(string, map[string]any) string {
	return func(method string, params map[string]any) string {
		text, _ := params["text"].(string)
		if method == "sendMessage" && refuse(text) {
			return refusal
		}
		return ""
	}
}

// canonical — JSON с ключами по алфавиту на всех уровнях: так тело запроса сравнивается строкой.
func canonical(t *testing.T, raw []byte) string {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Errorf("тело запроса не разобрано: %v", err)
		return string(raw)
	}
	out, err := json.Marshal(value)
	if err != nil {
		t.Errorf("тело запроса не собрано: %v", err)
	}
	return string(out)
}

// clock — часы теста: время идёт только по команде, без настоящего ожидания.
type clock struct{ at time.Time }

func (c *clock) now() time.Time          { return c.at }
func (c *clock) advance(d time.Duration) { c.at = c.at.Add(d) }

// relayTest — пересылка с фальшивыми ядром и Bot API, часами теста и журналом в буфере.
type relayTest struct {
	t       *testing.T
	core    *fakeCore
	api     *fakeAPI
	clock   *clock
	relay   *Relay
	journal *bytes.Buffer
}

func newRelayTest(t *testing.T, tickets ...map[string]string) *relayTest {
	t.Helper()
	c, coreClient := newCore(t, tickets...)
	a, apiClient := newAPI(t)
	clk := &clock{at: time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)}
	relay := NewRelay(coreClient, apiClient, clk.now)
	journal := &bytes.Buffer{}
	relay.log = slog.New(slog.NewJSONHandler(journal, nil))
	return &relayTest{t: t, core: c, api: a, clock: clk, relay: relay, journal: journal}
}

// deliver — один круг: сколько донесено; ошибка круга — провал теста.
func (rt *relayTest) deliver() int {
	rt.t.Helper()
	done, err := rt.relay.Deliver(rt.t.Context())
	if err != nil {
		rt.t.Fatalf("Deliver: %v", err)
	}
	return done
}

// warnings — предупреждения журнала с прошлого warnings.
func (rt *relayTest) warnings() []string {
	var lines []string
	for line := range strings.Lines(rt.journal.String()) {
		if strings.Contains(line, `"level":"WARN"`) {
			lines = append(lines, line)
		}
	}
	rt.journal.Reset()
	return lines
}

// message — ожидаемый sendMessage обращения n: как есть, без разметки и превью, с кнопками статуса.
func message(n int) string {
	return fmt.Sprintf(`sendMessage {"chat_id":"%s","link_preview_options":{"is_disabled":true},`+
		`"reply_markup":{"inline_keyboard":[[{"callback_data":"support:%s:open","text":"В работу"},`+
		`{"callback_data":"support:%s:done","text":"Решено"}]]},"text":"Обращение %d"}`, ownerChat, id(n), id(n), n)
}

// sent — ожидаемая отметка обращения n в ядре.
func sent(n int) string { return "POST /internal/support/" + id(n) + "/sent" }

const outbox = "GET /internal/support/outbox"

func TestEachTicketReachesTheOwnerOnce(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2))
	if done := rt.deliver(); done != 2 {
		t.Fatalf("донесено %d, ждали 2", done)
	}
	if done := rt.deliver(); done != 0 {
		t.Fatalf("второй круг донёс %d, ждали 0 — оба уже отмечены", done)
	}
	// Как есть: без parse_mode (написанное человеком не становится ссылкой или жирным), превью ссылок выключено
	// (link_preview_options — Bot API 10.5; disable_web_page_preview службы Python устарел).
	if want, got := []string{message(1), message(2)}, rt.api.take(); !slices.Equal(got, want) {
		t.Fatalf("в Telegram ушло\n%v\nждали\n%v", got, want)
	}
	if want, got := []string{outbox, sent(1), sent(2), outbox}, rt.core.take(); !slices.Equal(got, want) {
		t.Fatalf("запросы к ядру %v, ждали %v", got, want)
	}
}

func TestRefusedMessageStaysInTheQueue(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2))
	rt.api.respond = refuseText(func(text string) bool { return strings.HasSuffix(text, "2") })
	if done := rt.deliver(); done != 1 {
		t.Fatalf("донесено %d, ждали 1", done)
	}
	if len(rt.warnings()) != 1 {
		t.Fatal("отказ Telegram не попал в журнал")
	}
	// Первое донесено и отмечено, второе осталось ждать своей отсрочки.
	if got := rt.core.queued(); !slices.Equal(got, []string{id(2)}) {
		t.Fatalf("в очереди %v, ждали только второе", got)
	}
}

// 05.12.2026: очередь шла по порядку и вставала на первом отказе — доставлено 0 из 6.

func TestOthersGoWhenOneIsRefused(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2), entry(3))
	rt.api.respond = refuseText(func(text string) bool { return strings.HasSuffix(text, "2") })
	if done := rt.deliver(); done != 2 {
		t.Fatalf("донесено %d, ждали 2", done)
	}
	if want, got := []string{"Обращение 1", "Обращение 2", "Обращение 3"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("попытки %v, ждали %v", got, want)
	}
	if want, got := []string{outbox, sent(1), sent(3)}, rt.core.take(); !slices.Equal(got, want) {
		t.Fatalf("запросы к ядру %v, ждали %v — отказанное не отмечается", got, want)
	}
	if got := rt.core.queued(); !slices.Equal(got, []string{id(2)}) {
		t.Fatalf("в очереди %v, ждали только второе", got)
	}
	// Одно предупреждение на круг, без текста отказа и без текста обращения.
	warnings := rt.warnings()
	if len(warnings) != 1 {
		t.Fatalf("предупреждений %d, ждали одно на круг: %v", len(warnings), warnings)
	}
	for _, hidden := range []string{"chat not found", "Обращение", ownerChat, token, secret} {
		if strings.Contains(warnings[0], hidden) {
			t.Fatalf("в журнале %q: %s", hidden, warnings[0])
		}
	}
}

func TestWarningNamesTelegramRefusalCodes(t *testing.T) {
	// Бот выгнан из чата (403) у одного обращения, чат не найден (400) у двух, обрыв связи у четвёртого: в журнале —
	// коды отказов с числом, чтобы владелец понял, чинить ли чат или ждать Telegram. Текста отказа, обращения и чата
	// в нём нет.
	rt := newRelayTest(t, entry(1), entry(2), entry(3), entry(4))
	const kicked = `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the supergroup chat"}`
	rt.api.respond = func(method string, params map[string]any) string {
		text, _ := params["text"].(string)
		switch {
		case method != "sendMessage":
			return ""
		case strings.HasSuffix(text, "1"):
			return kicked
		case strings.HasSuffix(text, "4"):
			return dropped
		}
		return refusal
	}
	if done := rt.deliver(); done != 0 {
		t.Fatalf("донесено %d, ждали 0", done)
	}
	warnings := rt.warnings()
	if len(warnings) != 1 {
		t.Fatalf("предупреждений %d, ждали одно на круг: %v", len(warnings), warnings)
	}
	var line struct {
		Codes map[string]int `json:"codes"`
	}
	if err := json.Unmarshal([]byte(warnings[0]), &line); err != nil {
		t.Fatalf("строка журнала не разобрана: %v", err)
	}
	if want := map[string]int{"403": 1, "400": 2, "network": 1}; !maps.Equal(line.Codes, want) {
		t.Fatalf("коды в журнале %v, ждали %v: %s", line.Codes, want, warnings[0])
	}
	for _, hidden := range []string{"chat not found", "kicked", "Forbidden", "Обращение", ownerChat, token, secret} {
		if strings.Contains(warnings[0], hidden) {
			t.Fatalf("в журнале %q: %s", hidden, warnings[0])
		}
	}
}

func TestTransportErrorCountsAsRefusalOfThatTicket(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2))
	rt.api.respond = func(method string, params map[string]any) string {
		if text, _ := params["text"].(string); strings.HasSuffix(text, "1") {
			return dropped
		}
		return ""
	}
	if done := rt.deliver(); done != 1 {
		t.Fatalf("донесено %d, ждали 1", done)
	}
	if len(rt.warnings()) != 1 {
		t.Fatal("обрыв связи с Telegram не попал в журнал")
	}
	if got := rt.core.queued(); !slices.Equal(got, []string{id(1)}) {
		t.Fatalf("в очереди %v, ждали только первое", got)
	}
}

func TestRefusedTicketWaits5_10_20_40MinutesAndNeverMoreThan60(t *testing.T) {
	rt := newRelayTest(t, entry(1))
	rt.api.respond = refuseText(func(string) bool { return true })
	start := rt.clock.at
	var attempts []int
	// Шаг — минута, три с половиной часа: попытки только по истечении своей отсрочки.
	warned := 0
	for minute := range 211 {
		rt.clock.at = start.Add(time.Duration(minute) * time.Minute)
		before := len(rt.api.sent())
		rt.deliver()
		if len(rt.api.sent()) > before {
			attempts = append(attempts, minute)
		}
		warned += len(rt.warnings())
	}
	var gaps []int
	for i := 1; i < len(attempts); i++ {
		gaps = append(gaps, attempts[i]-attempts[i-1])
	}
	if len(gaps) < 5 || !slices.Equal(gaps[:4], []int{5, 10, 20, 40}) {
		t.Fatalf("промежутки между попытками %v (минуты), ждали 5, 10, 20, 40, затем 60", gaps)
	}
	for _, gap := range gaps[4:] {
		if gap != 60 {
			t.Fatalf("промежутки %v: после 40 минут — только 60", gaps)
		}
	}
	// Предупреждение — только на кругах с попыткой, а не на каждом из 211.
	if warned != len(attempts) {
		t.Fatalf("предупреждений %d, попыток %d — ждали поровну", warned, len(attempts))
	}
}

func TestBackoffCounterStopsGrowingAtTheCap(t *testing.T) {
	// Счётчик, растущий без предела, переполнил бы сдвиг отсрочки и сделал бы её отрицательной — отказанное
	// обращение пошло бы в Telegram каждые 20 секунд.
	rt := newRelayTest(t, entry(1))
	rt.api.respond = refuseText(func(string) bool { return true })
	for range 200 {
		rt.deliver()
		rt.clock.advance(time.Hour)
	}
	b := rt.relay.backoff[id(1)]
	if b.failures > 5 {
		t.Fatalf("отказов подряд в счётчике %d, ждали не больше 5 — дальше отсрочка не растёт", b.failures)
	}
	if got := b.retryAt.Sub(rt.clock.at.Add(-time.Hour)); got != time.Hour {
		t.Fatalf("отсрочка %s, ждали ровно час", got)
	}
	if len(rt.api.sent()) != 200 {
		t.Fatalf("попыток %d за 200 часов, ждали одну в час", len(rt.api.sent()))
	}
}

func TestSuccessClearsTheBackoff(t *testing.T) {
	rt := newRelayTest(t, entry(1))
	refusing := true
	rt.api.respond = refuseText(func(string) bool { return refusing })
	rt.deliver()
	rt.clock.advance(300 * time.Second)
	refusing = false
	if done := rt.deliver(); done != 1 {
		t.Fatalf("после отсрочки донесено %d, ждали 1", done)
	}
	if len(rt.relay.backoff) != 0 {
		t.Fatalf("отсрочки после удачи: %v, ждали пусто", rt.relay.backoff)
	}
}

func TestBackoffMemoryForgetsTicketsThatLeftTheQueue(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2))
	rt.api.respond = refuseText(func(string) bool { return true })
	rt.deliver()
	if len(rt.relay.backoff) != 2 {
		t.Fatalf("отсрочки %v, ждали у обоих", rt.relay.backoff)
	}
	// Обращение ушло из очереди иначе (отметили на «Активности») — память о нём не нужна.
	rt.core.set(func(c *fakeCore) { c.outbox = []map[string]string{entry(2)} })
	rt.deliver()
	if _, kept := rt.relay.backoff[id(1)]; kept || len(rt.relay.backoff) != 1 {
		t.Fatalf("отсрочки %v, ждали только второе", rt.relay.backoff)
	}
}

func TestWaitingAloneIsSilentAndCountedWhenNewRefusalComes(t *testing.T) {
	rt := newRelayTest(t, entry(1))
	rt.api.respond = refuseText(func(string) bool { return true })
	rt.deliver()
	rt.warnings()
	rt.clock.advance(time.Minute)
	if done := rt.deliver(); done != 0 {
		t.Fatalf("донесено %d, ждали 0", done)
	}
	if warnings := rt.warnings(); len(warnings) != 0 {
		t.Fatalf("круг только с ожиданием отсрочки написал %v, ждали тишину", warnings)
	}
	// Новое обращение не принято, первое ещё ждёт — одно предупреждение с обоими числами.
	rt.core.set(func(c *fakeCore) { c.outbox = []map[string]string{entry(1), entry(2)} })
	if done := rt.deliver(); done != 0 {
		t.Fatalf("донесено %d, ждали 0", done)
	}
	warnings := rt.warnings()
	if len(warnings) != 1 || !strings.Contains(warnings[0], `"undelivered":2,"waiting":1`) {
		t.Fatalf("предупреждения %v, ждали одно: не донесены 2, из них ждут отсрочки 1", warnings)
	}
}

func TestPermanentRefusalWarnsOnceInTenPassesWithinItsBackoff(t *testing.T) {
	rt := newRelayTest(t, entry(1))
	rt.api.respond = refuseText(func(string) bool { return true })
	for range 10 {
		rt.deliver()
		rt.clock.advance(20 * time.Second)
	}
	if warnings := rt.warnings(); len(warnings) != 1 {
		t.Fatalf("предупреждений %d за 10 кругов в пределах отсрочки, ждали одно", len(warnings))
	}
}

func TestNoWarningWhenEverythingWent(t *testing.T) {
	rt := newRelayTest(t, entry(1))
	if done := rt.deliver(); done != 1 {
		t.Fatalf("донесено %d, ждали 1", done)
	}
	if warnings := rt.warnings(); len(warnings) != 0 {
		t.Fatalf("всё донесено, а в журнале %v", warnings)
	}
}

func TestUnreachableQueueIsReturned(t *testing.T) {
	// Ядро ответило отказом или не ответило вовсе — ошибка наружу (круг повторит Run), в Telegram — ничего.
	rt := newRelayTest(t, entry(1))
	rt.core.set(func(c *fakeCore) { c.down = true })
	var refusal *core.Error
	if _, err := rt.relay.Deliver(t.Context()); !errors.As(err, &refusal) || refusal.Status != 503 {
		t.Fatalf("Deliver = %v, ждали отказ ядра 503", err)
	}
	rt.relay.core = unavailable(t)
	if _, err := rt.relay.Deliver(t.Context()); err == nil {
		t.Fatal("ядро не ответило, а Deliver без ошибки")
	}
	if got := rt.api.take(); len(got) != 0 {
		t.Fatalf("без очереди в Telegram ушло %v", got)
	}
}

func TestFailedMarkStillReportsTheRefusalsOfItsPass(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2))
	rt.api.respond = refuseText(func(text string) bool { return strings.HasSuffix(text, "1") })
	rt.core.set(func(c *fakeCore) { c.markDown = true })
	if _, err := rt.relay.Deliver(t.Context()); err == nil {
		t.Fatal("отметка не поставлена, а Deliver без ошибки")
	}
	warnings := rt.warnings()
	if len(warnings) != 1 || !strings.Contains(warnings[0], `"undelivered":1,"waiting":0`) {
		t.Fatalf("предупреждения %v, ждали одно: не донесено 1, ждут отсрочки 0", warnings)
	}
}

func TestSentButUnmarkedTicketIsNotSentTwice(t *testing.T) {
	rt := newRelayTest(t, entry(1), entry(2))
	rt.core.set(func(c *fakeCore) { c.markDown = true })
	// Отметка не прошла — круг прерван наружу; второе не трогается.
	if _, err := rt.relay.Deliver(t.Context()); err == nil {
		t.Fatal("отметка не поставлена, а Deliver без ошибки")
	}
	if want, got := []string{"Обращение 1"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("попытки %v, ждали %v", got, want)
	}
	// Следующий круг: первое только отмечается, в Telegram второй раз не уходит.
	rt.core.set(func(c *fakeCore) { c.markDown = false })
	if done := rt.deliver(); done != 2 {
		t.Fatalf("донесено %d, ждали 2: первое отмечено, второе отправлено и отмечено", done)
	}
	if want, got := []string{"Обращение 1", "Обращение 2"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("попытки %v, ждали %v", got, want)
	}
	if got := rt.core.queued(); len(got) != 0 {
		t.Fatalf("в очереди осталось %v", got)
	}
}

func TestStopIsNotARefusal(t *testing.T) {
	// Службу остановили посреди отправки: это не отказ Telegram — ни отсрочки, ни предупреждения.
	rt := newRelayTest(t, entry(1), entry(2))
	ctx, cancel := context.WithCancel(t.Context())
	rt.api.respond = func(method string, _ map[string]any) string {
		cancel()
		return dropped
	}
	if _, err := rt.relay.Deliver(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Deliver = %v, ждали остановку", err)
	}
	if len(rt.relay.backoff) != 0 {
		t.Fatalf("остановка дала отсрочку: %v", rt.relay.backoff)
	}
	if warnings := rt.warnings(); len(warnings) != 0 {
		t.Fatalf("остановка попала в журнал: %v", warnings)
	}
	if want, got := []string{"Обращение 1"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("после остановки попытки %v, ждали %v", got, want)
	}
}

func TestStartedMarkIsFinishedEvenWhenStopping(t *testing.T) {
	// Telegram принял обращение, отметка ушла в ядро, а службу в этот миг остановили: отметка доводится до конца —
	// иначе после перезапуска владелец получил бы обращение второй раз. Следующее обращение не трогается.
	rt := newRelayTest(t, entry(1), entry(2))
	ctx, cancel := context.WithCancel(t.Context())
	rt.core.set(func(c *fakeCore) {
		c.marking = func() {
			cancel()
			// Клиент, что слушает остановку, бросил бы запрос раньше ответа.
			time.Sleep(100 * time.Millisecond)
		}
	})
	done, err := rt.relay.Deliver(ctx)
	if !errors.Is(err, context.Canceled) || done != 1 {
		t.Fatalf("Deliver = %d, %v; ждали 1 отмеченное и остановку", done, err)
	}
	if want, got := []string{outbox, sent(1)}, rt.core.take(); !slices.Equal(got, want) {
		t.Fatalf("запросы к ядру %v, ждали %v", got, want)
	}
	if want, got := []string{"Обращение 1"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("попытки %v, ждали %v", got, want)
	}
}

func TestRunPacesRoundsAndPausesOnCoreFailure(t *testing.T) {
	// Круг — раз в 20 с; ядро недоступно — предупреждение и следующий круг через 300 с; остановка — выход без
	// журнала.
	rt := newRelayTest(t, entry(1))
	ctx, cancel := context.WithCancel(t.Context())
	var pauses []time.Duration
	rt.relay.sleep = func(ctx context.Context, d time.Duration) bool {
		pauses = append(pauses, d)
		switch len(pauses) {
		case 1:
			rt.core.set(func(c *fakeCore) { c.down = true })
		case 2:
			rt.core.set(func(c *fakeCore) { c.down = false })
		case 3:
			cancel()
		}
		return ctx.Err() == nil
	}
	finished := make(chan struct{})
	go func() {
		rt.relay.Run(ctx)
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(10 * time.Second):
		t.Fatal("Run не вышел после остановки")
	}
	if want := []time.Duration{20 * time.Second, 300 * time.Second, 20 * time.Second}; !slices.Equal(pauses, want) {
		t.Fatalf("паузы %v, ждали %v", pauses, want)
	}
	warnings := rt.warnings()
	if len(warnings) != 1 || !strings.Contains(warnings[0], "очередь обращений недоступна") {
		t.Fatalf("журнал %v, ждали одно предупреждение о недоступной очереди", warnings)
	}
	if want, got := []string{"Обращение 1"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("попытки %v, ждали %v", got, want)
	}
}

func TestRunSurvivesAPanickingRound(t *testing.T) {
	// Круг паникует (здесь — часы отсрочки после отказа Telegram): служба не падает, следующий круг — через 300 с, как
	// после сбоя ядра, и доносит обращение. В журнале — «круг пересылки» и тип паники, но не её значение.
	rt := newRelayTest(t, entry(1))
	attempts := 0
	rt.api.respond = func(method string, _ map[string]any) string {
		if method == "sendMessage" {
			if attempts++; attempts == 1 {
				return refusal
			}
		}
		return ""
	}
	ticks := 0
	rt.relay.now = func() time.Time {
		if ticks++; ticks == 1 {
			panic(errors.New("часы сломались на обращении в чат " + ownerChat))
		}
		return rt.clock.now()
	}
	ctx, cancel := context.WithCancel(t.Context())
	var pauses []time.Duration
	rt.relay.sleep = func(ctx context.Context, d time.Duration) bool {
		if pauses = append(pauses, d); len(pauses) == 2 {
			cancel()
		}
		return ctx.Err() == nil
	}
	finished := make(chan struct{})
	go func() {
		rt.relay.Run(ctx)
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(10 * time.Second):
		t.Fatal("Run не вышел после остановки")
	}
	if want := []time.Duration{300 * time.Second, 20 * time.Second}; !slices.Equal(pauses, want) {
		t.Fatalf("паузы %v, ждали %v — после паники круг повторяется через 300 с", pauses, want)
	}
	if want, got := []string{"Обращение 1", "Обращение 1"}, rt.api.sent(); !slices.Equal(got, want) {
		t.Fatalf("попытки %v, ждали %v", got, want)
	}
	if got := rt.core.queued(); len(got) != 0 {
		t.Fatalf("в очереди %v, ждали пусто — второй круг донёс обращение", got)
	}
	journal := rt.journal.String()
	var line map[string]any
	for raw := range strings.Lines(journal) {
		var entry map[string]any
		if json.Unmarshal([]byte(raw), &entry) == nil && entry["level"] == "ERROR" {
			line = entry
		}
	}
	if line == nil || !strings.Contains(fmt.Sprint(line["msg"]), "круг пересылки") ||
		line["panic"] != "*errors.errorString" {
		t.Fatalf("в журнале нет записи о панике круга пересылки с её типом:\n%s", journal)
	}
	for _, hidden := range []string{"часы сломались", ownerChat, "Обращение"} {
		if strings.Contains(journal, hidden) {
			t.Fatalf("в журнале %q:\n%s", hidden, journal)
		}
	}
}

func TestEveryTicketComesWithStatusButtons(t *testing.T) {
	rt := newRelayTest(t, entry(1))
	rt.deliver()
	var params struct {
		ReplyMarkup botapi.InlineKeyboardMarkup `json:"reply_markup"`
	}
	calls := rt.api.take()
	if len(calls) != 1 {
		t.Fatalf("вызовы %v, ждали один sendMessage", calls)
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(calls[0], "sendMessage ")), &params); err != nil {
		t.Fatal(err)
	}
	var texts, data []string
	for _, button := range params.ReplyMarkup.InlineKeyboard[0] {
		texts, data = append(texts, button.Text), append(data, button.CallbackData)
	}
	if !slices.Equal(texts, []string{"В работу", "Решено"}) {
		t.Fatalf("кнопки %v, ждали «В работу», «Решено»", texts)
	}
	if want := []string{"support:" + id(1) + ":open", "support:" + id(1) + ":done"}; !slices.Equal(data, want) {
		t.Fatalf("callback_data %v, ждали %v", data, want)
	}
}

func TestCallbackDataFitsTelegramForARealTicket(t *testing.T) {
	number := "0b6c2f4e-1a2b-4c3d-8e9f-001122334455"
	for _, row := range keyboard(number, "").InlineKeyboard {
		for _, button := range row {
			if n := len(button.CallbackData); n > 64 {
				t.Fatalf("callback_data %q — %d байт, Telegram принимает до 64", button.CallbackData, n)
			}
		}
	}
	// Выбранный статус отмечен, другой остаётся кнопкой.
	var texts []string
	for _, button := range keyboard(number, "done").InlineKeyboard[0] {
		texts = append(texts, button.Text)
	}
	if !slices.Equal(texts, []string{"В работу", "✓ Решено"}) {
		t.Fatalf("кнопки после «Решено» %v, ждали «В работу», «✓ Решено»", texts)
	}
}

// pressTest — обработчик кнопок с фальшивыми ядром и Bot API.
type pressTest struct {
	core    *fakeCore
	api     *fakeAPI
	handler func(ctx context.Context, q *botapi.CallbackQuery) error
}

func newPressTest(t *testing.T) *pressTest {
	t.Helper()
	c, coreClient := newCore(t)
	a, apiClient := newAPI(t)
	return &pressTest{core: c, api: a, handler: Callback(coreClient, apiClient)}
}

// ticketID — обращение, под которым нажимают кнопку.
const ticketID = "0b6c2f4e-1a2b-4c3d-8e9f-001122334455"

// press — нажатие кнопки action под обращением ticketID в сообщении 55 чата chat. Имя — чтобы проверить, что оно не
// уходит в текст ошибки.
func press(action string, chat int64) *botapi.CallbackQuery {
	return &botapi.CallbackQuery{
		ID:      "q1",
		From:    botapi.User{ID: 7, FirstName: "Владелец"},
		Data:    "support:" + ticketID + ":" + action,
		Message: &botapi.Message{MessageID: 55, Chat: botapi.Chat{ID: chat, Type: "private"}},
	}
}

// answer — ожидаемый answerCallbackQuery нажатия q1; пустой текст не уходит вовсе.
func answer(text string) string {
	if text == "" {
		return `answerCallbackQuery {"callback_query_id":"q1"}`
	}
	return `answerCallbackQuery {"callback_query_id":"q1","text":"` + text + `"}`
}

// edited — ожидаемый editMessageReplyMarkup сообщения 55 чата поддержки: выбранный статус отмечен «✓».
func edited(openText, doneText string) string {
	return `editMessageReplyMarkup {"chat_id":-100123,"message_id":55,"reply_markup":{"inline_keyboard":[[` +
		`{"callback_data":"support:` + ticketID + `:open","text":"` + openText + `"},` +
		`{"callback_data":"support:` + ticketID + `:done","text":"` + doneText + `"}]]}}`
}

func TestOwnerMovesTicketFromTelegram(t *testing.T) {
	// Повтор того же обновления (служба перезапустилась до отметки) второй раз не обрабатывается: это делает опрос
	// (poller, отметка до обработчика), а не обработчик кнопок.
	for _, c := range []struct {
		action, status, word, openText, doneText string
	}{
		{"open", "OPEN", "в работе", "✓ В работу", "Решено"},
		{"done", "DONE", "решено", "В работу", "✓ Решено"},
	} {
		t.Run(c.action, func(t *testing.T) {
			p := newPressTest(t)
			if err := p.handler(t.Context(), press(c.action, ownerChatID)); err != nil {
				t.Fatalf("обработчик: %v", err)
			}
			want := []string{`PUT /internal/support/` + ticketID + `/status {"chat":"-100123","status":"` + c.status + `"}`}
			if got := p.core.take(); !slices.Equal(got, want) {
				t.Fatalf("запросы к ядру %v, ждали %v", got, want)
			}
			want = []string{edited(c.openText, c.doneText), answer("Обращение 0B6C2F4E: " + c.word)}
			if got := p.api.take(); !slices.Equal(got, want) {
				t.Fatalf("вызовы Bot API\n%v\nждали\n%v", got, want)
			}
		})
	}
}

func TestButtonPressedElsewhereChangesNothing(t *testing.T) {
	// Сообщение переслали или бота добавили в другую беседу: ядро отвечает 403, кнопки не меняются.
	p := newPressTest(t)
	if err := p.handler(t.Context(), press("done", -100999)); err != nil {
		t.Fatalf("обработчик: %v — отказ ядра по чату не сбой службы", err)
	}
	want := []string{answer("Статус обращения меняется только в чате поддержки")}
	if got := p.api.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы Bot API %v, ждали %v", got, want)
	}
}

func TestForeignCallbackDataIsOnlyAcknowledged(t *testing.T) {
	p := newPressTest(t)
	for _, data := range []string{
		"support:../../admin:open",
		"support:" + ticketID + ":archive",
		"support:" + ticketID + ":open:x",
		"support:" + strings.ToUpper(ticketID) + ":open",
		"support:" + ticketID + "/../x:open",
		"xsupport:" + ticketID + ":open",
	} {
		q := press("open", ownerChatID)
		q.Data = data
		if err := p.handler(t.Context(), q); err != nil {
			t.Fatalf("%q: %v", data, err)
		}
		if got := p.core.take(); len(got) != 0 {
			t.Fatalf("%q ушло в ядро: %v", data, got)
		}
		if want, got := []string{answer("")}, p.api.take(); !slices.Equal(got, want) {
			t.Fatalf("%q: вызовы Bot API %v, ждали %v", data, got, want)
		}
	}
}

func TestButtonWithoutMessageIsOnlyAcknowledged(t *testing.T) {
	// Нажатие без сообщения (только inline_message_id): чата не знать — ядро не спрашивается. Недоступное боту
	// сообщение приходит иначе — InaccessibleMessage с chat и message_id, — и это обычное нажатие.
	p := newPressTest(t)
	q := press("done", ownerChatID)
	q.Message = nil
	if err := p.handler(t.Context(), q); err != nil {
		t.Fatalf("обработчик: %v", err)
	}
	if got := p.core.take(); len(got) != 0 {
		t.Fatalf("без чата ушло в ядро: %v", got)
	}
	if want, got := []string{answer("")}, p.api.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы Bot API %v, ждали %v", got, want)
	}
}

func TestSameButtonTwiceIsNotAnError(t *testing.T) {
	// Вторая «В работу» подряд: ядро статус подтверждает, а Telegram отвечает 400 «message is not modified» —
	// кнопки уже те. Это не сбой.
	p := newPressTest(t)
	p.api.respond = func(method string, _ map[string]any) string {
		if method == "editMessageReplyMarkup" {
			return `{"ok":false,"error_code":400,"description":"Bad Request: message is not modified: specified new ` +
				`message content and reply markup are exactly the same as a current content and reply markup of the ` +
				`message"}`
		}
		return ""
	}
	if err := p.handler(t.Context(), press("open", ownerChatID)); err != nil {
		t.Fatalf("обработчик: %v", err)
	}
	if got := p.api.take(); len(got) != 2 || got[1] != answer("Обращение 0B6C2F4E: в работе") {
		t.Fatalf("вызовы Bot API %v, ждали правку кнопок и ответ о смене статуса", got)
	}
}

func TestEditRefusalStillAnswersTheMove(t *testing.T) {
	// Кнопки не перерисовались, но статус в ядре сменился: человеку — что сменился, в журнал — отказ правки.
	p := newPressTest(t)
	p.api.respond = func(method string, _ map[string]any) string {
		if method == "editMessageReplyMarkup" {
			return `{"ok":false,"error_code":400,"description":"Bad Request: message to edit not found"}`
		}
		return ""
	}
	err := p.handler(t.Context(), press("done", ownerChatID))
	if err == nil || !strings.Contains(err.Error(), "editMessageReplyMarkup") {
		t.Fatalf("обработчик: %v, ждали ошибку editMessageReplyMarkup", err)
	}
	if got := p.api.take(); len(got) != 2 || got[1] != answer("Обращение 0B6C2F4E: решено") {
		t.Fatalf("вызовы Bot API %v, ждали правку кнопок и ответ о смене статуса", got)
	}
}

func TestCoreFailureIsStillAnswered(t *testing.T) {
	// Нажатие всегда получает ответ: иначе у кнопки крутятся «часики». Текст — как у службы Python: подробность
	// отказа ядра или «Сервер встречи временно недоступен».
	t.Run("отказ", func(t *testing.T) {
		p := newPressTest(t)
		p.core.set(func(c *fakeCore) { c.missing[ticketID] = true })
		if err := p.handler(t.Context(), press("done", ownerChatID)); err == nil {
			t.Fatal("ядро отказало, а обработчик без ошибки")
		}
		if want, got := []string{answer("Обращение не найдено")}, p.api.take(); !slices.Equal(got, want) {
			t.Fatalf("вызовы Bot API %v, ждали %v", got, want)
		}
	})
	t.Run("недоступно", func(t *testing.T) {
		a, apiClient := newAPI(t)
		handler := Callback(unavailable(t), apiClient)
		if err := handler(t.Context(), press("done", ownerChatID)); err == nil {
			t.Fatal("ядро не ответило, а обработчик без ошибки")
		}
		want := []string{answer("Сервер встречи временно недоступен")}
		if got := a.take(); !slices.Equal(got, want) {
			t.Fatalf("вызовы Bot API %v, ждали %v", got, want)
		}
	})
}

func TestStalledCoreIsStillAnswered(t *testing.T) {
	// Ядро молчит: смена статуса ждёт не дольше своего срока, и ответу на нажатие хватает времени из 10 с обработчика.
	c, coreClient := newCore(t)
	c.set(func(c *fakeCore) { c.stall = true })
	a, apiClient := newAPI(t)
	handler := callback(coreClient, apiClient, 100*time.Millisecond)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := handler(ctx, press("open", ownerChatID)); err == nil {
		t.Fatal("ядро промолчало, а обработчик без ошибки")
	}
	if want, got := []string{answer("Сервер встречи временно недоступен")}, a.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы Bot API %v, ждали %v", got, want)
	}
}

func TestCallWaitFitsThreeCallsInHandlerTime(t *testing.T) {
	// Опрос даёт обработчику 10 с (poller.handleWait): ядро, правка кнопок и ответ на нажатие — втроём.
	if callWait <= 0 || 3*callWait >= 10*time.Second {
		t.Fatalf("срок шага %s: три шага не укладываются в 10 с обработчика", callWait)
	}
}

func TestErrorsCarryNoPrivateText(t *testing.T) {
	// Опрос пишет текст ошибки обработчика в журнал, Run — текст ошибки круга: в них ни текста обращений, ни имён,
	// ни чатов, ни токена с секретом.
	rt := newRelayTest(t, entry(1))
	rt.core.set(func(c *fakeCore) { c.markDown = true })
	_, markErr := rt.relay.Deliver(t.Context())
	p := newPressTest(t)
	p.core.set(func(c *fakeCore) { c.missing[ticketID] = true })
	p.api.respond = func(string, map[string]any) string { return refusal }
	pressErr := p.handler(t.Context(), press("done", ownerChatID))
	for _, err := range []error{markErr, pressErr} {
		if err == nil {
			t.Fatal("ждали ошибку")
		}
		for _, hidden := range []string{"Обращение 1", ownerChat, "Владелец", token, secret} {
			if strings.Contains(err.Error(), hidden) {
				t.Fatalf("в тексте ошибки %q: %v", hidden, err)
			}
		}
	}
}
