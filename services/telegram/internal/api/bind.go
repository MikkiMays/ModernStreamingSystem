package api

// Привязка существующей встречи Cord к месту кодом (шаг 4б, задача 3). Создатель встречи в Cord — панель «Подключить
// Telegram» с пропуском комнаты (`Authorization: Bearer`, withRoom): каталог, опрос, выдача и отмена кода. Право
// создателя решает ядро (`…/owner`); служба хранит только хэши кода (bindcode.Hash). Админ беседы предъявляет код в Mini
// App (`app/places/current/redeem`) — и все пути привязки (ввод, QR, камера, `startgroup` у роутера) сходятся в Redeem.
//
// Привязка пишется в учёт первой, флаги ядра («закрыта местом», «закреплена») — следом (Р6), через службу мест
// (Doors.SettleFlags: под замком встречи, общим с отвязкой и сверкой — Ruling 32): ядро не приняло их — привязка
// снимается (`core_failed`). Название встречи — название места: в привязку пишется прежнее название
// (Ruling 1: `Title = PriorTitle = код.Title`), и Retitle тут же переименовывает встречу в ядре, привязке и двери.
//
// В журнал — действие, код отказа, номер места и причина словами: ни кода (короткого, длинного), ни его хэша, ни
// пропуска комнаты, ни номера встречи, ни названий.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

const (
	// codeLife — столько живёт код привязки: 10 минут, один раз.
	codeLife = 10 * time.Minute
	// pollEvery — раз во столько секунд панель Cord опрашивает `GET rooms/{id}`, пока на экране код.
	pollEvery = 3
	// clashRetries — столько раз выдаётся новый код, если хэш совпал с живым кодом другой встречи (ErrCodeClash).
	clashRetries = 3
	// credentialMax — длиннее пропуск комнаты не принимается (ядро: `OwnerAsk.credential` @Size 512).
	credentialMax = 512
	// everyone — ключ пределов на всю службу (короткие промахи).
	everyone = "all"
	// startgroupRights — права, которые ссылка `startgroup` просит для бота в беседе: закреп двери, темы, участники.
	startgroupRights = "pin_messages+manage_topics+manage_chat"
)

// refuseForbidden — запрос панели Cord без пропуска комнаты (или с негодным): тот же код и фраза, что у ядра
// (`Problem.forbidden`), — веб его уже знает.
var refuseForbidden = Refusal{http.StatusForbidden, "FORBIDDEN", "Доступ закрыт или отозван"}

// roomKind — вид запроса с пропуском комнаты: от него — пределы до ядра (roomAllowed).
type roomKind int

const (
	// roomPoll — опрос панели (`GET rooms/{id}`): свой предел — встреча и адрес (Ruling 2).
	roomPoll roomKind = iota
	// roomWrite — запись (отмена кода, отвязка, «Это я»): предел записей адреса.
	roomWrite
	// roomIssue — выдача кода: запись, и только когда привязка не выключена и бот назвался.
	roomIssue
)

// roomCall — встреча, о которой спрашивает панель Cord: номер (как его называет ядро — строчными), пропуск комнаты
// (только в тело ядру), ответ ядра о создателе и действующая привязка встречи с привязавшим: Binder — его профиль,
// BinderIdentity — личность (nil — стёрт или без личности).
type roomCall struct {
	ID             string
	Credential     string
	Owner          core.Owner
	Binding        store.Binding
	Bound          bool
	Binder         store.Person
	BinderIdentity []byte
}

// roomHandler — обработчик, которому ядро подтвердило создателя встречи.
type roomHandler func(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall)

// withRoom — ручка панели Cord: служба готова (тело не больше MaxBody), `{id}` — UUID, `Authorization: Bearer
// <пропуск комнаты>` (не длиннее credentialMax), адрес не исчерпал отказов без опознания, пределы вида kind
// (roomAllowed) — всё до ядра. Затем действующая привязка встречи и её привязавший (учёт) и ядро: `owner` с пропуском и
// личностью привязавшего — создатель ли это, и какова встреча. Отказ ядра — как есть (coreRefused: 404 без кода — ядро
// без двери — TG_OFF); «пропуск не тот» (403) и «встречи нет» (404) — ещё и в счёт отказов без опознания адреса, а у
// опроса — и в счёт записей адреса (у записи он уже засчитан). Опрос встречи засчитывается только после того, как ядро
// приняло пропуск (polled, Ruling 9): иначе знающий номер встречи гасил бы опрос её панели. Ответы — `Cache-Control:
// no-store`: в них код и место.
func (a *API) withRoom(action string, kind roomKind, h roomHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, room, ip, ok := a.roomDoor(w, r, action, kind)
		if !ok {
			return
		}
		ctx := r.Context()
		var err error
		if room.Binding, room.Bound, err = b.Store.RoomBinding(ctx, room.ID); err != nil {
			a.failed(w, action, "", err)
			return
		}
		var identity string
		if room.Bound {
			var found bool
			room.Binder, room.BinderIdentity, found, err = b.Store.Identity(ctx, room.Binding.BoundBy)
			if err != nil {
				a.failed(w, action, room.Binding.PlaceID, err)
				return
			}
			if found {
				identity = base64.RawURLEncoding.EncodeToString(room.BinderIdentity)
			}
		}
		if room.Owner, err = b.Core.Owner(ctx, room.ID, room.Credential, identity); err != nil {
			if a.credentialRefused(w, action, kind, ip, err) {
				a.coreRefused(w, action, room.Binding.PlaceID, err)
			}
			return
		}
		if kind == roomPoll {
			a.polled(room.ID, a.now())
		}
		h(w, r, b, room)
	}
}

// roomDoor — общее начало ручек с пропуском комнаты, до учёта и ядра: служба готова, номер и пропуск по образцу,
// пределы адреса ip и вида kind (roomAllowed). ok false — ответ уже отказом.
func (a *API) roomDoor(w http.ResponseWriter, r *http.Request, action string, kind roomKind) (b *Backend, room roomCall,
	ip string, ok bool) {
	w.Header().Set("Cache-Control", "no-store")
	if b, ok = a.ready(w, r, action); !ok {
		return nil, room, "", false
	}
	room.ID = strings.ToLower(r.PathValue("id"))
	var given bool
	room.Credential, given = credential(r, "Bearer")
	switch {
	case !uuidText.MatchString(room.ID):
		a.stranger(w, r, action, refuseInvalid, "номер встречи — не UUID")
		return nil, room, "", false
	case !given || len(room.Credential) > credentialMax:
		a.stranger(w, r, action, refuseForbidden, "нет пропуска комнаты")
		return nil, room, "", false
	}
	if kind == roomIssue && !a.issuing(w, b, action) {
		return nil, room, "", false
	}
	ip = "ip:" + network(a.ClientIP(r))
	if !a.fits(w, a.strangers, ip, action, "") {
		return nil, room, "", false
	}
	if allowed, wait := a.roomAllowed(kind, ip, room.ID, a.now()); !allowed {
		refuse(w, refuseRateLimit, wait)
		return nil, room, "", false
	}
	return b, room, ip, true
}

// credentialRefused — отказ ядра err на пропуск комнаты: «пропуск не тот» и «встречи нет» засчитываются адресу ip как
// отказ без опознания (у опроса — и как запись). true — отвечать отказом ядра; false — предел исчерпан и ответ уже дан.
func (a *API) credentialRefused(w http.ResponseWriter, action string, kind roomKind, ip string, err error) bool {
	var refusal *core.Error
	if errors.As(err, &refusal) && refusal.Code != "" &&
		(refusal.Status == http.StatusForbidden || refusal.Status == http.StatusNotFound) {
		if kind == roomPoll {
			a.roomTries.take(ip, a.now())
		}
		return a.within(w, a.strangers, ip, action, "")
	}
	return true
}

// issuing — код можно выдавать: привязка не выключена (TELEGRAM_BIND_OFF) и бот назвался (на его имени ссылки кода).
// Иначе — TG_OFF до ядра.
func (a *API) issuing(w http.ResponseWriter, b *Backend, action string) bool {
	switch {
	case a.bindOff:
		a.refusedAt(w, action, "", refuseOff, "привязка кодом выключена")
	case b.Doors == nil || b.Doors.BotUsername() == "":
		a.refusedAt(w, action, "", refuseOff, "бот ещё не назвался")
	default:
		return true
	}
	return false
}

// roomAllowed — пределы запроса с пропуском комнаты вида kind с адреса ip (ключ предела) о встрече roomID в момент
// now, до ядра: опрос — встреча и адрес (проверка обоих: отказ одного не тратит другой; засчитан — только адрес,
// встречу засчитает polled, когда ядро примет пропуск), запись — записи адреса. Да — запрос засчитан; нет — сколько
// ждать (в журнал не пишется: опрос за пределом веб повторит по Retry-After).
func (a *API) roomAllowed(kind roomKind, ip, roomID string, now time.Time) (bool, time.Duration) {
	if kind != roomPoll {
		ok, wait, _ := a.roomTries.take(ip, now)
		return ok, wait
	}
	roomOK, roomWait, _ := a.roomPolls.peek("room:"+roomID, now)
	ipOK, ipWait, _ := a.roomPollsIP.peek(ip, now)
	if !roomOK || !ipOK {
		return false, max(roomWait, ipWait)
	}
	a.roomPollsIP.take(ip, now)
	return true, 0
}

// polled — опрос встречи roomID в момент now засчитан в её предел: ядро приняло пропуск комнаты (Ruling 9 задачи 3).
func (a *API) polled(roomID string, now time.Time) { a.roomPolls.take("room:"+roomID, now) }

// statusAnswer — ответ опроса панели: место привязки (null — не привязана), кто, когда и как привязал (by — null, если
// привязавший стёрт), «Это я» (`off`, `on`, `unavailable`) и живой код (null — нет).
type statusAnswer struct {
	Place *placeAnswer `json:"place"`
	Bound *boundAnswer `json:"bound"`
	Host  string       `json:"host"`
	Code  *codeStatus  `json:"code"`
}

type boundAnswer struct {
	By     *binderAnswer `json:"by"`
	At     time.Time     `json:"at"`
	Method string        `json:"method"`
}

type binderAnswer struct {
	Name     string  `json:"name"`
	Username *string `json:"username"`
}

type codeStatus struct {
	ExpiresAt time.Time `json:"expiresAt"`
}

// roomStatus — `GET rooms/{id}`: что видит панель Cord. Место — из учёта, как бы оно ни ушло (ушедшее и беседа, откуда
// ушёл бот, — тоже: их привязки снимает служба мест, а до тех пор панель видит, где встреча); места или беседы нет в
// учёте — null, привязка остаётся видна. «Это я» недоступно у встречи без места, у созданной местом (`created`) или
// личностью (placeFounded) и когда привязавший стёрт или без личности; иначе — `on`, если его личность связана с
// создателем.
func (a *API) roomStatus(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall) {
	const action = "status"
	ctx := r.Context()
	answer := statusAnswer{Host: "unavailable"}
	if room.Bound {
		place, chat, found, err := a.placeAndChat(ctx, b, room.Binding.PlaceID)
		if err != nil {
			a.failed(w, action, room.Binding.PlaceID, err)
			return
		}
		if found {
			topic, err := a.topicOf(ctx, b, place)
			if err != nil {
				a.failed(w, action, place.ID, err)
				return
			}
			answer.Place = placeView(ctx, b, place, chat, topic)
		}
		answer.Bound = &boundAnswer{At: room.Binding.BoundAt, Method: room.Binding.Method}
		if room.BinderIdentity != nil {
			answer.Bound.By = &binderAnswer{Name: participantName(room.Binder.FirstName, room.Binder.LastName),
				Username: optional(room.Binder.Username)}
		}
		if room.Binding.Method != store.BoundCreated && !room.Owner.PlaceFounded && room.BinderIdentity != nil {
			answer.Host = "off"
			if room.Owner.Hosted {
				answer.Host = "on"
			}
		}
	}
	code, live, err := b.Store.LiveCode(ctx, room.ID)
	if err != nil {
		a.failed(w, action, room.Binding.PlaceID, err)
		return
	}
	if live {
		answer.Code = &codeStatus{ExpiresAt: code.ExpiresAt}
	}
	writeJSON(w, http.StatusOK, answer)
}

// placeAndChat — место и его беседа из учёта, как бы они ни ушли; found false — нет одного из них.
func (a *API) placeAndChat(ctx context.Context, b *Backend, placeID string) (store.Place, store.Chat, bool, error) {
	place, found, err := b.Store.PlaceByID(ctx, placeID)
	if err != nil || !found {
		return store.Place{}, store.Chat{}, false, err
	}
	chat, known, err := b.Store.ChatByID(ctx, place.ChatID)
	if err != nil || !known {
		return store.Place{}, store.Chat{}, false, err
	}
	return place, chat, true, nil
}

// codeAnswer — ответ выдачи кода: короткий код для экрана, ссылки с длинным (Mini App во весь экран — она же в QR — и
// `startgroup`: добавить бота в беседу), срок и как часто опрашивать.
type codeAnswer struct {
	Code       string    `json:"code"`
	Link       string    `json:"link"`
	Startgroup string    `json:"startgroup"`
	ExpiresAt  time.Time `json:"expiresAt"`
	Interval   int       `json:"interval"`
}

// issueCode — `POST rooms/{id}/codes`: создатель получает код привязки своей встречи. У встречи уже есть место —
// TG_ALREADY_BOUND. Пределы выданных кодов (встреча, адрес) — peek до учёта, тратит выданный код. Код — новый
// (bindcode.New), в учёт — его хэши и название встречи в ядре сейчас (в привязку оно ляжет прежним названием); живой
// код встречи при этом отменяется. Хэш совпал с живым кодом другой встречи — новый код, до clashRetries раз.
func (a *API) issueCode(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall) {
	const action = "code"
	if room.Bound {
		a.refusedAt(w, action, room.Binding.PlaceID, refuseAlreadyBound, "у встречи уже есть место")
		return
	}
	ip := "ip:" + network(a.ClientIP(r))
	if !a.fits(w, a.roomCodes, "room:"+room.ID, action, "") || !a.fits(w, a.ipCodes, ip, action, "") {
		return
	}
	var code store.BindCode
	var long, short string
	var err error
	for attempt := 0; ; attempt++ {
		long, short = bindcode.New()
		canon, _, _ := bindcode.Parse(short)
		code, err = b.Store.IssueCode(r.Context(), room.ID, room.Owner.Title, bindcode.Hash(a.bindKey, long, true),
			bindcode.Hash(a.bindKey, canon, false), codeLife)
		if !errors.Is(err, store.ErrCodeClash) || attempt == clashRetries {
			break
		}
	}
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	now := a.now()
	a.roomCodes.take("room:"+room.ID, now)
	a.ipCodes.take(ip, now)
	bot := b.Doors.BotUsername()
	a.log.Info("Mini App", "action", action, "place", "")
	writeJSON(w, http.StatusOK, codeAnswer{Code: short, Link: places.StartURL(bot, long),
		Startgroup: "https://t.me/" + url.PathEscape(bot) + "?startgroup=" + url.QueryEscape(long) + "&admin=" +
			startgroupRights,
		ExpiresAt: code.ExpiresAt, Interval: pollEvery})
}

// cancelCode — `DELETE rooms/{id}/code`: «Отмена» (панель закрыли с живым кодом) — живого кода у встречи больше нет;
// не было — тоже 204. Работает и при выключенной привязке.
func (a *API) cancelCode(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall) {
	const action = "code-cancel"
	if err := b.Store.CancelCode(r.Context(), room.ID); err != nil {
		a.failed(w, action, "", err)
		return
	}
	a.log.Info("Mini App", "action", action, "place", "")
	w.WriteHeader(http.StatusNoContent)
}

// catalog — `GET catalog`: есть ли Cord в Telegram для панели Cord, хаба и сайта — без опознания, из памяти,
// кэшируется минуту. username — имя бота, когда он назвался (иначе null: хаб прячет «Добавить Cord в беседу»); ready —
// бот назвался, база подключена и привязка кодом не выключена (иначе панель Cord — прежнее «Скоро», Ruling 28).
// login (шаг 6) — вход через Telegram на сайте открыт всем: ступень `on`, пара клиента задана, служба готова; от
// выключателя привязки и от имени бота он не зависит. На ступени `testers` — false: кнопку входа показывает только
// устройство проверяющего. device (шаг 6.1) — вход в приложениях по коду открыт всем: ступень `on`, источник сайта
// известен, служба готова (пары клиента не требует: Mini App подтверждает без неё).
func (a *API) catalog(w http.ResponseWriter, _ *http.Request) {
	answer := struct {
		Username *string `json:"username"`
		Ready    bool    `json:"ready"`
		Login    bool    `json:"login"`
		Device   bool    `json:"device"`
	}{}
	b := a.backend.Load()
	if a.token != "" && b != nil && b.Doors != nil {
		if name := b.Doors.BotUsername(); name != "" {
			answer.Username, answer.Ready = &name, !a.bindOff
		}
	}
	answer.Login = a.token != "" && b != nil && a.loginForAll()
	answer.Device = a.token != "" && b != nil && a.deviceForAll()
	w.Header().Set("Cache-Control", "max-age=60")
	writeJSON(w, http.StatusOK, answer)
}

// linkAnswer — встреча живого кода из ссылки: её название (у кода — название в ядре при выдаче).
type linkAnswer struct {
	Title string `json:"title"`
}

// codeLink — поле `link` ответа сессии: нет вовсе (нулевое: сессия не по коду или хаб закрыт), null (код не живой,
// промахов у человека больше нет или привязка выключена) или {title}.
type codeLink struct {
	shown bool
	link  *linkAnswer
}

// IsZero — поле не пишется вовсе (`omitzero`).
func (c codeLink) IsZero() bool { return !c.shown }

// MarshalJSON — null или {title}.
func (c codeLink) MarshalJSON() ([]byte, error) { return json.Marshal(c.link) }

// codeLink — `link` сессии, открытой ссылкой с длинным кодом canon (человек userID, хаб ему открыт): код жив —
// название встречи; иначе null и промах человеку. Промахов у человека больше нет — null без поиска; привязка
// выключена — null без промаха. Ошибка — только сбой учёта.
func (a *API) codeLink(ctx context.Context, b *Backend, userID int64, canon string) (codeLink, error) {
	shown := codeLink{shown: true}
	person := personKey(userID)
	if a.bindOff {
		return shown, nil
	}
	if ok, _, _ := a.personMisses.peek(person, a.now()); !ok {
		return shown, nil
	}
	code, live, _, err := b.Store.CodeByHash(ctx, bindcode.Hash(a.bindKey, canon, true), true)
	if err != nil {
		return codeLink{}, err
	}
	if live {
		shown.link = &linkAnswer{Title: code.Title}
		return shown, nil
	}
	a.personMisses.take(person, a.now())
	return shown, nil
}

// redeem — `POST app/places/current/redeem` `{code, via?}`: админ привязывает встречу Cord к месту сессии кодом.
// Способ — via (`qr` — сканер Mini App, `camera` — камера телефона и выбор беседы) или `code` (ввод). Предел попыток —
// до тела (peek; тратит его Redeem — и тело, которое не разобрано). Работа идёт без Mini App (закрыли — привязка
// доводится), не дольше coreWork. Ответ — встреча и её название, как у сессии.
func (a *API) redeem(w http.ResponseWriter, r *http.Request, _ *Backend, s webapp.Session) {
	const action = "redeem"
	person := personKey(s.UserID)
	if !a.fits(w, a.redeemTries, person, action, s.PlaceID) {
		return
	}
	var body struct {
		Code string  `json:"code"`
		Via  *string `json:"via"`
	}
	if !decodeBody(r, &body) || (body.Via != nil && *body.Via != store.BoundQR && *body.Via != store.BoundCamera) {
		a.redeemTries.take(person, a.now())
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
		return
	}
	method := store.BoundCode
	if body.Via != nil {
		method = *body.Via
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), coreWork)
	defer cancel()
	binding, refusal, wait := a.Redeem(work, RedeemAsk{UserID: s.UserID, PlaceID: s.PlaceID, Code: body.Code,
		Method: method, IssuedAt: s.Origin})
	if refusal != nil {
		refuse(w, *refusal, wait)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Meeting meetingAnswer `json:"meeting"`
	}{meetingAnswer{RoomID: binding.RoomID, Title: binding.Title}})
}

// RedeemAsk — предъявленный код: кто (UserID), куда (PlaceID — место, где он админ), код как прислан (Code), способ
// (Method — один из способов кода: store.BoundCode, BoundQR, BoundCamera, BoundStartgroup) и когда выдано
// доказательство человека (IssuedAt — у сессии её время выдачи, у сообщения беседы — его время): по нему запись
// привязки проверяет отзыв.
type RedeemAsk struct {
	UserID   int64
	PlaceID  string
	Code     string
	Method   string
	IssuedAt time.Time
}

// Redeem — привязка встречи кода к месту: общий путь всех способов (ручка Mini App, роутер — `/start@бот k…`). Ответ —
// привязка (Title — название встречи, каким служба её называет: places.Title места) или отказ (уже в журнале) с
// Retry-After у 429. Работает в ctx вызвавшего: ручка даёт срок coreWork без отмены по уходу Mini App, роутер — свой.
//
// Порядок — от дешёвых проверок к дорогим: привязка не выключена и бот назвался (TG_OFF: флаги и дверь — у службы
// мест) → попытка засчитана (10 за 10 минут на человека; до getChatMember) → код по образцу (не код — 400
// INVALID_REQUEST, промахом не считается) → промахи человека и, у короткого, всей службы (проверка) → место и беседа →
// промахи беседы (проверка: беседа известна только по месту) → членство мимо кэша → админ (TG_NOT_ADMIN) → замок места
// (creating) → у места нет встречи (TG_ALREADY_BOUND) → промахи человека, беседы и службы ещё раз (Ruling 9: под
// замком, прямо перед поиском — одновременные предъявления, прошедшие первую проверку, пока ждали Telegram, не
// превысят предел) → код по хэшу: не найден — промах человеку, беседе и (у короткого) службе, TG_CODE_INVALID;
// найден, но не жив (истёк, отменён, использован) — TG_CODE_EXPIRED без промаха (Ruling 14) → привязки беседы
// (проверка) → BindByCode (прежнее название и название привязки — название кода, Ruling 1) → флаги ядра
// (Doors.SettleFlags; не ответило — один повтор; отказ — привязка снята `core_failed`, TG_OFF; встречи нет — привязку
// сняла служба мест (`room_gone`), TG_MEETING_GONE) → переименование (Retitle) и дверь (Refresh) → привязка беседы
// засчитана.
//
// Отказ BindByCode: код использовали тем временем (второй админ в другом месте) — TG_CODE_EXPIRED; место привязали
// тем временем — TG_ALREADY_BOUND; встреча уже у другого места — TG_CODE_EXPIRED (код больше ничего не привяжет; база
// проверяет сперва место, так что занятое место — TG_ALREADY_BOUND и тогда); доказательство отозвано (человек удалил
// данные, пока шла привязка) — TG_SESSION.
func (a *API) Redeem(ctx context.Context, ask RedeemAsk) (store.Binding, *Refusal, time.Duration) {
	const action = "redeem"
	b := a.backend.Load()
	switch {
	case a.token == "" || b == nil:
		return store.Binding{}, a.declined(action, ask.PlaceID, refuseOff, "бот не настроен или база не подключена"), 0
	case a.bindOff:
		return store.Binding{}, a.declined(action, ask.PlaceID, refuseOff, "привязка кодом выключена"), 0
	case b.Doors == nil:
		return store.Binding{}, a.declined(action, ask.PlaceID, refuseOff, "бот ещё не назвался"), 0
	case ask.Method != store.BoundCode && ask.Method != store.BoundQR && ask.Method != store.BoundCamera &&
		ask.Method != store.BoundStartgroup:
		a.log.Error("Mini App: способ привязки не из способов кода", "action", action, "code", refuseOff.Code,
			"place", ask.PlaceID, "method", ask.Method)
		off := refuseOff
		return store.Binding{}, &off, 0
	}
	person := personKey(ask.UserID)
	if refusal, wait := a.over(a.redeemTries, person, true, action, ask.PlaceID); refusal != nil {
		return store.Binding{}, refusal, wait
	}
	canon, long, ok := bindcode.Parse(ask.Code)
	if !ok {
		return store.Binding{}, a.declined(action, ask.PlaceID, refuseInvalid, "не код привязки"), 0
	}
	if refusal, wait := a.over(a.personMisses, person, false, action, ask.PlaceID); refusal != nil {
		return store.Binding{}, refusal, wait
	}
	if !long {
		if refusal, wait := a.over(a.shortMisses, everyone, false, action, ask.PlaceID); refusal != nil {
			return store.Binding{}, refusal, wait
		}
	}
	place, chat, refusal := a.findPlace(ctx, b, action, ask.PlaceID)
	if refusal != nil {
		return store.Binding{}, refusal, 0
	}
	chatLimit := chatKey(chat.ID)
	if refusal, wait := a.over(a.chatMisses, chatLimit, false, action, place.ID); refusal != nil {
		return store.Binding{}, refusal, wait
	}
	role, refusal, wait := a.standing(ctx, b, action, place, chat, ask.UserID, true)
	if refusal != nil {
		return store.Binding{}, refusal, wait
	}
	if role != webapp.RoleAdmin {
		return store.Binding{}, a.declined(action, place.ID, refuseNotAdmin, "не админ беседы"), 0
	}
	unlock, err := a.creating.lock(ctx, place.ID)
	if err != nil {
		return store.Binding{}, a.declined(action, place.ID, refuseOff, "не дождались создания соседа"), 0
	}
	defer unlock()
	if _, bound, err := b.Store.ActiveBinding(ctx, place.ID); err != nil || bound {
		if err != nil {
			return store.Binding{}, a.broke(action, place.ID, err), 0
		}
		return store.Binding{}, a.declined(action, place.ID, refuseAlreadyBound, "у места уже есть встреча"), 0
	}
	if refusal, wait := a.missesLeft(person, chatLimit, long, action, place.ID); refusal != nil {
		return store.Binding{}, refusal, wait
	}
	code, live, found, err := b.Store.CodeByHash(ctx, bindcode.Hash(a.bindKey, canon, long), long)
	switch {
	case err != nil:
		return store.Binding{}, a.broke(action, place.ID, err), 0
	case !found:
		now := a.now()
		a.personMisses.take(person, now)
		a.chatMisses.take(chatLimit, now)
		if !long {
			a.shortMisses.take(everyone, now)
		}
		return store.Binding{}, a.declined(action, place.ID, refuseCodeInvalid, "кода нет"), 0
	case !live:
		return store.Binding{}, a.declined(action, place.ID, refuseCodeExpired, "код истёк, отменён или использован"), 0
	}
	if refusal, wait := a.over(a.chatBinds, chatLimit, false, action, place.ID); refusal != nil {
		return store.Binding{}, refusal, wait
	}
	topic, err := a.topicOf(ctx, b, place)
	if err != nil {
		return store.Binding{}, a.broke(action, place.ID, err), 0
	}
	binding, err := b.Store.BindByCode(ctx, code.ID, store.Binding{PlaceID: place.ID, RoomID: code.RoomID,
		Title: code.Title, PriorTitle: code.Title, Method: ask.Method, BoundBy: ask.UserID},
		store.Issue{UserKey: a.revocationKey(ask.UserID), At: ask.IssuedAt})
	switch {
	case errors.Is(err, store.ErrCodeSpent):
		return store.Binding{}, a.declined(action, place.ID, refuseCodeExpired, "код использован тем временем"), 0
	case errors.Is(err, store.ErrBound):
		return store.Binding{}, a.declined(action, place.ID, refuseAlreadyBound, "место привязали тем временем"), 0
	case errors.Is(err, store.ErrRoomBound):
		return store.Binding{}, a.declined(action, place.ID, refuseCodeExpired, "встреча уже у другого места"), 0
	case errors.Is(err, store.ErrRevoked):
		return store.Binding{}, a.declined(action, place.ID, refuseSession, erasedReason), 0
	case err != nil:
		return store.Binding{}, a.broke(action, place.ID, err), 0
	}
	if err := a.placeFlags(ctx, b, binding.RoomID); err != nil {
		reason, refusal := store.RevokedCoreFailed, refuseOff
		if errors.Is(err, core.ErrRoomGone) {
			reason, refusal = store.RevokedRoomGone, refuseMeetingGone
		}
		a.log.Warn("Mini App: флаги встречи не поставлены — привязка снята", "action", action, "code", refusal.Code,
			"place", place.ID, "reason", reason, "error", err.Error())
		if _, _, err := b.Store.Unbind(ctx, place.ID, binding.RoomID, reason); err != nil {
			a.log.Error("Mini App: привязка без флагов не снята", "action", action, "place", place.ID,
				"error", err.Error())
		}
		a.refreshDoor(ctx, b, action, place.ID)
		return store.Binding{}, &refusal, 0
	}
	a.retitle(ctx, b, action, place.ID)
	a.refreshDoor(ctx, b, action, place.ID)
	a.chatBinds.take(chatLimit, a.now())
	a.log.Info("Mini App", "action", action, "place", place.ID, "method", ask.Method)
	binding.Title = places.Title(topic.Name, chat.Title)
	return binding, nil, 0
}

// Burn гасит код привязки code (как прислан: длинный или короткий), если он ещё жив, и говорит, погасил ли. Роутер
// гасит так код из команды `/start@бот <код>` в беседе, которая встречу не привязала: команду видят участники беседы.
// Гаснет именно этот код — по его хэшу (store.BurnCode), а не живой код его встречи: им мог стать уже другой. Без
// пределов и промахов и без ответа человеку (в беседу бот не пишет — оракула нет): погасить код может только тот, кто
// его знает, — тот же, кто мог бы им привязать. Не код по образцу — false без ошибки. В журнал Burn не пишет — пишет
// роутер, без кода. Ошибка — учёт не подключён или не ответил.
func (a *API) Burn(ctx context.Context, code string) (bool, error) {
	canon, long, ok := bindcode.Parse(code)
	if !ok {
		return false, nil
	}
	b := a.backend.Load()
	if b == nil {
		return false, errors.New("гашение кода привязки: база не подключена")
	}
	return b.Store.BurnCode(ctx, bindcode.Hash(a.bindKey, canon, long), long)
}

// missesLeft — у человека person, беседы chat и (у короткого кода, long false) всей службы ещё есть промахи (проверка,
// без траты): за пределом — отказ TG_RATE_LIMIT и сколько ждать. Redeem зовёт её второй раз под замком места, прямо
// перед поиском кода (Ruling 9).
func (a *API) missesLeft(person, chat string, long bool, action, place string) (*Refusal, time.Duration) {
	if refusal, wait := a.over(a.personMisses, person, false, action, place); refusal != nil {
		return refusal, wait
	}
	if refusal, wait := a.over(a.chatMisses, chat, false, action, place); refusal != nil {
		return refusal, wait
	}
	if !long {
		return a.over(a.shortMisses, everyone, false, action, place)
	}
	return nil, 0
}

// over — предел l по ключу key сейчас: spend — take (засчитан), иначе peek. За пределом — отказ TG_RATE_LIMIT (в журнал
// — первый подряд) и сколько ждать.
func (a *API) over(l *limiter, key string, spend bool, action, place string) (*Refusal, time.Duration) {
	ok, wait, first := l.check(key, a.now(), spend)
	if ok {
		return nil, 0
	}
	return a.throttled(first, action, place), wait
}

// placeFlags ставит встрече roomID флаги встречи беседы по учёту — только что привязанной: закрыта местом и закреплена
// (Doors.SettleFlags — под замком встречи, общим с отвязкой и сверкой, Ruling 32: их запросы одной встречи не
// перемешиваются, и последний говорит ядру то, что в учёте). Ядро не ответило по существу (uncertain) — один повтор
// после retryPause: учёт тот же — тот же итог. ErrRoomGone (привязку служба мест уже сняла) — как есть.
func (a *API) placeFlags(ctx context.Context, b *Backend, roomID string) error {
	_, err := b.Doors.SettleFlags(ctx, roomID)
	if err == nil || errors.Is(err, core.ErrRoomGone) || !uncertain(err) {
		return err
	}
	select {
	case <-time.After(a.retryPause):
	case <-ctx.Done():
		return err
	}
	_, err = b.Doors.SettleFlags(ctx, roomID)
	return err
}
