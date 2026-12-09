package webapp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
)

// fakeTelegram — фальшивый Bot API: getChatMember отвечает по номеру человека из answers (status, тело ответа);
// asked — сколько раз спрашивали о каждом человеке.
type fakeTelegram struct {
	mu      sync.Mutex
	answers map[int64]answer
	asked   map[int64]int
	chats   []int64
}

type answer struct {
	status int
	body   string
}

func member(status string, isMember bool) answer {
	return answer{http.StatusOK, fmt.Sprintf(`{"ok":true,"result":{"status":%q,"is_member":%t,"user":{"id":1,`+
		`"is_bot":false,"first_name":"X"}}}`, status, isMember)}
}

func newTelegram(t *testing.T, answers map[int64]answer) (*fakeTelegram, *botapi.Client) {
	t.Helper()
	fake := &fakeTelegram{answers: answers, asked: map[int64]int{}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/getChatMember") {
			t.Errorf("служба звала %s, ждали только getChatMember", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		var params struct {
			ChatID int64 `json:"chat_id"`
			UserID int64 `json:"user_id"`
		}
		body, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(body, &params); err != nil {
			t.Errorf("параметры getChatMember %s: %v", body, err)
		}
		fake.mu.Lock()
		fake.asked[params.UserID]++
		fake.chats = append(fake.chats, params.ChatID)
		next, ok := fake.answers[params.UserID]
		fake.mu.Unlock()
		if !ok {
			next = answer{http.StatusBadRequest,
				`{"ok":false,"error_code":400,"description":"Bad Request: user not found"}`}
		}
		w.WriteHeader(next.status)
		_, _ = io.WriteString(w, next.body)
	}))
	t.Cleanup(server.Close)
	return fake, botapi.New(server.URL, "123:TEST", server.Client())
}

func (f *fakeTelegram) times(user int64) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.asked[user]
}

// clock — часы теста: сдвигаются только руками.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

const chat = -1001234567890

func TestMembershipRoles(t *testing.T) {
	_, api := newTelegram(t, map[int64]answer{
		1: member("creator", false),
		2: member("administrator", false),
		3: member("member", false),
		4: member("restricted", true),
		5: member("restricted", false),
		6: member("left", false),
		7: member("kicked", false),
		// 8 — Telegram его не знает: 400 «user not found».
		9: {http.StatusForbidden, `{"ok":false,"error_code":403,` +
			`"description":"Forbidden: bot was kicked from the supergroup chat"}`},
	})
	m := NewMemberships(api, time.Now)
	want := map[int64]Role{1: RoleAdmin, 2: RoleAdmin, 3: RoleMember, 4: RoleMember, 5: RoleNone, 6: RoleNone,
		7: RoleNone, 8: RoleNone, 9: RoleNone}
	for user := int64(1); user <= 9; user++ {
		role, err := m.Check(t.Context(), chat, user, false)
		if err != nil {
			t.Fatalf("человек %d: %v", user, err)
		}
		if role != want[user] {
			t.Errorf("человек %d: роль %q, ждали %q", user, role, want[user])
		}
	}
}

func TestMembershipCache(t *testing.T) {
	fake, api := newTelegram(t, map[int64]answer{1: member("member", false), 2: member("administrator", false)})
	c := &clock{now: time.Unix(1765300000, 0)}
	m := NewMemberships(api, c.Now)
	ctx := t.Context()

	for range 3 {
		if role, err := m.Check(ctx, chat, 1, false); err != nil || role != RoleMember {
			t.Fatalf("Check = %q, %v; ждали member", role, err)
		}
	}
	if n := fake.times(1); n != 1 {
		t.Fatalf("getChatMember звали %d раз, ждали 1: повтор — из кэша", n)
	}
	// Действие админа — свежий ответ Telegram, а не кэш.
	if role, err := m.Check(ctx, chat, 1, true); err != nil || role != RoleMember {
		t.Fatalf("fresh Check = %q, %v", role, err)
	}
	if n := fake.times(1); n != 2 {
		t.Fatalf("fresh: getChatMember звали %d раз, ждали 2", n)
	}
	// Человека разжаловали, Telegram отвечает иначе: свежий ответ попадает и в кэш.
	fake.mu.Lock()
	fake.answers[1] = member("left", false)
	fake.mu.Unlock()
	if role, _ := m.Check(ctx, chat, 1, true); role != RoleNone {
		t.Fatalf("fresh после выхода = %q, ждали none", role)
	}
	if role, _ := m.Check(ctx, chat, 1, false); role != RoleNone || fake.times(1) != 3 {
		t.Fatalf("после свежего ответа кэш = %q (спросов %d), ждали none из кэша", role, fake.times(1))
	}
	// Та же беседа, другой человек, и тот же человек в другой беседе — свои записи.
	if role, _ := m.Check(ctx, chat, 2, false); role != RoleAdmin || fake.times(2) != 1 {
		t.Fatalf("другой человек = %q (спросов %d)", role, fake.times(2))
	}
	if _, _ = m.Check(ctx, chat-1, 2, false); fake.times(2) != 2 {
		t.Fatalf("другая беседа: спросов %d, ждали 2", fake.times(2))
	}
	// Пять минут — и ответ спрашивается снова.
	c.add(CacheFor - time.Second)
	_, _ = m.Check(ctx, chat, 2, false)
	if n := fake.times(2); n != 2 {
		t.Fatalf("до пяти минут: спросов %d, ждали 2", n)
	}
	c.add(2 * time.Second)
	_, _ = m.Check(ctx, chat, 2, false)
	if n := fake.times(2); n != 3 {
		t.Fatalf("после пяти минут: спросов %d, ждали 3", n)
	}
}

func TestMembershipRefusalIsNotCached(t *testing.T) {
	// Отказ Telegram («user not found», бота убрали) — войти нельзя, но и запоминать нечего: следующий вход
	// спросит снова (человек мог как раз вступить в беседу).
	fake, api := newTelegram(t, map[int64]answer{})
	m := NewMemberships(api, time.Now)
	for range 2 {
		if role, err := m.Check(t.Context(), chat, 8, false); err != nil || role != RoleNone {
			t.Fatalf("Check = %q, %v; ждали none без ошибки", role, err)
		}
	}
	if n := fake.times(8); n != 2 {
		t.Fatalf("getChatMember звали %d раз, ждали 2", n)
	}
}

func TestMembershipTelegramDownIsAnError(t *testing.T) {
	// Telegram не ответил по существу (5xx, 429, сеть) — это не «не участник»: ошибка, в кэш не идёт.
	fake, api := newTelegram(t, map[int64]answer{
		1: {http.StatusInternalServerError, `{"ok":false,"error_code":500,"description":"Internal Server Error"}`},
		2: {http.StatusTooManyRequests, `{"ok":false,"error_code":429,` +
			`"description":"Too Many Requests: retry after 7","parameters":{"retry_after":7}}`},
	})
	m := NewMemberships(api, time.Now)
	for _, user := range []int64{1, 2} {
		for range 2 {
			if role, err := m.Check(t.Context(), chat, user, false); err == nil || role != RoleNone {
				t.Fatalf("человек %d: Check = %q, %v; ждали ошибку", user, role, err)
			}
		}
		if n := fake.times(user); n != 2 {
			t.Fatalf("человек %d: спросов %d, ждали 2 — сбой не кэшируется", user, n)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := m.Check(ctx, chat, 3, false); err == nil {
		t.Fatal("отменённый запрос — без ошибки")
	}
}

func TestMembershipCacheIsBounded(t *testing.T) {
	answers := map[int64]answer{}
	for user := int64(1); user <= 40; user++ {
		answers[user] = member("member", false)
	}
	fake, api := newTelegram(t, answers)
	c := &clock{now: time.Unix(1765300000, 0)}
	m := NewMemberships(api, c.Now)
	m.max = 16
	for user := int64(1); user <= 40; user++ {
		c.add(time.Second)
		if _, err := m.Check(t.Context(), chat, user, false); err != nil {
			t.Fatal(err)
		}
		if size := m.size(); size > 16 {
			t.Fatalf("в кэше %d записей, предел 16", size)
		}
	}
	// Вытесняются самые старые: последний помнится, первый — нет.
	_, _ = m.Check(t.Context(), chat, 40, false)
	_, _ = m.Check(t.Context(), chat, 1, false)
	if fake.times(40) != 1 || fake.times(1) != 2 {
		t.Fatalf("спросов: последний %d (ждали 1), первый %d (ждали 2)", fake.times(40), fake.times(1))
	}
}
