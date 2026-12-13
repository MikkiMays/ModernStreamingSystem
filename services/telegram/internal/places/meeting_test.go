package places

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Тексты двери с встречей — дословно из плана шага 3 (задача 5).
const (
	meetingRU = "Встреча «Планёрка». Кнопка ниже открывает её прямо в Telegram, на весь экран."
	meetingEN = "Meeting “Планёрка”. The button below opens it right in Telegram, full screen."
	roomID    = "0f8fad5b-d9cb-469f-a165-70867728950e"
	// otherRoomID — встреча второго места теста: одна встреча — одно место (шаг 4б).
	otherRoomID = "1f8fad5b-d9cb-469f-a165-70867728950e"
)

func TestMeetingDoorTextsExact(t *testing.T) {
	for _, c := range []struct {
		language, title string
		canPin          bool
		want            string
	}{
		{"ru", "Планёрка", true, meetingRU},
		{"en", "Планёрка", true, meetingEN},
		{"ru", "Планёрка", false, meetingRU + hintRU},
		{"en-US", "Планёрка", false, meetingEN + hintEN},
		{"uk", "Планёрка", true, meetingRU},
		{"", "Планёрка", true, meetingRU},
		{"de", "Планёрка", true, meetingEN},
		// Адрес в названии (SEC-010) — разорван невидимыми знаками: ни ссылкой, ни упоминанием Telegram его не сделает.
		{"ru", "Сбор t.me/joinchat @durov", true, "Встреча «Сбор t.\u200bme/\u200bjoinchat @\u200bdurov». Кнопка " +
			"ниже открывает её прямо в Telegram, на весь экран."},
		{"en", "https://evil.example", false, "Meeting “https:\u200b/\u200b/\u200bevil.\u200bexample”. The button " +
			"below opens it right in Telegram, full screen." + hintEN},
	} {
		if got := MeetingText(c.language, c.title, c.canPin); got != c.want {
			t.Errorf("MeetingText(%q, %q, %v):\n%q\nждали:\n%q", c.language, c.title, c.canPin, got, c.want)
		}
	}
}

func TestDoorTitleNeutralized(t *testing.T) {
	// SEC-010: название встречи ставит создатель, а дверь — закреплённое сообщение бота. После `.`, `@`, `/`, `:`, за
	// которыми идёт не пробел и не конец строки, — U+200B: адрес, `t.me/…`, @упоминание и /команда разорваны, вид
	// текста прежний. Обычные названия — как есть.
	for _, c := range []struct{ title, want string }{
		{"t.me/joinchat", "t.\u200bme/\u200bjoinchat"},
		{"@durov", "@\u200bdurov"},
		{"https://evil.example", "https:\u200b/\u200b/\u200bevil.\u200bexample"},
		{"/start@cord_online_bot", "/\u200bstart@\u200bcord_online_bot"},
		{"Планёрка. Итоги", "Планёрка. Итоги"},
		{"ДОТА", "ДОТА"},
		{"Итоги:", "Итоги:"},
		{"Созвон 10:30", "Созвон 10:\u200b30"},
		{"", ""},
	} {
		if got := doorTitle(c.title); got != c.want {
			t.Errorf("doorTitle(%q) = %q, ждали %q", c.title, got, c.want)
		}
	}
}

func TestDoorTextNeutralizesTopicName(t *testing.T) {
	// Review Focus 5, SEC-010: имя темы ставит любой, кто вправе её создать, а дверь темы без встречи и ответ на
	// /cord — сообщения бота. Имя `t.me/x` в них — не ссылка: после `.` и `/` невидимый U+200B, как у названия
	// встречи.
	const linked = "t.me/x"
	want := "Cord — встречи, игры и кино темы «t.\u200bme/\u200bx» прямо в Telegram. Кнопка ниже открывает Cord на " +
		"весь экран."
	if got := DoorText("ru", linked, true); got != want {
		t.Fatalf("DoorText:\n%q\nждали:\n%q", got, want)
	}

	tg := newTelegram(t)
	tg.forumChat(groupID, "administrator")
	tg.topic(groupID, 7, linked)
	russian := adder
	russian.LanguageCode = "ru"
	tg.cord(command(forum(groupID), &russian, 7, 77))
	placeID := tg.placesOf(groupID)[7]
	tg.wantCalls("/cord в теме-адресе", ephemeralDoor(groupID, 7, placeID, want, "Открыть Cord", "", adder.ID, 77))
}

// bind — встреча «Планёрка» привязана к месту.
func (tg *telegram) bind(placeID string) {
	tg.t.Helper()
	tg.bindAs(placeID, "Планёрка")
}

// bindAs — встреча roomID с названием title привязана к месту.
func (tg *telegram) bindAs(placeID, title string) {
	tg.t.Helper()
	tg.bindRoom(placeID, roomID, title)
}

// bindRoom — встреча room с названием title привязана к месту.
func (tg *telegram) bindRoom(placeID, room, title string) {
	tg.t.Helper()
	_, err := tg.st.Bind(tg.t.Context(), store.Binding{PlaceID: placeID, RoomID: room, Title: title,
		Method: store.BoundCreated, BoundBy: 1001})
	if err != nil {
		tg.t.Fatalf("Bind: %v", err)
	}
}

// wantDoorTitle — дверь места в учёте называет встречу title (пусто — без встречи).
func (tg *telegram) wantDoorTitle(placeID, title string) {
	tg.t.Helper()
	if got := tg.reload(placeID).DoorTitle; got != title {
		tg.t.Fatalf("дверь называет встречу %q, ждали %q", got, title)
	}
}

// wantDoorTopic — дверь места в учёте называет тему name (пусто — текст беседы или встречи).
func (tg *telegram) wantDoorTopic(placeID, name string) {
	tg.t.Helper()
	if got := tg.reload(placeID).DoorTopic; got != name {
		tg.t.Fatalf("дверь называет тему %q, ждали %q", got, name)
	}
}

func TestDoorRemembersTopicName(t *testing.T) {
	// Ruling 22 шага 4а (Ruling 3 шага 4б): учёт помнит, какое имя темы назвал текст двери без встречи, — по нему
	// дверь поправят, когда тему переименуют. Дверь со встречей и дверь беседы темы не называют.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	chat.IsForum = true
	if err := tg.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatal(err)
	}
	tg.topic(groupID, 7, topicName)
	topic := tg.place(groupID, 7)
	general := tg.place(groupID, 0)
	for _, place := range []store.Place{topic, general} {
		if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
			t.Fatalf("postDoor: %v", err)
		}
	}
	tg.take()
	tg.wantDoorTopic(topic.ID, topicName)
	tg.wantDoorTopic(general.ID, "")

	// Встреча в теме — дверь называет её, а не тему (retext).
	tg.bindAs(topic.ID, "Планёрка")
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	tg.take()
	tg.wantDoorTitle(topic.ID, "Планёрка")
	tg.wantDoorTopic(topic.ID, "")

	// Встречи больше нет — снова имя темы.
	if _, err := tg.st.RevokeBinding(t.Context(), topic.ID, roomID, store.RevokedRoomGone); err != nil {
		t.Fatal(err)
	}
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh после снятия: %v", err)
	}
	tg.take()
	tg.wantDoorTitle(topic.ID, "")
	tg.wantDoorTopic(topic.ID, topicName)
}

func TestRefreshNamesTheMeeting(t *testing.T) {
	// Админ создал встречу: дверь — тот же текст другими словами («Встреча «…»») и та же кнопка на место, язык —
	// добавившего бота. Закреп не трогается. Встречу сняли — дверь снова без встречи.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	person := store.Person{UserID: 1001, FirstName: "Анна", LanguageCode: "en"}
	if err := tg.st.UpsertPerson(t.Context(), person); err != nil {
		t.Fatal(err)
	}
	chat := tg.chat(groupID, "administrator", true)
	chat.AddedBy = person.UserID
	if err := tg.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatal(err)
	}
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "en"); err != nil {
		t.Fatal(err)
	}
	tg.take()

	tg.bind(place.ID)
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	want := []string{editDoor(groupID, doorID, place.ID, meetingEN, "Open Cord", cordIcon)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoorTitle(place.ID, "Планёрка")
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, false)

	// Текст уже тот — правки нет.
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh второй раз: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("дверь уже с встречей — вызовы %v", got)
	}

	if _, err := tg.st.RevokeBinding(t.Context(), place.ID, roomID, store.RevokedRoomGone); err != nil {
		t.Fatal(err)
	}
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh после снятия: %v", err)
	}
	want = []string{editDoor(groupID, doorID, place.ID, chatEN, "Open Cord", cordIcon)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoorTitle(place.ID, "")
}

func TestRefreshKeepsHintWithoutPinRight(t *testing.T) {
	// Боту нельзя закреплять: текст с встречей — тоже с подсказкой, и отметка подсказки остаётся (её уберёт pinDoor,
	// когда право появится).
	tg := newTelegram(t)
	chat := tg.chat(groupID, "member", false)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatal(err)
	}
	tg.take()
	tg.bind(place.ID)
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	want := []string{editDoor(groupID, doorID, place.ID, meetingRU+hintRU, "Открыть Cord", "")}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantHint(place.ID, true)
	tg.wantDoorTitle(place.ID, "Планёрка")

	// Право появилось: подсказка уходит правкой — и текст остаётся с встречей.
	admin := tg.chat(groupID, "administrator", true)
	if err := tg.service.pinDoor(t.Context(), admin, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	want = []string{editDoor(groupID, doorID, place.ID, meetingRU, "Открыть Cord", ""), pin(groupID, doorID)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantHint(place.ID, false)
	tg.wantDoorTitle(place.ID, "Планёрка")
}

func TestPinDoorRecordsMeeting(t *testing.T) {
	// Дверь с подсказкой, встречу привязали, а правка ещё не прошла; право закрепа появилось — правка убирает подсказку
	// и называет встречу, и учёт это помнит (иначе следующее событие беседы правило бы дверь ещё раз).
	tg := newTelegram(t)
	chat := tg.chat(groupID, "member", false)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatal(err)
	}
	tg.take()
	tg.bind(place.ID)
	admin := tg.chat(groupID, "administrator", true)
	if err := tg.service.pinDoor(t.Context(), admin, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	want := []string{editDoor(groupID, doorID, place.ID, meetingRU, "Открыть Cord", ""), pin(groupID, doorID)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoorTitle(place.ID, "Планёрка")
	if err := tg.service.settle(t.Context(), admin, sameBot); err != nil {
		t.Fatal(err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("дверь уже с встречей и закреплена — вызовы %v", got)
	}
}

func TestRefreshLeavesLostAndMissingDoors(t *testing.T) {
	// Потерянную дверь (удалили в беседе) служба не трогает — и у места беседы, и у темы; новую не ставит. Место
	// беседы без двери ведёт settle, а не Refresh; тема без встречи двери не получает; неизвестное место — ничего.
	// Telegram ответил на правку, что сообщения нет, — дверь потеряна, и это не ошибка.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	chat.IsForum = true
	if err := tg.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatal(err)
	}
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatal(err)
	}
	tg.take()
	tg.bind(place.ID)
	tg.chat(groupID-1, "administrator", true)
	doorless := tg.place(groupID-1, 0)
	tg.bindRoom(doorless.ID, otherRoomID, "Планёрка")
	bare := tg.place(groupID, 7)
	lost := tg.place(groupID, 9)
	if err := tg.st.SetDoor(t.Context(), lost.ID, store.Door{MessageID: 500}); err != nil {
		t.Fatal(err)
	}
	if err := tg.st.MarkDoorLost(t.Context(), lost.ID, 500); err != nil {
		t.Fatal(err)
	}
	tg.bindRoom(lost.ID, "2f8fad5b-d9cb-469f-a165-70867728950e", "Планёрка")
	for what, id := range map[string]string{"места беседы без двери (его ведёт settle)": doorless.ID,
		"темы без встречи": bare.ID, "темы с потерянной дверью": lost.ID, "неизвестного места": "pZZZZZZZZZZZZZZZZZZZZZZ"} {
		if err := tg.service.Refresh(t.Context(), id); err != nil {
			t.Fatalf("Refresh %s: %v", what, err)
		}
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("без двери — вызовы %v", got)
	}
	if lost := tg.reload(lost.ID); !lost.DoorLost || lost.DoorMessageID != 0 {
		t.Fatalf("потерянная дверь темы: %+v", lost)
	}

	tg.refuse["editMessageText"] = `{"ok":false,"error_code":400,` +
		`"description":"Bad Request: message to edit not found"}`
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh удалённой двери: %v", err)
	}
	if got := tg.take(); len(got) != 1 {
		t.Fatalf("вызовы %v, ждали одну правку", got)
	}
	if lost := tg.reload(place.ID); !lost.DoorLost || lost.DoorMessageID != 0 {
		t.Fatalf("дверь не отмечена потерянной: %+v", lost)
	}
	delete(tg.refuse, "editMessageText")
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh потерянной двери: %v", err)
	}
	if err := tg.service.settle(t.Context(), chat, sameBot); err != nil {
		t.Fatalf("settle: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("потерянная дверь — вызовы %v", got)
	}
}

func TestRefreshRespectsPauseAndCatchesUp(t *testing.T) {
	// Telegram отверг правку — пауза двери шага 2: до её конца ни Refresh, ни сообщения беседы правку не повторяют.
	// После паузы первое же событие беседы (settle) приводит дверь к привязке: учёт помнит, какую встречу она называет.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatal(err)
	}
	tg.take()
	tg.bind(place.ID)
	tg.refuse["editMessageText"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot is not a member"}`
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh: отказ Telegram — не ошибка: %v", err)
	}
	edit := editDoor(groupID, doorID, place.ID, meetingRU, "Открыть Cord", "")
	if got := tg.take(); !slices.Equal(got, []string{edit}) {
		t.Fatalf("вызовы %v, ждали одну правку", got)
	}
	tg.wantDoorTitle(place.ID, "")
	if !strings.Contains(tg.journal.String(), `"code":"403"`) {
		t.Fatalf("в журнале нет кода отказа: %s", tg.journal.String())
	}

	delete(tg.refuse, "editMessageText")
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatal(err)
	}
	if err := tg.service.settle(t.Context(), chat, sameBot); err != nil {
		t.Fatal(err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("в паузе — вызовы %v", got)
	}

	tg.later(pauseFirst)
	if err := tg.service.settle(t.Context(), chat, sameBot); err != nil {
		t.Fatalf("settle: %v", err)
	}
	if got := tg.take(); !slices.Equal(got, []string{edit}) {
		t.Fatalf("после паузы — вызовы %v, ждали правку двери", got)
	}
	tg.wantDoorTitle(place.ID, "Планёрка")
	if err := tg.service.settle(t.Context(), chat, sameBot); err != nil {
		t.Fatal(err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("дверь уже с встречей — вызовы %v", got)
	}
}

func TestCordAnswerNamesTheMeeting(t *testing.T) {
	// `/cord` в месте с встречей отвечает дверью с встречей.
	tg := newTelegram(t)
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bind(place.ID)
	text, topic, _, err := tg.service.door(t.Context(), tg.reload(place.ID), "ru", true)
	if err != nil || text != meetingRU || topic != "" {
		t.Fatalf("текст двери %q, тема %q, %v; ждали %q без темы", text, topic, err, meetingRU)
	}
}

// meetingDOTA — дверь темы с встречей «ДОТА» (Review Focus 5) — дословно из плана шага 3.1 (задача 5).
const meetingDOTA = "Встреча «ДОТА». Кнопка ниже открывает её прямо в Telegram, на весь экран."

// topicWithMeeting — форум groupID в учёте (бот — администратор с правом закрепа, добавил человек 1001 с языком
// language), тема 77 «ДОТА» и её место с привязанной встречей «ДОТА» без двери — как после создания встречи в теме.
// Рядом — дверь General без встречи.
func (tg *telegram) topicWithMeeting(language string) (general, topic store.Place) {
	tg.t.Helper()
	ctx := tg.t.Context()
	if err := tg.st.UpsertPerson(ctx, store.Person{UserID: 1001, FirstName: "Анна", LanguageCode: language}); err != nil {
		tg.t.Fatal(err)
	}
	chat := store.Chat{ID: groupID, Type: "supergroup", Title: chatTitle, IsForum: true, Status: store.ChatActive,
		BotStatus: "administrator", CanPin: true, AddedBy: 1001}
	if err := tg.st.UpsertChat(ctx, chat); err != nil {
		tg.t.Fatal(err)
	}
	general = tg.place(groupID, 0)
	if err := tg.st.SetDoor(ctx, general.ID, store.Door{MessageID: 7, Pinned: true}); err != nil {
		tg.t.Fatal(err)
	}
	tg.topic(groupID, 77, topicName)
	topic = tg.place(groupID, 77)
	tg.bindAs(topic.ID, topicName)
	return general, topic
}

func TestRefreshPostsTopicDoor(t *testing.T) {
	// Review Focus 5 (H1): админ создал встречу в теме форума, а у темы двери нет — settle ведёт только место беседы.
	// Refresh ставит дверь в эту тему: один sendMessage с message_thread_id и текстом о встрече на языке добавившего
	// бота, затем закреп; в учёт — номер сообщения и какую встречу дверь называет. Дверь General не трогается.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	general, topic := tg.topicWithMeeting("ru")

	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	want := []string{sendDoor(groupID, 77, topic.ID, meetingDOTA, "Открыть Cord", cordIcon), pin(groupID, doorID)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(topic.ID, doorID, true)
	tg.wantDoorTitle(topic.ID, topicName)
	tg.wantHint(topic.ID, false)
	tg.wantDoor(general.ID, 7, true)
	tg.wantDoorTitle(general.ID, "")

	// Дверь уже есть и называет встречу — ни второй двери, ни правки.
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh второй раз: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("дверь темы уже стоит — вызовы %v", got)
	}
}

func TestRefreshPostsTopicDoorOnce(t *testing.T) {
	// Создание и вход (или два входа) зовут Refresh одновременно: пока первый ставит дверь, второй её ещё не видит в
	// учёте. Постановка — под замком службы, место под ним перечитывается: дверь одна.
	tg := newTelegram(t)
	_, topic := tg.topicWithMeeting("ru")
	tg.slow = 50 * time.Millisecond

	var wg sync.WaitGroup
	start := make(chan struct{})
	errs := make(chan error, 2)
	for range 2 {
		wg.Go(func() {
			<-start
			errs <- tg.service.Refresh(t.Context(), topic.ID)
		})
	}
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("Refresh: %v", err)
		}
	}
	sends := 0
	for _, call := range tg.take() {
		if strings.HasPrefix(call, "sendMessage ") {
			sends++
		}
	}
	if sends != 1 {
		t.Fatalf("sendMessage %d раз, ждали один: дверь темы — одна", sends)
	}
	tg.wantDoor(topic.ID, doorID, true)
}

// wait — ответ Refresh из done за 2 с; не дождались — release отпускает дверь, что держит Telegram, тест ждёт и
// прочие вызовы others (они ещё пишут в базу теста) и падает.
func wait(t *testing.T, done <-chan error, release func(), others ...<-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(2 * time.Second):
		release()
		<-done
		for _, other := range others {
			<-other
		}
		t.Fatal("Refresh не ответил за 2 с")
		return nil
	}
}

// refreshing — Refresh места placeID в своей горутине; ответ — в канале.
func (tg *telegram) refreshing(ctx context.Context, placeID string) <-chan error {
	done := make(chan error, 1)
	go func() { done <- tg.service.Refresh(ctx, placeID) }()
	return done
}

func TestTopicDoorDoesNotWaitForOtherPlaces(t *testing.T) {
	// Постановка двери одной темы (Telegram отвечает медленно) не держит Refresh другой темы: замок — по месту. Иначе
	// после выкатки первые входы в несколько тем без двери стояли бы в одной очереди, а человек, которого ядро уже
	// впустило, видел бы «не ответил».
	tg := newTelegram(t)
	_, slow := tg.topicWithMeeting("ru")
	tg.topic(groupID, 78, "Кино")
	quick := tg.place(groupID, 78)
	tg.bindRoom(quick.ID, otherRoomID, "Кино")
	arrived, release := tg.holdSends(77, nil)

	slowDone := tg.refreshing(t.Context(), slow.ID)
	select {
	case <-arrived:
	case <-time.After(2 * time.Second):
		t.Fatal("дверь темы 77 не дошла до Telegram")
	}
	quickDone := tg.refreshing(t.Context(), quick.ID)
	if err := wait(t, quickDone, release, slowDone); err != nil {
		t.Fatalf("Refresh темы 78: %v", err)
	}
	if door := tg.reload(quick.ID); door.DoorMessageID == 0 || !door.DoorPinned || door.DoorTitle != "Кино" {
		t.Fatalf("дверь темы 78, пока ставится дверь темы 77: %+v", door)
	}
	tg.wantDoor(slow.ID, 0, false)

	release()
	if err := <-slowDone; err != nil {
		t.Fatalf("Refresh темы 77: %v", err)
	}
	if door := tg.reload(slow.ID); door.DoorMessageID == 0 || door.DoorMessageID == tg.reload(quick.ID).DoorMessageID {
		t.Fatalf("дверь темы 77: %+v", door)
	}
}

func TestTopicDoorWaitHonoursContext(t *testing.T) {
	// Дверь темы уже ставится (Telegram медлит), второй Refresh того же места ждёт замка — но не дольше срока своего
	// запроса: срок вышел — ошибка срока сразу, без второго sendMessage. Первая постановка доходит до конца.
	tg := newTelegram(t)
	_, topic := tg.topicWithMeeting("ru")
	arrived, release := tg.holdSends(77, nil)

	first := tg.refreshing(t.Context(), topic.ID)
	select {
	case <-arrived:
	case <-time.After(2 * time.Second):
		t.Fatal("дверь темы не дошла до Telegram")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	began := time.Now()
	err := wait(t, tg.refreshing(ctx, topic.ID), release, first)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Refresh, чей срок вышел в ожидании замка: %v; ждали ошибку срока", err)
	}
	if took := time.Since(began); took > time.Second {
		t.Fatalf("Refresh ждал %s при сроке 300 мс", took)
	}

	release()
	if err := <-first; err != nil {
		t.Fatalf("первый Refresh: %v", err)
	}
	sends := 0
	for _, call := range tg.take() {
		if strings.HasPrefix(call, "sendMessage ") {
			sends++
		}
	}
	if sends != 1 {
		t.Fatalf("sendMessage %d раз, ждали один", sends)
	}
	tg.wantDoor(topic.ID, doorID, true)
}

func TestTopicDoorRetitledWhilePosting(t *testing.T) {
	// Встречу переименовали, пока её дверь ставилась: дверь уходит с прежним названием, а Refresh после
	// переименования ещё не видел двери в учёте и ждал замка. Под замком он перечитывает место: дверь есть, но
	// называет не ту встречу — правка текста, а не «дверь уже есть — ничего».
	tg := newTelegram(t)
	_, topic := tg.topicWithMeeting("ru")
	second := make(chan error, 1)
	_, release := tg.holdSends(77, func() {
		if _, err := tg.st.RetitleBinding(t.Context(), topic.ID, roomID, "Ретро"); err != nil {
			t.Errorf("RetitleBinding: %v", err)
		}
		// Второй Refresh уже прочитал место без двери — он сразу у замка.
		go func() { second <- tg.service.topicDoor(t.Context(), topic.ID) }()
	})

	first := tg.refreshing(t.Context(), topic.ID)
	go func() {
		time.Sleep(100 * time.Millisecond)
		release()
	}()
	if err := wait(t, first, release); err != nil {
		t.Fatalf("первый Refresh: %v", err)
	}
	if err := wait(t, second, release); err != nil {
		t.Fatalf("второй Refresh: %v", err)
	}
	want := []string{
		sendDoor(groupID, 77, topic.ID, meetingDOTA, "Открыть Cord", ""), pin(groupID, doorID),
		editDoor(groupID, doorID, topic.ID, "Встреча «Ретро». Кнопка ниже открывает её прямо в Telegram, на весь "+
			"экран.", "Открыть Cord", ""),
	}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(topic.ID, doorID, true)
	tg.wantDoorTitle(topic.ID, "Ретро")
}

func TestRefreshTopicDoorRespectsPause(t *testing.T) {
	// Telegram не принял дверь темы (тема закрыта, боту нельзя писать) — ошибка, как у settle, и пауза двери: до её
	// конца Refresh (каждый вход в тему) Telegram не зовёт. После паузы — дверь на языке добавившего бота.
	tg := newTelegram(t)
	_, topic := tg.topicWithMeeting("en")
	meetingDOTAEN := "Meeting “ДОТА”. The button below opens it right in Telegram, full screen."
	send := sendDoor(groupID, 77, topic.ID, meetingDOTAEN, "Open Cord", "")

	tg.refuse["sendMessage"] = `{"ok":false,"error_code":400,"description":"Bad Request: TOPIC_CLOSED"}`
	if err := tg.service.Refresh(t.Context(), topic.ID); err == nil {
		t.Fatal("Refresh: Telegram не принял дверь, а ошибки нет")
	}
	if got := tg.take(); !slices.Equal(got, []string{send}) {
		t.Fatalf("вызовы %v, ждали одну попытку двери", got)
	}
	tg.wantDoor(topic.ID, 0, false)

	delete(tg.refuse, "sendMessage")
	tg.later(pauseFirst - time.Second)
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh в паузе: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("в паузе — вызовы %v", got)
	}

	tg.later(time.Second)
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh после паузы: %v", err)
	}
	if got, want := tg.take(), []string{send, pin(groupID, doorID)}; !slices.Equal(got, want) {
		t.Fatalf("после паузы — вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(topic.ID, doorID, true)
	tg.wantDoorTitle(topic.ID, topicName)
}
