package places

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// superID — супергруппа, в которую переехала группа basicID (включили темы).
const (
	basicID int64 = -4001
	superID int64 = -1009876543210
)

// adder — кто добавляет бота (вымышленный): имя и ник — чтобы проверить, что они в учёте добавившего и только там.
var adder = botapi.User{ID: 1001, FirstName: "Анна", LastName: "Ли", Username: "anna_fake", LanguageCode: "en"}

// Положения бота в беседе.
var (
	outside = botapi.ChatMember{Status: "left"}
	plain   = botapi.ChatMember{Status: "member"}
)

// admin — бот-администратор с правом закрепа canPin (и правом тем).
func admin(canPin bool) botapi.ChatMember {
	return botapi.ChatMember{Status: "administrator", CanPinMessages: canPin, CanManageTopics: true}
}

// supergroup — супергруппа chatID с названием chatTitle, без тем.
func supergroup(chatID int64) botapi.Chat {
	return botapi.Chat{ID: chatID, Type: "supergroup", Title: chatTitle}
}

// change — положение бота в беседе chat сменилось с was на now; сделал это by.
func change(chat botapi.Chat, by botapi.User, was, now botapi.ChatMember) *botapi.ChatMemberUpdated {
	return &botapi.ChatMemberUpdated{Chat: chat, From: by, OldChatMember: was, NewChatMember: now}
}

// said — сообщение text от adder в беседе chat.
func said(chat botapi.Chat, text string) *botapi.Message {
	from := adder
	return &botapi.Message{MessageID: 100, Chat: chat, From: &from, Text: text}
}

// joined — Joined без ошибки.
func (tg *telegram) joined(m *botapi.ChatMemberUpdated) {
	tg.t.Helper()
	if err := tg.service.Joined(tg.t.Context(), m); err != nil {
		tg.t.Fatalf("Joined: %v", err)
	}
}

// rights — Rights без ошибки.
func (tg *telegram) rights(m *botapi.ChatMemberUpdated) {
	tg.t.Helper()
	if err := tg.service.Rights(tg.t.Context(), m); err != nil {
		tg.t.Fatalf("Rights: %v", err)
	}
}

// observe — Observe без ошибки; автор сообщения вправе привести бота (проверяющий).
func (tg *telegram) observe(m *botapi.Message) {
	tg.t.Helper()
	tg.observeBy(m, true)
}

// observeBy — Observe без ошибки; allowed — автор вправе привести бота (роутер: gate.Allowed).
func (tg *telegram) observeBy(m *botapi.Message, allowed bool) {
	tg.t.Helper()
	if err := tg.service.Observe(tg.t.Context(), m, allowed); err != nil {
		tg.t.Fatalf("Observe: %v", err)
	}
}

// wantCalls — вызовы Bot API с прошлого take — ровно want.
func (tg *telegram) wantCalls(what string, want ...string) {
	tg.t.Helper()
	if got := tg.take(); !slices.Equal(got, want) {
		tg.t.Fatalf("%s — вызовы:\n%v\nждали:\n%v", what, strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// mustChat — беседа по номеру из учёта; её нет — тест падает.
func (tg *telegram) mustChat(id int64) store.Chat {
	tg.t.Helper()
	chat, found, err := tg.st.ChatByID(tg.t.Context(), id)
	if err != nil || !found {
		tg.t.Fatalf("ChatByID = %+v, %v, %v; ждали беседу", chat, found, err)
	}
	return chat
}

// placesOf — номера мест беседы chatID (и ушедших) по теме.
func (tg *telegram) placesOf(chatID int64) map[int64]string {
	tg.t.Helper()
	conn, err := pgx.Connect(tg.t.Context(), tg.address)
	if err != nil {
		tg.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	rows, err := conn.Query(tg.t.Context(), "SELECT thread_id, id FROM telegram.places WHERE chat_id = $1", chatID)
	if err != nil {
		tg.t.Fatal(err)
	}
	places := map[int64]string{}
	for rows.Next() {
		var thread int64
		var id string
		if err := rows.Scan(&thread, &id); err != nil {
			tg.t.Fatal(err)
		}
		places[thread] = id
	}
	if err := rows.Err(); err != nil {
		tg.t.Fatal(err)
	}
	return places
}

// onlyPlace — единственное место беседы chatID — место всей беседы (тема 0).
func (tg *telegram) onlyPlace(chatID int64) store.Place {
	tg.t.Helper()
	places := tg.placesOf(chatID)
	if len(places) != 1 || places[0] == "" {
		tg.t.Fatalf("места беседы: %v; ждали ровно одно — всей беседы", places)
	}
	return tg.reload(places[0])
}

// getChat, getChatMember — ожидаемые вызовы ленивого учёта беседы chatID: сама беседа и права бота в ней.
func getChat(chatID int64) string {
	return "getChat " + `{"chat_id":` + strconv.FormatInt(chatID, 10) + `}`
}

func getChatMember(chatID int64) string {
	return "getChatMember " + `{"chat_id":` + strconv.FormatInt(chatID, 10) + `,"user_id":` +
		strconv.FormatInt(botID, 10) + `}`
}

// fullInfo — ответ getChat (ChatFullInfo) о супергруппе chatID с темами forum и фото.
func fullInfo(chatID int64, forum bool) string {
	return `{"id":` + strconv.FormatInt(chatID, 10) + `,"type":"supergroup","title":"` + chatTitle + `",` +
		`"is_forum":` + strconv.FormatBool(forum) + `,"accent_color_id":1,"max_reaction_count":11,` +
		`"photo":{"small_file_id":"s-id","small_file_unique_id":"s-uniq","big_file_id":"b-id",` +
		`"big_file_unique_id":"b-uniq"},"accepted_gift_types":{"unlimited_gifts":false}}`
}

// botMember — ответ getChatMember о боте в положении status с правом закрепа canPin.
func botMember(status string, canPin bool) string {
	return `{"status":"` + status + `","user":{"id":` + strconv.FormatInt(botID, 10) + `,"is_bot":true,` +
		`"first_name":"Cord","username":"` + bot + `"},"can_be_edited":false,"can_pin_messages":` +
		strconv.FormatBool(canPin) + `,"can_manage_topics":false}`
}

func TestJoinRegistersChatAndAdder(t *testing.T) {
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})

	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))

	want := store.Chat{ID: groupID, Type: "supergroup", Title: chatTitle, Status: "active",
		BotStatus: "administrator", CanPin: true, CanManageTopics: true, AddedBy: adder.ID}
	if got := tg.mustChat(groupID); got != want {
		t.Fatalf("беседа %+v; ждали %+v", got, want)
	}
	person := store.Person{UserID: adder.ID, FirstName: adder.FirstName, LastName: adder.LastName,
		Username: adder.Username, LanguageCode: adder.LanguageCode}
	if got, found, err := tg.st.Person(t.Context(), adder.ID); err != nil || !found || got != person {
		t.Fatalf("добавивший = %+v, %v, %v; ждали %+v", got, found, err, person)
	}
	// Дверь — на языке добавившего, закреплена.
	place := tg.onlyPlace(groupID)
	tg.wantCalls("бота добавили админом",
		sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", cordIcon), pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, true)

	// Добавили участником или ограниченным, но с отметкой права закрепа: закреп — только у администратора, дверь —
	// с подсказкой, без закрепа.
	for i, member := range []botapi.ChatMember{
		plain,
		{Status: "restricted", IsMember: true, CanPinMessages: true, CanManageTopics: true},
	} {
		chatID := groupID - 1 - int64(i)
		tg.joined(change(supergroup(chatID), adder, outside, member))
		chat := tg.mustChat(chatID)
		if chat.BotStatus != member.Status || chat.CanPin || chat.CanManageTopics || chat.Status != "active" {
			t.Fatalf("бот %s — беседа %+v; ждали без прав", member.Status, chat)
		}
		place := tg.onlyPlace(chatID)
		tg.wantCalls("бота добавили "+member.Status,
			sendDoor(chatID, 0, place.ID, chatEN+hintEN, "Open Cord", cordIcon))
		tg.wantDoor(place.ID, doorID+1+int64(i), false)
	}
}

func TestJoinTwiceOneDoor(t *testing.T) {
	// Пачка событий одной беседы: добавление (дважды — повтор Telegram) и `/start cord` из ссылки startgroup — одно
	// место и одна дверь.
	tg := newTelegram(t)
	added := change(supergroup(groupID), adder, outside, admin(true))
	tg.joined(added)
	tg.joined(added)
	tg.observe(said(supergroup(groupID), "/start cord"))

	place := tg.onlyPlace(groupID)
	tg.wantCalls("два добавления и /start cord",
		sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""), pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, true)
}

func TestLeftMarksPlacesGone(t *testing.T) {
	tg := newTelegram(t)
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	general := tg.onlyPlace(groupID)
	topic := tg.place(groupID, 7)
	tg.take()

	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}
	if got := tg.mustChat(groupID); got.Status != "left" {
		t.Fatalf("после выхода беседа %+v; ждали left", got)
	}
	for _, id := range []string{general.ID, topic.ID} {
		if got := tg.reload(id); !got.Gone {
			t.Fatalf("после выхода место %+v не ушедшее", got)
		}
	}
	// Выход из беседы, которой нет в учёте (бот вышел сам, не оставшись), — без ошибки.
	if err := tg.service.Left(t.Context(), groupID-1); err != nil {
		t.Fatalf("Left неизвестной беседы: %v", err)
	}
	// Сообщение об удалении самого бота приходит рядом с выходом: по сообщению беседа не оживает и двери не ставит.
	tg.observe(said(supergroup(groupID), "бота удалили"))
	tg.wantCalls("выход бота и запоздалое сообщение")
	if got := tg.mustChat(groupID); got.Status != "left" {
		t.Fatalf("после запоздалого сообщения беседа %+v; ждали left", got)
	}
	if got := tg.reload(general.ID); !got.Gone {
		t.Fatalf("запоздалое сообщение оживило место %+v", got)
	}
}

func TestRejoinRevivesPlace(t *testing.T) {
	tg := newTelegram(t)
	added := change(supergroup(groupID), adder, outside, admin(true))
	tg.joined(added)
	before := tg.onlyPlace(groupID)
	tg.take()
	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}

	// Бота добавили снова: номер места прежний, дверь — новая (старая осталась от прошлой жизни).
	tg.joined(added)
	after := tg.onlyPlace(groupID)
	if after.ID != before.ID {
		t.Fatalf("номер места после возврата %s; ждали прежний %s", after.ID, before.ID)
	}
	tg.wantCalls("бота добавили снова",
		sendDoor(groupID, 0, before.ID, chatEN, "Open Cord", ""), pin(groupID, doorID+1))
	tg.wantDoor(before.ID, doorID+1, true)
	if got := tg.mustChat(groupID); got.Status != "active" {
		t.Fatalf("после возврата беседа %+v; ждали active", got)
	}
}

func TestMigrationMovesEverything(t *testing.T) {
	// Группа стала супергруппой (включили темы): migrate_to_chat_id приходит в старую группу, migrate_from_chat_id —
	// в новую, в любом порядке. Супергруппа — новый чат со своей нумерацией сообщений: двери старой группы там нет, и
	// дверь ставится заново — один раз.
	group := botapi.Chat{ID: basicID, Type: "group", Title: chatTitle}
	super := botapi.Chat{ID: superID, Type: "supergroup", Title: chatTitle, IsForum: true}
	from := adder
	movedTo := &botapi.Message{MessageID: 9, Chat: group, From: &from, MigrateToChatID: superID}
	movedFrom := &botapi.Message{MessageID: 1, Chat: super, From: &from, MigrateFromChatID: basicID}
	for _, c := range []struct {
		name   string
		events []*botapi.Message
	}{
		{"сначала migrate_to", []*botapi.Message{movedTo, movedFrom}},
		{"сначала migrate_from", []*botapi.Message{movedFrom, movedTo}},
	} {
		t.Run(c.name, func(t *testing.T) {
			tg := newTelegram(t)
			tg.joined(change(group, adder, outside, admin(true)))
			place := tg.onlyPlace(basicID)
			tg.wantDoor(place.ID, doorID, true)
			tg.take()

			for _, m := range c.events {
				tg.observe(m)
			}
			// Повтор пары тоже не задваивает дверь.
			for _, m := range c.events {
				tg.observe(m)
			}

			moved := tg.onlyPlace(superID)
			if moved.ID != place.ID {
				t.Fatalf("место в супергруппе %s; ждали прежний номер %s", moved.ID, place.ID)
			}
			if left := tg.placesOf(basicID); len(left) != 0 {
				t.Fatalf("на старом номере остались места %v", left)
			}
			tg.wantCalls("переезд", sendDoor(superID, 0, place.ID, chatEN, "Open Cord", ""), pin(superID, doorID+1))
			tg.wantDoor(place.ID, doorID+1, true)
			want := store.Chat{ID: superID, Type: "supergroup", Title: chatTitle, IsForum: true, Status: "active",
				BotStatus: "administrator", CanPin: true, CanManageTopics: true, AddedBy: adder.ID}
			if got := tg.mustChat(superID); got != want {
				t.Fatalf("новая беседа %+v; ждали %+v", got, want)
			}
			if got := tg.mustChat(basicID); got.Status != "migrated" {
				t.Fatalf("старая группа %+v; ждали migrated", got)
			}

			// Запоздалые события старой группы её не оживляют и дверей не ставят.
			tg.observe(said(group, "привет"))
			tg.rights(change(group, adder, admin(true), plain))
			tg.joined(change(group, adder, outside, admin(true)))
			tg.wantCalls("события старой группы после переезда")
			if got := tg.mustChat(basicID); got.Status != "migrated" {
				t.Fatalf("старая группа после запоздалых событий %+v; ждали migrated", got)
			}
			if left := tg.placesOf(basicID); len(left) != 0 {
				t.Fatalf("запоздалые события завели места на старом номере: %v", left)
			}
		})
	}

	t.Run("старой группы нет в учёте", func(t *testing.T) {
		// Бот был в группе до шага 2: новая беседа учитывается по getChat и правам бота в ней, место заводится
		// одно, дверь — одна, на русском (добавивший неизвестен).
		tg := newTelegram(t)
		tg.answers["getChat"] = fullInfo(superID, true)
		tg.answers["getChatMember"] = botMember("administrator", true)
		// Переезд неизвестной беседы от автора, что не вправе привести бота, — ничего: ни вызовов, ни учёта.
		tg.observeBy(movedTo, false)
		tg.observeBy(movedFrom, false)
		tg.wantCalls("переезд неизвестной группы не от проверяющего")
		for _, id := range []int64{basicID, superID} {
			if _, found, err := tg.st.ChatByID(t.Context(), id); err != nil || found {
				t.Fatalf("беседа %d учтена по переезду не от проверяющего: %v, %v", id, found, err)
			}
		}

		tg.observe(movedTo)
		tg.observe(movedFrom)

		place := tg.onlyPlace(superID)
		tg.wantCalls("переезд неизвестной группы", getChat(superID), getChatMember(superID),
			sendDoor(superID, 0, place.ID, chatRU, "Открыть Cord", ""), pin(superID, doorID))
		want := store.Chat{ID: superID, Type: "supergroup", Title: chatTitle, IsForum: true, Status: "active",
			BotStatus: "administrator", CanPin: true, PhotoFileUniqueID: "b-uniq"}
		if got := tg.mustChat(superID); got != want {
			t.Fatalf("новая беседа %+v; ждали %+v", got, want)
		}
		if got := tg.mustChat(basicID); got.Status != "migrated" {
			t.Fatalf("старая группа %+v; ждали migrated", got)
		}
	})
}

func TestTitleAndForumUpdated(t *testing.T) {
	tg := newTelegram(t)
	tg.joined(change(supergroup(groupID), adder, outside, plain))
	tg.take()
	from := adder

	renamed := botapi.Chat{ID: groupID, Type: "supergroup", Title: "Новое имя"}
	tg.observe(&botapi.Message{MessageID: 2, Chat: renamed, From: &from, NewChatTitle: "Новое имя"})
	if got := tg.mustChat(groupID); got.Title != "Новое имя" {
		t.Fatalf("после new_chat_title название %q", got.Title)
	}
	// Фото — только file_unique_id самого большого размера (последнего).
	tg.observe(&botapi.Message{MessageID: 3, Chat: renamed, From: &from,
		NewChatPhoto: []botapi.PhotoSize{{FileUniqueID: "small"}, {FileUniqueID: "big"}}})
	if got := tg.mustChat(groupID); got.PhotoFileUniqueID != "big" {
		t.Fatalf("после new_chat_photo фото %q; ждали big", got.PhotoFileUniqueID)
	}
	// Темы включили: флаг форума — из беседы любого сообщения; название — тоже.
	forum := botapi.Chat{ID: groupID, Type: "supergroup", Title: "Третье имя", IsForum: true}
	tg.observe(said(forum, "просто текст"))
	if got := tg.mustChat(groupID); !got.IsForum || got.Title != "Третье имя" || got.PhotoFileUniqueID != "big" {
		t.Fatalf("после сообщения форума беседа %+v; ждали форум «Третье имя» с прежним фото", got)
	}
	tg.observe(&botapi.Message{MessageID: 4, Chat: forum, From: &from, DeleteChatPhoto: true})
	chat := tg.mustChat(groupID)
	if chat.PhotoFileUniqueID != "" {
		t.Fatalf("после delete_chat_photo фото %q; ждали пусто", chat.PhotoFileUniqueID)
	}
	// Права бота и добавивший — прежние.
	if chat.BotStatus != "member" || chat.AddedBy != adder.ID || chat.Status != "active" {
		t.Fatalf("беседа %+v: права, добавивший или состояние сбились", chat)
	}
	tg.wantCalls("служебные сообщения беседы")
}

func TestForumTurnedOffHidesTopicPlaces(t *testing.T) {
	tg := newTelegram(t)
	forum := supergroup(groupID)
	forum.IsForum = true
	tg.joined(change(forum, adder, outside, admin(true)))
	general := tg.onlyPlace(groupID)
	topics := []store.Place{tg.place(groupID, 5), tg.place(groupID, 9)}
	tg.take()

	tg.observe(said(supergroup(groupID), "темы выключили"))

	if got := tg.mustChat(groupID); got.IsForum {
		t.Fatalf("беседа %+v; ждали без тем", got)
	}
	if got := tg.reload(general.ID); got.Gone || got.DoorMessageID != doorID || !got.DoorPinned {
		t.Fatalf("место беседы %+v; ждали живое с закреплённой дверью", got)
	}
	for _, topic := range topics {
		if got := tg.reload(topic.ID); !got.Gone {
			t.Fatalf("место темы %+v; ждали ушедшее", got)
		}
	}
	tg.wantCalls("темы выключили")
}

func TestPinWhenPromoted(t *testing.T) {
	tg := newTelegram(t)
	tg.joined(change(supergroup(groupID), adder, outside, plain))
	place := tg.onlyPlace(groupID)
	tg.wantCalls("бота добавили участником", sendDoor(groupID, 0, place.ID, chatEN+hintEN, "Open Cord", ""))

	// Админ без права закрепа — закрепа нет.
	tg.rights(change(supergroup(groupID), adder, plain, admin(false)))
	tg.wantCalls("повысили без права закрепа")
	if got := tg.mustChat(groupID); got.BotStatus != "administrator" || got.CanPin || !got.CanManageTopics {
		t.Fatalf("беседа %+v; ждали админа без права закрепа", got)
	}

	// Право закрепа появилось — подсказка о правах из текста двери уходит (правка на языке добавившего, та же
	// кнопка), затем дверь закрепляется — один раз.
	tg.rights(change(supergroup(groupID), adder, admin(false), admin(true)))
	tg.wantCalls("дали право закрепа",
		editDoor(groupID, doorID, place.ID, chatEN, "Open Cord", ""), pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, false)
	tg.rights(change(supergroup(groupID), adder, admin(true), admin(true)))
	tg.wantCalls("второе повышение")
	if got := tg.mustChat(groupID); !got.CanPin {
		t.Fatalf("беседа %+v; ждали право закрепа", got)
	}

	// Разжаловали: прав нет, дверь остаётся, вызовов нет.
	tg.rights(change(supergroup(groupID), adder, admin(true), plain))
	tg.wantCalls("разжаловали")
	if got := tg.mustChat(groupID); got.BotStatus != "member" || got.CanPin {
		t.Fatalf("беседа %+v; ждали участника без прав", got)
	}
}

func TestPinRetriedAfterRefusal(t *testing.T) {
	// Закреп сорвался (временный отказ Telegram) — следующее событие беседы повторяет его, пока не выйдет. Дверь
	// поставлена с правом закрепа — без подсказки, и повтор закрепа её не правит.
	tg := newTelegram(t)
	tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	place := tg.onlyPlace(groupID)
	tg.wantCalls("добавили, закреп сорвался",
		sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""), pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, false)

	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("сообщение — повтор закрепа", pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, false)

	delete(tg.refuse, "pinChatMessage")
	tg.rights(change(supergroup(groupID), adder, admin(true), admin(true)))
	tg.wantCalls("права — повтор закрепа", pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, true)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("закреплена — повтора нет")
}

func TestUnknownChatRegisteredLazily(t *testing.T) {
	// Бот был в беседе до шага 2: первое её сообщение — беседа по getChat и правам бота (getChatMember), без
	// добавившего; место беседы и дверь на русском.
	tg := newTelegram(t)
	tg.answers["getChat"] = fullInfo(groupID, false)
	tg.answers["getChatMember"] = botMember("administrator", true)

	tg.observe(said(supergroup(groupID), "текст"))

	place := tg.onlyPlace(groupID)
	tg.wantCalls("сообщение неизвестной беседы", getChat(groupID), getChatMember(groupID),
		sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""), pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, true)
	want := store.Chat{ID: groupID, Type: "supergroup", Title: chatTitle, Status: "active",
		BotStatus: "administrator", CanPin: true, PhotoFileUniqueID: "b-uniq"}
	if got := tg.mustChat(groupID); got != want {
		t.Fatalf("беседа %+v; ждали %+v", got, want)
	}
	tg.observe(said(supergroup(groupID), "ещё текст"))
	tg.wantCalls("второе сообщение")

	// Права сменили в беседе, которой нет в учёте: права меняет кто угодно из админов, а не тот, кто вправе
	// привести бота, — беседа не учитывается (появится через Joined или сообщение проверяющего).
	other := groupID - 1
	tg.rights(change(supergroup(other), adder, plain, admin(true)))
	tg.wantCalls("права в неизвестной беседе")
	if _, found, err := tg.st.ChatByID(t.Context(), other); err != nil || found {
		t.Fatalf("беседа учтена по правам: %v, %v", found, err)
	}
	if places := tg.placesOf(other); len(places) != 0 {
		t.Fatalf("у беседы, учтённой по правам, места %v", places)
	}

	// Бота в беседе уже нет (сообщение о его удалении пришло раньше выхода): беседа не заводится, двери нет.
	gone := groupID - 2
	tg.answers["getChat"] = fullInfo(gone, false)
	tg.answers["getChatMember"] = botMember("left", false)
	tg.observe(said(supergroup(gone), "бота удалили"))
	tg.wantCalls("бот уже не в беседе", getChat(gone), getChatMember(gone))
	if _, found, err := tg.st.ChatByID(t.Context(), gone); err != nil || found {
		t.Fatalf("беседа без бота заведена: %v, %v", found, err)
	}
	if places := tg.placesOf(gone); len(places) != 0 {
		t.Fatalf("у беседы без бота места %v", places)
	}
}

func TestUnknownChatNeedsAllowedAuthor(t *testing.T) {
	// Не проверяющий добавил бота по ссылке startgroup: `/start@бот cord` может прийти раньше my_chat_member, где
	// роутер выведет бота. По сообщению того, кто не вправе привести бота, неизвестная беседа не учитывается: ни
	// getChat, ни двери.
	tg := newTelegram(t)
	tg.answers["getChat"] = fullInfo(groupID, false)
	tg.answers["getChatMember"] = botMember("administrator", true)
	start := said(supergroup(groupID), "/start@"+bot+" cord")
	tg.observeBy(start, false)
	tg.wantCalls("/start cord не от проверяющего")
	if _, found, err := tg.st.ChatByID(t.Context(), groupID); err != nil || found {
		t.Fatalf("беседа учтена по сообщению не проверяющего: %v, %v", found, err)
	}

	// То же от проверяющего — беседа учтена, дверь одна.
	tg.observe(start)
	tg.observe(start)
	place := tg.onlyPlace(groupID)
	tg.wantCalls("/start cord от проверяющего", getChat(groupID), getChatMember(groupID),
		sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""), pin(groupID, doorID))

	// В учтённой беседе сообщение любого — обычный учёт (название), без новой двери.
	renamed := said(botapi.Chat{ID: groupID, Type: "supergroup", Title: "Новое имя"}, "текст")
	tg.observeBy(renamed, false)
	tg.wantCalls("сообщение не проверяющего в учтённой беседе")
	if got := tg.mustChat(groupID); got.Title != "Новое имя" {
		t.Fatalf("название %q; ждали «Новое имя»", got.Title)
	}
	tg.wantDoor(place.ID, doorID, true)
}

func TestOwnJoinMessageWaitsForMembership(t *testing.T) {
	// Служебное сообщение о входе или выходе самого бота может прийти раньше my_chat_member, а вправе ли добавивший,
	// роутер проверяет только там. По такому сообщению беседа не учитывается и двери не получает.
	tg := newTelegram(t)
	tg.answers["getChat"] = fullInfo(groupID, false)
	tg.answers["getChatMember"] = botMember("administrator", true)
	me := botapi.User{ID: botID, IsBot: true, FirstName: "Cord", Username: bot}
	someone := botapi.User{ID: 3003, FirstName: "Гость"}
	joinedMsg := said(supergroup(groupID), "")
	joinedMsg.NewChatMembers = []botapi.User{someone, me}
	leftMsg := said(supergroup(groupID), "")
	leftMsg.LeftChatMember = &me
	tg.observe(joinedMsg)
	tg.observe(leftMsg)
	tg.wantCalls("сообщения о входе и выходе бота")
	if _, found, err := tg.st.ChatByID(t.Context(), groupID); err != nil || found {
		t.Fatalf("беседа учтена по сообщению о входе бота: %v, %v", found, err)
	}

	// Вошёл кто-то другой — обычное сообщение: беседа учитывается лениво.
	other := said(supergroup(groupID), "")
	other.NewChatMembers = []botapi.User{someone}
	tg.observe(other)
	place := tg.onlyPlace(groupID)
	tg.wantCalls("вошёл другой", getChat(groupID), getChatMember(groupID),
		sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""), pin(groupID, doorID))
}

func TestChannelWithoutDoor(t *testing.T) {
	// Каналы в шаге 2 только учитываются: дверь в канале требует права публикации.
	tg := newTelegram(t)
	channel := botapi.Chat{ID: -1005, Type: "channel", Title: chatTitle}
	tg.joined(change(channel, adder, outside, admin(false)))
	tg.rights(change(channel, adder, admin(false), admin(true)))

	tg.wantCalls("канал")
	want := store.Chat{ID: -1005, Type: "channel", Title: chatTitle, Status: "active", BotStatus: "administrator",
		CanPin: true, CanManageTopics: true, AddedBy: adder.ID}
	if got := tg.mustChat(-1005); got != want {
		t.Fatalf("канал %+v; ждали %+v", got, want)
	}
	if places := tg.placesOf(-1005); len(places) != 0 {
		t.Fatalf("у канала места %v; ждали ни одного", places)
	}

	// Страховка postDoor: в канал и в ушедшее место дверь не уходит, и это не ошибка.
	if err := tg.service.postDoor(t.Context(), tg.mustChat(-1005), tg.place(-1005, 0), "ru"); err != nil {
		t.Fatalf("postDoor в канал: %v", err)
	}
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.st.MarkChatLeft(t.Context(), groupID); err != nil {
		t.Fatal(err)
	}
	if err := tg.service.postDoor(t.Context(), chat, tg.reload(place.ID), "ru"); err != nil {
		t.Fatalf("postDoor в ушедшее место: %v", err)
	}
	tg.wantCalls("postDoor в канал и в ушедшее место")
	tg.wantDoor(place.ID, 0, false)
}

func TestNoMessageContentStored(t *testing.T) {
	// Содержимое сообщений бесед не хранится никогда: после обработки сообщений с меткой её нет ни в одной текстовой
	// колонке схемы telegram.
	tg := newTelegram(t)
	tg.answers["getChat"] = fullInfo(groupID, true)
	tg.answers["getChatMember"] = botMember("administrator", true)
	random := make([]byte, 8)
	_, _ = rand.Read(random)
	marker := "метка-" + hex.EncodeToString(random)

	forum := supergroup(groupID)
	forum.IsForum = true
	tg.observe(said(forum, marker+" — беседа неизвестна"))
	tg.observe(said(forum, "/cord "+marker))
	inTopic := said(forum, marker+" в теме")
	inTopic.MessageThreadID, inTopic.IsTopicMessage = 7, true
	inTopic.ReplyToMessage = &botapi.Message{MessageID: 7, Chat: forum, Text: marker + " — ответ"}
	tg.observe(inTopic)
	tg.joined(change(supergroup(groupID-1), adder, outside, plain))
	tg.observe(said(supergroup(groupID-1), marker+" — беседа известна"))

	conn, err := pgx.Connect(t.Context(), tg.address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	rows, err := conn.Query(t.Context(), `
		SELECT table_name, column_name FROM information_schema.columns
		WHERE table_schema = 'telegram' AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb')`)
	if err != nil {
		t.Fatal(err)
	}
	columns, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) ([2]string, error) {
		var column [2]string
		return column, row.Scan(&column[0], &column[1])
	})
	if err != nil {
		t.Fatal(err)
	}
	// Поиск сам проверяется на том, что храниться должно: название беседы.
	found := func(value string) []string {
		var hits []string
		for _, column := range columns {
			var count int
			sql := "SELECT count(*) FROM " + pgx.Identifier{"telegram", column[0]}.Sanitize() + " WHERE " +
				pgx.Identifier{column[1]}.Sanitize() + "::text LIKE '%' || $1 || '%'"
			if err := conn.QueryRow(t.Context(), sql, value).Scan(&count); err != nil {
				t.Fatalf("%s: %v", sql, err)
			}
			if count > 0 {
				hits = append(hits, column[0]+"."+column[1])
			}
		}
		return hits
	}
	if hits := found(chatTitle); !slices.Contains(hits, "chats.title") {
		t.Fatalf("поиск по колонкам не нашёл название беседы (колонки %v, нашлось в %v)", columns, hits)
	}
	if hits := found(marker); len(hits) != 0 {
		t.Fatalf("текст сообщений в базе: %v", hits)
	}
}

func TestChatErrorsCarryNoPrivateText(t *testing.T) {
	// Ошибки обработчиков уходят опросом в журнал: в них нет ни названий бесед, ни имён, ни номеров.
	tg := newTelegram(t)
	tg.refuse["sendMessage"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked"}`
	tg.refuse["getChat"] = `{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}`
	var errs []error
	if err := tg.service.Joined(t.Context(), change(supergroup(groupID), adder, outside, admin(true))); err != nil {
		errs = append(errs, err)
	}
	if err := tg.service.Observe(t.Context(), said(supergroup(groupID-1), "секретный текст"), true); err != nil {
		errs = append(errs, err)
	}
	if len(errs) != 2 {
		t.Fatalf("ошибок %d (%v), ждали 2: дверь не принята, беседа не прочитана", len(errs), errs)
	}
	hidden := []string{chatTitle, "секретный", adder.FirstName, adder.LastName, adder.Username,
		strconv.FormatInt(adder.ID, 10), strconv.FormatInt(groupID, 10), strconv.FormatInt(groupID-1, 10), token}
	for _, err := range errs {
		for _, word := range hidden {
			if strings.Contains(err.Error(), word) {
				t.Fatalf("в тексте ошибки %q: %v", word, err)
			}
		}
	}
	for _, word := range hidden {
		if strings.Contains(tg.journal.String(), word) {
			t.Fatalf("в журнале %q: %s", word, tg.journal.String())
		}
	}
}
