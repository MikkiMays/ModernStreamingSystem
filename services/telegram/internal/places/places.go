// Package places — места Cord в Telegram: беседы и темы форума, где живёт бот, и их двери. Место — беседа целиком
// или тема (store.Place); дверь — сообщение бота в месте с кнопкой «Открыть Cord», что открывает Mini App на этом
// месте (`startapp=<номер места>`), закреплённое, если боту можно закреплять.
//
// Ошибки службы уходят опросом в журнал: в них — методы Bot API, отказы Telegram и сбои базы, без текста сообщений,
// имён, названий бесед и тем. Сама служба пишет в журнал только вид беседы и коды отказов.
package places

import (
	"context"
	"log/slog"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// callWait — срок одного вызова Bot API. Опрос даёт обработчику 10 с (poller.handleWait): дверь и её закреп
// укладываются вдвоём, и зависшая отправка не съедает время закрепа и записи двери в базу.
const callWait = 4 * time.Second

// Service — учёт мест и их двери. Безопасна для одновременных вызовов: после New не меняется.
type Service struct {
	api *botapi.Client
	st  *store.Store
	bot string
	log *slog.Logger
	// wait — срок одного вызова Bot API (callWait).
	wait time.Duration
}

// New — служба мест: вызовы Bot API через api, учёт — в st. botUsername — имя бота из getMe: на нём ссылки дверей.
// log nil — журнал по умолчанию.
func New(api *botapi.Client, st *store.Store, botUsername string, log *slog.Logger) *Service {
	if log == nil {
		log = slog.Default()
	}
	return &Service{api: api, st: st, bot: botUsername, log: log, wait: callWait}
}

// BotUsername — имя бота (`username` из getMe), на котором служба строит ссылки: роутеру — для ссылки «Добавить Cord
// в беседу», чтобы имя бота было в службе одно.
func (s *Service) BotUsername() string { return s.bot }

// call — вызов Bot API с ответом в out (nil — не нужен), не дольше s.wait.
func (s *Service) call(ctx context.Context, method string, params, out any) error {
	call, cancel := context.WithTimeout(ctx, s.wait)
	defer cancel()
	return s.api.Call(call, method, params, out)
}
