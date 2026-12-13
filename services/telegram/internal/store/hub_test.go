package store_test

import (
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// Люди тестов хаба.
const (
	annaID  int64 = 8000000002
	borisID int64 = 8000000003
	veraID  int64 = 8000000004
)

// identified заводит человека с личностью (первая сессия Mini App) и возвращает её.
func identified(t *testing.T, s *store.Store, p store.Person) []byte {
	t.Helper()
	identity, err := s.EnsureIdentity(t.Context(), p, unrevoked())
	if err != nil {
		t.Fatalf("EnsureIdentity: %v", err)
	}
	return identity
}

// profile — профиль человека; его нет — тест падает.
func profile(t *testing.T, s *store.Store, userID int64) store.Profile {
	t.Helper()
	p, found, err := s.Profile(t.Context(), userID)
	if err != nil || !found {
		t.Fatalf("Profile = %+v, %v, %v; ждали профиль", p, found, err)
	}
	return p
}

// friends — друзья человека, от свежих к давним.
func friends(t *testing.T, s *store.Store, userID int64, limit int) []store.Friend {
	t.Helper()
	list, err := s.Friends(t.Context(), userID, limit)
	if err != nil {
		t.Fatalf("Friends: %v", err)
	}
	return list
}

// friendIDs — номера друзей человека, от свежих к давним.
func friendIDs(t *testing.T, s *store.Store, userID int64) []int64 {
	t.Helper()
	ids := []int64{}
	for _, f := range friends(t, s, userID, 1000) {
		ids = append(ids, f.UserID)
	}
	return ids
}

// met — пересечение во встрече; ошибка роняет тест.
func met(t *testing.T, s *store.Store, userID int64, others ...int64) {
	t.Helper()
	if err := s.Met(t.Context(), userID, others); err != nil {
		t.Fatalf("Met: %v", err)
	}
}

// count — число из запроса прямо в базе.
func count(t *testing.T, address, sql string, args ...any) int {
	t.Helper()
	var n int
	scan(t, address, sql, args, &n)
	return n
}

// run выполняет команду прямо в базе; отказ роняет тест.
func run(t *testing.T, address, sql string, args ...any) {
	t.Helper()
	if code := exec(t, connect(t, address), sql, args...); code != "" {
		t.Fatalf("%s: %s", sql, code)
	}
}

func TestProfileAssignsCordNoOnce(t *testing.T) {
	// Профиль — человек с личностью. Номера Cord у него нет — первый же спрос профиля его присваивает (пять случайных
	// цифр), и дальше номер не меняется.
	s, address := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: annaID, FirstName: "Анна", LastName: "Смирнова", Username: "anna",
		LanguageCode: "ru"}
	identified(t, s, anna)
	first := profile(t, s, annaID)
	if first.Person != anna || first.Invisible || first.Picture != (store.MediaMark{}) {
		t.Fatalf("профиль %+v; ждали %+v, не «Невидимку», без картинки", first, anna)
	}
	if first.CordNo < 10000 || first.CordNo > 99999 {
		t.Fatalf("номер Cord %d — ждали пять цифр", first.CordNo)
	}
	if again := profile(t, s, annaID); again != first {
		t.Fatalf("второй спрос профиля: %+v, ждали прежний %+v", again, first)
	}
	if got := count(t, address, "SELECT cord_no FROM telegram.people WHERE user_id = $1", annaID); got != first.CordNo {
		t.Fatalf("в базе номер %d, в профиле %d", got, first.CordNo)
	}

	// Человек без личности (его знают как добавившего бота) и незнакомый — профиля нет, номер не заводится.
	if err := s.UpsertPerson(ctx, store.Person{UserID: veraID, FirstName: "Вера"}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{veraID, 8000000099} {
		if p, found, err := s.Profile(ctx, id); err != nil || found {
			t.Fatalf("профиль без личности: %+v, %v, %v; ждали «нет»", p, found, err)
		}
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.people WHERE cord_no IS NOT NULL"); got != 1 {
		t.Fatalf("номеров Cord %d, ждали один", got)
	}
}

func TestCordNoRetriesWhenTaken(t *testing.T) {
	// Номер занят — берётся другой: первые два случайных у третьего человека заняты, третий — его.
	s, _ := migratedAt(t)
	for i, id := range []int64{annaID, borisID, veraID} {
		identified(t, s, store.Person{UserID: id, FirstName: "Человек" + strconv.Itoa(i)})
	}
	queue := []int{11111, 22222, 11111, 22222, 33333}
	var asked [][2]int
	s.SetCordNoDraw(func(lo, hi int) int {
		if len(queue) == 0 {
			t.Fatal("случайных чисел спрошено больше, чем ждали")
		}
		asked = append(asked, [2]int{lo, hi})
		n := queue[0]
		queue = queue[1:]
		return n
	})
	if got := profile(t, s, annaID).CordNo; got != 11111 {
		t.Fatalf("номер Cord первого %d, ждали 11111", got)
	}
	if got := profile(t, s, borisID).CordNo; got != 22222 {
		t.Fatalf("номер Cord второго %d, ждали 22222", got)
	}
	if got := profile(t, s, veraID).CordNo; got != 33333 {
		t.Fatalf("номер Cord при двух занятых: %d, ждали третий — 33333", got)
	}
	if len(queue) != 0 || len(asked) != 5 {
		t.Fatalf("случайных чисел спрошено %d, ждали 5", len(asked))
	}
	for _, span := range asked {
		if span != [2]int{10000, 99999} {
			t.Fatalf("случайное число спрошено из %v, ждали 10000–99999", span)
		}
	}
}

func TestCordNoWidensAfterEightTaken(t *testing.T) {
	// Восемь занятых подряд — номер берётся из шести цифр; занято и там — ошибка, а не вечный перебор.
	s, address := migratedAt(t)
	for i, id := range []int64{annaID, borisID, veraID} {
		identified(t, s, store.Person{UserID: id, FirstName: "Человек" + strconv.Itoa(i)})
	}
	var narrow, wide int
	draw := func(lo, hi int) int {
		switch [2]int{lo, hi} {
		case [2]int{10000, 99999}:
			narrow++
			return 11111
		case [2]int{100000, 999999}:
			wide++
			return 654321
		}
		t.Fatalf("случайное число спрошено из %d–%d", lo, hi)
		return 0
	}
	s.SetCordNoDraw(draw)
	if got := profile(t, s, annaID).CordNo; got != 11111 || narrow != 1 || wide != 0 {
		t.Fatalf("первый номер %d (спросов %d и %d)", got, narrow, wide)
	}
	narrow = 0
	if got := profile(t, s, borisID).CordNo; got != 654321 || narrow != 8 || wide != 1 {
		t.Fatalf("после восьми занятых: номер %d, спросов из пяти цифр %d, из шести %d; ждали 654321, 8 и 1", got,
			narrow, wide)
	}
	narrow, wide = 0, 0
	if p, found, err := s.Profile(t.Context(), veraID); err == nil {
		t.Fatalf("все номера заняты: профиль %+v, %v; ждали ошибку", p, found)
	} else if strings.Contains(err.Error(), strconv.FormatInt(veraID, 10)) {
		t.Fatalf("в ошибке номер человека: %v", err)
	}
	if narrow != 8 || wide != 8 {
		t.Fatalf("перебор: %d и %d спросов, ждали 8 и 8", narrow, wide)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.people WHERE cord_no IS NOT NULL"); got != 2 {
		t.Fatalf("номеров Cord %d, ждали два", got)
	}
}

func TestProfileCarriesPicture(t *testing.T) {
	// В профиле — действующая картинка человека: ключ и отпечаток (по нему видно, своя ли она). Заменённая, картинка
	// беседы с тем же номером и картинка соседа — не в счёт.
	s, _ := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	put(t, s, store.MediaPerson, personRef, "AQADold", "image/jpeg", jpeg)
	put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)
	put(t, s, store.MediaPerson, strconv.FormatInt(borisID, 10), "AQADboris", "image/jpeg", jpeg)
	live := put(t, s, store.MediaPerson, personRef, store.MediaOwn+"1", "image/webp", webp)
	if got := profile(t, s, annaID).Picture; got != (store.MediaMark{Key: live, Stamp: "own:1"}) {
		t.Fatalf("картинка профиля %+v, ждали действующую с ключом %s", got, live)
	}
	if err := s.DropMedia(t.Context(), store.MediaPerson, personRef); err != nil {
		t.Fatal(err)
	}
	if got := profile(t, s, annaID).Picture; got != (store.MediaMark{}) {
		t.Fatalf("картинку сняли, а в профиле %+v", got)
	}
}

func TestSetInvisible(t *testing.T) {
	s, _ := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	if err := s.SetInvisible(ctx, annaID, true); err != nil {
		t.Fatalf("SetInvisible: %v", err)
	}
	if !profile(t, s, annaID).Invisible || profile(t, s, borisID).Invisible {
		t.Fatal("«Невидимка» включена не у того: ждали только у первого")
	}
	// Следующий вход (новое имя из Telegram) её не сбрасывает.
	identified(t, s, store.Person{UserID: annaID, FirstName: "Аня"})
	if !profile(t, s, annaID).Invisible {
		t.Fatal("вход сбросил «Невидимку»")
	}
	if err := s.SetInvisible(ctx, annaID, false); err != nil {
		t.Fatalf("SetInvisible(false): %v", err)
	}
	if profile(t, s, annaID).Invisible {
		t.Fatal("«Невидимка» не выключилась")
	}
	// Человека нет в учёте — ничего не пишется, и это не ошибка.
	if err := s.SetInvisible(ctx, 8000000099, true); err != nil {
		t.Fatalf("SetInvisible незнакомца: %v", err)
	}
}

func TestPeopleByHash(t *testing.T) {
	// Ядро называет сидящих хэшами личностей — служба узнаёт по ним своих людей одним запросом.
	s, _ := migratedAt(t)
	ctx := t.Context()
	anna := store.IdentityHash(identified(t, s, store.Person{UserID: annaID, FirstName: "Анна", LastName: "Смирнова"}))
	boris := store.IdentityHash(identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"}))
	identified(t, s, store.Person{UserID: veraID, FirstName: "Вера"})
	picture := put(t, s, store.MediaPerson, personRef, "AQADanna", "image/jpeg", jpeg)
	if err := s.SetInvisible(ctx, borisID, true); err != nil {
		t.Fatal(err)
	}

	got, err := s.PeopleByHash(ctx, []string{boris, anna, "нет такого хэша", anna})
	if err != nil {
		t.Fatalf("PeopleByHash: %v", err)
	}
	want := []store.Seated{
		{UserID: annaID, Hash: anna, FirstName: "Анна", LastName: "Смирнова", Picture: picture},
		{UserID: borisID, Hash: boris, FirstName: "Борис", Invisible: true},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("сидящие %+v, ждали %+v", got, want)
	}
	if got, err := s.PeopleByHash(ctx, nil); err != nil || len(got) != 0 {
		t.Fatalf("без хэшей: %+v, %v; ждали пусто", got, err)
	}
}

func TestMetIsSymmetricAndTouches(t *testing.T) {
	// Двое пересеклись во встрече — оба друг у друга в друзьях (две строки на пару); следующая встреча освежает
	// last_at пары, а first_at остаётся.
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	boris := store.IdentityHash(identified(t, s, store.Person{UserID: borisID, FirstName: "Борис", LastName: "Ким"}))
	identified(t, s, store.Person{UserID: veraID, FirstName: "Вера"})
	picture := put(t, s, store.MediaPerson, strconv.FormatInt(borisID, 10), "AQADboris", "image/jpeg", jpeg)
	if err := s.SetInvisible(ctx, veraID, true); err != nil {
		t.Fatal(err)
	}

	started := time.Now().Add(-time.Minute)
	met(t, s, annaID, borisID, veraID)
	if got := count(t, address, "SELECT count(*) FROM telegram.friends"); got != 4 {
		t.Fatalf("строк друзей %d, ждали 4 (две на пару)", got)
	}
	for id, want := range map[int64][]int64{annaID: {borisID, veraID}, borisID: {annaID}, veraID: {annaID}} {
		got := friendIDs(t, s, id)
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Fatalf("друзья: %v, ждали %v", got, want)
		}
	}
	// Вторая встреча через сутки — только двое из трёх.
	run(t, address, `UPDATE telegram.friends SET first_at = first_at - interval '1 day',
		last_at = last_at - interval '1 day'`)
	met(t, s, borisID, annaID)
	list := friends(t, s, annaID, 10)
	if len(list) != 2 || list[0].UserID != borisID || list[1].UserID != veraID {
		t.Fatalf("друзья после второй встречи: %+v; ждали сначала свежего, потом давнего", list)
	}
	fresh, old := list[0], list[1]
	if fresh.Hash != boris || fresh.FirstName != "Борис" || fresh.LastName != "Ким" || fresh.Picture != picture ||
		fresh.Invisible {
		t.Fatalf("свежий друг %+v; ждали имя, хэш личности и картинку", fresh)
	}
	if old.FirstName != "Вера" || old.Picture != "" || !old.Invisible {
		t.Fatalf("давний друг %+v; ждали «Невидимку» без картинки", old)
	}
	if fresh.LastAt.Before(started) || !old.LastAt.Before(started.Add(-23*time.Hour)) {
		t.Fatalf("last_at: свежий %s, давний %s", fresh.LastAt, old.LastAt)
	}
	// Освежены обе строки пары, first_at — прежний.
	if got := count(t, address, `SELECT count(*) FROM telegram.friends
		WHERE last_at > now() - interval '1 hour' AND first_at < now() - interval '23 hours'`); got != 2 {
		t.Fatalf("освежённых строк %d, ждали две — пару целиком", got)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.friends"); got != 4 {
		t.Fatalf("строк друзей после второй встречи %d, ждали прежние 4", got)
	}
	// Предел ответа.
	if got := friends(t, s, annaID, 1); len(got) != 1 || got[0].UserID != borisID {
		t.Fatalf("Friends с пределом 1: %+v", got)
	}
	if got := friends(t, s, annaID, 0); len(got) != 0 {
		t.Fatalf("Friends с пределом 0: %+v", got)
	}
}

func TestMetSkipsSelfAndDuplicates(t *testing.T) {
	s, address := migratedAt(t)
	for i, id := range []int64{annaID, borisID, veraID} {
		identified(t, s, store.Person{UserID: id, FirstName: "Человек" + strconv.Itoa(i)})
	}
	met(t, s, annaID, annaID, borisID, borisID, annaID)
	if got := count(t, address, "SELECT count(*) FROM telegram.friends"); got != 2 {
		t.Fatalf("строк друзей %d, ждали две: себя и повторы пропускаем", got)
	}
	met(t, s, annaID, annaID)
	met(t, s, annaID)
	// Того, кого нет в учёте (успел удалить данные), пропускаем: остальные пары записаны.
	met(t, s, annaID, 8000000099, veraID)
	met(t, s, 8000000099, annaID, borisID)
	if got := count(t, address, "SELECT count(*) FROM telegram.friends"); got != 4 {
		t.Fatalf("строк друзей %d, ждали 4", got)
	}
	if got := count(t, address, `SELECT count(*) FROM telegram.friends
		WHERE user_id = 8000000099 OR friend_id = 8000000099 OR user_id = friend_id`); got != 0 {
		t.Fatalf("строк с незнакомцем или с самим собой: %d", got)
	}
}

func TestMetKeepsFiveHundred(t *testing.T) {
	// У человека остаются 500 самых свежих друзей: 501-й вытесняет самого давнего, и пара уходит с обоих концов —
	// иначе один числил бы другого другом, а тот его — нет.
	if store.FriendsKeep != 500 {
		t.Fatalf("FriendsKeep = %d, ждали 500", store.FriendsKeep)
	}
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	identified(t, s, store.Person{UserID: veraID, FirstName: "Вера"})
	// 500 друзей: номер 8100000001 — самый свежий, 8100000500 — самый давний.
	run(t, address, `INSERT INTO telegram.people (user_id, first_name)
		SELECT 8100000000 + g, 'Друг' FROM generate_series(1, 500) AS g`)
	run(t, address, `INSERT INTO telegram.friends (user_id, friend_id, first_at, last_at)
		SELECT $1::bigint, 8100000000 + g, now() - g * interval '1 minute', now() - g * interval '1 minute'
		FROM generate_series(1, 500) AS g
		UNION ALL
		SELECT 8100000000 + g, $1::bigint, now() - g * interval '1 minute', now() - g * interval '1 minute'
		FROM generate_series(1, 500) AS g`, annaID)
	const oldest, second = int64(8100000500), int64(8100000499)

	met(t, s, annaID, borisID)
	list := friendIDs(t, s, annaID)
	if len(list) != 500 || list[0] != borisID || slices.Contains(list, oldest) || !slices.Contains(list, second) {
		t.Fatalf("у человека %d друзей (первый %d); ждали 500 с новым во главе и без самого давнего", len(list),
			list[0])
	}
	if got := friendIDs(t, s, oldest); len(got) != 0 {
		t.Fatalf("вытесненный всё ещё числит человека другом: %v", got)
	}
	if got := friendIDs(t, s, second); !slices.Equal(got, []int64{annaID}) {
		t.Fatalf("друзья предпоследнего %v, ждали человека", got)
	}
	if got := friendIDs(t, s, borisID); !slices.Equal(got, []int64{annaID}) {
		t.Fatalf("друзья нового %v, ждали человека", got)
	}
	// То же, когда человек — не входящий, а сидящий: вытеснен следующий по давности.
	met(t, s, veraID, annaID)
	list = friendIDs(t, s, annaID)
	if len(list) != 500 || list[0] != veraID || slices.Contains(list, second) {
		t.Fatalf("у сидящего %d друзей (первый %d); ждали 500 без предпоследнего", len(list), list[0])
	}
	if got := friendIDs(t, s, second); len(got) != 0 {
		t.Fatalf("вытесненный у сидящего всё ещё числит его другом: %v", got)
	}
	if got := count(t, address, "SELECT count(*) FROM telegram.friends"); got != 1000 {
		t.Fatalf("строк друзей %d, ждали 1000", got)
	}
}

func TestFriendsGoWithPerson(t *testing.T) {
	// Человека стёрли — строк друзей нет ни у него, ни у тех, кто числил другом его; прочие пары на месте.
	s, address := migratedAt(t)
	for i, id := range []int64{annaID, borisID, veraID} {
		identified(t, s, store.Person{UserID: id, FirstName: "Человек" + strconv.Itoa(i)})
	}
	met(t, s, annaID, borisID, veraID)
	met(t, s, borisID, veraID)
	run(t, address, "DELETE FROM telegram.people WHERE user_id = $1", borisID)
	if got := count(t, address, "SELECT count(*) FROM telegram.friends WHERE user_id = $1 OR friend_id = $1",
		borisID); got != 0 {
		t.Fatalf("строк друзей стёртого %d, ждали 0", got)
	}
	if got := friendIDs(t, s, annaID); !slices.Equal(got, []int64{veraID}) {
		t.Fatalf("друзья после стирания %v, ждали одного оставшегося", got)
	}
	if got := friendIDs(t, s, veraID); !slices.Equal(got, []int64{annaID}) {
		t.Fatalf("друзья после стирания %v, ждали одного оставшегося", got)
	}
}

func TestFriendsTableShape(t *testing.T) {
	// Сам себе не друг; недавние друзья человека читаются по индексу, строки, где он друг, — по своему.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	conn := connect(t, address)
	if code := exec(t, conn, "INSERT INTO telegram.friends (user_id, friend_id) VALUES ($1, $1)",
		annaID); code != checkViolation {
		t.Fatalf("сам себе друг: код %q, ждали нарушение CHECK", code)
	}
	if code := exec(t, conn, "INSERT INTO telegram.friends (user_id, friend_id) VALUES ($1, 8000000099)",
		annaID); code != foreignKey {
		t.Fatalf("друг не из учёта: код %q, ждали нарушение внешнего ключа", code)
	}
	var definition string
	scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = 'friends_recent'",
		nil, &definition)
	if !strings.HasSuffix(definition, "(user_id, last_at DESC)") {
		t.Fatalf("индекс friends_recent: %q", definition)
	}
	// Стирание человека уносит каскадом и строки, где он — друг: по индексу, а не проходом всей таблицы.
	scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = 'friends_friend'",
		nil, &definition)
	if !strings.HasSuffix(definition, "(friend_id)") {
		t.Fatalf("индекс friends_friend: %q", definition)
	}
	if code := exec(t, conn, "UPDATE telegram.people SET cord_no = 9999 WHERE user_id = $1",
		annaID); code != checkViolation {
		t.Fatalf("номер Cord 9999: код %q, ждали нарушение CHECK", code)
	}
}

// hubWorld — беседы, места и посещения теста хаба.
type hubWorld struct {
	games, north                  int64
	dota, cs, quiet, gone, common store.Place // места беседы «Игры»: темы и место всей беседы
	northPlace, leftPlace, alien  store.Place
	chatPicture, emojiPicture     string
}

func TestHubPlaces(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	const emoji = "5368324170671202286"
	w := hubWorld{games: -1001, north: -1002}
	for id, c := range map[int64]store.Chat{
		w.games: {Type: "supergroup", Title: "Игры по вечерам", IsForum: true, Status: store.ChatActive},
		w.north: {Type: "group", Title: "Север", Status: store.ChatActive},
		-1003:   {Type: "group", Title: "Ушедшая", Status: store.ChatLeft},
		-1004:   {Type: "group", Title: "Чужая", Status: store.ChatActive},
	} {
		c.ID = id
		if err := s.UpsertChat(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	place := func(chatID, threadID int64) store.Place {
		t.Helper()
		p, _, err := s.EnsurePlace(ctx, chatID, threadID)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	w.dota, w.cs, w.quiet, w.gone = place(w.games, 7), place(w.games, 8), place(w.games, 9), place(w.games, 10)
	w.common, w.northPlace, w.leftPlace, w.alien = place(w.games, 0), place(w.north, 0), place(-1003, 0), place(-1004, 0)
	for _, topic := range []store.Topic{
		{ChatID: w.games, ThreadID: 7, Name: "DOTA", IconColor: 7322096, IconCustomEmojiID: emoji},
		{ChatID: w.games, ThreadID: 8, Name: "CS", IconColor: 16766590},
		{ChatID: w.games, ThreadID: 9, Name: "Тихая"},
	} {
		if err := s.UpsertTopic(ctx, topic); err != nil {
			t.Fatal(err)
		}
	}
	for placeID, room := range map[string]string{w.dota.ID: "room-dota", w.cs.ID: "room-cs", w.alien.ID: "room-alien"} {
		if _, err := s.Bind(ctx, store.Binding{PlaceID: placeID, RoomID: room, Title: "Встреча",
			Method: store.BoundCreated, BoundBy: borisID}); err != nil {
			t.Fatal(err)
		}
	}
	w.chatPicture = put(t, s, store.MediaChat, strconv.FormatInt(w.games, 10), "AQADchat", "image/jpeg", jpeg)
	w.emojiPicture = put(t, s, store.MediaEmoji, emoji, "AQADemoji", "image/webp", webp)

	// Анна открывала: «Север» — только что, DOTA — час назад, место всей беседы «Игры» — два часа назад, тему, что
	// потом ушла, — три часа назад, ушедшую беседу — четыре. Борис открывал чужую для Анны беседу.
	for _, p := range []store.Place{w.northPlace, w.dota, w.common, w.gone, w.leftPlace} {
		if err := s.Visit(ctx, annaID, p.ID, unrevoked()); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Visit(ctx, borisID, w.alien.ID, unrevoked()); err != nil {
		t.Fatal(err)
	}
	for placeID, hours := range map[string]int{w.dota.ID: 1, w.common.ID: 2, w.gone.ID: 3, w.leftPlace.ID: 4} {
		run(t, address, `UPDATE telegram.visits SET last_at = last_at - make_interval(hours => $2),
			member_at = member_at - make_interval(hours => $2) WHERE place_id = $1`, placeID, hours)
	}
	run(t, address, "UPDATE telegram.places SET gone_at = now() WHERE id = $1", w.gone.ID)

	list, err := s.HubPlaces(ctx, annaID)
	if err != nil {
		t.Fatalf("HubPlaces: %v", err)
	}
	ids := []string{}
	for _, p := range list {
		ids = append(ids, p.ID)
	}
	// Открытые — по последнему открытию; за ними — неоткрытая тема со встречей. Нет: темы без встречи, которую не
	// открывали; ушедшего места; ушедшей беседы; беседы, где Анна не была.
	if want := []string{w.northPlace.ID, w.dota.ID, w.common.ID, w.cs.ID}; !slices.Equal(ids, want) {
		t.Fatalf("места хаба %v, ждали %v", ids, want)
	}
	north, dota, common, cs := list[0], list[1], list[2], list[3]
	opened := func(p store.Place) time.Time {
		t.Helper()
		_, last, found := visitAt(t, address, annaID, p.ID)
		if !found {
			t.Fatal("посещения нет")
		}
		return last
	}
	if north.ChatID != w.north || north.ChatTitle != "Север" || north.ChatPicture != "" || north.ThreadID != 0 ||
		north.TopicName != "" || north.TopicEmoji != "" || north.RoomID != "" ||
		!north.OpenedAt.Equal(opened(w.northPlace)) || !north.MemberAt.Equal(memberAt(t, address, annaID, w.northPlace.ID)) {
		t.Fatalf("место беседы без тем: %+v", north)
	}
	if dota.ChatID != w.games || dota.ChatTitle != "Игры по вечерам" || dota.ChatPicture != w.chatPicture ||
		dota.ThreadID != 7 || dota.TopicName != "DOTA" || dota.TopicColor != 7322096 ||
		dota.TopicEmoji != w.emojiPicture || dota.RoomID != "room-dota" || !dota.OpenedAt.Equal(opened(w.dota)) {
		t.Fatalf("открытая тема со встречей: %+v", dota)
	}
	if common.ThreadID != 0 || common.TopicName != "" || common.RoomID != "" || common.ChatPicture != w.chatPicture ||
		!common.OpenedAt.Equal(opened(w.common)) {
		t.Fatalf("место всей беседы: %+v", common)
	}
	if cs.ThreadID != 8 || cs.TopicName != "CS" || cs.TopicColor != 16766590 || cs.TopicEmoji != "" ||
		cs.RoomID != "room-cs" || !cs.OpenedAt.IsZero() || cs.ChatPicture != w.chatPicture {
		t.Fatalf("неоткрытая тема со встречей: %+v; ждали нулевое OpenedAt", cs)
	}
	// Членство — одно на беседу: самое свежее подтверждение среди посещений человека в ней (час назад — у DOTA).
	fresh := memberAt(t, address, annaID, w.dota.ID)
	for _, p := range []store.HubPlace{dota, common, cs} {
		if !p.MemberAt.Equal(fresh) {
			t.Fatalf("MemberAt места %d темы — %s, ждали самое свежее в беседе %s", p.ThreadID, p.MemberAt, fresh)
		}
	}

	// Привязку сняли — неоткрытая тема уходит из списка, у открытой встречи больше нет.
	for placeID, room := range map[string]string{w.cs.ID: "room-cs", w.dota.ID: "room-dota"} {
		if _, err := s.RevokeBinding(ctx, placeID, room, store.RevokedRoomGone); err != nil {
			t.Fatal(err)
		}
	}
	list, err = s.HubPlaces(ctx, annaID)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 3 || list[1].ID != w.dota.ID || list[1].RoomID != "" {
		t.Fatalf("после снятия привязок: %+v", list)
	}
	// У Бориса — только его беседа; у незнакомца — пусто.
	if list, err := s.HubPlaces(ctx, borisID); err != nil || len(list) != 1 || list[0].ID != w.alien.ID ||
		list[0].RoomID != "room-alien" {
		t.Fatalf("хаб другого человека: %+v, %v", list, err)
	}
	if list, err := s.HubPlaces(ctx, 8000000099); err != nil || len(list) != 0 {
		t.Fatalf("хаб незнакомца: %+v, %v", list, err)
	}
}

func TestHubPlacesLimits(t *testing.T) {
	// Пределы ответа: 40 бесед (самые свежие по открытию) и 200 мест — сначала открытые.
	s, address := migratedAt(t)
	identified(t, s, store.Person{UserID: annaID, FirstName: "Анна"})
	// 41 беседа с одним открытым местом: беседа g открыта g минут назад.
	run(t, address, `INSERT INTO telegram.chats (id, type, title, status)
		SELECT -2000 - g, 'group', 'Беседа', 'active' FROM generate_series(1, 41) AS g`)
	run(t, address, `INSERT INTO telegram.places (id, chat_id, thread_id)
		SELECT 'p' || lpad(g::text, 22, 'A'), -2000 - g, 0 FROM generate_series(1, 41) AS g`)
	run(t, address, `INSERT INTO telegram.visits (user_id, place_id, last_at)
		SELECT $1, 'p' || lpad(g::text, 22, 'A'), now() - g * interval '1 minute' FROM generate_series(1, 41) AS g`,
		annaID)
	list, err := s.HubPlaces(t.Context(), annaID)
	if err != nil {
		t.Fatalf("HubPlaces: %v", err)
	}
	if len(list) != 40 || list[0].ChatID != -2001 || list[39].ChatID != -2040 {
		t.Fatalf("бесед в хабе %d (первая %d, последняя %d); ждали 40 самых свежих", len(list), list[0].ChatID,
			list[len(list)-1].ChatID)
	}

	// В самой свежей беседе — ещё 205 неоткрытых тем со встречами: в ответе 200 строк, открытые — первыми.
	run(t, address, `INSERT INTO telegram.places (id, chat_id, thread_id)
		SELECT 'p' || lpad(g::text, 22, 'B'), -2001, g FROM generate_series(1, 205) AS g`)
	run(t, address, `INSERT INTO telegram.bindings (place_id, room_id, title, method, bound_by)
		SELECT 'p' || lpad(g::text, 22, 'B'), 'room-' || g, 'Встреча', 'created', $1 FROM generate_series(1, 205) AS g`,
		annaID)
	list, err = s.HubPlaces(t.Context(), annaID)
	if err != nil {
		t.Fatalf("HubPlaces: %v", err)
	}
	if len(list) != 200 {
		t.Fatalf("мест в хабе %d, ждали 200", len(list))
	}
	for i, p := range list[:40] {
		if p.OpenedAt.IsZero() {
			t.Fatalf("строка %d — неоткрытое место раньше открытых", i+1)
		}
	}
	for i, p := range list[40:] {
		if !p.OpenedAt.IsZero() || p.ChatID != -2001 || p.RoomID == "" {
			t.Fatalf("строка %d: %+v; ждали неоткрытую тему со встречей", 41+i, p)
		}
	}
}
