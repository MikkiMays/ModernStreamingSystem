package api

// Профиль Mini App (шаг 5, spec §7.8 и §7.10): `GET app/me` — имя, номер Cord, картинка и «Невидимка»; `PATCH
// app/me` — «Невидимка» и свой аватар; `DELETE app/me` — «Удалить мои данные». Все три — по сессии; место сессии не
// важно: профиль у человека один.
//
// Наружу не выходят номер человека в Telegram, личность и её хэш. В журнале — действие и код отказа: ни data URI
// аватара, ни личности, ни ключа и отпечатка картинки, ни номера Cord.
//
// Решение (свой аватар — в хранилище картинок, 320 px): картинка во встрече — адрес службы (шаг 4а), поэтому свой
// аватар — квадрат до 320 px и до 40 КиБ, как копия фото Telegram; тело запроса — в пределе 64 КиБ шлюза. Цена ошибки
// — служба не пересчитывает картинку и верит размеру из браузера в пределах 2048 px (pictures.Sniff): крупная по
// сторонам, но лёгкая картинка отдаётся как есть.
//
// Решение (порядок удаления): сначала ядро, потом учёт — если ядро недоступно, человек видит «не получилось» и ничего
// не потеряно; обратный порядок оставил бы сидящего во встрече «призрака», которого уже нечем вывести. Картинки,
// отзыв и сам человек стираются одной транзакцией (store.Erase): на полпути стирание не останавливается. Цена ошибки
// — второе устройство человека, вошедшее во встречу между ядром и учётом (доли секунды), останется в ней до выхода.
//
// Решение (имя — только чтение): «Имя во встречах» показывается, не правится — имя встречи беседы берётся из
// Telegram. Цена ошибки — человеку, чьё имя Telegram ядро не принимает, профиль показывает имя Telegram, а во встрече
// он под запасным.

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/pictures"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

const (
	// avatarURIMax — длиннее data URI своего аватара не принимается (знаков; у веба — тот же предел,
	// `hubAvatarLimits.maxLength`).
	avatarURIMax = 52000
	// avatarMax — больше байт в своём аватаре не бывает: 40 КиБ, как копия фото Telegram в размере 320 px. При
	// avatarURIMax до него не дойти (52 000 знаков — меньше 39 000 байт): предел байт держит картинку, если предел
	// знаков когда-нибудь поднимут.
	avatarMax = 40 << 10
	// forgetTries — столько раз служба просит ядро забыть личность, пока оно не отвечает по существу.
	forgetTries = 3
	// eraseWork — срок удаления данных после того, как человек нажал: оно доводится до конца, даже если Mini App
	// закрыли (ядро личность уже забыло — учёт должен догнать), но не дольше. Три запроса к ядру по 8 с и стирание —
	// и меньше срока ответа сервера службы (45 с): ответ человеку успевает уйти.
	eraseWork = 40 * time.Second
)

// meAnswer — ответ `GET` и `PATCH app/me` (веб — `TelegramMe`): имя во встречах, @username (null — его нет), адрес
// картинки со своего домена (MediaPath; null — картинки нет), своя ли она (выбрана в Cord, а не фото Telegram), номер
// Cord (`#CORD-` и не меньше пяти цифр) и «Невидимка».
type meAnswer struct {
	Name      string  `json:"name"`
	Username  *string `json:"username"`
	Avatar    *string `json:"avatar"`
	AvatarOwn bool    `json:"avatarOwn"`
	CordNo    string  `json:"cordNo"`
	Invisible bool    `json:"invisible"`
}

// meOf — профиль из учёта, как его видит веб.
func meOf(p store.Profile) meAnswer {
	return meAnswer{Name: participantName(p.FirstName, p.LastName), Username: optional(p.Username),
		Avatar: optional(MediaPath(p.Picture.Key)), AvatarOwn: strings.HasPrefix(p.Picture.Stamp, store.MediaOwn),
		CordNo: fmt.Sprintf("#CORD-%05d", p.CordNo), Invisible: p.Invisible}
}

// profileOf — профиль человека из учёта (store.Profile: первый спрос присваивает номер Cord). Профиля нет — человек
// стёрт или Cord ещё не открывал: отказ gone — TG_SESSION у Mini App (он переспросит сессию по initData),
// TG_WEB_SESSION у сайта (он тихо станет «не вошёл»). Учёт не ответил — TG_OFF.
func (a *API) profileOf(w http.ResponseWriter, ctx context.Context, b *Backend, action string,
	userID int64, gone Refusal) (store.Profile, bool) {
	profile, found, err := b.Store.Profile(ctx, userID)
	if err != nil {
		a.failed(w, action, "", err)
		return store.Profile{}, false
	}
	if !found {
		a.refusedAt(w, action, "", gone, "личности нет")
		return store.Profile{}, false
	}
	return profile, true
}

// me — `GET app/me`: профиль человека. Ответ не кэшируется. Предел — общий с опросом хаба (hubs): профиль открывают
// с того же экрана. Только учёт: Telegram ручка не зовёт — картинка та, что уже лежит (её освежает сессия). Удачный
// ответ пишется в журнал уровнем Debug, как опрос хаба.
func (a *API) me(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	a.profile(w, r, b, "me", s.UserID, refuseSession)
}

// profile — ответ профиля человека userID для действия action: Mini App (`GET app/me`) и сайта (`GET web/me`, web.go) —
// один и тот же, в одном пределе опросов; gone — чем отказать, если профиля нет (profileOf).
func (a *API) profile(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64, gone Refusal) {
	w.Header().Set("Cache-Control", "no-store")
	if !a.within(w, a.hubs, personKey(userID), action, "") {
		return
	}
	profile, ok := a.profileOf(w, r.Context(), b, action, userID, gone)
	if !ok {
		return
	}
	a.log.Debug(journal(action), "action", action, "place", "")
	writeJSON(w, http.StatusOK, meOf(profile))
}

// editMe — `PATCH app/me` `{invisible?, avatar?}`: правка профиля; ответ — профиль после неё, как у `GET`. Поля нет —
// оно не трогается; `invisible: null` — как нет поля.
//
//   - `invisible` — «Невидимка»: человека нет среди лиц и в числе идущих встреч хаба и в «где сейчас» у друзей.
//   - `avatar` — строка: своя картинка (ownAvatar) ложится в хранилище картинок с отпечатком `own:` и номером
//     содержимого — та же картинка дважды остаётся под тем же адресом; фото Telegram её больше не заменяет, и во
//     встречу идёт она (вход шлёт ядру адрес действующей картинки).
//   - `avatar: null` — вернуть фото из Telegram: своя картинка снимается (store.DropMediaIf по её отпечатку — другую,
//     поставленную тем временем, запрос не снимет), сверка фото сбрасывается, и фото спрашивается у Telegram
//     (Pictures.Person: ждёт не дольше pictures.FirstWait) — в ответе оно или null. Картинка и так из Telegram — она
//     не снимается (её адрес остаётся прежним), а только сверяется с Telegram заново.
//
// Порядок: предел правок — до тела (SEC-004); тело и аватар — отказ INVALID_REQUEST до учёта; отзыв сессии ещё раз
// (ниже); профиль — у человека без личности правок нет (TG_SESSION); предел смен аватара — его тратит только
// принятая картинка или возврат фото; аватар; «Невидимка».
//
// Отзыв проверяется второй раз, после тела (Ruling 23): обёртка проверила его до чтения тела, а картинка с телефона
// идёт секунды. Человек за это время удалил данные и открыл Cord заново — он новый, и ни прежняя картинка, ни
// прежняя «Невидимка» ему не достаются: TG_SESSION без записи. Цена остатка — проверка и запись не одна транзакция:
// чтобы запись прошла мимо, удаление и новое открытие Cord должны оба уложиться между ними (доли миллисекунды).
func (a *API) editMe(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	a.editProfile(w, r, b, "me-edit", s.UserID, a.bySession(s), true)
}

// editProfile — правка профиля человека userID для действия action: Mini App (`PATCH app/me`) и сайта (`PATCH
// web/me`, account.go) — в одном пределе правок. by — чем человек доказал себя: по его моменту второй раз сверяется
// отзыв, его отказом отвечают стёртому (TG_SESSION у Mini App, TG_WEB_SESSION у сайта). avatars — правится ли аватар:
// с сайта — нет (свой аватар с сайта — вне шага 6, он меняется в Mini App): тело с полем `avatar` — INVALID_REQUEST
// без записи.
func (a *API) editProfile(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64, by proof,
	avatars bool) {
	w.Header().Set("Cache-Control", "no-store")
	if !a.within(w, a.meEdits, personKey(userID), action, "") {
		return
	}
	var body struct {
		Invisible *bool           `json:"invisible"`
		Avatar    json.RawMessage `json:"avatar"`
	}
	if !decodeBody(r, &body) {
		a.refusedAt(w, action, "", refuseInvalid, "тело не разобрано")
		return
	}
	if !avatars && len(body.Avatar) != 0 {
		a.refusedAt(w, action, "", refuseInvalid, "аватар с сайта не правится")
		return
	}
	change, reason := avatarChange(body.Avatar)
	if reason != "" {
		a.refusedAt(w, action, "", refuseInvalid, reason)
		return
	}
	if !a.unrevoked(w, r, b, action, userID, by.issue.At, by.refused, "сессия отозвана") {
		return
	}
	ctx := r.Context()
	profile, ok := a.profileOf(w, ctx, b, action, userID, by.refused)
	if !ok {
		return
	}
	if change.touched() && !a.within(w, a.meAvatars, personKey(userID), action, "") {
		return
	}
	ref := strconv.FormatInt(userID, 10)
	switch {
	case change.picture != nil:
		picture := *change.picture
		picture.Kind, picture.Ref = store.MediaPerson, ref
		_, err := b.Store.PutMedia(ctx, picture)
		if errors.Is(err, store.ErrNoPerson) {
			// Человека стёрли между профилем и записью: картинка без владельца не остаётся (store.PutMedia).
			a.refusedAt(w, action, "", by.refused, "личности нет")
			return
		}
		if err != nil {
			a.failed(w, action, "", err)
			return
		}
	case change.reset:
		if strings.HasPrefix(profile.Picture.Stamp, store.MediaOwn) {
			if _, err := b.Store.DropMediaIf(ctx, store.MediaPerson, ref, profile.Picture.Stamp); err != nil {
				a.failed(w, action, "", err)
				return
			}
		}
		if err := b.Store.PhotoChecked(ctx, userID, time.Time{}); err != nil {
			a.failed(w, action, "", err)
			return
		}
		if b.Pictures != nil {
			b.Pictures.Person(ctx, userID)
		}
	}
	if body.Invisible != nil {
		if err := b.Store.SetInvisible(ctx, userID, *body.Invisible); err != nil {
			a.failed(w, action, "", err)
			return
		}
	}
	if profile, ok = a.profileOf(w, ctx, b, action, userID, by.refused); !ok {
		return
	}
	a.log.Info(journal(action), "action", action, "place", "")
	writeJSON(w, http.StatusOK, meOf(profile))
}

// avatarEdit — что правка делает с аватаром: ничего (поля нет), своя картинка (picture — без владельца: его ставит
// обработчик) или возврат фото Telegram (reset).
type avatarEdit struct {
	picture *store.Media
	reset   bool
}

// touched — правка меняет аватар.
func (e avatarEdit) touched() bool { return e.picture != nil || e.reset }

// avatarChange — поле `avatar` тела правки: нет поля — ничего; null — возврат фото Telegram; строка — своя картинка
// (ownAvatar). Не строка и не null или негодная картинка — причина отказа словами (в журнал; без самой строки).
func avatarChange(raw json.RawMessage) (edit avatarEdit, refusal string) {
	if len(raw) == 0 {
		return avatarEdit{}, ""
	}
	if string(raw) == "null" {
		return avatarEdit{reset: true}, ""
	}
	var uri string
	if raw[0] != '"' || json.Unmarshal(raw, &uri) != nil {
		return avatarEdit{}, "аватар — не строка"
	}
	picture, refusal := ownAvatar(uri)
	if refusal != "" {
		return avatarEdit{}, refusal
	}
	return avatarEdit{picture: &picture}, ""
}

// ownAvatar — своя картинка человека из data URI: `data:image/(webp|jpeg|png);base64,…` не длиннее avatarURIMax
// знаков; после разбора — не больше avatarMax байт, и это картинка названного вида со сторонами до 2048
// (pictures.Sniff: вид — по байтам, а не по словам браузера; SVG, GIF и анимация — не картинка). Отпечаток — `own:` и
// первые 16 знаков hex SHA-256 байтов. Иначе — причина отказа словами.
func ownAvatar(uri string) (picture store.Media, refusal string) {
	if len(uri) > avatarURIMax {
		return store.Media{}, "аватар длиннее предела"
	}
	rest, ok := strings.CutPrefix(uri, "data:")
	if !ok {
		return store.Media{}, "аватар — не data URI"
	}
	contentType, payload, ok := strings.Cut(rest, ";base64,")
	if !ok {
		return store.Media{}, "аватар — не data URI"
	}
	switch contentType {
	case "image/webp", "image/jpeg", "image/png":
	default:
		return store.Media{}, "аватар — не WebP, JPEG или PNG"
	}
	data, err := base64.StdEncoding.Strict().DecodeString(payload)
	if err != nil {
		return store.Media{}, "аватар — не base64"
	}
	if len(data) > avatarMax {
		return store.Media{}, "аватар больше предела"
	}
	if sniffed, ok := pictures.Sniff(data); !ok || sniffed != contentType {
		return store.Media{}, "аватар — не картинка названного вида"
	}
	sum := sha256.Sum256(data)
	return store.Media{Stamp: store.MediaOwn + hex.EncodeToString(sum[:])[:16], ContentType: contentType,
		Bytes: data}, ""
}

// eraseMe — `DELETE app/me`: «Удалить мои данные» (spec §7.10). Ответ — 204 без тела; с этого мига прежние сессии и
// initData человека не принимаются нигде, а открыв Cord заново, он новый: без друзей, бесед и «Невидимки».
//
// Порядок: предел попыток (3 в час — и неудачных: каждая стоит ядру до трёх запросов); личность человека; ядро
// забывает её (forget) — человек выходит из встреч, где сидит; ядро не забыло — TG_OFF, и в учёте не тронуто ничего;
// отзыв сессии ещё раз (ниже); стирание (store.Erase, часы — службы): картинки, отзыв и сам человек — одной
// транзакцией, каскад уносит посещения и друзей. Стирание сорвалось — TG_OFF, и транзакция откатилась целиком:
// повтор нажатия доводит дело (ядро на личность, которую уже забыло, отвечает тем же 204).
//
// Человека в учёте нет или у него нет личности (сессию без личности получает тот, кому хаб не открыт) — ядру
// забывать нечего: только стирание — отзыв и строка без личности, если она есть.
//
// Отзыв проверяется второй раз, перед стиранием: ядро могло отвечать секунды. Отозвана — человек за это время удалил
// данные с другого устройства, и стирать по этой сессии нечего: TG_SESSION. Без этой проверки запрос, начатый до
// чужого удаления, стёр бы и нового человека, если тот успел открыть Cord заново.
//
// После стирания ядро забывает личность ещё раз (волна правок А): между первым запросом и стиранием в ядро могла
// прийти новая связь этой личности — звезда на сайте или вход дверью беседы, чьи сессии проверку уже прошли. После
// стирания сессии человека отвергнуты, и связь может принести только запрос, что уже был в пути; забыть дважды — то
// же, что один раз. Ядро на второй запрос не ответило — только журнал: данные уже стёрты, и человеку — 204.
//
// Работа после нажатия идёт до конца и без Mini App (eraseWork): ядро личность уже забыло.
func (a *API) eraseMe(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	if a.eraseProfile(w, r, b, "erase", s.UserID, a.bySession(s)) {
		w.WriteHeader(http.StatusNoContent)
	}
}

// eraseProfile — «Удалить мои данные» человека userID для действия action: Mini App (`DELETE app/me`) и сайта (`DELETE
// web/me`, account.go) — в одном пределе попыток. by — чем человек доказал себя: по его моменту отзыв сверяется перед
// стиранием, его отказом отвечают отозванному. true — данные стёрты, и ответ `204` пишет вызвавший (сайт перед ним
// стирает cookie); false — отказ уже написан.
func (a *API) eraseProfile(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64,
	by proof) bool {
	w.Header().Set("Cache-Control", "no-store")
	if !a.within(w, a.meErases, personKey(userID), action, "") {
		return false
	}
	_, identity, found, err := b.Store.Identity(r.Context(), userID)
	if err != nil {
		a.failed(w, action, "", err)
		return false
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), eraseWork)
	defer cancel()
	if found {
		if err := a.forget(work, b, identity); err != nil {
			// Ошибки core.Forget — без личности, фразы ядра и адреса запроса.
			a.log.Warn(journal(action)+": ядро не забыло личность", "action", action, "code", refuseOff.Code,
				"place", "", "error", err.Error())
			refuse(w, refuseOff, 0)
			return false
		}
	}
	if !a.unrevoked(w, r.WithContext(work), b, action, userID, by.issue.At, by.refused, "сессия отозвана") {
		return false
	}
	if err := b.Store.Erase(work, userID, a.revocationKey(userID), a.now); err != nil {
		a.failed(w, action, "", err)
		return false
	}
	if found {
		if err := a.forget(work, b, identity); err != nil {
			a.log.Warn(journal(action)+": ядро не забыло личность после стирания", "action", action, "place", "",
				"error", err.Error())
		}
	}
	a.log.Info(journal(action), "action", action, "place", "")
	return true
}

// forget — ядро забывает личность identity (core.Forget: успех — только 204). Ядро не ответило по существу (обрыв,
// срок, 5xx без отказа, «занято» — uncertain) — повтор через retryPause, всего не больше forgetTries попыток: забыть
// дважды — то же, что один раз. Отказ по существу не повторяется: ядро до шага 5 этой двери не знает (404 без кода),
// и второй запрос ответит тем же.
func (a *API) forget(ctx context.Context, b *Backend, identity []byte) error {
	text := base64.RawURLEncoding.EncodeToString(identity)
	var err error
	for try := range forgetTries {
		if try > 0 {
			select {
			case <-time.After(a.retryPause):
			case <-ctx.Done():
				return err
			}
		}
		if err = b.Core.Forget(ctx, text); !uncertain(err) {
			return err
		}
	}
	return err
}
