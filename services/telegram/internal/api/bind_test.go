package api

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// Код привязки из Cord и привязка существующей встречи к месту (шаг 4б, задача 3).

// roomPass — пропуск комнаты создателя встречи Cord, как его несёт браузер (`участник.секрет`): в журнал он не идёт.
const roomPass = "5b1d7c4e-0000-4000-8000-0000000000aa.room-pass-do-not-log"

// otherIP — второй адрес человека от шлюза: пределы адреса у него свои.
const otherIP = "198.51.100.23"

// cordRoom — встреча Cord у подменного ядра: название, флаги и связана ли личность привязавшего с создателем.
type cordRoom struct {
	title                             string
	placeLocked, placeFounded, hosted bool
}

// fakeRooms — двери встречи шага 4б у подменного ядра: `owner` с пропуском roomPass — PlaceOwner, с другим — 403
// FORBIDDEN, встречи нет — 404 ROOM_NOT_FOUND; `flags` и `title` — 204 и запоминаются во встрече. flags — свой ответ
// на флаги (n — какой это запрос флагов, с 1; 0 — как обычно). owners — личности, с которыми спрашивали `owner`.
type fakeRooms struct {
	mu     sync.Mutex
	rooms  map[string]*cordRoom
	flags  func(n int) (int, string)
	n      int
	owners []string
}

// cordRooms — подменное ядро знает встречи rooms (прочие двери — как обычно).
func (w *world) cordRooms(rooms map[string]*cordRoom) *fakeRooms {
	f := &fakeRooms{rooms: rooms}
	w.core.respond(f.answer)
	return f
}

func (f *fakeRooms) answer(c coreCall) (int, string) {
	rest, ok := strings.CutPrefix(c.Path, "/internal/telegram/rooms/")
	room, door, nested := strings.Cut(rest, "/")
	if !ok || !nested {
		return 0, ""
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	known := f.rooms[room]
	const gone = `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`
	switch door {
	case "owner":
		identity, _ := c.Body["identity"].(string)
		f.owners = append(f.owners, identity)
		if known == nil {
			return http.StatusNotFound, gone
		}
		if c.Body["credential"] != roomPass {
			return http.StatusForbidden, `{"status":403,"code":"FORBIDDEN","detail":"Доступ закрыт или отозван"}`
		}
		return http.StatusOK, mustJSON(map[string]any{"title": known.title, "placeLocked": known.placeLocked,
			"placeFounded": known.placeFounded, "hosted": known.hosted})
	case "seat":
		if known == nil {
			return http.StatusNotFound, gone
		}
		switch c.Body["credential"] {
		case roomPass:
			return http.StatusOK, `{"name":"Анна","guest":false,"people":3}`
		case guestSeatPass:
			return http.StatusOK, `{"name":"Гость","guest":true,"people":3}`
		}
		return http.StatusForbidden, `{"status":403,"code":"FORBIDDEN","detail":"Доступ закрыт или отозван"}`
	case "flags":
		f.n++
		if f.flags != nil {
			if status, body := f.flags(f.n); status != 0 {
				return status, body
			}
		}
		if known == nil {
			return http.StatusNotFound, gone
		}
		known.placeLocked = c.Body["placeLocked"] == true
		return http.StatusNoContent, ""
	case "title":
		if known == nil {
			return http.StatusNotFound, gone
		}
		known.title, _ = c.Body["title"].(string)
		return http.StatusNoContent, ""
	}
	return 0, ""
}

// room — встреча подменного ядра сейчас (копия).
func (f *fakeRooms) room(id string) cordRoom {
	f.mu.Lock()
	defer f.mu.Unlock()
	return *f.rooms[id]
}

// set — встреча id у подменного ядра отныне такая.
func (f *fakeRooms) set(id string, room cordRoom) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rooms[id] = &room
}

// asked — личности, с которыми спрашивали `owner`, с прошлого asked (пусто — без личности).
func (f *fakeRooms) asked() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.owners
	f.owners = nil
	return out
}

// panel — запрос панели Cord к API: метод, путь, пропуск комнаты (пусто — без заголовка) через шлюз с адреса ip.
func (w *world) panel(method, route, credential, ip string) answer {
	w.t.Helper()
	r := httptest.NewRequest(method, Prefix+route, nil)
	if credential != "" {
		r.Header.Set("Authorization", "Bearer "+credential)
	}
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", ip)
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	a := answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}
	_ = json.Unmarshal(rec.Body.Bytes(), &a.body)
	return a
}

// codeReply — ответ выдачи кода, как его читает панель Cord.
type codeReply struct {
	Code       string    `json:"code"`
	Link       string    `json:"link"`
	Startgroup string    `json:"startgroup"`
	ExpiresAt  time.Time `json:"expiresAt"`
	Interval   int       `json:"interval"`
}

// long — длинный код из ссылки `startapp`.
func (c codeReply) long() string {
	parsed, err := url.Parse(c.Link)
	if err != nil {
		return ""
	}
	return parsed.Query().Get("startapp")
}

// issue — код встречи room из Cord: `POST rooms/{id}/codes` с пропуском создателя; ответ должен быть 200.
func (w *world) issue(room string) codeReply {
	w.t.Helper()
	a := w.panel(http.MethodPost, "rooms/"+room+"/codes", roomPass, personIP)
	if a.status != http.StatusOK {
		w.t.Fatalf("код встречи: %d %s", a.status, a.raw)
	}
	var reply codeReply
	decodeStrict(w.t, a.raw, &reply)
	return reply
}

// decodeStrict — ответ raw в v; лишнее поле — ошибка: ответ — контракт с вебом.
func decodeStrict(t *testing.T, raw string, v any) {
	t.Helper()
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(v); err != nil {
		t.Fatalf("ответ %s: %v", raw, err)
	}
}

// redeemWith — `POST app/places/current/redeem` по сессии token с телом body.
func (w *world) redeemWith(token, body string) answer {
	w.t.Helper()
	return w.request("app/places/current/redeem", token, body, true)
}

// redeem — предъявить код сессией token; via — способ (пусто — без поля).
func (w *world) redeem(token, code, via string) answer {
	w.t.Helper()
	body := map[string]any{"code": code}
	if via != "" {
		body["via"] = via
	}
	return w.redeemWith(token, mustJSON(body))
}

// codeRow — код в учёте по хэшу короткого кода: использован ли он, отменён ли.
func (w *world) codeRow(short string) (used, canceled bool) {
	w.t.Helper()
	canon, _, _ := bindcode.Parse(short)
	hash := bindcode.Hash(keys.Derive(secret, keys.BindCode), canon, false)
	scanOne(w.t, w.address, "SELECT used_at IS NOT NULL FROM telegram.bind_codes WHERE short_hash = $1 ORDER BY id DESC "+
		"LIMIT 1", hash, &used)
	scanOne(w.t, w.address, "SELECT canceled_at IS NOT NULL FROM telegram.bind_codes WHERE short_hash = $1 "+
		"ORDER BY id DESC LIMIT 1", hash, &canceled)
	return used, canceled
}

// boundTo — действующая привязка места (found false — нет).
func (w *world) boundTo(placeID string) (store.Binding, bool) {
	w.t.Helper()
	b, found, err := w.st.ActiveBinding(w.t.Context(), placeID)
	if err != nil {
		w.t.Fatal(err)
	}
	return b, found
}

// wrongCode — короткий код по образцу, которого никто не выдавал (n — какой).
func wrongCode(n int) string {
	text := strconv.Itoa(1000000 + n)
	return strings.Map(func(r rune) rune { return rune(bindcode.Alphabet[r-'0'+10]) }, text[1:5]) + "-" +
		strings.Map(func(r rune) rune { return rune(bindcode.Alphabet[r-'0'+10]) }, text[3:7])
}

// admins — ещё n админов беседы мира (номера с 8000000100), каждый с сессией на месте placeID.
func (w *world) admins(n int, placeID string) []string {
	w.t.Helper()
	tokens := make([]string, n)
	for i := range n {
		id := int64(8000000100 + i)
		w.tg.set(id, "administrator")
		tokens[i], _ = w.open(map[string]any{"id": id, "first_name": "Админ"}, placeID)
	}
	return tokens
}

// statusReply — ответ опроса панели, как его читает панель Cord.
type statusReply struct {
	Place *placeAnswer `json:"place"`
	Bound *struct {
		By *struct {
			Name     string  `json:"name"`
			Username *string `json:"username"`
		} `json:"by"`
		At     time.Time `json:"at"`
		Method string    `json:"method"`
	} `json:"bound"`
	Host string `json:"host"`
	Code *struct {
		ExpiresAt time.Time `json:"expiresAt"`
	} `json:"code"`
}

// status — опрос панели о встрече room с пропуском создателя; ответ должен быть 200.
func (w *world) status(room string) statusReply {
	w.t.Helper()
	a := w.panel(http.MethodGet, "rooms/"+room, roomPass, personIP)
	if a.status != http.StatusOK {
		w.t.Fatalf("опрос панели: %d %s", a.status, a.raw)
	}
	if got := a.header.Get("Cache-Control"); got != "no-store" {
		w.t.Fatalf("Cache-Control опроса %q, ждали no-store", got)
	}
	var reply statusReply
	decodeStrict(w.t, a.raw, &reply)
	return reply
}

func TestIssueCode(t *testing.T) {
	// Создатель встречи получает код: короткий XXXX-XXXX, ссылки Mini App и startgroup с длинным, срок — 10 минут,
	// опрос — раз в 3 с. Ядру — пропуск комнаты в теле `owner`; в учёте — хэши кода и название встречи сейчас. Новый код
	// отменяет прежний. Ответ не кэшируется.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", roomPass, personIP)
	if a.status != http.StatusOK || a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("код: %d, Cache-Control %q: %s", a.status, a.header.Get("Cache-Control"), a.raw)
	}
	var reply codeReply
	decodeStrict(t, a.raw, &reply)
	canon, isLong, ok := bindcode.Parse(reply.Code)
	if !ok || isLong || len(reply.Code) != 9 || reply.Code[4] != '-' {
		t.Fatalf("короткий код %q", reply.Code)
	}
	long := reply.long()
	if _, isLong, ok := bindcode.Parse(long); !ok || !isLong {
		t.Fatalf("длинный код в ссылке %q", reply.Link)
	}
	if reply.Link != "https://t.me/"+botName+"?startapp="+long+"&mode=fullscreen" ||
		reply.Startgroup != "https://t.me/"+botName+"?startgroup="+long+
			"&admin=pin_messages+manage_topics+manage_chat" || reply.Interval != 3 {
		t.Fatalf("ссылки и опрос: %+v", reply)
	}
	if left := time.Until(reply.ExpiresAt); left < 9*time.Minute || left > 11*time.Minute {
		t.Fatalf("код живёт ещё %v, ждали около 10 минут", left)
	}
	calls := w.core.take()
	if len(calls) != 1 || calls[0].Method != http.MethodPost ||
		calls[0].Path != "/internal/telegram/rooms/"+otherRoom+"/owner" ||
		canonical(calls[0].Raw) != `{"credential":"`+roomPass+`"}` {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	key := keys.Derive(secret, keys.BindCode)
	live, found, err := w.st.LiveCode(t.Context(), otherRoom)
	if err != nil || !found || live.Title != "Планёрка" || !live.ExpiresAt.Equal(reply.ExpiresAt) {
		t.Fatalf("живой код в учёте: %+v, %v, %v", live, found, err)
	}
	for _, c := range []struct {
		hash []byte
		long bool
	}{{bindcode.Hash(key, canon, false), false}, {bindcode.Hash(key, long, true), true}} {
		code, alive, found, err := w.st.CodeByHash(t.Context(), c.hash, c.long)
		if err != nil || !found || !alive || code.ID != live.ID {
			t.Fatalf("код по хэшу (длинный %v): %+v, %v, %v, %v", c.long, code, alive, found, err)
		}
	}

	// «Обновить код» — новый код, прежний больше не жив.
	again := w.issue(otherRoom)
	if again.Code == reply.Code || again.long() == long {
		t.Fatal("новый код совпал с прежним")
	}
	if used, canceled := w.codeRow(reply.Code); used || !canceled {
		t.Fatalf("прежний код: использован %v, отменён %v", used, canceled)
	}
	// Название в коде — то, что ядро называет сейчас.
	rooms.set(otherRoom, cordRoom{title: "Планёрка 2"})
	w.issue(otherRoom)
	if live, _, _ := w.st.LiveCode(t.Context(), otherRoom); live.Title != "Планёрка 2" {
		t.Fatalf("название кода %q", live.Title)
	}

	// «Отмена»: живого кода нет; повтор — тоже 204.
	for range 2 {
		if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/code", roomPass, personIP); a.status !=
			http.StatusNoContent {
			t.Fatalf("отмена кода: %d %s", a.status, a.raw)
		}
	}
	if _, found, _ := w.st.LiveCode(t.Context(), otherRoom); found {
		t.Fatal("после отмены код жив")
	}
	// Номер встречи — в любом регистре: учёт помнит его так, как его называет ядро.
	if a := w.panel(http.MethodPost, "rooms/"+strings.ToUpper(otherRoom)+"/codes", roomPass, personIP); a.status !=
		http.StatusOK {
		t.Fatalf("номер в верхнем регистре: %d %s", a.status, a.raw)
	}
	if _, found, _ := w.st.LiveCode(t.Context(), otherRoom); !found {
		t.Fatal("код встречи, названной в верхнем регистре, не под её номером")
	}
}

func TestIssueCodeNeedsCreator(t *testing.T) {
	// Право создателя решает ядро: его отказ — как есть (403 с кодом ядра), и кода нет. Без пропуска, с негодным
	// номером встречи — отказ без похода в ядро. Ядро без двери (404 без кода) — TG_OFF. Отказы пропуска и «встречи нет»
	// — в счёт отказов без опознания: за пределом адрес не доходит до ядра.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	for _, c := range []struct {
		name, route, credential string
		status                  int
		code                    string
		core                    bool
	}{
		{"чужой пропуск", "rooms/" + otherRoom + "/codes", "someone.else", http.StatusForbidden, "FORBIDDEN", true},
		{"встречи нет", "rooms/" + newRoomID + "/codes", roomPass, http.StatusNotFound, "ROOM_NOT_FOUND", true},
		{"без пропуска", "rooms/" + otherRoom + "/codes", "", http.StatusForbidden, "FORBIDDEN", false},
		{"пропуск длиннее 512", "rooms/" + otherRoom + "/codes", strings.Repeat("x", 513), http.StatusForbidden,
			"FORBIDDEN", false},
		{"номер не UUID", "rooms/not-a-room/codes", roomPass, http.StatusBadRequest, "INVALID_REQUEST", false},
	} {
		a := w.panel(http.MethodPost, c.route, c.credential, personIP)
		if a.status != c.status || a.code() != c.code {
			t.Errorf("%s: %d %s, ждали %d %s", c.name, a.status, a.raw, c.status, c.code)
		}
		if asked := len(w.core.take()) > 0; asked != c.core {
			t.Errorf("%s: ядро спрошено %v, ждали %v", c.name, asked, c.core)
		}
	}
	if n := w.rows("SELECT count(*) FROM telegram.bind_codes"); n != 0 {
		t.Fatalf("кодов в учёте %d после отказов", n)
	}
	// Ядро без двери (откат образа) — служба недоступна, а не «встречи нет».
	w.core.respond(func(coreCall) (int, string) { return http.StatusNotFound, `{"status":404,"error":"Not Found"}` })
	if a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", roomPass, personIP); a.status !=
		http.StatusServiceUnavailable || a.code() != "TG_OFF" {
		t.Fatalf("ядро без двери: %d %s", a.status, a.raw)
	}
	w.core.respond(rooms.answer)

	// Перебор пропусков с адреса: 30 отказов без опознания (вместе с отказами Mini App), дальше — 429 без ядра, и с
	// верным пропуском тоже. Другой адрес — свой предел.
	for i := range strangersPerIP {
		if a := w.panel(http.MethodGet, "rooms/"+otherRoom, "guess-"+strconv.Itoa(i), otherIP); a.status !=
			http.StatusForbidden {
			t.Fatalf("перебор %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.core.take()
	for _, credential := range []string{"guess-x", roomPass} {
		a := w.panel(http.MethodGet, "rooms/"+otherRoom, credential, otherIP)
		if a.status != http.StatusTooManyRequests || a.header.Get("Retry-After") == "" {
			t.Fatalf("после перебора: %d %s", a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом отказов адрес дошёл до ядра: %d", len(calls))
	}
	if a := w.panel(http.MethodGet, "rooms/"+otherRoom, roomPass, personIP); a.status != http.StatusOK {
		t.Fatalf("другой адрес: %d %s", a.status, a.raw)
	}
}

func TestIssueCodeAlreadyBound(t *testing.T) {
	// У встречи уже есть место — кода нет (409 TG_ALREADY_BOUND), и пределы выданных кодов не тратятся.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: chatTitle, placeLocked: true}, newRoomID: {title: "Кино"}})
	w.bindAs(w.place.ID, otherRoom, chatTitle)
	for range codesPerIP + 1 {
		if a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", roomPass, personIP); a.status !=
			http.StatusConflict || a.code() != "TG_ALREADY_BOUND" {
			t.Fatalf("код привязанной встречи: %d %s", a.status, a.raw)
		}
	}
	if n := w.rows("SELECT count(*) FROM telegram.bind_codes"); n != 0 {
		t.Fatalf("кодов в учёте %d", n)
	}
	w.issue(newRoomID)
}

func TestIssueCodeLimits(t *testing.T) {
	// Выданные коды: 6 в час на встречу и 10 в час на адрес — тратит только выданный (отказ ядра не тратит). Записи с
	// пропуском комнаты — 120 за 10 минут на адрес.
	w := newWorld(t)
	const third = "26fd2706-8baf-433b-82eb-8c7fada847da"
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}, newRoomID: {title: "Кино"},
		third: {title: "Шахматы"}})
	for range 3 {
		if a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", "wrong", personIP); a.status !=
			http.StatusForbidden {
			t.Fatalf("чужой пропуск: %d %s", a.status, a.raw)
		}
	}
	for range codesPerRoom {
		w.issue(otherRoom)
	}
	a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", roomPass, personIP)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("7-й код встречи за час: %d %s", a.status, a.raw)
	}
	for range codesPerIP - codesPerRoom {
		w.issue(newRoomID)
	}
	if a := w.panel(http.MethodPost, "rooms/"+newRoomID+"/codes", roomPass, personIP); a.status !=
		http.StatusTooManyRequests {
		t.Fatalf("11-й код адреса за час: %d %s", a.status, a.raw)
	}
	// Другой адрес — свои 10, но встреча — та же: её шестой код ещё можно.
	if a := w.panel(http.MethodPost, "rooms/"+newRoomID+"/codes", roomPass, otherIP); a.status != http.StatusOK {
		t.Fatalf("другой адрес: %d %s", a.status, a.raw)
	}
	w.later(time.Hour)
	w.issue(otherRoom)

	// Записи с пропуском комнаты: 120 за 10 минут на адрес (отмена кода — тоже запись), дальше — 429 без ядра.
	w.later(time.Hour)
	for i := range roomTriesPerIP {
		if a := w.panel(http.MethodDelete, "rooms/"+third+"/code", roomPass, personIP); a.status !=
			http.StatusNoContent {
			t.Fatalf("отмена %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.core.take()
	if a := w.panel(http.MethodDelete, "rooms/"+third+"/code", roomPass, personIP); a.status !=
		http.StatusTooManyRequests {
		t.Fatalf("121-я запись адреса: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом записей адрес дошёл до ядра: %d", len(calls))
	}
	// Опрос панели — свой предел: записи его не тратят (Ruling 2).
	w.status(third)
}

func TestStatusPollsOwnBucket(t *testing.T) {
	// Ruling 2: панель опрашивает `GET rooms/{id}` раз в 3 с, пока на экране код, — быстрее среднего темпа предела
	// записей (1 в 5 с). Опрос — свой предел: 300 за 10 минут на встречу и 600 на адрес. Одна и две панели разных
	// встреч за одним адресом (две вкладки, NAT оператора) — без 429 часами; записи и опросы друг друга не тратят.
	// Опрос встречи засчитывается, когда ядро приняло пропуск (polled, Ruling 9 задачи 3), и тоже упирается в предел.
	a := newAPI(t, webapptest.Token, false)
	start := now
	for second := 0; second < 2*3600; second += 3 {
		at := start.Add(time.Duration(second) * time.Second)
		for _, room := range []string{roomID, otherRoom} {
			if ok, wait := a.roomAllowed(roomPoll, "ip:"+personIP, room, at); !ok {
				t.Fatalf("опрос встречи %s на %d с: 429 (%v)", room, second, wait)
			}
			a.polled(room, at)
		}
	}
	// Встреча, которую опрашивают с разных адресов чаще раза в 2 с, упирается в свои 300 за 10 минут.
	const busy = "busy-room"
	for i := range roomPollsPerRoom {
		if ok, _ := a.roomAllowed(roomPoll, "ip:10.0."+strconv.Itoa(i/200)+"."+strconv.Itoa(i%200), busy,
			start); !ok {
			t.Fatalf("опрос встречи %d — 429", i+1)
		}
		a.polled(busy, start)
	}
	if ok, _ := a.roomAllowed(roomPoll, "ip:10.9.9.9", busy, start); ok {
		t.Fatal("301-й опрос встречи за 10 минут прошёл")
	}
	// Записи адреса исчерпаны — опрос идёт.
	for range roomTriesPerIP {
		if ok, _ := a.roomAllowed(roomWrite, "ip:"+otherIP, roomID, start); !ok {
			t.Fatal("запись в пределе — 429")
		}
	}
	if ok, _ := a.roomAllowed(roomWrite, "ip:"+otherIP, roomID, start); ok {
		t.Fatal("121-я запись адреса прошла")
	}
	if ok, _ := a.roomAllowed(roomPoll, "ip:"+otherIP, newRoomID, start); !ok {
		t.Fatal("опрос после исчерпанных записей — 429")
	}
	// Опрос чаще раза в секунду с одного адреса упирается в его 600 за 10 минут.
	refused := false
	for i := range 2 * roomPollsPerIP {
		room := []string{roomID, otherRoom, newRoomID}[i%3]
		if ok, _ := a.roomAllowed(roomPoll, "ip:"+personIP, room, start.Add(3*time.Hour)); !ok {
			refused = true
			break
		}
	}
	if !refused {
		t.Fatal("опрос без конца с адреса не упёрся в предел")
	}
}

func TestStatusPendingAndBound(t *testing.T) {
	// Опрос панели: до кода — ничего; код выдан — его срок; привязано — место, кто и когда, «Это я»: `off`, а
	// личность привязавшего связана с создателем — `on`. Недоступно — у созданной местом, у созданной личностью и когда
	// привязавший стёрт или без личности. Ядру уходит личность привязавшего, только если она есть.
	w := newWorld(t)
	w.cast()
	rooms := w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	reply := w.status(otherRoom)
	if reply.Place != nil || reply.Bound != nil || reply.Host != "unavailable" || reply.Code != nil {
		t.Fatalf("до кода: %+v", reply)
	}
	if asked := rooms.asked(); !slices.Equal(asked, []string{""}) {
		t.Fatalf("личности ядру до привязки: %q", asked)
	}
	code := w.issue(otherRoom)
	if reply = w.status(otherRoom); reply.Code == nil || !reply.Code.ExpiresAt.Equal(code.ExpiresAt) ||
		reply.Place != nil || reply.Bound != nil {
		t.Fatalf("код выдан: %+v", reply)
	}

	token, _ := w.open(annaUser, w.place.ID)
	if a := w.redeem(token, code.Code, ""); a.status != http.StatusOK {
		t.Fatalf("привязка: %d %s", a.status, a.raw)
	}
	rooms.asked()
	reply = w.status(otherRoom)
	if reply.Place == nil || reply.Place.ID != w.place.ID || reply.Place.ChatTitle != chatTitle || reply.Place.Topic ||
		reply.Place.TopicName != nil {
		t.Fatalf("место привязанной: %+v", reply.Place)
	}
	if reply.Bound == nil || reply.Bound.By == nil || reply.Bound.By.Name != "Анна Смирнова" ||
		reply.Bound.By.Username == nil || *reply.Bound.By.Username != "anna" || reply.Bound.Method != "code" ||
		reply.Bound.At.IsZero() || reply.Host != "off" || reply.Code != nil {
		t.Fatalf("привязано: %+v", reply)
	}
	if asked := rooms.asked(); !slices.Equal(asked, []string{w.identity(adminID)}) {
		t.Fatalf("личность ядру: %q, ждали личность привязавшего", asked)
	}
	rooms.set(otherRoom, cordRoom{title: chatTitle, placeLocked: true, hosted: true})
	if reply = w.status(otherRoom); reply.Host != "on" {
		t.Fatalf("личность связана с создателем: host %q", reply.Host)
	}
	rooms.set(otherRoom, cordRoom{title: chatTitle, placeLocked: true, placeFounded: true})
	if reply = w.status(otherRoom); reply.Host != "unavailable" {
		t.Fatalf("встреча создана личностью: host %q", reply.Host)
	}
	rooms.set(otherRoom, cordRoom{title: chatTitle, placeLocked: true})
	// Привязавший стёрт: кто привязал — неизвестно, «Это я» недоступно, ядру — без личности.
	if err := w.st.Erase(t.Context(), adminID, revocationKeyOf(adminID), time.Now); err != nil {
		t.Fatal(err)
	}
	rooms.asked()
	if reply = w.status(otherRoom); reply.Bound == nil || reply.Bound.By != nil || reply.Host != "unavailable" ||
		reply.Place == nil {
		t.Fatalf("привязавший стёрт: %+v", reply)
	}
	if asked := rooms.asked(); !slices.Equal(asked, []string{""}) {
		t.Fatalf("личность стёртого ядру: %q", asked)
	}

	// Встреча, созданная местом, — «Это я» недоступно.
	rooms.set(roomID, cordRoom{title: topicName, placeLocked: true})
	topic := w.topic(7, topicName, 0, "")
	w.bindAs(topic.ID, roomID, topicName)
	reply = w.status(roomID)
	if reply.Host != "unavailable" || reply.Bound == nil || reply.Bound.Method != "created" || reply.Place == nil ||
		!reply.Place.Topic || reply.Place.TopicName == nil || *reply.Place.TopicName != topicName {
		t.Fatalf("созданная местом: %+v", reply)
	}
}

func TestRedeemBindsAndRetitles(t *testing.T) {
	// Админ вводит код (в любом регистре): привязка `code` с прежним названием, ядру — флаги встречи беседы и название
	// места, привязка и дверь — с названием беседы; код использован. Создание встречи ядро не видит — place_founded не
	// трогается. Ответ — встреча и её название, как у сессии.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	token, _ := w.open(annaUser, w.place.ID)
	w.core.take()
	w.tg.take()
	a := w.redeem(token, strings.ToLower(code.Code), "")
	if a.status != http.StatusOK {
		t.Fatalf("привязка: %d %s", a.status, a.raw)
	}
	var reply struct {
		Meeting meetingAnswer `json:"meeting"`
	}
	decodeStrict(t, a.raw, &reply)
	if reply.Meeting != (meetingAnswer{RoomID: otherRoom, Title: chatTitle}) {
		t.Fatalf("ответ %+v", reply)
	}
	binding, found := w.boundTo(w.place.ID)
	if !found || binding.RoomID != otherRoom || binding.Method != store.BoundCode || binding.Title != chatTitle ||
		binding.PriorTitle != "Планёрка" || binding.BoundBy != adminID {
		t.Fatalf("привязка %+v", binding)
	}
	var calls []string
	for _, c := range w.core.take() {
		calls = append(calls, c.Method+" "+strings.TrimPrefix(c.Path, "/internal/telegram/rooms/"+otherRoom)+" "+
			canonical(c.Raw))
	}
	if want := []string{`PUT /flags {"pinned":true,"placeLocked":true}`, `PUT /title {"title":"` + chatTitle + `"}`}; !slices.Equal(calls, want) {
		t.Fatalf("ядру:\n%s\nждали:\n%s", strings.Join(calls, "\n"), strings.Join(want, "\n"))
	}
	if room := rooms.room(otherRoom); room.title != chatTitle || !room.placeLocked {
		t.Fatalf("встреча в ядре: %+v", room)
	}
	var members, edits []string
	for _, call := range w.tg.take("getChatMember", "editMessageText") {
		method, body, _ := strings.Cut(call, " ")
		if method == "getChatMember" {
			members = append(members, call)
		} else {
			edits = append(edits, method+" "+canonical(body))
		}
	}
	if len(members) != 1 {
		t.Fatalf("членство мимо кэша: %q", members)
	}
	if !slices.Equal(edits, []string{editDoorCall(w.place.ID, meetingDoor(chatTitle))}) {
		t.Fatalf("правки двери: %q", edits)
	}
	if used, _ := w.codeRow(code.Code); !used {
		t.Fatal("код не отмечен использованным")
	}
	// Тот же код второй раз — у места уже есть встреча.
	if a := w.redeem(token, code.Code, ""); a.status != http.StatusConflict || a.code() != "TG_ALREADY_BOUND" {
		t.Fatalf("второй раз: %d %s", a.status, a.raw)
	}
	// Вход — в привязанную встречу.
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK ||
		w.core.take()[0].Path != "/internal/telegram/rooms/"+otherRoom+"/enter" {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}

	// Длинный код из QR — способ `qr`, камера — `camera`; встреча уже названа как тема — только дверь.
	for i, via := range []string{"qr", "camera"} {
		room := []string{newRoomID, roomID}[i]
		topic := w.topic(int64(10+i), "Тема "+via, 0, "")
		rooms.set(room, cordRoom{title: "Тема " + via})
		code := w.issue(room)
		token, _ := w.open(annaUser, topic.ID)
		w.core.take()
		if a := w.redeem(token, code.long(), via); a.status != http.StatusOK {
			t.Fatalf("%s: %d %s", via, a.status, a.raw)
		}
		if b, _ := w.boundTo(topic.ID); b.Method != via || b.Title != "Тема "+via || b.PriorTitle != "Тема "+via {
			t.Fatalf("%s: привязка %+v", via, b)
		}
		if calls := w.core.take(); len(calls) != 1 || !strings.HasSuffix(calls[0].Path, "/flags") {
			t.Fatalf("%s: ядру %d запросов, ждали только флаги", via, len(calls))
		}
	}
	// Способ — только `qr` или `camera`; тело не разобрано — 400 без привязки.
	for _, body := range []string{`{"code":"` + code.Code + `","via":"startgroup"}`, `{"code":7}`, `[`} {
		if a := w.redeemWith(token, body); a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
			t.Fatalf("тело %s: %d %s", body, a.status, a.raw)
		}
	}
}

func TestRedeemNotAdmin(t *testing.T) {
	// Привязывает только админ беседы — по свежему ответу Telegram, мимо кэша членства: код остаётся живым.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	boris, _ := w.open(borisUser, w.place.ID)
	if a := w.redeem(boris, code.Code, ""); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник: %d %s", a.status, a.raw)
	}
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.set(adminID, "member")
	w.tg.take()
	if a := w.redeem(anna, code.Code, ""); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("бывший админ (в кэше — админ): %d %s", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 1 {
		t.Fatalf("членство не спрошено мимо кэша: %q", calls)
	}
	w.tg.set(adminID, "left")
	if a := w.redeem(anna, code.Code, ""); a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("ушедший: %d %s", a.status, a.raw)
	}
	if used, canceled := w.codeRow(code.Code); used || canceled {
		t.Fatal("код потрачен отказом")
	}
	if _, found := w.boundTo(w.place.ID); found {
		t.Fatal("место привязано")
	}
	if calls := w.core.take(); len(calls) != 1 { // только `owner` выдачи
		t.Fatalf("ядру %d запросов", len(calls))
	}
}

func TestRedeemPlaceTaken(t *testing.T) {
	// У места уже есть встреча — 409, код жив и промахом не считается. Один код разом в двух местах (два админа) —
	// привязано одно место, второму — «код устарел» (Review Focus 1).
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}, roomID: {title: chatTitle}})
	code := w.issue(otherRoom)
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	for range missesPerPerson + 1 {
		if a := w.redeem(anna, code.Code, ""); a.status != http.StatusConflict || a.code() != "TG_ALREADY_BOUND" {
			t.Fatalf("место занято: %d %s", a.status, a.raw)
		}
	}
	if used, _ := w.codeRow(code.Code); used {
		t.Fatal("код потрачен")
	}

	first, second := w.topic(7, "Первая", 0, ""), w.topic(8, "Вторая", 0, "")
	tokens := []string{w.admins(1, first.ID)[0], w.admins(2, second.ID)[1]}
	answers := make([]answer, 2)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, token := range tokens {
		wg.Go(func() {
			<-start
			answers[i] = w.redeem(token, code.Code, "")
		})
	}
	close(start)
	wg.Wait()
	statuses := []int{answers[0].status, answers[1].status}
	slices.Sort(statuses)
	if !slices.Equal(statuses, []int{http.StatusOK, http.StatusGone}) {
		t.Fatalf("два места разом: %d %s / %d %s", answers[0].status, answers[0].raw, answers[1].status,
			answers[1].raw)
	}
	for _, a := range answers {
		if a.status == http.StatusGone && a.code() != "TG_CODE_EXPIRED" {
			t.Fatalf("второму: %s", a.raw)
		}
	}
	if n := w.rows("SELECT count(*) FROM telegram.bindings WHERE room_id = $1 AND revoked_at IS NULL",
		otherRoom); n != 1 {
		t.Fatalf("привязок встречи %d", n)
	}
}

func TestRedeemExpiredCanceledUsed(t *testing.T) {
	// Review Focus 1: истёкший, отменённый и использованный код не привязывает — «код устарел» (410), и промахом это не
	// считается; не найденный — «не подошёл» (404) и промах.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	anna, _ := w.open(annaUser, w.place.ID)
	topic := w.topic(7, topicName, 0, "")
	annaTopic, _ := w.open(annaUser, topic.ID)

	expired := w.issue(otherRoom)
	dbExec(t, w.address, "UPDATE telegram.bind_codes SET expires_at = now() - interval '1 second'")
	canceled := w.issue(otherRoom)
	if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/code", roomPass, personIP); a.status !=
		http.StatusNoContent {
		t.Fatalf("отмена: %d", a.status)
	}
	used := w.issue(otherRoom)
	if a := w.redeem(annaTopic, used.Code, ""); a.status != http.StatusOK {
		t.Fatalf("привязка темы: %d %s", a.status, a.raw)
	}
	for name, code := range map[string]string{"истёкший": expired.Code, "отменённый": canceled.long(),
		"использованный": used.Code} {
		if a := w.redeem(anna, code, ""); a.status != http.StatusGone || a.code() != "TG_CODE_EXPIRED" {
			t.Fatalf("%s: %d %s", name, a.status, a.raw)
		}
	}
	if _, found := w.boundTo(w.place.ID); found {
		t.Fatal("мёртвый код привязал место")
	}
	// Мёртвые коды промахами не были: четыре настоящих промаха подряд — 404, а не 429 (с тремя мёртвыми их было бы
	// семь из пяти). Не код — 400, промахом не считается, но попытка. Попыток у человека — 10 за 10 минут: одиннадцатая
	// — 429, хотя промахов только четыре.
	for i := range missesPerPerson - 1 {
		if a := w.redeem(anna, wrongCode(i), ""); a.status != http.StatusNotFound || a.code() != "TG_CODE_INVALID" {
			t.Fatalf("промах %d: %d %s", i+1, a.status, a.raw)
		}
	}
	for _, text := range []string{"K7M4-QX9O", "k-short"} {
		if a := w.redeem(anna, text, ""); a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
			t.Fatalf("не код %q: %d %s", text, a.status, a.raw)
		}
	}
	if a := w.redeem(anna, wrongCode(9), ""); a.status != http.StatusTooManyRequests ||
		a.header.Get("Retry-After") == "" {
		t.Fatalf("11-я попытка: %d %s", a.status, a.raw)
	}
}

func TestBurnOnlyThisCode(t *testing.T) {
	// Гашение кода из команды в беседе (итоговая проверка 4б-1, C-1): длинный и короткий (как выдан, без дефиса,
	// строчными) гасят именно свой код — по его хэшу, а не живой код встречи; панель после этого видит `code: null`.
	// Повтор, прежний код встречи, которой тем временем «Обновили код», использованный код и не код — false, и ничего не
	// меняется. Пределов у гашения нет, и попыток и промахов оно не тратит. В журнал Burn не пишет.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	burn := func(code string) bool {
		t.Helper()
		burned, err := w.api.Burn(t.Context(), code)
		if err != nil {
			t.Fatalf("Burn: %v", err)
		}
		return burned
	}
	var codes []codeReply

	long := w.issue(otherRoom)
	codes = append(codes, long)
	if !burn(long.long()) {
		t.Fatal("живой код по длинному не погашен")
	}
	if got := w.status(otherRoom).Code; got != nil {
		t.Fatalf("панель видит погашенный код: %+v", got)
	}
	if used, canceled := w.codeRow(long.Code); used || !canceled {
		t.Fatalf("погашенный код: использован %v, отменён %v", used, canceled)
	}
	if burn(long.long()) || burn(long.Code) {
		t.Fatal("погашенный код погашен второй раз")
	}

	// Выдач у встречи — 6 в час: короткий проверяется в трёх видах.
	for name, typed := range map[string]func(string) string{
		"как выдан":            func(c string) string { return c },
		"без дефиса строчными": func(c string) string { return strings.ToLower(strings.ReplaceAll(c, "-", "")) },
		"с пробелом":           func(c string) string { return strings.ReplaceAll(c, "-", " ") },
	} {
		short := w.issue(otherRoom)
		codes = append(codes, short)
		if !burn(typed(short.Code)) {
			t.Fatalf("короткий %s не погашен", name)
		}
		if used, canceled := w.codeRow(short.Code); used || !canceled || w.status(otherRoom).Code != nil {
			t.Fatalf("короткий %s: использован %v, отменён %v", name, used, canceled)
		}
	}

	// «Обновить код» после команды: прежний код гасится впустую, живой код встречи — другой, он не тронут.
	old := w.issue(otherRoom)
	fresh := w.issue(otherRoom)
	codes = append(codes, old, fresh)
	if burn(old.long()) || burn(old.Code) {
		t.Fatal("прежний код встречи погашен")
	}
	if used, canceled := w.codeRow(fresh.Code); used || canceled || w.status(otherRoom).Code == nil {
		t.Fatalf("живой код встречи тронут: использован %v, отменён %v", used, canceled)
	}

	// Ни пределов, ни трат: двадцать гашений неверных кодов — промахи человека и беседы целы (неверный код — 404, а не
	// 429), а следом живой код привязывает. Использованный код не гасится.
	for i := range 20 {
		if burn(wrongCode(i)) {
			t.Fatalf("неверный код %d погашен", i)
		}
	}
	for _, text := range []string{"", "cord", "k-short", "K7M4-QX9O", fresh.long() + " ещё"} {
		if burn(text) {
			t.Fatalf("не код %q погашен", text)
		}
	}
	anna, _ := w.open(annaUser, w.place.ID)
	if a := w.redeem(anna, wrongCode(30), ""); a.status != http.StatusNotFound || a.code() != "TG_CODE_INVALID" {
		t.Fatalf("неверный код после гашений: %d %s", a.status, a.raw)
	}
	if a := w.redeem(anna, fresh.Code, ""); a.status != http.StatusOK {
		t.Fatalf("живой код после гашений: %d %s", a.status, a.raw)
	}
	if burn(fresh.long()) || burn(fresh.Code) {
		t.Fatal("использованный код погашен")
	}
	if used, canceled := w.codeRow(fresh.Code); !used || canceled {
		t.Fatalf("использованный код: использован %v, отменён %v", used, canceled)
	}

	journal := w.log.String()
	for name, leak := range bindLeaks(codes, otherRoom) {
		if strings.Contains(journal, leak) {
			t.Fatalf("в журнале %s: %s", name, journal)
		}
	}
}

func TestRedeemMissLimits(t *testing.T) {
	// Неверные коды: 5 на человека и 20 на беседу за 10 минут — проверка до Telegram, тратит только промах. 6-й промах
	// человека и 21-й беседы — 429, и верный код после предела — тоже 429.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	anna, _ := w.open(annaUser, w.place.ID)
	for i := range missesPerPerson {
		if a := w.redeem(anna, wrongCode(i), ""); a.status != http.StatusNotFound || a.code() != "TG_CODE_INVALID" {
			t.Fatalf("промах %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.tg.take()
	for _, c := range []string{wrongCode(5), code.Code} {
		a := w.redeem(anna, c, "")
		wait, _ := strconv.Atoi(a.header.Get("Retry-After"))
		if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || wait < 1 || wait > 120 {
			t.Fatalf("6-я попытка человека: %d %s, Retry-After %d", a.status, a.raw, wait)
		}
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за пределом промахов спрошен Telegram: %q", calls)
	}

	// Ещё 15 промахов беседы — от трёх админов; четвёртому (свежему) — 429 и с неверным, и с верным кодом.
	tokens := w.admins(4, w.place.ID)
	for i, token := range tokens[:3] {
		for j := range missesPerPerson {
			if a := w.redeem(token, wrongCode(10+5*i+j), ""); a.status != http.StatusNotFound {
				t.Fatalf("промах беседы: %d %s", a.status, a.raw)
			}
		}
	}
	for _, c := range []string{wrongCode(30), code.Code} {
		if a := w.redeem(tokens[3], c, ""); a.status != http.StatusTooManyRequests {
			t.Fatalf("21-й промах беседы: %d %s", a.status, a.raw)
		}
	}
	// Другая беседа — свой предел: там свежий админ привязывает.
	other := w.chat(-1009999999999, "Другая беседа")
	w.tg.set(8000000200, "administrator")
	fresh, _ := w.open(map[string]any{"id": int64(8000000200), "first_name": "Ника"}, other.ID)
	if a := w.redeem(fresh, code.Code, ""); a.status != http.StatusOK {
		t.Fatalf("другая беседа: %d %s", a.status, a.raw)
	}
	// Через 2 минуты у человека снова есть промах.
	w.later(2 * time.Minute)
	if a := w.redeem(anna, wrongCode(40), ""); a.status != http.StatusNotFound {
		t.Fatalf("через 2 минуты: %d %s", a.status, a.raw)
	}
}

func TestRedeemShortCodesThrottledLongStillWork(t *testing.T) {
	// Review Focus 1: перебор коротких кодов с многих бесед и людей упирается в предел всей службы (300 за 10 минут) —
	// за ним короткие — 429 до Telegram, а длинные (QR) идут.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	for range shortMissesPerService - 1 {
		w.api.shortMisses.take(everyone, w.clock())
	}
	boris, _ := w.open(borisUser, w.place.ID)
	w.tg.set(memberID, "administrator")
	// Последний промах службы — короткий; длинный промах службу не тратит.
	if a := w.redeem(boris, "k"+strings.Repeat("A", 22), ""); a.status != http.StatusNotFound {
		t.Fatalf("длинный промах: %d %s", a.status, a.raw)
	}
	if a := w.redeem(boris, wrongCode(1), ""); a.status != http.StatusNotFound {
		t.Fatalf("300-й короткий промах: %d %s", a.status, a.raw)
	}
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	if a := w.redeem(anna, code.Code, ""); a.status != http.StatusTooManyRequests {
		t.Fatalf("короткий после предела службы: %d %s", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за пределом службы спрошен Telegram: %q", calls)
	}
	if a := w.redeem(anna, code.long(), "qr"); a.status != http.StatusOK {
		t.Fatalf("QR после предела коротких: %d %s", a.status, a.raw)
	}
	if b, _ := w.boundTo(w.place.ID); b.Method != store.BoundQR {
		t.Fatalf("привязка %+v", b)
	}
}

func TestRedeemCoreFailsUnbinds(t *testing.T) {
	// Привязка — сначала в учёте, затем флаги ядра. Ядро не ответило — один повтор; ответило отказом или молчит и после
	// повтора — привязка снята (`core_failed`), код использован, TG_OFF. Встречи в ядре нет — `room_gone`, 410.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	anna, _ := w.open(annaUser, w.place.ID)
	revoked := func() (reason string) {
		t.Helper()
		var text *string
		scanOne(t, w.address, "SELECT revoke_reason FROM telegram.bindings WHERE room_id = $1 ORDER BY id DESC "+
			"LIMIT 1", otherRoom, &text)
		if text == nil {
			return ""
		}
		return *text
	}
	for _, c := range []struct {
		name   string
		flags  func(n int) (int, string)
		status int
		code   string
		reason string
		tries  int
	}{
		{"отказ ядра", func(int) (int, string) {
			return http.StatusConflict, `{"status":409,"code":"SOMETHING","detail":"нет"}`
		}, http.StatusServiceUnavailable, "TG_OFF", store.RevokedCoreFailed, 1},
		{"молчит дважды", func(int) (int, string) { return http.StatusBadGateway, "<html>502</html>" },
			http.StatusServiceUnavailable, "TG_OFF", store.RevokedCoreFailed, 2},
		{"встречи нет", func(int) (int, string) {
			return http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`
		}, http.StatusGone, "TG_MEETING_GONE", store.RevokedRoomGone, 1},
	} {
		code := w.issue(otherRoom)
		rooms.mu.Lock()
		rooms.flags, rooms.n = c.flags, 0
		rooms.mu.Unlock()
		w.core.take()
		w.tg.take()
		a := w.redeem(anna, code.Code, "")
		if a.status != c.status || a.code() != c.code {
			t.Fatalf("%s: %d %s, ждали %d %s", c.name, a.status, a.raw, c.status, c.code)
		}
		if _, found := w.boundTo(w.place.ID); found {
			t.Fatalf("%s: привязка осталась", c.name)
		}
		if got := revoked(); got != c.reason {
			t.Fatalf("%s: причина %q, ждали %q", c.name, got, c.reason)
		}
		if used, _ := w.codeRow(code.Code); !used {
			t.Fatalf("%s: код не использован", c.name)
		}
		calls := w.core.take()
		if len(calls) != c.tries {
			t.Fatalf("%s: запросов к ядру %d, ждали %d флагов", c.name, len(calls), c.tries)
		}
		if edits := w.edits(); len(edits) != 0 {
			t.Fatalf("%s: дверь поправлена: %q", c.name, edits)
		}
	}
	// Не ответило один раз — повтор, и привязка живёт.
	code := w.issue(otherRoom)
	rooms.mu.Lock()
	rooms.flags, rooms.n = func(n int) (int, string) {
		if n == 1 {
			return http.StatusServiceUnavailable, `{"status":503,"code":"SERVER_BUSY","detail":"занято"}`
		}
		return 0, ""
	}, 0
	rooms.mu.Unlock()
	if a := w.redeem(anna, code.Code, ""); a.status != http.StatusOK {
		t.Fatalf("после повтора: %d %s", a.status, a.raw)
	}
	if b, found := w.boundTo(w.place.ID); !found || b.RoomID != otherRoom {
		t.Fatal("после повтора привязки нет")
	}
}

func TestRedeemRefusesRevokedProof(t *testing.T) {
	// Redeem — общий путь всех способов: доказательство человека (сессия, сообщение беседы) отозвано — привязки нет,
	// код жив (Ruling 31 шага 5). Способ не из способов кода — ошибка программы, TG_OFF.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	w.open(annaUser, w.place.ID)
	w.revoke(adminID, time.Now())
	ask := RedeemAsk{UserID: adminID, PlaceID: w.place.ID, Code: code.Code, Method: store.BoundStartgroup,
		IssuedAt: time.Now().Add(-time.Minute)}
	if _, refusal, _ := w.api.Redeem(t.Context(), ask); refusal == nil || refusal.Code != "TG_SESSION" {
		t.Fatalf("отозванное доказательство: %+v", refusal)
	}
	if used, _ := w.codeRow(code.Code); used {
		t.Fatal("код потрачен отозванным")
	}
	ask.Method = store.BoundCreated
	ask.IssuedAt = time.Now().Add(time.Minute)
	if _, refusal, _ := w.api.Redeem(t.Context(), ask); refusal == nil || refusal.Code != "TG_OFF" {
		t.Fatalf("способ created: %+v", refusal)
	}
	ask.Method = store.BoundStartgroup
	binding, refusal, _ := w.api.Redeem(t.Context(), ask)
	if refusal != nil || binding.Method != store.BoundStartgroup || binding.RoomID != otherRoom ||
		binding.Title != chatTitle {
		t.Fatalf("startgroup: %+v, %+v", binding, refusal)
	}
}

func TestSessionWithCodeStartParam(t *testing.T) {
	// Mini App открыт ссылкой с длинным кодом (камера телефона прочла QR): ответ — как у хаба плюс `link` — название
	// встречи живого кода, иначе null и промах человеку. Место по такому параметру не ищется. Хаб закрыт — ответ
	// прежний, без `link`.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	w.tester(adminID)
	w.tg.take()
	a := w.request("app/session", opened(annaUser, code.long()), "", true)
	if a.status != http.StatusOK || a.body["hub"] != true || a.body["place"] != nil ||
		canonical(mustJSON(a.body["link"])) != `{"title":"Планёрка"}` {
		t.Fatalf("сессия с кодом: %d %s", a.status, a.raw)
	}
	if s := w.sessionIn(a); s.PlaceID != "" {
		t.Fatalf("сессия к месту %q", s.PlaceID)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 || w.visits(adminID) != 0 {
		t.Fatalf("код искали как место: %q", calls)
	}
	// Код мёртвый или не выдавался — null и промах: после пяти — null и у живого.
	if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/code", roomPass, personIP); a.status !=
		http.StatusNoContent {
		t.Fatal("отмена")
	}
	dead := code.long()
	code = w.issue(otherRoom)
	for i := range missesPerPerson {
		param := dead
		if i > 0 {
			param = "k" + strings.Repeat(string(rune('A'+i)), 22)
		}
		a := w.request("app/session", opened(annaUser, param), "", true)
		if a.status != http.StatusOK || a.body["hub"] != true || !strings.Contains(a.raw, `"link":null`) {
			t.Fatalf("мёртвый код %d: %d %s", i, a.status, a.raw)
		}
	}
	if a := w.request("app/session", opened(annaUser, code.long()), "", true); !strings.Contains(a.raw,
		`"link":null`) {
		t.Fatalf("после пяти промахов: %s", a.raw)
	}
	if ok, _, _ := w.api.personMisses.peek(personKey(adminID), w.clock()); ok {
		t.Fatal("промахи сессии не засчитаны человеку")
	}
	// Хаб закрыт — без `link`: посторонний не узнаёт, жив ли код.
	a = w.request("app/session", opened(vasyaUser, code.long()), "", true)
	if a.status != http.StatusOK || a.body["hub"] != false {
		t.Fatalf("хаб закрыт: %d %s", a.status, a.raw)
	}
	if _, has := a.body["link"]; has {
		t.Fatalf("у закрытого хаба link: %s", a.raw)
	}
	// Хаб без кода — без `link`.
	if a := w.request("app/session", opened(borisUser, ""), "", true); strings.Contains(a.raw, "link") {
		t.Fatalf("хаб без кода: %s", a.raw)
	}
}

func TestBindOffSwitch(t *testing.T) {
	// Review Focus 5: TELEGRAM_BIND_OFF гасит выдачу кодов и привязку без отката — 503 TG_OFF до ядра и Telegram;
	// отмена кода, опрос панели и вход работают; каталог — `ready: false`.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	code := w.issue(otherRoom)
	w.bind(w.place.ID)
	topic := w.topic(7, topicName, 0, "")
	anna, _ := w.open(annaUser, topic.ID)
	w.api.bindOff = true
	w.core.take()
	w.tg.take()
	if a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", roomPass, personIP); a.status !=
		http.StatusServiceUnavailable || a.code() != "TG_OFF" {
		t.Fatalf("выдача: %d %s", a.status, a.raw)
	}
	if a := w.redeem(anna, code.Code, ""); a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
		t.Fatalf("привязка: %d %s", a.status, a.raw)
	}
	if calls, members := w.core.take(), w.tg.take("getChatMember"); len(calls) != 0 || len(members) != 0 {
		t.Fatalf("выключенная привязка спросила ядро (%d) или Telegram (%d)", len(calls), len(members))
	}
	if used, _ := w.codeRow(code.Code); used {
		t.Fatal("код потрачен")
	}
	w.status(otherRoom)
	if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/code", roomPass, personIP); a.status !=
		http.StatusNoContent {
		t.Fatalf("отмена: %d %s", a.status, a.raw)
	}
	token, _ := w.open(annaUser, w.place.ID)
	w.core.respond(nil)
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if a := w.panel(http.MethodGet, "catalog", "", personIP); a.body["ready"] != false || a.body["username"] != botName {
		t.Fatalf("каталог: %s", a.raw)
	}
}

func TestCatalog(t *testing.T) {
	// Каталог для панели Cord и хаба — без опознания и из памяти: имя бота, когда он назвался; ready — бот назвался, база
	// подключена и привязка не выключена. Кэшируется минуту. `login` (шаг 6) — открыт ли вход на сайте всем: без
	// настроек входа — нет (TestCatalogNamesLogin).
	for name, c := range map[string]struct {
		api  func(t *testing.T) *API
		want string
	}{
		"без бота":            {func(t *testing.T) *API { return newAPI(t, "", false) }, `{"device":false,"login":false,"ready":false,"username":null}`},
		"без базы":            {func(t *testing.T) *API { return newAPI(t, webapptest.Token, false) }, `{"device":false,"login":false,"ready":false,"username":null}`},
		"бот ещё не назвался": {func(t *testing.T) *API { return newAPI(t, webapptest.Token, true) }, `{"device":false,"login":false,"ready":false,"username":null}`},
		"готово":              {func(t *testing.T) *API { return newWorld(t).api }, `{"device":false,"login":false,"ready":true,"username":"` + botName + `"}`},
	} {
		a := c.api(t)
		r := httptest.NewRequest(http.MethodGet, Prefix+"catalog", nil)
		rec := httptest.NewRecorder()
		a.ServeHTTP(rec, r)
		if rec.Code != http.StatusOK || canonical(rec.Body.String()) != c.want ||
			rec.Header().Get("Cache-Control") != "max-age=60" {
			t.Errorf("%s: %d %s, Cache-Control %q; ждали %s", name, rec.Code, rec.Body.String(),
				rec.Header().Get("Cache-Control"), c.want)
		}
	}
}

// bindLeaks — что из привязки не должно попасть в журнал: коды (короткий как выдан, без дефиса и строчными,
// длинный) и их хэши, пропуск комнаты.
func TestStatusStrangerDoesNotDrainMeeting(t *testing.T) {
	// Ruling 9 (б): знающий номер встречи, но не её пропуск, не гасит опрос её панели — предел опросов встречи тратит
	// только опрос, чей пропуск ядро приняло. Предел адреса — до ядра, как прежде.
	w := newWorld(t)
	w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Планёрка"}})
	for i := range roomPollsPerRoom + 1 {
		ip := "10." + strconv.Itoa(i/250) + "." + strconv.Itoa(i%250) + ".1"
		if a := w.panel(http.MethodGet, "rooms/"+otherRoom, "guess-"+strconv.Itoa(i), ip); a.status !=
			http.StatusForbidden {
			t.Fatalf("чужой опрос %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.status(otherRoom)
}

func TestRedeemMissLimitsHoldUnderRace(t *testing.T) {
	// Ruling 9 (а): промахи перепроверяются под замком места прямо перед поиском кода. Несколько неверных кодов разом
	// от человека, у которого остался один промах, — все прошли первую проверку и ждали Telegram, но поиск кода
	// получает только один, остальным — 429: предел не превышен на круг до Telegram.
	w := newWorld(t)
	anna, _ := w.open(annaUser, w.place.ID)
	for i := range missesPerPerson - 1 {
		if a := w.redeem(anna, wrongCode(i), ""); a.status != http.StatusNotFound {
			t.Fatalf("промах %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.tg.take()
	unlock, err := w.api.creating.lock(t.Context(), w.place.ID)
	if err != nil {
		t.Fatal(err)
	}
	const racers = 4
	answers := make([]answer, racers)
	var wg sync.WaitGroup
	for i := range racers {
		wg.Go(func() { answers[i] = w.redeem(anna, wrongCode(10+i), "") })
	}
	asked, deadline := 0, time.Now().Add(10*time.Second)
	for asked < racers && time.Now().Before(deadline) {
		asked += len(w.tg.take("getChatMember"))
		time.Sleep(10 * time.Millisecond)
	}
	if asked != racers {
		unlock()
		wg.Wait()
		t.Fatalf("до Telegram дошли %d из %d", asked, racers)
	}
	time.Sleep(100 * time.Millisecond)
	unlock()
	wg.Wait()
	var statuses []int
	for _, a := range answers {
		statuses = append(statuses, a.status)
	}
	slices.Sort(statuses)
	want := []int{http.StatusNotFound, http.StatusTooManyRequests, http.StatusTooManyRequests,
		http.StatusTooManyRequests}
	if !slices.Equal(statuses, want) {
		t.Fatalf("ответы %v, ждали %v", statuses, want)
	}
}

func bindLeaks(codes []codeReply, extra ...string) map[string]string {
	key := keys.Derive(secret, keys.BindCode)
	leaks := map[string]string{"пропуск комнаты": roomPass, "секрет пропуска": "room-pass-do-not-log"}
	for i, c := range codes {
		canon, _, _ := bindcode.Parse(c.Code)
		n := strconv.Itoa(i)
		for name, value := range map[string]string{
			"код":                   c.Code,
			"код без дефиса":        canon,
			"код строчными":         strings.ToLower(c.Code),
			"длинный код":           c.long(),
			"хэш короткого":         hex.EncodeToString(bindcode.Hash(key, canon, false)),
			"хэш длинного":          hex.EncodeToString(bindcode.Hash(key, c.long(), true)),
			"хэш длинного (base64)": base64.StdEncoding.EncodeToString(bindcode.Hash(key, c.long(), true)),
		} {
			leaks[name+" "+n] = value
		}
	}
	for i, value := range extra {
		leaks["прочее "+strconv.Itoa(i)] = value
	}
	return leaks
}
