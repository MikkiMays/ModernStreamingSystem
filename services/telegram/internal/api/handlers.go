package api

// Обработчики Mini App (шаг 3): сессия по двери беседы, вход во встречу места, создание встречи админом; обновление
// места по сессии (шаг 3.1); сессия хаба — Mini App открыт не дверью — и вход в место из хаба (шаг 5).
//
// Порядок проверок у каждого — от дешёвых к дорогим: адрес человека от шлюза (вход и создание идут в ядро от имени
// человека), предел частоты на человека — до тела (медленное тело за пределом не читается, SEC-004) и до членства
// (getChatMember стоит запроса к Telegram), тело, место и беседа из учёта, членство, затем база и ядро. В журнал —
// только действие, код отказа и номер места: ни initData, ни сессии, ни личности, ни пропуска, ни номеров людей, ни
// названий.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

const (
	// nameMax — длина имени участника у ядра (`TelegramController.java`: @Size 40). Ядро меряет String.length() — знаки
	// UTF-16: эмодзи в имени Telegram — два. Название встречи — places.Title.
	nameMax = 40
	// coreWork — срок работы с ядром и учётом после того, как человек нажал: она доводится до конца, даже если Mini App
	// закрыли (иначе встреча создана, а место не привязано), но не дольше. Два запроса к ядру по 8 с и правка двери.
	coreWork = 30 * time.Second
	// retitleWork — срок переименования встречи при открытии места и входе (Doors.Retitle: ядро не дольше 3 с и
	// правка двери): медленный Telegram не съедает время входа в ядро.
	retitleWork = 10 * time.Second
	// fallbackName — если имени нет (имя Telegram из одних пробелов): ядро пустых не принимает.
	fallbackName = "Telegram"
	// friendsCrowd — во встрече, где кроме вошедшего сидят и входят больше стольких людей Telegram, друзей вход не
	// заводит: это эфир, а не компания, и один вход не пишет сотни строк.
	friendsCrowd = 30
	// visitsWork — срок стирания посещений человека в беседе, откуда он ушёл (dropVisits): оно доводится до конца,
	// даже если Mini App закрыли, но не дольше.
	visitsWork = 5 * time.Second
	// visitsPersonKey — внешний ключ посещения на человека (`0007_visits.sql`): его нарушение (23503) значит, что
	// человека стёрли, пока шёл запрос (erasedMeanwhile).
	visitsPersonKey = "visits_user_id_fkey"
)

// refuseInvalid — тело запроса не разобрано: тот же код и фраза, что у ядра (`ApiErrors.java`), — веб его уже знает.
var refuseInvalid = Refusal{http.StatusBadRequest, "INVALID_REQUEST", "Проверьте введённое и попробуйте ещё раз"}

// uuidText — номер встречи в виде UUID (так его принимает ядро в `leave`).
var uuidText = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// placeText — номер места, как его выдаёт учёт и несёт ссылка двери: `p` и 22 знака base64url.
var placeText = regexp.MustCompile(`^p[A-Za-z0-9_-]{22}$`)

// sessionAnswer — ответ `app/session` и `app/place`. Без места (Mini App открыт не дверью) place, role и meeting —
// null, а hub говорит, открыт ли человеку хаб (hubOpen): нет — Mini App покажет «Откройте Cord из беседы». У ответа с
// местом поля hub нет вовсе. Link — только у открытого хаба, открытого ссылкой с длинным кодом привязки (шаг 4б):
// `{title}` живого кода или null (codeLink).
type sessionAnswer struct {
	Session string         `json:"session"`
	User    personAnswer   `json:"user"`
	Place   *placeAnswer   `json:"place"`
	Role    *webapp.Role   `json:"role"`
	Meeting *meetingAnswer `json:"meeting"`
	Hub     *bool          `json:"hub,omitempty"`
	Link    codeLink       `json:"link,omitzero"`
}

// personAnswer — человек: имя во встрече, язык Telegram и адрес аватарки со своего домена (MediaPath; null —
// картинки нет, Mini App показывает инициалы).
type personAnswer struct {
	Name     string  `json:"name"`
	Language string  `json:"language"`
	Avatar   *string `json:"avatar"`
}

// placeAnswer — место двери: номер, название беседы, имя темы (null — место всей беседы или имя темы неизвестно),
// тема ли это (true и без имени: экран говорит «У этой темы…», а не «У беседы…») и картинки со своего домена
// (MediaPath): фото беседы и эмодзи темы (null — картинки нет: кружок с буквой беседы, значок темы цветом).
type placeAnswer struct {
	ID        string  `json:"id"`
	ChatTitle string  `json:"chatTitle"`
	TopicName *string `json:"topicName"`
	Topic     bool    `json:"topic"`
	Picture   *string `json:"picture"`
	Emoji     *string `json:"emoji"`
}

type meetingAnswer struct {
	RoomID string `json:"roomId"`
	Title  string `json:"title"`
}

// enterRequest, createRequest — тела дверей личности ядра (`TelegramController.IdentityEnter`, `IdentityCreate`).
// Avatar — адрес аватарки человека (MediaPath); картинки нет — поля нет вовсе: пустую строку ядро не принимает.
type enterRequest struct {
	CommandID string `json:"commandId"`
	Identity  string `json:"identity"`
	Name      string `json:"name"`
	Avatar    string `json:"avatar,omitempty"`
	Leave     string `json:"leave,omitempty"`
	Admit     bool   `json:"admit"`
}

type createRequest struct {
	CommandID string `json:"commandId"`
	Identity  string `json:"identity"`
	Title     string `json:"title"`
	Name      string `json:"name"`
	Avatar    string `json:"avatar,omitempty"`
	Leave     string `json:"leave,omitempty"`
}

// admitted — из ответа ядра (Admission) служба читает только номер встречи; браузеру ответ уходит как есть. Название
// встречи из ответа службе не указ: его задаёт Telegram (places.Title).
type admitted struct {
	RoomID string `json:"roomId"`
}

// session — `POST app/session`: человек открыл Mini App. Дверью места — место и его беседа (в учёте, живые), членство,
// личность человека (заводится при первом входе; имя, @username и язык — последние из Telegram), его аватарка
// (Pictures: впервые — ожидание не дольше pictures.FirstWait), посещение места, встреча места и сессия к человеку и
// месту. Сессия выдана сейчас: продления (app/place) считают потолок от этого момента.
//
// Личность и посещение пишутся по предъявленному initData (proof): человек удалил данные, пока запрос ждал Telegram,
// — отказ TG_INIT_DATA без записи, а не человек, заведённый заново (unwritten, шаг 5).
//
// Не дверью (из лички, меню бота) — сессия только к человеку, без места; членство не спрашивается, посещений нет.
// Хаб человеку открыт (hubOpen) — он записывается в учёт с личностью, как у двери (имя, @username и язык — из
// initData), и ответ несёт его аватарку и `hub: true`. Закрыт — `hub: false` без записи в учёт и без аватарки: до
// запуска посторонний не заводит профиль и не добывает картинку, Mini App покажет ему «Откройте Cord из беседы».
//
// Шаг 4б: start_param — длинный код привязки (камера телефона прочла QR кода, Telegram открыл Mini App по ссылке
// `startapp`) — ответ как у хаба, и у открытого хаба ещё `link` (codeLink): название встречи живого кода или null.
// Место по такому параметру не ищется: это не номер места.
func (a *API) session(w http.ResponseWriter, r *http.Request, b *Backend, data webapp.InitData) {
	const action = "session"
	user := data.User
	if !a.within(w, a.sessions, personKey(user.ID), action, "") {
		return
	}
	answer := sessionAnswer{User: personAnswer{Name: participantName(user.FirstName, user.LastName),
		Language: user.LanguageCode}}
	issued := a.now()
	s := webapp.Session{UserID: user.ID, Exp: issued.Add(webapp.SessionTTL), Origin: issued}
	person := store.Person{UserID: user.ID, FirstName: user.FirstName, LastName: user.LastName,
		Username: user.Username, LanguageCode: user.LanguageCode}
	by := a.byInitData(data)
	ctx := r.Context()
	code, long, _ := bindcode.Parse(data.StartParam)
	if data.StartParam == "" || long {
		open, err := a.hubOpen(ctx, b, user.ID)
		if err != nil {
			a.failed(w, action, "", err)
			return
		}
		if open {
			if _, err := b.Store.EnsureIdentity(ctx, person, by.issue); err != nil {
				a.unwritten(w, action, "", by, err)
				return
			}
			answer.User.Avatar = optional(avatar(ctx, b, user.ID))
			if long {
				if answer.Link, err = a.codeLink(ctx, b, user.ID, code); err != nil {
					a.failed(w, action, "", err)
					return
				}
			}
		}
		answer.Hub = &open
		answer.Session = webapp.Sign(a.sessionKey, s)
		a.log.Info("Mini App", "action", action, "place", "")
		writeJSON(w, http.StatusOK, answer)
		return
	}
	place, chat, ok := a.placeOf(w, ctx, b, action, data.StartParam)
	if !ok {
		return
	}
	role, ok := a.roleIn(w, ctx, b, action, place, chat, user.ID, false)
	if !ok {
		return
	}
	if _, err := b.Store.EnsureIdentity(ctx, person, by.issue); err != nil {
		a.unwritten(w, action, place.ID, by, err)
		return
	}
	answer.User.Avatar = optional(avatar(ctx, b, user.ID))
	s.PlaceID = place.ID
	a.answerAt(w, ctx, b, action, answer, s, place, chat, role, by)
}

// proof — доказательство, с которым человек пришёл: по нему запись в учёт проверяет отзыв в своей транзакции
// (store.Issue: ключ отзыва человека и момент выдачи — auth_date у initData, время выдачи у сессии), а отозванному
// отвечают тем же отказом, что и обёртка: TG_INIT_DATA, TG_SESSION или TG_WEB_SESSION — по предъявленному (Ruling 31).
type proof struct {
	issue   store.Issue
	refused Refusal
}

func (a *API) byInitData(data webapp.InitData) proof {
	return proof{store.Issue{UserKey: a.revocationKey(data.User.ID), At: data.AuthDate}, refuseInitData}
}

func (a *API) bySession(s webapp.Session) proof {
	return proof{store.Issue{UserKey: a.revocationKey(s.UserID), At: s.Origin}, refuseSession}
}

// byWebSession — доказательство ручки сайта (шаг 6): сессия устройства, момент — время её открытия; отозванному и
// стёртому — отказ сайта TG_WEB_SESSION (веб тихо становится «не вошёл», refuse стирает cookie), а не TG_SESSION Mini
// App (сверка, Ruling 12).
func (a *API) byWebSession(s webapp.Session) proof {
	return proof{store.Issue{UserKey: a.revocationKey(s.UserID), At: s.Origin}, refuseWebSession}
}

// erasedReason — причина отказа в журнале, когда человек удалил данные, пока шёл его запрос.
const erasedReason = "человек стёрт, пока шёл запрос"

// unwritten — запись в учёт от имени человека не прошла. Доказательство отозвано (store.ErrRevoked): он удалил
// данные, пока шёл этот запрос, — проверка отзыва в обёртке была ещё до стирания, а запрос ждал Telegram. Это отказ
// отозванному (by.refused), а не сбой базы, и в учёте от запроса ничего не осталось. Прочее — сбой учёта.
func (a *API) unwritten(w http.ResponseWriter, action, place string, by proof, err error) {
	if errors.Is(err, store.ErrRevoked) {
		a.refusedAt(w, action, place, by.refused, erasedReason)
		return
	}
	a.failed(w, action, place, err)
}

// hubOpen — открыт ли человеку хаб: по настройкам (Options.Hub: до запуска — проверяющим) или он уже в учёте с
// личностью — открывал Cord дверью беседы. Остальным до запуска — прежний экран «Откройте Cord из беседы». Цена —
// участник беседы проверяющих, ни разу не нажавший дверь, хаба не увидит, пока не нажмёт.
func (a *API) hubOpen(ctx context.Context, b *Backend, userID int64) (bool, error) {
	if a.hub != nil && a.hub(userID) {
		return true, nil
	}
	_, _, known, err := b.Store.Identity(ctx, userID)
	return known, err
}

// reopen — `POST app/place` (сессия) `{place?}`: Mini App обновляет экран места без initData — он живёт час, а Mini
// App бывает открыт полдня («Проверить снова», «Обновить», «Вернуться во встречу»). Ответ — как у app/session, с
// продлённой сессией: ещё 12 ч от сейчас, но не дальше 7 суток от выдачи по initData (webapp.Renewed). Человек — из
// учёта (имя и язык — последние из Telegram; аватарка — Pictures); его нет — стёрт или Cord ещё не открывал:
// TG_SESSION, Mini App переспросит по initData. Членство — из кэша, как у входа, и проверяется при каждом продлении.
//
// Тело необязательно. С местом (`place` — номер места; не по образцу — INVALID_REQUEST) — вход в место из хаба:
// сессия перевыпускается на это место (человек и время выдачи прежние, срок — как у продления), и дальше всё как у
// двери — место и беседа, членство, посещение, встреча места. Номер места — тот же, что в ссылке двери, а сессия
// доказывает человека не хуже initData; цена — сессия, выданная дверью одной беседы, открывает место другой беседы
// человека (членство проверяется всё равно). Присланная сессия при этом остаётся какой была: Mini App держит две —
// хаба и места.
//
// Без места в теле сессия продлевается к своему месту. Сессия без места (хаб) продлевается без места, без спроса
// членства и без посещения — так Mini App тихо продлевает сессию хаба; ответ — с аватаркой и `hub: true`: продлить её
// может только человек с личностью, а ему хаб открыт (hubOpen).
//
// Предел сессий — до чтения тела (SEC-004).
func (a *API) reopen(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "place"
	if !a.within(w, a.sessions, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	var body struct {
		Place *string `json:"place"`
	}
	if !decodeBody(r, &body) || (body.Place != nil && !placeText.MatchString(*body.Place)) {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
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
	answer := sessionAnswer{User: personAnswer{Name: participantName(person.FirstName, person.LastName),
		Language: person.LanguageCode}}
	// Доказательство — предъявленная сессия: продление и новое место времени её выдачи не меняют.
	by := a.bySession(s)
	s = webapp.Renewed(s, a.now())
	if body.Place != nil {
		s.PlaceID = *body.Place
	}
	if s.PlaceID == "" {
		answer.User.Avatar = optional(avatar(ctx, b, s.UserID))
		open := true
		answer.Hub = &open
		answer.Session = webapp.Sign(a.sessionKey, s)
		a.log.Info("Mini App", "action", action, "place", "")
		writeJSON(w, http.StatusOK, answer)
		return
	}
	place, chat, ok := a.placeOf(w, ctx, b, action, s.PlaceID)
	if !ok {
		return
	}
	role, ok := a.roleIn(w, ctx, b, action, place, chat, s.UserID, false)
	if !ok {
		return
	}
	answer.User.Avatar = optional(avatar(ctx, b, s.UserID))
	a.answerAt(w, ctx, b, action, answer, s, place, chat, role, by)
}

// answerAt — ответ сессии у места: посещение (для хаба), встреча места, место (с картинкой беседы и эмодзи темы —
// Pictures не ждёт Telegram: нет картинки — null, а добыча идёт в фоне; так её получают и беседы, что были в учёте до
// картинок: без отпечатка фото — сверкой ChatOpened) и роль, сессия s (к этому месту). Посещение не записалось —
// только в журнал: войти человеку это не мешает.
//
// Кроме одного случая: человека стёрли («Удалить мои данные» на другом устройстве), пока шёл этот запрос, — проверка
// отзыва и личность были ещё до стирания. Тогда посещению не на кого сослаться (erasedMeanwhile) или, если человек
// успел открыть Cord заново, запись отвергнута по отозванному доказательству by (store.ErrRevoked: он уже новый, и
// посещение прежнего ему не пишется). Сессии стёртому нет — отказ by.refused: тот же, каким обёртка ответила бы на
// его отозванное доказательство (TG_INIT_DATA у app/session, TG_SESSION у app/place), — и это не сбой базы.
//
// Встреча называется как тема или беседа (places.Title) — всегда, и в ответе тоже. Привязка названа иначе (беседу
// переименовали, пока ядро не отвечало, или встречу создали до шага 4а со своим названием) — встреча переименовывается
// тут же (Doors.Retitle); не вышло — только в журнал, название догонит следующее открытие. После переименования
// привязка перечитывается: ядро могло ответить, что встречи нет (Retitle снял привязку, `room_gone`), — тогда в ответе
// встречи нет (`meeting: null`), а не снятая.
func (a *API) answerAt(w http.ResponseWriter, ctx context.Context, b *Backend, action string, answer sessionAnswer,
	s webapp.Session, place store.Place, chat store.Chat, role webapp.Role, by proof) {
	switch err := b.Store.Visit(ctx, s.UserID, place.ID, by.issue); {
	case errors.Is(err, store.ErrRevoked), erasedMeanwhile(err):
		a.refusedAt(w, action, place.ID, by.refused, erasedReason)
		return
	case err != nil:
		a.log.Warn("Mini App: посещение не записано", "action", action, "place", place.ID, "error", err.Error())
	}
	binding, bound, err := b.Store.ActiveBinding(ctx, place.ID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	topic, err := a.topicOf(ctx, b, place)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	answer.Session = webapp.Sign(a.sessionKey, s)
	answer.Place = placeView(ctx, b, place, chat, topic)
	answer.Role = &role
	title := places.Title(topic.Name, chat.Title)
	if bound && binding.Title != title {
		a.retitle(ctx, b, action, place.ID)
		if binding, bound, err = b.Store.ActiveBinding(ctx, place.ID); err != nil {
			a.failed(w, action, place.ID, err)
			return
		}
	}
	if bound {
		answer.Meeting = &meetingAnswer{RoomID: binding.RoomID, Title: title}
	}
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeJSON(w, http.StatusOK, answer)
}

// placeView — место для ответа: номер, название беседы, тема и её имя, картинки со своего домена (MediaPath): фото
// беседы (Pictures не ждёт Telegram: нет картинки — null, а добыча идёт в фоне; беседу без отпечатка фото сверяет
// ChatOpened) и эмодзи темы. Без картинок (Pictures nil) — null.
func placeView(ctx context.Context, b *Backend, place store.Place, chat store.Chat, topic store.Topic) *placeAnswer {
	view := &placeAnswer{ID: place.ID, ChatTitle: chat.Title, Topic: place.ThreadID != 0,
		TopicName: optional(topic.Name)}
	if b.Pictures != nil {
		view.Picture = optional(MediaPath(b.Pictures.ChatOpened(ctx, chat)))
		if topic.IconCustomEmojiID != "" {
			view.Emoji = optional(MediaPath(b.Pictures.Emoji(ctx, topic.IconCustomEmojiID)))
		}
	}
	return view
}

// enter — `POST app/enter` `{leave?}`: человек беседы входит во встречу места своей сессии (enterPlace). Имя — из
// Telegram, клиент для ядра — `telegram`, номер команды — свой.
func (a *API) enter(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "enter"
	address, ok := a.address(w, r, action, s.PlaceID)
	if !ok {
		return
	}
	if !a.within(w, a.entries, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	var body struct {
		Leave string `json:"leave"`
	}
	if !decodeBody(r, &body) || (body.Leave != "" && !uuidText.MatchString(body.Leave)) {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
		return
	}
	a.enterPlace(w, r, b, action, placeEntry{userID: s.UserID, placeID: s.PlaceID, address: address,
		client: "telegram", leave: body.Leave, by: a.bySession(s)})
}

// placeEntry — вход человека во встречу места: кто (userID) и куда (placeID), его адрес от шлюза (address), слово
// клиента для ядра (client: `telegram` у Mini App, слово клиента сайта у сайта — решение 18 шага 6), встреча, из
// которой он согласился выйти (leave; пусто — нет), номер команды от клиента (commandID; пусто — свой: повтор того же
// запроса сайта ядро узнаёт по нему), и чем он доказал себя (by: человеку без личности — его отказ).
//
// room — встреча, в которую шли (вход с полки аккаунта в привязанную встречу); пусто — та, что у места сейчас. Место
// привязано уже к другой встрече или ни к какой (привязку сменили, пока шёл запрос) — входа нет: человек шёл не туда.
type placeEntry struct {
	userID    int64
	placeID   string
	address   string
	client    string
	leave     string
	commandID string
	room      string
	by        proof
}

// Исход входа в место (enterPlace): ответ человеку уже написан при любом.
type entryOutcome int

const (
	// entryRefused — входа нет: отказ или сбой.
	entryRefused entryOutcome = iota
	// entryDone — человек вошёл: ответ ядра ушёл браузеру.
	entryDone
	// entryGone — ядро не знает встречи: привязка снята, человеку — TG_MEETING_GONE.
	entryGone
)

// enterPlace — человек беседы входит во встречу места: общий путь двери Mini App (`POST app/enter`) и сайта (`POST
// web/enter`, account.go). Предел входов и тело — у вызвавшего.
//
// Членство — из кэша (5 мин); встречи нет — TG_NO_MEETING; ядро впускает личность сразу (`admit`: членство — допуск),
// ответ ядра (Admission) — браузеру как есть. Ручательство `admit: true` уходит ядру только отсюда — после спроса
// членства этого человека в беседе этого места и только во встречу действующей привязки места (решение контролёра 10
// шага 6): с ним ядро заводит участником и незнакомую личность, без лобби и кода.
//
// С входом ядру идёт адрес аватарки человека (Pictures; нет — без поля). Имя — из Telegram; ядро его не приняло —
// один повтор с запасным (spareName) и новым commandId, с той же аватаркой: тело другое, а отвергнутый вход ядро не
// запомнило. Ядро не знает встречи — привязка снята (room_gone), дверь снова без встречи, TG_MEETING_GONE. Прочие
// отказы ядра — как есть (`409 ALREADY_IN_MEETING` — с той встречей: «Выйти оттуда и войти сюда» — повтор с leave).
//
// Привязка названа не так, как место (places.Title: беседу или тему переименовали, пока ядро не отвечало; встречу
// создали до шага 4а со своим названием), — встреча переименовывается до входа в ядро (Doors.Retitle); не вышло —
// только в журнал, вход идёт. Название из ответа ядра службе не указ.
//
// Перед самим входом действующая привязка места перечитывается (волна правок А): переименование ждёт ядро до 10 с, и
// за это время встречу могли отвязать или привязать к месту другую. Ручательство — только за встречу действующей
// привязки: сменилась — входа нет, отказ тот же, что при смене привязки во время спроса членства (`503 TG_OFF`), и
// у Mini App, и у сайта.
//
// У места темы двери нет и она не потеряна (встречу создали до шага 3.1, или дверь не встала при создании) — после
// входа её ставит в тему Doors.Refresh (место он перечитывает сам: дверь, что встала тем временем, второй не будет).
//
// Вошедший — в друзья к тем, кто во встрече сидит или входит (company, шаг 5): после ответа ядра, до ответа
// человеку; сбой — только в журнал, войти он не мешает.
func (a *API) enterPlace(w http.ResponseWriter, r *http.Request, b *Backend, action string,
	e placeEntry) entryOutcome {
	ctx := r.Context()
	place, chat, ok := a.placeOf(w, ctx, b, action, e.placeID)
	if !ok {
		return entryRefused
	}
	if _, ok := a.roleIn(w, ctx, b, action, place, chat, e.userID, false); !ok {
		return entryRefused
	}
	binding, bound, err := b.Store.ActiveBinding(ctx, place.ID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return entryRefused
	}
	if e.room != "" && (!bound || binding.RoomID != e.room) {
		a.refusedAt(w, action, place.ID, refuseOff, "привязка встречи сменилась, пока шёл вход")
		return entryRefused
	}
	if !bound {
		a.refusedAt(w, action, place.ID, refuseNoMeeting, "встречи у места нет")
		return entryRefused
	}
	person, identity, found, err := b.Store.Identity(ctx, e.userID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return entryRefused
	}
	if !found {
		// Сессия выдана вместе с личностью; личности нет — человека стёрли: пусть откроет Mini App (войдёт на сайте)
		// заново.
		a.refusedAt(w, action, place.ID, e.by.refused, "личности нет")
		return entryRefused
	}
	topic, err := a.topicOf(ctx, b, place)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return entryRefused
	}
	picture := avatar(ctx, b, e.userID)
	if b.Pictures != nil {
		// Вход — тоже открытие места: беседу без отпечатка фото сверяют (ответ ядру картинку беседы не несёт).
		b.Pictures.ChatOpened(ctx, chat)
	}

	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	if binding.Title != places.Title(topic.Name, chat.Title) {
		a.retitle(work, b, action, place.ID)
	}
	current, still, err := b.Store.ActiveBinding(work, place.ID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return entryRefused
	}
	if !still || current.RoomID != binding.RoomID {
		a.refusedAt(w, action, place.ID, refuseOff, "привязка встречи сменилась, пока шёл вход")
		return entryRefused
	}
	command := e.commandID
	if command == "" {
		command = newCommandID()
	}
	request := enterRequest{CommandID: command, Identity: base64.RawURLEncoding.EncodeToString(identity),
		Name: participantName(person.FirstName, person.LastName), Avatar: picture, Leave: e.leave, Admit: true}
	path := "/internal/telegram/rooms/" + url.PathEscape(binding.RoomID) + "/enter"
	raw, err := a.toCoreAs(work, b, e.address, e.client, http.MethodPost, path, request)
	if nameRefused(err) {
		a.log.Info(journal(action)+": ядро не приняло имя — запасное", "action", action, "place", place.ID)
		request.CommandID, request.Name = newCommandID(), spareName(person)
		raw, err = a.toCoreAs(work, b, e.address, e.client, http.MethodPost, path, request)
	}
	if roomGone(err) {
		a.meetingGone(w, work, b, action, binding)
		return entryGone
	}
	if err != nil {
		if serversFull(err) {
			a.entries.giveBack(personKey(e.userID))
		}
		a.coreRefused(w, action, place.ID, err)
		return entryRefused
	}
	a.company(work, b, action, place.ID, e.userID, identity, binding.RoomID)
	if place.ThreadID != 0 && place.DoorMessageID == 0 && !place.DoorLost {
		a.refreshDoor(work, b, action, place.ID)
	}
	a.log.Info(journal(action), "action", action, "place", place.ID)
	writeRaw(w, raw)
	return entryDone
}

// roomGone — ядро не знает встречи: отказ `404 ROOM_NOT_FOUND` (404 без кода — ядро без этой двери, это не о встрече).
func roomGone(err error) bool {
	var refusal *core.Error
	return errors.As(err, &refusal) && refusal.Status == http.StatusNotFound && refusal.Code == "ROOM_NOT_FOUND"
}

// createMeeting — `POST app/places/current/meeting` `{leave?}`: админ беседы создаёт встречу места. Права — свежие
// (getChatMember мимо кэша); у места уже есть встреча — TG_ALREADY_BOUND. Ядро создаёт встречу с личностью админа как
// создателем (закрытую местом и закреплённую), служба привязывает её к месту и правит дверь, ответ ядра (Admission) —
// браузеру как есть: админ сразу во встрече. Название — как у темы или беседы (places.Title): его задаёт Telegram, и
// поле title тела (старый Mini App) не читается; в привязку — оно же, а не название из ответа ядра. Аватарка админа —
// как у входа.
//
// Пределы (L9): попытки — 20 на человека за 10 минут, до тела; «5 в час на человека» и «10 в час на беседу» — peek до
// ядра, а тратит их только созданная встреча, после записи привязки. Цена — два одновременных создания одного
// человека в разных беседах могут оба пройти проверку на пятом слоте.
//
// Создание идёт по одному на место (keyLocks). Привязку всё же опередили (второй процесс службы при выкатке) — встреча
// становится обычной (снимаются «закрыта местом» и «закреплена»), ответ — TG_ALREADY_BOUND. Так же, если привязка не
// записалась (база): встреча без места не висит закреплённой навсегда. Удалит её уборка ядра не сразу, как пустую, а
// через 7 суток после последнего входа: в неё входили личностью, и её держит строка room_identities
// (`RoomRepository.saved`). У темы без двери дверь встаёт здесь же (refreshDoor).
//
// Друзей создание не записывает и снимок встречи не спрашивает (Ruling 19): в только что созданной встрече никого,
// кроме создателя, нет — пары с ним запишут входы тех, кто придёт.
func (a *API) createMeeting(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "create"
	address, ok := a.address(w, r, action, s.PlaceID)
	if !ok {
		return
	}
	if !a.within(w, a.createTries, personKey(s.UserID), action, s.PlaceID) {
		return
	}
	var body struct {
		Leave string `json:"leave"`
	}
	if !decodeBody(r, &body) || (body.Leave != "" && !uuidText.MatchString(body.Leave)) {
		a.refusedAt(w, action, s.PlaceID, refuseInvalid, "тело не разобрано")
		return
	}
	if !a.fits(w, a.creates, personKey(s.UserID), action, s.PlaceID) {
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
	if _, bound, err := b.Store.ActiveBinding(ctx, place.ID); err != nil || bound {
		if err != nil {
			a.failed(w, action, place.ID, err)
		} else {
			a.refusedAt(w, action, place.ID, refuseAlreadyBound, "у места уже есть встреча")
		}
		return
	}
	if !a.fits(w, a.chatCreates, chatKey(chat.ID), action, place.ID) {
		return
	}
	person, identity, found, err := b.Store.Identity(ctx, s.UserID)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}
	if !found {
		a.refusedAt(w, action, place.ID, refuseSession, "личности нет")
		return
	}
	picture := avatar(ctx, b, s.UserID)
	topic, err := a.topicOf(ctx, b, place)
	if err != nil {
		a.failed(w, action, place.ID, err)
		return
	}

	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), coreWork)
	defer cancel()
	title := places.Title(topic.Name, chat.Title)
	request := createRequest{CommandID: newCommandID(), Identity: base64.RawURLEncoding.EncodeToString(identity),
		Title: title, Name: participantName(person.FirstName, person.LastName), Avatar: picture, Leave: body.Leave}
	raw, err := a.toCore(work, b, address, http.MethodPost, "/internal/telegram/rooms", request)
	if nameRefused(err) {
		a.log.Info("Mini App: ядро не приняло имя — запасное", "action", action, "place", place.ID)
		request.CommandID, request.Name = newCommandID(), spareName(person)
		raw, err = a.toCore(work, b, address, http.MethodPost, "/internal/telegram/rooms", request)
	}
	if err != nil {
		if serversFull(err) {
			a.createTries.giveBack(personKey(s.UserID))
		}
		a.coreRefused(w, action, place.ID, err)
		return
	}
	var room admitted
	if err := json.Unmarshal(raw, &room); err != nil || room.RoomID == "" {
		a.log.Error("Mini App: ядро ответило без встречи", "action", action, "place", place.ID)
		refuse(w, refuseOff, 0)
		return
	}
	// Название в привязке — то, что служба назвала ядру: по нему Retitle сверяет, пора ли переименовать. Чистка у
	// places.Title — как у ядра, и ядро сохранило ту же строку (разве что в другой нормализации Юникода — глазом не
	// отличить).
	_, err = b.Store.Bind(work, store.Binding{PlaceID: place.ID, RoomID: room.RoomID, Title: title,
		Method: store.BoundCreated, BoundBy: s.UserID})
	if err != nil {
		a.release(work, b, action, place.ID, room.RoomID)
		if errors.Is(err, store.ErrBound) {
			a.refusedAt(w, action, place.ID, refuseAlreadyBound, "место привязали раньше")
		} else {
			a.failed(w, action, place.ID, err)
		}
		return
	}
	// Встреча создана и привязана — только теперь она тратит пределы созданий (L9).
	now := a.now()
	a.creates.take(personKey(s.UserID), now)
	a.chatCreates.take(chatKey(chat.ID), now)
	a.refreshDoor(work, b, action, place.ID)
	a.log.Info("Mini App", "action", action, "place", place.ID)
	writeRaw(w, raw)
}

// address — адрес человека от шлюза: двери личности в ядре считают по нему пределы и блоки, и вызов без него ставил бы
// всех людей Telegram в одну корзину адреса службы. Адреса нет (запрос мимо шлюза, шлюз не доказал себя) — в ядро
// идти не с чем: TG_OFF — это поломка установки, а не ошибка человека (Mini App его заголовков не ставит).
func (a *API) address(w http.ResponseWriter, r *http.Request, action, place string) (string, bool) {
	address := a.ClientIP(r)
	if address == "" {
		a.log.Warn(journal(action)+": отказ", "action", action, "code", refuseOff.Code, "place", place,
			"reason", "нет адреса человека от шлюза")
		refuse(w, refuseOff, 0)
		return "", false
	}
	return address, true
}

// company — вошедший через службу человек userID (личность identity) пересёкся во встрече roomID с каждым, кто в ней
// сидит или входит: свежий снимок ядра (Presence.Fresh — мимо памяти, и снимок запоминается: хаб видит встречу
// идущей сразу), хэши без своего, люди учёта по ним (PeopleByHash, «Невидимки» тоже: друзей они получают) — пары в
// друзья (Store.Met, по две строки). Отдельной истории «кто с кем сидел» нет: из двоих, кто пересёкся, второй входил
// при сидящем первом. Больше friendsCrowd других — ничего.
//
// Снимка нет (Presence nil — как ядро, что не ответило, Ruling 16; ядро не ответило или отказало), учёт не ответил,
// запись сорвалась (взаимная блокировка на пределе store.FriendsKeep) — предупреждение в журнал и дальше: войти это
// не мешает. В журнале — действие, номер места и причина: ни хэшей, ни номеров людей и встречи (у ошибки базы — только
// её код).
func (a *API) company(ctx context.Context, b *Backend, action, place string, userID int64, identity []byte,
	roomID string) {
	if b.Presence == nil {
		return
	}
	room, err := b.Presence.Fresh(ctx, roomID)
	if err != nil {
		a.log.Warn(journal(action)+": друзья не записаны", "action", action, "place", place, "reason", "снимок встречи",
			"error", err.Error())
		return
	}
	own := store.IdentityHash(identity)
	seen := map[string]bool{own: true}
	var others []string
	for _, hash := range slices.Concat(room.Seated, room.Joining) {
		if seen[hash] {
			continue
		}
		seen[hash] = true
		if others = append(others, hash); len(others) > friendsCrowd {
			return
		}
	}
	if len(others) == 0 {
		return
	}
	people, err := b.Store.PeopleByHash(ctx, others)
	if err != nil {
		a.log.Warn(journal(action)+": друзья не записаны", "action", action, "place", place, "reason", "люди по хэшу",
			"error", storeFailure(err))
		return
	}
	met := make([]int64, 0, len(people))
	for _, person := range people {
		met = append(met, person.UserID)
	}
	if len(met) == 0 {
		return
	}
	if err := b.Store.Met(ctx, userID, met); err != nil {
		a.log.Warn(journal(action)+": друзья не записаны", "action", action, "place", place, "reason", "запись друзей",
			"error", storeFailure(err))
	}
}

// erasedMeanwhile — запись посещения сослалась на человека, которого в учёте уже нет: Postgres отказал по внешнему
// ключу посещения на человека (23503). Отказ по другому ключу (места не стираются) или иной сбой — не об этом.
func erasedMeanwhile(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23503" && pg.ConstraintName == visitsPersonKey
}

// storeFailure — ошибка учёта для журнала без данных: у ошибки Postgres — только её код (SQLSTATE: 40P01 — взаимная
// блокировка), а не текст (в нём бывают значения строк); прочие (сеть, срок) — текстом.
func storeFailure(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return "SQLSTATE " + pg.Code
	}
	return err.Error()
}

// avatar — адрес аватарки человека userID со своего домена (MediaPath) или пусто: картинок нет (Pictures nil) или
// у человека её нет.
func avatar(ctx context.Context, b *Backend, userID int64) string {
	if b.Pictures == nil {
		return ""
	}
	return MediaPath(b.Pictures.Person(ctx, userID))
}

// optional — строка для поля, что бывает null: пустая — nil.
func optional(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// placeOf — место placeID и его беседа: место в учёте и живо, беседа в учёте и `active`. Иначе — отказ
// TG_PLACE_UNKNOWN (номера нет: чужая или выдуманная ссылка) или TG_PLACE_GONE (бота удалили, тему убрали).
func (a *API) placeOf(w http.ResponseWriter, ctx context.Context, b *Backend, action, placeID string) (store.Place,
	store.Chat, bool) {
	place, chat, refusal := a.findPlace(ctx, b, action, placeID)
	if refusal != nil {
		refuse(w, *refusal, 0)
		return store.Place{}, store.Chat{}, false
	}
	return place, chat, true
}

// findPlace — placeOf без ответа: отказ (уже в журнале) возвращается, ответ пишет вызвавший (Redeem — общий путь
// ручки и роутера).
func (a *API) findPlace(ctx context.Context, b *Backend, action, placeID string) (store.Place, store.Chat, *Refusal) {
	if placeID == "" {
		return store.Place{}, store.Chat{}, a.declined(action, "", refusePlaceUnknown, "сессия без места")
	}
	place, found, err := b.Store.PlaceByID(ctx, placeID)
	if err != nil {
		return store.Place{}, store.Chat{}, a.broke(action, "", err)
	}
	if !found {
		// Номер из ссылки — не номер места из учёта: в журнал он не идёт.
		return store.Place{}, store.Chat{}, a.declined(action, "", refusePlaceUnknown, "места нет")
	}
	if place.Gone {
		return store.Place{}, store.Chat{}, a.declined(action, place.ID, refusePlaceGone, "место ушло")
	}
	chat, known, err := b.Store.ChatByID(ctx, place.ChatID)
	if err != nil {
		return store.Place{}, store.Chat{}, a.broke(action, place.ID, err)
	}
	if !known {
		return store.Place{}, store.Chat{}, a.declined(action, place.ID, refusePlaceUnknown, "беседы нет")
	}
	if chat.Status != store.ChatActive {
		return store.Place{}, store.Chat{}, a.declined(action, place.ID, refusePlaceGone, "беседа ушла")
	}
	return place, chat, nil
}

// standing — что известно о человеке в беседе после спроса членства (memberOf).
type standing int

const (
	// standingMember — участник или админ беседы: роль — в membership.Role.
	standingMember standing = iota
	// standingNotMember — Telegram ответил «никто», и бот в беседе админ: ответу можно верить.
	standingNotMember
	// standingBotNotAdmin — бот в беседе не админ, а Telegram ответил «никто» или отказал о беседе: участников он
	// боту может не показывать, о человеке это ничего не говорит.
	standingBotNotAdmin
	// standingChatGone — Telegram отказал о беседе при боте-админе: бота в ней нет или беседы под этим номером нет.
	standingChatGone
	// standingBusy — спросить Telegram сейчас нельзя: повтор через membership.RetryAfter.
	standingBusy
	// standingFailed — Telegram не ответил по существу: ошибка — в membership.Err.
	standingFailed
)

// membership — разобранный ответ о членстве человека в беседе: вид (Standing) и то, что к нему относится — роль
// (standingMember), отказал ли Telegram о беседе, а не ответил «никто» (ChatRefused у standingBotNotAdmin: живая
// проверка бота без прав должна узнать, чем он отвечает), пауза (standingBusy) и ошибка (standingFailed).
type membership struct {
	Standing    standing
	Role        webapp.Role
	ChatRefused bool
	RetryAfter  time.Duration
	Err         error
}

// standingOf — разбор ответа Members.Check (роль и ошибка) при положении бота в беседе по учёту botStatus.
//
// Бот в беседе не админ (bot_status не `administrator`, в том числе неизвестно) — Telegram может не показывать ему
// участников (скрытые участники), и «никто» или отказ о беседе — standingBotNotAdmin. Решает положение бота из учёта,
// а не текст Telegram: какими словами getChatMember отвечает при скрытых участниках, неизвестно до живой проверки.
// Цена — посторонний с пересланной дверью такой беседы видит «сделайте Cord администратором» вместо «только для
// участников» (названий это не раскрывает), а бота, удалённого раньше, чем дошло событие, — тот же экран вместо «Cord
// больше нет в беседе». «Спросить нельзя» (webapp.BusyError: бюджет спросов исчерпан или Telegram велел подождать,
// SEC-007) — раньше прочего: о человеке и беседе оно ничего не говорит и при боте-неадмине.
func standingOf(role webapp.Role, err error, botStatus string) membership {
	gone := errors.Is(err, webapp.ErrPlaceGone)
	unseen := gone || (err == nil && role == webapp.RoleNone)
	var busy webapp.BusyError
	switch {
	case errors.As(err, &busy):
		return membership{Standing: standingBusy, RetryAfter: busy.RetryAfter}
	case unseen && botStatus != "administrator":
		return membership{Standing: standingBotNotAdmin, ChatRefused: gone}
	case gone:
		return membership{Standing: standingChatGone}
	case err != nil:
		return membership{Standing: standingFailed, Err: err}
	case role == webapp.RoleNone:
		return membership{Standing: standingNotMember}
	default:
		return membership{Standing: standingMember, Role: role}
	}
}

// memberOf — членство человека userID в беседе chat (Members.Check; fresh — мимо кэша), разобранное standingOf, без
// ответа человеку: его пишет вызвавший — дверь (roleIn) своим отказом, хаб — своим списком.
//
// Одно правило на всех, кто спрашивает: «не участник» при боте-админе (standingNotMember) — посещения человека в
// местах этой беседы стираются (dropVisits), беседа пропадает из его хаба при первом же отказе Telegram (Review
// Focus 1). «Никто» из кэша не отвечается, так что это всегда свежий ответ Telegram. Прочие отказы посещений не
// трогают: о человеке они ничего не говорят. action и place — для журнала.
func (a *API) memberOf(ctx context.Context, b *Backend, action, place string, chat store.Chat, userID int64,
	fresh bool) membership {
	role, err := b.Members.Check(ctx, chat.ID, userID, fresh)
	m := standingOf(role, err, chat.BotStatus)
	if m.Standing == standingNotMember {
		a.dropVisits(ctx, b, action, place, userID, chat.ID)
	}
	return m
}

// dropVisits стирает посещения человека в местах беседы chatID: он в ней больше не участник. Стирание доводится до
// конца, даже если Mini App уже закрыли (не дольше visitsWork). Сбой — только в журнал (у ошибки базы — её код):
// отказ человеку от этого не меняется, а посещения сотрёт следующий отказ Telegram.
func (a *API) dropVisits(ctx context.Context, b *Backend, action, place string, userID, chatID int64) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), visitsWork)
	defer cancel()
	if err := b.Store.DropChatVisits(ctx, userID, chatID); err != nil {
		a.log.Warn(journal(action)+": посещения беседы не стёрты", "action", action, "place", place,
			"error", storeFailure(err))
	}
}

// roleIn — роль человека в беседе места chat: участник или админ. Членство разбирает memberOf (он же стирает
// посещения не участника); здесь — ответ двери на каждый вид отказа: не участник — TG_NOT_MEMBER (без названий
// беседы и встречи); бот в беседе не админ — TG_BOT_NOT_ADMIN («сделайте Cord администратором»); бота в беседе нет —
// TG_PLACE_GONE; Telegram не ответил — TG_OFF; спросить Telegram сейчас нельзя — TG_RATE_LIMIT с Retry-After не
// меньше секунды: человек повторит.
func (a *API) roleIn(w http.ResponseWriter, ctx context.Context, b *Backend, action string, place store.Place,
	chat store.Chat, userID int64, fresh bool) (webapp.Role, bool) {
	role, refusal, wait := a.standing(ctx, b, action, place, chat, userID, fresh)
	if refusal != nil {
		refuse(w, *refusal, wait)
		return webapp.RoleNone, false
	}
	return role, true
}

// standing — roleIn без ответа: отказ (уже в журнале) и Retry-After возвращаются, ответ пишет вызвавший (Redeem).
func (a *API) standing(ctx context.Context, b *Backend, action string, place store.Place, chat store.Chat,
	userID int64, fresh bool) (webapp.Role, *Refusal, time.Duration) {
	m := a.memberOf(ctx, b, action, place.ID, chat, userID, fresh)
	switch m.Standing {
	case standingMember:
		return m.Role, nil, 0
	case standingBusy:
		a.log.Info(journal(action)+": отказ", "action", action, "code", refuseRateLimit.Code, "place", place.ID,
			"reason", "getChatMember: бюджет спросов исчерпан или Telegram велел подождать",
			"retry_after", m.RetryAfter.String())
		limit := refuseRateLimit
		return webapp.RoleNone, &limit, max(m.RetryAfter, time.Second)
	case standingBotNotAdmin:
		// Причина различает ответ Telegram: живая проверка бота без прав (скрытые участники) должна узнать, чем он
		// отвечает — «никто» или отказом о беседе.
		reason := "бот не админ беседы: Telegram ответил «никто»"
		if m.ChatRefused {
			reason = "бот не админ беседы: Telegram отказал о беседе"
		}
		return webapp.RoleNone, a.declined(action, place.ID, refuseBotNotAdmin, reason), 0
	case standingChatGone:
		return webapp.RoleNone, a.declined(action, place.ID, refusePlaceGone, "Telegram: бота в беседе нет"), 0
	case standingNotMember:
		return webapp.RoleNone, a.declined(action, place.ID, refuseNotMember, "не участник беседы"), 0
	default:
		a.log.Warn(journal(action)+": Telegram не ответил о членстве", "action", action, "place", place.ID,
			"error", m.Err.Error())
		off := refuseOff
		return webapp.RoleNone, &off, 0
	}
}

// topicOf — тема места из учёта: имя (пусто — неизвестно) и эмодзи значка (пусто — без своего). Место всей беседы
// или темы нет в учёте — нулевая тема.
func (a *API) topicOf(ctx context.Context, b *Backend, place store.Place) (store.Topic, error) {
	if place.ThreadID == 0 {
		return store.Topic{}, nil
	}
	topic, _, err := b.Store.Topic(ctx, place.ChatID, place.ThreadID)
	return topic, err
}

// toCore — запрос двери личности ядра от имени человека: его адрес (X-Real-IP — ему ядро верит с ключом службы) и
// клиент (`X-Cord-Client: telegram`); ответ — как есть. Ядро не ответило по существу (обрыв, срок, 5xx без отказа,
// «занят») — один повтор с тем же телом: тот же commandId — ядро отдаёт тот же вход, а не второй.
func (a *API) toCore(ctx context.Context, b *Backend, address, method, path string, body any) (json.RawMessage,
	error) {
	return a.toCoreAs(ctx, b, address, "telegram", method, path, body)
}

// toCoreAs — toCore с клиентом client в `X-Cord-Client`: гость по пропуску входит из браузера (`web`), а не из
// Telegram (шаг 4б, Ruling 19). Умения клиента человека (`X-Cord-Caps`, withCaps) уходят ядру тем же заголовком — и в
// повторе тоже; не названы — заголовка нет.
func (a *API) toCoreAs(ctx context.Context, b *Backend, address, client, method, path string, body any) (
	json.RawMessage, error) {
	headers := http.Header{"X-Real-IP": {address}, "X-Cord-Client": {client}}
	if caps := capsOf(ctx); caps != "" {
		headers.Set(capsHeader, caps)
	}
	var raw json.RawMessage
	err := b.Core.DoWith(ctx, method, path, headers, body, &raw)
	if !uncertain(err) {
		return raw, err
	}
	select {
	case <-time.After(a.retryPause):
	case <-ctx.Done():
		return nil, err
	}
	raw = nil
	err = b.Core.DoWith(ctx, method, path, headers, body, &raw)
	return raw, err
}

// nameRefused — ядро не приняло имя участника (`Names.person`): в нём слово, которым участника звать нельзя («Cord»,
// «Admin», «Support»… — NAME_RESERVED), или после чистки невидимых знаков оно пусто (NAME_INVALID). Имя в Telegram
// человек выбрал сам, и без запасного он не вошёл бы во встречу своей беседы вовсе.
func nameRefused(err error) bool {
	var refusal *core.Error
	return errors.As(err, &refusal) && refusal.Status == http.StatusBadRequest &&
		(refusal.Code == "NAME_RESERVED" || refusal.Code == "NAME_INVALID")
}

// spareName — запасное имя человека во встрече (Ruling 17), когда ядро не приняло имя из Telegram: @username, если он
// есть и целиком укладывается в nameMax; иначе «Участник Telegram» / “Telegram member” по языку человека (неизвестный
// — английский, как у роутера). Повтор с ним — один: запасное тоже не принято — отказ ядра как есть.
func spareName(person store.Person) string {
	if person.Username != "" {
		if name := "@" + person.Username; places.Clip(name, nameMax) == name {
			return name
		}
	}
	if lang.Russian(person.LanguageCode, false) {
		return "Участник Telegram"
	}
	return "Telegram member"
}

// uncertain — ядро не ответило по существу: не дошло, не успело, прокси перед ним ответил 5xx без отказа ядра, ядро
// занято (SERVER_BUSY, замок). Запрос мог и выполниться — повтор с тем же commandId это знает.
func uncertain(err error) bool {
	if err == nil {
		return false
	}
	var refusal *core.Error
	if !errors.As(err, &refusal) {
		return true
	}
	return refusal.Status >= 500 && (refusal.Code == "" || refusal.Code == "SERVER_BUSY")
}

// serversFull — ядро отказало, потому что все серверы заняты (`503 SERVERS_FULL`, Р-167): человек ни при чём, а Mini App
// и сайт сами пробуют снова по Retry-After — предел попыток такой отказ не тратит, иначе ожидание места кончилось бы
// «Слишком часто». Службой он не повторяется (uncertain): место за полсекунды не появится.
func serversFull(err error) bool {
	var refusal *core.Error
	return errors.As(err, &refusal) && refusal.Code == "SERVERS_FULL"
}

// coreRefused — ответ человеку на отказ ядра: отказ по существу (код ядра) — как есть, со встречей у
// ALREADY_IN_MEETING и Retry-After; ядро не ответило или ответило не отказом ядра — TG_OFF. В журнал — код и статус
// ядра, без его фразы (в ней бывает название встречи) и без адреса запроса (в нём номер встречи).
func (a *API) coreRefused(w http.ResponseWriter, action, place string, err error) {
	var refusal *core.Error
	if !errors.As(err, &refusal) || refusal.Code == "" || refusal.Status == http.StatusUnauthorized {
		reason := "ядро не ответило"
		var broken *url.Error
		if errors.As(err, &broken) {
			reason += ": " + broken.Err.Error()
		} else if refusal != nil {
			reason += ": " + strconv.Itoa(refusal.Status)
		}
		a.log.Warn(journal(action)+": ядро", "action", action, "code", refuseOff.Code, "place", place, "reason", reason)
		refuse(w, refuseOff, 0)
		return
	}
	a.log.Info(journal(action)+": отказ ядра", "action", action, "code", refusal.Code, "status", refusal.Status,
		"place", place)
	body := map[string]string{"code": refusal.Code, "detail": refusal.Detail}
	if refusal.RoomID != "" {
		body["roomId"], body["title"] = refusal.RoomID, refusal.Title
	}
	if refusal.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(refusal.RetryAfter/time.Second)))
	}
	w.Header().Set("Content-Type", "application/problem+json")
	writeJSON(w, refusal.Status, body)
}

// meetingGone — ядро не знает встречи привязки (удалили в Cord): привязка снята и доведена (dropGone), дверь — снова
// без встречи, человеку — TG_MEETING_GONE.
func (a *API) meetingGone(w http.ResponseWriter, ctx context.Context, b *Backend, action string,
	binding store.Binding) {
	if err := a.dropGone(ctx, b, action, binding.PlaceID, binding.RoomID); err != nil {
		a.failed(w, action, binding.PlaceID, err)
		return
	}
	a.refusedAt(w, action, binding.PlaceID, refuseMeetingGone, "встречи в ядре нет — привязка снята")
}

// dropGone снимает привязку места placeID к встрече roomID, которой ядро не знает (`room_gone`), и доводит отвязку, как
// любую (Doors.Unbind: под замком места; флагов и названия у встречи, которой нет, служба мест не ставит; гостевые
// пропуски привязки гаснут). Двери мест ещё нет (бот не назвался) — снята только в учёте: дверь беседы поправит её
// событие. Доводка не удалась — в журнал, это не ошибка; ошибка — привязка не снята (сбой учёта).
func (a *API) dropGone(ctx context.Context, b *Backend, action, placeID, roomID string) error {
	if b.Doors == nil {
		_, err := b.Store.RevokeBinding(ctx, placeID, roomID, store.RevokedRoomGone)
		return err
	}
	_, found, err := b.Doors.Unbind(ctx, placeID, roomID, store.RevokedRoomGone)
	if found && err != nil {
		a.log.Warn(journal(action)+": отвязка не доведена", "action", action, "place", placeID, "error", err.Error())
		return nil
	}
	return err
}

// retitle — встреча места названа не так, как место (Doors.Retitle): ядро, привязка и дверь — не дольше retitleWork.
// Двери мест ещё нет (бот не назвался) — переименование догонит следующее открытие. Сбой — только в журнал: человек
// входит и так.
func (a *API) retitle(ctx context.Context, b *Backend, action, place string) {
	if b.Doors == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, retitleWork)
	defer cancel()
	if err := b.Doors.Retitle(ctx, place); err != nil {
		a.log.Warn(journal(action)+": встреча не переименована", "action", action, "place", place,
			"error", err.Error())
	}
}

// refreshDoor — дверь места по его привязке (Doors.Refresh): текст двери, а у темы с встречей без двери — дверь в
// теме. Двери мест ещё нет (бот не назвался) — текст двери беседы поправит её событие, а дверь темы поставит
// следующий вход. Сбой — только в журнал: встреча уже создана или снята.
func (a *API) refreshDoor(ctx context.Context, b *Backend, action, place string) {
	if b.Doors == nil {
		return
	}
	if err := b.Doors.Refresh(ctx, place); err != nil {
		a.log.Warn(journal(action)+": дверь не поправлена", "action", action, "place", place, "error", err.Error())
	}
}

// release — встреча, созданная для места, места не получила: она становится обычной (не закрыта местом, не
// закреплена), и уборка ядра удалит её через 7 суток после последнего входа — её держит строка room_identities
// (`RoomRepository.saved`), а не «как любую пустую». Флаги — по учёту, под замком встречи (Doors.SettleFlags): у неё
// привязки нет. Двери мест ещё нет (бот не назвался, службы мест в процессе нет — и флаги этой встречи никто больше не
// ставит) или учёт не ответил (places.ErrLedger, Ruling 12: только что созданная встреча не может иметь ни кода, ни
// привязки) — «нет» прямо ядру. Ядро не ответило — в журнал: встречу без привязки сверка не видит, и она останется
// закреплённой, пока её не отвяжут в ядре.
func (a *API) release(ctx context.Context, b *Backend, action, place, roomID string) {
	var err error
	if b.Doors != nil {
		_, err = b.Doors.SettleFlags(ctx, roomID)
	}
	if b.Doors == nil || errors.Is(err, places.ErrLedger) {
		err = b.Core.Flags(ctx, roomID, false, false)
	}
	if err != nil {
		code := "network"
		var refusal *core.Error
		if errors.As(err, &refusal) {
			code = strconv.Itoa(refusal.Status) + " " + refusal.Code
		}
		a.log.Error("Mini App: встреча без места осталась закреплённой", "action", action, "place", place,
			"code", code)
	}
}

// refusedAt — отказ по существу: в журнал действие, код, номер места и причина — без данных человека.
func (a *API) refusedAt(w http.ResponseWriter, action, place string, refusal Refusal, reason string) {
	refuse(w, *a.declined(action, place, refusal, reason), 0)
}

// declined — refusedAt без ответа: отказ в журнале и возвращён, ответ пишет вызвавший.
func (a *API) declined(action, place string, refusal Refusal, reason string) *Refusal {
	a.log.Info(journal(action)+": отказ", "action", action, "code", refusal.Code, "place", place, "reason", reason)
	return &refusal
}

// failed — сбой учёта (база): TG_OFF, в журнал — текст ошибки (ошибки store — без номеров и названий).
func (a *API) failed(w http.ResponseWriter, action, place string, err error) {
	refuse(w, *a.broke(action, place, err), 0)
}

// broke — failed без ответа: сбой в журнале, возвращён отказ TG_OFF.
func (a *API) broke(action, place string, err error) *Refusal {
	a.log.Error(journal(action)+": сбой учёта", "action", action, "code", refuseOff.Code, "place", place,
		"error", err.Error())
	off := refuseOff
	return &off
}

// writeRaw — ответ ядра браузеру как есть (200, JSON).
func writeRaw(w http.ResponseWriter, raw json.RawMessage) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

// decodeBody читает тело запроса (не больше MaxBody — обёртка уже ограничила) в v. Пустое — как `{}`; не JSON,
// лишнее после него, поле не того типа — false.
func decodeBody(r *http.Request, v any) bool {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return false
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return true
	}
	return json.Unmarshal(raw, v) == nil
}

// personKey, chatKey — ключи пределов: человек и беседа. В журнал не идут.
func personKey(userID int64) string { return "u:" + strconv.FormatInt(userID, 10) }
func chatKey(chatID int64) string   { return "c:" + strconv.FormatInt(chatID, 10) }

// newCommandID — номер команды для ядра: UUID версии 4 (crypto/rand). Один на запрос человека: повтор к ядру — с ним
// же.
func newCommandID() string {
	var raw [16]byte
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw[:])
	raw[6] = raw[6]&0x0f | 0x40
	raw[8] = raw[8]&0x3f | 0x80
	text := hex.EncodeToString(raw[:])
	return text[0:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:32]
}

// participantName — имя человека во встрече: имя и фамилия из Telegram, пробелы — по одному, не длиннее nameMax
// знаков UTF-16. Пусто (имя из одних пробелов) — fallbackName.
func participantName(first, last string) string {
	name := places.Clip(strings.Join(strings.Fields(first+" "+last), " "), nameMax)
	if name == "" {
		return fallbackName
	}
	return name
}
