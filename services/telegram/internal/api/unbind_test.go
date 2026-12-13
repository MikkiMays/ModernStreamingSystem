package api

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Отвязка, «Сменить встречу», «Это я» и лист «Встреча беседы» (шаг 4б, задача 4).

// boundByCode — встреча room привязана к месту placeID кодом: ядро звало её prior, Анна (админ) предъявила код в
// Mini App. Вызовы ядра и Telegram до этого — забыты.
func (w *world) boundByCode(rooms *fakeRooms, placeID, room, prior string) string {
	w.t.Helper()
	rooms.set(room, cordRoom{title: prior})
	code := w.issue(room)
	token, _ := w.open(annaUser, placeID)
	if a := w.redeem(token, code.Code, ""); a.status != http.StatusOK {
		w.t.Fatalf("привязка кодом: %d %s", a.status, a.raw)
	}
	w.core.take()
	w.tg.take()
	return token
}

// unbindPlace — «Отвязать» в Mini App сессией token; query — строка запроса (пусто — без неё).
func (w *world) unbindPlace(token, query string) answer {
	w.t.Helper()
	route := "app/places/current/meeting"
	if query != "" {
		route += "?" + query
	}
	return w.call(http.MethodDelete, route, token, "")
}

// coreRequests — запросы к ядру calls о встрече room: «метод дверь тело» (тело — канонически).
func coreRequests(calls []coreCall, room string) []string {
	var out []string
	for _, c := range calls {
		if door, ok := strings.CutPrefix(c.Path, "/internal/telegram/rooms/"+room+"/"); ok {
			out = append(out, c.Method+" "+door+" "+canonical(c.Raw))
		}
	}
	return out
}

// revokedAs — причина снятия последней привязки места placeID (пусто — действующая).
func (w *world) revokedAs(placeID string) string {
	w.t.Helper()
	var reason *string
	scanOne(w.t, w.address, "SELECT revoke_reason FROM telegram.bindings WHERE place_id = $1 ORDER BY id DESC LIMIT 1",
		placeID, &reason)
	if reason == nil {
		return ""
	}
	return *reason
}

// Ожидаемые запросы к ядру отвязанной встречи: флаги «нет» и прежнее название.
const unflagged = `PUT flags {"pinned":false,"placeLocked":false}`

func priorTitle(title string) string { return `PUT title {"title":"` + title + `"}` }

func TestUnbindByAdmin(t *testing.T) {
	// Админ беседы отвязывает встречу в Mini App: 204, привязка снята (`admin`), ядру — «нет» и прежнее название, дверь
	// — снова без встречи, снимок сидящих о встрече забыт. Права — свежие (мимо кэша членства). Дальше у места встречи
	// нет: сессия — без неё, вход — TG_NO_MEETING.
	w := newWorld(t)
	w.withPresence()
	rooms := w.cordRooms(map[string]*cordRoom{})
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == presencePath {
			return sitting(nil, nil)(c)
		}
		return rooms.answer(c)
	})
	anna := w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	presence := w.api.backend.Load().Presence
	for range 2 {
		if _, err := presence.Rooms(t.Context(), []string{otherRoom}); err != nil {
			t.Fatal(err)
		}
	}
	if asks := presenceAsks(w.core.take()); len(asks) != 1 {
		t.Fatalf("снимок до отвязки: %q", asks)
	}

	a := w.unbindPlace(anna, "")
	if a.status != http.StatusNoContent {
		t.Fatalf("отвязка: %d %s", a.status, a.raw)
	}
	if _, found := w.boundTo(w.place.ID); found || w.revokedAs(w.place.ID) != store.RevokedAdmin {
		t.Fatalf("привязка: найдена %v, причина %q", found, w.revokedAs(w.place.ID))
	}
	if got := coreRequests(w.core.take(), otherRoom); !slices.Equal(got, []string{unflagged,
		priorTitle("Планёрка")}) {
		t.Fatalf("ядру %q", got)
	}
	if room := rooms.room(otherRoom); room.title != "Планёрка" || room.placeLocked {
		t.Fatalf("встреча в ядре: %+v", room)
	}
	calls := w.tg.take("getChatMember", "editMessageText")
	if len(calls) != 2 || !strings.HasPrefix(calls[0], "getChatMember ") ||
		"editMessageText "+canonical(strings.TrimPrefix(calls[1], "editMessageText ")) !=
			editDoorCall(w.place.ID, doorWithout) {
		t.Fatalf("Telegram: %q", calls)
	}
	if _, err := presence.Rooms(t.Context(), []string{otherRoom}); err != nil {
		t.Fatal(err)
	}
	if asks := presenceAsks(w.core.take()); len(asks) != 1 {
		t.Fatalf("снимок после отвязки не спрошен заново: %q", asks)
	}
	if _, a := w.open(annaUser, w.place.ID); a.body["meeting"] != nil {
		t.Fatalf("сессия после отвязки: %s", a.raw)
	}
	if a := w.request("app/enter", anna, "{}", true); a.status != http.StatusNotFound || a.code() != "TG_NO_MEETING" {
		t.Fatalf("вход после отвязки: %d %s", a.status, a.raw)
	}
	if !strings.Contains(w.log.String(), `"action":"unbind"`) {
		t.Fatalf("в журнале нет отвязки: %s", w.log.String())
	}
}

func TestUnbindNotAdmin(t *testing.T) {
	// Отвязывает только админ — по свежему ответу Telegram: участнику и бывшему админу (в кэше — админ) — TG_NOT_ADMIN,
	// привязка на месте. Попыток — 20 на человека за 10 минут, до Telegram.
	w := newWorld(t)
	w.bind(w.place.ID)
	boris, _ := w.open(borisUser, w.place.ID)
	if a := w.unbindPlace(boris, ""); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник: %d %s", a.status, a.raw)
	}
	anna, _ := w.open(annaUser, w.place.ID)
	w.tg.set(adminID, "member")
	w.tg.take()
	if a := w.unbindPlace(anna, ""); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("бывший админ: %d %s", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 1 {
		t.Fatalf("членство не спрошено мимо кэша: %q", calls)
	}
	if _, found := w.boundTo(w.place.ID); !found {
		t.Fatal("привязка снята отказом")
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("отказ ходил в ядро: %+v", calls)
	}
	for i := range unbindTriesPerPerson - 1 {
		if a := w.unbindPlace(boris, ""); a.status != http.StatusForbidden {
			t.Fatalf("попытка Бориса %d: %d %s", i+2, a.status, a.raw)
		}
	}
	w.tg.take()
	if a := w.unbindPlace(boris, ""); a.status != http.StatusTooManyRequests || a.header.Get("Retry-After") == "" {
		t.Fatalf("21-я попытка: %d %s", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за пределом попыток спрошен Telegram: %q", calls)
	}
}

func TestUnbindReplaced(t *testing.T) {
	// «Сменить встречу»: та же отвязка с причиной `replaced`, и место сразу свободно — админ создаёт новую встречу.
	// Другое значение replace — 400 без отвязки.
	w := newWorld(t)
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	if a := w.unbindPlace(anna, "replace=yes"); a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
		t.Fatalf("replace=yes: %d %s", a.status, a.raw)
	}
	if _, found := w.boundTo(w.place.ID); !found {
		t.Fatal("привязка снята негодным запросом")
	}
	if a := w.unbindPlace(anna, "replace=1"); a.status != http.StatusNoContent {
		t.Fatalf("смена встречи: %d %s", a.status, a.raw)
	}
	if got := w.revokedAs(w.place.ID); got != store.RevokedReplaced {
		t.Fatalf("причина %q", got)
	}
	// Встреча, созданная местом, остаётся с названием беседы: ядру — только флаги.
	if got := coreRequests(w.core.take(), roomID); !slices.Equal(got, []string{unflagged}) {
		t.Fatalf("ядру %q", got)
	}
	if a := w.request("app/places/current/meeting", anna, "{}", true); a.status != http.StatusOK {
		t.Fatalf("новая встреча: %d %s", a.status, a.raw)
	}
	if b, found := w.boundTo(w.place.ID); !found || b.RoomID != newRoomID {
		t.Fatalf("новая привязка %+v", b)
	}
}

func TestUnbindTwiceIsNoMeeting(t *testing.T) {
	// Повторная отвязка ничего не ломает: встречи у места нет — 404 TG_NO_MEETING, ни ядра, ни двери.
	w := newWorld(t)
	w.bind(w.place.ID)
	anna, _ := w.open(annaUser, w.place.ID)
	if a := w.unbindPlace(anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("отвязка: %d %s", a.status, a.raw)
	}
	w.core.take()
	w.tg.take()
	for range 2 {
		if a := w.unbindPlace(anna, ""); a.status != http.StatusNotFound || a.code() != "TG_NO_MEETING" {
			t.Fatalf("повтор: %d %s", a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("повтор ходил в ядро: %+v", calls)
	}
	if edits := w.edits(); len(edits) != 0 {
		t.Fatalf("повтор правил дверь: %q", edits)
	}
	if n := w.rows("SELECT count(*) FROM telegram.bindings WHERE place_id = $1", w.place.ID); n != 1 {
		t.Fatalf("привязок места %d", n)
	}
}

func TestUnbindWhileCoreDown(t *testing.T) {
	// Review Focus 2: ядро не отвечает — отвязка всё равно удалась (204, привязка снята, дверь без встречи), а флаги
	// догоняет сверка, когда ядро ответит.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	anna := w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	w.core.respond(func(coreCall) (int, string) { return http.StatusBadGateway, "<html>502</html>" })
	if a := w.unbindPlace(anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("отвязка при недоступном ядре: %d %s", a.status, a.raw)
	}
	if _, found := w.boundTo(w.place.ID); found {
		t.Fatal("привязка не снята")
	}
	if got := w.edits(); !slices.Equal(got, []string{editDoorCall(w.place.ID, doorWithout)}) {
		t.Fatalf("дверь: %q", got)
	}
	if room := rooms.room(otherRoom); !room.placeLocked {
		t.Fatal("ядро недоступно, а флаги сняты")
	}
	w.core.take()
	w.core.respond(rooms.answer)
	if err := w.doors.SettleAll(t.Context()); err != nil {
		t.Fatalf("сверка: %v", err)
	}
	if got := coreRequests(w.core.take(), otherRoom); !slices.Equal(got, []string{unflagged}) {
		t.Fatalf("сверка — ядру %q", got)
	}
	if room := rooms.room(otherRoom); room.placeLocked {
		t.Fatal("сверка не сняла флаги")
	}
}

func TestUnbindByCreatorCredential(t *testing.T) {
	// Создатель встречи отвязывает её в Cord пропуском комнаты: 204, причина `owner`, ядру — «нет» и прежнее название,
	// дверь — без встречи. Чужой пропуск — отказ ядра как есть, привязка на месте.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	route := "rooms/" + otherRoom + "/places/" + w.place.ID
	if a := w.panel(http.MethodDelete, route, "someone.else", personIP); a.status != http.StatusForbidden ||
		a.code() != "FORBIDDEN" {
		t.Fatalf("чужой пропуск: %d %s", a.status, a.raw)
	}
	if _, found := w.boundTo(w.place.ID); !found {
		t.Fatal("чужой пропуск снял привязку")
	}
	w.core.take()
	a := w.panel(http.MethodDelete, route, roomPass, personIP)
	if a.status != http.StatusNoContent || a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("отвязка создателем: %d %s", a.status, a.raw)
	}
	if got := w.revokedAs(w.place.ID); got != store.RevokedOwner {
		t.Fatalf("причина %q", got)
	}
	got := coreRequests(w.core.take(), otherRoom)
	if len(got) != 3 || !strings.HasPrefix(got[0], "POST owner ") ||
		!slices.Equal(got[1:], []string{unflagged, priorTitle("Планёрка")}) {
		t.Fatalf("ядру %q", got)
	}
	if got := w.edits(); !slices.Equal(got, []string{editDoorCall(w.place.ID, doorWithout)}) {
		t.Fatalf("дверь: %q", got)
	}
	// Повтор — места у встречи больше нет.
	if a := w.panel(http.MethodDelete, route, roomPass, personIP); a.status != http.StatusNotFound ||
		a.code() != "TG_NO_MEETING" {
		t.Fatalf("повтор: %d %s", a.status, a.raw)
	}
}

func TestUnbindOtherRoomPlace(t *testing.T) {
	// Пропуск одной встречи не отвязывает чужое место: место привязано к другой встрече, не привязано вовсе или номер не
	// по образцу — 404 TG_NO_MEETING, привязки на месте.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{roomID: {title: chatTitle, placeLocked: true}})
	topic := w.topic(7, topicName, 0, "")
	w.boundByCode(rooms, topic.ID, otherRoom, "Планёрка")
	w.bind(w.place.ID)
	for _, route := range []string{
		"rooms/" + otherRoom + "/places/" + w.place.ID,
		"rooms/" + roomID + "/places/" + topic.ID,
		"rooms/" + otherRoom + "/places/not-a-place",
	} {
		if a := w.panel(http.MethodDelete, route, roomPass, personIP); a.status != http.StatusNotFound ||
			a.code() != "TG_NO_MEETING" {
			t.Fatalf("%s: %d %s", route, a.status, a.raw)
		}
	}
	rooms.set(newRoomID, cordRoom{title: "Без места"})
	if a := w.panel(http.MethodDelete, "rooms/"+newRoomID+"/places/"+topic.ID, roomPass, personIP); a.status !=
		http.StatusNotFound || a.code() != "TG_NO_MEETING" {
		t.Fatalf("встреча без места: %d %s", a.status, a.raw)
	}
	for _, place := range []string{w.place.ID, topic.ID} {
		if _, found := w.boundTo(place); !found {
			t.Fatalf("привязка места %s снята", place)
		}
	}
	for _, c := range w.core.take() {
		if !strings.HasSuffix(c.Path, "/owner") {
			t.Fatalf("отказ ходил в ядро: %s %s", c.Method, c.Path)
		}
	}
}

func TestHostLinksBinder(t *testing.T) {
	// «Это я»: создатель связывает с собой личность привязавшего — ядру `host` с пропуском и личностью Анны; обратное —
	// `unhost` с пропуском. Отказ ядра (встреча создана личностью — 409 HOST_UNAVAILABLE) — как есть. «Это я» и обратное
	// — 5 в час на встречу, до ядра; перебор пропусков с чужих адресов этот предел не тратит.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	for i := range 2 * hostsPerRoom {
		ip := "198.51.100." + strconv.Itoa(100+i)
		if a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/host", "guess-"+strconv.Itoa(i), ip); a.status !=
			http.StatusForbidden {
			t.Fatalf("чужой пропуск %d: %d %s", i, a.status, a.raw)
		}
	}
	w.core.take()
	a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/host", roomPass, personIP)
	if a.status != http.StatusNoContent || a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("«Это я»: %d %s", a.status, a.raw)
	}
	got := coreRequests(w.core.take(), otherRoom)
	want := `POST host {"credential":"` + roomPass + `","identity":"` + w.identity(adminID) + `"}`
	if len(got) != 2 || !strings.HasPrefix(got[0], "POST owner ") || got[1] != want {
		t.Fatalf("ядру %q", got)
	}
	if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/host", roomPass, personIP); a.status !=
		http.StatusNoContent {
		t.Fatalf("обратное: %d %s", a.status, a.raw)
	}
	got = coreRequests(w.core.take(), otherRoom)
	if len(got) != 2 || got[1] != `POST unhost {"credential":"`+roomPass+`"}` {
		t.Fatalf("ядру %q", got)
	}
	w.core.respond(func(c coreCall) (int, string) {
		if strings.HasSuffix(c.Path, "/unhost") {
			return http.StatusConflict, `{"status":409,"code":"HOST_UNAVAILABLE","detail":"Вход организатором…"}`
		}
		return rooms.answer(c)
	})
	if a := w.panel(http.MethodDelete, "rooms/"+otherRoom+"/host", roomPass, personIP); a.status !=
		http.StatusConflict || a.code() != "HOST_UNAVAILABLE" {
		t.Fatalf("встреча создана личностью: %d %s", a.status, a.raw)
	}
	for i := 3; i < hostsPerRoom; i++ {
		if a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/host", roomPass, personIP); a.status !=
			http.StatusNoContent {
			t.Fatalf("«Это я» %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.core.take()
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		a := w.panel(method, "rooms/"+otherRoom+"/host", roomPass, personIP)
		if a.status != http.StatusTooManyRequests || a.header.Get("Retry-After") == "" {
			t.Fatalf("%s сверх предела: %d %s", method, a.status, a.raw)
		}
	}
	for _, c := range w.core.take() {
		if strings.HasSuffix(c.Path, "host") {
			t.Fatalf("за пределом ушло в ядро: %s", c.Path)
		}
	}
}

func TestHostUnavailableForCreated(t *testing.T) {
	// «Это я» недоступно у встречи без места, у созданной местом и у созданной личностью: 409 HOST_UNAVAILABLE до
	// двери `host` ядра, предел встречи не тратится.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{roomID: {title: chatTitle, placeLocked: true},
		otherRoom: {title: "Без места"}})
	w.cast()
	w.bind(w.place.ID)
	topic := w.topic(7, topicName, 0, "")
	w.boundByCode(rooms, topic.ID, newRoomID, "Планёрка")
	rooms.set(newRoomID, cordRoom{title: topicName, placeLocked: true, placeFounded: true})
	for _, room := range []string{roomID, otherRoom, newRoomID} {
		for range hostsPerRoom + 1 {
			a := w.panel(http.MethodPost, "rooms/"+room+"/host", roomPass, personIP)
			if a.status != http.StatusConflict || a.code() != "HOST_UNAVAILABLE" {
				t.Fatalf("встреча %s: %d %s", room, a.status, a.raw)
			}
		}
	}
	for _, c := range w.core.take() {
		if strings.HasSuffix(c.Path, "/host") {
			t.Fatalf("недоступное «Это я» ушло в ядро: %s", c.Path)
		}
	}
}

func TestHostBinderErased(t *testing.T) {
	// Привязавший удалил данные — связывать с создателем некого: 409 HOST_UNAVAILABLE, личности ядру нет.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	if err := w.st.Erase(t.Context(), adminID, revocationKeyOf(adminID), time.Now); err != nil {
		t.Fatal(err)
	}
	a := w.panel(http.MethodPost, "rooms/"+otherRoom+"/host", roomPass, personIP)
	if a.status != http.StatusConflict || a.code() != "HOST_UNAVAILABLE" {
		t.Fatalf("привязавший стёрт: %d %s", a.status, a.raw)
	}
	for _, c := range w.core.take() {
		if strings.HasSuffix(c.Path, "/host") {
			t.Fatalf("ушло в ядро: %s", c.Path)
		}
	}
}

// placeMeetingReply — лист «Встреча беседы», как его читает Mini App.
type placeMeetingReply struct {
	RoomID  string    `json:"roomId"`
	Title   string    `json:"title"`
	Method  string    `json:"method"`
	BoundAt time.Time `json:"boundAt"`
	BoundBy *struct {
		Name     string  `json:"name"`
		Username *string `json:"username"`
	} `json:"boundBy"`
	Door      string `json:"door"`
	CanPin    bool   `json:"canPin"`
	CanTopics bool   `json:"canTopics"`
	Forum     bool   `json:"forum"`
}

func TestPlaceMeetingForAdminOnly(t *testing.T) {
	// Лист «Встреча беседы» — админу беседы (членство из кэша): встреча и название места, как и когда привязана, кто
	// привязал (стёрт — null), дверь (`pinned`, `posted`, `lost`, `none`), права бота и форум ли беседа. Участнику —
	// TG_NOT_ADMIN; встречи нет — TG_NO_MEETING.
	w := newWorld(t)
	rooms := w.cordRooms(map[string]*cordRoom{})
	anna := w.boundByCode(rooms, w.place.ID, otherRoom, "Планёрка")
	read := func(token string) answer {
		t.Helper()
		return w.call(http.MethodGet, "app/places/current/meeting", token, "")
	}
	a := read(anna)
	if a.status != http.StatusOK {
		t.Fatalf("лист: %d %s", a.status, a.raw)
	}
	var reply placeMeetingReply
	decodeStrict(t, a.raw, &reply)
	if reply.RoomID != otherRoom || reply.Title != chatTitle || reply.Method != store.BoundCode ||
		reply.BoundAt.IsZero() || reply.BoundBy == nil || reply.BoundBy.Name != "Анна Смирнова" ||
		reply.BoundBy.Username == nil || *reply.BoundBy.Username != "anna" || reply.Door != "pinned" ||
		!reply.CanPin || reply.CanTopics || !reply.Forum {
		t.Fatalf("лист %+v", reply)
	}
	w.tg.take()
	read(anna)
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("членство не из кэша: %q", calls)
	}
	boris, _ := w.open(borisUser, w.place.ID)
	if a := read(boris); a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник: %d %s", a.status, a.raw)
	}

	// Дверь: не закреплена, потеряна, нет; привязавший стёрт.
	for _, c := range []struct {
		door store.Door
		lost bool
		want string
	}{
		{store.Door{MessageID: doorID, Title: chatTitle}, false, "posted"},
		{store.Door{MessageID: doorID, Pinned: true, Title: chatTitle}, true, "lost"},
		{store.Door{}, false, "none"},
	} {
		if err := w.st.SetDoor(t.Context(), w.place.ID, c.door); err != nil {
			t.Fatal(err)
		}
		if c.lost {
			if err := w.st.MarkDoorLost(t.Context(), w.place.ID, doorID); err != nil {
				t.Fatal(err)
			}
		}
		a := read(anna)
		var reply placeMeetingReply
		decodeStrict(t, a.raw, &reply)
		if reply.Door != c.want {
			t.Fatalf("дверь %q, ждали %q", reply.Door, c.want)
		}
	}
	if err := w.st.Erase(t.Context(), adminID, revocationKeyOf(adminID), time.Now); err != nil {
		t.Fatal(err)
	}
	w.tg.set(8000000300, "administrator")
	other, _ := w.open(map[string]any{"id": int64(8000000300), "first_name": "Ника"}, w.place.ID)
	if a := read(other); a.status != http.StatusOK || !strings.Contains(a.raw, `"boundBy":null`) {
		t.Fatalf("привязавший стёрт: %d %s", a.status, a.raw)
	}
	// Встречи нет.
	if a := w.unbindPlace(other, ""); a.status != http.StatusNoContent {
		t.Fatalf("отвязка: %d %s", a.status, a.raw)
	}
	if a := read(other); a.status != http.StatusNotFound || a.code() != "TG_NO_MEETING" {
		t.Fatalf("встречи нет: %d %s", a.status, a.raw)
	}
}

func TestAnswerAfterRetitleGone(t *testing.T) {
	// Отложенное шага 4а: открытие места переименовывает встречу, а ядро её не знает (404 ROOM_NOT_FOUND) — привязка
	// снята тут же, и ответ сессии говорит, что встречи нет (`meeting: null`), а не называет снятую.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.titled("Игры")
	w.renameRefused(http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`)
	_, a := w.open(borisUser, w.place.ID)
	if a.body["meeting"] != nil {
		t.Fatalf("встреча в ответе после ROOM_NOT_FOUND: %s", a.raw)
	}
	if _, found := w.boundTo(w.place.ID); found {
		t.Fatal("привязка не снята")
	}
}
