package places

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

const (
	token = "123:SECRET-token"
	bot   = "cord_online_bot"
	// botID — номер бота из getMe: служба спрашивает по нему свои права в беседе (getChatMember).
	botID int64 = 8000000001
	// groupID, chatTitle, topicName — беседа и тема с дверью. Названия — чтобы проверить, что они не уходят ни в
	// журнал, ни в текст ошибки.
	groupID   int64 = -1001234567890
	chatTitle       = "Тайная беседа"
	topicName       = "ДОТА"
	// cordIcon — номер эмодзи Cord из набора (вымышленный); doorID — номер сообщения двери, что отвечает Telegram.
	cordIcon       = "5368324170671202286"
	doorID   int64 = 42
	// placeID — номер места вида `p` + 22 знака base64url: `-` и `_` в ссылке остаются как есть.
	placeID = "p0123456789abcdefABCD-_"
)

// Тексты двери — дословно из плана (задача 3).
const (
	chatRU  = "Cord — встречи, игры и кино этой беседы прямо в Telegram. Кнопка ниже открывает Cord на весь экран."
	topicRU = "Cord — встречи, игры и кино темы «ДОТА» прямо в Telegram. Кнопка ниже открывает Cord на весь " +
		"экран."
	chatEN = "Cord — meetings, games and movies for this chat right in Telegram. The button below opens Cord full " +
		"screen."
	topicEN = "Cord — meetings, games and movies for the “ДОТА” topic right in Telegram. The button below opens " +
		"Cord full screen."
	hintRU = "\n\nЧтобы кнопка всегда была под рукой, сделайте бота администратором с правом закреплять сообщения."
	hintEN = "\n\nTo keep the button at hand, make the bot an admin allowed to pin messages."
)

func TestDoorTextsExact(t *testing.T) {
	for _, c := range []struct {
		language, topic string
		canPin          bool
		want            string
	}{
		{"ru", "", true, chatRU},
		{"ru", topicName, true, topicRU},
		{"en", "", true, chatEN},
		{"en", topicName, true, topicEN},
		{"ru", "", false, chatRU + hintRU},
		{"ru", topicName, false, topicRU + hintRU},
		{"en", "", false, chatEN + hintEN},
		{"en", topicName, false, topicEN + hintEN},
		// Язык — как у роутера: соседние — русский, прочие — английский; языка нет — русский.
		{"ru-RU", "", true, chatRU},
		{"uk", "", true, chatRU},
		{"be", "", true, chatRU},
		{"kk", "", true, chatRU},
		{"de", "", true, chatEN},
		{"en-US", "", false, chatEN + hintEN},
		{"", "", true, chatRU},
		{"", topicName, false, topicRU + hintRU},
	} {
		if got := DoorText(c.language, c.topic, c.canPin); got != c.want {
			t.Errorf("DoorText(%q, %q, %v):\n%q\nждали:\n%q", c.language, c.topic, c.canPin, got, c.want)
		}
	}
}

func TestDoorButtonExactJSON(t *testing.T) {
	link := StartURL(bot, placeID)
	if want := "https://t.me/cord_online_bot?startapp=" + placeID + "&mode=fullscreen"; link != want {
		t.Fatalf("StartURL = %q, ждали %q", link, want)
	}
	// Порядок полей — как уходит в Telegram; `&` — как есть (клиент шлёт его как &, Telegram читает то же).
	for _, c := range []struct {
		language, icon, want string
	}{
		{"ru", "123", `{"text":"Открыть Cord","url":"` + link + `","style":"primary","icon_custom_emoji_id":"123"}`},
		{"ru", "", `{"text":"Открыть Cord","url":"` + link + `","style":"primary"}`},
		{"en", "123", `{"text":"Open Cord","url":"` + link + `","style":"primary","icon_custom_emoji_id":"123"}`},
		{"de", "", `{"text":"Open Cord","url":"` + link + `","style":"primary"}`},
		{"", "", `{"text":"Открыть Cord","url":"` + link + `","style":"primary"}`},
	} {
		if got := compact(DoorButton(c.language, link, c.icon)); got != c.want {
			t.Errorf("DoorButton(%q, …, %q):\n%s\nждали:\n%s", c.language, c.icon, got, c.want)
		}
	}
}

func TestDoorsDisableLinkPreview(t *testing.T) {
	// SEC-010: дверь — сообщение бота, часто закреплённое, а название встречи в нём ставит создатель. Предпросмотр
	// ссылок у двери выключен всегда: в sendMessage двери, в её правке и в ответе на /cord — эфемерном и обычном.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	tg.bindAs(place.ID, "t.me/joinchat")
	if err := tg.service.Refresh(t.Context(), place.ID); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	// Обезврежен только текст двери: учёт помнит название как есть.
	tg.wantDoorTitle(place.ID, "t.me/joinchat")
	from := adder
	group := botapi.Chat{ID: groupID, Type: "supergroup", Title: chatTitle}
	tg.cord(command(group, &from, 0, 77))
	tg.refuseEphemeral = `{"ok":false,"error_code":400,"description":"Bad Request: EPHEMERAL"}`
	tg.cord(command(group, &from, 0, 78))

	checked := map[string]int{}
	for _, call := range tg.take() {
		method, raw, _ := strings.Cut(call, " ")
		if method == "pinChatMessage" {
			continue
		}
		var body struct {
			Ephemeral   *json.RawMessage `json:"ephemeral_message_parameters"`
			LinkPreview *struct {
				IsDisabled bool `json:"is_disabled"`
			} `json:"link_preview_options"`
		}
		if err := json.Unmarshal([]byte(raw), &body); err != nil {
			t.Fatalf("%s: %v", call, err)
		}
		if body.LinkPreview == nil || !body.LinkPreview.IsDisabled {
			t.Errorf("предпросмотр ссылок не выключен: %s", call)
		}
		if body.Ephemeral != nil {
			method += " эфемерный"
		}
		checked[method]++
	}
	want := map[string]int{"sendMessage": 2, "editMessageText": 1, "sendMessage эфемерный": 2}
	if !maps.Equal(checked, want) {
		t.Fatalf("проверены вызовы %v, ждали %v", checked, want)
	}
}

func TestBotUsername(t *testing.T) {
	if got := New(nil, nil, botapi.User{ID: botID, IsBot: true, Username: bot}, nil).BotUsername(); got != bot {
		t.Fatalf("BotUsername = %q, ждали %q", got, bot)
	}
}

func TestDoorPinnedWhenAllowed(t *testing.T) {
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon, "live": "999"})
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)

	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	want := []string{sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", cordIcon), pin(groupID, doorID)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, false)
}

func TestDoorHintWithoutPinRight(t *testing.T) {
	tg := newTelegram(t)
	// Набора эмодзи нет (TELEGRAM_OWNER_ID пуст): кнопка без иконки.
	for i, c := range []struct {
		botStatus string
		canPin    bool
		language  string
		text      string
		button    string
	}{
		{"member", false, "ru", chatRU + hintRU, "Открыть Cord"},
		{"administrator", false, "en", chatEN + hintEN, "Open Cord"},
		// Право закрепа без админства — устаревшая отметка: закреп только у администратора.
		{"member", true, "", chatRU + hintRU, "Открыть Cord"},
	} {
		chatID := groupID - int64(i)
		chat := tg.chat(chatID, c.botStatus, c.canPin)
		place := tg.place(chatID, 0)
		if err := tg.service.postDoor(t.Context(), chat, place, c.language); err != nil {
			t.Fatalf("%s, can_pin %v: postDoor: %v", c.botStatus, c.canPin, err)
		}
		want := []string{sendDoor(chatID, 0, place.ID, c.text, c.button, "")}
		if got := tg.take(); !slices.Equal(got, want) {
			t.Fatalf("%s, can_pin %v — вызовы:\n%v\nждали (без pinChatMessage):\n%v", c.botStatus, c.canPin,
				strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
		// Фальшивый Telegram нумерует сообщения по порядку: дверь i-й беседы — doorID+i.
		tg.wantDoor(place.ID, doorID+int64(i), false)
		tg.wantHint(place.ID, true)
	}
}

func TestPinDropsHint(t *testing.T) {
	// Дверь темы поставлена без права закрепа — с подсказкой. Право появилось: правка текста — имя темы из учёта
	// тем, язык добавившего бота (people), та же кнопка с иконкой Cord, — затем закреп. Подсказки больше нет.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	person := store.Person{UserID: 1001, FirstName: "Анна", LanguageCode: "en"}
	if err := tg.st.UpsertPerson(t.Context(), person); err != nil {
		t.Fatal(err)
	}
	member := tg.chat(groupID, "member", false)
	member.AddedBy = person.UserID
	tg.topic(groupID, 7, topicName)
	place := tg.place(groupID, 7)
	if err := tg.service.postDoor(t.Context(), member, place, "en"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	tg.take()
	tg.wantHint(place.ID, true)
	tg.wantDoorTopic(place.ID, topicName)

	promoted := member
	promoted.BotStatus, promoted.CanPin = "administrator", true
	if err := tg.service.pinDoor(t.Context(), promoted, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	want := []string{editDoor(groupID, doorID, place.ID, topicEN, "Open Cord", cordIcon), pin(groupID, doorID)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, false)
	tg.wantDoorTopic(place.ID, topicName)

	// Второй раз — ни правки, ни закрепа.
	if err := tg.service.pinDoor(t.Context(), promoted, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor второй раз: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("pinDoor второй раз: вызовы %v", got)
	}
}

func TestHintEditRefusedStillPins(t *testing.T) {
	// Отказ правки закрепу не мешает. «Текст не изменился» — подсказки в тексте уже нет; прочий отказ — подсказка
	// остаётся отмеченной, и следующий pinDoor повторяет только правку. В журнал — код, без текста отказа.
	tg := newTelegram(t)
	chat := tg.chat(groupID, "member", false)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	tg.take()
	admin := tg.chat(groupID, "administrator", true)

	tg.refuse["editMessageText"] = `{"ok":false,"error_code":500,"description":"Internal Server Error: secret-ish"}`
	if err := tg.service.pinDoor(t.Context(), admin, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: отказ правки — не ошибка: %v", err)
	}
	edit := editDoor(groupID, doorID, place.ID, chatRU, "Открыть Cord", "")
	if got, want := tg.take(), []string{edit, pin(groupID, doorID)}; !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, true)
	journal := tg.journal.String()
	if !strings.Contains(journal, `"code":"500"`) || strings.Contains(journal, "secret-ish") {
		t.Fatalf("в журнале — код отказа правки без текста: %s", journal)
	}

	tg.refuse["editMessageText"] = `{"ok":false,"error_code":400,"description":"Bad Request: message is not ` +
		`modified: specified new message content and reply markup are exactly the same as a current content and ` +
		`reply markup of the message"}`
	if err := tg.service.pinDoor(t.Context(), admin, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	if got, want := tg.take(), []string{edit}; !slices.Equal(got, want) {
		t.Fatalf("закреплённая дверь с подсказкой — только правка: %v, ждали %v", got, want)
	}
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, false)
	if err := tg.service.pinDoor(t.Context(), admin, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("без подсказки и закреплена — вызовы %v", got)
	}
}

func TestPinRefusedKeepsDoor(t *testing.T) {
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	refusal := "Bad Request: not enough rights to manage pinned messages in the chat"
	tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":400,"description":"` + refusal + `"}`
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)

	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatalf("postDoor: отказ закрепа — не ошибка двери: %v", err)
	}
	want := []string{sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", cordIcon), pin(groupID, doorID)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(place.ID, doorID, false)
	journal := tg.journal.String()
	if !strings.Contains(journal, `"code":"400"`) {
		t.Fatalf("в журнале нет кода отказа закрепа: %s", journal)
	}
	for _, word := range []string{refusal, chatTitle, strconv.FormatInt(groupID, 10)} {
		if strings.Contains(journal, word) {
			t.Fatalf("в журнале %q: %s", word, journal)
		}
	}
}

func TestForumDoorInGeneral(t *testing.T) {
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	chat := tg.chat(groupID, "member", false)
	chat.IsForum = true
	if err := tg.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatalf("UpsertChat: %v", err)
	}
	// Тема с именем в учёте — рядом: дверь General не берёт её имя.
	tg.topic(groupID, 7, topicName)
	general := tg.place(groupID, 0)

	if err := tg.service.postDoor(t.Context(), chat, general, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	want := []string{sendDoor(groupID, 0, general.ID, chatRU+hintRU, "Открыть Cord", cordIcon)}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("дверь General — без message_thread_id:\n%v\nждали:\n%v", strings.Join(got, "\n"),
			strings.Join(want, "\n"))
	}
	tg.wantDoor(general.ID, doorID, false)
}

func TestTopicDoorInItsTopic(t *testing.T) {
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	chat := tg.chat(groupID, "administrator", true)
	chat.IsForum = true
	if err := tg.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatalf("UpsertChat: %v", err)
	}
	tg.topic(groupID, 7, topicName)
	topic := tg.place(groupID, 7)
	// Тема, имени которой служба ещё не знает (создана до бота), — текст беседы.
	nameless := tg.place(groupID, 9)

	if err := tg.service.postDoor(t.Context(), chat, topic, "en"); err != nil {
		t.Fatalf("postDoor темы: %v", err)
	}
	if err := tg.service.postDoor(t.Context(), chat, nameless, "ru"); err != nil {
		t.Fatalf("postDoor темы без имени: %v", err)
	}
	want := []string{
		sendDoor(groupID, 7, topic.ID, topicEN, "Open Cord", cordIcon), pin(groupID, doorID),
		sendDoor(groupID, 9, nameless.ID, chatRU, "Открыть Cord", cordIcon), pin(groupID, doorID+1),
	}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("двери тем — с message_thread_id:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(topic.ID, doorID, true)
	tg.wantDoor(nameless.ID, doorID+1, true)
	tg.wantDoorTopic(topic.ID, topicName)
	tg.wantDoorTopic(nameless.ID, "")
}

func TestDoorRefusedIsNotRecorded(t *testing.T) {
	tg := newTelegram(t)
	tg.refuse["sendMessage"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot is not a member of the ` +
		`supergroup chat"}`
	chat := tg.chat(groupID, "administrator", true)
	tg.topic(groupID, 7, topicName)
	place := tg.place(groupID, 7)

	err := tg.service.postDoor(t.Context(), chat, place, "ru")
	if err == nil {
		t.Fatal("postDoor: отказ sendMessage — ждали ошибку")
	}
	for _, word := range []string{chatTitle, topicName, "Открыть Cord", "встречи", strconv.FormatInt(groupID, 10)} {
		if strings.Contains(err.Error(), word) {
			t.Fatalf("в тексте ошибки %q: %v", word, err)
		}
	}
	if got := tg.take(); len(got) != 1 || !strings.HasPrefix(got[0], "sendMessage ") {
		t.Fatalf("вызовы: %v — ждали только sendMessage, без закрепа", got)
	}
	tg.wantDoor(place.ID, 0, false)
}

func TestPinDoorOnce(t *testing.T) {
	tg := newTelegram(t)
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)

	// Двери нет — закреплять нечего.
	if err := tg.service.pinDoor(t.Context(), chat, place); err != nil {
		t.Fatalf("pinDoor без двери: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("pinDoor без двери: вызовы %v", got)
	}

	if err := tg.st.SetDoor(t.Context(), place.ID, store.Door{MessageID: doorID}); err != nil {
		t.Fatalf("SetDoor: %v", err)
	}
	place = tg.reload(place.ID)
	// Права закрепа нет — не пытаемся.
	for _, member := range []store.Chat{tg.chat(groupID, "member", false), tg.chat(groupID, "administrator", false)} {
		if err := tg.service.pinDoor(t.Context(), member, place); err != nil {
			t.Fatalf("pinDoor без права: %v", err)
		}
		if got := tg.take(); len(got) != 0 {
			t.Fatalf("pinDoor без права (%s): вызовы %v", member.BotStatus, got)
		}
	}

	if err := tg.service.pinDoor(t.Context(), chat, place); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	if got, want := tg.take(), []string{pin(groupID, doorID)}; !slices.Equal(got, want) {
		t.Fatalf("вызовы: %v, ждали %v", got, want)
	}
	tg.wantDoor(place.ID, doorID, true)

	// Уже закреплена — второго закрепа нет.
	if err := tg.service.pinDoor(t.Context(), chat, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor второй раз: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("pinDoor закреплённой двери: вызовы %v", got)
	}

	// Место ушедшее (бота удалили) — его дверь осталась от прошлой жизни: не закрепляем.
	other := groupID - 1
	left := tg.chat(other, "administrator", true)
	gone := tg.place(other, 0)
	if err := tg.st.SetDoor(t.Context(), gone.ID, store.Door{MessageID: doorID}); err != nil {
		t.Fatalf("SetDoor: %v", err)
	}
	if err := tg.st.MarkChatLeft(t.Context(), other); err != nil {
		t.Fatalf("MarkChatLeft: %v", err)
	}
	if err := tg.service.pinDoor(t.Context(), left, tg.reload(gone.ID)); err != nil {
		t.Fatalf("pinDoor ушедшего места: %v", err)
	}
	if got := tg.take(); len(got) != 0 {
		t.Fatalf("pinDoor ушедшего места: вызовы %v", got)
	}
}

func TestPinDoorRefusedKeepsUnpinned(t *testing.T) {
	tg := newTelegram(t)
	tg.refuse["pinChatMessage"] = `{"ok":false,"error_code":400,"description":"Bad Request: not enough rights to ` +
		`manage pinned messages in the chat"}`
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.st.SetDoor(t.Context(), place.ID, store.Door{MessageID: doorID}); err != nil {
		t.Fatalf("SetDoor: %v", err)
	}

	if err := tg.service.pinDoor(t.Context(), chat, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: отказ закрепа — не ошибка: %v", err)
	}
	if got, want := tg.take(), []string{pin(groupID, doorID)}; !slices.Equal(got, want) {
		t.Fatalf("вызовы: %v, ждали %v", got, want)
	}
	tg.wantDoor(place.ID, doorID, false)
	if journal := tg.journal.String(); !strings.Contains(journal, `"code":"400"`) ||
		strings.Contains(journal, "not enough rights") {
		t.Fatalf("в журнале — код отказа без текста: %s", journal)
	}
}

// iconRefusal — отказ Telegram иконке кнопки (у владельца бота нет Telegram Premium — догадка о тексте: Bot API его
// не обещает, служба ищет в описании «emoji» или «icon»).
const iconRefusal = `{"ok":false,"error_code":400,"description":"Bad Request: CUSTOM_EMOJI_INVALID: can't use ` +
	`custom emoji icon_custom_emoji_id in the button"}`

func TestDoorWithoutIconWhenRefused(t *testing.T) {
	// Telegram отверг иконку кнопки двери — дверь уходит ещё раз, без иконки, один раз. В журнал — код и «без
	// иконки», без описания отказа.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	tg.refuseIcon = iconRefusal
	chat := tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), chat, place, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	want := []string{
		sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", cordIcon),
		sendDoor(groupID, 0, place.ID, chatRU, "Открыть Cord", ""),
		pin(groupID, doorID),
	}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(place.ID, doorID, true)
	journal := tg.journal.String()
	if !strings.Contains(journal, "без иконки") || !strings.Contains(journal, `"code":"400"`) ||
		strings.Contains(journal, "CUSTOM_EMOJI_INVALID") {
		t.Fatalf("в журнале — код и «без иконки», без описания отказа: %s", journal)
	}

	// Отказ, что не про иконку, — без повтора; отказ про иконку, когда иконки нет, — тоже.
	for i, c := range []struct {
		icons   map[string]string
		refusal string
	}{
		{map[string]string{"cord": cordIcon},
			`{"ok":false,"error_code":400,"description":"Bad Request: TOPIC_CLOSED"}`},
		{map[string]string{}, iconRefusal},
	} {
		tg.icons(c.icons)
		tg.refuseIcon = ""
		tg.refuse["sendMessage"] = c.refusal
		chatID := groupID - 1 - int64(i)
		other := tg.chat(chatID, "administrator", true)
		if err := tg.service.postDoor(t.Context(), other, tg.place(chatID, 0), "ru"); err == nil {
			t.Fatalf("случай %d: отказ двери — ждали ошибку", i)
		}
		if got := methods(tg.take()); !slices.Equal(got, []string{"sendMessage"}) {
			t.Fatalf("случай %d: вызовы %v; ждали один sendMessage", i, got)
		}
	}
}

func TestHintDroppedWithoutIconWhenRefused(t *testing.T) {
	// Иконку Telegram отвергает всем кнопкам бота (нет Premium у владельца): и правке двери после повышения — та же
	// правка без иконки, затем закреп.
	tg := newTelegram(t)
	tg.icons(map[string]string{"cord": cordIcon})
	tg.refuseIcon = iconRefusal
	member := tg.chat(groupID, "member", false)
	place := tg.place(groupID, 0)
	if err := tg.service.postDoor(t.Context(), member, place, "ru"); err != nil {
		t.Fatalf("postDoor: %v", err)
	}
	tg.take()
	admin := tg.chat(groupID, "administrator", true)
	if err := tg.service.pinDoor(t.Context(), admin, tg.reload(place.ID)); err != nil {
		t.Fatalf("pinDoor: %v", err)
	}
	want := []string{
		editDoor(groupID, doorID, place.ID, chatRU, "Открыть Cord", cordIcon),
		editDoor(groupID, doorID, place.ID, chatRU, "Открыть Cord", ""),
		pin(groupID, doorID),
	}
	if got := tg.take(); !slices.Equal(got, want) {
		t.Fatalf("вызовы:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	tg.wantDoor(place.ID, doorID, true)
	tg.wantHint(place.ID, false)
}

// telegram — служба мест с фальшивым Bot API, своей базой, журналом в буфере и своими часами. sendMessage отвечает
// сообщением с номером doorID, doorID+1, … по порядку; методы из refuse — этим отказом (код HTTP — его error_code); из
// answers — этим result; из drop — обрывом соединения без ответа (запрос дошёл, ответа нет); прочие — `true`.
// refuseEphemeral — отказ только эфемерному sendMessage (с ephemeral_message_parameters): обычный проходит.
// refuseIcon — отказ любому запросу с иконкой кнопки (icon_custom_emoji_id): без неё запрос проходит. address — адрес
// базы: часть проверок идёт прямо в SQL. clock — часы пауз двери: время идёт, только когда тест двигает его (later).
type telegram struct {
	t       *testing.T
	st      *store.Store
	address string
	service *Service
	journal bytes.Buffer
	clock   *clock

	mu              sync.Mutex
	calls           []string
	sent            int64
	refuse          map[string]string
	refuseEphemeral string
	refuseIcon      string
	drop            map[string]bool
	answers         map[string]string
	// slow — сколько sendMessage идёт до Telegram: два одновременных вызова успевают разминуться.
	slow time.Duration
	// onSend — зовётся с телом каждого sendMessage до ответа (holdSends); nil — нет.
	onSend func(raw []byte)
}

// clock — часы, что идут только по команде теста.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

// later — часы службы ушли вперёд на d.
func (tg *telegram) later(d time.Duration) {
	tg.clock.mu.Lock()
	defer tg.clock.mu.Unlock()
	tg.clock.now = tg.clock.now.Add(d)
}

func newTelegram(t *testing.T) *telegram {
	t.Helper()
	tg := &telegram{t: t, refuse: map[string]string{}, answers: map[string]string{}, drop: map[string]bool{},
		clock: &clock{now: time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)}}
	tg.address = storetest.Database(t)
	st, err := store.Open(t.Context(), tg.address)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	tg.st = st
	server := httptest.NewServer(http.HandlerFunc(tg.serve))
	t.Cleanup(server.Close)
	api := botapi.New(server.URL, token, server.Client())
	tg.service = New(api, st, botapi.User{ID: botID, IsBot: true, Username: bot},
		slog.New(slog.NewJSONHandler(&tg.journal, nil)))
	tg.service.now = tg.clock.Now
	return tg
}

func (tg *telegram) serve(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/bot"+token {
		http.NotFound(w, r)
		return
	}
	method := path.Base(r.URL.Path)
	raw, _ := io.ReadAll(r.Body)
	tg.mu.Lock()
	slow, onSend := tg.slow, tg.onSend
	tg.mu.Unlock()
	if method == "sendMessage" && slow > 0 {
		time.Sleep(slow)
	}
	if method == "sendMessage" && onSend != nil {
		onSend(raw)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	tg.calls = append(tg.calls, method+" "+canonical(tg.t, raw))
	if tg.drop[method] {
		// Запрос дошёл, ответа нет: дошло ли сообщение, служба не знает.
		if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
			_ = conn.Close()
		}
		return
	}
	refusal := tg.refuse[method]
	if method == "sendMessage" && tg.refuseEphemeral != "" &&
		bytes.Contains(raw, []byte(`"ephemeral_message_parameters"`)) {
		refusal = tg.refuseEphemeral
	}
	if tg.refuseIcon != "" && bytes.Contains(raw, []byte(`"icon_custom_emoji_id"`)) {
		refusal = tg.refuseIcon
	}
	if refusal != "" {
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(refusal), &code)
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, refusal)
		return
	}
	if result := tg.answers[method]; result != "" {
		_, _ = io.WriteString(w, `{"ok":true,"result":`+result+`}`)
		return
	}
	if method == "sendMessage" {
		id := doorID + tg.sent
		tg.sent++
		var params struct {
			ChatID int64 `json:"chat_id"`
		}
		_ = json.Unmarshal(raw, &params)
		_, _ = io.WriteString(w, `{"ok":true,"result":{"message_id":`+strconv.FormatInt(id, 10)+`,"date":1,`+
			`"chat":{"id":`+strconv.FormatInt(params.ChatID, 10)+`,"type":"supergroup"}}}`)
		return
	}
	_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
}

// holdSends — sendMessage в тему thread Telegram держит без ответа, пока тест не позовёт release (и не дольше
// теста); arrived — такой sendMessage пришёл. Прочие sendMessage — сразу. then — что сделать, пока ответ держится
// (nil — ничего).
func (tg *telegram) holdSends(thread int64, then func()) (arrived <-chan struct{}, release func()) {
	tg.t.Helper()
	came := make(chan struct{}, 1)
	released := make(chan struct{})
	release = sync.OnceFunc(func() { close(released) })
	tg.t.Cleanup(release)
	tg.mu.Lock()
	defer tg.mu.Unlock()
	tg.onSend = func(raw []byte) {
		var params struct {
			MessageThreadID int64 `json:"message_thread_id"`
		}
		_ = json.Unmarshal(raw, &params)
		if params.MessageThreadID != thread {
			return
		}
		select {
		case came <- struct{}{}:
		default:
		}
		if then != nil {
			then()
		}
		<-released
	}
	return came, release
}

// take — вызовы Bot API с прошлого take: «метод JSON-параметров» с ключами по алфавиту.
func (tg *telegram) take() []string {
	tg.mu.Lock()
	defer tg.mu.Unlock()
	calls := tg.calls
	tg.calls = nil
	return calls
}

// icons — номера эмодзи набора в bot_state['emoji'], как их пишет emoji.Ensure.
func (tg *telegram) icons(ids map[string]string) {
	tg.t.Helper()
	if err := tg.st.SetState(tg.t.Context(), "emoji", ids); err != nil {
		tg.t.Fatalf("SetState emoji: %v", err)
	}
}

// chat — беседа в учёте: супергруппа chatID, бот в положении botStatus, право закрепа canPin.
func (tg *telegram) chat(chatID int64, botStatus string, canPin bool) store.Chat {
	tg.t.Helper()
	chat := store.Chat{ID: chatID, Type: "supergroup", Title: chatTitle, Status: store.ChatActive,
		BotStatus: botStatus, CanPin: canPin}
	if err := tg.st.UpsertChat(tg.t.Context(), chat); err != nil {
		tg.t.Fatalf("UpsertChat: %v", err)
	}
	return chat
}

// topic — тема форума с именем name в учёте.
func (tg *telegram) topic(chatID, threadID int64, name string) {
	tg.t.Helper()
	if err := tg.st.UpsertTopic(tg.t.Context(), store.Topic{ChatID: chatID, ThreadID: threadID, Name: name}); err != nil {
		tg.t.Fatalf("UpsertTopic: %v", err)
	}
}

// place — место (беседа, тема), заведённое в учёте.
func (tg *telegram) place(chatID, threadID int64) store.Place {
	tg.t.Helper()
	place, _, err := tg.st.EnsurePlace(tg.t.Context(), chatID, threadID)
	if err != nil {
		tg.t.Fatalf("EnsurePlace: %v", err)
	}
	return place
}

// reload — место по номеру из базы.
func (tg *telegram) reload(id string) store.Place {
	tg.t.Helper()
	place, found, err := tg.st.PlaceByID(tg.t.Context(), id)
	if err != nil || !found {
		tg.t.Fatalf("PlaceByID: %v, найдено %v", err, found)
	}
	return place
}

// wantDoor — у места в базе дверь messageID (0 — двери нет) и отметка закрепа pinned.
func (tg *telegram) wantDoor(placeID string, messageID int64, pinned bool) {
	tg.t.Helper()
	place := tg.reload(placeID)
	if place.DoorMessageID != messageID || place.DoorPinned != pinned {
		tg.t.Fatalf("дверь места: сообщение %d, закреплена %v; ждали %d, %v", place.DoorMessageID, place.DoorPinned,
			messageID, pinned)
	}
}

// wantHint — у двери места в базе отметка подсказки о правах hint.
func (tg *telegram) wantHint(placeID string, hint bool) {
	tg.t.Helper()
	if got := tg.reload(placeID).DoorHint; got != hint {
		tg.t.Fatalf("подсказка в двери места: %v; ждали %v", got, hint)
	}
}

// noPreview — link_preview_options каждой двери (SEC-010): предпросмотр ссылок выключен.
var noPreview = map[string]any{"is_disabled": true}

// editDoor — ожидаемая правка двери messageID: текст без подсказки и та же кнопка-ссылка на место.
func editDoor(chatID, messageID int64, placeID, text, button, icon string) string {
	key := map[string]any{"text": button, "url": StartURL(bot, placeID), "style": "primary"}
	if icon != "" {
		key["icon_custom_emoji_id"] = icon
	}
	return "editMessageText " + compact(map[string]any{
		"chat_id":              chatID,
		"message_id":           messageID,
		"text":                 text,
		"reply_markup":         map[string]any{"inline_keyboard": [][]any{{key}}},
		"link_preview_options": noPreview,
	})
}

// sendDoor — ожидаемый sendMessage двери: тема thread (0 — без message_thread_id), текст, одна кнопка-ссылка на место
// с иконкой icon (пусто — без поля).
func sendDoor(chatID, thread int64, placeID, text, button, icon string) string {
	key := map[string]any{"text": button, "url": StartURL(bot, placeID), "style": "primary"}
	if icon != "" {
		key["icon_custom_emoji_id"] = icon
	}
	params := map[string]any{
		"chat_id":              chatID,
		"text":                 text,
		"reply_markup":         map[string]any{"inline_keyboard": [][]any{{key}}},
		"link_preview_options": noPreview,
	}
	if thread != 0 {
		params["message_thread_id"] = thread
	}
	return "sendMessage " + compact(params)
}

// pin — ожидаемый pinChatMessage без уведомления.
func pin(chatID, messageID int64) string {
	return "pinChatMessage " + `{"chat_id":` + strconv.FormatInt(chatID, 10) + `,"disable_notification":true,` +
		`"message_id":` + strconv.FormatInt(messageID, 10) + `}`
}

// canonical — JSON с ключами по алфавиту на всех уровнях: так тело запроса сравнивается строкой.
func canonical(t *testing.T, raw []byte) string {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Errorf("тело запроса не разобрано: %v", err)
		return string(raw)
	}
	return compact(value)
}

// compact — JSON без пробелов и без замены `&`, `<`, `>` на \u00XX: так ссылки в ожиданиях читаются как есть.
func compact(value any) string {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		panic(err)
	}
	return strings.TrimSuffix(out.String(), "\n")
}
