package places

// «Пригласить друзей»: участник встречи беседы зовёт остальных, и Cord публикует в беседе (или в теме) карточку — свою
// у каждой интеграции — с кнопкой входа. Приглашение места одно: новое снимает прежнее, чтобы лента беседы не
// заполнялась ими. В журнал — вид беседы, вид приглашения и коды отказов: ни имён, ни названий.

import (
	"context"
	"errors"
	"fmt"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/emoji"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Invitation — приглашение: вид (cards.Kinds), кто зовёт и сколько людей во встрече сейчас.
type Invitation struct {
	Kind   string
	From   string
	People int
}

// inviteText — приглашение одного вида: %s — кто зовёт; кнопка.
type inviteText struct{ call, button string }

var (
	russianInvites = map[string]inviteText{
		"talk":   {"%s зовёт поговорить", "Присоединиться"},
		"cinema": {"%s зовёт смотреть кино вместе", "Смотреть вместе"},
		"music":  {"%s включает музыку — слушаем вместе", "Слушать вместе"},
		"chess":  {"%s ищет соперника за доской", "Сыграть в шахматы"},
		"durak":  {"%s раздаёт «Дурака»", "Сесть за стол"},
		"poker":  {"%s собирает стол в покер", "Сесть за стол"},
		"gartic": {"%s зовёт рисовать и угадывать", "Рисовать вместе"},
		"board":  {"%s рисует на доске — присоединяйтесь", "Открыть доску"},
	}
	englishInvites = map[string]inviteText{
		"talk":   {"%s invites you to talk", "Join"},
		"cinema": {"%s invites you to watch together", "Watch together"},
		"music":  {"%s is playing music — listen together", "Listen together"},
		"chess":  {"%s is looking for a chess opponent", "Play chess"},
		"durak":  {"%s is dealing Durak", "Take a seat"},
		"poker":  {"%s is hosting a poker table", "Take a seat"},
		"gartic": {"%s invites you to draw and guess", "Draw together"},
		"board":  {"%s is sketching on the board — join in", "Open the board"},
	}
)

// inviteTextFor — подпись и кнопка приглашения inv на языке беседы language. Имя — обезвреженное (doorTitle): его
// ввёл человек, а говорит бот. Кроме зовущего во встрече никого — о числе людей ни слова.
func inviteTextFor(language string, inv Invitation) (caption, button string) {
	texts, count := englishInvites, "In the meeting now: %d"
	if lang.Russian(language, true) {
		texts, count = russianInvites, "Во встрече сейчас: %d"
	}
	text := texts[inv.Kind]
	caption = fmt.Sprintf(text.call, doorTitle(inv.From))
	if inv.People > 1 {
		caption += "\n" + fmt.Sprintf(count, inv.People)
	}
	return caption, text.button
}

// Cards — публиковать приглашения карточками через c; nil — приглашений нет. Зовётся до API, как Show.
func (s *Service) Cards(c *cards.Sender) { s.cards = c }

// inviteState — прошлое приглашение места в bot_state.
type inviteState struct {
	ChatID    int64 `json:"chat_id"`
	MessageID int64 `json:"message_id"`
}

// Invite публикует приглашение inv в месте placeID: карточка его вида на языке беседы (добавившего бота) и кнопка,
// открывающая место во весь экран, затем снимает прошлое. Под замком места — тем же, что у двери: два приглашения
// разом не оставят в беседе оба. Боту в беседе нельзя слать фото (отказ 400) — то же приглашение уходит текстом.
//
// Места нет, оно ушло, беседа не `active` или это канал — ErrPlaceGone; прочее — отказ Telegram или сбой учёта.
func (s *Service) Invite(ctx context.Context, placeID string, inv Invitation) error {
	if s.cards == nil {
		return errors.New("приглашение: карточек нет")
	}
	unlock, err := s.posting.lock(ctx, placeID)
	if err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}
	defer unlock()
	place, found, err := s.st.PlaceByID(ctx, placeID)
	if err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}
	if !found || place.Gone {
		return ErrPlaceGone
	}
	chat, known, err := s.st.ChatByID(ctx, place.ChatID)
	if err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}
	if !known || chat.Status != store.ChatActive || chat.Type == "channel" {
		return ErrPlaceGone
	}
	language, err := s.language(ctx, chat.AddedBy)
	if err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}
	card, err := cards.For(inv.Kind, language, true)
	if err != nil {
		return err
	}
	icons, err := emoji.IDs(ctx, s.st)
	if err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}
	key := "invite:" + place.ID
	var old inviteState
	if _, err := s.st.State(ctx, key, &old); err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}

	caption, label := inviteTextFor(language, inv)
	markup := botapi.InlineKeyboardMarkup{InlineKeyboard: [][]botapi.InlineKeyboardButton{{{Text: label,
		URL: StartURL(s.bot.Username, place.ID), Style: "success", IconCustomEmojiID: icons[cordEmoji]}}}}
	var sent botapi.Message
	err = s.iconless(chat, &markup, func() (err error) {
		sent, err = s.cards.Send(ctx, card, cards.Photo{ChatID: chat.ID, ThreadID: place.ThreadID, Caption: caption,
			Markup: markup})
		return err
	})
	var refusal *botapi.Error
	if errors.As(err, &refusal) && refusal.Code == 400 {
		s.log.Warn("карточка приглашения не принята: текстом", "chat_type", chat.Type, "code", refusalCode(err))
		err = s.call(ctx, "sendMessage", doorMessage{ChatID: chat.ID, MessageThreadID: place.ThreadID, Text: caption,
			ReplyMarkup: markup}, &sent)
	}
	if err != nil {
		return fmt.Errorf("приглашение: %w", err)
	}
	s.log.Info("приглашение опубликовано", "chat_type", chat.Type, "kind", inv.Kind)
	if err := s.st.SetState(ctx, key, inviteState{ChatID: chat.ID, MessageID: sent.MessageID}); err != nil {
		// Приглашение уже в беседе: человеку это не отказ, а прошлое останется висеть рядом.
		s.log.Warn("приглашение не записано в учёт", "error", err.Error())
	}
	if old.MessageID != 0 {
		err := s.call(ctx, "deleteMessage", deleteMessage{ChatID: old.ChatID, MessageID: old.MessageID}, nil)
		if err != nil {
			s.log.Warn("прошлое приглашение не снято", "chat_type", chat.Type, "code", refusalCode(err))
		}
	}
	return nil
}
