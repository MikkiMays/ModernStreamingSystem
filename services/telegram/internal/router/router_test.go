package router

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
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
	"sync/atomic"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/api"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
	"github.com/jackc/pgx/v5"
)

const (
	token   = "123:SECRET-token"
	miniApp = "https://cord.online/tg"
	// groupID, chatTitle — беседа, куда добавляют бота. Название — чтобы проверить, что оно не уходит ни в журнал,
	// ни в текст ошибки.
	groupID   int64 = -1001234567890
	chatTitle       = "Тайная беседа"
	// botID — номер бота из getMe; doorID — номер сообщения двери, что отвечает фальшивый Telegram.
	botID  int64 = 8000000001
	doorID int64 = 42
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

// addToGroup — ссылка «Добавить Cord в беседу» — дословно из плана (шаг 2, задача 6): выбор беседы, бот — админом с
// правами закрепа, тем и управления беседой, затем `/start cord` в беседе.
const addToGroup = "https://t.me/cord_online_bot?startgroup=cord&admin=pin_messages+manage_topics+manage_chat"

// testers — список проверяющих до запуска: один, tester.
func testers() config.Config {
	return config.Config{Testers: map[int64]bool{tester.ID: true}, MiniAppURL: miniApp}
}

// harness — роутер с фальшивым Bot API и журналом в буфере. Методы из refuse отвечают этим отказом (код HTTP — его
// error_code), из stall — молчат, пока клиент не бросит запрос, из answers — этим result; прочие — `true`. support —
// заглушка обработчика кнопок поддержки (задача 8): запоминает нажатия и отвечает supportErr. Службы мест нет (шаг 1),
// пока её не подключит withPlaces.
type harness struct {
	t       *testing.T
	api     *botapi.Client
	router  *Router
	journal bytes.Buffer

	mu         sync.Mutex
	calls      []string
	refuse     map[string]string
	stall      map[string]bool
	answers    map[string]string
	pressed    []*botapi.CallbackQuery
	supportErr error
	// places — служба мест роутера (withPlaces); nil — её нет.
	places *places.Service
	// address — база учёта (withPlaces); пусто — её нет.
	address string
}

func newHarness(t *testing.T, cfg config.Config) *harness {
	t.Helper()
	h := &harness{t: t, refuse: map[string]string{}, stall: map[string]bool{}, answers: map[string]string{}}
	server := httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(server.Close)
	h.api = botapi.New(server.URL, token, server.Client())
	h.router = New(h.api, cfg, h.support, nil, slog.New(slog.NewJSONHandler(&h.journal, nil)))
	return h
}

// withPlaces — тот же роутер со службой мест на своей базе (без TELEGRAM_TEST_DATABASE_URL тест пропускается);
// sendMessage отвечает сообщением doorID.
func (h *harness) withPlaces(cfg config.Config) *store.Store {
	h.t.Helper()
	h.address = storetest.Database(h.t)
	st, err := store.Open(h.t.Context(), h.address)
	if err != nil {
		h.t.Fatalf("Open: %v", err)
	}
	h.t.Cleanup(st.Close)
	if err := st.Migrate(h.t.Context()); err != nil {
		h.t.Fatalf("Migrate: %v", err)
	}
	h.answers["sendMessage"] = `{"message_id":` + strconv.FormatInt(doorID, 10) + `,"date":1,"chat":{"id":` +
		strconv.FormatInt(groupID, 10) + `,"type":"supergroup"}}`
	log := slog.New(slog.NewJSONHandler(&h.journal, nil))
	service := places.New(h.api, st, botapi.User{ID: botID, IsBot: true, Username: "cord_online_bot"}, log)
	h.places = service
	h.router = New(h.api, cfg, h.support, service, log)
	return st
}

// withBotName — тот же роутер со службой мест без базы: приветствию в личке от неё нужно только имя бота
// (BotUsername). События бесед такому роутеру не слать — учёта нет.
func (h *harness) withBotName(cfg config.Config) {
	h.t.Helper()
	log := slog.New(slog.NewJSONHandler(&h.journal, nil))
	service := places.New(h.api, nil, botapi.User{ID: botID, IsBot: true, Username: "cord_online_bot"}, log)
	h.router = New(h.api, cfg, h.support, service, log)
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
	h.mu.Lock()
	result := h.answers[method]
	h.mu.Unlock()
	if result != "" {
		_, _ = io.WriteString(w, `{"ok":true,"result":`+result+`}`)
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

// welcomeAdd — ожидаемое приветствие проверяющему при службе мест: первой строкой кнопка Mini App, второй — ссылка add
// «Добавить Cord в беседу» (addToGroup). `&` в ссылке — как его пишет encoding/json (\u0026), так же, как canonical.
func welcomeAdd(chatID int64, text, open, add string) string {
	out, _ := json.Marshal(map[string]any{
		"chat_id": chatID,
		"reply_markup": map[string]any{"inline_keyboard": [][]map[string]any{
			{{"text": open, "web_app": map[string]any{"url": miniApp}}},
			{{"text": add, "url": addToGroup}},
		}},
		"text": text,
	})
	return "sendMessage " + string(out)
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

func TestStartForTesterHasAddToGroupButton(t *testing.T) {
	// Со службой мест (имя бота из getMe) приветствие проверяющему — двумя строками: «Открыть Cord» и ссылка
	// startgroup. Прочим — «скоро», без кнопок. Без службы мест (шаг 1) — одна кнопка (TestStartForTesterHasWebAppButton).
	h := newHarness(t, testers())
	h.withBotName(testers())
	for _, c := range []struct {
		update botapi.Update
		want   string
	}{
		{private("/start", tester), welcomeAdd(tester.ID, welcomeRU, "Открыть Cord", "Добавить Cord в беседу")},
		{private("/cord", tester), welcomeAdd(tester.ID, welcomeRU, "Открыть Cord", "Добавить Cord в беседу")},
		{private("/start", speaking(tester, "de")), welcomeAdd(tester.ID, welcomeEN, "Open Cord",
			"Add Cord to a group")},
		{private("/start", other), send(other.ID, soonRU)},
	} {
		if err := h.handle(c.update); err != nil {
			t.Fatalf("Handle: %v", err)
		}
		if got := h.take(); len(got) != 1 || got[0] != c.want {
			t.Fatalf("%q от %d:\n%v\nждали:\n%v", c.update.Message.Text, c.update.Message.From.ID, got, c.want)
		}
	}

	// Вторая строка — точно: одна кнопка-ссылка, без web_app, style и иконки.
	if err := h.handle(private("/start", tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	got := h.take()
	if len(got) != 1 {
		t.Fatalf("вызовы %v; ждали одно приветствие", got)
	}
	var sent struct {
		ReplyMarkup struct {
			InlineKeyboard [][]map[string]any `json:"inline_keyboard"`
		} `json:"reply_markup"`
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(got[0], "sendMessage ")), &sent); err != nil {
		t.Fatalf("приветствие не разобрано: %v", err)
	}
	rows := sent.ReplyMarkup.InlineKeyboard
	want := map[string]any{"text": "Добавить Cord в беседу", "url": addToGroup}
	if len(rows) != 2 || len(rows[1]) != 1 || len(rows[1][0]) != len(want) || rows[1][0]["text"] != want["text"] ||
		rows[1][0]["url"] != want["url"] {
		t.Fatalf("строки кнопок %v; второй ждали [%v]", rows, want)
	}
}

func TestStartCordInGroupIsSilent(t *testing.T) {
	// Ссылка «Добавить Cord в беседу» (startgroup=cord) добавляет бота и шлёт в беседу `/start@<бот> cord`: ответа на
	// неё нет — дверь ставит учёт беседы (Joined или, если команда пришла раньше my_chat_member, ленивый учёт по
	// сообщению проверяющего), приветствия лички в беседе не бывает.
	texts := []string{"/start cord", "/start@cord_online_bot cord", "/start@cord_online_bot"}
	t.Run("без службы мест", func(t *testing.T) {
		h := newHarness(t, testers())
		for _, text := range texts {
			for _, by := range []botapi.User{tester, other} {
				if err := h.handle(inGroup(text, by)); err != nil {
					t.Fatalf("Handle(%q): %v", text, err)
				}
			}
		}
		if got := h.take(); len(got) != 0 {
			t.Fatalf("/start в беседе — вызовы %v; ждали 0", got)
		}
	})
	t.Run("со службой мест", func(t *testing.T) {
		h := newHarness(t, testers())
		h.withPlaces(testers())
		h.answers["getChat"] = `{"id":` + strconv.FormatInt(groupID, 10) + `,"type":"supergroup","title":"` +
			chatTitle + `","accent_color_id":1,"max_reaction_count":11}`
		h.answers["getChatMember"] = `{"status":"administrator","user":{"id":` + strconv.FormatInt(botID, 10) +
			`,"is_bot":true,"first_name":"Cord"},"can_be_edited":false,"can_pin_messages":true}`

		// `/start cord` раньше my_chat_member: одна дверь (не приветствие) и её закреп.
		if err := h.handle(inGroup("/start@cord_online_bot cord", tester)); err != nil {
			t.Fatalf("Handle: %v", err)
		}
		got := h.take()
		if len(got) != 4 || !strings.HasPrefix(got[2], "sendMessage ") || !strings.Contains(got[2], "startapp=p") ||
			strings.Contains(got[2], "web_app") || !strings.HasPrefix(got[3], "pinChatMessage ") {
			t.Fatalf("/start cord до my_chat_member — вызовы %v; ждали учёт беседы, дверь и закреп", got)
		}
		// my_chat_member следом и новые `/start` в беседе — ни второй двери, ни ответа.
		if err := h.handle(membershipOf("supergroup", botapi.ChatMember{Status: "left"},
			botapi.ChatMember{Status: "administrator", CanPinMessages: true}, tester)); err != nil {
			t.Fatalf("Handle: %v", err)
		}
		for _, text := range texts {
			for _, by := range []botapi.User{tester, other} {
				if err := h.handle(inGroup(text, by)); err != nil {
					t.Fatalf("Handle(%q): %v", text, err)
				}
			}
		}
		if got := h.take(); len(got) != 0 {
			t.Fatalf("my_chat_member и /start в беседе — вызовы %v; ждали 0", got)
		}
	})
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
	h.router = New(h.api, testers(), nil, nil, slog.New(slog.NewJSONHandler(&h.journal, nil)))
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
	r := New(nil, testers(), nil, nil, nil)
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

func TestChatEventsReachPlaces(t *testing.T) {
	// Служба мест получает события бесед только после проверки проверяющих: беседа, куда бота добавил не проверяющий,
	// не учитывается.
	h := newHarness(t, testers())
	st := h.withPlaces(testers())
	chat := func() (store.Chat, bool) {
		t.Helper()
		got, found, err := st.ChatByID(t.Context(), groupID)
		if err != nil {
			t.Fatalf("ChatByID: %v", err)
		}
		return got, found
	}

	for _, u := range []botapi.Update{
		membership("supergroup", "left", "member", other),
		membership("supergroup", "member", "left", other),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got, want := h.take(), []string{send(groupID, farewellRU), leave(groupID)}; !slices.Equal(got, want) {
		t.Fatalf("не проверяющий: вызовы:\n%v\nждали:\n%v", got, want)
	}
	if got, found := chat(); found {
		t.Fatalf("беседа не проверяющего в учёте: %+v", got)
	}

	// Проверяющий добавил: беседа в учёте, дверь (без права закрепа — без закрепа).
	if err := h.handle(membership("supergroup", "left", "member", tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	got := h.take()
	if len(got) != 1 || !strings.HasPrefix(got[0], "sendMessage ") ||
		!strings.Contains(got[0], `"url":"https://t.me/cord_online_bot?startapp=p`) {
		t.Fatalf("проверяющий добавил: вызовы %v; ждали дверь", got)
	}
	if got, found := chat(); !found || got.Status != "active" || got.AddedBy != tester.ID {
		t.Fatalf("беседа %+v (%v); ждали active, добавил проверяющий", got, found)
	}

	// Повысили с правом закрепа — подсказка о правах из двери уходит, дверь закрепляется.
	promoted := membershipOf("supergroup", botapi.ChatMember{Status: "member"},
		botapi.ChatMember{Status: "administrator", CanPinMessages: true}, other)
	if err := h.handle(promoted); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	pinned := `pinChatMessage {"chat_id":` + strconv.FormatInt(groupID, 10) +
		`,"disable_notification":true,"message_id":` + strconv.FormatInt(doorID, 10) + `}`
	if got = h.take(); len(got) != 2 || !strings.HasPrefix(got[0], "editMessageText ") ||
		strings.Contains(got[0], "администратором") || got[1] != pinned {
		t.Fatalf("повышение: вызовы %v; ждали правку двери без подсказки и %s", got, pinned)
	}

	// Сообщение в беседе — учёт: новое название.
	renamed := inGroup("секретный текст беседы", other)
	renamed.Message.Chat.Title = "Новое имя"
	if err := h.handle(renamed); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got, _ := chat(); got.Title != "Новое имя" {
		t.Fatalf("после сообщения название %q; ждали «Новое имя»", got.Title)
	}

	// Бота удалили — беседа ушла; личка (человек заблокировал бота) — не беседа.
	for _, u := range []botapi.Update{
		membership("supergroup", "administrator", "kicked", other),
		membership("private", "member", "kicked", other),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("сообщение, удаление и личка — вызовы %v; ждали 0", got)
	}
	if got, _ := chat(); got.Status != "left" {
		t.Fatalf("после удаления беседа %+v; ждали left", got)
	}
}

func TestUnknownChatOnlyFromTester(t *testing.T) {
	// Беседа, которой нет в учёте, учитывается по сообщению только того, кто вправе привести бота: не проверяющий
	// добавил бота по ссылке startgroup, и `/start@бот cord` пришёл раньше my_chat_member — ни getChat, ни двери.
	h := newHarness(t, testers())
	st := h.withPlaces(testers())
	h.answers["getChat"] = `{"id":` + strconv.FormatInt(groupID, 10) + `,"type":"supergroup","title":"` +
		chatTitle + `","accent_color_id":1,"max_reaction_count":11}`
	h.answers["getChatMember"] = `{"status":"administrator","user":{"id":` + strconv.FormatInt(botID, 10) +
		`,"is_bot":true,"first_name":"Cord"},"can_be_edited":false,"can_pin_messages":true}`

	if err := h.handle(inGroup("/start@cord_online_bot cord", other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("/start cord не от проверяющего — вызовы %v; ждали 0", got)
	}
	if _, found, err := st.ChatByID(t.Context(), groupID); err != nil || found {
		t.Fatalf("беседа учтена по сообщению не проверяющего: %v, %v", found, err)
	}

	if err := h.handle(inGroup("/start@cord_online_bot cord", tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	var methods []string
	for _, call := range h.take() {
		method, _, _ := strings.Cut(call, " ")
		methods = append(methods, method)
	}
	if want := []string{"getChat", "getChatMember", "sendMessage", "pinChatMessage"}; !slices.Equal(methods, want) {
		t.Fatalf("/start cord от проверяющего — вызовы %v; ждали %v", methods, want)
	}
	if got, found, err := st.ChatByID(t.Context(), groupID); err != nil || !found || got.Status != "active" {
		t.Fatalf("беседа %+v (%v, %v); ждали active", got, found, err)
	}
}

func TestLeftChatRevivedOnlyByTester(t *testing.T) {
	// Проверяющий добавил бота, бота удалили, не проверяющий добавил снова, а leaveChat сорвался: бот в беседе, что в
	// учёте `left`. Повысил его не проверяющий — беседа не оживает, двери нет; проверяющий — оживает, дверь новая.
	h := newHarness(t, testers())
	st := h.withPlaces(testers())
	for _, u := range []botapi.Update{
		membership("supergroup", "left", "member", tester),
		membership("supergroup", "member", "kicked", other),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	h.take()
	h.refuse["leaveChat"] = `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	if err := h.handle(membership("supergroup", "left", "member", other)); err == nil {
		t.Fatal("leaveChat сорвался — ждали ошибку")
	}
	if got, want := h.take(), []string{send(groupID, farewellRU), leave(groupID)}; !slices.Equal(got, want) {
		t.Fatalf("не проверяющий добавил снова — вызовы %v; ждали %v", got, want)
	}

	promoted := func(by botapi.User) botapi.Update {
		return membershipOf("supergroup", botapi.ChatMember{Status: "member"},
			botapi.ChatMember{Status: "administrator", CanPinMessages: true}, by)
	}
	if err := h.handle(promoted(other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("повысил не проверяющий — вызовы %v; ждали 0", got)
	}
	if got, _, err := st.ChatByID(t.Context(), groupID); err != nil || got.Status != "left" {
		t.Fatalf("беседа %+v (%v); ждали left", got, err)
	}

	if err := h.handle(promoted(tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	var methods []string
	for _, call := range h.take() {
		method, _, _ := strings.Cut(call, " ")
		methods = append(methods, method)
	}
	if want := []string{"sendMessage", "pinChatMessage"}; !slices.Equal(methods, want) {
		t.Fatalf("повысил проверяющий — вызовы %v; ждали %v", methods, want)
	}
	if got, _, err := st.ChatByID(t.Context(), groupID); err != nil || got.Status != "active" {
		t.Fatalf("беседа %+v (%v); ждали active", got, err)
	}
}

func TestCordInPrivateIsStart(t *testing.T) {
	// В личке /cord — как /start: проверяющему приветствие с кнопкой Mini App, прочим — «скоро». `/cordx` — не она.
	h := newHarness(t, testers())
	greeting := []string{welcome(tester.ID, welcomeRU, "Открыть Cord")}
	for _, c := range []struct {
		text string
		by   botapi.User
		want []string
	}{
		{"/cord", tester, greeting},
		{"/cord@cord_online_bot", tester, greeting},
		{"/cord хвост", tester, greeting},
		{"/cord", other, []string{send(other.ID, soonRU)}},
		{"/cordx", tester, nil},
		{"/cordx", other, nil},
	} {
		if err := h.handle(private(c.text, c.by)); err != nil {
			t.Fatalf("Handle(%q): %v", c.text, err)
		}
		if got := h.take(); !slices.Equal(got, c.want) {
			t.Fatalf("%q от %d:\n%v\nждали:\n%v", c.text, c.by.ID, got, c.want)
		}
	}
}

func TestCordInGroupAnswersEphemerally(t *testing.T) {
	// /cord в беседе — `/cord`, `/cord@<имя бота>` (регистр имени любой), с хвостом: дверь места тому, кто спросил,
	// эфемерно — любому участнику беседы, где бот живёт, не только проверяющему. `/cordx`, команда другому боту,
	// /cord не в начале — молча. Беседы нет в учёте и спросил не проверяющий — молча и без учёта (Ruling 10).
	h := newHarness(t, testers())
	st := h.withPlaces(testers())
	cord := func(text string, by botapi.User) botapi.Update {
		u := inGroup(text, by)
		u.Message.MessageID, u.Message.EphemeralMessageID = 0, 77
		return u
	}

	if err := h.handle(cord("/cord", other)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("/cord в беседе не в учёте — вызовы %v; ждали 0", got)
	}
	if _, found, err := st.ChatByID(t.Context(), groupID); err != nil || found {
		t.Fatalf("беседа учтена по /cord не проверяющего: %v, %v", found, err)
	}

	if err := h.handle(membership("supergroup", "left", "member", tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.take()

	for _, text := range []string{"/cord", "/cord@cord_online_bot", "/cord@CORD_Online_Bot", "/cord хвост"} {
		if err := h.handle(cord(text, other)); err != nil {
			t.Fatalf("Handle(%q): %v", text, err)
		}
		got := h.take()
		if len(got) != 1 || !strings.HasPrefix(got[0], "sendMessage ") ||
			!strings.Contains(got[0], `"ephemeral_message_parameters":{"receiver_user_id":`+
				strconv.FormatInt(other.ID, 10)+`}`) ||
			!strings.Contains(got[0], `"reply_parameters":{"ephemeral_message_id":77}`) ||
			!strings.Contains(got[0], `startapp=p`) {
			t.Fatalf("%q: вызовы %v; ждали эфемерную дверь", text, got)
		}
	}
	for _, text := range []string{"/cordx", "/cord@other_bot", "скажи /cord", "/start"} {
		if err := h.handle(cord(text, other)); err != nil {
			t.Fatalf("Handle(%q): %v", text, err)
		}
		if got := h.take(); len(got) != 0 {
			t.Fatalf("%q — вызовы %v; ждали 0", text, got)
		}
	}
}

// Привязка по ссылке startgroup и выбор беседы (шаг 4б, задача 5).

// internalSecret — INTERNAL_SECRET API Mini App в тестах роутера: из него ключи хэшей кодов и отзыва.
const internalSecret = "router-test-internal-secret"

// bindRoom — встреча Cord, которую привязывают кодом.
const bindRoom = "0f8fad5b-d9cb-469f-a165-70867728950e"

// withBinding — роутер со службой мест (withPlaces) привязывает встречи по `/start@бот k…` настоящим API Mini App
// (api.API.Redeem) на том же учёте; ядра нет — флагов и названия встречи служба мест не ставит. Telegram о любом
// человеке и о боте отвечает «администратор с правом закрепа». Возвращает учёт.
func (h *harness) withBinding() *store.Store {
	h.t.Helper()
	st := h.withPlaces(testers())
	h.answers["getChat"] = `{"id":` + strconv.FormatInt(groupID, 10) + `,"type":"supergroup","title":"` +
		chatTitle + `","accent_color_id":1,"max_reaction_count":11}`
	h.answers["getChatMember"] = `{"status":"administrator","user":{"id":` + strconv.FormatInt(botID, 10) +
		`,"is_bot":true,"first_name":"Cord"},"can_be_edited":false,"can_pin_messages":true}`
	app := api.New(api.Options{BotToken: config.Secret(token), InternalSecret: config.Secret(internalSecret),
		Log: slog.New(slog.NewJSONHandler(&h.journal, nil))})
	app.Attach(&api.Backend{Store: st, Members: webapp.NewMemberships(h.api, time.Now), Doors: h.places})
	h.router.Binds(app)
	return st
}

// issueCode — живой код привязки встречи bindRoom (10 минут): длинный, как его несёт ссылка startgroup.
func issueCode(t *testing.T, st *store.Store) string {
	t.Helper()
	long, _ := issueFor(t, st, bindRoom)
	return long
}

// issueFor — живой код привязки встречи room (10 минут): длинный и короткий, как их показывает панель Cord. Прежний
// живой код встречи отменён (IssueCode).
func issueFor(t *testing.T, st *store.Store, room string) (long, short string) {
	t.Helper()
	long, short = bindcode.New()
	canon, _, _ := bindcode.Parse(short)
	key := keys.Derive(internalSecret, keys.BindCode)
	if _, err := st.IssueCode(t.Context(), room, "Планёрка", bindcode.Hash(key, long, true),
		bindcode.Hash(key, canon, false), 10*time.Minute); err != nil {
		t.Fatalf("IssueCode: %v", err)
	}
	return long, short
}

// startgroup — `/start@cord_online_bot <param>` от by в беседе, отправленное at.
func startgroup(param string, by botapi.User, at time.Time) botapi.Update {
	u := inGroup("/start@cord_online_bot "+param, by)
	u.Message.Date = at.Unix()
	return u
}

// methods — методы вызовов calls по порядку.
func methods(calls []string) []string {
	var out []string
	for _, call := range calls {
		method, _, _ := strings.Cut(call, " ")
		out = append(out, method)
	}
	return out
}

func TestStartgroupBinds(t *testing.T) {
	// Ссылка startgroup с длинным кодом: бота добавили, в беседу пришло `/start@бот k…` — раньше my_chat_member.
	// Беседа учитывается по сообщению (дверь — единственное сообщение бота в беседе), затем Redeem: место беседы,
	// способ `startgroup`, время доказательства — время сообщения. Ответа в беседу нет ни на удачу, ни на отказ.
	// Человек удалил данные после отправки сообщения — отказ (TG_SESSION) молча; сообщение после удаления — привязка.
	// Ядра в тесте нет: встреча не переименована, и дверь называет её названием из кода.
	h := newHarness(t, testers())
	st := h.withBinding()
	long := issueCode(t, st)
	erased := time.Now().Add(-time.Minute)
	key := hmac.New(sha256.New, keys.Derive(internalSecret, keys.Revocation))
	key.Write([]byte(strconv.FormatInt(tester.ID, 10)))
	if err := st.Revoke(t.Context(), key.Sum(nil), erased); err != nil {
		t.Fatal(err)
	}

	if err := h.handle(startgroup(long, tester, erased.Add(-time.Minute))); err != nil {
		t.Fatalf("Handle до удаления: %v", err)
	}
	place, found, err := st.PlaceOf(t.Context(), groupID, 0)
	if err != nil || !found {
		t.Fatalf("место беседы: %v, %v", found, err)
	}
	if _, bound, err := st.ActiveBinding(t.Context(), place.ID); err != nil || bound {
		t.Fatalf("привязка по сообщению до удаления данных: %v, %v", bound, err)
	}
	if got := methods(h.take()); !slices.Equal(got, []string{"getChat", "getChatMember", "sendMessage",
		"pinChatMessage", "getChatMember"}) {
		t.Fatalf("учёт беседы и отказ — вызовы %v", got)
	}
	if !strings.Contains(h.journal.String(), `"code":"TG_SESSION"`) {
		t.Fatalf("отказ не в журнале: %s", h.journal.String())
	}
	// Отказ гасит код из команды (C-1): создатель берёт новый.
	if alive(t, st, long) || h.burned() != 1 {
		t.Fatalf("код после отказа: жив %v, гашений %d", alive(t, st, long), h.burned())
	}
	again := issueCode(t, st)

	if err := h.handle(startgroup(again, tester, erased.Add(2*time.Second))); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	b, bound, err := st.ActiveBinding(t.Context(), place.ID)
	if err != nil || !bound || b.RoomID != bindRoom || b.Method != store.BoundStartgroup || b.BoundBy != tester.ID ||
		b.PriorTitle != "Планёрка" {
		t.Fatalf("привязка %+v, %v, %v", b, bound, err)
	}
	calls := h.take()
	if got := methods(calls); !slices.Equal(got, []string{"getChatMember", "editMessageText"}) ||
		!strings.Contains(calls[1], "Встреча «Планёрка»") {
		t.Fatalf("привязка — вызовы %v; ждали членство и правку двери, без сообщений в беседу", calls)
	}
	// Удача кода не гасит: он использован, гашений по-прежнему одно.
	if alive(t, st, again) || h.burned() != 1 {
		t.Fatalf("код после привязки: жив %v, гашений %d", alive(t, st, again), h.burned())
	}
	for _, secret := range []string{long, again, chatTitle, strconv.FormatInt(tester.ID, 10), bindRoom} {
		if strings.Contains(h.journal.String(), secret) {
			t.Fatalf("в журнале %q: %s", secret, h.journal.String())
		}
	}
	h.noLeaks(long, again)
}

func TestStartgroupWrongCodeIsSilent(t *testing.T) {
	// Неверный код, код не админа, анонимный админ, команда другому боту, `cord` и не код — ни слова в беседу.
	// Неверный код и не админ — отказ в журнал кодом (Redeem); не код и чужая команда — без Redeem и без строки журнала
	// (код не админа его отказ уже погасил — гасить нечего; гашение живого кода — TestStartgroup…Burns…).
	h := newHarness(t, testers())
	st := h.withBinding()
	if err := h.handle(membershipOf("supergroup", botapi.ChatMember{Status: "left"},
		botapi.ChatMember{Status: "administrator", CanPinMessages: true}, tester)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.take()
	long := issueCode(t, st)
	now := time.Now()

	wrong := "k" + strings.Repeat("A", 22)
	if err := h.handle(startgroup(wrong, tester, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := methods(h.take()); !slices.Equal(got, []string{"getChatMember"}) {
		t.Fatalf("неверный код — вызовы %v", got)
	}
	if !strings.Contains(h.journal.String(), `"code":"TG_CODE_INVALID"`) || strings.Contains(h.journal.String(), wrong) {
		t.Fatalf("журнал неверного кода: %s", h.journal.String())
	}

	h.answers["getChatMember"] = `{"status":"member","user":{"id":2002,"is_bot":false,"first_name":"X"}}`
	if err := h.handle(startgroup(long, other, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := methods(h.take()); !slices.Equal(got, []string{"getChatMember"}) {
		t.Fatalf("не админ — вызовы %v", got)
	}
	if !strings.Contains(h.journal.String(), `"code":"TG_NOT_ADMIN"`) {
		t.Fatalf("журнал не админа: %s", h.journal.String())
	}

	before := h.journal.Len()
	anonymous := startgroup(long, botapi.User{ID: 1087968824, IsBot: true, FirstName: "Group"}, now)
	anonymous.Message.SenderChat = &botapi.Chat{ID: groupID, Type: "supergroup"}
	for _, u := range []botapi.Update{
		anonymous,
		startgroup("cord", tester, now),
		startgroup("не-код", tester, now),
		func() botapi.Update { u := inGroup("/start@other_bot "+long, tester); return u }(),
	} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle(%q): %v", u.Message.Text, err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("не код и чужая команда — вызовы %v", got)
	}
	if extra := h.journal.String()[before:]; extra != "" {
		t.Fatalf("не код и чужая команда — в журнале: %s", extra)
	}
	place, _, err := st.PlaceOf(t.Context(), groupID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, bound, err := st.ActiveBinding(t.Context(), place.ID); err != nil || bound {
		t.Fatalf("привязка после отказов: %v, %v", bound, err)
	}
}

// Гашение кода из команды в беседе (итоговая проверка 4б-1, C-1; Ruling 15).

// secondRoom — вторая встреча Cord: её код предъявляют месту, у которого встреча уже есть.
const secondRoom = "1f8fad5b-d9cb-469f-a165-70867728950e"

// burnedLine — строка журнала роутера: код из команды в беседе погашен.
const burnedLine = "код привязки из команды в беседе погашен"

// alive — код code (как в команде) жив в учёте: панель Cord его показывает, и он ещё привязывает.
func alive(t *testing.T, st *store.Store, code string) bool {
	t.Helper()
	canon, long, ok := bindcode.Parse(code)
	if !ok {
		t.Fatalf("не код: %q", code)
	}
	_, live, _, err := st.CodeByHash(t.Context(), bindcode.Hash(keys.Derive(internalSecret, keys.BindCode), canon,
		long), long)
	if err != nil {
		t.Fatalf("CodeByHash: %v", err)
	}
	return live
}

// burned — сколько раз роутер написал, что погасил код.
func (h *harness) burned() int { return strings.Count(h.journal.String(), burnedLine) }

// noLeaks — строки журнала о гашении несут только вид беседы, а во всём журнале нет ни кодов codes (как в команде и
// без дефиса), ни их хэшей, ни встреч, ни номера и названия беседы.
func (h *harness) noLeaks(codes ...string) {
	h.t.Helper()
	journal := h.journal.String()
	for line := range strings.SplitSeq(strings.TrimSpace(journal), "\n") {
		if !strings.Contains(line, "из команды в беседе") {
			continue
		}
		var fields map[string]any
		if err := json.Unmarshal([]byte(line), &fields); err != nil {
			h.t.Fatalf("строка журнала %q: %v", line, err)
		}
		for key := range fields {
			if key != "time" && key != "level" && key != "msg" && key != "chat_type" {
				h.t.Fatalf("в строке гашения поле %q: %s", key, line)
			}
		}
	}
	key := keys.Derive(internalSecret, keys.BindCode)
	leaks := []string{bindRoom, secondRoom, chatTitle, strconv.FormatInt(groupID, 10)}
	for _, code := range codes {
		canon, long, _ := bindcode.Parse(code)
		hash := bindcode.Hash(key, canon, long)
		leaks = append(leaks, code, canon, hex.EncodeToString(hash), base64.StdEncoding.EncodeToString(hash),
			base64.RawURLEncoding.EncodeToString(hash))
	}
	for _, leak := range leaks {
		if strings.Contains(journal, leak) {
			h.t.Fatalf("в журнале %q: %s", leak, journal)
		}
	}
}

// boundGroup — беседа с ботом-админом в учёте (бота добавил проверяющий) и её место; вызовы Telegram забыты.
func (h *harness) boundGroup(st *store.Store) store.Place {
	h.t.Helper()
	if err := h.handle(membershipOf("supergroup", botapi.ChatMember{Status: "left"},
		botapi.ChatMember{Status: "administrator", CanPinMessages: true}, tester)); err != nil {
		h.t.Fatalf("Handle: %v", err)
	}
	h.take()
	place, found, err := st.PlaceOf(h.t.Context(), groupID, 0)
	if err != nil || !found {
		h.t.Fatalf("место беседы: %v, %v", found, err)
	}
	return place
}

func TestStartgroupRefusalBurnsCode(t *testing.T) {
	// Любой отказ привязки по `/start@бот <код>` гасит код из команды — её видят участники беседы, — и панель Cord
	// после этого видит, что живого кода нет: не админ, место уже привязано, срок привязки истёк (Telegram молчит о
	// членстве — гашение идёт в своём сроке). Погашенный код не привязывает и админу. Удача кода не гасит: он
	// использован. Ни слова в беседу; в журнале — ни кода, ни хэша, ни номеров.
	h := newHarness(t, testers())
	st := h.withBinding()
	place := h.boundGroup(st)
	admin := h.answers["getChatMember"]
	now := time.Now()

	// Не админ: отказ после getChatMember — код погашен; админ им уже не привяжет.
	long, short := issueFor(t, st, bindRoom)
	h.mu.Lock()
	h.answers["getChatMember"] = `{"status":"member","user":{"id":2002,"is_bot":false,"first_name":"X"}}`
	h.mu.Unlock()
	if err := h.handle(startgroup(long, other, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if got := methods(h.take()); !slices.Equal(got, []string{"getChatMember"}) {
		t.Fatalf("не админ — вызовы %v", got)
	}
	if !strings.Contains(h.journal.String(), `"code":"TG_NOT_ADMIN"`) || alive(t, st, long) || h.burned() != 1 {
		t.Fatalf("не админ: код жив %v, гашений %d; журнал %s", alive(t, st, long), h.burned(), h.journal.String())
	}
	if _, found, err := st.LiveCode(t.Context(), bindRoom); err != nil || found {
		t.Fatalf("панель видит живой код: %v, %v", found, err)
	}
	h.mu.Lock()
	h.answers["getChatMember"] = admin
	h.mu.Unlock()
	if err := h.handle(startgroup(long, tester, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.take()
	if !strings.Contains(h.journal.String(), `"code":"TG_CODE_EXPIRED"`) || h.burned() != 1 {
		t.Fatalf("погашенный код админа: гашений %d; журнал %s", h.burned(), h.journal.String())
	}
	if _, bound, err := st.ActiveBinding(t.Context(), place.ID); err != nil || bound {
		t.Fatalf("погашенный код привязал: %v, %v", bound, err)
	}

	// Удача: код использован, не погашен — гашений не прибавилось.
	again := issueCode(t, st)
	if err := h.handle(startgroup(again, tester, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.take()
	if b, bound, err := st.ActiveBinding(t.Context(), place.ID); err != nil || !bound || b.RoomID != bindRoom {
		t.Fatalf("привязка: %+v, %v, %v", b, bound, err)
	}
	if alive(t, st, again) || h.burned() != 1 {
		t.Fatalf("удача: код жив %v, гашений %d", alive(t, st, again), h.burned())
	}

	// Место уже привязано: код другой встречи погашен, её панель живого кода не видит.
	taken, takenShort := issueFor(t, st, secondRoom)
	if err := h.handle(startgroup(taken, tester, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.take()
	if !strings.Contains(h.journal.String(), `"code":"TG_ALREADY_BOUND"`) || alive(t, st, taken) || h.burned() != 2 {
		t.Fatalf("место занято: код жив %v, гашений %d", alive(t, st, taken), h.burned())
	}

	// Срок привязки истёк, пока Telegram молчал о членстве: отказ — и код гаснет в своём сроке, не в истёкшем.
	late, lateShort := issueFor(t, st, secondRoom)
	h.router.redeem = 300 * time.Millisecond
	h.mu.Lock()
	h.stall["getChatMember"] = true
	h.mu.Unlock()
	if err := h.handle(startgroup(late, tester, now)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.take()
	if !strings.Contains(h.journal.String(), `"code":"TG_OFF"`) || alive(t, st, late) || h.burned() != 3 {
		t.Fatalf("срок истёк: код жив %v, гашений %d; журнал %s", alive(t, st, late), h.burned(), h.journal.String())
	}
	if _, found, err := st.LiveCode(t.Context(), secondRoom); err != nil || found {
		t.Fatalf("панель второй встречи видит живой код: %v, %v", found, err)
	}
	if b, bound, err := st.ActiveBinding(t.Context(), place.ID); err != nil || !bound || b.RoomID != bindRoom {
		t.Fatalf("привязка места после отказов: %+v, %v, %v", b, bound, err)
	}
	h.noLeaks(long, short, again, taken, takenShort, late, lateShort)
}

func TestStartgroupNonBindBurnsCode(t *testing.T) {
	// Команду с кодом, которую роутер привязкой не считает, видят те же участники беседы — код из неё гаснет сразу,
	// без Redeem и без Telegram: анонимный админ (так выглядит админ с «анонимностью», нажавший ссылку startgroup),
	// бот, лишнее слово после кода, команда другому боту, короткий код, набранный с пробелом. Гаснет только код из
	// команды: прежний код встречи (его уже сменило «Обновить код») гасится впустую, живой код встречи — другой, он
	// не тронут. Гашение не зависит от срока обработчика: он уже истёк — код всё равно гаснет.
	h := newHarness(t, testers())
	st := h.withBinding()
	place := h.boundGroup(st)
	now := time.Now()

	anonymous := func(code string) botapi.Update {
		u := startgroup(code, botapi.User{ID: 1087968824, IsBot: true, FirstName: "Group"}, now)
		u.Message.SenderChat = &botapi.Chat{ID: groupID, Type: "supergroup"}
		return u
	}
	bot := botapi.User{ID: 3003, IsBot: true, FirstName: "Другой бот"}
	var codes []string
	for name, command := range map[string]func(long, short string) botapi.Update{
		"анонимный админ": func(long, _ string) botapi.Update { return anonymous(long) },
		"бот":             func(long, _ string) botapi.Update { return startgroup(long, bot, now) },
		"лишнее слово":    func(long, _ string) botapi.Update { return startgroup(long+" спасибо", tester, now) },
		"другому боту":    func(long, _ string) botapi.Update { return inGroup("/start@other_bot "+long, tester) },
		"короткий":        func(_, short string) botapi.Update { return startgroup(short+" ещё", tester, now) },
		"короткий пробелом": func(_, short string) botapi.Update {
			return inGroup("/start "+strings.Replace(short, "-", " ", 1), tester)
		},
	} {
		long, short := issueFor(t, st, bindRoom)
		codes = append(codes, long, short)
		before := h.burned()
		if err := h.handle(command(long, short)); err != nil {
			t.Fatalf("%s: Handle: %v", name, err)
		}
		if got := h.take(); len(got) != 0 {
			t.Fatalf("%s: вызовы %v; ждали тишину", name, got)
		}
		if alive(t, st, long) || h.burned() != before+1 {
			t.Fatalf("%s: код жив %v, гашений %d (было %d)", name, alive(t, st, long), h.burned(), before)
		}
	}
	if strings.Contains(h.journal.String(), `"code":"TG_`) {
		t.Fatalf("не привязки дошли до Redeem: %s", h.journal.String())
	}

	// Прежний код встречи гасится впустую: живой — другой, его не трогают.
	old, _ := issueFor(t, st, bindRoom)
	fresh, freshShort := issueFor(t, st, bindRoom)
	codes = append(codes, old, fresh, freshShort)
	before := h.burned()
	if err := h.handle(anonymous(old)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	if !alive(t, st, fresh) || h.burned() != before {
		t.Fatalf("прежний код погасил живой: жив %v, гашений %d (было %d)", alive(t, st, fresh), h.burned(), before)
	}

	// Срок обработчика уже истёк: учёт беседы не ответил, а код всё равно погашен — у гашения свой срок.
	done, cancel := context.WithCancel(t.Context())
	cancel()
	if err := h.router.Handle(done, anonymous(fresh)); err == nil {
		t.Fatal("учёт беседы ответил в отменённом сроке")
	}
	if alive(t, st, fresh) || h.burned() != before+1 {
		t.Fatalf("истёкший обработчик: код жив %v, гашений %d", alive(t, st, fresh), h.burned())
	}
	if _, bound, err := st.ActiveBinding(t.Context(), place.ID); err != nil || bound {
		t.Fatalf("привязка без привязки: %v, %v", bound, err)
	}
	h.noLeaks(codes...)
}

func TestStartgroupLedgerFailureBurnsCode(t *testing.T) {
	// Учёт мест не ответил (ChatPlace — ошибка обработчика): до Redeem и Telegram дело не дошло, а код из команды всё
	// равно погашен — у гашения своя запись в учёт кодов.
	h := newHarness(t, testers())
	st := h.withBinding()
	long := issueCode(t, st)
	conn, err := pgx.Connect(t.Context(), h.address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(t.Context(), "ALTER TABLE telegram.places RENAME TO places_gone"); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(startgroup(long, other, time.Now())); err == nil {
		t.Fatal("учёт мест без таблицы ответил")
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("вызовы %v; ждали тишину", got)
	}
	if alive(t, st, long) || h.burned() != 1 {
		t.Fatalf("сбой учёта мест: код жив %v, гашений %d", alive(t, st, long), h.burned())
	}
	h.noLeaks(long)
}

func TestStartgroupEleventhAttemptBurnsCode(t *testing.T) {
	// Попыток предъявить код — 10 за 10 минут на человека, и у пути роутера тоже: одиннадцатая `/start@бот k…`
	// останавливается до getChatMember (TG_RATE_LIMIT) — и её код погашен.
	h := newHarness(t, testers())
	st := h.withBinding()
	h.boundGroup(st)
	h.mu.Lock()
	h.answers["getChatMember"] = `{"status":"member","user":{"id":2002,"is_bot":false,"first_name":"X"}}`
	h.mu.Unlock()
	now := time.Now()
	first := issueCode(t, st)
	for i := range 10 {
		if err := h.handle(startgroup(first, other, now)); err != nil {
			t.Fatalf("попытка %d: %v", i+1, err)
		}
		if got := methods(h.take()); !slices.Equal(got, []string{"getChatMember"}) {
			t.Fatalf("попытка %d — вызовы %v", i+1, got)
		}
	}
	last := issueCode(t, st)
	if err := h.handle(startgroup(last, other, now)); err != nil {
		t.Fatalf("11-я попытка: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("11-я попытка — вызовы %v; ждали остановку до Telegram", got)
	}
	if !strings.Contains(h.journal.String(), `"code":"TG_RATE_LIMIT"`) || alive(t, st, last) || h.burned() != 2 {
		t.Fatalf("11-я попытка: код жив %v, гашений %d; журнал %s", alive(t, st, last), h.burned(),
			h.journal.String())
	}
	h.noLeaks(first, last)
}

func TestChatSharedRecordsChoice(t *testing.T) {
	// Беседу выбрали кнопкой request_chat (Mini App, «Привязать существующую» по QR): в личку приходит chat_shared —
	// выбор записан тому, кто его просил, под его номером запроса; ответа нет. Чужой номер запроса не пишется;
	// номер вне int32 — мимо.
	h := newHarness(t, testers())
	st := h.withBinding()
	ctx := t.Context()
	for _, person := range []botapi.User{tester, other} {
		if err := st.UpsertPerson(ctx, store.Person{UserID: person.ID, FirstName: person.FirstName}); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.Choose(ctx, tester.ID, 5); err != nil {
		t.Fatal(err)
	}
	if err := st.Choose(ctx, other.ID, 6); err != nil {
		t.Fatal(err)
	}
	shared := func(by botapi.User, request int64) botapi.Update {
		u := private("", by)
		u.Message.ChatShared = &botapi.ChatShared{RequestID: request, ChatID: groupID}
		return u
	}
	for _, u := range []botapi.Update{shared(tester, 6), shared(tester, 1<<31), shared(tester, 5)} {
		if err := h.handle(u); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("chat_shared — вызовы %v; ждали тишину", got)
	}
	if chat, ok, err := st.Choice(ctx, tester.ID, 5); err != nil || !ok || chat != groupID {
		t.Fatalf("выбор = %d, %v, %v", chat, ok, err)
	}
	if chat, ok, err := st.Choice(ctx, other.ID, 6); err != nil || !ok || chat != 0 {
		t.Fatalf("чужой запрос записан: %d, %v, %v", chat, ok, err)
	}
}

// flakyBinder — привязка, у которой гашение кода срывается (учёт не ответил) первые fail раз, а дальше идёт настоящим
// API; burns — сколько раз гашение спросили.
type flakyBinder struct {
	Binder
	fail  atomic.Int32
	burns atomic.Int32
}

func (f *flakyBinder) Burn(ctx context.Context, code string) (bool, error) {
	f.burns.Add(1)
	if f.fail.Add(-1) >= 0 {
		return false, errors.New("гашение кода привязки: учёт не ответил")
	}
	return f.Binder.Burn(ctx, code)
}

// flaky — роутер с привязкой (withBinding), чьё гашение срывается первые fail раз; повтор гашения — через retry.
func (h *harness) flaky(fail int32, retry time.Duration) (*store.Store, *flakyBinder) {
	h.t.Helper()
	st := h.withBinding()
	binder := &flakyBinder{Binder: h.router.binder}
	binder.fail.Store(fail)
	h.router.Binds(binder)
	h.router.burnRetry = retry
	return st, binder
}

// settled ждёт, пока отложенные гашения роутера не кончатся (не дольше 20 с): после этого журнал можно читать.
func (h *harness) settled() {
	h.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for h.router.retries.Load() != 0 {
		if time.Now().After(deadline) {
			h.t.Fatal("отложенные гашения не кончились за 20 с")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestStartgroupBurnRetriedOnce(t *testing.T) {
	// Повторная проверка волны 4б-1 (Ruling 18): гашение кода из команды сорвалось (учёт не ответил) — код не остаётся
	// живым на все 10 минут: гашение повторяется один раз позже, в фоне, и обработчик его не ждёт. Повтор тоже
	// сорвался — третьего раза нет, код погаснет сам по сроку. В журнале — ни кода, ни хэша.
	h := newHarness(t, testers())
	st, binder := h.flaky(1, 50*time.Millisecond)
	h.boundGroup(st)
	h.mu.Lock()
	h.answers["getChatMember"] = `{"status":"member","user":{"id":2002,"is_bot":false,"first_name":"X"}}`
	h.mu.Unlock()
	long := issueCode(t, st)
	started := time.Now()
	if err := h.handle(startgroup(long, other, started)); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	// Обработчик вернулся, не дожидаясь повтора: первое гашение сорвалось, код ещё жив.
	if got := binder.burns.Load(); got < 1 || !alive(t, st, long) && got == 1 {
		t.Fatalf("после обработчика: гашений %d, код жив %v", got, alive(t, st, long))
	}
	h.settled()
	if alive(t, st, long) || binder.burns.Load() != 2 || h.burned() != 1 {
		t.Fatalf("после повтора: код жив %v, гашений спрошено %d, погашено %d; журнал %s", alive(t, st, long),
			binder.burns.Load(), h.burned(), h.journal.String())
	}
	if !strings.Contains(h.journal.String(), "не погашен: учёт не ответил") {
		t.Fatalf("сорвавшееся гашение не в журнале: %s", h.journal.String())
	}

	// Повтор тоже сорвался: больше гашение не повторяется.
	again := issueCode(t, st)
	binder.fail.Store(2)
	binder.burns.Store(0)
	if err := h.handle(startgroup(again, other, time.Now())); err != nil {
		t.Fatalf("Handle: %v", err)
	}
	h.settled()
	time.Sleep(200 * time.Millisecond)
	h.settled()
	if !alive(t, st, again) || binder.burns.Load() != 2 {
		t.Fatalf("после сорвавшегося повтора: код жив %v, гашений спрошено %d — ждали ровно два", alive(t, st, again),
			binder.burns.Load())
	}
	if !strings.Contains(h.journal.String(), "не погашен и повтором") {
		t.Fatalf("сорвавшийся повтор не в журнале: %s", h.journal.String())
	}
	key := keys.Derive(internalSecret, keys.BindCode)
	for _, code := range []string{long, again} {
		canon, isLong, _ := bindcode.Parse(code)
		for _, leak := range []string{code, hex.EncodeToString(bindcode.Hash(key, canon, isLong))} {
			if strings.Contains(h.journal.String(), leak) {
				t.Fatalf("в журнале код или его хэш: %s", h.journal.String())
			}
		}
	}
}

func TestStartgroupBurnRetriesBounded(t *testing.T) {
	// Учёт лежит, а команды с кодами идут: отложенных гашений разом — не больше burnRetryMax, сверх того повтор не
	// откладывается — память службы коды не копит.
	h := newHarness(t, testers())
	st, binder := h.flaky(1000, 3*time.Second)
	h.boundGroup(st)
	// Анонимный админ: привязки нет, код только гасится — Telegram и предел попыток не при деле.
	anonymous := func(code string) botapi.Update {
		u := startgroup(code, other, time.Now())
		u.Message.SenderChat = &botapi.Chat{ID: groupID, Type: "supergroup"}
		return u
	}
	const commands = burnRetryMax + 5
	for range commands {
		long, _ := bindcode.New()
		if err := h.handle(anonymous(long)); err != nil {
			t.Fatalf("Handle: %v", err)
		}
	}
	if waiting := h.router.retries.Load(); waiting != burnRetryMax {
		t.Fatalf("отложенных гашений %d, ждали %d", waiting, burnRetryMax)
	}
	h.settled()
	if got := binder.burns.Load(); got != commands+burnRetryMax {
		t.Fatalf("гашений спрошено %d, ждали %d: по одному на команду и по одному повтору на отложенное", got,
			commands+burnRetryMax)
	}
	if got := strings.Count(h.journal.String(), "повторов уже ждёт слишком много"); got != commands-burnRetryMax {
		t.Fatalf("отказов отложить %d, ждали %d", got, commands-burnRetryMax)
	}
}
