package places

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
)

func TestPauseDoublesUpToCap(t *testing.T) {
	// Отказ подряд — пауза 10 мин, вдвое с каждым, не дольше 6 ч. Паузы мест друг другу не мешают; удачная попытка
	// (reset) — снова с 10 мин.
	var p pauses
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	refused := &botapi.Error{Method: "sendMessage", Code: 400, Description: "Bad Request: TOPIC_CLOSED"}
	for i, step := range []time.Duration{10 * time.Minute, 20 * time.Minute, 40 * time.Minute, 80 * time.Minute,
		160 * time.Minute, 320 * time.Minute, 6 * time.Hour, 6 * time.Hour} {
		if !p.ready("pA", now) {
			t.Fatalf("отказ %d: пауза не вышла к сроку", i+1)
		}
		p.fail("pA", refused, false, now)
		if p.ready("pA", now.Add(step-time.Second)) || !p.ready("pA", now.Add(step)) {
			t.Fatalf("отказ %d: пауза не %s", i+1, step)
		}
		if !p.ready("pB", now) {
			t.Fatalf("отказ %d: пауза одного места задела другое", i+1)
		}
		now = now.Add(step)
	}
	p.reset("pA")
	p.fail("pA", refused, false, now)
	if p.ready("pA", now.Add(10*time.Minute-time.Second)) || !p.ready("pA", now.Add(10*time.Minute)) {
		t.Fatal("после reset пауза не 10 мин")
	}
}

func TestPauseRetryAfter(t *testing.T) {
	// 429: не раньше retry_after, но и не раньше обычной паузы.
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		retryAfter, want time.Duration
	}{
		{2 * time.Hour, 2 * time.Hour},
		{5 * time.Second, 10 * time.Minute},
	} {
		var p pauses
		p.fail("pA", &botapi.Error{Method: "pinChatMessage", Code: 429, RetryAfter: c.retryAfter}, false, now)
		if p.ready("pA", now.Add(c.want-time.Second)) || !p.ready("pA", now.Add(c.want)) {
			t.Fatalf("retry_after %s: пауза не %s", c.retryAfter, c.want)
		}
	}
}

func TestPauseForgive(t *testing.T) {
	// Смена прав прощает паузу отказа, но не паузу неопределённого исхода: дверь могла встать.
	var p pauses
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	p.fail("pA", &botapi.Error{Method: "sendMessage", Code: 403}, false, now)
	p.forgive("pA")
	if !p.ready("pA", now) {
		t.Fatal("пауза отказа не прощена")
	}
	p.fail("pA", errors.New("telegram: sendMessage — соединение оборвано"), true, now)
	p.forgive("pA")
	if p.ready("pA", now) {
		t.Fatal("пауза неопределённого исхода прощена")
	}
}

func TestUncertain(t *testing.T) {
	for _, c := range []struct {
		err  error
		want bool
	}{
		{errors.New("telegram: sendMessage — тайм-аут"), true},
		{fmt.Errorf("telegram: sendMessage прерван: %w", context.DeadlineExceeded), true},
		{&botapi.Error{Method: "sendMessage", Code: 502, Description: "Bad Gateway, ответ не от Bot API"}, true},
		{&botapi.Error{Method: "sendMessage", Code: 500, Description: "Internal Server Error"}, true},
		{&botapi.Error{Method: "sendMessage", Code: 400, Description: "Bad Request: TOPIC_CLOSED"}, false},
		{&botapi.Error{Method: "sendMessage", Code: 429, RetryAfter: time.Second}, false},
	} {
		if got := uncertain(c.err); got != c.want {
			t.Errorf("uncertain(%v) = %v; ждали %v", c.err, got, c.want)
		}
	}
}
