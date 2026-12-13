// Package presence — кто сидит во встречах мест: снимок ядра (`POST /internal/telegram/presence`, шаг 5) с короткой
// памятью. Ядро событий «вошёл / вышел» службе не шлёт — служба спрашивает, когда это нужно: хаб Mini App («Сейчас
// идут», лица) и вход через службу (с кем человек пересёкся — в друзья).
//
// Ответ о встрече живёт в памяти 5 с, пока она идёт или открыта, и минуту, когда она завершена или её нет:
// завершённую открывает заново вход через службу, а он спрашивает мимо памяти (Fresh) и ответ запоминает. Хэши
// личностей из ответа — данные людей: в журнал и наружу они не идут, как и номера встреч.
package presence

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
)

// Состояния встречи — как у ядра (`Contracts.PlacePresence`).
const (
	StateLive   = "live"   // на связи есть люди
	StateOpen   = "open"   // открыта, но пуста
	StateClosed = "closed" // завершена
	StateGone   = "gone"   // встречи больше нет
)

const (
	// path — дверь ядра: о каждой названной встрече — состояние, число людей на связи и хэши личностей сидящих.
	path = "/internal/telegram/presence"
	// batch — больше встреч за раз ядро не принимает (`PresenceAsk`, @Size 100).
	batch = 100
	// askTimeout — срок одного запроса к ядру: ядро на этой же машине, а хаб и вход не ждут дольше.
	askTimeout = 2 * time.Second
	// liveFor — столько живёт ответ о встрече, что идёт или открыта: люди входят и выходят.
	liveFor = 5 * time.Second
	// settledFor — столько живёт ответ о завершённой и о той, которой нет: они меняются редко, а завершённую
	// открывает вход через службу (Fresh).
	settledFor = time.Minute
	// capacity — больше встреч память не держит; полна — уходят самые старые ответы, с запасом slack, чтобы не
	// сортировать память на каждой новой встрече.
	capacity = 4096
	slack    = capacity / 16
)

// Doer — запрос к ядру ключом службы (core.Client.Do): method path с телом body, ответ — в out; отказ ядра —
// *core.Error.
type Doer interface {
	Do(ctx context.Context, method, path string, body, out any) error
}

// Room — встреча по ответу ядра: состояние (State*), сколько людей на связи (все, и без личности), хэши личностей
// тех, кто на связи (Seated), и тех, кто вошёл и ещё подключается (Joining). У closed и gone списки пусты.
type Room struct {
	State   string   `json:"state"`
	People  int      `json:"people"`
	Seated  []string `json:"seated"`
	Joining []string `json:"joining"`
}

// clone — копия со своими списками: память не делит их с вызывающим.
func (r Room) clone() Room {
	r.Seated, r.Joining = slices.Clone(r.Seated), slices.Clone(r.Joining)
	return r
}

// answer — ответ о встрече в памяти: что сказало ядро и когда его об этом спросили.
type answer struct {
	room Room
	at   time.Time
}

// fresh — ответ ещё годен в момент now: 5 с у той, что идёт или открыта (и у незнакомого состояния), минуту — у
// завершённой и той, которой нет.
func (a answer) fresh(now time.Time) bool {
	ttl := liveFor
	if a.room.State == StateClosed || a.room.State == StateGone {
		ttl = settledFor
	}
	return now.Sub(a.at) < ttl
}

// Cache — снимки ядра о встречах с памятью. Безопасен для одновременных вызовов: замок держится только над памятью,
// запрос к ядру идёт без него.
type Cache struct {
	core  Doer
	now   func() time.Time
	mu    sync.Mutex
	rooms map[string]answer
}

// New — снимки ядра core (core.Client) по часам now (nil — time.Now).
func New(core Doer, now func() time.Time) *Cache {
	if now == nil {
		now = time.Now
	}
	return &Cache{core: core, now: now, rooms: map[string]answer{}}
}

// Rooms — встречи ids: из памяти те, о ком ответ свежий (fresh), остальные — у ядра одним запросом (больше batch —
// пачками), со сроком askTimeout у каждого. Встречи, которую ядро не назвало, в ответе нет. Ядро не ответило или
// отказало — ошибка (нет ядра — не «никого нет»), память не тронута, кроме пачек, на которые ядро ответило до
// отказа.
func (c *Cache) Rooms(ctx context.Context, ids []string) (map[string]Room, error) {
	found := make(map[string]Room, len(ids))
	var missing []string
	seen := make(map[string]bool, len(ids))
	now := c.now()
	c.mu.Lock()
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		if kept, ok := c.rooms[id]; ok && kept.fresh(now) {
			found[id] = kept.room.clone()
		} else {
			missing = append(missing, id)
		}
	}
	c.mu.Unlock()
	for chunk := range slices.Chunk(missing, batch) {
		answered, err := c.ask(ctx, chunk)
		if err != nil {
			return nil, err
		}
		maps.Copy(found, answered)
	}
	return found, nil
}

// Fresh — встреча id у ядра, мимо памяти; ответ запоминается. Ядро не назвало встречу — ошибка.
func (c *Cache) Fresh(ctx context.Context, id string) (Room, error) {
	answered, err := c.ask(ctx, []string{id})
	if err != nil {
		return Room{}, err
	}
	room, ok := answered[id]
	if !ok {
		return Room{}, errors.New("присутствие: ядро не назвало встречу")
	}
	return room, nil
}

// Forget — встречи id больше нет в памяти: следующий Rooms спросит о ней ядро.
func (c *Cache) Forget(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.rooms, id)
}

// ask — ядро о встречах ids (не больше batch, без повторов) со сроком askTimeout; ответ — под теми номерами, что
// спросили (ядро пишет UUID строчными), и в память. О ком ядро не спрашивали — пропускается.
func (c *Cache) ask(ctx context.Context, ids []string) (map[string]Room, error) {
	at := c.now()
	ctx, cancel := context.WithTimeout(ctx, askTimeout)
	defer cancel()
	request := struct {
		Rooms []string `json:"rooms"`
	}{ids}
	var reply []struct {
		RoomID string `json:"roomId"`
		Room
	}
	if err := c.core.Do(ctx, http.MethodPost, path, request, &reply); err != nil {
		return nil, describe(err)
	}
	asked := make(map[string]string, len(ids))
	for _, id := range ids {
		asked[strings.ToLower(id)] = id
	}
	answered := make(map[string]Room, len(reply))
	for _, item := range reply {
		if id, ok := asked[strings.ToLower(item.RoomID)]; ok {
			answered[id] = item.Room
		}
	}
	c.keep(answered, at)
	for id, room := range answered {
		answered[id] = room.clone()
	}
	return answered, nil
}

// keep кладёт в память ответы ядра, о которых спросили в момент at. Ответ, о котором спросили раньше, чем о
// лежащем в памяти (медленный запрос пришёл после Fresh), его не заменяет.
func (c *Cache) keep(answered map[string]Room, at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for id, room := range answered {
		kept, ok := c.rooms[id]
		if ok && kept.at.After(at) {
			continue
		}
		if !ok && len(c.rooms) >= capacity {
			c.evict(at)
		}
		c.rooms[id] = answer{room: room.clone(), at: at}
	}
}

// evict освобождает память (под замком): сначала ответы, что уже не годны ни для какой встречи (старше settledFor),
// а если их мало — самые старые, пока не останется capacity − slack.
func (c *Cache) evict(now time.Time) {
	maps.DeleteFunc(c.rooms, func(_ string, kept answer) bool { return now.Sub(kept.at) >= settledFor })
	if len(c.rooms) < capacity {
		return
	}
	type aged struct {
		id string
		at time.Time
	}
	all := make([]aged, 0, len(c.rooms))
	for id, kept := range c.rooms {
		all = append(all, aged{id, kept.at})
	}
	slices.SortFunc(all, func(a, b aged) int { return a.at.Compare(b.at) })
	for _, old := range all[:len(all)-(capacity-slack)] {
		delete(c.rooms, old.id)
	}
}

// describe — ошибка запроса к ядру без лишнего: отказ ядра — его статус и код без фразы (в ней бывают номера
// встреч), обрыв — причина без адреса запроса. Ошибка уходит в журнал вызывающего.
func describe(err error) error {
	var refusal *core.Error
	if errors.As(err, &refusal) {
		return fmt.Errorf("присутствие: %w", &core.Error{Status: refusal.Status, Code: refusal.Code,
			RetryAfter: refusal.RetryAfter})
	}
	var broken *url.Error
	if errors.As(err, &broken) {
		return fmt.Errorf("присутствие: ядро недоступно: %w", broken.Err)
	}
	return fmt.Errorf("присутствие: %w", err)
}
