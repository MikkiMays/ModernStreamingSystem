// Command cord-telegram — служба Cord в Telegram: бот `@cord_online_bot`, своя схема `telegram` в общей
// Postgres, пересылка обращений поддержки. Наружу — только `/health` и `/metrics` на петле.
//
//   - `cord-telegram` (или `cord-telegram serve`) — служба: слушает TELEGRAM_LISTEN (по умолчанию 127.0.0.1:18400);
//   - `cord-telegram healthcheck` — проверка здоровья для compose (в образе нет ни оболочки, ни wget).
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
)

// stopGrace — сколько при остановке ждать идущие запросы: compose даёт службе 20 с до SIGKILL, остаток —
// на чистый выход.
const stopGrace = 15 * time.Second

func main() {
	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	switch command {
	case "serve":
		os.Exit(run())
	case "healthcheck":
		listen := strings.TrimSpace(os.Getenv("TELEGRAM_LISTEN"))
		if listen == "" {
			listen = config.DefaultListen
		}
		os.Exit(healthcheck(loopback(listen)))
	default:
		fmt.Fprintf(os.Stderr, "неизвестная команда «%s»: есть serve, healthcheck\n", command)
		os.Exit(2)
	}
}

// run — служба до SIGTERM. Журнал — JSON; токен, INTERNAL_SECRET и адрес базы в него не пишутся.
func run() int {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		slog.Error("настройки не прочитаны", "error", err.Error())
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()

	listener, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		slog.Error("не слушается адрес /health", "listen", cfg.Listen, "error", err.Error())
		return 1
	}
	if cfg.Token == "" {
		slog.Warn("токена бота нет: служба отвечает на /health, опроса Telegram нет")
	}
	slog.Info("служба запущена", "listen", listener.Addr().String(), "bot", cfg.Token != "")
	// Пока службе не от чего зависеть, она готова всегда; проверка базы встанет сюда.
	down := func() string { return "" }
	if err := serve(ctx, listener, handler(newRegistry(), down)); err != nil {
		slog.Error("HTTP службы остановился с ошибкой", "error", err.Error())
		return 1
	}
	slog.Info("служба остановлена")
	return 0
}

// newRegistry — свой реестр метрик службы. Память и потоки процесса — рядом с метриками бота: лимит памяти у
// контейнера малый, и рост виден раньше, чем его убьёт OOM.
func newRegistry() *prometheus.Registry {
	registry := prometheus.NewRegistry()
	registry.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)
	return registry
}

// health — ответ `/health`: `{"status":"UP"}` или `{"status":"DOWN","reason":"база"}`.
type health struct {
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// handler — `/health` и `/metrics`. down называет, почему служба не готова; пустая строка — готова.
func handler(registry *prometheus.Registry, down func() string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		answer, code := health{Status: "UP"}, http.StatusOK
		if reason := down(); reason != "" {
			answer, code = health{Status: "DOWN", Reason: reason}, http.StatusServiceUnavailable
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(answer)
	})
	mux.Handle("GET /metrics", promhttp.HandlerFor(registry, promhttp.HandlerOpts{}))
	return mux
}

// serve отвечает на listener до отмены ctx, затем даёт идущим запросам до stopGrace на завершение.
func serve(ctx context.Context, listener net.Listener, h http.Handler) error {
	server := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), stopGrace)
	defer cancel()
	return server.Shutdown(shutdown)
}

// healthcheck спрашивает у работающей службы `/health`: 0 — ответила 200, 1 — иначе или не ответила за 2 с.
func healthcheck(address string) int {
	// Без прокси из окружения: спрашивать нужно саму службу на этой машине.
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{Proxy: nil}}
	response, err := client.Get("http://" + address + "/health")
	if err != nil {
		return 1
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

// loopback — куда стучаться healthcheck: служба, что слушает все адреса (`:18400`, `0.0.0.0:18400`),
// отвечает и на петле.
func loopback(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return listen
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, port)
}
