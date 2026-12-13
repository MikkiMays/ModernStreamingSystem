package places

import (
	"errors"
	"strconv"
	"strings"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
)

func TestChatButtonPrepared(t *testing.T) {
	// Кнопка выбора беседы для Mini App (savePreparedKeyboardButton): человеку userID, request_chat с номером запроса,
	// беседа — не канал, права бота и человека — закреп, темы и управление беседой, название беседы просится. Текст
	// кнопки — на языке человека. Ответ — номер подготовленной кнопки; отказ Telegram — ошибка.
	tg := newTelegram(t)
	tg.answers["savePreparedKeyboardButton"] = `{"id":"prepared-1"}`
	id, err := tg.service.ChatButton(t.Context(), adder.ID, 123456, "ru")
	if err != nil || id != "prepared-1" {
		t.Fatalf("ChatButton = %q, %v", id, err)
	}
	rights := `{"can_change_info":false,"can_delete_messages":false,"can_delete_stories":false,` +
		`"can_edit_stories":false,"can_invite_users":false,"can_manage_chat":true,"can_manage_topics":true,` +
		`"can_manage_video_chats":false,"can_pin_messages":true,"can_post_stories":false,` +
		`"can_promote_members":false,"can_restrict_members":false,"is_anonymous":false}`
	want := `savePreparedKeyboardButton {"button":{"request_chat":{"bot_administrator_rights":` + rights +
		`,"chat_is_channel":false,"request_id":123456,"request_title":true,"user_administrator_rights":` + rights +
		`},"text":"Выбрать беседу"},"user_id":` + strconv.FormatInt(adder.ID, 10) + `}`
	tg.wantCalls("кнопка выбора беседы", want)

	if _, err := tg.service.ChatButton(t.Context(), adder.ID, 7, "en"); err != nil {
		t.Fatal(err)
	}
	if got := tg.take(); len(got) != 1 || !strings.Contains(got[0], `"text":"Choose a chat"`) {
		t.Fatalf("английская кнопка: %q", got)
	}

	tg.refuse["savePreparedKeyboardButton"] = `{"ok":false,"error_code":400,"description":"Bad Request: x"}`
	var refusal *botapi.Error
	if _, err := tg.service.ChatButton(t.Context(), adder.ID, 7, "ru"); !errors.As(err, &refusal) {
		t.Fatalf("отказ Telegram: %v", err)
	}
	tg.refuse = map[string]string{}
	tg.answers["savePreparedKeyboardButton"] = `{"id":""}`
	if _, err := tg.service.ChatButton(t.Context(), adder.ID, 7, "ru"); err == nil {
		t.Fatal("кнопка без номера — без ошибки")
	}
}
