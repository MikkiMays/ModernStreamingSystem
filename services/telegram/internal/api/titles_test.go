package api

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Встреча беседы называется как беседа или тема (шаг 4а): служба переименовывает её за Telegram — на событии
// переименования и при открытии Cord в месте.

// titlePath — дверь ядра, которой служба переименовывает встречу room.
func titlePath(room string) string { return "/internal/telegram/rooms/" + room + "/title" }

// renames — переименования из запросов calls к ядру: «встреча название».
func renames(calls []coreCall) []string {
	var out []string
	for _, c := range calls {
		if c.Method == http.MethodPut && strings.HasSuffix(c.Path, "/title") {
			title, _ := c.Body["title"].(string)
			room := strings.TrimSuffix(strings.TrimPrefix(c.Path, "/internal/telegram/rooms/"), "/title")
			out = append(out, room+" "+title)
		}
	}
	return out
}

// renameRefused — ядро отвечает на переименование status с телом body; прочие запросы — как обычно.
func (w *world) renameRefused(status int, body string) {
	w.core.respond(func(c coreCall) (int, string) {
		if c.Method == http.MethodPut && strings.HasSuffix(c.Path, "/title") {
			return status, body
		}
		return 0, ""
	})
}

// observe — сообщение беседы m от того, кто вправе привести бота, — как его отдаёт опрос службе мест.
func (w *world) observe(m *botapi.Message) error {
	w.t.Helper()
	return w.doors.Observe(w.t.Context(), m, true)
}

// forumChat — беседа мира с названием title, как её присылает Telegram в сообщении.
func forumChat(title string) botapi.Chat {
	return botapi.Chat{ID: chatID, Type: "supergroup", Title: title, IsForum: true}
}

// renamedChat — служебное сообщение «беседу переименовали в title».
func renamedChat(title string) *botapi.Message {
	return &botapi.Message{MessageID: 900, Chat: forumChat(title), NewChatTitle: title}
}

// titled — беседа мира в учёте названа title (её переименовали, пока служба не видела).
func (w *world) titled(title string) {
	w.t.Helper()
	if err := w.st.UpsertChat(w.t.Context(), store.Chat{ID: chatID, Type: "supergroup", Title: title,
		IsForum: true, Status: store.ChatActive, BotStatus: "administrator", CanPin: true,
		AddedBy: adminID}); err != nil {
		w.t.Fatal(err)
	}
}

// boundTitle — название действующей привязки места (пусто — привязки нет).
func (w *world) boundTitle(placeID string) string {
	w.t.Helper()
	b, _, err := w.st.ActiveBinding(w.t.Context(), placeID)
	if err != nil {
		w.t.Fatal(err)
	}
	return b.Title
}

func TestChatRenamedRenamesMeeting(t *testing.T) {
	// Беседу переименовали: встреча её места переименовывается ключом службы, привязка и дверь — следом.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.tg.take()

	if err := w.observe(renamedChat("Игры 2")); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	calls := w.core.take()
	if got, want := renames(calls), []string{roomID + " Игры 2"}; !slices.Equal(got, want) || len(calls) != 1 {
		t.Fatalf("запросы к ядру %+v, ждали только переименование %v", calls, want)
	}
	if got := calls[0].Header.Get("X-Service-Secret"); got != keys.Text(secret, keys.Service) {
		t.Fatalf("X-Service-Secret %q — не ключ службы", got)
	}
	if canonical(calls[0].Raw) != `{"title":"Игры 2"}` {
		t.Fatalf("тело переименования %s", calls[0].Raw)
	}
	if got := w.boundTitle(w.place.ID); got != "Игры 2" {
		t.Fatalf("название привязки %q", got)
	}
	if got, want := w.edits(), []string{editDoorCall(w.place.ID, meetingDoor("Игры 2"))}; !slices.Equal(got, want) {
		t.Fatalf("правки двери:\n%v\nждали:\n%v", got, want)
	}
	if place, _, _ := w.st.PlaceByID(t.Context(), w.place.ID); place.DoorTitle != "Игры 2" {
		t.Fatalf("дверь в учёте называет %q", place.DoorTitle)
	}

	// Обычное сообщение с тем же названием — ни ядра, ни двери.
	if err := w.observe(&botapi.Message{MessageID: 901, Chat: forumChat("Игры 2"), Text: "привет"}); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("сообщение без переименования ходило в ядро: %+v", calls)
	}
	if got := w.edits(); len(got) != 0 {
		t.Fatalf("правки двери: %v", got)
	}
	// Название беседы в обычном сообщении разошлось с учётом (событие переименования пропало) — тоже переименование.
	if err := w.observe(&botapi.Message{MessageID: 902, Chat: forumChat("Игры 3"), Text: "привет"}); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{roomID + " Игры 3"}) {
		t.Fatalf("переименования %v", got)
	}
}

func TestChatRenamedRenamesEveryBoundPlace(t *testing.T) {
	// Название беседы — у места беседы и у тем, чьего имени служба не знает; тема с именем остаётся при своём (ядро
	// не спрашивается).
	w := newWorld(t)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	named := mustTopicPlace(t, w, 7)
	unnamed := mustTopicPlace(t, w, 8)
	w.bind(w.place.ID)
	w.bindAs(named.ID, newRoomID, topicName)
	w.bindAs(unnamed.ID, otherRoom, chatTitle)
	w.tg.take()

	if err := w.observe(renamedChat("Игры")); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	got := renames(w.core.take())
	slices.Sort(got)
	want := []string{roomID + " Игры", otherRoom + " Игры"}
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("переименования %v, ждали %v", got, want)
	}
	if w.boundTitle(w.place.ID) != "Игры" || w.boundTitle(unnamed.ID) != "Игры" || w.boundTitle(named.ID) != topicName {
		t.Fatalf("привязки: %q, %q, %q", w.boundTitle(w.place.ID), w.boundTitle(unnamed.ID), w.boundTitle(named.ID))
	}
}

func TestTopicRenamedRenamesMeeting(t *testing.T) {
	// Тему переименовали: встреча темы переименовывается, дверь темы — с новым названием. Правка только эмодзи — без
	// ядра. Встреча места беседы — при своём названии.
	w := newWorld(t)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	topic := mustTopicPlace(t, w, 7)
	w.bind(w.place.ID)
	w.bindAs(topic.ID, newRoomID, topicName)
	w.tg.take()

	edit := &botapi.Message{MessageID: 900, Chat: forumChat(chatTitle), MessageThreadID: 7, IsTopicMessage: true,
		ForumTopicEdited: &botapi.ForumTopicEdited{Name: "ДОТА 2"}}
	if err := w.observe(edit); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{newRoomID + " ДОТА 2"}) {
		t.Fatalf("переименования %v", got)
	}
	if got := w.boundTitle(topic.ID); got != "ДОТА 2" {
		t.Fatalf("название привязки темы %q", got)
	}
	if got := w.boundTitle(w.place.ID); got != chatTitle {
		t.Fatalf("название привязки беседы %q", got)
	}
	if got, want := w.sends(), []string{topicDoor(7, topic.ID, "ДОТА 2")}; !slices.Equal(got, want) {
		t.Fatalf("двери:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}

	icon := "5368324170671202286"
	emojiOnly := &botapi.Message{MessageID: 901, Chat: forumChat(chatTitle), MessageThreadID: 7,
		IsTopicMessage: true, ForumTopicEdited: &botapi.ForumTopicEdited{IconCustomEmojiID: &icon}}
	if err := w.observe(emojiOnly); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("правка эмодзи ходила в ядро: %+v", calls)
	}
	if got := w.tg.take("sendMessage", "editMessageText"); len(got) != 0 {
		t.Fatalf("правка эмодзи тронула дверь: %v", got)
	}
}

func TestTopicNameLearnedRenamesMeeting(t *testing.T) {
	// Встреча темы, чьего имени служба не знала, названа как беседа; имя пришло в ответе обычного сообщения темы —
	// встреча переименовывается по теме.
	w := newWorld(t)
	topic := mustTopicPlace(t, w, 7)
	w.bindAs(topic.ID, newRoomID, chatTitle)
	w.tg.take()

	message := &botapi.Message{MessageID: 900, Chat: forumChat(chatTitle), MessageThreadID: 7, IsTopicMessage: true,
		Text: "привет", ReplyToMessage: &botapi.Message{MessageID: 7, Chat: forumChat(chatTitle),
			ForumTopicCreated: &botapi.ForumTopicCreated{Name: topicName}}}
	if err := w.observe(message); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{newRoomID + " " + topicName}) {
		t.Fatalf("переименования %v", got)
	}
	if got := w.boundTitle(topic.ID); got != topicName {
		t.Fatalf("название привязки %q", got)
	}
	// Имя уже известно — следующее сообщение темы ничего не меняет.
	message.MessageID = 901
	if err := w.observe(message); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро: %+v", calls)
	}
}

func TestRenameWhenCoreDown(t *testing.T) {
	// Review Focus 3: беседу переименовали, а ядро не отвечает — привязка прежняя, ошибка — опросу (в его журнал).
	// Первый же вход догоняет: переименование до входа в ядро. Ядро опять не отвечает на переименование — вход всё
	// равно идёт.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.tg.take()
	w.renameRefused(http.StatusServiceUnavailable, "")

	err := w.observe(renamedChat("Игры"))
	if err == nil {
		t.Fatal("ядро не ответило, а Observe без ошибки")
	}
	for _, leak := range []string{"Игры", chatTitle, roomID} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("в ошибке %q: %v", leak, err)
		}
	}
	if got := w.boundTitle(w.place.ID); got != chatTitle {
		t.Fatalf("название привязки %q, ждали прежнее", got)
	}
	if got := w.edits(); len(got) != 0 {
		t.Fatalf("дверь поправлена без переименования: %v", got)
	}
	if chat, _, _ := w.st.ChatByID(t.Context(), chatID); chat.Title != "Игры" {
		t.Fatalf("учёт беседы %q: название не записано", chat.Title)
	}
	w.core.take()

	// Ядро ожило — вход: сначала переименование, потом вход.
	w.core.respond(nil)
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 || calls[0].Method != http.MethodPut || calls[0].Path != titlePath(roomID) ||
		calls[0].Body["title"] != "Игры" || calls[1].Path != "/internal/telegram/rooms/"+roomID+"/enter" {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	if got := w.boundTitle(w.place.ID); got != "Игры" {
		t.Fatalf("название привязки %q", got)
	}
	if got, want := w.edits(), []string{editDoorCall(w.place.ID, meetingDoor("Игры"))}; !slices.Equal(got, want) {
		t.Fatalf("правки двери:\n%v\nждали:\n%v", got, want)
	}

	// Снова переименовали, ядро на переименование — 503: вход всё равно 200, привязка прежняя.
	w.renameRefused(http.StatusServiceUnavailable, `{"status":503,"code":"SERVER_BUSY","detail":"Занято"}`)
	if err := w.observe(renamedChat("Игры 3")); err == nil {
		t.Fatal("ядро занято, а Observe без ошибки")
	}
	w.core.take()
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход при недоступном переименовании: %d %s", a.status, a.raw)
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{roomID + " Игры 3"}) {
		t.Fatalf("переименования %v", got)
	}
	if got := w.boundTitle(w.place.ID); got != "Игры" {
		t.Fatalf("название привязки %q, ждали прежнее", got)
	}
	// Mini App всё равно называет встречу как беседу.
	if _, a := w.open(borisUser, w.place.ID); canonical(mustJSON(a.body["meeting"])) !=
		canonical(`{"roomId":"`+roomID+`","title":"Игры 3"}`) {
		t.Fatalf("встреча в ответе сессии: %s", a.raw)
	}
	for _, leak := range []string{"Игры", chatTitle, roomID} {
		if strings.Contains(w.log.String(), leak) {
			t.Fatalf("в журнале %q: %s", leak, w.log.String())
		}
	}
}

func TestRenameRoomGone(t *testing.T) {
	// Ядро не знает встречи (404 ROOM_NOT_FOUND) — привязка снята (room_gone), дверь снова без встречи.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.tg.take()
	w.renameRefused(http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`)

	if err := w.observe(renamedChat("Игры")); err != nil {
		t.Fatalf("Observe: %v", err)
	}
	if _, found, _ := w.st.ActiveBinding(t.Context(), w.place.ID); found {
		t.Fatal("привязка не снята")
	}
	var reason string
	scanOne(t, w.address, "SELECT revoke_reason FROM telegram.bindings WHERE place_id = $1", w.place.ID, &reason)
	if reason != store.RevokedRoomGone {
		t.Fatalf("причина %q, ждали room_gone", reason)
	}
	if got, want := w.edits(), []string{editDoorCall(w.place.ID, doorWithout)}; !slices.Equal(got, want) {
		t.Fatalf("правки двери:\n%v\nждали:\n%v", got, want)
	}
}

func TestRenameOldCoreKeepsBinding(t *testing.T) {
	// 404 без кода — ядро ещё без двери переименования (откат образа): привязка на месте, дверь прежняя.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.tg.take()
	w.renameRefused(http.StatusNotFound, `{"timestamp":"2026-12-12T10:00:00Z","status":404,"error":"Not Found"}`)

	if err := w.observe(renamedChat("Игры")); err == nil {
		t.Fatal("404 без кода, а Observe без ошибки")
	}
	if got := w.boundTitle(w.place.ID); got != chatTitle {
		t.Fatalf("привязка %q, ждали прежнюю", got)
	}
	if got := w.edits(); len(got) != 0 {
		t.Fatalf("правки двери: %v", got)
	}
}

func TestRetitleOnce(t *testing.T) {
	// Два переименования одного места разом (событие беседы и вход) — к ядру уходит одно: второе ждёт замка места и
	// видит, что привязка уже названа.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.titled("Игры")
	arrived := make(chan struct{}, 4)
	release := make(chan struct{})
	var once sync.Once
	w.core.respond(func(c coreCall) (int, string) {
		if c.Method == http.MethodPut {
			arrived <- struct{}{}
			first := false
			once.Do(func() { first = true })
			if first {
				<-release
			}
		}
		return 0, ""
	})
	ctx := t.Context()
	results := make(chan error, 2)
	go func() { results <- w.doors.Retitle(ctx, w.place.ID) }()
	select {
	case <-arrived:
	case <-time.After(10 * time.Second):
		t.Fatal("первое переименование не дошло до ядра")
	}
	go func() { results <- w.doors.Retitle(ctx, w.place.ID) }()
	// Второе успело бы до ядра, не будь замка.
	select {
	case <-arrived:
		close(release)
		t.Fatal("второе переименование ушло в ядро, пока шло первое")
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	for range 2 {
		select {
		case err := <-results:
			if err != nil {
				t.Fatalf("Retitle: %v", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("Retitle не закончился")
		}
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{roomID + " Игры"}) {
		t.Fatalf("переименования %v, ждали одно", got)
	}
	if got := w.boundTitle(w.place.ID); got != "Игры" {
		t.Fatalf("название привязки %q", got)
	}
}

func TestEnterReboundDuringRetitle(t *testing.T) {
	// Волна правок А: вход Mini App переименовывает встречу места до входа (название привязки отстало от беседы), и
	// ядро на это ждут до 10 с. Пока ждали, встречу отвязали и привязали к месту другую — ручательство (`admit: true`)
	// за прежнюю встречу не уходит: привязка перечитана прямо перед входом, отказ — `503 TG_OFF`, как при смене
	// привязки во время входа с сайта; входа в ядро нет. Следующий вход идёт уже в новую встречу.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.titled("Игры") // беседу переименовали после открытия: название привязки отстало
	w.core.take()
	var once sync.Once
	w.core.respond(func(c coreCall) (int, string) {
		if c.Method == http.MethodPut && strings.HasSuffix(c.Path, "/title") {
			once.Do(func() {
				ctx := context.Background()
				if revoked, err := w.st.RevokeBinding(ctx, w.place.ID, roomID, store.RevokedAdmin); err != nil || !revoked {
					t.Errorf("отвязка: %v, %v", revoked, err)
				}
				if _, err := w.st.Bind(ctx, store.Binding{PlaceID: w.place.ID, RoomID: otherRoom, Title: "Игры",
					Method: store.BoundCreated, BoundBy: adminID}); err != nil {
					t.Errorf("привязка другой встречи: %v", err)
				}
			})
		}
		return 0, ""
	})
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusServiceUnavailable ||
		a.code() != "TG_OFF" {
		t.Fatalf("вход, пока привязку сменили: %d %s; ждали 503 TG_OFF", a.status, a.raw)
	}
	for _, c := range w.core.take() {
		if strings.HasSuffix(c.Path, "/enter") {
			t.Fatalf("вход ушёл в ядро: %s %s", c.Method, c.Path)
		}
	}
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusOK || a.raw != admission(otherRoom, "Планёрка") {
		t.Fatalf("следующий вход: %d %s; ждали новую встречу места", a.status, a.raw)
	}
}

func TestSessionShowsChatTitle(t *testing.T) {
	// Беседу переименовали, пока служба не видела (или ядро не отвечало): Mini App называет встречу как беседу сразу,
	// а встреча и привязка догоняют при открытии — app/session и app/place.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.titled("Игры")
	w.renameRefused(http.StatusServiceUnavailable, "")
	token, a := w.open(borisUser, w.place.ID)
	if got := canonical(mustJSON(a.body["meeting"])); got != canonical(`{"roomId":"`+roomID+`","title":"Игры"}`) {
		t.Fatalf("встреча в ответе сессии: %s", got)
	}
	if got := w.boundTitle(w.place.ID); got != chatTitle {
		t.Fatalf("привязка %q, ждали прежнюю: ядро не ответило", got)
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{roomID + " Игры"}) {
		t.Fatalf("переименования %v", got)
	}

	w.core.respond(nil)
	a = w.request("app/place", token, "", true)
	if a.status != http.StatusOK || canonical(mustJSON(a.body["meeting"])) !=
		canonical(`{"roomId":"`+roomID+`","title":"Игры"}`) {
		t.Fatalf("app/place: %d %s", a.status, a.raw)
	}
	if got := renames(w.core.take()); !slices.Equal(got, []string{roomID + " Игры"}) {
		t.Fatalf("переименования %v", got)
	}
	if got := w.boundTitle(w.place.ID); got != "Игры" {
		t.Fatalf("название привязки %q", got)
	}
	// Догнали — следующее открытие ядро не спрашивает.
	w.open(borisUser, w.place.ID)
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро: %+v", calls)
	}
}

func TestCustomTitleFromStep3IsReplaced(t *testing.T) {
	// Review Focus 4: встреча беседы, созданная до шага 4а со своим названием, при первом открытии называется как
	// беседа; дверь — по новому названию.
	w := newWorld(t)
	w.titled("Игры")
	w.bindAs(w.place.ID, roomID, "Вечер с друзьями")
	w.tg.take()

	_, a := w.open(annaUser, w.place.ID)
	if got := canonical(mustJSON(a.body["meeting"])); got != canonical(`{"roomId":"`+roomID+`","title":"Игры"}`) {
		t.Fatalf("встреча в ответе сессии: %s", got)
	}
	calls := w.core.take()
	if got := renames(calls); !slices.Equal(got, []string{roomID + " Игры"}) || len(calls) != 1 {
		t.Fatalf("запросы к ядру %+v", calls)
	}
	if got := w.boundTitle(w.place.ID); got != "Игры" {
		t.Fatalf("название привязки %q", got)
	}
	if got, want := w.edits(), []string{editDoorCall(w.place.ID, meetingDoor("Игры"))}; !slices.Equal(got, want) {
		t.Fatalf("правки двери:\n%v\nждали:\n%v", got, want)
	}
}
