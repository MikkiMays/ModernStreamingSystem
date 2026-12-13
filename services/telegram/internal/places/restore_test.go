package places

import (
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// «Вернуть кнопку» (шаг 4б, задача 5): Restore ставит месту новую дверь.

// deleteDoor — ожидаемое удаление прежней двери messageID беседы chatID.
func deleteDoor(chatID, messageID int64) string {
	return "deleteMessage " + `{"chat_id":` + strconv.FormatInt(chatID, 10) + `,"message_id":` +
		strconv.FormatInt(messageID, 10) + `}`
}

// restore — Restore места placeID без ошибки.
func (tg *telegram) restore(placeID string) {
	tg.t.Helper()
	if err := tg.service.Restore(tg.t.Context(), placeID); err != nil {
		tg.t.Fatalf("Restore: %v", err)
	}
}

func TestRestorePostsAndPins(t *testing.T) {
	// Дверь удалили в беседе (потеряна): «Вернуть кнопку» ставит новую — на языке добавившего, закрепляет её, отметка
	// «потеряна» снята. Удалять нечего: у потерянной двери сообщения нет. Дверь темы — в тему, с именем темы. Боту
	// нельзя закреплять — дверь с подсказкой, без закрепа.
	tg := newTelegram(t)
	chat := tg.forumChat(groupID, "administrator")
	general := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, general, adder.LanguageCode); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	if err := tg.st.MarkDoorLost(t.Context(), general.ID, doorID); err != nil {
		t.Fatal(err)
	}
	tg.take()

	tg.restore(general.ID)
	tg.wantCalls("дверь беседы вернули",
		sendDoor(groupID, 0, general.ID, chatEN, "Open Cord", ""), pin(groupID, doorID+1))
	tg.wantDoor(general.ID, doorID+1, true)
	if tg.reload(general.ID).DoorLost {
		t.Fatal("отметка «потеряна» осталась")
	}

	tg.topic(groupID, 7, topicName)
	topic := tg.place(groupID, 7)
	tg.restore(topic.ID)
	tg.wantCalls("дверь темы вернули",
		sendDoor(groupID, 7, topic.ID, topicEN, "Open Cord", ""), pin(groupID, doorID+2))
	tg.wantDoor(topic.ID, doorID+2, true)
	tg.wantDoorTopic(topic.ID, topicName)

	chat.CanPin = false
	if err := tg.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatal(err)
	}
	if err := tg.st.MarkDoorLost(t.Context(), general.ID, doorID+1); err != nil {
		t.Fatal(err)
	}
	tg.restore(general.ID)
	tg.wantCalls("без права закрепа", sendDoor(groupID, 0, general.ID, chatEN+hintEN, "Open Cord", ""))
	tg.wantDoor(general.ID, doorID+3, false)
	tg.wantHint(general.ID, true)
}

func TestRestoreDeletesOldDoor(t *testing.T) {
	// Дверь стоит (ушла вверх, не закреплена): новая дверь — внизу беседы, прежнее сообщение удаляется после того,
	// как новая встала. Telegram не дал удалить (старше 48 часов) — не ошибка: в журнал код, новая дверь в учёте.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	tg.take()

	tg.restore(place.ID)
	tg.wantCalls("дверь заменили", sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""),
		pin(groupID, doorID+1), deleteDoor(groupID, doorID))
	tg.wantDoor(place.ID, doorID+1, true)

	tg.refuse["deleteMessage"] = `{"ok":false,"error_code":400,"description":"Bad Request: message can't be deleted"}`
	tg.restore(place.ID)
	tg.wantCalls("прежнюю не удалить", sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""),
		pin(groupID, doorID+2), deleteDoor(groupID, doorID+1))
	tg.wantDoor(place.ID, doorID+2, true)
	if journal := tg.journal.String(); !strings.Contains(journal, `"code":"400"`) ||
		strings.Contains(journal, "can't be deleted") {
		t.Fatalf("журнал: %s", journal)
	}
}

func TestRestorePausedAndGone(t *testing.T) {
	// Telegram не принял новую дверь — ошибка и пауза двери места: следующая попытка до конца паузы — ErrDoorPaused
	// без вызовов Telegram и с тем, сколько ждать (PausedFor). Пауза вышла — дверь ставится. Место ушло, беседа не
	// `active`, канал, места нет — ErrPlaceGone без вызовов.
	tg := newTelegram(t)
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.refuse["sendMessage"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot can't send messages"}`
	err := tg.service.Restore(t.Context(), place.ID)
	var refusal *botapi.Error
	if !errors.As(err, &refusal) || errors.Is(err, ErrDoorPaused) {
		t.Fatalf("отказ Telegram: %v", err)
	}
	tg.take()
	delete(tg.refuse, "sendMessage")
	tg.later(time.Minute)
	err = tg.service.Restore(t.Context(), place.ID)
	if !errors.Is(err, ErrDoorPaused) || PausedFor(err) != pauseFirst-time.Minute {
		t.Fatalf("в паузе: %v, ждать %s", err, PausedFor(err))
	}
	tg.wantCalls("в паузе Telegram не спрошен")
	if PausedFor(errors.New("другое")) != 0 {
		t.Fatal("PausedFor другой ошибки — не 0")
	}
	tg.later(pauseFirst)
	tg.restore(place.ID)
	tg.wantCalls("пауза вышла", sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""), pin(groupID, doorID))

	channel := store.Chat{ID: groupID - 1, Type: "channel", Title: chatTitle, Status: store.ChatActive,
		BotStatus: "administrator", CanPin: true}
	if err := tg.st.UpsertChat(t.Context(), channel); err != nil {
		t.Fatal(err)
	}
	inChannel := tg.place(channel.ID, 0)
	left := tg.place(groupID-2, 0)
	tg.chat(groupID-2, "administrator", true)
	if err := tg.st.MarkChatLeft(t.Context(), groupID-2); err != nil {
		t.Fatal(err)
	}
	for name, id := range map[string]string{"канал": inChannel.ID, "беседа ушла": left.ID, "места нет": placeID} {
		if err := tg.service.Restore(t.Context(), id); !errors.Is(err, ErrPlaceGone) {
			t.Fatalf("%s: %v, ждали ErrPlaceGone", name, err)
		}
	}
	tg.wantCalls("ушедшие места")
}

func TestRestoreAndSettleOneDoor(t *testing.T) {
	// Restore (Mini App) и событие беседы (опрос) разом у места беседы без двери: дверь ставится одна — settle ждёт
	// замка места (posting) и перечитывает место под ним.
	tg := newTelegram(t)
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	arrived, release := tg.holdSends(0, nil)
	restored := make(chan error, 1)
	go func() { restored <- tg.service.Restore(t.Context(), place.ID) }()
	select {
	case <-arrived:
	case <-time.After(10 * time.Second):
		t.Fatal("Restore не дошёл до Telegram")
	}
	observed := make(chan error, 1)
	go func() {
		observed <- tg.service.Observe(t.Context(), said(supergroup(groupID), "привет"), true)
	}()
	select {
	case err := <-observed:
		release()
		t.Fatalf("событие беседы не ждало постановки двери: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	release()
	for name, done := range map[string]chan error{"Restore": restored, "Observe": observed} {
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		case <-time.After(20 * time.Second):
			t.Fatalf("%s не закончился", name)
		}
	}
	sends := 0
	for _, call := range tg.take() {
		if strings.HasPrefix(call, "sendMessage ") {
			sends++
		}
	}
	if sends != 1 {
		t.Fatalf("дверей поставлено %d, ждали одну", sends)
	}
	tg.wantDoor(place.ID, doorID, true)
}
