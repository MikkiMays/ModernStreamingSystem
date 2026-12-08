// Package support — обращения в поддержку: из очереди ядра в Telegram владельца Cord (E13, T36) и кнопки статуса под
// ними. Поведение — как у службы Python (`services/cord_services/support.py`, `telegram.py: support_status`), которую
// служба заменяет.
//
// Ядро хранит обращение и держит очередь недонесённых (`GET /internal/support/outbox`, не больше 10 за раз);
// пересылка её спрашивает, отправляет каждое обращение готовым текстом в чат, который назвало ядро, и отмечает
// донесённым (`POST /internal/support/{id}/sent`). Так обращение не теряется, если Telegram недоступен или служба
// перезапускается посреди отправки: не отмеченное уйдёт на следующем круге. Чат владельца знает ядро
// (`stream.support.notify-telegram-chat`), токен бота — только служба.
//
// В журнал и текст ошибок — ни текста обращений, ни отказа Telegram на них (в нём бывает что угодно), ни имён, ни
// чатов: только методы, коды и числа.
package support

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/router"
)

const (
	// interval — круг пересылки. Обращение — редкость; раз в 20 секунд хватает, чтобы владелец узнал почти сразу, и
	// ничего не стоит.
	interval = 20 * time.Second
	// backoffFirst, backoffMax — отсрочка обращения после отказа Telegram (чат не найден, бот не в чате): повторять
	// каждые 20 секунд бессмысленно — обращение ждёт 5 минут, затем 10, 20, 40 и дальше не реже раза в час. Ядро не
	// ответило — круг повторяется через те же 5 минут.
	backoffFirst = 300 * time.Second
	backoffMax   = time.Hour
	// sendWait — срок отправки одного обращения: зависший Telegram не держит круг дольше.
	sendWait = 15 * time.Second
	// markWait — срок отметки в ядре. Начатая отметка остановкой службы не обрывается: обращение уже у владельца, и без
	// отметки после перезапуска оно пришло бы второй раз.
	markWait = 5 * time.Second
	// callWait — срок каждого шага нажатия кнопки (ядро, правка кнопок, ответ на нажатие). Опрос даёт обработчику 10 с
	// (poller.handleWait): три шага укладываются, и ответу на нажатие время остаётся всегда.
	callWait = 3 * time.Second
)

// ticket — обращение из очереди ядра: номер (UUID), чат и готовый текст.
type ticket struct {
	ID   string `json:"id"`
	Chat string `json:"chat"`
	Text string `json:"text"`
}

// delay — отсрочка обращения: сколько отказов подряд и когда пробовать снова.
type delay struct {
	failures int
	retryAt  time.Time
}

// Relay доносит очередь обращений владельцу. Не для одновременных вызовов: у службы один Run.
//
// До 05.12.2026 круг шёл по порядку и вставал на первом отказе: одно обращение, которое Telegram не принял, навсегда
// закрывало путь остальным (доставлено 0 из 6). Отказ — дело одного обращения: оно ждёт своей отсрочки (backoff, по
// номеру, в памяти), остальные идут. Недоступное ядро (очередь не прочитать, отметку не поставить) — ошибка круга.
type Relay struct {
	core *core.Client
	api  *botapi.Client
	now  func() time.Time
	log  *slog.Logger
	// sleep — пауза между кругами; false — службу остановили. Тесты подменяют её, чтобы не ждать.
	sleep func(ctx context.Context, d time.Duration) bool
	// backoff — отсрочки отказанных обращений по номеру.
	backoff map[string]delay
	// unmarked — отправлены, но ядро их не отметило: следующий круг только отмечает, а не шлёт второй раз.
	unmarked map[string]bool
}

// NewRelay — пересылка обращений: очередь и отметки — в ядре kernel, отправка — через api. now — часы отсрочек; nil —
// time.Now.
func NewRelay(kernel *core.Client, api *botapi.Client, now func() time.Time) *Relay {
	if now == nil {
		now = time.Now
	}
	return &Relay{
		core:     kernel,
		api:      api,
		now:      now,
		log:      slog.Default(),
		sleep:    sleep,
		backoff:  map[string]delay{},
		unmarked: map[string]bool{},
	}
}

// Run — круг за кругом до остановки службы: раз в 20 с, а если ядро недоступно или круг упал — через 300 с.
func (r *Relay) Run(ctx context.Context) {
	for {
		pause := interval
		panicked, err := r.round(ctx)
		switch {
		case panicked:
			// Запись о панике — уже в журнале (round). Та же паника, скорее всего, повторится на том же обращении: не
			// чаще, чем при недоступном ядре.
			pause = backoffFirst
		case err != nil:
			// Остановка службы — не сбой ядра: в журнал не идёт.
			if ctx.Err() != nil {
				return
			}
			// Отказы Telegram Deliver держит сам; сюда доходит только ядро: очередь или отметка.
			pause = backoffFirst
			r.log.Warn("очередь обращений недоступна, повтор", "after", pause.String(), "error", err.Error())
		}
		if !r.sleep(ctx, pause) {
			return
		}
	}
}

// round — один круг Deliver. Паника круга службу не роняет: пересылка рядом с опросом в одном процессе, и упавший
// круг клал бы и бота. В журнал — «круг пересылки», тип паники и стек; значение паники — нет: в нём бывает текст
// обращения или чат. В стеке — только функции, файлы с номерами строк и аргументы числами.
func (r *Relay) round(ctx context.Context) (panicked bool, err error) {
	defer func() {
		if value := recover(); value != nil {
			panicked = true
			r.log.Error("круг пересылки обращений упал (паника), повтор", "after", backoffFirst.String(),
				"panic", fmt.Sprintf("%T", value), "stack", string(debug.Stack()))
		}
	}()
	_, err = r.Deliver(ctx)
	return false, err
}

// Deliver — один круг: донести всё, что ждёт и чья отсрочка вышла. Сколько донесено (отмечено в ядре). Ошибка — ядро
// недоступно (круг прерван на нём) или службу остановили.
func (r *Relay) Deliver(ctx context.Context) (int, error) {
	var pending []ticket
	if err := r.core.Do(ctx, http.MethodGet, "/internal/support/outbox", nil, &pending); err != nil {
		return 0, fmt.Errorf("поддержка: очередь не прочитана: %w", err)
	}
	// Память — только об обращениях, которые ещё в очереди: ушедшие иначе (отметили на «Активности») не копятся.
	present := make(map[string]bool, len(pending))
	for _, t := range pending {
		present[t.ID] = true
	}
	for id := range r.backoff {
		if !present[id] {
			delete(r.backoff, id)
		}
	}
	for id := range r.unmarked {
		if !present[id] {
			delete(r.unmarked, id)
		}
	}

	var done, failed, waiting int
	// codes — новые неудачи круга по коду отказа Telegram (`403` — бота выгнали из чата, `400` — чат не найден…),
	// `network` — Telegram не ответил: по ним видно, чинить ли чат поддержки или ждать.
	codes := map[string]int{}
	// Только на круге с новой неудачей (05.12.2026): обращение, которое Telegram не примет никогда, иначе писало бы
	// строку каждые 20 секунд. И даже если круг прервала отметка в ядре. Ни текста отказа, ни текста обращения, ни
	// чата — только коды и числа.
	defer func() {
		if failed > 0 {
			r.log.Warn("обращения в поддержку не донесены", "undelivered", failed+waiting, "waiting", waiting,
				"codes", codes)
		}
	}()
	for _, t := range pending {
		if err := ctx.Err(); err != nil {
			return done, fmt.Errorf("поддержка: круг прерван: %w", err)
		}
		if !r.unmarked[t.ID] {
			b := r.backoff[t.ID]
			if b.failures > 0 && r.now().Before(b.retryAt) {
				waiting++
				continue
			}
			if err := r.send(ctx, t); err != nil {
				// Остановка посреди отправки — не отказ Telegram: ни отсрочки, ни предупреждения.
				if stop := ctx.Err(); stop != nil {
					return done, fmt.Errorf("поддержка: круг прерван: %w", stop)
				}
				// Отказ Telegram и обрыв связи с ним — одинаково дело этого обращения. Счётчик растёт, пока отсрочка
				// не дошла до часа: дальше расти ему незачем.
				if after(b.failures) < backoffMax {
					b.failures++
				}
				b.retryAt = r.now().Add(after(b.failures))
				r.backoff[t.ID] = b
				failed++
				codes[refusalCode(err)]++
				continue
			}
			delete(r.backoff, t.ID)
			r.unmarked[t.ID] = true
		}
		if err := r.mark(ctx, t.ID); err != nil {
			return done, fmt.Errorf("поддержка: обращение не отмечено в ядре: %w", err)
		}
		delete(r.unmarked, t.ID)
		done++
	}
	return done, nil
}

// refusalCode — код отказа Telegram для журнала (error_code, у прокси перед ним — код HTTP) или `network`, если
// Telegram не ответил. Описание отказа (description) сюда не идёт: в нём бывает что угодно.
func refusalCode(err error) string {
	var refusal *botapi.Error
	if errors.As(err, &refusal) {
		return strconv.Itoa(refusal.Code)
	}
	return "network"
}

// after — отсрочка после failures отказов подряд: 300 с, за каждый следующий — вдвое, не больше часа. Удвоение
// останавливается на часе — сдвиг не переполняется при любом счётчике.
func after(failures int) time.Duration {
	d := backoffFirst
	for i := 1; i < failures && d < backoffMax; i++ {
		d *= 2
	}
	return min(d, backoffMax)
}

// send отправляет обращение как есть: без разметки (написанное человеком не становится ссылкой или жирным), без
// превью ссылок, с кнопками статуса.
func (r *Relay) send(ctx context.Context, t ticket) error {
	call, cancel := context.WithTimeout(ctx, sendWait)
	defer cancel()
	return r.api.Call(call, "sendMessage", outgoing{
		ChatID:             t.Chat,
		Text:               t.Text,
		LinkPreviewOptions: linkPreview{IsDisabled: true},
		ReplyMarkup:        keyboard(t.ID, ""),
	}, nil)
}

// mark отмечает обращение донесённым — не дольше markWait и мимо остановки службы (см. markWait).
func (r *Relay) mark(ctx context.Context, id string) error {
	call, cancel := context.WithTimeout(context.WithoutCancel(ctx), markWait)
	defer cancel()
	return r.core.Do(call, http.MethodPost, "/internal/support/"+url.PathEscape(id)+"/sent", nil, nil)
}

// sleep ждёт d; false — службу остановили раньше.
func sleep(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// outgoing — параметры sendMessage обращения. chat_id — строкой, как его отдаёт ядро: Bot API принимает и число, и
// строку. link_preview_options — Bot API 10.5 (disable_web_page_preview службы Python устарел).
type outgoing struct {
	ChatID             string                      `json:"chat_id"`
	Text               string                      `json:"text"`
	LinkPreviewOptions linkPreview                 `json:"link_preview_options"`
	ReplyMarkup        botapi.InlineKeyboardMarkup `json:"reply_markup"`
}

type linkPreview struct {
	IsDisabled bool `json:"is_disabled"`
}

// statuses — кнопки статуса по порядку: ключ в callback_data (он же — статус ядра заглавными), надпись кнопки и
// слово в ответе на нажатие. Статус — тот же, что на «Активности».
var statuses = []struct{ key, label, word string }{
	{"open", "В работу", "в работе"},
	{"done", "Решено", "решено"},
}

// keyboard — кнопки статуса под обращением id. Выбранный статус chosen отмечен «✓ », другой остаётся кнопкой (можно
// вернуть); пустой chosen — ни один. callback_data — `support:<id>:<статус>`, с UUID — 50 байт из 64 у Telegram.
func keyboard(id, chosen string) botapi.InlineKeyboardMarkup {
	row := make([]botapi.InlineKeyboardButton, 0, len(statuses))
	for _, s := range statuses {
		text := s.label
		if s.key == chosen {
			text = "✓ " + text
		}
		row = append(row, botapi.InlineKeyboardButton{Text: text, CallbackData: "support:" + id + ":" + s.key})
	}
	return botapi.InlineKeyboardMarkup{InlineKeyboard: [][]botapi.InlineKeyboardButton{row}}
}

// word — слово статуса key для ответа на нажатие.
func word(key string) string {
	for _, s := range statuses {
		if s.key == key {
			return s.word
		}
	}
	return key
}

// callbackData — данные кнопки статуса. Номер — только из цифр, a–f и дефисов: в путь к ядру не попадёт ни `/`, ни
// `..`.
var callbackData = regexp.MustCompile(`^support:([0-9a-f-]{36}):(open|done)$`)

// Ответы на нажатие, кроме удачного «Обращение <номер>: <статус>».
const (
	elsewhere   = "Статус обращения меняется только в чате поддержки"
	refused     = "Запрос к встрече отклонён"
	unreachable = "Сервер встречи временно недоступен"
)

// Callback — обработчик кнопок «В работу» и «Решено» под обращением (router.CallbackHandler).
//
// Статус меняет ядро тем же путём, что «Активность» (`PUT /internal/support/{id}/status`), и только если кнопку нажали
// в чате поддержки: чат служба передаёт ядру как есть, ядро отвечает 403 на любой другой (сообщение переслали, бота
// добавили в другую беседу). Сменился — кнопки перерисовываются с «✓» у выбранного. Нажатию всегда уходит
// answerCallbackQuery: иначе у кнопки крутятся «часики». Повтор того же нажатия отсекает опрос (отметка обновления до
// обработки).
func Callback(kernel *core.Client, api *botapi.Client) router.CallbackHandler {
	return callback(kernel, api, callWait)
}

// callback — Callback со сроком wait на каждый шаг; тесты его укорачивают.
func callback(kernel *core.Client, api *botapi.Client, wait time.Duration) router.CallbackHandler {
	return func(ctx context.Context, q *botapi.CallbackQuery) error {
		answer := answerCallbackQuery{CallbackQueryID: q.ID}
		var failure error
		// Чужие данные и нажатие без сообщения (только inline_message_id — кнопка сообщения inline-режима, которого у
		// бота нет) — только ответ без текста: чата не знать. Сообщение, недоступное боту (удалено или иначе), Telegram
		// с Bot API 7.0 присылает как InaccessibleMessage — с chat и message_id (date — 0): чат есть, и статус меняется
		// как обычно.
		if found := callbackData.FindStringSubmatch(q.Data); found != nil && q.Message != nil {
			answer.Text, failure = move(ctx, kernel, api, q.Message, found[1], found[2], wait)
		}
		call, cancel := context.WithTimeout(ctx, wait)
		defer cancel()
		return errors.Join(failure, api.Call(call, "answerCallbackQuery", answer, nil))
	}
}

// move меняет статус обращения id на key в ядре и перерисовывает кнопки сообщения m. Текст ответа на нажатие и
// ошибка для журнала (отказ ядра по чату — не ошибка: это ответ).
func move(ctx context.Context, kernel *core.Client, api *botapi.Client, m *botapi.Message, id, key string,
	wait time.Duration) (string, error) {
	var moved struct {
		Number string `json:"number"`
	}
	step, cancel := context.WithTimeout(ctx, wait)
	err := kernel.Do(step, http.MethodPut, "/internal/support/"+id+"/status", statusChange{
		Status: strings.ToUpper(key),
		Chat:   strconv.FormatInt(m.Chat.ID, 10),
	}, &moved)
	cancel()
	if err != nil {
		var refusal *core.Error
		switch {
		case errors.As(err, &refusal) && refusal.Status == http.StatusForbidden:
			return elsewhere, nil
		case errors.As(err, &refusal) && refusal.Detail != "":
			return refusal.Detail, fmt.Errorf("поддержка: статус не сменён: %w", err)
		case errors.As(err, &refusal):
			return refused, fmt.Errorf("поддержка: статус не сменён: %w", err)
		}
		return unreachable, fmt.Errorf("поддержка: статус не сменён: %w", err)
	}
	// Статус сменён — человеку об этом, даже если кнопки не перерисовались: отказ правки — только в журнал.
	text := "Обращение " + moved.Number + ": " + word(key)
	step, cancel = context.WithTimeout(ctx, wait)
	defer cancel()
	err = api.Call(step, "editMessageReplyMarkup", editMarkup{
		ChatID:      m.Chat.ID,
		MessageID:   m.MessageID,
		ReplyMarkup: keyboard(id, key),
	}, nil)
	if notModified(err) {
		// Ту же кнопку нажали второй раз: кнопки уже такие, Telegram отвечает 400 — это не сбой.
		err = nil
	}
	return text, err
}

// notModified — отказ Telegram «message is not modified»: новые кнопки те же, что у сообщения.
func notModified(err error) bool {
	var refusal *botapi.Error
	return errors.As(err, &refusal) && refusal.Code == http.StatusBadRequest &&
		strings.Contains(refusal.Description, "message is not modified")
}

// statusChange — тело `PUT /internal/support/{id}/status`: статус ядра и чат, где нажали кнопку, строкой.
type statusChange struct {
	Status string `json:"status"`
	Chat   string `json:"chat"`
}

// editMarkup — параметры editMessageReplyMarkup.
type editMarkup struct {
	ChatID      int64                       `json:"chat_id"`
	MessageID   int64                       `json:"message_id"`
	ReplyMarkup botapi.InlineKeyboardMarkup `json:"reply_markup"`
}

// answerCallbackQuery — ответ на нажатие; без текста Telegram просто гасит «часики».
type answerCallbackQuery struct {
	CallbackQueryID string `json:"callback_query_id"`
	Text            string `json:"text,omitempty"`
}
