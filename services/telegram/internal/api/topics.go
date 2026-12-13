package api

// «Вернуть кнопку», раздел «Темы», новая тема и выбор беседы (шаг 4б, задача 5). Админ беседы в листе «Встреча
// беседы» возвращает дверь в беседу (`POST app/door`), смотрит темы форума с их встречами (`GET app/topics`) и заводит
// новую тему (`POST app/topics`; встречу в ней веб создаёт обычным путём, Р17). Человек, открывший Mini App по QR кода
// камерой телефона, выбирает беседу кнопкой request_chat (`POST app/choose-chat`) и ждёт выбора (`POST app/chosen`):
// выбор приходит в личку с ботом (chat_shared — роутер, Chosen).
//
// Telegram о человеке мимо кэша спрашивают только «Вернуть кнопку» и новая тема — их попытки считаются до членства
// (раздел 5 сверки). В журнал — действие, код отказа, номер места и причина: ни имён тем, ни номеров бесед и людей.

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// topicsMax — больше тем раздел «Темы» не показывает.
const topicsMax = 100

// restoreDoor — `POST app/door`, «Вернуть кнопку в беседу»: админ беседы (права — мимо кэша) ставит месту сессии новую
// дверь (Doors.Restore: внизу беседы или темы, с закрепом; прежняя удаляется). Попытки — 20 на человека за 10 минут,
// до членства; возвращённые двери — 3 в час на место, тратит удавшаяся. Дверь места в паузе после отказа Telegram —
// TG_RATE_LIMIT с Retry-After паузы; канал или место ушло — TG_PLACE_GONE; Telegram не принял дверь — TG_OFF (и пауза
// двери). Работа доводится без Mini App, не дольше coreWork. Ответ — 204.
func (a *API) restoreDoor(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "door"
	if !a.within(w, a.doorTries, personKey(s.UserID), action, s.PlaceID) {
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
	if chat.Type == "channel" {
		a.refusedAt(w, action, place.ID, refusePlaceGone, "канал: двери в нём не бывает")
		return
	}
	if !a.adminNow(w, ctx, b, action, place, chat, s.UserID) {
		return
	}
	placeLimit := "place:" + place.ID
	if !a.fits(w, a.restores, placeLimit, action, place.ID) {
		return
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	err := b.Doors.Restore(work, place.ID)
	switch {
	case errors.Is(err, places.ErrDoorPaused):
		a.log.Info("Mini App: отказ", "action", action, "code", refuseRateLimit.Code, "place", place.ID,
			"reason", "дверь в паузе после отказа Telegram")
		refuse(w, refuseRateLimit, max(places.PausedFor(err), time.Second))
		return
	case errors.Is(err, places.ErrPlaceGone):
		a.refusedAt(w, action, place.ID, refusePlaceGone, "места нет или беседа ушла")
		return
	case err != nil:
		a.log.Warn("Mini App: дверь не вернулась", "action", action, "code", refuseOff.Code, "place", place.ID,
			"reason", telegramFailure(err))
		refuse(w, refuseOff, 0)
		return
	}
	a.restores.take(placeLimit, a.now())
	a.log.Info("Mini App", "action", action, "place", place.ID)
	w.WriteHeader(http.StatusNoContent)
}

// adminNow — человек userID — админ беседы chat по свежему ответу Telegram (мимо кэша); иначе ответ отказом
// (TG_NOT_ADMIN и отказы членства — roleIn) и false.
func (a *API) adminNow(w http.ResponseWriter, ctx context.Context, b *Backend, action string, place store.Place,
	chat store.Chat, userID int64) bool {
	role, ok := a.roleIn(w, ctx, b, action, place, chat, userID, true)
	if !ok {
		return false
	}
	if role != webapp.RoleAdmin {
		a.refusedAt(w, action, place.ID, refuseNotAdmin, "не админ беседы")
		return false
	}
	return true
}

// topicsAnswer — раздел «Темы»: место всей беседы (General) и темы форума по имени (не форум — пустой список).
type topicsAnswer struct {
	General generalAnswer `json:"general"`
	Topics  []topicAnswer `json:"topics"`
}

// generalAnswer — место всей беседы и его встреча (null — нет).
type generalAnswer struct {
	Place   string         `json:"place"`
	Meeting *meetingAnswer `json:"meeting"`
}

// topicAnswer — тема: её место, имя, эмодзи значка (картинка со своего домена; null — нет картинки, значок цветом),
// цвет значка (RGB), закрыта ли и встреча места (null — нет: «Создать встречу»).
type topicAnswer struct {
	Place   string         `json:"place"`
	Name    string         `json:"name"`
	Emoji   *string        `json:"emoji"`
	Color   int            `json:"color"`
	Closed  bool           `json:"closed"`
	Meeting *meetingAnswer `json:"meeting"`
}

// topicsList — `GET app/topics`: раздел «Темы» админу беседы места сессии (членство — из кэша, как у листа «Встреча
// беседы»). Место всей беседы и до topicsMax тем с известным именем — по имени; место темы заводится при показе
// (EnsurePlace): «Создать встречу» у темы открывает сессию её места. Встреча места называется как место (places.Title).
// Беседа без тем — пустой список. Спросы — 60 на человека за 10 минут, до членства. Telegram не спрашивается: картинки
// эмодзи — из учёта (добыча — в фоне).
func (a *API) topicsList(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "topics"
	if !a.within(w, a.topicReads, personKey(s.UserID), action, s.PlaceID) {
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
	answer, err := a.topicsOf(ctx, b, chat)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, answer)
}

// topicsOf — раздел «Темы» беседы chat: место беседы и, у форума, темы с их местами (заводятся) и встречами.
func (a *API) topicsOf(ctx context.Context, b *Backend, chat store.Chat) (topicsAnswer, error) {
	general, _, err := b.Store.EnsurePlace(ctx, chat.ID, 0)
	if err != nil {
		return topicsAnswer{}, err
	}
	answer := topicsAnswer{General: generalAnswer{Place: general.ID}, Topics: []topicAnswer{}}
	if answer.General.Meeting, err = meetingOf(ctx, b, general, places.Title("", chat.Title)); err != nil {
		return topicsAnswer{}, err
	}
	if !chat.IsForum {
		return answer, nil
	}
	topics, err := b.Store.ChatTopics(ctx, chat.ID, topicsMax)
	if err != nil {
		return topicsAnswer{}, err
	}
	for _, t := range topics {
		place, _, err := b.Store.EnsurePlace(ctx, chat.ID, t.ThreadID)
		if err != nil {
			return topicsAnswer{}, err
		}
		item := topicAnswer{Place: place.ID, Name: t.Name, Color: t.IconColor, Closed: t.Closed}
		if item.Meeting, err = meetingOf(ctx, b, place, places.Title(t.Name, chat.Title)); err != nil {
			return topicsAnswer{}, err
		}
		if b.Pictures != nil && t.IconCustomEmojiID != "" {
			item.Emoji = optional(MediaPath(b.Pictures.Emoji(ctx, t.IconCustomEmojiID)))
		}
		answer.Topics = append(answer.Topics, item)
	}
	return answer, nil
}

// meetingOf — встреча места place для списка (номер — из действующей привязки) с названием title; встречи нет — nil.
func meetingOf(ctx context.Context, b *Backend, place store.Place, title string) (*meetingAnswer, error) {
	if place.Meeting == "" {
		return nil, nil
	}
	binding, bound, err := b.Store.ActiveBinding(ctx, place.ID)
	if err != nil || !bound {
		return nil, err
	}
	return &meetingAnswer{RoomID: binding.RoomID, Title: title}, nil
}

// newTopic — `POST app/topics` `{name}`: админ беседы (права — мимо кэша) заводит в форуме новую тему (Doors.NewTopic:
// createForumTopic, тема в учёт и её место). Имя — как название встречи (places.TopicName: невидимые знаки уходят,
// пробелы — по одному), 1…128 знаков, иначе 400; беседа без тем — 400; у бота нет права тем (по учёту) —
// TG_BOT_NOT_ADMIN до Telegram, и так же, если Telegram ответил, что прав нет. Попытки — 20 на человека за 10 минут,
// до тела и членства; новые темы — 3 в час на беседу и 5 на человека, тратит созданная. Ответ — место темы, как у
// сессии: встречу в ней веб создаёт обычным путём (сессия места, `app/places/current/meeting`).
func (a *API) newTopic(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "topic"
	person := personKey(s.UserID)
	if !a.within(w, a.topicTries, person, action, s.PlaceID) {
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	if !decodeBody(r, &body) {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
		return
	}
	name, ok := places.TopicName(body.Name)
	if !ok {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "имя темы пусто или длиннее 128 знаков")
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
	if !chat.IsForum {
		a.refusedAt(w, action, place.ID, refuseInvalid, "в беседе нет тем")
		return
	}
	if chat.BotStatus != "administrator" || !chat.CanManageTopics {
		a.refusedAt(w, action, place.ID, refuseBotNotAdmin, "у бота нет права тем")
		return
	}
	if !a.adminNow(w, ctx, b, action, place, chat, s.UserID) {
		return
	}
	chatLimit := chatKey(chat.ID)
	if !a.fits(w, a.chatTopics, chatLimit, action, place.ID) || !a.fits(w, a.personTopics, person, action, place.ID) {
		return
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	created, topic, err := b.Doors.NewTopic(work, chat.ID, name)
	if err != nil {
		var refusal *botapi.Error
		if errors.As(err, &refusal) && refusal.Code < http.StatusInternalServerError &&
			strings.Contains(strings.ToLower(refusal.Description), "right") {
			a.refusedAt(w, action, place.ID, refuseBotNotAdmin, "Telegram: у бота нет права тем")
			return
		}
		a.log.Warn("Mini App: тема не заведена", "action", action, "code", refuseOff.Code, "place", place.ID,
			"reason", telegramFailure(err))
		refuse(w, refuseOff, 0)
		return
	}
	now := a.now()
	a.chatTopics.take(chatLimit, now)
	a.personTopics.take(person, now)
	a.log.Info("Mini App", "action", action, "place", created.ID)
	writeJSON(w, http.StatusOK, struct {
		Place *placeAnswer `json:"place"`
	}{placeView(work, b, created, chat, topic)})
}

// telegramFailure — сбой Telegram или учёта для журнала: `telegram <код отказа>` (у прокси перед Bot API — код HTTP)
// или `unavailable` (обрыв, срок, учёт). Без описания отказа: в нём бывает присланное.
func telegramFailure(err error) string {
	var refusal *botapi.Error
	if errors.As(err, &refusal) {
		return "telegram " + strconv.Itoa(refusal.Code)
	}
	return "unavailable"
}

// chooseAnswer — кнопка выбора беседы: номер подготовленной кнопки (Mini App показывает её — requestChat) и номер
// запроса (по нему — `app/chosen`).
type chooseAnswer struct {
	Button  string `json:"button"`
	Request int32  `json:"request"`
}

// chooseChat — `POST app/choose-chat`: человек выбирает беседу для привязки (Mini App открыт из лички по QR кода):
// новый номер запроса (1…2³¹−1) в учёт выборов (store.Choose; человек — с личностью, иначе TG_SESSION), затем кнопка
// request_chat ему (Doors.ChatButton: группа или супергруппа, где у него и у бота права закрепа, тем и управления
// беседой). Сессия — любая (хаба или места): выбор — о человеке. 10 на человека за 10 минут, до Telegram. Telegram не
// подготовил кнопку — TG_OFF.
func (a *API) chooseChat(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "choose-chat"
	if !a.within(w, a.chooses, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	if b.Doors == nil {
		a.refusedAt(w, action, s.PlaceID, refuseOff, "бот ещё не назвался")
		return
	}
	ctx := r.Context()
	person, _, found, err := b.Store.Identity(ctx, s.UserID)
	if err != nil {
		a.failed(w, action, s.PlaceID, err)
		return
	}
	if !found {
		a.refusedAt(w, action, s.PlaceID, refuseSession, "личности нет")
		return
	}
	request := newRequestID()
	if err := b.Store.Choose(ctx, s.UserID, request); err != nil {
		a.failed(w, action, s.PlaceID, err)
		return
	}
	button, err := b.Doors.ChatButton(ctx, s.UserID, request, person.LanguageCode)
	if err != nil {
		a.log.Warn("Mini App: кнопка выбора беседы не подготовлена", "action", action, "code", refuseOff.Code,
			"place", s.PlaceID, "reason", telegramFailure(err))
		refuse(w, refuseOff, 0)
		return
	}
	a.log.Info("Mini App", "action", action, "place", s.PlaceID)
	writeJSON(w, http.StatusOK, chooseAnswer{Button: button, Request: request})
}

// newRequestID — номер запроса выбора беседы: случайное положительное int32 (crypto/rand) — request_id кнопки
// request_chat.
func newRequestID() int32 {
	var raw [4]byte
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw[:])
	if id := int32(binary.BigEndian.Uint32(raw[:]) & 0x7fffffff); id != 0 {
		return id
	}
	return 1
}

// chosenAnswer — выбор беседы: `waiting` — ещё нет (или бота в выбранной беседе ещё нет), `ready` — место всей
// выбранной беседы и форум ли она (форуму веб предлагает выбрать тему).
type chosenAnswer struct {
	State string `json:"state"`
	Place string `json:"place,omitempty"`
	Forum *bool  `json:"forum,omitempty"`
}

// chosen — `POST app/chosen` `{request}`: опрос выбора беседы (раз в 2 с до 2 минут). Номер запроса — свой
// (store.Choice: этого человека, не старше часа), иначе 400. Беседу ещё не выбрали — `waiting`; выбрали, но её нет в
// учёте, она не `active` или места беседы нет (бот в неё ещё не добавлен) — тоже `waiting`; иначе `ready` с местом
// беседы (тема 0) и флагом тем — дальше веб берёт сессию места (`app/place {place}`, членство проверит она).
// Опросы — 120 на человека за 10 минут. В журнал — только готовый выбор.
func (a *API) chosen(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "chosen"
	if !a.within(w, a.chosenPolls, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	var body struct {
		Request *int32 `json:"request"`
	}
	if !decodeBody(r, &body) || body.Request == nil || *body.Request <= 0 {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
		return
	}
	ctx := r.Context()
	chatID, ok, err := b.Store.Choice(ctx, s.UserID, *body.Request)
	if err != nil {
		a.failed(w, action, s.PlaceID, err)
		return
	}
	if !ok {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "выбора с таким номером нет")
		return
	}
	waiting := chosenAnswer{State: "waiting"}
	if chatID == 0 {
		writeJSON(w, http.StatusOK, waiting)
		return
	}
	chat, known, err := b.Store.ChatByID(ctx, chatID)
	if err != nil {
		a.failed(w, action, s.PlaceID, err)
		return
	}
	if !known || chat.Status != store.ChatActive || chat.Type == "channel" {
		writeJSON(w, http.StatusOK, waiting)
		return
	}
	place, found, err := b.Store.PlaceOf(ctx, chatID, 0)
	if err != nil {
		a.failed(w, action, s.PlaceID, err)
		return
	}
	if !found || place.Gone {
		writeJSON(w, http.StatusOK, waiting)
		return
	}
	forum := chat.IsForum
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, chosenAnswer{State: "ready", Place: place.ID, Forum: &forum})
}

// Chosen записывает выбор беседы из лички (chat_shared — роутер): беседа chatID — в выбор человека userID под номером
// запроса requestID (store.Chosen: только в его выбор и не старше часа). false — такого выбора нет: чужой номер, чужой
// человек, старый запрос. Учёт ещё не подключён — ошибка.
func (a *API) Chosen(ctx context.Context, userID int64, requestID int32, chatID int64) (bool, error) {
	b := a.backend.Load()
	if b == nil {
		return false, errors.New("выбор беседы: учёт не подключён")
	}
	return b.Store.Chosen(ctx, userID, requestID, chatID)
}
