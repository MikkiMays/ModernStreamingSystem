package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Профиль (`GET`, `PATCH`, `DELETE app/me`, шаг 5). Люди тестов — те же: Анна (adminID), Борис (memberID), Вася
// (strangerID). Там, где важен учёт картинок, мир идёт с настоящей службой картинок над подменным Bot API
// (world.withPictures, Ruling 6), а не с подменной.

// tinyWebP — WebP 1×1 без потерь, собранный libwebp (тот же файл — `pictures/testdata/one-pixel.webp`).
var tinyWebP = []byte{
	'R', 'I', 'F', 'F', 0x1c, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8', 'L', 0x0f, 0x00, 0x00, 0x00,
	0x2f, 0x00, 0x00, 0x00, 0x00, 0x07, 0x10, 0xf5, 0x8f, 0xfe, 0x07, 0x22, 0xa2, 0xff, 0x01, 0x00,
}

// webpSized — WebP без потерь w×h: заголовок настоящий, вместо сжатых данных — tail (служба читает только заголовок).
func webpSized(w, h int, tail ...byte) []byte {
	frame := append(binary.LittleEndian.AppendUint32([]byte{0x2F}, uint32(w-1)|uint32(h-1)<<14), tail...)
	if len(frame)%2 == 1 {
		frame = append(frame, 0)
	}
	body := append(binary.LittleEndian.AppendUint32([]byte("WEBPVP8L"), uint32(len(frame))), frame...)
	return append(binary.LittleEndian.AppendUint32([]byte("RIFF"), uint32(len(body))), body...)
}

// jpegPicture, pngPicture, gifPicture — картинки side×side; у разных shade — разные байты.
func jpegPicture(t testing.TB, side int, shade uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, side, side))
	for y := range side {
		for x := range side {
			img.Set(x, y, color.RGBA{R: uint8(x*7+y*13) + shade, G: uint8(x+y) ^ shade, B: uint8(x ^ y), A: 255})
		}
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func pngPicture(t testing.TB, side int, shade uint8) []byte {
	t.Helper()
	img := image.NewGray(image.Rect(0, 0, side, side))
	img.SetGray(0, 0, color.Gray{Y: shade})
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func gifPicture(t testing.TB) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := gif.Encode(&out, image.NewPaletted(image.Rect(0, 0, 8, 8), color.Palette{color.Black}), nil); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// dataURI — картинка как data URI: так её шлёт Mini App.
func dataURI(contentType string, data []byte) string {
	return "data:" + contentType + ";base64," + base64.StdEncoding.EncodeToString(data)
}

// avatarBody — тело правки со своей картинкой.
func avatarBody(contentType string, data []byte) string {
	return mustJSON(map[string]any{"avatar": dataURI(contentType, data)})
}

// ownStamp — отпечаток своей картинки по описанию: `own:` и первые 16 знаков hex SHA-256 её байтов.
func ownStamp(data []byte) string {
	sum := sha256.Sum256(data)
	return "own:" + hex.EncodeToString(sum[:])[:16]
}

// call — запрос method к ручке route через шлюз с заголовком auth и телом body.
func (w *world) call(method, route, auth, body string) answer {
	w.t.Helper()
	return w.callFrom(method, route, auth, strings.NewReader(body))
}

// callFrom — как call, но тело — из body (тест видит, когда оно читалось).
func (w *world) callFrom(method, route, auth string, body io.Reader) answer {
	w.t.Helper()
	r := httptest.NewRequest(method, Prefix+route, body)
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

// meReply — тело ответа профиля, как его читает веб (`TelegramMe`): лишнее поле — ошибка разбора.
type meReply struct {
	Name      string  `json:"name"`
	Username  *string `json:"username"`
	Avatar    *string `json:"avatar"`
	AvatarOwn bool    `json:"avatarOwn"`
	CordNo    string  `json:"cordNo"`
	Invisible bool    `json:"invisible"`
}

// same — тот же профиль: поля, что бывают null, сравниваются значением.
func (m meReply) same(other meReply) bool {
	return m.Name == other.Name && text(m.Username) == text(other.Username) && text(m.Avatar) == text(other.Avatar) &&
		m.AvatarOwn == other.AvatarOwn && m.CordNo == other.CordNo && m.Invisible == other.Invisible
}

// Виды номера Cord и адреса картинки в ответе профиля.
var (
	cordNoShape    = regexp.MustCompile(`^#CORD-\d{5,6}$`)
	mediaPathShape = regexp.MustCompile(`^/api/v1/telegram/media/[A-Za-z0-9_-]{22}$`)
)

// profiled — ответ a — профиль: 200, без кэша, ровно шесть полей, что читает веб.
func (w *world) profiled(a answer) meReply {
	w.t.Helper()
	if a.status != http.StatusOK {
		w.t.Fatalf("профиль: %d %s", a.status, a.raw)
	}
	if got := a.header.Get("Cache-Control"); got != "no-store" {
		w.t.Fatalf("профиль: Cache-Control %q, ждали no-store", got)
	}
	if got := a.header.Get("Content-Type"); got != "application/json" {
		w.t.Fatalf("профиль: Content-Type %q", got)
	}
	var reply meReply
	decoder := json.NewDecoder(strings.NewReader(a.raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&reply); err != nil {
		w.t.Fatalf("профиль: тело %s: %v", a.raw, err)
	}
	fields := slices.Sorted(maps.Keys(a.body))
	if want := []string{"avatar", "avatarOwn", "cordNo", "invisible", "name", "username"}; !slices.Equal(fields, want) {
		w.t.Fatalf("профиль: поля %v, ждали %v", fields, want)
	}
	if !cordNoShape.MatchString(reply.CordNo) {
		w.t.Fatalf("профиль: номер Cord %q", reply.CordNo)
	}
	if reply.Avatar != nil && !mediaPathShape.MatchString(*reply.Avatar) {
		w.t.Fatalf("профиль: адрес картинки %q", *reply.Avatar)
	}
	return reply
}

// me — профиль по сессии auth (`GET app/me`).
func (w *world) me(auth string) meReply {
	w.t.Helper()
	return w.profiled(w.call(http.MethodGet, "app/me", auth, ""))
}

// edit — правка профиля по сессии auth (`PATCH app/me`): ответ должен быть профилем.
func (w *world) edit(auth, body string) meReply {
	w.t.Helper()
	return w.profiled(w.call(http.MethodPatch, "app/me", auth, body))
}

// hubSession — человек user открыл Cord из лички: он проверяющий (хаб открыт), в учёте с личностью; его сессия хаба.
func (w *world) hubSession(user map[string]any) string {
	w.t.Helper()
	w.tester(user["id"].(int64))
	token, a := w.open(user, "")
	if a.body["hub"] != true {
		w.t.Fatalf("сессия хаба: %s", a.raw)
	}
	return token
}

// rows — число из запроса прямо в базе (имена — с `telegram.`).
func (w *world) rows(sql string, args ...any) int {
	w.t.Helper()
	conn, err := pgx.Connect(w.t.Context(), w.address)
	if err != nil {
		w.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	var n int
	if err := conn.QueryRow(w.t.Context(), sql, args...).Scan(&n); err != nil {
		w.t.Fatalf("%s: %v", sql, err)
	}
	return n
}

// pictureRows — сколько картинок человека в учёте: всех и действующих.
func (w *world) pictureRows(user int64) (all, live int) {
	w.t.Helper()
	ref := strconv.FormatInt(user, 10)
	return w.rows("SELECT count(*) FROM telegram.media WHERE kind = 'person' AND ref = $1", ref),
		w.rows("SELECT count(*) FROM telegram.media WHERE kind = 'person' AND ref = $1 AND replaced_at IS NULL", ref)
}

// currentPicture — действующая картинка человека в учёте.
func (w *world) currentPicture(user int64) store.MediaMark {
	w.t.Helper()
	ref := strconv.FormatInt(user, 10)
	marks, err := w.st.CurrentMedia(w.t.Context(), store.MediaPerson, []string{ref})
	if err != nil {
		w.t.Fatal(err)
	}
	return marks[ref]
}

// pathOf — адрес картинки с ключом key; пустой ключ — «null».
func pathOf(key string) string {
	if key == "" {
		return "null"
	}
	return "/api/v1/telegram/media/" + key
}

// keyOf — ключ картинки из её адреса в ответе.
func keyOf(path *string) string {
	if path == nil {
		return ""
	}
	return strings.TrimPrefix(*path, "/api/v1/telegram/media/")
}

// photoCalls — что служба спросила у Telegram о фото с прошлого вызова: методы по порядку.
func (w *world) photoCalls() []string {
	w.t.Helper()
	methods := []string{}
	for _, call := range w.tg.take("getUserProfilePhotos", "getFile", "file") {
		method, _, _ := strings.Cut(call, " ")
		methods = append(methods, method)
	}
	return methods
}

// revocations — сколько строк отзыва в учёте: всех и под ключом человека.
func (w *world) revocations(user int64) (all, own int) {
	w.t.Helper()
	return w.rows("SELECT count(*) FROM telegram.revocations"),
		w.rows("SELECT count(*) FROM telegram.revocations WHERE user_key = $1", revocationKeyOf(user))
}

// known — есть ли человек в учёте.
func (w *world) known(user int64) bool {
	w.t.Helper()
	_, found, err := w.st.Person(w.t.Context(), user)
	if err != nil {
		w.t.Fatal(err)
	}
	return found
}

// unrevoked — доказательство, которое никто не отзывал: с ним тесты заводят людей и посещения прямо в учёте.
func unrevoked() store.Issue {
	return store.Issue{UserKey: bytes.Repeat([]byte{0x01}, 32), At: time.Now()}
}

func TestMeShape(t *testing.T) {
	// Профиль — ровно шесть полей: имя во встречах, @username или null, адрес картинки или null, своя ли она, номер
	// Cord (`#CORD-` и пять-шесть цифр, один и тот же при каждом спросе) и «Невидимка». Ни номера человека, ни
	// личности, ни её хэша. Только учёт: Telegram ручка не зовёт.
	w := newWorld(t)
	w.withPictures()
	anna := w.hubSession(annaUser)
	w.photoCalls()
	w.tg.take()

	a := w.call(http.MethodGet, "app/me", anna, "")
	me := w.profiled(a)
	if me.Name != "Анна Смирнова" || text(me.Username) != "anna" || me.Avatar != nil || me.AvatarOwn || me.Invisible {
		t.Fatalf("профиль Анны: %s", a.raw)
	}
	if again := w.me(anna); !again.same(me) {
		t.Fatalf("второй спрос: %+v, ждали прежний %+v", again, me)
	}
	if got := w.rows("SELECT cord_no FROM telegram.people WHERE user_id = $1", adminID); "#CORD-"+strconv.Itoa(got) !=
		me.CordNo {
		t.Fatalf("номер Cord в учёте %d, в ответе %s", got, me.CordNo)
	}
	if calls := w.tg.take(); len(calls) != 0 {
		t.Fatalf("профиль спросил Telegram: %v", calls)
	}
	_, identity, _, _ := w.st.Identity(t.Context(), adminID)
	for name, leak := range map[string]string{
		"номер человека": strconv.FormatInt(adminID, 10),
		"личность":       base64.RawURLEncoding.EncodeToString(identity),
		"личность hex":   hex.EncodeToString(identity),
		"хэш личности":   store.IdentityHash(identity),
	} {
		if strings.Contains(a.raw, leak) {
			t.Errorf("в ответе профиля %s: %s", name, a.raw)
		}
	}

	// Человек без @username и с фото в Telegram: username — null, картинка — копия фото, не своя. Сессия у места
	// годится так же, как сессия хаба: профиль у человека один.
	photo := jpegPicture(t, 8, 1)
	w.tg.photo(memberID, "AQADboris", photo)
	boris, _ := w.open(borisUser, w.place.ID)
	w.photoCalls()
	b := w.me(boris)
	copied := w.currentPicture(memberID)
	if b.Name != "Борис" || b.Username != nil || text(b.Avatar) != pathOf(copied.Key) || copied.Key == "" || b.AvatarOwn {
		t.Fatalf("профиль Бориса: %+v, картинка в учёте %+v", b, copied)
	}
	if b.CordNo == me.CordNo {
		t.Fatalf("номер Cord у двоих один: %s", b.CordNo)
	}
	if calls := w.photoCalls(); len(calls) != 0 {
		t.Fatalf("профиль спросил Telegram о фото: %v", calls)
	}

	// Человека без личности в учёте нет (хаб ему не открыт, сессия — без записи) — TG_SESSION: Mini App переспросит
	// сессию по initData.
	_, closed := w.open(vasyaUser, "")
	a = w.call(http.MethodGet, "app/me", "Session "+closed.body["session"].(string), "")
	if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" || a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("без личности: %d %s", a.status, a.raw)
	}
	// Удачный спрос профиля на уровне Info журнал не пишет.
	before := w.log.String()
	w.me(anna)
	if after := w.log.String(); after != before {
		t.Fatalf("спрос профиля записан в журнал: %s", strings.TrimPrefix(after, before))
	}
	w.wantNoPeopleInLog([]int64{adminID, memberID, strangerID}, anna, boris)
}

func TestMeInvisibleToggle(t *testing.T) {
	// «Невидимка»: правка — в ответе и в учёте; поля нет или оно null — не трогается; не булево — отказ без записи.
	w := newWorld(t)
	anna := w.hubSession(annaUser)
	invisible := func() bool {
		t.Helper()
		return w.rows("SELECT count(*) FROM telegram.people WHERE user_id = $1 AND invisible", adminID) == 1
	}
	if me := w.edit(anna, `{"invisible":true}`); !me.Invisible || !invisible() {
		t.Fatalf("включили: ответ %+v, в учёте %v", me, invisible())
	}
	if me := w.me(anna); !me.Invisible {
		t.Fatalf("после правки профиль: %+v", me)
	}
	for _, body := range []string{`{}`, ``, `{"invisible":null}`, `{"другое":1}`} {
		if me := w.edit(anna, body); !me.Invisible || !invisible() {
			t.Fatalf("тело %q сняло «Невидимку»: %+v", body, me)
		}
	}
	for _, body := range []string{`{"invisible":"да"}`, `{"invisible":1}`, `{"invisible":true`, `[true]`} {
		a := w.call(http.MethodPatch, "app/me", anna, body)
		if a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" || !invisible() {
			t.Fatalf("тело %q: %d %s, ждали 400 INVALID_REQUEST", body, a.status, a.raw)
		}
	}
	if me := w.edit(anna, `{"invisible":false}`); me.Invisible || invisible() {
		t.Fatalf("выключили: ответ %+v, в учёте %v", me, invisible())
	}
	// Чужая «Невидимка» не тронута.
	boris := w.hubSession(borisUser)
	w.edit(anna, `{"invisible":true}`)
	if me := w.me(boris); me.Invisible {
		t.Fatalf("«Невидимка» Анны досталась Борису: %+v", me)
	}
}

func TestMeAvatarSet(t *testing.T) {
	// Свой аватар — data URI с WebP, JPEG или PNG: картинка ложится в хранилище картинок человеку с отпечатком `own:`
	// и номером содержимого и своим типом; в ответе — её адрес и `avatarOwn: true`; по адресу — её байты. Фото
	// Telegram её больше не заменяет: служба о нём и не спрашивает.
	w := newWorld(t)
	w.withPictures()
	w.tg.photo(adminID, "AQADanna", jpegPicture(t, 8, 1))
	anna := w.hubSession(annaUser)
	telegram := w.currentPicture(adminID)
	if telegram.Stamp != "AQADanna" {
		t.Fatalf("фото Telegram в учёте: %+v", telegram)
	}
	w.photoCalls()

	me := w.edit(anna, avatarBody("image/webp", tinyWebP))
	own := w.currentPicture(adminID)
	if !me.AvatarOwn || text(me.Avatar) != pathOf(own.Key) || own.Key == telegram.Key {
		t.Fatalf("после своей картинки: %+v, в учёте %+v", me, own)
	}
	if own.Stamp != ownStamp(tinyWebP) || !strings.HasPrefix(own.Stamp, store.MediaOwn) {
		t.Fatalf("отпечаток %q, ждали %q", own.Stamp, ownStamp(tinyWebP))
	}
	if got := w.rows(`SELECT count(*) FROM telegram.media WHERE key = $1 AND kind = 'person' AND ref = $2
		AND content_type = 'image/webp' AND bytes = $3 AND replaced_at IS NULL`, own.Key,
		strconv.FormatInt(adminID, 10), tinyWebP); got != 1 {
		t.Fatal("строка своей картинки в учёте не та: вид, владелец, тип или байты")
	}
	rec := fetch(w.api, http.MethodGet, own.Key, personIP)
	wantPicture(t, "своя картинка", rec, "image/webp", len(tinyWebP))
	if !bytes.Equal(rec.Body.Bytes(), tinyWebP) {
		t.Fatal("по адресу своей картинки — не её байты")
	}
	if again := w.me(anna); !again.same(me) {
		t.Fatalf("профиль после правки: %+v, ждали %+v", again, me)
	}
	// Прежняя копия фото Telegram заменена, но отдаётся по своему адресу: идущая встреча держит его в снимке.
	if all, live := w.pictureRows(adminID); all != 2 || live != 1 {
		t.Fatalf("картинок %d, действующих %d; ждали 2 и 1", all, live)
	}
	if rec := fetch(w.api, http.MethodGet, telegram.Key, personIP); rec.Code != http.StatusOK {
		t.Fatalf("прежняя копия фото Telegram: %d", rec.Code)
	}

	// JPEG и PNG — так же, каждый со своим типом и новым адресом.
	for contentType, data := range map[string][]byte{"image/jpeg": jpegPicture(t, 16, 2),
		"image/png": pngPicture(t, 4, 3)} {
		w.later(time.Minute)
		me := w.edit(anna, avatarBody(contentType, data))
		mark := w.currentPicture(adminID)
		if !me.AvatarOwn || text(me.Avatar) != pathOf(mark.Key) || mark.Stamp != ownStamp(data) {
			t.Fatalf("%s: %+v, в учёте %+v", contentType, me, mark)
		}
		rec := fetch(w.api, http.MethodGet, mark.Key, personIP)
		wantPicture(t, contentType, rec, contentType, len(data))
	}

	// Сутки спустя человек открывает Cord: картинка своя — фото Telegram не спрашивается и её не заменяет.
	w.later(25 * time.Hour)
	a := w.request("app/session", openedAt(annaUser, "", w.clock()), "", true)
	last := w.currentPicture(adminID)
	if got := userOf(a); a.status != http.StatusOK || !strings.Contains(got, pathOf(last.Key)) ||
		!strings.HasPrefix(last.Stamp, store.MediaOwn) {
		t.Fatalf("сессия сутки спустя: %d %s, в учёте %+v", a.status, got, last)
	}
	if calls := w.photoCalls(); len(calls) != 0 {
		t.Fatalf("при своей картинке спрошено фото Telegram: %v", calls)
	}
}

func TestMeAvatarSameTwiceKeepsKey(t *testing.T) {
	// Та же картинка дважды — тот же адрес и одна строка: отпечаток — номер содержимого.
	w := newWorld(t)
	w.withPictures()
	anna := w.hubSession(annaUser)
	first := w.edit(anna, avatarBody("image/webp", tinyWebP))
	second := w.edit(anna, avatarBody("image/webp", tinyWebP))
	if first.Avatar == nil || text(first.Avatar) != text(second.Avatar) {
		t.Fatalf("адреса %s и %s", text(first.Avatar), text(second.Avatar))
	}
	if all, live := w.pictureRows(adminID); all != 1 || live != 1 {
		t.Fatalf("картинок %d, действующих %d; ждали одну", all, live)
	}
	// Другая картинка — другой адрес; прежняя снова — третий (прежняя строка заменена, а не оживает).
	other := w.edit(anna, avatarBody("image/webp", webpSized(2, 2, 7)))
	if text(other.Avatar) == text(first.Avatar) || !other.AvatarOwn {
		t.Fatalf("другая картинка: %+v", other)
	}
	back := w.edit(anna, avatarBody("image/webp", tinyWebP))
	if text(back.Avatar) == text(other.Avatar) || text(back.Avatar) == text(first.Avatar) {
		t.Fatalf("прежняя картинка снова: %s", text(back.Avatar))
	}
}

func TestMeAvatarNullRestoresTelegram(t *testing.T) {
	// `avatar: null` — вернуть фото из Telegram: своя картинка снята, фото спрошено у Telegram — в ответе его копия и
	// `avatarOwn: false`; фото в Telegram нет — `avatar: null`.
	w := newWorld(t)
	w.withPictures()
	photo := jpegPicture(t, 8, 1)
	w.tg.photo(adminID, "AQADanna", photo)
	anna := w.hubSession(annaUser)
	boris := w.hubSession(borisUser)
	own := w.edit(anna, avatarBody("image/webp", tinyWebP))
	w.edit(boris, avatarBody("image/png", pngPicture(t, 4, 1)))
	w.photoCalls()

	me := w.edit(anna, `{"avatar":null}`)
	copied := w.currentPicture(adminID)
	if me.AvatarOwn || me.Avatar == nil || text(me.Avatar) != pathOf(copied.Key) || copied.Stamp != "AQADanna" ||
		text(me.Avatar) == text(own.Avatar) {
		t.Fatalf("вернули фото Telegram: %+v, в учёте %+v", me, copied)
	}
	if calls := w.photoCalls(); !slices.Equal(calls, []string{"getUserProfilePhotos", "getFile", "file"}) {
		t.Fatalf("вызовы Telegram: %v", calls)
	}
	rec := fetch(w.api, http.MethodGet, copied.Key, personIP)
	wantPicture(t, "копия фото Telegram", rec, "image/jpeg", len(photo))
	if !bytes.Equal(rec.Body.Bytes(), photo) {
		t.Fatal("по адресу копии — не фото Telegram")
	}
	// Снятая своя ещё отдаётся по своему адресу (идущая встреча), но действующая — одна.
	if rec := fetch(w.api, http.MethodGet, keyOf(own.Avatar), personIP); rec.Code != http.StatusOK {
		t.Fatalf("снятая своя картинка: %d", rec.Code)
	}
	if _, live := w.pictureRows(adminID); live != 1 {
		t.Fatalf("действующих картинок %d", live)
	}

	// Картинка и так из Telegram: она не снимается — адрес прежний, — а только сверяется с Telegram заново.
	w.later(time.Minute)
	again := w.edit(anna, `{"avatar":null}`)
	if !again.same(me) {
		t.Fatalf("null при фото Telegram: %+v, ждали прежний %+v", again, me)
	}
	if calls := w.photoCalls(); !slices.Equal(calls, []string{"getUserProfilePhotos"}) {
		t.Fatalf("сверка фото: вызовы %v, ждали один getUserProfilePhotos", calls)
	}

	// Фото в Telegram нет — после возврата картинки нет вовсе.
	b := w.edit(boris, `{"avatar":null}`)
	if b.Avatar != nil || b.AvatarOwn || w.currentPicture(memberID) != (store.MediaMark{}) {
		t.Fatalf("без фото в Telegram: %+v, в учёте %+v", b, w.currentPicture(memberID))
	}
	if calls := w.photoCalls(); !slices.Equal(calls, []string{"getUserProfilePhotos"}) {
		t.Fatalf("без фото: вызовы %v", calls)
	}
	// Человек убрал фото в Telegram и просит вернуть его: копия снимается.
	w.tg.noPhoto(adminID)
	w.later(time.Minute)
	if gone := w.edit(anna, `{"avatar":null}`); gone.Avatar != nil || gone.AvatarOwn {
		t.Fatalf("фото в Telegram убрано: %+v", gone)
	}
}

func TestMeAvatarRefused(t *testing.T) {
	// Негодный аватар — 400 INVALID_REQUEST, и картинок в учёте не прибавляется: длиннее 52 000 знаков; больше 40 960
	// байт; не WebP, JPEG или PNG (SVG — документ со скриптами); байты не того вида, что назван; не base64; не строка.
	// Причина — в журнале словами, без самой строки.
	w := newWorld(t)
	w.withPictures()
	anna := w.hubSession(annaUser)
	w.edit(anna, avatarBody("image/webp", tinyWebP))
	kept := w.currentPicture(adminID)
	png := pngPicture(t, 4, 1)
	padded := func(n int) []byte { return append(slices.Clone(tinyWebP), make([]byte, n-len(tinyWebP))...) }
	// 38 983 байта — это 52 003 знака data URI; 40 961 байт — 54 639.
	if got := len(dataURI("image/webp", padded(38983))); got != 52003 {
		t.Fatalf("длина data URI %d, ждали 52003", got)
	}
	for _, c := range []struct {
		name, body, reason string
	}{
		{"52 001 знак", mustJSON(map[string]any{"avatar": "data:image/webp;base64," + strings.Repeat("A", 52001-23)}),
			"аватар длиннее предела"},
		{"52 003 знака годной картинки", avatarBody("image/webp", padded(38983)), "аватар длиннее предела"},
		{"40 961 байт", avatarBody("image/webp", padded(40961)), "аватар длиннее предела"},
		{"SVG", avatarBody("image/svg+xml",
			[]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)),
			"аватар — не WebP, JPEG или PNG"},
		{"GIF", avatarBody("image/gif", gifPicture(t)), "аватар — не WebP, JPEG или PNG"},
		{"PNG под именем image/jpeg", avatarBody("image/jpeg", png), "аватар — не картинка названного вида"},
		{"GIF под именем image/png", avatarBody("image/png", gifPicture(t)), "аватар — не картинка названного вида"},
		{"SVG под именем image/webp", avatarBody("image/webp", []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)),
			"аватар — не картинка названного вида"},
		{"WebP 2049×1", avatarBody("image/webp", webpSized(2049, 1)), "аватар — не картинка названного вида"},
		{"WebP 16384×16384", avatarBody("image/webp", webpSized(16384, 16384)), "аватар — не картинка названного вида"},
		{"пустая картинка", `{"avatar":"data:image/png;base64,"}`, "аватар — не картинка названного вида"},
		{"битый base64", `{"avatar":"data:image/png;base64,@@@@"}`, "аватар — не base64"},
		{"base64 без дополнения", `{"avatar":"data:image/webp;base64,` + base64.RawStdEncoding.EncodeToString(padded(37)) +
			`"}`, "аватар — не base64"},
		{"base64 для адресов", `{"avatar":"data:image/webp;base64,` + base64.URLEncoding.EncodeToString(webpSized(64, 64,
			0xFB, 0xFF, 0xFE)) + `"}`, "аватар — не base64"},
		{"не base64", `{"avatar":"data:image/png,` + string(png[1:4]) + `"}`, "аватар — не data URI"},
		{"адрес", `{"avatar":"https://example.org/a.png"}`, "аватар — не data URI"},
		{"пустая строка", `{"avatar":""}`, "аватар — не data URI"},
		{"число", `{"avatar":5}`, "аватар — не строка"},
		{"объект", `{"avatar":{"data":"x"}}`, "аватар — не строка"},
		{"список", `{"avatar":["data:image/png;base64,AAAA"]}`, "аватар — не строка"},
		{"да", `{"avatar":true}`, "аватар — не строка"},
	} {
		// Правок — 20 за 10 минут: отказы идут раз в полминуты. Будь отказ в счёт смен аватара (10 в час), одиннадцатый
		// уже был бы 429.
		w.later(30 * time.Second)
		before := w.log.String()
		a := w.call(http.MethodPatch, "app/me", anna, c.body)
		if a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
			t.Errorf("%s: %d %s, ждали 400 INVALID_REQUEST", c.name, a.status, a.raw)
		}
		if journal := strings.TrimPrefix(w.log.String(), before); !strings.Contains(journal, `"reason":"`+c.reason+`"`) {
			t.Errorf("%s: в журнале нет причины %q: %s", c.name, c.reason, journal)
		}
		if all, _ := w.pictureRows(adminID); all != 1 || w.currentPicture(adminID) != kept {
			t.Errorf("%s: картинок %d, действующая %+v; ждали прежнюю", c.name, all, w.currentPicture(adminID))
		}
	}
	// Тело больше 64 КиБ не читается вовсе.
	w.later(30 * time.Second)
	a := w.call(http.MethodPatch, "app/me", anna, `{"avatar":"`+strings.Repeat("A", MaxBody)+`"}`)
	if a.status != http.StatusBadRequest || a.code() != "INVALID_REQUEST" {
		t.Fatalf("тело больше 64 КиБ: %d %s", a.status, a.raw)
	}
	// Граница: 38 982 байта — 51 999 знаков — принято.
	w.later(time.Minute)
	if me := w.edit(anna, avatarBody("image/webp", padded(38982))); !me.AvatarOwn {
		t.Fatalf("51 999 знаков: %+v", me)
	}
	if strings.Contains(w.log.String(), base64.StdEncoding.EncodeToString(tinyWebP)) ||
		strings.Contains(w.log.String(), "data:image") {
		t.Fatal("в журнале data URI аватара")
	}
}

func TestMeAvatarLimitValues(t *testing.T) {
	// Пределы своего аватара — те же, что у веба (`hubAvatarLimits`): 52 000 знаков data URI и 40 960 байт. При таком
	// пределе знаков до предела байт не дойти — он держит картинку, если предел знаков поднимут.
	if avatarURIMax != 52000 || avatarMax != 40960 || forgetTries != 3 {
		t.Fatalf("пределы аватара %d знаков, %d байт; попыток ядра %d", avatarURIMax, avatarMax, forgetTries)
	}
	if got := len(dataURI("image/webp", make([]byte, avatarMax+1))); got <= avatarURIMax {
		t.Fatalf("data URI 40 961 байта — %d знаков: предел байт достижим, а его тест — нет", got)
	}
	picture, refusal := ownAvatar(dataURI("image/webp", tinyWebP))
	if refusal != "" || picture.Stamp != ownStamp(tinyWebP) || picture.ContentType != "image/webp" ||
		!bytes.Equal(picture.Bytes, tinyWebP) || picture.Kind != "" {
		t.Fatalf("ownAvatar: %+v, %q", picture, refusal)
	}
}

func TestMePatchWithoutAvatarKeepsIt(t *testing.T) {
	// Поля `avatar` нет — картинка не трогается, и Telegram о ней не спрашивают.
	w := newWorld(t)
	w.withPictures()
	anna := w.hubSession(annaUser)
	own := w.edit(anna, avatarBody("image/webp", tinyWebP))
	w.photoCalls()
	me := w.edit(anna, `{"invisible":true}`)
	if text(me.Avatar) != text(own.Avatar) || !me.AvatarOwn || !me.Invisible {
		t.Fatalf("правка без аватара: %+v, было %+v", me, own)
	}
	if all, live := w.pictureRows(adminID); all != 1 || live != 1 {
		t.Fatalf("картинок %d, действующих %d", all, live)
	}
	if calls := w.photoCalls(); len(calls) != 0 {
		t.Fatalf("правка без аватара спросила Telegram: %v", calls)
	}
	// И наоборот: правка аватара «Невидимку» не трогает.
	if me := w.edit(anna, `{"avatar":null}`); !me.Invisible || me.AvatarOwn {
		t.Fatalf("правка аватара: %+v", me)
	}
}

func TestMeEditWithoutIdentity(t *testing.T) {
	// Профиль есть только у человека с личностью. Сессию без неё получает тот, кому хаб не открыт: его в учёте нет
	// вовсе (Вася) или его знают только как добавившего бота (Анна — строка без личности). Правка — 401 TG_SESSION, и
	// в учёт не идёт ничего: ни картинки (строка человека для неё есть), ни «Невидимки».
	w := newWorld(t)
	w.withPictures()
	for name, user := range map[string]map[string]any{"нет в учёте": vasyaUser, "без личности": annaUser} {
		id := user["id"].(int64)
		_, closed := w.open(user, "")
		if closed.body["hub"] != false {
			t.Fatalf("%s: хаб открыт: %s", name, closed.raw)
		}
		token := "Session " + closed.body["session"].(string)
		for _, body := range []string{avatarBody("image/webp", tinyWebP), `{"invisible":true}`, `{"avatar":null}`, `{}`} {
			a := w.call(http.MethodPatch, "app/me", token, body)
			if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Fatalf("%s, тело %.30s: %d %s, ждали 401 TG_SESSION", name, body, a.status, a.raw)
			}
		}
		if all, _ := w.pictureRows(id); all != 0 {
			t.Fatalf("%s: записано картинок %d", name, all)
		}
		if got := w.rows("SELECT count(*) FROM telegram.people WHERE user_id = $1 AND (invisible OR cord_no IS NOT NULL)",
			id); got != 0 {
			t.Fatalf("%s: человеку без личности записана «Невидимка» или номер Cord", name)
		}
		if calls := w.photoCalls(); len(calls) != 0 {
			t.Fatalf("%s: спрошено фото Telegram: %v", name, calls)
		}
	}
}

func TestMeLimits(t *testing.T) {
	// Правки профиля — 20 за 10 минут на человека, предел — до чтения тела; смена аватара (своя картинка или возврат
	// фото) — ещё и 10 в час; спрос профиля делит предел с опросом хаба — 240 за 10 минут.
	w := newWorld(t)
	w.withPictures()
	anna, boris := w.hubSession(annaUser), w.hubSession(borisUser)
	for i := range meEditsPerPerson {
		w.edit(anna, `{"invisible":`+strconv.FormatBool(i%2 == 0)+`}`)
	}
	body := &watchedBody{body: `{"invisible":true}`}
	a := w.callFrom(http.MethodPatch, "app/me", anna, body)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" ||
		a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("21-я правка: %d %s %v, ждали 429 TG_RATE_LIMIT с Retry-After", a.status, a.raw, a.header)
	}
	if body.read.Load() {
		t.Fatal("за пределом правок тело прочитано")
	}
	if me := w.me(anna); me.Invisible {
		t.Fatalf("21-я правка записана: %+v", me)
	}
	w.edit(boris, `{"invisible":true}`)

	// Смена аватара: десять за час, одиннадцатая — отказ без записи; правка без аватара при этом проходит.
	w.later(10 * time.Minute)
	for i := range meAvatarsPerPerson {
		if i%2 == 0 {
			w.edit(anna, avatarBody("image/webp", webpSized(2, 2, byte(i))))
		} else {
			w.edit(anna, `{"avatar":null}`)
		}
	}
	kept := w.currentPicture(adminID)
	a = w.call(http.MethodPatch, "app/me", anna,
		`{"invisible":true,"avatar":`+strconv.Quote(dataURI("image/webp", tinyWebP))+`}`)
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" {
		t.Fatalf("11-й аватар: %d %s, ждали 429 TG_RATE_LIMIT", a.status, a.raw)
	}
	if w.currentPicture(adminID) != kept || w.me(anna).Invisible {
		t.Fatal("правка за пределом смен аватара записана")
	}
	if a := w.call(http.MethodPatch, "app/me", anna, `{"avatar":null}`); a.status != http.StatusTooManyRequests {
		t.Fatalf("11-й возврат фото: %d %s", a.status, a.raw)
	}
	if me := w.edit(anna, `{"invisible":true}`); !me.Invisible {
		t.Fatalf("правка без аватара за пределом аватаров: %+v", me)
	}
	w.edit(boris, avatarBody("image/webp", tinyWebP))
	// Через шесть минут — ещё одна смена.
	w.later(6 * time.Minute)
	if me := w.edit(anna, avatarBody("image/webp", tinyWebP)); !me.AvatarOwn {
		t.Fatalf("через 6 минут: %+v", me)
	}

	// Профиль и хаб — одна корзина: 240 спросов вперемешку, 241-й — отказ обоим.
	w.later(time.Hour)
	for i := range hubsPerPerson {
		route := "app/me"
		if i%2 == 1 {
			route = "app/hub"
		}
		if a := w.call(http.MethodGet, route, anna, ""); a.status != http.StatusOK {
			t.Fatalf("спрос %d (%s): %d %s", i+1, route, a.status, a.raw)
		}
	}
	for _, route := range []string{"app/me", "app/hub"} {
		a := w.call(http.MethodGet, route, anna, "")
		if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" ||
			a.header.Get("Cache-Control") != "no-store" {
			t.Fatalf("241-й спрос (%s): %d %s", route, a.status, a.raw)
		}
	}
	w.me(boris)
}

func TestOwnAvatarGoesToMeeting(t *testing.T) {
	// Свой аватар попадает во встречу сам: вход шлёт ядру адрес действующей картинки человека, а она — своя.
	w := newWorld(t)
	w.withPictures()
	w.bind(w.place.ID)
	w.tg.photo(memberID, "AQADboris", jpegPicture(t, 8, 1))
	boris, _ := w.open(borisUser, w.place.ID)
	telegram := w.currentPicture(memberID)
	if a := w.request("app/enter", boris, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 1 || calls[0].Body["avatar"] != pathOf(telegram.Key) {
		t.Fatalf("до своей картинки ядру: %+v", calls)
	}
	me := w.edit(boris, avatarBody("image/webp", tinyWebP))
	w.photoCalls()
	if a := w.request("app/enter", boris, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	calls := w.core.take()
	if len(calls) != 1 || calls[0].Body["avatar"] != text(me.Avatar) || me.Avatar == nil ||
		text(me.Avatar) == pathOf(telegram.Key) {
		t.Fatalf("после своей картинки ядру: %+v, ждали %s", calls, text(me.Avatar))
	}
	if asked := w.photoCalls(); len(asked) != 0 {
		t.Fatalf("при своей картинке вход спросил Telegram: %v", asked)
	}
	// Вернул фото Telegram — во встречу идёт оно.
	back := w.edit(boris, `{"avatar":null}`)
	if a := w.request("app/enter", boris, "{}", true); a.status != http.StatusOK {
		t.Fatalf("вход: %d %s", a.status, a.raw)
	}
	if calls := w.core.take(); len(calls) != 1 || calls[0].Body["avatar"] != text(back.Avatar) || back.AvatarOwn {
		t.Fatalf("после возврата фото ядру: %+v, ждали %s", calls, text(back.Avatar))
	}
}

// forgetPath — дверь ядра «забыть личность».
const forgetPath = "/internal/telegram/identities/forget"

// forgets — запросы «забыть личность» среди запросов к ядру.
func forgets(calls []coreCall) []coreCall {
	out := []coreCall{}
	for _, c := range calls {
		if c.Path == forgetPath {
			out = append(out, c)
		}
	}
	return out
}

// settled — человек с историей: Борис открывал место (посещение), сидел во встрече с Анной (друзья), включил
// «Невидимку», получил номер Cord; у него копия фото Telegram (заменённая) и своя картинка (действующая). Ответ —
// его сессия места, initData, по которому она выдана, и адреса обеих картинок.
func (w *world) settled() (token, raw string, pictures []string) {
	w.t.Helper()
	w.withPictures()
	w.bind(w.place.ID)
	w.tg.photo(memberID, "AQADboris", jpegPicture(w.t, 8, 1))
	w.hubSession(annaUser)
	raw = opened(borisUser, w.place.ID)
	token, _ = w.open(borisUser, w.place.ID)
	w.met(memberID, adminID)
	telegram := w.currentPicture(memberID)
	me := w.edit(token, `{"invisible":true,"avatar":`+strconv.Quote(dataURI("image/webp", tinyWebP))+`}`)
	if telegram.Key == "" || me.Avatar == nil || !me.Invisible {
		w.t.Fatalf("человек с историей: фото %+v, профиль %+v", telegram, me)
	}
	w.core.take()
	return token, raw, []string{telegram.Key, keyOf(me.Avatar)}
}

// wantKept — у Бориса всё на месте: он сам, личность прежняя, посещение, друг, «Невидимка», обе картинки по своим
// адресам; отзыва нет; сессия действует.
func (w *world) wantKept(name, token, identity string, pictures []string) {
	w.t.Helper()
	if !w.known(memberID) || w.identity(memberID) != identity {
		w.t.Fatalf("%s: человека нет или личность другая", name)
	}
	if got := w.visits(memberID); got != 1 {
		w.t.Errorf("%s: посещений %d", name, got)
	}
	if got := w.friendsOf(memberID); !slices.Equal(got, []int64{adminID}) {
		w.t.Errorf("%s: друзья %v", name, got)
	}
	if all, live := w.pictureRows(memberID); all != 2 || live != 1 {
		w.t.Errorf("%s: картинок %d, действующих %d", name, all, live)
	}
	for _, key := range pictures {
		if rec := fetch(w.api, http.MethodGet, key, personIP); rec.Code != http.StatusOK {
			w.t.Errorf("%s: картинка по прежнему адресу — %d", name, rec.Code)
		}
	}
	if all, _ := w.revocations(memberID); all != 0 {
		w.t.Errorf("%s: строк отзыва %d", name, all)
	}
	if me := w.me(token); !me.Invisible || !me.AvatarOwn {
		w.t.Errorf("%s: профиль %+v", name, me)
	}
}

// wantErased — от Бориса в учёте не осталось ничего, кроме строки отзыва под его ключом: ни его самого, ни
// посещений, ни друзей (в обе стороны), ни картинок; прежние адреса картинок — 404.
func (w *world) wantErased(name string, pictures []string) {
	w.t.Helper()
	if w.known(memberID) {
		w.t.Errorf("%s: человек остался в учёте", name)
	}
	for table, sql := range map[string]string{
		"посещений": "SELECT count(*) FROM telegram.visits WHERE user_id = $1",
		"друзей":    "SELECT count(*) FROM telegram.friends WHERE user_id = $1 OR friend_id = $1",
		"картинок":  "SELECT count(*) FROM telegram.media WHERE kind = 'person' AND ref = ($1::bigint)::text",
	} {
		if got := w.rows(sql, memberID); got != 0 {
			w.t.Errorf("%s: %s осталось %d", name, table, got)
		}
	}
	for _, key := range pictures {
		wantMissing(w.t, name+": прежний адрес картинки", fetch(w.api, http.MethodGet, key, personIP))
	}
	if all, own := w.revocations(memberID); all != 1 || own != 1 {
		w.t.Errorf("%s: строк отзыва %d, под ключом человека %d; ждали одну", name, all, own)
	}
	if got := w.friendsOf(adminID); len(got) != 0 {
		w.t.Errorf("%s: у Анны остался друг %v", name, got)
	}
}

func TestEraseCallsCoreThenStore(t *testing.T) {
	// «Удалить мои данные»: сначала ядро забывает личность человека (он выходит из встреч), потом учёт стирает его
	// картинки, посещения, друзей и его самого и пишет отзыв, затем ядро забывает личность ещё раз (волна правок А,
	// TestEraseForgetsAgainAfterStore). Ответ — 204 без тела. Прежние адреса картинок — 404.
	w := newWorld(t)
	token, _, pictures := w.settled()
	identity := w.identity(memberID)
	// Что в учёте в тот миг, когда ядро получает первый запрос: человек и его картинки ещё целы.
	var atCore atomic.Int64
	var first sync.Once
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == forgetPath {
			first.Do(func() {
				var people, media int
				scanOne(t, w.address, "SELECT count(*) FROM telegram.people WHERE user_id = $1", memberID, &people)
				scanOne(t, w.address,
					"SELECT count(*) FROM telegram.media WHERE kind = 'person' AND ref = ($1::bigint)::text", memberID, &media)
				atCore.Store(int64(people*10 + media))
			})
		}
		return 0, ""
	})
	a := w.call(http.MethodDelete, "app/me", token, "")
	if a.status != http.StatusNoContent || a.raw != "" || a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("удаление: %d %q %v, ждали 204 без тела", a.status, a.raw, a.header)
	}
	calls := w.core.take()
	if len(calls) != 2 {
		t.Fatalf("запросы к ядру: %+v, ждали два «забыть личность» с личностью человека", calls)
	}
	for _, c := range calls {
		if c.Method != http.MethodPost || c.Path != forgetPath || canonical(c.Raw) != `{"identity":"`+identity+`"}` {
			t.Fatalf("запросы к ядру: %+v, ждали два «забыть личность» с личностью человека", calls)
		}
		if h := c.Header; h.Get("X-Service-Secret") != keys.Text(secret, keys.Service) ||
			h.Get("X-Internal-Secret") != "" {
			t.Fatalf("заголовки запроса ядру: %v", h)
		}
	}
	if got := atCore.Load(); got != 12 {
		t.Fatalf("в миг запроса к ядру в учёте человек и картинки — %d; ждали 12: сначала ядро, потом учёт", got)
	}
	w.wantErased("после удаления", pictures)
	// Анна и её данные не тронуты; номер Бориса остался только там, где его разрешает spec §7.10 (привязки, беседы).
	if !w.known(adminID) {
		t.Fatal("удаление Бориса стёрло Анну")
	}
	journal := w.log.String()
	for name, leak := range map[string]string{"личность": identity, "ключ картинки": pictures[1],
		"ключ отзыва": hex.EncodeToString(revocationKeyOf(memberID))} {
		if strings.Contains(journal, leak) {
			t.Errorf("в журнале %s", name)
		}
	}
	if !strings.Contains(journal, `"action":"erase"`) {
		t.Fatalf("в журнале нет удаления: %s", journal)
	}
	w.wantNoPeopleInLog([]int64{memberID, adminID}, token)
}

func TestEraseForgetsAgainAfterStore(t *testing.T) {
	// Волна правок А: пока ядро забывало личность и учёт ещё не стёр человека, в ядро могла прийти новая связь этой
	// личности (звезда на сайте, вход дверью беседы — их сессии проверку уже прошли). Поэтому после стирания — второй
	// такой же запрос «забыть личность»: забыть дважды — то же, что один раз, а связь, пришедшая в этом окне, удаление
	// не переживает. Ко второму запросу человека в учёте уже нет.
	w := newWorld(t)
	token, _, pictures := w.settled()
	identity := w.identity(memberID)
	var mu sync.Mutex
	var people []int // сколько строк человека в учёте в миг каждого «забыть личность»
	var linked bool  // связь личности в подменном ядре
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path != forgetPath {
			return 0, ""
		}
		var rows int
		scanOne(t, w.address, "SELECT count(*) FROM telegram.people WHERE user_id = $1", memberID, &rows)
		mu.Lock()
		defer mu.Unlock()
		people = append(people, rows)
		switch {
		case len(people) == 1:
			linked = true // ядро забыло, но тут же пришла новая связь этой личности
		case c.Body["identity"] == identity:
			linked = false // забыло и её
		}
		return 0, ""
	})
	if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
		t.Fatalf("удаление: %d %s, ждали 204", a.status, a.raw)
	}
	calls := forgets(w.core.take())
	if len(calls) != 2 || canonical(calls[0].Raw) != canonical(calls[1].Raw) ||
		canonical(calls[1].Raw) != `{"identity":"`+identity+`"}` {
		t.Fatalf("запросы «забыть личность»: %+v, ждали два одинаковых", calls)
	}
	mu.Lock()
	order, left := slices.Clone(people), linked
	mu.Unlock()
	if !slices.Equal(order, []int{1, 0}) {
		t.Fatalf("строк человека в учёте в миг запросов: %v; ждали 1, затем 0 — второй после стирания", order)
	}
	if left {
		t.Fatal("связь, пришедшая между забыванием и стиранием, пережила удаление")
	}
	w.wantErased("после удаления", pictures)
}

func TestEraseSurvivesSecondForgetFailure(t *testing.T) {
	// Волна правок А: второе «забыть личность» — после стирания, и данные уже стёрты. Ядро на него не ответило по
	// существу (три попытки, как у первого) — человеку всё равно 204, в журнале — предупреждение без личности.
	w := newWorld(t)
	token, _, pictures := w.settled()
	identity := w.identity(memberID)
	var tries atomic.Int64
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == forgetPath && tries.Add(1) > 1 {
			return http.StatusBadGateway, "<html>Bad Gateway</html>"
		}
		return 0, ""
	})
	if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
		t.Fatalf("удаление: %d %s, ждали 204", a.status, a.raw)
	}
	if calls := forgets(w.core.take()); len(calls) != 1+forgetTries {
		t.Fatalf("запросов «забыть личность» %d, ждали %d", len(calls), 1+forgetTries)
	}
	w.wantErased("второе забывание не прошло", pictures)
	journal := w.log.String()
	if !strings.Contains(journal, "ядро не забыло личность после стирания") || strings.Contains(journal, identity) {
		t.Fatalf("журнал: ждали предупреждение без личности: %s", journal)
	}
}

func TestEraseCoreDownKeepsEverything(t *testing.T) {
	// Ядро не отвечает по существу — три попытки, затем 503 TG_OFF, и в учёте не стёрто ничего: человек, друзья,
	// картинки и сессия целы. Ядро ответило с третьей попытки — данные удалены.
	w := newWorld(t)
	token, _, pictures := w.settled()
	identity := w.identity(memberID)
	for name, answer := range map[string]func(coreCall) (int, string){
		"500 без отказа": func(coreCall) (int, string) { return http.StatusInternalServerError, "" },
		"прокси":         func(coreCall) (int, string) { return http.StatusBadGateway, "<html>Bad Gateway</html>" },
		"ядро занято": func(coreCall) (int, string) {
			return http.StatusServiceUnavailable, `{"code":"SERVER_BUSY","detail":"Занято"}`
		},
	} {
		w.later(time.Hour)
		w.core.respond(answer)
		a := w.call(http.MethodDelete, "app/me", token, "")
		if a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
			t.Fatalf("%s: %d %s, ждали 503 TG_OFF", name, a.status, a.raw)
		}
		if calls := forgets(w.core.take()); len(calls) != 3 {
			t.Fatalf("%s: попыток ядра %d, ждали три", name, len(calls))
		}
		w.wantKept(name, token, identity, pictures)
	}
	if !strings.Contains(w.log.String(), "ядро не забыло личность") {
		t.Fatalf("в журнале нет причины: %s", w.log.String())
	}
	// Ядро ожило на третьей попытке.
	w.later(time.Hour)
	var tries atomic.Int64
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == forgetPath && tries.Add(1) < 3 {
			return http.StatusInternalServerError, ""
		}
		return 0, ""
	})
	if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
		t.Fatalf("ядро ответило с третьей попытки: %d %s, ждали 204", a.status, a.raw)
	}
	if calls := forgets(w.core.take()); len(calls) != 4 {
		t.Fatalf("запросов ядру %d, ждали четыре: три попытки и забывание после стирания", len(calls))
	}
	w.wantErased("ядро ответило с третьей попытки", pictures)
	w.wantNoPeopleInLog([]int64{memberID}, token)
	if strings.Contains(w.log.String(), identity) {
		t.Fatal("в журнале личность")
	}
}

func TestEraseOldCoreKeepsEverything(t *testing.T) {
	// Ruling 14: успех ядра — только 204. Ядро до шага 5 этой двери не знает и отвечает 404 без кода — это не «забыто»:
	// 503 TG_OFF, ничего не стёрто, и запрос не повторяется. Так же — любой другой ответ, в том числе 200.
	w := newWorld(t)
	token, _, pictures := w.settled()
	identity := w.identity(memberID)
	for name, answer := range map[string]func(coreCall) (int, string){
		"404 без кода": func(coreCall) (int, string) {
			return http.StatusNotFound, `{"status":404,"error":"Not Found","path":"` + forgetPath + `"}`
		},
		"404 страницей": func(coreCall) (int, string) { return http.StatusNotFound, "<html>Not Found</html>" },
		"200 без тела":  func(coreCall) (int, string) { return http.StatusOK, "" },
		"200 с телом":   func(coreCall) (int, string) { return http.StatusOK, `{"forgotten":true}` },
		"202":           func(coreCall) (int, string) { return http.StatusAccepted, "" },
		"личность не по образцу": func(coreCall) (int, string) { return http.StatusBadRequest, `{"code":"INVALID_REQUEST"}` },
		"ключ службы не принят":  func(coreCall) (int, string) { return http.StatusForbidden, `{"code":"FORBIDDEN"}` },
	} {
		w.later(time.Hour)
		w.core.respond(answer)
		a := w.call(http.MethodDelete, "app/me", token, "")
		if a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
			t.Fatalf("%s: %d %s, ждали 503 TG_OFF", name, a.status, a.raw)
		}
		if calls := forgets(w.core.take()); len(calls) != 1 {
			t.Fatalf("%s: запросов ядру %d, ждали один — отказ по существу не повторяется", name, len(calls))
		}
		w.wantKept(name, token, identity, pictures)
	}
}

func TestEraseStoreFailureKeepsEverything(t *testing.T) {
	// Ядро забыло личность, а стирание в учёте сорвалось — 503 TG_OFF, и транзакция откатилась целиком: ни картинок,
	// ни отзыва, ни человека она не тронула. Повтор нажатия доводит удаление.
	w := newWorld(t)
	token, _, pictures := w.settled()
	identity := w.identity(memberID)
	dbExec(t, w.address, `CREATE FUNCTION telegram.test_keep() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'отказ %', OLD.user_id USING ERRCODE = '57014'; END $$`)
	dbExec(t, w.address, `CREATE TRIGGER test_keep BEFORE DELETE ON telegram.people
		FOR EACH ROW EXECUTE FUNCTION telegram.test_keep()`)
	a := w.call(http.MethodDelete, "app/me", token, "")
	if a.status != http.StatusServiceUnavailable || a.code() != "TG_OFF" {
		t.Fatalf("стирание сорвалось: %d %s, ждали 503 TG_OFF", a.status, a.raw)
	}
	if calls := forgets(w.core.take()); len(calls) != 1 {
		t.Fatalf("запросов ядру %d", len(calls))
	}
	w.wantKept("стирание сорвалось", token, identity, pictures)
	dbExec(t, w.address, "DROP TRIGGER test_keep ON telegram.people")
	if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
		t.Fatalf("повтор: %d %s, ждали 204", a.status, a.raw)
	}
	if calls := forgets(w.core.take()); len(calls) != 2 || canonical(calls[0].Raw) != `{"identity":"`+identity+`"}` ||
		calls[1].Raw != calls[0].Raw {
		t.Fatalf("повтор: запросы ядру %+v — ждали забывание до стирания и после", calls)
	}
	w.wantErased("повтор", pictures)
}

func TestEraseWithoutIdentityOnlyRevokes(t *testing.T) {
	// Человека в учёте нет (хаб ему не открыт — сессия без записи) или он в учёте без личности (его знают как
	// добавившего бота): ядру забывать нечего — запроса нет; учёт пишет отзыв и стирает строку, если она есть; 204.
	w := newWorld(t)
	for name, user := range map[string]map[string]any{"нет в учёте": vasyaUser, "без личности": annaUser} {
		id := user["id"].(int64)
		_, opened := w.open(user, "")
		if opened.body["hub"] != false {
			t.Fatalf("%s: хаб открыт: %s", name, opened.raw)
		}
		token := "Session " + opened.body["session"].(string)
		if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
			t.Fatalf("%s: %d %s, ждали 204", name, a.status, a.raw)
		}
		if calls := w.core.take(); len(calls) != 0 {
			t.Fatalf("%s: запросы ядру %+v", name, calls)
		}
		if _, own := w.revocations(id); own != 1 || w.known(id) {
			t.Fatalf("%s: строк отзыва %d, человек в учёте — %v", name, own, w.known(id))
		}
		// Сессия отозвана и у него.
		if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusUnauthorized ||
			a.code() != "TG_SESSION" {
			t.Fatalf("%s, второе нажатие: %d %s", name, a.status, a.raw)
		}
	}
	// Беседа, которую добавила Анна, и её место остались.
	if _, found, err := w.st.ChatByID(t.Context(), chatID); err != nil || !found {
		t.Fatalf("беседа после удаления добавившего: %v, %v", found, err)
	}
}

func TestEraseThenReopenIsNewPerson(t *testing.T) {
	// Review Focus 3: «Удалить мои данные», а Mini App открыт на втором устройстве. Прежняя сессия больше не
	// принимается нигде — 401 TG_SESSION; прежний initData — 401 TG_INIT_DATA; открыв Cord заново (initData с
	// auth_date позже), человек новый: другая личность, ни друзей, ни бесед, ни «Невидимки», ни картинки, номер Cord
	// выдаётся заново.
	w := newWorld(t)
	token, raw, pictures := w.settled()
	old := w.identity(memberID)
	number := w.me(token).CordNo
	// Второе устройство: своя сессия по тому же initData.
	second, _ := w.open(borisUser, w.place.ID)
	w.core.take()
	w.later(time.Minute)
	if a := w.call(http.MethodDelete, "app/me", token, ""); a.status != http.StatusNoContent {
		t.Fatalf("удаление: %d %s", a.status, a.raw)
	}
	w.core.take()
	w.tg.take()
	for _, session := range []string{token, second} {
		for _, c := range []struct{ method, route, body string }{
			{http.MethodGet, "app/me", ""},
			{http.MethodPatch, "app/me", `{"invisible":false}`},
			{http.MethodDelete, "app/me", ""},
			{http.MethodGet, "app/hub", ""},
			{http.MethodPost, "app/place", ""},
			{http.MethodPost, "app/enter", "{}"},
		} {
			a := w.call(c.method, c.route, session, c.body)
			if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Errorf("прежняя сессия, %s %s: %d %s, ждали 401 TG_SESSION", c.method, c.route, a.status, a.raw)
			}
		}
	}
	for _, place := range []string{w.place.ID, ""} {
		for name, initData := range map[string]string{"тот же": raw, "выданный за миг до удаления": openedAt(borisUser,
			place, w.clock())} {
			if place == "" && name == "тот же" {
				initData = opened(borisUser, "")
			}
			a := w.request("app/session", initData, "", true)
			if a.status != http.StatusUnauthorized || a.code() != "TG_INIT_DATA" {
				t.Errorf("прежний initData (%s), место %q: %d %s, ждали 401 TG_INIT_DATA", name, place, a.status, a.raw)
			}
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("отозванное дошло до ядра: %+v", calls)
	}
	if calls := w.tg.take("getChatMember"); len(calls) != 0 {
		t.Fatalf("отозванное спросило Telegram: %v", calls)
	}
	w.wantErased("после отказов", pictures)

	// Открыл Cord заново из лички.
	w.tester(memberID)
	w.later(2 * time.Second)
	a := w.request("app/session", openedAt(borisUser, "", w.clock()), "", true)
	if a.status != http.StatusOK || a.body["hub"] != true {
		t.Fatalf("открыл заново: %d %s", a.status, a.raw)
	}
	fresh := "Session " + a.body["session"].(string)
	if again := w.identity(memberID); again == old {
		t.Fatal("после удаления данных личность прежняя")
	}
	if got := w.rows("SELECT count(*) FROM telegram.people WHERE user_id = $1 AND cord_no IS NULL AND NOT invisible",
		memberID); got != 1 {
		t.Fatal("у нового человека уже есть номер Cord или «Невидимка»")
	}
	me := w.me(fresh)
	// Картинка нового человека — его фото из Telegram, добытое заново: не своя и не под прежними адресами.
	if me.Invisible || me.AvatarOwn || slices.Contains(pictures, keyOf(me.Avatar)) || me.Name != "Борис" {
		t.Fatalf("профиль нового человека: %+v", me)
	}
	if got := w.rows("SELECT cord_no FROM telegram.people WHERE user_id = $1", memberID); "#CORD-"+strconv.Itoa(got) !=
		me.CordNo {
		t.Fatalf("номер Cord нового человека в учёте %d, в ответе %s (прежний — %s)", got, me.CordNo, number)
	}
	hub, _ := w.hubOf(memberID)
	if len(hub.Friends) != 0 || len(hub.Places) != 0 || len(hub.Live) != 0 {
		t.Fatalf("хаб нового человека: %+v", hub)
	}
	if got := w.friendsOf(adminID); len(got) != 0 {
		t.Fatalf("у Анны снова друг: %v", got)
	}
	// Прежние сессии не оживают и после нового открытия.
	if a := w.call(http.MethodGet, "app/me", token, ""); a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("прежняя сессия после нового открытия: %d %s", a.status, a.raw)
	}
	w.wantNoPeopleInLog([]int64{memberID, adminID}, token, second, fresh, raw)
}

func TestEraseLimited(t *testing.T) {
	// «Удалить мои данные» — 3 попытки в час на человека, и неудачные в счёт (каждая стоит ядру до трёх запросов):
	// четвёртая — 429 TG_RATE_LIMIT без запроса к ядру. Другому человеку это не мешает.
	w := newWorld(t)
	anna, boris := w.hubSession(annaUser), w.hubSession(borisUser)
	w.core.respond(func(coreCall) (int, string) { return http.StatusNotFound, "" })
	for i := range meErasesPerPerson {
		if a := w.call(http.MethodDelete, "app/me", anna, ""); a.status != http.StatusServiceUnavailable {
			t.Fatalf("попытка %d: %d %s, ждали 503", i+1, a.status, a.raw)
		}
	}
	w.core.take()
	a := w.call(http.MethodDelete, "app/me", anna, "")
	if a.status != http.StatusTooManyRequests || a.code() != "TG_RATE_LIMIT" || a.header.Get("Retry-After") == "" ||
		a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("4-я попытка: %d %s %v, ждали 429 TG_RATE_LIMIT с Retry-After", a.status, a.raw, a.header)
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("за пределом спрошено ядро: %+v", calls)
	}
	if !w.known(adminID) {
		t.Fatal("за пределом человек стёрт")
	}
	w.core.respond(nil)
	if a := w.call(http.MethodDelete, "app/me", boris, ""); a.status != http.StatusNoContent {
		t.Fatalf("другой человек: %d %s", a.status, a.raw)
	}
	// Через 20 минут — ещё одна попытка, и она удаётся.
	w.later(20 * time.Minute)
	if a := w.call(http.MethodDelete, "app/me", anna, ""); a.status != http.StatusNoContent {
		t.Fatalf("через 20 минут: %d %s", a.status, a.raw)
	}
}

func TestMeRevokedSession(t *testing.T) {
	// Review Focus 3: сессия, выданная до «Удалить мои данные», профилю не годится — 401 TG_SESSION на чтении, правке
	// и удалении, до учёта и ядра; выданная в секунду отзыва — тоже; выданная после — годится.
	w := newWorld(t)
	w.cast()
	w.revoke(adminID, w.clock().Add(10*time.Second))
	for name, origin := range map[string]time.Time{"до отзыва": w.clock(),
		"в секунду отзыва": w.clock().Add(10 * time.Second)} {
		auth := sessionAt(adminID, "", origin)
		for _, c := range []struct{ method, body string }{
			{http.MethodGet, ""},
			{http.MethodPatch, `{"invisible":true,"avatar":` + strconv.Quote(dataURI("image/webp", tinyWebP)) + `}`},
			{http.MethodDelete, ""},
		} {
			a := w.call(c.method, "app/me", auth, c.body)
			if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Errorf("%s, %s: %d %s, ждали 401 TG_SESSION", name, c.method, a.status, a.raw)
			}
		}
	}
	if calls := w.core.take(); len(calls) != 0 {
		t.Fatalf("отозванная сессия дошла до ядра: %+v", calls)
	}
	if all, _ := w.pictureRows(adminID); all != 0 || !w.known(adminID) {
		t.Fatalf("отозванная сессия записала в учёт: картинок %d, человек в учёте — %v", all, w.known(adminID))
	}
	if got := w.rows("SELECT count(*) FROM telegram.people WHERE user_id = $1 AND invisible", adminID); got != 0 {
		t.Fatal("отозванная сессия включила «Невидимку»")
	}
	w.later(time.Minute)
	if me := w.me(sessionAt(adminID, "", w.clock())); me.Name != "Анна Смирнова" {
		t.Fatalf("сессия после отзыва: %+v", me)
	}
	// Без сессии, с initData вместо неё и с чужой подписью — тоже 401.
	for name, auth := range map[string]string{"без сессии": "", "initData": opened(annaUser, ""),
		"чужая подпись": sessionAt(adminID, "", w.clock()) + "x"} {
		for _, method := range []string{http.MethodGet, http.MethodPatch, http.MethodDelete} {
			if a := w.call(method, "app/me", auth, ""); a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Errorf("%s, %s: %d %s", name, method, a.status, a.raw)
			}
		}
	}
	if a := w.call(http.MethodPost, "app/me", sessionAt(adminID, "", w.clock()), ""); a.status !=
		http.StatusMethodNotAllowed {
		t.Fatalf("POST app/me: %d, ждали 405", a.status)
	}
}

// reopened — человек user удалил данные на другом устройстве (store.Erase по часам мира) и тут же открыл Cord
// заново: в учёте он снова есть — новый, под именем «Новый» и с новой личностью (её и возвращает).
func (w *world) reopened(user int64) string {
	ctx := context.Background()
	if err := w.st.Erase(ctx, user, revocationKeyOf(user), w.clock); err != nil {
		w.t.Errorf("Erase: %v", err)
	}
	identity, err := w.st.EnsureIdentity(ctx, store.Person{UserID: user, FirstName: "Новый"},
		store.Issue{UserKey: revocationKeyOf(user), At: w.clock().Add(2 * time.Second)})
	if err != nil {
		w.t.Errorf("новое открытие: %v", err)
	}
	return base64.RawURLEncoding.EncodeToString(identity)
}

// newcomer — в учёте новый человек user, заведённый reopened, и ничего от прежнего: имя «Новый», личность identity,
// ни посещений, ни картинок, ни «Невидимки».
func (w *world) newcomer(name string, user int64, identity string) {
	w.t.Helper()
	person, _, found, err := w.st.Identity(w.t.Context(), user)
	if err != nil || !found || person.FirstName != "Новый" || person.Username != "" || w.identity(user) != identity {
		w.t.Fatalf("%s: новый человек %+v, %v, %v — запрос по прежнему доказательству его поправил", name, person, found,
			err)
	}
	if got := w.visits(user); got != 0 {
		w.t.Errorf("%s: новому человеку записано посещений %d", name, got)
	}
	if all, _ := w.pictureRows(user); all != 0 {
		w.t.Errorf("%s: новому человеку досталось картинок %d", name, all)
	}
	if got := w.rows("SELECT count(*) FROM telegram.people WHERE user_id = $1 AND invisible", user); got != 0 {
		w.t.Errorf("%s: новому человеку досталась «Невидимка»", name)
	}
}

func TestEraseWhileDoorWaitsForTelegram(t *testing.T) {
	// Ruling 33, настоящее чередование: человек открывает дверь (initData принят, отзыва ещё нет), служба ждёт
	// getChatMember — и в это время на другом устройстве зафиксировано «Удалить мои данные». Запись личности и
	// посещения проверяет отзыв в своей транзакции: ответ — 401 TG_INIT_DATA, как на отозванный initData, и в учёте
	// от запроса ничего нет — стёртый не заведён заново. Если он уже открыл Cord заново — новый человек не тронут.
	for _, c := range []struct {
		name     string
		reopened bool
	}{{"стёрт", false}, {"стёрт и открыл Cord заново", true}} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			w.open(borisUser, w.place.ID)
			// Кэш членства (5 минут) истёк: дверь снова спрашивает Telegram.
			w.later(6 * time.Minute)
			w.tg.take()
			raw := openedAt(borisUser, w.place.ID, w.clock().Add(-time.Minute))
			var identity atomic.Value
			w.tg.while("getChatMember", func() {
				if c.reopened {
					identity.Store(w.reopened(memberID))
				} else if err := w.st.Erase(context.Background(), memberID, revocationKeyOf(memberID), w.clock); err != nil {
					t.Errorf("Erase: %v", err)
				}
			})
			a := w.request("app/session", raw, "", true)
			if a.status != http.StatusUnauthorized || a.code() != "TG_INIT_DATA" {
				t.Fatalf("дверь, ждавшая Telegram при стирании: %d %s, ждали 401 TG_INIT_DATA", a.status, a.raw)
			}
			if strings.Contains(a.raw, `"session"`) || strings.Contains(a.raw, chatTitle) {
				t.Fatalf("отказ несёт сессию или беседу: %s", a.raw)
			}
			if len(w.tg.take("getChatMember")) != 1 {
				t.Fatal("Telegram о членстве не спрошен: чередования не было")
			}
			if c.reopened {
				w.newcomer(c.name, memberID, identity.Load().(string))
			} else if w.known(memberID) || w.visits(memberID) != 0 {
				t.Fatalf("стёртый человек заведён заново: в учёте — %v, посещений %d", w.known(memberID), w.visits(memberID))
			}
			journal := w.log.String()
			if !strings.Contains(journal, `"reason":"`+erasedReason+`"`) || strings.Contains(journal, "сбой учёта") {
				t.Fatalf("журнал: ждали причину «%s» и ни одного сбоя учёта: %s", erasedReason, journal)
			}
			w.wantNoPeopleInLog([]int64{memberID}, raw)
			// Из лички при открытом хабе — та же запись личности: прежний initData не заводит стёртого.
			w.tester(memberID)
			if a := w.request("app/session", openedAt(borisUser, "", w.clock().Add(-time.Minute)), "", true); a.status !=
				http.StatusUnauthorized || a.code() != "TG_INIT_DATA" {
				t.Fatalf("из лички прежним initData: %d %s", a.status, a.raw)
			}
		})
	}
}

func TestEraseWhilePlaceWaitsForTelegram(t *testing.T) {
	// То же по сессии: человек обновляет место или входит в него из хаба (`app/place`), служба ждёт getChatMember, а
	// на другом устройстве зафиксировано удаление. Ответ — 401 TG_SESSION. Успел открыть Cord заново — посещение
	// прежнего новому человеку не пишется (внешний ключ такую запись пропустил бы: человек снова есть).
	for _, c := range []struct {
		name     string
		reopened bool
		fromHub  bool
	}{{"обновление места, стёрт", false, false}, {"обновление места, открыл заново", true, false},
		{"вход из хаба, открыл заново", true, true}} {
		t.Run(c.name, func(t *testing.T) {
			w := newWorld(t)
			token, _ := w.open(borisUser, w.place.ID)
			body := ""
			if c.fromHub {
				token, body = w.hubSession(borisUser), placeBody(w.place.ID)
			}
			w.later(6 * time.Minute)
			w.tg.take()
			var identity atomic.Value
			w.tg.while("getChatMember", func() {
				if c.reopened {
					identity.Store(w.reopened(memberID))
				} else if err := w.st.Erase(context.Background(), memberID, revocationKeyOf(memberID), w.clock); err != nil {
					t.Errorf("Erase: %v", err)
				}
			})
			a := w.request("app/place", token, body, true)
			if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Fatalf("место, ждавшее Telegram при стирании: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
			}
			if strings.Contains(a.raw, `"session"`) || strings.Contains(a.raw, chatTitle) {
				t.Fatalf("отказ несёт сессию или беседу: %s", a.raw)
			}
			if len(w.tg.take("getChatMember")) != 1 {
				t.Fatal("Telegram о членстве не спрошен: чередования не было")
			}
			if c.reopened {
				w.newcomer(c.name, memberID, identity.Load().(string))
			} else if w.known(memberID) || w.visits(memberID) != 0 {
				t.Fatalf("стёртый человек в учёте — %v, посещений %d", w.known(memberID), w.visits(memberID))
			}
			if journal := w.log.String(); !strings.Contains(journal, `"reason":"`+erasedReason+`"`) ||
				strings.Contains(journal, "сбой учёта") {
				t.Fatalf("журнал: %s", journal)
			}
			w.wantNoPeopleInLog([]int64{memberID}, token)
		})
	}
}

// slowBody — тело запроса, что идёт долго: перед первым чтением случается meanwhile — то, что произошло, пока
// картинка шла с телефона.
type slowBody struct {
	io.Reader
	once      sync.Once
	meanwhile func()
}

func (b *slowBody) Read(p []byte) (int, error) {
	b.once.Do(b.meanwhile)
	return b.Reader.Read(p)
}

func TestStaleEditAfterEraseAndReopen(t *testing.T) {
	// Ruling 23 (4), настоящее чередование: правка профиля принята (сессия ещё не отозвана), тело с картинкой идёт
	// долго — и за это время человек удалил данные на другом устройстве и открыл Cord заново. Отзыв проверяется ещё
	// раз, после тела: 401 TG_SESSION, и новому человеку не достаются ни прежняя картинка, ни прежняя «Невидимка».
	for name, body := range map[string]string{
		"своя картинка":            avatarBody("image/webp", tinyWebP),
		"возврат фото и невидимка": `{"avatar":null,"invisible":true}`,
		"невидимка":                `{"invisible":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			w.withPictures()
			token := w.hubSession(borisUser)
			w.photoCalls()
			w.later(time.Minute)
			var identity string
			slow := &slowBody{Reader: strings.NewReader(body), meanwhile: func() { identity = w.reopened(memberID) }}
			a := w.callFrom(http.MethodPatch, "app/me", token, slow)
			if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
				t.Fatalf("%d %s, ждали 401 TG_SESSION", a.status, a.raw)
			}
			if identity == "" {
				t.Fatal("тело не читалось: чередования не было")
			}
			w.newcomer(name, memberID, identity)
			if calls := w.photoCalls(); len(calls) != 0 {
				t.Fatalf("устаревшая правка спросила Telegram: %v", calls)
			}
		})
	}
	// Стирание без нового открытия, пока шло тело, — тоже мимо: человека нет, картинки без владельца не остаётся.
	w := newWorld(t)
	w.withPictures()
	anna := w.hubSession(annaUser)
	w.later(time.Minute)
	slow := &slowBody{Reader: strings.NewReader(avatarBody("image/webp", tinyWebP)), meanwhile: func() {
		if err := w.st.Erase(context.Background(), adminID, revocationKeyOf(adminID), w.clock); err != nil {
			t.Errorf("Erase: %v", err)
		}
	}}
	if a := w.callFrom(http.MethodPatch, "app/me", anna, slow); a.status != http.StatusUnauthorized ||
		a.code() != "TG_SESSION" {
		t.Fatalf("правка при стирании: %d %s", a.status, a.raw)
	}
	if all, _ := w.pictureRows(adminID); all != 0 || w.known(adminID) {
		t.Fatalf("после стирания: картинок %d, человек в учёте — %v", all, w.known(adminID))
	}
}

func TestStaleEraseDoesNotTouchReopenedPerson(t *testing.T) {
	// Настоящее чередование: «Удалить мои данные» ждёт ядро, а человек за это время удалил данные с другого
	// устройства и открыл Cord заново. Сессия запроса отозвана: 401 TG_SESSION, и новый человек не стёрт — отзыв
	// проверяется ещё раз перед стиранием.
	w := newWorld(t)
	token, _, pictures := w.settled()
	old := w.identity(memberID)
	w.later(time.Minute)
	var identity atomic.Value
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == forgetPath && identity.Load() == nil {
			identity.Store(w.reopened(memberID))
		}
		return 0, ""
	})
	a := w.call(http.MethodDelete, "app/me", token, "")
	if a.status != http.StatusUnauthorized || a.code() != "TG_SESSION" {
		t.Fatalf("удаление по отозванной сессии: %d %s, ждали 401 TG_SESSION", a.status, a.raw)
	}
	// Ядру ушла прежняя личность — та, что и так забыта; новая не тронута.
	calls := forgets(w.core.take())
	if len(calls) != 1 || canonical(calls[0].Raw) != `{"identity":"`+old+`"}` {
		t.Fatalf("запросы ядру: %+v", calls)
	}
	w.newcomer("после устаревшего удаления", memberID, identity.Load().(string))
	for _, key := range pictures {
		wantMissing(t, "прежняя картинка", fetch(w.api, http.MethodGet, key, personIP))
	}
	// Новая сессия нового человека удаляет его как положено.
	w.later(time.Minute)
	fresh := sessionAt(memberID, "", w.clock())
	w.core.respond(nil)
	if a := w.call(http.MethodDelete, "app/me", fresh, ""); a.status != http.StatusNoContent || w.known(memberID) {
		t.Fatalf("удаление нового человека: %d %s, в учёте — %v", a.status, a.raw, w.known(memberID))
	}
}

func TestEraseSurvivesClosedMiniApp(t *testing.T) {
	// Человек нажал «Удалить мои данные» и закрыл Mini App, не дождавшись ответа: ядро личность уже забыло — учёт
	// догоняет, стирание доводится до конца.
	w := newWorld(t)
	token, _, pictures := w.settled()
	ctx, cancel := context.WithCancel(t.Context())
	w.core.respond(func(c coreCall) (int, string) {
		if c.Path == forgetPath {
			cancel()
		}
		return 0, ""
	})
	r := httptest.NewRequest(http.MethodDelete, Prefix+"app/me", nil).WithContext(ctx)
	r.Header.Set("Authorization", token)
	r.Header.Set("X-Internal-Secret", secret)
	r.Header.Set("X-Real-IP", personIP)
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, r)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("удаление при закрытом Mini App: %d %s, ждали 204", rec.Code, rec.Body)
	}
	w.wantErased("Mini App закрыт", pictures)
}

func TestMeBeforeBackend(t *testing.T) {
	// Служба не готова (бота или базы нет) — 503 TG_OFF на всех трёх ручках профиля.
	a := newAPI(t, "", false)
	for _, method := range []string{http.MethodGet, http.MethodPatch, http.MethodDelete} {
		rec, problem := call(t, a, method, Prefix+"app/me", "Authorization: Session "+sessionFor(webapp.Session{
			UserID: adminID, Exp: now.Add(time.Hour), Origin: now}))
		if rec.Code != http.StatusServiceUnavailable || problem.Code != "TG_OFF" {
			t.Errorf("%s: %d %s, ждали 503 TG_OFF", method, rec.Code, rec.Body)
		}
	}
}
