package store_test

import (
	"bytes"
	"errors"
	"slices"
	"testing"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

func TestIdentityIsKept(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	anna := store.Person{UserID: 8000000002, FirstName: "Анна", LastName: "Смирнова", Username: "anna",
		LanguageCode: "ru"}

	first, err := s.EnsureIdentity(ctx, anna)
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 32 || bytes.Equal(first, make([]byte, 32)) {
		t.Fatalf("личность %d байт (%x), ждали 32 случайных", len(first), first)
	}
	// Второй вход — та же личность, а имя, @username и язык — последние из Telegram.
	anna.FirstName, anna.Username, anna.LanguageCode = "Аня", "anya", "en"
	again, err := s.EnsureIdentity(ctx, anna)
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
	boris, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000003, FirstName: "Борис"})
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
	if vera, err := s.EnsureIdentity(ctx, store.Person{UserID: 8000000004, FirstName: "Вера"}); err != nil ||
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
	if err := s.SetDoorText(ctx, place.ID, 41, true, "Старая"); err != nil {
		t.Fatal(err)
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.DoorTitle != "Планёрка" || p.DoorHint {
		t.Fatalf("правка чужой двери тронула эту: %+v", p)
	}
	if err := s.SetDoorText(ctx, place.ID, 42, true, ""); err != nil {
		t.Fatal(err)
	}
	if p, _, _ := s.PlaceByID(ctx, place.ID); p.DoorTitle != "" || !p.DoorHint || !p.DoorPinned {
		t.Fatalf("после правки текста: %+v", p)
	}
	if err := s.SetDoorText(ctx, place.ID, 42, false, "Планёрка"); err != nil {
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
