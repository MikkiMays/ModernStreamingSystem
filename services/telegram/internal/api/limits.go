package api

import (
	"context"
	"sync"
	"time"
)

// limitKeys — больше ключей предел не помнит: память контейнера мала. Забытый ключ — как новый: вытесняются сначала
// те, что и так сброшены, потом самые близкие к сбросу.
const limitKeys = 8192

// limiter — предел частоты по ключу (человек, беседа, адрес) в памяти службы: count запросов подряд, дальше — в среднем
// один за window/count (GCRA: «теоретическое время» следующего запроса на ключ). Так «30 за 10 минут» — 30 сразу, потом
// по одному в 20 с; память — одно время на ключ. Перезапуск службы пределы забывает — это одна лишняя серия, не
// бесконечность. Безопасен для одновременных вызовов.
type limiter struct {
	every     time.Duration
	tolerance time.Duration
	max       int

	mu   sync.Mutex
	keys map[string]*bucket
}

// bucket — ключ предела: когда он снова «свободен» (tat), и написано ли в журнал об отказе с прошлого разрешения.
type bucket struct {
	tat    time.Time
	warned bool
}

// newLimiter — предел count запросов за window.
func newLimiter(count int, window time.Duration) *limiter {
	every := window / time.Duration(count)
	return &limiter{every: every, tolerance: every * time.Duration(count-1), max: limitKeys,
		keys: map[string]*bucket{}}
}

// take — можно ли запрос по ключу key в момент now; да — он засчитан. Нет — сколько ждать и первый ли это отказ с
// прошлого разрешения (в журнал — только он: шумный клиент журнал не заливает).
func (l *limiter) take(key string, now time.Time) (ok bool, wait time.Duration, first bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.keys[key]
	tat := now
	if b != nil && b.tat.After(now) {
		tat = b.tat
	}
	if ahead := tat.Sub(now); ahead > l.tolerance {
		first = !b.warned
		b.warned = true
		return false, ahead - l.tolerance, first
	}
	if b == nil {
		l.evict(now)
		b = &bucket{}
		l.keys[key] = b
	}
	b.tat, b.warned = tat.Add(l.every), false
	return true, 0, false
}

// evict освобождает место под новый ключ, если ключей уже max: уходят сброшенные (их время прошло — они как новые),
// а если таких нет, — ключ, что сбросится раньше всех.
func (l *limiter) evict(now time.Time) {
	if len(l.keys) < l.max {
		return
	}
	for key, b := range l.keys {
		if !b.tat.After(now) {
			delete(l.keys, key)
		}
	}
	for len(l.keys) >= l.max {
		var soonest string
		first := true
		for key, b := range l.keys {
			if first || b.tat.Before(l.keys[soonest].tat) {
				soonest, first = key, false
			}
		}
		delete(l.keys, soonest)
	}
}

// size — сколько ключей помнит предел (тесты).
func (l *limiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.keys)
}

// keyLocks — замки по ключу (номер места): создание встречи места идёт по одному, и второй админ, нажавший «Создать»
// одновременно, видит уже привязанную встречу, а не создаёт вторую. Замок держится, пока работа идёт; ключей столько,
// сколько создают сейчас.
type keyLocks struct {
	mu   sync.Mutex
	held map[string]chan struct{}
}

// lock берёт замок key, ожидая, пока его отпустят, — не дольше ctx. unlock отпускает его.
func (k *keyLocks) lock(ctx context.Context, key string) (unlock func(), err error) {
	for {
		k.mu.Lock()
		if k.held == nil {
			k.held = map[string]chan struct{}{}
		}
		busy, taken := k.held[key]
		if !taken {
			released := make(chan struct{})
			k.held[key] = released
			k.mu.Unlock()
			return func() {
				k.mu.Lock()
				delete(k.held, key)
				k.mu.Unlock()
				close(released)
			}, nil
		}
		k.mu.Unlock()
		select {
		case <-busy:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}
