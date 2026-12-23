package api

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/pictures"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// Беседа, люди и встречи тестов. Имена и названия — чтобы проверить, что они не уходят в журнал.
const (
	chatID     int64 = -1001234567890
	chatTitle        = "Тайная беседа"
	topicName        = "ДОТА"
	adminID    int64 = 8000000002
	memberID   int64 = 8000000003
	strangerID int64 = 8000000004
	botID      int64 = 8000000001
	botName          = "cord_online_bot"
	doorID     int64 = 42
	roomID           = "0f8fad5b-d9cb-469f-a165-70867728950e"
	newRoomID        = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
	otherRoom        = "16fd2706-8baf-433b-82eb-8c7fada847da"
	// personIP — адрес человека, который шлюз ставит в X-Real-IP.
	personIP = "203.0.113.7"
	// pass — пропуск сеанса из ответа ядра: в журнал службы он не попадает.
	pass = "CRED-do-not-log-4f1c2a9e"
	// miniAppURL — адрес Mini App мира (TELEGRAM_MINIAPP_URL): с его начала строится ссылка гостевого пропуска.
	miniAppURL = "https://cord.example/tg"
)

// Тексты двери: шага 2 (без встречи) и шага 3 (с встречей) — дословно. Встреча места беседы называется как беседа
// (шаг 4а).
const (
	doorWithout = "Cord — встречи, игры и кино этой беседы прямо в Telegram. Кнопка ниже открывает Cord на весь экран."
	doorWith    = "Встреча «Тайная беседа». Кнопка ниже открывает её прямо в Telegram, на весь экран."
)

// meetingDoor — текст двери с встречей title.
func meetingDoor(title string) string {
	return "Встреча «" + title + "». Кнопка ниже открывает её прямо в Telegram, на весь экран."
}

var (
	annaUser = map[string]any{"id": adminID, "first_name": "Анна", "last_name": "Смирнова", "username": "anna",
		"language_code": "ru"}
	borisUser  = map[string]any{"id": memberID, "first_name": "Борис", "language_code": "en"}
	vasyaUser  = map[string]any{"id": strangerID, "first_name": "Вася"}
	uuidFormat = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
)

// admission — ответ ядра «вошёл»: пропуск, снимок встречи.
func admission(room, title string) string {
	return `{"roomId":"` + room + `","participantId":"5b1d7c4e-0000-4000-8000-000000000001","credential":"` +
		pass + `","inviteUrl":"https://cord.online/r/ABCD-EFGH","recoverySeconds":60,"snapshot":{"id":"` + room +
		`","title":"` + title + `","code":"ABCD-EFGH","participants":[]}}`
}

// syncBuffer — журнал теста: пишут обработчики и служба мест.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// fakeTelegram — фальшивый Bot API: getChatMember — по статусу человека из roles (нет в roles — `left`), а если
// статус задан для самой беседы (chats, setIn) — по нему; sendMessage — сообщение с номером из sent (с topicDoorID),
// прочие методы — «да»; refuse — отказ метода. calls — «метод тело».
//
// Для настоящей службы картинок (world.withPictures, шаг 5) он отдаёт и фото людей: getUserProfilePhotos — фото
// человека из photos (нет — фото нет), getFile и сам файл (`/file/bot<токен>/<путь>`; в calls — «file путь»); getChat
// — беседа без фото.
//
// during — что случается, пока служба ждёт ответа метода (один раз на метод): так тест ставит событие точно посреди
// запроса человека — между проверкой отзыва в обёртке и записью в учёт.
type fakeTelegram struct {
	mu     sync.Mutex
	roles  map[int64]string
	chats  map[int64]map[int64]string
	refuse map[string]string
	calls  []string
	sent   int64
	photos map[int64]string
	files  map[string][]byte
	during map[string]func()
	// topics — сколько тем создано (createForumTopic: номер темы — firstTopic + topics); prepared — сколько кнопок
	// выбора беседы подготовлено (savePreparedKeyboardButton).
	topics, prepared int64
}

// firstTopic — номер первой темы, что Telegram вернёт на createForumTopic.
const firstTopic int64 = 500

// photo — у человека в Telegram фото unique с байтами data (одного размера, 320 точек).
func (f *fakeTelegram) photo(user int64, unique string, data []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.photos == nil {
		f.photos, f.files = map[int64]string{}, map[string][]byte{}
	}
	f.photos[user] = unique
	f.files[photoPath(unique)] = data
}

// noPhoto — фото у человека в Telegram больше нет.
func (f *fakeTelegram) noPhoto(user int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.photos, user)
}

// while — пока служба ждёт ответа метода method, случается do (один раз).
func (f *fakeTelegram) while(method string, do func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.during == nil {
		f.during = map[string]func(){}
	}
	f.during[method] = do
}

// photoID, photoPath — file_id и путь файла фото unique у подменного Telegram.
func photoID(unique string) string   { return "AgACAgIAAxkB-" + unique }
func photoPath(unique string) string { return "photos/file_" + unique + ".jpg" }

// topicDoorID — номер первого сообщения, что Telegram вернёт на sendMessage: дверь темы.
const topicDoorID int64 = 100

func (f *fakeTelegram) serve(w http.ResponseWriter, r *http.Request) {
	if file, ok := strings.CutPrefix(r.URL.Path, "/file/bot"+webapptest.Token+"/"); ok {
		f.mu.Lock()
		f.calls = append(f.calls, "file "+file)
		data, found := f.files[file]
		f.mu.Unlock()
		if !found {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(data)
		return
	}
	method := path.Base(r.URL.Path)
	raw, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.calls = append(f.calls, method+" "+string(raw))
	meanwhile := f.during[method]
	delete(f.during, method)
	f.mu.Unlock()
	if meanwhile != nil {
		meanwhile()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if refusal := f.refuse[method]; refusal != "" {
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(refusal), &code)
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, refusal)
		return
	}
	if method == "getChatMember" {
		var params struct {
			ChatID int64 `json:"chat_id"`
			UserID int64 `json:"user_id"`
		}
		_ = json.Unmarshal(raw, &params)
		status := f.chats[params.ChatID][params.UserID]
		if status == "" {
			status = f.roles[params.UserID]
		}
		if status == "" {
			status = "left"
		}
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"status":%q,"user":{"id":%d,"is_bot":false,"first_name":"X"}}}`,
			status, params.UserID)
		return
	}
	if method == "sendMessage" {
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"message_id":%d,"date":1,"chat":{"id":%d,"type":"supergroup"}}}`,
			topicDoorID+f.sent, chatID)
		f.sent++
		return
	}
	switch method {
	case "sendPhoto":
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"message_id":%d,"date":1,"chat":{"id":%d,"type":"supergroup"},`+
			`"photo":[{"file_id":"small"},{"file_id":"card-file"}]}}`, topicDoorID+f.sent, chatID)
		f.sent++
		return
	case "createForumTopic":
		var params struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(raw, &params)
		thread := firstTopic + f.topics
		f.topics++
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"message_thread_id":%d,"name":%q,"icon_color":7322096}}`,
			thread, params.Name)
		return
	case "savePreparedKeyboardButton":
		f.prepared++
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"id":"prepared-%d"}}`, f.prepared)
		return
	case "getUserProfilePhotos":
		var params struct {
			UserID int64 `json:"user_id"`
		}
		_ = json.Unmarshal(raw, &params)
		unique, ok := f.photos[params.UserID]
		if !ok {
			_, _ = io.WriteString(w, `{"ok":true,"result":{"total_count":0,"photos":[]}}`)
			return
		}
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"total_count":1,"photos":[[{"file_id":%q,"file_unique_id":%q,`+
			`"width":320,"height":320,"file_size":%d}]]}}`, photoID(unique), unique, len(f.files[photoPath(unique)]))
		return
	case "getFile":
		var params struct {
			FileID string `json:"file_id"`
		}
		_ = json.Unmarshal(raw, &params)
		for _, unique := range f.photos {
			if photoID(unique) == params.FileID {
				_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"file_id":%q,"file_unique_id":%q,"file_size":%d,`+
					`"file_path":%q}}`, params.FileID, unique, len(f.files[photoPath(unique)]), photoPath(unique))
				return
			}
		}
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: invalid file_id"}`)
		return
	case "getChat":
		var params struct {
			ChatID int64 `json:"chat_id"`
		}
		_ = json.Unmarshal(raw, &params)
		_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"id":%d,"type":"supergroup","title":"Беседа"}}`, params.ChatID)
		return
	}
	_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
}

// take — вызовы Bot API с прошлого take, только методы из only (пусто — все).
func (f *fakeTelegram) take(only ...string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, call := range f.calls {
		method, _, _ := strings.Cut(call, " ")
		if len(only) == 0 || slices.Contains(only, method) {
			out = append(out, call)
		}
	}
	f.calls = nil
	return out
}

func (f *fakeTelegram) set(user int64, status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.roles[user] = status
}

// setIn — статус человека в одной беседе chat (в прочих — как в roles); пустой — снова как в roles.
func (f *fakeTelegram) setIn(chat, user int64, status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.chats == nil {
		f.chats = map[int64]map[int64]string{}
	}
	if f.chats[chat] == nil {
		f.chats[chat] = map[int64]string{}
	}
	f.chats[chat][user] = status
}

// coreCall — запрос службы к ядру.
type coreCall struct {
	Method, Path string
	Header       http.Header
	Raw          string
	Body         map[string]any
}

// fakeCore — фальшивое ядро: запоминает запросы; answer решает ответ (nil — Admission новой встречи на создание и
// привязанной — на вход).
type fakeCore struct {
	mu     sync.Mutex
	calls  []coreCall
	answer func(c coreCall) (int, string)
}

func (f *fakeCore) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	c := coreCall{Method: r.Method, Path: r.URL.Path, Header: r.Header.Clone(), Raw: string(raw)}
	_ = json.Unmarshal(raw, &c.Body)
	f.mu.Lock()
	f.calls = append(f.calls, c)
	answer := f.answer
	f.mu.Unlock()
	status, body := 0, ""
	if answer != nil {
		status, body = answer(c)
	}
	if status == 0 {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/internal/telegram/rooms":
			title, _ := c.Body["title"].(string)
			status, body = http.StatusOK, admission(newRoomID, title)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/enter"):
			room := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/internal/telegram/rooms/"), "/enter")
			status, body = http.StatusOK, admission(room, "Планёрка")
		default:
			status = http.StatusNoContent
		}
	}
	if status >= 400 {
		w.Header().Set("Content-Type", "application/problem+json")
	} else if body != "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func (f *fakeCore) take() []coreCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	calls := f.calls
	f.calls = nil
	return calls
}

func (f *fakeCore) respond(answer func(c coreCall) (int, string)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answer = answer
}

// fakePictures — подменные картинки (pictures.Service): ключ действующей картинки по номеру человека, по номеру
// беседы (ChatOpened — открытие места) и по номеру эмодзи (нет — пусто); asked — о ком из людей спрашивали, places —
// о каких беседах («chat номер отпечаток») и эмодзи.
type fakePictures struct {
	mu     sync.Mutex
	keys   map[int64]string
	chats  map[int64]string
	emoji  map[string]string
	asked  []int64
	places []string
}

func (p *fakePictures) ChatOpened(_ context.Context, chat store.Chat) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.places = append(p.places, "chat "+strconv.FormatInt(chat.ID, 10)+" "+chat.PhotoFileUniqueID)
	return p.chats[chat.ID]
}

func (p *fakePictures) Emoji(_ context.Context, customEmojiID string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.places = append(p.places, "emoji "+customEmojiID)
	return p.emoji[customEmojiID]
}

// placeAsks — о каких беседах и эмодзи спрашивали с прошлого placeAsks.
func (p *fakePictures) placeAsks() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	asked := p.places
	p.places = nil
	return asked
}

func (p *fakePictures) Person(_ context.Context, userID int64) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.asked = append(p.asked, userID)
	return p.keys[userID]
}

// set — у человека картинка key (пусто — нет).
func (p *fakePictures) set(userID int64, key string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.keys[userID] = key
}

// withPictures — картинки мира отныне настоящие (pictures.Service над подменным Bot API и учётом мира, часы — мира),
// а не подменные: так проверяется то, что читает учёт картинок, — своя картинка перед фото Telegram, возврат фото,
// адрес картинки во встрече (Ruling 6 шага 5). Служба работает до конца теста: он останавливает её и ждёт добычи.
func (w *world) withPictures() {
	w.t.Helper()
	service := pictures.New(w.bot, w.st, w.clock, slog.New(slog.NewJSONHandler(w.log, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		service.Run(ctx)
	}()
	w.t.Cleanup(func() {
		cancel()
		<-done
	})
	b := *w.api.backend.Load()
	b.Pictures = service
	w.api.Attach(&b)
}

// take — о ком спрашивали с прошлого take.
func (p *fakePictures) take() []int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	asked := p.asked
	p.asked = nil
	return asked
}

// world — служба с базой, фальшивыми Telegram и ядром: беседа «Тайная беседа», где Анна — админ (она и добавила
// бота), Борис — участник, Вася — посторонний; место всей беседы с закреплённой дверью без встречи; картинки людей —
// подменные, и ни у кого их нет, пока тест не задаст. Часы службы стоят на now, пока тест их не сдвинет (later). Хаб
// по настройкам (Options.Hub) не открыт никому, пока тест не назовёт проверяющих (tester).
type world struct {
	t        *testing.T
	api      *API
	st       *store.Store
	address  string
	log      *syncBuffer
	tg       *fakeTelegram
	core     *fakeCore
	pictures *fakePictures
	// doors — служба мест мира: двери и названия встреч (Observe — события бесед, как их отдаёт опрос).
	doors *places.Service
	// bot — клиент подменного Bot API: им же ходит настоящая служба картинок (withPictures).
	bot     *botapi.Client
	place   store.Place
	elapsed atomic.Int64
	// testers — кому хаб открыт по настройкам (Options.Hub).
	testers sync.Map
	// options — настройки API мира: с ними же тест поднимает службу заново (restart, passes_test.go).
	options Options
}

// tester — людям ids хаб открыт по настройкам: они проверяющие до запуска (Options.Hub).
func (w *world) tester(ids ...int64) {
	for _, id := range ids {
		w.testers.Store(id, true)
	}
}

// clock — часы службы в тесте: now и сколько прошло (later).
func (w *world) clock() time.Time { return now.Add(time.Duration(w.elapsed.Load())) }

// later — на часах службы прошло ещё d (кэш членства, срок сессии и initData — по ним).
func (w *world) later(d time.Duration) { w.elapsed.Add(int64(d)) }

func newWorld(t *testing.T) *world {
	t.Helper()
	w := &world{t: t, log: &syncBuffer{}, core: &fakeCore{}, pictures: &fakePictures{keys: map[int64]string{},
		chats: map[int64]string{}, emoji: map[string]string{}},
		tg: &fakeTelegram{roles: map[int64]string{adminID: "administrator", memberID: "member"},
			refuse: map[string]string{}}}
	w.address = storetest.Database(t)
	st, err := store.Open(t.Context(), w.address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	w.st = st
	ctx := t.Context()
	if err := st.UpsertPerson(ctx, store.Person{UserID: adminID, FirstName: "Анна", LanguageCode: "ru"}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertChat(ctx, store.Chat{ID: chatID, Type: "supergroup", Title: chatTitle, IsForum: true,
		Status: store.ChatActive, BotStatus: "administrator", CanPin: true, AddedBy: adminID}); err != nil {
		t.Fatal(err)
	}
	w.place, _, err = st.EnsurePlace(ctx, chatID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetDoor(ctx, w.place.ID, store.Door{MessageID: doorID, Pinned: true}); err != nil {
		t.Fatal(err)
	}

	telegram := httptest.NewServer(http.HandlerFunc(w.tg.serve))
	t.Cleanup(telegram.Close)
	kernel := httptest.NewServer(http.HandlerFunc(w.core.serve))
	t.Cleanup(kernel.Close)
	log := slog.New(slog.NewJSONHandler(w.log, nil))
	bot := botapi.New(telegram.URL, webapptest.Token, telegram.Client())
	w.bot = bot
	w.options = Options{BotToken: config.Secret(webapptest.Token), InternalSecret: config.Secret(secret),
		Now: w.clock, Log: log, Hub: func(id int64) bool { _, ok := w.testers.Load(id); return ok },
		MiniAppURL: miniAppURL}
	w.api = New(w.options)
	w.api.retryPause = time.Millisecond
	kernelClient := core.New(kernel.URL, secret, kernel.Client())
	w.doors = places.New(bot, st, botapi.User{ID: botID, IsBot: true, Username: botName}, log)
	w.doors.Rooms(kernelClient)
	w.doors.Cards(cards.New(bot, st))
	w.api.Attach(&Backend{Store: st, Core: kernelClient, Members: webapp.NewMemberships(bot, w.clock),
		Doors: w.doors, Pictures: w.pictures, Bot: bot})
	return w
}

// answer — ответ API: статус, тело как есть и разобранное.
type answer struct {
	status int
	header http.Header
	raw    string
	body   map[string]any
}

func (a answer) code() string { s, _ := a.body["code"].(string); return s }

// request — запрос к API через шлюз (секрет шлюза и адрес человека); gateway false — мимо шлюза.
func (w *world) request(route, auth string, body string, gateway bool) answer {
	w.t.Helper()
	return w.requestFrom(route, auth, strings.NewReader(body), gateway)
}

// requestFrom — как request, но тело — из body (тест видит, читалось ли оно).
func (w *world) requestFrom(route, auth string, body io.Reader, gateway bool) answer {
	w.t.Helper()
	r := httptest.NewRequest(http.MethodPost, Prefix+route, body)
	if auth != "" {
		r.Header.Set("Authorization", auth)
	}
	if gateway {
		r.Header.Set("X-Internal-Secret", secret)
		r.Header.Set("X-Real-IP", personIP)
	}
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	a := answer{status: rec.Code, header: rec.Header(), raw: rec.Body.String()}
	_ = json.Unmarshal(rec.Body.Bytes(), &a.body)
	return a
}

// opened — `tma <initData>` человека user, открывшего дверь места startParam минуту назад.
func opened(user map[string]any, startParam string) string {
	return "tma " + webapptest.Door(webapptest.Token, now.Add(-time.Minute), user, startParam)
}

// open — сессия человека user на месте placeID через app/session; ответ должен быть 200.
func (w *world) open(user map[string]any, placeID string) (string, answer) {
	w.t.Helper()
	a := w.request("app/session", opened(user, placeID), "", true)
	if a.status != http.StatusOK {
		w.t.Fatalf("сессия: %d %s", a.status, a.raw)
	}
	token, _ := a.body["session"].(string)
	return "Session " + token, a
}

// bind — встреча roomID привязана к месту и названа так, как служба называет встречу места (places.Title: тема,
// иначе беседа); дверь места беседы её уже называет.
func (w *world) bind(placeID string) {
	w.t.Helper()
	w.bindAs(placeID, roomID, w.titleOf(placeID))
}

// bindAs — встреча room с названием title привязана к месту; дверь места беседы её уже называет.
func (w *world) bindAs(placeID, room, title string) {
	w.t.Helper()
	if _, err := w.st.Bind(w.t.Context(), store.Binding{PlaceID: placeID, RoomID: room, Title: title,
		Method: store.BoundCreated, BoundBy: adminID}); err != nil {
		w.t.Fatal(err)
	}
	if placeID == w.place.ID {
		if err := w.st.SetDoor(w.t.Context(), placeID, store.Door{MessageID: doorID, Pinned: true,
			Title: title}); err != nil {
			w.t.Fatal(err)
		}
	}
}

// titleOf — название встречи места placeID по учёту: имя темы, иначе название беседы (places.Title).
func (w *world) titleOf(placeID string) string {
	w.t.Helper()
	ctx := w.t.Context()
	place, _, err := w.st.PlaceByID(ctx, placeID)
	if err != nil {
		w.t.Fatal(err)
	}
	chat, _, err := w.st.ChatByID(ctx, place.ChatID)
	if err != nil {
		w.t.Fatal(err)
	}
	topic, _, err := w.st.Topic(ctx, place.ChatID, place.ThreadID)
	if err != nil {
		w.t.Fatal(err)
	}
	return places.Title(topic.Name, chat.Title)
}

// identity — личность человека из базы в base64url (так её видит ядро).
func (w *world) identity(user int64) string {
	w.t.Helper()
	_, identity, found, err := w.st.Identity(w.t.Context(), user)
	if err != nil || !found {
		w.t.Fatalf("личность %d: %v, найдена %v", user, err, found)
	}
	return base64.RawURLEncoding.EncodeToString(identity)
}

// editDoorCall — ожидаемая правка двери места: текст и кнопка «Открыть Cord» на место (набора эмодзи нет).
func editDoorCall(placeID, text string) string {
	params := map[string]any{"chat_id": chatID, "message_id": doorID, "text": text,
		"reply_markup": map[string]any{"inline_keyboard": [][]any{{map[string]any{"text": "Открыть Cord",
			"url": places.StartURL(botName, placeID), "style": "primary"}}}},
		"link_preview_options": map[string]any{"is_disabled": true}}
	raw, _ := json.Marshal(params)
	return "editMessageText " + canonical(string(raw))
}

// canonical — JSON с ключами по алфавиту, без замены `&`: так тела сравниваются строкой.
func canonical(raw string) string {
	var value any
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return raw
	}
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	return strings.TrimSuffix(out.String(), "\n")
}

// edits — правки двери, что служба послала в Telegram (тела — канонически).
func (w *world) edits() []string {
	var out []string
	for _, call := range w.tg.take("editMessageText") {
		method, body, _ := strings.Cut(call, " ")
		out = append(out, method+" "+canonical(body))
	}
	return out
}

func TestSessionFromDoor(t *testing.T) {
	w := newWorld(t)
	token, a := w.open(annaUser, w.place.ID)
	want := map[string]any{
		"session": a.body["session"],
		"user":    map[string]any{"name": "Анна Смирнова", "language": "ru", "avatar": nil},
		"place": map[string]any{"id": w.place.ID, "chatTitle": chatTitle, "topicName": nil, "topic": false,
			"picture": nil, "emoji": nil},
		"role":    "admin",
		"meeting": nil,
	}
	if canonical(a.raw) != canonical(mustJSON(want)) {
		t.Fatalf("ответ сессии:\n%s\nждали:\n%s", canonical(a.raw), canonical(mustJSON(want)))
	}
	// Сессия — к человеку и месту, на 12 ч; выдана сейчас (по initData): продления считают 7 суток от неё.
	s, err := webapp.Verify(keys.Derive(secret, keys.Session), strings.TrimPrefix(token, "Session "), now)
	if err != nil || s.UserID != adminID || s.PlaceID != w.place.ID || !s.Exp.Equal(now.Add(webapp.SessionTTL)) ||
		!s.Origin.Equal(now) {
		t.Fatalf("сессия = %+v, %v", s, err)
	}
	// Человек и его личность — в учёте; имя, @username и язык — из initData.
	person, identity, found, err := w.st.Identity(t.Context(), adminID)
	if err != nil || !found || len(identity) != 32 || person.LastName != "Смирнова" || person.Username != "anna" {
		t.Fatalf("человек = %+v, личность %d байт, %v, %v", person, len(identity), found, err)
	}

	// У места есть встреча: участник её видит — номер и название; роль — участник; тема — по имени.
	w.bind(w.place.ID)
	_, a = w.open(borisUser, w.place.ID)
	if a.body["role"] != "member" || canonical(mustJSON(a.body["meeting"])) !=
		canonical(`{"roomId":"`+roomID+`","title":"`+chatTitle+`"}`) {
		t.Fatalf("участник: %s", a.raw)
	}
	if user := a.body["user"].(map[string]any); user["name"] != "Борис" || user["language"] != "en" {
		t.Fatalf("человек: %v", user)
	}
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	topic, _, err := w.st.EnsurePlace(t.Context(), chatID, 7)
	if err != nil {
		t.Fatal(err)
	}
	_, a = w.open(borisUser, topic.ID)
	if got := canonical(mustJSON(a.body["place"])); got != canonical(mustJSON(map[string]any{"id": topic.ID,
		"chatTitle": chatTitle, "topicName": topicName, "topic": true, "picture": nil, "emoji": nil})) ||
		a.body["meeting"] != nil {
		t.Fatalf("тема: %s", a.raw)
	}
	// Ядро о сессиях не знает.
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("сессия ходила в ядро: %+v", calls)
	}
}

func mustJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(raw)
}

func TestSessionHubForTester(t *testing.T) {
	// Mini App открыт не дверью (из лички, меню бота) проверяющим: хаб ему открыт — человек и его личность заводятся в
	// учёте (имя, @username и язык — из initData), в ответе — путь его картинки и hub: true. Сессия — только к
	// человеку: места, роли и встречи нет, членство не спрашивается, посещений нет.
	w := newWorld(t)
	w.tester(strangerID)
	w.pictures.set(strangerID, borisPicture)
	user := map[string]any{"id": strangerID, "first_name": "Вася", "last_name": "Пупкин", "username": "vasya",
		"language_code": "ru"}
	token, a := w.open(user, "")
	want := `{"hub":true,"meeting":null,"place":null,"role":null,"session":"` + strings.TrimPrefix(token, "Session ") +
		`","user":{"avatar":"/api/v1/telegram/media/` + borisPicture + `","language":"ru","name":"Вася Пупкин"}}`
	if canonical(a.raw) != want {
		t.Fatalf("ответ:\n%s\nждали:\n%s", canonical(a.raw), want)
	}
	s, err := webapp.Verify(keys.Derive(secret, keys.Session), strings.TrimPrefix(token, "Session "), now)
	if err != nil || s.UserID != strangerID || s.PlaceID != "" || !s.Origin.Equal(now) ||
		!s.Exp.Equal(now.Add(webapp.SessionTTL)) {
		t.Fatalf("сессия = %+v, %v", s, err)
	}
	person, identity, found, err := w.st.Identity(t.Context(), strangerID)
	if err != nil || !found || len(identity) != store.IdentitySize || person.FirstName != "Вася" ||
		person.LastName != "Пупкин" || person.Username != "vasya" || person.LanguageCode != "ru" {
		t.Fatalf("человек = %+v, личность %d байт, %v, %v", person, len(identity), found, err)
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{strangerID}) {
		t.Fatalf("картинку спросили у %v, ждали самого человека", asked)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("членство без места: %v", calls)
	}
	if n := w.visits(strangerID); n != 0 {
		t.Fatalf("посещений %d, ждали ни одного: место не открывали", n)
	}
	// Картинки у человека нет — null; открыл ещё раз — человек тот же: личность прежняя.
	w.pictures.set(strangerID, "")
	_, a = w.open(user, "")
	if got := userOf(a); got != `{"avatar":null,"language":"ru","name":"Вася Пупкин"}` || a.body["hub"] != true {
		t.Fatalf("без картинки: %s", a.raw)
	}
	if _, again, _, err := w.st.Identity(t.Context(), strangerID); err != nil || !bytes.Equal(again, identity) {
		t.Fatalf("личность сменилась при втором открытии: %v", err)
	}
	// С такой сессией войти некуда: место выбирает app/place.
	for _, route := range []string{"app/enter", "app/places/current/meeting"} {
		if a := w.request(route, token, "{}", true); a.status != http.StatusNotFound || a.code() != "TG_PLACE_UNKNOWN" {
			t.Fatalf("%s без места: %d %s", route, a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("сессия хаба ходила в ядро: %+v", calls)
	}
}

func TestSessionHubClosedForStranger(t *testing.T) {
	// Mini App открыт не дверью тем, кому хаб не открыт (не проверяющий и Cord дверью беседы не открывал): прежний
	// ответ — экран «Откройте Cord из беседы» — с hub: false. Человек в учёт не пишется, картинка не спрашивается,
	// членство тоже.
	w := newWorld(t)
	w.tester(memberID) // чужой допуск постороннему хаб не открывает
	w.pictures.set(strangerID, borisPicture)
	token, a := w.open(vasyaUser, "")
	want := `{"hub":false,"meeting":null,"place":null,"role":null,"session":"` + strings.TrimPrefix(token, "Session ") +
		`","user":{"avatar":null,"language":"","name":"Вася"}}`
	if canonical(a.raw) != want {
		t.Fatalf("ответ:\n%s\nждали:\n%s", canonical(a.raw), want)
	}
	s, err := webapp.Verify(keys.Derive(secret, keys.Session), strings.TrimPrefix(token, "Session "), now)
	if err != nil || s.UserID != strangerID || s.PlaceID != "" {
		t.Fatalf("сессия = %+v, %v", s, err)
	}
	if _, found, err := w.st.Person(t.Context(), strangerID); err != nil || found {
		t.Fatalf("посторонний записан в учёт: %v, %v", found, err)
	}
	if asked := w.pictures.take(); len(asked) != 0 {
		t.Fatalf("у постороннего спросили картинку: %v", asked)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("членство без места: %v", calls)
	}
	// Анну служба знает (она добавила бота), но Cord дверью она не открывала: личности нет — хаб закрыт, и личность
	// не заводится.
	_, a = w.open(annaUser, "")
	if a.body["hub"] != false || userOf(a) != `{"avatar":null,"language":"ru","name":"Анна Смирнова"}` {
		t.Fatalf("в учёте без личности: %s", a.raw)
	}
	if _, _, found, err := w.st.Identity(t.Context(), adminID); err != nil || found {
		t.Fatalf("личность заведена при закрытом хабе: %v, %v", found, err)
	}
	// С такой сессией войти некуда, и место ею не выбрать: личности нет.
	for _, route := range []string{"app/enter", "app/places/current/meeting"} {
		if a := w.request(route, token, "{}", true); a.status != http.StatusNotFound || a.code() != "TG_PLACE_UNKNOWN" {
			t.Fatalf("%s без места: %d %s", route, a.status, a.raw)
		}
	}
	if a := w.request("app/place", token, placeBody(w.place.ID), true); a.status != http.StatusUnauthorized ||
		a.code() != "TG_SESSION" {
		t.Fatalf("место сессией без личности: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	if n := w.visits(strangerID); n != 0 {
		t.Fatalf("посещений %d", n)
	}
}

func TestSessionHubForKnownPerson(t *testing.T) {
	// Не проверяющий, но Cord дверью беседы уже открывал (в учёте с личностью): хаб ему открыт. Имя, @username и
	// язык — последние из initData; личность прежняя; посещений открытие хаба не пишет.
	w := newWorld(t)
	w.pictures.set(memberID, borisPicture)
	w.open(borisUser, w.place.ID)
	identity := w.identity(memberID)
	w.pictures.take()
	w.tg.take()
	renamed := map[string]any{"id": memberID, "first_name": "Боб", "username": "bob", "language_code": "ru"}
	token, a := w.open(renamed, "")
	want := `{"hub":true,"meeting":null,"place":null,"role":null,"session":"` + strings.TrimPrefix(token, "Session ") +
		`","user":{"avatar":"/api/v1/telegram/media/` + borisPicture + `","language":"ru","name":"Боб"}}`
	if canonical(a.raw) != want {
		t.Fatalf("ответ:\n%s\nждали:\n%s", canonical(a.raw), want)
	}
	person, _, found, err := w.st.Identity(t.Context(), memberID)
	if err != nil || !found || person.FirstName != "Боб" || person.Username != "bob" || person.LanguageCode != "ru" {
		t.Fatalf("человек = %+v, %v, %v", person, found, err)
	}
	if got := w.identity(memberID); got != identity {
		t.Fatal("личность сменилась при открытии хаба")
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{memberID}) {
		t.Fatalf("картинку спросили у %v", asked)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("членство без места: %v", calls)
	}
	if n := w.visits(memberID); n != 1 {
		t.Fatalf("посещений %d, ждали одно (дверь беседы)", n)
	}
}

func TestSessionUnknownPlace(t *testing.T) {
	w := newWorld(t)
	for _, c := range []struct {
		name, place string
		status      int
		code        string
	}{
		{"номера нет", "pZZZZZZZZZZZZZZZZZZZZZZ", 404, "TG_PLACE_UNKNOWN"},
		// `k` и 22 знака — длинный код привязки (шаг 4б): с ним — ответ хаба (TestSessionWithCodeStartParam).
		{"не номер места", "x" + strings.Repeat("A", 22), 404, "TG_PLACE_UNKNOWN"},
	} {
		a := w.request("app/session", opened(annaUser, c.place), "", true)
		if a.status != c.status || a.code() != c.code {
			t.Errorf("%s: %d %s, ждали %d %s", c.name, a.status, a.raw, c.status, c.code)
		}
	}
	// Бота удалили из беседы — место ушло; бота убрали так, что учёт ещё не знает (Telegram ответил 403), — тоже.
	w.tg.refuse["getChatMember"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the ` +
		`supergroup chat"}`
	if a := w.request("app/session", opened(annaUser, w.place.ID), "", true); a.status != http.StatusGone ||
		a.code() != "TG_PLACE_GONE" {
		t.Fatalf("бот убран, учёт не знает: %d %s", a.status, a.raw)
	}
	delete(w.tg.refuse, "getChatMember")
	if err := w.st.MarkChatLeft(t.Context(), chatID); err != nil {
		t.Fatal(err)
	}
	if a := w.request("app/session", opened(annaUser, w.place.ID), "", true); a.status != http.StatusGone ||
		a.code() != "TG_PLACE_GONE" {
		t.Fatalf("беседа ушла: %d %s", a.status, a.raw)
	}
	// Ни в одном отказе нет названий.
	if strings.Contains(w.log.String(), chatTitle) {
		t.Fatalf("название беседы в журнале: %s", w.log.String())
	}
}

func TestEnterNotMember(t *testing.T) {
	// Review Focus 1: пересланная дверь у не-участника — TG_NOT_MEMBER без названия встречи и номера, ядро о попытке
	// не знает. Человек вышел из беседы после сессии — то же при входе.
	w := newWorld(t)
	w.bind(w.place.ID)
	a := w.request("app/session", opened(vasyaUser, w.place.ID), "", true)
	if a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("сессия не-участника: %d %s", a.status, a.raw)
	}
	if strings.Contains(a.raw, "Планёрка") || strings.Contains(a.raw, roomID) || strings.Contains(a.raw, chatTitle) {
		t.Fatalf("отказ раскрывает встречу или беседу: %s", a.raw)
	}

	token := "Session " + sessionFor(webapp.Session{UserID: strangerID, PlaceID: w.place.ID,
		Exp: now.Add(time.Hour)})
	a = w.request("app/enter", token, "{}", true)
	if a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("вход не-участника: %d %s", a.status, a.raw)
	}
	if strings.Contains(a.raw, "Планёрка") || strings.Contains(a.raw, roomID) {
		t.Fatalf("отказ раскрывает встречу: %s", a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро узнало о попытке: %+v", calls)
	}
}

func TestJoinedChatEntersAtOnce(t *testing.T) {
	// Пересланная дверь: не-участник видит «Только для участников», вступает в беседу и жмёт ту же дверь — сессия и
	// вход проходят сразу (часы службы стоят: никаких пяти минут), «никто» служба не запоминает.
	w := newWorld(t)
	w.bind(w.place.ID)
	if a := w.request("app/session", opened(vasyaUser, w.place.ID), "", true); a.status != http.StatusForbidden ||
		a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("сессия не-участника: %d %s", a.status, a.raw)
	}
	w.tg.set(strangerID, "member")
	token, a := w.open(vasyaUser, w.place.ID)
	if a.body["role"] != "member" {
		t.Fatalf("сессия вступившего: %s", a.raw)
	}
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход вступившего: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 1 {
		t.Fatalf("запросов к ядру %d, ждали 1", len(calls))
	}
}

func TestEnterBound(t *testing.T) {
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusOK || a.raw != admission(roomID, "Планёрка") {
		t.Fatalf("вход: %d\n%s\nждали Admission ядра как есть", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 1 {
		t.Fatalf("запросов к ядру %d, ждали 1", len(calls))
	}
	c := calls[0]
	if c.Method != http.MethodPost || c.Path != "/internal/telegram/rooms/"+roomID+"/enter" {
		t.Fatalf("запрос %s %s", c.Method, c.Path)
	}
	command, _ := c.Body["commandId"].(string)
	if !uuidFormat.MatchString(command) {
		t.Fatalf("commandId %q — не UUID", command)
	}
	want := `{"admit":true,"commandId":"` + command + `","identity":"` + w.identity(adminID) +
		`","name":"Анна Смирнова"}`
	if canonical(c.Raw) != want {
		t.Fatalf("тело запроса к ядру:\n%s\nждали:\n%s", canonical(c.Raw), want)
	}
	if len(w.identity(adminID)) != 43 {
		t.Fatalf("личность %q — не 43 знака base64url", w.identity(adminID))
	}
	wantHeaders(t, c.Header)

	// «Выйти оттуда и войти сюда»: leave из тела уходит ядру; commandId — новый на новый запрос.
	a = w.request("app/enter", token, `{"leave":"`+otherRoom+`"}`, true)
	if a.status != http.StatusOK {
		t.Fatalf("вход с leave: %d %s", a.status, a.raw)
	}
	c = w.core.take()[0]
	if c.Body["leave"] != otherRoom || c.Body["commandId"] == command {
		t.Fatalf("вход с leave: тело %s", c.Raw)
	}
	// Мусор в теле — отказ без похода в ядро.
	for _, body := range []string{`{"leave":"не-uuid"}`, `{"leave":7}`, `[`, `{"leave":"` + otherRoom + `"}x`} {
		if a := w.request("app/enter", token, body, true); a.status != http.StatusBadRequest ||
			a.code() != "INVALID_REQUEST" {
			t.Fatalf("тело %s: %d %s", body, a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("мусор ушёл в ядро: %d", len(calls))
	}
	// Пустое тело — как {}.
	if a := w.request("app/enter", token, "", true); a.status != http.StatusOK {
		t.Fatalf("пустое тело: %d %s", a.status, a.raw)
	}
}

// wantHeaders — заголовки двери личности: адрес человека, клиент, ключ службы; ни секрета шлюза, ни сессии, ни
// профиля устройства.
func wantHeaders(t *testing.T, h http.Header) {
	t.Helper()
	if got := h.Values("X-Real-IP"); !slices.Equal(got, []string{personIP}) {
		t.Errorf("X-Real-IP %v, ждали %s", got, personIP)
	}
	if got := h.Values("X-Cord-Client"); !slices.Equal(got, []string{"telegram"}) {
		t.Errorf("X-Cord-Client %v, ждали telegram", got)
	}
	if got := h.Get("X-Service-Secret"); got != keys.Text(secret, keys.Service) {
		t.Errorf("X-Service-Secret %q — не ключ службы", got)
	}
	for _, name := range []string{"X-Internal-Secret", "Authorization", "X-Cord-Profile", "X-Cord-Actor"} {
		if h.Get(name) != "" {
			t.Errorf("к ядру ушёл %s", name)
		}
	}
}

func TestEnterWithoutAddressNeverReachesCore(t *testing.T) {
	// Двери личности в ядре считают пределы по адресу человека: вызов без него — у всех людей Telegram одна корзина.
	// Адреса нет (запрос мимо шлюза или шлюз не доказал себя) — отказ, и ядро о нём не знает.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	for name, headers := range map[string][]string{
		"мимо шлюза":   nil,
		"чужой секрет": {"X-Internal-Secret: forged", "X-Real-IP: " + personIP},
		"без адреса":   {"X-Internal-Secret: " + secret},
	} {
		for _, route := range []string{"app/enter", "app/places/current/meeting"} {
			r := httptest.NewRequest(http.MethodPost, Prefix+route, strings.NewReader("{}"))
			r.Header.Set("Authorization", token)
			for _, header := range headers {
				name, value, _ := strings.Cut(header, ": ")
				r.Header.Set(name, value)
			}
			rec := httptest.NewRecorder()
			w.api.ServeHTTP(rec, r)
			var p problem
			_ = json.Unmarshal(rec.Body.Bytes(), &p)
			if rec.Code != http.StatusServiceUnavailable || p.Code != "TG_OFF" {
				t.Errorf("%s, %s: %d %+v, ждали 503 TG_OFF", name, route, rec.Code, p)
			}
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("вызов без адреса ушёл в ядро: %+v", calls)
	}
}

func TestEnterNoMeeting(t *testing.T) {
	w := newWorld(t)
	token, _ := w.open(borisUser, w.place.ID)
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusNotFound || a.code() != "TG_NO_MEETING" {
		t.Fatalf("вход без встречи: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро спрошено: %d", len(calls))
	}
}

func TestEnterMeetingGone(t *testing.T) {
	// Встречу удалили в ядре: привязка снята (room_gone), дверь — снова без встречи, человеку — TG_MEETING_GONE.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.tg.take()
	// 404 не про встречу (путь не тот: ядро откатили на образ без дверей личности) — привязка цела.
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusNotFound, `{"status":404,"code":"NOT_FOUND","detail":"Нет такого пути"}`
	})
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusNotFound || a.code() != "NOT_FOUND" {
		t.Fatalf("404 не про встречу: %d %s", a.status, a.raw)
	}
	if _, found, _ := w.st.ActiveBinding(t.Context(), w.place.ID); !found {
		t.Fatal("привязка снята по 404 не про встречу")
	}
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusNotFound, `{"status":404,"code":"ROOM_NOT_FOUND","detail":"Комната не найдена"}`
	})
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusGone || a.code() != "TG_MEETING_GONE" {
		t.Fatalf("вход в удалённую: %d %s", a.status, a.raw)
	}
	if _, found, err := w.st.ActiveBinding(t.Context(), w.place.ID); err != nil || found {
		t.Fatalf("привязка не снята: %v, %v", found, err)
	}
	var reason string
	scanOne(t, w.address, "SELECT revoke_reason FROM telegram.bindings WHERE place_id = $1", w.place.ID, &reason)
	if reason != "room_gone" {
		t.Fatalf("причина %q, ждали room_gone", reason)
	}
	if got, want := w.edits(), []string{editDoorCall(w.place.ID, doorWithout)}; !slices.Equal(got, want) {
		t.Fatalf("правки двери:\n%v\nждали:\n%v", got, want)
	}
	if place, _, _ := w.st.PlaceByID(t.Context(), w.place.ID); place.DoorTitle != "" {
		t.Fatalf("дверь всё ещё называет %q", place.DoorTitle)
	}
	// Следующий вход — «встречи пока нет», ядро не спрошено.
	w.core.take()
	if a := w.request("app/enter", token, "{}", true); a.code() != "TG_NO_MEETING" {
		t.Fatalf("после снятия: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро спрошено: %d", len(calls))
	}
}

func TestEnterAlreadyInMeeting(t *testing.T) {
	// Человек уже в другой встрече: отказ ядра — как есть, с той встречей (Mini App: «Выйти оттуда и войти сюда»).
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.core.respond(func(c coreCall) (int, string) {
		if c.Body["leave"] == otherRoom {
			return 0, ""
		}
		return http.StatusConflict, `{"type":"about:blank","title":"Другая встреча","status":409,` +
			`"detail":"Вы уже во встрече «Другая встреча»","code":"ALREADY_IN_MEETING","roomId":"` + otherRoom + `"}`
	})
	a := w.request("app/enter", token, "{}", true)
	want := `{"code":"ALREADY_IN_MEETING","detail":"Вы уже во встрече «Другая встреча»","roomId":"` + otherRoom +
		`","title":"Другая встреча"}`
	if a.status != http.StatusConflict || canonical(a.raw) != want {
		t.Fatalf("уже во встрече: %d\n%s\nждали:\n%s", a.status, canonical(a.raw), want)
	}
	if a := w.request("app/enter", token, `{"leave":"`+otherRoom+`"}`, true); a.status != http.StatusOK {
		t.Fatalf("выйти оттуда и войти сюда: %d %s", a.status, a.raw)
	}
	// Привязка цела: «уже во встрече» — не про эту встречу.
	if _, found, _ := w.st.ActiveBinding(t.Context(), w.place.ID); !found {
		t.Fatal("привязка снята из-за чужого отказа")
	}
}

func TestEnterRepeatsWithSameCommand(t *testing.T) {
	// Ядро не ответило (обрыв, 5xx без отказа по существу) — повтор с тем же commandId: ядро отдаст тот же вход, а не
	// второй. Отказ по существу не повторяется.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	var seen int
	w.core.respond(func(coreCall) (int, string) {
		seen++
		if seen == 1 {
			return http.StatusBadGateway, "<html>Bad Gateway</html>"
		}
		return 0, ""
	})
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход после сбоя: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 || calls[0].Body["commandId"] != calls[1].Body["commandId"] || calls[0].Raw != calls[1].Raw {
		t.Fatalf("повтор: %d запросов, тела %v", len(calls), calls)
	}
	// Ядро молчит дважды — Cord недоступен; лишних попыток нет.
	w.core.respond(func(coreCall) (int, string) { return http.StatusBadGateway, "" })
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusServiceUnavailable ||
		a.code() != "TG_OFF" {
		t.Fatalf("ядро недоступно: %d %s", a.status, a.raw)
	}
	if n := len(w.core.take()); n != 2 {
		t.Fatalf("попыток %d, ждали 2", n)
	}
	// Отказ ядра по существу — как есть и без повтора.
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusServiceUnavailable, `{"code":"MAINTENANCE","detail":"Обновляемся","retryAfter":30}`
	})
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusServiceUnavailable || a.code() != "MAINTENANCE" {
		t.Fatalf("обслуживание: %d %s", a.status, a.raw)
	}
	if n := len(w.core.take()); n != 1 {
		t.Fatalf("на отказ по существу попыток %d, ждали 1", n)
	}
}

func TestCreateByAdmin(t *testing.T) {
	// Встреча места беседы называется как беседа (шаг 4а): тело — только `{leave?}`.
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	a := w.request("app/places/current/meeting", token, "{}", true)
	if a.status != http.StatusOK || a.raw != admission(newRoomID, chatTitle) {
		t.Fatalf("создание: %d\n%s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 1 || calls[0].Method != http.MethodPost || calls[0].Path != "/internal/telegram/rooms" {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	command, _ := calls[0].Body["commandId"].(string)
	want := `{"commandId":"` + command + `","identity":"` + w.identity(adminID) +
		`","name":"Анна Смирнова","title":"` + chatTitle + `"}`
	if !uuidFormat.MatchString(command) || canonical(calls[0].Raw) != want {
		t.Fatalf("тело к ядру:\n%s\nждали:\n%s", canonical(calls[0].Raw), want)
	}
	wantHeaders(t, calls[0].Header)

	b, found, err := w.st.ActiveBinding(t.Context(), w.place.ID)
	if err != nil || !found || b.RoomID != newRoomID || b.Title != chatTitle || b.Method != "created" ||
		b.BoundBy != adminID {
		t.Fatalf("привязка = %+v, %v, %v", b, found, err)
	}
	// Дверь в учёте называет встречу (сама правка — TestCreateAsksTelegramAndEditsDoor).
	if place, _, _ := w.st.PlaceByID(t.Context(), w.place.ID); place.DoorTitle != chatTitle {
		t.Fatalf("дверь называет %q", place.DoorTitle)
	}
}

func TestCreateIgnoresAskedTitle(t *testing.T) {
	// Название встречи задаёт Telegram, а не Mini App: поле title тела (старый Mini App) не читается — ядру уходит
	// имя темы, привязка — оно же.
	w := newWorld(t)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	topic := mustTopicPlace(t, w, 7)
	token, _ := w.open(annaUser, topic.ID)
	if a := w.request("app/places/current/meeting", token, `{"title":"Моя"}`, true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 1 || calls[0].Body["title"] != topicName {
		t.Fatalf("ядру: %+v, ждали имя темы", calls)
	}
	if b, _, _ := w.st.ActiveBinding(t.Context(), topic.ID); b.Title != topicName {
		t.Fatalf("название привязки %q, ждали имя темы", b.Title)
	}
}

func TestCreateAsksTelegramAndEditsDoor(t *testing.T) {
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	calls := w.tg.take("getChatMember", "editMessageText")
	if len(calls) != 2 || !strings.HasPrefix(calls[0], "getChatMember ") {
		t.Fatalf("вызовы Telegram %v: ждали свежий getChatMember и правку двери", calls)
	}
	_, body, _ := strings.Cut(calls[1], " ")
	if got, want := "editMessageText "+canonical(body), editDoorCall(w.place.ID, doorWith); got != want {
		t.Fatalf("правка двери:\n%s\nждали:\n%s", got, want)
	}
}

func TestCreateBindsOwnTitle(t *testing.T) {
	// Привязка и дверь называют встречу так, как служба её назвала ядру (places.Title), а не по снимку из ответа
	// ядра: по этой строке служба потом сверяет, пора ли переименовать.
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == "/internal/telegram/rooms" {
			return http.StatusOK, admission(newRoomID, "Иначе")
		}
		return 0, ""
	})
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	if got := w.core.take()[0].Body["title"]; got != chatTitle {
		t.Fatalf("ядру ушло название %q, ждали название беседы", got)
	}
	if b, _, _ := w.st.ActiveBinding(t.Context(), w.place.ID); b.Title != chatTitle {
		t.Fatalf("название привязки %q, ждали своё", b.Title)
	}
	if got := w.edits(); !slices.Equal(got, []string{editDoorCall(w.place.ID, doorWith)}) {
		t.Fatalf("правки двери %v", got)
	}
}

func TestCreateTitleDefaults(t *testing.T) {
	// Название — имя темы, иначе название беседы, иначе «Cord»; невидимые знаки и лишние пробелы уходят, длиннее 80
	// знаков UTF-16 — обрезка по целым знакам (ядро меряет String.length()). Поле title тела не читается.
	w := newWorld(t)
	ctx := t.Context()
	long := strings.Repeat("я", 79) + "😀" + "хвост"
	topics := map[int64]string{7: topicName, 9: "\u200b\u200d", 10: long}
	for thread, name := range topics {
		if err := w.st.UpsertTopic(ctx, store.Topic{ChatID: chatID, ThreadID: thread, Name: name}); err != nil {
			t.Fatal(err)
		}
	}
	other := chatID - 1
	if err := w.st.UpsertChat(ctx, store.Chat{ID: other, Type: "supergroup", Title: "\u202e\u2060 ",
		Status: store.ChatActive, BotStatus: "administrator", CanPin: true, AddedBy: adminID}); err != nil {
		t.Fatal(err)
	}
	invisible, _, err := w.st.EnsurePlace(ctx, other, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Пять созданий — предел человека в час (createsPerPerson); прочие случаи чистки — TestTitle.
	for _, c := range []struct {
		name, place, body, want string
	}{
		{"место беседы", w.place.ID, "{}", chatTitle},
		{"тема", mustTopicPlace(t, w, 7).ID, `{"title":"Ретро"}`, topicName},
		{"тема из невидимых", mustTopicPlace(t, w, 9).ID, "{}", chatTitle},
		{"длинное имя темы", mustTopicPlace(t, w, 10).ID, "{}", strings.Repeat("я", 79)},
		{"беседа из невидимых", invisible.ID, `{"title":"   "}`, "Cord"},
	} {
		token, _ := w.open(annaUser, c.place)
		a := w.request("app/places/current/meeting", token, c.body, true)
		if a.status != http.StatusOK {
			t.Fatalf("%s: %d %s", c.name, a.status, a.raw)
		}
		calls := w.core.take()
		if got := calls[len(calls)-1].Body["title"]; got != c.want {
			t.Fatalf("%s: название %q, ждали %q", c.name, got, c.want)
		}
		if b, _, _ := w.st.ActiveBinding(ctx, c.place); b.Title != c.want {
			t.Fatalf("%s: привязка %q, ждали %q", c.name, b.Title, c.want)
		}
		if _, err := w.st.RevokeBinding(ctx, c.place, newRoomID, "test"); err != nil {
			t.Fatal(err)
		}
	}
	for _, body := range []string{`{"leave":7}`, `{"title":"x","leave":"nope"}`, `nope`} {
		token, _ := w.open(annaUser, w.place.ID)
		if a := w.request("app/places/current/meeting", token, body, true); a.status != http.StatusBadRequest ||
			a.code() != "INVALID_REQUEST" {
			t.Fatalf("%s: %d %s", body, a.status, a.raw)
		}
	}
}

func TestCreateByMemberRefused(t *testing.T) {
	w := newWorld(t)
	token, _ := w.open(borisUser, w.place.ID)
	a := w.request("app/places/current/meeting", token, `{"title":"Планёрка"}`, true)
	if a.status != http.StatusForbidden || a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("участник создаёт: %d %s", a.status, a.raw)
	}
	// Админ, которого разжаловали после сессии: права — свежие, а не из кэша.
	adminToken, _ := w.open(annaUser, w.place.ID)
	w.tg.set(adminID, "member")
	if a := w.request("app/places/current/meeting", adminToken, "{}", true); a.code() != "TG_NOT_ADMIN" {
		t.Fatalf("разжалованный админ: %d %s", a.status, a.raw)
	}
	w.tg.set(adminID, "left")
	if a := w.request("app/places/current/meeting", adminToken, "{}", true); a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("вышедший админ: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро спрошено: %d", len(calls))
	}
	if _, found, _ := w.st.ActiveBinding(t.Context(), w.place.ID); found {
		t.Fatal("привязка заведена")
	}
}

func TestCreateTwiceAlreadyBound(t *testing.T) {
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("первое создание: %d %s", a.status, a.raw)
	}
	w.core.take()
	a := w.request("app/places/current/meeting", token, "{}", true)
	if a.status != http.StatusConflict || a.code() != "TG_ALREADY_BOUND" {
		t.Fatalf("второе создание: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("второе создание ходило в ядро: %d", len(calls))
	}
}

func TestCreateRaceLoserUnpinsItsRoom(t *testing.T) {
	// Двое админов разом: пока ядро создавало встречу первого, место привязал второй (другой процесс службы —
	// выкатка). Привязка первого — отказ базы, его встреча становится обычной (не закрыта местом, не закреплена; ядро
	// держит её 7 суток от последнего входа — по строке room_identities), ответ — TG_ALREADY_BOUND.
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == "/internal/telegram/rooms" {
			if _, err := w.st.Bind(t.Context(), store.Binding{PlaceID: w.place.ID, RoomID: otherRoom,
				Title: "Чужая", Method: store.BoundCreated, BoundBy: memberID}); err != nil {
				t.Errorf("соперник: %v", err)
			}
		}
		return 0, ""
	})
	a := w.request("app/places/current/meeting", token, "{}", true)
	if a.status != http.StatusConflict || a.code() != "TG_ALREADY_BOUND" {
		t.Fatalf("проигравший: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 || calls[1].Method != http.MethodPut ||
		calls[1].Path != "/internal/telegram/rooms/"+newRoomID+"/flags" ||
		canonical(calls[1].Raw) != `{"pinned":false,"placeLocked":false}` {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	if b, _, _ := w.st.ActiveBinding(t.Context(), w.place.ID); b.RoomID != otherRoom {
		t.Fatalf("привязка %+v, ждали победившую", b)
	}
}

func TestCreateLedgerDownUnflagsItsRoom(t *testing.T) {
	// Ruling 12: ядро создало встречу, а учёт не ответил (привязка не записана, и прочесть привязки нельзя) — флаги
	// по учёту не поставить, и встрече «нет» говорится прямо ядру: только что созданная встреча не может иметь ни кода,
	// ни привязки. Ответ — TG_OFF.
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == "/internal/telegram/rooms" {
			dbExec(t, w.address, "ALTER TABLE telegram.bindings RENAME TO bindings_away")
		}
		return 0, ""
	})
	a := w.request("app/places/current/meeting", token, "{}", true)
	dbExec(t, w.address, "ALTER TABLE telegram.bindings_away RENAME TO bindings")
	if a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
		t.Fatalf("учёт не ответил: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 || calls[1].Method != http.MethodPut ||
		calls[1].Path != "/internal/telegram/rooms/"+newRoomID+"/flags" ||
		canonical(calls[1].Raw) != `{"pinned":false,"placeLocked":false}` {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	if strings.Contains(w.log.String(), "осталась закреплённой") {
		t.Fatalf("в журнале — встреча осталась закреплённой: %s", w.log.String())
	}
}

func TestRateLimits(t *testing.T) {
	w := newWorld(t)
	w.bind(w.place.ID)
	// Сессии: 30 на человека за 10 минут, затем 429 с Retry-After.
	for i := range 30 {
		if a := w.request("app/session", opened(borisUser, w.place.ID), "", true); a.status != http.StatusOK {
			t.Fatalf("сессия %d: %d %s", i+1, a.status, a.raw)
		}
	}
	a := w.request("app/session", opened(borisUser, w.place.ID), "", true)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("31-я сессия: %d %s, Retry-After %q", a.status, a.raw, a.header.Get("Retry-After"))
	}
	// app/place — тот же предел сессий, и он — до членства: Telegram за ним не спрошен.
	w.tg.take()
	renew := "Session " + sessionFor(webapp.Session{UserID: memberID, PlaceID: w.place.ID, Origin: now,
		Exp: now.Add(webapp.SessionTTL)})
	if a := w.request("app/place", renew, "", true); a.status != http.StatusTooManyRequests ||
		a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("app/place за пределом сессий: %d %s", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за пределом спрошен Telegram: %v", calls)
	}
	// Предел на человека: другому сессия есть.
	token, _ := w.open(annaUser, w.place.ID)

	// Входы: 20 за 10 минут; предел — до членства: getChatMember за ним не спрашивается.
	for i := range 20 {
		if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
			t.Fatalf("вход %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.tg.take()
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusTooManyRequests ||
		a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("21-й вход: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 20 {
		t.Fatalf("входов в ядре %d, ждали 20", len(calls))
	}

	// Создания: отказ ядра часа не тратит (L9) — шесть отказов подряд, и все дошли до ядра. Час — только созданным
	// встречам (TestCreateLimitSpentOnlyBySuccess), попытки — свой предел (TestCreateTriesLimited).
	if _, err := w.st.RevokeBinding(t.Context(), w.place.ID, roomID, "test"); err != nil {
		t.Fatal(err)
	}
	w.core.take()
	w.core.respond(func(c coreCall) (int, string) {
		return http.StatusConflict, `{"code":"ALREADY_IN_MEETING","detail":"Вы уже во встрече «X»","roomId":"` +
			otherRoom + `","title":"X"}`
	})
	for i := range 6 {
		if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusConflict ||
			a.code() != "ALREADY_IN_MEETING" {
			t.Fatalf("создание %d: %d %s", i+1, a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 6 {
		t.Fatalf("создания в ядре %d, ждали 6", len(calls))
	}
	// 10 созданных встреч на беседу в час: другие админы той же беседы, по пять у каждого; одиннадцатая — отказ до
	// ядра.
	w.core.respond(nil)
	for user := adminID + 10; user < adminID+13; user++ {
		w.tg.set(user, "administrator")
	}
	created := 0
	for user := adminID + 10; user < adminID+12; user++ {
		other, _ := w.open(map[string]any{"id": user, "first_name": "Админ"}, w.place.ID)
		for range 5 {
			if a := w.request("app/places/current/meeting", other, "{}", true); a.status != http.StatusOK {
				t.Fatalf("создание %d в беседе: %d %s", created+1, a.status, a.raw)
			}
			created++
			if _, err := w.st.RevokeBinding(t.Context(), w.place.ID, newRoomID, "test"); err != nil {
				t.Fatal(err)
			}
		}
	}
	w.core.take()
	third, _ := w.open(map[string]any{"id": adminID + 12, "first_name": "Админ"}, w.place.ID)
	if a := w.request("app/places/current/meeting", third, "{}", true); a.status != http.StatusTooManyRequests ||
		a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("11-е создание в беседе: %d %s, ждали 429", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом беседы ядро спрошено: %d", len(calls))
	}

	// Запросы без опознания (мусорный initData, чужая сессия) — по адресу: 30 отказов, затем 429, и журнал не
	// растёт с каждым.
	before := strings.Count(w.log.String(), "\n")
	for i := range 30 {
		if a := w.request("app/session", "tma garbage", "", true); a.status != http.StatusUnauthorized {
			t.Fatalf("мусор %d: %d %s", i+1, a.status, a.raw)
		}
	}
	for range 100 {
		if a := w.request("app/enter", "Session garbage", "", true); a.status != http.StatusTooManyRequests ||
			a.code() != "TG_RATE_LIMIT" {
			t.Fatalf("мусор за пределом: %d %s", a.status, a.raw)
		}
	}
	if lines := strings.Count(w.log.String(), "\n") - before; lines > 31 {
		t.Fatalf("130 мусорных запросов дали %d строк журнала, ждали не больше 31", lines)
	}
	// Опознанный человек с того же адреса проходит.
	if _, a := w.open(map[string]any{"id": adminID + 20, "first_name": "Ира"}, ""); a.status != http.StatusOK {
		t.Fatalf("человек с того же адреса: %d", a.status)
	}
}

func TestCreateLimitSpentOnlyBySuccess(t *testing.T) {
	// L9: «5 созданий в час» тратит только созданная встреча. Ядро шесть раз не ответило — седьмая попытка создаёт;
	// после пяти созданных шестая — 429 до Telegram и ядра.
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.core.respond(func(coreCall) (int, string) { return http.StatusServiceUnavailable, "" })
	for i := range 6 {
		if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusServiceUnavailable ||
			a.code() != "TG_OFF" {
			t.Fatalf("отказ ядра %d: %d %s", i+1, a.status, a.raw)
		}
	}
	w.core.respond(nil)
	for i := range 5 {
		if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
			t.Fatalf("создание %d после отказов: %d %s", i+1, a.status, a.raw)
		}
		if _, err := w.st.RevokeBinding(t.Context(), w.place.ID, newRoomID, "test"); err != nil {
			t.Fatal(err)
		}
	}
	w.tg.take()
	w.core.take()
	a := w.request("app/places/current/meeting", token, "{}", true)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("шестое создание в час: %d %s, ждали 429 с Retry-After", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за пределом спрошен Telegram: %v", calls)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом спрошено ядро: %d", len(calls))
	}
	// Час прошёл — снова можно.
	w.later(time.Hour)
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("через час: %d %s", a.status, a.raw)
	}
}

func TestCreateTriesLimited(t *testing.T) {
	// L9: попытки создания держит свой предел — 20 на человека за 10 минут, до чтения тела: неудачи часа не тратят, и
	// без этого предела каждая была бы бесплатным getChatMember мимо кэша.
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusConflict, `{"code":"ALREADY_IN_MEETING","detail":"Вы уже во встрече «X»","roomId":"` +
			otherRoom + `","title":"X"}`
	})
	for i := range 10 {
		if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusConflict {
			t.Fatalf("попытка %d: %d %s", i+1, a.status, a.raw)
		}
	}
	for i := range 10 {
		if a := w.request("app/places/current/meeting", token, "nope", true); a.status != http.StatusBadRequest ||
			a.code() != "INVALID_REQUEST" {
			t.Fatalf("попытка %d с мусором: %d %s", i+11, a.status, a.raw)
		}
	}
	w.tg.take()
	w.core.take()
	w.core.respond(nil)
	read := &watchedBody{body: "{}"}
	a := w.requestFrom("app/places/current/meeting", token, read, true)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("21-я попытка: %d %s, ждали 429 с Retry-After", a.status, a.raw)
	}
	if read.read.Load() {
		t.Fatal("за пределом попыток тело прочитано")
	}
	if a := w.request("app/places/current/meeting", token, "nope", true); a.status != http.StatusTooManyRequests ||
		a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("22-я попытка с неразобранным телом: %d %s, ждали 429", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за пределом попыток спрошен Telegram: %v", calls)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом попыток спрошено ядро: %d", len(calls))
	}
	// Предел — на человека: другой админ той же беседы создаёт.
	w.tg.set(adminID+10, "administrator")
	other, _ := w.open(map[string]any{"id": adminID + 10, "first_name": "Админ"}, w.place.ID)
	if a := w.request("app/places/current/meeting", other, "{}", true); a.status != http.StatusOK {
		t.Fatalf("другой админ: %d %s", a.status, a.raw)
	}
}

func TestServersFullPassesThroughAndCostsNothing(t *testing.T) {
	// Р-167: ядро занято целиком — код, фраза и Retry-After уходят человеку как есть, служба сама не повторяет, а пределы
	// попыток целы: Mini App пробует сам, и ожидание места не должно кончиться «Слишком часто».
	w := newWorld(t)
	token, _ := w.open(annaUser, w.place.ID)
	full := func(coreCall) (int, string) {
		return http.StatusServiceUnavailable, `{"status":503,"code":"SERVERS_FULL","detail":"Все серверы сейчас заняты"}`
	}
	w.core.respond(full)
	w.core.take()
	refused := func(path string, tries int) {
		t.Helper()
		for i := range tries {
			a := w.request(path, token, "{}", true)
			if a.status != http.StatusServiceUnavailable || a.code() != "SERVERS_FULL" {
				t.Fatalf("%s, попытка %d: %d %s", path, i+1, a.status, a.raw)
			}
		}
		if calls := w.core.take(); len(calls) != tries {
			t.Fatalf("%s: запросов к ядру %d, ждали %d — без своих повторов", path, len(calls), tries)
		}
	}
	refused("app/places/current/meeting", createTriesPerPerson+3)
	w.core.respond(nil)
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("место появилось: %d %s", a.status, a.raw)
	}
	w.core.take()
	w.core.respond(full)
	refused("app/enter", entriesPerPerson+3)
}

// watchedBody — тело запроса, которое помнит, читали ли его.
type watchedBody struct {
	body string
	read atomic.Bool
	rest *strings.Reader
}

func (b *watchedBody) Read(p []byte) (int, error) {
	if !b.read.Swap(true) {
		b.rest = strings.NewReader(b.body)
	}
	return b.rest.Read(p)
}

func TestEnterLimitBeforeBody(t *testing.T) {
	// Аудит SEC-004: предел входов — до чтения тела. Неразобранное тело тратит вход, а за пределом тело не читается
	// вовсе: медленное тело не держит службу ради отказа.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	for i := range 20 {
		if a := w.request("app/enter", token, "nope", true); a.status != http.StatusBadRequest ||
			a.code() != "INVALID_REQUEST" {
			t.Fatalf("вход %d с мусором: %d %s", i+1, a.status, a.raw)
		}
	}
	w.core.take()
	read := &watchedBody{body: "{}"}
	a := w.requestFrom("app/enter", token, read, true)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("21-й вход: %d %s, ждали 429 с Retry-After", a.status, a.raw)
	}
	if read.read.Load() {
		t.Fatal("за пределом входов тело прочитано")
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом спрошено ядро: %d", len(calls))
	}
}

// budgetFunc — бюджет спросов getChatMember одной функцией.
type budgetFunc func(chatID int64, now time.Time) (bool, time.Duration)

func (f budgetFunc) Take(chatID int64, now time.Time) (bool, time.Duration) { return f(chatID, now) }

func TestSessionOverBudgetIsRateLimit(t *testing.T) {
	// SEC-007: бюджет getChatMember исчерпан (беседу заливают посторонние) — промах кэша Telegram не спрашивает и
	// отвечает 429 TG_RATE_LIMIT с Retry-After не меньше секунды: человек повторит. Вошедший раньше — из кэша, его
	// бюджет не держит.
	w := newWorld(t)
	token, _ := w.open(borisUser, w.place.ID)
	w.api.backend.Load().Members.Limit(budgetFunc(func(int64, time.Time) (bool, time.Duration) {
		return false, 300 * time.Millisecond
	}))
	w.tg.take()
	a := w.request("app/session", opened(annaUser, w.place.ID), "", true)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("сессия за бюджетом: %d %s, ждали 429 TG_RATE_LIMIT", a.status, a.raw)
	}
	if seconds, err := strconv.Atoi(a.header.Get("Retry-After")); err != nil || seconds < 1 {
		t.Fatalf("Retry-After %q, ждали не меньше 1", a.header.Get("Retry-After"))
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("за бюджетом спрошен Telegram: %v", calls)
	}
	// Бот не админ: «не видно» за бюджетом — всё равно предел, а не «сделайте Cord администратором».
	w.botIs("member")
	if a := w.request("app/session", opened(annaUser, w.place.ID), "", true); a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("бот не админ, за бюджетом: %d %s", a.status, a.raw)
	}
	w.botIs("administrator")
	if a := w.request("app/place", token, "", true); a.status != http.StatusOK {
		t.Fatalf("участник из кэша за бюджетом: %d %s", a.status, a.raw)
	}
	// Админ создаёт встречу — права свежие, это спрос: тоже предел.
	adminToken := "Session " + sessionFor(webapp.Session{UserID: adminID, PlaceID: w.place.ID, Origin: now,
		Exp: now.Add(webapp.SessionTTL)})
	if a := w.request("app/places/current/meeting", adminToken, "{}", true); a.status != http.StatusTooManyRequests ||
		a.code() != "TG_RATE_LIMIT" {
		t.Fatalf("создание за бюджетом: %d %s", a.status, a.raw)
	}
}

func TestNoSecretsInLog(t *testing.T) {
	// Журнал — только действие, код отказа и номер места: ни initData, ни сессии, ни личности и её хэша, ни пропуска,
	// ни номеров людей и встреч, ни имён и названий, ни data URI аватара, ни ключа картинки.
	w := newWorld(t)
	w.withPresence()
	raw := opened(annaUser, w.place.ID)
	w.open(borisUser, w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	w.request("app/places/current/meeting", token, `{"title":"Планёрка"}`, true)
	w.request("app/enter", token, "{}", true)
	w.request("app/place", token, "", true)
	// Снимок сидящих (шаг 5): вход при Борисе пишет друзей; снимок не удался (отказ ядра с хэшем и встречей в
	// тексте) или учёт друзей отказал — предупреждение без хэшей и номера встречи.
	annaHash, borisHash := w.hashOf(adminID), w.hashOf(memberID)
	w.core.respond(sitting([]string{borisHash}, []string{annaHash}))
	w.request("app/enter", token, "{}", true)
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == presencePath {
			return http.StatusBadRequest, `{"code":"INVALID_REQUEST","detail":"` + borisHash + " " + newRoomID + `"}`
		}
		return 0, ""
	})
	w.request("app/enter", token, "{}", true)
	dbExec(t, w.address, `CREATE FUNCTION telegram.test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'отказ %', NEW.friend_id USING ERRCODE = '40P01'; END $$`)
	dbExec(t, w.address, `CREATE TRIGGER test_refuse BEFORE INSERT ON telegram.friends
		FOR EACH ROW EXECUTE FUNCTION telegram.test_refuse()`)
	w.core.respond(sitting([]string{borisHash}, []string{annaHash}))
	w.request("app/enter", token, "{}", true)
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusConflict, `{"code":"ALREADY_IN_MEETING","detail":"Вы уже во встрече «Другая»","roomId":"` +
			otherRoom + `","title":"Другая"}`
	})
	w.request("app/enter", token, "{}", true)
	w.core.respond(func(coreCall) (int, string) { return http.StatusNotFound, `{"code":"ROOM_NOT_FOUND"}` })
	w.request("app/enter", token, "{}", true)
	w.request("app/session", opened(vasyaUser, w.place.ID), "", true)
	w.request("app/enter", token+"x", "{}", true)
	w.request("app/session", raw+"x", "", true)
	// Привязка кодом (шаг 4б): выдача и опрос с пропуском комнаты (и с чужим), промахи короткого и длинного кода, не
	// код, сессия по ссылке с кодом, привязка и отмена. В журнале — действие и код отказа: ни кода (короткого, длинного),
	// ни его хэша, ни пропуска комнаты, ни номера встречи.
	rooms := w.cordRooms(map[string]*cordRoom{otherRoom: {title: "Другая"}, roomID: {title: "Другая"}})
	codes := []codeReply{w.issue(otherRoom)}
	w.status(otherRoom)
	w.panel(http.MethodGet, "rooms/"+otherRoom, roomPass+"x", personIP)
	w.panel(http.MethodPost, "rooms/"+otherRoom+"/codes", "", personIP)
	missed := []codeReply{{Code: wrongCode(1), Link: "https://t.me/" + botName + "?startapp=k" +
		strings.Repeat("Z", 22)}}
	w.redeem(token, missed[0].Code, "")
	w.redeem(token, missed[0].long(), "qr")
	w.redeem(token, "K7M4-QX9O", "")
	w.request("app/session", opened(annaUser, codes[0].long()), "", true)
	w.request("app/session", opened(annaUser, missed[0].long()), "", true)
	if a := w.redeem(token, codes[0].Code, ""); a.status != http.StatusOK {
		t.Fatalf("привязка: %d %s", a.status, a.raw)
	}
	// Ядро не приняло флаги (в его фразе — номер встречи): привязка снята, в журнале — код ядра без фразы.
	codes = append(codes, w.issue(roomID))
	rooms.mu.Lock()
	rooms.flags = func(int) (int, string) { return http.StatusConflict, `{"code":"X","detail":"` + roomID + `"}` }
	rooms.mu.Unlock()
	topicToken, _ := w.open(annaUser, w.topic(7, topicName, 0, "").ID)
	if a := w.redeem(topicToken, codes[1].Code, ""); a.status != http.StatusServiceUnavailable {
		t.Fatalf("ядро отказало во флагах: %d %s", a.status, a.raw)
	}
	codes = append(codes, w.issue(roomID))
	w.panel(http.MethodDelete, "rooms/"+roomID+"/code", roomPass, personIP)
	// Отвязка, «Это я» и лист «Встреча беседы» (задача 4) — и при ядре, что отказало во флагах с номером встречи в
	// фразе: в журнале действие и код, без пропуска комнаты, номера встречи и названий.
	w.call(http.MethodGet, "app/places/current/meeting", token, "")
	w.panel(http.MethodPost, "rooms/"+otherRoom+"/host", roomPass, personIP)
	w.panel(http.MethodDelete, "rooms/"+otherRoom+"/host", roomPass, personIP)
	w.panel(http.MethodDelete, "rooms/"+otherRoom+"/places/"+w.place.ID, roomPass, personIP)
	w.panel(http.MethodDelete, "rooms/"+otherRoom+"/places/"+w.place.ID, roomPass, personIP)
	w.call(http.MethodDelete, "app/places/current/meeting?replace=1", token, "")
	w.core.respond(nil)
	// Гостевые пропуски (шаг 4б, волна 2): выдача, билет, вход гостя, чужое устройство, промахи, отказы ядра с личностью
	// гостя во фразе, отзыв и отвязка. В журнале — действие и код: ни пропуска, ни его номера и хэша, ни ключа гостя, ни
	// его личности и имени.
	guestLeaks := w.passJourney(token)
	// Картинка (шаг 4а): адрес с ключом — и есть доступ к ней. Удачная отдача не пишет в журнал ничего, промах — без
	// ключа.
	picture := w.picture(store.MediaPerson, strconv.FormatInt(adminID, 10), "AQADstamp-do-not-log", "image/jpeg",
		jpegBytes)
	quiet := w.log.String()
	if rec := fetch(w.api, http.MethodGet, picture, personIP); rec.Code != http.StatusOK {
		t.Fatalf("картинка: %d, ждали 200", rec.Code)
	}
	if after := w.log.String(); after != quiet {
		t.Errorf("отдача картинки написала в журнал: %s", strings.TrimPrefix(after, quiet))
	}
	fetch(w.api, http.MethodGet, unknownKey, personIP)
	fetch(w.api, http.MethodGet, picture[:21], personIP)
	// Профиль (шаг 5): правка со своей картинкой и «Невидимкой», отвергнутая картинка, спрос профиля, «Удалить мои
	// данные» — при ядре, что не ответило, что отказало (с личностью в тексте отказа) и что забыло личность. В журнале
	// — действие и код: ни data URI, ни ключа и отпечатка своей картинки, ни номера Cord, ни личности, ни ключа
	// отзыва.
	_, identity, _, _ := w.st.Identity(t.Context(), adminID)
	edited := w.call(http.MethodPatch, "app/me", token, mustJSON(map[string]any{"invisible": true,
		"avatar": dataURI("image/webp", tinyWebP)}))
	own, _ := edited.body["avatar"].(string)
	if edited.status != http.StatusOK || !strings.HasPrefix(own, Prefix+"media/") {
		t.Fatalf("своя картинка: %d %s", edited.status, edited.raw)
	}
	own = strings.TrimPrefix(own, Prefix+"media/")
	w.call(http.MethodPatch, "app/me", token, `{"avatar":"data:image/svg+xml;base64,PHN2Zy8+"}`)
	w.call(http.MethodGet, "app/me", token, "")
	w.core.respond(func(coreCall) (int, string) { return http.StatusBadGateway, "<html>Bad Gateway</html>" })
	w.call(http.MethodDelete, "app/me", token, "")
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusBadRequest, `{"code":"INVALID_REQUEST","detail":"identity ` +
			base64.RawURLEncoding.EncodeToString(identity) + `"}`
	})
	w.call(http.MethodDelete, "app/me", token, "")
	w.core.respond(nil)
	if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
		t.Fatalf("удаление: %d %s", a.status, a.raw)
	}

	journal := w.log.String()
	if !strings.Contains(journal, w.place.ID) || !strings.Contains(journal, "TG_NOT_MEMBER") {
		t.Fatalf("в журнале нет номера места или кода отказа: %s", journal)
	}
	for _, action := range []string{"me-edit", "erase", "ядро не забыло личность", "аватар — не WebP, JPEG или PNG"} {
		if !strings.Contains(journal, action) {
			t.Fatalf("в журнале нет «%s»: %s", action, journal)
		}
	}
	fields, err := url.ParseQuery(strings.TrimPrefix(raw, "tma "))
	if err != nil {
		t.Fatal(err)
	}
	leaks := map[string]string{
		"initData":        strings.TrimPrefix(raw, "tma "),
		"hash initData":   fields.Get("hash"),
		"сессия":          strings.TrimPrefix(token, "Session "),
		"личность":        base64.RawURLEncoding.EncodeToString(identity),
		"личность hex":    hex.EncodeToString(identity),
		"хэш личности":    annaHash,
		"хэш друга":       borisHash,
		"номер друга":     strconv.FormatInt(memberID, 10),
		"пропуск":         pass,
		"номер человека":  strconv.FormatInt(adminID, 10),
		"номер чужого":    strconv.FormatInt(strangerID, 10),
		"номер беседы":    strconv.FormatInt(chatID, 10),
		"имя":             "Анна",
		"название":        chatTitle,
		"встреча":         "Планёрка",
		"чужая встреча":   "Другая",
		"токен бота":      webapptest.Token,
		"секрет":          secret,
		"ключ службы":     keys.Text(secret, keys.Service),
		"ответ ядра":      "Комната не найдена",
		"встреча в ядре":  newRoomID,
		"встреча в ядре2": otherRoom,
		"ключ картинки":   picture,
		"начало ключа":    picture[:21],
		"ключ промаха":    unknownKey,
		"отпечаток файла": "AQADstamp-do-not-log",
		"data URI":        "data:image",
		"байты аватара":   base64.StdEncoding.EncodeToString(tinyWebP),
		"негодный аватар": "PHN2Zy8+",
		"ключ своей":      own,
		"отпечаток своей": strings.TrimPrefix(ownStamp(tinyWebP), store.MediaOwn),
		"номер Cord":      "#CORD-",
		"ключ отзыва":     hex.EncodeToString(revocationKeyOf(adminID)),
		"ключ отзыва b64": base64.RawURLEncoding.EncodeToString(revocationKeyOf(adminID)),
	}
	for name, leak := range bindLeaks(append(codes, missed...)) {
		leaks[name] = leak
	}
	leaks["встреча привязки"] = roomID
	leaks["имя темы"] = topicName
	for name, leak := range guestLeaks {
		leaks[name] = leak
	}
	for name, leak := range leaks {
		if strings.Contains(journal, leak) {
			t.Errorf("в журнале %s: %s", name, journal)
		}
	}
	for _, action := range []string{`"action":"code"`, `"action":"status"`, `"action":"redeem"`, "TG_CODE_INVALID",
		"FORBIDDEN", `"action":"pass"`, `"action":"pass-look"`, `"action":"pass-enter"`, `"action":"pass-revoke"`,
		"TG_PASS_USED", "TG_PASS_UNKNOWN", "TG_PASS_EXPIRED", "NAME_RESERVED", "ядро не забыло личность гостя"} {
		if !strings.Contains(journal, action) {
			t.Errorf("в журнале нет %s: %s", action, journal)
		}
	}
}

// scanOne читает одно значение прямо из базы (имена — с `telegram.`).
func scanOne(t *testing.T, address, sql string, arg any, dest any) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if err := conn.QueryRow(t.Context(), sql, arg).Scan(dest); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// nameGate — фальшивое ядро, что не пускает имена из refused (как Names.person: NAME_RESERVED; пустое после чистки —
// NAME_INVALID); прочие — как обычно.
func nameGate(refused map[string]string) func(c coreCall) (int, string) {
	return func(c coreCall) (int, string) {
		name, _ := c.Body["name"].(string)
		if code := refused[name]; code != "" {
			return http.StatusBadRequest, `{"status":400,"code":"` + code + `","detail":"Такое имя занято"}`
		}
		return 0, ""
	}
}

func TestSpareNameWhenCoreRefusesTelegramName(t *testing.T) {
	// Ruling 17: имя из Telegram ядро не принимает («Cord» — слово Cord; одни невидимые знаки — пусто) — один повтор с
	// запасным: @username, а без него — «Участник Telegram» / “Telegram member” по языку человека. Повтор — с новым
	// commandId: тело другое, а прежний номер ядро не приняло.
	w := newWorld(t)
	w.bind(w.place.ID)
	for _, c := range []struct {
		name string
		user map[string]any
		want string
	}{
		{"зарезервированное, есть @username", map[string]any{"id": int64(8000000030), "first_name": "Cord",
			"username": "cordfan", "language_code": "ru"}, "@cordfan"},
		{"зарезервированное, без @username", map[string]any{"id": int64(8000000031), "first_name": "Cord",
			"language_code": "ru"}, "Участник Telegram"},
		{"невидимое, без @username, английский", map[string]any{"id": int64(8000000032), "first_name": "\u200b",
			"language_code": "en"}, "Telegram member"},
	} {
		w.tg.set(c.user["id"].(int64), "member")
		token, _ := w.open(c.user, w.place.ID)
		w.core.respond(nameGate(map[string]string{"Cord": "NAME_RESERVED", "\u200b": "NAME_INVALID"}))
		a := w.request("app/enter", token, "{}", true)
		if a.status != http.StatusOK {
			t.Fatalf("%s: %d %s", c.name, a.status, a.raw)
		}
		calls := w.core.take()
		if len(calls) != 2 {
			t.Fatalf("%s: запросов к ядру %d, ждали 2", c.name, len(calls))
		}
		if got := calls[1].Body["name"]; got != c.want {
			t.Fatalf("%s: запасное имя %q, ждали %q", c.name, got, c.want)
		}
		first, _ := calls[0].Body["commandId"].(string)
		second, _ := calls[1].Body["commandId"].(string)
		if first == second || !uuidFormat.MatchString(second) {
			t.Fatalf("%s: commandId повтора %q (первый %q) — нужен новый", c.name, second, first)
		}
		if calls[0].Body["identity"] != calls[1].Body["identity"] || calls[1].Body["admit"] != true {
			t.Fatalf("%s: повтор — не тот же вход: %s", c.name, calls[1].Raw)
		}
		wantHeaders(t, calls[1].Header)
	}

	// Запасное ядро тоже не принимает — отказ ядра как есть, и больше попыток нет.
	user := map[string]any{"id": 8000000033, "first_name": "Cord", "username": "cord_admin"}
	w.tg.set(8000000033, "member")
	token, _ := w.open(user, w.place.ID)
	w.core.respond(nameGate(map[string]string{"Cord": "NAME_RESERVED", "@cord_admin": "NAME_RESERVED"}))
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusBadRequest || a.code() != "NAME_RESERVED" {
		t.Fatalf("запасное отвергнуто: %d %s", a.status, a.raw)
	}
	if n := len(w.core.take()); n != 2 {
		t.Fatalf("запросов к ядру %d, ждали 2", n)
	}
	// Прочие отказы 400 — без запасного имени.
	w.core.respond(func(coreCall) (int, string) {
		return http.StatusBadRequest, `{"status":400,"code":"INVALID_REQUEST","detail":"Проверьте введённое"}`
	})
	if a := w.request("app/enter", token, "{}", true); a.code() != "INVALID_REQUEST" {
		t.Fatalf("прочий отказ: %d %s", a.status, a.raw)
	}
	if n := len(w.core.take()); n != 1 {
		t.Fatalf("на прочий отказ запросов %d, ждали 1", n)
	}
}

func TestSpareNameOnCreate(t *testing.T) {
	// Админ с именем, которое ядро не принимает, создаёт встречу запасным именем; название и привязка — прежние.
	w := newWorld(t)
	user := map[string]any{"id": 8000000034, "first_name": "Support", "username": "helper", "language_code": "en"}
	w.tg.set(8000000034, "administrator")
	token, _ := w.open(user, w.place.ID)
	w.core.respond(nameGate(map[string]string{"Support": "NAME_RESERVED"}))
	a := w.request("app/places/current/meeting", token, "{}", true)
	if a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 || calls[1].Path != "/internal/telegram/rooms" || calls[1].Body["name"] != "@helper" ||
		calls[1].Body["title"] != chatTitle || calls[0].Body["commandId"] == calls[1].Body["commandId"] {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	if b, found, _ := w.st.ActiveBinding(t.Context(), w.place.ID); !found || b.RoomID != newRoomID {
		t.Fatalf("привязка %+v, %v", b, found)
	}
}

// sessionIn — сессия из ответа a, проверенная на часах службы.
func (w *world) sessionIn(a answer) webapp.Session {
	w.t.Helper()
	token, _ := a.body["session"].(string)
	s, err := webapp.Verify(keys.Derive(secret, keys.Session), token, w.clock())
	if err != nil {
		w.t.Fatalf("сессия ответа не принята: %v (%s)", err, a.raw)
	}
	return s
}

// withoutSession — ответ сессии без самой сессии (канонически): так сравниваются ответы app/session и app/place.
func withoutSession(a answer) string {
	body := map[string]any{}
	for key, value := range a.body {
		if key != "session" {
			body[key] = value
		}
	}
	return canonical(mustJSON(body))
}

// botIs — положение бота в беседе по учёту (bot_status), как его записало бы событие my_chat_member.
func (w *world) botIs(status string) {
	w.t.Helper()
	if err := w.st.UpsertChat(w.t.Context(), store.Chat{ID: chatID, Type: "supergroup", Title: chatTitle,
		IsForum: true, Status: store.ChatActive, BotStatus: status, CanPin: status == "administrator",
		AddedBy: adminID}); err != nil {
		w.t.Fatal(err)
	}
}

// dbExec выполняет команду прямо в базе (имена — с `telegram.`).
func dbExec(t *testing.T, address, sql string, args ...any) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// visits — сколько мест открывал человек (строк telegram.visits).
func (w *world) visits(user int64) int {
	w.t.Helper()
	var count int
	scanOne(w.t, w.address, "SELECT count(*) FROM telegram.visits WHERE user_id = $1", user, &count)
	return count
}

func TestPlaceRenewsSession(t *testing.T) {
	// Review Focus 4 (M1): Mini App открыт дольше часа — initData устарел, а «Проверить снова», «Обновить» и «Вернуться
	// во встречу» идут в app/place по сессии: тот же ответ, что у app/session, и новая сессия — ещё 12 ч.
	w := newWorld(t)
	w.bind(w.place.ID)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	for _, placeID := range []string{w.place.ID, mustTopicPlace(t, w, 7).ID} {
		_, fresh := w.open(annaUser, placeID)
		// Сессия выдана 11 ч назад, initData не шлётся; роль — из кэша (её положил app/session): Telegram не спрошен.
		issued := now.Add(-11 * time.Hour)
		token := "Session " + sessionFor(webapp.Session{UserID: adminID, PlaceID: placeID, Origin: issued,
			Exp: issued.Add(webapp.SessionTTL)})
		w.tg.take()
		a := w.request("app/place", token, "", true)
		if a.status != http.StatusOK {
			t.Fatalf("app/place: %d %s", a.status, a.raw)
		}
		s := w.sessionIn(a)
		if s.UserID != adminID || s.PlaceID != placeID || !s.Exp.Equal(now.Add(webapp.SessionTTL)) ||
			!s.Origin.Equal(issued) {
			t.Fatalf("новая сессия = %+v; ждали срок now+12h и прежнюю выдачу %s", s, issued)
		}
		if got, want := withoutSession(a), withoutSession(fresh); got != want {
			t.Fatalf("ответ app/place:\n%s\nждали как у app/session:\n%s", got, want)
		}
		if calls := w.tg.take("getChatMember"); len(calls) != 0 {
			t.Fatalf("app/place спросил Telegram мимо кэша: %v", calls)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("app/place ходил в ядро: %+v", calls)
	}

	// Встреча идёт 13 часов. Через 11 ч после открытия initData давно устарел — app/session ему отказывает, а app/place
	// продлевает сессию; через 22 ч первая сессия кончилась, а продлённая входит во встречу.
	first, _ := w.open(borisUser, w.place.ID)
	w.later(11 * time.Hour)
	if a := w.request("app/session", opened(borisUser, w.place.ID), "", true); a.code() != "TG_INIT_DATA" {
		t.Fatalf("app/session через 11 ч: %d %s, ждали TG_INIT_DATA", a.status, a.raw)
	}
	w.tg.take()
	a := w.request("app/place", first, "", true)
	if a.status != http.StatusOK || a.body["role"] != "member" {
		t.Fatalf("app/place через 11 ч: %d %s", a.status, a.raw)
	}
	if s := w.sessionIn(a); !s.Exp.Equal(now.Add(23*time.Hour)) || !s.Origin.Equal(now) {
		t.Fatalf("продлённая сессия = %+v; ждали срок через 23 ч от открытия, выдачу — при открытии", s)
	}
	// Членство проверяется при каждом продлении: кэш давно истёк — Telegram спрошен.
	if calls := w.tg.take("getChatMember"); len(calls) != 1 {
		t.Fatalf("getChatMember при продлении: %v, ждали один", calls)
	}
	renewed := "Session " + a.body["session"].(string)
	w.later(11 * time.Hour)
	if a := w.request("app/place", first, "", true); a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("первая сессия через 22 ч: %d %s, ждали TG_SESSION", a.status, a.raw)
	}
	if a := w.request("app/enter", renewed, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход по продлённой сессии через 22 ч: %d %s", a.status, a.raw)
	}
}

// mustTopicPlace — место темы threadID беседы мира.
func mustTopicPlace(t *testing.T, w *world, threadID int64) store.Place {
	t.Helper()
	place, _, err := w.st.EnsurePlace(t.Context(), chatID, threadID)
	if err != nil {
		t.Fatal(err)
	}
	return place
}

func TestPlaceWithoutSession(t *testing.T) {
	// app/place — только по сессии службы: initData сюда не годится, срок и подпись — как у входа.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.tg.take()
	for name, auth := range map[string]string{
		"нет заголовка":          "",
		"initData вместо сессии": opened(borisUser, w.place.ID),
		"срок вышел": "Session " + sessionFor(webapp.Session{UserID: memberID, PlaceID: w.place.ID,
			Origin: now.Add(-webapp.SessionTTL), Exp: now}),
		"подпись испорчена": token + "x",
	} {
		a := w.request("app/place", auth, "", true)
		if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
			t.Errorf("%s: %d %s, ждали 401 TG_SESSION", name, a.status, a.raw)
		}
		if strings.Contains(a.raw, chatTitle) || strings.Contains(a.raw, "Планёрка") {
			t.Errorf("%s: отказ раскрывает беседу или встречу: %s", name, a.raw)
		}
	}
	// Человека стёрли из учёта после сессии («Удалить мои данные»): имени и языка взять неоткуда — TG_SESSION, Mini
	// App переспросит по initData.
	dbExec(t, w.address, "DELETE FROM telegram.people WHERE user_id = $1", memberID)
	if a := w.request("app/place", token, "", true); a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("человека стёрли: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("без сессии спрошен Telegram: %v", calls)
	}
}

func TestPlaceNotMemberAnymore(t *testing.T) {
	// Борис вышел из беседы, пока Mini App был открыт: роль из кэша истекла — продление спрашивает Telegram, и сессии
	// больше нет — TG_NOT_MEMBER без названий беседы и встречи.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	w.tg.set(memberID, "left")
	w.later(webapp.CacheFor)
	a := w.request("app/place", token, "", true)
	if a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("вышедший: %d %s, ждали 403 TG_NOT_MEMBER", a.status, a.raw)
	}
	for _, leak := range []string{chatTitle, "Планёрка", roomID, `"session"`} {
		if strings.Contains(a.raw, leak) {
			t.Fatalf("отказ вышедшему раскрывает %q: %s", leak, a.raw)
		}
	}
}

func TestPlacePrivateSession(t *testing.T) {
	// Сессия из лички (Mini App открыт не дверью) продлевается без места: {session, user, place: null, role: null,
	// meeting: null, hub}; Telegram не спрашивается, посещение не пишется. Так Mini App тихо продлевает сессию хаба
	// (app/place без тела). Хаб человеку с личностью открыт — hub: true, и его картинка — в ответе (Ruling 5).
	w := newWorld(t)
	w.pictures.set(adminID, annaPicture)
	token, _ := w.open(annaUser, "")
	// Анну служба знает как добавившую бота, но Mini App дверью она ещё не открывала: личности нет, имени и языка из
	// учёта не взять — TG_SESSION (Mini App переспросит по initData, ответ — тот же «Откройте Cord из беседы»).
	if a := w.request("app/place", token, "", true); a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("личности нет: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	w.open(annaUser, w.place.ID)
	w.tg.take()
	w.pictures.take()
	w.later(time.Hour)
	want := `{"hub":true,"meeting":null,"place":null,"role":null,"user":{"avatar":"/api/v1/telegram/media/` +
		annaPicture + `","language":"ru","name":"Анна Смирнова"}}`
	// Тела нет, пустой объект, место null — одно и то же: продление без места.
	for i, body := range []string{"", "{}", `{"place":null}`} {
		a := w.request("app/place", token, body, true)
		if a.status != http.StatusOK {
			t.Fatalf("app/place из лички, тело %q: %d %s", body, a.status, a.raw)
		}
		if got := withoutSession(a); got != want {
			t.Fatalf("тело %q, ответ:\n%s\nждали:\n%s", body, got, want)
		}
		if s := w.sessionIn(a); s.UserID != adminID || s.PlaceID != "" || !s.Origin.Equal(now) ||
			!s.Exp.Equal(now.Add(time.Hour+webapp.SessionTTL)) {
			t.Fatalf("тело %q, сессия = %+v", body, s)
		}
		if asked := w.pictures.take(); !slices.Equal(asked, []int64{adminID}) {
			t.Fatalf("запрос %d: картинку спросили у %v", i+1, asked)
		}
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("членство без места: %v", calls)
	}
	if n := w.visits(adminID); n != 1 {
		t.Fatalf("посещений %d, ждали одно (дверь беседы): продление без места посещений не пишет", n)
	}
}

func TestSessionRecordsVisit(t *testing.T) {
	// «Открывал это место» (spec §7.2) пишут app/session и app/place у места; Mini App не дверью и отказ — не пишут.
	w := newWorld(t)
	w.open(vasyaUser, "")
	if a := w.request("app/session", opened(vasyaUser, w.place.ID), "", true); a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("не участник: %d %s", a.status, a.raw)
	}
	if n := w.visits(strangerID); n != 0 {
		t.Fatalf("посещений у не открывавшего дверью %d", n)
	}
	w.open(borisUser, w.place.ID)
	topic := mustTopicPlace(t, w, 7)
	token, _ := w.open(borisUser, topic.ID)
	if n := w.visits(memberID); n != 2 {
		t.Fatalf("посещений %d, ждали 2: беседа и тема", n)
	}
	// app/place освежает отметку того же места, строк не прибавляя.
	dbExec(t, w.address, `UPDATE telegram.visits SET last_at = last_at - interval '1 day' WHERE place_id = $1`,
		topic.ID)
	var before, after time.Time
	scanOne(t, w.address, "SELECT last_at FROM telegram.visits WHERE place_id = $1", topic.ID, &before)
	if a := w.request("app/place", token, "", true); a.status != http.StatusOK {
		t.Fatalf("app/place: %d %s", a.status, a.raw)
	}
	scanOne(t, w.address, "SELECT last_at FROM telegram.visits WHERE place_id = $1", topic.ID, &after)
	if !after.After(before) || w.visits(memberID) != 2 {
		t.Fatalf("после app/place last_at %s (было %s), строк %d", after, before, w.visits(memberID))
	}
}

func TestSessionBotNotAdmin(t *testing.T) {
	// M3: бот в беседе не админ — Telegram может не показывать ему участников (скрытые участники), и «никто» или отказ
	// о беседе значат «Cord не видит участников», а не «только для участников» или «Cord больше нет в беседе». Решает
	// положение бота из учёта, а не текст Telegram.
	w := newWorld(t)
	w.bind(w.place.ID)
	gone := `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the supergroup chat"}`
	// Причина в журнале различает, чем ответил Telegram боту-неадмину: «никто» или отказ о беседе. Её ждёт живая
	// проверка бота без прав в супергруппе со скрытыми участниками (шаг 5 выкатки 3.1).
	const (
		nobody  = "бот не админ беседы: Telegram ответил «никто»"
		refused = "бот не админ беседы: Telegram отказал о беседе"
	)
	for _, c := range []struct {
		name, bot, refusal string
		status             int
		code, reason       string
	}{
		{"бот не админ, Telegram: left", "member", "", http.StatusForbidden, "TG_BOT_NOT_ADMIN", nobody},
		{"бот не админ, отказ CHAT_ADMIN_REQUIRED", "member",
			`{"ok":false,"error_code":400,"description":"Bad Request: CHAT_ADMIN_REQUIRED"}`, http.StatusForbidden,
			"TG_BOT_NOT_ADMIN", refused},
		{"бот не админ, отказ 403", "member", gone, http.StatusForbidden, "TG_BOT_NOT_ADMIN", refused},
		{"положение бота неизвестно, Telegram: left", "", "", http.StatusForbidden, "TG_BOT_NOT_ADMIN", nobody},
		{"бот админ, Telegram: left", "administrator", "", http.StatusForbidden, "TG_NOT_MEMBER",
			"не участник беседы"},
		{"бот админ, отказ 403", "administrator", gone, http.StatusGone, "TG_PLACE_GONE",
			"Telegram: бота в беседе нет"},
	} {
		w.botIs(c.bot)
		w.tg.refuse["getChatMember"] = c.refusal
		before := len(w.log.String())
		a := w.request("app/session", opened(vasyaUser, w.place.ID), "", true)
		if a.status != c.status || a.code() != c.code {
			t.Errorf("%s: %d %s, ждали %d %s", c.name, a.status, a.raw, c.status, c.code)
		}
		if logged := w.log.String()[before:]; !strings.Contains(logged, `"reason":"`+c.reason+`"`) {
			t.Errorf("%s: в журнале нет причины %q: %s", c.name, c.reason, logged)
		}
		for _, leak := range []string{chatTitle, "Планёрка", roomID} {
			if strings.Contains(a.raw, leak) {
				t.Errorf("%s: отказ раскрывает %q: %s", c.name, leak, a.raw)
			}
		}
	}
	delete(w.tg.refuse, "getChatMember")
	w.botIs("member")
	a := w.request("app/session", opened(vasyaUser, w.place.ID), "", true)
	if a.body["detail"] != "Cord не видит участников беседы. Сделайте Cord администратором беседы" {
		t.Fatalf("фраза отказа: %s", a.raw)
	}
	// Участника бот-неадмин всё же видит — Telegram ответил «member»: сессия как обычно.
	if _, a := w.open(borisUser, w.place.ID); a.body["role"] != "member" {
		t.Fatalf("участник при боте-неадмине: %s", a.raw)
	}
	// Вход и продление — тот же отказ; ядро о попытке не знает.
	token := "Session " + sessionFor(webapp.Session{UserID: strangerID, PlaceID: w.place.ID, Origin: now,
		Exp: now.Add(webapp.SessionTTL)})
	if _, err := w.st.EnsureIdentity(t.Context(), store.Person{UserID: strangerID, FirstName: "Вася"}, unrevoked()); err != nil {
		t.Fatal(err)
	}
	for _, route := range []string{"app/enter", "app/place"} {
		if a := w.request(route, token, "{}", true); a.status != http.StatusForbidden || a.code() != "TG_BOT_NOT_ADMIN" {
			t.Errorf("%s: %d %s, ждали 403 TG_BOT_NOT_ADMIN", route, a.status, a.raw)
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро узнало о попытке: %+v", calls)
	}
}

func TestSessionTopicFlag(t *testing.T) {
	// L1: тема, имени которой служба не знает (её создали до бота), — topicName null, но topic true: экран говорит
	// «У этой темы…», а не «У беседы…». Место всей беседы — topic false.
	w := newWorld(t)
	unnamed := mustTopicPlace(t, w, 9)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	named := mustTopicPlace(t, w, 7)
	for _, c := range []struct {
		name  string
		place string
		want  map[string]any
	}{
		{"тема без имени", unnamed.ID, map[string]any{"id": unnamed.ID, "chatTitle": chatTitle, "topicName": nil,
			"topic": true, "picture": nil, "emoji": nil}},
		{"тема с именем", named.ID, map[string]any{"id": named.ID, "chatTitle": chatTitle, "topicName": topicName,
			"topic": true, "picture": nil, "emoji": nil}},
		{"вся беседа", w.place.ID, map[string]any{"id": w.place.ID, "chatTitle": chatTitle, "topicName": nil,
			"topic": false, "picture": nil, "emoji": nil}},
	} {
		token, a := w.open(borisUser, c.place)
		if got, want := canonical(mustJSON(a.body["place"])), canonical(mustJSON(c.want)); got != want {
			t.Errorf("%s, app/session: место %s, ждали %s", c.name, got, want)
		}
		a = w.request("app/place", token, "", true)
		if got, want := canonical(mustJSON(a.body["place"])), canonical(mustJSON(c.want)); got != want {
			t.Errorf("%s, app/place: место %s, ждали %s", c.name, got, want)
		}
	}
}

// countingDoors — двери мест, что помнят, для каких мест API звал Refresh, и зовут настоящий.
type countingDoors struct {
	Doors
	mu        sync.Mutex
	refreshed []string
}

func (d *countingDoors) Refresh(ctx context.Context, placeID string) error {
	d.mu.Lock()
	d.refreshed = append(d.refreshed, placeID)
	d.mu.Unlock()
	return d.Doors.Refresh(ctx, placeID)
}

// take — места, для которых звали Refresh с прошлого take.
func (d *countingDoors) take() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := d.refreshed
	d.refreshed = nil
	return out
}

// countDoors — двери мира заменены считающими.
func (w *world) countDoors() *countingDoors {
	b := *w.api.backend.Load()
	doors := &countingDoors{Doors: b.Doors}
	b.Doors = doors
	w.api.Attach(&b)
	return doors
}

// topicDoor — ожидаемая дверь темы threadID с встречей title: sendMessage в тему (язык добавившей бота Анны —
// русский, набора эмодзи нет).
func topicDoor(threadID int64, placeID, title string) string {
	raw, _ := json.Marshal(map[string]any{"chat_id": chatID, "message_thread_id": threadID, "text": meetingDoor(title),
		"reply_markup": map[string]any{"inline_keyboard": [][]any{{map[string]any{"text": "Открыть Cord",
			"url": places.StartURL(botName, placeID), "style": "primary"}}}},
		"link_preview_options": map[string]any{"is_disabled": true}})
	return "sendMessage " + canonical(string(raw))
}

// sends — двери, что служба поставила в Telegram (тела — канонически).
func (w *world) sends() []string {
	var out []string
	for _, call := range w.tg.take("sendMessage") {
		method, body, _ := strings.Cut(call, " ")
		out = append(out, method+" "+canonical(body))
	}
	return out
}

func TestEnterTopicWithoutDoorRefreshes(t *testing.T) {
	// Review Focus 5 (H1): встреча темы, созданная до шага 3.1, двери в теме не имеет. Первый вход зовёт Refresh её
	// места — и дверь встаёт в тему; дальше дверь есть, и вход Refresh не зовёт. Потерянную дверь темы (удалили в
	// беседе) вход не возвращает; место беседы без двери ведёт settle, а не вход.
	w := newWorld(t)
	doors := w.countDoors()
	topic := mustTopicPlace(t, w, 7)
	w.bind(topic.ID)
	token, _ := w.open(borisUser, topic.ID)
	w.tg.take()

	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if got := doors.take(); !slices.Equal(got, []string{topic.ID}) {
		t.Fatalf("Refresh звали для %v, ждали место темы", got)
	}
	if got, want := w.sends(), []string{topicDoor(7, topic.ID, chatTitle)}; !slices.Equal(got, want) {
		t.Fatalf("двери:\n%v\nждали:\n%v", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if place, _, _ := w.st.PlaceByID(t.Context(), topic.ID); place.DoorMessageID != topicDoorID ||
		place.DoorTitle != chatTitle {
		t.Fatalf("дверь темы в учёте: %+v", place)
	}

	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("второй вход: %d %s", a.status, a.raw)
	}
	if got := doors.take(); len(got) != 0 {
		t.Fatalf("дверь темы есть — Refresh звали для %v", got)
	}

	lost := mustTopicPlace(t, w, 9)
	if err := w.st.SetDoor(t.Context(), lost.ID, store.Door{MessageID: 500}); err != nil {
		t.Fatal(err)
	}
	if err := w.st.MarkDoorLost(t.Context(), lost.ID, 500); err != nil {
		t.Fatal(err)
	}
	// Одна встреча — одно место (шаг 4б): у каждого места своя встреча.
	w.bindAs(lost.ID, otherRoom, w.titleOf(lost.ID))
	w.bindAs(w.place.ID, "26fd2706-8baf-433b-82eb-8c7fada847da", w.titleOf(w.place.ID))
	if err := w.st.SetDoor(t.Context(), w.place.ID, store.Door{}); err != nil {
		t.Fatal(err)
	}
	for _, placeID := range []string{lost.ID, w.place.ID} {
		token, _ := w.open(borisUser, placeID)
		if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
			t.Fatalf("вход: %d %s", a.status, a.raw)
		}
	}
	if got := doors.take(); len(got) != 0 {
		t.Fatalf("потерянная дверь темы, место беседы без двери — Refresh звали для %v", got)
	}
	if got := w.sends(); len(got) != 0 {
		t.Fatalf("двери: %v", got)
	}
}

func TestCreateInTopicPostsDoor(t *testing.T) {
	// Review Focus 5 (H1): админ создаёт встречу в теме форума — дверь встаёт в эту тему, одна, с названием встречи,
	// и закрепляется; дверь General (место беседы) не трогается.
	w := newWorld(t)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	topic := mustTopicPlace(t, w, 7)
	token, _ := w.open(annaUser, topic.ID)
	w.tg.take()
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	calls := w.tg.take("sendMessage", "editMessageText", "pinChatMessage")
	if len(calls) != 2 || !strings.HasPrefix(calls[1], "pinChatMessage ") {
		t.Fatalf("вызовы Telegram %v: ждали дверь в теме и её закреп", calls)
	}
	_, body, _ := strings.Cut(calls[0], " ")
	if got, want := "sendMessage "+canonical(body), topicDoor(7, topic.ID, topicName); got != want {
		t.Fatalf("дверь темы:\n%s\nждали:\n%s", got, want)
	}
	place, _, _ := w.st.PlaceByID(t.Context(), topic.ID)
	if place.DoorMessageID != topicDoorID || !place.DoorPinned || place.DoorTitle != topicName {
		t.Fatalf("дверь темы в учёте: %+v", place)
	}
	if general, _, _ := w.st.PlaceByID(t.Context(), w.place.ID); general.DoorMessageID != doorID ||
		general.DoorTitle != "" {
		t.Fatalf("дверь General: %+v", general)
	}
}

// Ключи картинок тестов — по образцу store (22 знака base64url).
const (
	annaPicture  = "AnnaPictureKey00000001"
	borisPicture = "BorisPictureKey0000002"
)

// userOf — поле user ответа сессии, канонически.
func userOf(a answer) string { return canonical(mustJSON(a.body["user"])) }

func TestSessionCarriesAvatar(t *testing.T) {
	// Ответ сессии несёт адрес аватарки человека со своего домена (`media/<ключ>`); картинки нет — null. Из лички (без
	// места) тому, кому хаб не открыт, — null, и картинка не спрашивается: человек в учёт не пишется. Не-участнику —
	// отказ до картинки.
	w := newWorld(t)
	w.pictures.set(adminID, annaPicture)
	private, a := w.open(annaUser, "")
	if got := userOf(a); got != `{"avatar":null,"language":"ru","name":"Анна Смирнова"}` {
		t.Fatalf("из лички: %s", got)
	}
	if asked := w.pictures.take(); len(asked) != 0 {
		t.Fatalf("из лички спросили картинку: %v", asked)
	}

	token, a := w.open(annaUser, w.place.ID)
	if got := userOf(a); got != `{"avatar":"/api/v1/telegram/media/`+annaPicture+
		`","language":"ru","name":"Анна Смирнова"}` {
		t.Fatalf("дверью: %s", got)
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{adminID}) {
		t.Fatalf("спросили %v", asked)
	}
	_, a = w.open(borisUser, w.place.ID)
	if got := userOf(a); got != `{"avatar":null,"language":"en","name":"Борис"}` {
		t.Fatalf("без картинки: %s", got)
	}
	w.pictures.take()

	// Продление у места — с картинкой; продление сессии из лички — тоже: Анна открыла Cord дверью, хаб ей открыт
	// (Ruling 5 шага 5).
	a = w.request("app/place", token, "", true)
	if a.status != http.StatusOK || userOf(a) != `{"avatar":"/api/v1/telegram/media/`+annaPicture+
		`","language":"ru","name":"Анна Смирнова"}` {
		t.Fatalf("app/place: %d %s", a.status, a.raw)
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{adminID}) {
		t.Fatalf("app/place спросил %v", asked)
	}
	a = w.request("app/place", private, "", true)
	if a.status != http.StatusOK || userOf(a) != `{"avatar":"/api/v1/telegram/media/`+annaPicture+
		`","language":"ru","name":"Анна Смирнова"}` {
		t.Fatalf("app/place из лички: %d %s", a.status, a.raw)
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{adminID}) {
		t.Fatalf("app/place из лички спросил %v", asked)
	}

	// Посторонний — отказ, о нём Telegram не спрашивают.
	if a := w.request("app/session", opened(vasyaUser, w.place.ID), "", true); a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("посторонний: %d %s", a.status, a.raw)
	}
	if asked := w.pictures.take(); len(asked) != 0 {
		t.Fatalf("о постороннем спросили %v", asked)
	}
}

func TestEnterSendsAvatarToCore(t *testing.T) {
	// Вход несёт ядру адрес аватарки (ядро кладёт его в снимок встречи); картинки нет — поля нет вовсе: пустую строку
	// ядро не принимает.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.pictures.set(memberID, borisPicture)
	token, _ := w.open(borisUser, w.place.ID)
	w.pictures.take()
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 1 || calls[0].Body["avatar"] != "/api/v1/telegram/media/"+borisPicture {
		t.Fatalf("ядру: %+v", calls)
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{memberID}) {
		t.Fatalf("спросили %v", asked)
	}
	w.pictures.set(memberID, "")
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход без картинки: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 1 || strings.Contains(calls[0].Raw, "avatar") {
		t.Fatalf("без картинки ядру: %+v", calls)
	}
}

func TestCreateSendsAvatarToCore(t *testing.T) {
	w := newWorld(t)
	w.pictures.set(adminID, annaPicture)
	token, _ := w.open(annaUser, w.place.ID)
	w.pictures.take()
	if a := w.request("app/places/current/meeting", token, `{"title":"Планёрка"}`, true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 1 || calls[0].Path != "/internal/telegram/rooms" ||
		calls[0].Body["avatar"] != "/api/v1/telegram/media/"+annaPicture {
		t.Fatalf("ядру: %+v", calls)
	}
	if asked := w.pictures.take(); !slices.Equal(asked, []int64{adminID}) {
		t.Fatalf("спросили %v", asked)
	}
}

func TestSpareNameKeepsAvatar(t *testing.T) {
	// Повтор с запасным именем — тот же вход: та же аватарка, и картинка не спрашивается второй раз.
	w := newWorld(t)
	w.bind(w.place.ID)
	const id int64 = 8000000035
	user := map[string]any{"id": id, "first_name": "Cord", "username": "cordfan", "language_code": "ru"}
	w.tg.set(id, "member")
	w.pictures.set(id, borisPicture)
	token, _ := w.open(user, w.place.ID)
	w.pictures.take()
	w.core.respond(nameGate(map[string]string{"Cord": "NAME_RESERVED"}))
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	want := "/api/v1/telegram/media/" + borisPicture
	if len(calls) != 2 || calls[1].Body["name"] != "@cordfan" || calls[0].Body["avatar"] != want ||
		calls[1].Body["avatar"] != want {
		t.Fatalf("ядру: %+v", calls)
	}
	if asked := w.pictures.take(); len(asked) != 1 {
		t.Fatalf("картинку спросили %d раз, ждали один", len(asked))
	}

	// Создание запасным именем — так же.
	const admin int64 = 8000000036
	creator := map[string]any{"id": admin, "first_name": "Support", "username": "helper", "language_code": "en"}
	w.tg.set(admin, "administrator")
	w.pictures.set(admin, annaPicture)
	topic, _, err := w.st.EnsurePlace(t.Context(), chatID, 9)
	if err != nil {
		t.Fatal(err)
	}
	token, _ = w.open(creator, topic.ID)
	w.core.respond(nameGate(map[string]string{"Support": "NAME_RESERVED"}))
	if a := w.request("app/places/current/meeting", token, `{"title":"Планёрка"}`, true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	calls = w.core.take()
	want = "/api/v1/telegram/media/" + annaPicture
	if len(calls) != 2 || calls[1].Body["name"] != "@helper" || calls[0].Body["avatar"] != want ||
		calls[1].Body["avatar"] != want {
		t.Fatalf("ядру при создании: %+v", calls)
	}
}

func TestEnterWithoutPictures(t *testing.T) {
	// Картинок нет (Backend.Pictures nil) — ответы сессии с avatar null, а в теле ядру поля avatar нет вовсе.
	w := newWorld(t)
	b := *w.api.backend.Load()
	b.Pictures = nil
	w.api.Attach(&b)
	token, a := w.open(annaUser, w.place.ID)
	if got := userOf(a); got != `{"avatar":null,"language":"ru","name":"Анна Смирнова"}` {
		t.Fatalf("сессия: %s", got)
	}
	if a := w.request("app/places/current/meeting", token, `{"title":"Планёрка"}`, true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	boris, _ := w.open(borisUser, w.place.ID)
	if a := w.request("app/enter", boris, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 {
		t.Fatalf("запросов к ядру %d", len(calls))
	}
	for _, c := range calls {
		if strings.Contains(c.Raw, "avatar") {
			t.Fatalf("без картинок ядру ушло %s", c.Raw)
		}
	}
	if asked := w.pictures.take(); len(asked) != 0 {
		t.Fatalf("без картинок спросили %v", asked)
	}
}

// Ключи картинки беседы и эмодзи тем — по образцу store (22 знака base64url); эмодзи — номера вымышленные.
const (
	chatPicture  = "ChatPictureKey00000003"
	emojiPicture = "EmojiPictureKey0000004"
	smileEmoji   = "5312536423851630001"
)

func TestSessionCarriesPlacePictures(t *testing.T) {
	// Ответ сессии несёт картинку беседы и эмодзи темы со своего домена (`media/<ключ>`) — и у беседы, что была в
	// учёте до картинок: её спрашивают с отпечатком фото из учёта. Беседа без фото и тема без эмодзи (или без
	// картинки эмодзи) — null; картинок нет вовсе (Pictures nil) — оба null.
	w := newWorld(t)
	chat, _, err := w.st.ChatByID(t.Context(), chatID)
	if err != nil {
		t.Fatal(err)
	}
	chat.PhotoFileUniqueID = "photo-1"
	if err := w.st.UpsertChat(t.Context(), chat); err != nil {
		t.Fatal(err)
	}
	w.pictures.chats[chatID] = chatPicture
	w.pictures.emoji[smileEmoji] = emojiPicture
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName,
		IconCustomEmojiID: smileEmoji}); err != nil {
		t.Fatal(err)
	}
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 8, Name: "КС"}); err != nil {
		t.Fatal(err)
	}
	withEmoji, plain := mustTopicPlace(t, w, 7), mustTopicPlace(t, w, 8)
	path := func(key string) string { return "/api/v1/telegram/media/" + key }
	chatAsk := "chat " + strconv.FormatInt(chatID, 10) + " photo-1"
	for _, c := range []struct {
		name, place  string
		picture, ico any
		asks         []string
	}{
		{"вся беседа", w.place.ID, path(chatPicture), nil, []string{chatAsk}},
		{"тема с эмодзи", withEmoji.ID, path(chatPicture), path(emojiPicture), []string{chatAsk, "emoji " + smileEmoji}},
		{"тема без эмодзи", plain.ID, path(chatPicture), nil, []string{chatAsk}},
	} {
		token, a := w.open(borisUser, c.place)
		place := a.body["place"].(map[string]any)
		if place["picture"] != c.picture || place["emoji"] != c.ico {
			t.Errorf("%s, app/session: картинка %v, эмодзи %v; ждали %v, %v", c.name, place["picture"],
				place["emoji"], c.picture, c.ico)
		}
		if asks := w.pictures.placeAsks(); !slices.Equal(asks, c.asks) {
			t.Errorf("%s, app/session: спросили %v, ждали %v", c.name, asks, c.asks)
		}
		a = w.request("app/place", token, "", true)
		place = a.body["place"].(map[string]any)
		if place["picture"] != c.picture || place["emoji"] != c.ico {
			t.Errorf("%s, app/place: картинка %v, эмодзи %v", c.name, place["picture"], place["emoji"])
		}
		w.pictures.placeAsks()
	}

	// Вход — тоже открытие места: картинку беседы спрашивают (так беседу без отпечатка фото сверяют с Telegram).
	w.bind(w.place.ID)
	entering, _ := w.open(borisUser, w.place.ID)
	w.pictures.placeAsks()
	if a := w.request("app/enter", entering, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if asks := w.pictures.placeAsks(); !slices.Equal(asks, []string{chatAsk}) {
		t.Fatalf("вход: спросили %v, ждали %v", asks, []string{chatAsk})
	}

	// Картинки эмодзи нет (ещё не добыта) и у беседы нет фото — null.
	delete(w.pictures.emoji, smileEmoji)
	delete(w.pictures.chats, chatID)
	_, a := w.open(borisUser, withEmoji.ID)
	if place := a.body["place"].(map[string]any); place["picture"] != nil || place["emoji"] != nil ||
		!strings.Contains(a.raw, `"picture":null`) || !strings.Contains(a.raw, `"emoji":null`) {
		t.Fatalf("без картинок: %s", a.raw)
	}

	// Картинок нет вовсе — оба null, и их не спрашивают.
	b := *w.api.backend.Load()
	b.Pictures = nil
	w.api.Attach(&b)
	w.pictures.placeAsks()
	_, a = w.open(borisUser, withEmoji.ID)
	if place := a.body["place"].(map[string]any); place["picture"] != nil || place["emoji"] != nil ||
		place["topicName"] != topicName {
		t.Fatalf("Pictures nil: %s", a.raw)
	}
	if asks := w.pictures.placeAsks(); len(asks) != 0 {
		t.Fatalf("Pictures nil, а спросили %v", asks)
	}
}

// presencePath — дверь ядра «кто сидит во встречах мест» (шаг 5).
const presencePath = "/internal/telegram/presence"

// withPresence — у API снимки ядра о сидящих (Backend.Presence) над тем же подменным ядром и по часам мира. Без него
// (как в прочих тестах) Presence нет — вход друзей не записывает (Ruling 16).
func (w *world) withPresence() {
	w.t.Helper()
	b := *w.api.backend.Load()
	b.Presence = presence.New(b.Core, w.clock)
	w.api.Attach(&b)
}

// hashOf — хэш личности человека: так его называет ядро в снимке сидящих.
func (w *world) hashOf(user int64) string {
	w.t.Helper()
	_, identity, found, err := w.st.Identity(w.t.Context(), user)
	if err != nil || !found {
		w.t.Fatalf("личность %d: %v, найдена %v", user, err, found)
	}
	return store.IdentityHash(identity)
}

// crowd — n людей Telegram в учёте, с личностями (номера с 8100000000 по возрастанию): их номера и хэши.
func (w *world) crowd(n int) ([]int64, []string) {
	w.t.Helper()
	ids, hashes := make([]int64, n), make([]string, n)
	for i := range n {
		ids[i] = 8100000000 + int64(i)
		identity, err := w.st.EnsureIdentity(w.t.Context(), store.Person{UserID: ids[i], FirstName: "Гость"}, unrevoked())
		if err != nil {
			w.t.Fatal(err)
		}
		hashes[i] = store.IdentityHash(identity)
	}
	return ids, hashes
}

// sitting — подменное ядро: в каждой спрошенной встрече на связи seated, подключаются joining; прочие запросы — как
// обычно.
func sitting(seated, joining []string) func(c coreCall) (int, string) {
	return func(c coreCall) (int, string) {
		if c.Path != presencePath {
			return 0, ""
		}
		rooms, _ := c.Body["rooms"].([]any)
		answer := []map[string]any{}
		for _, room := range rooms {
			answer = append(answer, map[string]any{"roomId": room, "state": "live", "people": len(seated),
				"seated": append([]string{}, seated...), "joining": append([]string{}, joining...)})
		}
		return http.StatusOK, mustJSON(answer)
	}
}

// presenceAsks — тела запросов снимка среди calls (канонически).
func presenceAsks(calls []coreCall) []string {
	var asks []string
	for _, c := range calls {
		if c.Path == presencePath {
			asks = append(asks, c.Method+" "+canonical(c.Raw))
		}
	}
	return asks
}

// friendsOf — номера друзей человека по учёту, от свежих к давним.
func (w *world) friendsOf(user int64) []int64 {
	w.t.Helper()
	friends, err := w.st.Friends(w.t.Context(), user, store.FriendsKeep)
	if err != nil {
		w.t.Fatal(err)
	}
	ids := []int64{}
	for _, f := range friends {
		ids = append(ids, f.UserID)
	}
	return ids
}

func TestEnterRecordsCompany(t *testing.T) {
	// Во встрече сидит Борис, подключается «Невидимка», входит Анна — после ответа ядра служба спрашивает свежий снимок
	// встречи (ключом службы, без адреса человека) и пишет пары: Анна — Борис и Анна — «Невидимка», по две строки
	// (spec §7.8: «Невидимка» друзей получает). Ответ ядра браузеру — как есть.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.withPresence()
	w.open(borisUser, w.place.ID)
	ghosts, ghostHashes := w.crowd(1)
	if err := w.st.SetInvisible(t.Context(), ghosts[0], true); err != nil {
		t.Fatal(err)
	}
	token, _ := w.open(annaUser, w.place.ID)
	w.core.take()
	w.core.respond(sitting([]string{w.hashOf(memberID)}, []string{w.hashOf(adminID), ghostHashes[0]}))
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusOK || a.raw != admission(roomID, "Планёрка") {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 2 || calls[0].Path != "/internal/telegram/rooms/"+roomID+"/enter" {
		t.Fatalf("запросы к ядру: %+v, ждали вход и снимок", calls)
	}
	if got, want := presenceAsks(calls), []string{"POST " + `{"rooms":["` + roomID + `"]}`}; !slices.Equal(got, want) {
		t.Fatalf("снимок: %v, ждали %v", got, want)
	}
	h := calls[1].Header
	if h.Get("X-Service-Secret") != keys.Text(secret, keys.Service) || h.Get("X-Real-IP") != "" ||
		h.Get("X-Internal-Secret") != "" {
		t.Fatalf("заголовки снимка: %v — ждали ключ службы без адреса человека", h)
	}
	if got := w.friendsOf(adminID); !slices.Equal(got, []int64{memberID, ghosts[0]}) {
		t.Fatalf("друзья Анны: %v, ждали Бориса и «Невидимку»", got)
	}
	if got := w.friendsOf(memberID); !slices.Equal(got, []int64{adminID}) {
		t.Fatalf("друзья Бориса: %v, ждали Анну", got)
	}
	if got := w.friendsOf(ghosts[0]); !slices.Equal(got, []int64{adminID}) {
		t.Fatalf("друзья «Невидимки»: %v, ждали Анну", got)
	}
}

func TestEnterAloneRecordsNothing(t *testing.T) {
	// Во встрече только сам вошедший — ядро спрошено, друзей нет. Сидит тот, кого нет в учёте (хэш стёртого, чужой
	// хэш), — тоже никого.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.withPresence()
	token, _ := w.open(annaUser, w.place.ID)
	own := w.hashOf(adminID)
	stranger := strings.Repeat("ab", 32)
	for name, room := range map[string][2][]string{
		"один, подключается": {nil, {own}},
		"один, уже на связи": {{own}, {own}},
		"с тем, кого нет":    {{stranger}, {own}},
	} {
		w.core.take()
		w.core.respond(sitting(room[0], room[1]))
		if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
			t.Fatalf("%s: вход %d %s", name, a.status, a.raw)
		}
		if asks := presenceAsks(w.core.take()); len(asks) != 1 {
			t.Fatalf("%s: снимков %d, ждали 1", name, len(asks))
		}
		if got := w.friendsOf(adminID); len(got) != 0 {
			t.Fatalf("%s: друзья %v", name, got)
		}
	}
}

func TestEnterIntoCrowdRecordsNothing(t *testing.T) {
	// Больше 30 других (сидят и подключаются, вместе) — эфир, а не компания: друзей нет, хотя снимок спрошен. Ровно
	// 30 — пары со всеми.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.withPresence()
	token, _ := w.open(annaUser, w.place.ID)
	own := w.hashOf(adminID)
	ids, hashes := w.crowd(31)
	for _, c := range []struct {
		name            string
		seated, joining []string
		want            []int64
	}{
		{"31 сидят", hashes, []string{own}, []int64{}},
		{"25 сидят, 6 подключаются", hashes[:25], append([]string{own}, hashes[25:]...), []int64{}},
		{"30: 20 сидят, 10 подключаются", hashes[:20], append([]string{own}, hashes[20:30]...), ids[:30]},
	} {
		w.core.take()
		w.core.respond(sitting(c.seated, c.joining))
		if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK {
			t.Fatalf("%s: вход %d %s", c.name, a.status, a.raw)
		}
		if asks := presenceAsks(w.core.take()); len(asks) != 1 {
			t.Fatalf("%s: снимков %d, ждали 1", c.name, len(asks))
		}
		if got := w.friendsOf(adminID); !slices.Equal(got, c.want) {
			t.Fatalf("%s: друзей %d, ждали %d", c.name, len(got), len(c.want))
		}
	}
}

func TestEnterSurvivesPresenceFailure(t *testing.T) {
	// Снимка нет — ядро на presence ответило 500, ещё без этой двери (404 без кода — образ до шага 5) или Presence у
	// API нет вовсе (Ruling 16): вход — 200 с ответом ядра, друзей нет, в журнале — предупреждение без хэшей.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.open(borisUser, w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	boris := w.hashOf(memberID)

	// Presence нет — ядро о снимке не спрошено.
	w.core.take()
	w.core.respond(sitting([]string{boris}, nil))
	if a := w.request("app/enter", token, "{}", true); a.status != http.StatusOK ||
		a.raw != admission(roomID, "Планёрка") {
		t.Fatalf("без Presence: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 1 || len(presenceAsks(calls)) != 0 {
		t.Fatalf("без Presence: запросы к ядру %+v, ждали только вход", calls)
	}

	w.withPresence()
	for name, refusal := range map[string][2]any{
		"500":          {http.StatusInternalServerError, `{"code":"","detail":"` + boris + `"}`},
		"404 без кода": {http.StatusNotFound, `{"status":404,"detail":"Not Found"}`},
	} {
		w.core.take()
		w.core.respond(func(c coreCall) (int, string) {
			if c.Path == presencePath {
				return refusal[0].(int), refusal[1].(string)
			}
			return 0, ""
		})
		quiet := w.log.String()
		a := w.request("app/enter", token, "{}", true)
		if a.status != http.StatusOK || a.raw != admission(roomID, "Планёрка") {
			t.Fatalf("%s: вход %d %s", name, a.status, a.raw)
		}
		if asks := presenceAsks(w.core.take()); len(asks) != 1 {
			t.Fatalf("%s: снимков %d, ждали 1", name, len(asks))
		}
		if got := w.friendsOf(adminID); len(got) != 0 {
			t.Fatalf("%s: друзья %v", name, got)
		}
		journal := strings.TrimPrefix(w.log.String(), quiet)
		if !strings.Contains(journal, `"level":"WARN"`) || !strings.Contains(journal, "друзья не записаны") {
			t.Fatalf("%s: в журнале нет предупреждения: %s", name, journal)
		}
		if strings.Contains(journal, boris) || strings.Contains(journal, roomID) {
			t.Fatalf("%s: в журнале хэш или номер встречи: %s", name, journal)
		}
	}
}

func TestEnterSurvivesFriendsFailure(t *testing.T) {
	// Ruling 23: запись друзей сорвалась (взаимная блокировка на пределе FriendsKeep — здесь её изображает триггер с
	// кодом 40P01) — вход 200, друзей нет, в журнале — предупреждение с кодом ошибки базы и без хэшей.
	w := newWorld(t)
	w.bind(w.place.ID)
	w.withPresence()
	w.open(borisUser, w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	boris, anna := w.hashOf(memberID), w.hashOf(adminID)
	dbExec(t, w.address, `CREATE FUNCTION telegram.test_deadlock() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`)
	dbExec(t, w.address, `CREATE TRIGGER test_deadlock BEFORE INSERT ON telegram.friends
		FOR EACH ROW EXECUTE FUNCTION telegram.test_deadlock()`)
	w.core.respond(sitting([]string{boris}, []string{anna}))
	quiet := w.log.String()
	a := w.request("app/enter", token, "{}", true)
	if a.status != http.StatusOK || a.raw != admission(roomID, "Планёрка") {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if got := w.friendsOf(adminID); len(got) != 0 {
		t.Fatalf("друзья %v", got)
	}
	journal := strings.TrimPrefix(w.log.String(), quiet)
	if !strings.Contains(journal, `"level":"WARN"`) || !strings.Contains(journal, "40P01") {
		t.Fatalf("в журнале нет предупреждения с кодом: %s", journal)
	}
	if strings.Contains(journal, boris) || strings.Contains(journal, anna) {
		t.Fatalf("в журнале хэш: %s", journal)
	}
}

func TestCreateRecordsNothing(t *testing.T) {
	// Ruling 19: в только что созданной встрече никого нет — создание снимок не спрашивает и друзей не пишет, даже
	// если ядро назвало бы кого-то сидящим.
	w := newWorld(t)
	w.withPresence()
	w.open(borisUser, w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	w.core.take()
	w.core.respond(sitting([]string{w.hashOf(memberID)}, []string{w.hashOf(adminID)}))
	if a := w.request("app/places/current/meeting", token, "{}", true); a.status != http.StatusOK {
		t.Fatalf("создание: %d %s", a.status, a.raw)
	}
	if asks := presenceAsks(w.core.take()); len(asks) != 0 {
		t.Fatalf("создание спросило снимок: %v", asks)
	}
	if got := w.friendsOf(adminID); len(got) != 0 {
		t.Fatalf("друзья создателя: %v", got)
	}
}

// Хаб (шаг 5): вход в место из хаба — app/place с местом — и отзыв сессий и initData.

// otherChatID, otherChatTitle — вторая беседа мира (otherChat).
const (
	otherChatID    int64 = -1009876543210
	otherChatTitle       = "Другая беседа"
)

// placeBody — тело app/place с местом id.
func placeBody(id string) string { return `{"place":"` + id + `"}` }

// otherChat — вторая беседа с ботом-админом и её место. Люди в ней — те же, что в первой, пока тест не задаст иное
// (fakeTelegram.setIn).
func (w *world) otherChat() store.Place {
	w.t.Helper()
	ctx := w.t.Context()
	if err := w.st.UpsertChat(ctx, store.Chat{ID: otherChatID, Type: "supergroup", Title: otherChatTitle,
		Status: store.ChatActive, BotStatus: "administrator"}); err != nil {
		w.t.Fatal(err)
	}
	place, _, err := w.st.EnsurePlace(ctx, otherChatID, 0)
	if err != nil {
		w.t.Fatal(err)
	}
	return place
}

// visitsIn — сколько мест беседы chat открывал человек.
func (w *world) visitsIn(user, chat int64) int {
	w.t.Helper()
	var count int
	scanOne(w.t, w.address, `SELECT count(*) FROM telegram.visits AS v JOIN telegram.places AS p ON p.id = v.place_id
		WHERE v.user_id = $1 AND p.chat_id = `+strconv.FormatInt(chat, 10), user, &count)
	return count
}

// openedAt — `tma <initData>` человека user, открывшего дверь места startParam в момент at.
func openedAt(user map[string]any, startParam string, at time.Time) string {
	return "tma " + webapptest.Door(webapptest.Token, at, user, startParam)
}

// revocationKeyOf — ключ отзыва человека по описанию, а не кодом API: HMAC-SHA256 десятичной записи его номера ключом
// HKDF «telegram-revocation» из секрета установки.
func revocationKeyOf(user int64) []byte {
	h := hmac.New(sha256.New, keys.Derive(secret, keys.Revocation))
	h.Write([]byte(strconv.FormatInt(user, 10)))
	return h.Sum(nil)
}

// revoke — всё, что выдано человеку до момента before, отозвано (как после «Удалить мои данные»).
func (w *world) revoke(user int64, before time.Time) {
	w.t.Helper()
	if err := w.st.Revoke(w.t.Context(), revocationKeyOf(user), before); err != nil {
		w.t.Fatal(err)
	}
}

// sessionAt — сессия человека на месте place, выданная по initData в момент origin (действует 12 ч от него).
func sessionAt(user int64, place string, origin time.Time) string {
	return "Session " + sessionFor(webapp.Session{UserID: user, PlaceID: place, Origin: origin,
		Exp: origin.Add(webapp.SessionTTL)})
}

// wantNoPeopleInLog — в журнале нет номеров людей ids и строк leaks (сессии и initData, со схемой заголовка или без).
func (w *world) wantNoPeopleInLog(ids []int64, leaks ...string) {
	w.t.Helper()
	journal := w.log.String()
	for _, id := range ids {
		if strings.Contains(journal, strconv.FormatInt(id, 10)) {
			w.t.Errorf("в журнале номер человека %d: %s", id, journal)
		}
	}
	for _, leak := range leaks {
		if raw := strings.TrimPrefix(strings.TrimPrefix(leak, "Session "), "tma "); strings.Contains(journal, raw) {
			w.t.Errorf("в журнале сессия или initData: %s", journal)
		}
	}
}

func TestPlaceRetargetsSession(t *testing.T) {
	// Вход в место из хаба: сессия без места и app/place {place} — та же дверь, что кнопка в беседе: место и беседа,
	// членство, посещение, встреча места; новая сессия — к этому месту, человек и время выдачи прежние, срок — как у
	// продления. Поля hub в ответе с местом нет. Сама сессия хаба остаётся без места — её продление посещений не пишет.
	w := newWorld(t)
	w.tester(memberID)
	w.bind(w.place.ID)
	w.pictures.set(memberID, borisPicture)
	w.pictures.chats[chatID] = chatPicture
	hub, first := w.open(borisUser, "")
	if first.body["hub"] != true || w.visits(memberID) != 0 {
		t.Fatalf("сессия хаба: %s, посещений %d", first.raw, w.visits(memberID))
	}
	w.tg.take()
	w.pictures.placeAsks()

	a := w.request("app/place", hub, placeBody(w.place.ID), true)
	if a.status != http.StatusOK {
		t.Fatalf("app/place {place}: %d %s", a.status, a.raw)
	}
	if _, has := a.body["hub"]; has {
		t.Fatalf("у ответа с местом есть поле hub: %s", a.raw)
	}
	s := w.sessionIn(a)
	if s.UserID != memberID || s.PlaceID != w.place.ID || !s.Origin.Equal(now) ||
		!s.Exp.Equal(now.Add(webapp.SessionTTL)) {
		t.Fatalf("сессия места = %+v; ждали это место, прежнюю выдачу и срок продления", s)
	}
	if n := w.visits(memberID); n != 1 {
		t.Fatalf("посещений %d, ждали одно: место открыто из хаба", n)
	}
	// Членство спрошено (кэша ещё нет), картинка беседы — как при открытии места дверью (ChatOpened).
	if calls := w.tg.take("getChatMember"); len(calls) != 1 {
		t.Fatalf("getChatMember: %v, ждали один", calls)
	}
	if asks := w.pictures.placeAsks(); !slices.Equal(asks, []string{"chat " + strconv.FormatInt(chatID, 10) + " "}) {
		t.Fatalf("картинку беседы спросили %v", asks)
	}
	// Ответ — тот же, что у двери этого места.
	_, door := w.open(borisUser, w.place.ID)
	if got, want := withoutSession(a), withoutSession(door); got != want {
		t.Fatalf("ответ app/place {place}:\n%s\nждали как у двери:\n%s", got, want)
	}
	if door.body["role"] != "member" || canonical(mustJSON(door.body["meeting"])) !=
		canonical(`{"roomId":"`+roomID+`","title":"`+chatTitle+`"}`) {
		t.Fatalf("дверь: %s", door.raw)
	}

	// Через час: срок новой сессии — от сейчас, выдача прежняя; членство — снова из Telegram (кэш истёк); строк
	// посещений не прибавилось.
	w.later(time.Hour)
	w.tg.take()
	a = w.request("app/place", hub, placeBody(w.place.ID), true)
	if a.status != http.StatusOK {
		t.Fatalf("app/place {place} через час: %d %s", a.status, a.raw)
	}
	if s := w.sessionIn(a); s.PlaceID != w.place.ID || !s.Origin.Equal(now) ||
		!s.Exp.Equal(now.Add(time.Hour+webapp.SessionTTL)) {
		t.Fatalf("сессия места через час = %+v", s)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 1 {
		t.Fatalf("getChatMember через час: %v, ждали один", calls)
	}
	if n := w.visits(memberID); n != 1 {
		t.Fatalf("посещений %d, ждали одно", n)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("app/place ходил в ядро: %+v", calls)
	}
	// Сессией места человек входит во встречу.
	place := "Session " + a.body["session"].(string)
	if a := w.request("app/enter", place, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход сессией места: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 1 || calls[0].Path != "/internal/telegram/rooms/"+roomID+"/enter" {
		t.Fatalf("запросы к ядру: %+v", calls)
	}
	// Сессия хаба осталась без места: продление — без места, без посещения и без спроса о членстве; войти ею некуда.
	w.tg.take()
	a = w.request("app/place", hub, "", true)
	if a.status != http.StatusOK || a.body["place"] != nil || a.body["hub"] != true {
		t.Fatalf("продление сессии хаба: %d %s", a.status, a.raw)
	}
	if s := w.sessionIn(a); s.PlaceID != "" || !s.Origin.Equal(now) {
		t.Fatalf("продлённая сессия хаба = %+v", s)
	}
	if n := w.visits(memberID); n != 1 {
		t.Fatalf("продление сессии хаба записало посещение: %d", n)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("продление сессии хаба спросило членство: %v", calls)
	}
	if a := w.request("app/enter", hub, "{}", true); a.status != http.StatusNotFound || a.code() != "TG_PLACE_UNKNOWN" {
		t.Fatalf("вход сессией хаба: %d %s", a.status, a.raw)
	}
}

func TestPlaceRetargetFromAnotherPlace(t *testing.T) {
	// Сессия, выданная дверью одного места, открывает другое место человека — тему той же беседы и место другой
	// беседы: членство проверяется у каждого, посещение пишется каждому. Прежняя сессия остаётся на своём месте.
	w := newWorld(t)
	if err := w.st.UpsertTopic(t.Context(), store.Topic{ChatID: chatID, ThreadID: 7, Name: topicName}); err != nil {
		t.Fatal(err)
	}
	topic, other := mustTopicPlace(t, w, 7), w.otherChat()
	first, _ := w.open(borisUser, w.place.ID)
	w.tg.take()

	a := w.request("app/place", first, placeBody(topic.ID), true)
	if a.status != http.StatusOK {
		t.Fatalf("тема: %d %s", a.status, a.raw)
	}
	if got := canonical(mustJSON(a.body["place"])); got != canonical(mustJSON(map[string]any{"id": topic.ID,
		"chatTitle": chatTitle, "topicName": topicName, "topic": true, "picture": nil, "emoji": nil})) {
		t.Fatalf("место темы: %s", got)
	}
	if s := w.sessionIn(a); s.UserID != memberID || s.PlaceID != topic.ID || !s.Origin.Equal(now) {
		t.Fatalf("сессия темы = %+v", s)
	}
	// Членство в той же беседе — из кэша двери.
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("тема той же беседы спросила Telegram: %v", calls)
	}
	second := "Session " + a.body["session"].(string)
	a = w.request("app/place", second, placeBody(other.ID), true)
	if a.status != http.StatusOK || a.body["role"] != "member" {
		t.Fatalf("другая беседа: %d %s", a.status, a.raw)
	}
	if place := a.body["place"].(map[string]any); place["id"] != other.ID || place["chatTitle"] != otherChatTitle ||
		place["topic"] != false {
		t.Fatalf("место другой беседы: %s", a.raw)
	}
	if s := w.sessionIn(a); s.PlaceID != other.ID || !s.Origin.Equal(now) {
		t.Fatalf("сессия другой беседы = %+v", s)
	}
	// О другой беседе Telegram спрошен: членство — своё у каждой беседы.
	calls := w.tg.take("getChatMember")
	if len(calls) != 1 || !strings.Contains(calls[0], strconv.FormatInt(otherChatID, 10)) {
		t.Fatalf("getChatMember другой беседы: %v", calls)
	}
	if w.visitsIn(memberID, chatID) != 2 || w.visitsIn(memberID, otherChatID) != 1 {
		t.Fatalf("посещений: %d в первой беседе и %d во второй; ждали 2 и 1", w.visitsIn(memberID, chatID),
			w.visitsIn(memberID, otherChatID))
	}
	// Прежние сессии — на своих местах.
	for token, placeID := range map[string]string{first: w.place.ID, second: topic.ID} {
		a := w.request("app/place", token, "", true)
		if a.status != http.StatusOK || a.body["place"].(map[string]any)["id"] != placeID {
			t.Fatalf("прежняя сессия: %d %s, ждали место %s", a.status, a.raw, placeID)
		}
	}
}

func TestPlaceBadPlaceIsInvalid(t *testing.T) {
	// Место в теле app/place — только номер места (`p` и 22 знака base64url): иное — 400 INVALID_REQUEST без спроса
	// Telegram и без посещения. Номер по образцу, которого нет в учёте, — TG_PLACE_UNKNOWN, и в журнал он не идёт.
	w := newWorld(t)
	token, _ := w.open(borisUser, w.place.ID)
	w.tg.take()
	for name, body := range map[string]string{
		"короткий":     `{"place":"x"}`,
		"пустой":       `{"place":""}`,
		"21 знак":      `{"place":"p` + strings.Repeat("A", 21) + `"}`,
		"23 знака":     `{"place":"p` + strings.Repeat("A", 23) + `"}`,
		"не с p":       `{"place":"k` + strings.Repeat("A", 22) + `"}`,
		"чужой знак":   `{"place":"p` + strings.Repeat("A", 21) + `/"}`,
		"перевод":      `{"place":"p` + strings.Repeat("A", 22) + `\n"}`,
		"число":        `{"place":5}`,
		"объект":       `{"place":{"id":"` + w.place.ID + `"}}`,
		"не JSON":      `nope`,
		"хвост":        placeBody(w.place.ID) + ` x`,
		"тело-массив":  `["` + w.place.ID + `"]`,
		"тело-строка":  `"` + w.place.ID + `"`,
		"обрыв строки": `{"place":"` + w.place.ID,
	} {
		a := w.request("app/place", token, body, true)
		if a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
			t.Errorf("%s: %d %s, ждали 400 INVALID_REQUEST", name, a.status, a.raw)
		}
		if strings.Contains(a.raw, `"session"`) {
			t.Errorf("%s: отказ несёт сессию: %s", name, a.raw)
		}
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("негодное место спросило Telegram: %v", calls)
	}
	if n := w.visits(memberID); n != 1 {
		t.Fatalf("посещений %d, ждали одно (дверь)", n)
	}
	const unknown = "pZZZZZZZZZZZZZZZZZZZZZZ"
	if a := w.request("app/place", token, placeBody(unknown), true); a.status != http.StatusNotFound ||
		a.code() != "TG_PLACE_UNKNOWN" {
		t.Fatalf("места нет в учёте: %d %s, ждали 404 TG_PLACE_UNKNOWN", a.status, a.raw)
	}
	if strings.Contains(w.log.String(), unknown) {
		t.Fatalf("выдуманный номер места в журнале: %s", w.log.String())
	}
	// Место ушло (тему убрали) — TG_PLACE_GONE, как у двери.
	gone := mustTopicPlace(t, w, 9)
	dbExec(t, w.address, "UPDATE telegram.places SET gone_at = now() WHERE id = $1", gone.ID)
	if a := w.request("app/place", token, placeBody(gone.ID), true); a.status != http.StatusGone ||
		a.code() != "TG_PLACE_GONE" {
		t.Fatalf("место ушло: %d %s, ждали 410 TG_PLACE_GONE", a.status, a.raw)
	}
	if n := w.visits(memberID); n != 1 {
		t.Fatalf("после отказов посещений %d", n)
	}
}

func TestPlaceLimitBeforeBody(t *testing.T) {
	// SEC-004: предел сессий — до чтения тела app/place. Неразобранное тело тратит предел, а за пределом тело не
	// читается вовсе.
	w := newWorld(t)
	token, _ := w.open(borisUser, w.place.ID)
	for i := range sessionsPerPerson - 1 {
		if a := w.request("app/place", token, "nope", true); a.status != http.StatusBadRequest ||
			a.code() != "INVALID_REQUEST" {
			t.Fatalf("запрос %d с мусором: %d %s", i+1, a.status, a.raw)
		}
	}
	read := &watchedBody{body: placeBody(w.place.ID)}
	a := w.requestFrom("app/place", token, read, true)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("за пределом сессий: %d %s, ждали 429 с Retry-After", a.status, a.raw)
	}
	if read.read.Load() {
		t.Fatal("за пределом сессий тело прочитано")
	}
}

func TestPlaceRetargetNotMember(t *testing.T) {
	// Хаб открыт, а человек — не участник беседы места (номер места он узнал из пересланной двери): 403 TG_NOT_MEMBER
	// без названий, сессии и встречи; посещения нет, ядро не спрошено. «Никто» не запоминается: вступил — входит.
	w := newWorld(t)
	w.tester(strangerID)
	w.bind(w.place.ID)
	hub, _ := w.open(vasyaUser, "")
	a := w.request("app/place", hub, placeBody(w.place.ID), true)
	if a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("не участник: %d %s, ждали 403 TG_NOT_MEMBER", a.status, a.raw)
	}
	for _, leak := range []string{chatTitle, roomID, `"session"`, w.place.ID} {
		if strings.Contains(a.raw, leak) {
			t.Fatalf("отказ раскрывает %q: %s", leak, a.raw)
		}
	}
	if n := w.visits(strangerID); n != 0 {
		t.Fatalf("посещений у не участника %d", n)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро узнало о попытке: %+v", calls)
	}
	// Хаб у него по-прежнему открыт: сессия хаба продлевается.
	if a := w.request("app/place", hub, "", true); a.status != http.StatusOK || a.body["hub"] != true {
		t.Fatalf("сессия хаба после отказа: %d %s", a.status, a.raw)
	}
	w.tg.set(strangerID, "member")
	a = w.request("app/place", hub, placeBody(w.place.ID), true)
	if a.status != http.StatusOK || a.body["role"] != "member" || w.visits(strangerID) != 1 {
		t.Fatalf("вступивший: %d %s, посещений %d", a.status, a.raw, w.visits(strangerID))
	}
}

func TestPlaceNotMemberDropsVisits(t *testing.T) {
	// Review Focus 1: Telegram ответил «не участник» при боте-администраторе — посещения человека в местах этой беседы
	// стёрты (беседа пропадает из его хаба), в другой беседе — целы. Отказ, который о человеке ничего не говорит (бот
	// не админ, беседы нет, Telegram не ответил, спросить нельзя), посещений не трогает.
	w := newWorld(t)
	w.bind(w.place.ID)
	topic, other := mustTopicPlace(t, w, 7), w.otherChat()
	gone := `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the supergroup chat"}`
	down := `{"ok":false,"error_code":500,"description":"Internal Server Error"}`
	busy := budgetFunc(func(int64, time.Time) (bool, time.Duration) { return false, 300 * time.Millisecond })
	// visited — Борис снова участник обеих бесед и открыл дверью тему, другую беседу и саму беседу (сессия — на ней);
	// бот — админ, Telegram отвечает.
	visited := func(name string) string {
		t.Helper()
		w.botIs("administrator")
		delete(w.tg.refuse, "getChatMember")
		w.api.backend.Load().Members.Limit(nil)
		w.tg.setIn(chatID, memberID, "member")
		at := w.clock().Add(-time.Minute)
		var token string
		for _, placeID := range []string{topic.ID, other.ID, w.place.ID} {
			a := w.request("app/session", openedAt(borisUser, placeID, at), "", true)
			if a.status != http.StatusOK {
				t.Fatalf("%s: дверь: %d %s", name, a.status, a.raw)
			}
			token = "Session " + a.body["session"].(string)
		}
		if w.visitsIn(memberID, chatID) != 2 || w.visitsIn(memberID, otherChatID) != 1 {
			t.Fatalf("%s: до отказа посещений %d и %d", name, w.visitsIn(memberID, chatID),
				w.visitsIn(memberID, otherChatID))
		}
		return token
	}
	for _, c := range []struct {
		name, route, bot, refusal string
		budget                    webapp.Budget
		status                    int
		code                      string
		left                      int
	}{
		{"app/place, бот админ, Telegram: left", "app/place", "administrator", "", nil, 403, "TG_NOT_MEMBER", 0},
		{"app/place {place}", "retarget", "administrator", "", nil, 403, "TG_NOT_MEMBER", 0},
		{"app/enter", "app/enter", "administrator", "", nil, 403, "TG_NOT_MEMBER", 0},
		{"создание", "app/places/current/meeting", "administrator", "", nil, 403, "TG_NOT_MEMBER", 0},
		{"дверь", "app/session", "administrator", "", nil, 403, "TG_NOT_MEMBER", 0},
		{"бот не админ, Telegram: left", "app/place", "member", "", nil, 403, "TG_BOT_NOT_ADMIN", 2},
		{"бот не админ, отказ о беседе", "app/place", "member", gone, nil, 403, "TG_BOT_NOT_ADMIN", 2},
		{"бот админ, беседы нет", "app/place", "administrator", gone, nil, 410, "TG_PLACE_GONE", 2},
		{"Telegram не ответил", "app/place", "administrator", down, nil, 503, "TG_OFF", 2},
		{"спросить нельзя", "app/place", "administrator", "", busy, 429, "TG_RATE_LIMIT", 2},
	} {
		token := visited(c.name)
		// Его исключили из первой беседы; кэш членства истёк.
		w.tg.setIn(chatID, memberID, "left")
		w.later(webapp.CacheFor)
		w.botIs(c.bot)
		if c.refusal != "" {
			w.tg.refuse["getChatMember"] = c.refusal
		}
		w.api.backend.Load().Members.Limit(c.budget)
		var a answer
		switch c.route {
		case "app/session":
			a = w.request("app/session", openedAt(borisUser, w.place.ID, w.clock().Add(-time.Minute)), "", true)
		case "retarget":
			a = w.request("app/place", sessionAt(memberID, other.ID, w.clock()), placeBody(topic.ID), true)
		default:
			a = w.request(c.route, token, "{}", true)
		}
		if a.status != c.status || a.code() != c.code {
			t.Errorf("%s: %d %s, ждали %d %s", c.name, a.status, a.raw, c.status, c.code)
		}
		if got := w.visitsIn(memberID, chatID); got != c.left {
			t.Errorf("%s: посещений в беседе %d, ждали %d", c.name, got, c.left)
		}
		if got := w.visitsIn(memberID, otherChatID); got != 1 {
			t.Errorf("%s: посещений в другой беседе %d, ждали 1", c.name, got)
		}
	}
	// Стереть посещения не вышло (учёт отказал, в тексте отказа — номер человека): отказ человеку тот же, в журнале —
	// предупреждение с кодом ошибки базы, без её текста.
	token := visited("учёт отказал")
	dbExec(t, w.address, `CREATE FUNCTION telegram.test_keep_visits() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'отказ %', OLD.user_id USING ERRCODE = '40P01'; END $$`)
	dbExec(t, w.address, `CREATE TRIGGER test_keep_visits BEFORE DELETE ON telegram.visits
		FOR EACH ROW EXECUTE FUNCTION telegram.test_keep_visits()`)
	w.tg.setIn(chatID, memberID, "left")
	w.later(webapp.CacheFor)
	if a := w.request("app/place", token, "", true); a.status != http.StatusForbidden || a.code() != "TG_NOT_MEMBER" {
		t.Fatalf("учёт отказал: %d %s, ждали 403 TG_NOT_MEMBER", a.status, a.raw)
	}
	if got := w.visitsIn(memberID, chatID); got != 2 {
		t.Fatalf("учёт отказал, а посещений %d", got)
	}
	if journal := w.log.String(); !strings.Contains(journal, "посещения беседы не стёрты") ||
		!strings.Contains(journal, "SQLSTATE 40P01") {
		t.Fatalf("в журнале нет предупреждения о посещениях с кодом ошибки базы: %s", journal)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("ядро узнало о попытках: %+v", calls)
	}
	w.wantNoPeopleInLog([]int64{memberID})
}

func TestRevokedSessionIsRefusedEverywhere(t *testing.T) {
	// Review Focus 3: после «Удалить мои данные» (отзыв) сессия, выданная до него, не принимается нигде — 401
	// TG_SESSION на app/place, входе и создании, до членства, учёта и ядра. Выданная в ту же секунду, что отзыв, —
	// тоже отозвана (время выдачи — целые секунды, отзыв — с долями; Ruling 23). Выданная позже — проходит. Отзыв — у
	// человека: чужие сессии того же времени действуют.
	w := newWorld(t)
	w.open(annaUser, w.place.ID)
	w.open(borisUser, w.place.ID)
	w.later(time.Minute)
	before := now.Add(10*time.Second + 500*time.Millisecond)
	w.revoke(adminID, before)
	w.tg.take()
	routes := []string{"app/place", "app/places/current/meeting", "app/enter"}
	var refusedTokens []string
	for name, origin := range map[string]time.Time{
		"до отзыва":             now,
		"за секунду до отзыва":  now.Add(9 * time.Second),
		"в секунду отзыва":      now.Add(10 * time.Second),
		"без времени выдачи":    {},
		"продлённая до отзыва":  now.Add(-3 * 24 * time.Hour),
		"на другом месте":       now.Add(5 * time.Second),
		"сессия хаба до отзыва": now.Add(time.Second),
	} {
		place := w.place.ID
		if name == "сессия хаба до отзыва" {
			place = ""
		}
		s := webapp.Session{UserID: adminID, PlaceID: place, Origin: origin, Exp: w.clock().Add(time.Hour)}
		token := "Session " + sessionFor(s)
		refusedTokens = append(refusedTokens, token)
		for _, route := range routes {
			a := w.request(route, token, "{}", true)
			if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Errorf("%s, %s: %d %s, ждали 401 TG_SESSION", name, route, a.status, a.raw)
			}
			if strings.Contains(a.raw, chatTitle) || strings.Contains(a.raw, `"session"`) {
				t.Errorf("%s, %s: отказ раскрывает беседу или несёт сессию: %s", name, route, a.raw)
			}
		}
	}
	if !strings.Contains(w.log.String(), `"reason":"сессия отозвана"`) {
		t.Fatalf("в журнале нет причины «сессия отозвана»: %s", w.log.String())
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("отозванная сессия спросила Telegram: %v", calls)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("отозванная сессия дошла до ядра: %+v", calls)
	}
	// Отзыв в целую секунду: выданное в эту же секунду отозвано, секундой позже — нет.
	w.revoke(adminID, now.Add(20*time.Second))
	if a := w.request("app/place", sessionAt(adminID, w.place.ID, now.Add(20*time.Second)), "", true); a.status !=
		http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("выдана в миг отзыва: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	// Выданная после отзыва — проходит всюду: место, создание встречи, вход.
	later := sessionAt(adminID, w.place.ID, now.Add(21*time.Second))
	for _, route := range routes {
		if a := w.request(route, later, "{}", true); a.status != http.StatusOK {
			t.Fatalf("выдана после отзыва, %s: %d %s, ждали 200", route, a.status, a.raw)
		}
	}
	// Сессия Бориса выдана раньше отзыва Анны — и действует: отзыв — у человека.
	for _, route := range []string{"app/place", "app/enter"} {
		if a := w.request(route, sessionAt(memberID, w.place.ID, now), "{}", true); a.status != http.StatusOK {
			t.Fatalf("чужая сессия, %s: %d %s, ждали 200", route, a.status, a.raw)
		}
	}
	w.wantNoPeopleInLog([]int64{adminID, memberID}, append(refusedTokens, later)...)
}

func TestInitDataOlderThanRevocationIsRefused(t *testing.T) {
	// Review Focus 3: initData, выданный Telegram до «Удалить мои данные», больше не принимается — 401 TG_INIT_DATA, и
	// дверью, и из лички; выданный в ту же секунду — тоже; позже — человек открывает Cord заново и он новый.
	w := newWorld(t)
	w.tester(memberID)
	w.open(borisUser, w.place.ID)
	old := w.identity(memberID)
	w.later(10 * time.Minute)
	// «Удалить мои данные» в 10 минут и полсекунды: человек стёрт, отзыв записан часами службы.
	erased := w.clock().Add(500 * time.Millisecond)
	if err := w.st.Erase(t.Context(), memberID, revocationKeyOf(memberID), func() time.Time { return erased }); err != nil {
		t.Fatal(err)
	}
	w.tg.take()
	var refused []string
	for name, at := range map[string]time.Time{
		"до удаления":         now.Add(-time.Minute),
		"за секунду":          w.clock().Add(-time.Second),
		"в секунду удаления":  w.clock(),
		"полчаса до удаления": w.clock().Add(-30 * time.Minute),
	} {
		for _, place := range []string{w.place.ID, ""} {
			raw := openedAt(borisUser, place, at)
			refused = append(refused, raw)
			a := w.request("app/session", raw, "", true)
			if a.status != http.StatusUnauthorized || a.code() != "TG_INIT_DATA" {
				t.Errorf("%s, место %q: %d %s, ждали 401 TG_INIT_DATA", name, place, a.status, a.raw)
			}
		}
	}
	if !strings.Contains(w.log.String(), `"reason":"initData отозван"`) {
		t.Fatalf("в журнале нет причины «initData отозван»: %s", w.log.String())
	}
	if _, found, err := w.st.Person(t.Context(), memberID); err != nil || found {
		t.Fatalf("отозванный initData завёл человека: %v, %v", found, err)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("отозванный initData спросил Telegram: %v", calls)
	}
	// Чужой initData того же времени действует.
	if a := w.request("app/session", openedAt(annaUser, w.place.ID, now.Add(-time.Minute)), "", true); a.status !=
		http.StatusOK {
		t.Fatalf("чужой initData: %d %s", a.status, a.raw)
	}
	// Открыл Cord заново секундой позже удаления: принят, и он — новый человек.
	w.later(2 * time.Second)
	for _, place := range []string{"", w.place.ID} {
		a := w.request("app/session", openedAt(borisUser, place, erased.Add(time.Second).Truncate(time.Second)), "", true)
		if a.status != http.StatusOK {
			t.Fatalf("после удаления, место %q: %d %s, ждали 200", place, a.status, a.raw)
		}
		// Сессия нового человека выдана после отзыва — действует.
		token := "Session " + a.body["session"].(string)
		if a := w.request("app/place", token, "", true); a.status != http.StatusOK {
			t.Fatalf("сессия после удаления, место %q: %d %s", place, a.status, a.raw)
		}
	}
	if again := w.identity(memberID); again == old {
		t.Fatal("после удаления данных личность прежняя")
	}
	w.wantNoPeopleInLog([]int64{memberID, adminID}, refused...)
}

func TestRevocationCheckFailureIsOff(t *testing.T) {
	// Учёт отзывов не ответил — не «сессия годна» и не «сессия отозвана»: 503 TG_OFF на каждой ручке, и до членства,
	// учёта человека и ядра дело не доходит.
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(annaUser, w.place.ID)
	w.tg.take()
	dbExec(t, w.address, "ALTER TABLE telegram.revocations RENAME TO revocations_away")
	for route, auth := range map[string]string{
		"app/session":                opened(annaUser, w.place.ID),
		"app/place":                  token,
		"app/enter":                  token,
		"app/places/current/meeting": token,
	} {
		a := w.request(route, auth, "{}", true)
		if a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
			t.Errorf("%s: %d %s, ждали 503 TG_OFF", route, a.status, a.raw)
		}
	}
	if a := w.request("app/session", opened(vasyaUser, ""), "", true); a.status != http.StatusServiceUnavailable ||
		a.code() != "TG_OFF" {
		t.Errorf("app/session из лички: %d %s, ждали 503 TG_OFF", a.status, a.raw)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("без учёта отзывов спрошен Telegram: %v", calls)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("без учёта отзывов спрошено ядро: %+v", calls)
	}
	if _, found, err := w.st.Person(t.Context(), strangerID); err != nil || found {
		t.Fatalf("без учёта отзывов человек записан: %v, %v", found, err)
	}
	// Учёт вернулся — всё работает.
	dbExec(t, w.address, "ALTER TABLE telegram.revocations_away RENAME TO revocations")
	if a := w.request("app/place", token, "", true); a.status != http.StatusOK {
		t.Fatalf("учёт вернулся: %d %s", a.status, a.raw)
	}
	w.wantNoPeopleInLog([]int64{adminID, strangerID}, token, opened(annaUser, w.place.ID))
}

func TestPlaceErasedMeanwhileIsRevoked(t *testing.T) {
	// Ruling 24(8): человека стёрли, пока шёл его запрос (проверка отзыва и личность — уже позади): посещению не на кого
	// сослаться (внешний ключ, 23503) — это отозванная сессия или initData, а не сбой базы и не ответ 200 с новой
	// сессией стёртому. Стирание посреди запроса изображает триггер: запись посещения застаёт человека стёртым (отказ
	// базы откатывает и само стирание — человек в учёте теста остаётся, и случай повторяется на каждой ручке).
	w := newWorld(t)
	w.bind(w.place.ID)
	token, _ := w.open(borisUser, w.place.ID)
	dbExec(t, w.address, `CREATE FUNCTION telegram.test_erase() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN DELETE FROM telegram.people WHERE user_id = NEW.user_id; RETURN NEW; END $$`)
	dbExec(t, w.address, `CREATE TRIGGER test_erase BEFORE INSERT ON telegram.visits
		FOR EACH ROW EXECUTE FUNCTION telegram.test_erase()`)
	a := w.request("app/place", token, "", true)
	if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("app/place стёртого: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	if strings.Contains(a.raw, `"session"`) || strings.Contains(a.raw, chatTitle) {
		t.Fatalf("отказ стёртому несёт сессию или беседу: %s", a.raw)
	}
	// Дверью: личность заведена, и тут же человека стёрли — отозван сам initData.
	a = w.request("app/session", opened(borisUser, w.place.ID), "", true)
	if a.status != http.StatusUnauthorized || a.code() != "TG_INIT_DATA" {
		t.Fatalf("app/session стёртого: %d %s, ждали 401 TG_INIT_DATA", a.status, a.raw)
	}
	// Вход из хаба — так же.
	w.tester(adminID)
	hub, _ := w.open(annaUser, "")
	a = w.request("app/place", hub, placeBody(w.place.ID), true)
	if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("app/place {place} стёртого: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	journal := w.log.String()
	if !strings.Contains(journal, `"reason":"человек стёрт, пока шёл запрос"`) || strings.Contains(journal, "сбой учёта") {
		t.Fatalf("журнал: ждали причину «человек стёрт, пока шёл запрос» и ни одного сбоя учёта: %s", journal)
	}
	w.wantNoPeopleInLog([]int64{memberID, adminID}, token, hub)
	// Иной сбой записи посещения по-прежнему не мешает открыть место: только предупреждение в журнале.
	dbExec(t, w.address, "DROP TRIGGER test_erase ON telegram.visits")
	dbExec(t, w.address, `CREATE FUNCTION telegram.test_refuse_visit() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'отказ' USING ERRCODE = '40P01'; END $$`)
	dbExec(t, w.address, `CREATE TRIGGER test_refuse_visit BEFORE INSERT ON telegram.visits
		FOR EACH ROW EXECUTE FUNCTION telegram.test_refuse_visit()`)
	w.tg.set(strangerID, "member")
	if _, a := w.open(vasyaUser, w.place.ID); a.body["role"] != "member" {
		t.Fatalf("сбой записи посещения: %s", a.raw)
	}
	if !strings.Contains(w.log.String(), "посещение не записано") {
		t.Fatalf("в журнале нет предупреждения о посещении: %s", w.log.String())
	}
}
