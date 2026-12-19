package api

// Гостевые пропуски (шаг 4б, волна 2). Участник беседы в Mini App выдаёт пропуск во встречу своей беседы (`POST
// app/passes`) — ссылку `…/g#<пропуск>`: пропуск стоит во фрагменте и до шлюза, журналов и ботов предпросмотра не
// доходит. Гость открывает страницу: «что за пропуск» (`POST passes/look`) пропуск не забирает; забирает его первый
// нажавший «Войти гостем» (`POST passes/enter`) — за своим устройством: ключ гостя устройство выбирает само до первого
// запроса и шлёт с каждым входом, так что ответ, потерянный в пути, гостя не запирает, а второе устройство с той же
// ссылкой видит «Пропуск уже использован» без названия встречи. Выдавший и админ беседы видят пропуски (`GET
// app/passes`) и отзывают их (`DELETE app/passes/{id}`): отозванного гостя ядро выводит из встречи.
//
// В учёте — только хэши пропуска и ключа гостя (passHash, guestKeyHash) и личность гостя: её заводит служба при
// заборе, по ней ядро помнит гостя, наружу она не выходит. Ядро решает сам вход (`…/guest`): завершённую встречу гость
// не открывает, а в открытую заново после его входа пропуск не ведёт.
//
// В журнал — действие, код отказа, номер места и причина словами: ни пропуска, ни его номера и хэша, ни ключа гостя,
// ни личности, ни имён гостя и пригласившего.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Пределы пропусков (план — «Данные, пределы, сроки»; раздел 5 сверки). Суточные — в базе, под замком привязки
// (store.IssuePass): перезапуск службы их не обнуляет. Попытки выдать и отозвать — в памяти, на человека, до тела и
// до Telegram. Запросы гостя (`passes/*`) — на адрес (/64), до тела; промах (пропуска нет) — ещё и в счёт отказов без
// опознания адреса: перебор пропусков упирается в оба.
const (
	passesPerMember          = 10 // выданных пропусков на участника встречи за 24 часа
	passesPerMeeting         = 50 // выданных пропусков на встречу за 24 часа
	passTriesPerPerson       = 20 // попыток выдать пропуск на человека за 10 минут
	passRevokeTriesPerPerson = 20 // попыток отозвать пропуск на человека за 10 минут
	guestAsksPerIP           = 20 // запросов гостя (look и enter) на адрес за 10 минут
)

const (
	// passLimitRetryMax — больше Retry-After суточного предела не называет: экран зовёт «попробуйте позже», а не через
	// сутки.
	passLimitRetryMax = time.Hour
	// passBytes, passIDBytes — случайных байт в пропуске (22 знака base64url) и в его номере (16 знаков).
	passBytes, passIDBytes = 16, 12
	// guestPath — путь страницы гостя на сайте Cord: пропуск — во фрагменте адреса.
	guestPath = "/g"
	// guestClient — клиент входа гостя для ядра (`X-Cord-Client`): гость входит из браузера (Ruling 19).
	guestClient = "web"
	// Отказы двери гостя ядра (`TelegramController.enterAsGuest`).
	coreGuestPassEnded     = "GUEST_PASS_ENDED"
	coreGuestMeetingClosed = "GUEST_MEETING_CLOSED"
)

// Причины отказа гостю в журнале.
const (
	reasonPassEnded    = "пропуск закончен"
	reasonPassUnbound  = "встречу отвязали"
	reasonPassOverdue  = "срок первого входа вышел"
	reasonPassRoomGone = "встречи в ядре нет — привязка снята"
)

var (
	// passText — пропуск: 16 случайных байт в base64url без `=` (22 знака).
	passText = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
	// guestKeyText — ключ гостя: 32 байта в base64url без `=` (43 знака); его выбирает устройство гостя.
	guestKeyText = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	// passIDText — номер пропуска в списке: 12 случайных байт в base64url (16 знаков).
	passIDText = regexp.MustCompile(`^[A-Za-z0-9_-]{16}$`)
)

// passHash — хэш пропуска в учёте: SHA-256 строки `pass:` + пропуск. Пропуск — 128 случайных бит: по хэшу его не
// подобрать, и ключ хэшу не нужен.
func passHash(pass string) []byte {
	sum := sha256.Sum256([]byte("pass:" + pass))
	return sum[:]
}

// guestKeyHash — хэш ключа гостя в учёте: SHA-256 строки `guest-key:` + ключ.
func guestKeyHash(key string) []byte {
	sum := sha256.Sum256([]byte("guest-key:" + key))
	return sum[:]
}

// sameHash — хэши равны; сравнение — за постоянное время.
func sameHash(x, y []byte) bool { return subtle.ConstantTimeCompare(x, y) == 1 }

// random — n случайных байт (crypto/rand).
func random(n int) []byte {
	raw := make([]byte, n)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw)
	return raw
}

// guestPage — адрес страницы гостя по адресу Mini App miniAppURL (TELEGRAM_MINIAPP_URL): то же начало (`схема://узел`)
// и путь `/g` — стенд получает свой домен, а не зашитый. Адрес без схемы http(s) или узла — пусто: пропуска не
// выдаются.
func guestPage(miniAppURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(miniAppURL))
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
		return ""
	}
	return parsed.Scheme + "://" + parsed.Host + guestPath
}

// passAnswer — выданный пропуск: номер (по нему его отзывают), ссылка гостю и срок первого входа. Ссылку служба больше
// не покажет: в учёте — только хэш пропуска.
type passAnswer struct {
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// issuePass — `POST app/passes`: участник беседы выдаёт гостевой пропуск во встречу места сессии. Порядок: гости не
// выключены (TELEGRAM_GUESTS_OFF) и адрес страницы гостя известен — иначе TG_OFF; попытки — 20 на человека за 10
// минут, до тела; место и беседа; членство — из кэша, как у входа (участник или админ); у места есть встреча (иначе
// TG_NO_MEETING); личность выдавшего (имя во встрече — его же, им подписан билет гостя); выдача в учёт под суточными
// пределами (store.IssuePass: 10 на участника и 50 на встречу за 24 часа, под замком привязки) — за пределом
// TG_RATE_LIMIT с Retry-After не больше часа. Выдача идёт по сессии и проверяет её отзыв в той же транзакции: человек
// удалил данные, пока шёл запрос, — TG_SESSION без пропуска.
func (a *API) issuePass(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "pass"
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case a.guestsOff:
		a.refusedAt(w, action, s.PlaceID, refuseOff, "гостевые пропуски выключены")
		return
	case a.guestURL == "":
		a.refusedAt(w, action, s.PlaceID, refuseOff, "адрес страницы гостя не настроен")
		return
	}
	if !a.within(w, a.passTries, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	var body struct{}
	if !decodeBody(r, &body) {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
		return
	}
	ctx := r.Context()
	place, chat, ok := a.placeOf(w, ctx, b, action, s.PlaceID)
	if !ok {
		return
	}
	if _, ok := a.roleIn(w, ctx, b, action, place, chat, s.UserID, false); !ok {
		return
	}
	binding, bound, err := b.Store.ActiveBinding(ctx, place.ID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	if !bound {
		a.refusedAt(w, action, place.ID, refuseNoMeeting, "встречи у места нет")
		return
	}
	person, _, found, err := b.Store.Identity(ctx, s.UserID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	if !found {
		a.refusedAt(w, action, place.ID, refuseSession, "личности нет")
		return
	}
	pass := base64.RawURLEncoding.EncodeToString(random(passBytes))
	issued, err := b.Store.IssuePass(ctx, store.Pass{ID: base64.RawURLEncoding.EncodeToString(random(passIDBytes)),
		TokenHash: passHash(pass), BindingID: binding.ID, IssuedBy: s.UserID,
		Inviter: participantName(person.FirstName, person.LastName)}, passesPerMember, passesPerMeeting,
		store.Issue{UserKey: a.revocationKey(s.UserID), At: s.Origin})
	var limit store.ErrPassLimit
	switch {
	case errors.As(err, &limit):
		a.log.Info("Mini App: отказ", "action", action, "code", refuseRateLimit.Code, "place", place.ID,
			"reason", "суточный предел пропусков")
		refuse(w, refuseRateLimit, min(limit.RetryAfter, passLimitRetryMax))
		return
	case errors.Is(err, store.ErrRevoked):
		a.refusedAt(w, action, place.ID, refuseSession, erasedReason)
		return
	case errors.Is(err, store.ErrPassBinding):
		a.refusedAt(w, action, place.ID, refuseNoMeeting, "встречу отвязали тем временем")
		return
	case err != nil:
		a.failed(w, action, place.ID, err)
		return
	}
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, passAnswer{ID: issued.ID, URL: a.guestURL + "#" + pass, ExpiresAt: issued.ExpiresAt})
}

// passesAnswer — список пропусков встречи: пропуски и остаток суток — свой и всей встречи.
type passesAnswer struct {
	Passes []passItem `json:"passes"`
	Left   passesLeft `json:"left"`
}

// passItem — пропуск в списке: номер, состояние (`waiting` — ждёт гостя, `used` — забран), имя гостя (null — ещё не
// забран), имя выдавшего (null — он удалил данные), свой ли он и срок первого входа.
type passItem struct {
	ID        string    `json:"id"`
	State     string    `json:"state"`
	Guest     *string   `json:"guest"`
	Inviter   *string   `json:"inviter"`
	Mine      bool      `json:"mine"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type passesLeft struct {
	Mine    int `json:"mine"`
	Meeting int `json:"meeting"`
}

// passList — `GET app/passes`: действующие пропуски встречи места сессии — участнику свои, админу беседы все
// (членство из кэша, как у входа), не больше store.PassListMax, свежие первыми; и сколько ещё можно выдать за сутки.
// Предел — общий с хабом (hubs), до членства. Встречи у места нет — TG_NO_MEETING.
func (a *API) passList(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "passes"
	w.Header().Set("Cache-Control", "no-store")
	if !a.within(w, a.hubs, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	ctx := r.Context()
	place, chat, ok := a.placeOf(w, ctx, b, action, s.PlaceID)
	if !ok {
		return
	}
	role, ok := a.roleIn(w, ctx, b, action, place, chat, s.UserID, false)
	if !ok {
		return
	}
	binding, bound, err := b.Store.ActiveBinding(ctx, place.ID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	if !bound {
		a.refusedAt(w, action, place.ID, refuseNoMeeting, "встречи у места нет")
		return
	}
	list, err := b.Store.Passes(ctx, binding.ID, s.UserID, role == webapp.RoleAdmin)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	answer := passesAnswer{Passes: make([]passItem, 0, len(list))}
	answer.Left.Mine, answer.Left.Meeting, err = b.Store.PassesLeft(ctx, binding.ID, s.UserID, passesPerMember,
		passesPerMeeting)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	for _, p := range list {
		item := passItem{ID: p.ID, State: "waiting", Inviter: optional(p.Inviter), Mine: p.IssuedBy == s.UserID,
			ExpiresAt: p.ExpiresAt}
		if p.Claimed() {
			item.State, item.Guest = "used", &p.GuestName
		}
		answer.Passes = append(answer.Passes, item)
	}
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, answer)
}

// revokePass — `DELETE app/passes/{id}`: выдавший или админ беседы отзывает пропуск. Работает и при выключенных
// гостях. Попытки — 20 на человека за 10 минут; затем пропуск из учёта — и только потом Telegram: свой пропуск
// отзывается без спроса членства, чужой — только админом беседы (getChatMember мимо кэша; не админ — TG_NOT_ADMIN).
// Номер не по образцу, такого пропуска нет или он выдан встрече другого места — TG_PASS_UNKNOWN.
//
// Забранный пропуск: сначала ядро забывает личность гостя (гость выходит из встречи; ядро не ответило — TG_OFF, пропуск
// не тронут, и отзыв можно повторить), затем пропуск закончен (`revoked`), затем ядро забывает личность ещё раз: гость,
// что вошёл между первым «забудь» и концом пропуска, тоже выходит (а тот, чей вход кончится позже, выведет себя сам —
// passEnter). Гость забрал пропуск, пока шёл отзыв не забранного, — его личность ядро забывает после конца пропуска.
// Уже законченный пропуск — 204; отозванному (`revoked`) с личностью ядро забывает её снова: повтор отзыва доводит
// вывод гостя, который сорвался. Работа доводится без Mini App, не дольше coreWork.
func (a *API) revokePass(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "pass-revoke"
	if !a.within(w, a.passRevokeTries, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	id := r.PathValue("id")
	if !passIDText.MatchString(id) || s.PlaceID == "" {
		a.refusedAt(w, action, s.PlaceID, refusePassUnknown, "номер пропуска не по образцу или сессия без места")
		return
	}
	ctx := r.Context()
	pass, found, err := b.Store.PassByID(ctx, id)
	if err != nil {
		a.failed(w, action, s.PlaceID, err)
		return
	}
	if !found || pass.PlaceID != s.PlaceID {
		a.refusedAt(w, action, s.PlaceID, refusePassUnknown, "пропуска нет или он чужой встречи")
		return
	}
	if pass.IssuedBy != s.UserID {
		place, chat, ok := a.placeOf(w, ctx, b, action, s.PlaceID)
		if !ok {
			return
		}
		role, ok := a.roleIn(w, ctx, b, action, place, chat, s.UserID, true)
		if !ok {
			return
		}
		if role != webapp.RoleAdmin {
			a.refusedAt(w, action, place.ID, refuseNotAdmin, "чужой пропуск отзывает только админ беседы")
			return
		}
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	forgotten := false
	if pass.Identity != nil && (!pass.Ended() || pass.EndReason == store.PassRevoked) {
		if !a.forgetGuest(work, b, action, pass.PlaceID, pass.Identity) {
			refuse(w, refuseOff, 0)
			return
		}
		forgotten = true
	}
	if !pass.Ended() {
		ended, done, err := b.Store.EndPass(work, id, store.PassRevoked)
		if err != nil {
			a.failed(w, action, pass.PlaceID, err)
			return
		}
		if done && ended.Identity != nil && !a.forgetGuest(work, b, action, pass.PlaceID, ended.Identity) && !forgotten {
			// Гость забрал пропуск, пока шёл отзыв, а ядро его не забыло: пропуск уже закончен — повтор отзыва доведёт.
			refuse(w, refuseOff, 0)
			return
		}
	}
	a.log.Info("Mini App", "action", action, "place", pass.PlaceID)
	w.WriteHeader(http.StatusNoContent)
}

// forgetGuest — ядро забывает личность гостя identity (forget: гость выходит из встречи и больше не возвращается
// прежним участником). false — ядро не забыло: предупреждение в журнал (ошибки core.Forget — без личности, фразы ядра
// и адреса запроса).
func (a *API) forgetGuest(ctx context.Context, b *Backend, action, place string, identity []byte) bool {
	if err := a.forget(ctx, b, identity); err != nil {
		a.log.Warn("Mini App: ядро не забыло личность гостя", "action", action, "code", refuseOff.Code, "place", place,
			"error", err.Error())
		return false
	}
	return true
}

// endPass заканчивает пропуск pass с причиной reason; гость по нему во встрече уже не сидит (`closed`, `expired`) —
// ядро заодно забывает его личность (лучшим усилием, Ruling 26: строка гостя не копится у закреплённой встречи; не
// вышло — забудет уборка). Сбой учёта — только в журнал: отказ гостю от этого не меняется, а пропуск закончит уборка.
func (a *API) endPass(ctx context.Context, b *Backend, action string, pass store.Pass, reason string) {
	if _, _, err := b.Store.EndPass(ctx, pass.ID, reason); err != nil {
		a.log.Error("Mini App: пропуск не закончен", "action", action, "place", pass.PlaceID, "reason", reason,
			"error", err.Error())
		return
	}
	if pass.Identity != nil && (reason == store.PassClosed || reason == store.PassExpired) {
		a.forgetGuest(ctx, b, action, pass.PlaceID, pass.Identity)
	}
}

// guestAsk — общее начало дверей гостя (`passes/look`, `passes/enter`), без опознания: служба готова (тело не больше
// MaxBody), адрес человека от шлюза (иначе TG_OFF: вход идёт в ядро от его имени), гости не выключены
// (TELEGRAM_GUESTS_OFF — TG_OFF), предел запросов гостя с адреса (/64) — до тела; адрес, исчерпавший отказы без
// опознания, дальше не идёт вовсе (пропуск не ищется: ответ не подсказывает, есть ли такой). Ответы — `Cache-Control:
// no-store`.
func (a *API) guestAsk(w http.ResponseWriter, r *http.Request, action string) (*Backend, string, bool) {
	w.Header().Set("Cache-Control", "no-store")
	b, ok := a.ready(w, r, action)
	if !ok {
		return nil, "", false
	}
	address, ok := a.address(w, r, action, "")
	if !ok {
		return nil, "", false
	}
	if a.guestsOff {
		a.refusedAt(w, action, "", refuseOff, "гостевые пропуски выключены")
		return nil, "", false
	}
	ip := "ip:" + network(address)
	if !a.within(w, a.guestAsks, ip, action, "") || !a.fits(w, a.strangers, ip, action, "") {
		return nil, "", false
	}
	return b, address, true
}

// passOf — пропуск pass из учёта; его нет — промах: TG_PASS_UNKNOWN в счёт отказов без опознания адреса (stranger).
func (a *API) passOf(w http.ResponseWriter, r *http.Request, b *Backend, action, pass string) (store.Pass, bool) {
	found, known, err := b.Store.PassByToken(r.Context(), passHash(pass))
	switch {
	case err != nil:
		a.failed(w, action, "", err)
	case !known:
		a.stranger(w, r, action, refusePassUnknown, "пропуска нет")
	default:
		return found, true
	}
	return store.Pass{}, false
}

// lookAnswer — билет гостя: кто приглашает (null — пригласивший удалил данные), название встречи (каким её называет
// служба: тема или беседа) и забран ли пропуск этим устройством.
type lookAnswer struct {
	Inviter *string `json:"inviter"`
	Title   string  `json:"title"`
	Claimed bool    `json:"claimed"`
}

// passLook — `POST passes/look` `{pass, key?}`: что за пропуск — без опознания и без забора (страницу открывают и
// боты предпросмотра, и тот, кому ссылку переслали: чтение пропуск не тратит). Пропуск и ключ — по образцу, иначе 400;
// пропуска нет — TG_PASS_UNKNOWN; закончен, просрочен (24 часа без входа) или встречу отвязали — TG_PASS_EXPIRED;
// забран, а ключа нет или он не тот — TG_PASS_USED: в отказе только код и фраза, без названия встречи и имени. Иначе —
// билет: пригласивший, название встречи и `claimed` — забран ли пропуск этим устройством (тогда «Войти гостем» —
// возвращение). В учёт look не пишет ничего.
func (a *API) passLook(w http.ResponseWriter, r *http.Request) {
	const action = "pass-look"
	b, _, ok := a.guestAsk(w, r, action)
	if !ok {
		return
	}
	var body struct {
		Pass string  `json:"pass"`
		Key  *string `json:"key"`
	}
	if !decodeBody(r, &body) || !passText.MatchString(body.Pass) ||
		(body.Key != nil && !guestKeyText.MatchString(*body.Key)) {
		a.refused(w, action, refuseInvalid, "тело не разобрано")
		return
	}
	pass, ok := a.passOf(w, r, b, action, body.Pass)
	if !ok {
		return
	}
	switch {
	case pass.Ended():
		a.refusedAt(w, action, pass.PlaceID, refusePassExpired, reasonPassEnded)
		return
	case !pass.Bound:
		a.refusedAt(w, action, pass.PlaceID, refusePassExpired, reasonPassUnbound)
		return
	case pass.Overdue:
		a.refusedAt(w, action, pass.PlaceID, refusePassExpired, reasonPassOverdue)
		return
	case pass.Claimed() && (body.Key == nil || !sameHash(pass.KeyHash, guestKeyHash(*body.Key))):
		a.refusedAt(w, action, pass.PlaceID, refusePassUsed, "пропуск забран другим устройством")
		return
	}
	ctx := r.Context()
	place, chat, found, err := a.placeAndChat(ctx, b, pass.PlaceID)
	if err != nil {
		a.failed(w, action, pass.PlaceID, err)
		return
	}
	if !found {
		a.refusedAt(w, action, pass.PlaceID, refusePassExpired, "места или беседы нет в учёте")
		return
	}
	topic, err := a.topicOf(ctx, b, place)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, lookAnswer{Inviter: optional(pass.Inviter), Title: places.Title(topic.Name, chat.Title),
		Claimed: pass.Claimed()})
}

// guestRequest — тело двери гостя ядра (`TelegramController.GuestEnter`). InvitedBy — имя выдавшего пропуск; пусто
// (он удалил данные) — поля нет, и ядро снимает подпись «кто пригласил» (Ruling 31). EnteredAt — миллисекунды первого
// удачного входа по этому пропуску; nil — это первый вход, поля нет.
type guestRequest struct {
	CommandID string `json:"commandId"`
	Identity  string `json:"identity"`
	Name      string `json:"name"`
	InvitedBy string `json:"invitedBy,omitempty"`
	Leave     string `json:"leave,omitempty"`
	EnteredAt *int64 `json:"enteredAt,omitempty"`
}

// passEnter — `POST passes/enter` `{pass, name, key, leave?}`: гость входит во встречу по пропуску; ответ — Admission
// ядра как есть. Без опознания: право — сам пропуск и ключ устройства.
//
// Порядок: начало дверей гостя (guestAsk: адрес от шлюза, гости не выключены, предел адреса) → тело (пропуск и ключ —
// по образцу, имя — 1…40 знаков UTF-16 после сжатия пробелов, leave — UUID; иначе 400) → пропуск из учёта (нет —
// TG_PASS_UNKNOWN, промах адресу) → не закончен (TG_PASS_EXPIRED) → привязка действует (иначе пропуск закончен
// `unbound`, TG_PASS_EXPIRED) → срок первого входа не вышел (иначе `expired`, TG_PASS_EXPIRED) → забран: ключ сходится,
// иначе TG_PASS_USED; не забран: свежий снимок ядра (Presence.Fresh) — встреча завершена — TG_MEETING_IDLE без забора
// (гость завершённую встречу не открывает и пропуск на неё не тратит), встречи нет — привязка снята, TG_PASS_EXPIRED,
// ядро не ответило — TG_OFF без забора; затем забор (store.ClaimPass) с новой личностью гостя — опередили: пропуск
// читается заново, и тот же ключ (то же устройство нажало дважды) идёт дальше, чужой — TG_PASS_USED → дверь гостя ядра.
//
// Ответы ядра: удача — вход записан (store.PassEntered: время первого входа — один раз, по часам ядра из ответа,
// enteredAt), Admission гостю; пропуск закончили, пока гость входил (отзыв), — ядро забывает личность,
// TG_PASS_EXPIRED; GUEST_PASS_ENDED — встреча закрылась после входа гостя, организатор удалил гостя из встречи или ядро
// не считает её встречей беседы: пропуск закончен (`closed`), TG_PASS_EXPIRED; GUEST_MEETING_CLOSED — TG_MEETING_IDLE,
// пропуск остаётся за этим устройством; ROOM_NOT_FOUND — привязка снята, TG_PASS_EXPIRED; прочее — как есть
// (coreRefused: отказ имени — гость его поправит, ALREADY_IN_MEETING — со встречей; ядро не ответило — TG_OFF, и повтор
// с тем же ключом входит: ответ, потерянный в пути, гостя не запирает).
//
// Забытую личность ядро не помнит и не запрещает (для него это просто незнакомец): отозванный, погашенный и
// законченный пропуск отсекает сама служба — до ядра (passUsable) и после него (PassEntered видит конец пропуска).
//
// Клиент входа для ядра — `web` (гость входит из браузера, а не из Telegram, Ruling 19). Работа после забора идёт до
// конца и без страницы гостя, не дольше coreWork.
func (a *API) passEnter(w http.ResponseWriter, r *http.Request) {
	const action = "pass-enter"
	b, address, ok := a.guestAsk(w, r, action)
	if !ok {
		return
	}
	var body struct {
		Pass  string `json:"pass"`
		Name  string `json:"name"`
		Key   string `json:"key"`
		Leave string `json:"leave"`
	}
	valid := decodeBody(r, &body)
	name := strings.Join(strings.Fields(body.Name), " ")
	if !valid || !passText.MatchString(body.Pass) || !guestKeyText.MatchString(body.Key) || name == "" ||
		places.Clip(name, nameMax) != name || (body.Leave != "" && !uuidText.MatchString(body.Leave)) {
		a.refused(w, action, refuseInvalid, "тело не разобрано")
		return
	}
	pass, ok := a.passOf(w, r, b, action, body.Pass)
	if !ok {
		return
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), coreWork)
	defer cancel()
	keyHash := guestKeyHash(body.Key)
	if refusal := a.passUsable(work, b, action, pass, keyHash); refusal != nil {
		refuse(w, *refusal, 0)
		return
	}
	if !pass.Claimed() {
		var refusal *Refusal
		if pass, refusal = a.claimPass(work, b, action, pass, keyHash, name); refusal != nil {
			refuse(w, *refusal, 0)
			return
		}
	}
	request := guestRequest{CommandID: newCommandID(), Identity: base64.RawURLEncoding.EncodeToString(pass.Identity),
		Name: name, InvitedBy: pass.Inviter, Leave: body.Leave}
	if !pass.EnteredAt.IsZero() {
		entered := pass.EnteredAt.UnixMilli()
		request.EnteredAt = &entered
	}
	raw, err := a.toCoreAs(work, b, address, guestClient, http.MethodPost,
		"/internal/telegram/rooms/"+url.PathEscape(pass.RoomID)+"/guest", request)
	var refusal *core.Error
	if errors.As(err, &refusal) {
		switch {
		case refusal.Status == http.StatusGone && refusal.Code == coreGuestPassEnded:
			a.endPass(work, b, action, pass, store.PassClosed)
			a.refusedAt(w, action, pass.PlaceID, refusePassExpired, "встреча закрылась после входа гостя")
			return
		case refusal.Status == http.StatusConflict && refusal.Code == coreGuestMeetingClosed:
			a.refusedAt(w, action, pass.PlaceID, refuseMeetingIdle, "встреча завершена")
			return
		case refusal.Status == http.StatusNotFound && refusal.Code == "ROOM_NOT_FOUND":
			a.passRoomGone(work, b, action, pass)
			a.refusedAt(w, action, pass.PlaceID, refusePassExpired, reasonPassRoomGone)
			return
		}
	}
	if err != nil {
		a.coreRefused(w, action, pass.PlaceID, err)
		return
	}
	switch err := b.Store.PassEntered(work, pass.ID, a.enteredAt(raw, action, pass.PlaceID), name); {
	case errors.Is(err, store.ErrPassEnded):
		// Отзыв успел, пока гость входил: ядро его уже впустило — выводим.
		a.forgetGuest(work, b, action, pass.PlaceID, pass.Identity)
		a.refusedAt(w, action, pass.PlaceID, refusePassExpired, "пропуск закончили, пока гость входил")
		return
	case err != nil:
		// Гость уже во встрече: ответ он получает, а время первого входа запишет следующий вход.
		a.log.Error("Mini App: вход гостя не записан", "action", action, "place", pass.PlaceID, "error", err.Error())
	}
	a.log.Info("Mini App", "action", action, "place", pass.PlaceID)
	writeRaw(w, raw)
}

// enteredAt — время входа гостя по часам ядра: `snapshot.serverTime` ответа Admission (миллисекунды). Его служба
// запоминает у первого входа и называет ядру при возвращении (`enteredAt`): ядро сравнивает его со своим же временем
// открытия встречи, так что часы — только ядра, а не службы. Ответ без этого поля (так ядро не отвечает) — часы службы
// и предупреждение в журнал: без времени первого входа пропуск не погас бы вместе со встречей вовсе.
func (a *API) enteredAt(admission json.RawMessage, action, place string) time.Time {
	var answer struct {
		Snapshot struct {
			ServerTime int64 `json:"serverTime"`
		} `json:"snapshot"`
	}
	if err := json.Unmarshal(admission, &answer); err != nil || answer.Snapshot.ServerTime <= 0 {
		a.log.Warn("Mini App: в ответе ядра гостю нет времени сервера — время входа по часам службы", "action", action,
			"place", place)
		return a.now()
	}
	return time.UnixMilli(answer.Snapshot.ServerTime)
}

// passUsable — пропуск pass годится устройству с хэшем ключа keyHash для входа: не закончен, привязка действует, срок
// первого входа не вышел, а забранный — забран этим устройством. Нет — отказ (уже в журнале): пропуск снятой привязки
// и просроченный заодно закончены в учёте (`unbound`, `expired`).
func (a *API) passUsable(ctx context.Context, b *Backend, action string, pass store.Pass, keyHash []byte) *Refusal {
	switch {
	case pass.Ended():
		return a.declined(action, pass.PlaceID, refusePassExpired, reasonPassEnded)
	case !pass.Bound:
		a.endPass(ctx, b, action, pass, store.PassUnbound)
		return a.declined(action, pass.PlaceID, refusePassExpired, reasonPassUnbound)
	case pass.Overdue:
		a.endPass(ctx, b, action, pass, store.PassExpired)
		return a.declined(action, pass.PlaceID, refusePassExpired, reasonPassOverdue)
	case pass.Claimed() && !sameHash(pass.KeyHash, keyHash):
		return a.declined(action, pass.PlaceID, refusePassUsed, "пропуск забран другим устройством")
	}
	return nil
}

// claimPass забирает ещё не забранный пропуск pass за устройством с хэшем ключа keyHash под именем name и возвращает
// его забранным. Прежде — свежий снимок ядра о встрече (Presence.Fresh): завершена — TG_MEETING_IDLE без забора; её
// нет — привязка снята, TG_PASS_EXPIRED; ядро не ответило или снимков нет — TG_OFF без забора. Забор опередили —
// пропуск читается заново: забран этим же устройством (оно нажало дважды разом) — он и возвращается; иначе отказ, как у
// passUsable (чужой ключ — TG_PASS_USED).
func (a *API) claimPass(ctx context.Context, b *Backend, action string, pass store.Pass, keyHash []byte,
	name string) (store.Pass, *Refusal) {
	if b.Presence == nil {
		return pass, a.declined(action, pass.PlaceID, refuseOff, "снимков ядра нет")
	}
	room, err := b.Presence.Fresh(ctx, pass.RoomID)
	if err != nil {
		a.log.Warn("Mini App: ядро не ответило о встрече", "action", action, "code", refuseOff.Code,
			"place", pass.PlaceID, "error", err.Error())
		off := refuseOff
		return pass, &off
	}
	switch room.State {
	case presence.StateClosed:
		return pass, a.declined(action, pass.PlaceID, refuseMeetingIdle, "встреча завершена — пропуск не забран")
	case presence.StateGone:
		a.passRoomGone(ctx, b, action, pass)
		return pass, a.declined(action, pass.PlaceID, refusePassExpired, reasonPassRoomGone)
	}
	identity := random(store.IdentitySize)
	claimed, err := b.Store.ClaimPass(ctx, pass.ID, identity, keyHash, name)
	if err != nil {
		return pass, a.broke(action, pass.PlaceID, err)
	}
	if claimed {
		pass.Identity, pass.KeyHash, pass.GuestName, pass.ClaimedAt = identity, keyHash, name, a.now()
		return pass, nil
	}
	again, found, err := b.Store.PassByID(ctx, pass.ID)
	switch {
	case err != nil:
		return pass, a.broke(action, pass.PlaceID, err)
	case !found:
		return pass, a.declined(action, pass.PlaceID, refusePassExpired, reasonPassEnded)
	}
	if refusal := a.passUsable(ctx, b, action, again, keyHash); refusal != nil {
		return pass, refusal
	}
	if !again.Claimed() {
		// Не забран и годен, а забор не прошёл: учёт ответил не то, чего от него ждали.
		return pass, a.broke(action, pass.PlaceID, errors.New("пропуск: не забран без причины"))
	}
	return again, nil
}

// passRoomGone — ядро не знает встречи пропуска pass (её удалили в Cord): привязка снята (`room_gone`) и доведена, как
// у входа (dropGone), а её пропуски закончены (`unbound`) — и когда дверей мест ещё нет, и когда доводка сорвалась.
// Сбои — только в журнал: гость получает TG_PASS_EXPIRED и так.
func (a *API) passRoomGone(ctx context.Context, b *Backend, action string, pass store.Pass) {
	if err := a.dropGone(ctx, b, action, pass.PlaceID, pass.RoomID); err != nil {
		a.log.Error("Mini App: привязка встречи, которой нет, не снята", "action", action, "place", pass.PlaceID,
			"error", err.Error())
		return
	}
	if err := b.Store.EndBindingPasses(ctx, pass.BindingID, store.PassUnbound); err != nil {
		a.log.Error("Mini App: пропуски снятой привязки не закончены", "action", action, "place", pass.PlaceID,
			"error", err.Error())
	}
}
