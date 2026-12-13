package places

// «Вернуть кнопку» (шаг 4б, задача 5; spec §7.10): админ беседы из Mini App ставит месту новую дверь. Дверь удалили в
// беседе (потеряна — служба сама её не возвращает) или она стоит, но ушла далеко вверх и не закреплена: новая встаёт
// внизу беседы (или темы), закрепляется, если боту можно, а прежнее сообщение удаляется.
//
// В журнал — вид беседы и коды отказов Telegram: ни номеров, ни названий.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

var (
	// ErrDoorPaused — дверь места в паузе после отказа Telegram (pause.go): новая попытка — не раньше её конца
	// (PausedFor).
	ErrDoorPaused = errors.New("дверь места в паузе после отказа Telegram")
	// ErrPlaceGone — дверь не поставить: места нет в учёте, оно ушло, беседы нет в учёте, она не `active` или это
	// канал (дверь там говорила бы от имени канала).
	ErrPlaceGone = errors.New("места нет, оно ушло или в нём не бывает двери")
)

// pausedError — ErrDoorPaused с тем, сколько ещё ждать паузы.
type pausedError struct{ wait time.Duration }

func (e pausedError) Error() string { return ErrDoorPaused.Error() }
func (e pausedError) Unwrap() error { return ErrDoorPaused }

// PausedFor — сколько ещё ждать паузы двери, если err — ErrDoorPaused из Restore; иначе 0.
func PausedFor(err error) time.Duration {
	var paused pausedError
	if errors.As(err, &paused) {
		return paused.wait
	}
	return 0
}

// deleteMessage — параметры deleteMessage.
type deleteMessage struct {
	ChatID    int64 `json:"chat_id"`
	MessageID int64 `json:"message_id"`
}

// Restore ставит месту placeID новую дверь — «Вернуть кнопку». Под замком места (posting), тем же, что у двери темы и
// у settle: место и беседа перечитываются под ним, и одновременная постановка (опрос, второй админ) второй двери не
// даст. Дверь — как при добавлении бота (postDoor): на языке добавившего, о нынешней встрече места, в тему места;
// учёт снимает отметку «потеряна»; закреп — если боту можно, иначе в тексте подсказка. Новая дверь встала — прежнее
// сообщение двери удаляется (deleteMessage); отказ — не ошибка (сообщение старше 48 часов, его уже удалили): код в
// журнал.
//
// Дверь места в паузе после отказа Telegram — ErrDoorPaused (PausedFor — сколько ждать) без вызовов Telegram.
// Места нет, оно ушло, беседа не `active` или это канал — ErrPlaceGone. Telegram не принял новую дверь — его отказ
// (пауза двери уже стоит); сбой учёта — ошибка.
func (s *Service) Restore(ctx context.Context, placeID string) error {
	if err := s.doorPaused(placeID); err != nil {
		return err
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
	if !found || place.Gone {
		return ErrPlaceGone
	}
	chat, known, err := s.st.ChatByID(ctx, place.ChatID)
	if err != nil {
		return fmt.Errorf("дверь: %w", err)
	}
	if !known || chat.Status != store.ChatActive || chat.Type == "channel" {
		return ErrPlaceGone
	}
	// Пока ждали замка, постановка соседа могла сорваться.
	if err := s.doorPaused(placeID); err != nil {
		return err
	}
	language, err := s.language(ctx, chat.AddedBy)
	if err != nil {
		return err
	}
	old := place.DoorMessageID
	if err := s.postDoor(ctx, chat, place, language); err != nil {
		return err
	}
	if old != 0 {
		if err := s.call(ctx, "deleteMessage", deleteMessage{ChatID: chat.ID, MessageID: old}, nil); err != nil {
			s.log.Warn("прежняя дверь не удалена", "chat_type", chat.Type, "code", refusalCode(err))
		}
	}
	s.log.Info("дверь возвращена", "chat_type", chat.Type)
	return nil
}

// doorPaused — ErrDoorPaused (с тем, сколько ждать), если дверь места placeID в паузе; иначе nil.
func (s *Service) doorPaused(placeID string) error {
	if wait := s.paused.left(placeID, s.now()); wait > 0 {
		return pausedError{wait: wait}
	}
	return nil
}
