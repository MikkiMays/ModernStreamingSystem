package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
)

// capable — запрос route с опознанием auth (пусто — без него) и телом body через шлюз; caps — заголовки
// `X-Cord-Caps`, как их прислал клиент человека.
func (w *world) capable(route, auth, body string, caps ...string) answer {
	w.t.Helper()
	r := httptest.NewRequest(http.MethodPost, Prefix+route, strings.NewReader(body))
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", personIP)
	for _, value := range caps {
		r.Header.Add("X-Cord-Caps", value)
	}
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	a := answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}
	_ = json.Unmarshal(rec.Body.Bytes(), &a.body)
	return a
}

// doorCaps — `X-Cord-Caps` запросов calls к двери ядра с окончанием door, по одному списку на запрос.
func doorCaps(calls []coreCall, door string) [][]string {
	out := [][]string{}
	for _, c := range calls {
		if strings.HasSuffix(c.Path, door) {
			out = append(out, c.Header.Values("X-Cord-Caps"))
		}
	}
	return out
}

func TestClientCaps(t *testing.T) {
	// Форма — та же, что у ядра (`access/ClientCaps`): одно значение, до восьми слов [a-z0-9]{1,16} через пробел.
	for _, value := range []string{"e2ee1", "x", "e2ee1 e2ee2", "a b c d e f g h", strings.Repeat("a", 16)} {
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.Header.Set("X-Cord-Caps", value)
		if got := clientCaps(r); got != value {
			t.Errorf("%q: разобрано %q", value, got)
		}
	}
	for _, value := range []string{"", " ", "E2EE1", "e2ee1 ", " e2ee1", "e2ee1  x", "e2ee1,x", "e2ee-1", "е2ее1",
		"e2ee1\n", "e2ee1\tx", "a b c d e f g h i", strings.Repeat("a", 17)} {
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.Header["X-Cord-Caps"] = []string{value}
		if got := clientCaps(r); got != "" {
			t.Errorf("%q: разобрано %q, ждали пусто", value, got)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	if got := clientCaps(r); got != "" {
		t.Errorf("без заголовка: %q", got)
	}
	r.Header["X-Cord-Caps"] = []string{"e2ee1", "e2ee1"}
	if got := clientCaps(r); got != "" {
		t.Errorf("два заголовка: %q", got)
	}
}

func TestCapsReachTheCoreDoors(t *testing.T) {
	// Ядро видит запрос службы, а не браузера: умения клиента человека оно узнаёт только от неё — на создании встречи
	// места, входе личностью и входе гостя. Нет заголовка или он не по форме — у ядра его нет.
	for _, c := range []struct {
		name string
		sent []string
		want []string
	}{
		{"умеет шифровать", []string{"e2ee1"}, []string{"e2ee1"}},
		{"несколько умений", []string{"e2ee1 e2ee2"}, []string{"e2ee1 e2ee2"}},
		{"без заголовка", nil, nil},
		{"не по форме", []string{"E2EE1"}, nil},
		{"два заголовка", []string{"e2ee1", "e2ee1"}, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			anna, _ := w.open(annaUser, w.place.ID)
			w.core.take()
			if a := w.capable("app/places/current/meeting", anna, "{}", c.sent...); a.status != http.StatusOK {
				t.Fatalf("создание: %d %s", a.status, a.raw)
			}
			if got := doorCaps(w.core.take(), "/rooms"); len(got) != 1 || !slices.Equal(got[0], c.want) {
				t.Errorf("создание: к ядру ушло %q, ждали %q", got, c.want)
			}

			w = newWorld(t)
			w.guests()
			w.bind(w.place.ID)
			boris, _ := w.open(borisUser, w.place.ID)
			w.core.take()
			if a := w.capable("app/enter", boris, "{}", c.sent...); a.status != http.StatusOK {
				t.Fatalf("вход: %d %s", a.status, a.raw)
			}
			if got := doorCaps(w.core.take(), "/enter"); len(got) != 1 || !slices.Equal(got[0], c.want) {
				t.Errorf("вход: к ядру ушло %q, ждали %q", got, c.want)
			}

			invited := w.invite(boris)
			w.core.take()
			body := mustJSON(map[string]any{"pass": invited.token(), "name": "Олег", "key": guestKey(7)})
			if a := w.capable("passes/enter", "", body, c.sent...); a.status != http.StatusOK {
				t.Fatalf("вход гостя: %d %s", a.status, a.raw)
			}
			if got := doorCaps(w.core.take(), "/guest"); len(got) != 1 || !slices.Equal(got[0], c.want) {
				t.Errorf("вход гостя: к ядру ушло %q, ждали %q", got, c.want)
			}
		})
	}
}

func TestCapsFromTheSite(t *testing.T) {
	// Вход с сайта — та же дверь личности: и во встречу беседы, и во встречу с полки аккаунта.
	s, k, b := signedIn(t)
	s.member()
	s.world.bind(s.place.ID)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle}, meeting(1))
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle, Bound: true})
	k.link(meeting(1))
	s.core.take()
	for _, room := range []string{roomID, room(1)} {
		headers := append(slices.Clone(ownHeaders), "X-Cord-Client: web", "X-Cord-Caps: e2ee1")
		if r := b.send(http.MethodPost, Prefix+"web/enter", `{"room":"`+room+`"}`, headers...); r.status !=
			http.StatusOK {
			t.Fatalf("вход с сайта: %d %s", r.status, r.raw)
		}
		if got := doorCaps(s.core.take(), "/enter"); len(got) != 1 || !slices.Equal(got[0], []string{"e2ee1"}) {
			t.Errorf("вход с сайта: к ядру ушло %q", got)
		}
	}
}

func TestCapsSurviveARepeat(t *testing.T) {
	// Ядро не ответило по существу — повтор несёт и умения: иначе повтор входа в шифрованную встречу был бы отказом.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.core.take()
	var seen int
	w.core.respond(func(coreCall) (int, string) {
		seen++
		if seen == 1 {
			return http.StatusBadGateway, "<html>Bad Gateway</html>"
		}
		return 0, ""
	})
	if a := w.capable("app/enter", token, "{}", "e2ee1"); a.status != http.StatusOK {
		t.Fatalf("вход после сбоя: %d %s", a.status, a.raw)
	}
	got := doorCaps(w.core.take(), "/enter")
	if len(got) != 2 || !slices.Equal(got[0], []string{"e2ee1"}) || !slices.Equal(got[1], []string{"e2ee1"}) {
		t.Fatalf("повтор: к ядру ушло %q", got)
	}
}
