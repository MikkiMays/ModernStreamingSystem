package pictures

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

// Люди тестов и токен бота: номера, токен, file_id, пути файлов и ключи картинок не должны попасть в журнал.
const (
	token       = "123456:TEST-token-do-not-log"
	anna  int64 = 8000000002
	boris int64 = 8000000003
	vasya int64 = 8000000004
)

// base — часы службы в начале каждого теста.
var base = time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)

// keyShape — вид ключа картинки (store: 22 знака base64url).
var keyShape = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// picture — картинка side×side в JPEG: узор зависит от shade, так что у разных shade разные байты, и сжимается он
// плохо — файл в несколько КиБ.
func picture(t testing.TB, side int, shade uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, side, side))
	for y := range side {
		for x := range side {
			img.Set(x, y, color.RGBA{R: uint8(x*7+y*13) + shade, G: uint8(x*x+y) ^ shade, B: uint8(x ^ y), A: 255})
		}
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// pngOf, gifOf — картинка w×h в PNG и GIF.
func pngOf(t testing.TB, w, h int) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := png.Encode(&out, image.NewGray(image.Rect(0, 0, w, h))); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func gifOf(t testing.TB, w, h int) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := gif.Encode(&out, image.NewPaletted(image.Rect(0, 0, w, h), color.Palette{color.Black}), nil); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// jpegOf — картинка w×h в JPEG одним цветом.
func jpegOf(t testing.TB, w, h int) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := jpeg.Encode(&out, image.NewGray(image.Rect(0, 0, w, h)), nil); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// fileID, stampOf, filePath — имена размера side фото unique у подменного Telegram: у каждого размера свой file_id,
// file_unique_id и путь файла.
func fileID(unique string, side int) string {
	return "AgACAgIAAxkB-" + unique + "-" + strconv.Itoa(side)
}

func stampOf(unique string, side int) string {
	return unique + "x" + strconv.Itoa(side)
}

func filePath(unique string, side int) string {
	return "photos/file_" + unique + "_" + strconv.Itoa(side) + ".jpg"
}

// call — вызов подменного Telegram: метод (у скачивания — `file`) и тело (у скачивания — путь файла).
type call struct{ method, body string }

// firstCalls — первые вызовы добыч (человека, беседы, эмодзи): их держат gate и delay и считают asking и most.
var firstCalls = map[string]bool{"getUserProfilePhotos": true, "getChat": true, "getCustomEmojiStickers": true}

// telegram — подменный Bot API: фото людей и бесед (по размерам), стикеры эмодзи, getFile, сами файлы. refuse —
// отказ метода (JSON с error_code); gate — первый вызов добычи (firstCalls) ждёт, пока его закроют; delay — он
// отвечает через столько; declared — file_size в ответе getFile по file_id (меньше нуля — поля нет; иначе — длина
// файла).
type telegram struct {
	mu       sync.Mutex
	calls    []call
	people   map[int64]string // номер → основа file_unique_id его фото; нет — фото нет
	chats    map[int64]string // номер беседы → основа её фото; нет — фото нет
	stickers map[string]map[string]any
	sides    map[string][]int // основа → размеры фото
	files    map[string][]byte
	declared map[string]int64
	refuse   map[string]string
	gate     chan struct{}
	delay    time.Duration
	// asking — сколько первых вызовов добыч сейчас ждут ответа, most — сколько ждали разом.
	asking, most int
}

func newTelegram() *telegram {
	return &telegram{people: map[int64]string{}, chats: map[int64]string{}, stickers: map[string]map[string]any{},
		sides: map[string][]int{}, files: map[string][]byte{}, declared: map[string]int64{},
		refuse: map[string]string{}}
}

// photo — у человека фото unique в размерах sides (квадратных); файлы — JPEG с узором shade.
func (f *telegram) photo(t testing.TB, user int64, unique string, shade uint8, sides ...int) {
	t.Helper()
	files := map[string][]byte{}
	for _, side := range sides {
		files[filePath(unique, side)] = picture(t, side, shade)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.people[user] = unique
	f.sides[unique] = sides
	for p, data := range files {
		f.files[p] = data
	}
}

// file — заменить байты файла размера side фото unique.
func (f *telegram) file(unique string, side int, data []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.files[filePath(unique, side)] = data
}

// noPhoto — фото у человека больше нет.
func (f *telegram) noPhoto(user int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.people, user)
}

// chatPhoto — у беседы фото unique: малый (160) и большой (640) размеры, JPEG с узором shade.
func (f *telegram) chatPhoto(t testing.TB, chat int64, unique string, shade uint8) {
	t.Helper()
	small, big := picture(t, 160, shade), picture(t, 640, shade)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.chats[chat] = unique
	f.sides[unique] = []int{160, 640}
	f.files[filePath(unique, 160)] = small
	f.files[filePath(unique, 640)] = big
}

// noChatPhoto — фото у беседы больше нет.
func (f *telegram) noChatPhoto(chat int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.chats, chat)
}

// Виды стикеров эмодзи у подменного Telegram.
const (
	static   = "static"
	animated = "animated"
	video    = "video"
)

// sticker — эмодзи id у подменного Telegram: стикер вида kind с файлом data (основа его file_id — base) и миниатюрой
// thumb (nil — без неё; основа — base+"t").
func (f *telegram) sticker(id, base, kind string, data, thumb []byte) {
	s := map[string]any{"file_id": fileID(base, 100), "file_unique_id": stampOf(base, 100), "type": "custom_emoji",
		"width": 100, "height": 100, "is_animated": kind == animated, "is_video": kind == video, "emoji": "🙂",
		"custom_emoji_id": id, "set_name": "fake_by_bot", "file_size": len(data)}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sides[base] = []int{100}
	f.files[filePath(base, 100)] = data
	if thumb != nil {
		t := base + "t"
		s["thumbnail"] = map[string]any{"file_id": fileID(t, 100), "file_unique_id": stampOf(t, 100), "width": 100,
			"height": 100, "file_size": len(thumb)}
		f.sides[t] = []int{100}
		f.files[filePath(t, 100)] = thumb
	}
	f.stickers[id] = s
}

func (f *telegram) set(apply func(f *telegram)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	apply(f)
}

func (f *telegram) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if p, ok := strings.CutPrefix(r.URL.Path, "/file/bot"+token+"/"); ok {
		f.mu.Lock()
		f.calls = append(f.calls, call{"file", p})
		data, found := f.files[p]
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
	f.calls = append(f.calls, call{method, string(raw)})
	refusal, gate, delay := f.refuse[method], f.gate, f.delay
	if firstCalls[method] {
		f.asking++
		f.most = max(f.most, f.asking)
	}
	f.mu.Unlock()
	if firstCalls[method] {
		defer func() {
			f.mu.Lock()
			f.asking--
			f.mu.Unlock()
		}()
		if gate != nil {
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
		}
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
	}
	if refusal != "" {
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(refusal), &code)
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, refusal)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch method {
	case "getUserProfilePhotos":
		var params struct {
			UserID int64 `json:"user_id"`
		}
		_ = json.Unmarshal(raw, &params)
		unique, ok := f.people[params.UserID]
		if !ok {
			_, _ = io.WriteString(w, `{"ok":true,"result":{"total_count":0,"photos":[]}}`)
			return
		}
		var sizes []map[string]any
		for _, side := range f.sides[unique] {
			sizes = append(sizes, map[string]any{"file_id": fileID(unique, side), "file_unique_id": stampOf(unique, side),
				"width": side, "height": side, "file_size": len(f.files[filePath(unique, side)])})
		}
		answer, _ := json.Marshal(map[string]any{"ok": true, "result": map[string]any{"total_count": 3,
			"photos": [][]map[string]any{sizes}}})
		_, _ = w.Write(answer)
	case "getChat":
		var params struct {
			ChatID int64 `json:"chat_id"`
		}
		_ = json.Unmarshal(raw, &params)
		result := map[string]any{"id": params.ChatID, "type": "supergroup", "title": "Беседа", "accent_color_id": 1,
			"max_reaction_count": 11, "accepted_gift_types": map[string]any{"unlimited_gifts": false}}
		if unique, ok := f.chats[params.ChatID]; ok {
			result["photo"] = map[string]any{"small_file_id": fileID(unique, 160),
				"small_file_unique_id": stampOf(unique, 160), "big_file_id": fileID(unique, 640),
				"big_file_unique_id": stampOf(unique, 640)}
		}
		answer, _ := json.Marshal(map[string]any{"ok": true, "result": result})
		_, _ = w.Write(answer)
	case "getCustomEmojiStickers":
		var params struct {
			IDs []string `json:"custom_emoji_ids"`
		}
		_ = json.Unmarshal(raw, &params)
		found := []map[string]any{}
		for _, id := range params.IDs {
			if s, ok := f.stickers[id]; ok {
				found = append(found, s)
			}
		}
		answer, _ := json.Marshal(map[string]any{"ok": true, "result": found})
		_, _ = w.Write(answer)
	case "getFile":
		var params struct {
			FileID string `json:"file_id"`
		}
		_ = json.Unmarshal(raw, &params)
		for unique, sides := range f.sides {
			for _, side := range sides {
				if fileID(unique, side) != params.FileID {
					continue
				}
				result := map[string]any{"file_id": params.FileID, "file_unique_id": stampOf(unique, side),
					"file_path": filePath(unique, side)}
				size, ok := f.declared[params.FileID]
				if !ok {
					size = int64(len(f.files[filePath(unique, side)]))
				}
				if size >= 0 {
					result["file_size"] = size
				}
				answer, _ := json.Marshal(map[string]any{"ok": true, "result": result})
				_, _ = w.Write(answer)
				return
			}
		}
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: invalid file_id"}`)
	default:
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"ok":false,"error_code":404,"description":"Not Found"}`)
	}
}

// take — вызовы с прошлого take.
func (f *telegram) take() []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	calls := f.calls
	f.calls = nil
	return calls
}

// methods — только методы вызовов.
func methods(calls []call) []string {
	out := []string{}
	for _, c := range calls {
		out = append(out, c.method)
	}
	return out
}

// syncBuffer — журнал теста: пишут добычи из своих горутин.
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

// rig — служба картинок с базой и подменным Telegram; часы службы стоят на base, пока тест их не сдвинет (later).
// Run идёт с начала теста и останавливается в его конце — вместе с фоновыми добычами.
type rig struct {
	t       *testing.T
	st      *store.Store
	address string
	tg      *telegram
	client  *botapi.Client
	log     *syncBuffer
	svc     *Service
	elapsed atomic.Int64
}

func (r *rig) now() time.Time        { return base.Add(time.Duration(r.elapsed.Load())) }
func (r *rig) later(d time.Duration) { r.elapsed.Add(int64(d)) }

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{t: t, tg: newTelegram(), log: &syncBuffer{}}
	r.address = storetest.Database(t)
	st, err := store.Open(t.Context(), r.address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.st = st
	server := httptest.NewServer(r.tg)
	t.Cleanup(server.Close)
	r.client = botapi.New(server.URL, token, server.Client())
	r.svc = r.start()
	return r
}

// start — служба картинок на мире теста с идущим Run; конец теста останавливает его и ждёт фоновые добычи.
func (r *rig) start() *Service {
	r.t.Helper()
	svc := New(r.client, r.st, r.now, slog.New(slog.NewJSONHandler(r.log, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		svc.Run(ctx)
	}()
	r.t.Cleanup(func() {
		cancel()
		<-done
	})
	return svc
}

// person — человек в учёте службы.
func (r *rig) person(ids ...int64) {
	r.t.Helper()
	for _, id := range ids {
		if err := r.st.UpsertPerson(r.t.Context(), store.Person{UserID: id, FirstName: "Анна"}); err != nil {
			r.t.Fatal(err)
		}
	}
}

// settle — ждать, пока у службы не останется идущих добыч.
func (r *rig) settle() {
	r.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		r.svc.mu.Lock()
		n := len(r.svc.flights)
		r.svc.mu.Unlock()
		if n == 0 {
			return
		}
		if time.Now().After(deadline) {
			r.t.Fatal("добыча не закончилась за 20 с")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// current — действующая картинка человека в учёте.
func (r *rig) current(user int64) store.MediaMark {
	r.t.Helper()
	return r.currentOf(store.MediaPerson, strconv.FormatInt(user, 10))
}

// currentOf — действующая картинка вида kind владельца ref в учёте.
func (r *rig) currentOf(kind, ref string) store.MediaMark {
	r.t.Helper()
	marks, err := r.st.CurrentMedia(r.t.Context(), kind, []string{ref})
	if err != nil {
		r.t.Fatal(err)
	}
	return marks[ref]
}

// rows — сколько картинок (действующих и заменённых) вида kind у владельца ref.
func (r *rig) rows(kind, ref string) int {
	r.t.Helper()
	conn, err := pgx.Connect(r.t.Context(), r.address)
	if err != nil {
		r.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	var n int
	if err := conn.QueryRow(r.t.Context(), "SELECT count(*) FROM telegram.media WHERE kind = $1 AND ref = $2", kind,
		ref).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

// checked — когда фото человека сверяли с Telegram (нулевое — не сверяли).
func (r *rig) checked(user int64) time.Time {
	r.t.Helper()
	_, at, known, err := r.st.PersonPicture(r.t.Context(), user)
	if err != nil || !known {
		r.t.Fatalf("PersonPicture: %v, в учёте %v", err, known)
	}
	return at
}

// served — отдаётся ли картинка по ключу: тип и байты.
func (r *rig) served(key string) (string, []byte, bool) {
	r.t.Helper()
	contentType, data, found, err := r.st.MediaByKey(r.t.Context(), key)
	if err != nil {
		r.t.Fatal(err)
	}
	return contentType, data, found
}

// topic — в учёте тема thread беседы topicChat с эмодзи customEmojiID (пусто — без своего). Картинку эмодзи держит
// тема, что его носит: эмодзи без темы часовая чистка снимает (Ruling 8).
func (r *rig) topic(thread int64, customEmojiID string) {
	r.t.Helper()
	if err := r.st.UpsertTopic(r.t.Context(), store.Topic{ChatID: topicChat, ThreadID: thread, Name: "Тема",
		IconCustomEmojiID: customEmojiID}); err != nil {
		r.t.Fatal(err)
	}
}

func TestValues(t *testing.T) {
	if PersonFresh != 24*time.Hour || FirstWait != 2500*time.Millisecond || FetchWait != 8*time.Second ||
		MaxPicture != 512<<10 {
		t.Fatalf("значения: %s %s %s %d", PersonFresh, FirstWait, FetchWait, MaxPicture)
	}
	if fetchesAtOnce != 4 || failPause != 10*time.Minute || holdMax != 5*time.Minute || pausesMax != 4096 ||
		pruneEvery != time.Hour {
		t.Fatalf("значения: %d %s %s %d %s", fetchesAtOnce, failPause, holdMax, pausesMax, pruneEvery)
	}
	if chatFailPause != time.Hour || emojiFailPause != 24*time.Hour || emojiMax != 256<<10 {
		t.Fatalf("значения: %s %s %d", chatFailPause, emojiFailPause, emojiMax)
	}
}

func TestPersonFirstFetch(t *testing.T) {
	// Человек впервые: Telegram спрашивается при входе — фото (один, последний), файл размера 320 и сам файл; картинка
	// ложится в учёт с отпечатком этого размера, фото отмечено сверенным.
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 160, 320, 640)
	key := r.svc.Person(t.Context(), anna)
	if !keyShape.MatchString(key) {
		t.Fatalf("ключ %q — ждали 22 знака base64url", key)
	}
	calls := r.tg.take()
	if got := strings.Join(methods(calls), " "); got != "getUserProfilePhotos getFile file" {
		t.Fatalf("вызовы %s", got)
	}
	var asked struct {
		UserID int64 `json:"user_id"`
		Limit  int   `json:"limit"`
		Offset *int  `json:"offset"`
	}
	if err := json.Unmarshal([]byte(calls[0].body), &asked); err != nil || asked.UserID != anna || asked.Limit != 1 ||
		asked.Offset != nil {
		t.Fatalf("getUserProfilePhotos %s, %v", calls[0].body, err)
	}
	if want := `{"file_id":"` + fileID("AgADanna1", 320) + `"}`; calls[1].body != want {
		t.Fatalf("getFile %s, ждали %s", calls[1].body, want)
	}
	if calls[2].body != filePath("AgADanna1", 320) {
		t.Fatalf("скачан %s", calls[2].body)
	}
	if mark := r.current(anna); mark.Key != key || mark.Stamp != stampOf("AgADanna1", 320) {
		t.Fatalf("в учёте %+v, ждали ключ %s и отпечаток размера 320", mark, key)
	}
	contentType, data, found := r.served(key)
	if !found || contentType != "image/jpeg" || !bytes.Equal(data, picture(t, 320, 1)) {
		t.Fatalf("отдаётся %v %q, %d байт", found, contentType, len(data))
	}
	if at := r.checked(anna); !at.Equal(base) {
		t.Fatalf("сверено %s, ждали %s", at, base)
	}
}

func TestPersonFreshSkipsTelegram(t *testing.T) {
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 160, 320, 640)
	key := r.svc.Person(t.Context(), anna)
	r.tg.take()
	r.later(PersonFresh - time.Minute)
	if got := r.svc.Person(t.Context(), anna); got != key {
		t.Fatalf("свежая: %q, ждали %q", got, key)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("свежая — без Telegram, а вызовы %v", methods(calls))
	}
}

func TestPersonStaleRefreshesInBackground(t *testing.T) {
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 160, 320, 640)
	first := r.svc.Person(t.Context(), anna)
	r.tg.take()

	// Сутки с лишним, фото то же: ключ прежний, Telegram — одним getUserProfilePhotos, отметка сверки — новая.
	r.later(25 * time.Hour)
	if got := r.svc.Person(t.Context(), anna); got != first {
		t.Fatalf("давняя: %q, ждали прежний %q", got, first)
	}
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos" {
		t.Fatalf("тот же отпечаток: вызовы %s", got)
	}
	if at := r.checked(anna); !at.Equal(base.Add(25 * time.Hour)) {
		t.Fatalf("сверено %s", at)
	}

	// Ещё сутки, фото новое, Telegram отвечает не сразу: сразу — прежний ключ, добыча — в фоне; потом — новый, а
	// прежний ещё отдаётся. Задержка с запасом против порога: под -race на занятой машине 200 мс против 300 мс мигали.
	r.later(25 * time.Hour)
	r.tg.photo(t, anna, "AgADanna2", 2, 160, 320, 640)
	r.tg.set(func(f *telegram) { f.delay = 2 * time.Second })
	started := time.Now()
	if got := r.svc.Person(t.Context(), anna); got != first {
		t.Fatalf("новое фото, до добычи: %q, ждали прежний %q", got, first)
	}
	if waited := time.Since(started); waited > time.Second {
		t.Fatalf("давняя ждала добычу %s", waited)
	}
	r.settle()
	second := r.svc.Person(t.Context(), anna)
	if second == first || !keyShape.MatchString(second) {
		t.Fatalf("после добычи: %q (прежний %q)", second, first)
	}
	if mark := r.current(anna); mark.Key != second || mark.Stamp != stampOf("AgADanna2", 320) {
		t.Fatalf("в учёте %+v", mark)
	}
	if _, data, found := r.served(first); !found || !bytes.Equal(data, picture(t, 320, 1)) {
		t.Fatal("прежняя больше не отдаётся")
	}
	if _, data, found := r.served(second); !found || !bytes.Equal(data, picture(t, 320, 2)) {
		t.Fatal("новая не отдаётся")
	}
}

func TestPersonWithoutPhoto(t *testing.T) {
	// Review Focus 1: фото нет или оно скрыто — пусто, без ошибки; прежняя снята, но по своему ключу ещё отдаётся.
	r := newRig(t)
	r.person(anna, boris)
	if got := r.svc.Person(t.Context(), boris); got != "" {
		t.Fatalf("без фото: %q", got)
	}
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos" {
		t.Fatalf("без фото: вызовы %s", got)
	}
	if at := r.checked(boris); !at.Equal(base) {
		t.Fatalf("без фото: сверено %s", at)
	}
	if got := r.svc.Person(t.Context(), boris); got != "" || len(r.tg.take()) != 0 {
		t.Fatalf("без фото, сверено: %q", got)
	}

	r.tg.photo(t, anna, "AgADanna1", 1, 160, 320, 640)
	old := r.svc.Person(t.Context(), anna)
	r.tg.noPhoto(anna)
	r.later(25 * time.Hour)
	if got := r.svc.Person(t.Context(), anna); got != old {
		t.Fatalf("сняла фото, до добычи: %q, ждали %q", got, old)
	}
	r.settle()
	if got := r.svc.Person(t.Context(), anna); got != "" {
		t.Fatalf("сняла фото: %q", got)
	}
	if mark := r.current(anna); mark != (store.MediaMark{}) {
		t.Fatalf("действующая осталась: %+v", mark)
	}
	if _, _, found := r.served(old); !found {
		t.Fatal("снятая не отдаётся по своему ключу")
	}
}

func TestPersonSlowTelegramDoesNotHoldSession(t *testing.T) {
	// Review Focus 1: Telegram отвечает через 5 с — вход ждёт не дольше FirstWait и получает пусто (инициалы), а
	// картинка появляется сама.
	r := newRig(t)
	r.person(anna, boris)
	r.tg.photo(t, anna, "AgADanna1", 1, 160, 320, 640)
	r.tg.set(func(f *telegram) { f.delay = 5 * time.Second })
	started := time.Now()
	if got := r.svc.Person(t.Context(), anna); got != "" {
		t.Fatalf("медленный Telegram: %q, ждали пусто", got)
	}
	if waited := time.Since(started); waited < FirstWait-100*time.Millisecond || waited > FirstWait+time.Second {
		t.Fatalf("ждали %s, а не около %s", waited, FirstWait)
	}
	r.settle()
	if mark := r.current(anna); !keyShape.MatchString(mark.Key) {
		t.Fatalf("картинка не появилась: %+v", mark)
	}
	if got := r.svc.Person(t.Context(), anna); got != r.current(anna).Key {
		t.Fatalf("после добычи: %q", got)
	}

	// Спросивший ушёл раньше — Person не ждёт дольше его ctx.
	r.tg.photo(t, boris, "AgADboris1", 3, 160, 320)
	r.tg.set(func(f *telegram) { f.delay = time.Second })
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	started = time.Now()
	if got := r.svc.Person(ctx, boris); got != "" {
		t.Fatalf("ушедший: %q", got)
	}
	if waited := time.Since(started); waited > time.Second {
		t.Fatalf("ушедший ждал %s", waited)
	}
	r.settle()
	if mark := r.current(boris); !keyShape.MatchString(mark.Key) {
		t.Fatalf("добыча ушедшего не доведена: %+v", mark)
	}
}

func TestPersonConcurrentAsksFetchOnce(t *testing.T) {
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 160, 320, 640)
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	keys := make([]string, 10)
	var asks sync.WaitGroup
	for i := range keys {
		asks.Go(func() { keys[i] = r.svc.Person(t.Context(), anna) })
	}
	// Все десять ждут одну добычу — тогда Telegram отвечает.
	deadline := time.Now().Add(2 * time.Second)
	for {
		r.svc.mu.Lock()
		waiting := 0
		if f := r.svc.flights[personItem(anna)]; f != nil {
			waiting = f.waiting
		}
		r.svc.mu.Unlock()
		if waiting == len(keys) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("добычу ждут %d из %d", waiting, len(keys))
		}
		time.Sleep(time.Millisecond)
	}
	close(gate)
	asks.Wait()
	for _, key := range keys {
		if key != keys[0] || !keyShape.MatchString(key) {
			t.Fatalf("ключи %v", keys)
		}
	}
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos getFile file" {
		t.Fatalf("вызовы %s — ждали одну добычу", got)
	}
}

func TestFetchesAtMostFourAtOnce(t *testing.T) {
	// Разом — не больше четырёх добыч; остальные ждут своей очереди и доводятся.
	r := newRig(t)
	people := []int64{8000000010, 8000000011, 8000000012, 8000000013, 8000000014, 8000000015}
	r.person(people...)
	for i, id := range people {
		r.tg.photo(t, id, "AgADp"+strconv.Itoa(i), uint8(i), 160)
	}
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	ctx, cancel := context.WithCancel(t.Context())
	var asks sync.WaitGroup
	for _, id := range people {
		asks.Go(func() { r.svc.Person(ctx, id) })
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		r.tg.mu.Lock()
		asking := r.tg.asking
		r.tg.mu.Unlock()
		if asking == fetchesAtOnce {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("разом спрашивают %d", asking)
		}
		time.Sleep(time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	cancel()
	asks.Wait()
	close(gate)
	r.settle()
	if most := r.tg.most; most != fetchesAtOnce {
		t.Fatalf("разом спрашивали %d, ждали не больше %d", most, fetchesAtOnce)
	}
	for _, id := range people {
		if mark := r.current(id); !keyShape.MatchString(mark.Key) {
			t.Fatalf("добыча в очереди не доведена: %+v", mark)
		}
	}
}

func TestPersonNotJpeg(t *testing.T) {
	// Telegram отдал не JPEG (документ со скриптом, PNG, GIF, страница) — картинки нет; 10 минут этого человека не
	// добывают, потом — снова.
	r := newRig(t)
	for i, c := range []struct {
		name string
		data []byte
	}{
		{"SVG", []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)},
		{"PNG", pngOf(t, 320, 320)},
		{"GIF", gifOf(t, 320, 320)},
		{"HTML", []byte(`<!doctype html><html><script>alert(1)</script></html>`)},
		{"JPEG-подпись, не картинка", append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, []byte("<html>")...)},
	} {
		user := int64(8000000020 + i)
		unique := "AgADbad" + strconv.Itoa(i)
		r.person(user)
		r.tg.photo(t, user, unique, 1, 320)
		r.tg.file(unique, 320, c.data)
		if got := r.svc.Person(t.Context(), user); got != "" {
			t.Fatalf("%s: %q", c.name, got)
		}
		if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos getFile file" {
			t.Fatalf("%s: вызовы %s", c.name, got)
		}
		if mark, at := r.current(user), r.checked(user); mark != (store.MediaMark{}) || !at.IsZero() {
			t.Fatalf("%s: в учёте %+v, сверено %s", c.name, mark, at)
		}
		r.later(failPause - time.Second)
		if got := r.svc.Person(t.Context(), user); got != "" || len(r.tg.take()) != 0 {
			t.Fatalf("%s: в паузе %q", c.name, got)
		}
		r.later(time.Second)
		r.tg.file(unique, 320, picture(t, 320, 1))
		if got := r.svc.Person(t.Context(), user); !keyShape.MatchString(got) {
			t.Fatalf("%s: после паузы %q", c.name, got)
		}
		r.tg.take()
	}
}

func TestPersonTooBig(t *testing.T) {
	r := newRig(t)
	r.person(anna, boris, vasya)
	// Telegram назвал файл больше предела — его не скачивают.
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	r.tg.set(func(f *telegram) { f.declared[fileID("AgADanna1", 320)] = 600 << 10 })
	if got := r.svc.Person(t.Context(), anna); got != "" {
		t.Fatalf("больше предела: %q", got)
	}
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos getFile" {
		t.Fatalf("больше предела: вызовы %s", got)
	}
	// Файл длиннее, чем Telegram назвал, — отвергнут, хоть и меньше предела.
	r.tg.photo(t, boris, "AgADboris1", 2, 320)
	r.tg.set(func(f *telegram) { f.declared[fileID("AgADboris1", 320)] = 1000 })
	if got := r.svc.Person(t.Context(), boris); got != "" {
		t.Fatalf("длиннее названного: %q", got)
	}
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos getFile file" {
		t.Fatalf("длиннее названного: вызовы %s", got)
	}
	// Размера Telegram не назвал, а файл больше предела — отвергнут при чтении.
	r.tg.photo(t, vasya, "AgADvasya1", 3, 320)
	r.tg.file("AgADvasya1", 320, append(picture(t, 320, 3), make([]byte, MaxPicture)...))
	r.tg.set(func(f *telegram) { f.declared[fileID("AgADvasya1", 320)] = -1 })
	if got := r.svc.Person(t.Context(), vasya); got != "" {
		t.Fatalf("без размера, больше предела: %q", got)
	}
	for _, user := range []int64{anna, boris, vasya} {
		if mark := r.current(user); mark != (store.MediaMark{}) {
			t.Fatalf("в учёте %+v", mark)
		}
	}
}

func TestPersonRetryAfter(t *testing.T) {
	// 429 с retry_after — пауза всех добыч до него (не дольше 5 минут); это не неудача человека — после паузы его
	// добывают сразу.
	r := newRig(t)
	r.person(anna, boris)
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	r.tg.photo(t, boris, "AgADboris1", 2, 320)
	tooMany := `{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 30",` +
		`"parameters":{"retry_after":30}}`
	r.tg.set(func(f *telegram) { f.refuse["getUserProfilePhotos"] = tooMany })
	if got := r.svc.Person(t.Context(), anna); got != "" {
		t.Fatalf("429: %q", got)
	}
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos" {
		t.Fatalf("429: вызовы %s", got)
	}
	r.tg.set(func(f *telegram) { delete(f.refuse, "getUserProfilePhotos") })
	r.later(29 * time.Second)
	for _, user := range []int64{anna, boris} {
		if got := r.svc.Person(t.Context(), user); got != "" {
			t.Fatalf("в паузе: %q", got)
		}
	}
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("в паузе вызовы %v", methods(calls))
	}
	r.later(time.Second)
	if got := r.svc.Person(t.Context(), anna); !keyShape.MatchString(got) {
		t.Fatalf("после паузы: %q", got)
	}
	r.tg.take()

	// Telegram велел ждать час — пауза не дольше 5 минут.
	r.tg.set(func(f *telegram) {
		f.refuse["getUserProfilePhotos"] = `{"ok":false,"error_code":429,"description":"Too Many Requests",` +
			`"parameters":{"retry_after":3600}}`
	})
	r.svc.Person(t.Context(), boris)
	r.tg.take()
	r.tg.set(func(f *telegram) { delete(f.refuse, "getUserProfilePhotos") })
	r.later(holdMax - time.Second)
	if got := r.svc.Person(t.Context(), boris); got != "" || len(r.tg.take()) != 0 {
		t.Fatalf("в паузе: %q", got)
	}
	r.later(time.Second)
	if got := r.svc.Person(t.Context(), boris); !keyShape.MatchString(got) {
		t.Fatalf("после 5 минут: %q", got)
	}
}

func TestPersonOwnPictureIsNotReplaced(t *testing.T) {
	// Своя картинка человека (шаг 5, отпечаток `own:`) — Telegram не спрашивается вовсе, ни впервые, ни через сутки.
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	own, err := r.st.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: strconv.FormatInt(anna, 10),
		Stamp: store.MediaOwn + "1", ContentType: "image/png", Bytes: pngOf(t, 64, 64)})
	if err != nil {
		t.Fatal(err)
	}
	if got := r.svc.Person(t.Context(), anna); got != own {
		t.Fatalf("своя: %q, ждали %q", got, own)
	}
	if err := r.st.PhotoChecked(t.Context(), anna, base); err != nil {
		t.Fatal(err)
	}
	r.later(48 * time.Hour)
	if got := r.svc.Person(t.Context(), anna); got != own {
		t.Fatalf("своя через двое суток: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("своя: вызовы %v", methods(calls))
	}
}

// held — добыча человека дошла до Telegram и стоит там (gate): Person вернул прежний ключ, а getUserProfilePhotos
// ждёт. Возвращает, как её отпустить.
func (r *rig) held(user int64) (release func()) {
	r.t.Helper()
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	r.svc.Person(r.t.Context(), user)
	deadline := time.Now().Add(20 * time.Second)
	for {
		r.tg.mu.Lock()
		asking := r.tg.asking
		r.tg.mu.Unlock()
		if asking == 1 {
			break
		}
		if time.Now().After(deadline) {
			r.t.Fatal("добыча не дошла до Telegram за 20 с")
		}
		time.Sleep(5 * time.Millisecond)
	}
	return func() {
		close(gate)
		r.tg.set(func(f *telegram) { f.gate = nil })
		r.settle()
	}
}

func TestPersonFetchInFlightYieldsToOwn(t *testing.T) {
	// Добыча фото из Telegram началась до того, как человек поставил свою картинку (шаг 5), а кончилась после: в учёте
	// остаётся своя — добыча её не заменяет и не снимает.
	r := newRig(t)
	r.person(anna, boris)
	ownOf := func(user int64) string {
		t.Helper()
		key, err := r.st.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: strconv.FormatInt(user, 10),
			Stamp: store.MediaOwn + "1", ContentType: "image/png", Bytes: pngOf(t, 64, 64)})
		if err != nil {
			t.Fatal(err)
		}
		return key
	}

	// У Анны в Telegram новое фото: добыча несёт его в учёт.
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	first := r.svc.Person(t.Context(), anna)
	if !keyShape.MatchString(first) {
		t.Fatalf("первая добыча: %q", first)
	}
	r.tg.photo(t, anna, "AgADanna2", 2, 320)
	r.later(PersonFresh + time.Hour)
	release := r.held(anna)
	own := ownOf(anna)
	release()
	if mark := r.current(anna); mark != (store.MediaMark{Key: own, Stamp: store.MediaOwn + "1"}) {
		t.Fatalf("после добычи действующая %+v, ждали свою", mark)
	}
	if got := r.rows(store.MediaPerson, strconv.FormatInt(anna, 10)); got != 2 {
		t.Fatalf("картинок у человека %d, ждали две: прежнее фото и свою — новое фото Telegram в учёт не легло", got)
	}
	if got := r.svc.Person(t.Context(), anna); got != own {
		t.Fatalf("после добычи: %q, ждали свою %q", got, own)
	}

	// У Бориса фото в Telegram больше нет: добыча снимает картинку — но только ту, с которой началась.
	r.tg.photo(t, boris, "AgADboris1", 3, 320)
	if got := r.svc.Person(t.Context(), boris); !keyShape.MatchString(got) {
		t.Fatalf("первая добыча: %q", got)
	}
	r.tg.noPhoto(boris)
	r.later(PersonFresh + time.Hour)
	release = r.held(boris)
	own = ownOf(boris)
	release()
	if mark := r.current(boris); mark.Key != own {
		t.Fatalf("фото в Telegram сняли, а в учёте %+v; ждали свою с ключом %q", mark, own)
	}
	if strings.Contains(r.log.String(), "картинка не добыта") {
		t.Fatalf("уступка своей картинке — в журнале как неудача:\n%s", r.log.String())
	}
}

func TestPersonFetchInFlightLosesToErase(t *testing.T) {
	// Добыча началась до «Удалить мои данные» (шаг 5), а кончилась после: человеку, которого уже нет в учёте, картинка
	// не кладётся — строки без владельца не остаётся; и это не неудача добычи.
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	if err := r.st.PhotoChecked(t.Context(), anna, base); err != nil {
		t.Fatal(err)
	}
	r.later(PersonFresh + time.Hour)
	release := r.held(anna)
	if err := r.st.Erase(t.Context(), anna, bytes.Repeat([]byte{7}, 32), r.now); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	release()
	if got := r.rows(store.MediaPerson, strconv.FormatInt(anna, 10)); got != 0 {
		t.Fatalf("у стёртого человека картинок %d, ждали 0", got)
	}
	if _, _, known, err := r.st.PersonPicture(t.Context(), anna); err != nil || known {
		t.Fatalf("стёртый человек в учёте: %v, %v", known, err)
	}
	if strings.Contains(r.log.String(), "картинка не добыта") {
		t.Fatalf("добыча стёртому — в журнале как неудача:\n%s", r.log.String())
	}
	// Он открыл Cord заново — добыча идёт как у нового, без паузы от прежней.
	r.person(anna)
	if got := r.svc.Person(t.Context(), anna); !keyShape.MatchString(got) {
		t.Fatalf("новый человек после стирания: %q, ждали картинку", got)
	}
}

func TestPersonUnknown(t *testing.T) {
	// Человека нет в учёте — пусто, Telegram не спрашивается, и в учёт он не пишется.
	r := newRig(t)
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	if got := r.svc.Person(t.Context(), anna); got != "" {
		t.Fatalf("нет в учёте: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("нет в учёте: вызовы %v", methods(calls))
	}
	if _, _, known, err := r.st.PersonPicture(t.Context(), anna); err != nil || known {
		t.Fatalf("человек появился в учёте: %v, %v", known, err)
	}
}

func TestPersonAfterStop(t *testing.T) {
	// Run остановлен — новых добыч нет: ответ из учёта сразу.
	r := newRig(t)
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	svc := New(r.client, r.st, r.now, slog.New(slog.NewJSONHandler(r.log, nil)))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	svc.Run(ctx)
	started := time.Now()
	if got := svc.Person(t.Context(), anna); got != "" || time.Since(started) > time.Second {
		t.Fatalf("после остановки: %q за %s", got, time.Since(started))
	}
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("после остановки вызовы %v", methods(calls))
	}
}

func TestPickSize(t *testing.T) {
	square := func(sides ...int) []photoSize {
		var out []photoSize
		for _, side := range sides {
			out = append(out, photoSize{FileID: strconv.Itoa(side), Width: side, Height: side})
		}
		return out
	}
	for _, c := range []struct {
		sizes []photoSize
		want  string
	}{
		{square(160, 320, 640), "320"},
		{square(640, 320, 160), "320"},
		{square(160), "160"},
		{square(640, 1280), "640"},
		{square(1280, 640), "640"},
		{square(100, 200), "200"},
		// Короткая сторона решает: 640×300 — меньше 320, 400×330 — годится.
		{[]photoSize{{FileID: "a", Width: 640, Height: 300}, {FileID: "b", Width: 400, Height: 330},
			{FileID: "c", Width: 800, Height: 660}}, "b"},
	} {
		got, ok := pickSize(c.sizes, 320)
		if !ok || got.FileID != c.want {
			t.Errorf("pickSize(%v) = %v, %v; ждали %s", c.sizes, got, ok, c.want)
		}
	}
	if _, ok := pickSize(nil, 320); ok {
		t.Error("pickSize(пусто) — ждали «нет»")
	}
}

func TestSniff(t *testing.T) {
	for _, c := range []struct {
		name string
		data []byte
		want string
	}{
		{"JPEG", picture(t, 320, 1), "image/jpeg"},
		{"JPEG 2048", jpegOf(t, 2048, 1), "image/jpeg"},
		{"PNG", pngOf(t, 64, 32), "image/png"},
		{"WebP", webpOf(64, 1), "image/webp"},
		{"WebP: подпись без картинки", []byte{'R', 'I', 'F', 'F', 0x24, 0, 0, 0, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' '}, ""},
		{"WebP: подпись, дальше мусор", append([]byte("RIFF\x00\x00\x00\x00WEBP"), []byte("<script>alert(1)</script>")...),
			""},
		{"JPEG шире 2048", jpegOf(t, 2049, 1), ""},
		{"PNG выше 2048", pngOf(t, 1, 2049), ""},
		{"JPEG-подпись, дальше мусор", append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, []byte("<html>")...), ""},
		{"PNG-подпись, дальше мусор", append(pngOf(t, 1, 1)[:8], []byte("<script>")...), ""},
		{"RIFF не WebP", []byte{'R', 'I', 'F', 'F', 0, 0, 0, 0, 'A', 'V', 'I', ' '}, ""},
		{"обрезанный RIFF", []byte("RIFF"), ""},
		{"GIF", gifOf(t, 8, 8), ""},
		{"SVG", []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`), ""},
		{"HTML", []byte("<!doctype html>"), ""},
		{"пусто", nil, ""},
	} {
		got, ok := Sniff(c.data)
		if got != c.want || ok != (c.want != "") {
			t.Errorf("%s: Sniff = %q, %v; ждали %q", c.name, got, ok, c.want)
		}
	}
}

// Заголовки WebP трёх видов (спецификация контейнера WebP): простой с потерями (`VP8 `), простой без потерь (`VP8L`)
// и расширенный (`VP8X`), у которого картинка — следующим куском.

// riff — файл WebP из кусков chunks: `RIFF`, длина остатка, `WEBP`, куски подряд.
func riff(chunks ...[]byte) []byte {
	body := []byte("WEBP")
	for _, c := range chunks {
		body = append(body, c...)
	}
	return append(binary.LittleEndian.AppendUint32([]byte("RIFF"), uint32(len(body))), body...)
}

// chunk — кусок RIFF: имя из четырёх знаков, длина данных и данные, дополненные до чётной длины.
func chunk(name string, data []byte) []byte {
	out := binary.LittleEndian.AppendUint32([]byte(name), uint32(len(data)))
	out = append(out, data...)
	if len(data)%2 == 1 {
		out = append(out, 0)
	}
	return out
}

// vp8 — данные куска `VP8 `: ключевой кадр w×h (метка кадра, стартовый код `9D 01 2A`, стороны по 14 бит) и хвост.
func vp8(w, h int) []byte {
	return []byte{0x10, 0x02, 0x00, 0x9D, 0x01, 0x2A, byte(w), byte(w >> 8), byte(h), byte(h >> 8), 0, 0, 0, 0}
}

// vp8l — данные куска `VP8L`: подпись `2F`, затем 14 бит «ширина − 1», 14 бит «высота − 1», бит альфы и версия 0.
func vp8l(w, h int) []byte {
	bits := uint32(w-1) | uint32(h-1)<<14
	return append(binary.LittleEndian.AppendUint32([]byte{0x2F}, bits), 0, 0, 0)
}

// vp8x — данные куска `VP8X`: флаги, три байта запаса, «ширина − 1» и «высота − 1» холста по 24 бита.
func vp8x(flags byte, w, h int) []byte {
	return []byte{flags, 0, 0, 0, byte(w - 1), byte((w - 1) >> 8), byte((w - 1) >> 16), byte(h - 1), byte((h - 1) >> 8),
		byte((h - 1) >> 16)}
}

// Флаги `VP8X`: есть альфа, есть анимация.
const (
	webpAlpha     = 0x10
	webpAnimation = 0x02
)

func TestSniffWebPHeader(t *testing.T) {
	// Свой аватар видит каждый участник встречи, а эмодзи темы — каждый в беседе: `RIFF….WEBP` с любым хвостом — не
	// картинка. WebP принят, только если его заголовок разобран, вид — один из трёх, картинка неподвижна, а стороны
	// (и холста, и самой картинки) — от 1 до 2048, как у JPEG и PNG.
	alph := chunk("ALPH", []byte{0, 1, 2})
	for _, c := range []struct {
		name string
		data []byte
		ok   bool
	}{
		{"VP8 100×100", riff(chunk("VP8 ", vp8(100, 100))), true},
		{"VP8 1×1", riff(chunk("VP8 ", vp8(1, 1))), true},
		{"VP8 2048×2048", riff(chunk("VP8 ", vp8(2048, 2048))), true},
		{"VP8 2049×1", riff(chunk("VP8 ", vp8(2049, 1))), false},
		{"VP8 1×2049", riff(chunk("VP8 ", vp8(1, 2049))), false},
		{"VP8 16383×16383", riff(chunk("VP8 ", vp8(16383, 16383))), false},
		{"VP8 0×100", riff(chunk("VP8 ", vp8(0, 100))), false},
		{"VP8 100×0", riff(chunk("VP8 ", vp8(100, 0))), false},
		// Старшие два бита стороны — масштаб показа, не размер: 100 с масштабом 3 — те же 100.
		{"VP8 со своим масштабом", riff(chunk("VP8 ", vp8(100|3<<14, 100|1<<14))), true},
		{"VP8 без стартового кода", riff(chunk("VP8 ", append([]byte{0x10, 0x02, 0x00, 0x9D, 0x01, 0x2B},
			vp8(100, 100)[6:]...))), false},
		{"VP8 не с ключевого кадра", riff(chunk("VP8 ", append([]byte{0x11}, vp8(100, 100)[1:]...))), false},
		{"VP8 обрезан на сторонах", riff(chunk("VP8 ", vp8(100, 100)))[:28], false},
		{"VP8 обрезан на имени куска", riff(chunk("VP8 ", vp8(100, 100)))[:15], false},
		{"VP8: кусок короче заголовка кадра", riff(chunk("VP8 ", vp8(100, 100)[:9])), false},

		{"VP8L 100×100", riff(chunk("VP8L", vp8l(100, 100))), true},
		{"VP8L 1×1", riff(chunk("VP8L", vp8l(1, 1))), true},
		{"VP8L 2048×2048", riff(chunk("VP8L", vp8l(2048, 2048))), true},
		{"VP8L 2049×2048", riff(chunk("VP8L", vp8l(2049, 2048))), false},
		{"VP8L 2048×2049", riff(chunk("VP8L", vp8l(2048, 2049))), false},
		{"VP8L 16383×16383", riff(chunk("VP8L", vp8l(16383, 16383))), false},
		{"VP8L 16384×16384", riff(chunk("VP8L", vp8l(16384, 16384))), false},
		{"VP8L без подписи", riff(chunk("VP8L", append([]byte{0x2E}, vp8l(100, 100)[1:]...))), false},
		{"VP8L чужой версии", riff(chunk("VP8L", append(vp8l(100, 100)[:4], 0x20, 0, 0, 0))), false},
		{"VP8L обрезан на сторонах", riff(chunk("VP8L", vp8l(100, 100)))[:23], false},
		{"VP8L: кусок короче заголовка", riff(chunk("VP8L", vp8l(100, 100)[:4])), false},

		{"VP8X с VP8", riff(chunk("VP8X", vp8x(0, 100, 100)), chunk("VP8 ", vp8(100, 100))), true},
		{"VP8X с альфой и VP8", riff(chunk("VP8X", vp8x(webpAlpha, 100, 100)), alph, chunk("VP8 ", vp8(100, 100))), true},
		{"VP8X с VP8L", riff(chunk("VP8X", vp8x(webpAlpha, 512, 512)), chunk("VP8L", vp8l(512, 512))), true},
		{"VP8X с чужим куском до картинки", riff(chunk("VP8X", vp8x(0, 100, 100)), chunk("ICCP", []byte("профиль")),
			chunk("VP8 ", vp8(100, 100))), true},
		{"VP8X 2048×2048", riff(chunk("VP8X", vp8x(0, 2048, 2048)), chunk("VP8 ", vp8(2048, 2048))), true},
		{"VP8X 2049×100", riff(chunk("VP8X", vp8x(0, 2049, 100)), chunk("VP8 ", vp8(100, 100))), false},
		{"VP8X 100×2049", riff(chunk("VP8X", vp8x(0, 100, 2049)), chunk("VP8 ", vp8(100, 100))), false},
		{"VP8X 16383×16383", riff(chunk("VP8X", vp8x(0, 16383, 16383)), chunk("VP8 ", vp8(16383, 16383))), false},
		{"VP8X 16777216×16777216", riff(chunk("VP8X", vp8x(0, 1<<24, 1<<24)), chunk("VP8L", vp8l(100, 100))), false},
		// Холст скромный, а картинка под ним — нет: меряются обе.
		{"VP8X: холст 100, картинка 16383", riff(chunk("VP8X", vp8x(0, 100, 100)), chunk("VP8 ", vp8(16383, 16383))), false},
		{"VP8X: холст 100, картинка VP8L 16384", riff(chunk("VP8X", vp8x(0, 100, 100)), chunk("VP8L", vp8l(16384, 16384))),
			false},
		{"VP8X без картинки", riff(chunk("VP8X", vp8x(0, 100, 100))), false},
		{"VP8X: только альфа", riff(chunk("VP8X", vp8x(webpAlpha, 100, 100)), alph), false},
		{"VP8X с анимацией", riff(chunk("VP8X", vp8x(webpAnimation, 100, 100)), chunk("ANIM", make([]byte, 6)),
			chunk("ANMF", append(make([]byte, 16), chunk("VP8 ", vp8(100, 100))...))), false},
		{"VP8X: кадры анимации без флага", riff(chunk("VP8X", vp8x(0, 100, 100)),
			chunk("ANMF", append(make([]byte, 16), chunk("VP8 ", vp8(100, 100))...))), false},
		{"VP8X обрезан на холсте", riff(chunk("VP8X", vp8x(0, 100, 100)), chunk("VP8 ", vp8(100, 100)))[:27], false},
		{"VP8X: кусок короче заголовка", riff(chunk("VP8X", vp8x(0, 100, 100)[:9]), chunk("VP8 ", vp8(100, 100))), false},
		{"VP8X: картинка обрезана", riff(chunk("VP8X", vp8x(0, 100, 100)), chunk("VP8 ", vp8(100, 100)))[:44], false},
		{"VP8X: кусок длиннее файла", append(riff(chunk("VP8X", vp8x(webpAlpha, 100, 100))),
			append([]byte("ALPH\xFF\xFF\xFF\x7F"), chunk("VP8 ", vp8(100, 100))...)...), false},

		{"первый кусок — не картинка", riff(chunk("EXIF", []byte("II*\x00")), chunk("VP8 ", vp8(100, 100))), false},
		{"кусок с чужим именем", riff(chunk("VP8Z", vp8(100, 100))), false},
		{"только подпись", []byte("RIFF\x04\x00\x00\x00WEBP"), false},
	} {
		got, ok := Sniff(c.data)
		if ok != c.ok || (ok && got != "image/webp") || (!ok && got != "") {
			t.Errorf("%s: Sniff = %q, %v; ждали %v", c.name, got, ok, c.ok)
		}
	}
}

func TestSniffRealWebP(t *testing.T) {
	// Файлы, собранные самим libwebp (тем же, чем Telegram собирает стикеры и миниатюры эмодзи), в размере эмодзи темы
	// — 100×100: с потерями (`VP8 `), без потерь (`VP8L`), с потерями и прозрачностью (`VP8X` + `ALPH` + `VP8 `) —
	// разбор заголовка их не отвергает; точка 1×1 — тоже. Анимированный WebP (`VP8X` с кадрами) — не картинка для
	// аватара и значка темы.
	for name, want := range map[string]bool{
		"emoji-lossy.webp":    true,
		"emoji-lossless.webp": true,
		"emoji-alpha.webp":    true,
		"one-pixel.webp":      true,
		"animated.webp":       false,
	} {
		data, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Fatal(err)
		}
		got, ok := Sniff(data)
		if ok != want || (ok && got != "image/webp") {
			t.Errorf("%s: Sniff = %q, %v; ждали %v", name, got, ok, want)
		}
		// Обрезанный до середины заголовка картинки — уже нет.
		if _, ok := Sniff(data[:20]); ok {
			t.Errorf("%s, первые 20 байт: принят", name)
		}
	}
}

func TestFetchLogsNoPeople(t *testing.T) {
	// В журнале добыч — вид картинки, метод Bot API и код отказа; ни номера человека, ни file_id, ни пути файла, ни
	// ключа, ни токена.
	r := newRig(t)
	people := []int64{8000000040, 8000000041, 8000000042, 8000000043, 8000000044}
	r.person(people...)
	var keys []string
	for i, id := range people {
		r.tg.photo(t, id, "AgADlog"+strconv.Itoa(i), uint8(i), 320)
	}
	// Удача.
	keys = append(keys, r.svc.Person(t.Context(), people[0]))
	// Не JPEG.
	r.tg.file("AgADlog1", 320, []byte("<svg/>"))
	r.svc.Person(t.Context(), people[1])
	// Больше предела.
	r.tg.set(func(f *telegram) { f.declared[fileID("AgADlog2", 320)] = 600 << 10 })
	r.svc.Person(t.Context(), people[2])
	// Отказ getFile.
	r.tg.set(func(f *telegram) {
		f.refuse["getFile"] = `{"ok":false,"error_code":400,"description":"Bad Request: wrong file_id ` +
			fileID("AgADlog3", 320) + `"}`
	})
	r.svc.Person(t.Context(), people[3])
	r.tg.set(func(f *telegram) { delete(f.refuse, "getFile") })
	// 429.
	r.tg.set(func(f *telegram) {
		f.refuse["getUserProfilePhotos"] = `{"ok":false,"error_code":429,"description":"Too Many Requests",` +
			`"parameters":{"retry_after":5}}`
	})
	r.svc.Person(t.Context(), people[4])
	r.settle()

	log := r.log.String()
	for _, want := range []string{`"kind":"person"`, `"method":"getUserProfilePhotos"`, `"code":429`,
		`"method":"getFile"`, `"code":400`, `"method":"file"`} {
		if !strings.Contains(log, want) {
			t.Errorf("в журнале нет %s:\n%s", want, log)
		}
	}
	secrets := []string{token, "TEST-token", "photos/", "file_AgAD"}
	for i, id := range people {
		secrets = append(secrets, strconv.FormatInt(id, 10), fileID("AgADlog"+strconv.Itoa(i), 320))
	}
	for _, key := range keys {
		if key == "" {
			t.Fatal("удачная добыча без ключа")
		}
		secrets = append(secrets, key)
	}
	for _, secret := range secrets {
		if strings.Contains(log, secret) {
			t.Errorf("в журнале %q:\n%s", secret, log)
		}
	}
}

func TestRunPrunesReplaced(t *testing.T) {
	// Run чистит заменённые картинки старше MediaKeep — при запуске и потом раз в час; действующие и недавно
	// заменённые остаются.
	r := newRig(t)
	ctx := t.Context()
	put := func(ref, stamp string) string {
		key, err := r.st.PutMedia(ctx, store.Media{Kind: store.MediaPerson, Ref: ref, Stamp: stamp,
			ContentType: "image/jpeg", Bytes: picture(t, 16, 1)})
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	r.person(1, 2)
	old := put("1", "a")
	recent := put("2", "a")
	live := put("1", "b")
	put("2", "b")
	conn, err := pgx.Connect(ctx, r.address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(ctx, "UPDATE telegram.media SET replaced_at = $2 WHERE key = $1", old,
		base.Add(-store.MediaKeep-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, "UPDATE telegram.media SET replaced_at = $2 WHERE key = $1", recent,
		base.Add(-store.MediaKeep+time.Minute)); err != nil {
		t.Fatal(err)
	}
	r.start()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, _, found := r.served(old); !found {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("заменённая неделю назад не вычищена")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, key := range []string{recent, live} {
		if _, _, found := r.served(key); !found {
			t.Fatalf("вычищена лишняя: %s", key)
		}
	}
	if !strings.Contains(r.log.String(), `"pruned":1`) {
		t.Fatalf("в журнале нет чистки:\n%s", r.log.String())
	}
}

func TestPausesAreBounded(t *testing.T) {
	// Пауз в памяти — не больше pausesMax: сначала уходят истёкшие, потом — те, что кончаются раньше всех.
	p := pauses{until: map[string]time.Time{}}
	for i := range pausesMax {
		p.set(fmt.Sprint(i), base.Add(time.Duration(i+1)*time.Second), base)
	}
	p.set("new", base.Add(time.Hour), base)
	if len(p.until) != pausesMax {
		t.Fatalf("пауз %d, ждали %d", len(p.until), pausesMax)
	}
	if _, kept := p.until["0"]; kept {
		t.Fatal("ушла не та, что кончается раньше всех")
	}
	if !p.active("new", base) || p.active("new", base.Add(time.Hour)) {
		t.Fatal("новая пауза не действует")
	}
	// Истёкшие уходят все разом.
	later := base.Add(time.Duration(pausesMax/2) * time.Second)
	p.set("newer", later.Add(time.Hour), later)
	if len(p.until) > pausesMax/2+3 {
		t.Fatalf("пауз %d — истёкшие не ушли", len(p.until))
	}
}

// Беседы тестов: номера супергрупп (больше 32 бит) — в журнал не попадают.
const (
	groupChat int64 = -1009000000001
	otherChat int64 = -1009000000002
)

// chatOf — беседа учёта мест с отпечатком фото stamp (store.Chat.PhotoFileUniqueID; пусто — фото нет).
func chatOf(id int64, stamp string) store.Chat {
	return store.Chat{ID: id, Type: "supergroup", Title: "Беседа", Status: store.ChatActive, PhotoFileUniqueID: stamp}
}

// chatRef — владелец картинки беседы в учёте: её номер текстом.
func chatRef(id int64) string { return strconv.FormatInt(id, 10) }

// webpOf — байты WebP, как у эмодзи темы: простой файл с потерями 100×100 (заголовок кадра настоящий) и узор shade
// длиной n вместо сжатых данных.
func webpOf(n int, shade byte) []byte {
	frame := append(vp8(100, 100)[:10], make([]byte, n)...)
	for i := 10; i < len(frame); i++ {
		frame[i] = byte(i) ^ shade
	}
	return riff(chunk("VP8 ", frame))
}

// tgsOf — байты анимированного стикера `.tgs`: Lottie JSON в gzip.
func tgsOf(t testing.TB) []byte {
	t.Helper()
	var out bytes.Buffer
	zip := gzip.NewWriter(&out)
	if _, err := zip.Write([]byte(`{"v":"5.5.2","fr":60,"ip":0,"op":60,"w":512,"h":512,"layers":[]}`)); err != nil {
		t.Fatal(err)
	}
	if err := zip.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// quick — f вернулось быстро: Chat и Emoji не ждут Telegram никогда (запас широкий — тесты идут и с -race).
func quick(t *testing.T, what string, f func() string) string {
	t.Helper()
	started := time.Now()
	got := f()
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("%s ждал %s", what, waited)
	}
	return got
}

func TestChatPictureFetch(t *testing.T) {
	// Фото беседы, которого нет в учёте: Chat отвечает пусто сразу, не дожидаясь Telegram, а в фоне — getChat, getFile
	// малого размера (160) и сам файл; картинка ложится строкой `chat` с отпечатком из учёта мест.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	chat := chatOf(groupChat, stampOf("AgADchat1", 640))
	if got := quick(t, "Chat", func() string { return r.svc.Chat(t.Context(), chat) }); got != "" {
		t.Fatalf("до добычи: %q", got)
	}
	close(gate)
	r.settle()
	calls := r.tg.take()
	if got := strings.Join(methods(calls), " "); got != "getChat getFile file" {
		t.Fatalf("вызовы %s", got)
	}
	if want := `{"chat_id":` + strconv.FormatInt(groupChat, 10) + `}`; calls[0].body != want {
		t.Fatalf("getChat %s, ждали %s", calls[0].body, want)
	}
	if want := `{"file_id":"` + fileID("AgADchat1", 160) + `"}`; calls[1].body != want {
		t.Fatalf("getFile %s, ждали %s", calls[1].body, want)
	}
	if calls[2].body != filePath("AgADchat1", 160) {
		t.Fatalf("скачан %s", calls[2].body)
	}
	mark := r.currentOf(store.MediaChat, chatRef(groupChat))
	if !keyShape.MatchString(mark.Key) || mark.Stamp != chat.PhotoFileUniqueID {
		t.Fatalf("в учёте %+v, ждали отпечаток %s", mark, chat.PhotoFileUniqueID)
	}
	contentType, data, found := r.served(mark.Key)
	if !found || contentType != "image/jpeg" || !bytes.Equal(data, picture(t, 160, 5)) {
		t.Fatalf("отдаётся %v %q, %d байт", found, contentType, len(data))
	}
	if got := r.svc.Chat(t.Context(), chat); got != mark.Key {
		t.Fatalf("после добычи: %q, ждали %q", got, mark.Key)
	}
}

func TestChatPictureUnchangedNoCalls(t *testing.T) {
	// Отпечаток тот же — ключ из учёта, Telegram не спрашивается: ни сразу, ни через месяц, ни у новой службы.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	chat := chatOf(groupChat, stampOf("AgADchat1", 640))
	r.svc.Chat(t.Context(), chat)
	r.settle()
	key := r.currentOf(store.MediaChat, chatRef(groupChat)).Key
	r.tg.take()
	r.later(30 * 24 * time.Hour)
	for _, svc := range []*Service{r.svc, r.start()} {
		if got := svc.Chat(t.Context(), chat); got != key || key == "" {
			t.Fatalf("тот же отпечаток: %q, ждали %q", got, key)
		}
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("тот же отпечаток — без Telegram, а вызовы %v", methods(calls))
	}
}

func TestChatPhotoDeleted(t *testing.T) {
	// Фото сняли (delete_chat_photo — отпечаток пуст): действующая снимается без Telegram, ответ пуст, а по прежнему
	// ключу картинка ещё отдаётся.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	r.svc.Chat(t.Context(), chatOf(groupChat, stampOf("AgADchat1", 640)))
	r.settle()
	old := r.currentOf(store.MediaChat, chatRef(groupChat)).Key
	r.tg.take()
	if got := r.svc.Chat(t.Context(), chatOf(groupChat, "")); got != "" {
		t.Fatalf("фото сняли: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("фото сняли — без Telegram, а вызовы %v", methods(calls))
	}
	if mark := r.currentOf(store.MediaChat, chatRef(groupChat)); mark != (store.MediaMark{}) {
		t.Fatalf("действующая осталась: %+v", mark)
	}
	if _, _, found := r.served(old); !found {
		t.Fatal("снятая не отдаётся по своему ключу")
	}

	// Учёт мест помнит фото, а Telegram его уже не показывает: действующая снимается, и тот же отпечаток час не
	// добывается — спрос за спросом не зовёт getChat.
	r.tg.chatPhoto(t, otherChat, "AgADchat2", 6)
	stale := chatOf(otherChat, stampOf("AgADchat2", 640))
	r.svc.Chat(t.Context(), stale)
	r.settle()
	r.tg.noChatPhoto(otherChat)
	r.tg.take()
	stale.PhotoFileUniqueID = stampOf("AgADchat3", 640)
	r.svc.Chat(t.Context(), stale)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat" {
		t.Fatalf("фото нет у Telegram: вызовы %s", got)
	}
	if mark := r.currentOf(store.MediaChat, chatRef(otherChat)); mark != (store.MediaMark{}) {
		t.Fatalf("фото нет у Telegram, а действующая %+v", mark)
	}
	r.later(chatFailPause - time.Second)
	if got := r.svc.Chat(t.Context(), stale); got != "" {
		t.Fatalf("в паузе: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("в паузе вызовы %v", methods(calls))
	}
}

func TestChatPhotoChangedKeepsOld(t *testing.T) {
	// Фото сменили: сразу — прежний ключ (Telegram отвечает не сразу, Chat его не ждёт), после добычи — новый; прежний
	// ещё отдаётся.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	r.svc.Chat(t.Context(), chatOf(groupChat, stampOf("AgADchat1", 640)))
	r.settle()
	first := r.currentOf(store.MediaChat, chatRef(groupChat)).Key
	r.tg.take()

	r.tg.chatPhoto(t, groupChat, "AgADchat2", 7)
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	changed := chatOf(groupChat, stampOf("AgADchat2", 640))
	if got := quick(t, "Chat", func() string { return r.svc.Chat(t.Context(), changed) }); got != first {
		t.Fatalf("до добычи: %q, ждали прежний %q", got, first)
	}
	close(gate)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat getFile file" {
		t.Fatalf("вызовы %s", got)
	}
	second := r.svc.Chat(t.Context(), changed)
	if second == first || !keyShape.MatchString(second) {
		t.Fatalf("после добычи: %q (прежний %q)", second, first)
	}
	if mark := r.currentOf(store.MediaChat, chatRef(groupChat)); mark.Key != second ||
		mark.Stamp != changed.PhotoFileUniqueID {
		t.Fatalf("в учёте %+v", mark)
	}
	if _, data, found := r.served(first); !found || !bytes.Equal(data, picture(t, 160, 5)) {
		t.Fatal("прежняя больше не отдаётся")
	}
	if _, data, found := r.served(second); !found || !bytes.Equal(data, picture(t, 160, 7)) {
		t.Fatal("новая не отдаётся")
	}
}

func TestChatFetchFailurePauses(t *testing.T) {
	// Telegram отказал (бота удалили — 403): час этот отпечаток не добывают, потом — снова. В журнале — вид картинки,
	// метод и код; ни номера беседы, ни отпечатка, ни file_id, ни токена.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	r.tg.set(func(f *telegram) {
		f.refuse["getChat"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the ` +
			`supergroup chat ` + strconv.FormatInt(groupChat, 10) + `"}`
	})
	chat := chatOf(groupChat, stampOf("AgADchat1", 640))
	if got := r.svc.Chat(t.Context(), chat); got != "" {
		t.Fatalf("отказ: %q", got)
	}
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat" {
		t.Fatalf("отказ: вызовы %s", got)
	}
	r.later(chatFailPause - time.Second)
	if got := r.svc.Chat(t.Context(), chat); got != "" {
		t.Fatalf("в паузе: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("в паузе вызовы %v", methods(calls))
	}
	r.tg.set(func(f *telegram) { delete(f.refuse, "getChat") })
	r.later(time.Second)
	r.svc.Chat(t.Context(), chat)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat getFile file" {
		t.Fatalf("после паузы: вызовы %s", got)
	}
	key := r.currentOf(store.MediaChat, chatRef(groupChat)).Key
	if !keyShape.MatchString(key) {
		t.Fatalf("после паузы картинки нет: %q", key)
	}

	log := r.log.String()
	for _, want := range []string{`"kind":"chat"`, `"method":"getChat"`, `"code":403`} {
		if !strings.Contains(log, want) {
			t.Errorf("в журнале нет %s:\n%s", want, log)
		}
	}
	for _, secret := range []string{token, "TEST-token", strconv.FormatInt(-groupChat, 10), "AgADchat1", "photos/",
		key} {
		if strings.Contains(log, secret) {
			t.Errorf("в журнале %q:\n%s", secret, log)
		}
	}
}

// Эмодзи тем и беседа их тем: номера вымышленные.
const (
	smile           = "5312536423851630001"
	heart           = "5312536423851630002"
	party           = "5312536423851630003"
	topicChat int64 = -1009000000001
)

func TestEmojiStatic(t *testing.T) {
	// Статичный эмодзи (WebP): Emoji отвечает пусто сразу, в фоне — getCustomEmojiStickers, getFile самого стикера и
	// файл; картинка ложится строкой `emoji` с типом WebP и отпечатком стикера. Дальше — ключ без Telegram, и через
	// месяц тоже: эмодзи не меняется.
	r := newRig(t)
	r.topic(1, smile)
	r.tg.sticker(smile, "AgADsmile", static, webpOf(2000, 1), nil)
	if got := quick(t, "Emoji", func() string { return r.svc.Emoji(t.Context(), smile) }); got != "" {
		t.Fatalf("до добычи: %q", got)
	}
	r.settle()
	calls := r.tg.take()
	if got := strings.Join(methods(calls), " "); got != "getCustomEmojiStickers getFile file" {
		t.Fatalf("вызовы %s", got)
	}
	if want := `{"custom_emoji_ids":["` + smile + `"]}`; calls[0].body != want {
		t.Fatalf("getCustomEmojiStickers %s, ждали %s", calls[0].body, want)
	}
	if want := `{"file_id":"` + fileID("AgADsmile", 100) + `"}`; calls[1].body != want {
		t.Fatalf("getFile %s, ждали %s", calls[1].body, want)
	}
	mark := r.currentOf(store.MediaEmoji, smile)
	if !keyShape.MatchString(mark.Key) || mark.Stamp != stampOf("AgADsmile", 100) {
		t.Fatalf("в учёте %+v", mark)
	}
	if contentType, data, found := r.served(mark.Key); !found || contentType != "image/webp" ||
		!bytes.Equal(data, webpOf(2000, 1)) {
		t.Fatalf("отдаётся %v %q, %d байт", found, contentType, len(data))
	}
	r.later(30 * 24 * time.Hour)
	if got := r.svc.Emoji(t.Context(), smile); got != mark.Key {
		t.Fatalf("через месяц: %q, ждали %q", got, mark.Key)
	}
	if got := r.svc.Emoji(t.Context(), ""); got != "" {
		t.Fatalf("без эмодзи: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("есть картинка — без Telegram, а вызовы %v", methods(calls))
	}
}

func TestEmojiAnimatedUsesThumbnail(t *testing.T) {
	// Анимированный (.tgs) и видео (.webm) эмодзи — берётся миниатюра (WebP или JPEG), а не сам стикер.
	r := newRig(t)
	r.topic(1, heart)
	r.topic(2, party)
	r.tg.sticker(heart, "AgADheart", animated, tgsOf(t), webpOf(1500, 2))
	r.tg.sticker(party, "AgADparty", video, []byte("\x1aE\xdf\xa3webm"), jpegOf(t, 100, 100))
	for _, c := range []struct {
		id, base, contentType string
		data                  []byte
	}{
		{heart, "AgADheart", "image/webp", webpOf(1500, 2)},
		{party, "AgADparty", "image/jpeg", jpegOf(t, 100, 100)},
	} {
		r.svc.Emoji(t.Context(), c.id)
		r.settle()
		calls := r.tg.take()
		if got := strings.Join(methods(calls), " "); got != "getCustomEmojiStickers getFile file" {
			t.Fatalf("%s: вызовы %s", c.contentType, got)
		}
		if want := `{"file_id":"` + fileID(c.base+"t", 100) + `"}`; calls[1].body != want {
			t.Fatalf("%s: getFile %s, ждали миниатюру %s", c.contentType, calls[1].body, want)
		}
		mark := r.currentOf(store.MediaEmoji, c.id)
		contentType, data, found := r.served(mark.Key)
		if !found || contentType != c.contentType || !bytes.Equal(data, c.data) ||
			mark.Stamp != stampOf(c.base+"t", 100) {
			t.Fatalf("%s: в учёте %+v, отдаётся %v %q", c.contentType, mark, found, contentType)
		}
		if got := r.svc.Emoji(t.Context(), c.id); got != mark.Key {
			t.Fatalf("%s: после добычи %q", c.contentType, got)
		}
	}
}

func TestEmojiVideoWithoutThumbnail(t *testing.T) {
	// Видео-эмодзи без миниатюры — картинки нет (тема рисуется цветным кружком), и сутки его не добывают. В журнале —
	// вид и метод, без номера эмодзи.
	r := newRig(t)
	r.tg.sticker(party, "AgADparty", video, []byte("\x1aE\xdf\xa3webm"), nil)
	if got := r.svc.Emoji(t.Context(), party); got != "" {
		t.Fatalf("без миниатюры: %q", got)
	}
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getCustomEmojiStickers" {
		t.Fatalf("без миниатюры: вызовы %s", got)
	}
	if mark := r.currentOf(store.MediaEmoji, party); mark != (store.MediaMark{}) {
		t.Fatalf("в учёте %+v", mark)
	}
	r.later(emojiFailPause - time.Second)
	if got := r.svc.Emoji(t.Context(), party); got != "" {
		t.Fatalf("в паузе: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("в паузе вызовы %v", methods(calls))
	}
	r.later(time.Second)
	r.svc.Emoji(t.Context(), party)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getCustomEmojiStickers" {
		t.Fatalf("после суток: вызовы %s", got)
	}
	log := r.log.String()
	for _, want := range []string{`"kind":"emoji"`, `"method":"getCustomEmojiStickers"`} {
		if !strings.Contains(log, want) {
			t.Errorf("в журнале нет %s:\n%s", want, log)
		}
	}
	for _, secret := range []string{party, "AgADparty", token} {
		if strings.Contains(log, secret) {
			t.Errorf("в журнале %q:\n%s", secret, log)
		}
	}
}

func TestEmojiSharedAcrossTopics(t *testing.T) {
	// Один эмодзи у многих тем: спросы, пока идёт добыча, ждут её же — одна добыча и одна строка в учёте.
	r := newRig(t)
	r.topic(1, smile)
	r.topic(2, smile)
	r.tg.sticker(smile, "AgADsmile", static, webpOf(2000, 1), nil)
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	for range 5 {
		if got := quick(t, "Emoji", func() string { return r.svc.Emoji(t.Context(), smile) }); got != "" {
			t.Fatalf("до добычи: %q", got)
		}
	}
	close(gate)
	r.settle()
	key := r.svc.Emoji(t.Context(), smile)
	if !keyShape.MatchString(key) || r.svc.Emoji(t.Context(), smile) != key {
		t.Fatalf("ключ %q", key)
	}
	if got := strings.Join(methods(r.tg.take()), " "); got != "getCustomEmojiStickers getFile file" {
		t.Fatalf("вызовы %s — ждали одну добычу", got)
	}
	if n := r.rows(store.MediaEmoji, smile); n != 1 {
		t.Fatalf("строк эмодзи %d, ждали одну", n)
	}
}

func TestEmojiOddBytes(t *testing.T) {
	// Telegram назвал стикер статичным, а байты — `.tgs`, GIF или документ; файл больше 256 КиБ; эмодзи не нашёлся —
	// картинки нет, сутки этот эмодзи не добывают.
	r := newRig(t)
	for i, c := range []struct {
		name, calls string
		data        []byte
		declared    int64
	}{
		{"tgs", "getCustomEmojiStickers getFile file", tgsOf(t), 0},
		{"GIF", "getCustomEmojiStickers getFile file", gifOf(t, 100, 100), 0},
		{"SVG", "getCustomEmojiStickers getFile file",
			[]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), 0},
		{"больше 256 КиБ", "getCustomEmojiStickers getFile", webpOf(1000, 3), emojiMax + 1},
		{"без размера, длиннее 256 КиБ", "getCustomEmojiStickers getFile file", webpOf(emojiMax, 3), -1},
	} {
		id := "53125364238516301" + strconv.Itoa(10+i)
		base := "AgADodd" + strconv.Itoa(i)
		r.tg.sticker(id, base, static, c.data, nil)
		if c.declared != 0 {
			r.tg.set(func(f *telegram) { f.declared[fileID(base, 100)] = c.declared })
		}
		r.svc.Emoji(t.Context(), id)
		r.settle()
		if got := strings.Join(methods(r.tg.take()), " "); got != c.calls {
			t.Fatalf("%s: вызовы %s", c.name, got)
		}
		if mark := r.currentOf(store.MediaEmoji, id); mark != (store.MediaMark{}) {
			t.Fatalf("%s: в учёте %+v", c.name, mark)
		}
		r.later(emojiFailPause - time.Second)
		r.svc.Emoji(t.Context(), id)
		r.settle()
		if calls := r.tg.take(); len(calls) != 0 {
			t.Fatalf("%s: в паузе вызовы %v", c.name, methods(calls))
		}
		r.later(time.Second)
	}
	// Эмодзи нет у Telegram (стикеров в ответе нет) — тоже неудача: сутки без вызовов.
	r.svc.Emoji(t.Context(), "5312536423851639999")
	r.settle()
	r.later(emojiFailPause - time.Second)
	r.svc.Emoji(t.Context(), "5312536423851639999")
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getCustomEmojiStickers" {
		t.Fatalf("эмодзи нет: вызовы %s", got)
	}
}

// stored — беседа chat в учёте мест (как её учёл my_chat_member до шага 4а — с пустым отпечатком) и она же из учёта.
func (r *rig) stored(chat store.Chat) store.Chat {
	r.t.Helper()
	if err := r.st.UpsertChat(r.t.Context(), chat); err != nil {
		r.t.Fatal(err)
	}
	return r.reloaded(chat.ID)
}

// reloaded — беседа из учёта мест.
func (r *rig) reloaded(id int64) store.Chat {
	r.t.Helper()
	chat, found, err := r.st.ChatByID(r.t.Context(), id)
	if err != nil || !found {
		r.t.Fatalf("ChatByID: %v, %v", found, err)
	}
	return chat
}

func TestChatOpenedLearnsPhotoOnce(t *testing.T) {
	// Беседа из учёта до шага 4а — без отпечатка фото: первое открытие места отвечает пусто сразу, а в фоне сверяет
	// фото с Telegram (getChat) — отпечаток в учёт мест, малый размер в учёт картинок. Второе открытие — картинка, и
	// getChat за два открытия — один.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	chat := r.stored(chatOf(groupChat, ""))
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	if got := quick(t, "ChatOpened", func() string { return r.svc.ChatOpened(t.Context(), chat) }); got != "" {
		t.Fatalf("первое открытие: %q", got)
	}
	close(gate)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat getFile file" {
		t.Fatalf("первое открытие: вызовы %s", got)
	}
	chat = r.reloaded(groupChat)
	if chat.PhotoFileUniqueID != stampOf("AgADchat1", 640) {
		t.Fatalf("отпечаток в учёте мест %q", chat.PhotoFileUniqueID)
	}
	key := r.svc.ChatOpened(t.Context(), chat)
	if mark := r.currentOf(store.MediaChat, chatRef(groupChat)); !keyShape.MatchString(key) || mark.Key != key ||
		mark.Stamp != chat.PhotoFileUniqueID {
		t.Fatalf("второе открытие: %q, в учёте %+v", key, mark)
	}
	if contentType, data, found := r.served(key); !found || contentType != "image/jpeg" ||
		!bytes.Equal(data, picture(t, 160, 5)) {
		t.Fatalf("отдаётся %v %q", found, contentType)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("второе открытие: вызовы %v", methods(calls))
	}
}

func TestChatOpenedRaceKeepsEventStamp(t *testing.T) {
	// Сверка (getChat) идёт, а событие беседы тем временем ставит отпечаток: он свежее — сверка его не заменяет и
	// картинку не кладёт (её добудет спрос с отпечатком события).
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	chat := r.stored(chatOf(groupChat, ""))
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	r.svc.ChatOpened(t.Context(), chat)
	if err := r.st.UpsertChat(t.Context(), chatOf(groupChat, "from-event")); err != nil {
		t.Fatal(err)
	}
	close(gate)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat" {
		t.Fatalf("вызовы %s", got)
	}
	if got := r.reloaded(groupChat).PhotoFileUniqueID; got != "from-event" {
		t.Fatalf("отпечаток события заменён: %q", got)
	}
	if mark := r.currentOf(store.MediaChat, chatRef(groupChat)); mark != (store.MediaMark{}) {
		t.Fatalf("сверка положила картинку: %+v", mark)
	}
}

func TestChatOpenedWithoutPhotoChecksOnce(t *testing.T) {
	// Фото у беседы нет: одно открытие — один getChat, дальше — ни одного до перезапуска службы, и через сутки тоже.
	// Новая служба (перезапуск) сверяет снова. Беседу без отпечатка Chat (событие беседы) не сверяет вовсе.
	r := newRig(t)
	chat := r.stored(chatOf(groupChat, ""))
	if got := r.svc.Chat(t.Context(), chat); got != "" {
		t.Fatalf("Chat: %q", got)
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("Chat без отпечатка позвал %v", methods(calls))
	}
	r.svc.ChatOpened(t.Context(), chat)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat" {
		t.Fatalf("первое открытие: вызовы %s", got)
	}
	r.later(48 * time.Hour)
	for range 3 {
		if got := r.svc.ChatOpened(t.Context(), r.reloaded(groupChat)); got != "" {
			t.Fatalf("без фото: %q", got)
		}
	}
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("сверенная беседа: вызовы %v", methods(calls))
	}
	if got := r.reloaded(groupChat).PhotoFileUniqueID; got != "" {
		t.Fatalf("отпечаток %q у беседы без фото", got)
	}
	restarted := r.start()
	restarted.ChatOpened(t.Context(), chat)
	deadline := time.Now().Add(20 * time.Second)
	for len(r.tg.take()) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("новая служба не сверила беседу")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestChatOpenedCheckFailurePauses(t *testing.T) {
	// getChat отказал — час эту беседу не сверяют (та же пауза, что у добычи фото беседы), потом — снова. В журнале —
	// вид, метод и код; ни номера беседы, ни токена.
	r := newRig(t)
	r.tg.chatPhoto(t, groupChat, "AgADchat1", 5)
	chat := r.stored(chatOf(groupChat, ""))
	r.tg.set(func(f *telegram) {
		f.refuse["getChat"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot is not a member of the ` +
			`supergroup chat ` + strconv.FormatInt(groupChat, 10) + `"}`
	})
	r.svc.ChatOpened(t.Context(), chat)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat" {
		t.Fatalf("отказ: вызовы %s", got)
	}
	r.later(chatFailPause - time.Second)
	r.svc.ChatOpened(t.Context(), chat)
	r.settle()
	if calls := r.tg.take(); len(calls) != 0 {
		t.Fatalf("в паузе вызовы %v", methods(calls))
	}
	r.tg.set(func(f *telegram) { delete(f.refuse, "getChat") })
	r.later(time.Second)
	r.svc.ChatOpened(t.Context(), chat)
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getChat getFile file" {
		t.Fatalf("после паузы: вызовы %s", got)
	}
	log := r.log.String()
	for _, want := range []string{`"kind":"chat"`, `"method":"getChat"`, `"code":403`} {
		if !strings.Contains(log, want) {
			t.Errorf("в журнале нет %s:\n%s", want, log)
		}
	}
	for _, secret := range []string{strconv.FormatInt(-groupChat, 10), token, "AgADchat1", "photos/"} {
		if strings.Contains(log, secret) {
			t.Errorf("в журнале %q:\n%s", secret, log)
		}
	}
}

func TestPruneRetiresOrphanEmoji(t *testing.T) {
	// Ruling 8: часовая чистка снимает эмодзи, что не стоит ни у одной темы (админ сменил значок), и через MediaKeep
	// стирает его; эмодзи темы остаётся. Значок вернули теме — эмодзи добывается у Telegram заново. В журнале — только
	// число.
	r := newRig(t)
	ctx := t.Context()
	// Часы службы — на настоящее время: время снятия пишет база (now()), а срок чистки отсчитывают часы службы.
	r.later(time.Since(base))
	r.topic(1, smile)
	r.topic(2, heart)
	r.tg.sticker(smile, "AgADsmile", static, webpOf(2000, 1), nil)
	r.tg.sticker(heart, "AgADheart", static, webpOf(1500, 2), nil)
	r.svc.Emoji(ctx, smile)
	r.svc.Emoji(ctx, heart)
	r.settle()
	kept, gone := r.currentOf(store.MediaEmoji, smile), r.currentOf(store.MediaEmoji, heart)
	if kept.Key == "" || gone.Key == "" {
		t.Fatalf("эмодзи не добыты: %+v, %+v", kept, gone)
	}
	r.tg.take()

	// Тема 2 сменила значок: эмодзи heart больше ни у кого.
	r.topic(2, "")
	r.svc.prune(ctx)
	if mark := r.currentOf(store.MediaEmoji, heart); mark != (store.MediaMark{}) {
		t.Fatalf("эмодзи без тем действует: %+v", mark)
	}
	if mark := r.currentOf(store.MediaEmoji, smile); mark != kept {
		t.Fatalf("эмодзи темы %+v, ждали прежний %+v", mark, kept)
	}
	if _, _, found := r.served(gone.Key); !found {
		t.Fatal("снятый эмодзи не отдаётся по своему ключу до чистки")
	}
	if log := r.log.String(); !strings.Contains(log, `"retired":1`) {
		t.Fatalf("в журнале нет числа снятых эмодзи:\n%s", log)
	}

	// За час до срока снятый ещё отдаётся; через час после — стёрт, а эмодзи темы на месте.
	r.later(store.MediaKeep - time.Hour)
	r.svc.prune(ctx)
	if _, _, found := r.served(gone.Key); !found {
		t.Fatal("снятый эмодзи стёрт раньше срока")
	}
	r.later(2 * time.Hour)
	r.svc.prune(ctx)
	if _, _, found := r.served(gone.Key); found {
		t.Fatal("снятый эмодзи отдаётся и после срока")
	}
	if _, _, found := r.served(kept.Key); !found {
		t.Fatal("чистка стёрла эмодзи темы")
	}

	// Значок вернули теме: картинки нет — пусто сразу, добыча у Telegram заново, ключ новый.
	r.topic(2, heart)
	if got := quick(t, "Emoji", func() string { return r.svc.Emoji(ctx, heart) }); got != "" {
		t.Fatalf("вернувшийся эмодзи до добычи: %q", got)
	}
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getCustomEmojiStickers getFile file" {
		t.Fatalf("вернувшийся эмодзи: вызовы %s", got)
	}
	back := r.currentOf(store.MediaEmoji, heart)
	if !keyShape.MatchString(back.Key) || back.Key == gone.Key {
		t.Fatalf("вернувшийся эмодзи в учёте %+v (прежний ключ %q)", back, gone.Key)
	}
	log := r.log.String()
	for _, secret := range []string{smile, heart, kept.Key, gone.Key, back.Key, "AgADheart"} {
		if strings.Contains(log, secret) {
			t.Errorf("в журнале %q:\n%s", secret, log)
		}
	}
}

func TestPersonSameStampAnswersCurrent(t *testing.T) {
	// Ruling 24 (7): у человека в учёте фото Telegram, а отметки сверки нет (её запись не прошла) — вход ждёт добычу.
	// Пока добыча стоит у Telegram, человек ставит свою картинку; Telegram отвечает тем же фото. Ждущий получает ключ
	// своей картинки, а не фото, которое она заменила.
	r := newRig(t)
	ctx := t.Context()
	r.person(anna)
	r.tg.photo(t, anna, "AgADanna1", 1, 320)
	ref := strconv.FormatInt(anna, 10)
	telegramKey, err := r.st.PutMedia(ctx, store.Media{Kind: store.MediaPerson, Ref: ref,
		Stamp: stampOf("AgADanna1", 320), ContentType: "image/jpeg", Bytes: picture(t, 320, 1)})
	if err != nil {
		t.Fatal(err)
	}
	gate := make(chan struct{})
	r.tg.set(func(f *telegram) { f.gate = gate })
	answer := make(chan string, 1)
	go func() { answer <- r.svc.Person(ctx, anna) }()
	deadline := time.Now().Add(20 * time.Second)
	for {
		r.tg.mu.Lock()
		asking := r.tg.asking
		r.tg.mu.Unlock()
		if asking == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("добыча не дошла до Telegram за 20 с")
		}
		time.Sleep(5 * time.Millisecond)
	}
	own, err := r.st.PutMedia(ctx, store.Media{Kind: store.MediaPerson, Ref: ref, Stamp: store.MediaOwn + "1",
		ContentType: "image/png", Bytes: pngOf(t, 64, 64)})
	if err != nil {
		t.Fatal(err)
	}
	close(gate)
	r.tg.set(func(f *telegram) { f.gate = nil })
	select {
	case got := <-answer:
		if got != own {
			t.Fatalf("ждущий добычу получил %q; ждали свою %q (фото Telegram — %q)", got, own, telegramKey)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Person не ответил за 20 с")
	}
	r.settle()
	if got := strings.Join(methods(r.tg.take()), " "); got != "getUserProfilePhotos" {
		t.Fatalf("то же фото: вызовы %s", got)
	}
	if mark := r.current(anna); mark.Key != own {
		t.Fatalf("действующая %+v, ждали свою", mark)
	}
}
