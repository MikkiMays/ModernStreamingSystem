package emoji

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image/png"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

const (
	token = "123:SECRET-token"
	// owner — вымышленный владелец набора: настоящий id живёт только в `.local/telegram-online.env`.
	owner   int64 = 100200300
	bot           = "cord_online_bot"
	setName       = "cord_by_cord_online_bot"
)

// call — запрос, дошедший до фальшивого Telegram: метод, поля (JSON-тело или поля multipart), части multipart.
type call struct {
	method string
	fields map[string]string
	files  map[string]part
}

// part — часть multipart: имя файла и содержимое.
type part struct {
	name string
	data []byte
}

// telegram — фальшивый Bot API с одним набором эмодзи: set — custom_emoji_id эмодзи набора по порядку (nil — набора
// нет, getStickerSet отвечает 400, как Telegram). Новое эмодзи получает номер `id-<имя части>`. Методы из refuse
// отвечают этим отказом (код HTTP — его error_code). keep — сколько эмодзи Telegram оставляет от созданного набора
// (0 — все).
type telegram struct {
	t   *testing.T
	st  *store.Store
	api *botapi.Client

	mu     sync.Mutex
	set    []string
	keep   int
	calls  []call
	refuse map[string]string
}

func newTelegram(t *testing.T, set []string) *telegram {
	t.Helper()
	tg := &telegram{t: t, set: set, refuse: map[string]string{}}
	st, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	tg.st = st
	server := httptest.NewServer(http.HandlerFunc(tg.serve))
	t.Cleanup(server.Close)
	tg.api = botapi.New(server.URL, token, server.Client())
	return tg
}

func (tg *telegram) serve(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/bot"+token {
		http.NotFound(w, r)
		return
	}
	got := call{method: path.Base(r.URL.Path), fields: map[string]string{}}
	kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if kind == "multipart/form-data" {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			tg.t.Errorf("%s: multipart не разобран: %v", got.method, err)
		}
		got.files = map[string]part{}
		for name, values := range r.MultipartForm.Value {
			got.fields[name] = values[0]
		}
		for name, headers := range r.MultipartForm.File {
			file, err := headers[0].Open()
			if err != nil {
				tg.t.Errorf("%s: часть %s не открыта: %v", got.method, name, err)
				continue
			}
			data, _ := io.ReadAll(file)
			file.Close()
			got.files[name] = part{name: headers[0].Filename, data: data}
		}
	} else {
		var params map[string]any
		if err := json.NewDecoder(r.Body).Decode(&params); err != nil {
			tg.t.Errorf("%s: тело не разобрано: %v", got.method, err)
		}
		for name, value := range params {
			got.fields[name] = fmt.Sprint(value)
		}
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	tg.calls = append(tg.calls, got)
	if refusal := tg.refuse[got.method]; refusal != "" {
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(refusal), &code)
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, refusal)
		return
	}
	if got.fields["name"] != setName {
		tg.fail(w, "Bad Request: STICKERSET_INVALID")
		return
	}
	switch got.method {
	case "getStickerSet":
		if tg.set == nil {
			tg.fail(w, "Bad Request: STICKERSET_INVALID")
			return
		}
		stickers := make([]map[string]any, len(tg.set))
		for i, id := range tg.set {
			stickers[i] = map[string]any{"file_id": "file-" + id, "file_unique_id": "unique-" + id,
				"type": "custom_emoji", "width": 100, "height": 100, "is_animated": false, "is_video": false,
				"custom_emoji_id": id}
		}
		answer, _ := json.Marshal(map[string]any{"ok": true, "result": map[string]any{"name": setName,
			"title": "Cord", "sticker_type": "custom_emoji", "stickers": stickers}})
		_, _ = w.Write(answer)
	case "createNewStickerSet":
		if tg.set != nil {
			tg.fail(w, "Bad Request: STICKERSET_NAME_OCCUPIED")
			return
		}
		var stickers []map[string]any
		if err := json.Unmarshal([]byte(got.fields["stickers"]), &stickers); err != nil {
			tg.fail(w, "Bad Request: can't parse stickers JSON object")
			return
		}
		set := []string{}
		for _, sticker := range stickers {
			set = append(set, tg.attached(sticker["sticker"]))
		}
		if tg.keep > 0 {
			set = set[:tg.keep]
		}
		tg.set = set
		_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
	case "addStickerToSet":
		var sticker map[string]any
		if tg.set == nil || json.Unmarshal([]byte(got.fields["sticker"]), &sticker) != nil {
			tg.fail(w, "Bad Request: STICKERSET_INVALID")
			return
		}
		tg.set = append(tg.set, tg.attached(sticker["sticker"]))
		_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
	default:
		tg.fail(w, "Not Found: method not found")
	}
}

// attached — номер нового эмодзи по его ссылке `attach://<имя части>`.
func (tg *telegram) attached(sticker any) string {
	link, _ := sticker.(string)
	name, found := strings.CutPrefix(link, "attach://")
	if !found {
		tg.t.Errorf("эмодзи %q — не ссылка на часть multipart", link)
	}
	return "id-" + name
}

// fail — отказ Telegram 400.
func (tg *telegram) fail(w http.ResponseWriter, description string) {
	w.WriteHeader(http.StatusBadRequest)
	answer, _ := json.Marshal(map[string]any{"ok": false, "error_code": 400, "description": description})
	_, _ = w.Write(answer)
}

// take — вызовы с прошлого take.
func (tg *telegram) take() []call {
	tg.mu.Lock()
	defer tg.mu.Unlock()
	calls := tg.calls
	tg.calls = nil
	return calls
}

func methods(calls []call) []string {
	out := make([]string, len(calls))
	for i, c := range calls {
		out[i] = c.method
	}
	return out
}

// stored — номера эмодзи в bot_state['emoji'] (nil — записи нет).
func (tg *telegram) stored() map[string]string {
	tg.t.Helper()
	var ids map[string]string
	if _, err := tg.st.State(tg.t.Context(), "emoji", &ids); err != nil {
		tg.t.Fatalf("State: %v", err)
	}
	return ids
}

// picture — картинка эмодзи из папки assets пакета, как она лежит в репозитории.
func picture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := pictures.ReadFile("assets/" + name + ".png")
	if err != nil {
		t.Fatalf("картинки %s.png нет: %v", name, err)
	}
	return data
}

// sameJSON — одно ли значение у двух JSON, как бы ни стояли ключи.
func sameJSON(t *testing.T, got, want string) bool {
	t.Helper()
	var a, b any
	if err := json.Unmarshal([]byte(got), &a); err != nil {
		t.Errorf("не JSON: %s", got)
		return false
	}
	if err := json.Unmarshal([]byte(want), &b); err != nil {
		t.Fatalf("ожидаемое не JSON: %s", want)
	}
	gotText, _ := json.Marshal(a)
	wantText, _ := json.Marshal(b)
	return bytes.Equal(gotText, wantText)
}

// stickers — InputSticker всех восьми эмодзи по порядку, дословно из плана.
const stickers = `[` +
	`{"sticker":"attach://cord","format":"static","emoji_list":["🎥"]},` +
	`{"sticker":"attach://live","format":"static","emoji_list":["🔴"]},` +
	`{"sticker":"attach://new","format":"static","emoji_list":["➕"]},` +
	`{"sticker":"attach://game","format":"static","emoji_list":["🎲"]},` +
	`{"sticker":"attach://cinema","format":"static","emoji_list":["🎬"]},` +
	`{"sticker":"attach://guest","format":"static","emoji_list":["🎫"]},` +
	`{"sticker":"attach://music","format":"static","emoji_list":["🎵"]},` +
	`{"sticker":"attach://topic","format":"static","emoji_list":["#️⃣"]}]`

func TestNamesInOrder(t *testing.T) {
	want := []string{"cord", "live", "new", "game", "cinema", "guest", "music", "topic"}
	if !slices.Equal(Names, want) {
		t.Fatalf("Names = %v, ждали %v: по этому порядку номерам набора даются имена", Names, want)
	}
}

func TestEmojiListIsExact(t *testing.T) {
	// Каждому знаку — один полностью квалифицированный эмодзи, точной строкой: знак с текстовым начертанием по
	// умолчанию без FE0F (как 🎟 U+1F39F) Telegram может счесть не эмодзи и отвергнуть весь createNewStickerSet.
	want := []string{"🎥", "🔴", "➕", "🎲", "🎬", "🎫", "🎵", "#️⃣"}
	if len(emojiList) != len(Names) {
		t.Fatalf("emoji_list у %d знаков, ждали у %d", len(emojiList), len(Names))
	}
	for i, name := range Names {
		if got := emojiList[name]; len(got) != 1 || got[0] != want[i] {
			t.Errorf("%s: emoji_list = %q (%+q), ждали [%q] (%+q)", name, got, got, want[i], want[i])
		}
	}
	// #️⃣ — полная форма: «#», FE0F, U+20E3.
	if want[7] != "#\uFE0F\u20E3" || want[5] != "\U0001F3AB" {
		t.Fatal("ожидаемые эмодзи в тесте записаны не той формой")
	}
}

func TestAssetsAre100px(t *testing.T) {
	// Эмодзи Telegram — 100×100 (статичные — PNG или WEBP). В пакете ровно восемь картинок — по одной на имя; прочие
	// файлы папки (preview.png) в набор не идут.
	entries, err := pictures.ReadDir("assets")
	if err != nil {
		t.Fatalf("папка assets: %v", err)
	}
	var files []string
	for _, entry := range entries {
		files = append(files, entry.Name())
	}
	want := make([]string, len(Names))
	for i, name := range Names {
		want[i] = name + ".png"
	}
	if !slices.Equal(slices.Sorted(slices.Values(files)), slices.Sorted(slices.Values(want))) {
		t.Fatalf("в assets %v, ждали ровно %v", files, want)
	}
	for _, name := range Names {
		data := picture(t, name)
		config, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			t.Errorf("%s.png не PNG: %v", name, err)
			continue
		}
		if config.Width != 100 || config.Height != 100 {
			t.Errorf("%s.png %d×%d, ждали 100×100", name, config.Width, config.Height)
		}
	}
}

func TestEnsureCreatesSet(t *testing.T) {
	// Набора нет (getStickerSet — 400): один createNewStickerSet со всеми восемью картинками, затем номера — из
	// getStickerSet по порядку Names, в bot_state['emoji'].
	tg := newTelegram(t, nil)
	ids, err := Ensure(t.Context(), tg.api, tg.st, owner, bot)
	if err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	calls := tg.take()
	if got := methods(calls); !slices.Equal(got, []string{"getStickerSet", "createNewStickerSet", "getStickerSet"}) {
		t.Fatalf("вызовы %v, ждали getStickerSet, createNewStickerSet, getStickerSet", got)
	}
	if calls[0].fields["name"] != setName || calls[2].fields["name"] != setName {
		t.Errorf("getStickerSet спрашивал %q и %q, ждали %s", calls[0].fields["name"], calls[2].fields["name"],
			setName)
	}
	create := calls[1]
	wantFields := map[string]string{
		"user_id":          strconv.FormatInt(owner, 10),
		"name":             setName,
		"title":            "Cord",
		"sticker_type":     "custom_emoji",
		"needs_repainting": "false",
	}
	for name, want := range wantFields {
		if got := create.fields[name]; got != want {
			t.Errorf("createNewStickerSet: %s = %q, ждали %q", name, got, want)
		}
	}
	if !sameJSON(t, create.fields["stickers"], stickers) {
		t.Errorf("createNewStickerSet: stickers\nушло  %s\nждали %s", create.fields["stickers"], stickers)
	}
	if len(create.fields) != len(wantFields)+1 {
		t.Errorf("createNewStickerSet: поля %v, ждали только %v и stickers", slices.Sorted(maps.Keys(create.fields)),
			slices.Sorted(maps.Keys(wantFields)))
	}
	if len(create.files) != len(Names) {
		t.Errorf("createNewStickerSet: частей %d, ждали %d", len(create.files), len(Names))
	}
	for _, name := range Names {
		file, ok := create.files[name]
		if !ok || file.name != name+".png" || !bytes.Equal(file.data, picture(t, name)) {
			t.Errorf("createNewStickerSet: часть %s — %q, %d байт; ждали %s.png из assets", name, file.name,
				len(file.data), name)
		}
	}

	want := map[string]string{}
	for _, name := range Names {
		want[name] = "id-" + name
	}
	if !maps.Equal(ids, want) {
		t.Fatalf("Ensure вернул %v, ждали %v", ids, want)
	}
	if got := tg.stored(); !maps.Equal(got, want) {
		t.Fatalf("в bot_state['emoji'] %v, ждали %v", got, want)
	}
	read, err := IDs(t.Context(), tg.st)
	if err != nil || !maps.Equal(read, want) {
		t.Fatalf("IDs = %v, %v; ждали %v", read, err, want)
	}
}

func TestEnsureReadsExistingSet(t *testing.T) {
	// Перезапуск службы при готовом наборе: набор не создаётся второй раз и не дополняется, номера — по порядку
	// эмодзи в наборе.
	set := []string{"5368324170671202001", "5368324170671202002", "5368324170671202003", "5368324170671202004",
		"5368324170671202005", "5368324170671202006", "5368324170671202007", "5368324170671202008"}
	tg := newTelegram(t, set)
	for round := 1; round <= 2; round++ {
		ids, err := Ensure(t.Context(), tg.api, tg.st, owner, bot)
		if err != nil {
			t.Fatalf("Ensure, круг %d: %v", round, err)
		}
		if got := methods(tg.take()); !slices.Equal(got, []string{"getStickerSet"}) {
			t.Fatalf("круг %d: вызовы %v, ждали только getStickerSet", round, got)
		}
		for i, name := range Names {
			if ids[name] != set[i] {
				t.Errorf("круг %d: %s = %q, ждали %q (эмодзи №%d набора)", round, name, ids[name], set[i], i+1)
			}
		}
		if got := tg.stored(); !maps.Equal(got, ids) {
			t.Fatalf("круг %d: в bot_state['emoji'] %v, ждали %v", round, got, ids)
		}
	}
}

func TestEnsureAddsMissing(t *testing.T) {
	// В наборе шесть эмодзи (создание или дополнение оборвалось): недостающие два — addStickerToSet по одному, по
	// порядку Names, затем номера всех восьми.
	set := []string{"s1", "s2", "s3", "s4", "s5", "s6"}
	tg := newTelegram(t, set)
	ids, err := Ensure(t.Context(), tg.api, tg.st, owner, bot)
	if err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	calls := tg.take()
	if got := methods(calls); !slices.Equal(got,
		[]string{"getStickerSet", "addStickerToSet", "addStickerToSet", "getStickerSet"}) {
		t.Fatalf("вызовы %v, ждали getStickerSet, два addStickerToSet, getStickerSet", got)
	}
	for i, want := range []struct{ name, sticker string }{
		{"music", `{"sticker":"attach://music","format":"static","emoji_list":["🎵"]}`},
		{"topic", `{"sticker":"attach://topic","format":"static","emoji_list":["#️⃣"]}`},
	} {
		add := calls[1+i]
		if add.fields["user_id"] != strconv.FormatInt(owner, 10) || add.fields["name"] != setName ||
			len(add.fields) != 3 {
			t.Errorf("addStickerToSet %s: поля %v, ждали user_id, name и sticker", want.name, add.fields)
		}
		if !sameJSON(t, add.fields["sticker"], want.sticker) {
			t.Errorf("addStickerToSet %s: sticker\nушло  %s\nждали %s", want.name, add.fields["sticker"], want.sticker)
		}
		file, ok := add.files[want.name]
		if !ok || len(add.files) != 1 || file.name != want.name+".png" ||
			!bytes.Equal(file.data, picture(t, want.name)) {
			t.Errorf("addStickerToSet %s: части %d, ждали одну %s.png из assets", want.name, len(add.files), want.name)
		}
	}
	want := map[string]string{"cord": "s1", "live": "s2", "new": "s3", "game": "s4", "cinema": "s5", "guest": "s6",
		"music": "id-music", "topic": "id-topic"}
	if !maps.Equal(ids, want) {
		t.Fatalf("Ensure вернул %v, ждали %v", ids, want)
	}
	if got := tg.stored(); !maps.Equal(got, want) {
		t.Fatalf("в bot_state['emoji'] %v, ждали %v", got, want)
	}
}

func TestEnsureDoesNotCreateOnOutage(t *testing.T) {
	// getStickerSet не ответил «нет набора» (400), а отказал иначе (429, 5xx): набор, может, и есть — создавать его
	// нельзя. Ensure возвращает отказ (повтор — позже), номеров в базе нет.
	for _, refusal := range []string{
		`{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 60",` +
			`"parameters":{"retry_after":60}}`,
		`{"ok":false,"error_code":500,"description":"Internal Server Error"}`,
	} {
		tg := newTelegram(t, nil)
		tg.refuse["getStickerSet"] = refusal
		if _, err := Ensure(t.Context(), tg.api, tg.st, owner, bot); err == nil {
			t.Fatalf("Ensure при отказе %s — без ошибки", refusal)
		}
		if got := methods(tg.take()); !slices.Equal(got, []string{"getStickerSet"}) {
			t.Fatalf("при отказе %s вызовы %v, ждали только getStickerSet", refusal, got)
		}
		if got := tg.stored(); got != nil {
			t.Fatalf("при отказе в bot_state['emoji'] %v, ждали пусто", got)
		}
	}
}

func TestEnsureRefusesShortSet(t *testing.T) {
	// Telegram принял создание, а в наборе меньше восьми эмодзи: номера не пишутся — неполный словарь дал бы не те
	// иконки. Следующий круг дополнит набор (TestEnsureAddsMissing).
	tg := newTelegram(t, nil)
	tg.keep = 3
	if _, err := Ensure(t.Context(), tg.api, tg.st, owner, bot); err == nil {
		t.Fatal("Ensure с тремя эмодзи в наборе после создания — без ошибки")
	}
	if got := methods(tg.take()); !slices.Equal(got,
		[]string{"getStickerSet", "createNewStickerSet", "getStickerSet"}) {
		t.Fatalf("вызовы %v, ждали getStickerSet, createNewStickerSet, getStickerSet", got)
	}
	if got := tg.stored(); got != nil {
		t.Fatalf("при неполном наборе в bot_state['emoji'] %v, ждали пусто", got)
	}
}

func TestIDsWithoutSet(t *testing.T) {
	// Набора ещё нет (или нет владельца): пустой словарь, не nil и не ошибка — кнопки просто без иконки.
	tg := newTelegram(t, nil)
	ids, err := IDs(t.Context(), tg.st)
	if err != nil || ids == nil || len(ids) != 0 {
		t.Fatalf("IDs без набора = %v, %v; ждали пустой словарь", ids, err)
	}
}
