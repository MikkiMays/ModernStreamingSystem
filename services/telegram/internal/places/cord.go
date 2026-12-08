package places

// Невидимая `/cord`: команда объявлена эфемерной (`is_ephemeral`, profile), её видит только бот, и ответ — дверь места,
// откуда спросили, — тоже видит только спросивший. Так любой участник беседы достаёт кнопку «Открыть Cord», не засоряя
// беседу.

import (
	"context"
	"errors"
	"fmt"
	"net/http"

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
// Ответ эфемерный — только спросившему, ответом на его эфемерную команду, если у неё есть номер. Telegram отверг его
// (400: команда не эфемерная — старый клиент, — а бот не администратор; истекли 15 с на ответ) или спросил не человек
// (анонимный админ — from служебный бот; сообщения без from) — обычный ответ в ту же тему с той же кнопкой, его
// видят все; язык тогда — двери беседы (добавившего бота). Ответ — не дверь места: в учёт не идёт и не закрепляется.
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
	text, markup, err := s.door(ctx, place, language, true)
	if err != nil {
		return err
	}
	plain := doorMessage{ChatID: chat.ID, MessageThreadID: place.ThreadID, Text: text, ReplyMarkup: markup}
	if human {
		ephemeral := ephemeralDoorMessage{doorMessage: plain,
			Ephemeral: ephemeralParameters{ReceiverUserID: m.From.ID}}
		if m.EphemeralMessageID != 0 {
			ephemeral.Reply = &replyParameters{EphemeralMessageID: m.EphemeralMessageID}
		}
		err := s.call(ctx, "sendMessage", ephemeral, nil)
		if err == nil {
			return nil
		}
		// Прочие отказы (бота выгнали, 429) и обрыв связи обычный ответ не спасёт, а обрыв мог и донести эфемерный.
		var refusal *botapi.Error
		if !errors.As(err, &refusal) || refusal.Code != http.StatusBadRequest {
			return fmt.Errorf("ответ на /cord: %w", err)
		}
		s.log.Warn("эфемерный ответ на /cord отвергнут — обычный", "chat_type", chat.Type, "code", refusalCode(err))
	}
	if err := s.call(ctx, "sendMessage", plain, nil); err != nil {
		return fmt.Errorf("ответ на /cord: %w", err)
	}
	return nil
}
