// Package gate — кому бот уже открыт. До запуска Cord в Telegram бот работает только у проверяющих
// (TELEGRAM_TESTERS): остаётся в беседах, куда его добавили они, и приветствует их в личке; остальным вежливо
// говорит «скоро». Запуск — TELEGRAM_PUBLIC: бот открыт всем.
package gate

import "github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"

// Allowed — открыт ли бот человеку с Telegram id userID: всем после запуска, до него — только проверяющим.
func Allowed(cfg config.Config, userID int64) bool {
	return cfg.Public || cfg.Testers[userID]
}
