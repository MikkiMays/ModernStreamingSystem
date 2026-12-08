package botapi

import (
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
