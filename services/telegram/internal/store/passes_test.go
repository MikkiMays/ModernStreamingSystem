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

// Гостевые пропуски (шаг 4б, волна 2): выдача под суточными пределами, забор первым устройством, конец пропуска,
// «Удалить мои данные» выдавшего и уборка.

// Суточные пределы выдачи, как у службы.
const (
	perMember  = 10
	perMeeting = 50
)

// passID — номер пропуска n в тестах: 16 знаков base64url.
func passID(n int) string { return fmt.Sprintf("pass-%011d", n) }

// tokenOf — хэш пропуска n в тестах: 32 байта (у службы — SHA-256 пропуска).
func tokenOf(n int) []byte {
	return append(bytes.Repeat([]byte{0xA0}, 28), byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
}

// guestOf — личность (или хэш ключа) гостя n в тестах: 32 байта.
func guestOf(n int) []byte {
	return append(bytes.Repeat([]byte{0xB0}, 28), byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
}

// boundPlace — беседа chatID с местом и встречей room, привязанной Анной; ответ — привязка.
func boundPlace(t *testing.T, s *store.Store, chatID int64, room string) store.Binding {
	t.Helper()
	ctx := t.Context()
	if err := s.UpsertChat(ctx, store.Chat{ID: chatID, Type: "supergroup", Title: "Беседа", Status: store.ChatActive,
		AddedBy: annaID}); err != nil {
		t.Fatal(err)
	}
	place, _, err := s.EnsurePlace(ctx, chatID, 0)
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: room, Title: "Встреча", Method: store.BoundCreated,
		BoundBy: annaID})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// issuePass выдаёт пропуск n привязке b от имени человека by; отказ роняет тест.
func issuePass(t *testing.T, s *store.Store, b store.Binding, by int64, n int) store.Pass {
	t.Helper()
	p, err := tryPass(t, s, b, by, n)
	if err != nil {
		t.Fatalf("IssuePass %d: %v", n, err)
	}
	return p
}

// tryPass — выдача пропуска n привязке b от имени by с её отказом.
func tryPass(t *testing.T, s *store.Store, b store.Binding, by int64, n int) (store.Pass, error) {
	t.Helper()
	return s.IssuePass(t.Context(), store.Pass{ID: passID(n), TokenHash: tokenOf(n), BindingID: b.ID, IssuedBy: by,
		Inviter: "Анна Смирнова"}, perMember, perMeeting, unrevoked())
}

// mustPass — пропуск n из учёта; его нет — тест падает.
func mustPass(t *testing.T, s *store.Store, n int) store.Pass {
	t.Helper()
	p, found, err := s.PassByID(t.Context(), passID(n))
	if err != nil || !found {
		t.Fatalf("PassByID(%d) = %v, %v; ждали пропуск", n, found, err)
	}
	return p
}

// aged сдвигает выдачу пропуска n (и срок первого входа) в прошлое на ago.
func aged(t *testing.T, address string, n int, ago time.Duration) {
	t.Helper()
	run(t, address, `UPDATE telegram.passes SET issued_at = issued_at - $2::bigint * interval '1 microsecond',
		expires_at = expires_at - $2::bigint * interval '1 microsecond' WHERE id = $1`, passID(n), ago.Microseconds())
}

// crowd — n человек с личностями (номера с 8200000000): выдающие пропуски.
func crowd(t *testing.T, s *store.Store, n int) []int64 {
	t.Helper()
	ids := make([]int64, n)
	for i := range n {
		ids[i] = 8200000000 + int64(i)
		identified(t, s, store.Person{UserID: ids[i], FirstName: "Участник"})
	}
	return ids
}

func TestPassesMigration(t *testing.T) {
	// 0011 только добавляет: прежние привязки живут как были, а таблица пропусков держит то, на что опирается учёт, —
	// номер по образцу, хэши и личность ровно по 32 байта, один пропуск на хэш и на личность, привязку из учёта.
	address := storetest.Database(t)
	s := open(t, address)
	ctx := t.Context()
	if err := s.MigrateUpTo(ctx, 10); err != nil {
		t.Fatal(err)
	}
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if kept, found, err := s.ActiveBinding(ctx, b.PlaceID); err != nil || !found || kept.ID != b.ID ||
		kept.RoomID != roomDota {
		t.Fatalf("прежняя привязка после 0011: %+v, %v, %v", kept, found, err)
	}
	for name, want := range map[string]string{
		"passes_issuer":    "USING btree (binding_id, issued_by, issued_at DESC)",
		"passes_binding":   "USING btree (binding_id, issued_at DESC)",
		"passes_issued_by": "USING btree (issued_by)",
	} {
		var definition string
		scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = $1",
			[]any{name}, &definition)
		if !strings.HasSuffix(definition, want) {
			t.Errorf("индекс %s: %q, ждали на %s", name, definition, want)
		}
	}
	conn := connect(t, address)
	insert := `INSERT INTO telegram.passes (id, token_hash, binding_id, issued_by, inviter, expires_at)
		VALUES ($1, $2, $3, 1, 'Анна', now())`
	for _, id := range []string{"", "short", "pass-0000000000!", "pass-000000000001x"} {
		if code := exec(t, conn, insert, id, tokenOf(1), b.ID); code != checkViolation {
			t.Fatalf("номер %q: код %q, ждали %s", id, code, checkViolation)
		}
	}
	for _, size := range []int{0, 16, 31, 33} {
		if code := exec(t, conn, insert, passID(1), make([]byte, size), b.ID); code != checkViolation {
			t.Fatalf("хэш пропуска %d байт: код %q, ждали %s", size, code, checkViolation)
		}
	}
	if code := exec(t, conn, insert, passID(1), tokenOf(1), b.ID+100); code != foreignKey {
		t.Fatalf("пропуск привязки, которой нет: код %q, ждали %s", code, foreignKey)
	}
	if code := exec(t, conn, insert, passID(1), tokenOf(1), b.ID); code != "" {
		t.Fatalf("пропуск: %s", code)
	}
	if code := exec(t, conn, insert, passID(2), tokenOf(1), b.ID); code != uniqueViolation {
		t.Fatalf("тот же хэш у второго пропуска: код %q, ждали %s", code, uniqueViolation)
	}
	// Забран — только целиком: личность, хэш ключа и время разом; вход — только у забранного; причина — у законченного.
	const where = " WHERE id = $1 AND $2::bytea IS NOT NULL"
	for name, set := range map[string]string{
		"личность без забора":   "identity = $2",
		"забор без ключа":       "identity = $2, claimed_at = now()",
		"вход без забора":       "entered_at = now()",
		"конец без причины":     "ended_at = now()",
		"причина без конца":     "end_reason = 'revoked'",
		"личность не 32 байта":  "identity = substring($2::bytea from 1 for 31), key_hash = $2, claimed_at = now()",
		"хэш ключа не 32 байта": "identity = $2, key_hash = substring($2::bytea from 1 for 31), claimed_at = now()",
	} {
		if code := exec(t, conn, "UPDATE telegram.passes SET "+set+where, passID(1), guestOf(1)); code !=
			checkViolation {
			t.Errorf("%s: код %q, ждали %s", name, code, checkViolation)
		}
	}
	if code := exec(t, conn, insert, passID(2), tokenOf(2), b.ID); code != "" {
		t.Fatalf("второй пропуск: %s", code)
	}
	claim := "UPDATE telegram.passes SET identity = $2, key_hash = $2, claimed_at = now() WHERE id = $1"
	if code := exec(t, conn, claim, passID(1), guestOf(1)); code != "" {
		t.Fatalf("забор: %s", code)
	}
	if code := exec(t, conn, claim, passID(2), guestOf(1)); code != uniqueViolation {
		t.Fatalf("та же личность у второго пропуска: код %q, ждали %s", code, uniqueViolation)
	}
}

func TestIssuePassDayLimits(t *testing.T) {
	// Review Focus 5: 11-й пропуск участника и 51-й пропуск встречи за сутки — отказ с Retry-After; в счёт идут и
	// законченные пропуски (отозвать и выдать заново — не обход), а чужая привязка и пропуски старше суток — нет.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	other := boundPlace(t, s, -200, roomQuake)

	first := issuePass(t, s, b, annaID, 1)
	if first.ID != passID(1) || !bytes.Equal(first.TokenHash, tokenOf(1)) || first.BindingID != b.ID ||
		first.IssuedBy != annaID || first.Inviter != "Анна Смирнова" || first.Claimed() || first.Ended() ||
		first.PlaceID != b.PlaceID || first.RoomID != roomDota || !first.Bound || first.Overdue {
		t.Fatalf("выданный пропуск %+v", first)
	}
	if life := first.ExpiresAt.Sub(first.IssuedAt); life != store.PassLife {
		t.Fatalf("срок первого входа %v, ждали %v", life, store.PassLife)
	}
	if left := time.Until(first.ExpiresAt); left < store.PassLife-time.Minute || left > store.PassLife+time.Minute {
		t.Fatalf("пропуск живёт ещё %v, ждали около %v", left, store.PassLife)
	}
	for n := 2; n <= perMember; n++ {
		issuePass(t, s, b, annaID, n)
	}
	// Отзыв места не освобождает: законченный пропуск остаётся в счёте суток.
	if _, ended, err := s.EndPass(ctx, passID(1), store.PassRevoked); err != nil || !ended {
		t.Fatalf("EndPass: %v, %v", ended, err)
	}
	// Самому старому из десяти — 23 часа: место освободится через час.
	aged(t, address, 2, 23*time.Hour)
	_, err := tryPass(t, s, b, annaID, 100)
	var limit store.ErrPassLimit
	if !errors.As(err, &limit) {
		t.Fatalf("11-й пропуск участника: %v, ждали ErrPassLimit", err)
	}
	if limit.RetryAfter < 50*time.Minute || limit.RetryAfter > 70*time.Minute {
		t.Fatalf("Retry-After 11-го: %v, ждали около часа — место освободит самый старый из десяти (ему 23 часа)",
			limit.RetryAfter)
	}
	if left, meeting, err := s.PassesLeft(ctx, b.ID, annaID, perMember, perMeeting); err != nil || left != 0 ||
		meeting != perMeeting-perMember {
		t.Fatalf("PassesLeft = %d, %d, %v; ждали 0 и %d", left, meeting, err, perMeeting-perMember)
	}
	// В другой привязке у того же человека — свой счёт (Ruling 30).
	issuePass(t, s, other, annaID, 101)
	// Пропуск старше суток из счёта выходит: место есть, и Retry-After считается от следующего.
	aged(t, address, 1, 25*time.Hour)
	issuePass(t, s, b, annaID, 102)
	aged(t, address, 2, 2*time.Hour)
	issuePass(t, s, b, annaID, 103)
	if _, err := tryPass(t, s, b, annaID, 104); !errors.As(err, &limit) {
		t.Fatalf("снова 11-й: %v", err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.passes WHERE id = $1", passID(104)); got != 0 {
		t.Fatal("отказанный пропуск записан")
	}

	// Встреча: остальные 40 выдают четверо других участников, 51-й — отказ любому, и тому, у кого свой счёт пуст.
	people := crowd(t, s, 5)
	n := 200
	for _, id := range people[:4] {
		for range perMember {
			n++
			issuePass(t, s, b, id, n)
		}
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.passes WHERE binding_id = $1 AND "+
		"issued_at > now() - interval '24 hours'", b.ID); got != perMeeting {
		t.Fatalf("пропусков встречи за сутки %d, ждали %d", got, perMeeting)
	}
	if _, err := tryPass(t, s, b, people[4], 300); !errors.As(err, &limit) || limit.RetryAfter <= 0 ||
		limit.RetryAfter > store.PassLife {
		t.Fatalf("51-й пропуск встречи: %v (%v), ждали ErrPassLimit", err, limit.RetryAfter)
	}
	if left, meeting, err := s.PassesLeft(ctx, b.ID, people[4], perMember, perMeeting); err != nil ||
		left != perMember || meeting != 0 {
		t.Fatalf("PassesLeft пятого = %d, %d, %v; ждали %d и 0", left, meeting, err, perMember)
	}
	// Другая встреча от предела этой не страдает.
	issuePass(t, s, other, people[4], 301)
}

func TestPassDayLimitsSurviveRestart(t *testing.T) {
	// Review Focus 5: счёт суточных пределов — в базе. Служба перезапустилась (новый Store над той же базой) —
	// 11-й пропуск участника и 51-й пропуск встречи по-прежнему отказ.
	address := storetest.Database(t)
	s := open(t, address)
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	people := crowd(t, s, 5)
	n := 0
	for _, id := range append([]int64{annaID}, people[:4]...) {
		for range perMember {
			n++
			issuePass(t, s, b, id, n)
		}
	}
	s.Close()

	restarted := open(t, address)
	if err := restarted.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	var limit store.ErrPassLimit
	if _, err := tryPass(t, restarted, b, annaID, 100); !errors.As(err, &limit) {
		t.Fatalf("11-й пропуск участника после перезапуска: %v, ждали ErrPassLimit", err)
	}
	if _, err := tryPass(t, restarted, b, people[4], 101); !errors.As(err, &limit) {
		t.Fatalf("51-й пропуск встречи после перезапуска: %v, ждали ErrPassLimit", err)
	}
}

func TestIssuePassAtOnceKeepsLimit(t *testing.T) {
	// Двадцать выдач одного участника разом: под замком строки привязки проходят ровно десять.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	const tries = 20
	start := make(chan struct{})
	errs := make([]error, tries)
	var wg sync.WaitGroup
	for i := range tries {
		wg.Go(func() {
			<-start
			_, errs[i] = tryPass(t, s, b, annaID, i+1)
		})
	}
	close(start)
	wg.Wait()
	issued := 0
	for i, err := range errs {
		var limit store.ErrPassLimit
		switch {
		case err == nil:
			issued++
		case !errors.As(err, &limit):
			t.Errorf("выдача %d: %v", i, err)
		}
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.passes"); issued != perMember || got != perMember {
		t.Fatalf("выдано %d, в учёте %d; ждали ровно %d", issued, got, perMember)
	}
}

func TestIssuePassRefusals(t *testing.T) {
	// Пропуск выдаётся только действующей привязке, только человеку из учёта и только по неотозванному доказательству;
	// отказ ничего не пишет.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	ask := store.Pass{ID: passID(1), TokenHash: tokenOf(1), BindingID: b.ID, IssuedBy: annaID, Inviter: "Анна"}

	now := time.Now()
	if err := s.Revoke(ctx, annaKey, now); err != nil {
		t.Fatal(err)
	}
	if _, err := s.IssuePass(ctx, ask, perMember, perMeeting, store.Issue{UserKey: annaKey,
		At: now.Add(-time.Minute)}); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("отозванное доказательство: %v, ждали ErrRevoked", err)
	}
	stranger := ask
	stranger.IssuedBy = 8999999999
	if _, err := s.IssuePass(ctx, stranger, perMember, perMeeting, unrevoked()); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("человека нет в учёте: %v, ждали ErrRevoked", err)
	}
	missing := ask
	missing.BindingID = b.ID + 100
	if _, err := s.IssuePass(ctx, missing, perMember, perMeeting, unrevoked()); !errors.Is(err, store.ErrPassBinding) {
		t.Fatalf("привязки нет: %v, ждали ErrPassBinding", err)
	}
	short := ask
	short.TokenHash = tokenOf(1)[:31]
	if _, err := s.IssuePass(ctx, short, perMember, perMeeting, unrevoked()); err == nil {
		t.Fatal("хэш 31 байт принят")
	}
	if _, err := s.IssuePass(ctx, ask, 0, perMeeting, unrevoked()); err == nil {
		t.Fatal("выдача без предела участника принята")
	}
	if _, found, err := s.Unbind(ctx, b.PlaceID, roomDota, store.RevokedAdmin); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	if _, err := s.IssuePass(ctx, ask, perMember, perMeeting, unrevoked()); !errors.Is(err, store.ErrPassBinding) {
		t.Fatalf("привязка снята: %v, ждали ErrPassBinding", err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.passes"); got != 0 {
		t.Fatalf("отказы записали %d пропусков", got)
	}
}

func TestIssuePassDuringEraseIsRefused(t *testing.T) {
	// «Удалить мои данные» идёт (строка человека под его замком), а выдача пропуска, прошедшая проверку отзыва раньше,
	// доходит до записи: она ждёт стирание на строке человека и отказывает — пропуска с именем стёртого не остаётся.
	s, address := migratedAt(t)
	anna := store.Person{UserID: annaID, FirstName: "Анна"}
	identified(t, s, anna)
	b := boundPlace(t, s, -100, roomDota)
	now := time.Now().Truncate(time.Microsecond)
	release, erased := heldErase(t, s, address, now)
	asked := make(chan error, 1)
	go func() {
		_, err := s.IssuePass(t.Context(), store.Pass{ID: passID(1), TokenHash: tokenOf(1), BindingID: b.ID,
			IssuedBy: annaID, Inviter: "Анна"}, perMember, perMeeting,
			store.Issue{UserKey: annaKey, At: now.Add(-time.Minute)})
		asked <- err
	}()
	// Стирание ждёт картинку, выдача — стирание.
	waitsForLocks(t, address, 2)
	release()
	if err := finished(t, "стирание", erased); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if err := finished(t, "выдача пропуска", asked); !errors.Is(err, store.ErrRevoked) {
		t.Fatalf("выдача, ждавшая стирание: %v; ждали ErrRevoked", err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.passes"); got != 0 {
		t.Fatalf("пропуск стёртого человека записан (%d)", got)
	}
}

func TestClaimPassOnce(t *testing.T) {
	// Review Focus 4: пропуск забирает первый — и только один: из двадцати устройств, нажавших разом, true получает
	// одно, и в учёте — его личность и хэш ключа, а имени нет (его пишет вход, принятый ядром, — Ruling 22).
	// Законченный, просроченный и пропуск снятой привязки не забрать.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	issuePass(t, s, b, annaID, 1)

	const devices = 20
	start := make(chan struct{})
	won := make([]bool, devices)
	errs := make([]error, devices)
	var wg sync.WaitGroup
	for i := range devices {
		wg.Go(func() {
			<-start
			won[i], errs[i] = s.ClaimPass(ctx, passID(1), guestOf(i+1), guestOf(1000+i))
		})
	}
	close(start)
	wg.Wait()
	winner := -1
	for i := range devices {
		if errs[i] != nil {
			t.Fatalf("ClaimPass %d: %v", i, errs[i])
		}
		if won[i] {
			if winner >= 0 {
				t.Fatalf("пропуск забрали двое: %d и %d", winner, i)
			}
			winner = i
		}
	}
	if winner < 0 {
		t.Fatal("пропуск не забрал никто")
	}
	p := mustPass(t, s, 1)
	if !p.Claimed() || !bytes.Equal(p.Identity, guestOf(winner+1)) || !bytes.Equal(p.KeyHash, guestOf(1000+winner)) ||
		p.GuestName != "" || !p.EnteredAt.IsZero() || p.Ended() {
		t.Fatalf("забранный пропуск %+v, победитель %d", p, winner)
	}
	if byToken, found, err := s.PassByToken(ctx, tokenOf(1)); err != nil || !found || byToken.ID != p.ID ||
		!bytes.Equal(byToken.Identity, p.Identity) {
		t.Fatalf("PassByToken = %+v, %v, %v", byToken, found, err)
	}
	if _, found, err := s.PassByToken(ctx, tokenOf(999)); err != nil || found {
		t.Fatalf("PassByToken незнакомого: %v, %v", found, err)
	}

	// Не забрать: законченный, просроченный, пропуск снятой привязки, незнакомый; личность и хэш — ровно 32 байта.
	issuePass(t, s, b, annaID, 2)
	if _, ended, err := s.EndPass(ctx, passID(2), store.PassRevoked); err != nil || !ended {
		t.Fatalf("EndPass: %v, %v", ended, err)
	}
	issuePass(t, s, b, annaID, 3)
	aged(t, address, 3, store.PassLife+time.Minute)
	if p := mustPass(t, s, 3); !p.Overdue {
		t.Fatalf("просроченный пропуск не Overdue: %+v", p)
	}
	other := boundPlace(t, s, -200, roomQuake)
	issuePass(t, s, other, annaID, 4)
	if _, found, err := s.Unbind(ctx, other.PlaceID, roomQuake, store.RevokedAdmin); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	if p := mustPass(t, s, 4); p.Bound {
		t.Fatalf("пропуск снятой привязки Bound: %+v", p)
	}
	for name, n := range map[string]int{"законченный": 2, "просроченный": 3, "снятой привязки": 4, "незнакомый": 99} {
		claimed, err := s.ClaimPass(ctx, passID(n), guestOf(50+n), guestOf(60+n))
		if err != nil || claimed {
			t.Errorf("%s пропуск: забран %v, %v", name, claimed, err)
		}
	}
	issuePass(t, s, b, annaID, 5)
	if _, err := s.ClaimPass(ctx, passID(5), guestOf(70)[:31], guestOf(71)); err == nil {
		t.Error("личность 31 байт принята")
	}
	if _, err := s.ClaimPass(ctx, passID(5), guestOf(70), guestOf(71)[:31]); err == nil {
		t.Error("хэш ключа 31 байт принят")
	}
}

func TestPassEnteredOnceAndEnded(t *testing.T) {
	// Время первого входа пишется один раз (по нему ядро узнаёт, что встреча с тех пор закрывалась), имя — последнее;
	// законченный и не забранный пропуск входа не записывает. Конец — один раз, с первой причиной.
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	issuePass(t, s, b, annaID, 1)
	first := time.Now().Add(-time.Hour).Truncate(time.Microsecond)
	if err := s.PassEntered(ctx, passID(1), first, "Олег"); !errors.Is(err, store.ErrPassEnded) {
		t.Fatalf("вход по не забранному пропуску: %v, ждали ErrPassEnded", err)
	}
	if claimed, err := s.ClaimPass(ctx, passID(1), guestOf(1), guestOf(2)); err != nil || !claimed {
		t.Fatalf("ClaimPass: %v, %v", claimed, err)
	}
	if p := mustPass(t, s, 1); p.GuestName != "" {
		t.Fatalf("забор записал имя %q: его пишет только вход", p.GuestName)
	}
	if err := s.PassEntered(ctx, passID(1), first, "Олег"); err != nil {
		t.Fatal(err)
	}
	if err := s.PassEntered(ctx, passID(1), first.Add(30*time.Minute), "Олег Петров"); err != nil {
		t.Fatal(err)
	}
	if p := mustPass(t, s, 1); !p.EnteredAt.Equal(first) || p.GuestName != "Олег Петров" || p.Overdue {
		t.Fatalf("после двух входов: вошёл %v (ждали %v), имя %q, просрочен %v", p.EnteredAt, first, p.GuestName,
			p.Overdue)
	}
	if _, _, err := s.EndPass(ctx, passID(1), "надоел"); err == nil {
		t.Fatal("причина не из списка принята")
	}
	ended, done, err := s.EndPass(ctx, passID(1), store.PassClosed)
	if err != nil || !done || ended.EndReason != store.PassClosed || !ended.Ended() ||
		!bytes.Equal(ended.Identity, guestOf(1)) || ended.RoomID != roomDota {
		t.Fatalf("EndPass = %+v, %v, %v", ended, done, err)
	}
	if _, again, err := s.EndPass(ctx, passID(1), store.PassRevoked); err != nil || again {
		t.Fatalf("второй конец: %v, %v; ждали «нечего»", again, err)
	}
	if p := mustPass(t, s, 1); p.EndReason != store.PassClosed {
		t.Fatalf("причина после второго конца %q, ждали прежнюю", p.EndReason)
	}
	if err := s.PassEntered(ctx, passID(1), time.Now(), "Олег"); !errors.Is(err, store.ErrPassEnded) {
		t.Fatalf("вход по законченному пропуску: %v, ждали ErrPassEnded", err)
	}
	if _, done, err := s.EndPass(ctx, passID(99), store.PassRevoked); err != nil || done {
		t.Fatalf("конец незнакомого: %v, %v", done, err)
	}
}

// listed — номера пропусков списка по порядку.
func listed(passes []store.Pass) []string {
	ids := make([]string, len(passes))
	for i, p := range passes {
		ids[i] = p.ID
	}
	return ids
}

func TestPassesListAndBindingEnd(t *testing.T) {
	// Список — действующие пропуски привязки, свежие первыми: участнику — свои, админу — все; законченных и просроченных
	// в нём нет, а забранный и вошедший остаётся и после срока первого входа. Отвязка гасит все пропуски привязки — и
	// забранные, — а чужой привязки не трогает.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	b := boundPlace(t, s, -100, roomDota)
	other := boundPlace(t, s, -200, roomQuake)
	for n, by := range map[int]int64{1: annaID, 2: borisID, 3: annaID, 4: annaID, 5: borisID} {
		issuePass(t, s, b, by, n)
		aged(t, address, n, time.Duration(10-n)*time.Minute)
	}
	issuePass(t, s, other, annaID, 6)
	// 1 — забран и вошёл сутки назад (жив и после срока), 3 — отозван, 4 — просрочен.
	if _, err := s.ClaimPass(ctx, passID(1), guestOf(1), guestOf(2)); err != nil {
		t.Fatal(err)
	}
	if err := s.PassEntered(ctx, passID(1), time.Now(), "Олег"); err != nil {
		t.Fatal(err)
	}
	aged(t, address, 1, store.PassLife+time.Hour)
	if _, _, err := s.EndPass(ctx, passID(3), store.PassRevoked); err != nil {
		t.Fatal(err)
	}
	aged(t, address, 4, store.PassLife+time.Hour)

	all, err := s.Passes(ctx, b.ID, borisID, true)
	if err != nil || !slices.Equal(listed(all), []string{passID(5), passID(2), passID(1)}) {
		t.Fatalf("все пропуски: %v, %v", listed(all), err)
	}
	if all[2].GuestName != "Олег" || !all[2].Claimed() || all[0].Claimed() {
		t.Fatalf("список: %+v", all)
	}
	mine, err := s.Passes(ctx, b.ID, annaID, false)
	if err != nil || !slices.Equal(listed(mine), []string{passID(1)}) {
		t.Fatalf("пропуски Анны: %v, %v", listed(mine), err)
	}
	if none, err := s.Passes(ctx, b.ID, veraID, false); err != nil || len(none) != 0 {
		t.Fatalf("пропуски Веры: %v, %v", listed(none), err)
	}

	if err := s.EndBindingPasses(ctx, b.ID, "надоели"); err == nil {
		t.Fatal("причина не из списка принята")
	}
	if err := s.EndBindingPasses(ctx, b.ID, store.PassUnbound); err != nil {
		t.Fatal(err)
	}
	for n, want := range map[int]string{1: store.PassUnbound, 2: store.PassUnbound, 3: store.PassRevoked,
		4: store.PassUnbound, 5: store.PassUnbound, 6: ""} {
		if p := mustPass(t, s, n); p.EndReason != want {
			t.Errorf("пропуск %d: причина %q, ждали %q", n, p.EndReason, want)
		}
	}
	if left, err := s.Passes(ctx, b.ID, annaID, true); err != nil || len(left) != 0 {
		t.Fatalf("после отвязки в списке %v, %v", listed(left), err)
	}
	// Больше PassListMax список не отдаёт.
	people := crowd(t, s, 6)
	n := 100
	for _, id := range people {
		for range perMember {
			n++
			if _, err := s.IssuePass(ctx, store.Pass{ID: passID(n), TokenHash: tokenOf(n), BindingID: other.ID,
				IssuedBy: id, Inviter: "Участник"}, perMember, 1000, unrevoked()); err != nil {
				t.Fatal(err)
			}
		}
	}
	if long, err := s.Passes(ctx, other.ID, annaID, true); err != nil || len(long) != store.PassListMax {
		t.Fatalf("длинный список: %d, %v; ждали %d", len(long), err, store.PassListMax)
	}
}

func TestEraseEndsUnclaimedAndDropsInviter(t *testing.T) {
	// «Удалить мои данные» выдавшего (Р15): пропуски, что он выдал и никто ещё не забрал, гаснут (`erased`); забранный
	// живёт дальше, но имя удалившего стёрто у всех его пропусков — и у законченных. Чужие пропуски не тронуты.
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	b := boundPlace(t, s, -100, roomDota)
	for n, by := range map[int]int64{1: annaID, 2: annaID, 3: annaID, 4: borisID} {
		issuePass(t, s, b, by, n)
	}
	if _, err := s.ClaimPass(ctx, passID(2), guestOf(1), guestOf(2)); err != nil {
		t.Fatal(err)
	}
	if err := s.PassEntered(ctx, passID(2), time.Now(), "Олег"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.EndPass(ctx, passID(3), store.PassRevoked); err != nil {
		t.Fatal(err)
	}
	if err := s.Erase(ctx, annaID, annaKey, time.Now); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	for n, want := range map[int]struct{ reason, inviter string }{
		1: {store.PassErased, ""}, 2: {"", ""}, 3: {store.PassRevoked, ""}, 4: {"", "Анна Смирнова"},
	} {
		p := mustPass(t, s, n)
		if p.EndReason != want.reason || p.Inviter != want.inviter {
			t.Errorf("пропуск %d: причина %q, имя %q; ждали %q и %q", n, p.EndReason, p.Inviter, want.reason,
				want.inviter)
		}
	}
	if p := mustPass(t, s, 2); !p.Claimed() || p.GuestName != "Олег" || p.IssuedBy != annaID {
		t.Fatalf("забранный пропуск после стирания: %+v", p)
	}
	// Погашенный не забрать; повторное «Удалить» (человека уже нет) ничего не ломает.
	if claimed, err := s.ClaimPass(ctx, passID(1), guestOf(3), guestOf(4)); err != nil || claimed {
		t.Fatalf("погашенный пропуск забран: %v, %v", claimed, err)
	}
	if err := s.Erase(ctx, annaID, annaKey, time.Now); err != nil {
		t.Fatalf("второе Erase: %v", err)
	}
}

func TestPassSweep(t *testing.T) {
	// Уборка: просроченные без входа — `expired` (забранный — тоже: 24 часа на первый вход); пропуски снятых привязок —
	// `unbound`; вошедшие — постранично по номеру; давние законченные — на стирание, и стираются только законченные.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	b := boundPlace(t, s, -100, roomDota)
	other := boundPlace(t, s, -200, roomQuake)
	for n := 1; n <= 6; n++ {
		issuePass(t, s, b, annaID, n)
	}
	issuePass(t, s, other, annaID, 7)
	claim := func(n int) {
		t.Helper()
		if claimed, err := s.ClaimPass(ctx, passID(n), guestOf(n), guestOf(100+n)); err != nil || !claimed {
			t.Fatalf("ClaimPass %d: %v, %v", n, claimed, err)
		}
	}
	// 1 — ждёт гостя, свежий; 2 — ждёт, просрочен; 3 — забран, не вошёл, просрочен; 4 и 5 — вошли (4 — давно выдан).
	claim(3)
	claim(4)
	claim(5)
	for _, n := range []int{4, 5} {
		if err := s.PassEntered(ctx, passID(n), time.Now(), "Гость"); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []int{2, 3, 4} {
		aged(t, address, n, store.PassLife+time.Hour)
	}
	expired, err := s.ExpirePasses(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ids := listed(expired)
	slices.Sort(ids)
	if !slices.Equal(ids, []string{passID(2), passID(3)}) {
		t.Fatalf("просрочены %v, ждали 2 и 3", ids)
	}
	for _, p := range expired {
		if p.EndReason != store.PassExpired || (p.ID == passID(3)) != (p.Identity != nil) {
			t.Fatalf("просроченный %+v", p)
		}
	}
	if again, err := s.ExpirePasses(ctx); err != nil || len(again) != 0 {
		t.Fatalf("второй проход: %v, %v", listed(again), err)
	}

	// Привязку сняли мимо доводки: её пропуска гасит страховка, а действующей привязки — нет.
	if _, found, err := s.Unbind(ctx, other.PlaceID, roomQuake, store.RevokedBotRemoved); err != nil || !found {
		t.Fatalf("Unbind: %v, %v", found, err)
	}
	if ended, err := s.EndUnboundPasses(ctx); err != nil || ended != 1 {
		t.Fatalf("EndUnboundPasses = %d, %v; ждали 1", ended, err)
	}
	if p := mustPass(t, s, 7); p.EndReason != store.PassUnbound {
		t.Fatalf("пропуск снятой привязки: %q", p.EndReason)
	}
	if p := mustPass(t, s, 1); p.Ended() {
		t.Fatalf("пропуск действующей привязки закончен: %q", p.EndReason)
	}

	// Вошедшие — по страницам.
	page, err := s.EnteredPasses(ctx, "", 1)
	if err != nil || !slices.Equal(listed(page), []string{passID(4)}) || page[0].RoomID != roomDota {
		t.Fatalf("первая страница вошедших: %v, %v", listed(page), err)
	}
	if page, err = s.EnteredPasses(ctx, passID(4), 10); err != nil || !slices.Equal(listed(page), []string{passID(5)}) {
		t.Fatalf("вторая страница вошедших: %v, %v", listed(page), err)
	}
	if page, err = s.EnteredPasses(ctx, passID(5), 10); err != nil || len(page) != 0 {
		t.Fatalf("третья страница вошедших: %v, %v", listed(page), err)
	}

	// Давние: законченные раньше порога, давние первыми. Стирается только законченное.
	run(t, address, "UPDATE telegram.passes SET ended_at = now() - interval '31 days' WHERE id = $1", passID(2))
	run(t, address, "UPDATE telegram.passes SET ended_at = now() - interval '40 days' WHERE id = $1", passID(3))
	old, err := s.EndedPasses(ctx, time.Now().Add(-store.PassKeep), 10)
	if err != nil || !slices.Equal(listed(old), []string{passID(3), passID(2)}) {
		t.Fatalf("давние: %v, %v; ждали 3 и 2", listed(old), err)
	}
	if one, err := s.EndedPasses(ctx, time.Now().Add(-store.PassKeep), 1); err != nil ||
		!slices.Equal(listed(one), []string{passID(3)}) {
		t.Fatalf("давние по одному: %v, %v", listed(one), err)
	}
	if err := s.PrunePasses(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if err := s.PrunePasses(ctx, []string{passID(3), passID(1), passID(5)}); err != nil {
		t.Fatal(err)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.passes"); got != 6 {
		t.Fatalf("после чистки пропусков %d, ждали 6 (стёрт только законченный 3)", got)
	}
	if _, found, err := s.PassByID(ctx, passID(3)); err != nil || found {
		t.Fatalf("стёртый пропуск: %v, %v", found, err)
	}
}
