// Package router — что бот делает с обновлением Telegram (обработчик опроса, poller.Handler):
//
//   - бота добавили в беседу или канал (`my_chat_member`: был вне беседы, стал в ней — joined): добавил
//     проверяющий — бот остаётся, беседа и её дверь — службе мест (places.Joined); прочий — бот прощается «скоро»
//     (в канале — без сообщения) и выходит, а служба мест беседы не видит;
//   - бот вышел или его удалили — places.Left; прочие смены его положения в беседе (повысили, разжаловали,
//     ограничили) — places.Rights: ушедшую беседу (бота удалили, а выход из беседы непроверяющего сорвался) оживит,
//     только если положение бота сменил тот, кто вправе его привести (gate.Allowed);
//   - сообщение в группе или супергруппе — учёт беседы (places.Observe); беседа, которой нет в учёте, учитывается
//     только по сообщению того, кто вправе привести бота (gate.Allowed). Затем `/cord` (или `/cord@<имя бота>`) —
//     дверь места тому, кто спросил (places.Cord);
//   - `/start` и `/cord` в личке: проверяющему — приветствие с кнопкой Mini App и, второй строкой, ссылкой «Добавить
//     Cord в беседу» (startgroup), прочим — «скоро», без кнопок. `/start` в беседе (`/start@<бот> cord` шлёт ссылка
//     startgroup, когда бота добавили) — без ответа: дверь беседы ставит служба мест;
//   - нажатие кнопки поддержки (`support:…`) — обработчику поддержки, прочие нажатия — ответ без текста;
//   - всё остальное — молча.
//
// Без службы мест (nil) события бесед — молча, а приветствие — без ссылки «Добавить Cord в беседу» (имя бота знает
// служба мест), как на шаге 1.
//
// Текст ошибки уходит опросом в журнал: в ошибках роутера — только методы Bot API и отказы Telegram, без текста
// сообщений, имён, названий бесед и id людей. В журнал сам роутер пишет только вид беседы.
package router

import (
	"context"
	"errors"
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/gate"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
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
	places  *places.Service
	log     *slog.Logger
	// wait — срок одного вызова Bot API (callWait); тесты укорачивают его, чтобы не ждать.
	wait time.Duration
}

// New — роутер бота: вызовы Bot API через api, проверяющие и адрес Mini App — из cfg. support — обработчик кнопок
// поддержки; nil — их нажатия получают ответ без текста, как прочие. ps — служба мест: учёт бесед и двери; nil —
// события бесед молча, как на шаге 1. log nil — журнал по умолчанию.
func New(api *botapi.Client, cfg config.Config, support CallbackHandler, ps *places.Service,
	log *slog.Logger) *Router {
	if log == nil {
		log = slog.Default()
	}
	return &Router{api: api, cfg: cfg, support: support, places: ps, log: log, wait: callWait}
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

// membership — положение бота в беседе или канале сменилось. Бота добавили (joined) — остаться или проститься и
// выйти; удалили или вышел сам — places.Left; прочее (повысили, разжаловали, ограничили) — places.Rights. Личка
// (человек заблокировал бота) — молча.
func (r *Router) membership(ctx context.Context, m *botapi.ChatMemberUpdated) error {
	switch m.Chat.Type {
	case "group", "supergroup", "channel":
	default:
		return nil
	}
	switch {
	case joined(m):
		return r.joined(ctx, m)
	case r.places == nil:
		return nil
	case !m.NewChatMember.InChat():
		return r.places.Left(ctx, m.Chat.ID)
	default:
		return r.places.Rights(ctx, m, gate.Allowed(r.cfg, m.From.ID))
	}
}

// joined — бота добавили в беседу или канал: добавил проверяющий — бот остаётся, беседа и дверь — службе мест;
// прочий — бот прощается и выходит, и служба мест беседы не видит (его выход придёт следом — Left беседы, которой
// нет в учёте, ничего не делает).
func (r *Router) joined(ctx context.Context, m *botapi.ChatMemberUpdated) error {
	if gate.Allowed(r.cfg, m.From.ID) {
		r.log.Info("бота добавил проверяющий: бот остаётся", "chat_type", m.Chat.Type)
		if r.places == nil {
			return nil
		}
		return r.places.Joined(ctx, m)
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

// joined — бота добавили: был вне беседы, стал в ней (botapi.ChatMember.InChat). Не только `left`/`kicked` →
// `member`: бота, которого раньше ограничили, снова добавляют из `restricted` вне беседы (ограничение в супергруппе
// переживает выход) — в `member` или в `restricted` в беседе.
func joined(m *botapi.ChatMemberUpdated) bool {
	return !m.OldChatMember.InChat() && m.NewChatMember.InChat()
}

// message — сообщение в группе или супергруппе — учёт беседы (places.Observe), затем `/cord` (places.Cord); `/start`
// и `/cord` в личке; прочие — молча. Каналы шлют channel_post, а не message, и опрос его не просит. Вправе ли автор
// привести бота — та же проверка, что при входе бота: по сообщению другого служба мест не учтёт беседу, которой нет в
// учёте (оно может прийти раньше my_chat_member, где бот прощается и выходит).
func (r *Router) message(ctx context.Context, m *botapi.Message) error {
	if m.Chat.Type == "group" || m.Chat.Type == "supergroup" {
		if r.places == nil {
			return nil
		}
		observed := r.places.Observe(ctx, m, m.From != nil && gate.Allowed(r.cfg, m.From.ID))
		if !r.isCord(m.Text) {
			return observed
		}
		// Сбой учёта ответу не помеха: человек ждёт кнопку, а беседа, что не учлась, ответа и так не получит (Cord).
		return errors.Join(observed, r.places.Cord(ctx, m))
	}
	if m.Chat.Type != "private" || m.From == nil {
		return nil
	}
	// В личке `/cord` — как `/start`: человек открыл меню команд в чате с ботом.
	if name, _ := command(m.Text); name != "/start" && name != "/cord" {
		return nil
	}
	texts := textsFor(m.From.LanguageCode)
	if !gate.Allowed(r.cfg, m.From.ID) {
		return r.call(ctx, "sendMessage", sendMessage{ChatID: m.Chat.ID, Text: texts.soon})
	}
	open := botapi.InlineKeyboardButton{Text: texts.open, WebApp: &botapi.WebAppInfo{URL: r.cfg.MiniAppURL}}
	rows := [][]botapi.InlineKeyboardButton{{open}}
	if r.places != nil && r.places.BotUsername() != "" {
		rows = append(rows, []botapi.InlineKeyboardButton{{Text: texts.addToGroup,
			URL: addToGroupURL(r.places.BotUsername())}})
	}
	return r.call(ctx, "sendMessage", sendMessage{
		ChatID:      m.Chat.ID,
		Text:        texts.welcome,
		ReplyMarkup: &botapi.InlineKeyboardMarkup{InlineKeyboard: rows},
	})
}

// addToGroupURL — ссылка «Добавить Cord в беседу» бота botUsername: Telegram предлагает выбрать беседу, добавляет бота
// администратором с правами закрепа (дверь закрепится сразу), тем (новая тема со встречей — из хаба) и управления
// беседой, затем шлёт в беседу `/start@<бот> cord` — на неё бот не отвечает: беседу и дверь заводит учёт
// (places.Joined). Права в `admin` — через `+`, как в описании ссылок Telegram, а не пробел URL-кодировки.
func addToGroupURL(botUsername string) string {
	return "https://t.me/" + url.PathEscape(botUsername) +
		"?startgroup=cord&admin=pin_messages+manage_topics+manage_chat"
}

// command — команда в начале текста и имя бота за `@` (пусто — без имени): `/start@cord_online_bot k-abc123` —
// `/start` и `cord_online_bot`. Параметр (`/start <код>` по ссылке `t.me/…?start=`) — через пробел, его не берём.
func command(text string) (name, bot string) {
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return "", ""
	}
	name, bot, _ = strings.Cut(fields[0], "@")
	return name, bot
}

// isCord — текст беседы — команда `/cord` этому боту: без имени или с его именем (регистр Telegram не различает).
// `/cord@другой_бот` — команда другому боту в той же беседе.
func (r *Router) isCord(text string) bool {
	name, bot := command(text)
	return name == "/cord" && (bot == "" || strings.EqualFold(bot, r.places.BotUsername()))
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
	farewell   string // прощание в беседе, куда бота добавил не проверяющий
	welcome    string // приветствие проверяющему в личке
	open       string // кнопка Mini App под приветствием
	addToGroup string // кнопка-ссылка startgroup второй строкой под приветствием
	soon       string // ответ на /start тем, кому бот ещё не открыт
}

var (
	russian = texts{
		farewell: "Cord в Telegram скоро. Пока бот работает только у проверяющих — загляните чуть позже.",
		welcome: "Cord — встречи, игры и кино прямо в Telegram. Добавьте бота в беседу, и у неё появится " +
			"своя встреча.",
		open:       "Открыть Cord",
		addToGroup: "Добавить Cord в беседу",
		soon:       "Cord в Telegram скоро — загляните чуть позже.",
	}
	english = texts{
		farewell: "Cord in Telegram is coming soon. For now the bot works only for testers — check back a bit later.",
		welcome: "Cord — meetings, games and movies right in Telegram. Add the bot to a group and it gets its own " +
			"meeting.",
		open:       "Open Cord",
		addToGroup: "Add Cord to a group",
		soon:       "Cord in Telegram is coming soon — check back a bit later.",
	}
)

// textsFor — тексты на языке Telegram человека (language_code): русский для `ru`, `uk`, `be`, `kk` (lang.Russian),
// прочим английский. Без языка (Telegram шлёт его не всегда) — английский.
func textsFor(languageCode string) texts {
	if lang.Russian(languageCode, false) {
		return russian
	}
	return english
}
