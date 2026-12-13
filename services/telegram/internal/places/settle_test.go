package places

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Флаги встречи беседы в ядре, отвязка и сверка (шаг 4б, задача 4).

// thirdRoomID — встреча третьего места теста.
const thirdRoomID = "2f8fad5b-d9cb-469f-a165-70867728950e"

// fakeRooms — подменное ядро службы мест (Rooms): запросы — «flags встреча закрыта закреплена» и «title встреча
// название» по порядку; at — когда пришёл каждый запрос флагов. down — ядро недоступно (ошибка без отказа ядра); gone —
// встречи нет (core.ErrRoomGone); refuse — отказ ядра по существу на любой запрос о встрече; titleRefusal — отказ
// только переименованию. hold — зовётся с запросом до ответа, вне замка (тест держит ответ); nil — сразу.
type fakeRooms struct {
	mu           sync.Mutex
	calls        []string
	at           []time.Time
	down         bool
	gone         map[string]bool
	refuse       map[string]error
	titleRefusal error
	hold         func(call string)
}

func (f *fakeRooms) Rename(_ context.Context, roomID, title string) error {
	return f.answer("title "+roomID+" "+title, roomID, false)
}

func (f *fakeRooms) Flags(_ context.Context, roomID string, locked, pinned bool) error {
	return f.answer(fmt.Sprintf("flags %s %v %v", roomID, locked, pinned), roomID, true)
}

func (f *fakeRooms) answer(call, roomID string, flags bool) error {
	f.mu.Lock()
	f.calls = append(f.calls, call)
	if flags {
		f.at = append(f.at, time.Now())
	}
	hold := f.hold
	f.mu.Unlock()
	if hold != nil {
		hold(call)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case f.down:
		return errors.New("ядро недоступно: connection refused")
	case f.gone[roomID]:
		return core.ErrRoomGone
	case !flags && f.titleRefusal != nil:
		return f.titleRefusal
	}
	return f.refuse[roomID]
}

// take — запросы к ядру с прошлого take.
func (f *fakeRooms) take() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	calls := f.calls
	f.calls, f.at = nil, nil
	return calls
}

// set — правка подменного ядра под замком.
func (f *fakeRooms) set(change func(f *fakeRooms)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(f)
}

// rooms — служба мест ходит в подменное ядро.
func (tg *telegram) rooms() *fakeRooms {
	f := &fakeRooms{gone: map[string]bool{}, refuse: map[string]error{}}
	tg.service.Rooms(f)
	return f
}

// flags — ожидаемый запрос флагов встречи room: привязана (true) или нет.
func flags(room string, bound bool) string { return fmt.Sprintf("flags %s %v %v", room, bound, bound) }

// exec — команда SQL прямо в базе теста.
func (tg *telegram) exec(sql string, args ...any) {
	tg.t.Helper()
	conn, err := pgx.Connect(tg.t.Context(), tg.address)
	if err != nil {
		tg.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(tg.t.Context(), sql, args...); err != nil {
		tg.t.Fatal(err)
	}
}

// reasons — причины снятия привязок места placeID по порядку (пусто — действующая).
func (tg *telegram) reasons(placeID string) []string {
	tg.t.Helper()
	conn, err := pgx.Connect(tg.t.Context(), tg.address)
	if err != nil {
		tg.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	rows, err := conn.Query(tg.t.Context(),
		"SELECT coalesce(revoke_reason, '') FROM telegram.bindings WHERE place_id = $1 ORDER BY id", placeID)
	if err != nil {
		tg.t.Fatal(err)
	}
	reasons, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		tg.t.Fatal(err)
	}
	return reasons
}

// bindCode — встреча room привязана к месту кодом: в ядре она звалась prior, служба назвала её title.
func (tg *telegram) bindCode(placeID, room, title, prior string) store.Binding {
	tg.t.Helper()
	b, err := tg.st.Bind(tg.t.Context(), store.Binding{PlaceID: placeID, RoomID: room, Title: title,
		PriorTitle: prior, Method: store.BoundCode, BoundBy: 1001})
	if err != nil {
		tg.t.Fatalf("Bind: %v", err)
	}
	return b
}

// doorNaming — у места дверь doorID, закреплена и называет встречу title (пусто — без встречи).
func (tg *telegram) doorNaming(placeID, title string) {
	tg.t.Helper()
	if err := tg.st.SetDoor(tg.t.Context(), placeID, store.Door{MessageID: doorID, Pinned: true,
		Title: title}); err != nil {
		tg.t.Fatalf("SetDoor: %v", err)
	}
}

// unbind — привязка места к встрече room снята в учёте с причиной admin; её не было — тест падает.
func (tg *telegram) unbind(placeID, room string) store.Binding {
	tg.t.Helper()
	b, found, err := tg.st.Unbind(tg.t.Context(), placeID, room, store.RevokedAdmin)
	if err != nil || !found {
		tg.t.Fatalf("Unbind: %v, найдена %v", err, found)
	}
	return b
}

// doorWithout — правка двери места беседы placeID в текст без встречи (русский: добавивший неизвестен).
func doorWithout(placeID string) string {
	return editDoor(groupID, doorID, placeID, chatRU, "Открыть Cord", "")
}

func TestSettleFlagsCountsBindings(t *testing.T) {
	// Флаги встречи — по учёту в миг вызова: привязана — «закрыта местом» и «закреплена», нет — ни того, ни другого.
	// Ядро не знает встречи — её привязка снята (room_gone), дверь — снова без встречи, ответ — core.ErrRoomGone.
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bindAs(place.ID, chatTitle)
	tg.doorNaming(place.ID, chatTitle)
	ctx := t.Context()

	for _, c := range []struct {
		room string
		want string
	}{{roomID, flags(roomID, true)}, {otherRoomID, flags(otherRoomID, false)}} {
		bound, err := tg.service.SettleFlags(ctx, c.room)
		if err != nil || bound != (c.room == roomID) {
			t.Fatalf("SettleFlags: привязана %v, %v", bound, err)
		}
		if got := rooms.take(); !slices.Equal(got, []string{c.want}) {
			t.Fatalf("ядру %q, ждали %q", got, c.want)
		}
	}
	tg.unbind(place.ID, roomID)
	if bound, err := tg.service.SettleFlags(ctx, roomID); err != nil || bound {
		t.Fatalf("SettleFlags после отвязки: привязана %v, %v", bound, err)
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false)}) {
		t.Fatalf("после отвязки ядру %q", got)
	}
	tg.wantCalls("флаги без отвязки двери не трогают")

	// Встречи в ядре больше нет.
	tg.bindAs(place.ID, chatTitle)
	rooms.set(func(f *fakeRooms) { f.gone[roomID] = true })
	if bound, err := tg.service.SettleFlags(ctx, roomID); !errors.Is(err, core.ErrRoomGone) || bound {
		t.Fatalf("встречи нет: привязана %v, %v, ждали core.ErrRoomGone", bound, err)
	}
	if got := tg.reasons(place.ID); !slices.Equal(got, []string{store.RevokedAdmin, store.RevokedRoomGone}) {
		t.Fatalf("причины снятия %q", got)
	}
	tg.wantCalls("встречи нет — дверь без встречи", doorWithout(place.ID))
	tg.wantDoorTitle(place.ID, "")

	// Отказ ядра по существу — ошибка с отказом ядра, привязка на месте.
	tg.bindAs(place.ID, chatTitle)
	rooms.set(func(f *fakeRooms) {
		f.gone = map[string]bool{}
		f.refuse[roomID] = &core.Error{Status: 409, Code: "SOMETHING"}
	})
	var refusal *core.Error
	if bound, err := tg.service.SettleFlags(ctx, roomID); !errors.As(err, &refusal) || refusal.Code != "SOMETHING" ||
		!bound {
		t.Fatalf("отказ ядра: привязана %v, %v", bound, err)
	}
	if _, found, _ := tg.st.ActiveBinding(ctx, place.ID); !found {
		t.Fatal("отказ ядра снял привязку")
	}

	// Без ядра (Rooms не задан) — ничего.
	bare := New(nil, tg.st, tg.service.bot, nil)
	if bound, err := bare.SettleFlags(ctx, roomID); err != nil || bound {
		t.Fatalf("без ядра: привязана %v, %v", bound, err)
	}

	// Учёт не ответил (Ruling 12): ошибка — ErrLedger, ядро не спрошено.
	rooms.set(func(f *fakeRooms) { f.refuse = map[string]error{} })
	rooms.take()
	tg.exec("ALTER TABLE telegram.bindings RENAME TO bindings_away")
	_, err := tg.service.SettleFlags(ctx, roomID)
	tg.exec("ALTER TABLE telegram.bindings_away RENAME TO bindings")
	if !errors.Is(err, ErrLedger) {
		t.Fatalf("учёт не ответил: %v, ждали ErrLedger", err)
	}
	if got := rooms.take(); len(got) != 0 {
		t.Fatalf("учёт не ответил, а ядру %q", got)
	}
}

func TestSettleFlagsOnePerMeeting(t *testing.T) {
	// Ruling 32: флаги одной встречи ставятся по одному (замок встречи), и каждый вызов считает привязки в свой миг.
	// Сверка прочла «не привязана» и ждёт ответа ядра, а встречу тем временем привязали — флаги привязки уходят в ядро
	// только после ответа сверки, так что последнее слово — «привязана», а не запоздавшее «нет».
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	arrived := make(chan string, 4)
	release := make(chan struct{})
	var once sync.Once
	rooms.set(func(f *fakeRooms) {
		f.hold = func(call string) {
			arrived <- call
			first := false
			once.Do(func() { first = true })
			if first {
				<-release
			}
		}
	})
	ctx := t.Context()
	results := make(chan error, 2)
	go func() { _, err := tg.service.SettleFlags(ctx, roomID); results <- err }()
	select {
	case call := <-arrived:
		if call != flags(roomID, false) {
			t.Fatalf("сверка: %q", call)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("сверка не дошла до ядра")
	}
	tg.bindAs(place.ID, chatTitle)
	go func() { _, err := tg.service.SettleFlags(ctx, roomID); results <- err }()
	select {
	case call := <-arrived:
		close(release)
		t.Fatalf("флаги привязки ушли в ядро, пока шла сверка: %q", call)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	for range 2 {
		select {
		case err := <-results:
			if err != nil {
				t.Fatalf("SettleFlags: %v", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("SettleFlags не закончился")
		}
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false), flags(roomID, true)}) {
		t.Fatalf("ядру %q, ждали «нет», затем «привязана»", got)
	}
}

func TestSettleAllHealsFlags(t *testing.T) {
	// Review Focus 2: флаги ядра догоняют учёт после сбоя и перезапуска. Привязка, чьи флаги ядро не получило, —
	// «привязана»; встреча, отвязанная за последние 48 ч (отвязка не дошла до ядра), — «нет»; отвязанная раньше — не
	// трогается. Между запросами — не меньше 50 мс. Ядро недоступно — проход обрывается на первом запросе с ошибкой, и
	// учёт не тронут; отказ ядра по существу об одной встрече прохода не обрывает; встречи нет — её привязка снята.
	tg := newTelegram(t)
	tg.service.now = time.Now // окно 48 ч — по часам базы
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	general, topic, old := tg.place(groupID, 0), tg.place(groupID, 7), tg.place(groupID, 9)
	tg.bindAs(general.ID, chatTitle)
	tg.bindRoom(topic.ID, otherRoomID, "Тема")
	tg.unbind(topic.ID, otherRoomID)
	tg.bindRoom(old.ID, thirdRoomID, "Старая")
	tg.unbind(old.ID, thirdRoomID)
	tg.exec("UPDATE telegram.bindings SET revoked_at = now() - interval '49 hours' WHERE room_id = $1", thirdRoomID)
	ctx := t.Context()

	if err := tg.service.SettleAll(ctx); err != nil {
		t.Fatalf("SettleAll: %v", err)
	}
	rooms.mu.Lock()
	at := slices.Clone(rooms.at)
	rooms.mu.Unlock()
	got := rooms.take()
	if want := []string{flags(roomID, true), flags(otherRoomID, false)}; !slices.Equal(got, want) {
		t.Fatalf("сверка: ядру %q, ждали %q", got, want)
	}
	if gap := at[1].Sub(at[0]); gap < settleGap {
		t.Fatalf("между запросами %v, ждали не меньше %v", gap, settleGap)
	}

	// Ядро недоступно: один запрос — и проход оборван с ошибкой; привязки и причины прежние.
	rooms.set(func(f *fakeRooms) { f.down = true })
	if err := tg.service.SettleAll(ctx); err == nil {
		t.Fatal("ядро недоступно, а SettleAll без ошибки")
	}
	if got := rooms.take(); len(got) != 1 {
		t.Fatalf("при недоступном ядре запросов %q, ждали один", got)
	}
	for id, want := range map[string][]string{general.ID: {""}, topic.ID: {store.RevokedAdmin},
		old.ID: {store.RevokedAdmin}} {
		if got := tg.reasons(id); !slices.Equal(got, want) {
			t.Fatalf("учёт тронут обрывом: место %q — %q, ждали %q", id, got, want)
		}
	}

	// Отказ по существу об одной встрече — дальше; встречи нет — привязка снята, дальше.
	rooms.set(func(f *fakeRooms) {
		f.down = false
		f.refuse[roomID] = &core.Error{Status: 409, Code: "SOMETHING"}
	})
	if err := tg.service.SettleAll(ctx); err != nil {
		t.Fatalf("отказ по существу оборвал проход: %v", err)
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, true), flags(otherRoomID, false)}) {
		t.Fatalf("после отказа ядру %q", got)
	}
	rooms.set(func(f *fakeRooms) {
		f.refuse = map[string]error{}
		f.gone[roomID] = true
	})
	if err := tg.service.SettleAll(ctx); err != nil {
		t.Fatalf("встречи нет: %v", err)
	}
	if got := tg.reasons(general.ID); !slices.Equal(got, []string{store.RevokedRoomGone}) {
		t.Fatalf("причины места беседы %q", got)
	}
}

func TestSettleAllSweepsGoneBindings(t *testing.T) {
	// Ruling 6: при запуске сверка один раз снимает действующие привязки ушедших мест — бот ушёл, а привязки остались
	// (до шага 4б уход их не снимал, или служба упала между отметкой и снятием): `bot_removed` у беседы, откуда ушёл
	// бот, `place_gone` у темы выключенного форума; ядру — «нет», встрече, привязанной кодом, — прежнее название.
	// Привязки живых мест не трогаются.
	tg := newTelegram(t)
	tg.service.now = time.Now
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	alive := tg.place(groupID, 0)
	topic := tg.place(groupID, 7)
	tg.bindAs(alive.ID, chatTitle)
	tg.bindCode(topic.ID, otherRoomID, "ДОТА", "Планёрка")
	tg.chat(groupID-1, "administrator", true)
	left := tg.place(groupID-1, 0)
	tg.bindRoom(left.ID, thirdRoomID, chatTitle)
	if err := tg.st.MarkTopicPlacesGone(t.Context(), groupID); err != nil {
		t.Fatal(err)
	}
	if err := tg.st.MarkChatLeft(t.Context(), groupID-1); err != nil {
		t.Fatal(err)
	}

	if err := tg.service.SettleAll(t.Context()); err != nil {
		t.Fatalf("SettleAll: %v", err)
	}
	for id, want := range map[string][]string{alive.ID: {""}, topic.ID: {store.RevokedPlaceGone},
		left.ID: {store.RevokedBotRemoved}} {
		if got := tg.reasons(id); !slices.Equal(got, want) {
			t.Fatalf("место %q — причины %q, ждали %q", id, got, want)
		}
	}
	got := rooms.take()
	for _, want := range []string{flags(otherRoomID, false), "title " + otherRoomID + " Планёрка",
		flags(thirdRoomID, false), flags(roomID, true)} {
		if !slices.Contains(got, want) {
			t.Fatalf("ядру %q — нет %q", got, want)
		}
	}
	if n := strings.Count(strings.Join(got, "\n"), flags(otherRoomID, false)); n != 1 {
		t.Fatalf("флаги отвязанной встречи ушли %d раз: %q", n, got)
	}
}

func TestUnboundRestoresPriorTitle(t *testing.T) {
	// Встреча, привязанная кодом, после отвязки — снова обычная («нет»), зовётся как до привязки, дверь места — без
	// встречи. Ядро не вернуло название — только в журнал. Ядро недоступно — ошибка (флаги догонит сверка), а дверь всё
	// равно поправлена.
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	ctx := t.Context()

	tg.bindCode(place.ID, roomID, chatTitle, "Планёрка")
	tg.doorNaming(place.ID, chatTitle)
	b, found, err := tg.service.Unbind(ctx, place.ID, roomID, store.RevokedAdmin)
	if err != nil || !found || b.PriorTitle != "Планёрка" {
		t.Fatalf("Unbind: %+v, %v, %v", b, found, err)
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false), "title " + roomID + " Планёрка"}) {
		t.Fatalf("ядру %q", got)
	}
	tg.wantCalls("дверь без встречи", doorWithout(place.ID))
	if got := tg.reasons(place.ID); !slices.Equal(got, []string{store.RevokedAdmin}) {
		t.Fatalf("причины %q", got)
	}
	// Повтор — снимать нечего: ни ядра, ни двери.
	if _, found, err := tg.service.Unbind(ctx, place.ID, roomID, store.RevokedAdmin); err != nil || found {
		t.Fatalf("повтор: %v, %v", found, err)
	}
	if got := rooms.take(); len(got) != 0 {
		t.Fatalf("повтор ходил в ядро: %q", got)
	}

	// Название не вернулось (ядро отказало) — отвязка всё равно удалась.
	tg.bindCode(place.ID, roomID, chatTitle, "Планёрка")
	tg.doorNaming(place.ID, chatTitle)
	tg.take()
	rooms.set(func(f *fakeRooms) { f.titleRefusal = &core.Error{Status: 400, Code: "TITLE_INVALID"} })
	if err := tg.service.Unbound(ctx, tg.unbind(place.ID, roomID)); err != nil {
		t.Fatalf("название не вернулось: %v", err)
	}
	if !strings.Contains(tg.journal.String(), "TITLE_INVALID") {
		t.Fatalf("в журнале нет отказа ядра: %s", tg.journal.String())
	}
	tg.wantCalls("дверь без встречи", doorWithout(place.ID))

	// Ядро недоступно — переименование не пробуется (Ruling 12: оно не дойдёт, а привязана ли встреча снова,
	// неизвестно).
	rooms.set(func(f *fakeRooms) { f.titleRefusal, f.down = nil, true })
	tg.bindCode(place.ID, roomID, chatTitle, "Планёрка")
	tg.doorNaming(place.ID, chatTitle)
	tg.take()
	rooms.take()
	if err := tg.service.Unbound(ctx, tg.unbind(place.ID, roomID)); err == nil {
		t.Fatal("ядро недоступно, а Unbound без ошибки")
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false)}) {
		t.Fatalf("ядро недоступно — ядру %q, ждали только флаги", got)
	}
	tg.wantCalls("ядро недоступно, дверь — без встречи", doorWithout(place.ID))
	for _, word := range []string{roomID, "Планёрка", chatTitle} {
		if strings.Contains(tg.journal.String(), word) {
			t.Fatalf("в журнале %q: %s", word, tg.journal.String())
		}
	}
}

func TestUnboundKeepsTitleOfRebound(t *testing.T) {
	// Ruling 12: встречу, снятую с места, тем временем привязали снова (другое место — кодом) — флаги говорят
	// «привязана», а прежнее название ей не возвращается: её называет новая привязка. Дверь отвязанного места — без
	// встречи.
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	other := tg.place(groupID-1, 0)
	ctx := t.Context()
	tg.bindCode(place.ID, roomID, chatTitle, "Планёрка")
	tg.doorNaming(place.ID, chatTitle)
	b := tg.unbind(place.ID, roomID)
	tg.bindCode(other.ID, roomID, "Другая беседа", "Планёрка")
	if err := tg.service.Unbound(ctx, b); err != nil {
		t.Fatalf("Unbound: %v", err)
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, true)}) {
		t.Fatalf("ядру %q, ждали только «привязана»", got)
	}
	tg.wantCalls("дверь без встречи", doorWithout(place.ID))
}

func TestUnboundCreatedKeepsTitle(t *testing.T) {
	// Встреча, созданная местом (прежнего названия нет), после отвязки остаётся с названием беседы: ядру — только «нет».
	// Встречи в ядре нет — ни флагов, ни названия, ошибки нет, дверь — без встречи.
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bindAs(place.ID, chatTitle)
	tg.doorNaming(place.ID, chatTitle)
	ctx := t.Context()
	if _, found, err := tg.service.Unbind(ctx, place.ID, roomID, store.RevokedReplaced); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false)}) {
		t.Fatalf("ядру %q", got)
	}
	tg.wantCalls("дверь без встречи", doorWithout(place.ID))

	tg.bindCode(place.ID, roomID, chatTitle, "Планёрка")
	tg.doorNaming(place.ID, chatTitle)
	rooms.set(func(f *fakeRooms) { f.gone[roomID] = true })
	if err := tg.service.Unbound(ctx, tg.unbind(place.ID, roomID)); err != nil {
		t.Fatalf("встречи нет: %v", err)
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false)}) {
		t.Fatalf("встречи нет — ядру %q", got)
	}
	tg.wantCalls("встречи нет — дверь без встречи", doorWithout(place.ID))
}

func TestUnbindWaitsForRetitle(t *testing.T) {
	// Ruling 11: отвязка — под замком места, как переименование. Переименование прочло привязку до отвязки и ждёт
	// ядра — отвязка ждёт его конца и только потом возвращает прежнее название: последнее слово ядру — «Планёрка», а не
	// название беседы.
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bindCode(place.ID, roomID, "Прежнее имя беседы", "Планёрка")
	arrived := make(chan string, 4)
	release := make(chan struct{})
	var once sync.Once
	rooms.set(func(f *fakeRooms) {
		f.hold = func(call string) {
			arrived <- call
			first := false
			once.Do(func() { first = true })
			if first {
				<-release
			}
		}
	})
	ctx := t.Context()
	results := make(chan error, 2)
	go func() { results <- tg.service.Retitle(ctx, place.ID) }()
	select {
	case call := <-arrived:
		if call != "title "+roomID+" "+chatTitle {
			t.Fatalf("переименование: %q", call)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("переименование не дошло до ядра")
	}
	go func() {
		_, _, err := tg.service.Unbind(ctx, place.ID, roomID, store.RevokedAdmin)
		results <- err
	}()
	select {
	case call := <-arrived:
		close(release)
		t.Fatalf("отвязка дошла до ядра, пока шло переименование: %q", call)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	for range 2 {
		select {
		case err := <-results:
			if err != nil {
				t.Fatalf("Retitle или Unbind: %v", err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("Retitle или Unbind не закончился")
		}
	}
	want := []string{"title " + roomID + " " + chatTitle, flags(roomID, false), "title " + roomID + " Планёрка"}
	if got := rooms.take(); !slices.Equal(got, want) {
		t.Fatalf("ядру %q, ждали %q", got, want)
	}
}

func TestLeftRevokesBindings(t *testing.T) {
	// Бота удалили из беседы: привязки всех её мест сняты (`bot_removed`), ядру — «нет» каждой встрече, встрече,
	// привязанной кодом, — прежнее название. Двери ушедших мест не трогаются. Ядро недоступно — привязки сняты всё
	// равно, доводка обрывается на первой встрече (остальным флаги снимет сверка), Left — с ошибкой.
	tg := newTelegram(t)
	rooms := tg.rooms()
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	general := tg.onlyPlace(groupID)
	topic := tg.place(groupID, 7)
	tg.bindAs(general.ID, chatTitle)
	tg.bindCode(topic.ID, otherRoomID, "ДОТА", "Планёрка")
	tg.take()

	if err := tg.service.Left(t.Context(), groupID); err != nil {
		t.Fatalf("Left: %v", err)
	}
	for _, id := range []string{general.ID, topic.ID} {
		if got := tg.reasons(id); !slices.Equal(got, []string{store.RevokedBotRemoved}) {
			t.Fatalf("место %q — причины %q", id, got)
		}
	}
	want := []string{flags(roomID, false), flags(otherRoomID, false), "title " + otherRoomID + " Планёрка"}
	if got := rooms.take(); !slices.Equal(got, want) {
		t.Fatalf("ядру %q, ждали %q", got, want)
	}
	tg.wantCalls("бот ушёл — двери ушедших мест не трогаются")

	// Снова: бота вернули, места привязали, ядро недоступно.
	tg.joined(change(supergroup(groupID), adder, outside, admin(true)))
	tg.place(groupID, 7)
	tg.bindAs(general.ID, chatTitle)
	tg.bindCode(topic.ID, otherRoomID, "ДОТА", "Планёрка")
	rooms.set(func(f *fakeRooms) { f.down = true })
	tg.take()
	if err := tg.service.Left(t.Context(), groupID); err == nil {
		t.Fatal("ядро недоступно, а Left без ошибки")
	}
	for _, id := range []string{general.ID, topic.ID} {
		if got := tg.reasons(id); len(got) != 2 || got[1] != store.RevokedBotRemoved {
			t.Fatalf("место %q — причины %q", id, got)
		}
	}
	if got := rooms.take(); !slices.Equal(got, []string{flags(roomID, false)}) {
		t.Fatalf("при недоступном ядре ядру %q, ждали одни флаги", got)
	}
}

func TestForumOffRevokesTopicBindings(t *testing.T) {
	// Темы выключили: привязки мест тем сняты (`place_gone`), ядру — «нет»; привязка места беседы (General) остаётся.
	tg := newTelegram(t)
	rooms := tg.rooms()
	forum := supergroup(groupID)
	forum.IsForum = true
	tg.joined(change(forum, adder, outside, admin(true)))
	general := tg.onlyPlace(groupID)
	topic := tg.place(groupID, 5)
	tg.bindAs(general.ID, chatTitle)
	tg.bindRoom(topic.ID, otherRoomID, "Тема")
	tg.take()

	tg.observe(said(supergroup(groupID), "темы выключили"))
	if got := tg.reasons(topic.ID); !slices.Equal(got, []string{store.RevokedPlaceGone}) {
		t.Fatalf("место темы — причины %q", got)
	}
	if got := tg.reasons(general.ID); !slices.Equal(got, []string{""}) {
		t.Fatalf("место беседы — причины %q", got)
	}
	if got := rooms.take(); !slices.Contains(got, flags(otherRoomID, false)) || slices.Contains(got, flags(roomID, false)) {
		t.Fatalf("ядру %q", got)
	}
}

func TestRunSettlesAtStart(t *testing.T) {
	// Сверка — сразу при запуске (Ruling 10), заодно чистка учёта привязки; остановка службы её прекращает.
	tg := newTelegram(t)
	tg.service.now = time.Now
	arrived := make(chan string, 4)
	rooms := tg.rooms()
	rooms.set(func(f *fakeRooms) { f.hold = func(call string) { arrived <- call } })
	tg.chat(groupID, "administrator", true)
	tg.bindAs(tg.place(groupID, 0).ID, chatTitle)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		tg.service.Run(ctx)
	}()
	select {
	case call := <-arrived:
		if call != flags(roomID, true) {
			t.Fatalf("сверка при запуске: %q", call)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("сверка при запуске не дошла до ядра")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Run не остановился")
	}
}
