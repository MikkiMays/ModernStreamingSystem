package api

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// «Вернуть кнопку», раздел «Темы», новая тема и выбор беседы из Mini App (шаг 4б, задача 5).

// restoreDoor — «Вернуть кнопку в беседу» сессией token.
func (w *world) restoreDoor(token string) answer {
	w.t.Helper()
	return w.call(http.MethodPost, "app/door", token, "")
}

// methodsOf — методы вызовов Bot API calls по порядку.
func methodsOf(calls []string) []string {
	var out []string
	for _, call := range calls {
		method, _, _ := strings.Cut(call, " ")
		out = append(out, method)
	}
	return out
}

// withRights — у бота в беседе мира право тем (canTopics) и беседа — форум (forum).
func (w *world) withRights(canTopics, forum bool) {
	w.t.Helper()
	chat, _, err := w.st.ChatByID(w.t.Context(), chatID)
	if err != nil {
		w.t.Fatal(err)
	}
	chat.CanManageTopics, chat.IsForum = canTopics, forum
	if err := w.st.UpsertChat(w.t.Context(), chat); err != nil {
		w.t.Fatal(err)
	}
}

func TestRestoreDoorReplacesIt(t *testing.T) {
	// «Вернуть кнопку» админом беседы (права — мимо кэша): новая дверь внизу беседы, закреплена, прежняя удалена; 204.
	// Потерянная дверь (удалили в беседе) возвращается так же, удалять нечего.
	w := newWorld(t)
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	if a := w.restoreDoor(anna); a.status != http.StatusNoContent {
		t.Fatalf("вернуть кнопку: %d %s", a.status, a.raw)
	}
	calls := w.tg.take()
	if got := methodsOf(calls); strings.Join(got, " ") != "getChatMember sendMessage pinChatMessage deleteMessage" ||
		!strings.Contains(calls[3], `"message_id":`+strconv.FormatInt(doorID, 10)) {
		t.Fatalf("вызовы %q", calls)
	}
	place, _, err := w.st.PlaceByID(t.Context(), w.place.ID)
	if err != nil || place.DoorMessageID != topicDoorID || !place.DoorPinned || place.DoorLost {
		t.Fatalf("дверь %+v, %v", place, err)
	}

	if err := w.st.MarkDoorLost(t.Context(), w.place.ID, topicDoorID); err != nil {
		t.Fatal(err)
	}
	if a := w.restoreDoor(anna); a.status != http.StatusNoContent {
		t.Fatalf("вернуть потерянную: %d %s", a.status, a.raw)
	}
	if got := methodsOf(w.tg.take()); strings.Join(got, " ") != "getChatMember sendMessage pinChatMessage" {
		t.Fatalf("потерянная — вызовы %q", got)
	}
	if !strings.Contains(w.log.String(), `"action":"door"`) {
		t.Fatalf("в журнале нет действия: %s", w.log.String())
	}
}

func TestRestoreNotAdmin(t *testing.T) {
	// Кнопку возвращает только админ — по свежему ответу Telegram: участнику и бывшему админу (в кэше — админ) —
	// TG_NOT_ADMIN, постороннему — TG_NOT_MEMBER, двери не ставятся. Попыток — 20 на человека за 10 минут, до Telegram.
	// Место в канале — TG_PLACE_GONE.
	w := newWorld(t)
	boris, _ := w.open(borisUser, w.place.ID)
	if a := w.restoreDoor(boris); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник: %d %s", a.status, a.raw)
	}
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.set(adminID, "member")
	if a := w.restoreDoor(anna); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("бывший админ: %d %s", a.status, a.raw)
	}
	w.tg.set(adminID, "left")
	if a := w.restoreDoor(anna); a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("ушедший: %d %s", a.status, a.raw)
	}
	if got := methodsOf(w.tg.take()); strings.Contains(strings.Join(got, " "), "sendMessage") {
		t.Fatalf("не админу поставлена дверь: %q", got)
	}
	for i := 2; i <= 20; i++ {
		if a := w.restoreDoor(boris); a.code() != "TG_NOT_ADMIN" {
			t.Fatalf("попытка %d: %d %s", i, a.status, a.raw)
		}
	}
	w.tg.take()
	a := w.restoreDoor(boris)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("21-я попытка: %d %s", a.status, a.raw)
	}
	if got := w.tg.take(); len(got) != 0 {
		t.Fatalf("за пределом попыток Telegram спрошен: %q", got)
	}

	channel := store.Chat{ID: chatID - 5, Type: "channel", Title: "Канал", Status: store.ChatActive,
		BotStatus: "administrator", CanPin: true}
	if err := w.st.UpsertChat(t.Context(), channel); err != nil {
		t.Fatal(err)
	}
	inChannel, _, err := w.st.EnsurePlace(t.Context(), channel.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	w.tg.set(adminID, "administrator")
	anna, _ = w.open(annaUser, inChannel.ID)
	if a := w.restoreDoor(anna); a.status != http.StatusGone || a.code() != "TG_PLACE_GONE" {
		t.Fatalf("канал: %d %s", a.status, a.raw)
	}
}

func TestRestoreLimit(t *testing.T) {
	// «Вернуть кнопку» — 3 в час на место; тратит удачная. 4-я за час — 429 с Retry-After, двери нет. Telegram не
	// принял дверь — TG_OFF, попытка не потрачена, а дверь места в паузе: до её конца — 429 с Retry-After паузы.
	w := newWorld(t)
	anna, _ := w.open(annaUser, w.place.ID)
	for i := range 3 {
		if a := w.restoreDoor(anna); a.status != http.StatusNoContent {
			t.Fatalf("возврат %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.tg.take()
	a := w.restoreDoor(anna)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("4-й за час: %d %s", a.status, a.raw)
	}
	if got := methodsOf(w.tg.take()); strings.Contains(strings.Join(got, " "), "sendMessage") {
		t.Fatalf("4-й за час поставил дверь: %q", got)
	}

	w.later(time.Hour)
	w.tg.mu.Lock()
	w.tg.refuse["sendMessage"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot can't send messages"}`
	w.tg.mu.Unlock()
	if a := w.restoreDoor(anna); a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
		t.Fatalf("Telegram не принял дверь: %d %s", a.status, a.raw)
	}
	w.tg.mu.Lock()
	delete(w.tg.refuse, "sendMessage")
	w.tg.mu.Unlock()
	a = w.restoreDoor(anna)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") != "600" {
		t.Fatalf("дверь в паузе: %d %s, Retry-After %q", a.status, a.raw, a.header.Get("Retry-After"))
	}
}

// topicsReply — ответ `GET app/topics`, как его читает веб: лишнее поле — ошибка разбора.
type topicsReply struct {
	General struct {
		Place   string            `json:"place"`
		Meeting *topicMeetingJSON `json:"meeting"`
	} `json:"general"`
	Topics []struct {
		Place   string            `json:"place"`
		Name    string            `json:"name"`
		Emoji   *string           `json:"emoji"`
		Color   int               `json:"color"`
		Closed  bool              `json:"closed"`
		Meeting *topicMeetingJSON `json:"meeting"`
	} `json:"topics"`
}

type topicMeetingJSON struct {
	RoomID string `json:"roomId"`
	Title  string `json:"title"`
}

func TestTopicsList(t *testing.T) {
	// Раздел «Темы» админу (членство — из кэша): место всей беседы со встречей и темы по имени — место (заводится при
	// показе), имя, эмодзи (картинка со своего домена), цвет, закрыта ли, встреча. Тема без имени — мимо. Не админ —
	// TG_NOT_ADMIN. Тем не больше 100; спросов — 60 на человека за 10 минут.
	w := newWorld(t)
	w.pictures.emoji[smileEmoji] = emojiPicture
	w.bind(w.place.ID)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName,
		IconColor: 0x6FB9F0, IconCustomEmojiID: smileEmoji}); err != nil {
		t.Fatal(err)
	}
	cinema := w.topic(9, "Кино", 0, "")
	if err := w.st.SetTopicClosed(t.Context(), chatID, 9, true); err != nil {
		t.Fatal(err)
	}
	w.bindAs(cinema.ID, otherRoom, "Кино")
	if err := w.st.SetTopicClosed(t.Context(), chatID, 11, false); err != nil {
		t.Fatal(err)
	}
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.take()

	a := w.call(http.MethodGet, "app/topics", anna, "")
	if a.status != http.StatusOK {
		t.Fatalf("темы: %d %s", a.status, a.raw)
	}
	var reply topicsReply
	decodeStrict(t, a.raw, &reply)
	dota, found, err := w.st.PlaceOf(t.Context(), chatID, 7)
	if err != nil || !found {
		t.Fatalf("место темы не заведено при показе: %v, %v", found, err)
	}
	want := `{"general":{"place":"` + w.place.ID + `","meeting":{"roomId":"` + roomID + `","title":"` + chatTitle +
		`"}},"topics":[{"place":"` + dota.ID + `","name":"` + topicName + `","emoji":"` + MediaPath(emojiPicture) +
		`","color":` + strconv.Itoa(0x6FB9F0) + `,"closed":false,"meeting":null},{"place":"` + cinema.ID +
		`","name":"Кино","emoji":null,"color":0,"closed":true,"meeting":{"roomId":"` + otherRoom +
		`","title":"Кино"}}]}`
	if canonical(a.raw) != canonical(want) {
		t.Fatalf("темы:\n%s\nждали:\n%s", canonical(a.raw), canonical(want))
	}
	if calls := w.tg.take(); len(calls) != 0 {
		t.Fatalf("список тем ходил в Telegram: %q", calls)
	}

	boris, _ := w.open(borisUser, w.place.ID)
	if a := w.call(http.MethodGet, "app/topics", boris, ""); a.status != http.StatusForbidden ||
		a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник: %d %s", a.status, a.raw)
	}

	for i := 2; i <= 59; i++ {
		if a := w.call(http.MethodGet, "app/topics", anna, ""); a.status != http.StatusOK {
			t.Fatalf("спрос %d: %d %s", i, a.status, a.raw)
		}
	}
	dbExec(t, w.address, `INSERT INTO telegram.topics (chat_id, thread_id, name)
		SELECT $1, 1000 + n, 'Тема ' || lpad(n::text, 3, '0') FROM generate_series(1, 105) AS n`, chatID)
	a = w.call(http.MethodGet, "app/topics", anna, "")
	var full topicsReply
	decodeStrict(t, a.raw, &full)
	if len(full.Topics) != 100 || full.Topics[99].Name != "Тема 098" {
		t.Fatalf("тем в ответе %d, ждали 100 по имени", len(full.Topics))
	}
	a = w.call(http.MethodGet, "app/topics", anna, "")
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("61-й спрос: %d %s", a.status, a.raw)
	}
}

func TestTopicsNotForum(t *testing.T) {
	// Беседа без тем: место всей беседы (встречи нет — null) и пустой список тем, а не null.
	w := newWorld(t)
	w.withRights(true, false)
	w.topic(7, topicName, 0, "")
	anna, _ := w.open(annaUser, w.place.ID)
	a := w.call(http.MethodGet, "app/topics", anna, "")
	want := `{"general":{"meeting":null,"place":"` + w.place.ID + `"},"topics":[]}`
	if a.status != http.StatusOK || canonical(a.raw) != canonical(want) {
		t.Fatalf("беседа без тем: %d %s", a.status, a.raw)
	}
}

// newTopic — «Новая тема» с телом body сессией token.
func (w *world) newTopic(token, body string) answer {
	w.t.Helper()
	return w.call(http.MethodPost, "app/topics", token, body)
}

func TestNewTopicNeedsRight(t *testing.T) {
	// Новую тему заводит админ беседы (права — мимо кэша) в форуме, где у бота право тем: без права — TG_BOT_NOT_ADMIN
	// до Telegram; не форум — 400; участник — TG_NOT_ADMIN. Удалось — createForumTopic, тема в учёт, место темы в
	// ответе (как у сессии: topic true, эмодзи null); встречу веб создаёт обычным путём. Telegram ответил, что прав
	// нет, — TG_BOT_NOT_ADMIN.
	w := newWorld(t)
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	if a := w.newTopic(anna, `{"name":"Кино"}`); a.status != http.StatusForbidden || a.code() != "TG_BOT_NOT_ADMIN" {
		t.Fatalf("без права тем: %d %s", a.status, a.raw)
	}
	w.withRights(true, false)
	if a := w.newTopic(anna, `{"name":"Кино"}`); a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
		t.Fatalf("не форум: %d %s", a.status, a.raw)
	}
	if got := w.tg.take(); len(got) != 0 {
		t.Fatalf("без права и без тем Telegram спрошен: %q", got)
	}
	w.withRights(true, true)
	boris, _ := w.open(borisUser, w.place.ID)
	if a := w.newTopic(boris, `{"name":"Кино"}`); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник: %d %s", a.status, a.raw)
	}
	w.tg.take()

	a := w.newTopic(anna, `{"name":"Кино"}`)
	if a.status != http.StatusOK {
		t.Fatalf("новая тема: %d %s", a.status, a.raw)
	}
	place, found, err := w.st.PlaceOf(t.Context(), chatID, firstTopic)
	if err != nil || !found {
		t.Fatalf("место новой темы: %v, %v", found, err)
	}
	want := `{"place":{"chatTitle":"` + chatTitle + `","emoji":null,"id":"` + place.ID +
		`","picture":null,"topic":true,"topicName":"Кино"}}`
	if canonical(a.raw) != want {
		t.Fatalf("ответ:\n%s\nждали:\n%s", canonical(a.raw), want)
	}
	calls := w.tg.take()
	if got := methodsOf(calls); strings.Join(got, " ") != "getChatMember createForumTopic" ||
		canonical(strings.TrimPrefix(calls[1], "createForumTopic ")) !=
			`{"chat_id":`+strconv.FormatInt(chatID, 10)+`,"name":"Кино"}` {
		t.Fatalf("вызовы %q", calls)
	}
	if topic, _, err := w.st.Topic(t.Context(), chatID, firstTopic); err != nil || topic.Name != "Кино" {
		t.Fatalf("тема в учёте %+v, %v", topic, err)
	}

	w.tg.mu.Lock()
	w.tg.refuse["createForumTopic"] = `{"ok":false,"error_code":400,"description":"Bad Request: not enough rights ` +
		`to create a topic"}`
	w.tg.mu.Unlock()
	if a := w.newTopic(anna, `{"name":"Ещё"}`); a.status != http.StatusForbidden || a.code() != "TG_BOT_NOT_ADMIN" {
		t.Fatalf("Telegram: прав нет: %d %s", a.status, a.raw)
	}
}

func TestNewTopicLimits(t *testing.T) {
	// Новые темы — 3 в час на беседу и 5 в час на человека; тратит созданная. Попыток — 20 на человека за 10 минут,
	// до тела и Telegram.
	w := newWorld(t)
	w.withRights(true, true)
	anna, _ := w.open(annaUser, w.place.ID)
	for i := range 3 {
		if a := w.newTopic(anna, `{"name":"Тема `+strconv.Itoa(i)+`"}`); a.status != http.StatusOK {
			t.Fatalf("тема %d: %d %s", i+1, a.status, a.raw)
		}
	}
	a := w.newTopic(anna, `{"name":"Четвёртая"}`)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("4-я тема беседы за час: %d %s", a.status, a.raw)
	}

	const otherID int64 = -1001234567000
	if err := w.st.UpsertChat(t.Context(), store.Chat{ID: otherID, Type: "supergroup", Title: "Другая",
		IsForum: true, Status: store.ChatActive, BotStatus: "administrator", CanManageTopics: true}); err != nil {
		t.Fatal(err)
	}
	other, _, err := w.st.EnsurePlace(t.Context(), otherID, 0)
	if err != nil {
		t.Fatal(err)
	}
	annaThere, _ := w.open(annaUser, other.ID)
	for i := range 2 {
		if a := w.newTopic(annaThere, `{"name":"Там `+strconv.Itoa(i)+`"}`); a.status != http.StatusOK {
			t.Fatalf("тема в другой беседе %d: %d %s", i+1, a.status, a.raw)
		}
	}
	a = w.newTopic(annaThere, `{"name":"Шестая"}`)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("6-я тема человека за час: %d %s", a.status, a.raw)
	}
	w.tg.mu.Lock()
	created := w.tg.topics
	w.tg.mu.Unlock()
	if created != 5 {
		t.Fatalf("создано тем %d, ждали 5", created)
	}

	boris, _ := w.open(borisUser, w.place.ID)
	w.tg.take()
	for i := range 20 {
		if a := w.newTopic(boris, `{"name":`); a.status != http.StatusBadRequest {
			t.Fatalf("попытка %d: %d %s", i+1, a.status, a.raw)
		}
	}
	if a := w.newTopic(boris, `{"name":"Кино"}`); a.status != http.StatusTooManyRequests {
		t.Fatalf("21-я попытка: %d %s", a.status, a.raw)
	}
	if got := w.tg.take(); len(got) != 0 {
		t.Fatalf("попытки ходили в Telegram: %q", got)
	}
}

func TestNewTopicNameCleaned(t *testing.T) {
	// Имя новой темы чистится, как название встречи (невидимые знаки, пробелы); пусто или длиннее 128 знаков — 400
	// без Telegram. `t.me/x` в имени — не ссылка в двери: встреча новой темы (обычное создание) ставит дверь с
	// обезвреженным именем.
	w := newWorld(t)
	w.withRights(true, true)
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	for _, body := range []string{`{"name":"​ "}`, `{}`, `{"name":"` + strings.Repeat("я", 129) + `"}`} {
		if a := w.newTopic(anna, body); a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
			t.Fatalf("%s: %d %s", body, a.status, a.raw)
		}
	}
	if got := w.tg.take(); len(got) != 0 {
		t.Fatalf("негодное имя ходило в Telegram: %q", got)
	}

	a := w.newTopic(anna, `{"name":"  t.me/​x  "}`)
	if a.status != http.StatusOK {
		t.Fatalf("новая тема: %d %s", a.status, a.raw)
	}
	var reply struct {
		Place placeAnswer `json:"place"`
	}
	if err := json.Unmarshal([]byte(a.raw), &reply); err != nil || reply.Place.TopicName == nil ||
		*reply.Place.TopicName != "t.me/x" {
		t.Fatalf("ответ %s", a.raw)
	}
	calls := w.tg.take("createForumTopic")
	if len(calls) != 1 || !strings.Contains(calls[0], `"name":"t.me/x"`) {
		t.Fatalf("createForumTopic %q", calls)
	}

	topic := w.request("app/place", anna, placeBody(reply.Place.ID), true)
	token, _ := topic.body["session"].(string)
	if a := w.request("app/places/current/meeting", "Session "+token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("встреча новой темы: %d %s", a.status, a.raw)
	}
	sends := w.sends()
	if len(sends) != 1 || !strings.Contains(sends[0], "t.​me/​x") || strings.Contains(sends[0], "t.me/x") {
		t.Fatalf("дверь новой темы: %q", sends)
	}
}

// chooseReply — ответ `POST app/choose-chat`.
type chooseReply struct {
	Button  string `json:"button"`
	Request int32  `json:"request"`
}

func TestChooseChatAndChosen(t *testing.T) {
	// Выбор беседы (Mini App, «Привязать существующую» по QR): choose-chat — номер запроса и подготовленная кнопка
	// request_chat человеку; chosen до chat_shared — waiting; chat_shared с чужим номером или от другого человека не
	// пишется; беседа выбрана, но бота в ней нет (места нет) — waiting; выбрана беседа с местом — ready, место и форум.
	// Номер запроса — 1…2³¹−1; чужой или неизвестный номер — 400. choose-chat — 10 на человека за 10 минут, до
	// Telegram.
	w := newWorld(t)
	anna := w.hubSession(annaUser)
	w.tg.take()
	a := w.call(http.MethodPost, "app/choose-chat", anna, "")
	if a.status != http.StatusOK {
		t.Fatalf("choose-chat: %d %s", a.status, a.raw)
	}
	var choice chooseReply
	decodeStrict(t, a.raw, &choice)
	if choice.Button != "prepared-1" || choice.Request <= 0 {
		t.Fatalf("ответ %+v", choice)
	}
	calls := w.tg.take()
	if len(calls) != 1 || !strings.HasPrefix(calls[0], "savePreparedKeyboardButton ") ||
		!strings.Contains(calls[0], `"user_id":`+strconv.FormatInt(adminID, 10)) ||
		!strings.Contains(calls[0], `"request_id":`+strconv.Itoa(int(choice.Request))) ||
		!strings.Contains(calls[0], `"chat_is_channel":false`) {
		t.Fatalf("вызовы %q", calls)
	}
	request := `{"request":` + strconv.Itoa(int(choice.Request)) + `}`
	chosen := func(token, body string) answer { return w.call(http.MethodPost, "app/chosen", token, body) }
	if a := chosen(anna, request); a.status != http.StatusOK || canonical(a.raw) != `{"state":"waiting"}` {
		t.Fatalf("до выбора: %d %s", a.status, a.raw)
	}

	ctx := t.Context()
	if ok, err := w.api.Chosen(ctx, memberID, choice.Request, chatID); err != nil || ok {
		t.Fatalf("чужой человек записан: %v, %v", ok, err)
	}
	foreign := choice.Request - 1
	if foreign == 0 {
		foreign = 2
	}
	if ok, err := w.api.Chosen(ctx, adminID, foreign, chatID); err != nil || ok {
		t.Fatalf("чужой номер записан: %v, %v", ok, err)
	}
	if a := chosen(anna, request); canonical(a.raw) != `{"state":"waiting"}` {
		t.Fatalf("после чужих выборов: %s", a.raw)
	}
	if ok, err := w.api.Chosen(ctx, adminID, choice.Request, chatID-7); err != nil || !ok {
		t.Fatalf("выбор: %v, %v", ok, err)
	}
	if a := chosen(anna, request); canonical(a.raw) != `{"state":"waiting"}` {
		t.Fatalf("беседа без бота: %s", a.raw)
	}
	if ok, err := w.api.Chosen(ctx, adminID, choice.Request, chatID); err != nil || !ok {
		t.Fatalf("выбор: %v, %v", ok, err)
	}
	a = chosen(anna, request)
	if want := `{"forum":true,"place":"` + w.place.ID + `","state":"ready"}`; a.status != http.StatusOK ||
		canonical(a.raw) != want {
		t.Fatalf("беседа выбрана: %d %s, ждали %s", a.status, a.raw, want)
	}

	boris := w.hubSession(borisUser)
	for _, c := range []struct{ token, body string }{
		{boris, request}, {anna, `{"request":0}`}, {anna, `{"request":-1}`}, {anna, `{}`},
		{anna, `{"request":2147483648}`}, {anna, `{"request":"1"}`},
	} {
		if a := chosen(c.token, c.body); a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
			t.Fatalf("%s: %d %s", c.body, a.status, a.raw)
		}
	}

	for i := 2; i <= 10; i++ {
		if a := w.call(http.MethodPost, "app/choose-chat", anna, ""); a.status != http.StatusOK {
			t.Fatalf("choose-chat %d: %d %s", i, a.status, a.raw)
		}
	}
	w.tg.take()
	a = w.call(http.MethodPost, "app/choose-chat", anna, "")
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("11-й choose-chat: %d %s", a.status, a.raw)
	}
	if got := w.tg.take(); len(got) != 0 {
		t.Fatalf("за пределом Telegram спрошен: %q", got)
	}
}
