package store_test

import (
	"bytes"
	"errors"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Ключи отзыва тестов: HMAC номера человека — 32 байта.
var (
	annaKey  = bytes.Repeat([]byte{0x07}, 32)
	borisKey = bytes.Repeat([]byte{0x09}, 32)
)

// revoked — отозвано ли выданное в момент issued.
func revoked(t *testing.T, s *store.Store, key []byte, issued time.Time) bool {
	t.Helper()
	yes, err := s.Revoked(t.Context(), key, issued)
	if err != nil {
		t.Fatalf("Revoked: %v", err)
	}
	return yes
}

// deadlockDetected — код Postgres «взаимная блокировка»: транзакцию сняли, чтобы разорвать круг ожидания.
const deadlockDetected = "40P01"

// at — часы, что всегда показывают moment.
func at(moment time.Time) func() time.Time {
	return func() time.Time { return moment }
}

// waitsForLock ждёт, пока какой-нибудь запрос в базе теста не встанет на замке: в тестах это вызов службы, которому
// дорогу закрыла транзакция теста.
func waitsForLock(t *testing.T, address string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		if count(t, address, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`) > 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("ни один запрос не встал на замке за 20 с")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestRevocation(t *testing.T) {
	// Отзыв — «всё, что выдано до момента before, недействительно»: сессия и initData старше него не принимаются.
	if store.RevocationKeep != 8*24*time.Hour {
		t.Fatalf("RevocationKeep = %s, ждали 8 суток (потолок сессии — 7)", store.RevocationKeep)
	}
	s, address := migratedAt(t)
	ctx := t.Context()
	// Postgres хранит время до микросекунды.
	before := time.Now().Truncate(time.Microsecond)
	if revoked(t, s, annaKey, before.Add(-time.Hour)) {
		t.Fatal("отзыва ещё нет, а сессия отозвана")
	}
	if err := s.Revoke(ctx, annaKey, before); err != nil {
		t.Fatalf("Revoke: %v", err)
	}
	for name, c := range map[string]struct {
		key    []byte
		issued time.Time
		want   bool
	}{
		"выдано за секунду до":   {annaKey, before.Add(-time.Second), true},
		"выдано в тот же миг":    {annaKey, before, true},
		"выдано секундой позже":  {annaKey, before.Add(time.Second), false},
		"чужой ключ, выдано до":  {borisKey, before.Add(-time.Hour), false},
		"чужой ключ, тот же миг": {borisKey, before, false},
	} {
		if got := revoked(t, s, c.key, c.issued); got != c.want {
			t.Errorf("%s: отозвано — %v, ждали %v", name, got, c.want)
		}
	}
	// Повтор с ранним временем отзыв назад не двигает, с поздним — двигает вперёд.
	if err := s.Revoke(ctx, annaKey, before.Add(-time.Hour)); err != nil {
		t.Fatalf("повторный Revoke: %v", err)
	}
	if !revoked(t, s, annaKey, before) {
		t.Fatal("повторный отзыв с ранним временем сдвинул его назад")
	}
	if err := s.Revoke(ctx, annaKey, before.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if !revoked(t, s, annaKey, before.Add(30*time.Second)) || revoked(t, s, annaKey, before.Add(2*time.Minute)) {
		t.Fatal("поздний отзыв не сдвинул время вперёд ровно до себя")
	}
	// Ключ — ровно 32 байта: иной — ошибка без записи и без ключа в тексте.
	for _, key := range [][]byte{nil, annaKey[:31], append(bytes.Clone(annaKey), 1)} {
		err := s.Revoke(ctx, key, before)
		if err == nil || strings.Contains(err.Error(), "0707") {
			t.Fatalf("Revoke с ключом %d байт: %v; ждали отказ без ключа в тексте", len(key), err)
		}
	}

	// Чистка снимает отзывы старше срока: сессий, что они отзывали, уже не бывает.
	old := before.Add(-9 * 24 * time.Hour)
	if err := s.Revoke(ctx, borisKey, old); err != nil {
		t.Fatal(err)
	}
	if err := s.PruneRevocations(ctx, before.Add(-store.RevocationKeep)); err != nil {
		t.Fatalf("PruneRevocations: %v", err)
	}
	if revoked(t, s, borisKey, old) {
		t.Fatal("отзыв девятидневной давности не вычищен")
	}
	if !revoked(t, s, annaKey, before) {
		t.Fatal("свежий отзыв вычищен")
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.revocations"); got != 1 {
		t.Fatalf("строк отзыва %d, ждали одну", got)
	}
}

func TestEraseRemovesPersonAndRevokes(t *testing.T) {
	// Review Focus 3, «Удалить мои данные»: человека, его посещений, друзей (в обе стороны) и картинок больше нет,
	// прежние сессии отозваны; остаётся только его номер без имени в привязках и у бесед.
	s, address := migratedAt(t)
	ctx := t.Context()
	was := identified(t, s, store.Person{UserID: annaID, FirstName: "Анна", Username: "anna"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	identified(t, s, store.Person{UserID: veraID, FirstName: "Вера"})
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "group", Title: "Беседа", Status: store.ChatActive,
		AddedBy: annaID}); err != nil {
		t.Fatal(err)
	}
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: "room-1", Title: "Встреча",
		Method: store.BoundCreated, BoundBy: annaID}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{annaID, borisID} {
		if err := s.Visit(ctx, id, place.ID, unrevoked()); err != nil {
			t.Fatal(err)
		}
	}
	met(t, s, annaID, borisID, veraID)
	met(t, s, borisID, veraID)
	if err := s.SetInvisible(ctx, annaID, true); err != nil {
		t.Fatal(err)
	}
	profile(t, s, annaID)
	replaced := put(t, s, store.MediaPerson, personRef, "AQADanna", "image/jpeg", jpeg)
	own := put(t, s, store.MediaPerson, personRef, store.MediaOwn+"1", "image/webp", webp)
	neighbour := put(t, s, store.MediaPerson, strconv.FormatInt(borisID, 10), "AQADboris", "image/jpeg", jpeg)
	chat := put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)

	now := time.Now().Truncate(time.Microsecond)
	if err := s.Erase(ctx, annaID, annaKey, at(now)); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if _, found, err := s.Person(ctx, annaID); err != nil || found {
		t.Fatalf("человек после стирания: найден — %v, %v", found, err)
	}
	for name, sql := range map[string]string{
		"посещений": "SELECT count(*) FROM telegram.visits WHERE user_id = $1",
		"друзей":    "SELECT count(*) FROM telegram.friends WHERE user_id = $1 OR friend_id = $1",
		"картинок":  "SELECT count(*) FROM telegram.media WHERE kind = 'person' AND ref = ($1::bigint)::text",
	} {
		if got := count(t, address, sql, annaID); got != 0 {
			t.Errorf("%s стёртого осталось %d", name, got)
		}
	}
	for name, key := range map[string]string{"заменённая": replaced, "своя": own} {
		if _, _, found := served(t, s, key); found {
			t.Errorf("картинка стёртого (%s) ещё отдаётся", name)
		}
	}
	for name, key := range map[string]string{"соседа": neighbour, "беседы": chat} {
		if _, _, found := served(t, s, key); !found {
			t.Errorf("стёрта чужая картинка — %s", name)
		}
	}
	if !revoked(t, s, annaKey, now) || revoked(t, s, annaKey, now.Add(time.Second)) {
		t.Fatal("отзыв: ждали «всё, что выдано до стирания», и не позже")
	}
	if revoked(t, s, borisKey, now.Add(-time.Hour)) {
		t.Fatal("отозван чужой ключ")
	}
	// Чужое на месте: посещение и пара соседей, а номер стёртого — в привязке и у беседы, без имени.
	if got := count(t, address, "SELECT count(*) FROM telegram.visits"); got != 1 {
		t.Errorf("посещений осталось %d, ждали одно — соседа", got)
	}
	if got := friendIDs(t, s, borisID); len(got) != 1 || got[0] != veraID {
		t.Errorf("друзья соседа %v, ждали одного — без стёртого", got)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.bindings WHERE bound_by = $1", annaID); got != 1 {
		t.Errorf("привязок со стёртым %d, ждали прежнюю одну", got)
	}
	if chat := mustChat(t, s, -100); chat.AddedBy != annaID {
		t.Errorf("добавивший бота у беседы %d, ждали прежнего", chat.AddedBy)
	}

	// Открыв Cord заново, он — новый человек: другая личность, не «Невидимка», без друзей и картинки.
	again := identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	if bytes.Equal(again, was) {
		t.Fatal("после стирания личность прежняя: ядро узнало бы участника")
	}
	if p := profile(t, s, annaID); p.Invisible || p.Picture != (store.MediaMark{}) || p.Username != "" {
		t.Fatalf("новый человек: %+v; ждали чистый профиль", p)
	}
	if got := friendIDs(t, s, annaID); len(got) != 0 {
		t.Fatalf("у нового человека друзья %v", got)
	}
}

func TestEraseUnknownPersonStillRevokes(t *testing.T) {
	// Человека в учёте уже нет (второе нажатие, второе устройство) — отзыв всё равно записан, и назад он не идёт.
	s, address := migratedAt(t)
	ctx := t.Context()
	now := time.Now().Truncate(time.Microsecond)
	if err := s.Erase(ctx, annaID, annaKey, at(now)); err != nil {
		t.Fatalf("Erase незнакомца: %v", err)
	}
	if !revoked(t, s, annaKey, now) {
		t.Fatal("отзыв не записан")
	}
	if err := s.Erase(ctx, annaID, annaKey, at(now.Add(-time.Hour))); err != nil {
		t.Fatalf("повторный Erase: %v", err)
	}
	if !revoked(t, s, annaKey, now) {
		t.Fatal("повторное стирание сдвинуло отзыв назад")
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.revocations"); got != 1 {
		t.Fatalf("строк отзыва %d, ждали одну", got)
	}
	// Ключ не 32 байта — отказ, и человек не стёрт: без отзыва его прежние сессии жили бы дальше.
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	if err := s.Erase(ctx, borisID, borisKey[:16], at(now)); err == nil {
		t.Fatal("Erase с коротким ключом прошёл")
	}
	if _, found, err := s.Person(ctx, borisID); err != nil || !found {
		t.Fatalf("после отказа человек: найден — %v, %v; ждали на месте", found, err)
	}
}

func TestEraseWaitsForPictureInFlight(t *testing.T) {
	// Запись картинки человека в полёте держит его строку: стирание ждёт её конца и уносит и эту картинку — строки
	// без владельца не остаётся.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	conn := connect(t, address)
	for _, sql := range []string{
		"BEGIN",
		"SELECT 1 FROM telegram.people WHERE user_id = 8000000002 FOR KEY SHARE",
		`INSERT INTO telegram.media (key, kind, ref, stamp, content_type, bytes)
			VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'person', '8000000002', 'AQADflight', 'image/jpeg', '\xFFD8FF')`,
	} {
		if code := exec(t, conn, sql); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	done := make(chan error, 1)
	go func() { done <- s.Erase(ctx, annaID, annaKey, time.Now) }()
	waitsForLock(t, address)
	select {
	case err := <-done:
		t.Fatalf("стирание не дождалось записи картинки: %v", err)
	default:
	}
	if code := exec(t, conn, "COMMIT"); code != "" {
		t.Fatalf("COMMIT: %s", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Erase: %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("стирание не закончилось за 20 с")
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.media"); got != 0 {
		t.Fatalf("после стирания картинок %d, ждали 0", got)
	}
	if _, found, err := s.Person(ctx, annaID); err != nil || found {
		t.Fatalf("человек после стирания: найден — %v, %v", found, err)
	}
}

func TestPutMediaWaitsForErase(t *testing.T) {
	// Стирание в полёте держит строку человека: запись его картинки ждёт и получает отказ без записи.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	conn := connect(t, address)
	for _, sql := range []string{
		"BEGIN",
		"SELECT 1 FROM telegram.people WHERE user_id = 8000000002 FOR UPDATE",
		"DELETE FROM telegram.people WHERE user_id = 8000000002",
	} {
		if code := exec(t, conn, sql); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	type result struct {
		key string
		err error
	}
	done := make(chan result, 1)
	go func() {
		key, err := s.PutMedia(ctx, store.Media{Kind: store.MediaPerson, Ref: personRef, Stamp: "AQADflight",
			ContentType: "image/jpeg", Bytes: jpeg})
		done <- result{key, err}
	}()
	waitsForLock(t, address)
	select {
	case got := <-done:
		t.Fatalf("запись картинки не дождалась стирания: %q, %v", got.key, got.err)
	default:
	}
	if code := exec(t, conn, "COMMIT"); code != "" {
		t.Fatalf("COMMIT: %s", code)
	}
	select {
	case got := <-done:
		if !errors.Is(got.err, store.ErrNoPerson) || got.key != "" {
			t.Fatalf("PutMedia стёртому = %q, %v; ждали ErrNoPerson", got.key, got.err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("запись картинки не закончилась за 20 с")
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.media"); got != 0 {
		t.Fatalf("после отказа картинок %d, ждали 0", got)
	}
}

func TestEraseRace(t *testing.T) {
	// Добыча кладёт фото, а человек стирает данные — разом, с двух процессов службы: кто бы ни успел первым, картинки
	// без владельца не остаётся.
	address := migratedAddress(t)
	stores := []*store.Store{open(t, address), open(t, address)}
	for i := range 40 {
		id := int64(8000001000 + i)
		ref := strconv.FormatInt(id, 10)
		identified(t, stores[0], store.Person{UserID: id, FirstName: "Человек"})
		start := make(chan struct{})
		var putErr, eraseErr error
		var wg sync.WaitGroup
		wg.Go(func() {
			<-start
			_, putErr = stores[0].PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: ref,
				Stamp: "AQADtelegram", ContentType: "image/jpeg", Bytes: jpeg})
		})
		wg.Go(func() {
			<-start
			eraseErr = stores[1].Erase(t.Context(), id, annaKey, time.Now)
		})
		close(start)
		wg.Wait()
		if eraseErr != nil {
			t.Fatalf("круг %d: Erase: %v", i+1, eraseErr)
		}
		if putErr != nil && !errors.Is(putErr, store.ErrNoPerson) {
			t.Fatalf("круг %d: PutMedia: %v; ждали удачу или ErrNoPerson", i+1, putErr)
		}
		if got := count(t, address, "SELECT count(*) FROM telegram.media WHERE ref = $1", ref); got != 0 {
			t.Fatalf("круг %d: у стёртого осталось картинок: %d", i+1, got)
		}
	}
}

func TestEraseRetriesAfterDeadlock(t *testing.T) {
	// Стирание столкнулось с чужой транзакцией до взаимной блокировки (чистка картинок, пара друзей на пределе).
	// Postgres снимает одну из двух, и какую — решают сроки: deadlock_timeout отсчитывается от начала ожидания каждой,
	// а круг замыкается, когда сосед встаёт в очередь. Тест принимает оба исхода — сняли стирание (оно повторяется
	// само) или соседа — и проверяет итог: «Удалить мои данные» не кончилось ошибкой, человека и его картинок нет.
	// Что стирание, снятое Postgres, повторяется, без сроков проверяет TestEraseRetriesItsDeadlockVictim.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	key := put(t, s, store.MediaPerson, personRef, "AQADanna", "image/jpeg", jpeg)
	conn := connect(t, address)
	if code := exec(t, conn, "BEGIN"); code != "" {
		t.Fatalf("BEGIN: %s", code)
	}
	// Сосед держит картинку человека…
	if code := exec(t, conn, "SELECT 1 FROM telegram.media WHERE key = $1 FOR UPDATE", key); code != "" {
		t.Fatalf("замок картинки: %s", code)
	}
	done := make(chan error, 1)
	go func() { done <- s.Erase(ctx, annaID, annaKey, time.Now) }()
	// …стирание взяло строку человека и ждёт картинку…
	waitsForLock(t, address)
	// …а сосед теперь ждёт строку человека: круг.
	switch code := exec(t, conn, "SELECT 1 FROM telegram.people WHERE user_id = 8000000002 FOR KEY SHARE"); code {
	case "":
		// Сняли стирание: сосед прошёл, а стирание повторится, когда он закончит.
		t.Log("Postgres снял стирание")
		if code := exec(t, conn, "COMMIT"); code != "" {
			t.Fatalf("COMMIT: %s", code)
		}
	case deadlockDetected:
		// Сняли соседа: его замки уходят с откатом, и стирание идёт дальше без повтора.
		t.Log("Postgres снял соседа")
		if code := exec(t, conn, "ROLLBACK"); code != "" {
			t.Fatalf("ROLLBACK: %s", code)
		}
	default:
		t.Fatalf("сосед: код %q, ждали удачу или взаимную блокировку", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Erase после взаимной блокировки: %v; ждали удачу", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("стирание не закончилось за 30 с")
	}
	if _, found, err := s.Person(ctx, annaID); err != nil || found {
		t.Fatalf("человек после стирания: найден — %v, %v", found, err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.media"); got != 0 {
		t.Fatalf("после стирания картинок %d, ждали 0", got)
	}
}

func TestEraseRetriesItsDeadlockVictim(t *testing.T) {
	// Postgres снял транзакцию стирания как жертву взаимной блокировки (40P01) — Erase повторяет её сам. Блокировка
	// здесь — без сроков: запись отзыва в первой попытке отвечает 40P01 (триггер теста; счётчик — последовательность,
	// её откат транзакции не возвращает), во второй проходит.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	put(t, s, store.MediaPerson, personRef, "AQADanna", "image/jpeg", jpeg)
	run(t, address, "CREATE SEQUENCE telegram.erase_attempts")
	run(t, address, `CREATE FUNCTION telegram.deadlock_once() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF nextval('telegram.erase_attempts') = 1 THEN
				RAISE EXCEPTION 'взаимная блокировка (тест)' USING ERRCODE = '40P01';
			END IF;
			RETURN NEW;
		END $$`)
	run(t, address, `CREATE TRIGGER deadlock_once BEFORE INSERT ON telegram.revocations
		FOR EACH ROW EXECUTE FUNCTION telegram.deadlock_once()`)

	now := time.Now().Truncate(time.Microsecond)
	if err := s.Erase(ctx, annaID, annaKey, at(now)); err != nil {
		t.Fatalf("Erase, снятый как жертва взаимной блокировки: %v; ждали повтор и удачу", err)
	}
	if got := count(t, address, "SELECT last_value FROM telegram.erase_attempts"); got < 2 {
		t.Fatalf("записей отзыва %d; ждали повтор транзакции", got)
	}
	if _, found, err := s.Person(ctx, annaID); err != nil || found {
		t.Fatalf("человек после стирания: найден — %v, %v", found, err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.media"); got != 0 {
		t.Fatalf("после стирания картинок %d, ждали 0", got)
	}
	if !revoked(t, s, annaKey, now) {
		t.Fatal("отзыв не записан")
	}
}

func TestEraseRevokesAgainAfterCommit(t *testing.T) {
	// Ruling 24 (1): стирание ждёт чужую запись (картинка в полёте держит строку человека), а второе устройство тем
	// временем получает сессию — позже момента, с которым стирание началось. После фиксации Erase пишет отзыв ещё
	// раз по часам службы: выданное до фиксации отозвано, выданное после — нет.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	start := time.Now().Truncate(time.Microsecond)
	var elapsed atomic.Int64
	clock := func() time.Time { return start.Add(time.Duration(elapsed.Load())) }
	conn := connect(t, address)
	for _, sql := range []string{"BEGIN", "SELECT 1 FROM telegram.people WHERE user_id = 8000000002 FOR KEY SHARE"} {
		if code := exec(t, conn, sql); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	done := make(chan error, 1)
	go func() { done <- s.Erase(ctx, annaID, annaKey, clock) }()
	waitsForLock(t, address)
	// Стирание ждёт: на втором устройстве выдана сессия, потом прошла ещё минута.
	elapsed.Store(int64(time.Minute))
	issued := clock()
	elapsed.Store(int64(2 * time.Minute))
	if code := exec(t, conn, "COMMIT"); code != "" {
		t.Fatalf("COMMIT: %s", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Erase: %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("стирание не закончилось за 20 с")
	}
	if !revoked(t, s, annaKey, start) {
		t.Fatal("выданное до начала стирания не отозвано")
	}
	if !revoked(t, s, annaKey, issued) {
		t.Fatal("сессия, выданная, пока стирание шло, не отозвана")
	}
	if revoked(t, s, annaKey, start.Add(3*time.Minute)) {
		t.Fatal("отозвана сессия, выданная после стирания: открывший Cord заново — новый человек")
	}
}

func TestEraseOfUnknownOnlyRevokes(t *testing.T) {
	// Ruling 24 (2): человека в учёте нет (второе нажатие, второе устройство) — Erase пишет только отзыв и ничего не
	// стирает. Тот, кто завёлся заново, пока шло такое стирание (открыл Cord ещё раз), — уже новый человек, и
	// стирание, не нашедшее никого, его не уносит.
	s, address := migratedAt(t)
	ctx := t.Context()
	conn := connect(t, address)
	// Отзыв того же ключа в полёте (повтор с другого устройства) держит стирание после его поиска человека…
	if code := exec(t, conn, "BEGIN"); code != "" {
		t.Fatalf("BEGIN: %s", code)
	}
	if code := exec(t, conn, "INSERT INTO telegram.revocations (user_key, before) VALUES ($1, now())",
		annaKey); code != "" {
		t.Fatalf("отзыв в полёте: %s", code)
	}
	now := time.Now().Truncate(time.Microsecond)
	done := make(chan error, 1)
	go func() { done <- s.Erase(ctx, annaID, annaKey, at(now)) }()
	waitsForLock(t, address)
	// …а человек тем временем открыл Cord заново.
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	if code := exec(t, conn, "ROLLBACK"); code != "" {
		t.Fatalf("ROLLBACK: %s", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Erase незнакомца: %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("стирание не закончилось за 20 с")
	}
	if _, found, err := s.Person(ctx, annaID); err != nil || !found {
		t.Fatalf("заведённый заново человек: найден — %v, %v; стирание, не нашедшее никого, его унесло", found, err)
	}
	if !revoked(t, s, annaKey, now) {
		t.Fatal("отзыв не записан")
	}
}
