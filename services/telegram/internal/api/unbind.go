package api

// Отвязка встречи от места, «Сменить встречу», лист «Встреча беседы» и «Это я» (шаг 4б, задача 4). Админ беседы
// отвязывает встречу в Mini App (`DELETE app/places/current/meeting`, с `?replace=1` — «Сменить встречу») и смотрит лист
// (`GET app/places/current/meeting`); создатель встречи в Cord — пропуском комнаты (withRoom): отвязывает её от места
// (`DELETE rooms/{id}/places/{place}`) и связывает с собой личность привязавшего («Это я», `POST/DELETE
// rooms/{id}/host`) — решает ядро.
//
// Отвязка — Doors.Unbind (places.Service): учёт, флаги ядра, прежнее название и дверь — под замком места; ядро не
// ответило — отвязка всё равно удалась, флаги догонит сверка (Review Focus 2). Сидящие во встрече остаются: ядро
// снимает флаги, а не людей.
//
// В журнал — действие, код отказа, номер места и причина: ни пропуска комнаты, ни личности, ни номера встречи.

import (
	"context"
	"encoding/base64"
	"net/http"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// refuseHostUnavailable — «Это я» недоступно (у встречи нет места, она создана местом или личностью, привязавший стёрт
// или без личности): код и фраза ядра (`HOST_UNAVAILABLE`, `contracts/errors.json`) — тот же ответ, что дало бы ядро.
var refuseHostUnavailable = Refusal{http.StatusConflict, "HOST_UNAVAILABLE",
	"Вход организатором из Telegram есть только у встречи Cord, привязанной к беседе"}

// unbind — `DELETE app/places/current/meeting[?replace=1]`: админ беседы отвязывает встречу места сессии. Попытки — 20
// на человека за 10 минут, до членства; права — свежие (getChatMember мимо кэша); встречи у места нет —
// TG_NO_MEETING. Причина — `admin`, с `replace=1` — `replaced` («Сменить встречу»: место сразу свободно для новой);
// другое значение replace — 400. Отвязка идёт по одной с созданием и привязкой места (creating) и доводится без Mini
// App, не дольше coreWork: Doors.Unbind, затем снимок сидящих о встрече забыт (Presence.Forget). Ответ — 204, и когда
// ядро не ответило: флаги догонит сверка.
func (a *API) unbind(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "unbind"
	if !a.within(w, a.unbindTries, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	reason := store.RevokedAdmin
	switch r.URL.Query().Get("replace") {
	case "":
	case "1":
		reason = store.RevokedReplaced
	default:
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "replace — не 1")
		return
	}
	if b.Doors == nil {
		a.refusedAt(w, action, s.PlaceID, refuseOff, "бот ещё не назвался")
		return
	}
	ctx := r.Context()
	place, chat, ok := a.placeOf(w, ctx, b, action, s.PlaceID)
	if !ok {
		return
	}
	role, ok := a.roleIn(w, ctx, b, action, place, chat, s.UserID, true)
	if !ok {
		return
	}
	if role != webapp.RoleAdmin {
		a.refusedAt(w, action, place.ID, refuseNotAdmin, "не админ беседы")
		return
	}
	unlock, err := a.creating.lock(ctx, place.ID)
	if err != nil {
		a.refusedAt(w, action, place.ID, refuseOff, "не дождались создания соседа")
		return
	}
	defer unlock()
	binding, bound, err := b.Store.ActiveBinding(ctx, place.ID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	if !bound {
		a.refusedAt(w, action, place.ID, refuseNoMeeting, "встречи у места нет")
		return
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	a.unbindAt(w, work, b, action, place.ID, binding.RoomID, reason)
}

// unbindAt — отвязка встречи roomID от места placeID с причиной reason (Doors.Unbind) и ответ: 204 — снята (доводка не
// удалась — только в журнал: флаги догонит сверка), TG_NO_MEETING — снимать было нечего (отвязали тем временем), TG_OFF —
// учёт не ответил. Снятой встрече — Presence.Forget: следующий снимок о ней — у ядра.
func (a *API) unbindAt(w http.ResponseWriter, ctx context.Context, b *Backend, action, placeID, roomID,
	reason string) {
	_, found, err := b.Doors.Unbind(ctx, placeID, roomID, reason)
	switch {
	case !found && err != nil:
		a.failed(w, action, placeID, err)
		return
	case !found:
		a.refusedAt(w, action, placeID, refuseNoMeeting, "привязку сняли тем временем")
		return
	case err != nil:
		a.log.Warn("Mini App: отвязка не доведена — флаги догонит сверка", "action", action, "place", placeID,
			"error", err.Error())
	}
	if b.Presence != nil {
		b.Presence.Forget(roomID)
	}
	a.log.Info("Mini App", "action", action, "place", placeID, "reason", reason)
	w.WriteHeader(http.StatusNoContent)
}

// placeMeetingAnswer — лист «Встреча беседы»: встреча места и её название (places.Title), как и когда привязана, кто
// привязал (null — стёрт), дверь места (`pinned`, `posted`, `lost`, `none`) и что можно боту: закреплять (canPin),
// заводить темы (canTopics); forum — в беседе темы.
type placeMeetingAnswer struct {
	RoomID    string        `json:"roomId"`
	Title     string        `json:"title"`
	Method    string        `json:"method"`
	BoundAt   time.Time     `json:"boundAt"`
	BoundBy   *binderAnswer `json:"boundBy"`
	Door      string        `json:"door"`
	CanPin    bool          `json:"canPin"`
	CanTopics bool          `json:"canTopics"`
	Forum     bool          `json:"forum"`
}

// placeMeeting — `GET app/places/current/meeting`: лист «Встреча беседы» админу беседы (членство из кэша, как у
// входа; Ruling 5: создатель не-админ видит своё по пропуску комнаты — `GET rooms/{id}`). Предел — общий с хабом
// (hubs), до членства. Не админ — TG_NOT_ADMIN; встречи нет — TG_NO_MEETING.
func (a *API) placeMeeting(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "meeting"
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
	if role != webapp.RoleAdmin {
		a.refusedAt(w, action, place.ID, refuseNotAdmin, "не админ беседы")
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
	topic, err := a.topicOf(ctx, b, place)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	binder, _, found, err := b.Store.Identity(ctx, binding.BoundBy)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	answer := placeMeetingAnswer{RoomID: binding.RoomID, Title: places.Title(topic.Name, chat.Title),
		Method: binding.Method, BoundAt: binding.BoundAt, Door: doorState(place),
		CanPin:    chat.BotStatus == "administrator" && chat.CanPin,
		CanTopics: chat.BotStatus == "administrator" && chat.CanManageTopics, Forum: chat.IsForum}
	if found {
		answer.BoundBy = &binderAnswer{Name: participantName(binder.FirstName, binder.LastName),
			Username: optional(binder.Username)}
	}
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, answer)
}

// doorState — дверь места для листа: потеряна (удалили в беседе — «Вернуть кнопку»), закреплена, стоит без закрепа
// или её нет.
func doorState(place store.Place) string {
	switch {
	case place.DoorLost:
		return "lost"
	case place.DoorMessageID != 0 && place.DoorPinned:
		return "pinned"
	case place.DoorMessageID != 0:
		return "posted"
	}
	return "none"
}

// ownerUnbind — `DELETE rooms/{id}/places/{place}`: создатель встречи в Cord отвязывает её от места (причина `owner`).
// Встреча привязана не к этому месту (или ни к какому, или номер места не по образцу) — TG_NO_MEETING. Отвязка идёт по
// одной с созданием и привязкой места (creating) и доводится без панели, не дольше coreWork; ответ — как у unbind.
func (a *API) ownerUnbind(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall) {
	const action = "unbind-owner"
	placeID := r.PathValue("place")
	if !room.Bound || room.Binding.PlaceID != placeID {
		// Номер из адреса — не место этой встречи: в журнал он не идёт.
		a.refusedAt(w, action, "", refuseNoMeeting, "встреча не у этого места")
		return
	}
	if b.Doors == nil {
		a.refusedAt(w, action, placeID, refuseOff, "бот ещё не назвался")
		return
	}
	ctx := r.Context()
	unlock, err := a.creating.lock(ctx, placeID)
	if err != nil {
		a.refusedAt(w, action, placeID, refuseOff, "не дождались создания соседа")
		return
	}
	defer unlock()
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	a.unbindAt(w, work, b, action, placeID, room.ID, store.RevokedOwner)
}

// host — `POST rooms/{id}/host`, «Это я»: создатель встречи связывает с собой личность привязавшего — тот будет входить
// из Telegram организатором (ядро, `host`). Недоступно (HOST_UNAVAILABLE, 409) — до ядра: у встречи нет места, она
// создана местом (`created`) или личностью (placeFounded), привязавший стёрт или без личности. «Это я» и обратное — 5
// в час на встречу (засчитываются после того, как ядро приняло пропуск: чужой пропуск предел встречи не тратит), до
// двери ядра. Отказ ядра — как есть.
func (a *API) host(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall) {
	const action = "host"
	if !room.Bound || room.Binding.Method == store.BoundCreated || room.Owner.PlaceFounded ||
		room.BinderIdentity == nil {
		a.refusedAt(w, action, room.Binding.PlaceID, refuseHostUnavailable, "«Это я» недоступно")
		return
	}
	if !a.within(w, a.hosts, "room:"+room.ID, action, room.Binding.PlaceID) {
		return
	}
	identity := base64.RawURLEncoding.EncodeToString(room.BinderIdentity)
	if err := b.Core.Host(r.Context(), room.ID, room.Credential, identity); err != nil {
		a.coreRefused(w, action, room.Binding.PlaceID, err)
		return
	}
	a.log.Info("Mini App", "action", action, "place", room.Binding.PlaceID)
	w.WriteHeader(http.StatusNoContent)
}

// unhost — `DELETE rooms/{id}/host`: из Telegram организатором больше не входят (ядро, `unhost`; снимать нечего — тоже
// 204). Предел — общий с host. Отказ ядра — как есть: у встречи, созданной личностью, — 409 HOST_UNAVAILABLE (так
// основатель не теряет единственный вход).
func (a *API) unhost(w http.ResponseWriter, r *http.Request, b *Backend, room roomCall) {
	const action = "unhost"
	if !a.within(w, a.hosts, "room:"+room.ID, action, room.Binding.PlaceID) {
		return
	}
	if err := b.Core.Unhost(r.Context(), room.ID, room.Credential); err != nil {
		a.coreRefused(w, action, room.Binding.PlaceID, err)
		return
	}
	a.log.Info("Mini App", "action", action, "place", room.Binding.PlaceID)
	w.WriteHeader(http.StatusNoContent)
}
