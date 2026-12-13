package places

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Значки тем: цвет — из шести, что Telegram даёт на выбор (RGB), эмодзи — номера вымышленные.
const (
	topicColor  = 0x6FB9F0
	topicEmoji  = "5312536423851630001"
	topicEmoji2 = "5312536423851630002"
)

// forumWithDoor — форум groupID в учёте: бота добавил adder админом с правом закрепа, дверь беседы стоит и
// закреплена. Вызовы двери забыты: дальше события тем идут без вызовов Bot API.
func (tg *telegram) forumWithDoor() {
	tg.t.Helper()
	tg.joined(change(forum(groupID), adder, outside, admin(true)))
	tg.take()
}

// topicMessage — сообщение от adder в теме thread форума chatID (поля события или текст заполняет вызывающий).
func topicMessage(chatID, thread int64) *botapi.Message {
	from := adder
	return &botapi.Message{MessageID: 900 + thread, Chat: forum(chatID), From: &from, MessageThreadID: thread,
		IsTopicMessage: true}
}

// created — служебное сообщение о создании темы thread в форуме chatID: номер сообщения — номер темы.
func created(chatID, thread int64, name string, color int, icon string) *botapi.Message {
	m := topicMessage(chatID, thread)
	m.MessageID = thread
	m.ForumTopicCreated = &botapi.ForumTopicCreated{Name: name, IconColor: color, IconCustomEmojiID: icon}
	return m
}

// edited — правка темы thread форума groupID: name пусто — имя не меняли; icon nil — эмодзи не меняли.
func edited(thread int64, name string, icon *string) *botapi.Message {
	m := topicMessage(groupID, thread)
	m.ForumTopicEdited = &botapi.ForumTopicEdited{Name: name, IconCustomEmojiID: icon}
	return m
}

// closedTopic, reopenedTopic — тему thread форума groupID закрыли и открыли (0 — General: без message_thread_id).
func closedTopic(thread int64) *botapi.Message {
	m := topicMessage(groupID, thread)
	m.IsTopicMessage = thread != 0
	m.ForumTopicClosed = &struct{}{}
	return m
}

func reopenedTopic(thread int64) *botapi.Message {
	m := topicMessage(groupID, thread)
	m.IsTopicMessage = thread != 0
	m.ForumTopicReopened = &struct{}{}
	return m
}

// reply — обычное сообщение text в теме thread форума groupID; Telegram прикладывает к нему сообщение о создании
// темы (reply_to_message) — с именем, цветом и эмодзи темы.
func reply(thread int64, text, name string, color int, icon string) *botapi.Message {
	m := topicMessage(groupID, thread)
	m.Text = text
	m.ReplyToMessage = created(groupID, thread, name, color, icon)
	return m
}

// wantTopic — тема в учёте ровно want.
func (tg *telegram) wantTopic(want store.Topic) {
	tg.t.Helper()
	got, found, err := tg.st.Topic(tg.t.Context(), want.ChatID, want.ThreadID)
	if err != nil || !found || got != want {
		tg.t.Fatalf("тема = %+v, %v, %v; ждали %+v", got, found, err, want)
	}
}

// noTopic — темы (chatID, thread) в учёте нет.
func (tg *telegram) noTopic(chatID, thread int64) {
	tg.t.Helper()
	if got, found, err := tg.st.Topic(tg.t.Context(), chatID, thread); err != nil || found {
		tg.t.Fatalf("тема = %+v, %v, %v; ждали, что её нет", got, found, err)
	}
}

// textColumnsWith — текстовые колонки схемы telegram («таблица.колонка»), где есть строка с value.
func (tg *telegram) textColumnsWith(value string) []string {
	tg.t.Helper()
	conn, err := pgx.Connect(tg.t.Context(), tg.address)
	if err != nil {
		tg.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	rows, err := conn.Query(tg.t.Context(), `
		SELECT table_name, column_name FROM information_schema.columns
		WHERE table_schema = 'telegram' AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb')`)
	if err != nil {
		tg.t.Fatal(err)
	}
	columns, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) ([2]string, error) {
		var column [2]string
		return column, row.Scan(&column[0], &column[1])
	})
	if err != nil {
		tg.t.Fatal(err)
	}
	var hits []string
	for _, column := range columns {
		var count int
		sql := "SELECT count(*) FROM " + pgx.Identifier{"telegram", column[0]}.Sanitize() + " WHERE " +
			pgx.Identifier{column[1]}.Sanitize() + "::text LIKE '%' || $1 || '%'"
		if err := conn.QueryRow(tg.t.Context(), sql, value).Scan(&count); err != nil {
			tg.t.Fatalf("%s: %v", sql, err)
		}
		if count > 0 {
			hits = append(hits, column[0]+"."+column[1])
		}
	}
	return hits
}

func TestTopicCreated(t *testing.T) {
	tg := newTelegram(t)
	tg.forumWithDoor()

	tg.observe(created(groupID, 7, topicName, topicColor, topicEmoji))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 7, Name: topicName, IconColor: topicColor,
		IconCustomEmojiID: topicEmoji})
	// Тема без своего эмодзи — значок цветом.
	tg.observe(created(groupID, 8, "КС", topicColor, ""))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 8, Name: "КС", IconColor: topicColor})
	// Учёт тем — только база: ни вызовов Bot API, ни места темы (место заводит /cord или хаб).
	tg.wantCalls("темы созданы")
	if got := tg.placesOf(groupID); len(got) != 1 {
		t.Fatalf("места беседы %v; ждали только место всей беседы", got)
	}

	// Беседы нет в учёте: тему, созданную там, где бота привёл не проверяющий, служба не учитывает (Ruling 9).
	stranger := groupID - 1
	tg.observeBy(created(stranger, 7, topicName, topicColor, topicEmoji), false)
	tg.wantCalls("тема в беседе не в учёте, автор не проверяющий")
	tg.noTopic(stranger, 7)
	// Тот же случай от проверяющего — беседа учитывается по Telegram, и тема с ней. Дверь Telegram не принял (ошибка
	// уходит в журнал), а тема всё равно в учёте: событие темы приходит один раз, и опрос его не повторит.
	tg.answers["getChat"] = fullInfo(stranger, true)
	tg.answers["getChatMember"] = botMember("administrator", true)
	tg.refuse["sendMessage"] = `{"ok":false,"error_code":403,"description":"Forbidden: not enough rights"}`
	err := tg.service.Observe(t.Context(), created(stranger, 7, topicName, topicColor, topicEmoji), true)
	if err == nil {
		t.Fatal("Observe: дверь не принята, а ошибки нет")
	}
	delete(tg.refuse, "sendMessage")
	if got := tg.mustChat(stranger); got.Status != "active" {
		t.Fatalf("беседа %+v; ждали active", got)
	}
	tg.wantTopic(store.Topic{ChatID: stranger, ThreadID: 7, Name: topicName, IconColor: topicColor,
		IconCustomEmojiID: topicEmoji})

	// Бота удалили: запоздалые события тем ушедшей беседы не учитываются.
	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}
	tg.take()
	tg.observe(created(groupID, 9, "Поздняя", topicColor, ""))
	tg.wantCalls("тема ушедшей беседы")
	tg.noTopic(groupID, 9)
}

func TestTopicEditedNameAndIcon(t *testing.T) {
	tg := newTelegram(t)
	tg.forumWithDoor()
	tg.observe(created(groupID, 7, topicName, topicColor, topicEmoji))
	topic := store.Topic{ChatID: groupID, ThreadID: 7, Name: topicName, IconColor: topicColor,
		IconCustomEmojiID: topicEmoji}

	// Только имя: эмодзи и цвет прежние.
	tg.observe(edited(7, "КС", nil))
	topic.Name = "КС"
	tg.wantTopic(topic)
	// Только эмодзи: имя прежнее.
	icon := topicEmoji2
	tg.observe(edited(7, "", &icon))
	topic.IconCustomEmojiID = topicEmoji2
	tg.wantTopic(topic)
	// Закрытая тема после правки остаётся закрытой; имя и эмодзи вместе.
	tg.observe(closedTopic(7))
	first := topicEmoji
	tg.observe(edited(7, "ДОТА 2", &first))
	topic.Name, topic.IconCustomEmojiID, topic.Closed = "ДОТА 2", topicEmoji, true
	tg.wantTopic(topic)

	// Правка темы, созданной до бота: тема заводится с тем, что известно из правки.
	tg.observe(edited(11, "Новая", nil))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 11, Name: "Новая"})
	tg.wantCalls("правки тем")
}

func TestTopicIconRemoved(t *testing.T) {
	// icon_custom_emoji_id — пустая строка: эмодзи сняли, значок снова цветом.
	tg := newTelegram(t)
	tg.forumWithDoor()
	tg.observe(created(groupID, 7, topicName, topicColor, topicEmoji))

	removed := ""
	tg.observe(edited(7, "", &removed))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 7, Name: topicName, IconColor: topicColor})
	tg.wantCalls("эмодзи темы снят")
}

func TestTopicClosedReopened(t *testing.T) {
	tg := newTelegram(t)
	tg.forumWithDoor()
	tg.observe(created(groupID, 7, topicName, topicColor, topicEmoji))
	topic := store.Topic{ChatID: groupID, ThreadID: 7, Name: topicName, IconColor: topicColor,
		IconCustomEmojiID: topicEmoji}

	tg.observe(closedTopic(7))
	topic.Closed = true
	tg.wantTopic(topic)
	tg.observe(reopenedTopic(7))
	topic.Closed = false
	tg.wantTopic(topic)

	// Тему, созданную до бота, закрыли: она заводится без имени — закрытие само говорит, что тема есть.
	tg.observe(closedTopic(12))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 12, Closed: true})

	// General закрыли и открыли: сообщение без message_thread_id — темы 0 в учёте тем нет, и это не ошибка.
	tg.observe(closedTopic(0))
	tg.observe(reopenedTopic(0))
	tg.noTopic(groupID, 0)
	tg.wantCalls("закрытие и открытие тем")
}

func TestTopicLearnedFromReply(t *testing.T) {
	// Тема, созданная до бота: её имя, цвет и эмодзи — из сообщения о создании темы, которое Telegram прикладывает к
	// обычным сообщениям в ней (reply_to_message).
	tg := newTelegram(t)
	tg.forumWithDoor()

	tg.observe(reply(12, "привет", "КС", topicColor, topicEmoji))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 12, Name: "КС", IconColor: topicColor,
		IconCustomEmojiID: topicEmoji})

	// Имя темы в учёте свежее записи о создании (тему переименовали): запись его не откатывает.
	tg.observe(edited(12, "КС 2", nil))
	tg.observe(reply(12, "ещё", "КС", topicColor, topicEmoji))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 12, Name: "КС 2", IconColor: topicColor,
		IconCustomEmojiID: topicEmoji})

	// Тему закрыли раньше, чем бот её узнал (в учёте без имени): запись о создании дополняет её, закрытие остаётся.
	tg.observe(closedTopic(13))
	tg.observe(reply(13, "из закрытой", topicName, topicColor, topicEmoji2))
	tg.wantTopic(store.Topic{ChatID: groupID, ThreadID: 13, Name: topicName, IconColor: topicColor,
		IconCustomEmojiID: topicEmoji2, Closed: true})

	// Ответ на обычное сообщение темы: записи о создании нет — тема не заводится.
	answer := topicMessage(groupID, 14)
	answer.Text = "ответ"
	answer.ReplyToMessage = &botapi.Message{MessageID: 300, Chat: forum(groupID), Text: "вопрос",
		MessageThreadID: 14, IsTopicMessage: true}
	tg.observe(answer)
	tg.noTopic(groupID, 14)
	// Сообщение не в теме (General, ветка ответов): не тема, даже с записью о создании в ответе.
	general := reply(15, "в General", "Чужая", topicColor, "")
	general.IsTopicMessage = false
	tg.observe(general)
	tg.noTopic(groupID, 15)
	tg.wantCalls("сообщения в темах")
}

func TestTopicMessageTextNotStored(t *testing.T) {
	// Из сообщений тем в учёт идут номер, имя, цвет, эмодзи и закрытие темы — текст сообщений не хранится никогда.
	tg := newTelegram(t)
	tg.forumWithDoor()
	random := make([]byte, 8)
	_, _ = rand.Read(random)
	marker := "метка-" + hex.EncodeToString(random)

	creation := created(groupID, 7, topicName, topicColor, topicEmoji)
	creation.Text = marker + " — создание"
	tg.observe(creation)
	tg.observe(reply(7, marker+" — в теме", topicName, topicColor, topicEmoji))
	learned := reply(8, marker+" — в теме до бота", "КС", topicColor, "")
	learned.ReplyToMessage.Text = marker + " — запись о создании"
	tg.observe(learned)
	icon := topicEmoji2
	edit := edited(7, "", &icon)
	edit.Text = marker + " — правка"
	tg.observe(edit)
	closing := closedTopic(8)
	closing.Text = marker + " — закрытие"
	tg.observe(closing)

	// Поиск сам проверяется на том, что храниться должно: имя темы.
	if hits := tg.textColumnsWith("КС"); !slices.Contains(hits, "topics.name") {
		t.Fatalf("поиск по колонкам не нашёл имя темы (нашлось в %v)", hits)
	}
	if hits := tg.textColumnsWith(marker); len(hits) != 0 {
		t.Fatalf("текст сообщений в базе: %v", hits)
	}
}

func TestTopicEmojiAsksPicture(t *testing.T) {
	// Тему создали с эмодзи, эмодзи сменили, тему узнали по ответу — спрос картинки эмодзи; эмодзи сняли или его нет
	// — спроса нет.
	tg := newTelegram(t)
	tg.forumWithDoor()
	pictures := tg.pictures()
	wantEmoji := func(what string, want ...string) {
		t.Helper()
		if _, emoji := pictures.take(); !slices.Equal(emoji, want) {
			t.Fatalf("%s: спросили эмодзи %v, ждали %v", what, emoji, want)
		}
	}
	tg.observe(created(groupID, 7, topicName, topicColor, topicEmoji))
	wantEmoji("тема с эмодзи", topicEmoji)
	tg.observe(created(groupID, 8, "КС", topicColor, ""))
	wantEmoji("тема без эмодзи")
	icon := topicEmoji2
	tg.observe(edited(7, "", &icon))
	wantEmoji("эмодзи сменили", topicEmoji2)
	removed := ""
	tg.observe(edited(7, "", &removed))
	wantEmoji("эмодзи сняли")
	tg.observe(reply(12, "текст", "Старая", topicColor, topicEmoji))
	wantEmoji("тема по ответу", topicEmoji)
	tg.observe(reply(12, "ещё текст", "Старая", topicColor, topicEmoji))
	wantEmoji("имя уже известно")
	tg.wantCalls("эмодзи тем — без вызовов Bot API")
}

func TestTopicDoorFollowsRename(t *testing.T) {
	// Ruling 22 шага 4а: дверь темы без встречи называет тему по имени (учёт помнит, какое, — door_topic). Тему
	// переименовали — правка темы зовёт Refresh и у места без встречи, и дверь называет новое имя; правка только
	// значка и повтор Refresh — без правки двери. Дверь, поставленная до шага 4б (door_topic пуст), правится один раз.
	tg := newTelegram(t)
	tg.forumWithDoor()
	tg.observe(created(groupID, 7, topicName, topicColor, ""))
	chat := tg.mustChat(groupID)
	topic := tg.place(groupID, 7)
	if err := tg.service.postDoor(t.Context(), chat, topic, adder.LanguageCode); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	door := tg.reload(topic.ID).DoorMessageID
	tg.take()
	tg.wantDoorTopic(topic.ID, topicName)

	tg.observe(edited(7, "Кино", nil))
	renamed := editDoor(groupID, door, topic.ID, DoorText(adder.LanguageCode, "Кино", true), "Open Cord", "")
	tg.wantCalls("тему переименовали", renamed)
	tg.wantDoorTopic(topic.ID, "Кино")

	icon := topicEmoji
	tg.observe(edited(7, "", &icon))
	tg.wantCalls("сменили только значок темы")
	if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	tg.wantCalls("дверь уже называет тему")

	tg.exec("UPDATE telegram.places SET door_topic = '' WHERE id = $1", topic.ID)
	for range 2 {
		if err := tg.service.Refresh(t.Context(), topic.ID); err != nil {
			t.Fatalf("Refresh двери до шага 4б: %v", err)
		}
	}
	tg.wantCalls("дверь до шага 4б — одна правка", renamed)
	tg.wantDoorTopic(topic.ID, "Кино")
}

func TestTopicName(t *testing.T) {
	// Имя новой темы — как название встречи: невидимые знаки уходят, пробелы — по одному; 1…128 знаков UTF-16
	// (createForumTopic), длиннее или пусто — не имя.
	long := strings.Repeat("я", 128)
	for _, c := range []struct {
		raw, want string
		ok        bool
	}{
		{"  ДОТА  2 ", "ДОТА 2", true},
		{"t.me/​x‮", "t.me/x", true},
		{"​ ⁠", "", false},
		{"", "", false},
		{long, long, true},
		{long + "я", "", false},
		{strings.Repeat("😀", 64), strings.Repeat("😀", 64), true},
		{strings.Repeat("😀", 65), "", false},
	} {
		if got, ok := TopicName(c.raw); got != c.want || ok != c.ok {
			t.Errorf("TopicName(%q) = %q, %v; ждали %q, %v", c.raw, got, ok, c.want, c.ok)
		}
	}
}

func TestNewTopicCreatesTopicAndPlace(t *testing.T) {
	// Новая тема: createForumTopic с именем, тема — в учёт (имя, цвет, эмодзи из ответа Telegram) и её место. Дверь
	// тема без встречи не получает. Отказ Telegram — ошибка с отказом, учёт не тронут.
	tg := newTelegram(t)
	tg.forumChat(groupID, "administrator")
	tg.answers["createForumTopic"] = `{"message_thread_id":77,"name":"Кино","icon_color":7322096}`
	place, topic, err := tg.service.NewTopic(t.Context(), groupID, "Кино")
	if err != nil {
		t.Fatalf("NewTopic: %v", err)
	}
	tg.wantCalls("новая тема", `createForumTopic {"chat_id":`+strconv.FormatInt(groupID, 10)+`,"name":"Кино"}`)
	want := store.Topic{ChatID: groupID, ThreadID: 77, Name: "Кино", IconColor: 7322096}
	if topic != want {
		t.Fatalf("тема %+v, ждали %+v", topic, want)
	}
	tg.wantTopic(want)
	if place.ChatID != groupID || place.ThreadID != 77 || place.Gone || place.DoorMessageID != 0 ||
		tg.placesOf(groupID)[77] != place.ID {
		t.Fatalf("место темы %+v", place)
	}

	tg.refuse["createForumTopic"] = `{"ok":false,"error_code":400,"description":"Bad Request: not enough rights to ` +
		`create a topic"}`
	_, _, err = tg.service.NewTopic(t.Context(), groupID, "Ещё")
	var refusal *botapi.Error
	if !errors.As(err, &refusal) || refusal.Code != 400 {
		t.Fatalf("отказ Telegram: %v", err)
	}
	if n := len(tg.placesOf(groupID)); n != 1 {
		t.Fatalf("мест беседы %d после отказа, ждали 1", n)
	}
}
