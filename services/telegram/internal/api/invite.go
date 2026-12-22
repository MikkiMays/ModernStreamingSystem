package api

// «Пригласить друзей»: `POST rooms/{id}/invite` `{"kind": "chess"}` пропуском комнаты — Cord публикует в беседе, к
// которой привязана встреча, карточку с кнопкой входа (places.Invite). Зовёт любой, кто сидит во встрече, — не только
// создатель: решает ядро (core.Seat). Гость по пропуску беседе чужой — ему отказ.

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/cards"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
)

// invite — ручка приглашения. Порядок: готовность и пределы адреса (roomDoor) → вид → место встречи (не привязана —
// TG_NO_MEETING) → ядро → гость → предел места → беседа. Предел места тратит опубликованное. Работа доводится и без
// страницы, не дольше coreWork. Ответ — 204.
func (a *API) invite(w http.ResponseWriter, r *http.Request) {
	const action = "invite"
	b, room, ip, ok := a.roomDoor(w, r, action, roomIssue)
	if !ok {
		return
	}
	var body struct {
		Kind string `json:"kind"`
	}
	if !decodeBody(r, &body) || !slices.Contains(cards.Kinds, body.Kind) {
		a.refusedAt(w, action, "", refuseInvalid, "вид приглашения незнаком")
		return
	}
	ctx := r.Context()
	binding, bound, err := b.Store.RoomBinding(ctx, room.ID)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	// Ядро — раньше ответа о привязке: чужому пропуску незачем знать, есть ли у встречи беседа.
	seat, err := b.Core.Seat(ctx, room.ID, room.Credential)
	if err != nil {
		if a.credentialRefused(w, action, roomIssue, ip, err) {
			a.coreRefused(w, action, binding.PlaceID, err)
		}
		return
	}
	switch {
	case seat.Guest:
		a.refusedAt(w, action, binding.PlaceID, refuseForbidden, "гость по пропуску")
		return
	case !bound:
		a.refusedAt(w, action, "", refuseNoMeeting, "встреча не привязана к беседе")
		return
	}
	// Попытка засчитана до отправки: иначе запросы разом прошли бы проверку все и засыпали беседу уведомлениями.
	limit := "place:" + binding.PlaceID
	if !a.within(w, a.invites, limit, action, binding.PlaceID) {
		return
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	err = b.Doors.Invite(work, binding.PlaceID, places.Invitation{Kind: body.Kind, From: participantName(seat.Name, ""),
		People: seat.People})
	switch {
	case errors.Is(err, places.ErrPlaceGone):
		a.refusedAt(w, action, binding.PlaceID, refusePlaceGone, "места нет или беседа ушла")
		return
	case err != nil:
		a.log.Warn("приглашение не опубликовано", "action", action, "code", refuseOff.Code, "place", binding.PlaceID,
			"reason", telegramFailure(err))
		refuse(w, refuseOff, 0)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
