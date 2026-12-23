package api

import (
	"context"
	"net/netip"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// limitKeys — больше ключей предел не помнит: память контейнера мала. Забытый ключ — как новый: вытесняются сначала
// те, что и так сброшены, потом самые близкие к сбросу.
const limitKeys = 8192

// evictProbe — сколько ключей смотрит вытеснение (аудит SEC-006): не всю карту под замком — иначе у предела ключей
// каждый новый адрес стоил бы прохода по 8192 ключам, — а горсть подряд в порядке обхода карты (в Go он случайный).
// Цена — уходит не самый близкий к сбросу ключ из всех, а из горсти: забытый ключ — как новый, одна лишняя серия.
const evictProbe = 64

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
	// probed — сколько ключей просмотрело последнее вытеснение (тесты).
	probed int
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
	return l.check(key, now, true)
}

// peek — как take, но не засчитывая: «можно ли сейчас». Создание встречи спрашивает так предел до ядра, а тратит его
// (take) только созданная встреча (L9). Ключа, которого предел не помнит, peek не заводит.
func (l *limiter) peek(key string, now time.Time) (ok bool, wait time.Duration, first bool) {
	return l.check(key, now, false)
}

// giveBack возвращает один take по ключу key: запрос, которому отказали не из-за человека, предела не тратит (Р-167).
func (l *limiter) giveBack(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if b := l.keys[key]; b != nil {
		b.tat = b.tat.Add(-l.every)
	}
}

// check — take (spend) или peek.
func (l *limiter) check(key string, now time.Time, spend bool) (ok bool, wait time.Duration, first bool) {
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
	if !spend {
		return true, 0, false
	}
	if b == nil {
		l.evict(now)
		b = &bucket{}
		l.keys[key] = b
	}
	b.tat, b.warned = tat.Add(l.every), false
	return true, 0, false
}

// evict освобождает место под новый ключ, если ключей уже max. Смотрит не больше evictProbe ключей: уходят сброшенные
// из них (их время прошло — они как новые), а если таких нет, — тот из них, что сбросится раньше.
func (l *limiter) evict(now time.Time) {
	l.probed = 0
	if len(l.keys) < l.max {
		return
	}
	var soonest string
	var soonestAt time.Time
	freed, found := false, false
	for key, b := range l.keys {
		l.probed++
		switch {
		case !b.tat.After(now):
			delete(l.keys, key)
			freed = true
		case !found || b.tat.Before(soonestAt):
			soonest, soonestAt, found = key, b.tat, true
		}
		if l.probed >= evictProbe {
			break
		}
	}
	if !freed && found {
		delete(l.keys, soonest)
	}
}

// size — сколько ключей помнит предел (тесты).
func (l *limiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.keys)
}

// network — ключ отказов без опознания по адресу человека (аудит SEC-006): IPv4 — сам адрес, IPv6 — его сеть /64 (её
// получает один абонент, и смена адреса в ней — тот же человек; так же считает ядро — ClientAddress.network). Пусто —
// пусто (одна общая корзина запросов без адреса), не адрес — как есть.
func network(address string) string {
	addr, err := netip.ParseAddr(address)
	if err != nil {
		return address
	}
	if addr = addr.Unmap(); addr.Is4() {
		return addr.String()
	}
	return netip.PrefixFrom(addr, 64).Masked().String()
}

// Бюджет getChatMember (аудит SEC-007): номер места знает любой, кто видел дверь, а «никто» не кэшируется — без
// бюджета поток не-участников доводил бы бота до 429 Bot API, и членство не проверялось бы ни у кого. 60 спросов на
// беседу за 30 с (затем 2 в секунду) — большая беседа, открывшая встречу разом, проходит (участники потом в кэше 5
// минут); 100 на службу за 5 с (затем 20 в секунду). Цена — в беседе, которую заливают посторонние, новый участник
// видит «Слишком часто» и повторяет; уже вошедшие и другие беседы не страдают.
const (
	asksPerChat    = 60
	asksPerService = 100
)

// AskBudget — бюджет спросов getChatMember службы: беседа и служба вместе (webapp.Memberships.Limit).
func AskBudget() webapp.Budget {
	return &askBudget{chats: newLimiter(asksPerChat, 30*time.Second), all: newLimiter(asksPerService, 5*time.Second)}
}

// askBudget — два предела разом: спрос проходит, только если есть место и у беседы, и у службы, и тратит оба; отказ
// одного не тратит другой. Безопасен для одновременных вызовов.
type askBudget struct {
	mu         sync.Mutex
	chats, all *limiter
}

// Take — можно ли спросить Telegram о беседе chatID сейчас; да — спрос засчитан. Нет — сколько ждать.
func (b *askBudget) Take(chatID int64, now time.Time) (bool, time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	key := chatKey(chatID)
	chatOK, chatWait, _ := b.chats.peek(key, now)
	allOK, allWait, _ := b.all.peek("all", now)
	if !chatOK || !allOK {
		return false, max(chatWait, allWait)
	}
	b.chats.take(key, now)
	b.all.take("all", now)
	return true, 0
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
