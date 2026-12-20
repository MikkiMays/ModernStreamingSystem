// Package poller — длинный опрос Bot API: `getUpdates` по смещению из базы; каждое обновление сначала отмечается
// (store.MarkHandled), потом отдаётся обработчику.
//
// Отметка — до обработчика: упади служба посреди обработки, Telegram после перезапуска отдаст то же обновление, но
// второй раз оно не обработается — лучше потерять одно, чем ответить дважды. Ошибка обработчика тоже не повторяется:
// обновление уже отмечено, в журнал — вид и update_id. Паника обработчика службу не роняет — так же пропадает одно
// обновление.
//
// Смещение, что не сдвигалось больше 6 суток, сбрасывается, и getUpdates идёт без него: после недели без обновлений
// Telegram выбирает номер следующего наугад, и он может оказаться меньше сохранённого смещения.
//
// Опрос у бота один. Второй опрос того же бота (перекрытие при выкатке, лишний контейнер) Telegram обрывает отказом
// 409 — опрос пережидает и повторяет; смещение живёт в базе и не теряется. Сбои сети, Telegram и базы он тоже
// пережидает: выходит только по остановке службы.
package poller

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

const (
	// pollTimeout — сколько секунд Telegram держит getUpdates, пока обновлений нет.
	pollTimeout = 50
	// pollWait — срок вызова getUpdates: 50 с опроса и запас на сеть.
	pollWait = 60 * time.Second
	// askWait — срок короткого вызова (getWebhookInfo).
	askWait = 15 * time.Second
	// webhookWait — через сколько снова спросить, снят ли webhook.
	webhookWait = time.Minute
	// retryFirst, retryMax — пауза после сбоя: 5 с, с каждым сбоем подряд — вдвое дольше, но не больше минуты;
	// удачный круг её сбрасывает. 429 ждёт ровно retry_after.
	retryFirst = 5 * time.Second
	retryMax   = time.Minute
	// handleWait — срок одного обработчика: застрявший не держит ни опрос, ни выход службы (compose ждёт 20 с).
	handleWait = 10 * time.Second
	// pruneEvery, keepHandled — раз в сутки забываются отметки старше недели. Неподтверждённое обновление Telegram
	// хранит сутки: отметка старше уже не встретит повтора, неделя — с запасом.
	pruneEvery  = 24 * time.Hour
	keepHandled = 7 * 24 * time.Hour
	// pruneWebEvery — раз в час стираются истёкшие попытки входа на сайте и сессии устройств (шаг 6). Не в суточном
	// круге: попытку (10 минут жизни) заводит любой, кто нажал «Войти», — за сутки их набралось бы без счёта.
	pruneWebEvery = time.Hour
	// staleAfter — смещение, что не сдвигалось дольше, не отправляется: после недели без обновлений Telegram
	// выбирает номер следующего наугад (Bot API, Update.update_id), и старое смещение «подтвердило» бы его, не
	// показав. Шесть суток — с запасом до недели.
	staleAfter = 6 * 24 * time.Hour
)

// allowedUpdates — какие обновления просит опрос; прочих Telegram не присылает.
var allowedUpdates = []string{"message", "my_chat_member", "callback_query"}

// kinds — значения метки kind у cord_telegram_updates_total; reasons — метки reason у cord_telegram_poll_errors_total
// и что пишется о них в журнал.
var (
	kinds   = []string{"message", "my_chat_member", "callback_query", "other"}
	reasons = map[string]string{
		"conflict":    "другой опрос того же бота: Telegram ответил 409, повтор",
		"retry_after": "Telegram просит подождать, повтор",
		"network":     "Bot API не отвечает, повтор",
		"api":         "Bot API отказал, повтор",
		"database":    "база недоступна, опрос ждёт",
	}
)

// errDatabase — сбой базы в круге: смещение не прочитано или обновление не отмечено.
var errDatabase = errors.New("база")

// Handler обрабатывает одно обновление. Ошибка уходит в журнал как есть — текста сообщений в ней быть не должно.
type Handler func(ctx context.Context, u botapi.Update) error

// Poller — опрос одного бота; Run у него один. Он же сборщик своих метрик Prometheus: main регистрирует его в
// реестре службы.
type Poller struct {
	api    *botapi.Client
	st     *store.Store
	handle Handler
	log    *slog.Logger

	// sleep — пауза между кругами, now — часы чистки отметок; тесты подменяют их, чтобы не ждать.
	sleep func(ctx context.Context, d time.Duration) error
	now   func() time.Time

	// pruned — когда отметки чистились последний раз, prunedWeb — когда учёт входа на сайте; up — последний getUpdates
	// удался (для журнала переходов).
	pruned    time.Time
	prunedWeb time.Time
	up        bool

	updates *prometheus.CounterVec
	errors  *prometheus.CounterVec
	polling prometheus.Gauge
}

// New — опрос бота через api, с учётом обновлений в st; каждое отмеченное обновление получает h.
func New(api *botapi.Client, st *store.Store, h Handler, log *slog.Logger) *Poller {
	if log == nil {
		log = slog.Default()
	}
	p := &Poller{
		api: api, st: st, handle: h, log: log,
		sleep: sleep,
		now:   time.Now,
		updates: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cord_telegram_updates_total",
			Help: "Обновления Telegram, отданные обработчику, по виду: message, my_chat_member, callback_query, other.",
		}, []string{"kind"}),
		errors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cord_telegram_poll_errors_total",
			Help: "Неудачные круги опроса: conflict — второй опрос (409), retry_after — 429, network — сеть, " +
				"api — отказ Bot API, database — база.",
		}, []string{"reason"}),
		polling: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "cord_telegram_polling",
			Help: "Бот получает обновления: 1 — последний getUpdates удался, 0 — сбой, webhook или остановка.",
		}),
	}
	// Чтобы ряды были с первого сбора, а не после первого обновления или сбоя.
	for _, kind := range kinds {
		p.updates.WithLabelValues(kind)
	}
	for reason := range reasons {
		p.errors.WithLabelValues(reason)
	}
	return p
}

// Describe — prometheus.Collector.
func (p *Poller) Describe(ch chan<- *prometheus.Desc) {
	p.updates.Describe(ch)
	p.errors.Describe(ch)
	p.polling.Describe(ch)
}

// Collect — prometheus.Collector.
func (p *Poller) Collect(ch chan<- prometheus.Metric) {
	p.updates.Collect(ch)
	p.errors.Collect(ch)
	p.polling.Collect(ch)
}

// Run опрашивает Bot API до отмены ctx и возвращает ctx.Err(): других причин выйти нет. До первого getUpdates —
// getWebhookInfo: при webhook getUpdates не работает, а снимать чужой webhook (deleteWebhook) опрос не берётся —
// ждёт минуту и спрашивает снова.
func (p *Poller) Run(ctx context.Context) error {
	defer p.polling.Set(0)
	hooked := true // webhook не проверен или задан
	failures := 0
	for ctx.Err() == nil {
		var pause time.Duration
		var err error
		if hooked {
			if hooked, err = p.webhook(ctx); err == nil && hooked {
				p.down()
				p.log.Warn("у бота задан webhook: опрос ждёт, пока его снимут", "after", webhookWait.String())
				pause = webhookWait
			}
		} else {
			err = p.round(ctx)
		}
		if ctx.Err() != nil {
			break
		}
		if err != nil {
			failures++
			pause = p.failed(err, failures)
			// 409 из-за webhook (его поставили, пока опрос шёл): снова ждать, пока снимут.
			hooked = hooked || webhookConflict(err)
		} else {
			failures = 0
		}
		if pause > 0 && p.sleep(ctx, pause) != nil {
			break
		}
	}
	return ctx.Err()
}

// webhook — задан ли у бота webhook. Сбой — как «задан»: проверка повторится.
func (p *Poller) webhook(ctx context.Context) (bool, error) {
	call, cancel := context.WithTimeout(ctx, askWait)
	defer cancel()
	var info struct {
		URL string `json:"url"`
	}
	if err := p.api.Call(call, "getWebhookInfo", nil, &info); err != nil {
		return true, err
	}
	// Адрес webhook в журнал не идёт: в нём бывает секрет, а то и сам токен.
	return info.URL != "", nil
}

// webhookConflict — отказ getUpdates из-за webhook: «Conflict: can't use getUpdates method while webhook is active».
func webhookConflict(err error) bool {
	var refusal *botapi.Error
	return errors.As(err, &refusal) && refusal.Code == http.StatusConflict &&
		strings.Contains(strings.ToLower(refusal.Description), "webhook")
}

// getUpdates — параметры длинного опроса; offset 0 не отправляется.
type getUpdates struct {
	Offset         int64    `json:"offset,omitempty"`
	Timeout        int      `json:"timeout"`
	AllowedUpdates []string `json:"allowed_updates"`
}

// round — один круг: смещение из базы, getUpdates, каждое обновление — отметка, затем обработчик.
func (p *Poller) round(ctx context.Context) error {
	offset, err := p.offset(ctx)
	if err != nil {
		// База не ответила — getUpdates не идёт: отметить полученное всё равно нечем.
		return fmt.Errorf("%w: %w", errDatabase, err)
	}
	call, cancel := context.WithTimeout(ctx, pollWait)
	defer cancel()
	var updates []botapi.Update
	params := getUpdates{Offset: offset, Timeout: pollTimeout, AllowedUpdates: allowedUpdates}
	if err := p.api.Call(call, "getUpdates", params, &updates); err != nil {
		return err
	}
	p.live()
	for _, u := range updates {
		// Остановка — между обновлениями: неотмеченные Telegram отдаст после перезапуска.
		if ctx.Err() != nil {
			return nil
		}
		fresh, err := p.st.MarkHandled(ctx, u.UpdateID)
		if err != nil {
			return fmt.Errorf("%w: %w", errDatabase, err)
		}
		kind := kindOf(u)
		if !fresh {
			// Уже отмечено: служба упала посреди обработки или его взял второй опрос.
			p.log.Info("обновление уже отмечено, пропущено", "kind", kind, "update_id", u.UpdateID)
			continue
		}
		p.updates.WithLabelValues(kind).Inc()
		if err := p.call(ctx, u); err != nil {
			p.log.Warn("обновление не обработано", "kind", kind, "update_id", u.UpdateID, "error", err.Error())
		}
	}
	p.prune(ctx)
	return nil
}

// offset — смещение для getUpdates; 0 — спросить без смещения. Смещение, что не сдвигалось дольше staleAfter,
// сбрасывается: без него Telegram отдаст и обновление с номером ниже прежнего, а повторы отсечёт MarkHandled.
func (p *Poller) offset(ctx context.Context) (int64, error) {
	offset, at, err := p.st.OffsetAt(ctx)
	if err != nil || offset == 0 || p.now().Sub(at) <= staleAfter {
		return offset, err
	}
	if err := p.st.ResetOffset(ctx); err != nil {
		return 0, err
	}
	p.log.Info("смещение не сдвигалось больше 6 суток — сброшено: после недели тишины Telegram нумерует "+
		"обновления наугад", "offset", offset, "moved_at", at.UTC().Format(time.RFC3339))
	return 0, nil
}

// call отдаёт обновление обработчику. Остановка службы начатую обработку не обрывает: обновление уже отмечено, и
// оборванная обработка потеряла бы его насовсем. Срок — handleWait.
//
// Паника обработчика службу не роняет: иначе одно неожиданное обновление клало бы её в цикл перезапусков (после
// перезапуска оно уже отмечено и пропускается, но следующее такое же — снова). Обновление пропадает, как при ошибке,
// опрос идёт дальше. В журнал — вид, update_id, тип паники и стек; значение паники — нет: в нём бывает текст
// сообщения или имя. В стеке — только функции, файлы с номерами строк и аргументы числами.
func (p *Poller) call(ctx context.Context, u botapi.Update) error {
	handle, cancel := context.WithTimeout(context.WithoutCancel(ctx), handleWait)
	defer cancel()
	// После паники call возвращает nil: запись о ней уже в журнале, второй («не обработано») не нужно.
	defer func() {
		if value := recover(); value != nil {
			p.log.Error("обработчик обновления упал (паника), опрос идёт дальше", "kind", kindOf(u),
				"update_id", u.UpdateID, "panic", fmt.Sprintf("%T", value), "stack", string(debug.Stack()))
		}
	}()
	return p.handle(handle, u)
}

// failed считает сбой круга по причине, пишет его в журнал и называет паузу до следующего круга.
func (p *Poller) failed(err error, failures int) time.Duration {
	p.down()
	reason, pause := "network", backoff(failures)
	var refusal *botapi.Error
	switch {
	case errors.Is(err, errDatabase):
		reason = "database"
	case errors.As(err, &refusal) && refusal.RetryAfter > 0:
		reason, pause = "retry_after", refusal.RetryAfter
	case errors.As(err, &refusal) && refusal.Code == http.StatusConflict:
		reason = "conflict"
	case errors.As(err, &refusal):
		reason = "api"
	}
	p.errors.WithLabelValues(reason).Inc()
	// Текст ошибки — без токена: клиент Bot API не пропускает в ошибки адрес запроса.
	p.log.Warn(reasons[reason], "reason", reason, "after", pause.String(), "error", err.Error())
	return pause
}

// backoff — пауза после failures сбоев подряд: 5, 10, 20, 40 с, дальше минута.
func backoff(failures int) time.Duration {
	pause := retryFirst
	for i := 1; i < failures && pause < retryMax; i++ {
		pause *= 2
	}
	return min(pause, retryMax)
}

// live — getUpdates удался: бот получает обновления.
func (p *Poller) live() {
	p.polling.Set(1)
	if !p.up {
		p.up = true
		p.log.Info("опрос Telegram идёт")
	}
}

// down — бот обновлений не получает: сбой или webhook.
func (p *Poller) down() {
	p.polling.Set(0)
	p.up = false
}

// prune раз в сутки забывает отметки обновлений старше недели и отзывы сессий старше store.RevocationKeep (сессий,
// что они отзывали, уже не бывает), а раз в час — учёт входа на сайте (pruneWeb). Сбой — в журнал; следующая попытка
// — в следующем круге.
func (p *Poller) prune(ctx context.Context) {
	now := p.now()
	p.pruneWeb(ctx, now)
	if !p.pruned.IsZero() && now.Sub(p.pruned) < pruneEvery {
		return
	}
	if err := p.st.PruneHandled(ctx, now.Add(-keepHandled)); err != nil {
		if ctx.Err() == nil {
			p.log.Warn("старые отметки обновлений не вычищены, повтор в следующем круге", "error", err.Error())
		}
		return
	}
	if err := p.st.PruneRevocations(ctx, now.Add(-store.RevocationKeep)); err != nil {
		if ctx.Err() == nil {
			p.log.Warn("старые отзывы сессий не вычищены, повтор в следующем круге", "error", err.Error())
		}
		return
	}
	p.pruned = now
}

// pruneWeb раз в час стирает попытки входа на сайте и сессии устройств, срок которых вышел (шаг 6), и коды входа
// приложений (шаг 6.1). Чтение и так их не находит — чистка только убирает строки. Сбой — в журнал; следующая
// попытка — в следующем круге.
func (p *Poller) pruneWeb(ctx context.Context, now time.Time) {
	if !p.prunedWeb.IsZero() && now.Sub(p.prunedWeb) < pruneWebEvery {
		return
	}
	if err := p.st.PruneWebLogins(ctx, now); err != nil {
		if ctx.Err() == nil {
			p.log.Warn("истёкшие попытки входа на сайте не вычищены, повтор в следующем круге", "error", err.Error())
		}
		return
	}
	if err := p.st.PruneWebSessions(ctx, now); err != nil {
		if ctx.Err() == nil {
			p.log.Warn("истёкшие сессии сайта не вычищены, повтор в следующем круге", "error", err.Error())
		}
		return
	}
	if err := p.st.PruneDeviceLogins(ctx, now); err != nil {
		if ctx.Err() == nil {
			p.log.Warn("истёкшие коды входа устройств не вычищены, повтор в следующем круге", "error", err.Error())
		}
		return
	}
	p.prunedWeb = now
}

// kindOf — вид обновления для метрики и журнала.
func kindOf(u botapi.Update) string {
	switch {
	case u.Message != nil:
		return "message"
	case u.MyChatMember != nil:
		return "my_chat_member"
	case u.CallbackQuery != nil:
		return "callback_query"
	}
	return "other"
}

// sleep ждёт d или отмены ctx.
func sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
