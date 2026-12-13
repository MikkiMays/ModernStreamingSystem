package places

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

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

// rights — Rights без ошибки; сменил положение бота тот, кто вправе его привести (проверяющий).
func (tg *telegram) rights(m *botapi.ChatMemberUpdated) {
	tg.t.Helper()
	tg.rightsBy(m, true)
}

// rightsBy — Rights без ошибки; allowed — сменивший положение бота вправе его привести (роутер: gate.Allowed).
func (tg *telegram) rightsBy(m *botapi.ChatMemberUpdated, allowed bool) {
	tg.t.Helper()
	if err := tg.service.Rights(tg.t.Context(), m, allowed); err != nil {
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
	// Закреп сорвался (временный отказ Telegram) — повтор на событии беседы, но не раньше паузы: 10 мин, с каждым
	// новым отказом вдвое. Права бота сменились — пауза прощена: прежний отказ мог уйти вместе с прежними правами.
	// Дверь поставлена с правом закрепа — без подсказки, и повтор закрепа её не правит.
	tg := newTelegram(t)
	tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	place := tg.onlyPlace(groupID)
	tg.wantCalls("добавили, закреп сорвался",
		sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""), pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, false)

	tg.observe(said(supergroup(groupID), "текст"))
	tg.later(10*time.Minute - time.Second)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("сообщения в паузе — без повтора")

	tg.later(time.Second)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("пауза вышла — повтор закрепа", pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, false)
	// Второй отказ — пауза 20 мин.
	tg.later(10 * time.Minute)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("вторая пауза вдвое длиннее")
	tg.later(10 * time.Minute)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("вторая пауза вышла", pin(groupID, doorID))

	delete(tg.refuse, "pinChatMessage")
	tg.rights(change(supergroup(groupID), adder, admin(true), admin(true)))
	tg.wantCalls("права — пауза прощена, повтор закрепа", pin(groupID, doorID))
	tg.wantDoor(place.ID, doorID, true)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("закреплена — повтора нет")
}

func TestRefusedDoorWaitsOutPause(t *testing.T) {
	// Писать в беседу боту нельзя: дверь отвергнута. Каждое сообщение беседы зовёт учёт, но дверь не повторяется на
	// каждом — следующая попытка через 10 мин, потом через 20; удачная сбрасывает паузу.
	tg := newTelegram(t)
	tg.refuse["sendMessage"] = `{"ok":false,"error_code":400,"description":"Bad Request: not enough rights to send ` +
		`text messages to the chat"}`
	tg.chat(groupID, "member", false)
	var errs int
	for range 5 {
		if err := tg.service.Observe(t.Context(), said(supergroup(groupID), "текст"), false); err != nil {
			errs++
		}
	}
	if got := methods(tg.take()); !slices.Equal(got, []string{"sendMessage"}) {
		t.Fatalf("5 сообщений в беседе, куда писать нельзя, — вызовы %v; ждали один sendMessage", got)
	}
	if errs != 1 {
		t.Fatalf("ошибок %d; ждали одну — у той попытки, что была", errs)
	}

	tg.later(10 * time.Minute)
	if err := tg.service.Observe(t.Context(), said(supergroup(groupID), "текст"), false); err == nil {
		t.Fatal("после паузы — ждали попытку и её отказ")
	}
	if got := methods(tg.take()); !slices.Equal(got, []string{"sendMessage"}) {
		t.Fatalf("после паузы — вызовы %v; ждали ещё одну попытку", got)
	}
}

func TestDoorRetriedAfterPause(t *testing.T) {
	// Пауза — не навсегда: отказ, 10 мин тишины, отказ, 20 мин тишины, удачная попытка — дверь; следующий отказ (уже
	// закрепа) — снова с 10 мин.
	tg := newTelegram(t)
	refused := `{"ok":false,"error_code":400,"description":"Bad Request: TOPIC_CLOSED"}`
	tg.refuse["sendMessage"] = refused
	tg.chat(groupID, "member", false)
	attempt := func(what string, want ...string) {
		t.Helper()
		_ = tg.service.Observe(t.Context(), said(supergroup(groupID), "текст"), true)
		if got := methods(tg.take()); !slices.Equal(got, want) {
			t.Fatalf("%s — вызовы %v; ждали %v", what, got, want)
		}
	}
	attempt("первая попытка", "sendMessage")
	tg.later(10 * time.Minute)
	attempt("через 10 мин", "sendMessage")
	tg.later(10 * time.Minute)
	attempt("через 10 мин после второго отказа — пауза 20 мин")
	tg.later(10 * time.Minute)
	delete(tg.refuse, "sendMessage")
	attempt("через 20 мин — дверь", "sendMessage")
	place := tg.onlyPlace(groupID)
	tg.wantDoor(place.ID, doorID, false)
	tg.wantHint(place.ID, true)

	// Удачная попытка сбросила паузу: отказ закрепа после повышения — снова 10 мин, а не 40.
	tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	tg.rights(change(supergroup(groupID), adder, plain, admin(true)))
	if got := methods(tg.take()); !slices.Equal(got, []string{"editMessageText", "pinChatMessage"}) {
		t.Fatalf("повышение — вызовы %v; ждали правку и закреп", got)
	}
	tg.later(10 * time.Minute)
	attempt("через 10 мин после отказа закрепа", "pinChatMessage")
}

func TestUncertainDoorNotRepeated(t *testing.T) {
	// sendMessage двери оборвался без ответа: дверь могла встать. Следующие сообщения — и смена прав — в течение
	// паузы новую не ставят: лучше одна пропущенная дверь, чем две видимые.
	tg := newTelegram(t)
	tg.drop["sendMessage"] = true
	tg.chat(groupID, "administrator", true)
	if err := tg.service.Observe(t.Context(), said(supergroup(groupID), "текст"), true); err == nil {
		t.Fatal("обрыв sendMessage двери — ждали ошибку")
	}
	if got := methods(tg.take()); !slices.Equal(got, []string{"sendMessage"}) {
		t.Fatalf("вызовы %v; ждали один sendMessage", got)
	}
	delete(tg.drop, "sendMessage")
	for range 5 {
		tg.observe(said(supergroup(groupID), "текст"))
	}
	tg.rights(change(supergroup(groupID), adder, admin(true), admin(true)))
	tg.later(10*time.Minute - time.Second)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("неопределённый исход — пауза, и права её не прощают")
	place := tg.onlyPlace(groupID)
	tg.wantDoor(place.ID, 0, false)

	tg.later(time.Second)
	tg.observe(said(supergroup(groupID), "текст"))
	tg.wantCalls("пауза вышла — дверь", sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""),
		pin(groupID, doorID))
}

func TestLostDoorLeftAlone(t *testing.T) {
	// Дверь удалили в беседе руками: Telegram отвечает на закреп или правку, что сообщения нет. Дверь потеряна —
	// служба её больше не трогает и новую сама не ставит (вернёт «Вернуть кнопку» шага 4): ни на сообщениях, ни после
	// любых пауз. В журнал — код, без описания отказа.
	for _, refusal := range []string{
		"Bad Request: message to pin not found",
		"Bad Request: MESSAGE_ID_INVALID",
	} {
		t.Run(refusal, func(t *testing.T) {
			tg := newTelegram(t)
			tg.chat(groupID, "administrator", true)
			place := tg.place(groupID, 0)
			if err := tg.st.SetDoor(t.Context(), place.ID, store.Door{MessageID: doorID}); err != nil {
				t.Fatal(err)
			}
			tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":400,"description":"` + refusal + `"}`
			tg.observe(said(supergroup(groupID), "текст"))
			tg.wantCalls("закреп удалённой двери", pin(groupID, doorID))
			for range 5 {
				tg.observe(said(supergroup(groupID), "текст"))
			}
			tg.later(7 * time.Hour)
			tg.observe(said(supergroup(groupID), "текст"))
			tg.rights(change(supergroup(groupID), adder, admin(true), admin(true)))
			tg.wantCalls("потерянная дверь")
			if got := tg.reload(place.ID); !got.DoorLost || got.DoorMessageID != 0 || got.DoorPinned {
				t.Fatalf("место %+v; ждали потерянную дверь без номера сообщения", got)
			}
			journal := tg.journal.String()
			if !strings.Contains(journal, `"code":"400"`) || strings.Contains(journal, refusal) {
				t.Fatalf("в журнале — код без описания отказа: %s", journal)
			}
		})
	}

	t.Run("правка подсказки", func(t *testing.T) {
		// Дверь с подсказкой удалили до повышения: правка «message to edit not found» — и закрепа уже нет.
		tg := newTelegram(t)
		tg.joined(change(supergroup(groupID), adder, outside, plain))
		place := tg.onlyPlace(groupID)
		tg.take()
		tg.refuse["editMessageText"] = `{"ok":false,"error_code":400,"description":"Bad Request: message to edit ` +
			`not found"}`
		tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":400,"description":"Bad Request: message to pin ` +
			`not found"}`
		tg.rights(change(supergroup(groupID), adder, plain, admin(true)))
		tg.wantCalls("повышение, дверь удалена", editDoor(groupID, doorID, place.ID, chatEN, "Open Cord", ""))
		for range 5 {
			tg.observe(said(supergroup(groupID), "текст"))
		}
		tg.later(7 * time.Hour)
		tg.observe(said(supergroup(groupID), "текст"))
		tg.wantCalls("потерянная дверь после правки")
		if got := tg.reload(place.ID); !got.DoorLost || got.DoorMessageID != 0 || got.DoorHint {
			t.Fatalf("место %+v; ждали потерянную дверь", got)
		}

		// Бота удалили и добавили снова — место ожило, потеря забыта: дверь новая.
		if err := tg.service.Left(t.Context(), groupID); err != nil {
			t.Fatal(err)
		}
		delete(tg.refuse, "pinChatMessage")
		tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
		tg.wantCalls("бота добавили снова", sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""),
			pin(groupID, doorID+1))
		if got := tg.reload(place.ID); got.DoorLost {
			t.Fatalf("ожившее место %+v осталось с потерянной дверью", got)
		}
	})

	t.Run("переезд", func(t *testing.T) {
		// Группа с потерянной дверью стала супергруппой: в супергруппе своя нумерация, место получает новую дверь.
		tg := newTelegram(t)
		group := botapi.Chat{ID: basicID, Type: "group", Title: chatTitle}
		tg.chat(basicID, "administrator", true)
		place := tg.place(basicID, 0)
		if err := tg.st.SetDoor(t.Context(), place.ID, store.Door{MessageID: doorID}); err != nil {
			t.Fatal(err)
		}
		if err := tg.st.MarkDoorLost(t.Context(), place.ID, doorID); err != nil {
			t.Fatal(err)
		}
		from := adder
		tg.observe(&botapi.Message{MessageID: 9, Chat: group, From: &from, MigrateToChatID: superID})
		tg.wantCalls("переезд группы с потерянной дверью", sendDoor(superID, 0, place.ID, chatRU, "Открыть Cord", ""),
			pin(superID, doorID))
		if got := tg.reload(place.ID); got.DoorLost || got.ChatID != superID {
			t.Fatalf("место после переезда %+v; ждали в супергруппе без потери", got)
		}
	})
}

func TestLeftChatRevivedOnlyByAllowed(t *testing.T) {
	// Проверяющий добавил бота, бота удалили, непроверяющий добавил снова — роутер простился, но leaveChat сорвался, и
	// бот в беседе, что учтена `left`. Повышение бота непроверяющим беседу не оживляет: ни учёта, ни двери. От
	// проверяющего — оживает: место прежнее, дверь новая.
	tg := newTelegram(t)
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	place := tg.onlyPlace(groupID)
	tg.take()
	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatal(err)
	}

	tg.rightsBy(change(supergroup(groupID), adder, plain, admin(true)), false)
	tg.wantCalls("повышение в ушедшей беседе не от проверяющего")
	if got := tg.mustChat(groupID); got.Status != "left" {
		t.Fatalf("беседа %+v; ждали left", got)
	}
	if got := tg.reload(place.ID); !got.Gone {
		t.Fatalf("место %+v ожило", got)
	}

	tg.rightsBy(change(supergroup(groupID), adder, plain, admin(true)), true)
	tg.wantCalls("повышение от проверяющего", sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""),
		pin(groupID, doorID+1))
	if got := tg.mustChat(groupID); got.Status != "active" {
		t.Fatalf("беседа %+v; ждали active", got)
	}
}

func TestLeftGroupMigrationNeedsAllowed(t *testing.T) {
	// Та же ушедшая беседа — группа — переехала в супергруппу. Переезд не от проверяющего супергруппу не оживляет: ни
	// двери, ни `active`; от проверяющего — супергруппа учитывается по Telegram (свежие права бота) и получает дверь
	// с прежним номером места.
	tg := newTelegram(t)
	group := botapi.Chat{ID: basicID, Type: "group", Title: chatTitle}
	super := botapi.Chat{ID: superID, Type: "supergroup", Title: chatTitle, IsForum: true}
	tg.joined(change(group, adder, outside, admin(true)))
	place := tg.onlyPlace(basicID)
	tg.take()
	if err := tg.service.Left(t.Context(), basicID); err != nil {
		t.Fatal(err)
	}
	tg.answers["getChat"] = fullInfo(superID, true)
	tg.answers["getChatMember"] = botMember("administrator", true)
	from := adder
	movedTo := &botapi.Message{MessageID: 9, Chat: group, From: &from, MigrateToChatID: superID}
	movedFrom := &botapi.Message{MessageID: 1, Chat: super, From: &from, MigrateFromChatID: basicID}

	tg.observeBy(movedTo, false)
	tg.observeBy(movedFrom, false)
	tg.wantCalls("переезд ушедшей группы не от проверяющего")
	if got, found, err := tg.st.ChatByID(t.Context(), superID); err != nil || (found && got.Status == "active") {
		t.Fatalf("супергруппа %+v (%v, %v); ждали не active", got, found, err)
	}

	tg.observe(movedFrom)
	tg.wantCalls("переезд от проверяющего", getChat(superID), getChatMember(superID),
		sendDoor(superID, 0, place.ID, chatEN, "Open Cord", ""), pin(superID, doorID+1))
	if got := tg.mustChat(superID); got.Status != "active" || got.AddedBy != adder.ID {
		t.Fatalf("супергруппа %+v; ждали active с прежним добавившим", got)
	}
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

	// Поиск сам проверяется на том, что храниться должно: название беседы.
	if hits := tg.textColumnsWith(chatTitle); !slices.Contains(hits, "chats.title") {
		t.Fatalf("поиск по колонкам не нашёл название беседы (нашлось в %v)", hits)
	}
	if hits := tg.textColumnsWith(marker); len(hits) != 0 {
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

// methods — имена методов вызовов take.
func methods(calls []string) []string {
	var names []string
	for _, call := range calls {
		name, _, _ := strings.Cut(call, " ")
		names = append(names, name)
	}
	return names
}

// fakePictures — подменные картинки (pictures.Service): что у них спросили — беседы (с отпечатком фото) и эмодзи.
type fakePictures struct {
	mu    sync.Mutex
	chats []string
	emoji []string
}

func (p *fakePictures) Chat(_ context.Context, chat store.Chat) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.chats = append(p.chats, strconv.FormatInt(chat.ID, 10)+" "+chat.PhotoFileUniqueID)
	return ""
}

func (p *fakePictures) Emoji(_ context.Context, customEmojiID string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.emoji = append(p.emoji, customEmojiID)
	return ""
}

// take — о каких беседах («номер отпечаток») и эмодзи спросили с прошлого take.
func (p *fakePictures) take() (chats, emoji []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	chats, emoji = p.chats, p.emoji
	p.chats, p.emoji = nil, nil
	return chats, emoji
}

// pictures — служба мест показывает картинки через подменные.
func (tg *telegram) pictures() *fakePictures {
	p := &fakePictures{}
	tg.service.Show(p)
	return p
}

// asked — спрос картинки беседы chatID с отпечатком stamp, как его пишет fakePictures.
func asked(chatID int64, stamp string) string { return strconv.FormatInt(chatID, 10) + " " + stamp }

func TestNewChatPhotoAsksPicture(t *testing.T) {
	// Фото беседы сменили (new_chat_photo) — один спрос картинки беседы с новым отпечатком; сняли — один спрос с
	// пустым; обычное сообщение и повтор того же фото — ни одного.
	tg := newTelegram(t)
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	tg.take()
	pictures := tg.pictures()
	from := adder
	photo := &botapi.Message{MessageID: 3, Chat: supergroup(groupID), From: &from,
		NewChatPhoto: []botapi.PhotoSize{{FileUniqueID: "small"}, {FileUniqueID: "big"}}}
	tg.observe(photo)
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID, "big")}) {
		t.Fatalf("new_chat_photo: спросили %v", chats)
	}
	tg.observe(said(supergroup(groupID), "просто текст"))
	tg.observe(photo)
	if chats, _ := pictures.take(); len(chats) != 0 {
		t.Fatalf("обычное сообщение и то же фото: спросили %v", chats)
	}
	tg.observe(&botapi.Message{MessageID: 4, Chat: supergroup(groupID), From: &from, DeleteChatPhoto: true})
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID, "")}) {
		t.Fatalf("delete_chat_photo: спросили %v", chats)
	}
	tg.wantCalls("фото беседы — без вызовов Bot API")

	// Беседа, учтённая по сообщению (getChat), — спрос с отпечатком из getChat.
	tg.answers["getChat"] = fullInfo(groupID-1, false)
	tg.answers["getChatMember"] = botMember("administrator", true)
	tg.observe(said(supergroup(groupID-1), "текст"))
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID-1, "b-uniq")}) {
		t.Fatalf("беседа по сообщению: спросили %v", chats)
	}
}

func TestJoinedLearnsChatPhoto(t *testing.T) {
	// my_chat_member фото беседы не несёт: бота добавили — после двери отпечаток фото из getChat, и картинку беседы
	// спрашивают с ним. Без картинок getChat не зовётся (TestJoinRegistersChatAndAdder).
	tg := newTelegram(t)
	pictures := tg.pictures()
	tg.answers["getChat"] = fullInfo(groupID, false)
	added := change(supergroup(groupID), adder, outside, admin(true))
	tg.joined(added)
	place := tg.onlyPlace(groupID)
	tg.wantCalls("бота добавили", sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""), pin(groupID, doorID),
		getChat(groupID))
	if got := tg.mustChat(groupID); got.PhotoFileUniqueID != "b-uniq" || got.AddedBy != adder.ID ||
		got.BotStatus != "administrator" {
		t.Fatalf("беседа %+v; ждали фото b-uniq, добавившего и права", got)
	}
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID, ""), asked(groupID, "b-uniq")}) {
		t.Fatalf("спросили %v", chats)
	}
	// Повтор события — беседа та же, getChat не зовётся.
	tg.joined(added)
	tg.wantCalls("повтор")

	// Бота удалили, фото сняли без него; добавили снова — отпечаток прежней жизни заменяется тем, что сейчас.
	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}
	tg.answers["getChat"] = `{"id":` + strconv.FormatInt(groupID, 10) + `,"type":"supergroup","title":"` + chatTitle +
		`"}`
	tg.joined(added)
	tg.wantCalls("бота добавили снова", sendDoor(groupID, 0, place.ID, chatEN, "Open Cord", ""),
		pin(groupID, doorID+1), getChat(groupID))
	if got := tg.mustChat(groupID); got.PhotoFileUniqueID != "" {
		t.Fatalf("фото сняли, а в учёте %q", got.PhotoFileUniqueID)
	}
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID, "")}) {
		t.Fatalf("вернулся: спросили %v", chats)
	}

	// Telegram отказал в getChat — дверь уже стоит, событие не срывается; в журнал — вид беседы и код.
	other := groupID - 1
	tg.refuse["getChat"] = `{"ok":false,"error_code":400,"description":"Bad Request: chat ` +
		strconv.FormatInt(other, 10) + ` not found"}`
	tg.joined(change(supergroup(other), adder, outside, admin(true)))
	tg.take()
	if got := tg.mustChat(other); got.PhotoFileUniqueID != "" || got.Status != "active" {
		t.Fatalf("беседа %+v", got)
	}
	if journal := tg.journal.String(); !strings.Contains(journal, `"code":"400"`) ||
		strings.Contains(journal, strconv.FormatInt(-other, 10)) {
		t.Fatalf("журнал:\n%s", journal)
	}

	// Канал — без места и без фото.
	delete(tg.refuse, "getChat")
	tg.joined(change(botapi.Chat{ID: groupID - 2, Type: "channel", Title: chatTitle}, adder, outside, admin(true)))
	tg.wantCalls("канал")
}

func TestMigrationAsksPicture(t *testing.T) {
	// Группа стала супергруппой: картинка — у нового номера беседы, с фото группы.
	tg := newTelegram(t)
	group := botapi.Chat{ID: basicID, Type: "group", Title: chatTitle}
	tg.joined(change(group, adder, outside, admin(true)))
	from := adder
	tg.observe(&botapi.Message{MessageID: 3, Chat: group, From: &from,
		NewChatPhoto: []botapi.PhotoSize{{FileUniqueID: "big"}}})
	tg.take()
	pictures := tg.pictures()
	tg.observe(&botapi.Message{MessageID: 9, Chat: group, From: &from, MigrateToChatID: superID})
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(superID, "big")}) {
		t.Fatalf("переезд: спросили %v", chats)
	}
}

// keptPictures — подменные картинки, что «добывают» фото беседы сразу: спрос с отпечатком кладёт картинку беседы в
// учёт, как удачная добыча pictures.Chat; спрос с пустым — снимает её. Спросы записываются, как у fakePictures.
type keptPictures struct {
	fakePictures
	t  *testing.T
	st *store.Store
}

func (p *keptPictures) Chat(ctx context.Context, chat store.Chat) string {
	p.fakePictures.Chat(ctx, chat)
	ref := strconv.FormatInt(chat.ID, 10)
	if chat.PhotoFileUniqueID == "" {
		if err := p.st.DropMedia(ctx, store.MediaChat, ref); err != nil {
			p.t.Errorf("DropMedia: %v", err)
		}
		return ""
	}
	key, err := p.st.PutMedia(ctx, store.Media{Kind: store.MediaChat, Ref: ref, Stamp: chat.PhotoFileUniqueID,
		ContentType: "image/jpeg", Bytes: []byte{0xFF, 0xD8, 0xFF, 0xE0}})
	if err != nil {
		p.t.Errorf("PutMedia: %v", err)
	}
	return key
}

// kept — служба мест показывает картинки через keptPictures.
func (tg *telegram) kept() *keptPictures {
	p := &keptPictures{t: tg.t, st: tg.st}
	tg.service.Show(p)
	return p
}

// chatPicture — действующая картинка беседы chatID в учёте (нулевая — её нет).
func (tg *telegram) chatPicture(chatID int64) store.MediaMark {
	tg.t.Helper()
	ref := strconv.FormatInt(chatID, 10)
	marks, err := tg.st.CurrentMedia(tg.t.Context(), store.MediaChat, []string{ref})
	if err != nil {
		tg.t.Fatal(err)
	}
	return marks[ref]
}

// servedKey — отдаётся ли картинка по ключу.
func (tg *telegram) servedKey(key string) bool {
	tg.t.Helper()
	_, _, found, err := tg.st.MediaByKey(tg.t.Context(), key)
	if err != nil {
		tg.t.Fatal(err)
	}
	return found
}

func TestLeftDropsChatPicture(t *testing.T) {
	// Ruling 8: бота удалили — картинка беседы снята: в хабе её нет, а прежний адрес отдаётся ещё MediaKeep (идущая
	// встреча держит его в снимке), потом его стирает чистка. Картинка другой беседы на месте. Бота вернули (Joined)
	// или беседа ожила (Rights от проверяющего) — фото в учёте прежнее, и картинку спрашивают снова: её снял уход.
	tg := newTelegram(t)
	pictures := tg.kept()
	tg.answers["getChat"] = fullInfo(groupID, false)
	added := change(supergroup(groupID), adder, outside, admin(true))
	tg.joined(added)
	tg.joined(change(supergroup(groupID-1), adder, outside, admin(true)))
	first, other := tg.chatPicture(groupID), tg.chatPicture(groupID-1)
	if first.Key == "" || other.Key == "" {
		t.Fatalf("картинки бесед после добавления: %+v, %+v", first, other)
	}
	pictures.take()

	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}
	if mark := tg.chatPicture(groupID); mark != (store.MediaMark{}) {
		t.Fatalf("после ухода бота картинка беседы действует: %+v", mark)
	}
	if !tg.servedKey(first.Key) {
		t.Fatal("картинка ушедшей беседы не отдаётся по своему ключу до чистки")
	}
	if mark := tg.chatPicture(groupID - 1); mark != other {
		t.Fatalf("уход бота из одной беседы задел картинку другой: %+v", mark)
	}

	tg.joined(added)
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID, "b-uniq")}) {
		t.Fatalf("бота вернули: спросили %v", chats)
	}
	back := tg.chatPicture(groupID)
	if back.Key == "" || back.Key == first.Key || back.Stamp != "b-uniq" {
		t.Fatalf("бота вернули: картинка %+v (прежний ключ %q)", back, first.Key)
	}

	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}
	tg.rightsBy(change(supergroup(groupID), adder, plain, admin(true)), true)
	if chats, _ := pictures.take(); !slices.Equal(chats, []string{asked(groupID, "b-uniq")}) {
		t.Fatalf("беседа ожила: спросили %v", chats)
	}
	if mark := tg.chatPicture(groupID); mark.Key == "" || mark.Key == back.Key {
		t.Fatalf("беседа ожила: картинка %+v (прежний ключ %q)", mark, back.Key)
	}
	// Права бота в живой беседе сменились — картинку не спрашивают.
	tg.rights(change(supergroup(groupID), adder, admin(true), plain))
	if chats, _ := pictures.take(); len(chats) != 0 {
		t.Fatalf("смена прав в живой беседе: спросили %v", chats)
	}
}

func TestMigrationDropsOldPicture(t *testing.T) {
	// Ruling 8: группа стала супергруппой — картинка прежнего номера снята (по ключу отдаётся ещё MediaKeep), у нового
	// номера — своя, по спросу с фото группы. Второе событие пары её не трогает.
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
			tg.kept()
			tg.observe(&botapi.Message{MessageID: 3, Chat: group, From: &from,
				NewChatPhoto: []botapi.PhotoSize{{FileUniqueID: "big"}}})
			old := tg.chatPicture(basicID)
			if old.Key == "" {
				t.Fatal("у группы нет картинки")
			}
			tg.take()

			tg.observe(c.events[0])
			moved := tg.chatPicture(superID)
			tg.observe(c.events[1])
			if mark := tg.chatPicture(basicID); mark != (store.MediaMark{}) {
				t.Fatalf("после переезда у прежнего номера действует картинка %+v", mark)
			}
			if !tg.servedKey(old.Key) {
				t.Fatal("картинка прежнего номера не отдаётся по своему ключу до чистки")
			}
			if moved.Key == "" || moved.Stamp != "big" || tg.chatPicture(superID) != moved {
				t.Fatalf("у нового номера картинка %+v, после второго события %+v; ждали фото группы",
					moved, tg.chatPicture(superID))
			}
		})
	}
}
