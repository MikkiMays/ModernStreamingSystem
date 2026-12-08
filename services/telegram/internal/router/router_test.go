package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
)

const (
	token   = "123:SECRET-token"
	miniApp = "https://cord.online/tg"
	// groupID, chatTitle — беседа, куда добавляют бота. Название — чтобы проверить, что оно не уходит ни в журнал,
	// ни в текст ошибки.
	groupID   int64 = -1001234567890
	chatTitle       = "Тайная беседа"
)

// Люди вымышленные: настоящие id проверяющих живут только в `.local/telegram-online.env`. Имена и ники — чтобы
// проверить, что они не попадают ни в журнал, ни в текст ошибки.
var (
	tester = botapi.User{ID: 1001, FirstName: "Проверяющая", Username: "tester_fake", LanguageCode: "ru"}
	other  = botapi.User{ID: 2002, FirstName: "Незнакомец", LastName: "Тайный", Username: "stranger_fake",
		LanguageCode: "ru"}
)

// Тексты бота — дословно из плана (задача 7).
const (
	farewellRU = "Cord в Telegram скоро. Пока бот работает только у проверяющих — загляните чуть позже."
	farewellEN = "Cord in Telegram is coming soon. For now the bot works only for testers — check back a bit later."
	welcomeRU  = "Cord — встречи, игры и кино прямо в Telegram. Добавьте бота в беседу, и у неё появится своя встреча."
	welcomeEN  = "Cord — meetings, games and movies right in Telegram. Add the bot to a group and it gets its own " +
		"meeting."
	soonRU = "Cord в Telegram скоро — загляните чуть позже."
	soonEN = "Cord in Telegram is coming soon — check back a bit later."
)

// testers — список проверяющих до запуска: один, tester.
func testers() config.Config {
	return config.Config{Testers: map[int64]bool{tester.ID: true}, MiniAppURL: miniApp}
}

// harness — роутер с фальшивым Bot API и журналом в буфере. Методы из refuse отвечают этим отказом (код HTTP — его
// error_code), из stall — молчат, пока клиент не бросит запрос; прочие — `true`. support — заглушка обработчика
// кнопок поддержки (задача 8): запоминает нажатия и отвечает supportErr.
type harness struct {
	t       *testing.T
	api     *botapi.Client
	router  *Router
	journal bytes.Buffer

	mu         sync.Mutex
	calls      []string
	refuse     map[string]string
	stall      map[string]bool
	pressed    []*botapi.CallbackQuery
	supportErr error
}

func newHarness(t *testing.T, cfg config.Config) *harness {
	t.Helper()
	h := &harness{t: t, refuse: map[string]string{}, stall: map[string]bool{}}
	server := httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(server.Close)
	h.api = botapi.New(server.URL, token, server.Client())
	h.router = New(h.api, cfg, h.support, slog.New(slog.NewJSONHandler(&h.journal, nil)))
	return h
}

func (h *harness) serve(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/bot"+token {
		http.NotFound(w, r)
		return
	}
	method := path.Base(r.URL.Path)
	raw, _ := io.ReadAll(r.Body)
	h.mu.Lock()
	h.calls = append(h.calls, method+" "+canonical(h.t, raw))
	refusal, stall := h.refuse[method], h.stall[method]
	h.mu.Unlock()
	if stall {
		<-r.Context().Done()
		return
	}
	if refusal != "" {
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(refusal), &code)
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, refusal)
		return
	}
	_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
}

func (h *harness) support(_ context.Context, q *botapi.CallbackQuery) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.pressed = append(h.pressed, q)
	return h.supportErr
}

func (h *harness) handle(u botapi.Update) error {
	h.t.Helper()
	return h.router.Handle(h.t.Context(), u)
}

// take — вызовы Bot API с прошлого take: «метод JSON-параметров» с ключами по алфавиту.
func (h *harness) take() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	calls := h.calls
	h.calls = nil
	return calls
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

// send — ожидаемый sendMessage без кнопок.
func send(chatID int64, text string) string {
	out, _ := json.Marshal(map[string]any{"chat_id": chatID, "text": text})
	return "sendMessage " + string(out)
}

// leave — ожидаемый leaveChat.
func leave(chatID int64) string {
	return "leaveChat " + `{"chat_id":` + strconv.FormatInt(chatID, 10) + `}`
}

// welcome — ожидаемое приветствие проверяющему: текст и ровно одна кнопка Mini App — без пустых style,
// icon_custom_emoji_id, url и callback_data.
func welcome(chatID int64, text, button string) string {
	return "sendMessage " + `{"chat_id":` + strconv.FormatInt(chatID, 10) + `,"reply_markup":{"inline_keyboard":` +
		`[[{"text":"` + button + `","web_app":{"url":"` + miniApp + `"}}]]},"text":"` + text + `"}`
}

// membership — статус бота в беседе chatType сменился с was на now; сделал это by.
func membership(chatType, was, now string, by botapi.User) botapi.Update {
	return membershipOf(chatType, botapi.ChatMember{Status: was}, botapi.ChatMember{Status: now}, by)
}

// membershipOf — положение бота в беседе chatType сменилось с was на now; сделал это by.
func membershipOf(chatType string, was, now botapi.ChatMember, by botapi.User) botapi.Update {
	return botapi.Update{UpdateID: 7, MyChatMember: &botapi.ChatMemberUpdated{
		Chat:          botapi.Chat{ID: groupID, Type: chatType, Title: chatTitle},
		From:          by,
		OldChatMember: was,
		NewChatMember: now,
	}}
}

// restricted — бот под ограничением: в беседе (inChat) или уже вне её — ограничение переживает выход.
func restricted(inChat bool) botapi.ChatMember {
	return botapi.ChatMember{Status: "restricted", IsMember: inChat}
}

// private — сообщение text в личку бота от by.
func private(text string, by botapi.User) botapi.Update {
	return botapi.Update{UpdateID: 8, Message: &botapi.Message{
		MessageID: 1, Chat: botapi.Chat{ID: by.ID, Type: "private"}, From: &by, Text: text,
	}}
}

// inGroup — сообщение text от by в беседе.
func inGroup(text string, by botapi.User) botapi.Update {
	return botapi.Update{UpdateID: 9, Message: &botapi.Message{
		MessageID: 2, Chat: botapi.Chat{ID: groupID, Type: "supergroup", Title: chatTitle}, From: &by, Text: text,
	}}
}

// press — нажатие кнопки с данными data.
func press(data string, by botapi.User) botapi.Update {
	return botapi.Update{UpdateID: 10, CallbackQuery: &botapi.CallbackQuery{ID: "query-1", From: by, Data: data}}
}

// speaking — тот же человек с другим языком Telegram.
func speaking(u botapi.User, language string) botapi.User {
	u.LanguageCode = language
	return u
}

func TestNonTesterAddsBotBotLeaves(t *testing.T) {
	for _, c := range []struct{ chatType, was, now string }{
		{"group", "left", "member"},
		{"supergroup", "left", "member"},
		{"supergroup", "kicked", "administrator"},
		{"group", "left", "administrator"},
	} {
		t.Run(c.chatType+":"+c.was+"→"+c.now, func(t *testing.T) {
			h := newHarness(t, testers())
			if err := h.handle(membership(c.chatType, c.was, c.now, other)); err != nil {
				t.Fatalf("Handle: %v", err)
			}
			want := []string{send(groupID, farewellRU), leave(groupID)}
			if got := h.take(); !slices.Equal(got, want) {
				t.Fatalf("вызовы:\n%v\nждали:\n%v", got, want)
			}
		})
	}
}

func TestRestrictedBotReAddedIsJoining(t *testing.T) {
	// Ограничение в супергруппе переживает выход: бота, которого раньше ограничили, добавили снова — это вход, хотя
	// старый статус не left и не kicked, а restricted (is_member: false).
	for name, now := range map[string]botapi.ChatMember{
		"restricted(вне)→member":               {Status: "member"},
		"restricted(вне)→restricted(в беседе)": restricted(true),
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, testers())
			if err := h.handle(membershipOf("supergroup", restricted(false), now, other)); err != nil {
				t.Fatalf("Handle: %v", err)
			}
			want := []string{send(groupID, farewellRU), leave(groupID)}
			if got := h.take(); !slices.Equal(got, want) {
				t.Fatalf("не проверяющий: вызовы:\n%v\nждали:\n%v", got, want)
			}
			if err := h.handle(membershipOf("supergroup", restricted(false), now, tester)); err != nil {
				t.Fatalf("Handle: %v", err)
			}
			if got := h.take(); len(got) != 0 {
				t.Fatalf("проверяющий: вызовы %v, ждали 0", got)
			}
		})
	}
}

func TestTesterAddsBotBotStaysSilent(t *testing.T) {
	h := newHarness(t, testers())
	for _, u := range []botapi.Update{
		membership("supergroup", "left", "member", tester),
		membership("group", "kicked", "administrator", tester),
		membership("channel", "left", "administrator", tester),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("бота добавил проверяющий — вызовы %v, ждали 0", got)
	}
}

func TestPublicLetsEveryoneIn(t *testing.T) {
	// TELEGRAM_PUBLIC: бот остаётся у всех и приветствует всех, даже при пустом списке проверяющих.
	h := newHarness(t, config.Config{Public: true, MiniAppURL: miniApp})
	if err := h.handle(membership("supergroup", "left", "member", other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("при TELEGRAM_PUBLIC бота добавили — вызовы %v, ждали 0", got)
	}
	if err := h.handle(private("/start", other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	want := []string{welcome(other.ID, welcomeRU, "Открыть Cord")}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("при TELEGRAM_PUBLIC /start:\n%v\nждали:\n%v", got, want)
	}
}

func TestChannelLeaveWithoutMessage(t *testing.T) {
	h := newHarness(t, testers())
	if err := h.handle(membership("channel", "left", "administrator", other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	want := []string{leave(groupID)}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("канал: вызовы %v, ждали только %v", got, want)
	}
}

func TestStartForTesterHasWebAppButton(t *testing.T) {
	h := newHarness(t, testers())
	if err := h.handle(private("/start", tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	want := []string{welcome(tester.ID, welcomeRU, "Открыть Cord")}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("/start проверяющего:\n%v\nждали:\n%v", got, want)
	}
}

func TestStartWithParameterOrBotName(t *testing.T) {
	// `/start <код>` — по ссылке t.me/…?start=; `/start@cord_online_bot` — команда из меню с именем бота.
	h := newHarness(t, testers())
	for _, text := range []string{"/start k-abc123", "/start@cord_online_bot", "/start@cord_online_bot k-abc123"} {
		if err := h.handle(private(text, tester)); err != nil {
			t.Fatalf("Handle(%q): %v", text, err)
		}
		want := []string{welcome(tester.ID, welcomeRU, "Открыть Cord")}
		if got := h.take(); !slices.Equal(got, want) {
			t.Fatalf("%q:\n%v\nждали:\n%v", text, got, want)
		}
	}
}

func TestStartForOthersHasNoButtons(t *testing.T) {
	h := newHarness(t, testers())
	if err := h.handle(private("/start", other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	want := []string{send(other.ID, soonRU)}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("/start не проверяющего:\n%v\nждали (без reply_markup):\n%v", got, want)
	}
}

func TestEnglishForOtherLanguages(t *testing.T) {
	h := newHarness(t, testers())
	german, testerDE := speaking(other, "de"), speaking(tester, "de")
	steps := []struct {
		update botapi.Update
		want   []string
	}{
		{membership("supergroup", "left", "member", german), []string{send(groupID, farewellEN), leave(groupID)}},
		{private("/start", testerDE), []string{welcome(tester.ID, welcomeEN, "Open Cord")}},
		{private("/start", german), []string{send(other.ID, soonEN)}},
	}
	for _, step := range steps {
		if err := h.handle(step.update); err != nil {
			t.Fatalf("Handle: %v", err)
		}
		if got := h.take(); !slices.Equal(got, step.want) {
			t.Fatalf("language_code de:\n%v\nждали:\n%v", got, step.want)
		}
	}
}

func TestNeighbourLanguagesGetRussian(t *testing.T) {
	h := newHarness(t, testers())
	for language, text := range map[string]string{
		"ru": soonRU, "ru-RU": soonRU, "uk": soonRU, "be": soonRU, "kk": soonRU,
		"en": soonEN, "en-US": soonEN, "pt-br": soonEN, "": soonEN,
	} {
		if err := h.handle(private("/start", speaking(other, language))); err != nil {
			t.Fatalf("Handle: %v", err)
		}
		want := []string{send(other.ID, text)}
		if got := h.take(); !slices.Equal(got, want) {
			t.Fatalf("language_code %q:\n%v\nждали:\n%v", language, got, want)
		}
	}
}

func TestBotWasRemovedIsIgnored(t *testing.T) {
	h := newHarness(t, testers())
	for _, u := range []botapi.Update{
		membership("supergroup", "member", "left", other),
		membership("supergroup", "administrator", "left", other),
		membership("group", "member", "kicked", other),
		membership("channel", "administrator", "left", other),
		membershipOf("supergroup", restricted(true), botapi.ChatMember{Status: "left"}, other),
		membershipOf("supergroup", restricted(true), restricted(false), other),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("бота удалили — вызовы %v, ждали 0", got)
	}
}

func TestOnlyJoiningCounts(t *testing.T) {
	// Бот уже в беседе (его добавил проверяющий): повышение и понижение — не вход, бот не уходит. Личка: человек
	// заблокировал или разблокировал бота — это не беседа.
	h := newHarness(t, testers())
	for _, u := range []botapi.Update{
		membership("supergroup", "member", "administrator", other),
		membership("supergroup", "administrator", "member", other),
		membershipOf("supergroup", botapi.ChatMember{Status: "member"}, restricted(true), other),
		membershipOf("supergroup", restricted(true), botapi.ChatMember{Status: "member"}, other),
		membershipOf("supergroup", restricted(true), botapi.ChatMember{Status: "administrator"}, other),
		membership("private", "kicked", "member", other),
		membership("private", "member", "kicked", other),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("не вход бота в беседу — вызовы %v, ждали 0", got)
	}
}

func TestGroupTextIsIgnored(t *testing.T) {
	h := newHarness(t, testers())
	texts := []string{"/start", "/start@cord_online_bot", "секретный текст беседы"}
	for _, text := range texts {
		for _, by := range []botapi.User{tester, other} {
			if err := h.handle(inGroup(text, by)); err != nil {
				t.Fatalf("Handle(%q): %v", text, err)
			}
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("сообщения беседы — вызовы %v, ждали 0", got)
	}
	for _, text := range texts {
		if strings.Contains(h.journal.String(), text) {
			t.Fatalf("текст сообщения %q в журнале: %s", text, h.journal.String())
		}
	}
}

func TestOtherPrivateTextIsIgnored(t *testing.T) {
	h := newHarness(t, testers())
	for _, text := range []string{"привет", "/help", "/startgroup", "start", "скажи /start", ""} {
		for _, by := range []botapi.User{tester, other} {
			if err := h.handle(private(text, by)); err != nil {
				t.Fatalf("Handle(%q): %v", text, err)
			}
		}
	}
	// Личка без отправителя и пустое обновление — тоже молча, без паники.
	noSender := private("/start", tester)
	noSender.Message.From = nil
	for _, u := range []botapi.Update{noSender, {UpdateID: 11}} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("не /start в личке — вызовы %v, ждали 0", got)
	}
}

func TestSupportButtonGoesToHandler(t *testing.T) {
	h := newHarness(t, testers())
	h.supportErr = errors.New("ядро не ответило")
	u := press("support:0b6c2f4e-1a2b-4c3d-8e9f-001122334455:done", tester)
	if err := h.handle(u); !errors.Is(err, h.supportErr) {
		t.Fatalf("Handle = %v, ждали ошибку обработчика поддержки как есть", err)
	}
	if len(h.pressed) != 1 || h.pressed[0] != u.CallbackQuery {
		t.Fatalf("обработчик поддержки получил %v, ждали само нажатие", h.pressed)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("кнопку поддержки отвечает её обработчик, а роутер звал %v", got)
	}
}

func TestOtherButtonIsAnsweredSilently(t *testing.T) {
	h := newHarness(t, testers())
	for _, data := range []string{"menu", "", "support"} {
		if err := h.handle(press(data, other)); err != nil {
			t.Fatalf("Handle(%q): %v", data, err)
		}
		want := []string{`answerCallbackQuery {"callback_query_id":"query-1"}`}
		if got := h.take(); !slices.Equal(got, want) {
			t.Fatalf("кнопка %q: вызовы %v, ждали %v — ответ без текста", data, got, want)
		}
	}
	if len(h.pressed) != 0 {
		t.Fatalf("чужая кнопка ушла обработчику поддержки: %v", h.pressed)
	}
}

func TestSupportButtonWithoutHandlerIsAnswered(t *testing.T) {
	// Пока обработчика поддержки нет (nil), нажатие не висит у человека «часиками»: ответ без текста.
	h := newHarness(t, testers())
	h.router = New(h.api, testers(), nil, slog.New(slog.NewJSONHandler(&h.journal, nil)))
	if err := h.handle(press("support:0b6c2f4e-1a2b-4c3d-8e9f-001122334455:open", tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	want := []string{`answerCallbackQuery {"callback_query_id":"query-1"}`}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы %v, ждали %v", got, want)
	}
}

func TestFarewellRefusedStillLeaves(t *testing.T) {
	// В беседе боту запрещено писать — прощания нет, но выйти он обязан.
	h := newHarness(t, testers())
	h.refuse["sendMessage"] = `{"ok":false,"error_code":400,` +
		`"description":"Bad Request: not enough rights to send text messages to the chat"}`
	err := h.handle(membership("supergroup", "left", "member", other))
	if err == nil || !strings.Contains(err.Error(), "sendMessage") {
		t.Fatalf("Handle = %v, ждали ошибку sendMessage", err)
	}
	want := []string{send(groupID, farewellRU), leave(groupID)}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы %v, ждали %v — выход и после отказа в прощании", got, want)
	}
}

func TestFarewellStallStillLeaves(t *testing.T) {
	// Telegram не отвечает на прощание: оно ждёт не дольше своего срока, и выходу хватает времени из 10 с
	// обработчика.
	h := newHarness(t, testers())
	h.router.wait = 100 * time.Millisecond
	h.stall["sendMessage"] = true
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	err := h.router.Handle(ctx, membership("supergroup", "left", "member", other))
	if err == nil || !strings.Contains(err.Error(), "sendMessage") {
		t.Fatalf("Handle = %v, ждали ошибку sendMessage", err)
	}
	want := []string{send(groupID, farewellRU), leave(groupID)}
	if got := h.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы %v, ждали %v — зависшее прощание не съедает выход", got, want)
	}
}

func TestDefaultWaitFitsTwoCallsInHandlerTime(t *testing.T) {
	// Опрос даёт обработчику 10 с (poller.handleWait): прощание и выход должны уложиться вдвоём.
	r := New(nil, testers(), nil, nil)
	if r.wait <= 0 || 2*r.wait >= 10*time.Second {
		t.Fatalf("срок вызова %s: два вызова не укладываются в 10 с обработчика", r.wait)
	}
}

func TestJournalAndErrorsCarryNoPrivateText(t *testing.T) {
	// Опрос пишет текст ошибки обработчика в журнал: в нём не должно быть ни текста сообщений, ни имён, ни названий
	// бесед, ни id людей — только методы и отказы Telegram.
	h := newHarness(t, testers())
	kicked := `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the supergroup chat"}`
	for _, method := range []string{"sendMessage", "leaveChat", "answerCallbackQuery"} {
		h.refuse[method] = kicked
	}
	var errs []error
	for _, u := range []botapi.Update{
		membership("supergroup", "left", "member", other),
		membership("supergroup", "left", "member", tester),
		private("/start k-секретный-код", other),
		private("/start k-секретный-код", tester),
		inGroup("секретный текст беседы", other),
		press("menu", other),
	} {
		if err := h.handle(u); err != nil {
			errs = append(errs, err)
		}
	}
	if len(errs) != 4 {
		t.Fatalf("ошибок %d (%v), ждали 4: прощание и выход, два /start, кнопка", len(errs), errs)
	}
	hidden := []string{chatTitle, "секретный", other.FirstName, other.LastName, other.Username, tester.FirstName,
		tester.Username, strconv.FormatInt(other.ID, 10), strconv.FormatInt(tester.ID, 10), token}
	for _, err := range errs {
		for _, word := range hidden {
			if strings.Contains(err.Error(), word) {
				t.Fatalf("в тексте ошибки %q: %v", word, err)
			}
		}
	}
	for _, word := range hidden {
		if strings.Contains(h.journal.String(), word) {
			t.Fatalf("в журнале %q: %s", word, h.journal.String())
		}
	}
}
