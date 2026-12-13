package places

// Выбор беседы для привязки (шаг 4б, задача 5): камера телефона прочла QR кода, Mini App открылся из лички — беседы у
// него нет. Человек выбирает её кнопкой request_chat: служба готовит кнопку (savePreparedKeyboardButton), Mini App
// показывает её (requestChat), Telegram присылает выбор в личку (chat_shared — роутер пишет его в учёт).

import (
	"context"
	"errors"
	"fmt"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
)

// Текст кнопки выбора беседы: Bot API требует его у KeyboardButton.
const (
	chooseRU = "Выбрать беседу"
	chooseEN = "Choose a chat"
)

// chatRights — права и бота, и человека в выбираемой беседе: те же, что просит ссылка «Добавить Cord в беседу» —
// закреп двери, темы и управление беседой (участники). Прочие права — нет.
var chatRights = botapi.ChatAdministratorRights{CanManageChat: true, CanPinMessages: true, CanManageTopics: true}

// preparedButton — параметры savePreparedKeyboardButton.
type preparedButton struct {
	UserID int64                 `json:"user_id"`
	Button botapi.KeyboardButton `json:"button"`
}

// ChatButton готовит человеку userID кнопку выбора беседы с номером запроса requestID: беседа — группа или
// супергруппа (не канал), где у человека и у бота права chatRights; название беседы просится (служба его не читает —
// его показывает Telegram). Текст кнопки — на языке человека language (соседние русскому — русский, прочие и пустой —
// английский). Ответ — номер подготовленной кнопки для Mini App; отказ Telegram или ответ без номера — ошибка.
func (s *Service) ChatButton(ctx context.Context, userID int64, requestID int32, language string) (string, error) {
	text := chooseEN
	if lang.Russian(language, false) {
		text = chooseRU
	}
	rights := chatRights
	params := preparedButton{UserID: userID, Button: botapi.KeyboardButton{Text: text,
		RequestChat: &botapi.KeyboardButtonRequestChat{RequestID: requestID, UserAdministratorRights: &rights,
			BotAdministratorRights: &rights, RequestTitle: true}}}
	var prepared botapi.PreparedKeyboardButton
	if err := s.call(ctx, "savePreparedKeyboardButton", params, &prepared); err != nil {
		return "", fmt.Errorf("кнопка выбора беседы: %w", err)
	}
	if prepared.ID == "" {
		return "", errors.New("кнопка выбора беседы: Telegram не дал номера")
	}
	return prepared.ID, nil
}
