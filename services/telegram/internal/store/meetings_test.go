package store_test

import (
	"bytes"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

func TestIdentityIsKept(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: 8000000002, FirstName: "Анна", LastName: "Смирнова", Username: "anna",
		LanguageCode: "ru"}

	first, err := s.EnsureIdentity(ctx, anna, unrevoked())
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 32 || bytes.Equal(first, make([]byte, 32)) {
		t.Fatalf("личность %d байт (%x), ждали 32 случайных", len(first), first)
	}
	// Второй вход — та же личность, а имя, @username и язык — последние из Telegram.
	anna.FirstName, anna.Username, anna.LanguageCode = "Аня", "anya", "en"
	again, err := s.EnsureIdentity(ctx, anna, unrevoked())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(again, first) {
		t.Fatal("второй вход дал другую личность: ядро не узнало бы участника")
	}
	person, identity, found, err := s.Identity(ctx, anna.UserID)
	if err != nil || !found {
		t.Fatalf("Identity: %v, найдено %v", err, found)
	}
	if person != anna || !bytes.Equal(identity, first) {
		t.Fatalf("Identity = %+v, %x; ждали %+v и прежнюю личность", person, identity, anna)
	}

	// У другого человека — своя личность.
	boris, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000003, FirstName: "Борис"}, unrevoked())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(boris, first) {
		t.Fatal("у двоих одна личность")
	}
	// Человек, которого служба знала без личности (добавил бота), получает её при первом входе.
	if err := s.UpsertPerson(ctx, store.Person{UserID: 8000000004, FirstName: "Вера"}); err != nil {
		t.Fatal(err)
	}
	if _, _, found, err := s.Identity(ctx, 8000000004); err != nil || found {
		t.Fatalf("личность у не открывавшего Mini App: найдено %v, %v", found, err)
	}
	if vera, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000004, FirstName: "Вера"}, unrevoked()); err != nil ||
		len(vera) != 32 {
		t.Fatalf("EnsureIdentity для знакомого: %x, %v", vera, err)
	}
	if _, _, found, err := s.Identity(ctx, 8000000099); err != nil || found {
		t.Fatalf("незнакомый человек: найдено %v, %v", found, err)
	}
	var count int
	scan(t, address, "SELECT count(DISTINCT identity) FROM telegram.people WHERE identity IS NOT NULL", nil, &count)
	if count != 3 {
		t.Fatalf("личностей %d, ждали 3", count)
	}
}

func TestBindingLifecycle(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, found, err := s.ActiveBinding(ctx, place.ID); err != nil || found {
		t.Fatalf("привязка нового места: найдена %v, %v", found, err)
	}
	room := "0f8fad5b-d9cb-469f-a165-70867728950e"
	bound, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: room, Title: "Планёрка",
		Method: store.BoundCreated, BoundBy: 8000000002})
	if err != nil {
		t.Fatal(err)
	}
	got, found, err := s.ActiveBinding(ctx, place.ID)
	if err != nil || !found || got != bound || got.ID == 0 || got.RoomID != room || got.Title != "Планёрка" ||
		got.Method != "created" || got.BoundBy != 8000000002 {
		t.Fatalf("ActiveBinding = %+v, %v, %v; ждали %+v", got, found, err, bound)
	}
	// Место видит свою встречу: её называет дверь.
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.Meeting != "Планёрка" {
		t.Fatalf("встреча места %q, ждали «Планёрка»", p.Meeting)
	}

	// Вторая привязка того же места — ErrBound, а не тихая замена.
	_, err = s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: "1f8fad5b-d9cb-469f-a165-70867728950e",
		Title: "Вторая", Method: store.BoundCreated, BoundBy: 8000000003})
	if !errors.Is(err, store.ErrBound) {
		t.Fatalf("вторая привязка: %v, ждали ErrBound", err)
	}
	// Без названия привязка не заводится: его показывают дверь и Mini App.
	other, _, _ := s.EnsurePlace(ctx, -100, 7)
	if _, err := s.Bind(ctx, store.Binding{PlaceID: other.ID, RoomID: room, Method: store.BoundCreated,
		BoundBy: 1}); err == nil {
		t.Fatal("привязка без названия заведена")
	}

	// Новое название — у действующей привязки этой встречи; чужая встреча — мимо.
	if changed, err := s.RetitleBinding(ctx, place.ID, "1f8fad5b-d9cb-469f-a165-70867728950e", "Чужая"); err != nil ||
		changed {
		t.Fatalf("переименование чужой встречи: %v, %v", changed, err)
	}
	if changed, err := s.RetitleBinding(ctx, place.ID, room, "Планёрка 2"); err != nil || !changed {
		t.Fatalf("переименование: %v, %v", changed, err)
	}
	if got, _, _ := s.ActiveBinding(ctx, place.ID); got.Title != "Планёрка 2" {
		t.Fatalf("название %q, ждали «Планёрка 2»", got.Title)
	}

	// Снять можно только ту встречу, что привязана сейчас: снятие по старому ответу ядра новую не тронет.
	if revoked, err := s.RevokeBinding(ctx, place.ID, "1f8fad5b-d9cb-469f-a165-70867728950e",
		store.RevokedRoomGone); err != nil || revoked {
		t.Fatalf("снятие чужой встречи: %v, %v", revoked, err)
	}
	if revoked, err := s.RevokeBinding(ctx, place.ID, room, store.RevokedRoomGone); err != nil || !revoked {
		t.Fatalf("снятие: %v, %v", revoked, err)
	}
	if _, found, _ := s.ActiveBinding(ctx, place.ID); found {
		t.Fatal("снятая привязка всё ещё действует")
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.Meeting != "" {
		t.Fatalf("встреча места после снятия %q, ждали пусто", p.Meeting)
	}
	var reason string
	scan(t, address, "SELECT revoke_reason FROM telegram.bindings WHERE place_id = $1 AND revoked_at IS NOT NULL",
		[]any{place.ID}, &reason)
	if reason != "room_gone" {
		t.Fatalf("причина снятия %q, ждали room_gone", reason)
	}
	if revoked, err := s.RevokeBinding(ctx, place.ID, room, store.RevokedRoomGone); err != nil || revoked {
		t.Fatalf("повторное снятие: %v, %v", revoked, err)
	}
	// После снятия место свободно.
	if _, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: room, Title: "Снова", Method: store.BoundCreated,
		BoundBy: 8000000002}); err != nil {
		t.Fatalf("привязка после снятия: %v", err)
	}
}

func TestDoorTitle(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if place.DoorTitle != "" {
		t.Fatalf("у новой двери встреча %q", place.DoorTitle)
	}
	if err := s.SetDoor(ctx, place.ID, store.Door{MessageID: 42, Pinned: true, Title: "Планёрка"}); err != nil {
		t.Fatal(err)
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.DoorTitle != "Планёрка" || p.DoorMessageID != 42 || !p.DoorPinned {
		t.Fatalf("дверь = %+v", p)
	}
	// Правка текста двери — только той двери, что правили: новая дверь не получает чужого текста.
	if err := s.SetDoorText(ctx, place.ID, 41, true, "Старая", ""); err != nil {
		t.Fatal(err)
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.DoorTitle != "Планёрка" || p.DoorHint {
		t.Fatalf("правка чужой двери тронула эту: %+v", p)
	}
	if err := s.SetDoorText(ctx, place.ID, 42, true, "", ""); err != nil {
		t.Fatal(err)
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.DoorTitle != "" || !p.DoorHint || !p.DoorPinned {
		t.Fatalf("после правки текста: %+v", p)
	}
	if err := s.SetDoorText(ctx, place.ID, 42, false, "Планёрка", ""); err != nil {
		t.Fatal(err)
	}
	// Потерянная дверь — без текста; ожившее место — тоже.
	if err := s.MarkDoorLost(ctx, place.ID, 42); err != nil {
		t.Fatal(err)
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.DoorTitle != "" || !p.DoorLost {
		t.Fatalf("потерянная дверь: %+v", p)
	}
	if err := s.SetDoor(ctx, place.ID, store.Door{MessageID: 43, Title: "Планёрка"}); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatal(err)
	}
	revived, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if revived.DoorTitle != "" || revived.DoorMessageID != 0 {
		t.Fatalf("ожившее место: %+v", revived)
	}
	// Без двери названия встречи в двери не бывает — ограничение таблицы.
	conn := connect(t, address)
	if code := exec(t, conn, "UPDATE telegram.places SET door_message_id = NULL, door_pinned = false, "+
		"door_hint = false, door_title = 'x' WHERE id = $1", place.ID); code != checkViolation {
		t.Fatalf("название без двери: код %q, ждали %s", code, checkViolation)
	}
}

func TestBoundPlacesAndPlaceOf(t *testing.T) {
	// Беседу переименовали — служба переименовывает встречи её мест: только живых и только с действующей привязкой.
	// PlaceOf — место без заведения: правка темы, у которой места нет, его не заводит.
	s, address := migratedAt(t)
	ctx := t.Context()
	const room = "0f8fad5b-d9cb-469f-a165-70867728950e"
	bind := func(place store.Place, room string) {
		t.Helper()
		if _, err := s.Bind(ctx, store.Binding{PlaceID: place.ID, RoomID: room, Title: "Игры",
			Method: store.BoundCreated, BoundBy: 8000000002}); err != nil {
			t.Fatal(err)
		}
	}
	general, _, _ := s.EnsurePlace(ctx, -100, 0)
	topic, _, _ := s.EnsurePlace(ctx, -100, 7)
	_, _, _ = s.EnsurePlace(ctx, -100, 8) // без встречи
	revoked, _, _ := s.EnsurePlace(ctx, -100, 9)
	gone, _, _ := s.EnsurePlace(ctx, -100, 10)
	other, _, _ := s.EnsurePlace(ctx, -200, 0)
	bind(general, room)
	bind(topic, "1f8fad5b-d9cb-469f-a165-70867728950e")
	bind(revoked, "2f8fad5b-d9cb-469f-a165-70867728950e")
	bind(gone, "3f8fad5b-d9cb-469f-a165-70867728950e")
	bind(other, "4f8fad5b-d9cb-469f-a165-70867728950e")
	if _, err := s.RevokeBinding(ctx, revoked.ID, "2f8fad5b-d9cb-469f-a165-70867728950e",
		store.RevokedRoomGone); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkTopicPlacesGone(ctx, -100); err != nil {
		t.Fatal(err)
	}
	// Тему 7 снова спросили: она жива, а 10 осталась ушедшей.
	if _, _, err := s.EnsurePlace(ctx, -100, 7); err != nil {
		t.Fatal(err)
	}

	bound, err := s.BoundPlaces(ctx, -100)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, p := range bound {
		ids = append(ids, p.ID)
		if p.Gone || p.Meeting != "Игры" || p.ChatID != -100 {
			t.Errorf("место %+v: ждали живое с встречей «Игры»", p)
		}
	}
	slices.Sort(ids)
	want := []string{general.ID, topic.ID}
	slices.Sort(want)
	if !slices.Equal(ids, want) {
		t.Fatalf("места с встречей %v, ждали %v", ids, want)
	}
	if none, err := s.BoundPlaces(ctx, -300); err != nil || len(none) != 0 {
		t.Fatalf("беседа без мест: %v, %v", none, err)
	}

	if p, found, err := s.PlaceOf(ctx, -100, 7); err != nil || !found || p.ID != topic.ID || p.Meeting != "Игры" {
		t.Fatalf("PlaceOf темы: %+v, %v, %v", p, found, err)
	}
	if p, found, err := s.PlaceOf(ctx, -100, 10); err != nil || !found || !p.Gone {
		t.Fatalf("PlaceOf ушедшей темы: %+v, %v, %v — ждали ушедшее место", p, found, err)
	}
	if _, found, err := s.PlaceOf(ctx, -100, 11); err != nil || found {
		t.Fatalf("PlaceOf темы без места: %v, %v", found, err)
	}
	if n := placesOf(t, address, -100); n != 5 {
		t.Fatalf("мест беседы %d, ждали 5: PlaceOf не заводит", n)
	}
}

func TestEnsureIdentityKeepsLanguage(t *testing.T) {
	// Вход на сайте (шаг 6) языка Telegram не знает: токен его не несёт, и человек приходит с пустым языком. Пустой
	// язык прежнего не затирает — имя и @username при этом свежие; названный язык заменяет прежний, как раньше.
	s, _ := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: annaID, FirstName: "Анна", Username: "anna", LanguageCode: "ru"}
	first := identified(t, s, anna)
	person := func() store.Person {
		t.Helper()
		p, _, found, err := s.Identity(ctx, annaID)
		if err != nil || !found {
			t.Fatalf("Identity: %v, найдено %v", err, found)
		}
		return p
	}

	site := store.Person{UserID: annaID, FirstName: "Аня", LastName: "Смирнова", Username: "anya"}
	if again := identified(t, s, site); !bytes.Equal(again, first) {
		t.Fatal("вход на сайте дал другую личность")
	}
	want := site
	want.LanguageCode = "ru"
	if got := person(); got != want {
		t.Fatalf("после входа на сайте: %+v; ждали свежее имя и прежний язык %+v", got, want)
	}
	// Mini App называет язык — он и остаётся; следующий вход на сайте его снова не трогает.
	site.LanguageCode = "de"
	identified(t, s, site)
	site.LanguageCode = ""
	identified(t, s, site)
	if got := person(); got.LanguageCode != "de" {
		t.Fatalf("язык после Mini App и входа на сайте: %q, ждали de", got.LanguageCode)
	}
	// Человек, впервые пришедший с сайта, — без языка.
	identified(t, s, store.Person{UserID: borisID, FirstName: "Борис"})
	if p, _, found, err := s.Identity(ctx, borisID); err != nil || !found || p.LanguageCode != "" {
		t.Fatalf("новый человек с сайта: %+v, %v, %v; ждали пустой язык", p, found, err)
	}
}

// hashOf — хэш личности человека в учёте; пусто — NULL.
func hashOf(t *testing.T, address string, userID int64) string {
	t.Helper()
	var hash string
	scan(t, address, "SELECT coalesce(identity_hash, '') FROM telegram.people WHERE user_id = $1", []any{userID},
		&hash)
	return hash
}

func TestIdentityHashVector(t *testing.T) {
	// Общий образец с ядром (`TelegramController.identityHash`): SHA-256 строки `identity:` + base64url личности без
	// `=`, hex. По этому хэшу служба узнаёт своих людей в снимке присутствия ядра.
	identity := make([]byte, store.IdentitySize)
	for i := range identity {
		identity[i] = byte(i)
	}
	const want = "af3a4a6e368bfbf94261dba894cf1ef0132f7b0aa46f016159c8886f8c1d41ea"
	if got := store.IdentityHash(identity); got != want {
		t.Fatalf("IdentityHash(0…31) = %s, ядро считает %s", got, want)
	}
}

func TestMigrationBackfillsIdentityHash(t *testing.T) {
	// Люди, заведённые до шага 5 (миграции до 0008): `0009` считает хэш тем же правилом, что служба, а посещениям
	// ставит подтверждение членства временем последнего открытия.
	address := storetest.Database(t)
	s := open(t, address)
	ctx := t.Context()
	if err := s.MigrateUpTo(ctx, 8); err != nil {
		t.Fatalf("миграции до 0008: %v", err)
	}
	if applied := versions(t, address); len(applied) != 8 {
		t.Fatalf("применено %d миграций, ждали 8", len(applied))
	}
	identity := bytes.Repeat([]byte{0xFB, 0xFF, 0x3E}, 11)[:store.IdentitySize] // в base64 — и `+`, и `/`
	conn := connect(t, address)
	insert := func(sql string, args ...any) {
		t.Helper()
		if code := exec(t, conn, sql, args...); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	insert("INSERT INTO telegram.people (user_id, first_name, identity) VALUES (8000000002, 'Анна', $1)", identity)
	insert("INSERT INTO telegram.people (user_id, first_name) VALUES (8000000003, 'Борис')")
	insert("INSERT INTO telegram.places (id, chat_id, thread_id) VALUES ('pAAAAAAAAAAAAAAAAAAAAAA', -100, 0)")
	insert(`INSERT INTO telegram.visits (user_id, place_id, first_at, last_at) VALUES (8000000002,
		'pAAAAAAAAAAAAAAAAAAAAAA', now() - interval '3 days', now() - interval '2 days')`)

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if got, want := hashOf(t, address, 8000000002), store.IdentityHash(identity); got != want {
		t.Fatalf("хэш после 0009 = %q, служба считает %q", got, want)
	}
	if got := hashOf(t, address, 8000000003); got != "" {
		t.Fatalf("у человека без личности хэш %q, ждали NULL", got)
	}
	var last, member time.Time
	scan(t, address, "SELECT last_at, member_at FROM telegram.visits WHERE user_id = 8000000002", nil, &last,
		&member)
	if !member.Equal(last) {
		t.Fatalf("member_at прежнего посещения %s, ждали время последнего открытия %s", member, last)
	}
	// Заведённые после миграции получают столбцы по умолчанию: не «Невидимка», без номера Cord.
	var invisible, numbered bool
	scan(t, address, "SELECT invisible, cord_no IS NOT NULL FROM telegram.people WHERE user_id = 8000000002", nil,
		&invisible, &numbered)
	if invisible || numbered {
		t.Fatalf("после 0009: invisible %v, номер Cord есть — %v; ждали false и NULL", invisible, numbered)
	}
}

func TestEnsureIdentityWritesHash(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	// Новый человек — хэш вместе с личностью.
	anna, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000002, FirstName: "Анна"}, unrevoked())
	if err != nil {
		t.Fatal(err)
	}
	if got, want := hashOf(t, address, 8000000002), store.IdentityHash(anna); got != want {
		t.Fatalf("хэш нового человека %q, ждали %q", got, want)
	}
	// Знакомый без личности (добавил бота) получает их вместе при первом входе.
	if err := s.UpsertPerson(ctx, store.Person{UserID: 8000000003, FirstName: "Борис"}); err != nil {
		t.Fatal(err)
	}
	if got := hashOf(t, address, 8000000003); got != "" {
		t.Fatalf("хэш у человека без личности: %q", got)
	}
	boris, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000003, FirstName: "Борис"}, unrevoked())
	if err != nil {
		t.Fatal(err)
	}
	if got, want := hashOf(t, address, 8000000003), store.IdentityHash(boris); got != want {
		t.Fatalf("хэш знакомого %q, ждали %q", got, want)
	}
	// Личность есть, а хэша нет (человека завела служба до шага 5, пока шла выкатка): следующий вход его дописывает —
	// от прежней личности, а не от новой.
	conn := connect(t, address)
	if code := exec(t, conn, "UPDATE telegram.people SET identity_hash = NULL WHERE user_id = 8000000002"); code != "" {
		t.Fatalf("сброс хэша: %s", code)
	}
	again, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000002, FirstName: "Аня"}, unrevoked())
	if err != nil || !bytes.Equal(again, anna) {
		t.Fatalf("повторный вход: личность %x, %v; ждали прежнюю", again, err)
	}
	if got, want := hashOf(t, address, 8000000002), store.IdentityHash(anna); got != want {
		t.Fatalf("пустой хэш не дописан: %q, ждали %q", got, want)
	}
	// Хэш на месте — повторный вход его не трогает.
	if _, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000003, FirstName: "Боря"}, unrevoked()); err != nil {
		t.Fatal(err)
	}
	if got, want := hashOf(t, address, 8000000003), store.IdentityHash(boris); got != want {
		t.Fatalf("хэш после повторного входа %q, ждали прежний %q", got, want)
	}
}

func TestFillIdentityHashes(t *testing.T) {
	// Служба до шага 5 при выкатке (и после отката) заводит людей с личностью, но без хэша: служба дозаполняет их при
	// запуске — тем же кодом, что считает хэш всегда.
	s, address := migratedAt(t)
	ctx := t.Context()
	identities := map[int64][]byte{}
	for _, id := range []int64{8000000002, 8000000003, 8000000004} {
		identity, err := s.EnsureIdentity(ctx, store.Person{UserID: id, FirstName: "Человек"}, unrevoked())
		if err != nil {
			t.Fatal(err)
		}
		identities[id] = identity
	}
	if err := s.UpsertPerson(ctx, store.Person{UserID: 8000000005, FirstName: "Вера"}); err != nil {
		t.Fatal(err)
	}
	conn := connect(t, address)
	if code := exec(t, conn, "UPDATE telegram.people SET identity_hash = NULL WHERE user_id <> 8000000004"); code != "" {
		t.Fatalf("сброс хэшей: %s", code)
	}

	filled, err := s.FillIdentityHashes(ctx)
	if err != nil || filled != 2 {
		t.Fatalf("FillIdentityHashes = %d, %v; ждали двоих", filled, err)
	}
	for id, identity := range identities {
		if got, want := hashOf(t, address, id), store.IdentityHash(identity); got != want {
			t.Errorf("хэш после дозаполнения %q, ждали %q", got, want)
		}
	}
	if got := hashOf(t, address, 8000000005); got != "" {
		t.Fatalf("человеку без личности дописан хэш %q", got)
	}
	if filled, err := s.FillIdentityHashes(ctx); err != nil || filled != 0 {
		t.Fatalf("повторный FillIdentityHashes = %d, %v; ждали 0", filled, err)
	}
}
