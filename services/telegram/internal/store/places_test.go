package store_test

import (
	"context"
	"regexp"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store/storetest"
)

// placeIDShape — вид номера места: `p` и 22 знака base64url (16 случайных байт без `=`).
var placeIDShape = regexp.MustCompile(`^p[A-Za-z0-9_-]{22}$`)

// migratedAt — служба на новой базе с миграциями и адрес этой базы: часть проверок идёт прямо в SQL.
func migratedAt(t *testing.T) (*store.Store, string) {
	t.Helper()
	address := storetest.Database(t)
	s := open(t, address)
	if err := s.Migrate(t.Context()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return s, address
}

// scan читает одну строку запроса прямо в базе (имена — с `telegram.`: у своего соединения схемы в пути нет).
func scan(t *testing.T, address, sql string, args []any, dest ...any) {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if err := conn.QueryRow(t.Context(), sql, args...).Scan(dest...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// placesOf — сколько мест у беседы.
func placesOf(t *testing.T, address string, chatID int64) int {
	t.Helper()
	var count int
	scan(t, address, "SELECT count(*) FROM telegram.places WHERE chat_id = $1", []any{chatID}, &count)
	return count
}

// mustPlace — место по номеру; его нет — тест падает.
func mustPlace(t *testing.T, s *store.Store, id string) store.Place {
	t.Helper()
	place, found, err := s.PlaceByID(t.Context(), id)
	if err != nil || !found {
		t.Fatalf("PlaceByID(%s) = %+v, %v, %v; ждали место", id, place, found, err)
	}
	return place
}

// mustChat — беседа по номеру; её нет — тест падает.
func mustChat(t *testing.T, s *store.Store, id int64) store.Chat {
	t.Helper()
	chat, found, err := s.ChatByID(t.Context(), id)
	if err != nil || !found {
		t.Fatalf("ChatByID(%d) = %+v, %v, %v; ждали беседу", id, chat, found, err)
	}
	return chat
}

func TestPlaceIDShape(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	// Беседы в учёте нет, а место заводится: внешних ключей к беседам у мест нет — переезд меняет chat_id.
	seen := map[string]bool{}
	for thread := range int64(20) {
		place, created, err := s.EnsurePlace(ctx, -100, thread)
		if err != nil || !created {
			t.Fatalf("EnsurePlace(-100, %d) = %+v, %v, %v; ждали новое место", thread, place, created, err)
		}
		if !placeIDShape.MatchString(place.ID) {
			t.Fatalf("номер места %q не вида p + 22 знака base64url", place.ID)
		}
		if seen[place.ID] {
			t.Fatalf("номер места %q выдан дважды", place.ID)
		}
		seen[place.ID] = true
		want := store.Place{ID: place.ID, ChatID: -100, ThreadID: thread}
		if place != want {
			t.Fatalf("EnsurePlace(-100, %d) = %+v; ждали %+v", thread, place, want)
		}
		if got := mustPlace(t, s, place.ID); got != want {
			t.Fatalf("PlaceByID = %+v; ждали %+v", got, want)
		}
	}
	if place, found, err := s.PlaceByID(ctx, "pAAAAAAAAAAAAAAAAAAAAAA"); err != nil || found {
		t.Fatalf("PlaceByID неизвестного номера = %+v, %v, %v; ждали «нет» без ошибки", place, found, err)
	}
}

func TestEnsurePlaceOnce(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	first, created, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil || !created {
		t.Fatalf("первый EnsurePlace = %+v, %v, %v; ждали новое место", first, created, err)
	}
	second, created, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil || created || second.ID != first.ID {
		t.Fatalf("второй EnsurePlace = %+v, %v, %v; ждали прежнее место %s", second, created, err, first.ID)
	}

	// Дверь записывается и переживает повторный EnsurePlace: живое место не трогается.
	if err := s.SetDoor(ctx, first.ID, store.Door{MessageID: 42, Pinned: true}); err != nil {
		t.Fatalf("SetDoor: %v", err)
	}
	third, created, err := s.EnsurePlace(ctx, -100, 0)
	want := store.Place{ID: first.ID, ChatID: -100, DoorMessageID: 42, DoorPinned: true}
	if err != nil || created || third != want {
		t.Fatalf("EnsurePlace после двери = %+v, %v, %v; ждали %+v", third, created, err, want)
	}
	if err := s.SetDoor(ctx, first.ID, store.Door{MessageID: 43}); err != nil {
		t.Fatalf("SetDoor без закрепа: %v", err)
	}
	want = store.Place{ID: first.ID, ChatID: -100, DoorMessageID: 43}
	if got := mustPlace(t, s, first.ID); got != want {
		t.Fatalf("после второй двери место = %+v; ждали %+v", got, want)
	}
	if err := s.SetDoor(ctx, "pAAAAAAAAAAAAAAAAAAAAAA", store.Door{MessageID: 44}); err == nil {
		t.Fatal("SetDoor неизвестного места прошёл без ошибки")
	}
}

func TestDoorHint(t *testing.T) {
	// Дверь, поставленная без права закрепа, несёт подсказку в тексте — отметка у места (миграция 0003).
	s := migrated(t)
	ctx := t.Context()
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, door := range []store.Door{
		{MessageID: 42, Hint: true},
		{MessageID: 42, Pinned: true, Hint: true},
		{MessageID: 42, Pinned: true},
		{MessageID: 43, Hint: true},
	} {
		if err := s.SetDoor(ctx, place.ID, door); err != nil {
			t.Fatalf("SetDoor(%+v): %v", door, err)
		}
		want := store.Place{ID: place.ID, ChatID: -100, DoorMessageID: door.MessageID, DoorPinned: door.Pinned,
			DoorHint: door.Hint}
		if got := mustPlace(t, s, place.ID); got != want {
			t.Fatalf("после SetDoor(%+v) место %+v; ждали %+v", door, got, want)
		}
	}
	// Без двери нет и подсказки.
	if err := s.SetDoor(ctx, place.ID, store.Door{Hint: true}); err == nil {
		t.Fatal("подсказка без двери записалась")
	}
	// Место ушло и ожило — прежняя дверь с её подсказкой забыта.
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatal(err)
	}
	again, _, err := s.EnsurePlace(ctx, -100, 0)
	if want := (store.Place{ID: place.ID, ChatID: -100}); err != nil || again != want {
		t.Fatalf("ожившее место = %+v, %v; ждали %+v", again, err, want)
	}
}

func TestDoorLost(t *testing.T) {
	// Дверь, которой Telegram не нашёл (удалили в беседе), — потерянная (миграция 0004): без номера сообщения, закрепа
	// и подсказки. Сбрасывают признак новая дверь (SetDoor) и ожившее место (EnsurePlace после выхода).
	s, address := migratedAt(t)
	ctx := t.Context()
	place, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetDoor(ctx, place.ID, store.Door{MessageID: 42, Pinned: true, Hint: true}); err != nil {
		t.Fatal(err)
	}
	// Ответ о другом сообщении (дверь с тех пор поставили заново) нынешнюю не теряет.
	if err := s.MarkDoorLost(ctx, place.ID, 41); err != nil {
		t.Fatalf("MarkDoorLost чужого сообщения: %v", err)
	}
	want := store.Place{ID: place.ID, ChatID: -100, DoorMessageID: 42, DoorPinned: true, DoorHint: true}
	if got := mustPlace(t, s, place.ID); got != want {
		t.Fatalf("после MarkDoorLost чужого сообщения место %+v; ждали %+v", got, want)
	}
	if err := s.MarkDoorLost(ctx, place.ID, 42); err != nil {
		t.Fatalf("MarkDoorLost: %v", err)
	}
	lost := store.Place{ID: place.ID, ChatID: -100, DoorLost: true}
	if got := mustPlace(t, s, place.ID); got != lost {
		t.Fatalf("после MarkDoorLost место %+v; ждали %+v", got, lost)
	}
	if got, _, err := s.EnsurePlace(ctx, -100, 0); err != nil || got != lost {
		t.Fatalf("EnsurePlace живого места с потерянной дверью = %+v, %v; ждали %+v", got, err, lost)
	}
	// Потерянная дверь — без номера сообщения: так велит ограничение таблицы.
	var violated bool
	conn, err := pgx.Connect(ctx, address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(ctx, "UPDATE telegram.places SET door_message_id = 7 WHERE id = $1", place.ID); err != nil {
		violated = true
	}
	if !violated {
		t.Fatal("потерянная дверь с номером сообщения записалась")
	}

	// Новая дверь — признак снят.
	if err := s.SetDoor(ctx, place.ID, store.Door{MessageID: 43}); err != nil {
		t.Fatal(err)
	}
	if got := mustPlace(t, s, place.ID); got != (store.Place{ID: place.ID, ChatID: -100, DoorMessageID: 43}) {
		t.Fatalf("после новой двери место %+v", got)
	}
	// Ожившее место — тоже.
	if err := s.MarkDoorLost(ctx, place.ID, 43); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatal(err)
	}
	if got, _, err := s.EnsurePlace(ctx, -100, 0); err != nil || got != (store.Place{ID: place.ID, ChatID: -100}) {
		t.Fatalf("ожившее место = %+v, %v; ждали без двери и без потери", got, err)
	}
	// Места нет — не ошибка.
	if err := s.MarkDoorLost(ctx, "pAAAAAAAAAAAAAAAAAAAAAA", 43); err != nil {
		t.Fatalf("MarkDoorLost неизвестного места: %v", err)
	}
}

func TestEnsurePlaceRace(t *testing.T) {
	s := migrated(t)
	// Пачка событий одной беседы разом (добавление, `/start`, `/cord`): место на (беседа, тема) — ровно одно.
	const racers = 10
	start := make(chan struct{})
	ids := make([]string, racers)
	created := make([]bool, racers)
	var wg sync.WaitGroup
	for i := range racers {
		wg.Go(func() {
			<-start
			place, fresh, err := s.EnsurePlace(t.Context(), -100, 7)
			if err != nil {
				t.Errorf("EnsurePlace гонщика %d: %v", i+1, err)
			}
			ids[i], created[i] = place.ID, fresh
		})
	}
	close(start)
	wg.Wait()
	count := 0
	for i := range racers {
		if ids[i] != ids[0] {
			t.Fatalf("гонщики получили разные места: %v", ids)
		}
		if created[i] {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("«создано сейчас» у %d гонщиков из %d, ждали ровно у одного", count, racers)
	}
}

func TestChatLeftAndRejoin(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	chat := store.Chat{ID: -100, Type: "supergroup", Title: "Беседа", IsForum: true, Status: "active",
		BotStatus: "administrator", CanPin: true, CanManageTopics: true, PhotoFileUniqueID: "photo-1", AddedBy: 7}
	if err := s.UpsertChat(ctx, chat); err != nil {
		t.Fatalf("UpsertChat: %v", err)
	}
	general, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	topic, _, err := s.EnsurePlace(ctx, -100, 5)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetDoor(ctx, general.ID, store.Door{MessageID: 42, Pinned: true}); err != nil {
		t.Fatal(err)
	}
	other, _, err := s.EnsurePlace(ctx, -300, 0)
	if err != nil {
		t.Fatal(err)
	}

	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatalf("MarkChatLeft: %v", err)
	}
	if got := mustChat(t, s, -100); got.Status != "left" {
		t.Fatalf("после MarkChatLeft беседа %+v; ждали status left", got)
	}
	var leftAt *time.Time
	scan(t, address, "SELECT left_at FROM telegram.chats WHERE id = -100", nil, &leftAt)
	if leftAt == nil {
		t.Fatal("после MarkChatLeft left_at пуст")
	}
	for _, id := range []string{general.ID, topic.ID} {
		if got := mustPlace(t, s, id); !got.Gone {
			t.Fatalf("после MarkChatLeft место %+v не ушедшее", got)
		}
	}
	if got := mustPlace(t, s, other.ID); got.Gone {
		t.Fatalf("MarkChatLeft одной беседы задел место другой: %+v", got)
	}
	// Повторный выход ничего не ломает.
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatalf("повторный MarkChatLeft: %v", err)
	}

	// Бота добавили снова: беседа активна, добавивший прежний, место — с прежним номером, но без старой двери:
	// дверь ставится заново.
	chat.AddedBy = 0
	if err := s.UpsertChat(ctx, chat); err != nil {
		t.Fatalf("UpsertChat снова: %v", err)
	}
	if got := mustChat(t, s, -100); got.Status != "active" || got.AddedBy != 7 {
		t.Fatalf("после возврата беседа %+v; ждали active и добавившего 7", got)
	}
	scan(t, address, "SELECT left_at FROM telegram.chats WHERE id = -100", nil, &leftAt)
	if leftAt != nil {
		t.Fatalf("после возврата left_at = %v; ждали пусто", *leftAt)
	}
	again, created, err := s.EnsurePlace(ctx, -100, 0)
	want := store.Place{ID: general.ID, ChatID: -100}
	if err != nil || created || again != want {
		t.Fatalf("EnsurePlace после возврата = %+v, %v, %v; ждали %+v", again, created, err, want)
	}
	if got := mustPlace(t, s, general.ID); got != want {
		t.Fatalf("PlaceByID после возврата = %+v; ждали %+v", got, want)
	}
	// Место темы оживает, только когда его снова спросят.
	if got := mustPlace(t, s, topic.ID); !got.Gone {
		t.Fatalf("место темы ожило само: %+v", got)
	}
}

func TestMigrateChatMovesPlaces(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	old := store.Chat{ID: -100, Type: "group", Title: "Беседа", Status: "active", BotStatus: "administrator",
		CanPin: true, CanManageTopics: true, PhotoFileUniqueID: "photo-1", AddedBy: 7}
	if err := s.UpsertChat(ctx, old); err != nil {
		t.Fatal(err)
	}
	general, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetDoor(ctx, general.ID, store.Door{MessageID: 42, Pinned: true}); err != nil {
		t.Fatal(err)
	}
	topicPlace, _, err := s.EnsurePlace(ctx, -100, 5)
	if err != nil {
		t.Fatal(err)
	}
	topic := store.Topic{ChatID: -100, ThreadID: 5, Name: "ДОТА", IconColor: 0x6FB9F0, IconCustomEmojiID: "emoji-1"}
	if err := s.UpsertTopic(ctx, topic); err != nil {
		t.Fatal(err)
	}

	// Повторный переезд (оба события пары — `migrate_to_chat_id` и `migrate_from_chat_id`) — без ошибок и дублей.
	for round := 1; round <= 2; round++ {
		if err := s.MigrateChat(ctx, -100, -200); err != nil {
			t.Fatalf("MigrateChat, круг %d: %v", round, err)
		}
		if got := mustChat(t, s, -100); got.Status != "migrated" {
			t.Fatalf("круг %d: старая беседа %+v; ждали migrated", round, got)
		}
		var migratedTo int64
		scan(t, address, "SELECT migrated_to FROM telegram.chats WHERE id = -100", nil, &migratedTo)
		if migratedTo != -200 {
			t.Fatalf("круг %d: migrated_to = %d; ждали -200", round, migratedTo)
		}
		wantChat := store.Chat{ID: -200, Type: "supergroup", Title: "Беседа", Status: "active",
			BotStatus: "administrator", CanPin: true, CanManageTopics: true, PhotoFileUniqueID: "photo-1", AddedBy: 7}
		if got := mustChat(t, s, -200); got != wantChat {
			t.Fatalf("круг %d: новая беседа %+v; ждали %+v", round, got, wantChat)
		}
		wantGeneral := store.Place{ID: general.ID, ChatID: -200, DoorMessageID: 42, DoorPinned: true}
		if got := mustPlace(t, s, general.ID); got != wantGeneral {
			t.Fatalf("круг %d: место беседы %+v; ждали %+v", round, got, wantGeneral)
		}
		if got := mustPlace(t, s, topicPlace.ID); got != (store.Place{ID: topicPlace.ID, ChatID: -200, ThreadID: 5}) {
			t.Fatalf("круг %d: место темы %+v; ждали на -200 с прежним номером", round, got)
		}
		if got, created, err := s.EnsurePlace(ctx, -200, 0); err != nil || created || got.ID != general.ID {
			t.Fatalf("круг %d: EnsurePlace(-200, 0) = %+v, %v, %v; ждали прежний номер %s",
				round, got, created, err, general.ID)
		}
		wantTopic := topic
		wantTopic.ChatID = -200
		if got, found, err := s.Topic(ctx, -200, 5); err != nil || !found || got != wantTopic {
			t.Fatalf("круг %d: тема на -200 = %+v, %v, %v; ждали %+v", round, got, found, err, wantTopic)
		}
		if got, found, err := s.Topic(ctx, -100, 5); err != nil || found {
			t.Fatalf("круг %d: тема осталась на -100: %+v, %v, %v", round, got, found, err)
		}
		if old, moved := placesOf(t, address, -100), placesOf(t, address, -200); old != 0 || moved != 2 {
			t.Fatalf("круг %d: мест у -100 %d, у -200 %d; ждали 0 и 2", round, old, moved)
		}
	}

	// Выход бота из старой беседы после переезда (запоздалое событие) не стирает отметку переезда.
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatal(err)
	}
	if got := mustChat(t, s, -100); got.Status != "migrated" {
		t.Fatalf("MarkChatLeft переехавшей беседы: %+v; ждали migrated", got)
	}
	if got := mustPlace(t, s, general.ID); got.Gone {
		t.Fatalf("MarkChatLeft старой беседы задел переехавшее место: %+v", got)
	}
}

func TestMigrateChatIntoKnownChat(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	// Событие новой беседы пришло раньше: она уже в учёте — со своим названием, без добавившего и прав бота, и с
	// местом General, заведённым до переезда.
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "group", Title: "Старая", Status: "active",
		BotStatus: "administrator", CanPin: true, PhotoFileUniqueID: "photo-1", AddedBy: 7}); err != nil {
		t.Fatal(err)
	}
	fresh := store.Chat{ID: -200, Type: "supergroup", Title: "Новая", IsForum: true, Status: "active"}
	if err := s.UpsertChat(ctx, fresh); err != nil {
		t.Fatal(err)
	}
	oldGeneral, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	oldTopic, _, err := s.EnsurePlace(ctx, -100, 5)
	if err != nil {
		t.Fatal(err)
	}
	newGeneral, _, err := s.EnsurePlace(ctx, -200, 0)
	if err != nil {
		t.Fatal(err)
	}

	for round := 1; round <= 2; round++ {
		if err := s.MigrateChat(ctx, -100, -200); err != nil {
			t.Fatalf("MigrateChat, круг %d: %v", round, err)
		}
		// Свои поля новой беседы остаются, пустые — из старой.
		want := store.Chat{ID: -200, Type: "supergroup", Title: "Новая", IsForum: true, Status: "active",
			BotStatus: "administrator", CanPin: true, PhotoFileUniqueID: "photo-1", AddedBy: 7}
		if got := mustChat(t, s, -200); got != want {
			t.Fatalf("круг %d: новая беседа %+v; ждали %+v", round, got, want)
		}
		// Место General новой беседы остаётся, старое — ушедшее на старом номере беседы; его номер не
		// переиспользуется.
		if got := mustPlace(t, s, newGeneral.ID); got != (store.Place{ID: newGeneral.ID, ChatID: -200}) {
			t.Fatalf("круг %d: место новой беседы %+v", round, got)
		}
		if got := mustPlace(t, s, oldGeneral.ID); got.ChatID != -100 || !got.Gone {
			t.Fatalf("круг %d: старое место General %+v; ждали ушедшее на -100", round, got)
		}
		if got := mustPlace(t, s, oldTopic.ID); got != (store.Place{ID: oldTopic.ID, ChatID: -200, ThreadID: 5}) {
			t.Fatalf("круг %d: место темы %+v; ждали на -200 с прежним номером", round, got)
		}
		if moved := placesOf(t, address, -200); moved != 2 {
			t.Fatalf("круг %d: мест у -200 %d; ждали 2", round, moved)
		}
	}
}

func TestMigrateLeftChatStaysLeft(t *testing.T) {
	// Бота удалили из группы (беседа `left`), а переезд всё же пришёл (выход из беседы непроверяющего сорвался):
	// новая беседа заводится тоже `left`, со временем выхода, — переезд ушедшую беседу не оживляет. Места переезжают
	// ушедшими.
	s, address := migratedAt(t)
	ctx := t.Context()
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "group", Title: "Беседа", Status: "active",
		BotStatus: "administrator", CanPin: true, AddedBy: 7}); err != nil {
		t.Fatal(err)
	}
	general, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatal(err)
	}
	if err := s.MigrateChat(ctx, -100, -200); err != nil {
		t.Fatalf("MigrateChat: %v", err)
	}
	want := store.Chat{ID: -200, Type: "supergroup", Title: "Беседа", Status: "left", BotStatus: "administrator",
		CanPin: true, AddedBy: 7}
	if got := mustChat(t, s, -200); got != want {
		t.Fatalf("новая беседа %+v; ждали %+v", got, want)
	}
	var leftAt *time.Time
	scan(t, address, "SELECT left_at FROM telegram.chats WHERE id = -200", nil, &leftAt)
	if leftAt == nil {
		t.Fatal("у ушедшей новой беседы нет времени выхода")
	}
	if got := mustPlace(t, s, general.ID); got.ChatID != -200 || !got.Gone {
		t.Fatalf("место %+v; ждали ушедшим на -200", got)
	}
	if got := mustChat(t, s, -100); got.Status != "migrated" {
		t.Fatalf("старая беседа %+v; ждали migrated", got)
	}
}

func TestMigrateUnknownChat(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	// Старой беседы в учёте нет (бот был в ней до учёта): новая не заводится пустой — её учтут по своему событию, —
	// а старая отмечается переехавшей, чтобы запоздалые события не завели её заново.
	if err := s.MigrateChat(ctx, -100, -200); err != nil {
		t.Fatalf("MigrateChat: %v", err)
	}
	if got, found, err := s.ChatByID(ctx, -200); err != nil || found {
		t.Fatalf("новая беседа без старой = %+v, %v, %v; ждали «нет»", got, found, err)
	}
	if got := mustChat(t, s, -100); got.Status != "migrated" {
		t.Fatalf("старая беседа %+v; ждали migrated", got)
	}
	if err := s.MigrateChat(ctx, -100, -100); err == nil {
		t.Fatal("переезд беседы в саму себя прошёл без ошибки")
	}
}

func TestUpsertChatKeepsAdder(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	if got, found, err := s.ChatByID(ctx, -100); err != nil || found {
		t.Fatalf("ChatByID неизвестной беседы = %+v, %v, %v; ждали «нет»", got, found, err)
	}
	chat := store.Chat{ID: -100, Type: "supergroup", Title: "Беседа", Status: "active", BotStatus: "member",
		AddedBy: 7}
	if err := s.UpsertChat(ctx, chat); err != nil {
		t.Fatalf("UpsertChat: %v", err)
	}
	if got := mustChat(t, s, -100); got != chat {
		t.Fatalf("ChatByID = %+v; ждали %+v", got, chat)
	}

	// Повтор без добавившего (ленивый учёт, смена названия, прав) остальное меняет, а добавившего не стирает.
	update := store.Chat{ID: -100, Type: "supergroup", Title: "Новое имя", IsForum: true, Status: "active",
		BotStatus: "administrator", CanPin: true, CanManageTopics: true, PhotoFileUniqueID: "photo-2"}
	if err := s.UpsertChat(ctx, update); err != nil {
		t.Fatal(err)
	}
	want := update
	want.AddedBy = 7
	if got := mustChat(t, s, -100); got != want {
		t.Fatalf("после UpsertChat без добавившего = %+v; ждали %+v", got, want)
	}
	// Новый добавивший заменяет прежнего.
	update.AddedBy = 9
	if err := s.UpsertChat(ctx, update); err != nil {
		t.Fatal(err)
	}
	if got := mustChat(t, s, -100); got.AddedBy != 9 {
		t.Fatalf("после UpsertChat с добавившим 9 = %+v", got)
	}
	// Неизвестное состояние беседы — отказ, а не запись.
	update.Status = "gone"
	if err := s.UpsertChat(ctx, update); err == nil {
		t.Fatal("UpsertChat с состоянием gone прошёл без ошибки")
	}
}

func TestLearnChatPhoto(t *testing.T) {
	// Отпечаток фото пишется только беседе, у которой его нет; поставленный событием (он свежее сверки) остаётся.
	// Прочие поля не трогаются.
	s := migrated(t)
	ctx := t.Context()
	chat := store.Chat{ID: -100, Type: "supergroup", Title: "Беседа", Status: "active", BotStatus: "member",
		AddedBy: 7}
	if err := s.UpsertChat(ctx, chat); err != nil {
		t.Fatal(err)
	}
	if learned, err := s.LearnChatPhoto(ctx, -100, "photo-1"); err != nil || !learned {
		t.Fatalf("LearnChatPhoto = %v, %v; ждали записи", learned, err)
	}
	want := chat
	want.PhotoFileUniqueID = "photo-1"
	if got := mustChat(t, s, -100); got != want {
		t.Fatalf("ChatByID = %+v; ждали %+v", got, want)
	}
	if learned, err := s.LearnChatPhoto(ctx, -100, "photo-2"); err != nil || learned {
		t.Fatalf("отпечаток уже есть: LearnChatPhoto = %v, %v", learned, err)
	}
	if got := mustChat(t, s, -100); got.PhotoFileUniqueID != "photo-1" {
		t.Fatalf("отпечаток заменён: %q", got.PhotoFileUniqueID)
	}
	if learned, err := s.LearnChatPhoto(ctx, -200, "photo-1"); err != nil || learned {
		t.Fatalf("беседы нет: LearnChatPhoto = %v, %v", learned, err)
	}
	if _, err := s.LearnChatPhoto(ctx, -100, ""); err == nil {
		t.Fatal("пустой отпечаток прошёл без ошибки")
	}
}

func TestUpsertPerson(t *testing.T) {
	s, address := migratedAt(t)
	ctx := t.Context()
	person := store.Person{UserID: 7, FirstName: "Анна", LastName: "Ли", Username: "anna", LanguageCode: "ru"}
	if err := s.UpsertPerson(ctx, person); err != nil {
		t.Fatalf("UpsertPerson: %v", err)
	}
	// Повтор заменяет поля той же строки: человек сменил имя и язык, @username снял.
	person = store.Person{UserID: 7, FirstName: "Ann", LanguageCode: "en"}
	if err := s.UpsertPerson(ctx, person); err != nil {
		t.Fatalf("UpsertPerson поверх: %v", err)
	}
	var got store.Person
	var rows int
	scan(t, address, `SELECT user_id, first_name, last_name, username, language_code, count(*) OVER ()
		FROM telegram.people`, nil, &got.UserID, &got.FirstName, &got.LastName, &got.Username, &got.LanguageCode, &rows)
	if got != person || rows != 1 {
		t.Fatalf("people = %+v (строк %d); ждали %+v одной строкой", got, rows, person)
	}
	// Человек по номеру — язык двери берётся у добавившего бота.
	if found, ok, err := s.Person(ctx, 7); err != nil || !ok || found != person {
		t.Fatalf("Person(7) = %+v, %v, %v; ждали %+v", found, ok, err, person)
	}
	// Пустой язык прежнего не затирает (как у EnsureIdentity): сообщение без `language_code` и вход на сайте языка
	// не несут, а по нему пишутся двери и ответы бота.
	person = store.Person{UserID: 7, FirstName: "Анна"}
	if err := s.UpsertPerson(ctx, person); err != nil {
		t.Fatalf("UpsertPerson без языка: %v", err)
	}
	person.LanguageCode = "en"
	if found, ok, err := s.Person(ctx, 7); err != nil || !ok || found != person {
		t.Fatalf("после UpsertPerson без языка: %+v, %v, %v; ждали %+v — прежний язык", found, ok, err, person)
	}
	if found, ok, err := s.Person(ctx, 8); err != nil || ok {
		t.Fatalf("Person неизвестного = %+v, %v, %v; ждали «нет»", found, ok, err)
	}
}

func TestMarkTopicPlacesGone(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	general, _, err := s.EnsurePlace(ctx, -100, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetDoor(ctx, general.ID, store.Door{MessageID: 42, Pinned: true}); err != nil {
		t.Fatal(err)
	}
	var topics []store.Place
	for _, thread := range []int64{5, 9} {
		topic, _, err := s.EnsurePlace(ctx, -100, thread)
		if err != nil {
			t.Fatal(err)
		}
		topics = append(topics, topic)
	}
	other, _, err := s.EnsurePlace(ctx, -300, 5)
	if err != nil {
		t.Fatal(err)
	}

	// Темы выключили: места тем ушедшие, General — с дверью — остаётся, места другой беседы не тронуты.
	if err := s.MarkTopicPlacesGone(ctx, -100); err != nil {
		t.Fatalf("MarkTopicPlacesGone: %v", err)
	}
	if got := mustPlace(t, s, general.ID); got.Gone || got.DoorMessageID != 42 || !got.DoorPinned {
		t.Fatalf("место General после MarkTopicPlacesGone: %+v; ждали живое с дверью 42", got)
	}
	for _, topic := range topics {
		if got := mustPlace(t, s, topic.ID); !got.Gone {
			t.Fatalf("место темы после MarkTopicPlacesGone не ушедшее: %+v", got)
		}
	}
	if got := mustPlace(t, s, other.ID); got.Gone {
		t.Fatalf("MarkTopicPlacesGone одной беседы задел место другой: %+v", got)
	}
	// Повтор и беседа без мест — без ошибки.
	for _, chat := range []int64{-100, -500} {
		if err := s.MarkTopicPlacesGone(ctx, chat); err != nil {
			t.Fatalf("MarkTopicPlacesGone(%d): %v", chat, err)
		}
	}
	// Темы включили снова: место темы оживает с прежним номером, когда его спросят.
	again, created, err := s.EnsurePlace(ctx, -100, 5)
	if err != nil || created || again.ID != topics[0].ID || again.Gone {
		t.Fatalf("EnsurePlace темы после выключения = %+v, %v, %v; ждали прежний номер %s", again, created, err,
			topics[0].ID)
	}
}

func TestTopicRoundTrip(t *testing.T) {
	s := migrated(t)
	ctx := t.Context()
	if got, found, err := s.Topic(ctx, -100, 5); err != nil || found {
		t.Fatalf("Topic неизвестной темы = %+v, %v, %v; ждали «нет»", got, found, err)
	}
	topic := store.Topic{ChatID: -100, ThreadID: 5, Name: "ДОТА", IconColor: 0x6FB9F0, IconCustomEmojiID: "emoji-1"}
	if err := s.UpsertTopic(ctx, topic); err != nil {
		t.Fatalf("UpsertTopic: %v", err)
	}
	if got, found, err := s.Topic(ctx, -100, 5); err != nil || !found || got != topic {
		t.Fatalf("Topic = %+v, %v, %v; ждали %+v", got, found, err, topic)
	}
	// Та же тема в другой беседе — другая тема.
	if got, found, err := s.Topic(ctx, -300, 5); err != nil || found {
		t.Fatalf("Topic другой беседы = %+v, %v, %v; ждали «нет»", got, found, err)
	}

	// Правка темы: новое имя, эмодзи снят.
	topic.Name, topic.IconCustomEmojiID = "Кино", ""
	if err := s.UpsertTopic(ctx, topic); err != nil {
		t.Fatal(err)
	}
	if got, _, err := s.Topic(ctx, -100, 5); err != nil || got != topic {
		t.Fatalf("Topic после правки = %+v, %v; ждали %+v", got, err, topic)
	}

	for _, closed := range []bool{true, false} {
		if err := s.SetTopicClosed(ctx, -100, 5, closed); err != nil {
			t.Fatalf("SetTopicClosed(%v): %v", closed, err)
		}
		topic.Closed = closed
		if got, _, err := s.Topic(ctx, -100, 5); err != nil || got != topic {
			t.Fatalf("Topic после SetTopicClosed(%v) = %+v, %v; ждали %+v", closed, got, err, topic)
		}
	}

	// Закрыли тему, которой нет в учёте (создана до бота): тема учитывается без имени, закрытой.
	if err := s.SetTopicClosed(ctx, -100, 9, true); err != nil {
		t.Fatalf("SetTopicClosed неизвестной темы: %v", err)
	}
	want := store.Topic{ChatID: -100, ThreadID: 9, Closed: true}
	if got, found, err := s.Topic(ctx, -100, 9); err != nil || !found || got != want {
		t.Fatalf("Topic после закрытия неизвестной = %+v, %v, %v; ждали %+v", got, found, err, want)
	}
}

func TestChatTopicsByName(t *testing.T) {
	// Темы беседы для раздела «Темы» (шаг 4б): только с известным именем, по имени (затем по номеру), не больше
	// limit; чужая беседа — мимо.
	s := migrated(t)
	ctx := t.Context()
	for _, topic := range []store.Topic{
		{ChatID: -100, ThreadID: 9, Name: "Кино", Closed: true},
		{ChatID: -100, ThreadID: 5, Name: "ДОТА", IconColor: 0x6FB9F0, IconCustomEmojiID: "emoji-1"},
		{ChatID: -100, ThreadID: 12, Name: "ДОТА"},
		{ChatID: -100, ThreadID: 3},
		{ChatID: -300, ThreadID: 4, Name: "Альфа"},
	} {
		if err := s.UpsertTopic(ctx, topic); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.ChatTopics(ctx, -100, 100)
	if err != nil {
		t.Fatalf("ChatTopics: %v", err)
	}
	want := []store.Topic{
		{ChatID: -100, ThreadID: 5, Name: "ДОТА", IconColor: 0x6FB9F0, IconCustomEmojiID: "emoji-1"},
		{ChatID: -100, ThreadID: 12, Name: "ДОТА"},
		{ChatID: -100, ThreadID: 9, Name: "Кино", Closed: true},
	}
	if len(got) != len(want) {
		t.Fatalf("темы %+v, ждали %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("темы %+v, ждали %+v", got, want)
		}
	}
	if got, err := s.ChatTopics(ctx, -100, 2); err != nil || len(got) != 2 || got[1].ThreadID != 12 {
		t.Fatalf("две темы: %+v, %v", got, err)
	}
	if got, err := s.ChatTopics(ctx, -200, 100); err != nil || got == nil || len(got) != 0 {
		t.Fatalf("беседа без тем: %#v, %v; ждали пустой список", got, err)
	}
}

func TestChatLeftDropsPicture(t *testing.T) {
	// Ruling 8: бот ушёл из беседы — её картинка снята той же транзакцией, что отметила выход: в хабе её нет, а по
	// своему ключу она отдаётся ещё MediaKeep (идущая встреча держит адрес в снимке), потом её стирает чистка.
	// Картинка другой беседы на месте; повторный выход время снятия не освежает.
	s, address := migratedAt(t)
	ctx := t.Context()
	for _, id := range []int64{-100, -300} {
		if err := s.UpsertChat(ctx, store.Chat{ID: id, Type: "supergroup", Title: "Беседа", Status: "active",
			PhotoFileUniqueID: "photo-1"}); err != nil {
			t.Fatal(err)
		}
	}
	gone := put(t, s, store.MediaChat, "-100", "photo-1", "image/jpeg", jpeg)
	other := put(t, s, store.MediaChat, "-300", "photo-1", "image/jpeg", jpeg)

	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatalf("MarkChatLeft: %v", err)
	}
	if got := current(t, s, store.MediaChat, "-100", "-300"); len(got) != 1 || got["-300"].Key != other {
		t.Fatalf("после выхода действующие %v; ждали только картинку другой беседы", got)
	}
	if _, _, found := served(t, s, gone); !found {
		t.Fatal("картинка ушедшей беседы не отдаётся по своему ключу до чистки")
	}
	var replaced time.Time
	scan(t, address, "SELECT replaced_at FROM telegram.media WHERE key = $1", []any{gone}, &replaced)
	if err := s.MarkChatLeft(ctx, -100); err != nil {
		t.Fatalf("повторный MarkChatLeft: %v", err)
	}
	var again time.Time
	scan(t, address, "SELECT replaced_at FROM telegram.media WHERE key = $1", []any{gone}, &again)
	if !again.Equal(replaced) {
		t.Fatalf("повторный выход сдвинул время снятия: %s → %s", replaced, again)
	}
	if pruned, err := s.PruneMedia(ctx, replaced.Add(time.Hour)); err != nil || pruned != 1 {
		t.Fatalf("PruneMedia через MediaKeep = %d, %v; ждали стёртую картинку ушедшей беседы", pruned, err)
	}
	if _, _, found := served(t, s, other); !found {
		t.Fatal("чистка стёрла картинку другой беседы")
	}
}

func TestMigrateChatDropsOldPicture(t *testing.T) {
	// Ruling 8: группа стала супергруппой — картинка прежнего номера снята той же транзакцией, что переезд (по ключу
	// отдаётся ещё MediaKeep); у нового номера своя картинка (её кладёт добыча по спросу), и повтор переезда — второе
	// событие пары — её не трогает.
	s, _ := migratedAt(t)
	ctx := t.Context()
	if err := s.UpsertChat(ctx, store.Chat{ID: -100, Type: "group", Title: "Беседа", Status: "active",
		PhotoFileUniqueID: "photo-1"}); err != nil {
		t.Fatal(err)
	}
	old := put(t, s, store.MediaChat, "-100", "photo-1", "image/jpeg", jpeg)
	if err := s.MigrateChat(ctx, -100, -200); err != nil {
		t.Fatalf("MigrateChat: %v", err)
	}
	if got := current(t, s, store.MediaChat, "-100"); len(got) != 0 {
		t.Fatalf("после переезда у прежнего номера действующая %v", got)
	}
	if _, _, found := served(t, s, old); !found {
		t.Fatal("картинка прежнего номера не отдаётся по своему ключу до чистки")
	}
	fresh := put(t, s, store.MediaChat, "-200", mustChat(t, s, -200).PhotoFileUniqueID, "image/jpeg", jpeg)
	if err := s.MigrateChat(ctx, -100, -200); err != nil {
		t.Fatalf("повторный MigrateChat: %v", err)
	}
	if got := current(t, s, store.MediaChat, "-200")["-200"]; got != (store.MediaMark{Key: fresh, Stamp: "photo-1"}) {
		t.Fatalf("у нового номера после повтора переезда %v; ждали картинку с ключом %s", got, fresh)
	}
}
