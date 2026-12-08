// Package router — что бот делает с обновлением Telegram (обработчик опроса, poller.Handler). На шаге 1:
//
//   - бота добавили в беседу или канал (`my_chat_member`: был вне беседы, стал в ней — joined): добавил
//     проверяющий — бот остаётся молча (беседу заведёт шаг 2); прочий — бот прощается «скоро» (в канале — без
//     сообщения) и выходит;
//   - `/start` в личке: проверяющему — приветствие с кнопкой Mini App, прочим — «скоро», без кнопок;
//   - нажатие кнопки поддержки (`support:…`) — обработчику поддержки, прочие нажатия — ответ без текста;
//   - всё остальное — молча.
//
// Текст ошибки уходит опросом в журнал: в ошибках роутера — только методы Bot API и отказы Telegram, без текста
// сообщений, имён, названий бесед и id людей. В журнал сам роутер пишет только вид беседы.
package router

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/gate"
)

// callWait — срок одного вызова Bot API. Опрос даёт обработчику 10 с (poller.handleWait): прощание и выход
// укладываются вдвоём, и зависшее прощание не съедает время выхода.
const callWait = 4 * time.Second

// supportPrefix — начало callback_data кнопок обращений поддержки (`support:<id>:open|done`).
const supportPrefix = "support:"

// CallbackHandler — обработчик нажатий кнопок поддержки (`support:…`); отвечает на нажатие сам.
type CallbackHandler func(ctx context.Context, q *botapi.CallbackQuery) error

// Router — обработчик обновлений бота. Безопасен для одновременных вызовов: после New не меняется.
type Router struct {
	api     *botapi.Client
	cfg     config.Config
	support CallbackHandler
	log     *slog.Logger
	// wait — срок одного вызова Bot API (callWait); тесты укорачивают его, чтобы не ждать.
	wait time.Duration
}

// New — роутер бота: вызовы Bot API через api, проверяющие и адрес Mini App — из cfg. support — обработчик кнопок
// поддержки; nil — их нажатия получают ответ без текста, как прочие. log nil — журнал по умолчанию.
func New(api *botapi.Client, cfg config.Config, support CallbackHandler, log *slog.Logger) *Router {
	if log == nil {
		log = slog.Default()
	}
	return &Router{api: api, cfg: cfg, support: support, log: log, wait: callWait}
}

// Handle обрабатывает одно обновление — poller.Handler.
func (r *Router) Handle(ctx context.Context, u botapi.Update) error {
	switch {
	case u.MyChatMember != nil:
		return r.membership(ctx, u.MyChatMember)
	case u.Message != nil:
		return r.message(ctx, u.Message)
	case u.CallbackQuery != nil:
		return r.button(ctx, u.CallbackQuery)
	}
	return nil
}

// membership — бота добавили в беседу или канал: остаться или проститься и выйти. Прочие смены положения бота
// (удалили, повысили, ограничили; личка — человек заблокировал бота) — молча.
func (r *Router) membership(ctx context.Context, m *botapi.ChatMemberUpdated) error {
	if !joined(m) {
		return nil
	}
	if gate.Allowed(r.cfg, m.From.ID) {
		r.log.Info("бота добавил проверяющий: бот остаётся", "chat_type", m.Chat.Type)
		return nil
	}
	// Прощание — не условие выхода: в беседе, где боту нельзя писать, или когда Telegram не ответил, бот всё равно
	// выходит. В канале бот не пишет: там он говорил бы от имени канала со всеми подписчиками.
	var farewell error
	if m.Chat.Type != "channel" {
		text := textsFor(m.From.LanguageCode).farewell
		farewell = r.call(ctx, "sendMessage", sendMessage{ChatID: m.Chat.ID, Text: text})
	}
	left := r.call(ctx, "leaveChat", chatParams{ChatID: m.Chat.ID})
	if left == nil {
		r.log.Info("бота добавил не проверяющий: бот вышел", "chat_type", m.Chat.Type)
	}
	return errors.Join(farewell, left)
}

// joined — бота добавили в беседу или канал: был вне её, стал в ней. Не только `left`/`kicked` → `member`: бота,
// которого раньше ограничили, снова добавляют из `restricted` вне беседы (ограничение в супергруппе переживает
// выход) — в `member` или в `restricted` в беседе.
func joined(m *botapi.ChatMemberUpdated) bool {
	switch m.Chat.Type {
	case "group", "supergroup", "channel":
	default:
		return false
	}
	return !inChat(m.OldChatMember) && inChat(m.NewChatMember)
}

// inChat — участник сейчас в беседе: создатель, админ, участник или ограниченный, но не вышедший (is_member).
func inChat(member botapi.ChatMember) bool {
	switch member.Status {
	case "creator", "administrator", "member":
		return true
	case "restricted":
		return member.IsMember
	}
	return false
}

// message — `/start` в личке; прочие сообщения, в личке и в беседах, — молча.
func (r *Router) message(ctx context.Context, m *botapi.Message) error {
	if m.Chat.Type != "private" || m.From == nil || !isStart(m.Text) {
		return nil
	}
	texts := textsFor(m.From.LanguageCode)
	if !gate.Allowed(r.cfg, m.From.ID) {
		return r.call(ctx, "sendMessage", sendMessage{ChatID: m.Chat.ID, Text: texts.soon})
	}
	open := botapi.InlineKeyboardButton{Text: texts.open, WebApp: &botapi.WebAppInfo{URL: r.cfg.MiniAppURL}}
	return r.call(ctx, "sendMessage", sendMessage{
		ChatID:      m.Chat.ID,
		Text:        texts.welcome,
		ReplyMarkup: &botapi.InlineKeyboardMarkup{InlineKeyboard: [][]botapi.InlineKeyboardButton{{open}}},
	})
}

// isStart — текст — команда `/start`: с параметром (`/start <код>` по ссылке `t.me/…?start=`) или с именем бота
// (`/start@cord_online_bot`).
func isStart(text string) bool {
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return false
	}
	command, _, _ := strings.Cut(fields[0], "@")
	return command == "/start"
}

// button — нажатие кнопки: поддержки — её обработчику, прочие — ответ без текста, чтобы у человека не крутились
// «часики» на кнопке.
func (r *Router) button(ctx context.Context, q *botapi.CallbackQuery) error {
	if r.support != nil && strings.HasPrefix(q.Data, supportPrefix) {
		return r.support(ctx, q)
	}
	return r.call(ctx, "answerCallbackQuery", answerCallbackQuery{CallbackQueryID: q.ID})
}

// call — вызов Bot API без результата, не дольше r.wait.
func (r *Router) call(ctx context.Context, method string, params any) error {
	call, cancel := context.WithTimeout(ctx, r.wait)
	defer cancel()
	return r.api.Call(call, method, params, nil)
}

// sendMessage — параметры sendMessage; без кнопок reply_markup не уходит вовсе.
type sendMessage struct {
	ChatID      int64                        `json:"chat_id"`
	Text        string                       `json:"text"`
	ReplyMarkup *botapi.InlineKeyboardMarkup `json:"reply_markup,omitempty"`
}

// chatParams — параметры методов, которым нужна только беседа (leaveChat).
type chatParams struct {
	ChatID int64 `json:"chat_id"`
}

// answerCallbackQuery — ответ на нажатие без текста: Telegram просто гасит «часики».
type answerCallbackQuery struct {
	CallbackQueryID string `json:"callback_query_id"`
}

// texts — тексты бота на одном языке.
type texts struct {
	farewell string // прощание в беседе, куда бота добавил не проверяющий
	welcome  string // приветствие проверяющему в личке
	open     string // кнопка Mini App под приветствием
	soon     string // ответ на /start тем, кому бот ещё не открыт
}

var (
	russian = texts{
		farewell: "Cord в Telegram скоро. Пока бот работает только у проверяющих — загляните чуть позже.",
		welcome: "Cord — встречи, игры и кино прямо в Telegram. Добавьте бота в беседу, и у неё появится " +
			"своя встреча.",
		open: "Открыть Cord",
		soon: "Cord в Telegram скоро — загляните чуть позже.",
	}
	english = texts{
		farewell: "Cord in Telegram is coming soon. For now the bot works only for testers — check back a bit later.",
		welcome: "Cord — meetings, games and movies right in Telegram. Add the bot to a group and it gets its own " +
			"meeting.",
		open: "Open Cord",
		soon: "Cord in Telegram is coming soon — check back a bit later.",
	}
)

// textsFor — тексты на языке Telegram человека (language_code, IETF: `ru`, `en-US`): русский для `ru`, `uk`, `be`,
// `kk` — по основному подтегу, — прочим английский. Без языка (Telegram шлёт его не всегда) — английский.
func textsFor(languageCode string) texts {
	primary, _, _ := strings.Cut(strings.ToLower(languageCode), "-")
	switch primary {
	case "ru", "uk", "be", "kk":
		return russian
	}
	return english
}
