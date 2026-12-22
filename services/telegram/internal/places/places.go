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
	"sync"
	"sync/atomic"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// callWait — срок одного вызова Bot API. Опрос даёт обработчику 10 с (poller.handleWait): дверь и её закреп
// укладываются вдвоём, и зависшая отправка не съедает время закрепа и записи двери в базу.
const callWait = 4 * time.Second

// Service — учёт мест, их двери, названия и флаги их встреч. Безопасна для одновременных вызовов: после New (и Show,
// Rooms, Guests) не меняется, кроме пауз дверей (paused), замков мест и встреч и отметки разовой страховки (swept) — у них свои
// замки.
//
// Учёт беседы и её двери — «прочитать, решить, записать» без замков: дверь ставится, если у места её ещё нет
// (DoorMessageID 0), и два одновременных события одной беседы поставили бы две. Обработчик один — опрос идёт по
// одному обновлению (poller), — и на этом держится «одна дверь на место» беседы. Дверь темы ставит API Mini App
// (Refresh) — запросами одновременно, и её постановка идёт под замком места (posting). Два процесса службы разом
// (минута выкатки) замок не разделяют и могут поставить две двери темы — цена принята в плане шага 3.1.
type Service struct {
	api *botapi.Client
	st  *store.Store
	bot botapi.User
	log *slog.Logger
	// wait — срок одного вызова Bot API (callWait).
	wait time.Duration
	// now — часы пауз двери; тесты подменяют их своими.
	now func() time.Time
	// paused — паузы дверей после отказа Telegram (pause.go).
	paused pauses
	// posting — замки постановки двери темы по месту (topicDoor).
	posting placeLocks
	// titling — замки переименования встречи и отвязки по месту (Retitle, Unbind, Unbound). Свои, а не posting: Retitle
	// зовёт Refresh, а тот у темы без двери берёт posting.
	titling placeLocks
	// flagging — замки флагов встречи беседы в ядре по номеру встречи (SettleFlags, Ruling 32): привязка, отвязка и
	// сверка одной встречи не перемешивают свои запросы.
	flagging placeLocks
	// swept — привязки ушедших мест уже сняты разовой страховкой этого процесса (sweepGone, первая сверка).
	swept atomic.Bool
	// pictures — картинки бесед и эмодзи тем (Show); nil — без картинок.
	pictures Pictures
	// cards — карточки приглашений (Cards); nil — приглашений нет.
	cards *cards.Sender
	// rooms — встречи ядра (Rooms); nil — встречи мест не переименовываются.
	rooms Rooms
	// meetings, forgetter — снимки встреч и «забыть личность» ядра для уборки гостевых пропусков (Guests); nil — уборка
	// ядро не спрашивает.
	meetings  Meetings
	forgetter Forgetter
}

// Pictures — картинки бесед и эмодзи тем (pictures.Service): учёт мест спрашивает их, когда фото беседы сменилось или
// у темы свой эмодзи, — добыча идёт в фоне, событие её не ждёт.
type Pictures interface {
	Chat(ctx context.Context, chat store.Chat) string
	Emoji(ctx context.Context, customEmojiID string) string
}

// New — служба мест: вызовы Bot API через api, учёт — в st. bot — сам бот из getMe: на его имени ссылки дверей, по
// его номеру служба спрашивает свои права в беседе (getChatMember). log nil — журнал по умолчанию.
func New(api *botapi.Client, st *store.Store, bot botapi.User, log *slog.Logger) *Service {
	if log == nil {
		log = slog.Default()
	}
	return &Service{api: api, st: st, bot: bot, log: log, wait: callWait, now: time.Now}
}

// Show — спрашивать картинки бесед и эмодзи тем у p (nil — без картинок: ни спросов, ни getChat за фото беседы).
// Зовётся до опроса и API: после него Service не меняется.
func (s *Service) Show(p Pictures) { s.pictures = p }

// BotUsername — имя бота (`username` из getMe), на котором служба строит ссылки: роутеру — для ссылки «Добавить Cord
// в беседу», чтобы имя бота было в службе одно.
func (s *Service) BotUsername() string { return s.bot.Username }

// placeLocks — замки по номеру места (у flagging — по номеру встречи): дверь места ставится (встреча
// переименовывается, флаги встречи ставятся) по одной, а разные места и встречи друг друга не ждут. Ожидание — не
// дольше срока вызывающего (запрос Mini App, обработчик опроса). Ключей столько, сколько замков взято сейчас. Как
// keyLocks API: пакет places API не видит.
type placeLocks struct {
	mu   sync.Mutex
	held map[string]chan struct{}
}

// lock берёт замок места placeID, ожидая, пока его отпустят, — не дольше ctx (ошибка — ctx.Err()). unlock отпускает
// его.
func (l *placeLocks) lock(ctx context.Context, placeID string) (unlock func(), err error) {
	for {
		l.mu.Lock()
		if l.held == nil {
			l.held = map[string]chan struct{}{}
		}
		busy, taken := l.held[placeID]
		if !taken {
			released := make(chan struct{})
			l.held[placeID] = released
			l.mu.Unlock()
			return func() {
				l.mu.Lock()
				delete(l.held, placeID)
				l.mu.Unlock()
				close(released)
			}, nil
		}
		l.mu.Unlock()
		select {
		case <-busy:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// call — вызов Bot API с ответом в out (nil — не нужен), не дольше s.wait.
func (s *Service) call(ctx context.Context, method string, params, out any) error {
	call, cancel := context.WithTimeout(ctx, s.wait)
	defer cancel()
	return s.api.Call(call, method, params, out)
}
