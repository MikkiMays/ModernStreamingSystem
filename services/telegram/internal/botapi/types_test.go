package botapi

import (
	"encoding/json"
	"testing"
)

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
