// Package lang — на каком языке бот пишет человеку: по-русски или по-английски, по language_code Telegram. Одно
// правило на всех: роутер (приветствие, «скоро», прощание) и двери мест выбирают язык одинаково.
package lang

import "strings"

// Russian — писать ли по-русски человеку с языком Telegram code (language_code, IETF: `ru`, `en-US`): да для `ru`,
// `uk`, `be`, `kk` по основному подтегу, нет — для прочих. Языка нет (code пуст: Telegram шлёт его не всегда, а у
// беседы, учтённой без добавившего, его не знает никто) — unknown: что тогда, решает вызывающий.
func Russian(code string, unknown bool) bool {
	if code == "" {
		return unknown
	}
	primary, _, _ := strings.Cut(strings.ToLower(code), "-")
	switch primary {
	case "ru", "uk", "be", "kk":
		return true
	}
	return false
}
