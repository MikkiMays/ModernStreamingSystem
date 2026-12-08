package store_test

import (
	"context"
	"maps"
	"net"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

// open — служба на новой базе, ещё без миграций.
func open(t *testing.T, address string) *store.Store {
	t.Helper()
	s, err := store.Open(t.Context(), address)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(s.Close)
	return s
}

// migrated — служба на новой базе с применёнными миграциями.
func migrated(t *testing.T) *store.Store {
	t.Helper()
	s := open(t, storetest.Database(t))
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return s
}

// versions — учёт применённых миграций: версия → когда применена.
func versions(t *testing.T, address string) map[int]time.Time {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	rows, err := conn.Query(t.Context(), "SELECT version, applied_at FROM telegram.schema_migrations")
	if err != nil {
		t.Fatal(err)
	}
	applied := map[int]time.Time{}
	for rows.Next() {
		var version int
		var at time.Time
		if err := rows.Scan(&version, &at); err != nil {
			t.Fatal(err)
		}
		if _, twice := applied[version]; twice {
			t.Fatalf("версия %d записана дважды", version)
		}
		applied[version] = at
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return applied
}

// closedAddress — адрес, где никто не слушает.
func closedAddress(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	listener.Close()
	return address
}

func TestMigrateTwiceIsNoop(t *testing.T) {
	address := storetest.Database(t)
	s := open(t, address)
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("первый Migrate: %v", err)
	}
	first := versions(t, address)
	if _, ok := first[1]; !ok {
		t.Fatalf("после Migrate нет версии 1: %v", first)
	}
	if err := s.SetState(t.Context(), "branding", "готово"); err != nil {
		t.Fatal(err)
	}

	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("второй Migrate: %v", err)
	}
	if second := versions(t, address); !reflect.DeepEqual(first, second) {
		t.Fatalf("второй Migrate изменил учёт версий: было %v, стало %v", first, second)
	}
	var value string
	if found, err := s.State(t.Context(), "branding", &value); err != nil || !found || value != "готово" {
		t.Fatalf("после второго Migrate State = %q, %v, %v: данные не должны пропасть", value, found, err)
	}
}

func TestTwoMigratorsAtOnce(t *testing.T) {
	address := storetest.Database(t)
	// Две службы (перекрытие при выкатке) — у каждой свой пул, обе стартуют на пустой базе разом.
	stores := []*store.Store{open(t, address), open(t, address)}
	start := make(chan struct{})
	errs := make([]error, len(stores))
	var wg sync.WaitGroup
	for i, s := range stores {
		wg.Go(func() {
			<-start
			errs[i] = s.Migrate(t.Context())
		})
	}
	close(start)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("Migrate службы %d: %v", i+1, err)
		}
	}
	// Ровно вшитые версии 1…n, каждая по разу (versions роняет тест на повторе): новая миграция теста не ломает.
	embedded, err := store.EmbeddedVersions()
	if err != nil {
		t.Fatalf("вшитые миграции: %v", err)
	}
	if len(embedded) == 0 {
		t.Fatal("ни одной вшитой миграции")
	}
	applied := slices.Sorted(maps.Keys(versions(t, address)))
	want := make([]int, len(embedded))
	for i := range want {
		want[i] = i + 1
	}
	if !slices.Equal(applied, want) || !slices.Equal(embedded, want) {
		t.Fatalf("учёт версий после двух Migrate: %v, вшиты %v; ждали ровно %v", applied, embedded, want)
	}
}

func TestStateRoundTrip(t *testing.T) {
	s := migrated(t)
	type branding struct {
		Name    string   `json:"name"`
		Done    bool     `json:"done"`
		Retries int      `json:"retries"`
		Steps   []string `json:"steps"`
	}
	var missing branding
	if found, err := s.State(t.Context(), "branding", &missing); err != nil || found {
		t.Fatalf("State по ключу, которого нет: %v, %v — ждали false без ошибки", found, err)
	}

	want := branding{Name: "Cord", Done: true, Retries: 2, Steps: []string{"setMyName", "setMyDescription"}}
	if err := s.SetState(t.Context(), "branding", want); err != nil {
		t.Fatalf("SetState: %v", err)
	}
	var got branding
	if found, err := s.State(t.Context(), "branding", &got); err != nil || !found || !reflect.DeepEqual(got, want) {
		t.Fatalf("State = %+v, %v, %v; ждали %+v", got, found, err, want)
	}

	// Повторная запись заменяет значение; строка — та же строка, а не текст JSON в кавычках.
	if err := s.SetState(t.Context(), "branding", "готово"); err != nil {
		t.Fatalf("SetState поверх: %v", err)
	}
	var text string
	if found, err := s.State(t.Context(), "branding", &text); err != nil || !found || text != "готово" {
		t.Fatalf("State после замены = %q, %v, %v; ждали «готово»", text, found, err)
	}
}

func TestMarkHandledMovesOffset(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	if offset, err := s.Offset(ctx); err != nil || offset != 0 {
		t.Fatalf("Offset новой базы = %d, %v; ждали 0", offset, err)
	}
	if handled, err := s.Handled(ctx, 41); err != nil || handled {
		t.Fatalf("Handled(41) до отметки = %v, %v; ждали false", handled, err)
	}

	if fresh, err := s.MarkHandled(ctx, 41); err != nil || !fresh {
		t.Fatalf("MarkHandled(41) = %v, %v; ждали true", fresh, err)
	}
	if offset, err := s.Offset(ctx); err != nil || offset != 42 {
		t.Fatalf("Offset после MarkHandled(41) = %d, %v; ждали 42", offset, err)
	}
	if handled, err := s.Handled(ctx, 41); err != nil || !handled {
		t.Fatalf("Handled(41) после отметки = %v, %v; ждали true", handled, err)
	}

	// Повтор того же обновления (сбой после отметки, второй опрос) — «уже было», опрос его пропускает.
	if fresh, err := s.MarkHandled(ctx, 41); err != nil || fresh {
		t.Fatalf("повторный MarkHandled(41) = %v, %v; ждали false", fresh, err)
	}
	// Обновление старше смещения смещение не уменьшает: иначе Telegram отдал бы уже обработанные снова.
	if _, err := s.MarkHandled(ctx, 40); err != nil {
		t.Fatalf("MarkHandled(40): %v", err)
	}
	if offset, err := s.Offset(ctx); err != nil || offset != 42 {
		t.Fatalf("Offset после MarkHandled(40) = %d, %v; ждали 42", offset, err)
	}
	if fresh, err := s.MarkHandled(ctx, 43); err != nil || !fresh {
		t.Fatalf("MarkHandled(43) = %v, %v; ждали true", fresh, err)
	}
	if offset, err := s.Offset(ctx); err != nil || offset != 44 {
		t.Fatalf("Offset после MarkHandled(43) = %d, %v; ждали 44", offset, err)
	}
}

func TestSetStateRefusesOffset(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	if _, err := s.MarkHandled(ctx, 41); err != nil {
		t.Fatal(err)
	}
	// Смещение пишет только MarkHandled: строка вместо числа в нём остановила бы опрос, а меньшее число — вернуло бы
	// уже обработанные обновления.
	for _, value := range []any{"x", 0, 100} {
		if err := s.SetState(ctx, "offset", value); err == nil {
			t.Errorf("SetState(\"offset\", %v) прошёл — ключ смещения занят", value)
		}
	}
	if offset, err := s.Offset(ctx); err != nil || offset != 42 {
		t.Fatalf("Offset после отказанных SetState = %d, %v; ждали 42", offset, err)
	}
}

func TestMarkHandledOnceUnderRace(t *testing.T) {
	s := migrated(t)
	// Два опроса разом с одним и тем же обновлением: обработать его должен ровно один.
	const racers = 8
	start := make(chan struct{})
	fresh := make(chan bool, racers)
	var wg sync.WaitGroup
	for range racers {
		wg.Go(func() {
			<-start
			ok, err := s.MarkHandled(t.Context(), 7)
			if err != nil {
				t.Errorf("MarkHandled(7): %v", err)
			}
			fresh <- ok
		})
	}
	close(start)
	wg.Wait()
	close(fresh)
	count := 0
	for ok := range fresh {
		if ok {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("MarkHandled(7) вернул true %d раз из %d, ждали ровно один", count, racers)
	}
}

// ageOffset сдвигает время последнего сдвига смещения на ago в прошлое.
func ageOffset(t *testing.T, address string, ago time.Duration) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	_, err = conn.Exec(t.Context(),
		"UPDATE telegram.bot_state SET updated_at = now() - $1::bigint * interval '1 second' WHERE key = 'offset'",
		int64(ago/time.Second))
	if err != nil {
		t.Fatal(err)
	}
}

func TestOffsetAtAndReset(t *testing.T) {
	address := storetest.Database(t)
	s := open(t, address)
	ctx := t.Context()
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if offset, at, err := s.OffsetAt(ctx); err != nil || offset != 0 || !at.IsZero() {
		t.Fatalf("OffsetAt новой базы = %d, %v, %v; ждали 0 и нулевое время", offset, at, err)
	}
	near := func(at time.Time, want time.Time) bool { return at.Sub(want).Abs() < time.Minute }

	if _, err := s.MarkHandled(ctx, 41); err != nil {
		t.Fatal(err)
	}
	if offset, at, err := s.OffsetAt(ctx); err != nil || offset != 42 || !near(at, time.Now()) {
		t.Fatalf("OffsetAt после MarkHandled(41) = %d, %v, %v; ждали 42 и «сейчас»", offset, at, err)
	}
	// Время — последнего сдвига: отметка ниже смещения его не сдвигает и время не трогает.
	ageOffset(t, address, 7*24*time.Hour)
	if _, err := s.MarkHandled(ctx, 40); err != nil {
		t.Fatal(err)
	}
	if offset, at, err := s.OffsetAt(ctx); err != nil || offset != 42 || !near(at, time.Now().Add(-7*24*time.Hour)) {
		t.Fatalf("OffsetAt после MarkHandled(40) = %d, %v, %v; ждали 42 и неделю назад", offset, at, err)
	}
	if _, err := s.MarkHandled(ctx, 43); err != nil {
		t.Fatal(err)
	}
	if offset, at, err := s.OffsetAt(ctx); err != nil || offset != 44 || !near(at, time.Now()) {
		t.Fatalf("OffsetAt после MarkHandled(43) = %d, %v, %v; ждали 44 и «сейчас»", offset, at, err)
	}

	// Сброс забывает смещение, но не отметки; после него смещение может стать меньше прежнего — номер следующего
	// обновления после недели тишины Telegram выбирает наугад.
	if err := s.ResetOffset(ctx); err != nil {
		t.Fatalf("ResetOffset: %v", err)
	}
	if offset, at, err := s.OffsetAt(ctx); err != nil || offset != 0 || !at.IsZero() {
		t.Fatalf("OffsetAt после сброса = %d, %v, %v; ждали 0 и нулевое время", offset, at, err)
	}
	if handled, err := s.Handled(ctx, 43); err != nil || !handled {
		t.Fatalf("после сброса Handled(43) = %v, %v; отметки должны остаться", handled, err)
	}
	if fresh, err := s.MarkHandled(ctx, 5); err != nil || !fresh {
		t.Fatalf("MarkHandled(5) после сброса = %v, %v", fresh, err)
	}
	if offset, err := s.Offset(ctx); err != nil || offset != 6 {
		t.Fatalf("Offset после сброса и MarkHandled(5) = %d, %v; ждали 6", offset, err)
	}
}

func TestPruneHandledKeepsOffset(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	if _, err := s.MarkHandled(ctx, 41); err != nil {
		t.Fatal(err)
	}
	// Граница в прошлом — отметка свежая и остаётся.
	if err := s.PruneHandled(ctx, time.Now().Add(-time.Hour)); err != nil {
		t.Fatalf("PruneHandled: %v", err)
	}
	if handled, err := s.Handled(ctx, 41); err != nil || !handled {
		t.Fatalf("после чистки старше часа Handled(41) = %v, %v; ждали true", handled, err)
	}
	// Граница впереди — отметка уходит, а смещение остаётся: Telegram ниже него обновлений не отдаёт.
	if err := s.PruneHandled(ctx, time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("PruneHandled: %v", err)
	}
	if handled, err := s.Handled(ctx, 41); err != nil || handled {
		t.Fatalf("после чистки Handled(41) = %v, %v; ждали false", handled, err)
	}
	if offset, err := s.Offset(ctx); err != nil || offset != 42 {
		t.Fatalf("Offset после чистки = %d, %v; ждали 42", offset, err)
	}
}

func TestDatabaseDownIsNotAStartupError(t *testing.T) {
	const password = "пароль-не-для-журнала"
	// Базы нет: Open не ходит в неё и не падает, а Ready и Migrate говорят, что базы нет, — без пароля в тексте:
	// он уходит в журнал.
	s := open(t, "postgres://cord:"+password+"@"+closedAddress(t)+"/streaming")
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	err := s.Ready(ctx)
	if err == nil {
		t.Fatal("Ready без базы — без ошибки")
	}
	if strings.Contains(err.Error(), password) {
		t.Fatalf("в ошибке Ready пароль: %v", err)
	}
	if err := s.Migrate(ctx); err == nil || strings.Contains(err.Error(), password) {
		t.Fatalf("Migrate без базы: %v — ждали ошибку без пароля", err)
	}
}

func TestOpenErrorHidesPassword(t *testing.T) {
	const password = "пароль-не-для-журнала"
	_, err := store.Open(t.Context(), "postgres://cord:"+password+"@127.0.0.1:не-порт/streaming")
	if err == nil {
		t.Fatal("Open разобрал адрес с портом-словом")
	}
	if strings.Contains(err.Error(), password) {
		t.Fatalf("в ошибке Open пароль: %v", err)
	}
}
