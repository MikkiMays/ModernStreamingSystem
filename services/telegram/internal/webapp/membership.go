package webapp

import (
	"context"
	"errors"
	"fmt"
	"net/http"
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
	// CacheFor — сколько помнится ответ getChatMember (spec §6): перезагрузка Mini App и вход за входом не стоят
	// запроса к Telegram, а вышедший из беседы теряет вход не позже чем через пять минут.
	CacheFor = 5 * time.Minute
	// cacheMax — больше записей кэш не держит: память контейнера мала, а людей и бесед много.
	cacheMax = 4096
	// askWait — срок одного getChatMember: человек ждёт ответа на экране.
	askWait = 5 * time.Second
)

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

	mu    sync.Mutex
	known map[membership]remembered
}

type membership struct{ chat, user int64 }

type remembered struct {
	role  Role
	until time.Time
}

// NewMemberships — членство через api; now — часы (time.Now в службе).
func NewMemberships(api Caller, now func() time.Time) *Memberships {
	return &Memberships{api: api, now: now, max: cacheMax, known: map[membership]remembered{}}
}

// Check — роль человека userID в беседе chatID: `creator` и `administrator` — RoleAdmin; `member` и `restricted`,
// который сейчас в беседе (`is_member`), — RoleMember; прочие — RoleNone. fresh — спросить Telegram мимо кэша: для
// действий админа (создать встречу, отвязать) права должны быть сегодняшними; свежий ответ кэш тоже обновляет.
//
// Отказ Telegram по существу (400 «user not found», 403 — бота убрали из беседы) — RoleNone без ошибки и без записи в
// кэш: войти нельзя, но человек мог как раз вступить. Telegram не ответил по существу (сеть, 429, 5xx) — ошибка:
// это не «не участник».
func (m *Memberships) Check(ctx context.Context, chatID, userID int64, fresh bool) (Role, error) {
	key := membership{chatID, userID}
	if !fresh {
		m.mu.Lock()
		known, ok := m.known[key]
		m.mu.Unlock()
		if ok && m.now().Before(known.until) {
			return known.role, nil
		}
	}
	ask, cancel := context.WithTimeout(ctx, askWait)
	defer cancel()
	var member botapi.ChatMember
	err := m.api.Call(ask, "getChatMember", map[string]int64{"chat_id": chatID, "user_id": userID}, &member)
	var refusal *botapi.Error
	if errors.As(err, &refusal) && (refusal.Code == http.StatusBadRequest || refusal.Code == http.StatusForbidden) {
		return RoleNone, nil
	}
	if err != nil {
		return RoleNone, fmt.Errorf("членство: %w", err)
	}
	role := roleOf(member)
	m.remember(key, role)
	return role, nil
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

// remember кладёт ответ в кэш на CacheFor. Кэш полон — сначала уходят истёкшие записи, а если их нет, — те, что
// истекают раньше всех (самые старые ответы).
func (m *Memberships) remember(key membership, role Role) {
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.known[key]; !ok && len(m.known) >= m.max {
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
	m.known[key] = remembered{role: role, until: now.Add(CacheFor)}
}

// size — сколько записей в кэше (тесты).
func (m *Memberships) size() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.known)
}
