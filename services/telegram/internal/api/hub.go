package api

// Хаб Mini App (шаг 5, spec §7.8): `GET app/hub` — что сейчас идёт в беседах человека, его беседы и темы, его друзья.
// Mini App опрашивает хаб раз в 15 с, пока он на экране.
//
// Наружу не выходят номера людей и бесед Telegram, личности и их хэши, номера встреч ядра: место называется номером
// места, друг — номером, что знает только этот смотрящий (friendID). В журнале — действие, код отказа и номер места;
// удачный опрос — уровнем Debug.
//
// Решение (кому показывать идущие встречи): встречи всех мест бесед, где человек открывал Cord, а не только открытых
// им тем; членство для показа подтверждается не реже раза в hubTrust. Цена ошибки — исключённый из беседы до 6 часов
// видит, кто сидит в её встречах (войти не может).
//
// Решение (Ruling 17: чьи беседы в списке): свежесть членства подтверждается у любой беседы списка, а не только у
// той, где идёт встреча, — иначе исключённый без срока видел бы нынешнее название беседы, имена открытых им тем,
// фото и «есть ли встреча». Цена ошибки — до четырёх лишних getChatMember на опрос у человека с давними беседами (40
// бесед — десять опросов раз в 6 часов).
//
// Решение (бюджет Telegram у хаба): не больше hubAsksPerRequest спросов на опрос и hubAsksPerChat на беседу в минуту,
// сверх общего бюджета getChatMember (AskBudget) — опрос хаба большой беседой не отнимает спросы у дверей. Цена
// ошибки — в беседе на тысячи людей «Сейчас идут» у части людей появляется со второго-третьего опроса.
//
// Решение (Ruling 38: беседа, которую нельзя подтвердить): членство не подтверждалось дольше hubForget (7 суток от
// последнего подтверждения — HubPlace.MemberAt, самое свежее visits.member_at беседы: дверь, app/place, сам хаб) и
// не подтвердилось этим опросом — беседы нет в ответе вовсе, хотя её посещения целы. Бота разжаловали — Telegram о
// человеке не отвечает никогда, и исключённый без срока видел бы нынешнее название беседы, имена открытых им тем, фото
// и «есть ли встреча». Хаб спрашивает о такой беседе и дальше (раз в hubRetry): подтвердилось — она возвращается.
// Цена ошибки — участник беседы, где бот не админ, через неделю после последнего открытия Cord в ней не видит её в
// хабе, пока не откроет Cord дверью (дверь при этом просит сделать Cord администратором).
//
// Решение (спрос без ответа о человеке): бот в беседе не админ, беседы у Telegram нет, Telegram не ответил —
// следующий спрос об этой паре «человек — беседа» хаб задаёт не раньше чем через hubRetry. Иначе беседы, которые
// подтвердить нельзя, каждые 15 с занимали бы спросы опроса, и до прочих бесед очередь не доходила бы никогда. Цена
// ошибки — после короткого сбоя Telegram, совпавшего с подтверждением, «Сейчас идут» этой беседы возвращается через 5
// минут, а не со следующим опросом.
//
// Решение («Невидимка» и число): «Невидимки» вычитаются из числа, встреча из одних «Невидимок» идущей не
// показывается — иначе число выдаёт, что там кто-то есть. Цена ошибки — человек видит «никого», заходит — а там сидят.
//
// Решение («Зайти к нему»): место друга называется, только если оно в беседах смотрящего с подтверждённым членством
// — название чужой беседы не раскрывается. Цена ошибки — друг сидит в беседе, где я состою, но Cord там не открывал,
// — в хабе он «не во встрече».

import (
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

const (
	// hubTrust — столько хаб верит подтверждению членства в беседе (дверь, app/place, сам хаб): моложе — показывает
	// беседу и сидящих в её встречах, не спрашивая Telegram.
	hubTrust = 6 * time.Hour
	// hubForget — беседа, членство в которой не подтверждалось дольше этого и не подтвердилось опросом, в ответ хаба не
	// идёт (Ruling 38).
	hubForget = 7 * 24 * time.Hour
	// hubAsksPerRequest — о стольких беседах с давним подтверждением один опрос хаба спрашивает Telegram.
	hubAsksPerRequest = 4
	// hubRetry — не раньше хаб повторяет спрос о паре «человек — беседа», на который не получил ответа о человеке.
	hubRetry = 5 * time.Minute
	// hubRooms — о стольких встречах один опрос спрашивает ядро (один запрос снимка: presence — пачками по 100).
	hubRooms = 100
	// hubLive, hubFaces — идущих встреч в ответе и лиц у каждой.
	hubLive  = 12
	hubFaces = 5
	// hubFriends — друзей в ответе (в учёте у человека — до store.FriendsKeep).
	hubFriends = 200
	// friendIDSize — знаков в номере друга (friendID): 96 бит HMAC.
	friendIDSize = 16
)

// hubAnswer — ответ `GET app/hub` (веб — `TelegramHub`). Списки — всегда массивы, пустые — `[]`.
type hubAnswer struct {
	Live    []hubLiveAnswer   `json:"live"`
	Places  []hubPlaceAnswer  `json:"places"`
	Friends []hubFriendAnswer `json:"friends"`
}

// hubLiveAnswer — идущая встреча: её место, сколько людей на связи (без «Невидимок», со смотрящим, если он там) и
// лица — люди Telegram из учёта, кроме смотрящего и «Невидимок».
type hubLiveAnswer struct {
	Place  string          `json:"place"`
	People int             `json:"people"`
	Faces  []hubFaceAnswer `json:"faces"`
}

// hubFaceAnswer — лицо сидящего: имя во встрече и адрес картинки (MediaPath; null — её нет).
type hubFaceAnswer struct {
	Name   string  `json:"name"`
	Avatar *string `json:"avatar"`
}

// hubPlaceAnswer — место в списке хаба: поля места из ответа сессии (placeAnswer) и ещё цвет значка темы (`#RRGGBB`;
// null — место беседы или цвета нет), есть ли у места действующая встреча и когда человек открывал его последний раз
// (RFC 3339, UTC; null — не открывал: место пришло из-за идущей встречи).
//
// RoomID — встреча места; в ответе Mini App поля нет вовсе, его ставит только главная сайта (`web/home`, account.go;
// решение контролёра 11 шага 6: по нему веб не повторяет встречу беседы строкой избранного устройства). room и
// trusted наружу не идут: встреча действующей привязки места и подтверждено ли членство человека в его беседе.
type hubPlaceAnswer struct {
	placeAnswer
	Color    *string `json:"color"`
	Meeting  bool    `json:"meeting"`
	OpenedAt *string `json:"openedAt"`
	RoomID   *string `json:"roomId,omitempty"`

	room    string
	trusted bool
}

// hubFriendAnswer — друг: номер для этого смотрящего (friendID), имя, картинка и место идущей встречи, где он сейчас
// сидит (null — не сидит, «Невидимка» или встреча не из бесед смотрящего).
type hubFriendAnswer struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	Avatar *string `json:"avatar"`
	Place  *string `json:"place"`
}

// hubView — `GET app/hub` (сессия; место сессии не важно — хаб у человека один). Ответ не кэшируется. Предел опросов
// на человека — здесь, сам ответ — hubAnswerOf. Удачный опрос — в журнал уровнем Debug.
func (a *API) hubView(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "hub"
	w.Header().Set("Cache-Control", "no-store")
	if !a.within(w, a.hubs, personKey(s.UserID), action, "") {
		return
	}
	answer, refusal := a.hubAnswerOf(r.Context(), b, action, s.UserID, a.bySession(s))
	if refusal != nil {
		refuse(w, *refusal, 0)
		return
	}
	a.log.Debug(journal(action), "action", action)
	writeJSON(w, http.StatusOK, answer)
}

// hubAnswerOf — ответ хаба человеку userID: общий для Mini App (`GET app/hub`) и главной сайта (`GET web/home`,
// account.go). Отказ (уже в журнале) возвращается, ответ пишет вызвавший; предел опросов — тоже у него.
//
// Порядок: человек — с личностью в учёте (иначе отказ by.refused: стёрт или Cord не открывал — Mini App переспросит
// сессию по initData, сайт тихо станет «не вошёл»); места его бесед (store.HubPlaces); кто сидит в их встречах
// (seatedIn); свежесть членства по беседам (membersOf); люди по хэшам сидящих показанных встреч; «Сейчас идут»,
// друзья, места. Картинки хаб только читает из учёта — Telegram о них не спрашивает.
//
// Ядро не ответило о сидящих — не отказ: ответ без «Сейчас идут» (Review Focus 4). Учёт не ответил — TG_OFF, как у
// прочих ручек: Mini App и сайт оставят на экране прежний список.
func (a *API) hubAnswerOf(ctx context.Context, b *Backend, action string, userID int64, by proof) (hubAnswer,
	*Refusal) {
	_, identity, found, err := b.Store.Identity(ctx, userID)
	if err != nil {
		return hubAnswer{}, a.broke(action, "", err)
	}
	if !found {
		return hubAnswer{}, a.declined(action, "", by.refused, "личности нет")
	}
	places, err := b.Store.HubPlaces(ctx, userID)
	if err != nil {
		return hubAnswer{}, a.broke(action, "", err)
	}
	rooms := a.seatedIn(ctx, b, action, places)
	trust := a.membersOf(ctx, b, action, userID, places, rooms)

	// Сидящие показанных встреч — люди учёта по хэшу личности, одним запросом.
	var hashes []string
	for _, p := range places {
		if trust[p.ChatID] == chatTrusted && running(rooms[p.RoomID]) {
			hashes = append(hashes, rooms[p.RoomID].Seated...)
		}
	}
	slices.Sort(hashes)
	seated, err := b.Store.PeopleByHash(ctx, slices.Compact(hashes))
	if err != nil {
		return hubAnswer{}, a.broke(action, "", err)
	}
	people := make(map[string]store.Seated, len(seated))
	for _, p := range seated {
		people[p.Hash] = p
	}
	friends, err := b.Store.Friends(ctx, userID, hubFriends)
	if err != nil {
		return hubAnswer{}, a.broke(action, "", err)
	}
	mine := make(map[int64]bool, len(friends))
	for _, f := range friends {
		mine[f.UserID] = true
	}

	answer := hubAnswer{Live: []hubLiveAnswer{}, Places: []hubPlaceAnswer{}, Friends: []hubFriendAnswer{}}
	// «Сейчас идут» и где сейчас видимые сидящие (по хэшу — место первой по порядку встречи).
	type meeting struct {
		hubLiveAnswer
		openedAt time.Time
		seated   []string
	}
	var live []meeting
	own := store.IdentityHash(identity)
	for _, p := range places {
		room := rooms[p.RoomID]
		if trust[p.ChatID] != chatTrusted || !running(room) {
			continue
		}
		count, faces, visible := facesOf(room, people, own, mine)
		if count <= 0 {
			continue
		}
		live = append(live, meeting{hubLiveAnswer{Place: p.ID, People: count, Faces: faces}, p.OpenedAt, visible})
	}
	slices.SortStableFunc(live, func(x, y meeting) int {
		return cmp.Or(cmp.Compare(y.People, x.People), y.openedAt.Compare(x.openedAt))
	})
	where := map[string]string{}
	for _, m := range live {
		for _, hash := range m.seated {
			if _, ok := where[hash]; !ok {
				where[hash] = m.Place
			}
		}
	}
	referenced := map[string]bool{}
	for _, m := range live[:min(len(live), hubLive)] {
		answer.Live = append(answer.Live, m.hubLiveAnswer)
		referenced[m.Place] = true
	}

	for _, f := range friends {
		item := hubFriendAnswer{ID: a.friendID(userID, f.UserID), Name: participantName(f.FirstName, f.LastName),
			Avatar: optional(MediaPath(f.Picture))}
		// where — только видимые сидящие; «Невидимка» проверяется ещё раз: её «где сейчас» не выходит ни при каком
		// рассогласовании двух чтений учёта.
		if place, ok := where[f.Hash]; ok && f.Hash != "" && !f.Invisible {
			item.Place = &place
			referenced[place] = true
		}
		answer.Friends = append(answer.Friends, item)
	}
	// Сначала те, кто во встрече, — по имени; прочие — как в учёте, от недавних к давним.
	slices.SortStableFunc(answer.Friends, func(x, y hubFriendAnswer) int {
		switch {
		case x.Place == nil && y.Place == nil:
			return 0
		case x.Place == nil:
			return 1
		case y.Place == nil:
			return -1
		}
		return byName(x.Name, y.Name)
	})

	now := a.now()
	for _, p := range places {
		if trust[p.ChatID] == chatGone || (p.OpenedAt.IsZero() && !referenced[p.ID]) {
			continue
		}
		// Ruling 38: членство давно не подтверждается (бот не админ, беседы нет, Telegram не отвечает) — беседы в хабе
		// нет. Подтверждённое этим опросом — chatTrusted, и MemberAt уже не в счёт.
		if trust[p.ChatID] != chatTrusted && now.Sub(p.MemberAt) > hubForget {
			continue
		}
		place := placeOfHub(p)
		place.trusted = trust[p.ChatID] == chatTrusted
		answer.Places = append(answer.Places, place)
	}
	return answer, nil
}

// running — встреча идёт: на связи есть люди.
func running(room presence.Room) bool {
	return room.State == presence.StateLive && room.People > 0
}

// facesOf — встреча room глазами смотрящего: сколько людей на связи без «Невидимок» (count; смотрящий в счёт входит),
// лица — до hubFaces видимых людей учёта, кроме смотрящего (own — хэш его личности): сначала его друзья (mine), затем
// по имени, — и хэши всех видимых сидящих из учёта (visible, со смотрящим): по ним друзья узнают «где сейчас».
//
// «Невидимка» вычитается из числа столько раз, сколько раз ядро назвало её сидящей: число не выдаёт её ни при каком
// снимке.
func facesOf(room presence.Room, people map[string]store.Seated, own string, mine map[int64]bool) (count int,
	faces []hubFaceAnswer, visible []string) {
	count = room.People
	var shown []store.Seated
	seen := map[string]bool{}
	for _, hash := range room.Seated {
		person, known := people[hash]
		switch {
		case !known:
		case person.Invisible:
			count--
		case !seen[hash]:
			seen[hash] = true
			visible = append(visible, hash)
			if hash != own {
				shown = append(shown, person)
			}
		}
	}
	slices.SortStableFunc(shown, func(x, y store.Seated) int {
		if mine[x.UserID] != mine[y.UserID] {
			if mine[x.UserID] {
				return -1
			}
			return 1
		}
		return cmp.Or(byName(participantName(x.FirstName, x.LastName), participantName(y.FirstName, y.LastName)),
			cmp.Compare(x.UserID, y.UserID))
	})
	faces = []hubFaceAnswer{}
	for _, person := range shown[:min(len(shown), hubFaces)] {
		faces = append(faces, hubFaceAnswer{Name: participantName(person.FirstName, person.LastName),
			Avatar: optional(MediaPath(person.Picture))})
	}
	return count, faces, visible
}

// byName — порядок имён в списках хаба: без учёта регистра, по знакам (не по правилам языка: имена — на любом).
func byName(x, y string) int {
	return cmp.Or(strings.Compare(strings.ToLower(x), strings.ToLower(y)), strings.Compare(x, y))
}

// placeOfHub — место для списка хаба. Картинки — действующие из учёта (пустой ключ — null); цвет — у темы с цветом
// значка.
func placeOfHub(p store.HubPlace) hubPlaceAnswer {
	place := hubPlaceAnswer{placeAnswer: placeAnswer{ID: p.ID, ChatTitle: p.ChatTitle, TopicName: optional(p.TopicName),
		Topic: p.ThreadID != 0, Picture: optional(MediaPath(p.ChatPicture)), Emoji: optional(MediaPath(p.TopicEmoji))},
		Meeting: p.RoomID != "", room: p.RoomID}
	if p.ThreadID != 0 && p.TopicColor != 0 {
		place.Color = optional(fmt.Sprintf("#%06X", p.TopicColor&0xFFFFFF))
	}
	if !p.OpenedAt.IsZero() {
		place.OpenedAt = optional(p.OpenedAt.UTC().Format(time.RFC3339))
	}
	return place
}

// friendID — номер друга friend в ответе хаба смотрящему viewer: первые friendIDSize знаков base64url от HMAC-SHA256
// строки `<номер смотрящего>:<номер друга>` ключом keys.Hub. У смотрящего он постоянен (веб держит по нему строку
// списка), у другого смотрящего — иной: по номерам двое не сверят общих друзей, а номер человека в Telegram из него
// не восстановить.
func (a *API) friendID(viewer, friend int64) string {
	h := hmac.New(sha256.New, a.hubKey)
	h.Write([]byte(strconv.FormatInt(viewer, 10) + ":" + strconv.FormatInt(friend, 10)))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))[:friendIDSize]
}

// seatedIn — кто сидит во встречах мест places: снимки ядра (Presence.Rooms) о встречах действующих привязок, не
// больше hubRooms, в порядке списка. Снимков нет (Presence nil, Ruling 16) или ядро не ответило — пусто: хаб отвечает
// так, будто никто не сидит. В журнал — первый отказ ядра подряд (Mini App опрашивает хаб раз в 15 с с каждого
// открытого экрана), без номеров встреч (presence их из ошибки убирает).
func (a *API) seatedIn(ctx context.Context, b *Backend, action string,
	places []store.HubPlace) map[string]presence.Room {
	if b.Presence == nil {
		return nil
	}
	var ids []string
	for _, p := range places {
		if p.RoomID == "" {
			continue
		}
		if ids = append(ids, p.RoomID); len(ids) == hubRooms {
			break
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rooms, err := b.Presence.Rooms(ctx, ids)
	switch {
	case err == nil:
		a.coreSilent.Store(false)
	case ctx.Err() != nil:
		// Ушёл сам спросивший (Mini App свернули) — о ядре это ничего не говорит.
		return nil
	case a.coreSilent.CompareAndSwap(false, true):
		a.log.Warn(journal(action)+": ядро не ответило о сидящих — хаб без «Сейчас идут»", "action", action,
			"error", err.Error())
	}
	return rooms
}

// chatTrust — что хаб знает о членстве смотрящего в беседе списка.
type chatTrust int

const (
	// chatUnconfirmed — подтверждение давнее, а Telegram сейчас не подтвердил (не спросили: бюджет; не ответил о
	// человеке): места беседы в списке остаются, сидящих в её встречах хаб не показывает.
	chatUnconfirmed chatTrust = iota
	// chatTrusted — членство подтверждено не раньше hubTrust назад или только что.
	chatTrusted
	// chatGone — Telegram ответил, что человек не участник: беседы в ответе нет вовсе.
	chatGone
)

// membersOf — доверие хаба к членству человека userID в каждой беседе списка places (Review Focus 1, Ruling 17).
//
// Подтверждение моложе hubTrust (HubPlace.MemberAt — одно на беседу) — chatTrusted без спроса. Прочие беседы
// спрашиваются у Telegram (memberOf, из кэша членства — тоже), но не больше hubAsksPerRequest за опрос: сначала те, где
// сейчас идёт встреча (rooms), затем прочие, в порядке списка — от недавно открытых. Спрос не начинается, если о
// паре недавно спрашивали без ответа о человеке (hubRetries) или беседу в эту минуту уже спрашивали hubAsksPerChat раз
// (hubAsks); такой пропуск спросов опроса не тратит. Спросы идут разом: опрос ждёт не дольше одного getChatMember.
//
// Ответ Telegram: участник или админ — время подтверждения в учёте обновляется (ConfirmMember), chatTrusted; не
// участник при боте-администраторе — chatGone (посещения стёр memberOf — правило у него одно на двери и хаб);
// спросить нельзя (бюджет, пауза Telegram) — chatUnconfirmed, следующий опрос спросит снова; бот не админ, беседы у
// Telegram нет, Telegram не ответил — chatUnconfirmed и повтор не раньше hubRetry.
func (a *API) membersOf(ctx context.Context, b *Backend, action string, userID int64, places []store.HubPlace,
	rooms map[string]presence.Room) map[int64]chatTrust {
	type stale struct {
		chatID  int64
		place   string
		running bool
	}
	now := a.now()
	trust := map[int64]chatTrust{}
	var waiting []*stale
	byChat := map[int64]*stale{}
	for _, p := range places {
		if now.Sub(p.MemberAt) < hubTrust {
			trust[p.ChatID] = chatTrusted
			continue
		}
		c, ok := byChat[p.ChatID]
		if !ok {
			c = &stale{chatID: p.ChatID, place: p.ID}
			byChat[p.ChatID] = c
			waiting = append(waiting, c)
			trust[p.ChatID] = chatUnconfirmed
		}
		c.running = c.running || running(rooms[p.RoomID])
	}
	slices.SortStableFunc(waiting, func(x, y *stale) int {
		switch {
		case x.running == y.running:
			return 0
		case x.running:
			return -1
		}
		return 1
	})

	var mu sync.Mutex
	var asks sync.WaitGroup
	asked := 0
	for _, c := range waiting {
		if asked == hubAsksPerRequest {
			break
		}
		retry := personKey(userID) + ":" + chatKey(c.chatID)
		if ok, _, _ := a.hubRetries.peek(retry, now); !ok {
			continue
		}
		if ok, _, _ := a.hubAsks.take(chatKey(c.chatID), now); !ok {
			continue
		}
		asked++
		asks.Go(func() {
			verdict := a.confirm(ctx, b, action, userID, c.chatID, c.place)
			if verdict == chatUnanswered {
				a.hubRetries.take(retry, now)
				verdict = chatUnconfirmed
			}
			mu.Lock()
			trust[c.chatID] = verdict
			mu.Unlock()
		})
	}
	asks.Wait()
	return trust
}

// chatUnanswered — исход спроса confirm: Telegram не ответил о человеке (бот не админ, беседы нет, сбой). Для ответа
// хаба — то же, что chatUnconfirmed; отдельно — чтобы membersOf отложил повтор.
const chatUnanswered chatTrust = -1

// confirm — спрос членства человека в беседе chatID для хаба (place — её место в списке, для журнала): chatTrusted,
// chatGone, chatUnconfirmed (спросить сейчас нельзя) или chatUnanswered. Беседа, что ушла из учёта или стала
// неживой между чтением списка и спросом, — chatUnconfirmed без спроса: следующий опрос её в списке не найдёт.
func (a *API) confirm(ctx context.Context, b *Backend, action string, userID, chatID int64, place string) chatTrust {
	chat, known, err := b.Store.ChatByID(ctx, chatID)
	if err != nil {
		a.log.Warn(journal(action)+": хаб — беседа не прочитана", "action", action, "place", place,
			"error", storeFailure(err))
		return chatUnconfirmed
	}
	if !known || chat.Status != store.ChatActive {
		return chatUnconfirmed
	}
	m := a.memberOf(ctx, b, action, place, chat, userID, false)
	switch m.Standing {
	case standingMember:
		if err := b.Store.ConfirmMember(ctx, userID, chatID); err != nil {
			// Telegram подтвердил членство — встречи показываются; время подтверждения запишет следующий опрос.
			a.log.Warn(journal(action)+": хаб — подтверждение членства не записано", "action", action, "place", place,
				"error", storeFailure(err))
		}
		return chatTrusted
	case standingNotMember:
		// Уровень Debug, как и ниже: хаб опрашивают раз в 15 с, а проверка выкатки ждёт, что строк хаба уровня Info нет.
		a.log.Debug(journal(action)+": хаб — не участник, беседа убрана из хаба", "action", action, "place", place)
		return chatGone
	case standingBusy:
		return chatUnconfirmed
	case standingBotNotAdmin:
		a.log.Debug(journal(action)+": хаб — членство не подтверждено", "action", action, "place", place,
			"reason", "бот не админ беседы")
	case standingChatGone:
		a.log.Debug(journal(action)+": хаб — членство не подтверждено", "action", action, "place", place,
			"reason", "Telegram: бота в беседе нет")
	default:
		if ctx.Err() != nil {
			// Ушёл сам спросивший — о Telegram это ничего не говорит, повтор не откладывается.
			return chatUnconfirmed
		}
		a.log.Warn(journal(action)+": Telegram не ответил о членстве", "action", action, "place", place,
			"error", m.Err.Error())
	}
	return chatUnanswered
}
