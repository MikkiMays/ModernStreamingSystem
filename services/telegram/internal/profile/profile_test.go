package profile

import (
	"bytes"
	"encoding/json"
	"errors"
	"image/jpeg"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/http/httptest"
	"path"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

const (
	token   = "123:SECRET-token"
	miniApp = "https://cord.online/tg"
)

// rateLimited — отказ Telegram на смену имени после нескольких подряд: ждать час.
const rateLimited = `{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 3600",` +
	`"parameters":{"retry_after":3600}}`

// badRequest — постоянный отказ одного запроса: повтор тех же параметров ответит так же.
const badRequest = `{"ok":false,"error_code":400,"description":"Bad Request: unsupported setting"}`

// call — запрос, дошедший до фальшивого Bot API: метод, параметры (JSON-тело или поля multipart) и файлы multipart.
type call struct {
	method string
	params map[string]any
	fields map[string]string
	files  map[string][]byte
}

// String — метод и язык: так вызовы сравниваются по порядку.
func (c call) String() string {
	if language, _ := c.params["language_code"].(string); language != "" {
		return c.method + ":" + language
	}
	return c.method
}

// harness — фальшивый Bot API и тестовая база. Методы из refuse отвечают этим отказом (код HTTP — его error_code);
// прочие — `true`.
type harness struct {
	t   *testing.T
	st  *store.Store
	api *botapi.Client

	mu     sync.Mutex
	calls  []call
	refuse map[string]string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{t: t, refuse: map[string]string{}}
	st, err := store.Open(t.Context(), storetest.Database(t))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	h.st = st
	server := httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(server.Close)
	h.api = botapi.New(server.URL, token, server.Client())
	return h
}

func (h *harness) serve(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/bot"+token {
		http.NotFound(w, r)
		return
	}
	got := call{method: path.Base(r.URL.Path), params: map[string]any{}}
	kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if kind == "multipart/form-data" {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			h.t.Errorf("%s: multipart не разобран: %v", got.method, err)
		}
		got.fields, got.files = map[string]string{}, map[string][]byte{}
		for name, values := range r.MultipartForm.Value {
			got.fields[name] = values[0]
			got.params[name] = values[0]
		}
		for name, headers := range r.MultipartForm.File {
			file, err := headers[0].Open()
			if err != nil {
				h.t.Errorf("%s: файл %s не открыт: %v", got.method, name, err)
				continue
			}
			got.files[name], _ = io.ReadAll(file)
			file.Close()
		}
	} else if err := json.NewDecoder(r.Body).Decode(&got.params); err != nil {
		h.t.Errorf("%s: тело не разобрано: %v", got.method, err)
	}
	h.mu.Lock()
	h.calls = append(h.calls, got)
	refusal := h.refuse[got.method]
	h.mu.Unlock()
	if refusal != "" {
		// Код HTTP — как error_code отказа: так отвечает Telegram.
		var code struct {
			ErrorCode int `json:"error_code"`
		}
		if err := json.Unmarshal([]byte(refusal), &code); err != nil || code.ErrorCode == 0 {
			h.t.Errorf("%s: в отказе нет error_code: %s", got.method, refusal)
		}
		w.WriteHeader(code.ErrorCode)
		_, _ = io.WriteString(w, refusal)
		return
	}
	_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
}

// take — вызовы с прошлого take.
func (h *harness) take() []call {
	h.mu.Lock()
	defer h.mu.Unlock()
	calls := h.calls
	h.calls = nil
	return calls
}

func names(calls []call) []string {
	out := make([]string, len(calls))
	for i, c := range calls {
		out[i] = c.String()
	}
	return out
}

// stamps — отметки оформления в базе; nil — их нет.
func (h *harness) stamps() map[string]string {
	h.t.Helper()
	var stamps map[string]string
	if _, err := h.st.State(h.t.Context(), "profile", &stamps); err != nil {
		h.t.Fatalf("State: %v", err)
	}
	return stamps
}

// round — все запросы оформления по порядку: метод и язык.
var round = []string{
	"setMyName",
	"setMyDescription:ru", "setMyDescription",
	"setMyShortDescription:ru", "setMyShortDescription",
	"setMyCommands", "setMyCommands:ru",
	"setChatMenuButton",
	"setMyDefaultAdministratorRights",
	"setMySettings",
	"setMyProfilePhoto",
}

func TestAppliesOnceThenSkips(t *testing.T) {
	h := newHarness(t)
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("первый Apply: %v", err)
	}
	if got := names(h.take()); !slices.Equal(got, round) {
		t.Fatalf("первый круг: %v\nждали 11 вызовов: %v", got, round)
	}
	if stamps := h.stamps(); len(stamps) != len(round) {
		t.Fatalf("после круга %d отметок, ждали %d: %v", len(stamps), len(round), stamps)
	}
	// Перезапуск службы: оформление то же — в Telegram ничего не уходит.
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("второй Apply: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("второй круг при том же оформлении: %v, ждали 0 вызовов", names(got))
	}
}

func TestRequestsAreExact(t *testing.T) {
	h := newHarness(t)
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	want := []string{
		`{"name":"Cord"}`,
		`{"description":"Cord — видеовстречи, игры и кино прямо в Telegram. Добавьте бота в беседу — у неё появится ` +
			`своя встреча, а в группе с темами своя встреча будет у каждой темы. Кнопка «Открыть Cord» открывает её ` +
			`на весь экран, без регистрации.","language_code":"ru"}`,
		`{"description":"Cord — video meetings, games and movies right in Telegram. Add the bot to a group and it ` +
			`gets its own meeting; in a group with topics, every topic gets one. The “Open Cord” button opens it ` +
			`full screen, no sign-up."}`,
		`{"short_description":"Видеовстречи, игры и кино прямо в беседах Telegram.","language_code":"ru"}`,
		`{"short_description":"Video meetings, games and movies right in Telegram chats."}`,
		`{"commands":[{"command":"cord","description":"Open Cord for this chat","is_ephemeral":true}]}`,
		`{"commands":[{"command":"cord","description":"Открыть Cord этой беседы","is_ephemeral":true}],` +
			`"language_code":"ru"}`,
		`{"menu_button":{"type":"web_app","text":"Cord","web_app":{"url":"https://cord.online/tg"}}}`,
		`{"for_channels":false,"rights":{"is_anonymous":false,"can_manage_chat":true,"can_delete_messages":false,` +
			`"can_manage_video_chats":false,"can_restrict_members":false,"can_promote_members":false,` +
			`"can_change_info":false,"can_invite_users":false,"can_post_stories":false,"can_edit_stories":false,` +
			`"can_delete_stories":false,"can_pin_messages":true,"can_manage_topics":true,"can_manage_tags":false,` +
			`"can_send_welcome_messages":false}}`,
		`{"can_join_groups":true,"can_read_all_group_messages":false,"supports_inline_queries":false,` +
			`"supports_guest_queries":false}`,
	}
	calls := h.take()
	if len(calls) != len(round) {
		t.Fatalf("вызовов %d, ждали %d: %v", len(calls), len(round), names(calls))
	}
	for i, body := range want {
		var expected map[string]any
		if err := json.Unmarshal([]byte(body), &expected); err != nil {
			t.Fatalf("ожидаемое тело %d не разобрано: %v", i, err)
		}
		if !reflect.DeepEqual(calls[i].params, expected) {
			sent, _ := json.Marshal(calls[i].params)
			t.Errorf("%s:\nушло  %s\nждали %s", calls[i], sent, body)
		}
	}
	// Фото — multipart: поле photo — InputProfilePhotoStatic со ссылкой на часть avatar, в ней — avatar.jpg.
	photo := calls[len(calls)-1]
	if photo.method != "setMyProfilePhoto" || photo.files == nil {
		t.Fatalf("последний вызов %s без multipart, ждали setMyProfilePhoto с файлом", photo)
	}
	if got := photo.fields["photo"]; got != `{"type":"static","photo":"attach://avatar"}` {
		t.Errorf("поле photo = %s, ждали {\"type\":\"static\",\"photo\":\"attach://avatar\"}", got)
	}
	if len(photo.fields) != 1 || len(photo.files) != 1 || !bytes.Equal(photo.files["avatar"], avatar) {
		t.Errorf("setMyProfilePhoto: поля %v, части %d; ждали одно поле photo и часть avatar = avatar.jpg",
			photo.fields, len(photo.files))
	}
}

func TestChangedTextReappliesOnlyIt(t *testing.T) {
	h := newHarness(t)
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("первый Apply: %v", err)
	}
	h.take()

	changed := Desired(miniApp)
	edited := 0
	for i, r := range changed {
		if params, _ := r.Params.(map[string]any); r.Method == "setMyDescription" && params["language_code"] == "ru" {
			changed[i].Params = map[string]any{"description": "Cord — видеовстречи в Telegram.", "language_code": "ru"}
			edited++
		}
	}
	if edited != 1 {
		t.Fatalf("русское описание найдено %d раз, ждали 1", edited)
	}
	if err := Apply(t.Context(), h.api, h.st, changed); err != nil {
		t.Fatalf("Apply после правки: %v", err)
	}
	calls := h.take()
	if got := names(calls); !slices.Equal(got, []string{"setMyDescription:ru"}) {
		t.Fatalf("после правки русского описания ушло %v, ждали только setMyDescription:ru (фото — не заново)", got)
	}
	if calls[0].params["description"] != "Cord — видеовстречи в Telegram." {
		t.Fatalf("ушло описание %q, ждали новое", calls[0].params["description"])
	}
	// Новый текст отмечен: следующий круг пуст.
	if err := Apply(t.Context(), h.api, h.st, changed); err != nil {
		t.Fatalf("Apply после отметки: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("после отметки нового текста ушло %v, ждали 0", names(got))
	}
}

func TestRateLimitedStopsTheRound(t *testing.T) {
	h := newHarness(t)
	h.refuse["setMyName"] = rateLimited
	err := Apply(t.Context(), h.api, h.st, Desired(miniApp))
	var refusal *botapi.Error
	if !errors.As(err, &refusal) || refusal.Code != http.StatusTooManyRequests || refusal.RetryAfter != time.Hour {
		t.Fatalf("Apply при 429 на setMyName = %v, ждали отказ botapi.Error 429 с retry_after 1 ч", err)
	}
	if got := names(h.take()); !slices.Equal(got, []string{"setMyName"}) {
		t.Fatalf("после отказа на setMyName ушло %v, ждали только setMyName: круг обрывается", got)
	}
	if _, stamped := h.stamps()["setMyName"]; stamped {
		t.Fatal("отказанный setMyName отмечен — следующий круг его не повторит")
	}
}

func TestPermanentRefusalSkipsOnlyThatRequest(t *testing.T) {
	// Telegram стабильно отвечает 400 на setMySettings: пропускается только он — фото и всё после него уходят и
	// отмечаются, иначе каждый час круг обрывался бы на том же месте и до фото не доходил никогда. Apply возвращает
	// ошибку (повтор через час), в журнале — метод, ключ и отказ, без параметров запроса.
	var journal bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&journal, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	h := newHarness(t)
	h.refuse["setMySettings"] = badRequest
	err := Apply(t.Context(), h.api, h.st, Desired(miniApp))
	if err == nil || !strings.Contains(err.Error(), "часть оформления не принята") ||
		!strings.Contains(err.Error(), "setMySettings") {
		t.Fatalf("Apply при 400 на setMySettings = %v, ждали ошибку «часть оформления не принята: setMySettings»", err)
	}
	if got := names(h.take()); !slices.Equal(got, round) {
		t.Fatalf("круг с 400 на setMySettings: %v\nждали все 11: %v", got, round)
	}
	stamps := h.stamps()
	if _, stamped := stamps["setMySettings"]; stamped {
		t.Fatal("отказанный setMySettings отмечен — следующий круг его не повторит")
	}
	if _, stamped := stamps["setMyProfilePhoto"]; !stamped || len(stamps) != len(round)-1 {
		t.Fatalf("после 400 на setMySettings отметки %v, ждали все, кроме setMySettings", stamps)
	}
	logged := journal.String()
	for _, want := range []string{`"method":"setMySettings"`, `"key":"setMySettings"`, `"code":400`,
		"Bad Request: unsupported setting"} {
		if !strings.Contains(logged, want) {
			t.Errorf("в журнале нет %s:\n%s", want, logged)
		}
	}
	if strings.Contains(logged, "can_join_groups") || strings.Contains(logged, "supports_guest_queries") {
		t.Errorf("в журнал попали параметры запроса:\n%s", logged)
	}

	delete(h.refuse, "setMySettings")
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("Apply после снятия отказа: %v", err)
	}
	if got := names(h.take()); !slices.Equal(got, []string{"setMySettings"}) {
		t.Fatalf("второй круг: %v, ждали только setMySettings", got)
	}
}

func TestFailureKeepsEarlierStamps(t *testing.T) {
	// Отказ посреди круга: прошедшие запросы отмечены, следующий круг начинает с отказанного.
	h := newHarness(t)
	h.refuse["setMySettings"] = rateLimited
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err == nil {
		t.Fatal("Apply при отказе на setMySettings — без ошибки")
	}
	if got := names(h.take()); !slices.Equal(got, round[:10]) {
		t.Fatalf("круг с отказом на setMySettings: %v, ждали %v", got, round[:10])
	}
	if stamps := h.stamps(); len(stamps) != 9 {
		t.Fatalf("после отказа на 10-м запросе %d отметок, ждали 9: %v", len(stamps), stamps)
	}
	delete(h.refuse, "setMySettings")
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("Apply после отказа: %v", err)
	}
	if got := names(h.take()); !slices.Equal(got, []string{"setMySettings", "setMyProfilePhoto"}) {
		t.Fatalf("круг после отказа: %v, ждали setMySettings и setMyProfilePhoto", got)
	}
}

func TestRemovedRequestIsForgotten(t *testing.T) {
	// Запрос убрали из оформления, потом вернули: он уходит снова — старая отметка не держит его пропущенным,
	// хотя за это время в Telegram могло смениться что угодно.
	h := newHarness(t)
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("первый Apply: %v", err)
	}
	h.take()
	without := slices.DeleteFunc(Desired(miniApp), func(r Request) bool {
		params, _ := r.Params.(map[string]any)
		return r.Method == "setMyCommands" && params["language_code"] == "ru"
	})
	if err := Apply(t.Context(), h.api, h.st, without); err != nil {
		t.Fatalf("Apply без запроса: %v", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("без одного запроса ушло %v, ждали 0", names(got))
	}
	if _, kept := h.stamps()["setMyCommands:ru"]; kept {
		t.Fatal("отметка убранного запроса осталась")
	}
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("Apply с возвращённым запросом: %v", err)
	}
	if got := names(h.take()); !slices.Equal(got, []string{"setMyCommands:ru"}) {
		t.Fatalf("вернули запрос — ушло %v, ждали setMyCommands:ru", got)
	}
}

func TestCommandsAreEphemeral(t *testing.T) {
	// Команда одна — `/cord`, эфемерная: её видит только отправивший и бот, беседа не засоряется. Прежнего стирания
	// команд (deleteMyCommands шага 1) больше нет.
	want := map[string]string{
		"setMyCommands": `{"commands":[{"command":"cord","description":"Open Cord for this chat",` +
			`"is_ephemeral":true}]}`,
		"setMyCommands:ru": `{"commands":[{"command":"cord","description":"Открыть Cord этой беседы",` +
			`"is_ephemeral":true}],"language_code":"ru"}`,
	}
	got := map[string]string{}
	for _, r := range Desired(miniApp) {
		if r.Method == "deleteMyCommands" {
			t.Errorf("в оформлении остался deleteMyCommands %v", r.Params)
		}
		if r.Method != "setMyCommands" {
			continue
		}
		key, _, err := r.mark()
		if err != nil {
			t.Fatalf("setMyCommands: %v", err)
		}
		params, err := canonical(r.Params)
		if err != nil {
			t.Fatalf("setMyCommands: %v", err)
		}
		got[key] = string(params)
	}
	if len(got) != len(want) {
		t.Fatalf("setMyCommands в оформлении: %v, ждали два — без языка и ru", got)
	}
	for key, body := range want {
		expected, err := canonical(json.RawMessage(body))
		if err != nil {
			t.Fatal(err)
		}
		if got[key] != string(expected) {
			t.Errorf("%s:\nуйдёт %s\nждали %s", key, got[key], expected)
		}
	}
}

func TestStepOneCommandsGiveWayToCord(t *testing.T) {
	// Служба шага 1 отметила два deleteMyCommands. Новое оформление шлёт только setMyCommands (без языка и ru), а
	// отметки deleteMyCommands забывает: прочее оформление не уходит заново.
	h := newHarness(t)
	stepOne := Desired(miniApp)
	for i, r := range stepOne {
		if r.Method != "setMyCommands" {
			continue
		}
		params := map[string]any{}
		if language := r.Params.(map[string]any)["language_code"]; language != nil {
			params["language_code"] = language
		}
		stepOne[i] = Request{Method: "deleteMyCommands", Params: params}
	}
	if err := Apply(t.Context(), h.api, h.st, stepOne); err != nil {
		t.Fatalf("Apply шага 1: %v", err)
	}
	if got := names(h.take()); !slices.Contains(got, "deleteMyCommands") ||
		!slices.Contains(got, "deleteMyCommands:ru") {
		t.Fatalf("круг шага 1: %v, ждали и оба deleteMyCommands", got)
	}
	if err := Apply(t.Context(), h.api, h.st, Desired(miniApp)); err != nil {
		t.Fatalf("Apply шага 2: %v", err)
	}
	if got := names(h.take()); !slices.Equal(got, []string{"setMyCommands", "setMyCommands:ru"}) {
		t.Fatalf("после шага 1 ушло %v, ждали только setMyCommands и setMyCommands:ru", got)
	}
	stamps := h.stamps()
	for _, gone := range []string{"deleteMyCommands", "deleteMyCommands:ru"} {
		if _, kept := stamps[gone]; kept {
			t.Errorf("отметка %s шага 1 осталась", gone)
		}
	}
	if len(stamps) != len(round) {
		t.Fatalf("отметок %d, ждали %d: %v", len(stamps), len(round), stamps)
	}
}

func TestDuplicateRequestIsRefused(t *testing.T) {
	// Два запроса с одним ключом (метод и язык) делили бы одну отметку — ошибка в самой службе, до Telegram она не
	// доходит.
	h := newHarness(t)
	twice := append(Desired(miniApp), Request{Method: "setMyName", Params: map[string]any{"name": "Cord 2"}})
	if err := Apply(t.Context(), h.api, h.st, twice); err == nil || !strings.Contains(err.Error(), "setMyName") {
		t.Fatalf("Apply с двумя setMyName = %v, ждали ошибку с ключом setMyName", err)
	}
	if got := h.take(); len(got) != 0 {
		t.Fatalf("при двух setMyName ушло %v, ждали 0", names(got))
	}
}

func TestAvatarIsJPEG640(t *testing.T) {
	if !bytes.HasPrefix(avatar, []byte{0xFF, 0xD8, 0xFF}) {
		t.Fatalf("avatar.jpg начинается с % X, ждали FF D8 FF: Telegram принимает фото профиля только JPG", avatar[:3])
	}
	config, err := jpeg.DecodeConfig(bytes.NewReader(avatar))
	if err != nil {
		t.Fatalf("avatar.jpg не JPEG: %v", err)
	}
	if config.Width != 640 || config.Height != 640 {
		t.Fatalf("avatar.jpg %d×%d, ждали 640×640", config.Width, config.Height)
	}
}

func TestDescriptionsFitLimits(t *testing.T) {
	// Пределы Bot API: имя — до 64 символов, описание — до 512, короткое — до 120.
	limits := map[string]struct {
		field string
		max   int
	}{
		"setMyName":             {"name", 64},
		"setMyDescription":      {"description", 512},
		"setMyShortDescription": {"short_description", 120},
	}
	seen := map[string]int{}
	for _, r := range Desired(miniApp) {
		limit, ok := limits[r.Method]
		if !ok {
			continue
		}
		raw, err := json.Marshal(r.Params)
		if err != nil {
			t.Fatal(err)
		}
		var params map[string]any
		if err := json.Unmarshal(raw, &params); err != nil {
			t.Fatal(err)
		}
		text, _ := params[limit.field].(string)
		if n := utf8.RuneCountInString(text); n == 0 || n > limit.max {
			t.Errorf("%s %v: %s — %d символов, ждали от 1 до %d", r.Method, params["language_code"], limit.field, n,
				limit.max)
		}
		seen[r.Method]++
	}
	if seen["setMyDescription"] != 2 || seen["setMyShortDescription"] != 2 {
		t.Fatalf("описаний %d и коротких %d, ждали по два (ru и без языка)", seen["setMyDescription"],
			seen["setMyShortDescription"])
	}
}
