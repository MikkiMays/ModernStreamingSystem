package api

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Хаб (`GET app/hub`, шаг 5). Люди тестов: Анна (adminID) — смотрит; Борис (memberID) и Вася (strangerID) — сидят во
// встречах. Часы службы — подменные (world.clock), а время в учёте пишет сама база: давнее членство тесты задают
// прямо в учёте (memberSince).

// hubReply — тело ответа хаба, как его читает веб (`TelegramHub`): лишнее поле — ошибка разбора.
type hubReply struct {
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
	} `json:"places"`
	Friends []struct {
		ID     string  `json:"id"`
		Name   string  `json:"name"`
		Avatar *string `json:"avatar"`
		Place  *string `json:"place"`
	} `json:"friends"`
}

// liveIDs, placeIDs — места идущих встреч и места списка, в порядке ответа.
func (h hubReply) liveIDs() []string {
	ids := []string{}
	for _, l := range h.Live {
		ids = append(ids, l.Place)
	}
	return ids
}

func (h hubReply) placeIDs() []string {
	ids := []string{}
	for _, p := range h.Places {
		ids = append(ids, p.ID)
	}
	return ids
}

// faces — имена лиц идущей встречи номер i, в порядке ответа.
func (h hubReply) faces(i int) []string {
	names := []string{}
	for _, f := range h.Live[i].Faces {
		names = append(names, f.Name)
	}
	return names
}

// text — значение поля, что бывает null.
func text(value *string) string {
	if value == nil {
		return "null"
	}
	return *value
}

// hubGet — `GET app/hub` через шлюз с заголовком auth.
func (w *world) hubGet(auth string) answer {
	w.t.Helper()
	r := httptest.NewRequest(http.MethodGet, Prefix+"app/hub", nil)
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", personIP)
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	a := answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}
	_ = json.Unmarshal(rec.Body.Bytes(), &a.body)
	return a
}

// hubOf — хаб человека user по сессии без места, выданной сейчас: ответ должен быть 200, без кэша и ровно с теми
// полями, что читает веб; списки — массивы, а не null.
func (w *world) hubOf(user int64) (hubReply, answer) {
	w.t.Helper()
	a := w.hubGet(sessionAt(user, "", w.clock()))
	if a.status != http.StatusOK {
		w.t.Fatalf("хаб: %d %s", a.status, a.raw)
	}
	if got := a.header.Get("Cache-Control"); got != "no-store" {
		w.t.Fatalf("хаб: Cache-Control %q, ждали no-store", got)
	}
	if got := a.header.Get("Content-Type"); got != "application/json" {
		w.t.Fatalf("хаб: Content-Type %q", got)
	}
	var reply hubReply
	decoder := json.NewDecoder(strings.NewReader(a.raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&reply); err != nil {
		w.t.Fatalf("хаб: тело %s: %v", a.raw, err)
	}
	if reply.Live == nil || reply.Places == nil || reply.Friends == nil {
		w.t.Fatalf("хаб: список — null: %s", a.raw)
	}
	for _, l := range reply.Live {
		if l.Faces == nil {
			w.t.Fatalf("хаб: лица — null: %s", a.raw)
		}
	}
	return reply, a
}

// person — человек в учёте с личностью (Cord в Telegram он открывал), без посещений.
func (w *world) person(id int64, first, last string) {
	w.t.Helper()
	if _, err := w.st.EnsureIdentity(w.t.Context(), store.Person{UserID: id, FirstName: first,
		LastName: last}, unrevoked()); err != nil {
		w.t.Fatal(err)
	}
}

// cast — Анна, Борис и Вася в учёте с личностями.
func (w *world) cast() {
	w.t.Helper()
	w.person(adminID, "Анна", "Смирнова")
	w.person(memberID, "Борис", "")
	w.person(strangerID, "Вася", "Пупкин")
}

// visit — человек открывал Cord в месте (и членство его подтверждено сейчас — по часам базы).
func (w *world) visit(user int64, placeID string) {
	w.t.Helper()
	if err := w.st.Visit(w.t.Context(), user, placeID, unrevoked()); err != nil {
		w.t.Fatal(err)
	}
}

// memberSince — членство человека в беседе chat подтверждалось последний раз age назад по часам службы.
func (w *world) memberSince(user, chat int64, age time.Duration) {
	w.t.Helper()
	dbExec(w.t, w.address, `UPDATE telegram.visits AS v SET member_at = $1 FROM telegram.places AS p
		WHERE p.id = v.place_id AND v.user_id = $2 AND p.chat_id = $3`, w.clock().Add(-age), user, chat)
}

// memberAt — самое свежее подтверждение членства человека по учёту.
func (w *world) memberAt(user int64) time.Time {
	w.t.Helper()
	var at time.Time
	scanOne(w.t, w.address, "SELECT max(member_at) FROM telegram.visits WHERE user_id = $1", user, &at)
	return at
}

// topic — тема threadID беседы мира в учёте (имя, цвет значка, эмодзи) и её место.
func (w *world) topic(threadID int64, name string, color int, emojiID string) store.Place {
	w.t.Helper()
	if err := w.st.UpsertTopic(w.t.Context(), store.Topic{ChatID: chatID, ThreadID: threadID, Name: name,
		IconColor: color, IconCustomEmojiID: emojiID}); err != nil {
		w.t.Fatal(err)
	}
	return mustTopicPlace(w.t, w, threadID)
}

// chat — ещё одна беседа с ботом-админом и её место. Люди в ней — те же, что в беседе мира, пока тест не задаст
// иное (fakeTelegram.setIn).
func (w *world) chat(id int64, title string) store.Place {
	w.t.Helper()
	ctx := w.t.Context()
	if err := w.st.UpsertChat(ctx, store.Chat{ID: id, Type: "supergroup", Title: title, Status: store.ChatActive,
		BotStatus: "administrator"}); err != nil {
		w.t.Fatal(err)
	}
	place, _, err := w.st.EnsurePlace(ctx, id, 0)
	if err != nil {
		w.t.Fatal(err)
	}
	return place
}

// met — двое пересеклись во встрече: друзья друг другу.
func (w *world) met(user int64, others ...int64) {
	w.t.Helper()
	if err := w.st.Met(w.t.Context(), user, others); err != nil {
		w.t.Fatal(err)
	}
}

// invisible — у человека включена «Невидимка».
func (w *world) invisible(user int64) {
	w.t.Helper()
	if err := w.st.SetInvisible(w.t.Context(), user, true); err != nil {
		w.t.Fatal(err)
	}
}

// room — номер встречи номер n (UUID).
func room(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

// seated — встреча идёт: на связи people человек, из них с личностью — hashes.
func seated(people int, hashes ...string) presence.Room {
	return presence.Room{State: presence.StateLive, People: people, Seated: append([]string{}, hashes...),
		Joining: []string{}}
}

// seats — подменное ядро: о спрошенной встрече из rooms — её снимок, прочие спрошенные открыты и пусты; прочие
// запросы — как обычно.
func seats(rooms map[string]presence.Room) func(c coreCall) (int, string) {
	return func(c coreCall) (int, string) {
		if c.Path != presencePath {
			return 0, ""
		}
		asked, _ := c.Body["rooms"].([]any)
		reply := []map[string]any{}
		for _, id := range asked {
			name, _ := id.(string)
			snapshot, ok := rooms[name]
			if !ok {
				snapshot = presence.Room{State: presence.StateOpen, Seated: []string{}, Joining: []string{}}
			}
			reply = append(reply, map[string]any{"roomId": name, "state": snapshot.State, "people": snapshot.People,
				"seated": snapshot.Seated, "joining": snapshot.Joining})
		}
		return http.StatusOK, mustJSON(reply)
	}
}

// asked — о каких беседах служба спросила Telegram (getChatMember) с прошлого вызова, по возрастанию номера.
func (w *world) asked() []int64 {
	w.t.Helper()
	chats := []int64{}
	for _, call := range w.tg.take("getChatMember") {
		_, body, _ := strings.Cut(call, " ")
		var params struct {
			ChatID int64 `json:"chat_id"`
		}
		if err := json.Unmarshal([]byte(body), &params); err != nil {
			w.t.Fatalf("getChatMember %s: %v", body, err)
		}
		chats = append(chats, params.ChatID)
	}
	slices.Sort(chats)
	return chats
}

// friendShape — вид номера друга в ответе хаба: 16 знаков base64url.
var friendShape = regexp.MustCompile(`^[A-Za-z0-9_-]{16}$`)

func TestHubShape(t *testing.T) {
	// Анна открывала тему «ДОТА» беседы; во встрече темы сидят Борис и Вася, Вася — друг Анны и с картинкой. Ответ —
	// ровно те поля, что читает веб; ни номеров людей, ни хэшей и личностей, ни номера встречи и беседы в нём нет.
	// Членство свежее — Telegram не спрашивают; картинки хаб только читает из учёта.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	dota := w.topic(7, topicName, 0x6FB9F0, "")
	w.visit(adminID, dota.ID)
	w.bindAs(dota.ID, roomID, topicName)
	vasya := w.picture(store.MediaPerson, strconv.FormatInt(strangerID, 10), "AQADstamp1", "image/jpeg", jpegBytes)
	w.met(adminID, strangerID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(2, w.hashOf(memberID), w.hashOf(strangerID))}))
	w.tg.take()
	w.core.take()

	reply, a := w.hubOf(adminID)
	if len(reply.Friends) != 1 || len(reply.Places) != 1 || reply.Places[0].OpenedAt == nil {
		t.Fatalf("ответ: %s", a.raw)
	}
	friend, at := reply.Friends[0].ID, *reply.Places[0].OpenedAt
	want := `{"friends":[{"avatar":"/api/v1/telegram/media/` + vasya + `","id":"` + friend +
		`","name":"Вася Пупкин","place":"` + dota.ID + `"}],` +
		`"live":[{"faces":[{"avatar":"/api/v1/telegram/media/` + vasya + `","name":"Вася Пупкин"},` +
		`{"avatar":null,"name":"Борис"}],"people":2,"place":"` + dota.ID + `"}],` +
		`"places":[{"chatTitle":"` + chatTitle + `","color":"#6FB9F0","emoji":null,"id":"` + dota.ID +
		`","meeting":true,"openedAt":"` + at + `","picture":null,"topic":true,"topicName":"` + topicName + `"}]}`
	if canonical(a.raw) != want {
		t.Fatalf("ответ:\n%s\nждали:\n%s", canonical(a.raw), want)
	}
	if !friendShape.MatchString(friend) {
		t.Fatalf("номер друга %q, ждали 16 знаков base64url", friend)
	}
	if opened, err := time.Parse(time.RFC3339, at); err != nil || !strings.HasSuffix(at, "Z") ||
		time.Since(opened) > time.Hour || time.Since(opened) < -time.Hour {
		t.Fatalf("openedAt %q: ждали RFC 3339 в UTC, время открытия по учёту", at)
	}
	for name, leak := range map[string]string{
		"номер Анны": strconv.FormatInt(adminID, 10), "номер Бориса": strconv.FormatInt(memberID, 10),
		"номер Васи": strconv.FormatInt(strangerID, 10), "номер беседы": strconv.FormatInt(chatID, 10),
		"номер встречи": roomID, "хэш Анны": w.hashOf(adminID), "хэш Бориса": w.hashOf(memberID),
		"хэш Васи": w.hashOf(strangerID), "личность Анны": w.identity(adminID), "личность Васи": w.identity(strangerID),
	} {
		if strings.Contains(a.raw, leak) {
			t.Errorf("в ответе %s: %s", name, a.raw)
		}
	}

	// Ядро спросили один раз — ключом службы, без адреса человека; Telegram и картинки не трогали.
	calls := w.core.take()
	if got, want := presenceAsks(calls), []string{"POST " + `{"rooms":["` + roomID + `"]}`}; len(calls) != 1 ||
		!slices.Equal(got, want) {
		t.Fatalf("запросы к ядру: %+v, ждали один снимок %v", calls, want)
	}
	if h := calls[0].Header; h.Get("X-Service-Secret") != keys.Text(secret, keys.Service) || h.Get("X-Real-IP") != "" {
		t.Fatalf("заголовки снимка: %v — ждали ключ службы без адреса человека", h)
	}
	if calls := w.tg.take(); len(calls) != 0 {
		t.Fatalf("хаб со свежим членством сходил в Telegram: %v", calls)
	}
	if people, places := w.pictures.take(), w.pictures.placeAsks(); len(people) != 0 || len(places) != 0 {
		t.Fatalf("хаб спросил картинки: люди %v, места %v", people, places)
	}
	w.wantNoPeopleInLog([]int64{adminID, memberID, strangerID})
}

func TestHubShowsUnopenedTopicOfMyChat(t *testing.T) {
	// «Встречи моих бесед»: Анна открывала только место беседы, а встреча идёт в теме, которую она не открывала, —
	// тема в «Сейчас идут» и в местах, с openedAt null. Тема той же беседы без встречи и неоткрытая — не в ответе.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	dota := w.topic(7, topicName, 0x6FB9F0, "")
	w.topic(8, "КС", 0xFFD67E, "")
	w.bindAs(dota.ID, roomID, topicName)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))

	reply, a := w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{dota.ID}) || reply.Live[0].People != 1 {
		t.Fatalf("сейчас идут: %s", a.raw)
	}
	if !slices.Equal(reply.placeIDs(), []string{w.place.ID, dota.ID}) {
		t.Fatalf("места: %v, ждали беседу и тему с встречей: %s", reply.placeIDs(), a.raw)
	}
	if reply.Places[0].OpenedAt == nil || reply.Places[1].OpenedAt != nil || !reply.Places[1].Meeting ||
		reply.Places[0].Meeting {
		t.Fatalf("места: %s — ждали openedAt у беседы и null у неоткрытой темы с встречей", a.raw)
	}
}

func TestHubPlaceOfChat(t *testing.T) {
	// Место всей беседы: не тема, имени темы и цвета нет; встречи нет.
	w := newWorld(t)
	w.cast()
	w.visit(adminID, w.place.ID)
	reply, a := w.hubOf(adminID)
	if len(reply.Places) != 1 {
		t.Fatalf("места: %s", a.raw)
	}
	place := canonical(mustJSON(a.body["places"].([]any)[0]))
	want := `{"chatTitle":"` + chatTitle + `","color":null,"emoji":null,"id":"` + w.place.ID +
		`","meeting":false,"openedAt":"` + text(reply.Places[0].OpenedAt) + `","picture":null,"topic":false,` +
		`"topicName":null}`
	if place != want {
		t.Fatalf("место:\n%s\nждали:\n%s", place, want)
	}
	if len(reply.Live) != 0 || len(reply.Friends) != 0 {
		t.Fatalf("ответ: %s", a.raw)
	}
}

func TestHubTopicWithoutNameAndColor(t *testing.T) {
	// Тема, о которой учёт знает только номер (имя и цвет не приходили): тема — да, имя и цвет — null.
	w := newWorld(t)
	w.cast()
	unknown := mustTopicPlace(t, w, 9)
	w.visit(adminID, unknown.ID)
	// Тема с именем, но без цвета (цвет 0) — цвет null.
	plain := w.topic(10, "Без цвета", 0, "")
	w.visit(adminID, plain.ID)
	reply, a := w.hubOf(adminID)
	if !slices.Equal(reply.placeIDs(), []string{plain.ID, unknown.ID}) {
		t.Fatalf("места: %s", a.raw)
	}
	if p := reply.Places[1]; !p.Topic || p.TopicName != nil || p.Color != nil {
		t.Fatalf("тема без имени и цвета: %s", a.raw)
	}
	if p := reply.Places[0]; !p.Topic || text(p.TopicName) != "Без цвета" || p.Color != nil {
		t.Fatalf("тема без цвета: %s", a.raw)
	}
}

func TestHubPlacePictures(t *testing.T) {
	// Фото беседы и эмодзи темы — пути действующих картинок из учёта; нет картинки — null. Хаб картинки только читает:
	// ни Telegram, ни службу картинок не спрашивает.
	w := newWorld(t)
	w.cast()
	const emojiID = "5312536423851630001"
	photo := w.picture(store.MediaChat, strconv.FormatInt(chatID, 10), "AQADchat1", "image/jpeg", jpegBytes)
	emoji := w.picture(store.MediaEmoji, emojiID, "emoji-stamp-1", "image/webp", webpBytes)
	dota := w.topic(7, topicName, 0x6FB9F0, emojiID)
	// Тема с эмодзи, которого в учёте картинок нет, и беседа без фото.
	bare := w.topic(8, "КС", 0xFFD67E, "5312536423851630002")
	other := w.otherChat()
	for _, placeID := range []string{other.ID, bare.ID, dota.ID, w.place.ID} {
		w.visit(adminID, placeID)
	}
	w.tg.take()

	reply, a := w.hubOf(adminID)
	if !slices.Equal(reply.placeIDs(), []string{w.place.ID, dota.ID, bare.ID, other.ID}) {
		t.Fatalf("места: %s", a.raw)
	}
	got := []string{}
	for _, p := range reply.Places {
		got = append(got, text(p.Picture)+" "+text(p.Emoji))
	}
	want := []string{
		"/api/v1/telegram/media/" + photo + " null",
		"/api/v1/telegram/media/" + photo + " /api/v1/telegram/media/" + emoji,
		"/api/v1/telegram/media/" + photo + " null",
		"null null",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("картинки мест: %v, ждали %v", got, want)
	}
	if calls := w.tg.take(); len(calls) != 0 {
		t.Fatalf("хаб сходил в Telegram: %v", calls)
	}
	if people, places := w.pictures.take(), w.pictures.placeAsks(); len(people) != 0 || len(places) != 0 {
		t.Fatalf("хаб спросил картинки: люди %v, места %v", people, places)
	}
}

func TestHubHidesInvisible(t *testing.T) {
	// Review Focus 2: Борис — «Невидимка» и сидит во встрече рядом с Васей. В числе его нет, среди лиц нет, у друга
	// нет его «где сейчас»; в списке друзей он остаётся.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.invisible(memberID)
	w.met(adminID, memberID, strangerID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(2, w.hashOf(memberID), w.hashOf(strangerID))}))

	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 1 || reply.Live[0].People != 1 || !slices.Equal(reply.faces(0), []string{"Вася Пупкин"}) {
		t.Fatalf("сейчас идут: %s — ждали одного человека и одно лицо", a.raw)
	}
	places := map[string]string{}
	for _, f := range reply.Friends {
		places[f.Name] = text(f.Place)
	}
	if len(places) != 2 || places["Борис"] != "null" || places["Вася Пупкин"] != w.place.ID {
		t.Fatalf("друзья: %s — ждали «Невидимку» без места и Васю во встрече", a.raw)
	}
	if strings.Contains(mustJSON(a.body["live"]), "Борис") {
		t.Fatalf("«Невидимка» среди идущих: %s", a.raw)
	}
}

func TestHubMeetingOfInvisiblesIsNotLive(t *testing.T) {
	// Review Focus 2: во встрече сидят одни «Невидимки» — она не показывается идущей (иначе число выдало бы, что там
	// кто-то есть); место остаётся в списке, у друга-«Невидимки» места нет.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.invisible(memberID)
	w.invisible(strangerID)
	w.met(adminID, memberID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(2, w.hashOf(memberID), w.hashOf(strangerID))}))

	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 0 {
		t.Fatalf("встреча одних «Невидимок» идёт: %s", a.raw)
	}
	if !slices.Equal(reply.placeIDs(), []string{w.place.ID}) || !reply.Places[0].Meeting {
		t.Fatalf("места: %s", a.raw)
	}
	if len(reply.Friends) != 1 || reply.Friends[0].Place != nil {
		t.Fatalf("друзья: %s", a.raw)
	}
}

func TestHubCountsPeopleWithoutIdentity(t *testing.T) {
	// На связи трое, с личностью Telegram из них один (двое вошли по ссылке): число — трое, лицо — одно.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	// Хэш, которого в учёте нет (человек стёр данные, или сидит не человек Telegram), лица не даёт.
	w.core.respond(seats(map[string]presence.Room{roomID: seated(3, w.hashOf(memberID), strings.Repeat("ab", 32))}))
	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 1 || reply.Live[0].People != 3 || !slices.Equal(reply.faces(0), []string{"Борис"}) {
		t.Fatalf("сейчас идут: %s — ждали троих и одно лицо", a.raw)
	}
}

func TestHubOmitsViewerFace(t *testing.T) {
	// Анна сама сидит во встрече с другого устройства: в число она входит, среди лиц её нет.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(2, w.hashOf(adminID), w.hashOf(memberID))}))
	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 1 || reply.Live[0].People != 2 || !slices.Equal(reply.faces(0), []string{"Борис"}) {
		t.Fatalf("сейчас идут: %s — ждали двоих и лицо Бориса", a.raw)
	}
	// Сидит только она — встреча идёт, лиц нет.
	w.later(6 * time.Second)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(adminID))}))
	reply, a = w.hubOf(adminID)
	if len(reply.Live) != 1 || reply.Live[0].People != 1 || len(reply.Live[0].Faces) != 0 {
		t.Fatalf("сижу одна: %s", a.raw)
	}
}

func TestHubLiveOrderAndFaces(t *testing.T) {
	// «Сейчас идут» — по числу людей, при равном — по моему открытию (неоткрытые — после), не больше 12 встреч; лиц —
	// не больше 5: сначала мои друзья, затем по имени.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	names := []string{"Яков", "Борис Б", "Зоя", "Алла", "Глеб", "Дина", "Ева"}
	hashes := []string{}
	for i, name := range names {
		id := 8200000000 + int64(i)
		w.person(id, name, "")
		hashes = append(hashes, w.hashOf(id))
	}
	// Друзья Анны — Яков и Зоя.
	w.met(adminID, 8200000000, 8200000002)
	people := map[int]int{1: 5, 2: 5, 3: 5, 4: 1, 5: 2}
	topics := map[int]string{}
	rooms := map[string]presence.Room{}
	for n := 1; n <= 13; n++ {
		place := mustTopicPlace(t, w, int64(n))
		topics[n] = place.ID
		w.bindAs(place.ID, room(n), "Тема")
		count, ok := people[n]
		if !ok {
			count = n
		}
		rooms[room(n)] = seated(count)
	}
	rooms[room(13)] = seated(13, hashes...)
	// Анна открывала темы 1 и 2 (вторую — позже) и место беседы.
	w.visit(adminID, w.place.ID)
	w.visit(adminID, topics[1])
	w.visit(adminID, topics[2])
	w.core.respond(seats(rooms))

	reply, a := w.hubOf(adminID)
	want := []string{}
	for _, n := range []int{13, 12, 11, 10, 9, 8, 7, 6, 2, 1, 3, 5} {
		want = append(want, topics[n])
	}
	if !slices.Equal(reply.liveIDs(), want) {
		t.Fatalf("сейчас идут: %v\nждали: %v\n%s", reply.liveIDs(), want, a.raw)
	}
	if got, want := reply.faces(0), []string{"Зоя", "Яков", "Алла", "Борис Б", "Глеб"}; !slices.Equal(got, want) {
		t.Fatalf("лица: %v, ждали %v", got, want)
	}
	if reply.Live[0].People != 13 {
		t.Fatalf("людей %d, ждали 13", reply.Live[0].People)
	}
	// Места: открытые (от свежих), затем неоткрытые, на которые ссылается «Сейчас идут»; тема 4 (за пределом 12
	// встреч) в ответ не попала.
	if got := reply.placeIDs(); len(got) != 13 || !slices.Equal(got[:3], []string{topics[2], topics[1], w.place.ID}) ||
		slices.Contains(got, topics[4]) {
		t.Fatalf("места: %v\n%s", got, a.raw)
	}
}

func TestHubFriendsOrder(t *testing.T) {
	// Друзья: сначала те, кто сейчас во встрече (по имени), затем остальные — от недавних к давним.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	ids := map[string]int64{"Яна": 8200000001, "Алла": 8200000002, "Олег": 8200000003, "Маша": 8200000004}
	for name, id := range ids {
		w.person(id, name, "")
		w.met(adminID, id)
	}
	for name, hours := range map[string]int{"Яна": 1, "Алла": 5, "Олег": 3, "Маша": 2} {
		dbExec(t, w.address, "UPDATE telegram.friends SET last_at = now() - make_interval(hours => $1) "+
			"WHERE friend_id = $2", hours, ids[name])
	}
	w.core.respond(seats(map[string]presence.Room{roomID: seated(2, w.hashOf(ids["Яна"]), w.hashOf(ids["Алла"]))}))
	reply, a := w.hubOf(adminID)
	got := []string{}
	for _, f := range reply.Friends {
		got = append(got, f.Name+" "+text(f.Place))
	}
	want := []string{"Алла " + w.place.ID, "Яна " + w.place.ID, "Маша null", "Олег null"}
	if !slices.Equal(got, want) {
		t.Fatalf("друзья: %v, ждали %v\n%s", got, want, a.raw)
	}
}

func TestHubHidesPresenceWithoutFreshMembership(t *testing.T) {
	// Review Focus 1: членство Анны в беседе подтверждалось 7 часов назад. Пока Telegram его не подтвердил, кто сидит
	// во встречах беседы, она не видит (место остаётся); подтвердил — один getChatMember, встреча показана, время
	// подтверждения в учёте обновлено; следующий опрос Telegram не спрашивает.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.met(adminID, memberID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))
	w.memberSince(adminID, chatID, 7*time.Hour)
	stale := w.memberAt(adminID)
	w.tg.take()

	// Telegram не отвечает по существу: идущих нет, у друга нет «где сейчас», место и посещение на месте.
	w.tg.refuse["getChatMember"] = `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 0 || !slices.Equal(reply.placeIDs(), []string{w.place.ID}) ||
		len(reply.Friends) != 1 || reply.Friends[0].Place != nil {
		t.Fatalf("членство не подтверждено: %s — ждали место без идущих и друга без места", a.raw)
	}
	if got := w.asked(); !slices.Equal(got, []int64{chatID}) {
		t.Fatalf("спросы: %v, ждали один о беседе", got)
	}
	if !w.memberAt(adminID).Equal(stale) || w.visitsIn(adminID, chatID) != 1 {
		t.Fatal("неподтверждённое членство записано или посещение стёрто")
	}

	// Telegram ответил «участник» (повтор спроса — не раньше hubRetry).
	delete(w.tg.refuse, "getChatMember")
	w.later(hubRetry)
	reply, a = w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{w.place.ID}) || text(reply.Friends[0].Place) != w.place.ID {
		t.Fatalf("членство подтверждено: %s — ждали идущую встречу и друга в ней", a.raw)
	}
	if got := w.asked(); !slices.Equal(got, []int64{chatID}) {
		t.Fatalf("спросы: %v, ждали один о беседе", got)
	}
	if !w.memberAt(adminID).After(stale.Add(6 * time.Hour)) {
		t.Fatalf("member_at %s не обновлён (был %s)", w.memberAt(adminID), stale)
	}

	// Дальше — без спросов, и когда кэш членства истёк: подтверждению верят 6 часов.
	w.later(webapp.CacheFor + time.Minute)
	reply, a = w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{w.place.ID}) {
		t.Fatalf("повтор: %s", a.raw)
	}
	if got := w.asked(); len(got) != 0 {
		t.Fatalf("повтор спросил Telegram: %v", got)
	}
	w.wantNoPeopleInLog([]int64{adminID, memberID})
}

func TestHubForgetsChatUnconfirmedForAWeek(t *testing.T) {
	// Ruling 38 (итоговая проверка, I-3): бота в беседе разжаловали — Telegram о человеке не отвечает никогда, и
	// исключённый видел бы её нынешнее название и «есть ли встреча» без срока. Членство не подтверждалось 6 суток —
	// беседа в хабе (без сидящих); 7 суток и минуту — её нет ни в местах, ни в «Сейчас идут», хотя посещения целы и
	// хаб спрашивает о ней дальше. Бота снова сделали админом, человек — участник: беседа вернулась.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	dota := w.topic(7, topicName, 0x6FB9F0, "")
	w.visit(adminID, w.place.ID)
	w.visit(adminID, dota.ID)
	w.bind(w.place.ID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))
	w.botIs("member")
	w.tg.setIn(chatID, adminID, "left")
	w.memberSince(adminID, chatID, 6*24*time.Hour)
	w.tg.take()

	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 0 || !slices.Equal(reply.placeIDs(), []string{dota.ID, w.place.ID}) {
		t.Fatalf("не подтверждено 6 суток: %s — ждали места беседы без идущих", a.raw)
	}
	if got := w.asked(); !slices.Equal(got, []int64{chatID}) {
		t.Fatalf("спросы: %v, ждали один о беседе", got)
	}

	w.memberSince(adminID, chatID, 7*24*time.Hour+time.Minute)
	w.later(hubRetry)
	reply, a = w.hubOf(adminID)
	if len(reply.Places) != 0 || len(reply.Live) != 0 {
		t.Fatalf("не подтверждено 7 суток и минуту: %s — ждали хаб без беседы", a.raw)
	}
	if strings.Contains(a.raw, chatTitle) || strings.Contains(a.raw, topicName) {
		t.Fatalf("в ответе название неподтверждаемой беседы: %s", a.raw)
	}
	if got := w.asked(); !slices.Equal(got, []int64{chatID}) {
		t.Fatalf("спросы: %v — хаб должен спрашивать о беседе и дальше", got)
	}
	if got := w.visitsIn(adminID, chatID); got != 2 {
		t.Fatalf("посещений в беседе %d, ждали 2: без ответа Telegram о человеке они не стираются", got)
	}

	// Бота снова сделали админом, человек — участник: подтверждение этим же опросом возвращает беседу.
	w.later(hubRetry)
	w.botIs("administrator")
	w.tg.setIn(chatID, adminID, "member")
	reply, a = w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{w.place.ID}) || !slices.Equal(reply.placeIDs(), []string{dota.ID, w.place.ID}) {
		t.Fatalf("подтверждено снова: %s — ждали беседу и идущую встречу", a.raw)
	}
	w.wantNoPeopleInLog([]int64{adminID, memberID})
}

func TestHubUnconfirmedIsQuietInLog(t *testing.T) {
	// Строки хаба уровня Info проверка выкатки считает сбоем: «членство не подтверждено» (бот не админ) и «не участник,
	// беседа убрана» идут уровнем Debug — первое повторялось бы раз в 5 минут на пару «человек — беседа».
	w := newWorld(t)
	w.cast()
	other := w.otherChat()
	w.visit(adminID, w.place.ID)
	w.visit(adminID, other.ID)
	w.memberSince(adminID, chatID, 7*time.Hour)
	w.memberSince(adminID, otherChatID, 7*time.Hour)
	w.botIs("member")
	w.tg.setIn(chatID, adminID, "left")
	w.tg.setIn(otherChatID, adminID, "kicked")
	w.tg.take()
	before := w.log.String()
	reply, a := w.hubOf(adminID)
	if got := w.asked(); len(got) != 2 {
		t.Fatalf("спросы: %v, ждали о двух беседах", got)
	}
	if !slices.Equal(reply.placeIDs(), []string{w.place.ID}) {
		t.Fatalf("хаб: %s — ждали только беседу, где бот не админ", a.raw)
	}
	if after := w.log.String(); after != before {
		t.Fatalf("неподтверждённое членство записано в журнал уровнем Info: %s", strings.TrimPrefix(after, before))
	}
}

func TestHubDropsChatOfNonMember(t *testing.T) {
	// Review Focus 1: Анну исключили из беседы, хаб у неё открыт. Членство давнее, Telegram отвечает «не участник»,
	// бот — администратор: беседы нет ни в «Сейчас идут», ни в местах, посещения стёрты, друг, что сидит в её встрече,
	// — без места. Другая беседа — на месте.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	other := w.otherChat()
	dota := w.topic(7, topicName, 0x6FB9F0, "")
	for _, placeID := range []string{other.ID, w.place.ID, dota.ID} {
		w.visit(adminID, placeID)
	}
	w.bind(w.place.ID)
	w.bindAs(other.ID, otherRoom, otherChatTitle)
	w.met(adminID, memberID, strangerID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID)),
		otherRoom: seated(1, w.hashOf(strangerID))}))
	w.memberSince(adminID, chatID, 7*time.Hour)
	w.tg.setIn(chatID, adminID, "left")
	w.tg.take()

	reply, a := w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{other.ID}) || !slices.Equal(reply.placeIDs(), []string{other.ID}) {
		t.Fatalf("после исключения: %s — ждали только другую беседу", a.raw)
	}
	if strings.Contains(a.raw, chatTitle) || strings.Contains(a.raw, topicName) || strings.Contains(a.raw, w.place.ID) {
		t.Fatalf("в ответе осталась беседа, откуда исключили: %s", a.raw)
	}
	places := map[string]string{}
	for _, f := range reply.Friends {
		places[f.Name] = text(f.Place)
	}
	if places["Борис"] != "null" || places["Вася Пупкин"] != other.ID {
		t.Fatalf("друзья: %s", a.raw)
	}
	if got := w.asked(); !slices.Equal(got, []int64{chatID}) {
		t.Fatalf("спросы: %v, ждали один о беседе", got)
	}
	if w.visitsIn(adminID, chatID) != 0 || w.visitsIn(adminID, otherChatID) != 1 {
		t.Fatalf("посещений: в беседе %d, в другой %d — ждали 0 и 1", w.visitsIn(adminID, chatID),
			w.visitsIn(adminID, otherChatID))
	}
	// Следующий опрос о беседе уже не знает и Telegram не спрашивает.
	reply, a = w.hubOf(adminID)
	if !slices.Equal(reply.placeIDs(), []string{other.ID}) || len(w.asked()) != 0 {
		t.Fatalf("повтор: %s", a.raw)
	}
	w.wantNoPeopleInLog([]int64{adminID, memberID, strangerID})
}

func TestHubDropsChatWithoutMeetingOfNonMember(t *testing.T) {
	// Ruling 17: свежесть членства хаб подтверждает и у беседы, где встречи нет. Пока подтверждение моложе 6 часов —
	// Telegram не спрашивают; старше — спрашивают, и беседа, откуда человека исключили, пропадает из хаба: иначе он
	// без срока видел бы её нынешнее название, имена тем и «есть ли встреча».
	w := newWorld(t)
	w.cast()
	dota := w.topic(7, topicName, 0x6FB9F0, "")
	w.visit(adminID, w.place.ID)
	w.visit(adminID, dota.ID)
	w.tg.setIn(chatID, adminID, "kicked")
	w.memberSince(adminID, chatID, 5*time.Hour)
	w.tg.take()
	reply, a := w.hubOf(adminID)
	if !slices.Equal(reply.placeIDs(), []string{dota.ID, w.place.ID}) || len(w.asked()) != 0 {
		t.Fatalf("членство моложе 6 часов: %s", a.raw)
	}

	w.memberSince(adminID, chatID, 6*time.Hour+time.Minute)
	reply, a = w.hubOf(adminID)
	if len(reply.Places) != 0 || len(reply.Live) != 0 {
		t.Fatalf("исключённый видит беседу без встречи: %s", a.raw)
	}
	if got := w.asked(); !slices.Equal(got, []int64{chatID}) {
		t.Fatalf("спросы: %v, ждали один о беседе", got)
	}
	if got := w.visitsIn(adminID, chatID); got != 0 {
		t.Fatalf("посещений в беседе %d, ждали 0", got)
	}
}

func TestHubKeepsPlacesWhenTelegramBusy(t *testing.T) {
	// Спросить Telegram нельзя (бюджет getChatMember исчерпан): о человеке это ничего не говорит — встречи беседы в
	// этом ответе не идут, а место и посещения целы. Бюджет вернулся — следующий же опрос спрашивает и показывает.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))
	w.memberSince(adminID, chatID, 7*time.Hour)
	w.api.backend.Load().Members.Limit(budgetFunc(func(int64, time.Time) (bool, time.Duration) {
		return false, 300 * time.Millisecond
	}))
	w.tg.take()
	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 0 || !slices.Equal(reply.placeIDs(), []string{w.place.ID}) || !reply.Places[0].Meeting {
		t.Fatalf("Telegram занят: %s — ждали место без идущих", a.raw)
	}
	if w.visitsIn(adminID, chatID) != 1 || len(w.asked()) != 0 {
		t.Fatal("за бюджетом посещения стёрты или спрошен Telegram")
	}
	w.api.backend.Load().Members.Limit(nil)
	reply, a = w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{w.place.ID}) || !slices.Equal(w.asked(), []int64{chatID}) {
		t.Fatalf("бюджет вернулся: %s", a.raw)
	}
}

func TestHubDoesNotRepeatUnansweredAsk(t *testing.T) {
	// Беседа, где бот не админ, а Telegram отвечает «никто» (скрытые участники): о человеке это ничего не говорит —
	// место и посещения целы, встречи не идут. Такой спрос хаб повторяет не каждый опрос, а раз в hubRetry: иначе
	// беседы, которые подтвердить нельзя, занимали бы все четыре спроса каждого опроса, а очередь прочих не доходила.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))
	w.memberSince(adminID, chatID, 7*time.Hour)
	w.botIs("member")
	w.tg.setIn(chatID, adminID, "left")
	w.tg.take()
	for i, want := range [][]int64{{chatID}, {}, {}} {
		reply, a := w.hubOf(adminID)
		if len(reply.Live) != 0 || !slices.Equal(reply.placeIDs(), []string{w.place.ID}) {
			t.Fatalf("опрос %d: %s — ждали место без идущих", i+1, a.raw)
		}
		if got := w.asked(); !slices.Equal(got, want) {
			t.Fatalf("опрос %d: спросы %v, ждали %v", i+1, got, want)
		}
		w.later(15 * time.Second)
	}
	if got := w.visitsIn(adminID, chatID); got != 1 {
		t.Fatalf("посещений %d, ждали 1", got)
	}
	// Срок вышел — спрос повторяется; бота сделали админом, человек — участник: встреча показана.
	w.later(hubRetry)
	w.botIs("administrator")
	w.tg.setIn(chatID, adminID, "member")
	reply, a := w.hubOf(adminID)
	if !slices.Equal(reply.liveIDs(), []string{w.place.ID}) || !slices.Equal(w.asked(), []int64{chatID}) {
		t.Fatalf("после срока: %s", a.raw)
	}
}

// sixChats — шесть бесед с ботом-админом, которые Анна открывала по порядку (последняя — самая свежая), у каждой —
// встреча room(n); членство в каждой подтверждалось 7 часов назад. Ответ — номера бесед и их места.
func (w *world) sixChats() ([]int64, []string) {
	w.t.Helper()
	ids, places := []int64{}, []string{}
	for n := 1; n <= 6; n++ {
		id := -1002000000000 - int64(n)
		place := w.chat(id, "Беседа "+strconv.Itoa(n))
		w.bindAs(place.ID, room(n), "Беседа "+strconv.Itoa(n))
		w.visit(adminID, place.ID)
		w.memberSince(adminID, id, 7*time.Hour)
		ids, places = append(ids, id), append(places, place.ID)
	}
	return ids, places
}

func TestHubAsksAtMostFourChats(t *testing.T) {
	// Бюджет Telegram у хаба: шесть бесед с идущими встречами и давним членством — за один опрос не больше четырёх
	// спросов (сначала — недавно открытые); две беседы в этом ответе без «Сейчас идут», но в местах. Следующий опрос
	// спрашивает оставшиеся две; третий — никого.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	ids, places := w.sixChats()
	rooms := map[string]presence.Room{}
	for n := 1; n <= 6; n++ {
		rooms[room(n)] = seated(1, w.hashOf(memberID))
	}
	w.core.respond(seats(rooms))
	w.tg.take()

	reply, a := w.hubOf(adminID)
	if got, want := w.asked(), []int64{ids[5], ids[4], ids[3], ids[2]}; !slices.Equal(got, want) {
		t.Fatalf("спросы: %v, ждали четыре недавних %v", got, want)
	}
	live := reply.liveIDs()
	slices.Sort(live)
	want := slices.Clone(places[2:])
	slices.Sort(want)
	if !slices.Equal(live, want) || len(reply.Places) != 6 {
		t.Fatalf("первый опрос: %s — ждали четыре идущие и шесть мест", a.raw)
	}
	reply, a = w.hubOf(adminID)
	if got, want := w.asked(), []int64{ids[1], ids[0]}; !slices.Equal(got, want) {
		t.Fatalf("второй опрос: спросы %v, ждали %v", got, want)
	}
	if len(reply.Live) != 6 {
		t.Fatalf("второй опрос: %s — ждали шесть идущих", a.raw)
	}
	if reply, _ = w.hubOf(adminID); len(reply.Live) != 6 || len(w.asked()) != 0 {
		t.Fatal("третий опрос спросил Telegram или потерял встречи")
	}
}

func TestHubAsksChatsWithMeetingsFirst(t *testing.T) {
	// Ruling 17: членство подтверждается у любой беседы списка с давним подтверждением, но четыре спроса опроса идут
	// сначала беседам, где сейчас кто-то сидит: «Сейчас идут» не ждёт, пока дойдёт очередь бесед без встреч.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	ids, places := w.sixChats()
	// Сидят только в двух давно открытых беседах; в прочих встречи пусты.
	w.core.respond(seats(map[string]presence.Room{room(1): seated(1, w.hashOf(memberID)),
		room(2): seated(2, w.hashOf(strangerID))}))
	w.tg.take()

	reply, a := w.hubOf(adminID)
	if got, want := w.asked(), []int64{ids[5], ids[4], ids[1], ids[0]}; !slices.Equal(got, want) {
		t.Fatalf("спросы: %v, ждали две беседы с идущими встречами и две недавние %v", got, want)
	}
	if !slices.Equal(reply.liveIDs(), []string{places[1], places[0]}) || len(reply.Places) != 6 {
		t.Fatalf("первый опрос: %s — ждали обе идущие встречи", a.raw)
	}
	if _, _ = w.hubOf(adminID); !slices.Equal(w.asked(), []int64{ids[3], ids[2]}) {
		t.Fatal("второй опрос не спросил оставшиеся беседы")
	}
	if _, _ = w.hubOf(adminID); len(w.asked()) != 0 {
		t.Fatal("третий опрос спросил Telegram")
	}
}

func TestHubAsksPerChatLimited(t *testing.T) {
	// Опрос хаба большой беседой не отнимает спросы у дверей: о членстве в одной беседе хаб спрашивает Telegram не
	// больше 20 раз в минуту. Двадцать первый в эту минуту идущих не видит (место на месте), через минуту — видит.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.bind(w.place.ID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))
	ids, _ := w.crowd(hubAsksPerChat + 1)
	for _, id := range ids {
		w.tg.set(id, "member")
		w.visit(id, w.place.ID)
		w.memberSince(id, chatID, 7*time.Hour)
	}
	w.tg.take()
	for i, id := range ids[:hubAsksPerChat] {
		if reply, a := w.hubOf(id); len(reply.Live) != 1 {
			t.Fatalf("человек %d: %s — ждали идущую встречу", i+1, a.raw)
		}
	}
	if got := len(w.asked()); got != hubAsksPerChat {
		t.Fatalf("спросов %d, ждали %d", got, hubAsksPerChat)
	}
	last := ids[hubAsksPerChat]
	reply, a := w.hubOf(last)
	if len(reply.Live) != 0 || len(reply.Places) != 1 || len(w.asked()) != 0 {
		t.Fatalf("двадцать первый: %s — ждали место без идущих и без спроса", a.raw)
	}
	w.later(time.Minute)
	if reply, a := w.hubOf(last); len(reply.Live) != 1 || len(w.asked()) != 1 {
		t.Fatalf("через минуту: %s", a.raw)
	}
}

func TestHubWithoutCore(t *testing.T) {
	// Review Focus 4: ядро не отвечает о сидящих (перезапуск; ядро до шага 5 — 404 без кода) — хаб отвечает 200 без
	// «Сейчас идут»: места и друзья на месте, друзья без «где сейчас». В журнал — одно предупреждение на перерыв, а не
	// на каждый опрос. Ядро вернулось — встречи снова идут.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.met(adminID, memberID)
	const warning = "ядро не ответило о сидящих"
	sits := seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))})
	down := func(status int, body string) func(c coreCall) (int, string) {
		return func(c coreCall) (int, string) {
			if c.Path == presencePath {
				return status, body
			}
			return 0, ""
		}
	}
	for name, answer := range map[string]func(c coreCall) (int, string){
		"ядро упало":       down(http.StatusBadGateway, ""),
		"ядро до шага 5":   down(http.StatusNotFound, `{"status":404,"error":"Not Found"}`),
		"ядро не признало": down(http.StatusForbidden, `{"code":"FORBIDDEN","detail":"нет"}`),
	} {
		before := strings.Count(w.log.String(), warning)
		w.core.respond(answer)
		for range 3 {
			reply, a := w.hubOf(adminID)
			if len(reply.Live) != 0 || !slices.Equal(reply.placeIDs(), []string{w.place.ID}) ||
				!reply.Places[0].Meeting || len(reply.Friends) != 1 || reply.Friends[0].Place != nil {
				t.Fatalf("%s: %s — ждали место и друга без «Сейчас идут»", name, a.raw)
			}
		}
		if got := strings.Count(w.log.String(), warning) - before; got != 1 {
			t.Fatalf("%s: предупреждений %d, ждали одно на перерыв", name, got)
		}
		w.core.respond(sits)
		reply, a := w.hubOf(adminID)
		if !slices.Equal(reply.liveIDs(), []string{w.place.ID}) || text(reply.Friends[0].Place) != w.place.ID {
			t.Fatalf("%s: ядро вернулось: %s", name, a.raw)
		}
		w.later(6 * time.Second)
	}
	if journal := w.log.String(); strings.Contains(journal, roomID) {
		t.Fatalf("в журнале номер встречи: %s", journal)
	}
}

func TestHubWithoutPresence(t *testing.T) {
	// Ruling 16: снимков ядра у службы нет (Backend.Presence nil) — как ядро, что не ответило: хаб отвечает без
	// «Сейчас идут», без ошибки и без запросов к ядру.
	w := newWorld(t)
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.met(adminID, memberID)
	w.core.take()
	reply, a := w.hubOf(adminID)
	if len(reply.Live) != 0 || !slices.Equal(reply.placeIDs(), []string{w.place.ID}) || !reply.Places[0].Meeting ||
		len(reply.Friends) != 1 || reply.Friends[0].Place != nil {
		t.Fatalf("без снимков: %s", a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
}

func TestHubWithoutPerson(t *testing.T) {
	// Хаб — человеку с личностью в учёте. Человека нет (стёрт, Cord не открывал) или он в учёте без личности (бота
	// добавлял, Mini App не открывал) — 401 TG_SESSION: Mini App переспросит сессию по initData.
	w := newWorld(t)
	w.visit(adminID, w.place.ID)
	for name, user := range map[string]int64{"без личности": adminID, "нет в учёте": strangerID} {
		a := w.hubGet(sessionAt(user, "", w.clock()))
		if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
			t.Errorf("%s: %d %s, ждали 401 TG_SESSION", name, a.status, a.raw)
		}
		if strings.Contains(a.raw, chatTitle) || a.header.Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %s %v — ждали отказ без мест и без кэша", name, a.raw, a.header)
		}
	}
	// Без сессии и с чужой подписью — тоже TG_SESSION, до учёта.
	for name, auth := range map[string]string{"без сессии": "", "мусор": "Session garbage",
		"initData вместо сессии": opened(annaUser, "")} {
		if a := w.hubGet(auth); a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
			t.Errorf("%s: %d %s, ждали 401 TG_SESSION", name, a.status, a.raw)
		}
	}
	// Хаб только читают.
	r := httptest.NewRequest(http.MethodPost, Prefix+"app/hub", nil)
	r.Header.Set("Authorization", sessionAt(adminID, "", w.clock()))
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST app/hub: %d, ждали 405", rec.Code)
	}
}

func TestHubRevokedSession(t *testing.T) {
	// Review Focus 3: сессия, выданная до «Удалить мои данные», хабу не годится — 401 TG_SESSION, до учёта и ядра;
	// выданная после — годится.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.revoke(adminID, w.clock().Add(10*time.Second))
	w.core.take()
	for name, origin := range map[string]time.Time{"до отзыва": w.clock(),
		"в секунду отзыва": w.clock().Add(10 * time.Second)} {
		a := w.hubGet(sessionAt(adminID, "", origin))
		if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" || strings.Contains(a.raw, chatTitle) {
			t.Errorf("%s: %d %s, ждали 401 TG_SESSION", name, a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("отозванная сессия дошла до ядра: %+v", calls)
	}
	w.later(time.Minute)
	if a := w.hubGet(sessionAt(adminID, "", w.clock())); a.status != http.StatusOK {
		t.Fatalf("сессия после отзыва: %d %s", a.status, a.raw)
	}
}

func TestHubRateLimited(t *testing.T) {
	// Опрос хаба — 240 за 10 минут на человека (раз в 15 с с трёх устройств — 120, с запасом на профиль: Ruling 36):
	// 241-й — 429 TG_RATE_LIMIT с Retry-After; другому человеку это не мешает.
	w := newWorld(t)
	w.cast()
	w.visit(adminID, w.place.ID)
	auth := sessionAt(adminID, "", w.clock())
	for i := range hubsPerPerson {
		if a := w.hubGet(auth); a.status != http.StatusOK {
			t.Fatalf("опрос %d: %d %s", i+1, a.status, a.raw)
		}
	}
	a := w.hubGet(auth)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" ||
		a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("241-й опрос: %d %s %v, ждали 429 TG_RATE_LIMIT с Retry-After", a.status, a.raw, a.header)
	}
	if a := w.hubGet(sessionAt(memberID, "", w.clock())); a.status != http.StatusOK {
		t.Fatalf("другой человек: %d %s", a.status, a.raw)
	}
	// Затем — один опрос в 2,5 с.
	w.later(2500 * time.Millisecond)
	if a := w.hubGet(auth); a.status != http.StatusOK {
		t.Fatalf("через 2,5 с: %d %s", a.status, a.raw)
	}
	if a := w.hubGet(auth); a.status != http.StatusTooManyRequests {
		t.Fatalf("второй опрос через 2,5 с: %d %s, ждали 429", a.status, a.raw)
	}
}

func TestHubFriendIdIsStableAndOpaque(t *testing.T) {
	// Номер друга в ответе — не номер человека в Telegram: первые 16 знаков base64url от HMAC-SHA256 строки
	// «мой номер:номер друга» ключом HKDF «telegram-hub». У того же смотрящего он один и тот же, у другого — иной:
	// по номерам два человека не сверят общих друзей.
	w := newWorld(t)
	w.cast()
	w.met(adminID, strangerID)
	w.met(memberID, strangerID)
	idFor := func(viewer int64) string {
		t.Helper()
		reply, a := w.hubOf(viewer)
		if len(reply.Friends) != 1 || reply.Friends[0].Name != "Вася Пупкин" {
			t.Fatalf("друзья: %s", a.raw)
		}
		return reply.Friends[0].ID
	}
	expected := func(viewer, friend int64) string {
		h := hmac.New(sha256.New, keys.Derive(secret, keys.Hub))
		h.Write([]byte(strconv.FormatInt(viewer, 10) + ":" + strconv.FormatInt(friend, 10)))
		return base64.RawURLEncoding.EncodeToString(h.Sum(nil))[:16]
	}
	anna, again, boris := idFor(adminID), idFor(adminID), idFor(memberID)
	if anna != again || anna != expected(adminID, strangerID) {
		t.Fatalf("номер друга у Анны: %q и %q, ждали %q", anna, again, expected(adminID, strangerID))
	}
	if boris == anna || boris != expected(memberID, strangerID) {
		t.Fatalf("номер того же друга у Бориса: %q (у Анны %q)", boris, anna)
	}
	if !friendShape.MatchString(anna) || strings.Contains(anna, strconv.FormatInt(strangerID, 10)) {
		t.Fatalf("номер друга %q", anna)
	}
}

func TestHubIsQuietInLog(t *testing.T) {
	// Хаб опрашивают раз в 15 с: удачный опрос на уровне Info журнал не пишет вовсе.
	w := newWorld(t)
	w.withPresence()
	w.cast()
	w.visit(adminID, w.place.ID)
	w.bind(w.place.ID)
	w.met(adminID, memberID)
	w.core.respond(seats(map[string]presence.Room{roomID: seated(1, w.hashOf(memberID))}))
	before := w.log.String()
	for range 3 {
		if reply, a := w.hubOf(adminID); len(reply.Live) != 1 {
			t.Fatalf("хаб: %s", a.raw)
		}
	}
	if after := w.log.String(); after != before {
		t.Fatalf("удачный опрос записан в журнал: %s", strings.TrimPrefix(after, before))
	}
}
