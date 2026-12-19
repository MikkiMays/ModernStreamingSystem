package store_test

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

// Привязка существующей встречи кодом (шаг 4б): учёт кодов, привязка по коду, отвязка, снятие привязок ушедших мест,
// выбор беседы из лички.

// Встречи тестов привязки.
const (
	roomDota  = "0f8fad5b-d9cb-469f-a165-70867728950e"
	roomQuake = "1f8fad5b-d9cb-469f-a165-70867728950e"
	roomChess = "2f8fad5b-d9cb-469f-a165-70867728950e"
	roomMovie = "3f8fad5b-d9cb-469f-a165-70867728950e"
)

// codeTTL — срок кода в тестах, как у службы: 10 минут.
const codeTTL = 10 * time.Minute

// digest — хэш кода в тестах: 32 одинаковых байта seed (у службы — HMAC кода ключом `telegram-bind-code`).
func digest(seed byte) []byte { return bytes.Repeat([]byte{seed}, 32) }

// issueCode выдаёт встрече room код с хэшами digest(long) и digest(short); отказ роняет тест.
func issueCode(t *testing.T, s *store.Store, room, title string, long, short byte) store.BindCode {
	t.Helper()
	code, err := s.IssueCode(t.Context(), room, title, digest(long), digest(short), codeTTL)
	if err != nil {
		t.Fatalf("IssueCode: %v", err)
	}
	return code
}

// lookup — код по хэшу; ошибка роняет тест.
func lookup(t *testing.T, s *store.Store, hash []byte, long bool) (code store.BindCode, live, found bool) {
	t.Helper()
	code, live, found, err := s.CodeByHash(t.Context(), hash, long)
	if err != nil {
		t.Fatalf("CodeByHash: %v", err)
	}
	return code, live, found
}

// codeUsed — отмечен ли код использованным.
func codeUsed(t *testing.T, address string, id int64) bool {
	t.Helper()
	var used bool
	scan(t, address, "SELECT used_at IS NOT NULL FROM telegram.bind_codes WHERE id = $1", []any{id}, &used)
	return used
}

// activeBindings — сколько действующих привязок у встречи.
func activeBindings(t *testing.T, address, room string) int {
	t.Helper()
	return count(t, address, "SELECT count(*) FROM telegram.bindings WHERE room_id = $1 AND revoked_at IS NULL", room)
}

// byCode — привязка места кодом: способ, кто привязал; встреча и название — из кода.
func byCode(placeID string) store.Binding {
	return store.Binding{PlaceID: placeID, Method: store.BoundCode, BoundBy: annaID}
}

func TestBindingMigration(t *testing.T) {
	// 0010 только добавляет: прежние привязки и двери живут как были (прежнего названия у созданной местом встречи нет,
	// дверь без имени темы), а новые индексы — какими их ждёт учёт.
	address := storetest.Database(t)
	s := open(t, address)
	ctx := t.Context()
	if err := s.MigrateUpTo(ctx, 9); err != nil {
		t.Fatal(err)
	}
	// Место и привязка — как их писала служба до шага 4б (её запросы новых столбцов не знают).
	const placeID = "pAAAAAAAAAAAAAAAAAAAAAA"
	run(t, address, `INSERT INTO telegram.places (id, chat_id, thread_id, door_message_id, door_title)
		VALUES ($1, -100, 7, 42, 'Планёрка')`, placeID)
	run(t, address, `INSERT INTO telegram.bindings (place_id, room_id, title, method, bound_by)
		VALUES ($1, $2, 'Планёрка', 'created', 8000000002)`, placeID, roomDota)
	place := store.Place{ID: placeID}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	b, found, err := s.ActiveBinding(ctx, place.ID)
	if err != nil || !found || b.PriorTitle != "" || b.Title != "Планёрка" || b.BoundAt.IsZero() {
		t.Fatalf("прежняя привязка после 0010: %+v, %v, %v", b, found, err)
	}
	if p := mustPlace(t, s, place.ID); p.DoorTopic != "" || p.DoorTitle != "Планёрка" || p.DoorMessageID != 42 {
		t.Fatalf("прежняя дверь после 0010: %+v", p)
	}
	for name, want := range map[string]string{
		"bindings_active_room":  "(room_id) WHERE (revoked_at IS NULL)",
		"bindings_one_place":    "(room_id) WHERE (revoked_at IS NULL)",
		"bind_codes_live_room":  "(room_id) WHERE ((used_at IS NULL) AND (canceled_at IS NULL))",
		"bind_codes_live_long":  "(long_hash) WHERE ((used_at IS NULL) AND (canceled_at IS NULL))",
		"bind_codes_live_short": "(short_hash) WHERE ((used_at IS NULL) AND (canceled_at IS NULL))",
	} {
		var definition string
		scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = $1",
			[]any{name}, &definition)
		if !strings.HasSuffix(definition, want) {
			t.Errorf("индекс %s: %q, ждали на %s", name, definition, want)
		}
		if name != "bindings_active_room" && !strings.HasPrefix(definition, "CREATE UNIQUE INDEX") {
			t.Errorf("индекс %s не уникальный: %q", name, definition)
		}
	}
	// Поиск кода по хэшу (CodeByHash) находит и мёртвые строки: свои индексы по хэшам, без условия «жив».
	for name, want := range map[string]string{
		"bind_codes_long":  "CREATE INDEX bind_codes_long ON telegram.bind_codes USING btree (long_hash)",
		"bind_codes_short": "CREATE INDEX bind_codes_short ON telegram.bind_codes USING btree (short_hash)",
	} {
		var definition string
		scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = $1",
			[]any{name}, &definition)
		if definition != want {
			t.Errorf("индекс %s: %q, ждали %q", name, definition, want)
		}
	}
	// Хэш кода — ровно 32 байта; выбор беседы — только своего человека и с номером запроса больше нуля.
	conn := connect(t, address)
	for _, size := range []int{0, 16, 31, 33} {
		if code := exec(t, conn, `INSERT INTO telegram.bind_codes (room_id, long_hash, short_hash, title, expires_at)
			VALUES ('r', $1, $2, 't', now())`, make([]byte, size), digest(1)); code != checkViolation {
			t.Fatalf("хэш %d байт: код %q, ждали %s", size, code, checkViolation)
		}
	}
	if code := exec(t, conn, "INSERT INTO telegram.chat_choices (user_id, request_id) VALUES (8000000099, 1)"); code !=
		foreignKey {
		t.Fatalf("выбор незнакомого человека: код %q, ждали %s", code, foreignKey)
	}
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	if code := exec(t, conn, "INSERT INTO telegram.chat_choices (user_id, request_id) VALUES ($1, 0)",
		annaID); code != checkViolation {
		t.Fatalf("запрос 0: код %q, ждали %s", code, checkViolation)
	}
}

func TestIssueCodeReplacesLive(t *testing.T) {
	// «Обновить код»: одной транзакцией прежний живой код встречи отменён, новый выдан; у встречи всегда не больше
	// одного живого кода. Совпал хэш с чужим живым кодом — ErrCodeClash, и ничего не меняется: прежний код жив.
	s, address := migratedAt(t)
	ctx := t.Context()
	if _, found, err := s.LiveCode(ctx, roomDota); err != nil || found {
		t.Fatalf("живой код новой встречи: %v, %v", found, err)
	}
	first := issueCode(t, s, roomDota, "Старое название", 1, 2)
	if first.ID == 0 || first.RoomID != roomDota || first.Title != "Старое название" {
		t.Fatalf("выданный код %+v", first)
	}
	if left := time.Until(first.ExpiresAt); left < codeTTL-time.Minute || left > codeTTL+time.Minute {
		t.Fatalf("код живёт ещё %v, ждали около %v", left, codeTTL)
	}
	if live, found, err := s.LiveCode(ctx, roomDota); err != nil || !found || live != first {
		t.Fatalf("LiveCode = %+v, %v, %v; ждали %+v", live, found, err, first)
	}

	second := issueCode(t, s, roomDota, "Старое название", 3, 4)
	if live, found, err := s.LiveCode(ctx, roomDota); err != nil || !found || live != second {
		t.Fatalf("после второй выдачи LiveCode = %+v, %v, %v; ждали %+v", live, found, err, second)
	}
	// Прежний код в учёте есть (неверный ввод от устаревшего не отличить иначе), но не жив — и не привязывает.
	if code, live, found := lookup(t, s, digest(1), true); !found || live || code.ID != first.ID {
		t.Fatalf("прежний код по длинному хэшу: %+v, жив %v, найден %v", code, live, found)
	}
	if code, live, found := lookup(t, s, digest(4), false); !found || !live || code != second {
		t.Fatalf("новый код по короткому хэшу: %+v, жив %v, найден %v", code, live, found)
	}
	place, _, _ := s.EnsurePlace(ctx, -100, 0)
	if _, err := s.BindByCode(ctx, first.ID, byCode(place.ID), unrevoked()); !errors.Is(err, store.ErrCodeSpent) {
		t.Fatalf("привязка отменённым кодом: %v, ждали ErrCodeSpent", err)
	}
	if got := activeBindings(t, address, roomDota); got != 0 {
		t.Fatalf("отменённый код привязал встречу (%d)", got)
	}
	if got := count(t, address, `SELECT count(*) FROM telegram.bind_codes WHERE room_id = $1 AND used_at IS NULL
		AND canceled_at IS NULL`, roomDota); got != 1 {
		t.Fatalf("живых кодов у встречи %d, ждали 1", got)
	}

	// Хэш живого кода другой встречи — отказ; длинный и короткий проверяются оба.
	for name, hashes := range map[string][2]byte{"длинный": {3, 9}, "короткий": {9, 4}} {
		_, err := s.IssueCode(ctx, roomQuake, "Квейк", digest(hashes[0]), digest(hashes[1]), codeTTL)
		if !errors.Is(err, store.ErrCodeClash) {
			t.Fatalf("%s хэш совпал: %v, ждали ErrCodeClash", name, err)
		}
	}
	if _, found, err := s.LiveCode(ctx, roomQuake); err != nil || found {
		t.Fatalf("после столкновения у встречи код: %v, %v", found, err)
	}
	// Столкновение при обновлении своего кода откатывает и отмену: прежний код встречи жив.
	quake := issueCode(t, s, roomQuake, "Квейк", 5, 6)
	if _, err := s.IssueCode(ctx, roomQuake, "Квейк", digest(3), digest(7), codeTTL); !errors.Is(err,
		store.ErrCodeClash) {
		t.Fatalf("столкновение при обновлении: %v", err)
	}
	if live, found, err := s.LiveCode(ctx, roomQuake); err != nil || !found || live != quake {
		t.Fatalf("после столкновения LiveCode = %+v, %v, %v; ждали прежний %+v", live, found, err, quake)
	}
	// Хэш мёртвого кода свободен: тот же код может достаться другой встрече.
	if _, err := s.IssueCode(ctx, roomChess, "Шахматы", digest(1), digest(2), codeTTL); err != nil {
		t.Fatalf("хэш отменённого кода: %v", err)
	}

	// Отмена: живого кода нет, повтор — ничего.
	if err := s.CancelCode(ctx, roomDota); err != nil {
		t.Fatal(err)
	}
	if _, found, err := s.LiveCode(ctx, roomDota); err != nil || found {
		t.Fatalf("после отмены LiveCode: %v, %v", found, err)
	}
	if _, live, found := lookup(t, s, digest(4), false); !found || live {
		t.Fatalf("отменённый код: жив %v, найден %v", live, found)
	}
	if err := s.CancelCode(ctx, roomDota); err != nil {
		t.Fatalf("повторная отмена: %v", err)
	}

	// Негодные хэши, срок и пустые поля — ошибка программы, а не отказ базы с текстом без смысла.
	for name, call := range map[string]func() error{
		"хэш 31 байт": func() error {
			_, err := s.IssueCode(ctx, roomMovie, "Кино", digest(8)[:31], digest(9), codeTTL)
			return err
		},
		"без срока": func() error { _, err := s.IssueCode(ctx, roomMovie, "Кино", digest(8), digest(9), 0); return err },
		// Код, переживший свою строку, чистка стёрла бы живым: срок — не дольше хранения строки.
		"срок дольше хранения": func() error {
			_, err := s.IssueCode(ctx, roomMovie, "Кино", digest(8), digest(9), store.CodeKeep+time.Second)
			return err
		},
		"без встречи": func() error {
			_, err := s.IssueCode(ctx, "", "Кино", digest(8), digest(9), codeTTL)
			return err
		},
		"без названия": func() error {
			_, err := s.IssueCode(ctx, roomMovie, "", digest(8), digest(9), codeTTL)
			return err
		},
		"поиск по хэшу 33 байта": func() error {
			_, _, _, err := s.CodeByHash(ctx, append(digest(8), 0), false)
			return err
		},
	} {
		if err := call(); err == nil || errors.Is(err, store.ErrCodeClash) {
			t.Fatalf("%s: %v, ждали ошибку", name, err)
		}
	}
}

func TestIssueCodeTwiceAtOnce(t *testing.T) {
	// Две выдачи одной встрече разом (двойное нажатие «Обновить код», две службы при выкатке) идут по очереди: обе
	// удачны, живым остаётся один код — выданный последним.
	address := storetest.Database(t)
	stores := []*store.Store{open(t, address), open(t, address)}
	if err := stores[0].Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	issueCode(t, stores[0], roomDota, "Дота", 1, 2)
	start := make(chan struct{})
	codes := make([]store.BindCode, len(stores))
	errs := make([]error, len(stores))
	var wg sync.WaitGroup
	for i, s := range stores {
		wg.Go(func() {
			<-start
			codes[i], errs[i] = s.IssueCode(t.Context(), roomDota, "Дота", digest(byte(10+i)), digest(byte(20+i)),
				codeTTL)
		})
	}
	close(start)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("выдача %d: %v", i+1, err)
		}
	}
	live, found, err := stores[0].LiveCode(t.Context(), roomDota)
	if err != nil || !found || (live != codes[0] && live != codes[1]) {
		t.Fatalf("LiveCode = %+v, %v, %v; ждали один из выданных %+v", live, found, err, codes)
	}
	if latest := max(codes[0].ID, codes[1].ID); live.ID != latest {
		t.Fatalf("живой код %d, ждали выданный последним %d", live.ID, latest)
	}
	if got := count(t, address, `SELECT count(*) FROM telegram.bind_codes WHERE used_at IS NULL
		AND canceled_at IS NULL`); got != 1 {
		t.Fatalf("живых кодов %d, ждали 1", got)
	}
}

// neighbourCode — вставка живого кода встречи $1 «соседом» с хэшами digest(seed) и digest(seed+1).
func neighbourCode(seed byte) string {
	return fmt.Sprintf(`INSERT INTO telegram.bind_codes (room_id, long_hash, short_hash, title, expires_at)
		VALUES ($1, '\x%x', '\x%x', 'Дота', now() + interval '10 minutes')`, digest(seed), digest(seed+1))
}

func TestIssueAndCancelReadCommitted(t *testing.T) {
	// Выдача и отмена ждут замка встречи, а под ним должны видеть то, что успел записать сосед, — каждая команда со
	// свежим снимком (READ COMMITTED). Базу с другим уровнем по умолчанию (REPEATABLE READ: снимок — до замка) это не
	// ломает: уровень транзакции задан явно. Сосед — транзакция теста, что держит замок встречи и пишет свой код.
	_, address := migratedAt(t)
	var database string
	scan(t, address, "SELECT current_database()", nil, &database)
	run(t, address, "ALTER DATABASE "+database+" SET default_transaction_isolation = 'repeatable read'")
	s := open(t, address)
	ctx := t.Context()
	var level string
	scan(t, address, "SHOW default_transaction_isolation", nil, &level)
	if level != "repeatable read" {
		t.Fatalf("уровень по умолчанию %q", level)
	}
	const lockSQL = "SELECT pg_advisory_xact_lock(hashtext('cord-telegram-bind-code'), hashtext($1))"
	// neighbour — сосед держит замок встречи, пока вызов службы call не встанет на нём, и пишет sql; вызов доходит
	// после фиксации соседа.
	neighbour := func(call func() error, statements ...string) error {
		t.Helper()
		tx, err := connect(t, address).Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, lockSQL, roomDota); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- call() }()
		waitsForLock(t, address)
		for _, sql := range statements {
			if _, err := tx.Exec(ctx, sql, roomDota); err != nil {
				t.Fatalf("%s: %v", sql, err)
			}
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-done:
			return err
		case <-time.After(20 * time.Second):
			t.Fatal("вызов службы не дошёл за 20 с")
			return nil
		}
	}

	// Пока выдача ждала, сосед выдал встрече свой код: он отменён, живым остаётся выданный выдачей.
	var issued store.BindCode
	err := neighbour(func() error {
		var err error
		issued, err = s.IssueCode(ctx, roomDota, "Дота", digest(1), digest(2), codeTTL)
		return err
	}, neighbourCode(5))
	if err != nil {
		t.Fatalf("выдача после соседа: %v", err)
	}
	if live, found, err := s.LiveCode(ctx, roomDota); err != nil || !found || live != issued {
		t.Fatalf("LiveCode = %+v, %v, %v; ждали %+v", live, found, err, issued)
	}
	if _, live, found := lookup(t, s, digest(5), true); !found || live {
		t.Fatalf("код соседа: жив %v, найден %v; ждали отменённым", live, found)
	}

	// Пока отмена ждала, сосед заменил код встречи своим: отмена гасит и его.
	err = neighbour(func() error { return s.CancelCode(ctx, roomDota) }, `UPDATE telegram.bind_codes
		SET canceled_at = now() WHERE room_id = $1 AND used_at IS NULL AND canceled_at IS NULL`, neighbourCode(7))
	if err != nil {
		t.Fatalf("отмена после соседа: %v", err)
	}
	if code, found, err := s.LiveCode(ctx, roomDota); err != nil || found {
		t.Fatalf("после отмены жив код %+v (%v)", code, err)
	}
}

func TestCodeByHashExpired(t *testing.T) {
	// Истёкший код в учёте есть, но не жив: LiveCode его не видит, привязки по нему нет. Из нескольких строк с одним
	// хэшем (уникальность — только среди живых) поиск берёт самую свежую (Ruling 14).
	s, address := migratedAt(t)
	ctx := t.Context()
	if _, _, found := lookup(t, s, digest(1), true); found {
		t.Fatal("код в пустом учёте найден")
	}
	code := issueCode(t, s, roomDota, "Дота", 1, 2)
	// Длинный и короткий хэш — разные столбцы: короткий по длинному не находится.
	if _, _, found := lookup(t, s, digest(2), true); found {
		t.Fatal("короткий хэш найден как длинный")
	}
	run(t, address, "UPDATE telegram.bind_codes SET expires_at = now() - interval '1 second' WHERE id = $1", code.ID)
	for _, long := range []bool{true, false} {
		hash := digest(2)
		if long {
			hash = digest(1)
		}
		got, live, found := lookup(t, s, hash, long)
		if !found || live || got.ID != code.ID || got.RoomID != roomDota || got.Title != "Дота" {
			t.Fatalf("истёкший код (длинный %v): %+v, жив %v, найден %v", long, got, live, found)
		}
	}
	if _, found, err := s.LiveCode(ctx, roomDota); err != nil || found {
		t.Fatalf("LiveCode истёкшего: %v, %v", found, err)
	}
	place, _, _ := s.EnsurePlace(ctx, -100, 0)
	if _, err := s.BindByCode(ctx, code.ID, byCode(place.ID), unrevoked()); !errors.Is(err, store.ErrCodeSpent) {
		t.Fatalf("привязка истёкшим кодом: %v, ждали ErrCodeSpent", err)
	}
	if got := activeBindings(t, address, roomDota); got != 0 || codeUsed(t, address, code.ID) {
		t.Fatalf("истёкший код привязал встречу (%d) или отмечен использованным", got)
	}

	// Истёкший, но не отменённый код держит свой хэш до чистки: другой встрече тот же хэш — столкновение, а новая
	// выдача той же встрече его отменяет.
	if _, err := s.IssueCode(ctx, roomQuake, "Квейк", digest(3), digest(2), codeTTL); !errors.Is(err,
		store.ErrCodeClash) {
		t.Fatalf("хэш истёкшего кода у другой встречи: %v, ждали ErrCodeClash", err)
	}
	if err := s.CancelCode(ctx, roomDota); err != nil {
		t.Fatal(err)
	}

	// Тот же хэш у новой встречи: найдена она, живая; её отменили — найдена она же, мёртвая.
	fresh := issueCode(t, s, roomQuake, "Квейк", 3, 2)
	if got, live, found := lookup(t, s, digest(2), false); !found || !live || got != fresh {
		t.Fatalf("свежий код с прежним хэшем: %+v, жив %v, найден %v; ждали %+v", got, live, found, fresh)
	}
	if err := s.CancelCode(ctx, roomQuake); err != nil {
		t.Fatal(err)
	}
	if got, live, found := lookup(t, s, digest(2), false); !found || live || got.ID != fresh.ID {
		t.Fatalf("отменённый свежий код: %+v, жив %v, найден %v", got, live, found)
	}
}

func TestBurnCode(t *testing.T) {
	// Гашение кода из команды в беседе (итоговая проверка 4б-1, C-1): гаснет только живой код с этим хэшем — длинным
	// или коротким, своим столбцом, — а не живой код его встречи. Погашенный не привязывает; повтор, отменённый,
	// использованный, истёкший и незнакомый хэш — false, и в учёте ничего не меняется.
	s, address := migratedAt(t)
	ctx := t.Context()
	burn := func(hash []byte, long bool) bool {
		t.Helper()
		burned, err := s.BurnCode(ctx, hash, long)
		if err != nil {
			t.Fatalf("BurnCode: %v", err)
		}
		return burned
	}
	canceled := func(id int64) bool {
		t.Helper()
		var canceled bool
		scan(t, address, "SELECT canceled_at IS NOT NULL FROM telegram.bind_codes WHERE id = $1", []any{id}, &canceled)
		return canceled
	}

	// Длинный хэш: код погашен и не привязывает; повтор — false.
	dota := issueCode(t, s, roomDota, "Дота", 1, 2)
	if !burn(digest(1), true) {
		t.Fatal("живой код по длинному хэшу не погашен")
	}
	if _, live, found := lookup(t, s, digest(1), true); !found || live || !canceled(dota.ID) {
		t.Fatalf("погашенный код: жив %v, найден %v, отменён %v", live, found, canceled(dota.ID))
	}
	if burn(digest(1), true) {
		t.Fatal("погашенный код погашен второй раз")
	}
	place, _, _ := s.EnsurePlace(ctx, -100, 0)
	if _, err := s.BindByCode(ctx, dota.ID, byCode(place.ID), unrevoked()); !errors.Is(err, store.ErrCodeSpent) {
		t.Fatalf("привязка погашенным кодом: %v, ждали ErrCodeSpent", err)
	}

	// Короткий хэш — свой столбец: хэш не того столбца кода не гасит.
	short := issueCode(t, s, roomDota, "Дота", 3, 4)
	if burn(digest(3), false) || burn(digest(4), true) || canceled(short.ID) {
		t.Fatal("хэш не того столбца погасил код")
	}
	if !burn(digest(4), false) || !canceled(short.ID) {
		t.Fatal("живой код по короткому хэшу не погашен")
	}

	// Прежний код встречи (его отменило «Обновить код») гасится впустую: живой код той же встречи — другой, он не
	// тронут. Не тронут и живой код другой встречи.
	issueCode(t, s, roomQuake, "Квейк", 5, 6)
	fresh := issueCode(t, s, roomQuake, "Квейк", 7, 8)
	chess := issueCode(t, s, roomChess, "Шахматы", 9, 10)
	if burn(digest(5), true) || burn(digest(6), false) {
		t.Fatal("отменённый прежний код погашен")
	}
	if live, found, err := s.LiveCode(ctx, roomQuake); err != nil || !found || live != fresh {
		t.Fatalf("живой код той же встречи: %+v, %v, %v; ждали %+v", live, found, err, fresh)
	}
	if !burn(digest(7), true) {
		t.Fatal("живой код встречи не погашен")
	}
	if live, found, err := s.LiveCode(ctx, roomChess); err != nil || !found || live != chess {
		t.Fatalf("живой код другой встречи: %+v, %v, %v; ждали %+v", live, found, err, chess)
	}

	// Использованный код не гасится: отмена не ложится поверх использования. Истёкший — не жив: тоже false.
	movie := issueCode(t, s, roomMovie, "Кино", 11, 12)
	if _, err := s.BindByCode(ctx, movie.ID, byCode(place.ID), unrevoked()); err != nil {
		t.Fatalf("BindByCode: %v", err)
	}
	if burn(digest(11), true) || burn(digest(12), false) || !codeUsed(t, address, movie.ID) || canceled(movie.ID) {
		t.Fatal("использованный код погашен")
	}
	run(t, address, "UPDATE telegram.bind_codes SET expires_at = now() - interval '1 second' WHERE id = $1", chess.ID)
	if burn(digest(9), true) || canceled(chess.ID) {
		t.Fatal("истёкший код погашен")
	}

	// Незнакомый хэш — false; негодный — ошибка программы.
	if burn(digest(99), true) || burn(digest(99), false) {
		t.Fatal("незнакомый хэш что-то погасил")
	}
	if _, err := s.BurnCode(ctx, digest(1)[:31], true); err == nil {
		t.Fatal("хэш 31 байт: ждали ошибку")
	}
}

func TestBindByCodeOnce(t *testing.T) {
	// Код работает один раз: привязка заведена, код использован; второй вызов — ErrCodeSpent, привязка одна. Встреча,
	// уже привязанная, второго места не получает и новым кодом — ErrRoomBound, а код остаётся живым.
	s, address := migratedAt(t)
	ctx := t.Context()
	general, _, _ := s.EnsurePlace(ctx, -100, 0)
	topic, _, _ := s.EnsurePlace(ctx, -100, 7)
	code := issueCode(t, s, roomDota, "Старое", 1, 2)

	ask := byCode(general.ID)
	ask.Title = "ДОТА"
	bound, err := s.BindByCode(ctx, code.ID, ask, unrevoked())
	if err != nil {
		t.Fatalf("BindByCode: %v", err)
	}
	if bound.ID == 0 || bound.PlaceID != general.ID || bound.RoomID != roomDota || bound.Title != "ДОТА" ||
		bound.PriorTitle != "Старое" || bound.Method != store.BoundCode || bound.BoundBy != annaID ||
		time.Since(bound.BoundAt) > time.Minute {
		t.Fatalf("привязка кодом %+v", bound)
	}
	if got, found, err := s.ActiveBinding(ctx, general.ID); err != nil || !found || got != bound {
		t.Fatalf("ActiveBinding = %+v, %v, %v; ждали %+v", got, found, err, bound)
	}
	if got, found, err := s.RoomBinding(ctx, roomDota); err != nil || !found || got != bound {
		t.Fatalf("RoomBinding = %+v, %v, %v; ждали %+v", got, found, err, bound)
	}
	if _, live, _ := lookup(t, s, digest(1), true); live || !codeUsed(t, address, code.ID) {
		t.Fatal("код после привязки жив или не отмечен использованным")
	}
	if _, found, err := s.LiveCode(ctx, roomDota); err != nil || found {
		t.Fatalf("LiveCode после привязки: %v, %v", found, err)
	}

	for name, place := range map[string]string{"то же место": general.ID, "другое место": topic.ID} {
		if _, err := s.BindByCode(ctx, code.ID, byCode(place), unrevoked()); !errors.Is(err, store.ErrCodeSpent) {
			t.Fatalf("%s тем же кодом: %v, ждали ErrCodeSpent", name, err)
		}
	}
	if got := activeBindings(t, address, roomDota); got != 1 {
		t.Fatalf("действующих привязок встречи %d, ждали 1", got)
	}

	// Новый код уже привязанной встречи (выдан, пока шла привязка) — встреча второго места не получает.
	again := issueCode(t, s, roomDota, "ДОТА", 3, 4)
	if _, err := s.BindByCode(ctx, again.ID, byCode(topic.ID), unrevoked()); !errors.Is(err, store.ErrRoomBound) {
		t.Fatalf("привязанная встреча вторым местом: %v, ждали ErrRoomBound", err)
	}
	if _, live, _ := lookup(t, s, digest(3), true); !live {
		t.Fatal("код после отказа ErrRoomBound не жив")
	}
	// Так же и создание: встреча одна — место одно.
	if _, err := s.Bind(ctx, store.Binding{PlaceID: topic.ID, RoomID: roomDota, Title: "ДОТА",
		Method: store.BoundCreated, BoundBy: annaID}); !errors.Is(err, store.ErrRoomBound) {
		t.Fatalf("Bind привязанной встречи: %v, ждали ErrRoomBound", err)
	}

	// Код — не для «создана местом», а встреча кода — его, а не чужая.
	other := issueCode(t, s, roomQuake, "Квейк", 5, 6)
	created := byCode(topic.ID)
	created.Method = store.BoundCreated
	if _, err := s.BindByCode(ctx, other.ID, created, unrevoked()); err == nil {
		t.Fatal("привязка кодом со способом created")
	}
	foreign := byCode(topic.ID)
	foreign.RoomID = roomChess
	if _, err := s.BindByCode(ctx, other.ID, foreign, unrevoked()); err == nil || errors.Is(err, store.ErrCodeSpent) {
		t.Fatalf("привязка чужой встречи кодом: %v, ждали ошибку", err)
	}
	if _, live, _ := lookup(t, s, digest(5), true); !live {
		t.Fatal("код после отказа не жив")
	}
	// Способы кода — все четыре.
	for _, method := range []string{store.BoundQR, store.BoundCamera, store.BoundStartgroup} {
		place, _, _ := s.EnsurePlace(ctx, -300, int64(len(method)))
		room := "room-" + method
		code := issueCode(t, s, room, "Встреча", byte(len(method)+40), byte(len(method)+80))
		ask := byCode(place.ID)
		ask.Method = method
		if b, err := s.BindByCode(ctx, code.ID, ask, unrevoked()); err != nil || b.Method != method || b.RoomID != room ||
			b.Title != "Встреча" {
			t.Fatalf("способ %s: %+v, %v", method, b, err)
		}
	}
}

func TestBindByCodeTwoPlacesAtOnce(t *testing.T) {
	// Review Focus 1: два админа двух бесед разом предъявили один код — привязано одно место. Обе привязки ждут на
	// строке кода (её держит третья транзакция), затем идут по очереди: вторая видит код использованным.
	address := storetest.Database(t)
	stores := []*store.Store{open(t, address), open(t, address)}
	if err := stores[0].Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	s := stores[0]
	ctx := t.Context()
	first, _, _ := s.EnsurePlace(ctx, -100, 0)
	second, _, _ := s.EnsurePlace(ctx, -200, 0)
	code := issueCode(t, s, roomDota, "Дота", 1, 2)

	conn := connect(t, address)
	for _, sql := range []string{"BEGIN", "SELECT 1 FROM telegram.bind_codes WHERE id = $1 FOR UPDATE"} {
		if pg := exec(t, conn, sql, argsFor(sql, code.ID)...); pg != "" {
			t.Fatalf("%s: %s", sql, pg)
		}
	}
	places := []string{first.ID, second.ID}
	done := make([]chan error, len(stores))
	for i, s := range stores {
		done[i] = make(chan error, 1)
		go func() {
			_, err := s.BindByCode(ctx, code.ID, byCode(places[i]), unrevoked())
			done[i] <- err
		}()
	}
	waitsForLocks(t, address, 2)
	if pg := exec(t, conn, "COMMIT"); pg != "" {
		t.Fatalf("COMMIT: %s", pg)
	}
	var won, lost int
	for i := range stores {
		err := finished(t, "привязка", done[i])
		switch {
		case err == nil:
			won++
		case errors.Is(err, store.ErrCodeSpent), errors.Is(err, store.ErrRoomBound):
			lost++
		default:
			t.Fatalf("привязка %d: %v", i+1, err)
		}
	}
	if won != 1 || lost != 1 {
		t.Fatalf("удачных привязок %d, отказов %d; ждали 1 и 1", won, lost)
	}
	if got := activeBindings(t, address, roomDota); got != 1 {
		t.Fatalf("действующих привязок встречи %d, ждали 1", got)
	}

	// И без чужого замка: разом, много раз — всегда одна привязка.
	for round := range 5 {
		room := "room-race-" + string(rune('a'+round))
		a, _, _ := s.EnsurePlace(ctx, -1000-int64(round), 0)
		b, _, _ := s.EnsurePlace(ctx, -2000-int64(round), 0)
		code := issueCode(t, s, room, "Гонка", byte(100+round), byte(150+round))
		start := make(chan struct{})
		errs := make([]error, 2)
		var wg sync.WaitGroup
		for i, place := range []string{a.ID, b.ID} {
			wg.Go(func() {
				<-start
				_, errs[i] = stores[i].BindByCode(ctx, code.ID, byCode(place), unrevoked())
			})
		}
		close(start)
		wg.Wait()
		ok := 0
		for _, err := range errs {
			if err == nil {
				ok++
			} else if !errors.Is(err, store.ErrCodeSpent) && !errors.Is(err, store.ErrRoomBound) {
				t.Fatalf("круг %d: %v", round, err)
			}
		}
		if ok != 1 || activeBindings(t, address, room) != 1 {
			t.Fatalf("круг %d: удачных %d, действующих привязок %d; ждали по одной", round, ok,
				activeBindings(t, address, room))
		}
	}
}

// argsFor — параметры команды теста: у команды с $1 — id, у прочих — никаких.
func argsFor(sql string, id int64) []any {
	if strings.Contains(sql, "$1") {
		return []any{id}
	}
	return nil
}

func TestBindByCodePlaceTaken(t *testing.T) {
	// У места уже есть встреча — ErrBound, и код остаётся живым: его можно предъявить в другом месте.
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, _ := s.EnsurePlace(ctx, -100, 0)
	if _, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: roomQuake, Title: "Квейк",
		Method: store.BoundCreated, BoundBy: borisID}); err != nil {
		t.Fatal(err)
	}
	code := issueCode(t, s, roomDota, "Дота", 1, 2)
	if _, err := s.BindByCode(ctx, code.ID, byCode(place.ID), unrevoked()); !errors.Is(err, store.ErrBound) {
		t.Fatalf("привязка в занятое место: %v, ждали ErrBound", err)
	}
	if _, live, _ := lookup(t, s, digest(1), true); !live || codeUsed(t, address, code.ID) {
		t.Fatal("код после ErrBound не жив")
	}
	if got := activeBindings(t, address, roomDota); got != 0 {
		t.Fatalf("встреча кода привязана (%d)", got)
	}
	free, _, _ := s.EnsurePlace(ctx, -200, 0)
	if _, err := s.BindByCode(ctx, code.ID, byCode(free.ID), unrevoked()); err != nil {
		t.Fatalf("тот же код в свободном месте: %v", err)
	}
	// Место занято, и встреча уже у другого места: база проверяет сперва место — ErrBound, а не ErrRoomBound. Ответ
	// службы не держится за этот порядок (оба — отказ без привязки), тест его только называет.
	again := issueCode(t, s, roomDota, "Дота", 3, 4)
	if _, err := s.BindByCode(ctx, again.ID, byCode(place.ID), unrevoked()); !errors.Is(err, store.ErrBound) {
		t.Fatalf("занятое место и привязанная встреча: %v, ждали ErrBound", err)
	}
	if _, live, _ := lookup(t, s, digest(3), true); !live {
		t.Fatal("код после двойного отказа не жив")
	}
}

func TestBindByCodeRevokedIssue(t *testing.T) {
	// Админ удалил свои данные, пока шла привязка: доказательство выдано до отзыва — ErrRevoked, ни привязки, ни
	// отметки кода (проверка отзыва — последней командой той же транзакции).
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, _ := s.EnsurePlace(ctx, -100, 0)
	code := issueCode(t, s, roomDota, "Дота", 1, 2)
	before := time.Now().Truncate(time.Microsecond)
	if err := s.Revoke(ctx, annaKey, before); err != nil {
		t.Fatal(err)
	}
	_, err := s.BindByCode(ctx, code.ID, byCode(place.ID), store.Issue{UserKey: annaKey, At: before.Add(-time.Minute)})
	if !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("привязка по отозванному: %v, ждали ErrRevoked", err)
	}
	if got := activeBindings(t, address, roomDota); got != 0 {
		t.Fatalf("отозванное привязало встречу (%d)", got)
	}
	if codeUsed(t, address, code.ID) {
		t.Fatal("отозванное отметило код использованным")
	}
	// Ключ не той длины — ошибка программы.
	if _, err := s.BindByCode(ctx, code.ID, byCode(place.ID), store.Issue{UserKey: annaKey[:16], At: time.Now()}); err ==
		nil || errors.Is(err, store.ErrRevoked) {
		t.Fatalf("короткий ключ: %v, ждали ошибку", err)
	}
	// Выдано после отзыва — привязка идёт.
	if _, err := s.BindByCode(ctx, code.ID, byCode(place.ID),
		store.Issue{UserKey: annaKey, At: before.Add(time.Second)}); err != nil {
		t.Fatalf("после отзыва: %v", err)
	}
}

func TestUnbindReturnsPriorTitle(t *testing.T) {
	// Отвязка отдаёт снятую привязку целиком: по прежнему названию встреча называется снова. Снять можно только ту
	// встречу, что привязана сейчас; повтор — false; причина — из списка.
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, _ := s.EnsurePlace(ctx, -100, 0)
	code := issueCode(t, s, roomDota, "Вечерняя дота", 1, 2)
	ask := byCode(place.ID)
	ask.Title = "ДОТА"
	bound, err := s.BindByCode(ctx, code.ID, ask, unrevoked())
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Unbind(ctx, place.ID, roomDota, "просто так"); err == nil {
		t.Fatal("отвязка с неизвестной причиной")
	}
	if _, unbound, err := s.Unbind(ctx, place.ID, roomQuake, store.RevokedAdmin); err != nil || unbound {
		t.Fatalf("отвязка чужой встречи: %v, %v", unbound, err)
	}
	got, unbound, err := s.Unbind(ctx, place.ID, roomDota, store.RevokedAdmin)
	if err != nil || !unbound || got != bound || got.PriorTitle != "Вечерняя дота" {
		t.Fatalf("Unbind = %+v, %v, %v; ждали %+v", got, unbound, err, bound)
	}
	var reason string
	scan(t, address, "SELECT revoke_reason FROM telegram.bindings WHERE id = $1", []any{bound.ID}, &reason)
	if reason != store.RevokedAdmin {
		t.Fatalf("причина %q, ждали %s", reason, store.RevokedAdmin)
	}
	if _, unbound, err := s.Unbind(ctx, place.ID, roomDota, store.RevokedAdmin); err != nil || unbound {
		t.Fatalf("повторная отвязка: %v, %v", unbound, err)
	}
	if _, found, err := s.RoomBinding(ctx, roomDota); err != nil || found {
		t.Fatalf("RoomBinding после отвязки: %v, %v", found, err)
	}
	// Встреча, созданная местом, прежнего названия не имеет.
	created, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: roomQuake, Title: "Квейк",
		Method: store.BoundCreated, BoundBy: annaID})
	if err != nil || created.PriorTitle != "" || created.BoundAt.IsZero() {
		t.Fatalf("Bind = %+v, %v", created, err)
	}
	if got, unbound, err := s.Unbind(ctx, place.ID, roomQuake, store.RevokedReplaced); err != nil || !unbound ||
		got != created {
		t.Fatalf("отвязка созданной: %+v, %v, %v", got, unbound, err)
	}
	for _, reason := range []string{store.RevokedOwner, store.RevokedBotRemoved, store.RevokedPlaceGone,
		store.RevokedCoreFailed, store.RevokedRoomGone} {
		if _, unbound, err := s.Unbind(ctx, place.ID, roomQuake, reason); err != nil || unbound {
			t.Fatalf("причина %s: %v, %v", reason, unbound, err)
		}
	}
}

func TestRevokeGoneBindings(t *testing.T) {
	// Бот ушёл из беседы — её привязки сняты с причиной bot_removed; ушла тема живой беседы (форум выключили) —
	// place_gone. Живые места и чужие беседы целы; повтор — пусто.
	s, address := migratedAt(t)
	ctx := t.Context()
	bind := func(place store.Place, room string) store.Binding {
		t.Helper()
		b, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: room, Title: "Встреча",
			Method: store.BoundCreated, BoundBy: annaID})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for _, chat := range []int64{-100, -200} {
		if err := s.UpsertChat(ctx, store.Chat{ID: chat, Type: "supergroup", IsForum: true,
			Status: store.ChatActive}); err != nil {
			t.Fatal(err)
		}
	}
	general, _, _ := s.EnsurePlace(ctx, -100, 0)
	topic, _, _ := s.EnsurePlace(ctx, -100, 7)
	left, _, _ := s.EnsurePlace(ctx, -200, 0)
	leftTopic, _, _ := s.EnsurePlace(ctx, -200, 9)
	keep := bind(general, roomDota)
	gone := bind(topic, roomQuake)
	removed := bind(left, roomChess)
	removedTopic := bind(leftTopic, roomMovie)

	if list, err := s.RevokeGoneBindings(ctx, -100); err != nil || len(list) != 0 {
		t.Fatalf("живая беседа без ушедших мест: %+v, %v", list, err)
	}
	if err := s.MarkTopicPlacesGone(ctx, -100); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkChatLeft(ctx, -200); err != nil {
		t.Fatal(err)
	}
	list, err := s.RevokeGoneBindings(ctx, -100)
	if err != nil || len(list) != 1 || list[0] != gone {
		t.Fatalf("ушедшая тема: %+v, %v; ждали %+v", list, err, gone)
	}
	list, err = s.RevokeGoneBindings(ctx, -200)
	if err != nil || !slices.Equal(list, []store.Binding{removed, removedTopic}) {
		t.Fatalf("ушедшая беседа: %+v, %v; ждали %+v", list, err, []store.Binding{removed, removedTopic})
	}
	for id, want := range map[int64]string{gone.ID: store.RevokedPlaceGone, removed.ID: store.RevokedBotRemoved,
		removedTopic.ID: store.RevokedBotRemoved} {
		var reason string
		scan(t, address, "SELECT revoke_reason FROM telegram.bindings WHERE id = $1", []any{id}, &reason)
		if reason != want {
			t.Errorf("привязка %d: причина %q, ждали %s", id, reason, want)
		}
	}
	if got, found, err := s.ActiveBinding(ctx, general.ID); err != nil || !found || got != keep {
		t.Fatalf("живое место: %+v, %v, %v", got, found, err)
	}
	for _, chat := range []int64{-100, -200} {
		if list, err := s.RevokeGoneBindings(ctx, chat); err != nil || len(list) != 0 {
			t.Fatalf("повтор для %d: %+v, %v", chat, list, err)
		}
	}
	// Беседа «ушла» без отметки мест (состояние поставили напрямую) — её живые места тоже сняты, причина — бот ушёл.
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "supergroup", Status: store.ChatLeft}); err != nil {
		t.Fatal(err)
	}
	list, err = s.RevokeGoneBindings(ctx, -100)
	if err != nil || len(list) != 1 || list[0] != keep {
		t.Fatalf("беседа left с живым местом: %+v, %v", list, err)
	}
	all, err := s.ActiveBindings(ctx)
	if err != nil || len(all) != 0 {
		t.Fatalf("ActiveBindings после всех снятий: %+v, %v", all, err)
	}
}

func TestRoomsUnboundSince(t *testing.T) {
	// Сверка флагов ядра: встречи, чьи привязки сняты после since и действующей нет, — им пора снять флаги.
	// Привязанная снова (другим местом) — не в списке; снятая давно — тоже.
	s, address := migratedAt(t)
	ctx := t.Context()
	places := make([]store.Place, 5)
	for i := range places {
		places[i], _, _ = s.EnsurePlace(ctx, -100, int64(i))
	}
	bind := func(place store.Place, room string) store.Binding {
		t.Helper()
		b, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: room, Title: "Встреча",
			Method: store.BoundCreated, BoundBy: annaID})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	unbind := func(place store.Place, room string) {
		t.Helper()
		if _, ok, err := s.Unbind(ctx, place.ID, room, store.RevokedAdmin); err != nil || !ok {
			t.Fatalf("Unbind: %v, %v", ok, err)
		}
	}
	since := time.Now().Add(-time.Hour)
	bind(places[0], roomDota)
	unbind(places[0], roomDota) // снята недавно — в списке
	bind(places[1], roomQuake)
	unbind(places[1], roomQuake)
	bind(places[1], roomQuake) // привязана снова — нет
	bind(places[2], roomChess)
	unbind(places[2], roomChess)
	run(t, address, "UPDATE telegram.bindings SET revoked_at = now() - interval '2 hours' WHERE room_id = $1",
		roomChess) // снята давно — нет
	active := bind(places[3], roomMovie) // действует — нет

	rooms, err := s.RoomsUnboundSince(ctx, since)
	if err != nil || !slices.Equal(rooms, []string{roomDota}) {
		t.Fatalf("RoomsUnboundSince = %v, %v; ждали [%s]", rooms, err, roomDota)
	}
	all, err := s.ActiveBindings(ctx)
	if err != nil || len(all) != 2 || all[1] != active || all[0].RoomID != roomQuake {
		t.Fatalf("ActiveBindings = %+v, %v", all, err)
	}
	if rooms, err := s.RoomsUnboundSince(ctx, time.Now().Add(time.Minute)); err != nil || len(rooms) != 0 {
		t.Fatalf("с будущего: %v, %v", rooms, err)
	}
}

func TestChosenOnlyForAskedRequest(t *testing.T) {
	// Выбор беседы из лички: Telegram присылает выбранную беседу (chat_shared) с номером запроса — она пишется, только
	// если этот человек этот запрос и задавал, и не позже часа. Чужой номер, чужой человек, старый запрос — false.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	if err := s.Choose(ctx, annaID, 5); err != nil {
		t.Fatal(err)
	}
	if chat, ok, err := s.Choice(ctx, annaID, 5); err != nil || !ok || chat != 0 {
		t.Fatalf("до выбора Choice = %d, %v, %v; ждали 0, true", chat, ok, err)
	}
	for name, call := range map[string]func() (bool, error){
		"чужой номер":   func() (bool, error) { return s.Chosen(ctx, annaID, 6, -100) },
		"чужой человек": func() (bool, error) { return s.Chosen(ctx, borisID, 5, -100) },
		"незнакомый":    func() (bool, error) { return s.Chosen(ctx, 8000000099, 5, -100) },
	} {
		if wrote, err := call(); err != nil || wrote {
			t.Fatalf("%s: %v, %v", name, wrote, err)
		}
	}
	if _, ok, err := s.Choice(ctx, annaID, 6); err != nil || ok {
		t.Fatalf("Choice чужого номера: %v, %v", ok, err)
	}
	if _, ok, err := s.Choice(ctx, borisID, 5); err != nil || ok {
		t.Fatalf("Choice чужого человека: %v, %v", ok, err)
	}
	if count(t, address, "SELECT count(*) FROM telegram.chat_choices") != 1 {
		t.Fatal("Chosen завёл строку")
	}
	if wrote, err := s.Chosen(ctx, annaID, 5, -100); err != nil || !wrote {
		t.Fatalf("Chosen: %v, %v", wrote, err)
	}
	if chat, ok, err := s.Choice(ctx, annaID, 5); err != nil || !ok || chat != -100 {
		t.Fatalf("Choice = %d, %v, %v; ждали -100", chat, ok, err)
	}
	// Выбрал снова (та же кнопка) — последний выбор.
	if wrote, err := s.Chosen(ctx, annaID, 5, -200); err != nil || !wrote {
		t.Fatalf("второй выбор: %v, %v", wrote, err)
	}
	if chat, _, _ := s.Choice(ctx, annaID, 5); chat != -200 {
		t.Fatalf("после второго выбора %d", chat)
	}
	// Тот же номер запроса заново — выбор сброшен.
	if err := s.Choose(ctx, annaID, 5); err != nil {
		t.Fatal(err)
	}
	if chat, ok, _ := s.Choice(ctx, annaID, 5); !ok || chat != 0 {
		t.Fatalf("после нового запроса Choice = %d, %v", chat, ok)
	}
	// Запросу больше часа — ни записи, ни ответа.
	run(t, address, "UPDATE telegram.chat_choices SET created_at = now() - interval '61 minutes'")
	if wrote, err := s.Chosen(ctx, annaID, 5, -100); err != nil || wrote {
		t.Fatalf("Chosen старого запроса: %v, %v", wrote, err)
	}
	if _, ok, err := s.Choice(ctx, annaID, 5); err != nil || ok {
		t.Fatalf("Choice старого запроса: %v, %v", ok, err)
	}
	// Негодные номера — ошибка; незнакомый человек — ошибка базы (выбор — только своего человека).
	if err := s.Choose(ctx, annaID, 0); err == nil {
		t.Fatal("запрос 0 заведён")
	}
	if err := s.Choose(ctx, annaID, -1); err == nil {
		t.Fatal("запрос -1 заведён")
	}
	if err := s.Choose(ctx, 8000000099, 7); err == nil {
		t.Fatal("выбор незнакомого человека заведён")
	}
	// Человек удалил данные — его выборы ушли с ним.
	if err := s.Choose(ctx, borisID, 8); err != nil {
		t.Fatal(err)
	}
	if err := s.Erase(ctx, borisID, borisKey, time.Now); err != nil {
		t.Fatal(err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.chat_choices WHERE user_id = $1", borisID); got != 0 {
		t.Fatalf("выборы стёртого человека остались (%d)", got)
	}
}

func TestPruneBinding(t *testing.T) {
	// Чистка: коды — через сутки после выдачи (до того неверный ввод отличается от устаревшего), выборы беседы — через
	// час. Свежее не трогается.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	old := issueCode(t, s, roomDota, "Дота", 1, 2)
	fresh := issueCode(t, s, roomQuake, "Квейк", 3, 4)
	run(t, address, "UPDATE telegram.bind_codes SET created_at = now() - interval '25 hours' WHERE id = $1", old.ID)
	run(t, address, "UPDATE telegram.bind_codes SET created_at = now() - interval '23 hours' WHERE id = $1", fresh.ID)
	for request := int32(1); request <= 2; request++ {
		if err := s.Choose(ctx, annaID, request); err != nil {
			t.Fatal(err)
		}
	}
	run(t, address, "UPDATE telegram.chat_choices SET created_at = now() - interval '61 minutes' WHERE request_id = 1")
	run(t, address, "UPDATE telegram.chat_choices SET created_at = now() - interval '59 minutes' WHERE request_id = 2")

	if err := s.PruneBinding(ctx, time.Now()); err != nil {
		t.Fatalf("PruneBinding: %v", err)
	}
	if _, _, found := lookup(t, s, digest(1), true); found {
		t.Fatal("код старше суток остался")
	}
	if _, _, found := lookup(t, s, digest(3), true); !found {
		t.Fatal("код моложе суток стёрт")
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.chat_choices WHERE request_id = 1"); got != 0 {
		t.Fatal("выбор старше часа остался")
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.chat_choices WHERE request_id = 2"); got != 1 {
		t.Fatal("выбор моложе часа стёрт")
	}
	// Часы чистки — службы: через сутки от «сейчас» стирается и свежее.
	if err := s.PruneBinding(ctx, time.Now().Add(store.CodeKeep)); err != nil {
		t.Fatal(err)
	}
	if count(t, address, "SELECT count(*) FROM telegram.bind_codes")+
		count(t, address, "SELECT count(*) FROM telegram.chat_choices") != 0 {
		t.Fatal("через сутки что-то осталось")
	}
	if store.CodeKeep != 24*time.Hour || store.ChoiceKeep != time.Hour {
		t.Fatalf("сроки: коды %v, выборы %v", store.CodeKeep, store.ChoiceKeep)
	}
}

func TestDoorTopic(t *testing.T) {
	// Дверь темы без встречи помнит, какое имя темы назвала (Ruling 22 шага 4а): SetDoor и SetDoorText его пишут,
	// потерянная дверь и ожившее место — без него.
	s, _ := migratedAt(t)
	ctx := t.Context()
	place, _, _ := s.EnsurePlace(ctx, -100, 7)
	if place.DoorTopic != "" {
		t.Fatalf("у нового места дверь называет тему %q", place.DoorTopic)
	}
	if err := s.SetDoor(ctx, place.ID, store.Door{MessageID: 42, Topic: "DOTA"}); err != nil {
		t.Fatal(err)
	}
	if p := mustPlace(t, s, place.ID); p.DoorTopic != "DOTA" || p.DoorTitle != "" {
		t.Fatalf("после SetDoor: %+v", p)
	}
	// Правка чужой двери этой не трогает; своей — пишет и встречу, и имя темы.
	if err := s.SetDoorText(ctx, place.ID, 41, false, "", "Чужая"); err != nil {
		t.Fatal(err)
	}
	if p := mustPlace(t, s, place.ID); p.DoorTopic != "DOTA" {
		t.Fatalf("правка чужой двери: %+v", p)
	}
	if err := s.SetDoorText(ctx, place.ID, 42, false, "Планёрка", ""); err != nil {
		t.Fatal(err)
	}
	if p := mustPlace(t, s, place.ID); p.DoorTopic != "" || p.DoorTitle != "Планёрка" {
		t.Fatalf("дверь со встречей: %+v", p)
	}
	if err := s.SetDoorText(ctx, place.ID, 42, true, "", "DOTA 2"); err != nil {
		t.Fatal(err)
	}
	if p := mustPlace(t, s, place.ID); p.DoorTopic != "DOTA 2" || p.DoorTitle != "" || !p.DoorHint {
		t.Fatalf("дверь после переименования темы: %+v", p)
	}
	if err := s.MarkDoorLost(ctx, place.ID, 42); err != nil {
		t.Fatal(err)
	}
	if p := mustPlace(t, s, place.ID); p.DoorTopic != "" || !p.DoorLost {
		t.Fatalf("потерянная дверь: %+v", p)
	}
	if err := s.SetDoor(ctx, place.ID, store.Door{MessageID: 43, Topic: "DOTA"}); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatal(err)
	}
	if revived, _, err := s.EnsurePlace(ctx, -100, 7); err != nil || revived.DoorTopic != "" ||
		revived.DoorMessageID != 0 {
		t.Fatalf("ожившее место: %+v, %v", revived, err)
	}
}
