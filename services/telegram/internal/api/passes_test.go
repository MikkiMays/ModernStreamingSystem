package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Гостевые пропуски (шаг 4б, волна 2; задача 10): выдача участником беседы, «что за пропуск» без забора, забор первым
// устройством, возвращение, отзыв, отвязка, пределы и переключатель.

// veraID — участница беседы, не админ и не выдавшая пропуск.
const veraID int64 = 8000000005

// guestPrefix — начало ссылки пропуска: страница гостя на домене Mini App мира.
const guestPrefix = "https://cord.example/g#"

// guestKey — ключ устройства гостя n: 32 байта в base64url (43 знака) — его выбирает устройство.
func guestKey(n byte) string {
	return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{n}, 32))
}

// hashed — SHA-256 строки prefix + value: так учёт хранит пропуск (`pass:`) и ключ гостя (`guest-key:`).
func hashed(prefix, value string) []byte {
	sum := sha256.Sum256([]byte(prefix + value))
	return sum[:]
}

// coreTime — часы подменного ядра при первом входе гостя (мс, `snapshot.serverTime`): нарочно не часы службы.
const coreTime int64 = 1765311111123

// guestAdmission — ответ ядра гостю: Admission со временем сервера serverTime в снимке.
func guestAdmission(room string, serverTime int64) string {
	return `{"roomId":"` + room + `","participantId":"5b1d7c4e-0000-4000-8000-000000000002","credential":"` + pass +
		`","recoverySeconds":60,"snapshot":{"id":"` + room + `","title":"` + chatTitle + `","serverTime":` +
		strconv.FormatInt(serverTime, 10) + `,"participants":[]}}`
}

// fakeGuests — подменное ядро дверей гостя: снимок встречи — state (по номеру встречи; нет — идёт, один человек);
// дверь `guest` — Admission со временем ядра (coreTime, с каждым входом на минуту позже) или ответ door; «забыть
// личность» — 204 или ответ forgetting. Прочие двери — как обычно.
type fakeGuests struct {
	mu         sync.Mutex
	state      map[string]string
	door       func(c coreCall) (int, string)
	forgetting func(c coreCall) (int, string)
	entries    int64
}

// guests — мир с подменным ядром дверей гостя и снимками ядра у API.
func (w *world) guests() *fakeGuests {
	w.t.Helper()
	w.withPresence()
	f := &fakeGuests{state: map[string]string{}}
	w.core.respond(f.answer)
	return f
}

func (f *fakeGuests) answer(c coreCall) (int, string) {
	f.mu.Lock()
	door, forgetting := f.door, f.forgetting
	f.mu.Unlock()
	switch {
	case c.Path == presencePath:
		asked, _ := c.Body["rooms"].([]any)
		reply := []map[string]any{}
		f.mu.Lock()
		for _, id := range asked {
			name, _ := id.(string)
			state, people := f.state[name], 0
			if state == "" {
				state, people = "live", 1
			}
			reply = append(reply, map[string]any{"roomId": name, "state": state, "people": people,
				"seated": []string{}, "joining": []string{}})
		}
		f.mu.Unlock()
		return http.StatusOK, mustJSON(reply)
	case strings.HasSuffix(c.Path, "/guest"):
		if door != nil {
			if status, body := door(c); status != 0 {
				return status, body
			}
		}
		room := strings.TrimSuffix(strings.TrimPrefix(c.Path, "/internal/telegram/rooms/"), "/guest")
		f.mu.Lock()
		at := coreTime + f.entries*time.Minute.Milliseconds()
		f.entries++
		f.mu.Unlock()
		return http.StatusOK, guestAdmission(room, at)
	case c.Path == forgetPath && forgetting != nil:
		return forgetting(c)
	}
	return 0, ""
}

// set — правка подменного ядра под замком.
func (f *fakeGuests) set(change func(f *fakeGuests)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(f)
}

// refusing — дверь гостя отвечает отказом ядра status с кодом code.
func refusing(status int, code string) func(coreCall) (int, string) {
	return func(coreCall) (int, string) { return status, `{"code":"` + code + `","detail":"Отказ ядра"}` }
}

// guestCalls — запросы двери гостя среди calls.
func guestCalls(calls []coreCall) []coreCall {
	out := []coreCall{}
	for _, c := range calls {
		if strings.HasSuffix(c.Path, "/guest") {
			out = append(out, c)
		}
	}
	return out
}

// passReply — ответ выдачи пропуска, как его читает Mini App.
type passReply struct {
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// token — сам пропуск: фрагмент ссылки.
func (p passReply) token() string {
	_, token, _ := strings.Cut(p.URL, "#")
	return token
}

// invite — пропуск, выданный по сессии token; ответ должен быть 200.
func (w *world) invite(token string) passReply {
	w.t.Helper()
	a := w.request("app/passes", token, "", true)
	if a.status != http.StatusOK {
		w.t.Fatalf("выдача пропуска: %d %s", a.status, a.raw)
	}
	var reply passReply
	decodeStrict(w.t, a.raw, &reply)
	return reply
}

// guestFrom — запрос гостя (без опознания) к двери route с телом body через шлюз с адреса ip.
func (w *world) guestFrom(ip, route, body string) answer {
	w.t.Helper()
	r := httptest.NewRequest(http.MethodPost, Prefix+route, strings.NewReader(body))
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", ip)
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	a := answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}
	_ = json.Unmarshal(rec.Body.Bytes(), &a.body)
	return a
}

// look — `passes/look` с пропуском token и ключом key (пусто — без ключа) с адреса гостя.
func (w *world) look(token, key string) answer {
	w.t.Helper()
	body := map[string]any{"pass": token}
	if key != "" {
		body["key"] = key
	}
	return w.guestFrom(personIP, "passes/look", mustJSON(body))
}

// guestIn — `passes/enter`: гость name входит по пропуску token с ключом key.
func (w *world) guestIn(token, name, key string) answer {
	w.t.Helper()
	return w.guestFrom(personIP, "passes/enter", mustJSON(map[string]any{"pass": token, "name": name, "key": key}))
}

// lookReply — билет гостя, как его читает страница гостя.
type lookReply struct {
	Inviter *string `json:"inviter"`
	Title   string  `json:"title"`
	Claimed bool    `json:"claimed"`
}

// ticket — ответ look должен быть билетом.
func (w *world) ticket(a answer) lookReply {
	w.t.Helper()
	if a.status != http.StatusOK || a.header.Get("Cache-Control") != "no-store" {
		w.t.Fatalf("look: %d %s (Cache-Control %q)", a.status, a.raw, a.header.Get("Cache-Control"))
	}
	var reply lookReply
	decodeStrict(w.t, a.raw, &reply)
	return reply
}

// passRow — пропуск id в учёте.
type passRow struct {
	TokenHash, Identity, KeyHash []byte
	IssuedBy                     int64
	Inviter, Guest               string
	Claimed, Entered             *time.Time
	Reason                       *string
}

func (w *world) passRow(id string) passRow {
	w.t.Helper()
	conn, err := pgx.Connect(w.t.Context(), w.address)
	if err != nil {
		w.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	var p passRow
	if err = conn.QueryRow(w.t.Context(), `
		SELECT token_hash, identity, key_hash, issued_by, inviter, guest_name, claimed_at, entered_at, end_reason
		FROM telegram.passes WHERE id = $1`, id).Scan(&p.TokenHash, &p.Identity, &p.KeyHash, &p.IssuedBy, &p.Inviter,
		&p.Guest, &p.Claimed, &p.Entered, &p.Reason); err != nil {
		w.t.Fatalf("пропуск в учёте: %v", err)
	}
	return p
}

// reason — причина конца пропуска id (пусто — действует).
func (w *world) reason(id string) string {
	w.t.Helper()
	if r := w.passRow(id).Reason; r != nil {
		return *r
	}
	return ""
}

// overdue — пропуск id выдан больше суток назад: срок первого входа вышел.
func (w *world) overdue(id string) {
	w.t.Helper()
	dbExec(w.t, w.address, `UPDATE telegram.passes SET issued_at = issued_at - interval '25 hours',
		expires_at = expires_at - interval '25 hours' WHERE id = $1`, id)
}

// member — человек id в беседе участником, с личностью; ответ — его сессия места (как выданная минуту назад).
func (w *world) member(id int64, first string) string {
	w.t.Helper()
	w.tg.set(id, "member")
	w.person(id, first, "")
	return sessionAt(id, w.place.ID, now.Add(-time.Minute))
}

// restart — служба поднята заново над той же базой: пределы в памяти забыты.
func (w *world) restart() {
	w.t.Helper()
	backend := w.api.backend.Load()
	w.api = New(w.options)
	w.api.retryPause = time.Millisecond
	w.api.Attach(backend)
}

// wantRefused — ответ a — отказ status с кодом code и ровно двумя полями: код и фраза.
func wantRefused(t *testing.T, what string, a answer, status int, code string) {
	t.Helper()
	if a.status != status || a.code() != code || len(a.body) != 2 {
		t.Fatalf("%s: %d %s; ждали %d %s", what, a.status, a.raw, status, code)
	}
}

func TestGuestPage(t *testing.T) {
	// Ruling 21: ссылка пропуска — на домене Mini App, а не зашитом: начало адреса TELEGRAM_MINIAPP_URL и путь `/g`.
	for address, want := range map[string]string{
		"https://cord.online/tg":            "https://cord.online/g",
		"https://stand.example:8443/tg/":    "https://stand.example:8443/g",
		" https://cord.online/tg?x=1#frag ": "https://cord.online/g",
		"http://127.0.0.1:5173/tg":          "http://127.0.0.1:5173/g",
		"":                                  "",
		"cord.online/tg":                    "",
		"ftp://cord.online/tg":              "",
		"https:///tg":                       "",
		"://":                               "",
	} {
		if got := guestPage(address); got != want {
			t.Errorf("guestPage(%q) = %q, ждали %q", address, got, want)
		}
	}
}

func TestIssuePassMemberOnly(t *testing.T) {
	// Пропуск выдаёт участник беседы (членство — из кэша, как у входа): ссылка на домене Mini App с пропуском во
	// фрагменте, номер и срок первого входа — сутки. В учёте — хэш пропуска, а не он сам, и имя выдавшего. Посторонний,
	// сессия без места и запрос без сессии пропуска не получают.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	w.tg.take()
	w.core.take()

	a := w.request("app/passes", boris, "", true)
	if a.status != http.StatusOK || a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("выдача: %d %s (Cache-Control %q)", a.status, a.raw, a.header.Get("Cache-Control"))
	}
	var reply passReply
	decodeStrict(t, a.raw, &reply)
	token := reply.token()
	if !strings.HasPrefix(reply.URL, guestPrefix) || !passText.MatchString(token) || !passIDText.MatchString(reply.ID) ||
		strings.Contains(token, reply.ID) {
		t.Fatalf("пропуск %+v", reply)
	}
	if left := time.Until(reply.ExpiresAt); left < 24*time.Hour-time.Minute || left > 24*time.Hour+time.Minute {
		t.Fatalf("срок первого входа через %v, ждали сутки", left)
	}
	row := w.passRow(reply.ID)
	if !bytes.Equal(row.TokenHash, hashed("pass:", token)) || row.IssuedBy != memberID || row.Inviter != "Борис" ||
		row.Claimed != nil || row.Identity != nil || row.KeyHash != nil || row.Reason != nil {
		t.Fatalf("пропуск в учёте %+v", row)
	}
	if n := w.rows("SELECT count(*) FROM telegram.passes WHERE id = $1 OR inviter = $1 OR guest_name = $1",
		token); n != 0 {
		t.Fatal("пропуск записан в учёт как есть")
	}
	if asks, calls := w.tg.take("getChatMember"), w.core.take(); len(asks) != 0 || len(calls) != 0 {
		t.Fatalf("выдача спросила Telegram (%d) или ядро (%d): членство — из кэша", len(asks), len(calls))
	}
	// Второй пропуск — другой.
	if again := w.invite(boris); again.ID == reply.ID || again.token() == token {
		t.Fatalf("второй пропуск повторил первый: %+v", again)
	}

	vasya := sessionAt(strangerID, w.place.ID, now.Add(-time.Minute))
	wantRefused(t, "посторонний", w.request("app/passes", vasya, "", true), http.StatusForbidden, "TG_NOT_MEMBER")
	wantRefused(t, "без сессии", w.request("app/passes", "", "", true), http.StatusUnauthorized, "TG_SESSION")
	wantRefused(t, "сессия без места", w.request("app/passes", w.hubSession(annaUser), "", true), http.StatusNotFound,
		"TG_PLACE_UNKNOWN")
	wantRefused(t, "тело — не JSON", w.request("app/passes", boris, "[", true), http.StatusBadRequest,
		"INVALID_REQUEST")
	if n := w.rows("SELECT count(*) FROM telegram.passes"); n != 2 {
		t.Fatalf("пропусков в учёте %d, ждали 2", n)
	}
}

func TestIssuePassNoMeeting(t *testing.T) {
	// У места нет встречи — приглашать некуда: 404 TG_NO_MEETING, в учёте ничего.
	w := newWorld(t)
	w.guests()
	anna, _ := w.open(annaUser, w.place.ID)
	wantRefused(t, "место без встречи", w.request("app/passes", anna, "", true), http.StatusNotFound, "TG_NO_MEETING")
	wantRefused(t, "список места без встречи", w.call(http.MethodGet, "app/passes", anna, ""), http.StatusNotFound,
		"TG_NO_MEETING")
	if n := w.rows("SELECT count(*) FROM telegram.passes"); n != 0 {
		t.Fatalf("пропусков в учёте %d", n)
	}
	// Адрес Mini App не разобран — ссылку строить не от чего: TG_OFF, а не ссылка на зашитый домен.
	w.bind(w.place.ID)
	w.api.guestURL = ""
	wantRefused(t, "без адреса страницы гостя", w.request("app/passes", anna, "", true),
		http.StatusServiceUnavailable, "TG_OFF")
}

func TestIssuePassDayLimit(t *testing.T) {
	// Review Focus 5: 11-й пропуск участника за сутки — 429 с Retry-After не больше часа, и после перезапуска службы
	// тоже: счёт — в базе, а не в памяти. Попытки — 20 на человека за 10 минут, до тела.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	for range passesPerMember {
		w.invite(boris)
	}
	refused := w.request("app/passes", boris, "", true)
	wantRefused(t, "11-й пропуск", refused, http.StatusTooManyRequests, "TG_RATE_LIMIT")
	if got := refused.header.Get("Retry-After"); got != "3600" {
		t.Fatalf("Retry-After 11-го %q, ждали 3600: не больше часа", got)
	}
	w.restart()
	refused = w.request("app/passes", boris, "", true)
	wantRefused(t, "11-й пропуск после перезапуска", refused, http.StatusTooManyRequests, "TG_RATE_LIMIT")
	if got := refused.header.Get("Retry-After"); got != "3600" {
		t.Fatalf("Retry-After после перезапуска %q, ждали 3600", got)
	}
	// Другой участник своё выдаёт: предел — на пару (встреча, человек).
	anna, _ := w.open(annaUser, w.place.ID)
	w.invite(anna)
	if n := w.rows("SELECT count(*) FROM telegram.passes"); n != passesPerMember+1 {
		t.Fatalf("пропусков в учёте %d, ждали %d", n, passesPerMember+1)
	}
	// Попытки после перезапуска: одна уже была; до двадцати — суточный отказ, двадцать первая — предел попыток, тело
	// не читается.
	for i := 2; i <= passTriesPerPerson; i++ {
		if a := w.request("app/passes", boris, "", true); a.header.Get("Retry-After") != "3600" {
			t.Fatalf("попытка %d: %d %s (Retry-After %q)", i, a.status, a.raw, a.header.Get("Retry-After"))
		}
	}
	body := &watchedBody{body: "{}"}
	over := w.requestFrom("app/passes", boris, body, true)
	wantRefused(t, "21-я попытка", over, http.StatusTooManyRequests, "TG_RATE_LIMIT")
	if wait, _ := strconv.Atoi(over.header.Get("Retry-After")); wait <= 0 || wait > 600 || body.read.Load() {
		t.Fatalf("21-я попытка: Retry-After %q, тело читалось — %v", over.header.Get("Retry-After"),
			body.read.Load())
	}
}

func TestPassList(t *testing.T) {
	// Список: участнику — свои пропуски, админу беседы — все; состояние, вошёл ли гость и его имя (только у вошедшего:
	// забранный, а не вошедший — без имени, Ruling 22), остаток суток — свой и встречи. Постороннему — отказ.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	first := w.invite(boris)
	second := w.invite(boris)
	third := w.invite(anna)
	dbExec(t, w.address, "UPDATE telegram.passes SET issued_at = issued_at - interval '2 minutes' WHERE id = $1",
		first.ID)
	dbExec(t, w.address, "UPDATE telegram.passes SET issued_at = issued_at - interval '1 minute' WHERE id = $1",
		second.ID)
	if a := w.guestIn(first.token(), "Олег", guestKey(1)); a.status != http.StatusOK {
		t.Fatalf("вход гостя: %d %s", a.status, a.raw)
	}
	// Второй пропуск забрали, а ядро гостя не впустило (встреча не шла): пропуск забран, гость не вошёл.
	g.set(func(f *fakeGuests) { f.door = refusing(http.StatusConflict, "GUEST_MEETING_CLOSED") })
	wantRefused(t, "встреча не идёт", w.guestIn(second.token(), "Мария", guestKey(2)), http.StatusConflict,
		"TG_MEETING_IDLE")
	g.set(func(f *fakeGuests) { f.door = nil })

	type item struct {
		ID        string    `json:"id"`
		State     string    `json:"state"`
		Entered   bool      `json:"entered"`
		Guest     *string   `json:"guest"`
		Inviter   *string   `json:"inviter"`
		Mine      bool      `json:"mine"`
		ExpiresAt time.Time `json:"expiresAt"`
	}
	type reply struct {
		Passes []item `json:"passes"`
		Left   struct {
			Mine    int `json:"mine"`
			Meeting int `json:"meeting"`
		} `json:"left"`
	}
	list := func(token string) reply {
		t.Helper()
		a := w.call(http.MethodGet, "app/passes", token, "")
		if a.status != http.StatusOK || a.header.Get("Cache-Control") != "no-store" {
			t.Fatalf("список: %d %s", a.status, a.raw)
		}
		var got reply
		decodeStrict(t, a.raw, &got)
		return got
	}
	mine := list(boris)
	if len(mine.Passes) != 2 || mine.Passes[0].ID != second.ID || mine.Passes[1].ID != first.ID ||
		mine.Left.Mine != passesPerMember-2 || mine.Left.Meeting != passesPerMeeting-3 {
		t.Fatalf("список Бориса: %+v", mine)
	}
	if claimed := mine.Passes[0]; claimed.State != "used" || claimed.Entered || claimed.Guest != nil ||
		!claimed.Mine || text(claimed.Inviter) != "Борис" || !claimed.ExpiresAt.Equal(second.ExpiresAt) {
		t.Fatalf("забранный, а не вошедший пропуск: %+v — ждали без имени гостя", claimed)
	}
	if used := mine.Passes[1]; used.State != "used" || !used.Entered || text(used.Guest) != "Олег" || !used.Mine {
		t.Fatalf("пропуск вошедшего гостя: %+v", used)
	}
	all := list(anna)
	if len(all.Passes) != 3 || all.Passes[0].ID != third.ID || !all.Passes[0].Mine || all.Passes[1].Mine ||
		all.Passes[2].Mine || all.Left.Mine != passesPerMember-1 || all.Left.Meeting != passesPerMeeting-3 {
		t.Fatalf("список админа: %+v", all)
	}
	if waiting := all.Passes[0]; waiting.State != "waiting" || waiting.Entered || waiting.Guest != nil ||
		text(waiting.Inviter) != "Анна Смирнова" || !waiting.ExpiresAt.Equal(third.ExpiresAt) {
		t.Fatalf("ждущий пропуск: %+v", waiting)
	}
	if empty := list(w.member(veraID, "Вера")); len(empty.Passes) != 0 || empty.Passes == nil ||
		empty.Left.Mine != passesPerMember {
		t.Fatalf("список Веры: %+v", empty)
	}
	wantRefused(t, "список постороннему", w.call(http.MethodGet, "app/passes",
		sessionAt(strangerID, w.place.ID, now.Add(-time.Minute)), ""), http.StatusForbidden, "TG_NOT_MEMBER")
	journal := w.log.String()
	for name, leak := range map[string]string{"номер пропуска": first.ID, "имя гостя": "Олег", "имя второго": "Мария"} {
		if strings.Contains(journal, leak) {
			t.Errorf("в журнале %s: %s", name, journal)
		}
	}
}

func TestPassLookDoesNotClaim(t *testing.T) {
	// Review Focus 4: страницу гостя читают боты предпросмотра и те, кому ссылку переслали, — десять «что за пропуск»
	// пропуск не забирают и ядро не трогают; после них первый нажавший «Войти гостем» входит.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	w.core.take()
	for i := range 10 {
		key := ""
		if i%2 == 1 {
			key = guestKey(byte(i))
		}
		got := w.ticket(w.look(invited.token(), key))
		if text(got.Inviter) != "Анна Смирнова" || got.Title != chatTitle || got.Claimed {
			t.Fatalf("билет %d: %+v", i, got)
		}
	}
	if row := w.passRow(invited.ID); row.Claimed != nil || row.Identity != nil || row.KeyHash != nil || row.Reason != nil {
		t.Fatalf("десять look забрали пропуск: %+v", row)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("look спросил ядро: %d запросов", len(calls))
	}
	if a := w.guestIn(invited.token(), "Олег", guestKey(42)); a.status != http.StatusOK {
		t.Fatalf("вход после десяти look: %d %s", a.status, a.raw)
	}
	if got := w.ticket(w.look(invited.token(), guestKey(42))); !got.Claimed || got.Title != chatTitle {
		t.Fatalf("билет своего устройства после входа: %+v", got)
	}
	// Не пропуск по образцу — 400; ключ не по образцу — 400: до учёта.
	for name, body := range map[string]string{
		"короткий пропуск": `{"pass":"` + invited.token()[:21] + `"}`,
		"без пропуска":     `{}`,
		"ключ короче":      `{"pass":"` + invited.token() + `","key":"` + guestKey(1)[:42] + `"}`,
		"пустой ключ":      `{"pass":"` + invited.token() + `","key":""}`,
		"не JSON":          `pass`,
	} {
		wantRefused(t, name, w.guestFrom(otherIP, "passes/look", body), http.StatusBadRequest, "INVALID_REQUEST")
	}
}

func TestPassEnterClaimsAndAdmits(t *testing.T) {
	// Первый нажавший «Войти гостем» забирает пропуск: ядру — дверь гостя с новой личностью, именем гостя и именем
	// пригласившего, без `enteredAt` (это первый вход), от имени браузера (`X-Cord-Client: web`, Ruling 19); гостю —
	// Admission ядра как есть. В учёте — личность, хэш ключа (а не ключ), имя и время первого входа — по часам ядра
	// (`snapshot.serverTime` ответа), а не службы.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	invited := w.invite(boris)
	w.core.take()
	key := guestKey(7)

	a := w.guestIn(invited.token(), "  Олег \t Петров ", key)
	if a.status != http.StatusOK || a.raw != guestAdmission(roomID, coreTime) ||
		a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("вход гостя: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if asks := presenceAsks(calls); !slices.Equal(asks, []string{`POST {"rooms":["` + roomID + `"]}`}) {
		t.Fatalf("снимок до забора: %v", asks)
	}
	doors := guestCalls(calls)
	if len(doors) != 1 || doors[0].Method != http.MethodPost ||
		doors[0].Path != "/internal/telegram/rooms/"+roomID+"/guest" {
		t.Fatalf("дверь гостя: %+v", doors)
	}
	body := doors[0].Body
	identity, _ := body["identity"].(string)
	command, _ := body["commandId"].(string)
	if body["name"] != "Олег Петров" || body["invitedBy"] != "Борис" || !uuidFormat.MatchString(command) ||
		len(body) != 4 {
		t.Fatalf("тело двери гостя: %s — ждали commandId, identity, name, invitedBy и ничего больше", doors[0].Raw)
	}
	raw, err := base64.RawURLEncoding.DecodeString(identity)
	if err != nil || len(raw) != store.IdentitySize {
		t.Fatalf("личность гостя %q: %v", identity, err)
	}
	h := doors[0].Header
	if got := h.Values("X-Cord-Client"); !slices.Equal(got, []string{"web"}) {
		t.Errorf("X-Cord-Client %v, ждали web: гость входит из браузера", got)
	}
	if got := h.Values("X-Real-IP"); !slices.Equal(got, []string{personIP}) {
		t.Errorf("X-Real-IP %v, ждали %s", got, personIP)
	}
	if h.Get("X-Service-Secret") == "" || h.Get("X-Internal-Secret") != "" {
		t.Errorf("ключ службы %q, секрет шлюза %q", h.Get("X-Service-Secret"), h.Get("X-Internal-Secret"))
	}
	row := w.passRow(invited.ID)
	if !bytes.Equal(row.Identity, raw) || !bytes.Equal(row.KeyHash, hashed("guest-key:", key)) ||
		bytes.Contains(row.KeyHash, []byte(key)) || row.Guest != "Олег Петров" || row.Claimed == nil ||
		row.Entered == nil || !row.Entered.Equal(time.UnixMilli(coreTime)) || row.Reason != nil {
		t.Fatalf("забранный пропуск в учёте: %+v — время входа ждали по часам ядра (%v)", row,
			time.UnixMilli(coreTime))
	}
	// Личность гостя — не личность кого-то из людей и не пропуск.
	if n := w.rows("SELECT count(*) FROM telegram.people WHERE identity = $1", raw); n != 0 {
		t.Fatal("личность гостя совпала с личностью человека")
	}
	// Вход гостя с выходом из другой встречи: `leave` уходит ядру.
	w.later(time.Minute)
	if a := w.guestFrom(personIP, "passes/enter", mustJSON(map[string]any{"pass": invited.token(), "name": "Олег",
		"key": key, "leave": otherRoom})); a.status != http.StatusOK {
		t.Fatalf("вход с leave: %d %s", a.status, a.raw)
	}
	if doors := guestCalls(w.core.take()); len(doors) != 1 || doors[0].Body["leave"] != otherRoom {
		t.Fatalf("leave не дошёл до ядра: %+v", doors)
	}
}

func TestPassEnterRetryAfterLostAnswer(t *testing.T) {
	// Review Focus 4: ответ потерян в пути — гость не заперт: повтор с тем же ключом входит той же личностью, а не
	// получает «Пропуск уже использован». И когда не ответило само ядро: пропуск остался за устройством.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	key := guestKey(3)
	g.set(func(f *fakeGuests) {
		f.door = func(coreCall) (int, string) { return http.StatusBadGateway, "<html>Bad Gateway</html>" }
	})
	w.core.take()
	wantRefused(t, "ядро не ответило", w.guestIn(invited.token(), "Олег", key), http.StatusServiceUnavailable, "TG_OFF")
	lost := guestCalls(w.core.take())
	if len(lost) != 2 || lost[0].Body["commandId"] != lost[1].Body["commandId"] ||
		lost[0].Body["identity"] != lost[1].Body["identity"] {
		t.Fatalf("ядру без ответа — один повтор с тем же телом: %+v", lost)
	}
	if row := w.passRow(invited.ID); row.Claimed == nil || row.Entered != nil || row.Reason != nil {
		t.Fatalf("после молчания ядра пропуск: %+v — ждали забранным, без входа", row)
	}
	g.set(func(f *fakeGuests) { f.door = nil })
	for attempt := 1; attempt <= 2; attempt++ {
		a := w.guestIn(invited.token(), "Олег", key)
		if a.status != http.StatusOK {
			t.Fatalf("повтор %d с тем же ключом: %d %s", attempt, a.status, a.raw)
		}
		doors := guestCalls(w.core.take())
		if len(doors) != 1 || doors[0].Body["identity"] != lost[0].Body["identity"] {
			t.Fatalf("повтор %d: личность другая или запросов %d", attempt, len(doors))
		}
		if _, returning := doors[0].Body["enteredAt"]; returning != (attempt == 2) {
			t.Fatalf("повтор %d: enteredAt в теле — %v", attempt, returning)
		}
	}
}

func TestPassSecondDeviceRefused(t *testing.T) {
	// Review Focus 4: ссылку переслали — второе устройство (без ключа, с чужим ключом) видит «Пропуск уже
	// использован»: ни названия встречи, ни имени пригласившего в отказе нет, ядро не спрошено, учёт не тронут.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	if a := w.guestIn(invited.token(), "Олег", guestKey(1)); a.status != http.StatusOK {
		t.Fatalf("первое устройство: %d %s", a.status, a.raw)
	}
	before := w.passRow(invited.ID)
	w.core.take()
	for name, a := range map[string]answer{
		"look без ключа":       w.look(invited.token(), ""),
		"look с чужим ключом":  w.look(invited.token(), guestKey(2)),
		"enter с чужим ключом": w.guestIn(invited.token(), "Мария", guestKey(2)),
	} {
		wantRefused(t, name, a, http.StatusGone, "TG_PASS_USED")
		for _, leak := range []string{chatTitle, "Анна", "Олег", roomID} {
			if strings.Contains(a.raw, leak) {
				t.Errorf("%s: в отказе %q: %s", name, leak, a.raw)
			}
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("второе устройство дошло до ядра: %d запросов", len(calls))
	}
	after := w.passRow(invited.ID)
	if !bytes.Equal(after.Identity, before.Identity) || !bytes.Equal(after.KeyHash, before.KeyHash) ||
		after.Guest != "Олег" || after.Reason != nil {
		t.Fatalf("второе устройство изменило пропуск: %+v", after)
	}
	// Вход без ключа — не вход: 400.
	wantRefused(t, "enter без ключа", w.guestFrom(personIP, "passes/enter",
		`{"pass":"`+invited.token()+`","name":"Мария"}`), http.StatusBadRequest, "INVALID_REQUEST")
}

func TestPassReenterSameDevice(t *testing.T) {
	// Возвращение: то же устройство входит снова — ядру уходит та же личность и `enteredAt` первого входа: время ядра
	// из первого ответа (`snapshot.serverTime`, миллисекунды), а не часы службы и не время следующих входов; время
	// первого входа в учёте не двигается; имя — последнее.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	key := guestKey(5)
	first := time.UnixMilli(coreTime)
	if a := w.guestIn(invited.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("первый вход: %d %s", a.status, a.raw)
	}
	was := guestCalls(w.core.take())
	for i, name := range []string{"Олег", "Олег Петров"} {
		w.later(7 * time.Minute)
		if a := w.guestIn(invited.token(), name, key); a.status != http.StatusOK {
			t.Fatalf("возвращение %d: %d %s", i+1, a.status, a.raw)
		}
		calls := w.core.take()
		doors := guestCalls(calls)
		if len(doors) != 1 || doors[0].Body["identity"] != was[0].Body["identity"] ||
			doors[0].Body["enteredAt"] != float64(first.UnixMilli()) || doors[0].Body["invitedBy"] != "Анна Смирнова" {
			t.Fatalf("возвращение %d: тело %s; ждали личность первого входа и enteredAt %d", i+1, doors[0].Raw,
				first.UnixMilli())
		}
		if asks := presenceAsks(calls); len(asks) != 0 {
			t.Fatalf("возвращение %d спросило снимок: забранному пропуску он не нужен", i+1)
		}
	}
	if row := w.passRow(invited.ID); row.Entered == nil || !row.Entered.Equal(first) || row.Guest != "Олег Петров" {
		t.Fatalf("после возвращений: вошёл %v (ждали %v), имя %q", row.Entered, first, row.Guest)
	}
}

func TestPassEnteredAtWithoutCoreTime(t *testing.T) {
	// Ответ ядра без времени сервера (так оно не отвечает): время первого входа — по часам службы, с предупреждением
	// в журнале, — лишь бы оно было: без него пропуск не погас бы вместе со встречей.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	g.set(func(f *fakeGuests) {
		f.door = func(coreCall) (int, string) { return http.StatusOK, admission(roomID, chatTitle) }
	})
	if a := w.guestIn(invited.token(), "Олег", guestKey(1)); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if row := w.passRow(invited.ID); row.Entered == nil || !row.Entered.Equal(w.clock()) {
		t.Fatalf("время входа %v, ждали часы службы %v", row.Entered, w.clock())
	}
	if !strings.Contains(w.log.String(), "нет времени сервера") {
		t.Fatalf("в журнале нет предупреждения: %s", w.log.String())
	}
}

func TestPassExpiredUnclaimed(t *testing.T) {
	// Пропуск — 24 часа на первый вход: не забранный за сутки не действует (и look, и вход), ядро не спрошено, в учёте
	// — `expired`. Забранный, но так и не вошедший (встреча была завершена) — тоже, и ядро забывает личность гостя.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	waiting, held := w.invite(anna), w.invite(anna)
	g.set(func(f *fakeGuests) { f.door = refusing(http.StatusConflict, "GUEST_MEETING_CLOSED") })
	wantRefused(t, "встреча завершена после забора", w.guestIn(held.token(), "Олег", guestKey(1)),
		http.StatusConflict, "TG_MEETING_IDLE")
	g.set(func(f *fakeGuests) { f.door = nil })
	identity := w.passRow(held.ID).Identity
	if identity == nil {
		t.Fatal("пропуск не остался за устройством")
	}
	w.overdue(waiting.ID)
	w.overdue(held.ID)
	w.core.take()

	wantRefused(t, "look просроченного", w.look(waiting.token(), ""), http.StatusGone, "TG_PASS_EXPIRED")
	if w.reason(waiting.ID) != "" {
		t.Fatal("look записал конец пропуска: он в учёт не пишет")
	}
	wantRefused(t, "вход по просроченному", w.guestIn(waiting.token(), "Мария", guestKey(2)), http.StatusGone,
		"TG_PASS_EXPIRED")
	if calls := w.core.take(); len(calls) != 0 || w.reason(waiting.ID) != store.PassExpired {
		t.Fatalf("просроченный: запросов к ядру %d, причина %q", len(calls), w.reason(waiting.ID))
	}
	wantRefused(t, "look забранного без входа", w.look(held.token(), guestKey(1)), http.StatusGone, "TG_PASS_EXPIRED")
	wantRefused(t, "вход забранного без входа", w.guestIn(held.token(), "Олег", guestKey(1)), http.StatusGone,
		"TG_PASS_EXPIRED")
	calls := w.core.take()
	if gone := forgets(calls); len(calls) != 1 || len(gone) != 1 ||
		gone[0].Body["identity"] != base64.RawURLEncoding.EncodeToString(identity) ||
		w.reason(held.ID) != store.PassExpired {
		t.Fatalf("забранный без входа: запросы %d, причина %q — ждали одно «забудь личность гостя»", len(calls),
			w.reason(held.ID))
	}
	// Вошедшему срок первого входа не помеха: пропуск живёт до закрытия встречи.
	seated := w.invite(anna)
	if a := w.guestIn(seated.token(), "Пётр", guestKey(3)); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	w.overdue(seated.ID)
	if a := w.guestIn(seated.token(), "Пётр", guestKey(3)); a.status != http.StatusOK {
		t.Fatalf("возвращение вошедшего через сутки: %d %s", a.status, a.raw)
	}
}

func TestPassMeetingIdle(t *testing.T) {
	// Р14: гость не открывает завершённую встречу и не тратит на неё пропуск — снимок ядра до забора: встреча завершена
	// — 409 TG_MEETING_IDLE, пропуск не забран, дверь гостя не спрошена. Когда встреча пошла — войти может и другое
	// устройство. Ядро не ответило о встрече — TG_OFF, тоже без забора.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	g.set(func(f *fakeGuests) { f.state[roomID] = "closed" })
	w.core.take()
	wantRefused(t, "встреча завершена", w.guestIn(invited.token(), "Олег", guestKey(1)), http.StatusConflict,
		"TG_MEETING_IDLE")
	calls := w.core.take()
	if row := w.passRow(invited.ID); row.Claimed != nil || row.Reason != nil || len(guestCalls(calls)) != 0 ||
		len(presenceAsks(calls)) != 1 {
		t.Fatalf("завершённая встреча: пропуск %+v, запросов двери гостя %d", row, len(guestCalls(calls)))
	}
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == presencePath {
			return http.StatusBadGateway, "<html>Bad Gateway</html>"
		}
		return 0, ""
	})
	wantRefused(t, "ядро не ответило о встрече", w.guestIn(invited.token(), "Олег", guestKey(1)),
		http.StatusServiceUnavailable, "TG_OFF")
	if row := w.passRow(invited.ID); row.Claimed != nil {
		t.Fatal("пропуск забран при молчащем ядре")
	}
	// Встреча открыта и пуста — не «завершена»: гость входит (решает ядро). Входит другое устройство — пропуск не был
	// забран первым.
	w.core.respond(g.answer)
	g.set(func(f *fakeGuests) { f.state[roomID] = "open" })
	if a := w.guestIn(invited.token(), "Мария", guestKey(2)); a.status != http.StatusOK {
		t.Fatalf("вход, когда встреча открыта: %d %s", a.status, a.raw)
	}
	// Забранный пропуск и ядро «встреча завершена»: TG_MEETING_IDLE, пропуск остаётся за этим устройством.
	g.set(func(f *fakeGuests) { f.door = refusing(http.StatusConflict, "GUEST_MEETING_CLOSED") })
	wantRefused(t, "ядро: встреча завершена", w.guestIn(invited.token(), "Мария", guestKey(2)), http.StatusConflict,
		"TG_MEETING_IDLE")
	wantRefused(t, "чужое устройство", w.guestIn(invited.token(), "Олег", guestKey(1)), http.StatusGone, "TG_PASS_USED")
	g.set(func(f *fakeGuests) { f.door = nil })
	if a := w.guestIn(invited.token(), "Мария", guestKey(2)); a.status != http.StatusOK || w.reason(invited.ID) != "" {
		t.Fatalf("то же устройство позже: %d %s (причина %q)", a.status, a.raw, w.reason(invited.ID))
	}
}

func TestPassEndsWhenCoreSaysEnded(t *testing.T) {
	// Review Focus 4: встреча закрылась и открылась заново — пропуск погас: ядро отвечает гостю GUEST_PASS_ENDED. Служба
	// сначала сверяет флаги встречи по учёту и повторяет вход тем же телом (Ruling 21), а когда ядро и тогда отвечает 410,
	// заканчивает пропуск (`closed`), забывает личность гостя в ядре и отвечает TG_PASS_EXPIRED — и дальше уже без ядра.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	key := guestKey(1)
	if a := w.guestIn(invited.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	identity := base64.RawURLEncoding.EncodeToString(w.passRow(invited.ID).Identity)
	g.set(func(f *fakeGuests) { f.door = refusing(http.StatusGone, "GUEST_PASS_ENDED") })
	w.core.take()
	wantRefused(t, "встреча открыта заново", w.guestIn(invited.token(), "Олег", key), http.StatusGone,
		"TG_PASS_EXPIRED")
	calls := w.core.take()
	doors, flags := guestCalls(calls), flagCalls(calls)
	if gone := forgets(calls); len(doors) != 2 || doors[0].Raw != doors[1].Raw || len(flags) != 1 ||
		len(gone) != 1 || gone[0].Body["identity"] != identity || w.reason(invited.ID) != store.PassClosed {
		t.Fatalf("конец пропуска: дверь гостя %d, флаги %d, забываний %d, причина %q", len(doors), len(flags), len(gone),
			w.reason(invited.ID))
	}
	if flags[0].Body["placeLocked"] != true || flags[0].Body["pinned"] != true {
		t.Fatalf("флаги по учёту: %s — ждали закрытой местом", flags[0].Raw)
	}
	g.set(func(f *fakeGuests) { f.door = nil })
	wantRefused(t, "после конца", w.guestIn(invited.token(), "Олег", key), http.StatusGone, "TG_PASS_EXPIRED")
	wantRefused(t, "look после конца", w.look(invited.token(), key), http.StatusGone, "TG_PASS_EXPIRED")
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("законченный пропуск дошёл до ядра: %d запросов", len(calls))
	}
}

// flagCalls — запросы флагов встречи беседы среди calls.
func flagCalls(calls []coreCall) []coreCall {
	out := []coreCall{}
	for _, c := range calls {
		if strings.HasSuffix(c.Path, "/flags") {
			out = append(out, c)
		}
	}
	return out
}

func TestPassEndedBeforeFlagsSettled(t *testing.T) {
	// Ruling 21: GUEST_PASS_ENDED ядро отвечает и встрече живой привязки, чьих флагов оно ещё не получило (привязали,
	// пока ядро было недоступно, — сверка догонит до часа). Служба видит свою живую привязку: сверяет флаги, повторяет
	// вход тем же телом — гость входит, пропуск жив, личность гостя ядро не забывает. Сверить не вышло — TG_OFF, пропуск
	// не тронут; ядро встречи не знает — привязка снята, TG_PASS_EXPIRED.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	var mu sync.Mutex
	refused := 0
	g.set(func(f *fakeGuests) {
		f.door = func(coreCall) (int, string) {
			mu.Lock()
			defer mu.Unlock()
			if refused < 1 {
				refused++
				return http.StatusGone, `{"code":"GUEST_PASS_ENDED","detail":"Пропуск больше не действует"}`
			}
			return 0, ""
		}
	})
	w.core.take()
	a := w.guestIn(invited.token(), "Олег", guestKey(1))
	if a.status != http.StatusOK || a.raw != guestAdmission(roomID, coreTime) {
		t.Fatalf("вход после сверки флагов: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	doors, flags := guestCalls(calls), flagCalls(calls)
	if len(doors) != 2 || doors[0].Raw != doors[1].Raw || len(flags) != 1 || len(forgets(calls)) != 0 {
		t.Fatalf("дверь гостя %d, флаги %d, забываний %d — ждали два одинаковых входа, одну сверку и ни одного «забудь»",
			len(doors), len(flags), len(forgets(calls)))
	}
	if row := w.passRow(invited.ID); row.Reason != nil || row.Entered == nil || row.Guest != "Олег" {
		t.Fatalf("пропуск после сверки: %+v — ждали живым, с входом", row)
	}

	// Сверить не вышло (ядро не приняло флаги): TG_OFF, пропуск не тронут, повтора входа нет.
	seated := w.invite(anna)
	g.set(func(f *fakeGuests) { f.door = refusing(http.StatusGone, "GUEST_PASS_ENDED") })
	w.core.respond(func(c coreCall) (int, string) {
		if strings.HasSuffix(c.Path, "/flags") {
			return http.StatusBadGateway, "<html>Bad Gateway</html>"
		}
		return g.answer(c)
	})
	w.core.take()
	wantRefused(t, "флаги не сверены", w.guestIn(seated.token(), "Мария", guestKey(2)), http.StatusServiceUnavailable,
		"TG_OFF")
	calls = w.core.take()
	if row := w.passRow(seated.ID); row.Reason != nil || row.Claimed == nil || len(guestCalls(calls)) != 1 ||
		len(forgets(calls)) != 0 {
		t.Fatalf("сверка не вышла: пропуск %+v, дверь гостя %d, забываний %d", row, len(guestCalls(calls)),
			len(forgets(calls)))
	}

	// Ядро встречи не знает: сверка снимает привязку (`room_gone`) и гасит её пропуски — гостю TG_PASS_EXPIRED.
	w.core.respond(func(c coreCall) (int, string) {
		if strings.HasSuffix(c.Path, "/flags") {
			return http.StatusNotFound, `{"code":"ROOM_NOT_FOUND","detail":"Встречи нет"}`
		}
		return g.answer(c)
	})
	wantRefused(t, "встречи нет", w.guestIn(seated.token(), "Мария", guestKey(2)), http.StatusGone, "TG_PASS_EXPIRED")
	if _, bound := w.boundTo(w.place.ID); bound || w.reason(seated.ID) != store.PassUnbound {
		t.Fatalf("встречи нет: привязка действует %v, причина пропуска %q", bound, w.reason(seated.ID))
	}
}

func TestPassIssuerLeft(t *testing.T) {
	// Ruling 24: выдавшего исключили из беседы — его пропуском больше не войти. Забор спрашивает членство выдавшего (как
	// у входа: из кэша, «никто» не помнится): нет его в беседе — пропуск закончен (`issuer_left`), гостю TG_PASS_EXPIRED,
	// ядро не спрошено. Выдавший в беседе — гость входит.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	left, stays := w.invite(boris), w.invite(anna)
	w.tg.set(memberID, "kicked")
	w.later(webapp.CacheFor + time.Second)
	w.core.take()
	w.tg.take()

	wantRefused(t, "выдавшего исключили", w.guestIn(left.token(), "Олег", guestKey(1)), http.StatusGone,
		"TG_PASS_EXPIRED")
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("пропуск исключённого дошёл до ядра: %d запросов", len(calls))
	}
	if asks := w.tg.take("getChatMember"); len(asks) != 1 || !strings.Contains(asks[0], strconv.FormatInt(memberID, 10)) {
		t.Fatalf("спросы Telegram: %v — ждали одно о выдавшем", asks)
	}
	if row := w.passRow(left.ID); row.Reason == nil || *row.Reason != store.PassIssuerLeft || row.Claimed != nil {
		t.Fatalf("пропуск исключённого: %+v — ждали законченным `issuer_left`, не забранным", row)
	}
	wantRefused(t, "look после конца", w.look(left.token(), ""), http.StatusGone, "TG_PASS_EXPIRED")
	wantRefused(t, "вход после конца", w.guestIn(left.token(), "Олег", guestKey(1)), http.StatusGone, "TG_PASS_EXPIRED")
	if asks := w.tg.take("getChatMember"); len(asks) != 0 {
		t.Fatalf("законченный пропуск спросил Telegram: %v", asks)
	}

	// Выдавшая в беседе (кэш истёк — спрос Telegram): гость входит.
	if a := w.guestIn(stays.token(), "Мария", guestKey(2)); a.status != http.StatusOK {
		t.Fatalf("пропуск участницы беседы: %d %s", a.status, a.raw)
	}
	if asks := w.tg.take("getChatMember"); len(asks) != 1 {
		t.Fatalf("спросы Telegram о выдавшей: %v", asks)
	}
	if w.reason(stays.ID) != "" {
		t.Fatalf("пропуск участницы закончен: %q", w.reason(stays.ID))
	}
	// Telegram не ответил о выдавшем — пропуск не тронут, гостю TG_OFF.
	waiting := w.invite(anna)
	w.later(webapp.CacheFor + time.Second)
	w.tg.refuse["getChatMember"] = `{"ok":false,"error_code":502,"description":"Bad Gateway"}`
	wantRefused(t, "Telegram не ответил", w.guestIn(waiting.token(), "Пётр", guestKey(3)),
		http.StatusServiceUnavailable, "TG_OFF")
	if row := w.passRow(waiting.ID); row.Reason != nil || row.Claimed != nil {
		t.Fatalf("Telegram не ответил: пропуск %+v — ждали нетронутым", row)
	}
}

func TestPassEnterRoomGone(t *testing.T) {
	// Встречу удалили в Cord: дверь гостя отвечает ROOM_NOT_FOUND (или снимок — «встречи нет») — привязка снята
	// (`room_gone`), её пропуски закончены (`unbound`), гостю — TG_PASS_EXPIRED.
	for name, arrange := range map[string]func(g *fakeGuests){
		"дверь гостя": func(g *fakeGuests) { g.door = refusing(http.StatusNotFound, "ROOM_NOT_FOUND") },
		"снимок":      func(g *fakeGuests) { g.state[roomID] = "gone" },
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			g := w.guests()
			w.bind(w.place.ID)
			anna, _ := w.open(annaUser, w.place.ID)
			invited, other := w.invite(anna), w.invite(anna)
			g.set(arrange)
			wantRefused(t, "встречи нет", w.guestIn(invited.token(), "Олег", guestKey(1)), http.StatusGone,
				"TG_PASS_EXPIRED")
			if _, bound := w.boundTo(w.place.ID); bound || w.revokedAs(w.place.ID) != store.RevokedRoomGone {
				t.Fatalf("привязка: действует %v, причина %q", bound, w.revokedAs(w.place.ID))
			}
			for _, id := range []string{invited.ID, other.ID} {
				if got := w.reason(id); got != store.PassUnbound {
					t.Fatalf("пропуск снятой привязки: причина %q, ждали unbound", got)
				}
			}
		})
	}
}

func TestPassEnterCoreRefusals(t *testing.T) {
	// Отказ ядра по существу — гостю как есть: имя не принято — он его поправит и войдёт тем же устройством (в учёте —
	// имя, под которым вошёл); «уже во встрече» — со встречей, из которой предлагают выйти.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	key := guestKey(1)
	g.set(func(f *fakeGuests) {
		f.door = func(c coreCall) (int, string) {
			if c.Body["name"] == "Cord" {
				return http.StatusBadRequest, `{"code":"NAME_RESERVED","detail":"Это имя занято"}`
			}
			return 0, ""
		}
	})
	refused := w.guestIn(invited.token(), "Cord", key)
	if refused.status != http.StatusBadRequest || refused.code() != "NAME_RESERVED" ||
		refused.body["detail"] != "Это имя занято" {
		t.Fatalf("имя не принято: %d %s", refused.status, refused.raw)
	}
	if doors := guestCalls(w.core.take()); len(doors) != 1 {
		t.Fatalf("отказ имени: запросов двери гостя %d — гостю запасного имени не дают", len(doors))
	}
	// Ruling 22: имя, которое ядро отвергло, в учёт не легло — пропуск забран за устройством, а имени у него нет.
	if row := w.passRow(invited.ID); row.Claimed == nil || row.Guest != "" || row.Entered != nil {
		t.Fatalf("после отказа имени: %+v — ждали забранным, без имени и входа", row)
	}
	if a := w.guestIn(invited.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("вход с другим именем: %d %s", a.status, a.raw)
	}
	if row := w.passRow(invited.ID); row.Guest != "Олег" || row.Entered == nil {
		t.Fatalf("после правки имени: %+v", row)
	}
	g.set(func(f *fakeGuests) {
		f.door = func(coreCall) (int, string) {
			return http.StatusConflict, `{"code":"ALREADY_IN_MEETING","detail":"Вы уже во встрече «Другая»","roomId":"` +
				otherRoom + `","title":"Другая"}`
		}
	})
	busy := w.guestIn(invited.token(), "Олег", key)
	if busy.status != http.StatusConflict || busy.code() != "ALREADY_IN_MEETING" || busy.body["roomId"] != otherRoom ||
		busy.body["title"] != "Другая" {
		t.Fatalf("уже во встрече: %d %s", busy.status, busy.raw)
	}
	if w.reason(invited.ID) != "" {
		t.Fatalf("отказ ядра закончил пропуск: %q", w.reason(invited.ID))
	}
}

func TestPassEnterBody(t *testing.T) {
	// Тело входа гостя: пропуск и ключ — по образцу, имя — 1…40 знаков UTF-16 (как меряет ядро) после сжатия пробелов,
	// leave — UUID. Иначе 400 до учёта и ядра. Без адреса от шлюза — TG_OFF: вход идёт в ядро от имени человека.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	w.core.take()
	token, key := invited.token(), guestKey(1)
	for name, body := range map[string]map[string]any{
		"без имени":         {"pass": token, "key": key},
		"имя из пробелов":   {"pass": token, "key": key, "name": " \t "},
		"имя в 41 знак":     {"pass": token, "key": key, "name": strings.Repeat("я", 41)},
		"21 эмодзи":         {"pass": token, "key": key, "name": strings.Repeat("😀", 21)},
		"имя числом":        {"pass": token, "key": key, "name": 5},
		"ключ в 42 знака":   {"pass": token, "key": key[:42], "name": "Олег"},
		"ключ в 44 знака":   {"pass": token, "key": key + "A", "name": "Олег"},
		"ключ не base64url": {"pass": token, "key": strings.Repeat("+", 43), "name": "Олег"},
		"пропуск короче":    {"pass": token[:21], "key": key, "name": "Олег"},
		"leave — не UUID":   {"pass": token, "key": key, "name": "Олег", "leave": "room"},
		// Ruling 22: `\u0000` база не примет (был бы 5xx на каждый вход), прочие управляющие — тоже не имя.
		"имя с \\u0000":  {"pass": token, "key": key, "name": "Олег\u0000"},
		"имя с \\u0007":  {"pass": token, "key": key, "name": "Ол\u0007ег"},
		"имя с \\u009b":  {"pass": token, "key": key, "name": "Олег\u009b"},
		"имя из \\u0000": {"pass": token, "key": key, "name": "\u0000"},
	} {
		wantRefused(t, name, w.guestFrom(otherIP, "passes/enter", mustJSON(body)), http.StatusBadRequest,
			"INVALID_REQUEST")
	}
	r := httptest.NewRequest(http.MethodPost, Prefix+"passes/enter", strings.NewReader(mustJSON(map[string]any{
		"pass": token, "key": key, "name": "Олег"})))
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "TG_OFF") {
		t.Fatalf("мимо шлюза: %d %s", rec.Code, rec.Body.String())
	}
	if calls, row := w.core.take(), w.passRow(invited.ID); len(calls) != 0 || row.Claimed != nil {
		t.Fatalf("негодные тела дошли до ядра (%d) или забрали пропуск (%+v)", len(calls), row)
	}
	// Ровно 40 знаков UTF-16 (20 эмодзи) — имя.
	if a := w.guestIn(token, strings.Repeat("😀", 20), key); a.status != http.StatusOK {
		t.Fatalf("имя в 40 знаков: %d %s", a.status, a.raw)
	}
}

func TestPassEnterAtOnce(t *testing.T) {
	// Review Focus 4: ссылку переслали — восемь устройств жмут «Войти гостем» разом: входит одно, остальным — «Пропуск
	// уже использован», дверь гостя ядра спрошена один раз. А одно устройство, нажавшее дважды разом, входит оба раза
	// одной личностью.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	w.core.take()
	const devices = 8
	answers := make([]answer, devices)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range devices {
		wg.Go(func() {
			<-start
			answers[i] = w.guestFrom(fmt.Sprintf("203.0.113.%d", 100+i), "passes/enter", mustJSON(map[string]any{
				"pass": invited.token(), "name": "Гость", "key": guestKey(byte(i + 1))}))
		})
	}
	close(start)
	wg.Wait()
	in := 0
	for i, a := range answers {
		switch {
		case a.status == http.StatusOK:
			in++
		case a.status != http.StatusGone || a.code() != "TG_PASS_USED":
			t.Errorf("устройство %d: %d %s", i, a.status, a.raw)
		}
	}
	if doors := guestCalls(w.core.take()); in != 1 || len(doors) != 1 {
		t.Fatalf("вошло %d, запросов двери гостя %d; ждали по одному", in, len(doors))
	}

	twice := w.invite(anna)
	same := make([]answer, 2)
	start = make(chan struct{})
	for i := range same {
		wg.Go(func() {
			<-start
			same[i] = w.guestFrom(otherIP, "passes/enter", mustJSON(map[string]any{"pass": twice.token(),
				"name": "Олег", "key": guestKey(77)}))
		})
	}
	close(start)
	wg.Wait()
	doors := guestCalls(w.core.take())
	if same[0].status != http.StatusOK || same[1].status != http.StatusOK || len(doors) != 2 ||
		doors[0].Body["identity"] != doors[1].Body["identity"] {
		t.Fatalf("одно устройство дважды разом: %d и %d, запросов %d", same[0].status, same[1].status, len(doors))
	}
}

func TestPassRevokeKicksGuest(t *testing.T) {
	// Review Focus 4: отозванный гость выходит и не возвращается. Отзыв забранного пропуска: ядро забывает личность
	// гостя (гость выходит), пропуск закончен (`revoked`), 204; повторный вход того же устройства — TG_PASS_EXPIRED без
	// ядра. Ядро не ответило — 503 TG_OFF, пропуск не тронут, отзыв можно повторить.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	key := guestKey(1)
	if a := w.guestIn(invited.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	identity := base64.RawURLEncoding.EncodeToString(w.passRow(invited.ID).Identity)
	w.core.take()
	w.tg.take()

	g.set(func(f *fakeGuests) {
		f.forgetting = func(coreCall) (int, string) { return http.StatusBadGateway, "<html>Bad Gateway</html>" }
	})
	wantRefused(t, "ядро не забыло", w.call(http.MethodDelete, "app/passes/"+invited.ID, anna, ""),
		http.StatusServiceUnavailable, "TG_OFF")
	if w.reason(invited.ID) != "" {
		t.Fatalf("пропуск тронут при молчащем ядре: %q", w.reason(invited.ID))
	}
	if a := w.guestIn(invited.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("гость неотозванного пропуска: %d %s", a.status, a.raw)
	}
	g.set(func(f *fakeGuests) { f.forgetting = nil })
	w.core.take()

	a := w.call(http.MethodDelete, "app/passes/"+invited.ID, anna, "")
	if a.status != http.StatusNoContent || a.raw != "" {
		t.Fatalf("отзыв: %d %s", a.status, a.raw)
	}
	// «Забудь» — ровно дважды: до конца пропуска (гость выходит) и после (вошедший между ними тоже выходит).
	calls := w.core.take()
	gone := forgets(calls)
	if len(gone) != 2 || len(gone) != len(calls) {
		t.Fatalf("отзыв: запросы к ядру %d, из них «забудь» %d — ждали ровно два «забудь»", len(calls), len(gone))
	}
	for _, c := range gone {
		if c.Body["identity"] != identity || len(c.Body) != 1 {
			t.Fatalf("ядру забыть: %s — ждали личность гостя", c.Raw)
		}
	}
	if w.reason(invited.ID) != store.PassRevoked {
		t.Fatalf("причина %q, ждали revoked", w.reason(invited.ID))
	}
	if asks := w.tg.take("getChatMember"); len(asks) != 0 {
		t.Fatalf("отзыв своего пропуска спросил Telegram: %v", asks)
	}
	wantRefused(t, "отозванный гость", w.guestIn(invited.token(), "Олег", key), http.StatusGone, "TG_PASS_EXPIRED")
	wantRefused(t, "look отозванного", w.look(invited.token(), key), http.StatusGone, "TG_PASS_EXPIRED")
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("отозванный гость дошёл до ядра: %d запросов", len(calls))
	}
	// Повтор отзыва — 204, и ядро забывает личность ещё раз: так доводится вывод гостя, который сорвался.
	if a := w.call(http.MethodDelete, "app/passes/"+invited.ID, anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("повтор отзыва: %d %s", a.status, a.raw)
	}
	if gone := forgets(w.core.take()); len(gone) != 1 || gone[0].Body["identity"] != identity {
		t.Fatalf("повтор отзыва: «забудь» %d", len(gone))
	}
	// Не забранный пропуск отзывается без ядра; после отзыва его не забрать.
	waiting := w.invite(anna)
	if a := w.call(http.MethodDelete, "app/passes/"+waiting.ID, anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("отзыв ждущего: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 || w.reason(waiting.ID) != store.PassRevoked {
		t.Fatalf("отзыв ждущего: запросов к ядру %d, причина %q", len(calls), w.reason(waiting.ID))
	}
	wantRefused(t, "вход по отозванному", w.guestIn(waiting.token(), "Мария", guestKey(2)), http.StatusGone,
		"TG_PASS_EXPIRED")
}

func TestPassRevokedWhileEntering(t *testing.T) {
	// Отзыв успел, пока гость входил (ядро его уже впустило): запись входа видит законченный пропуск — служба выводит
	// гостя (ядро забывает личность) и отвечает TG_PASS_EXPIRED, а не Admission.
	w := newWorld(t)
	g := w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	g.set(func(f *fakeGuests) {
		f.door = func(coreCall) (int, string) {
			if _, _, err := w.st.EndPass(t.Context(), invited.ID, store.PassRevoked); err != nil {
				t.Errorf("EndPass: %v", err)
			}
			return 0, ""
		}
	})
	w.core.take()
	a := w.guestIn(invited.token(), "Олег", guestKey(1))
	wantRefused(t, "отозван, пока входил", a, http.StatusGone, "TG_PASS_EXPIRED")
	if strings.Contains(a.raw, pass) {
		t.Fatalf("гостю отозванного пропуска ушёл пропуск сеанса: %s", a.raw)
	}
	calls := w.core.take()
	doors, gone := guestCalls(calls), forgets(calls)
	if len(doors) != 1 || len(gone) != 1 || gone[0].Body["identity"] != doors[0].Body["identity"] {
		t.Fatalf("запросов двери %d, «забудь» %d — ждали по одному и одну личность", len(doors), len(gone))
	}
}

func TestPassClaimedWhileRevoking(t *testing.T) {
	// Ruling 22, Review Focus 4: админ отзывает чужой ждущий пропуск, а гость забирает его, пока админа проверяет
	// Telegram (getChatMember мимо кэша). Отзыв видел пропуск не забранным — до конца пропуска ядру «забудь» не шло; конец
	// возвращает пропуск с личностью гостя — и ядро забывает её ровно один раз. Ядро тогда не ответило — TG_OFF: пропуск
	// уже закончен (`revoked`), и повтор отзыва доводит вывод гостя.
	for _, coreAnswers := range []bool{true, false} {
		t.Run(fmt.Sprintf("ядро отвечает %v", coreAnswers), func(t *testing.T) {
			w := newWorld(t)
			g := w.guests()
			w.bind(w.place.ID)
			anna, _ := w.open(annaUser, w.place.ID)
			boris, _ := w.open(borisUser, w.place.ID)
			invited := w.invite(boris)
			raw := bytes.Repeat([]byte{9}, store.IdentitySize)
			identity := base64.RawURLEncoding.EncodeToString(raw)
			w.tg.while("getChatMember", func() {
				if ok, err := w.st.ClaimPass(t.Context(), invited.ID, raw, hashed("guest-key:", guestKey(9))); err != nil ||
					!ok {
					t.Errorf("гость не забрал пропуск во время отзыва: %v, %v", ok, err)
				}
			})
			if !coreAnswers {
				g.set(func(f *fakeGuests) {
					f.forgetting = func(coreCall) (int, string) { return http.StatusBadGateway, "<html>Bad Gateway</html>" }
				})
			}
			w.core.take()
			a := w.call(http.MethodDelete, "app/passes/"+invited.ID, anna, "")
			calls := w.core.take()
			gone := forgets(calls)
			if coreAnswers {
				if a.status != http.StatusNoContent || len(gone) != 1 || len(calls) != 1 ||
					gone[0].Body["identity"] != identity {
					t.Fatalf("отзыв забранного по ходу: %d %s, «забудь» %d из %d запросов", a.status, a.raw, len(gone),
						len(calls))
				}
			} else {
				wantRefused(t, "ядро не забыло гостя", a, http.StatusServiceUnavailable, "TG_OFF")
				if len(gone) == 0 || gone[0].Body["identity"] != identity {
					t.Fatalf("«забудь» не ушло ядру: %d", len(gone))
				}
			}
			if w.reason(invited.ID) != store.PassRevoked {
				t.Fatalf("причина %q, ждали revoked", w.reason(invited.ID))
			}
			if coreAnswers {
				return
			}
			// Повтор отзыва — ядро ответило: личность забыта, 204.
			g.set(func(f *fakeGuests) { f.forgetting = nil })
			if a := w.call(http.MethodDelete, "app/passes/"+invited.ID, anna, ""); a.status != http.StatusNoContent {
				t.Fatalf("повтор отзыва: %d %s", a.status, a.raw)
			}
			if gone := forgets(w.core.take()); len(gone) != 1 || gone[0].Body["identity"] != identity {
				t.Fatalf("повтор отзыва: «забудь» %d", len(gone))
			}
		})
	}
}

func TestShownInviter(t *testing.T) {
	// Имя пригласившего на билете — по правилу ядра для подписи «кто пригласил» (`Names.inviter`): без невидимых и
	// переворачивающих знаков, пробелы по одному; слово под Cord, администратора, модератора или поддержку (целиком, и
	// кириллицей, похожей на латиницу) — подписи нет; не длиннее 40 знаков.
	for value, want := range map[string]string{
		"Анна Смирнова":                "Анна Смирнова",
		"  Анна   Смирнова ":           "Анна Смирнова",
		"Ан\u200bна\u202e":             "Анна",
		"Корделия":                     "Корделия",
		"Админка Пети":                 "Админка Пети",
		"cordova":                      "cordova",
		"Поддержка Cord":               "",
		"Сord":                         "", // С — кириллица
		"АДМИН":                        "",
		"Тех-поддержка":                "",
		"support_team":                 "",
		"Анна (модератор)":             "",
		"Cord2":                        "Cord2",
		"\u200b \u00ad":                "",
		"":                             "",
		strings.Repeat("я", 45):        strings.Repeat("я", 40),
		strings.Repeat("я", 39) + " б": strings.Repeat("я", 39),
	} {
		got := shownInviter(value)
		if (want == "") != (got == nil) || (got != nil && *got != want) {
			t.Errorf("shownInviter(%q) = %v, ждали %q", value, text(got), want)
		}
	}
}

func TestPassLookHidesReservedInviter(t *testing.T) {
	// Билет не подписан именем, которого ядро в подписи участника не покажет: «Поддержка Cord приглашает вас…» — нет,
	// «Вас приглашают во встречу …». А ядру при входе имя уходит как есть — решает оно.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	tricky := w.member(veraID, "Поддержка Cord")
	invited := w.invite(tricky)
	if ticket := w.ticket(w.look(invited.token(), "")); ticket.Inviter != nil || ticket.Title != chatTitle {
		t.Fatalf("билет: пригласивший %v, название %q — ждали без подписи", text(ticket.Inviter), ticket.Title)
	}
}

func TestPassRevokeByAdminAndStranger(t *testing.T) {
	// Отзывает выдавший (без Telegram) или админ беседы (getChatMember мимо кэша). Участник, не выдававший пропуск, —
	// TG_NOT_ADMIN; посторонний — TG_NOT_MEMBER; чужая встреча, незнакомый и негодный номер — 404 TG_PASS_UNKNOWN без
	// спроса Telegram. Попытки — 20 на человека за 10 минут.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	vera := w.member(veraID, "Вера")
	vasya := sessionAt(strangerID, w.place.ID, now.Add(-time.Minute))
	first, second := w.invite(boris), w.invite(boris)
	// Пропуск встречи другой беседы — и админу этой он чужой.
	elsewhere := w.otherChat()
	w.bindAs(elsewhere.ID, otherRoom, "Другая")
	annaThere, _ := w.open(annaUser, elsewhere.ID)
	foreign := w.invite(annaThere)
	w.tg.take()
	w.core.take()

	revoke := func(token, id string) answer {
		t.Helper()
		return w.call(http.MethodDelete, "app/passes/"+id, token, "")
	}
	wantRefused(t, "участник, не выдавший", revoke(vera, first.ID), http.StatusForbidden, "TG_NOT_ADMIN")
	wantRefused(t, "посторонний", revoke(vasya, first.ID), http.StatusForbidden, "TG_NOT_MEMBER")
	if asks := w.tg.take("getChatMember"); len(asks) != 2 {
		t.Fatalf("чужой пропуск: спросов Telegram %d, ждали 2 (мимо кэша)", len(asks))
	}
	for name, id := range map[string]string{"незнакомый": strings.Repeat("Z", 16), "негодный": "pass",
		"чужой встречи": foreign.ID} {
		wantRefused(t, name, revoke(anna, id), http.StatusNotFound, "TG_PASS_UNKNOWN")
	}
	wantRefused(t, "без сессии", revoke("", first.ID), http.StatusUnauthorized, "TG_SESSION")
	wantRefused(t, "сессия хаба", revoke(w.hubSession(annaUser), first.ID), http.StatusNotFound, "TG_PASS_UNKNOWN")
	if asks := w.tg.take("getChatMember"); len(asks) != 0 {
		t.Fatalf("пропуск, которого нет: спросы Telegram %v", asks)
	}
	for _, id := range []string{first.ID, second.ID, foreign.ID} {
		if w.reason(id) != "" {
			t.Fatalf("отказы закончили пропуск: %q", w.reason(id))
		}
	}
	if a := revoke(boris, first.ID); a.status != http.StatusNoContent {
		t.Fatalf("выдавший: %d %s", a.status, a.raw)
	}
	if asks := w.tg.take("getChatMember"); len(asks) != 0 {
		t.Fatalf("свой пропуск: спросы Telegram %v", asks)
	}
	if a := revoke(anna, second.ID); a.status != http.StatusNoContent {
		t.Fatalf("админ: %d %s", a.status, a.raw)
	}
	if asks := w.tg.take("getChatMember"); len(asks) != 1 {
		t.Fatalf("админ отзывает чужой пропуск: спросов Telegram %d, ждали 1 (мимо кэша)", len(asks))
	}
	if w.reason(first.ID) != store.PassRevoked || w.reason(second.ID) != store.PassRevoked {
		t.Fatalf("причины %q и %q", w.reason(first.ID), w.reason(second.ID))
	}
	// Предел попыток: Вера уже пробовала раз.
	for i := 2; i <= passRevokeTriesPerPerson; i++ {
		revoke(vera, first.ID)
	}
	over := revoke(vera, first.ID)
	wantRefused(t, "21-я попытка", over, http.StatusTooManyRequests, "TG_RATE_LIMIT")
	if over.header.Get("Retry-After") == "" {
		t.Fatal("нет Retry-After")
	}
}

func TestUnbindEndsPasses(t *testing.T) {
	// Р8, Р15: встречу отвязали — пропуски гаснут (`unbound`), и забранный: по нему больше не войти; сидящего гостя
	// отвязка не выводит (ядру «забудь» не уходит). То же — когда привязку сняли мимо доводки: вход сам заканчивает
	// пропуск.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	seated, waiting := w.invite(anna), w.invite(anna)
	key := guestKey(1)
	if a := w.guestIn(seated.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	w.core.take()
	if a := w.unbindPlace(anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("отвязка: %d %s", a.status, a.raw)
	}
	if gone := forgets(w.core.take()); len(gone) != 0 {
		t.Fatalf("отвязка вывела гостя: «забудь» %d", len(gone))
	}
	for name, id := range map[string]string{"забранный": seated.ID, "ждущий": waiting.ID} {
		if got := w.reason(id); got != store.PassUnbound {
			t.Fatalf("%s пропуск после отвязки: причина %q", name, got)
		}
	}
	wantRefused(t, "гость после отвязки", w.guestIn(seated.token(), "Олег", key), http.StatusGone, "TG_PASS_EXPIRED")
	wantRefused(t, "ждущий после отвязки", w.guestIn(waiting.token(), "Мария", guestKey(2)), http.StatusGone,
		"TG_PASS_EXPIRED")
	wantRefused(t, "look после отвязки", w.look(waiting.token(), ""), http.StatusGone, "TG_PASS_EXPIRED")
	wantRefused(t, "список после отвязки", w.call(http.MethodGet, "app/passes", anna, ""), http.StatusNotFound,
		"TG_NO_MEETING")
	if doors := guestCalls(w.core.take()); len(doors) != 0 {
		t.Fatalf("пропуск отвязанной встречи дошёл до ядра: %d", len(doors))
	}

	// Привязку сняли прямо в учёте (доводка не дошла): пропуск ещё без конца — вход его заканчивает сам.
	w.bind(w.place.ID)
	left := w.invite(anna)
	if _, found, err := w.st.Unbind(t.Context(), w.place.ID, roomID, store.RevokedBotRemoved); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	wantRefused(t, "look без привязки", w.look(left.token(), ""), http.StatusGone, "TG_PASS_EXPIRED")
	if w.reason(left.ID) != "" {
		t.Fatal("look закончил пропуск: он в учёт не пишет")
	}
	wantRefused(t, "вход без привязки", w.guestIn(left.token(), "Олег", guestKey(3)), http.StatusGone,
		"TG_PASS_EXPIRED")
	if got := w.reason(left.ID); got != store.PassUnbound {
		t.Fatalf("пропуск снятой привязки: причина %q", got)
	}
	// Отвязка создателем из Cord гасит пропуски так же.
	rooms := w.cordRooms(map[string]*cordRoom{})
	creator := w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	fromCord := w.invite(creator)
	if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/places/"+w.place.ID, roomPass, personIP); a.status !=
		http.StatusNoContent {
		t.Fatalf("отвязка создателем: %d %s", a.status, a.raw)
	}
	if got := w.reason(fromCord.ID); got != store.PassUnbound {
		t.Fatalf("пропуск после отвязки создателем: причина %q", got)
	}
}

func TestGuestsOffSwitch(t *testing.T) {
	// Review Focus 5: TELEGRAM_GUESTS_OFF гасит выдачу пропусков и вход гостя без отката — 503 TG_OFF до учёта, ядра и
	// Telegram; список и отзыв работают — гостя можно вывести и при выключенных пропусках.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	seated, waiting := w.invite(anna), w.invite(anna)
	key := guestKey(1)
	if a := w.guestIn(seated.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	w.api.guestsOff = true
	w.core.take()
	w.tg.take()
	wantRefused(t, "выдача", w.request("app/passes", anna, "", true), http.StatusServiceUnavailable, "TG_OFF")
	wantRefused(t, "look", w.look(waiting.token(), ""), http.StatusServiceUnavailable, "TG_OFF")
	wantRefused(t, "вход нового гостя", w.guestIn(waiting.token(), "Мария", guestKey(2)),
		http.StatusServiceUnavailable, "TG_OFF")
	wantRefused(t, "возвращение гостя", w.guestIn(seated.token(), "Олег", key), http.StatusServiceUnavailable, "TG_OFF")
	if calls, asks := w.core.take(), w.tg.take("getChatMember"); len(calls) != 0 || len(asks) != 0 {
		t.Fatalf("выключенные пропуски спросили ядро (%d) или Telegram (%d)", len(calls), len(asks))
	}
	if n := w.rows("SELECT count(*) FROM telegram.passes"); n != 2 || w.passRow(waiting.ID).Claimed != nil {
		t.Fatalf("выключенные пропуски тронули учёт: строк %d", n)
	}
	if a := w.call(http.MethodGet, "app/passes", anna, ""); a.status != http.StatusOK {
		t.Fatalf("список: %d %s", a.status, a.raw)
	}
	if a := w.call(http.MethodDelete, "app/passes/"+seated.ID, anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("отзыв: %d %s", a.status, a.raw)
	}
	if gone := forgets(w.core.take()); len(gone) == 0 || w.reason(seated.ID) != store.PassRevoked {
		t.Fatalf("отзыв при выключенных пропусках: «забудь» %d, причина %q", len(gone), w.reason(seated.ID))
	}
	// Вход участника беседы от переключателя не зависит.
	w.core.respond(nil)
	if a := w.request("app/enter", anna, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход участника: %d %s", a.status, a.raw)
	}
	// Включили обратно — ждущий пропуск жив.
	w.api.guestsOff = false
	w.guests()
	if a := w.guestIn(waiting.token(), "Мария", guestKey(2)); a.status != http.StatusOK {
		t.Fatalf("вход после включения: %d %s", a.status, a.raw)
	}
}

func TestPassMissCountsAgainstAddress(t *testing.T) {
	// Review Focus 5: перебор пропусков с адреса. Запросы гостя — 20 на адрес (сеть /64) за 10 минут, до тела; каждый
	// промах — ещё и в общий счёт отказов без опознания адреса (30 за 10 минут). Адрес, исчерпавший отказы, не узнаёт
	// и о настоящем пропуске; другой адрес не страдает.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	invited := w.invite(anna)
	miss := func(n int) string {
		return base64.RawURLEncoding.EncodeToString(append(bytes.Repeat([]byte{0xEE}, 15), byte(n)))
	}
	const prober = "2001:db8:aa:1::1"
	for i := range guestAsksPerIP {
		route := "passes/look"
		body := map[string]any{"pass": miss(i)}
		if i%2 == 1 {
			route, body["name"], body["key"] = "passes/enter", "Гость", guestKey(9)
		}
		// Адрес меняется в своей сети /64 — счёт общий.
		a := w.guestFrom(fmt.Sprintf("2001:db8:aa:1::%x", i+1), route, mustJSON(body))
		wantRefused(t, fmt.Sprintf("промах %d", i+1), a, http.StatusNotFound, "TG_PASS_UNKNOWN")
	}
	body := &watchedBody{body: `{"pass":"` + invited.token() + `"}`}
	r := httptest.NewRequest(http.MethodPost, Prefix+"passes/look", body)
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", prober)
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" || body.read.Load() {
		t.Fatalf("21-й запрос гостя с адреса: %d, тело читалось — %v", rec.Code, body.read.Load())
	}
	// Двадцать промахов съели двадцать из тридцати отказов без опознания этого адреса: ещё десять — и 429.
	bad := func() answer {
		r := httptest.NewRequest(http.MethodPost, Prefix+"app/session", nil)
		r.Header.Set("Authorization", "tma подделка")
		r.Header.Set("X-Internal-Secret", secret)
		r.Header.Set("X-Real-IP", prober)
		rec := httptest.NewRecorder()
		w.api.ServeHTTP(rec, r)
		a := answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}
		_ = json.Unmarshal(rec.Body.Bytes(), &a.body)
		return a
	}
	for i := range strangersPerIP - guestAsksPerIP {
		wantRefused(t, fmt.Sprintf("отказ без опознания %d", i+1), bad(), http.StatusUnauthorized, "TG_INIT_DATA")
	}
	wantRefused(t, "отказы адреса исчерпаны", bad(), http.StatusTooManyRequests, "TG_RATE_LIMIT")
	// Предел запросов гостя отпустил (прошло 10 минут), а отказы без опознания исчерпаны заново: настоящий пропуск с
	// этого адреса не отличить от выдуманного — 429 без поиска.
	w.later(10 * time.Minute)
	for range strangersPerIP {
		bad()
	}
	wantRefused(t, "настоящий пропуск с адреса перебора", w.guestFrom(prober, "passes/look",
		`{"pass":"`+invited.token()+`"}`), http.StatusTooManyRequests, "TG_RATE_LIMIT")
	// Другой адрес смотрит и входит.
	if got := w.ticket(w.guestFrom(otherIP, "passes/look", `{"pass":"`+invited.token()+`"}`)); got.Title != chatTitle {
		t.Fatalf("билет с другого адреса: %+v", got)
	}
	if row := w.passRow(invited.ID); row.Claimed != nil {
		t.Fatal("перебор забрал пропуск")
	}
	journal := w.log.String()
	for i := range guestAsksPerIP {
		if strings.Contains(journal, miss(i)) {
			t.Fatalf("в журнале выдуманный пропуск: %s", journal)
		}
	}
	if strings.Contains(journal, "2001:db8") {
		t.Fatalf("в журнале адрес гостя: %s", journal)
	}
}

func TestPassAfterInviterErased(t *testing.T) {
	// Р15, Ruling 31: выдавший удалил данные — не забранный пропуск погас, забранный жив, но имени удалившего в нём
	// больше нет: билет без пригласившего, а следующий вход гостя идёт в ядро без `invitedBy` — ядро снимает подпись.
	w := newWorld(t)
	w.guests()
	w.bind(w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	seated, waiting := w.invite(boris), w.invite(boris)
	key := guestKey(1)
	if a := w.guestIn(seated.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	w.core.respond(nil)
	if a := w.call(http.MethodDelete, "app/me", boris, ""); a.status != http.StatusNoContent {
		t.Fatalf("удаление данных: %d %s", a.status, a.raw)
	}
	w.guests()
	if w.reason(waiting.ID) != store.PassErased || w.reason(seated.ID) != "" {
		t.Fatalf("после удаления данных: ждущий %q, забранный %q", w.reason(waiting.ID), w.reason(seated.ID))
	}
	for _, id := range []string{seated.ID, waiting.ID} {
		if row := w.passRow(id); row.Inviter != "" {
			t.Fatalf("имя удалившего данные осталось в пропуске: %q", row.Inviter)
		}
	}
	wantRefused(t, "не забранный пропуск удалившего", w.look(waiting.token(), ""), http.StatusGone, "TG_PASS_EXPIRED")
	if got := w.ticket(w.look(seated.token(), key)); got.Inviter != nil || !got.Claimed {
		t.Fatalf("билет после удаления данных: %+v", got)
	}
	w.core.take()
	if a := w.guestIn(seated.token(), "Олег", key); a.status != http.StatusOK {
		t.Fatalf("возвращение гостя: %d %s", a.status, a.raw)
	}
	doors := guestCalls(w.core.take())
	if _, named := doors[0].Body["invitedBy"]; len(doors) != 1 || named {
		t.Fatalf("ядру ушло имя удалившего данные: %s", doors[0].Raw)
	}
}

// passJourney — путь гостевого пропуска для журнала (TestNoSecretsInLog): выдача, билет, вход, чужое устройство,
// промах, отказы ядра (с личностью и встречей в его фразе), отзыв при ядре, что не забыло, отзыв, отвязка. Ответ — то,
// чего в журнале быть не должно.
func (w *world) passJourney(anna string) map[string]string {
	w.t.Helper()
	g := w.guests()
	w.bindAs(w.place.ID, roomID, chatTitle)
	key, other := guestKey(0x21), guestKey(0x22)
	const guestName, secondName = "Олег Гостев", "Мария Гостева"
	first, second := w.invite(anna), w.invite(anna)
	w.look(first.token(), "")
	if a := w.guestIn(first.token(), guestName, key); a.status != http.StatusOK {
		w.t.Fatalf("вход гостя: %d %s", a.status, a.raw)
	}
	row := w.passRow(first.ID)
	identity := base64.RawURLEncoding.EncodeToString(row.Identity)
	w.look(first.token(), other)
	w.guestIn(first.token(), secondName, other)
	missed := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xDD}, 16))
	w.look(missed, "")
	w.guestIn(missed, secondName, other)
	w.guestFrom(personIP, "passes/enter", `{"pass":"`+second.token()+`"}`)
	g.set(func(f *fakeGuests) {
		f.door = func(coreCall) (int, string) {
			return http.StatusBadRequest, `{"code":"NAME_RESERVED","detail":"` + guestName + " " + identity + " " +
				roomID + `"}`
		}
	})
	w.guestIn(first.token(), guestName, key)
	g.set(func(f *fakeGuests) {
		f.door = nil
		f.forgetting = func(coreCall) (int, string) {
			return http.StatusBadRequest, `{"code":"INVALID_REQUEST","detail":"identity ` + identity + `"}`
		}
	})
	w.call(http.MethodGet, "app/passes", anna, "")
	w.call(http.MethodDelete, "app/passes/"+first.ID, anna, "")
	g.set(func(f *fakeGuests) { f.forgetting = nil })
	w.call(http.MethodDelete, "app/passes/"+first.ID, anna, "")
	w.guestIn(first.token(), guestName, key)
	w.guestIn(second.token(), secondName, other)
	w.call(http.MethodDelete, "app/places/current/meeting", anna, "")
	w.guestIn(second.token(), secondName, other)
	w.core.respond(nil)

	leaks := map[string]string{"имя гостя": "Гостев", "личность гостя": identity,
		"личность гостя hex": hex.EncodeToString(row.Identity)}
	for i, p := range []passReply{first, second} {
		n := strconv.Itoa(i)
		leaks["гостевой пропуск "+n] = p.token()
		leaks["номер пропуска "+n] = p.ID
		leaks["хэш пропуска "+n] = hex.EncodeToString(hashed("pass:", p.token()))
		leaks["хэш пропуска (base64) "+n] = base64.StdEncoding.EncodeToString(hashed("pass:", p.token()))
	}
	for i, k := range []string{key, other} {
		n := strconv.Itoa(i)
		leaks["ключ гостя "+n] = k
		leaks["хэш ключа гостя "+n] = hex.EncodeToString(hashed("guest-key:", k))
		leaks["хэш ключа гостя (base64) "+n] = base64.StdEncoding.EncodeToString(hashed("guest-key:", k))
	}
	leaks["выдуманный пропуск"] = missed
	return leaks
}
