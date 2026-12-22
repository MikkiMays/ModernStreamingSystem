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
//   - шаг 4б: `/start@<бот> <код привязки>` в беседе от человека (ссылка startgroup кода из Cord) — привязка встречи
//     к месту беседы (Binder.Redeem, способ `startgroup`); любой исход — без сообщения в беседу, отказ — в журнал
//     кодом. Команду с кодом видят участники беседы: код из любой `/start … <код>`, которая встречу не привязала
//     (отказ, анонимный админ, лишние слова, сбой учёта, команда другому боту), сразу гаснет (Binder.Burn; учёт не
//     ответил — один повтор позже, в фоне). В личке выбор беседы кнопкой request_chat (chat_shared) — в учёт выбора
//     (Binder.Chosen), без ответа;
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
	"math"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/api"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/gate"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// callWait — срок одного вызова Bot API. Опрос даёт обработчику 10 с (poller.handleWait): прощание и выход
// укладываются вдвоём, и зависшее прощание не съедает время выхода.
const callWait = 4 * time.Second

// supportPrefix — начало callback_data кнопок обращений поддержки (`support:<id>:open|done`).
const supportPrefix = "support:"

// redeemWait — срок привязки по `/start@бот <код>` (Ruling 27): свой, без отмены по сроку обработчика опроса (10 с), —
// членство мимо кэша, учёт, флаги ядра и дверь. Обработчик такого сообщения в худшем случае идёт дольше 10 с опроса:
// учёт беседы (places.Observe — под сроком обработчика), затем привязка — до redeemWait, затем гашение кода — до
// burnWait; ни привязку, ни гашение срок обработчика не обрывает (обе идут в своём контексте), а опрос всё это время
// ждёт — следующее обновление задерживается. Цена принята: команда с кодом — редкость, и предел попыток стоит до
// Telegram.
const redeemWait = 8 * time.Second

// burnWait — срок гашения кода из команды в беседе: свой, без отмены по сроку обработчика и привязки (истёкший срок
// привязки мог и быть причиной отказа), — одна запись в учёт.
const burnWait = 2 * time.Second

// burnRetryAfter — через сколько повторить гашение кода, которое сорвалось (учёт не ответил): один раз и в фоне —
// обработчик не ждёт. Код из команды видят участники беседы, и без повтора он жил бы до своего срока (10 минут).
// Повтор тоже сорвался — код погаснет сам по сроку.
const burnRetryAfter = 15 * time.Second

// burnRetryMax — столько отложенных гашений ждут повтора разом; сверх того повтор не откладывается (в журнал): память
// службы не копит коды, пока учёт лежит.
const burnRetryMax = 16

// Binder — привязка встречи кодом и выбор беседы (api.API): Redeem — общий путь всех способов привязки (предел
// попыток, промахи, членство мимо кэша — внутри), Burn — гашение кода по его хэшу (только этот код и только живой),
// Chosen — выбор беседы кнопкой request_chat в учёт.
type Binder interface {
	Redeem(ctx context.Context, ask api.RedeemAsk) (store.Binding, *api.Refusal, time.Duration)
	Burn(ctx context.Context, code string) (bool, error)
	Chosen(ctx context.Context, userID int64, requestID int32, chatID int64) (bool, error)
}

// CallbackHandler — обработчик нажатий кнопок поддержки (`support:…`); отвечает на нажатие сам.
type CallbackHandler func(ctx context.Context, q *botapi.CallbackQuery) error

// Router — обработчик обновлений бота. Безопасен для одновременных вызовов: после New (и Binds) не меняется, кроме
// счётчика отложенных гашений (retries).
type Router struct {
	api     *botapi.Client
	cfg     config.Config
	support CallbackHandler
	places  *places.Service
	log     *slog.Logger
	// wait — срок одного вызова Bot API (callWait); тесты укорачивают его, чтобы не ждать.
	wait time.Duration
	// redeem — срок привязки по `/start@бот <код>` (redeemWait); тесты укорачивают его, чтобы не ждать.
	redeem time.Duration
	// binder — привязка по `/start@бот <код>` и выбор беседы (Binds); nil — молча, как до шага 4б.
	binder Binder
	// cards — карточка приветствия (Cards); nil — приветствие текстом.
	cards *cards.Sender
	// burnRetry — через сколько повторяется сорвавшееся гашение кода (burnRetryAfter); тесты укорачивают его.
	burnRetry time.Duration
	// retries — сколько отложенных гашений ждут повтора сейчас (не больше burnRetryMax).
	retries atomic.Int32
}

// New — роутер бота: вызовы Bot API через api, проверяющие и адрес Mini App — из cfg. support — обработчик кнопок
// поддержки; nil — их нажатия получают ответ без текста, как прочие. ps — служба мест: учёт бесед и двери; nil —
// события бесед молча, как на шаге 1. log nil — журнал по умолчанию.
func New(api *botapi.Client, cfg config.Config, support CallbackHandler, ps *places.Service,
	log *slog.Logger) *Router {
	if log == nil {
		log = slog.Default()
	}
	return &Router{api: api, cfg: cfg, support: support, places: ps, log: log, wait: callWait, redeem: redeemWait,
		burnRetry: burnRetryAfter}
}

// Binds — привязывать встречи по `/start@бот <код>` в беседе и записывать выбор беседы из лички через b (api.API).
// Зовётся до опроса: после него Router не меняется. Без службы мест (New с nil) привязки нет: место беседы знает она.
func (r *Router) Binds(b Binder) { r.binder = b }

// Cards — здороваться в личке карточкой через c. Зовётся до опроса, как Binds.
func (r *Router) Cards(c *cards.Sender) { r.cards = c }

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
		if r.isCord(m.Text) {
			// Сбой учёта ответу не помеха: человек ждёт кнопку, а беседа, что не учлась, ответа и так не получит (Cord).
			return errors.Join(observed, r.places.Cord(ctx, m))
		}
		if code, binds := r.startCode(m); code != "" {
			// Учёт беседы — раньше: команда могла прийти раньше my_chat_member, и дверь беседы уже стоит. Гасить ли код,
			// решает только исход: всё, кроме удачной привязки, его гасит (итоговая проверка 4б-1, C-1).
			bound, err := false, error(nil)
			if binds {
				bound, err = r.startgroup(ctx, m, code)
			}
			if !bound {
				r.burn(ctx, m, code)
			}
			return errors.Join(observed, err)
		}
		return observed
	}
	if m.Chat.Type != "private" || m.From == nil {
		return nil
	}
	if m.ChatShared != nil {
		return r.chatShared(ctx, m)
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
	if r.greet(ctx, m, texts, rows) {
		return nil
	}
	return r.call(ctx, "sendMessage", sendMessage{
		ChatID:      m.Chat.ID,
		Text:        texts.welcome,
		ReplyMarkup: &botapi.InlineKeyboardMarkup{InlineKeyboard: rows},
	})
}

// greet — приветствие карточкой: картинка с маскотом, подпись и те же кнопки цветом. Срок — свой у отправки, без отмены
// по сроку обработчика: первая несёт сам файл. false — карточек нет или Telegram её не принял: ответить текстом.
// Обрыв связи — true: сообщение могло дойти, и второе приветствие было бы лишним.
func (r *Router) greet(ctx context.Context, m *botapi.Message, texts texts, rows [][]botapi.InlineKeyboardButton) bool {
	if r.cards == nil {
		return false
	}
	card, err := cards.For(cards.Welcome, m.From.LanguageCode, false)
	if err != nil {
		r.log.Warn("карточка приветствия не прочитана", "error", err.Error())
		return false
	}
	rows[0][0].Style = "primary"
	_, err = r.cards.Send(context.WithoutCancel(ctx), card, cards.Photo{ChatID: m.Chat.ID, Caption: texts.greeting,
		Markup: botapi.InlineKeyboardMarkup{InlineKeyboard: rows}})
	if err == nil {
		return true
	}
	rows[0][0].Style = ""
	var refusal *botapi.Error
	refused := errors.As(err, &refusal)
	r.log.Warn("карточка приветствия не ушла", "refused", refused)
	return !refused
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

// startCode — код привязки из сообщения беседы m: команда `/start` (с именем любого бота или без) и за ней код по
// образцу (bindcode.Parse) — первым словом или, короткий, набранный с пробелом, двумя; `cord` ссылки «Добавить Cord в
// беседу», прочее и без привязки (Binds) — пусто. Код из такой команды видят участники беседы, поэтому он нужен и
// там, где команда не привязывает. binds — привязка ли это (ссылка startgroup кода из Cord): от человека (не от
// анонимного админа, канала или бота — их не узнать), этому боту или без имени, код — первым словом и без лишних слов.
func (r *Router) startCode(m *botapi.Message) (code string, binds bool) {
	name, bot := command(m.Text)
	fields := strings.Fields(m.Text)
	if r.binder == nil || name != "/start" || len(fields) < 2 {
		return "", false
	}
	if isCode(fields[1]) {
		person := m.From != nil && !m.From.IsBot && m.SenderChat == nil
		ours := bot == "" || strings.EqualFold(bot, r.places.BotUsername())
		return fields[1], person && ours && len(fields) == 2
	}
	// Короткий код, набранный с пробелом (`XXXX XXXX`), — два слова: привязкой это не было, но код в беседе виден.
	if len(fields) >= 3 {
		if code = fields[1] + " " + fields[2]; isCode(code) {
			return code, false
		}
	}
	return "", false
}

// isCode — text — код привязки по образцу (bindcode.Parse).
func isCode(text string) bool {
	_, _, ok := bindcode.Parse(text)
	return ok
}

// startgroup — привязка встречи кода code к месту всей беседы сообщения m (places.ChatPlace: место заводится, если
// команда пришла раньше my_chat_member) способом `startgroup`; время доказательства — время сообщения (по нему
// привязка проверяет, не удалил ли человек данные после). Работа — redeemWait без отмены по сроку обработчика
// (Ruling 27). Ответа в беседу нет ни на удачу, ни на отказ (бот пишет в ленту только дверь): отказ — в журнал кодом
// (Redeem пишет и причину). bound — встреча привязана (иначе код гасит вызывающий); ошибка — только сбой учёта места.
func (r *Router) startgroup(ctx context.Context, m *botapi.Message, code string) (bound bool, err error) {
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), r.redeem)
	defer cancel()
	placeID, err := r.places.ChatPlace(work, m.Chat.ID)
	if err != nil {
		return false, err
	}
	_, refusal, _ := r.binder.Redeem(work, api.RedeemAsk{UserID: m.From.ID, PlaceID: placeID, Code: code,
		Method: store.BoundStartgroup, IssuedAt: time.Unix(m.Date, 0)})
	if refusal != nil {
		r.log.Info("привязка по ссылке startgroup не удалась", "chat_type", m.Chat.Type, "code", refusal.Code)
		return false, nil
	}
	r.log.Info("встреча привязана по ссылке startgroup", "chat_type", m.Chat.Type)
	return true, nil
}

// burn гасит код code из команды в беседе m, которая встречу не привязала, если он ещё жив (Binder.Burn: только этот
// код, по его хэшу, а не живой код его встречи — им мог стать уже другой). Команду видят участники беседы: иначе код
// ещё до 10 минут мог бы привязать встречу создателя к чужой беседе. Срок — свой (burnWait), без отмены по сроку
// обработчика и привязки. Ответа в беседу нет; в журнал — что код погашен или что учёт не ответил, без кода, хэша и
// номеров. Учёт не ответил — гашение повторяется один раз позже, в фоне (burnLater).
func (r *Router) burn(ctx context.Context, m *botapi.Message, code string) {
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), burnWait)
	defer cancel()
	burned, err := r.binder.Burn(work, code)
	switch {
	case err != nil:
		r.log.Warn("код привязки из команды в беседе не погашен: учёт не ответил", "chat_type", m.Chat.Type,
			"error", err.Error())
		r.burnLater(m.Chat.Type, code)
	case burned:
		r.log.Info("код привязки из команды в беседе погашен: встречу он не привязал", "chat_type", m.Chat.Type)
	}
}

// burnLater откладывает повтор гашения кода code, которое сорвалось: один раз, через burnRetry, в фоне и в своём сроке
// (burnWait) — ни обработчик, ни опрос его не ждут. Отложенных разом — не больше burnRetryMax: сверх того повтора нет,
// и код погаснет сам по сроку (10 минут). Код до повтора живёт только в памяти службы; в журнал — исход без кода.
// Остановка службы до повтора его отменяет: код тогда тоже гаснет по сроку.
func (r *Router) burnLater(chatType, code string) {
	if r.retries.Add(1) > burnRetryMax {
		r.retries.Add(-1)
		r.log.Warn("код привязки из команды в беседе не погашен: повторов уже ждёт слишком много",
			"chat_type", chatType)
		return
	}
	time.AfterFunc(r.burnRetry, func() {
		defer r.retries.Add(-1)
		work, cancel := context.WithTimeout(context.Background(), burnWait)
		defer cancel()
		burned, err := r.binder.Burn(work, code)
		switch {
		case err != nil:
			r.log.Warn("код привязки из команды в беседе не погашен и повтором: погаснет сам по сроку",
				"chat_type", chatType, "error", err.Error())
		case burned:
			r.log.Info("код привязки из команды в беседе погашен: встречу он не привязал", "chat_type", chatType)
		}
	})
}

// chatShared — в личке выбор беседы кнопкой request_chat (chat_shared): в учёт выбора человека под номером запроса
// (Binder.Chosen: только в его выбор, не старше часа; чужой номер не пишется). Ответа нет: Mini App ждёт выбор сам
// (`app/chosen`). Номер запроса вне int32 и без привязки (Binds) — мимо. Ошибка — сбой учёта.
func (r *Router) chatShared(ctx context.Context, m *botapi.Message) error {
	shared := m.ChatShared
	if r.binder == nil || shared.RequestID <= 0 || shared.RequestID > math.MaxInt32 || shared.ChatID == 0 {
		return nil
	}
	written, err := r.binder.Chosen(ctx, m.From.ID, int32(shared.RequestID), shared.ChatID)
	if err != nil {
		return err
	}
	if !written {
		r.log.Info("выбор беседы не записан: такого запроса нет")
	}
	return nil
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
	welcome    string // приветствие в личке, когда карточка не ушла
	greeting   string // подпись карточки приветствия
	open       string // кнопка Mini App под приветствием
	addToGroup string // кнопка-ссылка startgroup второй строкой под приветствием
	soon       string // ответ на /start тем, кому бот ещё не открыт
}

var (
	russian = texts{
		farewell: "Cord в Telegram скоро. Пока бот работает только у проверяющих — загляните чуть позже.",
		welcome: "Cord — встречи, игры и кино прямо в Telegram. Добавьте бота в беседу, и у неё появится " +
			"своя встреча.",
		greeting: "Привет! Это Cord — встречи прямо в Telegram.\n\n" +
			"🎙 Голос, камера и показ экрана\n" +
			"🎬 Кино и музыка вместе, секунда в секунду\n" +
			"♟ Шахматы, дурак, покер, рисование и доска\n\n" +
			"Откройте Cord или добавьте бота в беседу — у неё появится своя встреча, и войти можно одной кнопкой.",
		open:       "Открыть Cord",
		addToGroup: "Добавить Cord в беседу",
		soon:       "Cord в Telegram скоро — загляните чуть позже.",
	}
	english = texts{
		farewell: "Cord in Telegram is coming soon. For now the bot works only for testers — check back a bit later.",
		welcome: "Cord — meetings, games and movies right in Telegram. Add the bot to a group and it gets its own " +
			"meeting.",
		greeting: "Hi! This is Cord — meetings right in Telegram.\n\n" +
			"🎙 Voice, camera and screen sharing\n" +
			"🎬 Movies and music together, in perfect sync\n" +
			"♟ Chess, durak, poker, drawing and a whiteboard\n\n" +
			"Open Cord, or add the bot to a group — it gets its own meeting, one tap to join.",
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
