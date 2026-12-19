package places

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Гостевые пропуски у службы мест (шаг 4б, волна 2): отвязка гасит пропуски привязки, а уборка раз в час доводит
// учёт пропусков и забывает личности гостей в ядре (Ruling 26).

// inviterID — участник беседы, что выдаёт пропуски в тестах.
const inviterID int64 = 1001

// fakeGuests — подменное ядро уборки пропусков (Meetings и Forgetter): состояние встречи — state (нет — идёт); down —
// ядро недоступно (и снимки, и «забудь»); refuse — отказ ядра по существу на «забудь». asked — о каких встречах
// спросили снимок (по запросам), forgotten — какие личности забыты.
type fakeGuests struct {
	mu        sync.Mutex
	state     map[string]string
	down      bool
	refuse    error
	asked     [][]string
	forgotten []string
}

func (f *fakeGuests) Rooms(_ context.Context, ids []string) (map[string]presence.Room, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, slices.Clone(ids))
	if f.down {
		return nil, errors.New("присутствие: ядро недоступно: connection refused")
	}
	rooms := map[string]presence.Room{}
	for _, id := range ids {
		state := f.state[id]
		if state == "" {
			state = presence.StateLive
		}
		rooms[id] = presence.Room{State: state}
	}
	return rooms, nil
}

func (f *fakeGuests) Forget(_ context.Context, identity string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case f.down:
		return errors.New("ядро недоступно: connection refused")
	case f.refuse != nil:
		return f.refuse
	}
	f.forgotten = append(f.forgotten, identity)
	return nil
}

// take — забытые личности с прошлого take, по возрастанию.
func (f *fakeGuests) take() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	forgotten := f.forgotten
	f.forgotten = nil
	slices.Sort(forgotten)
	return forgotten
}

// guests — служба мест убирает пропуски с подменным ядром.
func (tg *telegram) guests() *fakeGuests {
	f := &fakeGuests{state: map[string]string{}}
	tg.service.Guests(f, f)
	return f
}

// guestOf — личность (и хэш ключа) гостя пропуска n: 32 байта; identityOf — как её называют ядру.
func guestOf(n int) []byte { return bytes.Repeat([]byte{byte(0xB0 + n)}, 32) }

func identityOf(n int) string { return base64.RawURLEncoding.EncodeToString(guestOf(n)) }

// passNo — номер пропуска n: 16 знаков base64url.
func passNo(n int) string { return fmt.Sprintf("pass-%011d", n) }

// pass выдаёт привязке b пропуск n от имени участника inviterID (он заводится в учёте при первой выдаче).
func (tg *telegram) pass(b store.Binding, n int) {
	tg.t.Helper()
	ctx := tg.t.Context()
	issue := store.Issue{UserKey: bytes.Repeat([]byte{1}, 32), At: time.Now()}
	if _, err := tg.st.EnsureIdentity(ctx, store.Person{UserID: inviterID, FirstName: "Анна"}, issue); err != nil {
		tg.t.Fatalf("EnsureIdentity: %v", err)
	}
	if _, err := tg.st.IssuePass(ctx, store.Pass{ID: passNo(n), TokenHash: bytes.Repeat([]byte{byte(n)}, 32),
		BindingID: b.ID, IssuedBy: inviterID, Inviter: "Анна Смирнова"}, 100, 100, issue); err != nil {
		tg.t.Fatalf("IssuePass: %v", err)
	}
}

// claimed — пропуск n забран гостем «Олег»; entered — и он вошёл.
func (tg *telegram) claimed(n int, entered bool) {
	tg.t.Helper()
	ctx := tg.t.Context()
	if ok, err := tg.st.ClaimPass(ctx, passNo(n), guestOf(n), guestOf(n), "Олег"); err != nil || !ok {
		tg.t.Fatalf("ClaimPass: %v, %v", ok, err)
	}
	if entered {
		if err := tg.st.PassEntered(ctx, passNo(n), time.Now(), "Олег"); err != nil {
			tg.t.Fatalf("PassEntered: %v", err)
		}
	}
}

// binding — действующая привязка места.
func (tg *telegram) binding(placeID string) store.Binding {
	tg.t.Helper()
	b, found, err := tg.st.ActiveBinding(tg.t.Context(), placeID)
	if err != nil || !found {
		tg.t.Fatalf("ActiveBinding: %v, %v", found, err)
	}
	return b
}

// passReasons — причины конца пропусков по номерам: пусто — действует, «нет» — строки нет.
func (tg *telegram) passReasons(numbers ...int) []string {
	tg.t.Helper()
	conn, err := pgx.Connect(tg.t.Context(), tg.address)
	if err != nil {
		tg.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	reasons := make([]string, len(numbers))
	for i, n := range numbers {
		err := conn.QueryRow(tg.t.Context(), "SELECT coalesce(end_reason, '') FROM telegram.passes WHERE id = $1",
			passNo(n)).Scan(&reasons[i])
		if errors.Is(err, pgx.ErrNoRows) {
			reasons[i] = "нет"
		} else if err != nil {
			tg.t.Fatal(err)
		}
	}
	return reasons
}

// endedAgo — пропуск n закончен с причиной reason столько суток назад по часам службы теста.
func (tg *telegram) endedAgo(n int, reason string, days int) {
	tg.t.Helper()
	tg.exec("UPDATE telegram.passes SET ended_at = $2, end_reason = $3 WHERE id = $1", passNo(n),
		tg.clock.Now().Add(-time.Duration(days)*24*time.Hour), reason)
}

// overdue — пропуск n выдан больше суток назад.
func (tg *telegram) overdue(n int) {
	tg.t.Helper()
	tg.exec(`UPDATE telegram.passes SET issued_at = issued_at - interval '25 hours',
		expires_at = expires_at - interval '25 hours' WHERE id = $1`, passNo(n))
}

// wantNoGuestsInLog — в журнале службы нет ни номеров пропусков, ни личностей гостей, ни имён.
func (tg *telegram) wantNoGuestsInLog(numbers ...int) {
	tg.t.Helper()
	journal := tg.journal.String()
	leaks := []string{"Олег", "Анна", roomID, otherRoomID}
	for _, n := range numbers {
		leaks = append(leaks, passNo(n), identityOf(n), hex.EncodeToString(guestOf(n)))
	}
	for _, leak := range leaks {
		if strings.Contains(journal, leak) {
			tg.t.Fatalf("в журнале %q: %s", leak, journal)
		}
	}
}

func TestUnbindEndsBindingPasses(t *testing.T) {
	// Р8, Р15: отвязка гасит пропуски привязки (`unbound`) — и забранный, — но гостя из встречи не выводит: ядру
	// «забудь» не уходит. Пропуски другой встречи не тронуты. Так же — когда ядро не знает встречи и привязку снимает
	// сверка флагов.
	tg := newTelegram(t)
	rooms := tg.rooms()
	guests := tg.guests()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	topic := tg.place(groupID, 7)
	tg.bindAs(place.ID, chatTitle)
	tg.bindRoom(topic.ID, otherRoomID, "Тема")
	tg.doorNaming(place.ID, chatTitle)
	b, other := tg.binding(place.ID), tg.binding(topic.ID)
	tg.pass(b, 1)
	tg.pass(b, 2)
	tg.pass(other, 3)
	tg.claimed(2, true)
	ctx := t.Context()

	if _, found, err := tg.service.Unbind(ctx, place.ID, roomID, store.RevokedAdmin); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	if got := tg.passReasons(1, 2, 3); !slices.Equal(got, []string{store.PassUnbound, store.PassUnbound, ""}) {
		t.Fatalf("после отвязки причины %q", got)
	}
	if forgotten := guests.take(); len(forgotten) != 0 {
		t.Fatalf("отвязка вывела гостя: %d «забудь»", len(forgotten))
	}

	// Ядро не знает встречи: привязку снимает SettleFlags (`room_gone`) — и её пропуски гаснут.
	rooms.set(func(f *fakeRooms) { f.gone[otherRoomID] = true })
	if _, err := tg.service.SettleFlags(ctx, otherRoomID); !errors.Is(err, core.ErrRoomGone) {
		t.Fatalf("SettleFlags: %v, ждали ErrRoomGone", err)
	}
	if got := tg.passReasons(3); !slices.Equal(got, []string{store.PassUnbound}) {
		t.Fatalf("пропуск встречи, которой нет: %q", got)
	}
	tg.wantNoGuestsInLog(1, 2, 3)
}

func TestSweepPasses(t *testing.T) {
	// Ruling 26, уборка раз в час. Просроченные без входа — `expired` (забранному ядро забывает личность); вошедшие, чья
	// встреча завершена или её нет, — `closed` и «забудь»; идущая встреча пропуск не трогает; пропуск привязки, снятой
	// мимо доводки, — `unbound` без «забудь»; строки законченных больше 30 суток назад стираются — забранных после
	// «забудь», — а недавние остаются.
	tg := newTelegram(t)
	tg.rooms()
	guests := tg.guests()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	topic := tg.place(groupID, 7)
	third := tg.place(groupID, 8)
	tg.bindAs(place.ID, chatTitle)
	tg.bindRoom(topic.ID, otherRoomID, "Тема")
	tg.bindRoom(third.ID, thirdRoomID, "Третья")
	live, closing, leaving := tg.binding(place.ID), tg.binding(topic.ID), tg.binding(third.ID)
	for n := 1; n <= 5; n++ {
		tg.pass(live, n)
	}
	tg.pass(closing, 6)
	tg.pass(closing, 7)
	tg.pass(leaving, 8)
	for n := 9; n <= 12; n++ {
		tg.pass(live, n)
	}
	// 1 — ждёт гостя (свежий); 2 — ждёт, просрочен; 3 — забран без входа, просрочен; 4 — гость во встрече, что идёт;
	// 5 — забран без входа, свежий.
	tg.overdue(2)
	tg.claimed(3, false)
	tg.overdue(3)
	tg.claimed(4, true)
	tg.overdue(4)
	tg.claimed(5, false)
	// 6 — гость вошёл, встреча завершена; 7 — забран без входа в завершённую (пропуск остаётся за устройством).
	tg.claimed(6, true)
	tg.claimed(7, false)
	guests.state[otherRoomID] = presence.StateClosed
	// 8 — гость вошёл, привязку сняли мимо доводки.
	tg.claimed(8, true)
	if _, found, err := tg.st.Unbind(t.Context(), third.ID, thirdRoomID, store.RevokedBotRemoved); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	// 9 — отвязан 31 сутки назад, гость был; 10 — истёк 31 сутки назад, не забран; 11 — отозван 5 суток назад; 12 —
	// погашен удалением данных 40 суток назад, не забран.
	tg.claimed(9, true)
	tg.endedAgo(9, store.PassUnbound, 31)
	tg.endedAgo(10, store.PassExpired, 31)
	tg.claimed(11, true)
	tg.endedAgo(11, store.PassRevoked, 5)
	tg.endedAgo(12, store.PassErased, 40)

	if err := tg.service.SweepPasses(t.Context()); err != nil {
		t.Fatalf("SweepPasses: %v", err)
	}
	want := []string{"", store.PassExpired, store.PassExpired, "", "", store.PassClosed, "", store.PassUnbound, "нет",
		"нет", store.PassRevoked, "нет"}
	if got := tg.passReasons(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12); !slices.Equal(got, want) {
		t.Fatalf("после уборки причины\n%q, ждали\n%q", got, want)
	}
	forgotten := guests.take()
	wantForgotten := []string{identityOf(3), identityOf(6), identityOf(9)}
	slices.Sort(wantForgotten)
	if !slices.Equal(forgotten, wantForgotten) {
		t.Fatalf("ядро забыло %d личностей, ждали три: просроченного, гостя закрытой встречи и давнего", len(forgotten))
	}
	// Снимок — одним пакетным спросом на страницу: о встречах вошедших гостей с действующим пропуском.
	if len(guests.asked) != 1 {
		t.Fatalf("спросов снимка %d, ждали один", len(guests.asked))
	}
	asked := slices.Clone(guests.asked[0])
	slices.Sort(asked)
	if !slices.Equal(slices.Compact(asked), []string{roomID, otherRoomID}) {
		t.Fatalf("снимок спросили о %d встречах — ждали встречи вошедших гостей (4 и 6)", len(asked))
	}
	// Второй проход ничего не меняет и ядро о законченных не спрашивает.
	if err := tg.service.SweepPasses(t.Context()); err != nil {
		t.Fatalf("второй SweepPasses: %v", err)
	}
	if got := tg.passReasons(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12); !slices.Equal(got, want) ||
		len(guests.take()) != 0 {
		t.Fatalf("второй проход изменил учёт: %q", got)
	}
	tg.wantNoGuestsInLog(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
}

func TestSweepPassesWhenCoreDown(t *testing.T) {
	// Ядро недоступно: уборка доводит то, что может (учёт), а остальное оставляет следующему проходу — строка забранного
	// пропуска не стирается, пока ядро не забыло личность гостя, и пропуск вошедшего не кончается без снимка. Ядро
	// вернулось — доводит. Отказ ядра по существу на «забудь» стиранию не помеха.
	tg := newTelegram(t)
	tg.rooms()
	guests := tg.guests()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bindAs(place.ID, chatTitle)
	b := tg.binding(place.ID)
	for n := 1; n <= 5; n++ {
		tg.pass(b, n)
	}
	// 1 — просрочен, не забран; 2 — гость вошёл, встреча завершена; 3 — давний без гостя (40 суток); 4 — давний с
	// гостем (35 суток); 5 — давний без гостя (31 сутки).
	tg.overdue(1)
	tg.claimed(2, true)
	guests.state[roomID] = presence.StateClosed
	tg.endedAgo(3, store.PassExpired, 40)
	tg.claimed(4, true)
	tg.endedAgo(4, store.PassUnbound, 35)
	tg.endedAgo(5, store.PassExpired, 31)
	guests.down = true

	if err := tg.service.SweepPasses(t.Context()); err == nil {
		t.Fatal("уборка при недоступном ядре не сообщила о недоделанном")
	}
	if got := tg.passReasons(1, 2, 3, 4, 5); !slices.Equal(got, []string{store.PassExpired, "", "нет",
		store.PassUnbound, store.PassExpired}) {
		t.Fatalf("при недоступном ядре причины %q", got)
	}
	guests.down = false
	if err := tg.service.SweepPasses(t.Context()); err != nil {
		t.Fatalf("SweepPasses: %v", err)
	}
	if got := tg.passReasons(1, 2, 3, 4, 5); !slices.Equal(got, []string{store.PassExpired, store.PassClosed, "нет",
		"нет", "нет"}) {
		t.Fatalf("после возвращения ядра причины %q", got)
	}
	forgotten := guests.take()
	wantForgotten := []string{identityOf(2), identityOf(4)}
	slices.Sort(wantForgotten)
	if !slices.Equal(forgotten, wantForgotten) {
		t.Fatalf("ядро забыло %d личностей, ждали две", len(forgotten))
	}

	// Ядро отказало по существу: повтор ответит тем же — строка стирается.
	tg.pass(b, 6)
	tg.claimed(6, true)
	tg.endedAgo(6, store.PassRevoked, 31)
	guests.refuse = &core.Error{Status: 400, Code: "INVALID_REQUEST"}
	if err := tg.service.SweepPasses(t.Context()); err != nil {
		t.Fatalf("SweepPasses при отказе ядра: %v", err)
	}
	if got := tg.passReasons(6); !slices.Equal(got, []string{"нет"}) {
		t.Fatalf("после отказа ядра строка %q, ждали стёртую", got)
	}
	if !strings.Contains(tg.journal.String(), "400 INVALID_REQUEST") {
		t.Fatalf("отказ ядра не в журнале: %s", tg.journal.String())
	}
	tg.wantNoGuestsInLog(1, 2, 3, 4, 5, 6)
}

func TestSweepPassesWithoutCore(t *testing.T) {
	// Уборке не дали ядра (Guests не зван): учёт она доводит, а строку забранного пропуска не стирает — личность гостя
	// сначала должно забыть ядро.
	tg := newTelegram(t)
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bindAs(place.ID, chatTitle)
	b := tg.binding(place.ID)
	for n := 1; n <= 4; n++ {
		tg.pass(b, n)
	}
	tg.overdue(1)
	tg.claimed(2, true)
	tg.endedAgo(3, store.PassExpired, 40)
	tg.claimed(4, true)
	tg.endedAgo(4, store.PassRevoked, 35)
	if err := tg.service.SweepPasses(t.Context()); err == nil {
		t.Fatal("уборка без ядра не сообщила, что личность гостя забыть некому")
	}
	if got := tg.passReasons(1, 2, 3, 4); !slices.Equal(got, []string{store.PassExpired, "", "нет",
		store.PassRevoked}) {
		t.Fatalf("без ядра причины %q", got)
	}
}

func TestRunSweepsPasses(t *testing.T) {
	// Уборка пропусков идёт тем же проходом, что сверка флагов и чистка кодов (Ruling 10): сразу при запуске.
	tg := newTelegram(t)
	tg.service.now = time.Now
	tg.rooms()
	tg.guests()
	tg.chat(groupID, "administrator", true)
	place := tg.place(groupID, 0)
	tg.bindAs(place.ID, chatTitle)
	tg.pass(tg.binding(place.ID), 1)
	tg.overdue(1)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		tg.service.Run(ctx)
	}()
	deadline := time.Now().Add(20 * time.Second)
	for !slices.Equal(tg.passReasons(1), []string{store.PassExpired}) {
		if time.Now().After(deadline) {
			t.Fatal("уборка при запуске не закончила просроченный пропуск за 20 с")
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Run не остановился")
	}
}
