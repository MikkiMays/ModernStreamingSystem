package botapi

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestRestrictedMemberKnowsIfInChat(t *testing.T) {
	// Ограничение в супергруппе переживает выход: «restricted» бывает и у того, кто в беседе, и у того, кого в ней
	// нет, — различает их только is_member.
	var update ChatMemberUpdated
	raw := `{"chat":{"id":-100,"type":"supergroup"},"from":{"id":1,"is_bot":false,"first_name":"x"},` +
		`"old_chat_member":{"status":"restricted","is_member":false},` +
		`"new_chat_member":{"status":"restricted","is_member":true}}`
	if err := json.Unmarshal([]byte(raw), &update); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if update.OldChatMember.IsMember || !update.NewChatMember.IsMember {
		t.Fatalf("is_member: был %v, стал %v, ждали false и true", update.OldChatMember.IsMember,
			update.NewChatMember.IsMember)
	}
}

func TestWebAppButtonSerializesExactly(t *testing.T) {
	// Кнопка Mini App уходит ровно с text и web_app: у кнопки Bot API ровно одно из url, web_app, callback_data, и
	// пустые поля других видов, style и icon_custom_emoji_id в запрос не попадают.
	button := InlineKeyboardButton{Text: "Открыть Cord", WebApp: &WebAppInfo{URL: "https://cord.online/tg"}}
	got, err := json.Marshal(button)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	const want = `{"text":"Открыть Cord","web_app":{"url":"https://cord.online/tg"}}`
	if string(got) != want {
		t.Fatalf("кнопка = %s, ждали %s", got, want)
	}
}

func TestServiceMessageFields(t *testing.T) {
	// Служебные сообщения беседы, по которым служба ведёт учёт: вход и выход, переезд группы, название, фото, темы
	// форума. Номера бесед — больше 32 бит.
	var m Message
	raw := `{"message_id":5,"date":1,"chat":{"id":-1009876543210,"type":"supergroup","title":"Беседа",` +
		`"is_forum":true},"sender_chat":{"id":-1009876543210,"type":"supergroup"},` +
		`"migrate_to_chat_id":-1009876543211,"migrate_from_chat_id":-4001,` +
		`"new_chat_members":[{"id":8000000001,"is_bot":true,"first_name":"Cord"}],` +
		`"left_chat_member":{"id":3003,"is_bot":false,"first_name":"Гость"},"new_chat_title":"Новое",` +
		`"new_chat_photo":[{"file_id":"a","file_unique_id":"small","width":160,"height":160},{"file_id":"b",` +
		`"file_unique_id":"big","width":640,"height":640}],"delete_chat_photo":true,"message_thread_id":7,` +
		`"is_topic_message":true,"ephemeral_message_id":3,"forum_topic_created":{"name":"ДОТА","icon_color":7322096,` +
		`"icon_custom_emoji_id":"e1"},"forum_topic_edited":{"name":"Кино","icon_custom_emoji_id":""},` +
		`"forum_topic_closed":{},"forum_topic_reopened":{},"reply_to_message":{"message_id":7,"date":1,` +
		`"chat":{"id":-1009876543210,"type":"supergroup"},"forum_topic_created":{"name":"ДОТА","icon_color":1}}}`
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if m.MigrateToChatID != -1009876543211 || m.MigrateFromChatID != -4001 {
		t.Fatalf("переезд: to %d, from %d", m.MigrateToChatID, m.MigrateFromChatID)
	}
	if len(m.NewChatMembers) != 1 || m.NewChatMembers[0].ID != 8000000001 || m.LeftChatMember == nil ||
		m.LeftChatMember.ID != 3003 {
		t.Fatalf("вошли %+v, вышел %+v", m.NewChatMembers, m.LeftChatMember)
	}
	if m.NewChatTitle != "Новое" || len(m.NewChatPhoto) != 2 || m.NewChatPhoto[1].FileUniqueID != "big" ||
		!m.DeleteChatPhoto {
		t.Fatalf("название и фото: %q, %+v, удалено %v", m.NewChatTitle, m.NewChatPhoto, m.DeleteChatPhoto)
	}
	if !m.Chat.IsForum || !m.IsTopicMessage || m.MessageThreadID != 7 || m.EphemeralMessageID != 3 ||
		m.SenderChat == nil || m.SenderChat.ID != m.Chat.ID {
		t.Fatalf("тема и отправитель: %+v", m)
	}
	created := ForumTopicCreated{Name: "ДОТА", IconColor: 7322096, IconCustomEmojiID: "e1"}
	if m.ForumTopicCreated == nil || *m.ForumTopicCreated != created {
		t.Fatalf("forum_topic_created = %+v, ждали %+v", m.ForumTopicCreated, created)
	}
	// Пустой icon_custom_emoji_id у правки темы — эмодзи сняли; поля нет — эмодзи не меняли.
	if m.ForumTopicEdited == nil || m.ForumTopicEdited.Name != "Кино" || m.ForumTopicEdited.IconCustomEmojiID == nil ||
		*m.ForumTopicEdited.IconCustomEmojiID != "" {
		t.Fatalf("forum_topic_edited = %+v", m.ForumTopicEdited)
	}
	if m.ForumTopicClosed == nil || m.ForumTopicReopened == nil {
		t.Fatal("forum_topic_closed / forum_topic_reopened не разобраны")
	}
	if m.ReplyToMessage == nil || m.ReplyToMessage.ForumTopicCreated == nil ||
		m.ReplyToMessage.ForumTopicCreated.Name != "ДОТА" {
		t.Fatalf("reply_to_message = %+v", m.ReplyToMessage)
	}
	var edited ForumTopicEdited
	if err := json.Unmarshal([]byte(`{"name":"Кино"}`), &edited); err != nil || edited.IconCustomEmojiID != nil {
		t.Fatalf("правка без эмодзи = %+v, %v; ждали поле эмодзи пустым указателем", edited, err)
	}
}

func TestAdminRights(t *testing.T) {
	// Права бота — из ChatMemberAdministrator (getChatMember и my_chat_member).
	var member ChatMember
	raw := `{"status":"administrator","user":{"id":8000000001,"is_bot":true,"first_name":"Cord"},` +
		`"can_be_edited":false,"can_pin_messages":true,"can_manage_topics":true}`
	if err := json.Unmarshal([]byte(raw), &member); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if member.Status != "administrator" || !member.CanPinMessages || !member.CanManageTopics {
		t.Fatalf("права = %+v", member)
	}
}

func TestMemberInChat(t *testing.T) {
	// В беседе — создатель, админ, участник и ограниченный, что не вышел; вышедший, исключённый и ограниченный вне
	// беседы (ограничение в супергруппе переживает выход) — нет.
	for _, c := range []struct {
		member ChatMember
		want   bool
	}{
		{ChatMember{Status: "creator"}, true},
		{ChatMember{Status: "administrator"}, true},
		{ChatMember{Status: "member"}, true},
		{ChatMember{Status: "restricted", IsMember: true}, true},
		{ChatMember{Status: "restricted"}, false},
		{ChatMember{Status: "left"}, false},
		{ChatMember{Status: "kicked"}, false},
		{ChatMember{}, false},
	} {
		if got := c.member.InChat(); got != c.want {
			t.Errorf("InChat(%+v) = %v, ждали %v", c.member, got, c.want)
		}
	}
}

func TestMessageDateAndChatShared(t *testing.T) {
	// Шаг 4б (Ruling 9): время сообщения — Unix-секунды (`date`), по нему привязка по `startgroup` проверяет отзыв;
	// выбор беседы кнопкой request_chat приходит в личку служебным сообщением chat_shared — номер запроса и беседа
	// (номер беседы — больше 32 бит). Название и фото выбранной беседы служба не читает.
	var m Message
	raw := `{"message_id":9,"date":1765630800,"chat":{"id":8000000002,"type":"private"},` +
		`"from":{"id":8000000002,"is_bot":false,"first_name":"Анна"},` +
		`"chat_shared":{"request_id":2147483647,"chat_id":-1009876543210,"title":"Тайная беседа"}}`
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if m.Date != 1765630800 {
		t.Fatalf("date = %d", m.Date)
	}
	if m.ChatShared == nil || m.ChatShared.RequestID != 2147483647 || m.ChatShared.ChatID != -1009876543210 {
		t.Fatalf("chat_shared = %+v", m.ChatShared)
	}
	var plain Message
	if err := json.Unmarshal([]byte(`{"message_id":1,"date":1,"chat":{"id":1,"type":"private"}}`), &plain); err != nil ||
		plain.ChatShared != nil {
		t.Fatalf("сообщение без chat_shared = %+v, %v", plain, err)
	}
}

func TestRequestChatButtonSerializesRequiredRights(t *testing.T) {
	// Кнопка выбора беседы для savePreparedKeyboardButton: у ChatAdministratorRights обязательные поля уходят и
	// ложными (Bot API их требует), необязательные права закрепа и тем — только когда заданы; chat_is_channel —
	// обязателен и ложным.
	rights := &ChatAdministratorRights{CanManageChat: true, CanPinMessages: true, CanManageTopics: true}
	button := KeyboardButton{Text: "Выбрать беседу", RequestChat: &KeyboardButtonRequestChat{RequestID: 7,
		UserAdministratorRights: rights, BotAdministratorRights: rights, RequestTitle: true}}
	got, err := json.Marshal(button)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	const want = `{"text":"Выбрать беседу","request_chat":{"request_id":7,"chat_is_channel":false,` +
		`"user_administrator_rights":{"is_anonymous":false,"can_manage_chat":true,"can_delete_messages":false,` +
		`"can_manage_video_chats":false,"can_restrict_members":false,"can_promote_members":false,` +
		`"can_change_info":false,"can_invite_users":false,"can_post_stories":false,"can_edit_stories":false,` +
		`"can_delete_stories":false,"can_pin_messages":true,"can_manage_topics":true},` +
		`"bot_administrator_rights":{"is_anonymous":false,"can_manage_chat":true,"can_delete_messages":false,` +
		`"can_manage_video_chats":false,"can_restrict_members":false,"can_promote_members":false,` +
		`"can_change_info":false,"can_invite_users":false,"can_post_stories":false,"can_edit_stories":false,` +
		`"can_delete_stories":false,"can_pin_messages":true,"can_manage_topics":true},"request_title":true}}`
	if string(got) != want {
		t.Fatalf("кнопка:\n%s\nждали:\n%s", got, want)
	}
	var none ChatAdministratorRights
	if raw, _ := json.Marshal(none); bytes.Contains(raw, []byte("can_pin_messages")) ||
		bytes.Contains(raw, []byte("can_manage_topics")) {
		t.Fatalf("необязательные права без значения ушли: %s", raw)
	}
}

func TestForumTopicAndPreparedButton(t *testing.T) {
	// Ответы createForumTopic и savePreparedKeyboardButton.
	var topic ForumTopic
	raw := `{"message_thread_id":77,"name":"ДОТА","icon_color":7322096,"icon_custom_emoji_id":"e1",` +
		`"is_name_implicit":false}`
	if err := json.Unmarshal([]byte(raw), &topic); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if want := (ForumTopic{MessageThreadID: 77, Name: "ДОТА", IconColor: 7322096, IconCustomEmojiID: "e1"}); topic != want {
		t.Fatalf("тема = %+v, ждали %+v", topic, want)
	}
	var prepared PreparedKeyboardButton
	if err := json.Unmarshal([]byte(`{"id":"prep-1"}`), &prepared); err != nil || prepared.ID != "prep-1" {
		t.Fatalf("кнопка = %+v, %v", prepared, err)
	}
}
