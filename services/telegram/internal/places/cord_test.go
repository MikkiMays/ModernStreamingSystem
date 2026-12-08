package places

import (
	"strconv"
	"strings"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// anonymous — служебный бот, которого Telegram ставит в from сообщений анонимного админа (sender_chat — сама беседа).
var anonymous = botapi.User{ID: 1087968824, IsBot: true, FirstName: "Group", Username: "GroupAnonymousBot"}

// forum — супергруппа chatID с темами.
func forum(chatID int64) botapi.Chat {
	return botapi.Chat{ID: chatID, Type: "supergroup", Title: chatTitle, IsForum: true}
}

// forumChat — беседа-форум в учёте: бот — участник без права закрепа, добавил adder (язык — en).
func (tg *telegram) forumChat(chatID int64) store.Chat {
	tg.t.Helper()
	chat := store.Chat{ID: chatID, Type: "supergroup", Title: chatTitle, IsForum: true, Status: store.ChatActive,
		BotStatus: "member", AddedBy: adder.ID}
	err := tg.st.UpsertPerson(tg.t.Context(), store.Person{UserID: adder.ID, FirstName: adder.FirstName,
		LanguageCode: adder.LanguageCode})
	if err == nil {
		err = tg.st.UpsertChat(tg.t.Context(), chat)
	}
	if err != nil {
		tg.t.Fatalf("беседа-форум: %v", err)
	}
	return chat
}

// command — `/cord` от by в беседе chat: в теме thread (0 — General или беседа без тем), эфемерная — с номером
// ephemeral (0 — старый клиент: команда видна всем и у неё свой номер сообщения).
func command(chat botapi.Chat, by *botapi.User, thread, ephemeral int64) *botapi.Message {
	m := &botapi.Message{MessageID: 100, Chat: chat, From: by, Text: "/cord", EphemeralMessageID: ephemeral}
	if ephemeral != 0 {
		// У эфемерного сообщения номера в беседе нет.
		m.MessageID = 0
	}
	if thread != 0 {
		m.MessageThreadID, m.IsTopicMessage = thread, true
	}
	return m
}

// cord — Cord без ошибки.
func (tg *telegram) cord(m *botapi.Message) {
	tg.t.Helper()
	if err := tg.service.Cord(tg.t.Context(), m); err != nil {
		tg.t.Fatalf("Cord: %v", err)
	}
}

// ephemeralDoor — ожидаемый эфемерный sendMessage двери: как sendDoor, но только человеку receiver и, если команда
// эфемерная (ephemeral ≠ 0), ответом на неё.
func ephemeralDoor(chatID, thread int64, placeID, text, button, icon string, receiver, ephemeral int64) string {
	key := map[string]any{"text": button, "url": StartURL(bot, placeID), "style": "primary"}
	if icon != "" {
		key["icon_custom_emoji_id"] = icon
	}
	params := map[string]any{
		"chat_id":                      chatID,
		"text":                         text,
		"reply_markup":                 map[string]any{"inline_keyboard": [][]any{{key}}},
		"ephemeral_message_parameters": map[string]any{"receiver_user_id": receiver},
	}
	if thread != 0 {
		params["message_thread_id"] = thread
	}
	if ephemeral != 0 {
		params["reply_parameters"] = map[string]any{"ephemeral_message_id": ephemeral}
	}
	return "sendMessage " + compact(params)
}

func TestCordEphemeralInTopic(t *testing.T) {
	// /cord в теме: дверь места этой темы — только спросившему, ответом на его эфемерную команду; на его языке, с
	// именем темы из учёта и без подсказки о закрепе, хотя закреплять боту нельзя. У эфемерного сообщения нет номера:
	// учёт двери места не трогается.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	tg.forumChat(groupID)
	tg.topic(groupID, 7, topicName)
	from := adder

	tg.cord(command(forum(groupID), &from, 7, 77))

	placeID := tg.placesOf(groupID)[7]
	if placeID == "" {
		t.Fatalf("места темы нет: %v", tg.placesOf(groupID))
	}
	// Поля запроса — дословно, с ключами по алфавиту.
	want := "sendMessage " + `{"chat_id":` + strconv.FormatInt(groupID, 10) +
		`,"ephemeral_message_parameters":{"receiver_user_id":1001},"message_thread_id":7,` +
		`"reply_markup":{"inline_keyboard":[[{"icon_custom_emoji_id":"` + cordIcon + `","style":"primary",` +
		`"text":"Open Cord","url":"https://t.me/cord_online_bot?startapp=` + placeID + `&mode=fullscreen"}]]},` +
		`"reply_parameters":{"ephemeral_message_id":77},"text":"` + topicEN + `"}`
	tg.wantCalls("/cord в теме", want)
	tg.wantDoor(placeID, 0, false)

	// Язык — того, кто спросил, а не добавившего бота.
	russian := adder
	russian.ID, russian.LanguageCode = 3003, "ru"
	tg.cord(command(forum(groupID), &russian, 7, 78))
	tg.wantCalls("/cord по-русски", ephemeralDoor(groupID, 7, placeID, topicRU, "Открыть Cord", cordIcon, 3003, 78))
}

func TestCordInGeneralUsesPlaceZero(t *testing.T) {
	// General форума и ветка ответов в беседе без тем (message_thread_id есть, is_topic_message — нет) — место всей
	// беседы, ответ без message_thread_id. Закреплённая дверь места остаётся как была.
	tg := newTelegram(t)
	tg.forumChat(groupID)
	general := tg.place(groupID, 0)
	if err := tg.st.SetDoor(t.Context(), general.ID, store.Door{MessageID: doorID, Pinned: true}); err != nil {
		t.Fatalf("SetDoor: %v", err)
	}
	from := adder

	tg.cord(command(forum(groupID), &from, 0, 77))
	tg.wantCalls("/cord в General", ephemeralDoor(groupID, 0, general.ID, chatEN, "Open Cord", "", adder.ID, 77))

	other := groupID - 1
	tg.chat(other, "administrator", true)
	plain := tg.place(other, 0)
	reply := command(supergroup(other), &from, 0, 79)
	reply.MessageThreadID = 555
	tg.cord(reply)
	tg.wantCalls("/cord в ветке ответов", ephemeralDoor(other, 0, plain.ID, chatEN, "Open Cord", "", adder.ID, 79))

	if got := tg.placesOf(other); len(got) != 1 || got[0] != plain.ID {
		t.Fatalf("места беседы без тем: %v; ждали только место всей беседы", got)
	}
	if got := tg.placesOf(groupID); len(got) != 1 || got[0] != general.ID {
		t.Fatalf("места форума: %v; ждали только General", got)
	}
	tg.wantDoor(general.ID, doorID, true)
}

func TestCordFallsBackToPlainReply(t *testing.T) {
	// Telegram отверг эфемерный ответ (400: бот не админ, а команда не эфемерная — старый клиент; истекли 15 с) —
	// обычный ответ в ту же тему с той же дверью. В журнал — код отказа, без его текста; ответ на /cord — не дверь
	// места: не закрепляется и в учёт не идёт.
	for _, c := range []struct {
		name      string
		ephemeral int64
	}{
		{"эфемерная команда", 77},
		{"старый клиент без ephemeral_message_id", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			tg := newTelegram(t)
			tg.icons(map[string]string{"cord": cordIcon})
			tg.forumChat(groupID)
			tg.topic(groupID, 7, topicName)
			place := tg.place(groupID, 7)
			refusal := "Bad Request: EPHEMERAL_SECRET_REASON"
			tg.refuseEphemeral = `{"ok":false,"error_code":400,"description":"` + refusal + `"}`
			from := adder

			tg.cord(command(forum(groupID), &from, 7, c.ephemeral))

			tg.wantCalls("отказ эфемерному",
				ephemeralDoor(groupID, 7, place.ID, topicEN, "Open Cord", cordIcon, adder.ID, c.ephemeral),
				sendDoor(groupID, 7, place.ID, topicEN, "Open Cord", cordIcon))
			tg.wantDoor(place.ID, 0, false)
			journal := tg.journal.String()
			if !strings.Contains(journal, `"code":"400"`) {
				t.Fatalf("в журнале нет кода отказа: %s", journal)
			}
			for _, word := range []string{refusal, chatTitle, topicName, strconv.FormatInt(groupID, 10),
				strconv.FormatInt(adder.ID, 10)} {
				if strings.Contains(journal, word) {
					t.Fatalf("в журнале %q: %s", word, journal)
				}
			}
		})
	}
}

func TestCordRefusedWithoutFallback(t *testing.T) {
	// Прочие отказы (бота выгнали, 429) обычный ответ не спасёт — ошибка, без второго sendMessage; в её тексте нет ни
	// названий, ни номеров.
	tg := newTelegram(t)
	tg.forumChat(groupID)
	tg.topic(groupID, 7, topicName)
	tg.refuseEphemeral = `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the supergroup ` +
		`chat"}`
	from := adder

	err := tg.service.Cord(t.Context(), command(forum(groupID), &from, 7, 77))
	if err == nil {
		t.Fatal("Cord: отказ 403 — ждали ошибку")
	}
	if got := tg.take(); len(got) != 1 || !strings.Contains(got[0], `"ephemeral_message_parameters"`) {
		t.Fatalf("вызовы: %v — ждали только эфемерный sendMessage", got)
	}
	for _, word := range []string{chatTitle, topicName, "Open Cord", "встречи", strconv.FormatInt(groupID, 10),
		strconv.FormatInt(adder.ID, 10), adder.FirstName} {
		if strings.Contains(err.Error(), word) {
			t.Fatalf("в тексте ошибки %q: %v", word, err)
		}
	}
}

func TestCordFromAnonymousAdmin(t *testing.T) {
	// Анонимный админ (from — служебный бот) или сообщение без отправителя: эфемерный ответ получить некому — сразу
	// обычный, в ту же тему, на языке двери беседы (добавившего бота).
	for _, c := range []struct {
		name string
		from *botapi.User
	}{
		{"анонимный админ", &anonymous},
		{"без отправителя", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			tg := newTelegram(t)
			tg.icons(map[string]string{"cord": cordIcon})
			tg.forumChat(groupID)
			tg.topic(groupID, 7, topicName)
			place := tg.place(groupID, 7)
			m := command(forum(groupID), c.from, 7, 0)
			chat := forum(groupID)
			m.SenderChat = &chat

			tg.cord(m)

			tg.wantCalls("/cord анонимно", sendDoor(groupID, 7, place.ID, topicEN, "Open Cord", cordIcon))
			tg.wantDoor(place.ID, 0, false)
		})
	}
}

func TestCordCreatesUnknownTopicPlace(t *testing.T) {
	// Тема, которой нет в учёте (создана до бота): место заводится, дверь — с текстом беседы (имени темы служба не
	// знает). Вторая /cord — то же место.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	tg.forumChat(groupID)
	from := adder

	tg.cord(command(forum(groupID), &from, 9, 77))
	placeID := tg.placesOf(groupID)[9]
	if placeID == "" {
		t.Fatalf("место темы не заведено: %v", tg.placesOf(groupID))
	}
	tg.wantCalls("/cord в новой теме", ephemeralDoor(groupID, 9, placeID, chatEN, "Open Cord", cordIcon, adder.ID, 77))

	tg.cord(command(forum(groupID), &from, 9, 78))
	tg.wantCalls("/cord в той же теме", ephemeralDoor(groupID, 9, placeID, chatEN, "Open Cord", cordIcon, adder.ID,
		78))
	if got := tg.placesOf(groupID); len(got) != 1 || got[9] != placeID {
		t.Fatalf("места беседы: %v; ждали одно место темы 9", got)
	}
}

func TestCordOutsideActiveChatIsSilent(t *testing.T) {
	// Ruling 10: беседа не в учёте (роутер уже вызвал Observe — проверяющего она завела бы), бот из неё ушёл, она
	// переехала; личка — /cord без ответа и без ошибки, мест не заводится.
	tg := newTelegram(t)
	from := adder

	unknown := groupID - 5
	tg.cord(command(supergroup(unknown), &from, 0, 77))

	left := groupID - 6
	tg.chat(left, "administrator", true)
	tg.place(left, 0)
	if err := tg.st.MarkChatLeft(t.Context(), left); err != nil {
		t.Fatalf("MarkChatLeft: %v", err)
	}
	tg.cord(command(supergroup(left), &from, 0, 77))

	tg.chat(basicID, "member", false)
	if err := tg.st.MigrateChat(t.Context(), basicID, superID); err != nil {
		t.Fatalf("MigrateChat: %v", err)
	}
	tg.cord(command(botapi.Chat{ID: basicID, Type: "group", Title: chatTitle}, &from, 0, 77))

	tg.cord(command(botapi.Chat{ID: adder.ID, Type: "private"}, &from, 0, 0))

	tg.wantCalls("/cord вне живой беседы")
	if got := tg.placesOf(unknown); len(got) != 0 {
		t.Fatalf("места беседы не в учёте: %v", got)
	}
	if place := tg.onlyPlace(left); !place.Gone {
		t.Fatalf("место ушедшей беседы ожило: %+v", place)
	}
}
