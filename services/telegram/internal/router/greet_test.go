package router

import (
	"io"
	"net/http"
	"net/http/httptest"
	"path"
	"strings"
	"sync"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
)

func TestWelcomeCard(t *testing.T) {
	// `/start` в личке — карточка с подписью и кнопками; вторая — номером файла. Telegram карточку отверг — текстом.
	h := newHarness(t, testers())
	st := h.withPlaces(testers())
	var mu sync.Mutex
	var calls []string
	refuse := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, path.Base(r.URL.Path)+" "+string(raw))
		if refuse {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request"}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"result":{"message_id":1,"date":1,"chat":{"id":1,"type":"private"},`+
			`"photo":[{"file_id":"welcome-file"}]}}`)
	}))
	t.Cleanup(server.Close)
	h.router.Cards(cards.New(botapi.New(server.URL, token, server.Client()), st))

	for range 2 {
		if err := h.handle(private("/start", tester)); err != nil {
			t.Fatal(err)
		}
	}
	if len(calls) != 2 || !strings.Contains(calls[0], `filename="welcome-ru.jpg"`) ||
		!strings.Contains(calls[0], "Привет! Это Cord") || !strings.Contains(calls[0], addToGroup[:40]) ||
		!strings.Contains(calls[1], `"photo":"welcome-file"`) {
		t.Fatalf("карточка приветствия: %.300q", calls)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("кроме карточки ушло %q", got)
	}
	refuse = true
	if err := h.handle(private("/start", tester)); err != nil {
		t.Fatal(err)
	}
	want := welcomeAdd(tester.ID, welcomeRU, "Открыть Cord", "Добавить Cord в беседу")
	if got := h.take(); len(got) != 1 || got[0] != want {
		t.Fatalf("без карточки: %q", got)
	}
}
