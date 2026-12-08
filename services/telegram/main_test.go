package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

func get(t *testing.T, h http.Handler, path string) (int, string) {
	t.Helper()
	recorder := httptest.NewRecorder()
	h.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
	return recorder.Code, recorder.Body.String()
}

func TestHealthIsUpWhenNothingIsDown(t *testing.T) {
	code, body := get(t, handler(prometheus.NewRegistry(), func() string { return "" }), "/health")
	if code != http.StatusOK || strings.TrimSpace(body) != `{"status":"UP"}` {
		t.Fatalf("/health = %d %s, ждали 200 {\"status\":\"UP\"}", code, body)
	}
}

func TestHealthIsDownWithReason(t *testing.T) {
	code, body := get(t, handler(prometheus.NewRegistry(), func() string { return "база" }), "/health")
	if code != http.StatusServiceUnavailable || strings.TrimSpace(body) != `{"status":"DOWN","reason":"база"}` {
		t.Fatalf("/health = %d %s, ждали 503 {\"status\":\"DOWN\",\"reason\":\"база\"}", code, body)
	}
}

func TestMetricsServeTheRegistry(t *testing.T) {
	registry := newRegistry()
	code, body := get(t, handler(registry, func() string { return "" }), "/metrics")
	if code != http.StatusOK || !strings.Contains(body, "go_goroutines") {
		t.Fatalf("/metrics = %d, в ответе нет go_goroutines", code)
	}
}

func TestHealthcheckFollowsTheAnswer(t *testing.T) {
	for status, want := range map[int]int{http.StatusOK: 0, http.StatusServiceUnavailable: 1} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				http.NotFound(w, r)
				return
			}
			w.WriteHeader(status)
		}))
		if got := healthcheck(server.Listener.Addr().String()); got != want {
			t.Errorf("служба ответила %d: healthcheck = %d, ждали %d", status, got, want)
		}
		server.Close()
	}
	// Служба не слушает — тоже нездорова, а не зависание.
	closed, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := closed.Addr().String()
	closed.Close()
	if got := healthcheck(address); got != 1 {
		t.Errorf("служба не слушает: healthcheck = %d, ждали 1", got)
	}
}

func TestHealthcheckAsksThroughLoopback(t *testing.T) {
	for listen, want := range map[string]string{
		"127.0.0.1:18400": "127.0.0.1:18400",
		"0.0.0.0:18400":   "127.0.0.1:18400",
		":18400":          "127.0.0.1:18400",
		"[::]:18400":      "127.0.0.1:18400",
		"10.0.0.5:18400":  "10.0.0.5:18400",
	} {
		if got := loopback(listen); got != want {
			t.Errorf("loopback(%q) = %q, ждали %q", listen, got, want)
		}
	}
}

func TestServeStopsOnCancel(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(ctx, listener, handler(prometheus.NewRegistry(), func() string { return "" })) }()

	response, err := http.Get("http://" + listener.Addr().String() + "/health")
	if err != nil {
		t.Fatalf("служба не отвечает: %v", err)
	}
	io.Copy(io.Discard, response.Body)
	response.Body.Close()

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve после остановки: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("serve не остановился по отмене")
	}
}
