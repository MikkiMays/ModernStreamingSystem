package places

// Пауза двери. Учёт беседы зовёт settle на каждом её сообщении, и попытка поставить, поправить или закрепить дверь,
// что Telegram отверг (боту нельзя писать, тема закрыта, закреп запрещён), без паузы повторялась бы на каждом
// сообщении — сотни отказов в час в живой беседе, а неопределённый исход sendMessage (обрыв, срок, 5xx не от Bot
// API) ставил бы на каждом новую видимую дверь. Поэтому после отказа следующая попытка — не раньше паузы.

import (
	"errors"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
)

const (
	// pauseFirst — пауза после первого отказа: событие беседы раньше её дверь не трогает.
	pauseFirst = 10 * time.Minute
	// pauseMax — потолок паузы: с каждым отказом подряд она вдвое длиннее, но не дольше.
	pauseMax = 6 * time.Hour
)

// pauses — паузы дверей по номеру места. Живут в памяти: перезапуск службы их забывает, и это одна лишняя попытка
// на место, а не серия. Безопасны для одновременных вызовов.
type pauses struct {
	mu   sync.Mutex
	list map[string]pause
}

// pause — пауза двери одного места: до какого времени не пытаться, нынешний шаг (удваивается) и неопределённый ли
// исход у последней попытки — sendMessage, что мог и дойти (unsure).
type pause struct {
	until  time.Time
	step   time.Duration
	unsure bool
}

// ready — можно ли пытаться сейчас (now): паузы нет или она вышла.
func (p *pauses) ready(placeID string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return !now.Before(p.list[placeID].until)
}

// left — сколько ещё ждать паузы двери места (0 — паузы нет или она вышла).
func (p *pauses) left(placeID string, now time.Time) time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	return max(p.list[placeID].until.Sub(now), 0)
}

// fail — попытка двери места не удалась (err): пауза pauseFirst, с каждым отказом подряд вдвое, до pauseMax; Telegram
// просит подождать дольше (429, retry_after) — столько. unsure — исход неизвестен: sendMessage мог дойти.
func (p *pauses) fail(placeID string, err error, unsure bool, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.list == nil {
		p.list = map[string]pause{}
	}
	step := min(2*p.list[placeID].step, pauseMax)
	if step == 0 {
		step = pauseFirst
	}
	wait := step
	var refusal *botapi.Error
	if errors.As(err, &refusal) && refusal.RetryAfter > wait {
		wait = refusal.RetryAfter
	}
	p.list[placeID] = pause{until: now.Add(wait), step: step, unsure: unsure}
}

// reset — пауза места забыта: попытка удалась, или беседа начала новую жизнь (бота добавили, группа переехала).
// Следующий отказ начнёт с pauseFirst.
func (p *pauses) reset(placeID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.list, placeID)
}

// forgive — положение бота в беседе сменилось (добавили, повысили, разжаловали): прежний отказ мог уйти вместе с
// прежними правами, и пауза места прощается. Кроме паузы неопределённого исхода: дверь могла встать, и новая
// встала бы второй.
func (p *pauses) forgive(placeID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.list[placeID].unsure {
		delete(p.list, placeID)
	}
}

// uncertain — исход вызова неизвестен: Telegram не ответил (обрыв, срок вызова, ответ не разобран) или ответил 5xx —
// запрос мог и выполниться. Отказ Telegram 4xx — исход известен: не выполнен.
func uncertain(err error) bool {
	var refusal *botapi.Error
	return !errors.As(err, &refusal) || refusal.Code >= 500
}
