package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// secret — общий образец с ядром (`InternalKeysTest.java`) и `services/tests/test_keys.py`; serviceKey — ключ
// службы, который ядро ждёт в X-Service-Secret для этого секрета.
const (
	secret     = "a-test-internal-secret-of-32-chars"
	serviceKey = "0VpQEjXyrY1j1PlleKmCpXUw0obr6f_ZvOULDAArni4"
)

func TestCoreSendsServiceKeyAndParsesRefusal(t *testing.T) {
	var seen http.Header
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Clone()
		// Отказ ядра — ProblemDetail (RFC 7807) с полем code, как его пишет `ApiErrors`.
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"type":"about:blank","title":"Conflict","status":409,"detail":"d","code":"X"}`)
	}))
	defer core.Close()

	err := New(core.URL, secret, nil).Do(context.Background(), http.MethodGet, "/internal/support/outbox", nil, nil)

	if got := seen.Get("X-Service-Secret"); got != serviceKey {
		t.Errorf("X-Service-Secret = %q, ядро ждёт ключ службы %q", got, serviceKey)
	}
	// Шлюзовой заголовок служба не шлёт, а сам секрет не уходит ни в одном заголовке.
	if seen.Get("X-Internal-Secret") != "" {
		t.Error("служба прислала X-Internal-Secret — это заголовок шлюза")
	}
	for name, values := range seen {
		for _, value := range values {
			if strings.Contains(value, secret) {
				t.Errorf("сам секрет ушёл к ядру в заголовке %s", name)
			}
		}
	}
	var refusal *Error
	if !errors.As(err, &refusal) {
		t.Fatalf("ошибка = %v, ждали *core.Error", err)
	}
	if want := (Error{Status: 409, Code: "X", Detail: "d"}); *refusal != want {
		t.Fatalf("отказ = %+v, ждали %+v", *refusal, want)
	}
	for _, leak := range []string{secret, serviceKey} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("секрет или ключ попал в текст ошибки: %s", err)
		}
	}
}

func TestCoreSendsAndReadsJSON(t *testing.T) {
	type status struct {
		Status string `json:"status"`
		Chat   int64  `json:"chat"`
	}
	var method, path, contentType string
	var got status
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method, path, contentType = r.Method, r.URL.Path, r.Header.Get("Content-Type")
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = io.WriteString(w, `{"number":7,"status":"DONE"}`)
	}))
	defer core.Close()

	var answer struct {
		Number int `json:"number"`
	}
	// Косая черта в конце CORE_URL не удваивается в пути.
	client := New(core.URL+"/", secret, core.Client())
	err := client.Do(context.Background(), http.MethodPut, "/internal/support/1/status", status{"DONE", -100}, &answer)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	if method != http.MethodPut || path != "/internal/support/1/status" {
		t.Errorf("запрос %s %s, ждали PUT /internal/support/1/status", method, path)
	}
	if contentType != "application/json" || got != (status{"DONE", -100}) {
		t.Errorf("тело %+v с типом %q, ждали JSON {DONE -100}", got, contentType)
	}
	if answer.Number != 7 {
		t.Errorf("ответ не разобран: number = %d", answer.Number)
	}
}

func TestCoreEmptyAnswerIsNotAnError(t *testing.T) {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Content-Type") != "" {
			t.Errorf("запрос без тела пришёл с Content-Type %q", r.Header.Get("Content-Type"))
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer core.Close()

	var answer map[string]any
	if err := New(core.URL, secret, nil).Do(context.Background(), http.MethodPost, "/internal/support/1/sent", nil, &answer); err != nil {
		t.Fatalf("204 ядра — ошибка: %v", err)
	}
	if answer != nil {
		t.Fatalf("из пустого ответа что-то разобрано: %v", answer)
	}
}

func TestCoreRefusalWithoutProblemBody(t *testing.T) {
	// Перед ядром бывает прокси: его 502 приходит страницей, а не ProblemDetail.
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, "<html>Bad Gateway</html>")
	}))
	defer core.Close()

	err := New(core.URL, secret, nil).Do(context.Background(), http.MethodGet, "/internal/support/outbox", nil, nil)
	var refusal *Error
	if !errors.As(err, &refusal) || *refusal != (Error{Status: 502}) {
		t.Fatalf("ошибка = %v, ждали *core.Error{502}", err)
	}
	if !strings.Contains(err.Error(), "502") {
		t.Fatalf("в тексте ошибки нет статуса: %s", err)
	}
}

func TestCoreDoesNotFollowRedirects(t *testing.T) {
	// Переадресация унесла бы X-Service-Secret на чужой узел: Go переносит свои заголовки и туда.
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("запрос ушёл по переадресации с X-Service-Secret %q", r.Header.Get("X-Service-Secret"))
	}))
	defer other.Close()
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/steal", http.StatusTemporaryRedirect)
	}))
	defer core.Close()

	// Свой http.Client с переадресациями по умолчанию — клиент ядра всё равно их не выполняет.
	err := New(core.URL, secret, &http.Client{}).Do(context.Background(), http.MethodGet, "/internal/x", nil, nil)
	var refusal *Error
	if !errors.As(err, &refusal) || refusal.Status != http.StatusTemporaryRedirect {
		t.Fatalf("ошибка = %v, ждали *core.Error{307}", err)
	}
}

func TestCoreUnreachable(t *testing.T) {
	core := httptest.NewServer(http.NotFoundHandler())
	address := core.URL
	core.Close()

	err := New(address, secret, nil).Do(context.Background(), http.MethodGet, "/internal/support/outbox", nil, nil)
	if err == nil {
		t.Fatal("ядро недоступно, а ошибки нет")
	}
	var refusal *Error
	if errors.As(err, &refusal) {
		t.Fatalf("недоступность ядра выдана за его отказ: %+v", *refusal)
	}
	for _, leak := range []string{secret, serviceKey} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("секрет или ключ попал в текст ошибки: %s", err)
		}
	}
}

func TestCoreSendsPersonHeaders(t *testing.T) {
	// Двери личности (`/internal/telegram/*`): служба называет ядру адрес человека и клиент. Ключ службы — всегда
	// свой: чужое значение в заголовках вызова его не подменит, а заголовок шлюза служба не шлёт и по ошибке.
	var seen http.Header
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer core.Close()

	headers := http.Header{}
	headers.Set("X-Real-IP", "203.0.113.7")
	headers.Set("X-Cord-Client", "telegram")
	headers.Set("X-Service-Secret", "forged")
	headers.Set("X-Internal-Secret", secret)
	sent := headers.Clone()
	err := New(core.URL, secret, nil).DoWith(context.Background(), http.MethodPost, "/internal/telegram/rooms",
		headers, map[string]string{"identity": "x"}, nil)
	if err != nil {
		t.Fatalf("DoWith: %v", err)
	}
	if seen.Get("X-Real-IP") != "203.0.113.7" || seen.Get("X-Cord-Client") != "telegram" {
		t.Errorf("X-Real-IP %q, X-Cord-Client %q; ждали адрес человека и telegram", seen.Get("X-Real-IP"),
			seen.Get("X-Cord-Client"))
	}
	if got := seen.Values("X-Service-Secret"); len(got) != 1 || got[0] != serviceKey {
		t.Errorf("X-Service-Secret = %q, ждали только ключ службы", got)
	}
	if seen.Get("X-Internal-Secret") != "" {
		t.Error("служба прислала X-Internal-Secret — это заголовок шлюза")
	}
	if seen.Get("Content-Type") != "application/json" {
		t.Errorf("Content-Type %q", seen.Get("Content-Type"))
	}
	// Заголовки вызывающего не меняются: их можно переиспользовать.
	for name := range sent {
		if headers.Get(name) != sent.Get(name) {
			t.Errorf("заголовок %s вызывающего изменён", name)
		}
	}
	// Обычный Do — без лишних заголовков.
	if err := New(core.URL, secret, nil).Do(context.Background(), http.MethodGet, "/internal/x", nil, nil); err != nil {
		t.Fatal(err)
	}
	if seen.Get("X-Real-IP") != "" || seen.Get("X-Cord-Client") != "" {
		t.Errorf("Do прислал X-Real-IP %q, X-Cord-Client %q", seen.Get("X-Real-IP"), seen.Get("X-Cord-Client"))
	}
}

func TestCoreRefusalCarriesMeetingAndRetry(t *testing.T) {
	// «Вы уже во встрече» несёт ту встречу (roomId, title) рядом с code — Mini App предлагает «Выйти оттуда и войти
	// сюда»; отказ «подождите» несёт срок заголовком Retry-After (как его ставит ApiErrors.java).
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/problem+json")
		if r.URL.Path == "/busy" {
			w.Header().Set("Retry-After", "7")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"status":503,"code":"MAINTENANCE","detail":"Обновляемся","retryAfter":7}`)
			return
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"type":"about:blank","title":"Первая беседа","status":409,`+
			`"detail":"Вы уже во встрече «Первая беседа»","code":"ALREADY_IN_MEETING",`+
			`"roomId":"0f8fad5b-d9cb-469f-a165-70867728950e"}`)
	}))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	var refusal *Error
	err := client.Do(t.Context(), http.MethodPost, "/internal/telegram/rooms", map[string]string{}, nil)
	want := Error{Status: 409, Code: "ALREADY_IN_MEETING", Detail: "Вы уже во встрече «Первая беседа»",
		RoomID: "0f8fad5b-d9cb-469f-a165-70867728950e", Title: "Первая беседа"}
	if !errors.As(err, &refusal) || *refusal != want {
		t.Fatalf("отказ = %+v, ждали %+v", err, want)
	}
	// title без roomId — заголовок RFC 7807 («Not Found»), а не встреча: в Title он не идёт.
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"title":"Not Found","status":404,"code":"ROOM_NOT_FOUND",`+
			`"detail":"Комната не найдена"}`)
	}))
	defer plain.Close()
	err = New(plain.URL, secret, nil).Do(t.Context(), http.MethodPost, "/x", nil, nil)
	want = Error{Status: 404, Code: "ROOM_NOT_FOUND", Detail: "Комната не найдена"}
	if !errors.As(err, &refusal) || *refusal != want {
		t.Fatalf("отказ = %+v, ждали ROOM_NOT_FOUND без встречи", err)
	}
	err = client.Do(t.Context(), http.MethodPost, "/busy", nil, nil)
	if !errors.As(err, &refusal) || refusal.RetryAfter != 7*time.Second || refusal.Code != "MAINTENANCE" {
		t.Fatalf("отказ = %+v, ждали MAINTENANCE и Retry-After 7 с", err)
	}
}

func TestRenameRoom(t *testing.T) {
	// Встреча беседы называется как беседа или тема: служба шлёт название ядру ключом службы (`PUT
	// /internal/telegram/rooms/{id}/title`), 204 — переименовано или уже так. ErrRoomGone — только 404 с кодом
	// ROOM_NOT_FOUND: 404 без кода — прежнее ядро без этой двери, и привязку по нему снимать нельзя. Ни номер встречи,
	// ни фраза ядра в текст ошибки не идут: он уходит в журнал.
	const room = "0f8fad5b-d9cb-469f-a165-70867728950e"
	var method, path, key, body string
	status, answer := http.StatusNoContent, ""
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		method, path, key, body = r.Method, r.URL.Path, r.Header.Get("X-Service-Secret"), string(raw)
		if answer != "" {
			w.Header().Set("Content-Type", "application/problem+json")
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	if err := client.Rename(t.Context(), room, "Игры «2»"); err != nil {
		t.Fatalf("Rename: %v", err)
	}
	if method != http.MethodPut || path != "/internal/telegram/rooms/"+room+"/title" || key != serviceKey ||
		body != `{"title":"Игры «2»"}` {
		t.Fatalf("запрос %s %s ключом %q, тело %s", method, path, key, body)
	}

	status, answer = http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`
	if err := client.Rename(t.Context(), room, "Игры"); !errors.Is(err, ErrRoomGone) {
		t.Fatalf("404 ROOM_NOT_FOUND: %v, ждали ErrRoomGone", err)
	}
	for _, c := range []struct {
		name, answer string
		status       int
	}{
		{"404 без кода — прежнее ядро", `{"status":404,"error":"Not Found","path":"/internal/telegram/rooms/` + room +
			`/title"}`, http.StatusNotFound},
		{"404 другого кода", `{"status":404,"code":"NOT_FOUND","detail":"Нет пути"}`, http.StatusNotFound},
		{"ядро занято", `{"status":503,"code":"SERVER_BUSY","detail":"Встреча «Игры» занята"}`,
			http.StatusServiceUnavailable},
		{"прокси", "<html>Bad Gateway " + room + "</html>", http.StatusBadGateway},
	} {
		status, answer = c.status, c.answer
		err := client.Rename(t.Context(), room, "Игры")
		var refusal *Error
		if err == nil || errors.Is(err, ErrRoomGone) || !errors.As(err, &refusal) || refusal.Status != c.status {
			t.Errorf("%s: %v, ждали отказ %d без ErrRoomGone", c.name, err, c.status)
			continue
		}
		for _, leak := range []string{room, "Игры", "Нет пути", secret, serviceKey} {
			if strings.Contains(err.Error(), leak) {
				t.Errorf("%s: в тексте ошибки %q: %s", c.name, leak, err)
			}
		}
	}

	address := core.URL
	core.Close()
	err := New(address, secret, nil).Rename(t.Context(), room, "Игры")
	if err == nil || errors.Is(err, ErrRoomGone) || strings.Contains(err.Error(), room) {
		t.Fatalf("ядро недоступно: %v — ждали ошибку без номера встречи", err)
	}
}

func TestForgetIdentity(t *testing.T) {
	// «Удалить мои данные»: служба просит ядро забыть личность (`POST /internal/telegram/identities/forget`, ключом
	// службы). Успех — только 204. 404 без кода — ядро до шага 5 без этой двери; 200, 202 — ответил не тот, кого
	// спрашивали: по ним стирать учёт нельзя. Личность и фраза ядра в текст ошибки не идут: он уходит в журнал.
	const identity = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
	var method, path, key, body string
	status, answer := http.StatusNoContent, ""
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		method, path, key, body = r.Method, r.URL.Path, r.Header.Get("X-Service-Secret"), string(raw)
		if status >= 400 {
			w.Header().Set("Content-Type", "application/problem+json")
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	if err := client.Forget(t.Context(), identity); err != nil {
		t.Fatalf("Forget: %v", err)
	}
	if method != http.MethodPost || path != "/internal/telegram/identities/forget" || key != serviceKey ||
		body != `{"identity":"`+identity+`"}` {
		t.Fatalf("запрос %s %s ключом %q, тело %s", method, path, key, body)
	}
	for _, c := range []struct {
		name, answer string
		status       int
	}{
		{"404 без кода — прежнее ядро", `{"status":404,"error":"Not Found","path":"/internal/telegram/identities/forget"}`,
			http.StatusNotFound},
		{"200 с телом", `{"forgotten":"` + identity + `"}`, http.StatusOK},
		{"200 без тела", "", http.StatusOK},
		{"202", "", http.StatusAccepted},
		{"личность не по образцу", `{"status":400,"code":"INVALID_REQUEST","detail":"identity ` + identity + `"}`,
			http.StatusBadRequest},
		{"ядро занято", `{"status":503,"code":"SERVER_BUSY","detail":"Занято"}`, http.StatusServiceUnavailable},
		{"прокси", "<html>Bad Gateway</html>", http.StatusBadGateway},
	} {
		status, answer = c.status, c.answer
		err := client.Forget(t.Context(), identity)
		var refusal *Error
		if !errors.As(err, &refusal) || refusal.Status != c.status || refusal.Detail != "" {
			t.Errorf("%s: %v, ждали отказ %d без фразы", c.name, err, c.status)
			continue
		}
		for _, leak := range []string{identity, "Занято", secret, serviceKey} {
			if strings.Contains(err.Error(), leak) {
				t.Errorf("%s: в тексте ошибки %q: %s", c.name, leak, err)
			}
		}
	}
	status, answer = http.StatusServiceUnavailable, `{"status":503,"code":"SERVER_BUSY","detail":"Занято"}`
	var refusal *Error
	if err := client.Forget(t.Context(), identity); !errors.As(err, &refusal) || refusal.Code != "SERVER_BUSY" {
		t.Fatalf("занятое ядро: %v, ждали код SERVER_BUSY", err)
	}

	address := core.URL
	core.Close()
	err := New(address, secret, nil).Forget(t.Context(), identity)
	if err == nil || errors.As(err, &refusal) || strings.Contains(err.Error(), identity) ||
		strings.Contains(err.Error(), "identities") {
		t.Fatalf("ядро недоступно: %v — ждали ошибку без личности и адреса", err)
	}
}

// roomDoor — фальшивое ядро для дверей встречи шага 4б: запоминает метод, путь, ключ и тело последнего запроса и
// отвечает status с телом answer (с answer — как отказ ядра).
type roomDoor struct {
	method, path, key, body string
	status                  int
	answer                  string
}

func (d *roomDoor) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	d.method, d.path, d.key, d.body = r.Method, r.URL.Path, r.Header.Get("X-Service-Secret"), string(raw)
	if d.answer != "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(d.status)
	_, _ = io.WriteString(w, d.answer)
}

// leaks — в тексте ошибки err нет ни одной из строк secrets (пропуск комнаты, личность, номер встречи, фраза ядра).
func leaks(t *testing.T, what string, err error, secrets ...string) {
	t.Helper()
	for _, leak := range append(secrets, secret, serviceKey) {
		if strings.Contains(err.Error(), leak) {
			t.Errorf("%s: в тексте ошибки %q: %s", what, leak, err)
		}
	}
}

func TestOwnerAsksCore(t *testing.T) {
	// «Кто создатель» (шаг 4б): пропуск комнаты и личность привязавшего — только в теле, ответ — PlaceOwner. Личности
	// нет — поля нет. 404 ROOM_NOT_FOUND и прочие отказы — *Error со статусом и кодом, без фразы ядра; ни пропуск, ни
	// личность, ни номер встречи в текст ошибки не идут.
	const (
		room       = "0f8fad5b-d9cb-469f-a165-70867728950e"
		credential = "5b1d7c4e-0000-4000-8000-000000000001.room-pass-do-not-log"
		identity   = "aWRlbnRpdHktZG8tbm90LWxvZy0zMi1ieXRlcy14eHg"
	)
	door := &roomDoor{status: http.StatusOK,
		answer: `{"title":"Планёрка","placeLocked":true,"placeFounded":false,"hosted":true}`}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	owner, err := client.Owner(t.Context(), room, credential, identity)
	if err != nil {
		t.Fatalf("Owner: %v", err)
	}
	if want := (Owner{Title: "Планёрка", PlaceLocked: true, Hosted: true}); owner != want {
		t.Fatalf("Owner = %+v, ждали %+v", owner, want)
	}
	if door.method != http.MethodPost || door.path != "/internal/telegram/rooms/"+room+"/owner" ||
		door.key != serviceKey || door.body != `{"credential":"`+credential+`","identity":"`+identity+`"}` {
		t.Fatalf("запрос %s %s ключом %q, тело %s", door.method, door.path, door.key, door.body)
	}
	door.answer = `{"title":"Кино","placeLocked":false,"placeFounded":true,"hosted":false}`
	if owner, err = client.Owner(t.Context(), room, credential, ""); err != nil ||
		owner != (Owner{Title: "Кино", PlaceFounded: true}) {
		t.Fatalf("Owner без личности = %+v, %v", owner, err)
	}
	if door.body != `{"credential":"`+credential+`"}` {
		t.Fatalf("тело без личности: %s", door.body)
	}

	for _, c := range []struct {
		name, answer, code string
		status             int
	}{
		{"не создатель", `{"status":403,"code":"FORBIDDEN","detail":"Доступ закрыт или отозван"}`, "FORBIDDEN",
			http.StatusForbidden},
		{"встречи нет", `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`, "ROOM_NOT_FOUND",
			http.StatusNotFound},
		{"404 без кода — ядро без двери", `{"status":404,"path":"/internal/telegram/rooms/` + room + `/owner"}`, "",
			http.StatusNotFound},
		{"завершена", `{"status":410,"code":"ROOM_CLOSED","detail":"Встреча завершена"}`, "ROOM_CLOSED",
			http.StatusGone},
	} {
		door.status, door.answer = c.status, c.answer
		_, err := client.Owner(t.Context(), room, credential, identity)
		var refusal *Error
		if !errors.As(err, &refusal) || errors.Is(err, ErrRoomGone) ||
			*refusal != (Error{Status: c.status, Code: c.code}) {
			t.Errorf("%s: %v, ждали отказ %d %s без фразы", c.name, err, c.status, c.code)
			continue
		}
		leaks(t, c.name, err, room, credential, identity, "Доступ", "Комната", "Встреча")
	}
	door.status, door.answer = http.StatusOK, `{"title":`
	if _, err := client.Owner(t.Context(), room, credential, identity); err == nil {
		t.Fatal("неразобранный ответ — не ошибка")
	} else {
		leaks(t, "неразобранный ответ", err, room, credential, identity)
	}

	address := core.URL
	core.Close()
	_, err = New(address, secret, nil).Owner(t.Context(), room, credential, identity)
	var refusal *Error
	if err == nil || errors.As(err, &refusal) {
		t.Fatalf("ядро недоступно: %v — ждали ошибку не-отказ", err)
	}
	leaks(t, "ядро недоступно", err, room, credential, identity)
}

func TestFlagsAsksCore(t *testing.T) {
	// Флаги встречи беседы: `PUT …/flags {placeLocked, pinned}`, успех — 204. ErrRoomGone — только 404 ROOM_NOT_FOUND;
	// прочие отказы — *Error без фразы; ядро недоступно — ошибка без номера встречи.
	const room = "0f8fad5b-d9cb-469f-a165-70867728950e"
	door := &roomDoor{status: http.StatusNoContent}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	if err := client.Flags(t.Context(), room, true, true); err != nil {
		t.Fatalf("Flags: %v", err)
	}
	if door.method != http.MethodPut || door.path != "/internal/telegram/rooms/"+room+"/flags" ||
		door.key != serviceKey || door.body != `{"placeLocked":true,"pinned":true}` {
		t.Fatalf("запрос %s %s ключом %q, тело %s", door.method, door.path, door.key, door.body)
	}
	if err := client.Flags(t.Context(), room, false, false); err != nil ||
		door.body != `{"placeLocked":false,"pinned":false}` {
		t.Fatalf("снятие флагов: %v, тело %s", err, door.body)
	}
	door.status, door.answer = http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`
	if err := client.Flags(t.Context(), room, true, true); !errors.Is(err, ErrRoomGone) {
		t.Fatalf("404 ROOM_NOT_FOUND: %v, ждали ErrRoomGone", err)
	}
	for _, c := range []struct {
		name, answer string
		status       int
	}{
		{"404 без кода", `{"status":404}`, http.StatusNotFound},
		{"ядро занято", `{"status":503,"code":"SERVER_BUSY","detail":"Встреча «Игры» занята"}`,
			http.StatusServiceUnavailable},
	} {
		door.status, door.answer = c.status, c.answer
		err := client.Flags(t.Context(), room, true, true)
		var refusal *Error
		if errors.Is(err, ErrRoomGone) || !errors.As(err, &refusal) || refusal.Status != c.status ||
			refusal.Detail != "" {
			t.Errorf("%s: %v, ждали отказ %d без фразы", c.name, err, c.status)
			continue
		}
		leaks(t, c.name, err, room, "Игры")
	}
	address := core.URL
	core.Close()
	err := New(address, secret, nil).Flags(t.Context(), room, true, true)
	if err == nil || errors.Is(err, ErrRoomGone) {
		t.Fatalf("ядро недоступно: %v", err)
	}
	leaks(t, "ядро недоступно", err, room)
}

func TestHostAndUnhostAskCore(t *testing.T) {
	// «Это я» и обратное (Ruling 13): пропуск и личность — только в теле, успех — 204, отказ — *Error без фразы
	// (`409 HOST_UNAVAILABLE`).
	const (
		room       = "0f8fad5b-d9cb-469f-a165-70867728950e"
		credential = "5b1d7c4e-0000-4000-8000-000000000001.room-pass-do-not-log"
		identity   = "aWRlbnRpdHktZG8tbm90LWxvZy0zMi1ieXRlcy14eHg"
	)
	door := &roomDoor{status: http.StatusNoContent}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	if err := client.Host(t.Context(), room, credential, identity); err != nil {
		t.Fatalf("Host: %v", err)
	}
	if door.method != http.MethodPost || door.path != "/internal/telegram/rooms/"+room+"/host" ||
		door.key != serviceKey || door.body != `{"credential":"`+credential+`","identity":"`+identity+`"}` {
		t.Fatalf("Host: %s %s ключом %q, тело %s", door.method, door.path, door.key, door.body)
	}
	if err := client.Unhost(t.Context(), room, credential); err != nil {
		t.Fatalf("Unhost: %v", err)
	}
	if door.method != http.MethodPost || door.path != "/internal/telegram/rooms/"+room+"/unhost" ||
		door.body != `{"credential":"`+credential+`"}` {
		t.Fatalf("Unhost: %s %s, тело %s", door.method, door.path, door.body)
	}
	door.status = http.StatusConflict
	door.answer = `{"status":409,"code":"HOST_UNAVAILABLE","detail":"Вход организатором из Telegram есть только…"}`
	for name, call := range map[string]func() error{
		"Host":   func() error { return client.Host(t.Context(), room, credential, identity) },
		"Unhost": func() error { return client.Unhost(t.Context(), room, credential) },
	} {
		err := call()
		var refusal *Error
		if !errors.As(err, &refusal) || *refusal != (Error{Status: http.StatusConflict, Code: "HOST_UNAVAILABLE"}) {
			t.Errorf("%s: %v, ждали 409 HOST_UNAVAILABLE без фразы", name, err)
			continue
		}
		leaks(t, name, err, room, credential, identity, "организатором")
	}
	address := core.URL
	core.Close()
	err := New(address, secret, nil).Host(t.Context(), room, credential, identity)
	var refusal *Error
	if err == nil || errors.As(err, &refusal) {
		t.Fatalf("ядро недоступно: %v", err)
	}
	leaks(t, "ядро недоступно", err, room, credential, identity)
}

// shelfDoor — фальшивое ядро дверей полки аккаунта (шаг 6): запоминает каждый запрос (метод, путь, ключ, адрес
// человека, тело) и отвечает status с телом answer; reply, если задан, решает ответ по запросу.
type shelfDoor struct {
	calls  []shelfCall
	status int
	answer string
	reply  func(c shelfCall) (int, string)
}

type shelfCall struct {
	method, path, key, address, body string
}

func (d *shelfDoor) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	c := shelfCall{r.Method, r.URL.Path, r.Header.Get("X-Service-Secret"), r.Header.Get("X-Real-IP"), string(raw)}
	d.calls = append(d.calls, c)
	status, answer := d.status, d.answer
	if d.reply != nil {
		status, answer = d.reply(c)
	}
	if answer != "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, answer)
}

// last — последний запрос к двери.
func (d *shelfDoor) last() shelfCall { return d.calls[len(d.calls)-1] }

// Образцы дверей полки: встреча, личность, пропуск комнаты, секрет профиля устройства, путь картинки, адрес человека.
const (
	shelfRoomID     = "0f8fad5b-d9cb-469f-a165-70867728950e"
	shelfIdentity   = "aWRlbnRpdHktZG8tbm90LWxvZy0zMi1ieXRlcy14eHg"
	shelfCredential = "5b1d7c4e-0000-4000-8000-000000000001.room-pass-do-not-log"
	shelfProfile    = "cHJvZmlsZS1zZWNyZXQtZG8tbm90LWxvZy0zMi1ieXQ"
	shelfAvatar     = "/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAA"
	shelfAddress    = "203.0.113.7"
)

// shelfRefusals — отказы ядра дверям полки: служба передаёт статус и код, фразу ядра — нет.
var shelfRefusals = []struct {
	name, answer, code string
	status             int
}{
	{"чужой пропуск", `{"status":403,"code":"FORBIDDEN","detail":"Доступ закрыт или отозван"}`, "FORBIDDEN",
		http.StatusForbidden},
	{"участник связан с другой личностью", `{"status":403,"code":"LINKED_ELSEWHERE","detail":"Встреча связана"}`,
		"LINKED_ELSEWHERE", http.StatusForbidden},
	{"встреча беседы", `{"status":403,"code":"TELEGRAM_ONLY","detail":"Встреча — только из беседы"}`, "TELEGRAM_ONLY",
		http.StatusForbidden},
	{"встречи нет", `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`, "ROOM_NOT_FOUND",
		http.StatusNotFound},
	{"404 без кода — ядро без двери", `{"status":404,"path":"/internal/telegram/rooms/` + shelfRoomID + `/link"}`, "",
		http.StatusNotFound},
	{"ядро занято", `{"status":503,"code":"SERVER_BUSY","detail":"Занято"}`, "SERVER_BUSY",
		http.StatusServiceUnavailable},
}

func TestLinkAsksCore(t *testing.T) {
	// Звезда вошедшего (шаг 6): личность, пропуск комнаты и путь картинки — только в теле, адрес человека — в
	// `X-Real-IP` (по нему ядро считает пределы звезды); ответ — встреча для полки и завёл ли связь этот вызов
	// (`created`; нет поля — не завёл). Картинки нет — поля нет. Отказы — *Error со статусом и кодом, без фразы ядра;
	// ни пропуск, ни личность, ни номер встречи в текст ошибки не идут.
	door := &shelfDoor{status: http.StatusOK, answer: `{"roomId":"` + shelfRoomID +
		`","state":"live","title":"Планёрка","code":"ABCD-EFGH","people":3,"owner":true,"bound":false,"created":true}`}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	got, err := client.Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity, shelfCredential, shelfAvatar)
	want := ShelfRoom{RoomID: shelfRoomID, State: "live", Title: "Планёрка", Code: "ABCD-EFGH", People: 3, Owner: true,
		Created: true}
	if err != nil || got != want {
		t.Fatalf("Link = %+v, %v; ждали %+v", got, err, want)
	}
	door.answer = `{"roomId":"` + shelfRoomID + `","state":"live","title":"Планёрка","code":"ABCD-EFGH","people":3}`
	old, err := client.Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity, shelfCredential, shelfAvatar)
	if err != nil || old.Created {
		t.Fatalf("ответ без created: %+v, %v; ждали «не завёл»", old, err)
	}
	c := door.last()
	if c.method != http.MethodPost || c.path != "/internal/telegram/rooms/"+shelfRoomID+"/link" ||
		c.key != serviceKey || c.address != shelfAddress || c.body != `{"identity":"`+shelfIdentity+
		`","credential":"`+shelfCredential+`","avatar":"`+shelfAvatar+`"}` {
		t.Fatalf("запрос %+v", c)
	}
	if _, err := client.Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity, shelfCredential, ""); err != nil {
		t.Fatal(err)
	}
	if c := door.last(); c.body != `{"identity":"`+shelfIdentity+`","credential":"`+shelfCredential+`"}` {
		t.Fatalf("тело без картинки: %s", c.body)
	}

	for _, r := range shelfRefusals {
		door.status, door.answer = r.status, r.answer
		_, err := client.Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity, shelfCredential, shelfAvatar)
		var refusal *Error
		if !errors.As(err, &refusal) || *refusal != (Error{Status: r.status, Code: r.code}) {
			t.Errorf("%s: %v, ждали отказ %d %s без фразы", r.name, err, r.status, r.code)
			continue
		}
		leaks(t, r.name, err, shelfRoomID, shelfCredential, shelfIdentity, shelfAvatar, "Доступ", "Комната", "Встреча")
	}
	// Отказ «подождите» несёт срок: служба передаёт его человеку.
	limited := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"status":429,"code":"RATE_LIMITED","detail":"Слишком часто"}`)
	}))
	defer limited.Close()
	_, err = New(limited.URL, secret, limited.Client()).Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity,
		shelfCredential, "")
	var refusal *Error
	if !errors.As(err, &refusal) ||
		*refusal != (Error{Status: http.StatusTooManyRequests, Code: "RATE_LIMITED", RetryAfter: 7 * time.Second}) {
		t.Fatalf("предел ядра: %v", err)
	}
	// Ответ не разобран или ядро назвало не встречу — ошибка, а не пустая строка полки.
	for name, answer := range map[string]string{"обрыв": `{"roomId":`, "без встречи": `{"state":"open"}`, "пусто": ""} {
		door.status, door.answer = http.StatusOK, answer
		if got, err := client.Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity, shelfCredential, ""); err == nil {
			t.Errorf("%s: Link = %+v без ошибки", name, got)
		} else {
			leaks(t, name, err, shelfRoomID, shelfCredential, shelfIdentity)
		}
	}

	address := core.URL
	core.Close()
	_, err = New(address, secret, nil).Link(t.Context(), shelfAddress, shelfRoomID, shelfIdentity, shelfCredential, "")
	if err == nil || errors.As(err, &refusal) {
		t.Fatalf("ядро недоступно: %v — ждали ошибку не-отказ", err)
	}
	leaks(t, "ядро недоступно", err, shelfRoomID, shelfCredential, shelfIdentity)
}

func TestUnlinkAsksCore(t *testing.T) {
	// «Убрать из аккаунта»: личность — только в теле, адреса человека нет (пределов адреса у этой двери нет). Успех —
	// только 204: 404 без кода — ядро без этой двери, другой 2xx — ответил не тот, кого спрашивали.
	door := &shelfDoor{status: http.StatusNoContent}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	if err := client.Unlink(t.Context(), shelfRoomID, shelfIdentity); err != nil {
		t.Fatalf("Unlink: %v", err)
	}
	c := door.last()
	if c.method != http.MethodPost || c.path != "/internal/telegram/rooms/"+shelfRoomID+"/unlink" ||
		c.key != serviceKey || c.address != "" || c.body != `{"identity":"`+shelfIdentity+`"}` {
		t.Fatalf("запрос %+v", c)
	}
	for name, status := range map[string]int{"200": http.StatusOK, "202": http.StatusAccepted,
		"404 без кода": http.StatusNotFound, "прокси": http.StatusBadGateway} {
		door.status = status
		err := client.Unlink(t.Context(), shelfRoomID, shelfIdentity)
		var refusal *Error
		if !errors.As(err, &refusal) || refusal.Status != status || refusal.Detail != "" {
			t.Errorf("%s: %v, ждали отказ %d", name, err, status)
			continue
		}
		leaks(t, name, err, shelfRoomID, shelfIdentity)
	}
	address := core.URL
	core.Close()
	err := New(address, secret, nil).Unlink(t.Context(), shelfRoomID, shelfIdentity)
	var refusal *Error
	if err == nil || errors.As(err, &refusal) {
		t.Fatalf("ядро недоступно: %v — ждали ошибку не-отказ", err)
	}
	leaks(t, "ядро недоступно", err, shelfRoomID, shelfIdentity)
}

func TestImportAsksCore(t *testing.T) {
	// Перенос полки устройства: личность, секрет профиля и путь картинки — только в теле, адрес человека — в
	// `X-Real-IP`; ответ — встречи, в которых личность теперь связана (пусто — `[]`). Секрет профиля в текст ошибки
	// не идёт.
	door := &shelfDoor{status: http.StatusOK, answer: `[{"roomId":"` + shelfRoomID +
		`","state":"open","title":"Планёрка","code":"ABCD-EFGH","people":0,"owner":false,"bound":false,"created":true}]`}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	got, err := client.Import(t.Context(), shelfAddress, shelfIdentity, shelfProfile, shelfAvatar)
	want := ShelfRoom{RoomID: shelfRoomID, State: "open", Title: "Планёрка", Code: "ABCD-EFGH", Created: true}
	if err != nil || len(got) != 1 || got[0] != want {
		t.Fatalf("Import = %+v, %v; ждали %+v", got, err, want)
	}
	c := door.last()
	if c.method != http.MethodPost || c.path != "/internal/telegram/identities/import" || c.key != serviceKey ||
		c.address != shelfAddress || c.body != `{"identity":"`+shelfIdentity+`","profile":"`+shelfProfile+
		`","avatar":"`+shelfAvatar+`"}` {
		t.Fatalf("запрос %+v", c)
	}
	door.answer = `[]`
	if got, err := client.Import(t.Context(), shelfAddress, shelfIdentity, shelfProfile, ""); err != nil ||
		len(got) != 0 {
		t.Fatalf("пустой перенос: %+v, %v", got, err)
	}
	if c := door.last(); c.body != `{"identity":"`+shelfIdentity+`","profile":"`+shelfProfile+`"}` {
		t.Fatalf("тело без картинки: %s", c.body)
	}
	for _, r := range shelfRefusals {
		door.status, door.answer = r.status, r.answer
		_, err := client.Import(t.Context(), shelfAddress, shelfIdentity, shelfProfile, shelfAvatar)
		var refusal *Error
		if !errors.As(err, &refusal) || *refusal != (Error{Status: r.status, Code: r.code}) {
			t.Errorf("%s: %v, ждали отказ %d %s без фразы", r.name, err, r.status, r.code)
			continue
		}
		leaks(t, r.name, err, shelfProfile, shelfIdentity, shelfAvatar, "Доступ", "Комната", "Встреча")
	}
	door.status, door.answer = http.StatusOK, `[{"roomId":`
	if _, err := client.Import(t.Context(), shelfAddress, shelfIdentity, shelfProfile, ""); err == nil {
		t.Fatal("неразобранный ответ — не ошибка")
	} else {
		leaks(t, "неразобранный ответ", err, shelfProfile, shelfIdentity)
	}
	address := core.URL
	core.Close()
	_, err = New(address, secret, nil).Import(t.Context(), shelfAddress, shelfIdentity, shelfProfile, "")
	var refusal *Error
	if err == nil || errors.As(err, &refusal) {
		t.Fatalf("ядро недоступно: %v — ждали ошибку не-отказ", err)
	}
	leaks(t, "ядро недоступно", err, shelfProfile, shelfIdentity)
}

func TestShelfAsksCoreInBatches(t *testing.T) {
	// Что с встречами полки: личность и номера встреч — в теле, пачками по 100 (больше ядро не принимает), ответ — в
	// порядке запроса. Пустой список — без запроса. Отказ любой пачки — ошибка: «ядро молчит» — не «встреч нет».
	// Повтора нет: главная спросит следующим опросом.
	room := func(n int) string {
		return "00000000-0000-4000-8000-" + strings.Repeat("0", 9) + string(rune('0'+n/100)) +
			string(rune('0'+n/10%10)) + string(rune('0'+n%10))
	}
	door := &shelfDoor{}
	door.reply = func(c shelfCall) (int, string) {
		var ask struct {
			Identity string   `json:"identity"`
			Rooms    []string `json:"rooms"`
		}
		if json.Unmarshal([]byte(c.body), &ask) != nil || ask.Identity != shelfIdentity {
			return http.StatusBadRequest, `{"status":400,"code":"INVALID_REQUEST","detail":"identity"}`
		}
		if len(ask.Rooms) > 100 {
			return http.StatusBadRequest, `{"status":400,"code":"INVALID_REQUEST","detail":"rooms"}`
		}
		answers := []ShelfRoom{}
		for _, id := range ask.Rooms {
			answers = append(answers, ShelfRoom{RoomID: id, State: "open", Title: "Встреча " + id[len(id)-3:]})
		}
		raw, _ := json.Marshal(answers)
		return http.StatusOK, string(raw)
	}
	core := httptest.NewServer(http.HandlerFunc(door.serve))
	defer core.Close()
	client := New(core.URL, secret, core.Client())

	if got, err := client.Shelf(t.Context(), shelfIdentity, nil); err != nil || len(got) != 0 || len(door.calls) != 0 {
		t.Fatalf("пустая полка: %+v, %v, запросов %d", got, err, len(door.calls))
	}
	rooms := make([]string, 230)
	for i := range rooms {
		rooms[i] = room(i)
	}
	got, err := client.Shelf(t.Context(), shelfIdentity, rooms)
	if err != nil || len(got) != len(rooms) {
		t.Fatalf("Shelf: %d встреч, %v; ждали %d", len(got), err, len(rooms))
	}
	for i, answer := range got {
		if answer.RoomID != rooms[i] || answer.State != "open" {
			t.Fatalf("ответ %d: %+v, ждали встречу %s", i, answer, rooms[i])
		}
	}
	if len(door.calls) != 3 {
		t.Fatalf("запросов %d, ждали три пачки", len(door.calls))
	}
	for _, c := range door.calls {
		if c.method != http.MethodPost || c.path != "/internal/telegram/shelf" || c.key != serviceKey ||
			c.address != "" {
			t.Fatalf("запрос %s %s ключом %q, адрес %q", c.method, c.path, c.key, c.address)
		}
	}
	// `gone` — без названия и кода (`null` у ядра): пустые строки, а не ошибка.
	door.reply = func(shelfCall) (int, string) {
		return http.StatusOK, `[{"roomId":"` + shelfRoomID +
			`","state":"gone","title":null,"code":null,"people":0,"owner":false,"bound":false}]`
	}
	if got, err := client.Shelf(t.Context(), shelfIdentity, []string{shelfRoomID}); err != nil || len(got) != 1 ||
		got[0] != (ShelfRoom{RoomID: shelfRoomID, State: "gone"}) {
		t.Fatalf("gone: %+v, %v", got, err)
	}
	// Вторая пачка отказала — ошибка целиком, третьей не спрашивают, повтора нет.
	door.calls = nil
	door.reply = func(shelfCall) (int, string) {
		if len(door.calls) == 2 {
			return http.StatusServiceUnavailable, `{"status":503,"code":"SERVER_BUSY","detail":"Занято"}`
		}
		return http.StatusOK, `[]`
	}
	_, err = client.Shelf(t.Context(), shelfIdentity, rooms)
	var refusal *Error
	if !errors.As(err, &refusal) || *refusal != (Error{Status: http.StatusServiceUnavailable, Code: "SERVER_BUSY"}) ||
		len(door.calls) != 2 {
		t.Fatalf("отказ второй пачки: %v, запросов %d", err, len(door.calls))
	}
	leaks(t, "отказ пачки", err, shelfIdentity, rooms[0], "Занято")
}

func TestShelfDoesNotWaitLong(t *testing.T) {
	// Срок запроса о полке — 2 с: главная вошедшего не ждёт ядро дольше (без него она отвечает из учёта).
	if shelfTimeout != 2*time.Second || shelfBatch != 100 {
		t.Fatalf("срок %s и пачка %d, ждали 2 с и 100", shelfTimeout, shelfBatch)
	}
	release := make(chan struct{})
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer core.Close()
	defer close(release)
	client := New(core.URL, secret, core.Client())
	client.shelfWait = 50 * time.Millisecond
	started := time.Now()
	_, err := client.Shelf(t.Context(), shelfIdentity, []string{shelfRoomID})
	var refusal *Error
	if err == nil || errors.As(err, &refusal) || time.Since(started) > 5*time.Second {
		t.Fatalf("молчащее ядро: %v за %s — ждали ошибку не-отказ по сроку", err, time.Since(started))
	}
	leaks(t, "молчащее ядро", err, shelfIdentity, shelfRoomID)
}
