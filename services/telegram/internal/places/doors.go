package places

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/emoji"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// cordEmoji — имя знака Cord в наборе эмодзи (emoji.Names): иконка кнопки двери.
const cordEmoji = "cord"

// doorTexts — тексты двери на одном языке.
type doorTexts struct {
	chat  string // дверь беседы — и темы, имени которой служба ещё не знает
	topic string // дверь темы: %s — имя темы
	hint  string // приписка, когда боту нельзя закрепить дверь: как это исправить
	open  string // кнопка
}

var (
	russianDoor = doorTexts{
		chat:  "Cord — встречи, игры и кино этой беседы прямо в Telegram. Кнопка ниже открывает Cord на весь экран.",
		topic: "Cord — встречи, игры и кино темы «%s» прямо в Telegram. Кнопка ниже открывает Cord на весь экран.",
		hint:  "Чтобы кнопка всегда была под рукой, сделайте бота администратором с правом закреплять сообщения.",
		open:  "Открыть Cord",
	}
	englishDoor = doorTexts{
		chat: "Cord — meetings, games and movies for this chat right in Telegram. The button below opens Cord " +
			"full screen.",
		topic: "Cord — meetings, games and movies for the “%s” topic right in Telegram. The button below opens " +
			"Cord full screen.",
		hint: "To keep the button at hand, make the bot an admin allowed to pin messages.",
		open: "Open Cord",
	}
)

// doorTextsFor — тексты двери на языке Telegram language (language_code добавившего бота): русский для `ru`, `uk`,
// `be`, `kk`, как у роутера, прочим английский. Языка нет (беседа учтена без добавившего — бот был в ней раньше) —
// русский, как решено в плане шага 2: английская беседа увидит русскую дверь один раз.
func doorTextsFor(language string) doorTexts {
	if lang.Russian(language, true) {
		return russianDoor
	}
	return englishDoor
}

// DoorText — текст двери на языке language: беседы (topicName пусто) или темы topicName. canPin false — боту нельзя
// закрепить дверь, и после пустой строки — подсказка, как это исправить.
func DoorText(language, topicName string, canPin bool) string {
	texts := doorTextsFor(language)
	text := texts.chat
	if topicName != "" {
		text = fmt.Sprintf(texts.topic, topicName)
	}
	if !canPin {
		text += "\n\n" + texts.hint
	}
	return text
}

// StartURL — ссылка двери: главный Mini App бота botUsername на месте placeID (`startapp`), сразу во весь экран.
// Ссылка, а не кнопка web_app: кнопки web_app Telegram принимает только в личке, а в беседе — нет.
func StartURL(botUsername, placeID string) string {
	return "https://t.me/" + url.PathEscape(botUsername) + "?startapp=" + url.QueryEscape(placeID) + "&mode=fullscreen"
}

// DoorButton — кнопка двери на языке language: ссылка startURL, цвет `primary`, иконка — эмодзи iconID (пусто — без
// иконки: набора эмодзи ещё нет).
func DoorButton(language, startURL, iconID string) botapi.InlineKeyboardButton {
	return botapi.InlineKeyboardButton{
		Text:              doorTextsFor(language).open,
		URL:               startURL,
		Style:             "primary",
		IconCustomEmojiID: iconID,
	}
}

// pinAllowed — можно ли боту закрепить сообщение в беседе: только администратору с правом закрепа. Право без
// админства — устаревшая отметка (бота разжаловали), и закреп Telegram всё равно отверг бы.
func pinAllowed(chat store.Chat) bool {
	return chat.BotStatus == "administrator" && chat.CanPin
}

// doorMessage — параметры sendMessage двери. message_thread_id — только у темы: дверь беседы без тем и General форума
// уходит без него.
type doorMessage struct {
	ChatID          int64                       `json:"chat_id"`
	MessageThreadID int64                       `json:"message_thread_id,omitempty"`
	Text            string                      `json:"text"`
	ReplyMarkup     botapi.InlineKeyboardMarkup `json:"reply_markup"`
}

// editDoorMessage — параметры editMessageText двери: новый текст и та же кнопка (без reply_markup Telegram снял бы её).
type editDoorMessage struct {
	ChatID      int64                       `json:"chat_id"`
	MessageID   int64                       `json:"message_id"`
	Text        string                      `json:"text"`
	ReplyMarkup botapi.InlineKeyboardMarkup `json:"reply_markup"`
}

// pinMessage — параметры pinChatMessage.
type pinMessage struct {
	ChatID              int64 `json:"chat_id"`
	MessageID           int64 `json:"message_id"`
	DisableNotification bool  `json:"disable_notification"`
}

// door — текст и кнопка двери места place на языке language: имя темы — из учёта тем (нет его там — текст беседы),
// иконка — знак Cord из набора эмодзи. canPin false — в тексте подсказка про закреп.
func (s *Service) door(ctx context.Context, place store.Place, language string, canPin bool) (string,
	botapi.InlineKeyboardMarkup, error) {
	var name string
	if place.ThreadID != 0 {
		topic, _, err := s.st.Topic(ctx, place.ChatID, place.ThreadID)
		if err != nil {
			return "", botapi.InlineKeyboardMarkup{}, fmt.Errorf("дверь: %w", err)
		}
		name = topic.Name
	}
	icons, err := emoji.IDs(ctx, s.st)
	if err != nil {
		return "", botapi.InlineKeyboardMarkup{}, fmt.Errorf("дверь: %w", err)
	}
	button := DoorButton(language, StartURL(s.bot.Username, place.ID), icons[cordEmoji])
	return DoorText(language, name, canPin),
		botapi.InlineKeyboardMarkup{InlineKeyboard: [][]botapi.InlineKeyboardButton{{button}}}, nil
}

// postDoor ставит дверь места place в беседе chat на языке language (добавившего бота): sendMessage — в тему места
// или, у беседы без тем и General форума, в саму беседу; номер сообщения — в учёт (SetDoor), затем закреп (pinDoor).
// Боту нельзя закреплять — дверь без закрепа, с подсказкой в тексте (отметка подсказки — в учёт: её уберёт pinDoor,
// когда право появится). Дверь, которую Telegram не принял, в учёт не
// идёт — ошибка; отказ закрепа — не ошибка: дверь остаётся незакреплённой.
//
// Учёт (тема, набор эмодзи) читается до отправки: база, что не отвечает, не записала бы и дверь, а неучтённая дверь
// встала бы в беседе второй.
//
// В ушедшее место (бота удалили, тему убрали) и в канал (дверь там — от имени канала всем подписчикам, нужно право
// публикации; каналы в шаге 2 только учитываются) дверь не уходит, и это не ошибка: страховка от вызывающего, что
// проглядел.
func (s *Service) postDoor(ctx context.Context, chat store.Chat, place store.Place, language string) error {
	if place.Gone || chat.Type == "channel" {
		return nil
	}
	canPin := pinAllowed(chat)
	text, markup, err := s.door(ctx, place, language, canPin)
	if err != nil {
		return err
	}
	var sent botapi.Message
	err = s.call(ctx, "sendMessage", doorMessage{ChatID: chat.ID, MessageThreadID: place.ThreadID, Text: text,
		ReplyMarkup: markup}, &sent)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	// Дверь — в учёт сразу, до закрепа: закреп, что не уложился в срок обработчика, не оставит дверь неучтённой.
	if err := s.st.SetDoor(ctx, place.ID, store.Door{MessageID: sent.MessageID, Hint: !canPin}); err != nil {
		return err
	}
	// Закреп — по месту, как оно в учёте теперь, а не по копии вызывающего.
	place, found, err := s.st.PlaceByID(ctx, place.ID)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	if !found {
		return errors.New("дверь: места нет")
	}
	return s.pinDoor(ctx, chat, place)
}

// pinDoor закрепляет дверь места place без уведомления, если дверь есть, место живо и боту можно закреплять
// (pinAllowed). Дверь ставили без права закрепа — в её тексте подсказка «сделайте бота администратором…», теперь
// неправда: сначала правка текста (dropHint), затем закреп. Что вышло — в учёт; дверь уже закреплена и без подсказки —
// вызовов нет. Отказ Telegram или обрыв связи — не ошибка: дверь остаётся незакреплённой (или с подсказкой — правка
// повторится на следующем событии беседы), а в журнал — вид беседы и код отказа, без его текста.
func (s *Service) pinDoor(ctx context.Context, chat store.Chat, place store.Place) error {
	if place.DoorMessageID == 0 || place.Gone || !pinAllowed(chat) || (place.DoorPinned && !place.DoorHint) {
		return nil
	}
	door := store.Door{MessageID: place.DoorMessageID, Pinned: place.DoorPinned, Hint: place.DoorHint}
	if door.Hint {
		dropped, err := s.dropHint(ctx, chat, place)
		if err != nil {
			return err
		}
		door.Hint = !dropped
	}
	if !door.Pinned {
		err := s.call(ctx, "pinChatMessage",
			pinMessage{ChatID: chat.ID, MessageID: place.DoorMessageID, DisableNotification: true}, nil)
		if err != nil {
			s.log.Warn("дверь не закреплена", "chat_type", chat.Type, "code", refusalCode(err))
		}
		door.Pinned = err == nil
	}
	if door.Pinned == place.DoorPinned && door.Hint == place.DoorHint {
		return nil
	}
	return s.st.SetDoor(ctx, place.ID, door)
}

// dropHint правит текст двери места place: тот же текст без подсказки о праве закрепа и та же кнопка, на языке, как
// при постановке двери, — языке добавившего бота (нет его — русский), имя темы — из учёта тем. true — подсказки в
// тексте больше нет: правка прошла или Telegram ответил «message is not modified» (текст уже без неё). Отказ Telegram
// — false без ошибки, в журнал код; ошибка — только сбой учёта.
func (s *Service) dropHint(ctx context.Context, chat store.Chat, place store.Place) (bool, error) {
	language, err := s.language(ctx, chat.AddedBy)
	if err != nil {
		return false, err
	}
	text, markup, err := s.door(ctx, place, language, true)
	if err != nil {
		return false, err
	}
	err = s.call(ctx, "editMessageText",
		editDoorMessage{ChatID: chat.ID, MessageID: place.DoorMessageID, Text: text, ReplyMarkup: markup}, nil)
	var refusal *botapi.Error
	if err != nil && errors.As(err, &refusal) && strings.Contains(refusal.Description, "message is not modified") {
		return true, nil
	}
	if err != nil {
		s.log.Warn("подсказка в двери не убрана", "chat_type", chat.Type, "code", refusalCode(err))
		return false, nil
	}
	return true, nil
}

// refusalCode — код отказа Telegram для журнала (error_code, у прокси перед ним — код HTTP) или `network`, если
// Telegram не ответил, — как у пересылки поддержки.
func refusalCode(err error) string {
	var refusal *botapi.Error
	if errors.As(err, &refusal) {
		return strconv.Itoa(refusal.Code)
	}
	return "network"
}
