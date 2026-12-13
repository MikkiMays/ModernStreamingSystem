package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// «Картинки» тестов: служба отдаёт байты как есть, содержимое ей не важно.
var (
	jpegBytes = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01}
	pngBytes  = []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}
	webpBytes = []byte{'R', 'I', 'F', 'F', 0, 0, 0, 0, 'W', 'E', 'B', 'P'}
)

// unknownKey — ключ по образцу, которого в базе нет.
const unknownKey = "BBBBBBBBBBBBBBBBBBBBBB"

// picture кладёт картинку в базу службы и возвращает её ключ.
func (w *world) picture(kind, ref, stamp, contentType string, data []byte) string {
	w.t.Helper()
	key, err := w.st.PutMedia(w.t.Context(), store.Media{Kind: kind, Ref: ref, Stamp: stamp,
		ContentType: contentType, Bytes: data})
	if err != nil {
		w.t.Fatalf("PutMedia: %v", err)
	}
	return key
}

// fetch — запрос картинки по пути после `media/` (как его шлёт браузер: без опознания) через шлюз с адреса ip; ip
// пуст — мимо шлюза.
func fetch(h http.Handler, method, key, ip string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, Prefix+"media/"+key, nil)
	if ip != "" {
		r.Header.Set("X-Internal-Secret", secret)
		r.Header.Set("X-Real-IP", ip)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

// wantPicture — ответ с картинкой: 200 и ровно шесть заголовков; тело проверяет вызывающий.
func wantPicture(t *testing.T, name string, rec *httptest.ResponseRecorder, contentType string, length int) {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("%s: %d %s, ждали 200", name, rec.Code, rec.Body)
	}
	want := map[string]string{
		"Content-Type":                 contentType,
		"Content-Length":               strconv.Itoa(length),
		"Cache-Control":                "private, max-age=604800, immutable",
		"X-Content-Type-Options":       "nosniff",
		"Content-Security-Policy":      "default-src 'none'; sandbox",
		"Cross-Origin-Resource-Policy": "same-origin",
	}
	header := rec.Header()
	for field, value := range want {
		if got := header.Values(field); len(got) != 1 || got[0] != value {
			t.Errorf("%s: %s = %q, ждали %q", name, field, got, value)
		}
	}
	if len(header) != len(want) {
		t.Errorf("%s: заголовки %v, ждали ровно %d", name, header, len(want))
	}
}

// wantMissing — ответ «картинки нет»: 404 без тела, не кэшируется.
func wantMissing(t *testing.T, name string, rec *httptest.ResponseRecorder) {
	t.Helper()
	if rec.Code != http.StatusNotFound || rec.Body.Len() != 0 {
		t.Fatalf("%s: %d %q, ждали 404 без тела", name, rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("%s: Cache-Control %q, ждали no-store", name, got)
	}
	if got := rec.Header().Get("Content-Type"); got != "" {
		t.Errorf("%s: Content-Type %q у ответа без тела", name, got)
	}
}

func TestMediaPath(t *testing.T) {
	if got := MediaPath("AAAAAAAAAAAAAAAAAAAAAA"); got != "/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAA" {
		t.Fatalf("MediaPath = %q", got)
	}
	// Картинки нет — адреса нет: в снимок встречи не уходит путь без ключа.
	if got := MediaPath(""); got != "" {
		t.Fatalf("MediaPath без ключа = %q, ждали пусто", got)
	}
}

func TestMediaServesBytes(t *testing.T) {
	w := newWorld(t)
	person := strconv.FormatInt(adminID, 10)
	key := w.picture(store.MediaPerson, person, "AQADstamp1", "image/jpeg", jpegBytes)
	journal := w.log.String()

	// Браузер приходит без опознания: адрес с ключом — и есть доступ.
	got := fetch(w.api, http.MethodGet, key, personIP)
	wantPicture(t, "GET", got, "image/jpeg", len(jpegBytes))
	if !bytes.Equal(got.Body.Bytes(), jpegBytes) {
		t.Fatalf("GET: тело %x, ждали %x", got.Body.Bytes(), jpegBytes)
	}
	head := fetch(w.api, http.MethodHead, key, personIP)
	wantPicture(t, "HEAD", head, "image/jpeg", len(jpegBytes))
	if head.Body.Len() != 0 {
		t.Fatalf("HEAD: тело %d байт, ждали без тела", head.Body.Len())
	}
	// Мимо шлюза (петля) — так же: адрес человека отдаче не нужен.
	direct := fetch(w.api, http.MethodGet, key, "")
	wantPicture(t, "мимо шлюза", direct, "image/jpeg", len(jpegBytes))

	// Тип — из строки, а не по виду: свой аватар человека (шаг 5) — webp или png.
	for contentType, data := range map[string][]byte{"image/png": pngBytes, "image/webp": webpBytes} {
		own := w.picture(store.MediaPerson, person, "own:"+contentType, contentType, data)
		rec := fetch(w.api, http.MethodGet, own, personIP)
		wantPicture(t, contentType, rec, contentType, len(data))
		if !bytes.Equal(rec.Body.Bytes(), data) {
			t.Fatalf("%s: тело %x, ждали %x", contentType, rec.Body.Bytes(), data)
		}
	}
	for kind, ref := range map[string]string{store.MediaChat: strconv.FormatInt(chatID, 10),
		store.MediaEmoji: "5368324170671202286"} {
		other := w.picture(kind, ref, "AQAD"+kind, "image/webp", webpBytes)
		wantPicture(t, kind, fetch(w.api, http.MethodGet, other, personIP), "image/webp", len(webpBytes))
	}

	// Удачная отдача в журнал не пишется: в строке был бы или ключ, или шум на каждую плитку каждого участника.
	if after := w.log.String(); after != journal {
		t.Fatalf("отдача картинки написала в журнал: %s", strings.TrimPrefix(after, journal))
	}
	// Картинку только читают.
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		if rec := fetch(w.api, method, key, personIP); rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("%s: %d, ждали 405", method, rec.Code)
		}
	}
}

func TestMediaUnknownKey(t *testing.T) {
	w := newWorld(t)
	key := w.picture(store.MediaChat, strconv.FormatInt(chatID, 10), "AQADstamp1", "image/jpeg", jpegBytes)
	misses := map[string]string{
		"неизвестный":          unknownKey,
		"21 знак":              key[:21],
		"23 знака":             key + "A",
		"точки":                "%2e%2e",
		"точки вместо знаков":  key[:20] + "..",
		"знак не из base64url": key[:21] + "+",
		"кириллица":            "%D0%BA%D0%BB%D1%8E%D1%87",
		"ключ с пробелом":      key[:21] + "%20",
		"ключ с хвостом":       key + "%0A",
	}
	// Промах до предела — уровнем Debug: в журнале уровня Info его нет (на экране хаба картинок десятки, а после «Удалить
	// мои данные» промахи обычны; перебор ключей журнал видит первым отказом предела — ниже).
	quiet := w.log.String()
	for name, path := range misses {
		wantMissing(t, name, fetch(w.api, http.MethodGet, path, personIP))
	}
	wantMissing(t, "HEAD", fetch(w.api, http.MethodHead, unknownKey, personIP))
	if after := w.log.String(); after != quiet {
		t.Fatalf("промах до предела записан уровнем Info: %s", strings.TrimPrefix(after, quiet))
	}
	// Сырой `..` до обработчика не доходит: маршрутизатор Go отвечает переадресацией на путь без точек (а шлюз такие
	// пути отвергает сам, 400) — картинки в ответе нет.
	if rec := fetch(w.api, http.MethodGet, "..", personIP); rec.Code == http.StatusOK ||
		bytes.Contains(rec.Body.Bytes(), jpegBytes) {
		t.Fatalf("сырой ..: %d %q, ждали не картинку", rec.Code, rec.Body)
	}

	// Перебор ключей — в счёт своего предела промахов (Ruling 7): 120 промахов с адреса за 10 минут, 121-й — 429.
	// Выше их уже len(misses) и HEAD; сырой `..` обработчик не видел.
	for i := len(misses) + 1; i < mediaMissesPerIP; i++ {
		wantMissing(t, "промах "+strconv.Itoa(i+1), fetch(w.api, http.MethodGet, unknownKey, personIP))
	}
	over := fetch(w.api, http.MethodGet, unknownKey, personIP)
	var p problem
	_ = json.Unmarshal(over.Body.Bytes(), &p)
	if over.Code != http.StatusTooManyRequests || p.Code != "TG_RATE_LIMIT" ||
		over.Header().Get("Retry-After") == "" || over.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("121-й промах: %d %+v %v, ждали 429 TG_RATE_LIMIT с Retry-After и no-store", over.Code, p,
			over.Header())
	}
	// Предел — на промахи, а не на картинки: настоящая отдаётся и дальше, а с другого адреса промах — снова 404.
	if rec := fetch(w.api, http.MethodGet, key, personIP); rec.Code != http.StatusOK ||
		!bytes.Equal(rec.Body.Bytes(), jpegBytes) {
		t.Fatalf("картинка после предела промахов: %d, ждали 200", rec.Code)
	}
	wantMissing(t, "другой адрес", fetch(w.api, http.MethodGet, unknownKey, "198.51.100.9"))
	// Корзина промахов — своя, не та, что у отказов без опознания (initData, сессия): на экране хаба картинок десятки,
	// и после «Удалить мои данные» промахи обычны — они не запирают человеку (и всем за его NAT) вход в Mini App.
	if a := w.request("app/session", "tma garbage", "", true); a.status != http.StatusUnauthorized ||
		a.code() != "TG_INIT_DATA" {
		t.Fatalf("отказ без опознания после 120 промахов: %d %s, ждали 401 TG_INIT_DATA", a.status, a.raw)
	}
	// И наоборот: отказы без опознания предела промахов не тратят. Один отказ с этого адреса уже был.
	for i := 1; i < strangersPerIP; i++ {
		if a := w.request("app/session", "tma garbage", "", true); a.status != http.StatusUnauthorized {
			t.Fatalf("отказ без опознания %d: %d %s, ждали 401", i+1, a.status, a.raw)
		}
	}
	if a := w.request("app/session", "tma garbage", "", true); a.status != http.StatusTooManyRequests {
		t.Fatalf("31-й отказ без опознания: %d %s, ждали 429", a.status, a.raw)
	}
	other := "2001:db8:1:2::7"
	wantMissing(t, "адрес IPv6", fetch(w.api, http.MethodGet, unknownKey, other))
	// У IPv6 корзина промахов — на сеть /64, как у отказов без опознания (SEC-006).
	for i := 1; i < mediaMissesPerIP; i++ {
		wantMissing(t, "промах IPv6 "+strconv.Itoa(i+1), fetch(w.api, http.MethodGet, unknownKey, other))
	}
	if rec := fetch(w.api, http.MethodGet, unknownKey, "2001:db8:1:2:ffff::1"); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("121-й промах из той же сети /64: %d, ждали 429", rec.Code)
	}
	wantMissing(t, "соседняя сеть /64", fetch(w.api, http.MethodGet, unknownKey, "2001:db8:1:3::7"))

	// Промах в журнале — без ключа: ни того, что спросили, ни настоящего. Перебор виден отказом предела.
	journal := w.log.String()
	if !strings.Contains(journal, `"action":"media"`) || !strings.Contains(journal, refuseRateLimit.Code) {
		t.Fatalf("перебор ключей не виден в журнале: %s", journal)
	}
	for name, leak := range map[string]string{"ключ промаха": unknownKey, "ключ картинки": key,
		"начало ключа": key[:20]} {
		if strings.Contains(journal, leak) {
			t.Errorf("в журнале %s: %s", name, journal)
		}
	}
}

func TestMediaReplacedStillServed(t *testing.T) {
	// Review Focus 2: идущая встреча держит в снимке адрес прежней картинки. Пока её не вычистили, адрес отдаёт её
	// саму; вычистили — 404 без тела (веб показывает инициалы), а не чужую или битую картинку.
	w := newWorld(t)
	person := strconv.FormatInt(adminID, 10)
	old := w.picture(store.MediaPerson, person, "AQADstamp1", "image/jpeg", jpegBytes)
	fresh := w.picture(store.MediaPerson, person, "AQADstamp2", "image/png", pngBytes)

	rec := fetch(w.api, http.MethodGet, old, personIP)
	wantPicture(t, "заменённая", rec, "image/jpeg", len(jpegBytes))
	if !bytes.Equal(rec.Body.Bytes(), jpegBytes) {
		t.Fatalf("заменённая: тело %x, ждали прежнюю картинку", rec.Body.Bytes())
	}
	rec = fetch(w.api, http.MethodGet, fresh, personIP)
	wantPicture(t, "новая", rec, "image/png", len(pngBytes))

	// Фото сняли вовсе — адрес жив до чистки.
	if err := w.st.DropMedia(t.Context(), store.MediaPerson, person); err != nil {
		t.Fatal(err)
	}
	rec = fetch(w.api, http.MethodGet, fresh, personIP)
	wantPicture(t, "снятая", rec, "image/png", len(pngBytes))

	// Прошло больше 7 суток: чистка унесла обе — по прежним адресам 404 без тела и без кэша.
	dbExec(t, w.address, "UPDATE telegram.media SET replaced_at = now() - interval '8 days'")
	pruned, err := w.st.PruneMedia(t.Context(), time.Now().Add(-store.MediaKeep))
	if err != nil || pruned != 2 {
		t.Fatalf("PruneMedia = %d, %v; ждали 2", pruned, err)
	}
	wantMissing(t, "вычищенная", fetch(w.api, http.MethodGet, old, personIP))
	wantMissing(t, "вычищенная снятая", fetch(w.api, http.MethodGet, fresh, personIP))
}

func TestMediaBeforeBackend(t *testing.T) {
	// Нет базы или токена — Backend'а нет: 503 TG_OFF, и ответ не кэшируется (картинка появится, когда служба встанет).
	for name, a := range map[string]*API{
		"нет токена":  newAPI(t, "", true),
		"нет базы":    newAPI(t, webapptest.Token, false),
		"после Close": func() *API { a := newAPI(t, webapptest.Token, true); a.Attach(nil); return a }(),
	} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			rec := fetch(a, method, unknownKey, personIP)
			if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Cache-Control") != "no-store" {
				t.Errorf("%s, %s: %d %v, ждали 503 и no-store", name, method, rec.Code, rec.Header())
			}
			var p problem
			_ = json.Unmarshal(rec.Body.Bytes(), &p)
			if method == http.MethodGet && p.Code != "TG_OFF" {
				t.Errorf("%s: %+v, ждали TG_OFF", name, p)
			}
		}
	}

	// База перестала отвечать — тоже TG_OFF, а не 404: «картинки нет» клиент запомнил бы до следующего входа.
	w := newWorld(t)
	key := w.picture(store.MediaChat, strconv.FormatInt(chatID, 10), "AQADstamp1", "image/jpeg", jpegBytes)
	w.st.Close()
	rec := fetch(w.api, http.MethodGet, key, personIP)
	var p problem
	_ = json.Unmarshal(rec.Body.Bytes(), &p)
	if rec.Code != http.StatusServiceUnavailable || p.Code != "TG_OFF" ||
		rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("база закрыта: %d %+v %v, ждали 503 TG_OFF и no-store", rec.Code, p, rec.Header())
	}
	if journal := w.log.String(); strings.Contains(journal, key) {
		t.Fatalf("в журнале сбоя ключ картинки: %s", journal)
	}
}
