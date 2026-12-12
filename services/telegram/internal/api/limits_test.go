package api

import (
	"context"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestLimiterBurstThenRate(t *testing.T) {
	// «30 за 10 минут»: 30 подряд, тридцать первый — отказ с ожиданием 20 с; через 20 с — ещё один; отказ в журнал —
	// только первый подряд.
	l := newLimiter(30, 10*time.Minute)
	at := now
	for i := range 30 {
		if ok, _, _ := l.take("u:1", at); !ok {
			t.Fatalf("запрос %d отвергнут", i+1)
		}
	}
	ok, wait, first := l.take("u:1", at)
	if ok || wait != 20*time.Second || !first {
		t.Fatalf("31-й: ok %v, ждать %s, первый %v; ждали отказ, 20 с, первый", ok, wait, first)
	}
	if ok, _, first := l.take("u:1", at.Add(time.Second)); ok || first {
		t.Fatalf("32-й: ok %v, первый %v; ждали отказ не первый", ok, first)
	}
	if ok, _, _ := l.take("u:2", at); !ok {
		t.Fatal("другой ключ — свой предел")
	}
	if ok, _, _ := l.take("u:1", at.Add(20*time.Second)); !ok {
		t.Fatal("через 20 с — можно")
	}
	if ok, _, first := l.take("u:1", at.Add(20*time.Second)); ok || !first {
		t.Fatalf("после разрешения отказ снова первый: ok %v, первый %v", ok, first)
	}
	// Через 10 минут тишины — снова 30 подряд.
	later := at.Add(31 * time.Minute)
	for i := range 30 {
		if ok, _, _ := l.take("u:1", later); !ok {
			t.Fatalf("после тишины запрос %d отвергнут", i+1)
		}
	}
}

func TestLimiterIsBounded(t *testing.T) {
	l := newLimiter(5, time.Hour)
	l.max = 16
	for i := range 100 {
		l.take("k"+strconv.Itoa(i), now.Add(time.Duration(i)*time.Second))
		if l.size() > 16 {
			t.Fatalf("ключей %d, предел 16", l.size())
		}
	}
	// Последний ключ помнится: его пятый запрос — ещё можно, шестой — нет.
	key := "k99"
	at := now.Add(99 * time.Second)
	for range 4 {
		l.take(key, at)
	}
	if ok, _, _ := l.take(key, at); ok {
		t.Fatal("последний ключ забыт")
	}
}

func TestKeyLocksOneAtATime(t *testing.T) {
	var locks keyLocks
	unlock, err := locks.lock(t.Context(), "p1")
	if err != nil {
		t.Fatal(err)
	}
	// Другой ключ — свой замок.
	other, err := locks.lock(t.Context(), "p2")
	if err != nil {
		t.Fatal(err)
	}
	other()
	var got atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		second, err := locks.lock(t.Context(), "p1")
		if err == nil {
			got.Store(true)
			second()
		}
	}()
	time.Sleep(20 * time.Millisecond)
	if got.Load() {
		t.Fatal("второй взял занятый замок")
	}
	unlock()
	<-done
	if !got.Load() {
		t.Fatal("второй не дождался замка")
	}
	// Ожидание кончается вместе с запросом.
	unlock, _ = locks.lock(t.Context(), "p1")
	defer unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	if _, err := locks.lock(ctx, "p1"); err == nil {
		t.Fatal("замок взят, хотя занят")
	}
}
