package places

import (
	"slices"
	"strings"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Тексты двери с встречей — дословно из плана шага 3 (задача 5).
const (
	meetingRU = "Встреча «Планёрка». Кнопка ниже открывает её прямо в Telegram, на весь экран."
	meetingEN = "Meeting “Планёрка”. The button below opens it right in Telegram, full screen."
	roomID    = "0f8fad5b-d9cb-469f-a165-70867728950e"
)

func TestMeetingDoorTextsExact(t *testing.T) {
	for _, c := range []struct {
		language string
		canPin   bool
		want     string
	}{
		{"ru", true, meetingRU},
		{"en", true, meetingEN},
		{"ru", false, meetingRU + hintRU},
		{"en-US", false, meetingEN + hintEN},
		{"uk", true, meetingRU},
		{"", true, meetingRU},
		{"de", true, meetingEN},
	} {
		if got := MeetingText(c.language, "Планёрка", c.canPin); got != c.want {
			t.Errorf("MeetingText(%q, …, %v):\n%q\nждали:\n%q", c.language, c.canPin, got, c.want)
		}
	}
}

// bind — встреча «Планёрка» привязана к месту.
func (tg *telegram) bind(placeID string) {
	tg.t.Helper()
	_, err := tg.st.Bind(tg.t.Context(), store.Binding{PlaceID: placeID, RoomID: roomID, Title: "Планёрка",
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
	// Потерянную дверь (удалили в беседе) служба не трогает; двери нет (тема без двери) или место ушло — тоже.
	// Telegram ответил на правку, что сообщения нет, — дверь потеряна, и это не ошибка.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatal(err)
	}
	tg.take()
	tg.bind(place.ID)
	topic := tg.place(groupID, 7)
	tg.bind(topic.ID)
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh места без двери: %v", err)
	}
	if err := tg.service.Refresh(t.Context(), "pZZZZZZZZZZZZZZZZZZZZZZ"); err != nil {
		t.Fatalf("Refresh неизвестного места: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("без двери — вызовы %v", got)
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
	text, _, err := tg.service.door(t.Context(), tg.reload(place.ID), "ru", true)
	if err != nil || text != meetingRU {
		t.Fatalf("текст двери %q, %v; ждали %q", text, err, meetingRU)
	}
}
