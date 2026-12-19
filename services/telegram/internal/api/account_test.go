package api

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Аккаунт на сайте (шаг 6, задача 6): профиль, главная, полка аккаунта, перенос полки устройства и вход во встречу.
// Входит Нина (ninaID, web_test.go): в учёте мира её нет, пока не войдёт; в беседе мира она — никто, пока тест не
// сделает её участником. Ядро — подменное (kernel): двери полки отвечают по тому, что тест назвал связанным.

// Двери ядра для полки аккаунта.
const (
	shelfPath  = "/internal/telegram/shelf"
	importPath = "/internal/telegram/identities/import"
)

// deviceProfile — секрет профиля устройства, который браузер предъявляет при переносе полки: 43 знака base64url.
const deviceProfile = "cHJvZmlsZS1zZWNyZXQtZG8tbm90LWxvZy0zMi1ieXQ"

// identityUnknown — фраза ядра на вход личности, не связанной с участником встречи (`RoomService.java`): ею же служба
// отказывает сама, когда встречи нет на полке.
const identityUnknown = "Вы ещё не участник этой встречи"

// kernel — подменное ядро дверей полки аккаунта. linked — встречи, где личность человека связана с участником (о них
// дверь `shelf` отвечает по существу, о прочих — `gone`); known — встречи, которые свяжет звезда (`link`); favorites —
// встречи избранного устройства, которые свяжет перенос (`import`). Звезда и перенос отвечают, завели ли они связь
// (`created`), как ядро: да — встречи не было в linked. refuse — отказ двери по её имени (`shelf`, `link`, `unlink`,
// `import`, `enter`); during — что случается, пока дверь отвечает (один раз); other — ответ на прочие запросы (снимок
// сидящих).
type kernel struct {
	mu        sync.Mutex
	linked    map[string]core.ShelfRoom
	known     map[string]core.ShelfRoom
	favorites []string
	refuse    map[string]func() (int, string)
	during    map[string]func()
	other     func(c coreCall) (int, string)
}

func newKernel(w *world) *kernel {
	k := &kernel{linked: map[string]core.ShelfRoom{}, known: map[string]core.ShelfRoom{},
		refuse: map[string]func() (int, string){}, during: map[string]func(){}}
	w.core.respond(k.answer)
	return k
}

// doorOf — имя двери ядра по пути запроса и встреча, если дверь — встречи.
func doorOf(path string) (door, room string) {
	switch path {
	case shelfPath:
		return "shelf", ""
	case importPath:
		return "import", ""
	case presencePath:
		return "presence", ""
	}
	rest, ok := strings.CutPrefix(path, "/internal/telegram/rooms/")
	if !ok {
		return "", ""
	}
	room, door, _ = strings.Cut(rest, "/")
	return door, room
}

// refused — отказ ядра status с кодом code и фразой.
func refused(status int, code string) func() (int, string) {
	return func() (int, string) {
		return status, fmt.Sprintf(`{"status":%d,"code":%q,"detail":"Фраза ядра — не для журнала"}`, status, code)
	}
}

// down — ядро не отвечает по существу.
func down() (int, string) { return http.StatusBadGateway, "<html>Bad Gateway</html>" }

func (k *kernel) answer(c coreCall) (int, string) {
	door, room := doorOf(c.Path)
	k.mu.Lock()
	hook := k.during[door]
	delete(k.during, door)
	k.mu.Unlock()
	if hook != nil {
		hook()
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if refuse := k.refuse[door]; refuse != nil {
		return refuse()
	}
	switch door {
	case "shelf":
		asked, _ := c.Body["rooms"].([]any)
		answers := []core.ShelfRoom{}
		for _, id := range asked {
			name, _ := id.(string)
			room, ok := k.linked[name]
			if !ok {
				room = core.ShelfRoom{RoomID: name, State: "gone"}
			}
			answers = append(answers, room)
		}
		return http.StatusOK, mustJSON(answers)
	case "link":
		found, ok := k.known[room]
		if !ok {
			return http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`
		}
		_, had := k.linked[room]
		k.linked[room] = found
		found.Created = !had
		return http.StatusOK, mustJSON(found)
	case "unlink":
		delete(k.linked, room)
		return http.StatusNoContent, ""
	case "import":
		answers := []core.ShelfRoom{}
		for _, id := range k.favorites {
			_, had := k.linked[id]
			k.linked[id] = k.known[id]
			linked := k.known[id]
			linked.Created = !had
			answers = append(answers, linked)
		}
		return http.StatusOK, mustJSON(answers)
	}
	if k.other != nil {
		return k.other(c)
	}
	return 0, ""
}

// set — правка подменного ядра под его замком.
func (k *kernel) set(change func(k *kernel)) {
	k.mu.Lock()
	defer k.mu.Unlock()
	change(k)
}

// link — личность связана во встрече room: дверь `shelf` отвечает о ней.
func (k *kernel) link(room core.ShelfRoom) { k.set(func(k *kernel) { k.linked[room.RoomID] = room }) }

// know — встречу room свяжет звезда.
func (k *kernel) know(room core.ShelfRoom) { k.set(func(k *kernel) { k.known[room.RoomID] = room }) }

// isLinked — связана ли личность во встрече по подменному ядру.
func (k *kernel) isLinked(room string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	_, ok := k.linked[room]
	return ok
}

// meeting — встреча n, как её называет ядро: открыта, с названием и кодом.
func meeting(n int) core.ShelfRoom {
	return core.ShelfRoom{RoomID: room(n), State: "open", Title: fmt.Sprintf("Встреча %d", n),
		Code: fmt.Sprintf("КОД-%04d", n)}
}

// asks — запросы службы к двери ядра door с прошлого вызова (прочие запросы отброшены).
func (w *world) asks(door string) []coreCall {
	w.t.Helper()
	var found []coreCall
	for _, c := range w.core.take() {
		if name, _ := doorOf(c.Path); name == door {
			found = append(found, c)
		}
	}
	return found
}

// asksOf — запросы calls по дверям: «дверь» или «дверь встреча», по порядку.
func asksOf(calls []coreCall) []string {
	asks := []string{}
	for _, c := range calls {
		door, room := doorOf(c.Path)
		if room != "" {
			door += " " + room
		}
		asks = append(asks, door)
	}
	return asks
}

// signedIn — мир с открытым входом на сайте, подменным ядром полки и вошедшей Ниной.
func signedIn(t *testing.T) (*site, *kernel, *browser) {
	t.Helper()
	s := newSite(t, config.WebLoginOn)
	k := newKernel(s.world)
	b := s.browser()
	b.enter(nina)
	s.core.take()
	return s, k, b
}

// shelve кладёт встречи на полку человека прямо в учёте (в момент часов службы) — как после звезды.
func (w *world) shelve(user int64, rooms ...core.ShelfRoom) {
	w.t.Helper()
	list := make([]store.ShelfSeen, len(rooms))
	for i, r := range rooms {
		list[i] = store.ShelfSeen{RoomID: r.RoomID, Title: r.Title, Code: r.Code}
	}
	if _, _, err := w.st.ShelfPut(w.t.Context(), user, list, w.clock(), unrevoked()); err != nil {
		w.t.Fatalf("ShelfPut: %v", err)
	}
}

// shelfOf — полка человека по учёту: номера встреч по порядку полки.
func (w *world) shelfOf(user int64) []string {
	w.t.Helper()
	rows, err := w.st.Shelf(w.t.Context(), user)
	if err != nil {
		w.t.Fatalf("Shelf: %v", err)
	}
	ids := []string{}
	for _, row := range rows {
		ids = append(ids, row.RoomID)
	}
	return ids
}

// shelfRow — строка полки человека по учёту; false — её нет.
func (w *world) shelfRow(user int64, room string) (store.ShelfRow, bool) {
	w.t.Helper()
	row, found, err := w.st.ShelfEdit(w.t.Context(), user, room, nil, nil)
	if err != nil {
		w.t.Fatalf("ShelfEdit: %v", err)
	}
	return row, found
}

// shelfReply — строка полки в ответах сайта, как её читает веб (`AccountRoom`).
type shelfReply struct {
	RoomID    string  `json:"roomId"`
	Title     string  `json:"title"`
	Code      string  `json:"code"`
	State     *string `json:"state"`
	People    int     `json:"people"`
	Owner     bool    `json:"owner"`
	Bound     bool    `json:"bound"`
	Pinned    bool    `json:"pinned"`
	Alias     *string `json:"alias"`
	SavedAt   string  `json:"savedAt"`
	EnteredAt string  `json:"enteredAt"`
}

// shelfKeys — поля строки полки: ровно они, и ни одним больше.
var shelfKeys = []string{"alias", "bound", "code", "enteredAt", "owner", "people", "pinned", "roomId", "savedAt",
	"state", "title"}

// homeReply — тело ответа `web/home`, как его читает веб (`AccountHome`): лишнее поле — ошибка разбора.
type homeReply struct {
	Me struct {
		Name   string  `json:"name"`
		Avatar *string `json:"avatar"`
	} `json:"me"`
	Live []struct {
		Place  string `json:"place"`
		People int    `json:"people"`
		Faces  []struct {
			Name   string  `json:"name"`
			Avatar *string `json:"avatar"`
		} `json:"faces"`
	} `json:"live"`
	Places []struct {
		ID        string  `json:"id"`
		ChatTitle string  `json:"chatTitle"`
		TopicName *string `json:"topicName"`
		Topic     bool    `json:"topic"`
		Picture   *string `json:"picture"`
		Emoji     *string `json:"emoji"`
		Color     *string `json:"color"`
		Meeting   bool    `json:"meeting"`
		OpenedAt  *string `json:"openedAt"`
		RoomID    *string `json:"roomId"`
	} `json:"places"`
	Friends []struct {
		ID     string  `json:"id"`
		Name   string  `json:"name"`
		Avatar *string `json:"avatar"`
		Place  *string `json:"place"`
	} `json:"friends"`
	Shelf []shelfReply `json:"shelf"`
}

// shelfIDs — встречи полки ответа по порядку.
func (h homeReply) shelfIDs() []string {
	ids := []string{}
	for _, row := range h.Shelf {
		ids = append(ids, row.RoomID)
	}
	return ids
}

// strict разбирает тело raw в out; лишнее поле — ошибка.
func strict(t *testing.T, what, raw string, out any) {
	t.Helper()
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil {
		t.Fatalf("%s: тело %s: %v", what, raw, err)
	}
}

// home — `GET web/home` браузера: ответ должен быть 200, без кэша, ровно с полями `AccountHome`; списки — массивы.
func (b *browser) home() (homeReply, reply) {
	b.s.t.Helper()
	r := b.get(Prefix + "web/home")
	if r.status != http.StatusOK {
		b.s.t.Fatalf("главная: %d %s", r.status, r.raw)
	}
	if got := r.header.Get("Cache-Control"); got != "no-store" {
		b.s.t.Fatalf("главная: Cache-Control %q, ждали no-store", got)
	}
	var home homeReply
	strict(b.s.t, "главная", r.raw, &home)
	if home.Live == nil || home.Places == nil || home.Friends == nil || home.Shelf == nil {
		b.s.t.Fatalf("главная: список — null: %s", r.raw)
	}
	if got := slices.Sorted(maps.Keys(r.body)); !slices.Equal(got, []string{"friends", "live", "me", "places", "shelf"}) {
		b.s.t.Fatalf("главная: поля %v", got)
	}
	rows, _ := r.body["shelf"].([]any)
	for _, row := range rows {
		fields, _ := row.(map[string]any)
		if got := slices.Sorted(maps.Keys(fields)); !slices.Equal(got, shelfKeys) {
			b.s.t.Fatalf("главная: поля строки полки %v, ждали %v", got, shelfKeys)
		}
	}
	return home, r
}

// rowIn — строка полки из ответа r (звезда, правка): 200 и ровно поля `AccountRoom`.
func rowIn(t *testing.T, what string, r reply) shelfReply {
	t.Helper()
	if r.status != http.StatusOK {
		t.Fatalf("%s: %d %s", what, r.status, r.raw)
	}
	if got := slices.Sorted(maps.Keys(r.body)); !slices.Equal(got, shelfKeys) {
		t.Fatalf("%s: поля %v, ждали %v", what, got, shelfKeys)
	}
	var row shelfReply
	strict(t, what, r.raw, &row)
	return row
}

// stamp — время в ответах сайта: RFC 3339, UTC.
func stamp(at time.Time) string { return at.UTC().Format(time.RFC3339) }

// wantNoCode — ответ r — `404` без кода: веб читает его как «такой строки нет».
func wantNoCode(t *testing.T, what string, r reply) {
	t.Helper()
	if _, coded := r.body["code"]; r.status != http.StatusNotFound || coded {
		t.Fatalf("%s: %d %s; ждали 404 без кода", what, r.status, r.raw)
	}
}

// wantCoded — ответ r — отказ status с кодом code.
func wantCoded(t *testing.T, what string, r reply, status int, code string) {
	t.Helper()
	if r.status != status || r.code() != code {
		t.Fatalf("%s: %d %s; ждали %d %s", what, r.status, r.raw, status, code)
	}
}

// member — Нина — участник беседы мира и открывала в ней Cord (место — в её беседах).
func (s *site) member() {
	s.t.Helper()
	s.world.tg.set(ninaID, "member")
	s.visit(ninaID, s.place.ID)
}

// webEnter — `POST web/enter` со страницы Cord клиентом client (пусто — без заголовка).
func (b *browser) webEnter(body, client string) reply {
	b.s.t.Helper()
	headers := ownHeaders
	if client != "" {
		headers = append(slices.Clone(ownHeaders), "X-Cord-Client: "+client)
	}
	return b.send(http.MethodPost, Prefix+"web/enter", body, headers...)
}

// enters — входы в ядро (`…/enter`) с прошлого вызова.
func (w *world) enters() []coreCall { return w.asks("enter") }

func TestHomeJoinsHubAndShelf(t *testing.T) {
	// Главная вошедшего — хаб и полка одним ответом: «Сейчас идут», беседы и друзья — как у Mini App, полка — встречи
	// аккаунта с состоянием от ядра; закреплённая — первой. Место называет свою встречу (решение контролёра 11):
	// по нему веб не повторяет встречу беседы строкой избранного устройства.
	s, k, b := signedIn(t)
	s.withPresence()
	s.member()
	s.bind(s.place.ID)
	s.person(memberID, "Борис", "")
	s.met(ninaID, memberID)
	k.set(func(k *kernel) { k.other = seats(map[string]presence.Room{roomID: seated(2, s.hashOf(memberID))}) })

	first, second := meeting(1), meeting(2)
	first.State, first.People, first.Owner = "live", 3, true
	s.shelve(ninaID, first)
	s.later(time.Minute)
	s.shelve(ninaID, second)
	k.link(first)
	k.link(second)
	pin := true
	if _, _, err := s.st.ShelfEdit(t.Context(), ninaID, first.RoomID, &pin, nil); err != nil {
		t.Fatal(err)
	}

	home, r := b.home()
	if home.Me.Name != "Нина Ильина" || home.Me.Avatar != nil {
		t.Fatalf("я: %+v", home.Me)
	}
	if len(home.Live) != 1 || home.Live[0].Place != s.place.ID || home.Live[0].People != 2 ||
		len(home.Live[0].Faces) != 1 || home.Live[0].Faces[0].Name != "Борис" {
		t.Fatalf("«Сейчас идут»: %s", r.raw)
	}
	if len(home.Places) != 1 || home.Places[0].ID != s.place.ID || !home.Places[0].Meeting ||
		text(home.Places[0].RoomID) != roomID || home.Places[0].ChatTitle != chatTitle {
		t.Fatalf("беседы: %s — ждали место со своей встречей", r.raw)
	}
	if len(home.Friends) != 1 || home.Friends[0].Name != "Борис" || text(home.Friends[0].Place) != s.place.ID {
		t.Fatalf("друзья: %s", r.raw)
	}
	live, open := "live", "open"
	want := []shelfReply{
		{RoomID: first.RoomID, Title: first.Title, Code: first.Code, State: &live, People: 3, Owner: true, Pinned: true,
			SavedAt: stamp(now), EnteredAt: stamp(now)},
		{RoomID: second.RoomID, Title: second.Title, Code: second.Code, State: &open,
			SavedAt: stamp(now.Add(time.Minute)), EnteredAt: stamp(now.Add(time.Minute))},
	}
	if mustJSON(home.Shelf) != mustJSON(want) {
		t.Fatalf("полка:\n%s\nждали:\n%s", mustJSON(home.Shelf), mustJSON(want))
	}
	// Ядро спрошено о полке одним запросом: личность Нины и встречи в порядке полки, ключом службы, без адреса
	// человека.
	asks := s.asks("shelf")
	if len(asks) != 1 || canonical(asks[0].Raw) != `{"identity":"`+s.identity(ninaID)+`","rooms":["`+first.RoomID+
		`","`+second.RoomID+`"]}` {
		t.Fatalf("запросы о полке: %+v", asks)
	}
	if h := asks[0].Header; h.Get("X-Service-Secret") != keys.Text(secret, keys.Service) || h.Get("X-Real-IP") != "" ||
		h.Get("X-Internal-Secret") != "" || h.Get("Cookie") != "" {
		t.Fatalf("заголовки запроса о полке: %v", h)
	}
	// Картинка вошедшего — из учёта: Telegram главная о ней не спрашивает.
	if asked := s.pictures.take(); len(asked) > 1 {
		t.Fatalf("главная спрашивала Telegram о фото: %v", asked)
	}
}

func TestHomeDropsGoneRooms(t *testing.T) {
	// Ядро о встрече полки ответило `gone` (встречу удалили, связь сняли) — строки нет ни в ответе, ни в учёте:
	// расхождение двух мест учёта лечится само (решение 11).
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1), meeting(2))
	k.link(meeting(1))
	home, r := b.home()
	if !slices.Equal(home.shelfIDs(), []string{room(1)}) {
		t.Fatalf("полка: %s — ждали только живую встречу", r.raw)
	}
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{room(1)}) {
		t.Fatalf("в учёте %v — строка встречи, которой нет, не стёрта", got)
	}
	// Чужую полку ответ ядра одному человеку не трогает.
	s.person(memberID, "Борис", "")
	s.shelve(memberID, meeting(2))
	s.later(homeRemember)
	b.home()
	if got := s.shelfOf(memberID); !slices.Equal(got, []string{room(2)}) {
		t.Fatalf("полка Бориса: %v", got)
	}
}

func TestHomeHidesBoundRoomShownAsPlace(t *testing.T) {
	// Встреча полки привязана к беседе (шаг 4б), и её место — в беседах человека: на главной она одна — беседой, в
	// `shelf` её нет, а строка в учёте цела (отвяжут — вернётся на полку). Ядро о ней главная не спрашивает.
	s, k, b := signedIn(t)
	bound := core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle, Code: "КОД-БЕСЕДЫ", Bound: true}
	s.shelve(ninaID, bound, meeting(1))
	k.link(bound)
	k.link(meeting(1))
	s.bind(s.place.ID)

	// Места нет в беседах человека (Cord в беседе он не открывал) — встреча на полке, с пометкой привязки от ядра.
	home, r := b.home()
	if got := home.shelfIDs(); !slices.Contains(got, roomID) || len(got) != 2 || len(home.Places) != 0 {
		t.Fatalf("без места в беседах: %s", r.raw)
	}
	for _, row := range home.Shelf {
		if row.RoomID == roomID && !row.Bound {
			t.Fatalf("привязанная встреча без пометки: %s", r.raw)
		}
	}
	s.asks("shelf")

	s.member()
	s.later(homeRemember)
	home, r = b.home()
	if !slices.Equal(home.shelfIDs(), []string{room(1)}) || len(home.Places) != 1 ||
		text(home.Places[0].RoomID) != roomID {
		t.Fatalf("место в беседах: %s — ждали встречу только беседой", r.raw)
	}
	if got := s.shelfOf(ninaID); len(got) != 2 {
		t.Fatalf("строка привязанной встречи стёрта из учёта: %v", got)
	}
	asks := s.asks("shelf")
	if len(asks) != 1 || strings.Contains(asks[0].Raw, roomID) {
		t.Fatalf("ядро спрошено о встрече, показанной беседой: %+v", asks)
	}
}

func TestHomeNamesPlaceRoomOnlyToConfirmedMember(t *testing.T) {
	// Решение контролёра 11: место называет свою встречу (`roomId`) тому, чьё членство в беседе подтверждено. Членство
	// давнее, а Telegram его сейчас не подтвердил — место в списке остаётся (как в хабе Mini App), но номера встречи в
	// ответе нет: неподтверждённому участнику он не выдаётся. Встреча полки, показанная беседой, в `shelf` не идёт и
	// тогда — и ядро о ней не спрошено.
	s, k, b := signedIn(t)
	s.member()
	s.bind(s.place.ID)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle, Bound: true})
	home, r := b.home()
	if len(home.Places) != 1 || text(home.Places[0].RoomID) != roomID || len(home.Shelf) != 0 {
		t.Fatalf("подтверждённый участник: %s", r.raw)
	}
	s.memberSince(ninaID, chatID, 7*time.Hour)
	s.world.tg.refuse["getChatMember"] = `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	home, r = b.home()
	if len(home.Places) != 1 || !home.Places[0].Meeting || home.Places[0].RoomID != nil ||
		strings.Contains(r.raw, "roomId") || strings.Contains(r.raw, roomID) || len(home.Shelf) != 0 {
		t.Fatalf("членство не подтверждено: %s — ждали место без номера встречи", r.raw)
	}
	if asks := s.asks("shelf"); len(asks) != 0 {
		t.Fatalf("ядро спрошено о встрече, показанной беседой: %+v", asks)
	}
}

func TestHomeWithoutCore(t *testing.T) {
	// Review Focus 5: ядро молчит — главная отвечает 200: полка — из учёта, с последними известными названиями и
	// кодами, `state: null`, людей 0; беседы на месте, «Сейчас идут» пуст. В журнал — одно предупреждение на перерыв.
	// Ядро вернулось — состояния возвращаются.
	s, k, b := signedIn(t)
	s.withPresence()
	s.member()
	s.bind(s.place.ID)
	s.shelve(ninaID, meeting(1), meeting(2))
	live := meeting(1)
	live.State, live.People, live.Title = "live", 4, "Новое название"
	k.link(live)
	k.link(meeting(2))
	b.home()
	const warning = "ядро не ответило о полке"
	for name, silent := range map[string]func() (int, string){
		"ядро упало":       down,
		"ядро без двери":   func() (int, string) { return http.StatusNotFound, `{"status":404,"error":"Not Found"}` },
		"ядро не признало": refused(http.StatusForbidden, "FORBIDDEN"),
	} {
		before := strings.Count(s.log.String(), warning)
		k.set(func(k *kernel) {
			k.refuse["shelf"] = silent
			k.other = func(c coreCall) (int, string) {
				if c.Path == presencePath {
					return silent()
				}
				return 0, ""
			}
		})
		for range 3 {
			s.later(homeRemember)
			home, r := b.home()
			if len(home.Live) != 0 || len(home.Places) != 1 || len(home.Shelf) != 2 {
				t.Fatalf("%s: %s — ждали беседу и полку без «Сейчас идут»", name, r.raw)
			}
			for _, row := range home.Shelf {
				if row.State != nil || row.People != 0 || row.Owner || row.Bound {
					t.Fatalf("%s: строка полки без ядра: %+v", name, row)
				}
			}
			// Название — последнее известное от ядра, а не то, с каким встречу сохранили.
			if titles := []string{home.Shelf[0].Title, home.Shelf[1].Title}; !slices.Contains(titles, "Новое название") ||
				!slices.Contains(titles, meeting(2).Title) || home.Shelf[0].Code == "" {
				t.Fatalf("%s: названия полки без ядра: %s", name, r.raw)
			}
		}
		if got := strings.Count(s.log.String(), warning) - before; got != 1 {
			t.Fatalf("%s: предупреждений о полке %d, ждали одно на перерыв", name, got)
		}
		if got := s.shelfOf(ninaID); len(got) != 2 {
			t.Fatalf("%s: молчание ядра стёрло полку: %v", name, got)
		}
		k.set(func(k *kernel) { delete(k.refuse, "shelf"); k.other = nil })
		s.later(homeRemember)
		home, r := b.home()
		if states := []string{text(home.Shelf[0].State), text(home.Shelf[1].State)}; !slices.Contains(states, "live") ||
			!slices.Contains(states, "open") {
			t.Fatalf("%s: ядро вернулось: %s", name, r.raw)
		}
	}
	for _, leak := range []string{room(1), room(2), s.identity(ninaID), "Новое название"} {
		if strings.Contains(s.log.String(), leak) {
			t.Fatalf("в журнале %q", leak)
		}
	}
}

func TestHomeAsksCoreAboutHundredAndRemembers(t *testing.T) {
	// Сверка, Ruling 15: полка — не рычаг на ядро. Один опрос спрашивает ядро не больше чем о ста встречах —
	// закреплённых и последних по входу; остальные — из учёта с `state: null`. Ответ ядра помнится 10 с на человека:
	// опросы чаще к ядру не идут. Запись полки память сбрасывает: звезда видна сразу.
	if homeRooms != 100 || homeRemember != 10*time.Second {
		t.Fatalf("о %d встречах за опрос, память %s; ждали 100 и 10 с", homeRooms, homeRemember)
	}
	s, k, b := signedIn(t)
	var all []core.ShelfRoom
	for n := range 130 {
		all = append(all, meeting(n+1))
		k.link(meeting(n + 1))
	}
	s.shelve(ninaID, all...)
	// Последняя по номеру закреплена: она — первая на полке и среди спрошенных.
	pin := true
	if _, _, err := s.st.ShelfEdit(t.Context(), ninaID, room(130), &pin, nil); err != nil {
		t.Fatal(err)
	}
	order := s.shelfOf(ninaID)
	home, r := b.home()
	if !slices.Equal(home.shelfIDs(), order) || order[0] != room(130) {
		t.Fatalf("полка не в порядке учёта: %s", r.raw)
	}
	asks := s.asks("shelf")
	if len(asks) != 1 {
		t.Fatalf("запросов о полке %d, ждали один", len(asks))
	}
	asked, _ := asks[0].Body["rooms"].([]any)
	if len(asked) != 100 || asked[0] != room(130) {
		t.Fatalf("спрошено о %d встречах, первая %v; ждали сто с закреплённой во главе", len(asked), asked[0])
	}
	for i, row := range home.Shelf {
		if (i < 100) != (row.State != nil) || row.Title == "" || row.Code == "" {
			t.Fatalf("строка %d: %+v — состояние только у первых ста, название и код — у всех", i, row)
		}
	}
	// Правка строки сверх первой сотни спрашивает ядро об одной этой встрече и память главной своим ответом не
	// заменяет: следующий опрос ядро не трогает.
	far := order[120]
	patched := rowIn(t, "правка дальней строки", b.own(http.MethodPatch, "web/shelf/"+far, `{"alias":"Дальняя"}`))
	if text(patched.State) != "open" || text(patched.Alias) != "Дальняя" {
		t.Fatalf("правка дальней строки: %+v", patched)
	}
	if asks := s.asks("shelf"); len(asks) != 1 || canonical(asks[0].Raw) !=
		`{"identity":"`+s.identity(ninaID)+`","rooms":["`+far+`"]}` {
		t.Fatalf("правка дальней строки: запросы о полке %+v", asks)
	}
	// Правка строки из первой сотни ядро не спрашивает вовсе — ответ о ней в памяти.
	if near := rowIn(t, "правка ближней строки", b.own(http.MethodPatch, "web/shelf/"+order[5],
		`{"alias":"Ближняя"}`)); near.State == nil {
		t.Fatalf("правка ближней строки: %+v", near)
	}
	if asks := s.asks("shelf"); len(asks) != 0 {
		t.Fatalf("правка ближней строки: запросы о полке %+v", asks)
	}
	// Опросы в пределах 10 с ядро не трогают — ни с этого устройства, ни с другого.
	other := s.browser()
	other.enter(nina)
	s.core.take()
	for range 3 {
		s.later(3 * time.Second)
		if home, _ := b.home(); home.Shelf[0].State == nil {
			t.Fatal("ответ из памяти потерял состояние")
		}
		other.home()
	}
	if asks := s.asks("shelf"); len(asks) != 0 {
		t.Fatalf("за 9 с ядро спрошено о полке %d раз", len(asks))
	}
	s.later(time.Second)
	b.home()
	if asks := s.asks("shelf"); len(asks) != 1 {
		t.Fatalf("после 10 с ядро спрошено о полке %d раз, ждали один", len(asks))
	}
	// Память — у каждого своя: чужой опрос ядро спрашивает о своей полке.
	s.person(memberID, "Борис", "")
	s.shelve(memberID, meeting(1))
	boris := s.browser()
	boris.enter(map[string]any{"id": memberID, "given_name": "Борис"})
	s.core.take()
	if home, r := boris.home(); !slices.Equal(home.shelfIDs(), []string{room(1)}) {
		t.Fatalf("полка Бориса: %s", r.raw)
	}
	if asks := s.asks("shelf"); len(asks) != 1 ||
		canonical(asks[0].Raw) != `{"identity":"`+s.identity(memberID)+`","rooms":["`+room(1)+`"]}` {
		t.Fatalf("запрос о полке Бориса: %+v", asks)
	}
	// Звезда сбрасывает память: новая встреча — сразу с состоянием.
	fresh := meeting(200)
	fresh.State = "live"
	k.know(fresh)
	b.home()
	s.core.take()
	if r := b.own(http.MethodPut, "web/shelf/"+fresh.RoomID, `{"credential":"`+pass+`"}`); r.status != http.StatusOK {
		t.Fatalf("звезда: %d %s", r.status, r.raw)
	}
	home, _ = b.home()
	if home.Shelf[1].RoomID != fresh.RoomID || text(home.Shelf[1].State) != "live" {
		t.Fatalf("после звезды: %+v — ждали новую встречу с состоянием", home.Shelf[1])
	}
}

func TestShelfPutLinksThenStores(t *testing.T) {
	// Звезда вошедшего: служба передаёт ядру личность, пропуск встречи и путь картинки (с адресом человека — по нему
	// ядро считает пределы) и, когда ядро связало, кладёт встречу на полку. Ответ — строка полки. Пропуск служба не
	// хранит и в журнал не пишет.
	s, k, b := signedIn(t)
	s.pictures.set(ninaID, borisPicture)
	first := meeting(1)
	first.State, first.People, first.Owner = "live", 2, true
	k.know(first)

	r := b.own(http.MethodPut, "web/shelf/"+strings.ToUpper(first.RoomID), `{"credential":"`+pass+`"}`)
	row := rowIn(t, "звезда", r)
	live := "live"
	want := shelfReply{RoomID: first.RoomID, Title: first.Title, Code: first.Code, State: &live, People: 2, Owner: true,
		SavedAt: stamp(now), EnteredAt: stamp(now)}
	if mustJSON(row) != mustJSON(want) {
		t.Fatalf("звезда: %s\nждали %s", r.raw, mustJSON(want))
	}
	calls := s.core.take()
	if !slices.Equal(asksOf(calls), []string{"link " + first.RoomID}) {
		t.Fatalf("запросы к ядру: %v", asksOf(calls))
	}
	c := calls[0]
	if c.Method != http.MethodPost || canonical(c.Raw) != `{"avatar":"/api/v1/telegram/media/`+borisPicture+
		`","credential":"`+pass+`","identity":"`+s.identity(ninaID)+`"}` {
		t.Fatalf("тело звезды: %s", canonical(c.Raw))
	}
	if h := c.Header; !slices.Equal(h.Values("X-Real-IP"), []string{personIP}) ||
		h.Get("X-Service-Secret") != keys.Text(secret, keys.Service) || h.Get("X-Internal-Secret") != "" ||
		h.Get("Cookie") != "" || h.Get("Authorization") != "" {
		t.Fatalf("заголовки звезды: %v", h)
	}
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{first.RoomID}) {
		t.Fatalf("полка в учёте: %v", got)
	}

	// Повтор — тот же ответ: строка прежняя (время сохранения не сдвигается), на полке одна.
	s.later(time.Hour)
	again := rowIn(t, "повтор звезды", b.own(http.MethodPut, "web/shelf/"+first.RoomID,
		`{"credential":"`+pass+`"}`))
	if mustJSON(again) != mustJSON(want) || len(s.shelfOf(ninaID)) != 1 {
		t.Fatalf("повтор звезды: %+v, на полке %v", again, s.shelfOf(ninaID))
	}
	s.core.take()

	// Отказ ядра — как есть, со своим кодом и без фразы ядра; строки нет.
	second := meeting(2)
	k.know(second)
	for _, c := range []struct {
		status int
		code   string
	}{{http.StatusForbidden, "LINKED_ELSEWHERE"}, {http.StatusForbidden, "TELEGRAM_ONLY"},
		{http.StatusForbidden, "FORBIDDEN"}, {http.StatusNotFound, "ROOM_NOT_FOUND"}} {
		k.set(func(k *kernel) { k.refuse["link"] = refused(c.status, c.code) })
		r := b.own(http.MethodPut, "web/shelf/"+second.RoomID, `{"credential":"`+pass+`"}`)
		wantCoded(t, "отказ ядра "+c.code, r, c.status, c.code)
		if strings.Contains(r.raw, "Фраза ядра") {
			t.Fatalf("отказ ядра несёт его фразу: %s", r.raw)
		}
		// Отказ по существу связи не оставил — отменять нечего.
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + second.RoomID}) {
			t.Fatalf("отказ ядра %s: запросы к ядру %v", c.code, got)
		}
	}
	// Ядро не знает двери (прежний образ) — «недоступно», строки нет, отменять нечего.
	k.set(func(k *kernel) {
		k.refuse["link"] = func() (int, string) { return http.StatusNotFound, `{"status":404,"error":"Not Found"}` }
	})
	wantCoded(t, "ядро без двери", b.own(http.MethodPut, "web/shelf/"+second.RoomID, `{"credential":"`+pass+`"}`),
		http.StatusServiceUnavailable, "TG_OFF")
	if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + second.RoomID}) {
		t.Fatalf("ядро без двери: запросы к ядру %v", got)
	}
	// Ядро не ответило по существу — «недоступно», строки нет. Завело ли ядро связь, служба не знает: связь могла быть
	// и до звезды (дверью беседы), и отмена выгнала бы человека из встречи и убила его пропуск. Отмены нет (волна
	// правок А): связь без строки полки входа не даёт, повтор звезды её дописывает, «Убрать из аккаунта» и «Удалить мои
	// данные» снимают. У встречи, уже лежащей на полке, — тем более.
	k.set(func(k *kernel) { k.refuse["link"] = down })
	wantCoded(t, "ядро упало", b.own(http.MethodPut, "web/shelf/"+second.RoomID, `{"credential":"`+pass+`"}`),
		http.StatusServiceUnavailable, "TG_OFF")
	if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + second.RoomID}) {
		t.Fatalf("ядро упало: запросы к ядру %v — отмены быть не должно", got)
	}
	wantCoded(t, "ядро упало, встреча на полке", b.own(http.MethodPut, "web/shelf/"+first.RoomID,
		`{"credential":"`+pass+`"}`), http.StatusServiceUnavailable, "TG_OFF")
	if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + first.RoomID}) {
		t.Fatalf("ядро упало, встреча на полке: запросы к ядру %v — отмены быть не должно", got)
	}
	k.set(func(k *kernel) { delete(k.refuse, "link") })
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{first.RoomID}) {
		t.Fatalf("после отказов ядра на полке %v", got)
	}
	s.core.take()

	// Тело и номер встречи не по образцу — отказ без запроса к ядру.
	for name, body := range map[string]string{"нет пропуска": `{}`, "пустой пропуск": `{"credential":""}`,
		"пропуск — не строка": `{"credential":7}`, "не JSON": `[`,
		"пропуск длиннее 512": `{"credential":"` + strings.Repeat("x", 513) + `"}`} {
		wantCoded(t, name, b.own(http.MethodPut, "web/shelf/"+second.RoomID, body), http.StatusBadRequest,
			"INVALID_REQUEST")
	}
	wantCoded(t, "не встреча", b.own(http.MethodPut, "web/shelf/import", `{"credential":"`+pass+`"}`),
		http.StatusBadRequest, "INVALID_REQUEST")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("мусор ушёл в ядро: %v", asksOf(calls))
	}

	// На полке 500 встреч: 501-я — `409 TG_SHELF_FULL` без запроса к ядру; повтор уже лежащей проходит.
	var bulk []core.ShelfRoom
	for n := 100; n < 100+store.ShelfMax-1; n++ {
		bulk = append(bulk, meeting(n))
	}
	s.shelve(ninaID, bulk...)
	wantCoded(t, "501-я встреча", b.own(http.MethodPut, "web/shelf/"+second.RoomID, `{"credential":"`+pass+`"}`),
		http.StatusConflict, "TG_SHELF_FULL")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("полная полка: запросы к ядру %v", asksOf(calls))
	}
	if r := b.own(http.MethodPut, "web/shelf/"+first.RoomID, `{"credential":"`+pass+`"}`); r.status != http.StatusOK {
		t.Fatalf("повтор на полной полке: %d %s", r.status, r.raw)
	}
	if strings.Contains(s.log.String(), pass) {
		t.Fatal("пропуск встречи в журнале")
	}
}

func TestShelfPutUndoesLinkWhenShelfFails(t *testing.T) {
	// Сверка, Ruling 13: ядро связало личность, а строка полки не записалась — связь снимается (`unlink`), иначе она
	// осталась бы в ядре без строки полки до конца жизни встречи. Человек удалил данные, пока ядро отвечало, — отказ
	// сессии со стёртой cookie; полка наполнилась тем временем — `409 TG_SHELF_FULL`. Снимается только связь, которую
	// завела эта звезда (ответ ядра `created`, волна правок А): связь, что была и до неё, — например дверью беседы во
	// встрече, которую потом отвязали, — сбой записи не трогает; отмена выгнала бы человека из встречи (сеанс Mini App)
	// и убила бы его пропуск. Человека стёрли — снимается и она: у стёртого связей быть не должно.
	t.Run("человек стёрт, пока ядро отвечало", func(t *testing.T) {
		s, k, b := signedIn(t)
		k.know(meeting(1))
		k.set(func(k *kernel) {
			k.during["link"] = func() {
				if err := s.st.Erase(context.Background(), ninaID, s.api.revocationKey(ninaID), s.clock); err != nil {
					t.Errorf("Erase: %v", err)
				}
			}
		})
		r := b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`)
		wantCoded(t, "звезда стёртого", r, http.StatusUnauthorized, "TG_WEB_SESSION")
		wantDropped(t, "звезда стёртого", r)
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(1), "unlink " + room(1)}) {
			t.Fatalf("запросы к ядру: %v — ждали звезду и её отмену", got)
		}
		if k.isLinked(room(1)) {
			t.Fatal("связь стёртого человека осталась в ядре")
		}
	})
	t.Run("полка наполнилась, пока ядро отвечало", func(t *testing.T) {
		s, k, b := signedIn(t)
		k.know(meeting(1))
		k.set(func(k *kernel) {
			k.during["link"] = func() {
				var bulk []store.ShelfSeen
				for n := 100; n < 100+store.ShelfMax; n++ {
					bulk = append(bulk, store.ShelfSeen{RoomID: room(n)})
				}
				if _, _, err := s.st.ShelfPut(context.Background(), ninaID, bulk, s.clock(), unrevoked()); err != nil {
					t.Errorf("ShelfPut: %v", err)
				}
			}
		})
		wantCoded(t, "звезда на полную полку", b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`),
			http.StatusConflict, "TG_SHELF_FULL")
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(1), "unlink " + room(1)}) {
			t.Fatalf("запросы к ядру: %v — ждали звезду и её отмену", got)
		}
		if _, found := s.shelfRow(ninaID, room(1)); found || k.isLinked(room(1)) {
			t.Fatal("встреча сверх предела осталась на полке или связанной в ядре")
		}
	})
	t.Run("связь была до звезды — сбой записи её не снимает", func(t *testing.T) {
		// Вошла дверью беседы, встречу потом отвязали: связь в ядре есть, а на полке аккаунта встречи нет.
		s, k, b := signedIn(t)
		k.know(meeting(1))
		k.link(meeting(1))
		k.set(func(k *kernel) {
			k.during["link"] = func() {
				var bulk []store.ShelfSeen
				for n := 100; n < 100+store.ShelfMax; n++ {
					bulk = append(bulk, store.ShelfSeen{RoomID: room(n)})
				}
				if _, _, err := s.st.ShelfPut(context.Background(), ninaID, bulk, s.clock(), unrevoked()); err != nil {
					t.Errorf("ShelfPut: %v", err)
				}
			}
		})
		wantCoded(t, "звезда на полную полку", b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`),
			http.StatusConflict, "TG_SHELF_FULL")
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(1)}) {
			t.Fatalf("запросы к ядру: %v — прежнюю связь снимать нельзя", got)
		}
		if !k.isLinked(room(1)) {
			t.Fatal("сбой записи снял связь, которой звезда не заводила")
		}
	})
	t.Run("человек стёрт — снята и прежняя связь", func(t *testing.T) {
		s, k, b := signedIn(t)
		k.know(meeting(1))
		k.link(meeting(1))
		k.set(func(k *kernel) {
			k.during["link"] = func() {
				if err := s.st.Erase(context.Background(), ninaID, s.api.revocationKey(ninaID), s.clock); err != nil {
					t.Errorf("Erase: %v", err)
				}
			}
		})
		r := b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`)
		wantCoded(t, "звезда стёртого", r, http.StatusUnauthorized, "TG_WEB_SESSION")
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(1), "unlink " + room(1)}) {
			t.Fatalf("запросы к ядру: %v — ждали звезду и отмену", got)
		}
		if k.isLinked(room(1)) {
			t.Fatal("связь стёртого человека осталась в ядре")
		}
	})
	t.Run("повтор звезды связь не снимает", func(t *testing.T) {
		// Строка уже лежала — связь была и до запроса: сбой записи её не трогает. Здесь сбоя нет — проверяется, что
		// удачный повтор ядро об отмене не просит.
		s, k, b := signedIn(t)
		k.know(meeting(1))
		for range 2 {
			if r := b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`); r.status != http.StatusOK {
				t.Fatalf("звезда: %d %s", r.status, r.raw)
			}
		}
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(1), "link " + room(1)}) {
			t.Fatalf("запросы к ядру: %v", got)
		}
	})
}

func TestShelfPutWrongAnswerFromCore(t *testing.T) {
	// Ядро ответило на звезду не той встречей или `gone` — строки нет, человеку «недоступно». Такому ответу служба не
	// верит ни в чём, и в том, завела ли звезда связь, тоже: это неопределённый ответ, и отмены нет (волна правок А) —
	// связь могла быть и до запроса. У встречи, уже лежавшей на полке, — тем более.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(2))
	k.link(meeting(2))
	// Ответ к тому же называет связь новой: ему не верят и в этом.
	other := meeting(9)
	other.Created = true
	for name, answer := range map[string]core.ShelfRoom{"другая встреча": other,
		"gone": {RoomID: "", State: "gone"}} {
		k.set(func(k *kernel) {
			k.refuse["link"] = func() (int, string) {
				if answer.RoomID == "" {
					return http.StatusOK, `{"roomId":"` + room(1) + `","state":"gone","title":null,"code":null,"created":true}`
				}
				return http.StatusOK, mustJSON(answer)
			}
		})
		wantCoded(t, name+": новая", b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`),
			http.StatusServiceUnavailable, "TG_OFF")
		if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(1)}) {
			t.Fatalf("%s: запросы к ядру %v — отмены быть не должно", name, got)
		}
	}
	k.set(func(k *kernel) {
		k.refuse["link"] = func() (int, string) { return http.StatusOK, mustJSON(meeting(9)) }
	})
	wantCoded(t, "лежавшая на полке", b.own(http.MethodPut, "web/shelf/"+room(2), `{"credential":"`+pass+`"}`),
		http.StatusServiceUnavailable, "TG_OFF")
	if got := asksOf(s.core.take()); !slices.Equal(got, []string{"link " + room(2)}) {
		t.Fatalf("лежавшая на полке: запросы к ядру %v — отмены быть не должно", got)
	}
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{room(2)}) || !k.isLinked(room(2)) {
		t.Fatalf("полка %v, связь прежней встречи %v", got, k.isLinked(room(2)))
	}
}

func TestShelfDeleteUnlinks(t *testing.T) {
	// «Убрать из аккаунта»: строка полки стёрта, затем ядро снимает связь личности (без адреса человека). Ядро не
	// сняло — только журнал: без строки полки служба во встречу не ведёт. Повтор и встреча не с полки — тоже 204.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1), meeting(2))
	k.link(meeting(1))
	k.link(meeting(2))

	r := b.own(http.MethodDelete, "web/shelf/"+room(1), "")
	if r.status != http.StatusNoContent || r.raw != "" {
		t.Fatalf("убрать: %d %s", r.status, r.raw)
	}
	calls := s.core.take()
	if !slices.Equal(asksOf(calls), []string{"unlink " + room(1)}) ||
		canonical(calls[0].Raw) != `{"identity":"`+s.identity(ninaID)+`"}` || calls[0].Header.Get("X-Real-IP") != "" {
		t.Fatalf("запросы к ядру: %v %s", asksOf(calls), calls[0].Raw)
	}
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{room(2)}) || k.isLinked(room(1)) {
		t.Fatalf("после «Убрать»: полка %v, связь в ядре %v", got, k.isLinked(room(1)))
	}
	// Повтор — 204; ядро спрошено снова (снимать нечего — тоже 204).
	if r := b.own(http.MethodDelete, "web/shelf/"+room(1), ""); r.status != http.StatusNoContent {
		t.Fatalf("повтор: %d %s", r.status, r.raw)
	}
	s.core.take()

	// Ядро не сняло связь — строка всё равно стёрта, ответ 204, в журнале — предупреждение без номера встречи.
	k.set(func(k *kernel) { k.refuse["unlink"] = down })
	if r := b.own(http.MethodDelete, "web/shelf/"+room(2), ""); r.status != http.StatusNoContent {
		t.Fatalf("ядро молчит: %d %s", r.status, r.raw)
	}
	if got := s.shelfOf(ninaID); len(got) != 0 {
		t.Fatalf("ядро молчит: полка %v", got)
	}
	if journal := s.log.String(); !strings.Contains(journal, "связь в ядре не снята") ||
		strings.Contains(journal, room(2)) {
		t.Fatalf("журнал: ждали предупреждение без номера встречи")
	}
	s.core.take()
	wantCoded(t, "не встреча", b.own(http.MethodDelete, "web/shelf/nope", ""), http.StatusBadRequest,
		"INVALID_REQUEST")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("мусор ушёл в ядро: %v", asksOf(calls))
	}
}

func TestShelfPatch(t *testing.T) {
	// Закрепление и своё название встречи полки: ответ — строка после правки, с состоянием от ядра. Пустое название
	// снимает своё; длиннее 80 знаков — отказ. Строки нет — чужая встреча, не встреча — `404` без кода: веб читает его
	// как «такой строки нет».
	s, k, b := signedIn(t)
	first := meeting(1)
	first.State, first.People = "live", 2
	s.shelve(ninaID, first)
	k.link(first)
	s.person(memberID, "Борис", "")
	s.shelve(memberID, meeting(2))
	k.link(meeting(2))

	row := rowIn(t, "закрепить", b.own(http.MethodPatch, "web/shelf/"+room(1), `{"pinned":true}`))
	if !row.Pinned || row.Alias != nil || text(row.State) != "live" || row.People != 2 || row.Title != first.Title {
		t.Fatalf("закрепить: %+v", row)
	}
	row = rowIn(t, "назвать", b.own(http.MethodPatch, "web/shelf/"+room(1), `{"alias":"Планёрка по средам"}`))
	if !row.Pinned || text(row.Alias) != "Планёрка по средам" {
		t.Fatalf("назвать: %+v", row)
	}
	row = rowIn(t, "снять оба", b.own(http.MethodPatch, "web/shelf/"+room(1), `{"pinned":false,"alias":""}`))
	if row.Pinned || row.Alias != nil {
		t.Fatalf("снять оба: %+v", row)
	}
	// Ровно 80 знаков — годится (знаки, а не байты); 81 — отказ без записи.
	long := strings.Repeat("я", 80)
	row = rowIn(t, "80 знаков", b.own(http.MethodPatch, "web/shelf/"+room(1), `{"alias":"`+long+`"}`))
	if text(row.Alias) != long {
		t.Fatalf("80 знаков: %+v", row)
	}
	for name, body := range map[string]string{"81 знак": `{"alias":"` + long + `я"}`,
		"название — не строка": `{"alias":7}`, "закреп — не да/нет": `{"pinned":"да"}`, "не JSON": `[`} {
		wantCoded(t, name, b.own(http.MethodPatch, "web/shelf/"+room(1), body), http.StatusBadRequest,
			"INVALID_REQUEST")
	}
	if kept, _ := s.shelfRow(ninaID, room(1)); kept.Alias != long || kept.Pinned {
		t.Fatalf("отвергнутая правка записана: %+v", kept)
	}

	// Чужая встреча (лежит на полке Бориса) и не встреча — 404 без кода; полка Бориса цела.
	wantNoCode(t, "чужая встреча", b.own(http.MethodPatch, "web/shelf/"+room(2), `{"pinned":true,"alias":"Моя"}`))
	wantNoCode(t, "не встреча", b.own(http.MethodPatch, "web/shelf/nope", `{"pinned":true}`))
	if theirs, found := s.shelfRow(memberID, room(2)); !found || theirs.Pinned || theirs.Alias != "" {
		t.Fatalf("правка Нины задела полку Бориса: %+v, %v", theirs, found)
	}

	// Ядро молчит — правка записана, строка — с `state: null`.
	k.set(func(k *kernel) { k.refuse["shelf"] = down })
	s.later(homeRemember)
	row = rowIn(t, "без ядра", b.own(http.MethodPatch, "web/shelf/"+room(1), `{"pinned":true}`))
	if !row.Pinned || row.State != nil || row.Title != first.Title {
		t.Fatalf("без ядра: %+v", row)
	}
}

func TestImportStoresWhatCoreLinked(t *testing.T) {
	// Перенос полки устройства: служба передаёт ядру личность, секрет профиля устройства и путь картинки (с адресом
	// человека), ядро связывает личность с участниками избранного, служба кладёт связанное на полку. Ответ — сколько
	// добавлено и строки. Секрет профиля служба не хранит и в журнал не пишет.
	s, k, b := signedIn(t)
	s.pictures.set(ninaID, borisPicture)
	first, second := meeting(1), meeting(2)
	first.State, first.People = "live", 1
	k.know(first)
	k.know(second)
	k.set(func(k *kernel) { k.favorites = []string{first.RoomID, second.RoomID} })
	s.shelve(ninaID, second)

	r := b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`)
	if r.status != http.StatusOK || !slices.Equal(slices.Sorted(maps.Keys(r.body)), []string{"added", "rooms"}) {
		t.Fatalf("перенос: %d %s", r.status, r.raw)
	}
	var answer struct {
		Added int          `json:"added"`
		Rooms []shelfReply `json:"rooms"`
	}
	strict(t, "перенос", r.raw, &answer)
	if answer.Added != 1 || len(answer.Rooms) != 2 || answer.Rooms[0].RoomID != first.RoomID ||
		text(answer.Rooms[0].State) != "live" || answer.Rooms[0].People != 1 || answer.Rooms[0].Title != first.Title ||
		answer.Rooms[1].RoomID != second.RoomID || answer.Rooms[0].SavedAt != stamp(now) {
		t.Fatalf("перенос: %s — ждали одну новую и две строки", r.raw)
	}
	calls := s.core.take()
	if !slices.Equal(asksOf(calls), []string{"import"}) || canonical(calls[0].Raw) !=
		`{"avatar":"/api/v1/telegram/media/`+borisPicture+`","identity":"`+s.identity(ninaID)+`","profile":"`+
			deviceProfile+`"}` || !slices.Equal(calls[0].Header.Values("X-Real-IP"), []string{personIP}) {
		t.Fatalf("запрос переноса: %v %s", asksOf(calls), calls[0].Raw)
	}
	if got := s.shelfOf(ninaID); len(got) != 2 {
		t.Fatalf("полка после переноса: %v", got)
	}
	// Повтор — ничего нового. Пустое избранное — пустой ответ, не null.
	strict(t, "повтор", b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`).raw, &answer)
	if answer.Added != 0 || len(answer.Rooms) != 2 {
		t.Fatalf("повтор переноса: %+v", answer)
	}
	k.set(func(k *kernel) { k.favorites = nil })
	if r := b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`); r.status != http.StatusOK ||
		canonical(r.raw) != `{"added":0,"rooms":[]}` {
		t.Fatalf("пустое избранное: %d %s", r.status, r.raw)
	}
	s.core.take()

	// `profile` не по образцу — 400 без запроса к ядру.
	s.restart()
	for name, body := range map[string]string{"нет поля": `{}`, "42 знака": `{"profile":"` + deviceProfile[1:] + `"}`,
		"44 знака":       `{"profile":"` + deviceProfile + `A"}`,
		"не base64url":   `{"profile":"` + strings.Repeat("+", 43) + `"}`,
		"не строка":      `{"profile":7}`,
		"не JSON":        `[`,
		"лишнее после {": `{"profile":"` + deviceProfile + `"}x`} {
		wantCoded(t, name, b.own(http.MethodPost, "web/shelf/import", body), http.StatusBadRequest, "INVALID_REQUEST")
		s.restart()
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("мусор ушёл в ядро: %v", asksOf(calls))
	}

	// Шестой перенос за час — 429 с Retry-After, до тела и до ядра.
	for i := range shelfImportsPerPerson {
		if r := b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`); r.status != http.StatusOK {
			t.Fatalf("перенос %d: %d %s", i+1, r.status, r.raw)
		}
	}
	s.core.take()
	r = b.own(http.MethodPost, "web/shelf/import", `[`)
	wantCoded(t, "шестой перенос", r, http.StatusTooManyRequests, "TG_RATE_LIMIT")
	if r.header.Get("Retry-After") == "" || len(s.core.take()) != 0 {
		t.Fatalf("шестой перенос: Retry-After %q", r.header.Get("Retry-After"))
	}
	if strings.Contains(s.log.String(), deviceProfile) {
		t.Fatal("секрет профиля устройства в журнале")
	}
}

func TestImportNearFullShelfAndUndo(t *testing.T) {
	// Сверка, Ruling 13. Сколько встреч свяжет перенос, служба заранее не знает (ядро — до 50): на полке больше
	// ShelfMax − 50 — `409 TG_SHELF_FULL` до ядра. Связанное ядром, но не записанное на полку, отвязывается — только
	// то, что связал сам перенос (ответ ядра `created`, волна правок А): ни встречи, что лежали на полке и до
	// переноса, ни связь, пришедшая раньше дверью беседы (встреча не на полке), отмена не трогает.
	if importRoom != 50 {
		t.Fatalf("запас переноса %d, ждали 50 — потолок строк переноса в ядре", importRoom)
	}
	s, k, b := signedIn(t)
	var bulk []core.ShelfRoom
	for n := 100; n < 100+store.ShelfMax-importRoom; n++ {
		bulk = append(bulk, meeting(n))
	}
	s.shelve(ninaID, bulk...)
	k.know(meeting(1))
	k.know(meeting(2))
	k.know(meeting(100))
	k.set(func(k *kernel) {
		k.favorites = []string{room(1), room(2), room(100)}
		k.linked[room(2)] = meeting(2) // дверью беседы, на полке аккаунта её нет
		k.linked[room(100)] = meeting(100)
	})

	// На полке ровно ShelfMax − 50: перенос идёт. Пока ядро отвечает, полка наполняется — новые встречи не помещаются:
	// связь, заведённая переносом, снята, а связь встречи, лежавшей на полке, и связь, что была до переноса, целы.
	k.set(func(k *kernel) {
		k.during["import"] = func() {
			var more []store.ShelfSeen
			for n := 1000; n < 1000+importRoom; n++ {
				more = append(more, store.ShelfSeen{RoomID: room(n)})
			}
			if _, _, err := s.st.ShelfPut(context.Background(), ninaID, more, s.clock(), unrevoked()); err != nil {
				t.Errorf("ShelfPut: %v", err)
			}
		}
	})
	wantCoded(t, "перенос на наполнившуюся полку", b.own(http.MethodPost, "web/shelf/import",
		`{"profile":"`+deviceProfile+`"}`), http.StatusConflict, "TG_SHELF_FULL")
	if got := asksOf(s.core.take()); !slices.Equal(got, []string{"import", "unlink " + room(1)}) {
		t.Fatalf("запросы к ядру: %v — ждали перенос и отмену одной новой связи", got)
	}
	if k.isLinked(room(1)) || !k.isLinked(room(2)) || !k.isLinked(room(100)) {
		t.Fatalf("связи после отмены: новая %v, дверью беседы %v, с полки %v", k.isLinked(room(1)), k.isLinked(room(2)),
			k.isLinked(room(100)))
	}
	// Полка полна — перенос отказывает до ядра.
	wantCoded(t, "перенос на полную полку", b.own(http.MethodPost, "web/shelf/import",
		`{"profile":"`+deviceProfile+`"}`), http.StatusConflict, "TG_SHELF_FULL")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("полная полка: запросы к ядру %v", asksOf(calls))
	}

	// Человек удалил данные, пока ядро отвечало: отказ сессии, и все связи переноса сняты.
	s2, k2, b2 := signedIn(t)
	k2.know(meeting(1))
	k2.know(meeting(2))
	k2.set(func(k *kernel) {
		k.favorites = []string{room(1), room(2)}
		k.during["import"] = func() {
			if err := s2.st.Erase(context.Background(), ninaID, s2.api.revocationKey(ninaID), s2.clock); err != nil {
				t.Errorf("Erase: %v", err)
			}
		}
	})
	r := b2.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`)
	wantCoded(t, "перенос стёртого", r, http.StatusUnauthorized, "TG_WEB_SESSION")
	wantDropped(t, "перенос стёртого", r)
	if got := asksOf(s2.core.take()); !slices.Equal(got, []string{"import", "unlink " + room(1), "unlink " + room(2)}) {
		t.Fatalf("запросы к ядру: %v — ждали перенос и отмену обеих связей", got)
	}
}

// wantEnter — вход в ядро c: встреча room, ручательство admit, имя name, клиент client, адрес человека и личность
// Нины; ни cookie, ни секрета шлюза.
func (s *site) wantEnter(c coreCall, room string, admit bool, name, client string) {
	s.t.Helper()
	if c.Method != http.MethodPost || c.Path != "/internal/telegram/rooms/"+room+"/enter" {
		s.t.Fatalf("вход: запрос %s %s", c.Method, c.Path)
	}
	if c.Body["admit"] != admit || c.Body["name"] != name || c.Body["identity"] != s.identity(ninaID) {
		s.t.Fatalf("вход: тело %s; ждали admit %v и имя %q", c.Raw, admit, name)
	}
	if command, _ := c.Body["commandId"].(string); !uuidFormat.MatchString(command) {
		s.t.Fatalf("вход: commandId %q — не UUID", command)
	}
	h := c.Header
	if !slices.Equal(h.Values("X-Cord-Client"), []string{client}) || !slices.Equal(h.Values("X-Real-IP"),
		[]string{personIP}) || h.Get("X-Service-Secret") != keys.Text(secret, keys.Service) {
		s.t.Fatalf("вход: заголовки %v; ждали клиента %s и адрес человека", h, client)
	}
	for _, name := range []string{"X-Internal-Secret", "Authorization", "Cookie", "X-Cord-Profile", "X-Cord-Web"} {
		if h.Get(name) != "" {
			s.t.Fatalf("вход: к ядру ушёл %s", name)
		}
	}
}

func TestEnterShelfRoom(t *testing.T) {
	// Вход в обычную встречу с полки аккаунта: ядру — личность без ручательства (`admit: false`: войдёт только уже
	// связанная с участником), имя — с экрана входа (решение 18), клиент — слово клиента сайта, а не `telegram`.
	// Ответ ядра (Admission) — браузеру как есть; время последнего входа обновлено. Telegram о членстве не спрошен.
	s, k, b := signedIn(t)
	s.pictures.set(ninaID, borisPicture)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	s.world.tg.take("getChatMember")
	s.later(time.Hour)
	const command = "5b1d7c4e-1111-4222-8333-000000000001"

	r := b.webEnter(`{"room":"`+strings.ToUpper(room(1))+`","name":"  Нина   на работе ","commandId":"`+command+`"}`,
		"web")
	if r.status != http.StatusOK || r.raw != admission(room(1), "Планёрка") {
		t.Fatalf("вход: %d\n%s\nждали Admission ядра как есть", r.status, r.raw)
	}
	if got := r.header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("вход: Cache-Control %q", got)
	}
	calls := s.enters()
	if len(calls) != 1 {
		t.Fatalf("входов в ядро %d, ждали один", len(calls))
	}
	s.wantEnter(calls[0], room(1), false, "Нина на работе", "web")
	if calls[0].Body["commandId"] != command || calls[0].Body["avatar"] != "/api/v1/telegram/media/"+borisPicture {
		t.Fatalf("вход: тело %s — ждали присланный commandId и путь картинки", calls[0].Raw)
	}
	if _, has := calls[0].Body["leave"]; has {
		t.Fatalf("вход: leave без просьбы: %s", calls[0].Raw)
	}
	if row, _ := s.shelfRow(ninaID, room(1)); !row.EnteredAt.Equal(now.Add(time.Hour)) || !row.SavedAt.Equal(now) {
		t.Fatalf("время входа: %+v, ждали %s", row, now.Add(time.Hour))
	}
	if asked := s.world.tg.take("getChatMember"); len(asked) != 0 {
		t.Fatalf("вход в обычную встречу спросил Telegram о членстве: %v", asked)
	}

	// Клиент — слово клиента сайта из списка; иное (и `telegram`) — `web`. `leave` уходит ядру. Без commandId — свой.
	for sent, want := range map[string]string{"desktop": "desktop", "android": "android", "telegram": "web",
		"": "web", "web, desktop": "web", "admin": "web"} {
		r := b.webEnter(`{"room":"`+room(1)+`","name":"Нина","leave":"`+otherRoom+`"}`, sent)
		if r.status != http.StatusOK {
			t.Fatalf("клиент %q: %d %s", sent, r.status, r.raw)
		}
		c := s.enters()[0]
		s.wantEnter(c, room(1), false, "Нина", want)
		if c.Body["leave"] != otherRoom || c.Body["commandId"] == command {
			t.Fatalf("клиент %q: тело %s", sent, c.Raw)
		}
	}
	// Имя пустое — из Telegram (как в Mini App); длиннее 40 знаков UTF-16 — обрезано.
	if r := b.webEnter(`{"room":"`+room(1)+`"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("без имени: %d %s", r.status, r.raw)
	}
	s.wantEnter(s.enters()[0], room(1), false, "Нина Ильина", "web")
	if r := b.webEnter(`{"room":"`+room(1)+`","name":"`+strings.Repeat("😀", 30)+`"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("длинное имя: %d %s", r.status, r.raw)
	}
	sent, _ := s.enters()[0].Body["name"].(string)
	if units := len(utf16.Encode([]rune(sent))); units != 40 || sent != strings.Repeat("😀", 20) {
		t.Fatalf("длинное имя: ядру ушло %d знаков UTF-16: %q", units, sent)
	}
	// Прочие отказы ядра — как есть, со встречей у «уже во встрече»; строка полки цела.
	k.set(func(k *kernel) {
		k.refuse["enter"] = func() (int, string) {
			return http.StatusConflict, `{"status":409,"code":"ALREADY_IN_MEETING","detail":"Вы уже во встрече",` +
				`"roomId":"` + otherRoom + `","title":"Другая"}`
		}
	})
	r = b.webEnter(`{"room":"`+room(1)+`","name":"Нина"}`, "web")
	wantCoded(t, "уже во встрече", r, http.StatusConflict, "ALREADY_IN_MEETING")
	if r.body["roomId"] != otherRoom || r.body["title"] != "Другая" {
		t.Fatalf("уже во встрече: %s", r.raw)
	}
	// Имя с экрана входа ядро не приняло — отказ как есть: человек поправит его сам, запасного имени служба не ставит.
	k.set(func(k *kernel) { k.refuse["enter"] = refused(http.StatusBadRequest, "NAME_RESERVED") })
	wantCoded(t, "имя не принято", b.webEnter(`{"room":"`+room(1)+`","name":"Cord"}`, "web"), http.StatusBadRequest,
		"NAME_RESERVED")
	if calls := s.enters(); len(calls) != 2 {
		t.Fatalf("после двух отказов входов в ядро %d, ждали по одному на запрос", len(calls))
	}
	if _, found := s.shelfRow(ninaID, room(1)); !found {
		t.Fatal("отказ ядра стёр строку полки")
	}
}

func TestEnterRefreshesShelfMemory(t *testing.T) {
	// Память ответа ядра о полке (10 с) вход сбрасывает: человек вошёл и вернулся на главную — встреча уже «идёт», а
	// не «открыта» из памяти.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	if home, r := b.home(); len(home.Shelf) != 1 || text(home.Shelf[0].State) != "open" {
		t.Fatalf("до входа: %s", r.raw)
	}
	if r := b.webEnter(`{"room":"`+room(1)+`","name":"Нина"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("вход: %d %s", r.status, r.raw)
	}
	live := meeting(1)
	live.State, live.People = "live", 1
	k.link(live)
	if home, r := b.home(); text(home.Shelf[0].State) != "live" || home.Shelf[0].People != 1 {
		t.Fatalf("после входа: %s — ждали встречу идущей", r.raw)
	}
}

func TestEnterUnknownRoomIsRefusedWithoutCore(t *testing.T) {
	// Встречи нет на полке человека — `403 IDENTITY_UNKNOWN` фразой ядра и ни одного запроса к ядру: служба ведёт во
	// встречу только с полки. Чужая полка — не своя: встреча с полки Бориса Нине не открывается.
	s, k, b := signedIn(t)
	s.person(memberID, "Борис", "")
	s.shelve(memberID, meeting(1))
	k.link(meeting(1))
	s.bindAs(s.place.ID, room(2), chatTitle)
	s.world.tg.set(ninaID, "member")
	s.world.tg.take("getChatMember")
	for name, target := range map[string]string{"встреча с чужой полки": room(1), "выдуманная встреча": room(9),
		"встреча беседы, которой нет на полке": room(2)} {
		r := b.webEnter(`{"room":"`+target+`","name":"Нина"}`, "web")
		wantCoded(t, name, r, http.StatusForbidden, "IDENTITY_UNKNOWN")
		if r.body["detail"] != identityUnknown || len(r.body) != 2 {
			t.Fatalf("%s: %s — ждали фразу ядра", name, r.raw)
		}
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("ядро узнало о попытке: %v", asksOf(calls))
	}
	if asked := s.world.tg.take("getChatMember"); len(asked) != 0 {
		t.Fatalf("Telegram спрошен о членстве: %v", asked)
	}
	if got := s.shelfOf(memberID); len(got) != 1 {
		t.Fatalf("полка Бориса: %v", got)
	}
}

func TestEnterBoundShelfRoomAsksMembership(t *testing.T) {
	// Review Focus 4, решение контролёра 10: встречу с полки аккаунта привязали к беседе — вход идёт дверью беседы:
	// Telegram спрошен о членстве этого человека в этой беседе, и только участнику ядру уходит ручательство
	// (`admit: true`). Имя — из Telegram, как в Mini App (присланное с экрана входа не берётся); время входа обновлено.
	s, k, b := signedIn(t)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle, Bound: true})
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	s.world.tg.take("getChatMember")
	s.later(time.Hour)

	r := b.webEnter(`{"room":"`+roomID+`","name":"Чужое имя"}`, "web")
	if r.status != http.StatusOK || r.raw != admission(roomID, "Планёрка") {
		t.Fatalf("вход: %d %s", r.status, r.raw)
	}
	if asked := s.asked(); !slices.Equal(asked, []int64{chatID}) {
		t.Fatalf("спросы членства: %v, ждали беседу встречи", asked)
	}
	calls := s.enters()
	if len(calls) != 1 {
		t.Fatalf("входов в ядро %d, ждали один", len(calls))
	}
	s.wantEnter(calls[0], roomID, true, "Нина Ильина", "web")
	if row, _ := s.shelfRow(ninaID, roomID); !row.EnteredAt.Equal(now.Add(time.Hour)) {
		t.Fatalf("время входа: %+v", row)
	}
}

func TestEnterBoundShelfRoomNotMember(t *testing.T) {
	// Review Focus 4: человек в беседе не состоит (или исключён) — вход с полки членство не обходит:
	// `403 TG_NOT_MEMBER`, запроса входа к ядру нет вовсе — ни с ручательством, ни без. Строка полки цела: вернётся в
	// беседу — войдёт.
	s, k, b := signedIn(t)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle, Bound: true})
	s.bind(s.place.ID)

	for name, status := range map[string]string{"не состоит": "", "вышел": "left", "исключён": "kicked"} {
		if status != "" {
			s.world.tg.set(ninaID, status)
		}
		r := b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web")
		wantCoded(t, name, r, http.StatusForbidden, "TG_NOT_MEMBER")
		if strings.Contains(r.raw, chatTitle) || strings.Contains(r.raw, roomID) {
			t.Fatalf("%s: отказ раскрывает беседу или встречу: %s", name, r.raw)
		}
		if asked := s.asked(); !slices.Equal(asked, []int64{chatID}) {
			t.Fatalf("%s: спросы членства %v", name, asked)
		}
		if calls := s.core.take(); len(calls) != 0 {
			t.Fatalf("%s: запросы к ядру %v", name, asksOf(calls))
		}
	}
	if _, found := s.shelfRow(ninaID, roomID); !found {
		t.Fatal("отказ в членстве стёр строку полки")
	}
	// Был участником и вошёл; исключили — ручательства больше нет (кэш членства — 5 минут, как у Mini App).
	s.world.tg.set(ninaID, "member")
	if r := b.webEnter(`{"room":"`+roomID+`"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("участник: %d %s", r.status, r.raw)
	}
	s.core.take()
	s.world.tg.set(ninaID, "kicked")
	s.later(6 * time.Minute)
	wantCoded(t, "исключён после входа", b.webEnter(`{"room":"`+roomID+`"}`, "web"), http.StatusForbidden,
		"TG_NOT_MEMBER")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("исключённый: запросы к ядру %v", asksOf(calls))
	}
}

func TestEnterStaleBindingGoesWithoutVouch(t *testing.T) {
	// Решение контролёра 10: ручательство — только встрече с действующей привязкой. Привязку сняли (отвязали, беседу
	// убрали) — встреча снова обычная: `admit: false`, хотя человек в беседе и состоит; членство не спрошено. Ядро
	// личности не знает (связь сняли) — `403 IDENTITY_UNKNOWN` как есть, и строка полки стёрта: по ней больше не войти.
	s, k, b := signedIn(t)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle})
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	if revoked, err := s.st.RevokeBinding(t.Context(), s.place.ID, roomID, store.RevokedAdmin); err != nil || !revoked {
		t.Fatalf("отвязка: %v, %v", revoked, err)
	}
	s.world.tg.take("getChatMember")

	if r := b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("вход после отвязки: %d %s", r.status, r.raw)
	}
	calls := s.enters()
	if len(calls) != 1 {
		t.Fatalf("входов в ядро %d, ждали один", len(calls))
	}
	s.wantEnter(calls[0], roomID, false, "Нина", "web")
	if asked := s.world.tg.take("getChatMember"); len(asked) != 0 {
		t.Fatalf("после отвязки спрошено членство: %v", asked)
	}

	// Ядро закрыло встречу местом, а в учёте службы привязки нет (рассогласование) — ручательства всё равно нет:
	// отказ ядра `TELEGRAM_ONLY` как есть, строка цела.
	k.set(func(k *kernel) { k.refuse["enter"] = refused(http.StatusForbidden, "TELEGRAM_ONLY") })
	wantCoded(t, "закрыта местом без привязки в учёте", b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web"),
		http.StatusForbidden, "TELEGRAM_ONLY")
	if c := s.enters(); len(c) != 1 || c[0].Body["admit"] != false {
		t.Fatalf("закрыта местом: входы %+v", c)
	}
	if _, found := s.shelfRow(ninaID, roomID); !found {
		t.Fatal("TELEGRAM_ONLY стёр строку полки")
	}

	// Ядро личности в этой встрече не знает — отказ как есть, строка стёрта, ручательства не было.
	k.set(func(k *kernel) {
		k.refuse["enter"] = func() (int, string) {
			return http.StatusForbidden, `{"status":403,"code":"IDENTITY_UNKNOWN","detail":"` + identityUnknown + `"}`
		}
	})
	r := b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web")
	wantCoded(t, "личность не связана", r, http.StatusForbidden, "IDENTITY_UNKNOWN")
	if r.body["detail"] != identityUnknown {
		t.Fatalf("личность не связана: %s", r.raw)
	}
	if c := s.enters(); len(c) != 1 || c[0].Body["admit"] != false {
		t.Fatalf("личность не связана: входы %+v", c)
	}
	if _, found := s.shelfRow(ninaID, roomID); found {
		t.Fatal("строка полки встречи, где личность не связана, осталась")
	}
}

func TestEnterBoundRoomReboundMeanwhile(t *testing.T) {
	// Решение контролёра 10: ручательство — за встречу действующей привязки, а не за место. Пока служба спрашивала
	// Telegram о членстве, встречу полки отвязали от беседы и привязали к месту другую: человек шёл не в неё — входа
	// нет (`503 TG_OFF`), в ядро — ни одного запроса, строка полки цела. Повтор идёт уже обычной дорогой, без
	// ручательства.
	s, k, b := signedIn(t)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle})
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	s.world.tg.while("getChatMember", func() {
		ctx := context.Background()
		if revoked, err := s.st.RevokeBinding(ctx, s.place.ID, roomID, store.RevokedAdmin); err != nil || !revoked {
			t.Errorf("отвязка: %v, %v", revoked, err)
		}
		if _, err := s.st.Bind(ctx, store.Binding{PlaceID: s.place.ID, RoomID: otherRoom, Title: chatTitle,
			Method: store.BoundCreated, BoundBy: adminID}); err != nil {
			t.Errorf("привязка другой встречи: %v", err)
		}
	})
	wantCoded(t, "привязку сменили", b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web"),
		http.StatusServiceUnavailable, "TG_OFF")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("привязку сменили: запросы к ядру %v", asksOf(calls))
	}
	if _, found := s.shelfRow(ninaID, roomID); !found {
		t.Fatal("сменённая привязка стёрла строку полки")
	}
	if r := b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("повтор: %d %s", r.status, r.raw)
	}
	calls := s.enters()
	if len(calls) != 1 {
		t.Fatalf("повтор: входов в ядро %d", len(calls))
	}
	s.wantEnter(calls[0], roomID, false, "Нина", "web")

	// Привязку просто сняли, пока шёл спрос (место осталось без встречи) — то же: без ручательства и без входа.
	if _, err := s.st.RevokeBinding(t.Context(), s.place.ID, otherRoom, store.RevokedAdmin); err != nil {
		t.Fatal(err)
	}
	s.bind(s.place.ID)
	s.later(6 * time.Minute)
	s.world.tg.while("getChatMember", func() {
		if _, err := s.st.RevokeBinding(context.Background(), s.place.ID, roomID, store.RevokedAdmin); err != nil {
			t.Errorf("отвязка: %v", err)
		}
	})
	wantCoded(t, "привязку сняли", b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web"),
		http.StatusServiceUnavailable, "TG_OFF")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("привязку сняли: запросы к ядру %v", asksOf(calls))
	}
}

func TestEnterBoundRoomReboundDuringRetitle(t *testing.T) {
	// Волна правок А: между чтением привязки и ручательством служба переименовывает встречу (название привязки
	// отстало от беседы; ядро она ждёт до 10 с). Встречу за это время отвязали и привязали к месту другую — привязка
	// перечитана прямо перед входом, и ручательства нет: отказ тот же, что при смене привязки во время спроса членства
	// (`503 TG_OFF`), входа в ядро нет, строка полки цела.
	s, k, b := signedIn(t)
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	k.link(core.ShelfRoom{RoomID: roomID, State: "open", Title: chatTitle})
	s.bindAs(s.place.ID, roomID, "Прежнее название")
	s.world.tg.set(ninaID, "member")
	k.set(func(k *kernel) {
		k.during["title"] = func() {
			ctx := context.Background()
			if revoked, err := s.st.RevokeBinding(ctx, s.place.ID, roomID, store.RevokedAdmin); err != nil || !revoked {
				t.Errorf("отвязка: %v, %v", revoked, err)
			}
			if _, err := s.st.Bind(ctx, store.Binding{PlaceID: s.place.ID, RoomID: otherRoom, Title: chatTitle,
				Method: store.BoundCreated, BoundBy: adminID}); err != nil {
				t.Errorf("привязка другой встречи: %v", err)
			}
		}
	})
	wantCoded(t, "привязку сменили во время переименования", b.webEnter(`{"room":"`+roomID+`","name":"Нина"}`, "web"),
		http.StatusServiceUnavailable, "TG_OFF")
	if got := asksOf(s.core.take()); !slices.Equal(got, []string{"title " + roomID}) {
		t.Fatalf("запросы к ядру: %v — ждали только переименование, без входа", got)
	}
	if _, found := s.shelfRow(ninaID, roomID); !found {
		t.Fatal("сменённая привязка стёрла строку полки")
	}
}

func TestEnterGoneRoomDropsRow(t *testing.T) {
	// Встречи в ядре больше нет (`404 ROOM_NOT_FOUND`) — строка полки стёрта, человеку — `410 TG_MEETING_GONE`.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1), meeting(2))
	k.set(func(k *kernel) { k.refuse["enter"] = refused(http.StatusNotFound, "ROOM_NOT_FOUND") })
	r := b.webEnter(`{"room":"`+room(1)+`","name":"Нина"}`, "web")
	wantCoded(t, "встречи нет", r, http.StatusGone, "TG_MEETING_GONE")
	if len(r.body) != 2 {
		t.Fatalf("встречи нет: %s", r.raw)
	}
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{room(2)}) {
		t.Fatalf("полка после входа во встречу, которой нет: %v", got)
	}
	// 404 без кода — ядро без этой двери (прежний образ): не «встречи нет» — строка цела, служба «недоступна».
	k.set(func(k *kernel) {
		k.refuse["enter"] = func() (int, string) { return http.StatusNotFound, `{"status":404,"error":"Not Found"}` }
	})
	wantCoded(t, "ядро без двери", b.webEnter(`{"room":"`+room(2)+`","name":"Нина"}`, "web"),
		http.StatusServiceUnavailable, "TG_OFF")
	if got := s.shelfOf(ninaID); !slices.Equal(got, []string{room(2)}) {
		t.Fatalf("ядро без двери стёрло строку: %v", got)
	}

	// Привязанная встреча, которой в ядре нет: привязка снята, строка полки стёрта, тот же отказ.
	s.shelve(ninaID, core.ShelfRoom{RoomID: roomID, Title: chatTitle})
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	k.set(func(k *kernel) { k.refuse["enter"] = refused(http.StatusNotFound, "ROOM_NOT_FOUND") })
	wantCoded(t, "привязанной встречи нет", b.webEnter(`{"room":"`+roomID+`"}`, "web"), http.StatusGone,
		"TG_MEETING_GONE")
	if _, bound, err := s.st.ActiveBinding(t.Context(), s.place.ID); err != nil || bound {
		t.Fatalf("привязка встречи, которой нет, осталась: %v, %v", bound, err)
	}
	if _, found := s.shelfRow(ninaID, roomID); found {
		t.Fatal("строка полки встречи, которой нет, осталась")
	}
}

func TestEnterPlaceRecordsFriends(t *testing.T) {
	// Вход во встречу беседы с сайта (цель — место): как дверь Mini App — членство, ручательство, имя из Telegram и
	// друзья: вошедший пересёкся с сидящими. Клиент ядру — слово клиента сайта.
	s, k, b := signedIn(t)
	s.withPresence()
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	s.person(memberID, "Борис", "")
	k.set(func(k *kernel) { k.other = sitting([]string{s.hashOf(memberID)}, []string{s.hashOf(ninaID)}) })
	s.world.tg.take("getChatMember")
	const command = "5b1d7c4e-1111-4222-8333-000000000002"

	r := b.webEnter(`{"place":"`+s.place.ID+`","name":"Чужое имя","commandId":"`+command+`","leave":"`+otherRoom+
		`"}`, "desktop")
	if r.status != http.StatusOK || r.raw != admission(roomID, "Планёрка") {
		t.Fatalf("вход в место: %d %s", r.status, r.raw)
	}
	calls := s.core.take()
	if got := asksOf(calls); !slices.Equal(got, []string{"enter " + roomID, "presence"}) {
		t.Fatalf("запросы к ядру: %v — ждали вход и снимок", got)
	}
	s.wantEnter(calls[0], roomID, true, "Нина Ильина", "desktop")
	if calls[0].Body["commandId"] != command || calls[0].Body["leave"] != otherRoom {
		t.Fatalf("вход в место: тело %s", calls[0].Raw)
	}
	if asked := s.asked(); !slices.Equal(asked, []int64{chatID}) {
		t.Fatalf("спросы членства: %v", asked)
	}
	if got := s.friendsOf(ninaID); !slices.Equal(got, []int64{memberID}) {
		t.Fatalf("друзья Нины: %v, ждали Бориса", got)
	}
	if got := s.friendsOf(memberID); !slices.Equal(got, []int64{ninaID}) {
		t.Fatalf("друзья Бориса: %v, ждали Нину", got)
	}
	// Без имени в теле (веб у встречи беседы имени не шлёт) — то же имя из Telegram.
	if r := b.webEnter(`{"place":"`+s.place.ID+`"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("вход в место без имени: %d %s", r.status, r.raw)
	}
	s.wantEnter(s.enters()[0], roomID, true, "Нина Ильина", "web")

	// Имя из Telegram ядро не приняло — запасное, как в Mini App: @username.
	tries := 0
	k.set(func(k *kernel) {
		k.refuse["enter"] = func() (int, string) {
			if tries++; tries == 1 {
				return refused(http.StatusBadRequest, "NAME_RESERVED")()
			}
			return http.StatusOK, admission(roomID, "Планёрка")
		}
	})
	if r := b.webEnter(`{"place":"`+s.place.ID+`"}`, "web"); r.status != http.StatusOK {
		t.Fatalf("вход с запасным именем: %d %s", r.status, r.raw)
	}
	if calls := s.enters(); len(calls) != 2 || calls[1].Body["name"] != "@nina_i" || calls[1].Body["admit"] != true {
		t.Fatalf("запасное имя: %+v", calls)
	}
	k.set(func(k *kernel) { delete(k.refuse, "enter") })

	// Не участник — отказ без входа в ядро; место без встречи — «встречи пока нет»; чужое место — «такой беседы нет».
	s.world.tg.set(ninaID, "left")
	s.later(6 * time.Minute)
	wantCoded(t, "не участник", b.webEnter(`{"place":"`+s.place.ID+`"}`, "web"), http.StatusForbidden, "TG_NOT_MEMBER")
	s.world.tg.set(ninaID, "member")
	empty := s.chat(-1009990001, "Пустая беседа")
	wantCoded(t, "место без встречи", b.webEnter(`{"place":"`+empty.ID+`"}`, "web"), http.StatusNotFound,
		"TG_NO_MEETING")
	wantCoded(t, "выдуманное место", b.webEnter(`{"place":"p`+strings.Repeat("A", 22)+`"}`, "web"),
		http.StatusNotFound, "TG_PLACE_UNKNOWN")
	if calls := s.enters(); len(calls) != 0 {
		t.Fatalf("отказы места: входы в ядро %v", asksOf(calls))
	}
}

func TestEnterBothTargets(t *testing.T) {
	// Цель входа — ровно одна: встреча полки или место беседы. Обе, ни одной, не по образцу — `400 INVALID_REQUEST`
	// без запросов к ядру и Telegram. Прочие поля — тоже по образцу.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	s.world.tg.take("getChatMember")
	for name, body := range map[string]string{
		"обе цели":               `{"room":"` + room(1) + `","place":"` + s.place.ID + `"}`,
		"ни одной":               `{"name":"Нина"}`,
		"пустое тело":            ``,
		"встреча — не UUID":      `{"room":"nope"}`,
		"встреча пуста":          `{"room":""}`,
		"встреча — не строка":    `{"room":7}`,
		"место не по образцу":    `{"place":"` + room(1) + `"}`,
		"место пусто":            `{"place":""}`,
		"пустая встреча и место": `{"room":"","place":"` + s.place.ID + `"}`,
		"commandId — не UUID":    `{"room":"` + room(1) + `","commandId":"7"}`,
		"leave — не UUID":        `{"room":"` + room(1) + `","leave":"там"}`,
		"имя — не строка":        `{"room":"` + room(1) + `","name":7}`,
		"не JSON":                `[`,
		"лишнее после тела":      `{"room":"` + room(1) + `"}x`,
	} {
		wantCoded(t, name, b.webEnter(body, "web"), http.StatusBadRequest, "INVALID_REQUEST")
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("мусор ушёл в ядро: %v", asksOf(calls))
	}
	if asked := s.world.tg.take("getChatMember"); len(asked) != 0 {
		t.Fatalf("мусор спросил Telegram: %v", asked)
	}
}

func TestEnterLimitAndAddress(t *testing.T) {
	// Входы с сайта делят предел с Mini App — 20 на человека за 10 минут, до тела. Без адреса человека от шлюза в ядро
	// идти не с чем — `503 TG_OFF`.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	for i := range entriesPerPerson {
		if r := b.webEnter(`{"room":"`+room(1)+`","name":"Нина"}`, "web"); r.status != http.StatusOK {
			t.Fatalf("вход %d: %d %s", i+1, r.status, r.raw)
		}
	}
	s.core.take()
	r := b.webEnter(`[`, "web")
	wantCoded(t, "21-й вход", r, http.StatusTooManyRequests, "TG_RATE_LIMIT")
	if r.header.Get("Retry-After") == "" {
		t.Fatal("21-й вход: нет Retry-After")
	}
	// Тот же предел — у входа Mini App этого человека.
	if ok, _, _ := s.api.entries.peek(personKey(ninaID), s.clock()); ok {
		t.Fatal("вход с сайта не тратит общий предел входов")
	}
	s.restart()
	b.ip = ""
	wantCoded(t, "без адреса", b.webEnter(`{"room":"`+room(1)+`","name":"Нина"}`, "web"),
		http.StatusServiceUnavailable, "TG_OFF")
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("без адреса: запросы к ядру %v", asksOf(calls))
	}
}

func TestWebEraseClearsCookie(t *testing.T) {
	// «Удалить мои данные» с сайта: как в Mini App — ядро забывает личность, учёт стирает человека (с ним — сессии и
	// полку), ядро забывает личность ещё раз (волна правок А), — и ещё стирает cookie этого браузера. Вход на другом
	// устройстве гаснет тоже.
	s, _, b := signedIn(t)
	other := s.browser()
	other.enter(nina)
	s.shelve(ninaID, meeting(1))
	identity := s.identity(ninaID)
	s.core.take()

	r := b.own(http.MethodDelete, "web/me", "")
	if r.status != http.StatusNoContent || r.raw != "" {
		t.Fatalf("удаление: %d %s", r.status, r.raw)
	}
	wantDropped(t, "удаление", r)
	if b.sessionValue() != "" {
		t.Fatal("cookie сессии осталась в браузере")
	}
	calls := s.core.take()
	if len(calls) != 2 {
		t.Fatalf("запросы к ядру: %+v — ждали «забыть личность» до стирания и после", calls)
	}
	for _, c := range calls {
		if c.Path != forgetPath || canonical(c.Raw) != `{"identity":"`+identity+`"}` {
			t.Fatalf("запросы к ядру: %+v — ждали «забыть личность»", calls)
		}
	}
	if n := s.sessions(ninaID); n != 0 {
		t.Fatalf("сессий сайта после удаления %d", n)
	}
	if n := s.rows("SELECT count(*) FROM telegram.shelf WHERE user_id = $1", ninaID); n != 0 {
		t.Fatalf("строк полки после удаления %d", n)
	}
	if n := s.rows("SELECT count(*) FROM telegram.people WHERE user_id = $1", ninaID); n != 0 {
		t.Fatalf("человек после удаления остался: %d", n)
	}
	gone := other.me()
	wantCoded(t, "другое устройство после удаления", gone, http.StatusUnauthorized, "TG_WEB_SESSION")
	wantDropped(t, "другое устройство после удаления", gone)

	// Ядро не забыло — `503 TG_OFF`, в учёте не тронуто ничего, cookie цела: человек всё ещё вошёл.
	s2, k2, b2 := signedIn(t)
	k2.set(func(k *kernel) {
		k.other = func(c coreCall) (int, string) {
			if c.Path == forgetPath {
				return down()
			}
			return 0, ""
		}
	})
	r = b2.own(http.MethodDelete, "web/me", "")
	wantCoded(t, "ядро не забыло", r, http.StatusServiceUnavailable, "TG_OFF")
	if r.cookie(sessionCookieName) != nil || s2.sessions(ninaID) != 1 || b2.me().status != http.StatusOK {
		t.Fatal("несостоявшееся удаление тронуло вход")
	}

	// Пока ядро отвечало, человек удалил данные с другого устройства: стирать по этой сессии нечего — отказ сайта
	// (а не Mini App) со стёртой cookie: веб тихо становится «не вошёл».
	s3, k3, b3 := signedIn(t)
	k3.set(func(k *kernel) {
		k.other = func(c coreCall) (int, string) {
			if c.Path == forgetPath {
				if err := s3.st.Erase(context.Background(), ninaID, s3.api.revocationKey(ninaID), s3.clock); err != nil {
					t.Errorf("Erase: %v", err)
				}
			}
			return 0, ""
		}
	})
	r = b3.own(http.MethodDelete, "web/me", "")
	wantCoded(t, "удаление, обогнанное другим устройством", r, http.StatusUnauthorized, "TG_WEB_SESSION")
	wantDropped(t, "удаление, обогнанное другим устройством", r)
}

func TestWebMeEdit(t *testing.T) {
	// Профиль с сайта правится только «Невидимкой»: свой аватар с сайта — вне шага 6 (он меняется в Mini App) — тело с
	// полем `avatar` отвергается без записи. Ответ — профиль, как у `GET web/me`.
	s, _, b := signedIn(t)
	r := b.own(http.MethodPatch, "web/me", `{"invisible":true}`)
	if r.status != http.StatusOK || r.body["invisible"] != true || r.body["name"] != "Нина Ильина" ||
		r.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("«Невидимка»: %d %s", r.status, r.raw)
	}
	if me := b.me(); me.body["invisible"] != true {
		t.Fatalf("профиль после правки: %s", me.raw)
	}
	for name, body := range map[string]string{"своя картинка": `{"avatar":"data:image/png;base64,AAAA"}`,
		"возврат фото": `{"avatar":null}`, "картинка и «Невидимка»": `{"invisible":false,"avatar":null}`,
		"не JSON": `[`, "«Невидимка» — не да/нет": `{"invisible":"да"}`} {
		wantCoded(t, name, b.own(http.MethodPatch, "web/me", body), http.StatusBadRequest, "INVALID_REQUEST")
	}
	if me := b.me(); me.body["invisible"] != true || me.body["avatarOwn"] != false {
		t.Fatalf("отвергнутая правка записана: %s", me.raw)
	}
	if n := s.rows("SELECT count(*) FROM telegram.media WHERE ref = $1", fmt.Sprint(ninaID)); n != 0 {
		t.Fatalf("картинка с сайта легла в учёт: %d", n)
	}
	if r := b.own(http.MethodPatch, "web/me", `{"invisible":false}`); r.status != http.StatusOK ||
		r.body["invisible"] != false {
		t.Fatalf("снять «Невидимку»: %d %s", r.status, r.raw)
	}
	// Mini App правит аватар по-прежнему — его ручка не тронута (её тесты — me_test.go).
}

func TestAccountRoutesNeedOrigin(t *testing.T) {
	// Решение 9: каждый изменяющий маршрут аккаунта — только со страницы Cord. Без своего источника, с чужим, без
	// пометки `X-Cord-Web` — `403 TG_WEB_ORIGIN`, и ничего не сделано: ни запроса к ядру, ни записи в учёт. Cookie
	// `SameSite=Lax` одна не спасает — соседнее имя `*.cord.online` для браузера тот же сайт.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	k.know(meeting(2))
	k.set(func(k *kernel) { k.favorites = []string{room(2)} })
	s.bind(s.place.ID)
	s.world.tg.set(ninaID, "member")
	routes := []struct{ method, route, body string }{
		{http.MethodPatch, "web/me", `{"invisible":true}`},
		{http.MethodDelete, "web/me", ``},
		{http.MethodPut, "web/shelf/" + room(2), `{"credential":"` + pass + `"}`},
		{http.MethodPatch, "web/shelf/" + room(1), `{"pinned":true}`},
		{http.MethodDelete, "web/shelf/" + room(1), ``},
		{http.MethodPost, "web/shelf/import", `{"profile":"` + deviceProfile + `"}`},
		{http.MethodPost, "web/enter", `{"room":"` + room(1) + `","name":"Нина"}`},
		{http.MethodPost, "web/enter", `{"place":"` + s.place.ID + `"}`},
	}
	foreign := map[string][]string{
		"без источника и пометки": {"Content-Type: application/json"},
		"без источника":           {"X-Cord-Web: 1"},
		"без пометки":             {"Origin: " + siteOrigin},
		"соседнее имя":            {"Origin: https://admin.cord.online", "X-Cord-Web: 1"},
		"узел":                    {"Origin: https://msk.cord.online", "X-Cord-Web: 1"},
		"чужой сайт":              {"Origin: https://evil.example", "X-Cord-Web: 1"},
		"источник null":           {"Origin: null", "X-Cord-Web: 1"},
		"http":                    {"Origin: http://cord.online", "X-Cord-Web: 1"},
		"два источника":           {"Origin: " + siteOrigin, "Origin: https://evil.example", "X-Cord-Web: 1"},
	}
	for _, route := range routes {
		for name, headers := range foreign {
			r := b.send(route.method, Prefix+route.route, route.body, headers...)
			wantCoded(t, route.method+" "+route.route+" "+name, r, http.StatusForbidden, "TG_WEB_ORIGIN")
			s.restart()
		}
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("запросы без своего источника дошли до ядра: %v", asksOf(calls))
	}
	if asked := s.world.tg.take("getChatMember"); len(asked) != 0 {
		t.Fatalf("запросы без своего источника спросили Telegram: %v", asked)
	}
	row, found := s.shelfRow(ninaID, room(1))
	if got := s.shelfOf(ninaID); !found || row.Pinned || len(got) != 1 || s.sessions(ninaID) != 1 {
		t.Fatalf("запросы без своего источника что-то записали: полка %v, строка %+v", got, row)
	}
	if me := b.me(); me.status != http.StatusOK || me.body["invisible"] != false {
		t.Fatalf("запросы без своего источника тронули профиль: %d %s", me.status, me.raw)
	}
	// Чтение (`GET web/home`) источника не требует: это переход и опрос страницы.
	if r := b.get(Prefix + "web/home"); r.status != http.StatusOK {
		t.Fatalf("главная без источника: %d %s", r.status, r.raw)
	}
	s.core.take()
	// А без cookie сессии каждый маршрут аккаунта — `401 TG_WEB_SESSION`, со стёртой cookie.
	stranger := s.browser()
	for _, route := range append(routes, struct{ method, route, body string }{http.MethodGet, "web/home", ""}) {
		s.restart()
		r := stranger.own(route.method, route.route, route.body)
		wantCoded(t, route.method+" "+route.route+" без сессии", r, http.StatusUnauthorized, "TG_WEB_SESSION")
		wantDropped(t, route.method+" "+route.route+" без сессии", r)
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("запросы без сессии дошли до ядра: %v", asksOf(calls))
	}
}

func TestAccountRoutesFollowTheSwitch(t *testing.T) {
	// Сверка, Ruling 16: выключатель входа — серверный. Ступень `off` закрывает и маршруты аккаунта (`503 TG_OFF`,
	// сессии целы), `testers` — не проверяющему; ни запроса к ядру, ни записи.
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	routes := []struct{ method, route, body string }{
		{http.MethodGet, "web/home", ``},
		{http.MethodPatch, "web/me", `{"invisible":true}`},
		{http.MethodPut, "web/shelf/" + room(2), `{"credential":"` + pass + `"}`},
		{http.MethodPatch, "web/shelf/" + room(1), `{"pinned":true}`},
		{http.MethodDelete, "web/shelf/" + room(1), ``},
		{http.MethodPost, "web/shelf/import", `{"profile":"` + deviceProfile + `"}`},
		{http.MethodPost, "web/enter", `{"room":"` + room(1) + `","name":"Нина"}`},
		{http.MethodDelete, "web/me", ``},
	}
	for _, stage := range []string{config.WebLoginOff, config.WebLoginTesters} {
		s.stage(stage)
		for _, route := range routes {
			r := b.own(route.method, route.route, route.body)
			wantCoded(t, stage+": "+route.method+" "+route.route, r, http.StatusServiceUnavailable, "TG_OFF")
			if r.cookie(sessionCookieName) != nil {
				t.Fatalf("%s: %s %s стёр cookie", stage, route.method, route.route)
			}
		}
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("выключенный вход: запросы к ядру %v", asksOf(calls))
	}
	if row, found := s.shelfRow(ninaID, room(1)); !found || row.Pinned || s.sessions(ninaID) != 1 {
		t.Fatalf("выключенный вход что-то записал: %+v", row)
	}
	// Проверяющему на ступени `testers` — как всем на `on`.
	s.tester(ninaID)
	s.restart()
	if home, r := b.home(); !slices.Equal(home.shelfIDs(), []string{room(1)}) {
		t.Fatalf("проверяющий: %s", r.raw)
	}
}

func TestAccountLimits(t *testing.T) {
	// Пределы аккаунта: правки полки (звезда, «Убрать», закрепление, название) — 60 на человека за 10 минут; переносы
	// полки устройства — 5 на человека в час; главная и профиль делят предел опросов хаба (240 за 10 минут), входы —
	// предел входов Mini App. Корзины правок и переносов — свои.
	if shelfEditsPerPerson != 60 || shelfImportsPerPerson != 5 {
		t.Fatal("пределы полки разошлись с планом шага 6")
	}
	s, k, b := signedIn(t)
	s.shelve(ninaID, meeting(1))
	k.link(meeting(1))
	a := s.api
	for _, c := range []struct {
		name   string
		l      *limiter
		count  int
		window time.Duration
	}{{"правки полки", a.shelfEdits, 60, 10 * time.Minute}, {"переносы полки", a.shelfImports, 5, time.Hour}} {
		for i := range c.count {
			if ok, _, _ := c.l.take("k", now); !ok {
				t.Fatalf("%s: запрос %d отвергнут", c.name, i+1)
			}
		}
		if ok, wait, _ := c.l.take("k", now); ok || wait != c.window/time.Duration(c.count) {
			t.Fatalf("%s: запрос %d: ok %v, ждать %s", c.name, c.count+1, ok, wait)
		}
	}
	seen := map[*limiter]string{}
	for name, l := range map[string]*limiter{"правки полки": a.shelfEdits, "переносы": a.shelfImports,
		"опросы": a.hubs, "входы": a.entries, "правки профиля": a.meEdits, "отказы без опознания": a.strangers} {
		if other, taken := seen[l]; taken {
			t.Fatalf("пределы «%s» и «%s» делят одну корзину", name, other)
		}
		seen[l] = name
	}

	// Три двери полки делят 60 правок: 61-я — 429 до тела и до ядра.
	s.restart()
	for i := range shelfEditsPerPerson {
		var r reply
		switch i % 3 {
		case 0:
			r = b.own(http.MethodPatch, "web/shelf/"+room(1), `{"pinned":true}`)
		case 1:
			r = b.own(http.MethodDelete, "web/shelf/"+room(7), ``)
		default:
			r = b.own(http.MethodPut, "web/shelf/"+room(8), `{}`)
		}
		if r.status == http.StatusTooManyRequests {
			t.Fatalf("правка %d: 429", i+1)
		}
	}
	s.core.take()
	for _, route := range []struct{ method, route string }{{http.MethodPatch, "web/shelf/" + room(1)},
		{http.MethodDelete, "web/shelf/" + room(1)}, {http.MethodPut, "web/shelf/" + room(8)}} {
		r := b.own(route.method, route.route, `[`)
		wantCoded(t, "61-я правка "+route.method, r, http.StatusTooManyRequests, "TG_RATE_LIMIT")
		if r.header.Get("Retry-After") == "" {
			t.Fatalf("61-я правка %s: нет Retry-After", route.method)
		}
	}
	if calls := s.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом: запросы к ядру %v", asksOf(calls))
	}
	if _, found := s.shelfRow(ninaID, room(1)); !found {
		t.Fatal("«Убрать» за пределом стёрло строку")
	}
	// Перенос — в своей корзине: правки его не заперли. Чужой человек — со своими пределами.
	if r := b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`); r.status != http.StatusOK {
		t.Fatalf("перенос при исчерпанных правках: %d %s", r.status, r.raw)
	}

	// Главная и профиль — в пределе опросов хаба.
	s.restart()
	for i := range hubsPerPerson / 2 {
		if r := b.get(Prefix + "web/home"); r.status != http.StatusOK {
			t.Fatalf("главная %d: %d %s", i+1, r.status, r.raw)
		}
		if r := b.me(); r.status != http.StatusOK {
			t.Fatalf("профиль %d: %d %s", i+1, r.status, r.raw)
		}
	}
	wantCoded(t, "241-й опрос", b.get(Prefix+"web/home"), http.StatusTooManyRequests, "TG_RATE_LIMIT")
	wantCoded(t, "241-й опрос — профиль", b.me(), http.StatusTooManyRequests, "TG_RATE_LIMIT")
}

func TestAccountJournalSaysSiteAndNothingSecret(t *testing.T) {
	// Журнал маршрутов аккаунта: строки — от имени «Сайт» (а не «Mini App»), и в них нет ни номеров людей и встреч, ни
	// личности и её хэша, ни пропуска встречи, ни секрета профиля, ни имён, названий и значения cookie.
	s, k, b := signedIn(t)
	s.withPresence()
	s.member()
	s.bind(s.place.ID)
	s.person(memberID, "Борис", "")
	first := meeting(1)
	first.Title = "Тайная планёрка"
	k.know(first)
	k.know(meeting(2))
	k.set(func(k *kernel) {
		k.favorites = []string{room(2)}
		k.other = sitting([]string{s.hashOf(memberID)}, nil)
	})
	session, identity, hash := b.sessionValue(), s.identity(ninaID), s.hashOf(ninaID)
	mark := len(s.log.String())

	b.home()
	b.own(http.MethodPut, "web/shelf/"+room(1), `{"credential":"`+pass+`"}`)
	b.own(http.MethodPatch, "web/shelf/"+room(1), `{"alias":"Секретное название"}`)
	b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`)
	b.webEnter(`{"room":"`+room(1)+`","name":"Нина Тайная"}`, "web")
	b.webEnter(`{"place":"`+s.place.ID+`"}`, "web")
	b.webEnter(`{"room":"`+room(9)+`"}`, "web")
	b.own(http.MethodPatch, "web/me", `{"invisible":true}`)
	// Отказы и сбои ядра — тоже строки журнала.
	k.set(func(k *kernel) {
		k.refuse["link"] = refused(http.StatusForbidden, "LINKED_ELSEWHERE")
		k.refuse["unlink"] = down
		k.refuse["shelf"] = down
		k.refuse["enter"] = refused(http.StatusNotFound, "ROOM_NOT_FOUND")
		k.refuse["import"] = down
	})
	s.later(homeRemember)
	b.home()
	b.own(http.MethodPut, "web/shelf/"+room(3), `{"credential":"`+pass+`"}`)
	b.own(http.MethodPost, "web/shelf/import", `{"profile":"`+deviceProfile+`"}`)
	b.webEnter(`{"room":"`+room(1)+`","name":"Нина Тайная"}`, "web")
	b.own(http.MethodDelete, "web/shelf/"+room(2), ``)
	b.own(http.MethodDelete, "web/me", ``)

	journal := s.log.String()[mark:]
	lines := strings.Split(strings.TrimSpace(journal), "\n")
	actions := map[string]bool{}
	for _, line := range lines {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("строка журнала %q: %v", line, err)
		}
		action, _ := entry["action"].(string)
		message, _ := entry["msg"].(string)
		if strings.HasPrefix(action, "web-") {
			actions[action] = true
			if !strings.HasPrefix(message, "Сайт") {
				t.Errorf("строка действия %s — не от имени сайта: %s", action, line)
			}
		}
		if strings.Contains(message, "Mini App") {
			t.Errorf("строка от имени Mini App при работе сайта: %s", line)
		}
	}
	for _, action := range []string{"web-shelf-put", "web-shelf-edit", "web-shelf-drop", "web-import", "web-enter",
		"web-me-edit", "web-erase", "web-home"} {
		if !actions[action] {
			t.Errorf("в журнале нет строки действия %s", action)
		}
	}
	for what, leak := range map[string]string{"номер человека": fmt.Sprint(ninaID), "номер встречи 1": room(1),
		"номер встречи 2": room(2), "номер встречи 3": room(3), "номер встречи 9": room(9),
		"номер встречи беседы": roomID, "личность": identity, "хэш личности": hash,
		"хэш личности сидящего": s.hashOf(memberID),
		"пропуск встречи":       pass, "секрет профиля": deviceProfile, "имя": "Нина", "название встречи": "Тайная планёрка",
		"своё название": "Секретное название", "cookie сессии": session, "название беседы": chatTitle,
		"фраза ядра": "Фраза ядра", "адрес человека": personIP} {
		if strings.Contains(journal, leak) {
			t.Errorf("в журнале %s", what)
		}
	}
}

func TestAppRoutesStayAsTheyWere(t *testing.T) {
	// Ruling 12 сверки: обработчики Mini App получили доказательство вместо зашитого отказа — их ответы прежние. Сессия
	// Mini App человека без личности — `TG_SESSION` (а не отказ сайта), и cookie сайта этот отказ не трогает; ответ
	// хаба Mini App встречу места не называет.
	s, _, b := signedIn(t)
	s.member()
	s.bind(s.place.ID)
	ghost := sessionAt(strangerID, "", s.clock())
	for route, method := range map[string]string{"app/hub": http.MethodGet, "app/me": http.MethodGet} {
		r := b.send(method, Prefix+route, "", "Authorization: "+ghost)
		wantCoded(t, route+" без личности", r, http.StatusUnauthorized, "TG_SESSION")
		if r.cookie(sessionCookieName) != nil {
			t.Fatalf("%s: отказ Mini App стёр cookie сайта", route)
		}
	}
	hub := b.send(http.MethodGet, Prefix+"app/hub", "", "Authorization: "+sessionAt(ninaID, "", s.clock()))
	if hub.status != http.StatusOK || strings.Contains(hub.raw, "roomId") || strings.Contains(hub.raw, roomID) {
		t.Fatalf("хаб Mini App: %d %s — встречу места он не называет", hub.status, hub.raw)
	}
	// А главная сайта человека, стёртого мимо обёртки (личности нет), — отказ сайта со стёртой cookie.
	dbExec(t, s.address, "UPDATE telegram.people SET identity = NULL WHERE user_id = $1", ninaID)
	r := b.get(Prefix + "web/home")
	wantCoded(t, "главная без личности", r, http.StatusUnauthorized, "TG_WEB_SESSION")
	wantDropped(t, "главная без личности", r)
}
