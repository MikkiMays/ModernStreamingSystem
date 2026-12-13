package places

// Невидимая `/cord`: команда объявлена эфемерной (`is_ephemeral`, profile), её видит только бот, и ответ — дверь места,
// откуда спросили, — тоже видит только спросивший. Так любой участник беседы достаёт кнопку «Открыть Cord», не засоряя
// беседу.

import (
	"context"
	"errors"
	"fmt"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// ephemeralParameters — ephemeral_message_parameters: кому показать сообщение.
type ephemeralParameters struct {
	ReceiverUserID int64 `json:"receiver_user_id"`
}

// replyParameters — reply_parameters ответа на эфемерную команду: её номер (у эфемерной message_id — 0).
type replyParameters struct {
	EphemeralMessageID int64 `json:"ephemeral_message_id"`
}

// ephemeralDoorMessage — параметры sendMessage двери только для одного человека. Reply — только у эфемерной команды:
// без её номера Telegram примет эфемерное сообщение лишь от бота-администратора.
type ephemeralDoorMessage struct {
	doorMessage
	Ephemeral ephemeralParameters `json:"ephemeral_message_parameters"`
	Reply     *replyParameters    `json:"reply_parameters,omitempty"`
}

// Cord отвечает на `/cord` в группе или супергруппе m дверью её места: темы (m.MessageThreadID, если сообщение в теме
// — IsTopicMessage), иначе всей беседы — General форума или беседа без тем, где message_thread_id бывает и у ветки
// ответов. Места нет — оно заводится (тема, созданная до бота). Текст — без подсказки о закрепе (ответ не
// закрепляется), имя темы — из учёта тем, язык — того, кто спросил.
//
// Ответ эфемерный — только спросившему (ephemeral): ответом на его эфемерную команду или, если бот администратор, и
// без её номера. Обычный ответ в ту же тему с той же кнопкой — его видят все — когда невидимый невозможен: команда
// без номера (старый клиент шлёт её видимой всем), а бот не администратор; спросил не человек (анонимный админ —
// from служебный бот; сообщение без from), и язык тогда — двери беседы (добавившего бота); Telegram эфемерный
// отверг. Ответ — не дверь места: в учёт не идёт и не закрепляется. Telegram отверг иконку кнопки — тот же ответ
// без неё (iconless).
//
// Беседа не в учёте или не `active` — без ответа и без ошибки: роутер зовёт Cord после Observe, и беседу, куда бота
// привёл тот, кто вправе, учёт уже завёл; прочие — чужие, и в них бот молчит.
func (s *Service) Cord(ctx context.Context, m *botapi.Message) error {
	switch m.Chat.Type {
	case "group", "supergroup":
	default:
		return nil
	}
	chat, known, err := s.st.ChatByID(ctx, m.Chat.ID)
	if err != nil {
		return err
	}
	if !known || chat.Status != store.ChatActive {
		return nil
	}
	var thread int64
	if m.IsTopicMessage {
		thread = m.MessageThreadID
	}
	place, _, err := s.st.EnsurePlace(ctx, chat.ID, thread)
	if err != nil {
		return err
	}
	human := m.From != nil && person(*m.From)
	language := ""
	if human {
		language = m.From.LanguageCode
	} else if language, err = s.language(ctx, chat.AddedBy); err != nil {
		return err
	}
	text, _, markup, err := s.door(ctx, place, language, true)
	if err != nil {
		return err
	}
	plain := doorMessage{ChatID: chat.ID, MessageThreadID: place.ThreadID, Text: text, ReplyMarkup: markup}
	// Положение бота — из учёта: устарело (повысили или разжаловали, а событие не дошло) — в худшем случае Telegram
	// отвергнет эфемерный, и ответ будет обычным, или обычный уйдёт там, где мог быть невидимый.
	if human && (m.EphemeralMessageID != 0 || chat.BotStatus == "administrator") {
		sent, err := s.ephemeral(ctx, chat, &plain, m)
		if sent || err != nil {
			return err
		}
	}
	err = s.iconless(chat, &plain.ReplyMarkup, func() error { return s.call(ctx, "sendMessage", plain, nil) })
	if err != nil {
		return fmt.Errorf("ответ на /cord: %w", err)
	}
	return nil
}

// ephemeral шлёт дверь *plain эфемерно — только человеку m.From, ответом на его эфемерную команду, если у неё есть
// номер. Telegram отверг иконку кнопки — ещё раз без неё, и *plain остаётся без иконки: обычный ответ после отказа
// её уже не несёт. true — Telegram принял. Отказ Telegram — false без ошибки: вызывающий ответит обычным сообщением,
// в журнал — код. Какими кодами Telegram отвергает эфемерный (бот не админ, истекли 15 с), Bot API не обещает (400 —
// предположение, проверяется живьём в задаче 7), поэтому обычный ответ — на любой отказ, кроме 429 (retry_after): в
// тот же предел упрётся и обычный. Обрыв связи или срок вызова — тоже ошибка: эфемерный мог и дойти.
func (s *Service) ephemeral(ctx context.Context, chat store.Chat, plain *doorMessage, m *botapi.Message) (bool,
	error) {
	params := ephemeralDoorMessage{Ephemeral: ephemeralParameters{ReceiverUserID: m.From.ID}}
	if m.EphemeralMessageID != 0 {
		params.Reply = &replyParameters{EphemeralMessageID: m.EphemeralMessageID}
	}
	err := s.iconless(chat, &plain.ReplyMarkup, func() error {
		params.doorMessage = *plain
		return s.call(ctx, "sendMessage", params, nil)
	})
	var refusal *botapi.Error
	switch {
	case err == nil:
		return true, nil
	case !errors.As(err, &refusal) || refusal.RetryAfter > 0:
		return false, fmt.Errorf("ответ на /cord: %w", err)
	}
	s.log.Warn("эфемерный ответ на /cord отвергнут — обычный", "chat_type", chat.Type, "code", refusalCode(err))
	return false, nil
}
