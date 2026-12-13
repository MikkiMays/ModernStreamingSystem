package api

// Картинки Telegram со своего домена (шаг 4а): фото людей и бесед, эмодзи тем, что служба положила в свою базу
// (store.PutMedia). Браузер берёт их обычным `<img>`, без опознания: адрес с ключом — и есть доступ, ключ случайный
// (16 байт) и у каждой новой картинки новый. Поэтому по адресу всегда одни и те же байты (`immutable`), а ключ не
// попадает в журнал.

import (
	"net/http"
	"regexp"
	"strconv"
)

// mediaKeyShape — вид ключа картинки: 22 знака base64url (store: 16 случайных байт).
var mediaKeyShape = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// MediaPath — адрес картинки по её ключу на домене Cord: его служба кладёт в снимок встречи и в ответы Mini App.
// Пустой ключ (картинки нет) — пустая строка.
func MediaPath(key string) string {
	if key == "" {
		return ""
	}
	return Prefix + "media/" + key
}

// media — `GET` и `HEAD /api/v1/telegram/media/{key}`: байты картинки с типом из её строки; заменённая отдаётся тоже,
// пока её не вычистили (идущая встреча держит прежний адрес в снимке). Ключ не по образцу или картинки нет — 404 без
// тела: веб показывает инициалы. Удачная отдача в журнал не пишется — это каждая плитка каждого участника.
//
// Хранимое — чужие байты, а отдаёт их домен Cord, поэтому: тип — только из строки (в базе их три, все растровые) и
// без угадывания браузером (`nosniff`); открытая как документ картинка ничего не исполняет и не грузит
// (`Content-Security-Policy: default-src 'none'; sandbox`); встроить её может только сам Cord
// (`Cross-Origin-Resource-Policy: same-origin`).
func (a *API) media(w http.ResponseWriter, r *http.Request) {
	const action = "media"
	// Всё, кроме самой картинки, — не для кэша: «картинки нет» и «служба не готова» могут смениться через секунду.
	w.Header().Set("Cache-Control", "no-store")
	b, ok := a.ready(w, r, action)
	if !ok {
		return
	}
	key := r.PathValue("key")
	if !mediaKeyShape.MatchString(key) {
		a.mediaMissing(w, r, action, "ключ не по образцу")
		return
	}
	contentType, data, found, err := b.Store.MediaByKey(r.Context(), key)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	if !found {
		a.mediaMissing(w, r, action, "картинки нет")
		return
	}
	header := w.Header()
	header.Set("Content-Type", contentType)
	header.Set("Content-Length", strconv.Itoa(len(data)))
	// Ключ у каждой новой картинки новый — по этому адресу всегда одни и те же байты (`immutable`). Но хранит их только
	// браузер (`private`): общий кэш перед продуктом (Cloudflare) держал бы чужое фото и после «Удалить мои данные»
	// (шаг 5). Срок — 7 суток, столько же служба отдаёт заменённую (store.MediaKeep): дольше браузеру и не нужно.
	header.Set("Cache-Control", "private, max-age=604800, immutable")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	header.Set("Cross-Origin-Resource-Policy", "same-origin")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		// Ошибка записи — клиент ушёл: сказать ему больше нечего.
		_, _ = w.Write(data)
	}
}

// mediaMissing — картинки по такому адресу нет: 404 без тела. Промах — в счёт своего предела по адресу человека, у
// IPv6 — по его сети /64 (mediaMissesPerIP): перебор ключей им ограничен, а корзину отказов без опознания промахи не
// тратят (шаг 5: картинок на экране хаба десятки — пределы у api.go). За пределом — TG_RATE_LIMIT. В журнал — причина,
// без ключа, уровнем Debug: после «Удалить мои данные» и смены фото промахи обычны и идут с каждого экрана хаба, а
// перебор ключей журнал и так видит — первым отказом предела (уровень Info).
func (a *API) mediaMissing(w http.ResponseWriter, r *http.Request, action, reason string) {
	if !a.within(w, a.mediaMisses, "ip:"+network(a.ClientIP(r)), action, "") {
		return
	}
	a.log.Debug("Mini App: отказ", "action", action, "status", http.StatusNotFound, "reason", reason)
	w.WriteHeader(http.StatusNotFound)
}
