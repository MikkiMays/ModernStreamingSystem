package webapp

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
)

// Role — кто человек в беседе для Cord: админ (создатель или администратор беседы), участник или никто.
type Role string

const (
	RoleNone   Role = "none"
	RoleMember Role = "member"
	RoleAdmin  Role = "admin"
)

const (
	// CacheFor — сколько помнится роль админа или участника (spec §6): перезагрузка Mini App и вход за входом не
	// стоят запроса к Telegram, а вышедший из беседы теряет вход не позже чем через пять минут. «Никто» не помнится
	// вовсе (см. Check).
	CacheFor = 5 * time.Minute
	// cacheMax — больше записей кэш не держит: память контейнера мала, а людей и бесед много.
	cacheMax = 4096
	// askWait — срок одного getChatMember: человек ждёт ответа на экране.
	askWait = 5 * time.Second
	// pauseMax — дольше этого пауза спросов после 429 Telegram не длится, что бы ни сказал retry_after: Mini App не
	// должен стоять часами из-за одного ответа.
	pauseMax = 5 * time.Minute
)

// ErrPlaceGone — Telegram ответил о беседе, а не о человеке: бота в ней нет (403 — удалили, исключили) или беседы
// под этим номером больше нет (400 — не найдена, стала супергруппой). Это не «не участник», а ушедшее место
// (TG_PLACE_GONE); в кэш не идёт — бота могут вернуть.
var ErrPlaceGone = errors.New("членство: бота нет в беседе или беседы под этим номером нет")

// Budget — бюджет спросов getChatMember (аудит SEC-007; api.AskBudget): можно ли спросить Telegram о беседе chatID в
// момент now; да — спрос засчитан. Нет — сколько ждать.
type Budget interface {
	Take(chatID int64, now time.Time) (ok bool, wait time.Duration)
}

// BusyError — спросить Telegram сейчас нельзя: бюджет спросов исчерпан или Telegram ответил 429 и велел подождать.
// Это не «не участник» и не «Telegram лежит»: человек повторит через RetryAfter.
type BusyError struct {
	RetryAfter time.Duration
}

func (e BusyError) Error() string {
	return fmt.Sprintf("членство: спрашивать Telegram пока нельзя, повтор через %s", e.RetryAfter)
}

// Caller — вызов Bot API (botapi.Client).
type Caller interface {
	Call(ctx context.Context, method string, params, out any) error
}

// Memberships — кто человек в беседе, по getChatMember, с кэшем в памяти службы (номера людей — не на диске).
// Безопасен для одновременных вызовов.
type Memberships struct {
	api Caller
	now func() time.Time
	max int

	mu      sync.Mutex
	known   map[membership]remembered
	flights map[membership]*flight
	// asked — сколько спросов начато: номер спроса — его место во времени, точнее часов (их шаг грубее).
	asked uint64
	// budget — бюджет спросов (nil — без бюджета); pausedUntil — до какого времени Telegram велел не спрашивать (429).
	budget      Budget
	pausedUntil time.Time
}

type membership struct{ chat, user int64 }

// remembered — ответ в кэше: роль, до какого времени помнится и номер спроса, что её принёс.
type remembered struct {
	role  Role
	until time.Time
	asked uint64
}

// flight — getChatMember, что идёт сейчас: промахи кэша по той же паре ждут его, а не спрашивают ещё раз. waiting —
// сколько вызовов Check пришли за его ответом (тесты).
type flight struct {
	done    chan struct{}
	role    Role
	err     error
	waiting int
}

// NewMemberships — членство через api; now — часы (time.Now в службе).
func NewMemberships(api Caller, now func() time.Time) *Memberships {
	return &Memberships{api: api, now: now, max: cacheMax, known: map[membership]remembered{},
		flights: map[membership]*flight{}}
}

// Limit — спросы getChatMember в бюджете b (SEC-007): его тратит только настоящий спрос — не ответ из кэша и не
// ожидание чужого спроса. Промах кэша за бюджетом — BusyError без спроса.
func (m *Memberships) Limit(b Budget) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.budget = b
}

// Check — роль человека userID в беседе chatID: `creator` и `administrator` — RoleAdmin; `member` и `restricted`,
// который сейчас в беседе (`is_member`), — RoleMember; прочие — RoleNone. fresh — спросить Telegram мимо кэша: для
// действий админа (создать встречу, отвязать) права должны быть сегодняшними; свежий ответ кэш тоже обновляет.
//
// RoleNone из кэша не отвечается: обновлений `chat_member` служба не получает, и запомненный «никто» держал бы
// вступившего по пересланной двери у порога до пяти минут. Исключённого от вышедшего getChatMember надёжно не
// отличает — поэтому не помнится никакой «никто»; частые спросы не-участника держит предел на человека, он стоит до
// Check. Запись о «никто» в кэше всё же остаётся — меткой спроса: поздний ответ более раннего спроса («участник»)
// не ложится поверх неё, и исключённый не входит по старому ответу.
//
// Промахи кэша по одной паре (десять вкладок открыли дверь разом) ждут одного getChatMember; fresh не ждёт чужой
// спрос, начатый раньше, а задаёт свой. Спрос идёт не дольше askWait и не обрывается, если ушёл спросивший первым:
// его ответа ждут другие. Ответ ложится в кэш, только если там нет записи более позднего спроса: медленный старый
// ответ не затирает свежий (человека только что сделали админом).
//
// Отказ Telegram «такого участника нет» (400 user not found) — RoleNone без ошибки и без записи в кэш: войти нельзя,
// но человек мог как раз вступить. Отказ о самой беседе (403, прочие 400) — ErrPlaceGone. Telegram не ответил по
// существу (сеть, 429 без retry_after, 5xx) — ошибка: это не «не участник».
//
// Новый спрос (промах кэша, которого не ждёт уже идущий спрос, и fresh) тратит бюджет (Limit); за бюджетом —
// BusyError без спроса. 429 с retry_after ставит паузу всех спросов до now + retry_after (не дольше pauseMax): в паузе
// новый спрос — BusyError, а сам ответ 429 — BusyError на ту же паузу. Ответ из кэша и ожидание идущего спроса — и в
// паузе, и за бюджетом.
func (m *Memberships) Check(ctx context.Context, chatID, userID int64, fresh bool) (Role, error) {
	// Ушедшему ответ не нужен: спрос он не начинает.
	if err := ctx.Err(); err != nil {
		return RoleNone, fmt.Errorf("членство: %w", err)
	}
	key := membership{chatID, userID}
	m.mu.Lock()
	now := m.now()
	if !fresh {
		if known, ok := m.known[key]; ok && known.role != RoleNone && now.Before(known.until) {
			m.mu.Unlock()
			return known.role, nil
		}
	}
	f, ok := m.flights[key]
	if fresh || !ok {
		if wait := m.pausedUntil.Sub(now); wait > 0 {
			m.mu.Unlock()
			return RoleNone, BusyError{RetryAfter: wait}
		}
		if m.budget != nil {
			if allowed, wait := m.budget.Take(chatID, now); !allowed {
				m.mu.Unlock()
				return RoleNone, BusyError{RetryAfter: wait}
			}
		}
		m.asked++
		f = &flight{done: make(chan struct{})}
		m.flights[key] = f
		go m.ask(context.WithoutCancel(ctx), key, f, m.asked)
	}
	f.waiting++
	m.mu.Unlock()
	select {
	case <-f.done:
		return f.role, f.err
	case <-ctx.Done():
		return RoleNone, fmt.Errorf("членство: %w", ctx.Err())
	}
}

// ask — getChatMember для пары key (спрос номер asked): ответ — во flight f и, если он по существу, в кэш.
func (m *Memberships) ask(ctx context.Context, key membership, f *flight, asked uint64) {
	defer close(f.done)
	defer func() {
		m.mu.Lock()
		if m.flights[key] == f {
			delete(m.flights, key)
		}
		m.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(ctx, askWait)
	defer cancel()
	var member botapi.ChatMember
	err := m.api.Call(ctx, "getChatMember", map[string]int64{"chat_id": key.chat, "user_id": key.user}, &member)
	var refusal *botapi.Error
	switch {
	case errors.As(err, &refusal) && refusal.Code == http.StatusTooManyRequests && refusal.RetryAfter > 0:
		f.role, f.err = RoleNone, BusyError{RetryAfter: m.pause(refusal.RetryAfter)}
	case errors.As(err, &refusal) && refusal.Code == http.StatusBadRequest && personUnknown(refusal.Description):
		f.role = RoleNone
	case errors.As(err, &refusal) && (refusal.Code == http.StatusBadRequest || refusal.Code == http.StatusForbidden):
		f.role, f.err = RoleNone, ErrPlaceGone
	case err != nil:
		f.role, f.err = RoleNone, fmt.Errorf("членство: %w", err)
	default:
		f.role = roleOf(member)
		m.remember(key, f.role, asked)
	}
}

// pause ставит паузу спросов на wait от сейчас, не дольше pauseMax (уже стоящую дальнюю — не укорачивает); ответ —
// сколько пауза длится от сейчас.
func (m *Memberships) pause(wait time.Duration) time.Duration {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	if until := now.Add(min(wait, pauseMax)); until.After(m.pausedUntil) {
		m.pausedUntil = until
	}
	return m.pausedUntil.Sub(now)
}

// personUnknown — отказ 400 говорит о человеке, а не о беседе: Telegram его не знает или в беседе его нет («user not
// found», «member not found», PARTICIPANT_ID_INVALID, USER_ID_INVALID; без учёта регистра). Точного текста Bot API не
// обещает; прочие 400 getChatMember — о беседе («chat not found», «group chat was upgraded to a supergroup chat»).
func personUnknown(description string) bool {
	description = strings.ToLower(description)
	for _, about := range []string{"user not found", "member not found", "participant_id_invalid", "user_id_invalid"} {
		if strings.Contains(description, about) {
			return true
		}
	}
	return false
}

// roleOf — роль по ответу getChatMember.
func roleOf(member botapi.ChatMember) Role {
	switch member.Status {
	case "creator", "administrator":
		return RoleAdmin
	}
	if member.InChat() {
		return RoleMember
	}
	return RoleNone
}

// remember кладёт ответ спроса asked в кэш на CacheFor — если там нет записи более позднего спроса. RoleNone тоже
// записывается, но Check им не отвечает: это только метка «свежее этого спроса». Кэш полон — сначала уходят истёкшие
// записи, а если их нет, — те, что истекают раньше всех (самые старые ответы).
func (m *Memberships) remember(key membership, role Role, asked uint64) {
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	known, ok := m.known[key]
	if ok && known.asked > asked {
		return
	}
	if !ok && len(m.known) >= m.max {
		for k, v := range m.known {
			if !now.Before(v.until) {
				delete(m.known, k)
			}
		}
		for len(m.known) >= m.max {
			var oldest membership
			first := true
			for k, v := range m.known {
				if first || v.until.Before(m.known[oldest].until) {
					oldest, first = k, false
				}
			}
			delete(m.known, oldest)
		}
	}
	m.known[key] = remembered{role: role, until: now.Add(CacheFor), asked: asked}
}

// waiting — сколько вызовов Check пришли за ответом идущего спроса о паре (тесты).
func (m *Memberships) waiting(chatID, userID int64) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	if f, ok := m.flights[membership{chatID, userID}]; ok {
		return f.waiting
	}
	return 0
}

// size — сколько записей в кэше (тесты).
func (m *Memberships) size() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.known)
}
