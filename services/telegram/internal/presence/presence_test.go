package presence

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
)

// Встречи тестов: номера — как у ядра (UUID строчными).
const (
	roomA = "0f8fad5b-d9cb-469f-a165-70867728950e"
	roomB = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
	roomC = "16fd2706-8baf-433b-82eb-8c7fada847da"
	roomD = "9b2f3c1e-0000-4000-8000-0000000000d4"
)

// start — часы тестов в начале.
var start = time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

// fakeCore — подменное ядро двери `POST /internal/telegram/presence`: отвечает о каждой названной встрече тем, что о
// ней знает (не знает — gone), JSON-ом, как ядро; номер в ответе — строчными, как UUID.toString(). asks — о каких
// встречах спрашивали (по запросу), deadlines — сколько оставалось до срока запроса; fail — отказ вместо ответа; hold
// — запрос ждёт, пока канал не закроют; answer — свой ответ вместо того, что ядро знает.
type fakeCore struct {
	mu        sync.Mutex
	rooms     map[string]Room
	asks      [][]string
	deadlines []time.Duration
	fail      error
	hold      chan struct{}
	answer    func(ids []string) string
}

func (f *fakeCore) Do(ctx context.Context, method, path string, body, out any) error {
	if method != http.MethodPost || path != "/internal/telegram/presence" {
		return fmt.Errorf("не та дверь: %s %s", method, path)
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	var ask struct {
		Rooms []string `json:"rooms"`
	}
	if err := json.Unmarshal(raw, &ask); err != nil {
		return err
	}
	f.mu.Lock()
	f.asks = append(f.asks, ask.Rooms)
	if deadline, ok := ctx.Deadline(); ok {
		f.deadlines = append(f.deadlines, time.Until(deadline))
	} else {
		f.deadlines = append(f.deadlines, 0)
	}
	fail, hold, answer := f.fail, f.hold, f.answer
	f.mu.Unlock()
	if hold != nil {
		select {
		case <-hold:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if fail != nil {
		return fail
	}
	text := f.render(ask.Rooms)
	if answer != nil {
		text = answer(ask.Rooms)
	}
	return json.Unmarshal([]byte(text), out)
}

// render — ответ ядра о встречах ids: `[{roomId, state, people, seated, joining}]`.
func (f *fakeCore) render(ids []string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	type wire struct {
		RoomID  string   `json:"roomId"`
		State   string   `json:"state"`
		People  int      `json:"people"`
		Seated  []string `json:"seated"`
		Joining []string `json:"joining"`
	}
	answer := make([]wire, 0, len(ids))
	for _, id := range ids {
		room, known := f.rooms[strings.ToLower(id)]
		if !known {
			room = Room{State: StateGone}
		}
		answer = append(answer, wire{RoomID: strings.ToLower(id), State: room.State, People: room.People,
			Seated: append([]string{}, room.Seated...), Joining: append([]string{}, room.Joining...)})
	}
	raw, _ := json.Marshal(answer)
	return string(raw)
}

func (f *fakeCore) set(id string, room Room) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rooms[id] = room
}

func (f *fakeCore) failWith(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fail = err
}

// take — запросы с прошлого take.
func (f *fakeCore) take() [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	asks := f.asks
	f.asks = nil
	return asks
}

// clock — часы тестов: start и сколько прошло.
type clock struct{ elapsed atomic.Int64 }

func (c *clock) now() time.Time        { return start.Add(time.Duration(c.elapsed.Load())) }
func (c *clock) later(d time.Duration) { c.elapsed.Add(int64(d)) }

// newCache — снимки над подменным ядром, что не знает ни одной встречи, по часам теста.
func newCache() (*Cache, *fakeCore, *clock) {
	f := &fakeCore{rooms: map[string]Room{}}
	c := &clock{}
	return New(f, c.now), f, c
}

func TestRoomsCachesLiveForFiveSeconds(t *testing.T) {
	// Идёт (live) и открыта, но пуста (open), — ответ живёт в памяти 5 с: два вызова за 4 с — один запрос к ядру,
	// через 6 с — второй.
	cache, kernel, clock := newCache()
	kernel.set(roomA, Room{State: StateLive, People: 2, Seated: []string{"h1"}, Joining: []string{"h2"}})
	kernel.set(roomB, Room{State: StateOpen})
	want := map[string]Room{
		roomA: {State: StateLive, People: 2, Seated: []string{"h1"}, Joining: []string{"h2"}},
		roomB: {State: StateOpen, Seated: []string{}, Joining: []string{}},
	}
	got, err := cache.Rooms(t.Context(), []string{roomA, roomB})
	if err != nil || !same(got, want) {
		t.Fatalf("первый вызов: %+v, %v", got, err)
	}
	clock.later(4 * time.Second)
	kernel.set(roomA, Room{State: StateOpen})
	got, err = cache.Rooms(t.Context(), []string{roomA, roomB})
	if err != nil || !same(got, want) {
		t.Fatalf("через 4 с — из памяти: %+v, %v", got, err)
	}
	if asks := kernel.take(); len(asks) != 1 || !slices.Equal(asks[0], []string{roomA, roomB}) {
		t.Fatalf("запросы за 4 с: %v, ждали один о двух встречах", asks)
	}
	clock.later(2 * time.Second)
	got, err = cache.Rooms(t.Context(), []string{roomA, roomB})
	if err != nil || got[roomA].State != StateOpen {
		t.Fatalf("через 6 с: %+v, %v — ждали свежий ответ ядра", got, err)
	}
	if asks := kernel.take(); len(asks) != 1 || !slices.Equal(asks[0], []string{roomA, roomB}) {
		t.Fatalf("запросы через 6 с: %v, ждали второй", asks)
	}
}

func TestRoomsCachesClosedForMinute(t *testing.T) {
	// Завершённая (closed) и та, которой нет (gone), — минуту: за 59 с ядро не спрошено, через 61 с — спрошено.
	cache, kernel, clock := newCache()
	kernel.set(roomC, Room{State: StateClosed})
	got, err := cache.Rooms(t.Context(), []string{roomC, roomD})
	if err != nil || got[roomC].State != StateClosed || got[roomD].State != StateGone {
		t.Fatalf("первый вызов: %+v, %v", got, err)
	}
	kernel.take()
	clock.later(59 * time.Second)
	if _, err := cache.Rooms(t.Context(), []string{roomC, roomD}); err != nil {
		t.Fatal(err)
	}
	if asks := kernel.take(); len(asks) != 0 {
		t.Fatalf("через 59 с спрошено ядро: %v", asks)
	}
	clock.later(2 * time.Second)
	if _, err := cache.Rooms(t.Context(), []string{roomC, roomD}); err != nil {
		t.Fatal(err)
	}
	if asks := kernel.take(); len(asks) != 1 || len(asks[0]) != 2 {
		t.Fatalf("через 61 с: %v, ждали запрос о двух встречах", asks)
	}
}

func TestRoomsAsksOnlyMissing(t *testing.T) {
	// Из трёх встреч одна в памяти — в запросе две; повтор номера в вызове — один раз.
	cache, kernel, _ := newCache()
	if _, err := cache.Rooms(t.Context(), []string{roomA}); err != nil {
		t.Fatal(err)
	}
	kernel.take()
	got, err := cache.Rooms(t.Context(), []string{roomA, roomB, roomC, roomB})
	if err != nil || len(got) != 3 {
		t.Fatalf("три встречи: %+v, %v", got, err)
	}
	if asks := kernel.take(); len(asks) != 1 || !slices.Equal(asks[0], []string{roomB, roomC}) {
		t.Fatalf("запросы: %v, ждали один о %s и %s", asks, roomB, roomC)
	}
	// Пустой вызов — без запроса.
	if got, err := cache.Rooms(t.Context(), nil); err != nil || len(got) != 0 {
		t.Fatalf("пустой вызов: %+v, %v", got, err)
	}
	if asks := kernel.take(); len(asks) != 0 {
		t.Fatalf("пустой вызов спросил ядро: %v", asks)
	}
}

// roomIDs — n номеров встреч, разных и в виде UUID.
func roomIDs(n int) []string {
	ids := make([]string, n)
	for i := range ids {
		ids[i] = fmt.Sprintf("00000000-0000-4000-8000-%012d", i)
	}
	return ids
}

func TestRoomsChunksByHundred(t *testing.T) {
	// Ядро принимает не больше ста встреч за раз: 150 — два запроса, 100 и 50, и все 150 в ответе.
	cache, kernel, _ := newCache()
	ids := roomIDs(150)
	got, err := cache.Rooms(t.Context(), ids)
	if err != nil || len(got) != 150 {
		t.Fatalf("150 встреч: %d, %v", len(got), err)
	}
	asks := kernel.take()
	if len(asks) != 2 || !slices.Equal(asks[0], ids[:100]) || !slices.Equal(asks[1], ids[100:]) {
		t.Fatalf("запросов %d (%d и …), ждали два: 100 и 50", len(asks), len(asks[0]))
	}
}

func TestAskHasTwoSeconds(t *testing.T) {
	// Срок запроса к ядру — 2 с, у каждого запроса пачки свой.
	cache, kernel, _ := newCache()
	if _, err := cache.Rooms(t.Context(), roomIDs(150)); err != nil {
		t.Fatal(err)
	}
	if _, err := cache.Fresh(t.Context(), roomA); err != nil {
		t.Fatal(err)
	}
	kernel.mu.Lock()
	defer kernel.mu.Unlock()
	if len(kernel.deadlines) != 3 {
		t.Fatalf("запросов %d, ждали 3", len(kernel.deadlines))
	}
	for _, left := range kernel.deadlines {
		if left <= time.Second || left > 2*time.Second {
			t.Fatalf("до срока запроса %v, ждали не больше 2 с", left)
		}
	}
}

func TestFreshBypassesAndStores(t *testing.T) {
	// Fresh — мимо памяти, и ответ запоминает: Rooms после него ядро не спрашивает и отвечает новым.
	cache, kernel, clock := newCache()
	kernel.set(roomA, Room{State: StateOpen})
	if _, err := cache.Rooms(t.Context(), []string{roomA}); err != nil {
		t.Fatal(err)
	}
	kernel.set(roomA, Room{State: StateLive, People: 1, Seated: []string{"h1"}})
	clock.later(time.Second)
	room, err := cache.Fresh(t.Context(), roomA)
	if err != nil || room.State != StateLive || !slices.Equal(room.Seated, []string{"h1"}) {
		t.Fatalf("Fresh: %+v, %v", room, err)
	}
	if asks := kernel.take(); len(asks) != 2 || !slices.Equal(asks[1], []string{roomA}) {
		t.Fatalf("запросы: %v, ждали Rooms и Fresh", asks)
	}
	// Ответ — копия: правка его списков не трогает память.
	room.Seated[0] = "чужой"
	clock.later(4 * time.Second)
	got, err := cache.Rooms(t.Context(), []string{roomA})
	if err != nil || got[roomA].State != StateLive || !slices.Equal(got[roomA].Seated, []string{"h1"}) {
		t.Fatalf("Rooms после Fresh: %+v, %v", got, err)
	}
	if asks := kernel.take(); len(asks) != 0 {
		t.Fatalf("Rooms после Fresh спросил ядро: %v", asks)
	}
}

func TestFreshUnnamedRoomIsError(t *testing.T) {
	// Ядро не назвало встречу (ответ пуст или о другой) — у Fresh ошибка, у Rooms её просто нет в ответе; в память
	// чужое не попадает.
	cache, kernel, _ := newCache()
	kernel.answer = func([]string) string {
		return `[{"roomId":"` + roomB + `","state":"live","people":1,"seated":["h1"],"joining":[]}]`
	}
	if _, err := cache.Fresh(t.Context(), roomA); err == nil {
		t.Fatal("Fresh о неназванной встрече — без ошибки")
	}
	got, err := cache.Rooms(t.Context(), []string{roomA})
	if err != nil || len(got) != 0 {
		t.Fatalf("Rooms о неназванной встрече: %+v, %v", got, err)
	}
	if len(cache.rooms) != 0 {
		t.Fatalf("в памяти чужая встреча: %+v", cache.rooms)
	}
}

func TestRoomsMatchesCaseOfAsked(t *testing.T) {
	// Ядро называет встречу строчными (UUID.toString()); спросили прописными — ответ под тем номером, что спросили.
	cache, kernel, _ := newCache()
	kernel.set(roomA, Room{State: StateLive, People: 1})
	upper := strings.ToUpper(roomA)
	got, err := cache.Rooms(t.Context(), []string{upper})
	if err != nil || got[upper].State != StateLive {
		t.Fatalf("прописными: %+v, %v", got, err)
	}
}

func TestRoomsCoreDownIsError(t *testing.T) {
	// Ядро не ответило, отказало (500) или ещё без этой двери (404 без кода — образ до шага 5) — ошибка, а не «никого
	// нет»; память не тронута: прежний ответ на месте, новых нет. Текст ошибки — без фразы ядра и номеров встреч.
	for name, refusal := range map[string]error{
		"сеть":           errors.New("ядро недоступно: connection refused"),
		"500":            &core.Error{Status: http.StatusInternalServerError, Detail: "сбой о " + roomB},
		"404 без кода":   &core.Error{Status: http.StatusNotFound, Detail: "Not Found"},
		"отказ с фразой": &core.Error{Status: http.StatusBadRequest, Code: "INVALID_REQUEST", Detail: roomB},
	} {
		t.Run(name, func(t *testing.T) {
			cache, kernel, clock := newCache()
			kernel.set(roomA, Room{State: StateLive, People: 1, Seated: []string{"h1"}})
			if _, err := cache.Rooms(t.Context(), []string{roomA}); err != nil {
				t.Fatal(err)
			}
			before := cache.rooms[roomA]
			kernel.failWith(refusal)
			clock.later(6 * time.Second)
			got, err := cache.Rooms(t.Context(), []string{roomA, roomB})
			if err == nil || got != nil {
				t.Fatalf("ядро не ответило: %+v, %v — ждали ошибку", got, err)
			}
			if strings.Contains(err.Error(), roomB) || strings.Contains(err.Error(), "сбой") {
				t.Fatalf("в ошибке фраза ядра или номер встречи: %v", err)
			}
			if _, err := cache.Fresh(t.Context(), roomA); err == nil {
				t.Fatal("Fresh без ядра — без ошибки")
			}
			after, kept := cache.rooms[roomA]
			if !kept || !after.at.Equal(before.at) || after.room.State != StateLive || len(cache.rooms) != 1 {
				t.Fatalf("память тронута: %+v", cache.rooms)
			}
			// Ядро вернулось — ответ свежий.
			kernel.failWith(nil)
			if got, err := cache.Rooms(t.Context(), []string{roomA, roomB}); err != nil || len(got) != 2 {
				t.Fatalf("ядро вернулось: %+v, %v", got, err)
			}
		})
	}
}

func TestCoreRefusalKeepsStatusAndCode(t *testing.T) {
	// Отказ ядра остаётся отказом: его статус и код видны вызывающему (журналу), фразы нет.
	cache, kernel, _ := newCache()
	kernel.failWith(&core.Error{Status: http.StatusNotFound, Code: "NOT_FOUND", Detail: "Нет такого пути"})
	_, err := cache.Fresh(t.Context(), roomA)
	var refusal *core.Error
	if !errors.As(err, &refusal) || refusal.Status != http.StatusNotFound || refusal.Code != "NOT_FOUND" ||
		refusal.Detail != "" {
		t.Fatalf("ошибка %v, ждали *core.Error 404 NOT_FOUND без фразы", err)
	}
}

func TestForget(t *testing.T) {
	// Forget убирает встречу из памяти: следующий Rooms спрашивает ядро.
	cache, kernel, _ := newCache()
	if _, err := cache.Rooms(t.Context(), []string{roomA, roomB}); err != nil {
		t.Fatal(err)
	}
	kernel.take()
	cache.Forget(roomA)
	if _, err := cache.Rooms(t.Context(), []string{roomA, roomB}); err != nil {
		t.Fatal(err)
	}
	if asks := kernel.take(); len(asks) != 1 || !slices.Equal(asks[0], []string{roomA}) {
		t.Fatalf("после Forget: %v, ждали запрос о %s", asks, roomA)
	}
}

func TestMemoryIsBounded(t *testing.T) {
	// Память — не больше 4096 встреч: полна — уходят самые старые ответы, свежие остаются.
	cache, kernel, clock := newCache()
	ids := roomIDs(capacity + 200)
	for chunk := range slices.Chunk(ids[:capacity], batch) {
		if _, err := cache.Rooms(t.Context(), chunk); err != nil {
			t.Fatal(err)
		}
		clock.later(time.Millisecond)
	}
	if len(cache.rooms) != capacity {
		t.Fatalf("в памяти %d, ждали %d", len(cache.rooms), capacity)
	}
	if _, err := cache.Rooms(t.Context(), ids[capacity:]); err != nil {
		t.Fatal(err)
	}
	if len(cache.rooms) > capacity {
		t.Fatalf("в памяти %d, ждали не больше %d", len(cache.rooms), capacity)
	}
	for _, id := range ids[capacity:] {
		if _, kept := cache.rooms[id]; !kept {
			t.Fatalf("свежего ответа %s нет в памяти", id)
		}
	}
	if _, kept := cache.rooms[ids[0]]; kept {
		t.Fatal("самый старый ответ остался в памяти")
	}
	kernel.take()
	// Свежие из прошлого — из памяти: последняя пачка до переполнения не ушла.
	if _, err := cache.Rooms(t.Context(), ids[capacity-batch:capacity]); err != nil {
		t.Fatal(err)
	}
	if asks := kernel.take(); len(asks) != 0 {
		t.Fatalf("свежие ответы вытеснены: запрос о %d", len(asks[0]))
	}
}

func TestLateAnswerKeepsFresher(t *testing.T) {
	// Ответ, о котором спросили раньше, а пришёл он позже свежего (Fresh), память не перезаписывает.
	cache, kernel, clock := newCache()
	kernel.set(roomA, Room{State: StateOpen})
	kernel.mu.Lock()
	kernel.hold = make(chan struct{})
	release := kernel.hold
	kernel.mu.Unlock()
	done := make(chan error, 1)
	go func() {
		_, err := cache.Rooms(context.Background(), []string{roomA})
		done <- err
	}()
	// Дождаться, что медленный запрос ушёл.
	for deadline := time.Now().Add(10 * time.Second); ; {
		kernel.mu.Lock()
		n := len(kernel.asks)
		kernel.mu.Unlock()
		if n == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("медленный запрос не ушёл")
		}
		time.Sleep(time.Millisecond)
	}
	kernel.mu.Lock()
	kernel.hold = nil
	kernel.mu.Unlock()
	clock.later(time.Second)
	kernel.set(roomA, Room{State: StateLive, People: 1, Seated: []string{"h1"}})
	if room, err := cache.Fresh(t.Context(), roomA); err != nil || room.State != StateLive {
		t.Fatalf("Fresh: %+v, %v", room, err)
	}
	// Медленный отвечает уже новым состоянием ядра, но спросили его раньше: память держит ответ Fresh.
	kernel.set(roomA, Room{State: StateOpen})
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := cache.rooms[roomA]; got.room.State != StateLive || !got.at.Equal(start.Add(time.Second)) {
		t.Fatalf("память: %+v, ждали ответ Fresh", got)
	}
}

func TestConcurrentCalls(t *testing.T) {
	// Безопасен для одновременных вызовов (проверка — `go test -race`).
	cache, kernel, clock := newCache()
	kernel.set(roomA, Room{State: StateLive, People: 1, Seated: []string{"h1"}})
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Go(func() {
			for j := range 50 {
				switch (i + j) % 4 {
				case 0:
					_, _ = cache.Rooms(context.Background(), []string{roomA, roomB, roomC})
				case 1:
					_, _ = cache.Fresh(context.Background(), roomA)
				case 2:
					cache.Forget(roomB)
				default:
					clock.later(time.Second)
				}
			}
		})
	}
	wg.Wait()
	if got, err := cache.Rooms(t.Context(), []string{roomA}); err != nil || got[roomA].State != StateLive {
		t.Fatalf("после гонки: %+v, %v", got, err)
	}
}

// same — ответы равны: состояние, число и списки (nil и пустой — одно).
func same(got, want map[string]Room) bool {
	if len(got) != len(want) {
		return false
	}
	for id, w := range want {
		g, ok := got[id]
		if !ok || g.State != w.State || g.People != w.People || !slices.Equal(g.Seated, w.Seated) ||
			!slices.Equal(g.Joining, w.Joining) {
			return false
		}
	}
	return true
}
