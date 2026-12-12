package webapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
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
	})
	m := NewMemberships(api, time.Now)
	want := map[int64]Role{1: RoleAdmin, 2: RoleAdmin, 3: RoleMember, 4: RoleMember, 5: RoleNone, 6: RoleNone,
		7: RoleNone, 8: RoleNone}
	for user := int64(1); user <= 8; user++ {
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
	// Человек вышел, Telegram отвечает иначе: свежий ответ сменяет в кэше прежнего «участника», а «никто» не
	// помнится — следующий вход снова спрашивает Telegram, а не отвечает старым «участником».
	fake.mu.Lock()
	fake.answers[1] = member("left", false)
	fake.mu.Unlock()
	if role, _ := m.Check(ctx, chat, 1, true); role != RoleNone {
		t.Fatalf("fresh после выхода = %q, ждали none", role)
	}
	if role, _ := m.Check(ctx, chat, 1, false); role != RoleNone || fake.times(1) != 4 {
		t.Fatalf("после свежего «никто»: %q (спросов %d), ждали none новым спросом", role, fake.times(1))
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

func TestMembershipNoneIsNotCached(t *testing.T) {
	// Пересланная дверь у не-участника: «никто» (вышел, исключён, ещё не вступал). Человек вступает в беседу — та же
	// дверь пускает сразу, без пяти минут ожидания: «никто» не помнится. Исключённого от вышедшего getChatMember
	// надёжно не отличает, поэтому не помнится никакой «никто»; спросы держит предел на человека (он стоит до Check).
	fake, api := newTelegram(t, map[int64]answer{1: member("left", false), 2: member("kicked", false),
		3: member("restricted", false)})
	c := &clock{now: time.Unix(1765300000, 0)}
	m := NewMemberships(api, c.Now)
	ctx := t.Context()
	for user := int64(1); user <= 3; user++ {
		if role, err := m.Check(ctx, chat, user, false); err != nil || role != RoleNone {
			t.Fatalf("человек %d: %q, %v; ждали none", user, role, err)
		}
		fake.mu.Lock()
		fake.answers[user] = member("member", false)
		fake.mu.Unlock()
		c.add(time.Second)
		if role, err := m.Check(ctx, chat, user, false); err != nil || role != RoleMember {
			t.Fatalf("человек %d вступил: %q, %v; ждали member сразу", user, role, err)
		}
		if n := fake.times(user); n != 2 {
			t.Fatalf("человек %d: спросов %d, ждали 2", user, n)
		}
		// Участник — по-прежнему из кэша.
		if role, _ := m.Check(ctx, chat, user, false); role != RoleMember || fake.times(user) != 2 {
			t.Fatalf("человек %d: участник не из кэша (%q, спросов %d)", user, role, fake.times(user))
		}
	}
}

func TestMembershipStaleMemberDoesNotOutliveFreshNone(t *testing.T) {
	// Несвежий спрос начался раньше и принесёт «участник», свежий — позже и ответил «никто» (человека исключили).
	// Поздний старый ответ не должен лечь в кэш поверх свежего «никто»: иначе исключённый входил бы ещё пять минут.
	var calls atomic.Int32
	release := make(chan struct{})
	m := NewMemberships(callerFunc(func(_ context.Context, _ string, _, out any) error {
		if calls.Add(1) == 1 {
			<-release
			answerAs(out, "member")
			return nil
		}
		answerAs(out, "kicked")
		return nil
	}), time.Now)

	slow := make(chan Role, 1)
	go func() {
		role, _ := m.Check(t.Context(), chat, 1, false)
		slow <- role
	}()
	waitFor(t, "медленный спрос", func() bool { return calls.Load() == 1 })
	if role, err := m.Check(t.Context(), chat, 1, true); err != nil || role != RoleNone {
		t.Fatalf("свежий: %q, %v; ждали none", role, err)
	}
	close(release)
	if role := <-slow; role != RoleMember {
		t.Fatalf("медленный получил %q, ждали свой ответ member", role)
	}
	if role, err := m.Check(t.Context(), chat, 1, false); err != nil || role != RoleNone || calls.Load() != 3 {
		t.Fatalf("после позднего ответа: %q, %v, спросов %d; ждали none новым спросом", role, err, calls.Load())
	}
}

func TestMembershipRefusalIsNotCached(t *testing.T) {
	// Отказ Telegram «user not found» — войти нельзя, но и запоминать нечего: следующий вход спросит снова (человек
	// мог как раз вступить в беседу).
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
	// Telegram не ответил по существу (5xx, 429 без retry_after, сеть) — это не «не участник»: ошибка, в кэш не идёт.
	// 429 с retry_after — пауза спросов (TestMembershipRetryAfterPausesAsks).
	fake, api := newTelegram(t, map[int64]answer{
		1: {http.StatusInternalServerError, `{"ok":false,"error_code":500,"description":"Internal Server Error"}`},
		2: {http.StatusTooManyRequests, `{"ok":false,"error_code":429,"description":"Too Many Requests"}`},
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

// countingBudget — бюджет спросов: пускает первые allow, дальше — отказ с wait; chats — беседы всех Take.
type countingBudget struct {
	mu    sync.Mutex
	allow int
	wait  time.Duration
	chats []int64
}

func (b *countingBudget) Take(chatID int64, _ time.Time) (bool, time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.chats = append(b.chats, chatID)
	if len(b.chats) > b.allow {
		return false, b.wait
	}
	return true, 0
}

func (b *countingBudget) taken() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.chats)
}

func TestMembershipBudget(t *testing.T) {
	// SEC-007: бюджет тратит только настоящий getChatMember. Ответ из кэша и ожидание чужого спроса — даром; бюджет
	// отказал — BusyError с его ожиданием, Telegram не спрошен, а роль из кэша отвечается и без бюджета.
	fake, api := newTelegram(t, map[int64]answer{1: member("member", false), 2: member("member", false)})
	c := &clock{now: time.Unix(1765300000, 0)}
	m := NewMemberships(api, c.Now)
	budget := &countingBudget{allow: 1, wait: 2 * time.Second}
	m.Limit(budget)
	ctx := t.Context()
	if role, err := m.Check(ctx, chat, 1, false); err != nil || role != RoleMember {
		t.Fatalf("первый спрос: %q, %v", role, err)
	}
	if budget.taken() != 1 || budget.chats[0] != chat {
		t.Fatalf("бюджет спрошен %v, ждали один раз о беседе %d", budget.chats, int64(chat))
	}
	for range 3 {
		if role, err := m.Check(ctx, chat, 1, false); err != nil || role != RoleMember {
			t.Fatalf("из кэша: %q, %v", role, err)
		}
	}
	if budget.taken() != 1 {
		t.Fatalf("ответ из кэша тратил бюджет: %d", budget.taken())
	}
	role, err := m.Check(ctx, chat, 2, false)
	var busy BusyError
	if !errors.As(err, &busy) || busy.RetryAfter != 2*time.Second || role != RoleNone {
		t.Fatalf("за бюджетом: %q, %v; ждали BusyError через 2 с", role, err)
	}
	if n := fake.times(2); n != 0 {
		t.Fatalf("за бюджетом getChatMember звали %d раз", n)
	}
	// Свежий спрос админа — настоящий getChatMember: тоже за бюджетом.
	if _, err := m.Check(ctx, chat, 1, true); !errors.As(err, &busy) {
		t.Fatalf("свежий за бюджетом: %v, ждали BusyError", err)
	}
	if n := fake.times(1); n != 1 {
		t.Fatalf("свежий за бюджетом спросил Telegram: %d", n)
	}

	// Десять вкладок разом: спрос один — и бюджет тратится один раз.
	var asked atomic.Int32
	release := make(chan struct{})
	waiting := NewMemberships(callerFunc(func(_ context.Context, _ string, _, out any) error {
		asked.Add(1)
		<-release
		answerAs(out, "member")
		return nil
	}), time.Now)
	shared := &countingBudget{allow: 1}
	waiting.Limit(shared)
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			if role, err := waiting.Check(ctx, chat, 3, false); err != nil || role != RoleMember {
				t.Errorf("вкладка: %q, %v", role, err)
			}
		})
	}
	waitFor(t, "все ждут один спрос", func() bool { return waiting.waiting(chat, 3) == 10 })
	close(release)
	wg.Wait()
	if asked.Load() != 1 || shared.taken() != 1 {
		t.Fatalf("спросов %d, трат бюджета %d; ждали по одному", asked.Load(), shared.taken())
	}
}

func TestMembershipRetryAfterPausesAsks(t *testing.T) {
	// SEC-007: Telegram ответил 429 с retry_after — спросы getChatMember встают на паузу до now + retry_after (не
	// дольше 5 минут) по всем беседам: промах кэша в паузе — BusyError без вызова, после — снова вызов.
	refusal := func(seconds int) answer {
		return answer{http.StatusTooManyRequests, fmt.Sprintf(`{"ok":false,"error_code":429,`+
			`"description":"Too Many Requests: retry after %d","parameters":{"retry_after":%d}}`, seconds, seconds)}
	}
	fake, api := newTelegram(t, map[int64]answer{1: refusal(7), 2: member("member", false),
		3: refusal(3600), 4: member("administrator", false)})
	c := &clock{now: time.Unix(1765300000, 0)}
	m := NewMemberships(api, c.Now)
	ctx := t.Context()
	role, err := m.Check(ctx, chat, 1, false)
	var busy BusyError
	if !errors.As(err, &busy) || busy.RetryAfter != 7*time.Second || role != RoleNone {
		t.Fatalf("429: %q, %v; ждали BusyError через 7 с", role, err)
	}
	c.add(6 * time.Second)
	for _, other := range []int64{chat, chat - 1} {
		if _, err := m.Check(ctx, other, 2, false); !errors.As(err, &busy) || busy.RetryAfter != time.Second {
			t.Fatalf("в паузе, беседа %d: %v; ждали BusyError через 1 с", other, err)
		}
	}
	if _, err := m.Check(ctx, chat, 2, true); !errors.As(err, &busy) {
		t.Fatalf("свежий в паузе: %v, ждали BusyError", err)
	}
	if n := fake.times(2); n != 0 {
		t.Fatalf("в паузе getChatMember звали %d раз", n)
	}
	c.add(time.Second)
	if role, err := m.Check(ctx, chat, 2, false); err != nil || role != RoleMember || fake.times(2) != 1 {
		t.Fatalf("после паузы: %q, %v, спросов %d; ждали member одним спросом", role, err, fake.times(2))
	}
	// Пауза — не дольше 5 минут, даже если Telegram велел ждать час.
	if _, err := m.Check(ctx, chat, 3, false); !errors.As(err, &busy) || busy.RetryAfter != 5*time.Minute {
		t.Fatalf("429 на час: %v; ждали BusyError через 5 минут", err)
	}
	c.add(5*time.Minute - time.Second)
	if _, err := m.Check(ctx, chat, 4, false); !errors.As(err, &busy) || fake.times(4) != 0 {
		t.Fatalf("до конца паузы: %v, спросов %d", err, fake.times(4))
	}
	c.add(time.Second)
	if role, err := m.Check(ctx, chat, 4, false); err != nil || role != RoleAdmin || fake.times(4) != 1 {
		t.Fatalf("через 5 минут: %q, %v, спросов %d", role, err, fake.times(4))
	}
	// Участник из кэша отвечается и в паузе.
	if _, err := m.Check(ctx, chat, 3, false); !errors.As(err, &busy) {
		t.Fatalf("второй 429: %v", err)
	}
	if role, err := m.Check(ctx, chat, 4, false); err != nil || role != RoleAdmin || fake.times(4) != 1 {
		t.Fatalf("из кэша в паузе: %q, %v, спросов %d", role, err, fake.times(4))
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

func TestMembershipPlaceGone(t *testing.T) {
	// Бота убрали из беседы (403) или беседы под этим номером больше нет (400: не найдена, стала супергруппой) —
	// это не «не участник»: место ушло, ошибка ErrPlaceGone, и в кэш она не идёт (бота могут вернуть). «Такого
	// человека нет» (400 про участника) — по-прежнему RoleNone без ошибки.
	refusal := func(code int, description string) answer {
		return answer{code, fmt.Sprintf(`{"ok":false,"error_code":%d,"description":%q}`, code, description)}
	}
	fake, api := newTelegram(t, map[int64]answer{
		1: refusal(403, "Forbidden: bot was kicked from the supergroup chat"),
		2: refusal(403, "Forbidden: bot is not a member of the group chat"),
		3: refusal(400, "Bad Request: chat not found"),
		4: {http.StatusBadRequest, `{"ok":false,"error_code":400,"description":"Bad Request: group chat was ` +
			`upgraded to a supergroup chat","parameters":{"migrate_to_chat_id":-1001234567891}}`},
		5: refusal(400, "Bad Request: user not found"),
		6: refusal(400, "Bad Request: PARTICIPANT_ID_INVALID"),
		7: refusal(400, "Bad Request: member not found"),
	})
	m := NewMemberships(api, time.Now)
	for user := int64(1); user <= 7; user++ {
		for range 2 {
			role, err := m.Check(t.Context(), chat, user, false)
			gone := user <= 4
			if gone && (!errors.Is(err, ErrPlaceGone) || role != RoleNone) {
				t.Errorf("человек %d: %q, %v; ждали ErrPlaceGone", user, role, err)
			}
			if !gone && (err != nil || role != RoleNone) {
				t.Errorf("человек %d: %q, %v; ждали none без ошибки", user, role, err)
			}
		}
		if n := fake.times(user); n != 2 {
			t.Errorf("человек %d: спросов %d, ждали 2 — отказ не кэшируется", user, n)
		}
	}
}

// callerFunc — Bot API одной функцией: тесты сами решают, когда и что он ответит.
type callerFunc func(ctx context.Context, method string, params, out any) error

func (f callerFunc) Call(ctx context.Context, method string, params, out any) error {
	return f(ctx, method, params, out)
}

// answerAs кладёт в out ответ getChatMember со статусом status.
func answerAs(out any, status string) {
	*(out.(*botapi.ChatMember)) = botapi.ChatMember{Status: status}
}

// waitFor ждёт, пока cond не станет правдой (не дольше 5 с).
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("не дождались: %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestMembershipConcurrentMissesAskOnce(t *testing.T) {
	// Десять вкладок одного человека открыли дверь разом: промах кэша у всех, а getChatMember — один. Тот, кто
	// спросил первым, ушёл (закрыл Mini App) — остальные всё равно получают ответ.
	var asked atomic.Int32
	release := make(chan struct{})
	m := NewMemberships(callerFunc(func(ctx context.Context, _ string, _, out any) error {
		asked.Add(1)
		select {
		case <-release:
		case <-ctx.Done():
			// Как botapi.Client: отменённый запрос обрывается.
			return ctx.Err()
		}
		answerAs(out, "member")
		return nil
	}), time.Now)

	first, leave := context.WithCancel(t.Context())
	firstDone := make(chan error, 1)
	go func() {
		_, err := m.Check(first, chat, 1, false)
		firstDone <- err
	}()
	waitFor(t, "первый спрос", func() bool { return asked.Load() == 1 })
	const others = 9
	var wg sync.WaitGroup
	roles := make([]Role, others)
	errs := make([]error, others)
	for i := range others {
		wg.Go(func() { roles[i], errs[i] = m.Check(t.Context(), chat, 1, false) })
	}
	waitFor(t, "все ждут один ответ", func() bool { return m.waiting(chat, 1) == others+1 })
	leave()
	if err := <-firstDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("ушедший первым: %v, ждали context.Canceled", err)
	}
	close(release)
	wg.Wait()
	for i := range others {
		if errs[i] != nil || roles[i] != RoleMember {
			t.Fatalf("вкладка %d: %q, %v; ждали member", i, roles[i], errs[i])
		}
	}
	if n := asked.Load(); n != 1 {
		t.Fatalf("getChatMember звали %d раз, ждали 1", n)
	}
	// Ответ лёг в кэш, хотя спросивший первым ушёл.
	if role, err := m.Check(t.Context(), chat, 1, false); err != nil || role != RoleMember || asked.Load() != 1 {
		t.Fatalf("после ответа: %q, %v, спросов %d; ждали member из кэша", role, err, asked.Load())
	}
}

func TestMembershipStaleAnswerDoesNotOverwrite(t *testing.T) {
	// Несвежий спрос начался раньше (Telegram медлил), свежий — позже и уже записал «админ». Старый ответ
	// («участник») приходит последним, но кэш не перезаписывает: запись свежее того, о чём он спрашивал.
	var calls atomic.Int32
	release := make(chan struct{})
	m := NewMemberships(callerFunc(func(_ context.Context, _ string, _, out any) error {
		if calls.Add(1) == 1 {
			<-release
			answerAs(out, "member")
			return nil
		}
		answerAs(out, "administrator")
		return nil
	}), time.Now)

	slow := make(chan Role, 1)
	go func() {
		role, _ := m.Check(t.Context(), chat, 1, false)
		slow <- role
	}()
	waitFor(t, "медленный спрос", func() bool { return calls.Load() == 1 })
	if role, err := m.Check(t.Context(), chat, 1, true); err != nil || role != RoleAdmin {
		t.Fatalf("свежий: %q, %v; ждали admin", role, err)
	}
	close(release)
	if role := <-slow; role != RoleMember {
		t.Fatalf("медленный получил %q, ждали свой ответ member", role)
	}
	if role, err := m.Check(t.Context(), chat, 1, false); err != nil || role != RoleAdmin || calls.Load() != 2 {
		t.Fatalf("кэш после позднего ответа: %q, %v, спросов %d; ждали admin из кэша", role, err, calls.Load())
	}
}
