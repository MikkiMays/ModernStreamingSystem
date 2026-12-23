package api

// Аккаунт на сайте (шаг 6, spec §7.12; план — задача 6): что вошедший через Telegram делает на сайте Cord. Все ручки
// — под cookie сессии устройства (withWebSession, web.go): кто пришёл, решает она, а изменяющие запросы принимаются
// только со страницы Cord (решение 9 — проверка стоит в обёртке, до обработчика).
//
//   - `PATCH web/me`, `DELETE web/me` — «Невидимка» и «Удалить мои данные»: те же обработчики, что у Mini App
//     (me.go), с доказательством сайта; удаление ещё стирает cookie этого браузера.
//   - `GET web/home` — главная вошедшего: хаб Mini App (hubAnswerOf) и полка аккаунта одним ответом.
//   - `PUT`, `PATCH`, `DELETE web/shelf/{room}` — звезда, закрепление и своё название, «Убрать из аккаунта».
//   - `POST web/shelf/import` — перенос полки устройства в аккаунт.
//   - `POST web/enter` — вход во встречу: с полки аккаунта (`room`) или во встречу беседы (`place`).
//
// Полка аккаунта — два места учёта (решение 11): список и последние известные название и код — у службы (store,
// shelf), право войти — строка «встреча + личность» ядра. Истину о встрече служба каждый раз спрашивает у ядра;
// расхождение лечится само: ядро ответило `gone` — строка стёрта.
//
// Решение контролёра 10 (безопасность входа). Ядро под ручательством службы (`admit: true`) заводит участником любую
// личность — без лобби и кода, поэтому ручательство уходит только из двери беседы (enterPlace, handlers.go): после
// спроса членства этого человека в беседе и только во встречу действующей привязки её места. Вход с полки в обычную
// встречу идёт без ручательства (`admit: false`): ядро впустит только личность, уже связанную с участником этой
// встречи. Встречу полки потом привязали к беседе — вход идёт дверью беседы (решение 15, Review Focus 4); привязку
// сняли — встреча снова обычная. Цена ошибки — создатель обычной встречи, привязанной к беседе, в которой он не
// состоит, через аккаунт в неё не войдёт (на своём устройстве входит как раньше).
//
// Решение (свой аватар с сайта): `PATCH web/me` правит только «Невидимку»; тело с полем `avatar` отвергается. План
// называет ручку «прежним editMe», а «Вне объёма» плана исключает свой аватар с сайта (сверка, В-12) — сужена
// поверхность: картинку с чужого компьютера по одной cookie не сменить. Цена — аватар меняется только в Mini App.
//
// Решение (полка — не рычаг на ядро; сверка, Ruling 15): один опрос главной спрашивает ядро не больше чем о homeRooms
// встречах — закреплённых и последних по входу, остальные идут из учёта без состояния; ответ ядра помнится
// homeRemember на человека. Цена — у человека с сотней встреч дальние строки без «идёт», а состояние отстаёт до 10 с.
//
// Решение (связь без строки; сверка, Ruling 13): ядро связало личность, а строка полки не записалась (полка полна,
// человека стёрли, учёт не ответил) — связь снимается (`unlink`): без строки полки служба во встречу не ведёт, и
// строка «встреча + личность» жила бы в ядре до конца жизни встречи. Не трогаются связи встреч, что лежали на полке и
// до запроса. Перенос отказывает до ядра, если на полке больше ShelfMax − importRoom встреч: сколько их свяжет ядро,
// служба заранее не знает. Цена — отмена сама может не дойти до ядра (в журнал): связь тогда остаётся до «Убрать».
//
// В журнале — действие, код отказа, номер места (у входа в беседу) и причина словом: ни номеров людей и встреч, ни
// личности и её хэша, ни пропуска встречи, ни секрета профиля устройства, ни имён и названий.

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

const (
	// homeRooms — о стольких встречах полки один опрос главной спрашивает ядро (одна пачка двери `shelf`).
	homeRooms = 100
	// homeRemember — столько служба помнит, что ядро сказало о полке человека.
	homeRemember = 10 * time.Second
	// homePeople — о скольких людях служба помнит ответ ядра о полке разом: память контейнера мала. Сверх того ответ
	// не запоминается — следующий опрос спросит ядро заново.
	homePeople = 512
	// importRoom — столько встреч ядро связывает одним переносом самое большее (`RoomService.IMPORT_LIMIT`): столько
	// места на полке перенос требует заранее.
	importRoom = 50
)

// refuseUnknown — встречи нет на полке человека: тот же код и фраза, что у ядра на вход личности, не связанной с
// участником встречи (`RoomService.enterByIdentity`), — веб его уже знает. Ядро об этом не спрашивается: служба ведёт
// во встречу только с полки.
var refuseUnknown = Refusal{http.StatusForbidden, "IDENTITY_UNKNOWN", "Вы ещё не участник этой встречи"}

// shelfAnswer — строка полки аккаунта (веб — `AccountRoom`): встреча, её название и код (от ядра; ядро молчит —
// последние известные), состояние по ядру (`live`, `open`, `closed`; null — ядро не спрошено или не ответило), люди
// на связи, создатель ли связанный с аккаунтом участник, закрыта ли встреча местом; закреплена ли, своё название
// (null — нет), когда сохранена и когда в неё последний раз входили с полки (RFC 3339, UTC).
type shelfAnswer struct {
	RoomID    string  `json:"roomId"`
	Title     string  `json:"title"`
	Code      string  `json:"code"`
	State     *string `json:"state"`
	People    int     `json:"people"`
	Owner     bool    `json:"owner"`
	Bound     bool    `json:"bound"`
	Pinned    bool    `json:"pinned"`
	Alias     *string `json:"alias"`
	SavedAt   string  `json:"savedAt"`
	EnteredAt string  `json:"enteredAt"`
}

// shelfRowOf — строка полки row для ответа; seen — что о встрече сказало ядро (nil — не сказало: название и код — из
// учёта, состояния нет). Пустое название или код ядра известных не заменяют.
func shelfRowOf(row store.ShelfRow, seen *core.ShelfRoom) shelfAnswer {
	answer := shelfAnswer{RoomID: row.RoomID, Title: row.Title, Code: row.Code, Pinned: row.Pinned,
		Alias: optional(row.Alias), SavedAt: row.SavedAt.UTC().Format(time.RFC3339),
		EnteredAt: row.EnteredAt.UTC().Format(time.RFC3339)}
	if seen == nil {
		return answer
	}
	state := seen.State
	answer.State, answer.People, answer.Owner, answer.Bound = &state, seen.People, seen.Owner, seen.Bound
	if seen.Title != "" {
		answer.Title = seen.Title
	}
	if seen.Code != "" {
		answer.Code = seen.Code
	}
	return answer
}

// shelfMemory — что ядро сказало о полках людей, на homeRemember: главную опрашивают раз в 15 с с каждой вкладки, и
// без памяти несколько вкладок или частый опрос били бы по ядру разбором записей встреч. В памяти — только встречи,
// о которых ядро ответило по существу (не `gone`). Перезапуск память забывает. Безопасна для одновременных вызовов;
// отданный ответ не меняется — его только читают.
type shelfMemory struct {
	mu     sync.Mutex
	people map[int64]shelfKept
}

// shelfKept — ответ ядра о полке человека и когда о ней спросили.
type shelfKept struct {
	at    time.Time
	rooms map[string]core.ShelfRoom
}

// get — ответ ядра о полке человека userID, если он моложе homeRemember.
func (m *shelfMemory) get(userID int64, now time.Time) (map[string]core.ShelfRoom, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	kept, ok := m.people[userID]
	if !ok || now.Sub(kept.at) >= homeRemember || now.Before(kept.at) {
		return nil, false
	}
	return kept.rooms, true
}

// put запоминает ответ ядра rooms о полке человека userID, спрошенный в момент at. Память полна — сначала уходят
// ответы старше homeRemember; не помогло — ответ не запоминается.
func (m *shelfMemory) put(userID int64, rooms map[string]core.ShelfRoom, at time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.people == nil {
		m.people = map[int64]shelfKept{}
	}
	if _, known := m.people[userID]; !known && len(m.people) >= homePeople {
		for id, kept := range m.people {
			if at.Sub(kept.at) >= homeRemember {
				delete(m.people, id)
			}
		}
		if len(m.people) >= homePeople {
			return
		}
	}
	m.people[userID] = shelfKept{at: at, rooms: rooms}
}

// forget — полка человека userID изменилась (звезда, «Убрать», перенос, вход): следующий опрос спросит ядро заново.
func (m *shelfMemory) forget(userID int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.people, userID)
}

// identityOf — личность человека userID в base64url (так её ждёт ядро) и он сам из учёта. Личности нет — человека
// стёрли: отказ by.refused (сайт тихо становится «не вошёл»); учёт не ответил — TG_OFF.
func (a *API) identityOf(w http.ResponseWriter, ctx context.Context, b *Backend, action string, userID int64,
	by proof) (store.Person, string, bool) {
	person, identity, found, err := b.Store.Identity(ctx, userID)
	if err != nil {
		a.failed(w, action, "", err)
		return store.Person{}, "", false
	}
	if !found {
		a.refusedAt(w, action, "", by.refused, "личности нет")
		return store.Person{}, "", false
	}
	return person, base64.RawURLEncoding.EncodeToString(identity), true
}

// shelfRoomOf — номер встречи из пути `web/shelf/{room}`, как его хранит полка и пишет ядро: UUID строчными; false —
// не UUID.
func shelfRoomOf(r *http.Request) (string, bool) {
	room := r.PathValue("room")
	return strings.ToLower(room), uuidText.MatchString(room)
}

// siteClient — слово клиента сайта для ядра (`X-Cord-Client`, решение 18): `web`, `desktop` или `android`, как его
// прислал веб; иное, несколько значений и `telegram` — `web`: «откуда» в аналитике остаётся правдой, а чужим словом
// клиента с сайта не назваться.
func siteClient(r *http.Request) string {
	if sent := r.Header.Values("X-Cord-Client"); len(sent) == 1 {
		switch sent[0] {
		case "web", "desktop", "android":
			return sent[0]
		}
	}
	return "web"
}

// webEditMe — `PATCH web/me` `{invisible?}`: «Невидимка» с сайта; ответ — профиль, как у `GET web/me`. Тот же
// обработчик и предел правок, что у Mini App (editProfile), без аватара (решение в начале файла).
func (a *API) webEditMe(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	a.editProfile(w, r, b, "web-me-edit", s.UserID, a.byWebSession(s), false)
}

// webEraseMe — `DELETE web/me`: «Удалить мои данные» с сайта — как в Mini App (eraseProfile: ядро забывает личность,
// учёт стирает человека, а с ним каскадом — сессии сайта и полку) и ещё стирает cookie этого браузера. Ответ — 204.
// Не получилось (ядро не забыло, учёт не ответил, предел) — cookie цела: человек всё ещё вошёл.
func (a *API) webEraseMe(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	if !a.eraseProfile(w, r, b, "web-erase", s.UserID, a.byWebSession(s)) {
		return
	}
	a.shelves.forget(s.UserID)
	// Обёртка могла продлить cookie этим же ответом: остаётся одна строка — стирающая.
	w.Header().Del("Set-Cookie")
	dropSessionCookie(w)
	w.WriteHeader(http.StatusNoContent)
}

// homeAnswer — ответ `GET web/home` (веб — `AccountHome`): вошедший (имя во встречах и адрес картинки; null —
// картинки нет), «Сейчас идут», беседы и друзья — как у хаба Mini App (у места ещё `roomId` — его встреча), и полка
// аккаунта. Списки — всегда массивы.
type homeAnswer struct {
	Me      homeMe            `json:"me"`
	Live    []hubLiveAnswer   `json:"live"`
	Places  []hubPlaceAnswer  `json:"places"`
	Friends []hubFriendAnswer `json:"friends"`
	Shelf   []shelfAnswer     `json:"shelf"`
}

type homeMe struct {
	Name   string  `json:"name"`
	Avatar *string `json:"avatar"`
}

// webHome — `GET web/home`: главная вошедшего. Опрашивается раз в 15 с, пока вкладка видна; предел — общий с хабом
// Mini App и профилем (hubs). Ответ не кэшируется; удачный опрос — в журнал уровнем Debug.
//
// Хаб — как у Mini App (hubAnswerOf). Место, чьё членство подтверждено, называет свою встречу (`roomId`, решение
// контролёра 11): по нему веб не повторяет встречу беседы строкой избранного устройства; у прочих мест поля нет.
//
// Полка — строки учёта по порядку (закреплённые, затем по последнему входу). Встреча с действующей привязкой, чьё
// место есть в беседах ответа, в полку не идёт — на главной она одна, беседой; строка в учёте цела. О первых
// homeRooms из остальных спрошено ядро (shelfStates): `gone` — строка стёрта и в ответ не идёт; прочие — с
// состоянием. Ядро не ответило и строки сверх homeRooms — из учёта: последние известные название и код, `state:
// null`, людей 0 (Review Focus 5).
func (a *API) webHome(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-home"
	if !a.within(w, a.hubs, personKey(s.UserID), action, "") {
		return
	}
	ctx, by := r.Context(), a.byWebSession(s)
	hub, refusal := a.hubAnswerOf(ctx, b, action, s.UserID, by)
	if refusal != nil {
		refuse(w, *refusal, 0)
		return
	}
	profile, ok := a.profileOf(w, ctx, b, action, s.UserID, by.refused)
	if !ok {
		return
	}
	rows, err := b.Store.Shelf(ctx, s.UserID)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	asPlace := map[string]bool{}
	for i := range hub.Places {
		place := &hub.Places[i]
		if place.room == "" {
			continue
		}
		asPlace[strings.ToLower(place.room)] = true
		if place.trusted {
			place.RoomID = optional(place.room)
		}
	}
	listed := make([]store.ShelfRow, 0, len(rows))
	for _, row := range rows {
		if !asPlace[row.RoomID] {
			listed = append(listed, row)
		}
	}
	answer := homeAnswer{Me: homeMe{Name: participantName(profile.FirstName, profile.LastName),
		Avatar: optional(MediaPath(profile.Picture.Key))}, Live: hub.Live, Places: hub.Places, Friends: hub.Friends,
		Shelf: []shelfAnswer{}}
	if len(listed) > 0 {
		_, identity, ok := a.identityOf(w, ctx, b, action, s.UserID, by)
		if !ok {
			return
		}
		asked := listed[:min(len(listed), homeRooms)]
		seen, gone := a.shelfStates(ctx, b, action, s.UserID, identity, asked, true)
		for _, row := range listed {
			if gone[row.RoomID] {
				continue
			}
			if state, ok := seen[row.RoomID]; ok {
				answer.Shelf = append(answer.Shelf, shelfRowOf(row, &state))
			} else {
				answer.Shelf = append(answer.Shelf, shelfRowOf(row, nil))
			}
		}
	}
	a.log.Debug(journal(action), "action", action)
	writeJSON(w, http.StatusOK, answer)
}

// shelfStates — что ядро говорит о встречах rows полки человека userID (личность identity; не больше homeRooms
// встреч): seen — встречи, о которых ядро ответило по существу, gone — те, которых нет или где личность не связана.
// Ядро не ответило — оба пусты: вызвавший отвечает из учёта.
//
// Ответ моложе homeRemember — из памяти, без запроса, если память знает все спрошенные встречи; иначе — ядро
// (core.Shelf: 2 с, без повтора). remember — запомнить ответ как ответ о полке человека (главная); правка одной строки
// память читает, но своим ответом об одной встрече её не заменяет.
//
// Ответ ядра ложится в учёт: строки `gone` стёрты (store.ShelfDrop), название и код прочих — последние известные
// (store.ShelfNote; пустое известного не заменяет). Сбой учёта — только в журнал: ответ человеку от него не меняется.
// Молчание ядра — в журнал первым отказом подряд (главную опрашивают раз в 15 с с каждой вкладки), без номеров
// встреч и личности (core.Shelf их из ошибки убирает).
func (a *API) shelfStates(ctx context.Context, b *Backend, action string, userID int64, identity string,
	rows []store.ShelfRow, remember bool) (seen map[string]core.ShelfRoom, gone map[string]bool) {
	if len(rows) == 0 {
		return nil, nil
	}
	now := a.now()
	if kept, ok := a.shelves.get(userID, now); ok {
		whole := true
		for _, row := range rows {
			if _, known := kept[row.RoomID]; !known {
				whole = false
				break
			}
		}
		if whole {
			return kept, nil
		}
	}
	ids := make([]string, len(rows))
	known := make(map[string]store.ShelfRow, len(rows))
	for i, row := range rows {
		ids[i], known[row.RoomID] = row.RoomID, row
	}
	answers, err := b.Core.Shelf(ctx, identity, ids)
	switch {
	case err == nil:
		a.shelfSilent.Store(false)
	case ctx.Err() != nil:
		// Ушёл сам спросивший (вкладку закрыли) — о ядре это ничего не говорит.
		return nil, nil
	default:
		if a.shelfSilent.CompareAndSwap(false, true) {
			a.log.Warn(journal(action)+": ядро не ответило о полке — она из учёта, без состояния встреч",
				"action", action, "error", err.Error())
		}
		return nil, nil
	}
	seen, gone = make(map[string]core.ShelfRoom, len(answers)), map[string]bool{}
	var dropped []string
	var noted []store.ShelfSeen
	for _, answer := range answers {
		id := strings.ToLower(answer.RoomID)
		row, asked := known[id]
		if !asked {
			continue
		}
		if answer.State == core.ShelfGone {
			gone[id] = true
			dropped = append(dropped, id)
			continue
		}
		answer.RoomID = id
		seen[id] = answer
		noted = append(noted, store.ShelfSeen{RoomID: id, Title: cmpOr(answer.Title, row.Title),
			Code: cmpOr(answer.Code, row.Code)})
	}
	if len(dropped) > 0 {
		if err := b.Store.ShelfDrop(ctx, userID, dropped...); err != nil {
			a.log.Warn(journal(action)+": строки встреч, которых нет, не стёрты с полки", "action", action,
				"error", storeFailure(err))
		}
	}
	if err := b.Store.ShelfNote(ctx, userID, noted); err != nil {
		a.log.Warn(journal(action)+": названия полки не записаны", "action", action, "error", storeFailure(err))
	}
	if remember {
		a.shelves.put(userID, seen, now)
	}
	return seen, gone
}

// cmpOr — value, а если оно пусто — fallback.
func cmpOr(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

// shelfPut — `PUT web/shelf/{room}` `{credential}`: звезда вошедшего (решение 13). Пропуск встречи, с которым человек
// в ней сидит, едет службе в теле; она передаёт его ядру ключом службы и не хранит. Ответ — строка полки.
//
// Порядок: адрес человека от шлюза (по нему ядро считает пределы звезды) → предел правок полки — до тела (SEC-004) →
// номер встречи и тело (INVALID_REQUEST) → на полке есть место (иначе `409 TG_SHELF_FULL` без запроса к ядру; повтор
// уже лежащей встречи идёт и на полной полке) → личность → ядро связывает её с участником пропуска (core.Link; отказы
// ядра — как есть, со своим кодом и без его фразы: `403 LINKED_ELSEWHERE`, `403 TELEGRAM_ONLY`, `404 ROOM_NOT_FOUND`…)
// → строка полки с названием и кодом от ядра (store.ShelfPut, по доказательству сессии сайта).
//
// Строка не записалась — снята связь, которую завела эта звезда (ответ ядра `created`; unshelved). Связь, что была и
// до неё, остаётся: она могла прийти дверью беседы во встрече, которую потом отвязали, и отмена выгнала бы человека из
// встречи (сеанс Mini App) и убила бы его пропуск (волна правок А). Ядро не ответило по существу или ответило не той
// встречей — завело ли оно связь, неизвестно, и отмены нет: без строки полки служба во встречу не ведёт, повтор звезды
// связь дописывает, а «Убрать из аккаунта» и «Удалить мои данные» её снимают. Работа после запроса к ядру доводится
// до конца и без страницы (не дольше coreWork): иначе связь осталась бы без строки.
func (a *API) shelfPut(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-shelf-put"
	address, ok := a.address(w, r, action, "")
	if !ok {
		return
	}
	if !a.within(w, a.shelfEdits, personKey(s.UserID), action, "") {
		return
	}
	room, ok := shelfRoomOf(r)
	var body struct {
		Credential string `json:"credential"`
	}
	if !decodeBody(r, &body) || !ok || body.Credential == "" || len(body.Credential) > credentialMax {
		a.refusedAt(w, action, "", refuseInvalid, "номер встречи или тело не по образцу")
		return
	}
	ctx, by := r.Context(), a.byWebSession(s)
	had, err := b.Store.ShelfHas(ctx, s.UserID, room)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	if !had {
		count, err := b.Store.ShelfCount(ctx, s.UserID)
		if err != nil {
			a.failed(w, action, "", err)
			return
		}
		if count >= store.ShelfMax {
			a.refusedAt(w, action, "", refuseShelfFull, "полка полна")
			return
		}
	}
	_, identity, ok := a.identityOf(w, ctx, b, action, s.UserID, by)
	if !ok {
		return
	}
	picture := avatar(ctx, b, s.UserID)

	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	linked, err := b.Core.Link(work, address, room, identity, body.Credential, picture)
	if err != nil {
		// Отказ по существу связи не оставил. Ядро не ответило по существу (обрыв, срок, 5xx без отказа) — связать оно
		// могло и успеть, но и связь могла быть до звезды: отмены нет.
		a.coreRefused(w, action, "", err)
		return
	}
	if !strings.EqualFold(linked.RoomID, room) || linked.State == core.ShelfGone {
		// Такому ответу не верят ни в чём, и в `created` тоже: отмены нет, как у ответа, которого не было.
		a.log.Error(journal(action)+": ядро ответило на звезду не той встречей", "action", action,
			"code", refuseOff.Code)
		refuse(w, refuseOff, 0)
		return
	}
	// Связь, которую завела эта звезда: её и снимать, если строка не запишется.
	var fresh []string
	if linked.Created {
		fresh = []string{room}
	}
	rows, _, err := b.Store.ShelfPut(work, s.UserID,
		[]store.ShelfSeen{{RoomID: room, Title: linked.Title, Code: linked.Code}}, a.now(), by.issue)
	if err == nil && len(rows) != 1 {
		err = errors.New("полка: запись не вернула строку")
	}
	if err != nil {
		a.unshelved(w, work, b, action, identity, by, err, fresh, []string{room})
		return
	}
	a.shelves.forget(s.UserID)
	a.log.Info(journal(action), "action", action, "place", "")
	writeJSON(w, http.StatusOK, shelfRowOf(rows[0], &linked))
}

// unshelved — ядро связало личность identity со встречами, а запись на полку не прошла (сверка, Ruling 13): связи
// сняты, человеку — отказ. Человека стёрли, пока шёл запрос (store.ErrRevoked), — сняты все связи запроса (all: у
// стёртого полки нет) и отказ сессии by.refused; полка наполнилась тем временем (store.ErrShelfFull) — `409
// TG_SHELF_FULL`; сбой учёта — TG_OFF. В двух последних случаях сняты только связи, которые завёл сам запрос (fresh: по
// ответу ядра `created`): связь, что была до него, — с полки или дверью беседы, — не его, и отмена выгнала бы человека.
func (a *API) unshelved(w http.ResponseWriter, ctx context.Context, b *Backend, action, identity string, by proof,
	err error, fresh, all []string) {
	switch {
	case errors.Is(err, store.ErrRevoked):
		a.unlink(ctx, b, action, identity, all)
		a.refusedAt(w, action, "", by.refused, erasedReason)
	case errors.Is(err, store.ErrShelfFull):
		a.unlink(ctx, b, action, identity, fresh)
		a.refusedAt(w, action, "", refuseShelfFull, "полка наполнилась, пока шёл запрос")
	default:
		a.unlink(ctx, b, action, identity, fresh)
		a.failed(w, action, "", err)
	}
}

// unlink — ядро снимает связь личности identity с участниками встреч rooms (core.Unlink; снимать нечего — тоже
// успех). Ядро не сняло — только журнал: сколько связей осталось и первая причина (ошибки core.Unlink — без
// личности, фразы ядра и номера встречи). Без строки полки служба во встречу не ведёт, так что оставшаяся связь входа
// не даёт.
func (a *API) unlink(ctx context.Context, b *Backend, action, identity string, rooms []string) {
	var failed int
	var first error
	for _, room := range rooms {
		if err := b.Core.Unlink(ctx, room, identity); err != nil {
			if failed++; first == nil {
				first = err
			}
		}
	}
	if failed > 0 {
		a.log.Warn(journal(action)+": связь в ядре не снята", "action", action, "left", failed,
			"error", first.Error())
	}
}

// shelfEdit — `PATCH web/shelf/{room}` `{pinned?, alias?}`: закрепить или открепить встречу полки и назвать её
// по-своему (до 80 знаков; пустая строка своё название снимает). Поля нет или оно null — не трогается. Ответ —
// строка после правки, с состоянием от ядра (из памяти главной или спросом об одной встрече; ядро не ответило —
// `state: null`).
//
// Порядок: предел правок полки — до тела → тело (INVALID_REQUEST; и своё название длиннее предела) → правка строки
// этого человека (store.ShelfEdit). Строки нет — встреча не с его полки, чужая, номер не UUID — `404` без кода: веб
// читает его как «такой строки нет». Ядро о встрече ответило `gone` — строка стёрта, тот же `404`.
func (a *API) shelfEdit(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-shelf-edit"
	if !a.within(w, a.shelfEdits, personKey(s.UserID), action, "") {
		return
	}
	var body struct {
		Pinned *bool   `json:"pinned"`
		Alias  *string `json:"alias"`
	}
	if !decodeBody(r, &body) {
		a.refusedAt(w, action, "", refuseInvalid, "тело не разобрано")
		return
	}
	ctx, by := r.Context(), a.byWebSession(s)
	room, _ := shelfRoomOf(r)
	row, found, err := b.Store.ShelfEdit(ctx, s.UserID, room, body.Pinned, body.Alias)
	if errors.Is(err, store.ErrShelfAlias) {
		a.refusedAt(w, action, "", refuseInvalid, "своё название не годится")
		return
	}
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	if !found {
		a.noRow(w, action, "строки полки нет")
		return
	}
	_, identity, ok := a.identityOf(w, ctx, b, action, s.UserID, by)
	if !ok {
		return
	}
	seen, gone := a.shelfStates(ctx, b, action, s.UserID, identity, []store.ShelfRow{row}, false)
	if gone[row.RoomID] {
		a.noRow(w, action, "встречи в ядре нет — строка стёрта")
		return
	}
	a.log.Info(journal(action), "action", action, "place", "")
	if state, ok := seen[row.RoomID]; ok {
		writeJSON(w, http.StatusOK, shelfRowOf(row, &state))
		return
	}
	writeJSON(w, http.StatusOK, shelfRowOf(row, nil))
}

// noRow — ответ «такой строки полки нет»: `404` без тела и кода (так веб отличает его от отказов службы и ядра).
func (a *API) noRow(w http.ResponseWriter, action, reason string) {
	a.log.Info(journal(action)+": отказ", "action", action, "status", http.StatusNotFound, "reason", reason)
	w.WriteHeader(http.StatusNotFound)
}

// shelfDrop — `DELETE web/shelf/{room}`: «Убрать из аккаунта». Ответ — 204, и когда встречи на полке нет.
//
// Порядок: предел правок полки → номер встречи (INVALID_REQUEST) → личность → строка полки стёрта (store.ShelfDrop)
// → ядро снимает связь личности с участником (core.Unlink). Сначала строка: без неё служба во встречу не ведёт, так
// что ядро, не снявшее связь, — только строка журнала (unlink). Работа доводится до конца и без страницы.
//
// Ядро дверь зовут и без строки полки: связь могла остаться от звезды, чья строка не записалась. Снимается только
// связь личности самого человека; у встречи, закрытой местом, ядро её не трогает.
func (a *API) shelfDrop(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-shelf-drop"
	if !a.within(w, a.shelfEdits, personKey(s.UserID), action, "") {
		return
	}
	room, ok := shelfRoomOf(r)
	if !ok {
		a.refusedAt(w, action, "", refuseInvalid, "номер встречи не по образцу")
		return
	}
	_, identity, ok := a.identityOf(w, r.Context(), b, action, s.UserID, a.byWebSession(s))
	if !ok {
		return
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), coreWork)
	defer cancel()
	if err := b.Store.ShelfDrop(work, s.UserID, room); err != nil {
		a.failed(w, action, "", err)
		return
	}
	a.unlink(work, b, action, identity, []string{room})
	a.shelves.forget(s.UserID)
	a.log.Info(journal(action), "action", action, "place", "")
	w.WriteHeader(http.StatusNoContent)
}

// importAnswer — ответ `POST web/shelf/import`: сколько встреч добавлено на полку и строки всех встреч переноса.
type importAnswer struct {
	Added int           `json:"added"`
	Rooms []shelfAnswer `json:"rooms"`
}

// shelfImport — `POST web/shelf/import` `{profile}`: перенос полки устройства в аккаунт (решение 13). Секрет профиля
// устройства (43 знака base64url, как в `X-Cord-Profile`) едет службе в теле; она передаёт его ядру ключом службы и
// не хранит. Ядро связывает личность с участником каждой записи избранного устройства, служба кладёт связанное на
// полку. Ответ — `{added, rooms}`; избранное устройства не меняется.
//
// Порядок: адрес человека от шлюза → предел переносов (5 в час: перенос идёт под общим замком ядра) — до тела → тело
// (INVALID_REQUEST) → на полке не больше ShelfMax − importRoom встреч (иначе `409 TG_SHELF_FULL` до ядра) → личность
// → ядро (core.Import; отказы — как есть) → строки полки (store.ShelfPut). Строки не записались — сняты связи, которые
// завёл сам перенос (ответ ядра `created`; unshelved): ни встреч, что лежали на полке и до переноса, ни связей,
// пришедших раньше дверью беседы, отмена не трогает (волна правок А).
func (a *API) shelfImport(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-import"
	address, ok := a.address(w, r, action, "")
	if !ok {
		return
	}
	if !a.within(w, a.shelfImports, personKey(s.UserID), action, "") {
		return
	}
	var body struct {
		Profile string `json:"profile"`
	}
	if !decodeBody(r, &body) || !webToken.MatchString(body.Profile) {
		a.refusedAt(w, action, "", refuseInvalid, "тело не по образцу")
		return
	}
	ctx, by := r.Context(), a.byWebSession(s)
	count, err := b.Store.ShelfCount(ctx, s.UserID)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	if count > store.ShelfMax-importRoom {
		a.refusedAt(w, action, "", refuseShelfFull, "на полке нет места переносу")
		return
	}
	_, identity, ok := a.identityOf(w, ctx, b, action, s.UserID, by)
	if !ok {
		return
	}
	picture := avatar(ctx, b, s.UserID)

	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	linked, err := b.Core.Import(work, address, identity, body.Profile, picture)
	if err != nil {
		a.coreRefused(w, action, "", err)
		return
	}
	states := make(map[string]core.ShelfRoom, len(linked))
	var put []store.ShelfSeen
	var fresh, all []string
	for _, room := range linked {
		id := strings.ToLower(room.RoomID)
		if _, twice := states[id]; twice || !uuidText.MatchString(id) || room.State == core.ShelfGone {
			continue
		}
		room.RoomID = id
		states[id] = room
		put = append(put, store.ShelfSeen{RoomID: id, Title: room.Title, Code: room.Code})
		if all = append(all, id); room.Created {
			fresh = append(fresh, id)
		}
	}
	answer := importAnswer{Rooms: []shelfAnswer{}}
	if len(put) > 0 {
		rows, added, err := b.Store.ShelfPut(work, s.UserID, put, a.now(), by.issue)
		if err != nil {
			a.unshelved(w, work, b, action, identity, by, err, fresh, all)
			return
		}
		answer.Added = added
		for _, row := range rows {
			state := states[row.RoomID]
			answer.Rooms = append(answer.Rooms, shelfRowOf(row, &state))
		}
		a.shelves.forget(s.UserID)
	}
	a.log.Info(journal(action), "action", action, "place", "")
	writeJSON(w, http.StatusOK, answer)
}

// webEnter — `POST web/enter` `{room | place, name?, commandId?, leave?}`: вход во встречу из аккаунта. Цель — ровно
// одна: встреча полки (`room`) или место беседы (`place`); иначе — INVALID_REQUEST. Ответ — Admission ядра как есть.
//
// Порядок: адрес человека от шлюза → предел входов — общий с Mini App, до тела → тело → цель.
//
//   - `place` — дверь беседы (enterPlace): членство, ручательство, имя из Telegram (присланное не берётся — как в
//     Mini App), друзья.
//   - `room` — встреча должна лежать на полке человека: нет строки — `403 IDENTITY_UNKNOWN` фразой ядра, и ядро о
//     попытке не знает. У встречи действующая привязка к месту беседы — вход идёт дверью этой беседы (enterPlace:
//     членство спрошено, без него — `403 TG_NOT_MEMBER` и ни одного запроса входа к ядру). Иначе — обычная встреча
//     (enterShelf): ядру `admit: false`.
//
// `commandId` — номер команды от веба (UUID; нет — свой): повтор того же входа ядро узнаёт по нему. Клиент ядру —
// слово клиента сайта (siteClient). Вошёл — время последнего входа строки полки обновлено (порядок полки — по нему).
func (a *API) webEnter(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-enter"
	address, ok := a.address(w, r, action, "")
	if !ok {
		return
	}
	if !a.within(w, a.entries, personKey(s.UserID), action, "") {
		return
	}
	var body struct {
		Room      *string `json:"room"`
		Place     *string `json:"place"`
		Name      string  `json:"name"`
		CommandID string  `json:"commandId"`
		Leave     string  `json:"leave"`
	}
	valid := decodeBody(r, &body) && (body.Room == nil) != (body.Place == nil) &&
		(body.Room == nil || uuidText.MatchString(*body.Room)) &&
		(body.Place == nil || placeText.MatchString(*body.Place)) &&
		(body.CommandID == "" || uuidText.MatchString(body.CommandID)) &&
		(body.Leave == "" || uuidText.MatchString(body.Leave))
	if !valid {
		a.refusedAt(w, action, "", refuseInvalid, "тело не по образцу")
		return
	}
	entry := placeEntry{userID: s.UserID, address: address, client: siteClient(r), leave: body.Leave,
		commandID: body.CommandID, by: a.byWebSession(s)}
	if body.Place != nil {
		entry.placeID = *body.Place
		a.enterPlace(w, r, b, action, entry)
		return
	}

	ctx, room := r.Context(), strings.ToLower(*body.Room)
	has, err := b.Store.ShelfHas(ctx, s.UserID, room)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	if !has {
		a.refusedAt(w, action, "", refuseUnknown, "встречи нет на полке")
		return
	}
	binding, bound, err := b.Store.RoomBinding(ctx, room)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	if !bound {
		a.enterShelf(w, r, b, action, entry, room, body.Name)
		return
	}
	entry.placeID, entry.room = binding.PlaceID, room
	outcome := a.enterPlace(w, r, b, action, entry)
	// Учёт полки доводится до конца и без страницы, но не дольше visitsWork.
	after, cancel := context.WithTimeout(context.WithoutCancel(ctx), visitsWork)
	defer cancel()
	a.afterEntry(after, b, action, s.UserID, room, outcome)
}

// enterShelf — вход в обычную встречу room с полки аккаунта: ядру — дверь личности без ручательства (`admit: false`):
// войдёт только личность, уже связанная с участником этой встречи (звездой или переносом); незнакомой ядро отвечает
// `403 IDENTITY_UNKNOWN`, известной во встрече, закрытой местом, — `403 TELEGRAM_ONLY`.
//
// Имя — то, что человек ввёл на экране входа (typed: пробелы — по одному, не длиннее nameMax знаков UTF-16; решение
// 18); пусто — имя из Telegram, и тогда, как в Mini App, ядро его не приняло — один повтор с запасным (spareName).
// Введённое имя ядро не приняло — отказ как есть: человек поправит его сам. Картинка — действующая из учёта, как у
// любого входа личностью (ядро ставит облик двери с каждым входом; сверка, Р-9).
//
// Итоги ядра: `404 ROOM_NOT_FOUND` — встречи больше нет: строка полки стёрта, `410 TG_MEETING_GONE`; `403
// IDENTITY_UNKNOWN` — связь сняли: строка стёрта, отказ как есть; прочие отказы — как есть, строка цела. Друзей вход
// в обычную встречу не записывает: в ней сидят не только люди Telegram.
func (a *API) enterShelf(w http.ResponseWriter, r *http.Request, b *Backend, action string, e placeEntry,
	room, typed string) {
	ctx := r.Context()
	person, identity, ok := a.identityOf(w, ctx, b, action, e.userID, e.by)
	if !ok {
		return
	}
	name := places.Clip(strings.Join(strings.Fields(typed), " "), nameMax)
	own := name != ""
	if !own {
		name = participantName(person.FirstName, person.LastName)
	}
	picture := avatar(ctx, b, e.userID)

	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	command := e.commandID
	if command == "" {
		command = newCommandID()
	}
	// Ручательства нет: служба не знает об этом человеке ничего, кроме строки его полки.
	request := enterRequest{CommandID: command, Identity: identity, Name: name, Avatar: picture, Leave: e.leave,
		Admit: false}
	path := "/internal/telegram/rooms/" + url.PathEscape(room) + "/enter"
	raw, err := a.toCoreAs(work, b, e.address, e.client, http.MethodPost, path, request)
	if !own && nameRefused(err) {
		a.log.Info(journal(action)+": ядро не приняло имя — запасное", "action", action, "place", "")
		request.CommandID, request.Name = newCommandID(), spareName(person)
		raw, err = a.toCoreAs(work, b, e.address, e.client, http.MethodPost, path, request)
	}
	var refusal *core.Error
	switch {
	case roomGone(err):
		a.afterEntry(work, b, action, e.userID, room, entryGone)
		a.refusedAt(w, action, "", refuseMeetingGone, "встречи в ядре нет — строка полки стёрта")
		return
	case errors.As(err, &refusal) && refusal.Status == http.StatusForbidden && refusal.Code == refuseUnknown.Code:
		a.afterEntry(work, b, action, e.userID, room, entryGone)
		a.coreRefused(w, action, "", err)
		return
	case err != nil:
		if serversFull(err) {
			a.entries.giveBack(personKey(e.userID))
		}
		a.coreRefused(w, action, "", err)
		return
	}
	a.afterEntry(work, b, action, e.userID, room, entryDone)
	a.log.Info(journal(action), "action", action, "place", "")
	writeRaw(w, raw)
}

// afterEntry — учёт полки после входа во встречу room с полки человека userID: вошёл — время последнего входа
// (store.ShelfEntered); встречи нет или личность в ней не связана (entryGone) — строка стёрта (store.ShelfDrop);
// отказ — ничего. Память ответа ядра о полке сброшена: главная покажет встречу идущей сразу. Сбой учёта — только в
// журнал: вход уже состоялся (или отказ уже решён).
func (a *API) afterEntry(ctx context.Context, b *Backend, action string, userID int64, room string,
	outcome entryOutcome) {
	var err error
	switch outcome {
	case entryDone:
		err = b.Store.ShelfEntered(ctx, userID, room, a.now())
	case entryGone:
		err = b.Store.ShelfDrop(ctx, userID, room)
	default:
		return
	}
	a.shelves.forget(userID)
	if err != nil {
		a.log.Warn(journal(action)+": полка после входа не поправлена", "action", action,
			"error", storeFailure(err))
	}
}
