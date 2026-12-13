package places

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/emoji"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// cordEmoji — имя знака Cord в наборе эмодзи (emoji.Names): иконка кнопки двери.
const cordEmoji = "cord"

// doorTexts — тексты двери на одном языке.
type doorTexts struct {
	chat    string // дверь беседы — и темы, имени которой служба ещё не знает
	topic   string // дверь темы: %s — имя темы
	meeting string // дверь места с встречей: %s — её название
	hint    string // приписка, когда боту нельзя закрепить дверь: как это исправить
	open    string // кнопка
}

var (
	russianDoor = doorTexts{
		chat:    "Cord — встречи, игры и кино этой беседы прямо в Telegram. Кнопка ниже открывает Cord на весь экран.",
		topic:   "Cord — встречи, игры и кино темы «%s» прямо в Telegram. Кнопка ниже открывает Cord на весь экран.",
		meeting: "Встреча «%s». Кнопка ниже открывает её прямо в Telegram, на весь экран.",
		hint:    "Чтобы кнопка всегда была под рукой, сделайте бота администратором с правом закреплять сообщения.",
		open:    "Открыть Cord",
	}
	englishDoor = doorTexts{
		chat: "Cord — meetings, games and movies for this chat right in Telegram. The button below opens Cord " +
			"full screen.",
		topic: "Cord — meetings, games and movies for the “%s” topic right in Telegram. The button below opens " +
			"Cord full screen.",
		meeting: "Meeting “%s”. The button below opens it right in Telegram, full screen.",
		hint:    "To keep the button at hand, make the bot an admin allowed to pin messages.",
		open:    "Open Cord",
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

// DoorText — текст двери на языке language: беседы (topicName пусто) или темы topicName; имя темы — обезвреженное
// (doorTitle): тему называет любой, кто вправе её создать, а текст двери темы и ответа на /cord — сообщение бота.
// canPin false — боту нельзя закрепить дверь, и после пустой строки — подсказка, как это исправить.
func DoorText(language, topicName string, canPin bool) string {
	texts := doorTextsFor(language)
	text := texts.chat
	if topicName != "" {
		text = fmt.Sprintf(texts.topic, doorTitle(topicName))
	}
	if !canPin {
		text += "\n\n" + texts.hint
	}
	return text
}

// MeetingText — текст двери места с встречей title на языке language; название — обезвреженное (doorTitle). canPin
// false — боту нельзя закрепить дверь, и после пустой строки — подсказка, как это исправить. Кнопка та же: дверь
// ведёт в место, а не во встречу (spec §5).
func MeetingText(language, title string, canPin bool) string {
	texts := doorTextsFor(language)
	text := fmt.Sprintf(texts.meeting, doorTitle(title))
	if !canPin {
		text += "\n\n" + texts.hint
	}
	return text
}

// doorTitle — название встречи или имя темы title для текста двери (SEC-010): после каждого знака `.`, `@`, `/`, `:`,
// за которым идёт не пробел и не конец строки, — невидимый U+200B. Название дают беседа и тема — их называют люди
// беседы, — а дверь — сообщение бота, часто закреплённое: без разрыва Telegram сам сделал бы адрес и `t.me/…`
// ссылкой, `@имя` — упоминанием, `/слово` — командой. Вид текста прежний; parse_mode у двери нет, так что
// разметки в названии Telegram и так не читает. Учёт (название привязки, door_title, имя темы) хранит название как
// есть: обезвреживается только текст двери.
//
// Знаки — ASCII и внутри многобайтной записи UTF-8 не встречаются, поэтому строка идёт по байтам.
func doorTitle(title string) string {
	var out strings.Builder
	out.Grow(len(title))
	for i := 0; i < len(title); i++ {
		out.WriteByte(title[i])
		if strings.IndexByte(".@/:", title[i]) < 0 || i+1 == len(title) {
			continue
		}
		if next, _ := utf8.DecodeRuneInString(title[i+1:]); !unicode.IsSpace(next) {
			out.WriteString("\u200b")
		}
	}
	return out.String()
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

// noLinkPreview — link_preview_options двери (SEC-010): предпросмотр ссылок выключен всегда — и у двери места, и у её
// правки, и у ответа на /cord. Полей у типа нет: пустое значение уже «выключен», и новое сообщение двери его не
// забудет.
type noLinkPreview struct{}

// MarshalJSON — `{"is_disabled":true}`.
func (noLinkPreview) MarshalJSON() ([]byte, error) { return []byte(`{"is_disabled":true}`), nil }

// doorMessage — параметры sendMessage двери. message_thread_id — только у темы: дверь беседы без тем и General форума
// уходит без него.
type doorMessage struct {
	ChatID          int64                       `json:"chat_id"`
	MessageThreadID int64                       `json:"message_thread_id,omitempty"`
	Text            string                      `json:"text"`
	ReplyMarkup     botapi.InlineKeyboardMarkup `json:"reply_markup"`
	LinkPreview     noLinkPreview               `json:"link_preview_options"`
}

// editDoorMessage — параметры editMessageText двери: новый текст и та же кнопка (без reply_markup Telegram снял бы её),
// предпросмотр ссылок выключен, как у самой двери.
type editDoorMessage struct {
	ChatID      int64                       `json:"chat_id"`
	MessageID   int64                       `json:"message_id"`
	Text        string                      `json:"text"`
	ReplyMarkup botapi.InlineKeyboardMarkup `json:"reply_markup"`
	LinkPreview noLinkPreview               `json:"link_preview_options"`
}

// pinMessage — параметры pinChatMessage.
type pinMessage struct {
	ChatID              int64 `json:"chat_id"`
	MessageID           int64 `json:"message_id"`
	DisableNotification bool  `json:"disable_notification"`
}

// door — текст и кнопка двери места place на языке language: у места есть встреча (place.Meeting) — текст с ней,
// иначе — беседы или темы (имя темы — из учёта тем; нет его там — текст беседы); иконка — знак Cord из набора эмодзи.
// canPin false — в тексте подсказка про закреп. topic — имя темы, которое назвал текст (пусто — текст беседы или
// встречи): его учёт помнит у двери (store.Door.Topic).
func (s *Service) door(ctx context.Context, place store.Place, language string, canPin bool) (text, topic string,
	markup botapi.InlineKeyboardMarkup, err error) {
	if place.ThreadID != 0 && place.Meeting == "" {
		known, _, err := s.st.Topic(ctx, place.ChatID, place.ThreadID)
		if err != nil {
			return "", "", botapi.InlineKeyboardMarkup{}, fmt.Errorf("дверь: %w", err)
		}
		topic = known.Name
	}
	icons, err := emoji.IDs(ctx, s.st)
	if err != nil {
		return "", "", botapi.InlineKeyboardMarkup{}, fmt.Errorf("дверь: %w", err)
	}
	button := DoorButton(language, StartURL(s.bot.Username, place.ID), icons[cordEmoji])
	text = DoorText(language, topic, canPin)
	if place.Meeting != "" {
		text = MeetingText(language, place.Meeting, canPin)
	}
	return text, topic, botapi.InlineKeyboardMarkup{InlineKeyboard: [][]botapi.InlineKeyboardButton{{button}}}, nil
}

// postDoor ставит дверь места place в беседе chat на языке language (добавившего бота): sendMessage — в тему места
// или, у беседы без тем и General форума, в саму беседу; номер сообщения — в учёт (SetDoor), затем закреп (pinDoor).
// Боту нельзя закреплять — дверь без закрепа, с подсказкой в тексте (отметка подсказки — в учёт: её уберёт pinDoor,
// когда право появится). Дверь, которую Telegram не принял, в учёт не идёт — ошибка; отказ закрепа — не ошибка: дверь
// остаётся незакреплённой. Telegram отверг иконку кнопки — дверь уходит ещё раз без неё (iconless).
//
// Отказ или неопределённый исход (sendMessage мог дойти: обрыв, срок, 5xx; дверь встала, а учёт её не записал) —
// пауза двери места (pause.go): settle не повторит попытку на каждом сообщении беседы.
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
	text, topic, markup, err := s.door(ctx, place, language, canPin)
	if err != nil {
		return err
	}
	params := doorMessage{ChatID: chat.ID, MessageThreadID: place.ThreadID, Text: text, ReplyMarkup: markup}
	var sent botapi.Message
	err = s.iconless(chat, &params.ReplyMarkup, func() error { return s.call(ctx, "sendMessage", params, &sent) })
	if err != nil {
		s.paused.fail(place.ID, err, uncertain(err), s.now())
		return fmt.Errorf("дверь: %w", err)
	}
	// Дверь — в учёт сразу, до закрепа: закреп, что не уложился в срок обработчика, не оставит дверь неучтённой.
	err = s.st.SetDoor(ctx, place.ID, store.Door{MessageID: sent.MessageID, Hint: !canPin, Title: place.Meeting,
		Topic: topic})
	if err != nil {
		// Дверь в беседе есть, а в учёте нет: попытка после паузы поставит вторую, но не на каждом сообщении.
		s.paused.fail(place.ID, err, true, s.now())
		return err
	}
	s.paused.reset(place.ID)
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
// неправда: сначала правка текста (rewrite — заодно и под нынешнюю встречу места), затем закреп. Что вышло — в учёт;
// дверь уже закреплена и без подсказки — вызовов нет. Отказ Telegram или обрыв связи — не ошибка: дверь остаётся
// незакреплённой (или с подсказкой — правка повторится на событии беседы после паузы двери), а в журнал — вид беседы
// и код отказа, без его текста.
//
// Telegram не нашёл сообщения двери (её удалили в беседе руками) — дверь потеряна (lose): ни правки, ни закрепа, ни
// новой двери, пока её не вернут (спека §7.10: «Вернуть кнопку» — шаг 4).
func (s *Service) pinDoor(ctx context.Context, chat store.Chat, place store.Place) error {
	if place.DoorMessageID == 0 || place.Gone || !pinAllowed(chat) || (place.DoorPinned && !place.DoorHint) {
		return nil
	}
	door := store.Door{MessageID: place.DoorMessageID, Pinned: place.DoorPinned, Hint: place.DoorHint,
		Title: place.DoorTitle, Topic: place.DoorTopic}
	var failed error
	if door.Hint {
		topic, refused, err := s.rewrite(ctx, chat, place, true)
		if err != nil {
			return err
		}
		if doorGone(refused) {
			return s.lose(ctx, chat, place, refused)
		}
		if refused != nil {
			s.log.Warn("подсказка в двери не убрана", "chat_type", chat.Type, "code", refusalCode(refused))
			failed = refused
		} else {
			// Новый текст двери — и о встрече нынешней привязки, и с нынешним именем темы.
			door.Title, door.Topic = place.Meeting, topic
		}
		door.Hint = refused != nil
	}
	if !door.Pinned {
		err := s.call(ctx, "pinChatMessage",
			pinMessage{ChatID: chat.ID, MessageID: place.DoorMessageID, DisableNotification: true}, nil)
		if doorGone(err) {
			return s.lose(ctx, chat, place, err)
		}
		if err != nil {
			s.log.Warn("дверь не закреплена", "chat_type", chat.Type, "code", refusalCode(err))
			failed = err
		}
		door.Pinned = err == nil
	}
	if failed != nil {
		s.paused.fail(place.ID, failed, false, s.now())
	} else {
		s.paused.reset(place.ID)
	}
	if door == (store.Door{MessageID: place.DoorMessageID, Pinned: place.DoorPinned, Hint: place.DoorHint,
		Title: place.DoorTitle, Topic: place.DoorTopic}) {
		return nil
	}
	return s.st.SetDoor(ctx, place.ID, door)
}

// Refresh приводит дверь места placeID к его привязке. Зовёт её API Mini App: встречу создали, переименовали или её
// больше нет, человек вошёл во встречу темы, у которой нет двери.
//
// Дверь есть — правка текста: встреча есть — «Встреча «…»», нет — текст шага 2; та же кнопка на место
// (editMessageText). Правки нет, если текст уже тот (stale: учёт помнит, какую встречу называет дверь, а дверь темы
// без встречи — и какое имя темы, Ruling 22 шага 4а), место ушло, беседа не `active`, или дверь в паузе после отказа
// Telegram (pause.go): тогда текст поправит событие беседы после паузы (settle). Отказ Telegram — не ошибка (пауза и
// код в журнал), «сообщения нет» — дверь потеряна (lose); ошибка — только сбой учёта.
//
// Двери нет у темы с встречей — дверь ставится в тему (topicDoor): у каждой темы своя дверь (spec §7.6), а settle
// ведёт только место беседы. Дверь темы Telegram не принял — ошибка, как у settle (пауза двери уже стоит). Место
// беседы без двери и потерянную дверь Refresh не трогает: первую ставит settle, вторую вернёт «Вернуть кнопку»
// (шаг 4).
//
// Дверь правит и опрос (settle) — одновременно с API. Они правят к одному тексту, и второй получает «message is not
// modified»; учёт пишет только текст двери (SetDoorText) той же двери, закреп не трогает.
func (s *Service) Refresh(ctx context.Context, placeID string) error {
	place, found, err := s.st.PlaceByID(ctx, placeID)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	if !found || place.Gone {
		return nil
	}
	if place.DoorMessageID == 0 {
		if !topicDoorDue(place) {
			return nil
		}
		return s.topicDoor(ctx, place.ID)
	}
	if stale, err := s.stale(ctx, place); err != nil || !stale {
		return err
	}
	chat, ready, err := s.doorChat(ctx, place)
	if err != nil || !ready {
		return err
	}
	return s.retext(ctx, chat, place)
}

// stale — текст двери места place (она есть) пора поправить: дверь называет не ту встречу (DoorTitle против Meeting)
// или, у двери темы без встречи, не то имя темы (DoorTopic против имени из учёта тем; Ruling 22 шага 4а: тему
// переименовали). Двери тем, поставленные до шага 4б (door_topic пуст, а имя темы учёт знает), так правятся один раз.
// Ошибка — только сбой учёта.
func (s *Service) stale(ctx context.Context, place store.Place) (bool, error) {
	if place.DoorTitle != place.Meeting {
		return true, nil
	}
	if place.Meeting != "" || place.ThreadID == 0 {
		return false, nil
	}
	topic, _, err := s.st.Topic(ctx, place.ChatID, place.ThreadID)
	if err != nil {
		return false, fmt.Errorf("дверь: %w", err)
	}
	return place.DoorTopic != topic.Name, nil
}

// topicDoorDue — месту нужна дверь темы: оно живо, это тема, двери нет и она не потеряна, а у места есть встреча.
func topicDoorDue(place store.Place) bool {
	return !place.Gone && place.ThreadID != 0 && place.DoorMessageID == 0 && !place.DoorLost && place.Meeting != ""
}

// topicDoor ставит дверь темы placeID (Refresh) — на языке добавившего бота, с закрепом, если можно (postDoor). API
// зовёт Refresh одновременно (создание и вход, два входа), а «двери нет — ставится» без замка поставило бы две:
// постановка идёт под замком места (posting), и под ним место перечитывается — дверь, что встала тем временем,
// второй не ставится. Встала, но её текст устарел (stale: встречу или тему переименовали, пока дверь ставилась), —
// правка текста (retext). Тема с потерянной дверью, без встречи, место ушло, беседа не `active`, канал, дверь в паузе после
// отказа Telegram — ничего. Telegram дверь не принял — ошибка, как у settle, и пауза двери: следующие входы в тему до
// её конца Telegram не зовут.
//
// Замок — по месту: двери разных тем друг друга не ждут, а ожидание своей — не дольше срока запроса (ошибка — срок
// ctx; вызывающий пишет её в журнал и отвечает человеку). Пауза проверяется до замка — место в паузе не ждёт
// чужой постановки — и ещё раз под ним (doorChat): пока ждали, постановка могла сорваться.
func (s *Service) topicDoor(ctx context.Context, placeID string) error {
	if !s.paused.ready(placeID, s.now()) {
		return nil
	}
	unlock, err := s.posting.lock(ctx, placeID)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	defer unlock()
	place, found, err := s.st.PlaceByID(ctx, placeID)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	retitled := false
	if found && !place.Gone && place.DoorMessageID != 0 {
		if retitled, err = s.stale(ctx, place); err != nil {
			return err
		}
	}
	if !retitled && (!found || !topicDoorDue(place)) {
		return nil
	}
	chat, ready, err := s.doorChat(ctx, place)
	if err != nil || !ready {
		return err
	}
	if retitled {
		return s.retext(ctx, chat, place)
	}
	language, err := s.language(ctx, chat.AddedBy)
	if err != nil {
		return err
	}
	return s.postDoor(ctx, chat, place, language)
}

// doorChat — беседа места place, если дверь места можно трогать сейчас: беседа в учёте, `active`, не канал, и дверь не
// в паузе после отказа Telegram (pause.go). false — не трогать; ошибка — только сбой учёта.
func (s *Service) doorChat(ctx context.Context, place store.Place) (store.Chat, bool, error) {
	chat, known, err := s.st.ChatByID(ctx, place.ChatID)
	if err != nil {
		return store.Chat{}, false, fmt.Errorf("дверь: %w", err)
	}
	ready := known && chat.Status == store.ChatActive && chat.Type != "channel" && s.paused.ready(place.ID, s.now())
	return chat, ready, nil
}

// retext правит текст двери места place под привязку (place.Meeting) и права бота в беседе chat: боту нельзя
// закреплять — с подсказкой. Удалось — учёт текста (SetDoorText: подсказка, встреча и имя темы) и пауза забыта; отказ
// Telegram — пауза двери и код в журнал, «сообщения нет» — дверь потеряна. Закреп — не здесь (pinDoor).
func (s *Service) retext(ctx context.Context, chat store.Chat, place store.Place) error {
	canPin := pinAllowed(chat)
	topic, refused, err := s.rewrite(ctx, chat, place, canPin)
	if err != nil {
		return err
	}
	switch {
	case doorGone(refused):
		return s.lose(ctx, chat, place, refused)
	case refused != nil:
		s.log.Warn("дверь не поправлена", "chat_type", chat.Type, "code", refusalCode(refused))
		s.paused.fail(place.ID, refused, false, s.now())
		return nil
	}
	s.paused.reset(place.ID)
	return s.st.SetDoorText(ctx, place.ID, place.DoorMessageID, !canPin, place.Meeting, topic)
}

// rewrite правит текст двери места place: текст нынешней привязки (door) с подсказкой о праве закрепа, если canPin
// false, и та же кнопка, на языке, как при постановке двери, — языке добавившего бота (нет его — русский), имя темы —
// из учёта тем. Telegram отверг иконку кнопки — правка ещё раз без неё (iconless). refused nil — текст в двери тот:
// правка прошла или Telegram ответил «message is not modified»; иначе — отказ Telegram или обрыв связи. err — только
// сбой учёта. topic — имя темы, которое называет новый текст (door).
func (s *Service) rewrite(ctx context.Context, chat store.Chat, place store.Place, canPin bool) (topic string,
	refused, err error) {
	language, err := s.language(ctx, chat.AddedBy)
	if err != nil {
		return "", nil, err
	}
	text, topic, markup, err := s.door(ctx, place, language, canPin)
	if err != nil {
		return "", nil, err
	}
	params := editDoorMessage{ChatID: chat.ID, MessageID: place.DoorMessageID, Text: text, ReplyMarkup: markup}
	refused = s.iconless(chat, &params.ReplyMarkup, func() error {
		return s.call(ctx, "editMessageText", params, nil)
	})
	var refusal *botapi.Error
	if errors.As(refused, &refusal) && strings.Contains(refusal.Description, "message is not modified") {
		return topic, nil, nil
	}
	return topic, refused, nil
}

// lose — Telegram ответил на правку или закреп двери места place, что её сообщения нет (doorGone): дверь удалили в
// беседе, возможно намеренно. Дверь — потерянная (store.MarkDoorLost): ни settle, ни Refresh её больше не трогают и
// новую не ставят, а вернёт её «Вернуть кнопку» Mini App (Restore, шаг 4б). В журнал — вид беседы и код, без описания отказа.
func (s *Service) lose(ctx context.Context, chat store.Chat, place store.Place, refusal error) error {
	s.log.Warn("дверь потеряна: её сообщения нет", "chat_type", chat.Type, "code", refusalCode(refusal))
	s.paused.reset(place.ID)
	return s.st.MarkDoorLost(ctx, place.ID, place.DoorMessageID)
}

// doorGone — Telegram ответил 400, что сообщения двери нет: «message to edit not found», «message to pin not found»
// или MESSAGE_ID_INVALID (описание — без учёта регистра, по подстроке). Прочие отказы — временные или про права.
func doorGone(err error) bool {
	var refusal *botapi.Error
	if !errors.As(err, &refusal) || refusal.Code != 400 {
		return false
	}
	description := strings.ToLower(refusal.Description)
	for _, gone := range []string{"message to edit not found", "message to pin not found", "message_id_invalid"} {
		if strings.Contains(description, gone) {
			return true
		}
	}
	return false
}

// iconless — вызов call с кнопками *markup. Telegram отверг иконку кнопки (эмодзи из набора Cord он принимает, только
// если у владельца бота Telegram Premium; набор без него не помеха, а кнопка — отказ) — повтор один раз без иконок:
// дверь без значка лучше, чем никакой. В журнал — вид беседы, код и «без иконки», без описания отказа. Повтор
// сам — та же проверка: отказ ему уходит вызывающему.
func (s *Service) iconless(chat store.Chat, markup *botapi.InlineKeyboardMarkup, call func() error) error {
	err := call()
	if err == nil || !iconRefused(err) || !dropIcons(markup) {
		return err
	}
	s.log.Warn("Telegram отверг иконку кнопки: без иконки", "chat_type", chat.Type, "code", refusalCode(err))
	return call()
}

// iconRefused — отказ 400 об иконке кнопки: в описании «emoji» или «icon» (icon_custom_emoji_id, CUSTOM_EMOJI_…),
// без учёта регистра. Точного текста Bot API не обещает.
func iconRefused(err error) bool {
	var refusal *botapi.Error
	if !errors.As(err, &refusal) || refusal.Code != 400 {
		return false
	}
	description := strings.ToLower(refusal.Description)
	return strings.Contains(description, "emoji") || strings.Contains(description, "icon")
}

// dropIcons снимает иконки с кнопок *markup — в новых срезах: разметку, из которой они скопированы, правка не
// трогает. false — иконок и не было, повторять нечего.
func dropIcons(markup *botapi.InlineKeyboardMarkup) bool {
	had := false
	rows := make([][]botapi.InlineKeyboardButton, len(markup.InlineKeyboard))
	for i, row := range markup.InlineKeyboard {
		rows[i] = slices.Clone(row)
		for j := range rows[i] {
			if rows[i][j].IconCustomEmojiID != "" {
				rows[i][j].IconCustomEmojiID = ""
				had = true
			}
		}
	}
	markup.InlineKeyboard = rows
	return had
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
