package store_test

import (
	"bytes"
	"errors"
	"maps"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
)

// mediaKeyShape — вид ключа картинки: 22 знака base64url (16 случайных байт без `=`).
var mediaKeyShape = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// Чьи картинки в тестах: человек и беседа (текстом, как в столбце ref).
const (
	personRef = "8000000002"
	chatRef   = "-1001234567890"
)

// jpeg, png, webp — «картинки» тестов: базе важны длина и тип, не содержимое.
var (
	jpeg = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F'}
	png  = []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}
	webp = []byte{'R', 'I', 'F', 'F', 0, 0, 0, 0, 'W', 'E', 'B', 'P'}
)

// put кладёт картинку; ошибка роняет тест.
func put(t *testing.T, s *store.Store, kind, ref, stamp, contentType string, data []byte) string {
	t.Helper()
	key, err := s.PutMedia(t.Context(), store.Media{Kind: kind, Ref: ref, Stamp: stamp, ContentType: contentType,
		Bytes: data})
	if err != nil {
		t.Fatalf("PutMedia(%s, %s): %v", kind, stamp, err)
	}
	if !mediaKeyShape.MatchString(key) {
		t.Fatalf("ключ %q — ждали 22 знака base64url", key)
	}
	return key
}

// served — что отдаётся по ключу: тип и байты; found false — картинки нет.
func served(t *testing.T, s *store.Store, key string) (contentType string, data []byte, found bool) {
	t.Helper()
	contentType, data, found, err := s.MediaByKey(t.Context(), key)
	if err != nil {
		t.Fatalf("MediaByKey: %v", err)
	}
	return contentType, data, found
}

// current — действующие картинки вида kind у refs.
func current(t *testing.T, s *store.Store, kind string, refs ...string) map[string]store.MediaMark {
	t.Helper()
	marks, err := s.CurrentMedia(t.Context(), kind, refs)
	if err != nil {
		t.Fatalf("CurrentMedia: %v", err)
	}
	return marks
}

// mediaRows — сколько строк картинок в базе: всех и действующих.
func mediaRows(t *testing.T, address string) (all, live int) {
	t.Helper()
	scan(t, address, "SELECT count(*), count(*) FILTER (WHERE replaced_at IS NULL) FROM telegram.media", nil,
		&all, &live)
	return all, live
}

func TestPutMediaReplacesCurrent(t *testing.T) {
	// Новая картинка — новый ключ (по адресу всегда одни и те же байты), прежняя остаётся по своему ключу, пока её не
	// вычистят: идущая встреча держит прежний адрес в снимке.
	s, address := migratedAt(t)
	people(t, s, 8000000002)
	first := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	second := put(t, s, store.MediaPerson, personRef, "AQADstamp2", "image/png", png)
	if first == second {
		t.Fatalf("вторая картинка получила ключ первой: %s", first)
	}
	if contentType, data, found := served(t, s, first); !found || contentType != "image/jpeg" ||
		!bytes.Equal(data, jpeg) {
		t.Fatalf("прежняя по своему ключу: %v, %q, %d байт; ждали её саму", found, contentType, len(data))
	}
	if contentType, data, found := served(t, s, second); !found || contentType != "image/png" ||
		!bytes.Equal(data, png) {
		t.Fatalf("новая по своему ключу: %v, %q, %d байт; ждали её саму", found, contentType, len(data))
	}
	var firstReplaced, secondReplaced bool
	scan(t, address, "SELECT replaced_at IS NOT NULL FROM telegram.media WHERE key = $1", []any{first},
		&firstReplaced)
	scan(t, address, "SELECT replaced_at IS NOT NULL FROM telegram.media WHERE key = $1", []any{second},
		&secondReplaced)
	if !firstReplaced || secondReplaced {
		t.Fatalf("replaced_at: у прежней %v, у новой %v; ждали только у прежней", firstReplaced, secondReplaced)
	}
	want := map[string]store.MediaMark{personRef: {Key: second, Stamp: "AQADstamp2"}}
	if got := current(t, s, store.MediaPerson, personRef); !maps.Equal(got, want) {
		t.Fatalf("действующая: %v, ждали %v", got, want)
	}

	// Ключ выдаёт служба: тот, что вызывающий положил в Media, не в счёт.
	const own = "AAAAAAAAAAAAAAAAAAAAAA"
	if key, err := s.PutMedia(t.Context(), store.Media{Key: own, Kind: store.MediaEmoji, Ref: "5368324170671202286",
		Stamp: "AQADemoji", ContentType: "image/webp", Bytes: webp}); err != nil || key == own {
		t.Fatalf("PutMedia со своим ключом = %q, %v; ждали новый ключ", key, err)
	}

	// Тот же номер у другого вида — другая картинка: смена фото беседы не трогает фото человека.
	chat := put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)
	if got := current(t, s, store.MediaPerson, personRef); !maps.Equal(got, want) {
		t.Fatalf("после картинки беседы действующая человека: %v, ждали %v", got, want)
	}
	if got := current(t, s, store.MediaChat, personRef)[personRef]; got.Key != chat {
		t.Fatalf("картинка беседы: %v, ждали ключ %s", got, chat)
	}
}

func TestPutMediaSameStampKeepsKey(t *testing.T) {
	// Тот же file_unique_id — та же картинка: ключ прежний, в базу ничего не пишется.
	s, address := migratedAt(t)
	first := put(t, s, store.MediaChat, chatRef, "AQADstamp1", "image/jpeg", jpeg)
	again := put(t, s, store.MediaChat, chatRef, "AQADstamp1", "image/png", png)
	if again != first {
		t.Fatalf("тот же stamp: ключ %s, ждали прежний %s", again, first)
	}
	if all, live := mediaRows(t, address); all != 1 || live != 1 {
		t.Fatalf("строк %d, действующих %d; ждали одну", all, live)
	}
	if contentType, data, _ := served(t, s, first); contentType != "image/jpeg" || !bytes.Equal(data, jpeg) {
		t.Fatalf("после повтора по ключу %q, %d байт; ждали первую запись нетронутой", contentType, len(data))
	}
}

func TestPutMediaRace(t *testing.T) {
	// Два процесса службы (перекрытие при выкатке) кладут картинку одной беседы разом: ошибки нет ни у кого,
	// действующая одна, и каждый получил ключ, по которому картинка отдаётся. У людей — ещё и своя гонка
	// (TestOwnPictureRace).
	address := migratedAddress(t)
	stores := []*store.Store{open(t, address), open(t, address)}
	for round, stamps := range [][2]string{{"same", "same"}, {"one", "other"}} {
		for i := range 20 {
			ref := chatRef + "-" + stamps[1] + "-" + string(rune('a'+i))
			start := make(chan struct{})
			keys := make([]string, len(stores))
			errs := make([]error, len(stores))
			var wg sync.WaitGroup
			for n, s := range stores {
				wg.Go(func() {
					<-start
					keys[n], errs[n] = s.PutMedia(t.Context(), store.Media{Kind: store.MediaChat, Ref: ref,
						Stamp: stamps[n], ContentType: "image/jpeg", Bytes: jpeg})
				})
			}
			close(start)
			wg.Wait()
			for n, err := range errs {
				if err != nil {
					t.Fatalf("круг %d, служба %d: %v", round+1, n+1, err)
				}
				if _, _, found := served(t, stores[0], keys[n]); !found {
					t.Fatalf("круг %d, служба %d: по её ключу картинки нет", round+1, n+1)
				}
			}
			var live int
			scan(t, address, `SELECT count(*) FROM telegram.media WHERE kind = 'chat' AND ref = $1
				AND replaced_at IS NULL`, []any{ref}, &live)
			if live != 1 {
				t.Fatalf("круг %d: действующих %d, ждали одну", round+1, live)
			}
			if stamps[0] == stamps[1] && keys[0] != keys[1] {
				t.Fatalf("один stamp у обеих служб, а ключи разные: %s и %s", keys[0], keys[1])
			}
			mark := current(t, stores[0], store.MediaChat, ref)[ref]
			if mark.Key != keys[0] && mark.Key != keys[1] {
				t.Fatalf("круг %d: действующая — ни одна из двух положенных", round+1)
			}
		}
	}
}

// migratedAddress — адрес новой базы с применёнными миграциями (для теста с двумя службами).
func migratedAddress(t *testing.T) string {
	t.Helper()
	_, address := migratedAt(t)
	return address
}

func TestDropMedia(t *testing.T) {
	// Фото сняли: действующей больше нет, но прежний адрес жив, пока картинку не вычистят.
	s, address := migratedAt(t)
	people(t, s, 8000000002)
	key := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	other := put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)
	if err := s.DropMedia(t.Context(), store.MediaPerson, personRef); err != nil {
		t.Fatalf("DropMedia: %v", err)
	}
	if got := current(t, s, store.MediaPerson, personRef); len(got) != 0 {
		t.Fatalf("после снятия действующая: %v, ждали пусто", got)
	}
	if _, data, found := served(t, s, key); !found || !bytes.Equal(data, jpeg) {
		t.Fatalf("снятая по ключу: %v, %d байт; ждали её саму до чистки", found, len(data))
	}
	if got := current(t, s, store.MediaChat, personRef)[personRef]; got.Key != other {
		t.Fatalf("снятие фото человека задело картинку беседы: %v", got)
	}
	var replaced time.Time
	scan(t, address, "SELECT replaced_at FROM telegram.media WHERE key = $1", []any{key}, &replaced)

	// Повтор и снятие того, чего нет, — не ошибка; время снятия повтор не освежает (иначе чистка откладывалась бы).
	if err := s.DropMedia(t.Context(), store.MediaPerson, personRef); err != nil {
		t.Fatalf("повторный DropMedia: %v", err)
	}
	if err := s.DropMedia(t.Context(), store.MediaEmoji, "5368324170671202286"); err != nil {
		t.Fatalf("DropMedia без картинки: %v", err)
	}
	var again time.Time
	scan(t, address, "SELECT replaced_at FROM telegram.media WHERE key = $1", []any{key}, &again)
	if !again.Equal(replaced) {
		t.Fatalf("повтор сдвинул время снятия: %s → %s", replaced, again)
	}

	// То же фото вернули: действующей нет — картинка кладётся заново, с новым ключом.
	back := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	if back == key {
		t.Fatalf("после снятия та же картинка получила прежний ключ %s", key)
	}
}

func TestEraseMedia(t *testing.T) {
	// И действующая, и заменённые стираются сразу — прежние адреса больше не отдают. «Удалить мои данные» (шаг 5)
	// стирает картинки человека так же, но в одной транзакции с ним самим (Erase).
	s, address := migratedAt(t)
	people(t, s, 8000000002, 8000000003)
	old := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	live := put(t, s, store.MediaPerson, personRef, store.MediaOwn+"1", "image/webp", webp)
	neighbour := put(t, s, store.MediaPerson, "8000000003", "AQADother", "image/jpeg", jpeg)
	chat := put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)
	if err := s.EraseMedia(t.Context(), store.MediaPerson, personRef); err != nil {
		t.Fatalf("EraseMedia: %v", err)
	}
	for name, key := range map[string]string{"заменённая": old, "действующая": live} {
		if _, _, found := served(t, s, key); found {
			t.Errorf("%s осталась после стирания", name)
		}
	}
	for name, key := range map[string]string{"соседа": neighbour, "беседы": chat} {
		if _, _, found := served(t, s, key); !found {
			t.Errorf("стёрта чужая картинка — %s", name)
		}
	}
	if all, _ := mediaRows(t, address); all != 2 {
		t.Fatalf("строк осталось %d, ждали 2", all)
	}
	if err := s.EraseMedia(t.Context(), store.MediaPerson, personRef); err != nil {
		t.Fatalf("повторный EraseMedia: %v", err)
	}
}

func TestPruneMedia(t *testing.T) {
	// Заменённая живёт 7 суток (идущая встреча держит её адрес в снимке), потом уходит; действующая — никогда.
	if store.MediaKeep != 7*24*time.Hour {
		t.Fatalf("MediaKeep = %s, ждали 7 суток", store.MediaKeep)
	}
	s, address := migratedAt(t)
	people(t, s, 8000000002)
	old := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	recent := put(t, s, store.MediaPerson, personRef, "AQADstamp2", "image/jpeg", jpeg)
	live := put(t, s, store.MediaPerson, personRef, "AQADstamp3", "image/jpeg", jpeg)
	conn := connect(t, address)
	for key, days := range map[string]int{old: 8, recent: 6} {
		if code := exec(t, conn, "UPDATE telegram.media SET replaced_at = now() - make_interval(days => $2) "+
			"WHERE key = $1", key, days); code != "" {
			t.Fatalf("сдвиг замены: %s", code)
		}
	}

	pruned, err := s.PruneMedia(t.Context(), time.Now().Add(-store.MediaKeep))
	if err != nil || pruned != 1 {
		t.Fatalf("PruneMedia = %d, %v; ждали одну вычищенную", pruned, err)
	}
	if _, _, found := served(t, s, old); found {
		t.Error("заменённая 8 суток назад осталась")
	}
	if _, _, found := served(t, s, recent); !found {
		t.Error("заменённая 6 суток назад вычищена")
	}
	if _, _, found := served(t, s, live); !found {
		t.Error("действующая вычищена")
	}
	if pruned, err := s.PruneMedia(t.Context(), time.Now().Add(-store.MediaKeep)); err != nil || pruned != 0 {
		t.Fatalf("повторный PruneMedia = %d, %v; ждали 0", pruned, err)
	}
}

func TestMediaRejectsBigOrForeignType(t *testing.T) {
	// В базу идут только картинки трёх растровых типов не больше 512 КиБ: SVG — это документ со скриптами, а отдаётся
	// хранимое со своего домена.
	s, address := migratedAt(t)
	people(t, s, 8000000002)
	const limit = 524288
	big := bytes.Repeat([]byte{0xFF}, limit+1)
	for name, m := range map[string]store.Media{
		"524 289 байт":       {Kind: store.MediaPerson, Ref: personRef, Stamp: "s", ContentType: "image/jpeg", Bytes: big},
		"пустая":             {Kind: store.MediaPerson, Ref: personRef, Stamp: "s", ContentType: "image/jpeg"},
		"image/svg+xml":      {Kind: store.MediaPerson, Ref: personRef, Stamp: "s", ContentType: "image/svg+xml", Bytes: jpeg},
		"text/html":          {Kind: store.MediaPerson, Ref: personRef, Stamp: "s", ContentType: "text/html", Bytes: jpeg},
		"тип с хвостом":      {Kind: store.MediaPerson, Ref: personRef, Stamp: "s", ContentType: "image/jpeg; x=1", Bytes: jpeg},
		"без типа":           {Kind: store.MediaPerson, Ref: personRef, Stamp: "s", Bytes: jpeg},
		"чужой вид":          {Kind: "sticker", Ref: personRef, Stamp: "s", ContentType: "image/jpeg", Bytes: jpeg},
		"без владельца":      {Kind: store.MediaPerson, Stamp: "s", ContentType: "image/jpeg", Bytes: jpeg},
		"без отпечатка":      {Kind: store.MediaPerson, Ref: personRef, ContentType: "image/jpeg", Bytes: jpeg},
		"человек — не номер": {Kind: store.MediaPerson, Ref: "anna", Stamp: "s", ContentType: "image/jpeg", Bytes: jpeg},
	} {
		key, err := s.PutMedia(t.Context(), m)
		if err == nil || key != "" {
			t.Errorf("%s: PutMedia = %q, %v; ждали отказ", name, key, err)
			continue
		}
		// Ошибки уходят в журнал: чья картинка — там не видно.
		if strings.Contains(err.Error(), personRef) {
			t.Errorf("%s: в ошибке номер человека: %v", name, err)
		}
	}
	if all, _ := mediaRows(t, address); all != 0 {
		t.Fatalf("после отказов в базе %d строк, ждали 0", all)
	}

	// Ровно 512 КиБ — проходит; человеку годятся все три типа (свой аватар шага 5 — webp или png).
	edge := bytes.Repeat([]byte{0xFF}, limit)
	key := put(t, s, store.MediaEmoji, "5368324170671202286", "AQADemoji", "image/webp", edge)
	if contentType, data, found := served(t, s, key); !found || contentType != "image/webp" ||
		!bytes.Equal(data, edge) {
		t.Fatalf("512 КиБ: %v, %q, %d байт", found, contentType, len(data))
	}
	put(t, s, store.MediaPerson, personRef, store.MediaOwn+"1", "image/webp", webp)
	put(t, s, store.MediaPerson, personRef, store.MediaOwn+"2", "image/png", png)

	// И мимо службы база держит то же: CHECK на вид, тип, размер и вид ключа.
	conn := connect(t, address)
	insert := `INSERT INTO telegram.media (key, kind, ref, stamp, content_type, bytes) VALUES ($1, $2, $3, $4, $5, $6)`
	for name, row := range map[string][]any{
		"524 289 байт":  {"AAAAAAAAAAAAAAAAAAAAAA", "chat", chatRef, "s", "image/jpeg", big},
		"пустая":        {"AAAAAAAAAAAAAAAAAAAAAA", "chat", chatRef, "s", "image/jpeg", []byte{}},
		"image/svg+xml": {"AAAAAAAAAAAAAAAAAAAAAA", "chat", chatRef, "s", "image/svg+xml", jpeg},
		"чужой вид":     {"AAAAAAAAAAAAAAAAAAAAAA", "sticker", chatRef, "s", "image/jpeg", jpeg},
		"ключ короче":   {"AAAAAAAAAAAAAAAAAAAAA", "chat", chatRef, "s", "image/jpeg", jpeg},
		"ключ с точкой": {"AAAAAAAAAAAAAAAAAAAA..", "chat", chatRef, "s", "image/jpeg", jpeg},
		"без владельца": {"AAAAAAAAAAAAAAAAAAAAAA", "chat", "", "s", "image/jpeg", jpeg},
		"без отпечатка": {"AAAAAAAAAAAAAAAAAAAAAA", "chat", chatRef, "", "image/jpeg", jpeg},
	} {
		if code := exec(t, conn, insert, row...); code != checkViolation {
			t.Errorf("%s: код %q, ждали нарушение CHECK", name, code)
		}
	}
	// Вторая действующая у того же владельца — отказ базы, а не две картинки.
	if code := exec(t, conn, insert, "AAAAAAAAAAAAAAAAAAAAAA", "person", personRef, "s", "image/jpeg",
		jpeg); code != uniqueViolation {
		t.Errorf("вторая действующая: код %q, ждали нарушение уникальности", code)
	}
}

func TestCurrentMediaBatch(t *testing.T) {
	// Списки хаба (шаг 5): картинки многих бесед одним запросом; у кого действующей нет — того нет в ответе.
	s, _ := migratedAt(t)
	put(t, s, store.MediaChat, "-1001", "AQADold", "image/jpeg", jpeg)
	first := put(t, s, store.MediaChat, "-1001", "AQADnew", "image/jpeg", jpeg)
	second := put(t, s, store.MediaChat, "-1002", "AQADtwo", "image/png", png)
	put(t, s, store.MediaChat, "-1003", "AQADgone", "image/jpeg", jpeg)
	if err := s.DropMedia(t.Context(), store.MediaChat, "-1003"); err != nil {
		t.Fatal(err)
	}
	put(t, s, store.MediaEmoji, "-1004", "AQADemoji", "image/webp", webp)
	put(t, s, store.MediaChat, "-1005", "AQADunasked", "image/jpeg", jpeg)

	want := map[string]store.MediaMark{
		"-1001": {Key: first, Stamp: "AQADnew"},
		"-1002": {Key: second, Stamp: "AQADtwo"},
	}
	got := current(t, s, store.MediaChat, "-1001", "-1002", "-1003", "-1004", "-1099", "-1001")
	if !maps.Equal(got, want) {
		t.Fatalf("действующие: %v, ждали %v", got, want)
	}
	if got := current(t, s, store.MediaChat); got == nil || len(got) != 0 {
		t.Fatalf("без владельцев: %v, ждали пустую карту", got)
	}
}

func TestPersonPicture(t *testing.T) {
	// Вход во встречу спрашивает одно: есть ли у человека картинка и когда его фото сверяли с Telegram.
	s, address := migratedAt(t)
	ctx := t.Context()
	const userID int64 = 8000000002
	picture := func() (store.MediaMark, time.Time, bool) {
		t.Helper()
		mark, checkedAt, known, err := s.PersonPicture(ctx, userID)
		if err != nil {
			t.Fatalf("PersonPicture: %v", err)
		}
		return mark, checkedAt, known
	}

	if mark, checkedAt, known := picture(); known || mark != (store.MediaMark{}) || !checkedAt.IsZero() {
		t.Fatalf("человека нет в учёте: %v, %s, %v; ждали пусто", mark, checkedAt, known)
	}
	// Отметка о сверке у того, кого нет в учёте, — не ошибка и не новая строка.
	if err := s.PhotoChecked(ctx, userID, time.Now()); err != nil {
		t.Fatalf("PhotoChecked без человека: %v", err)
	}
	if err := s.UpsertPerson(ctx, store.Person{UserID: userID, FirstName: "Анна"}); err != nil {
		t.Fatal(err)
	}
	if mark, checkedAt, known := picture(); !known || mark != (store.MediaMark{}) || !checkedAt.IsZero() {
		t.Fatalf("новый человек: %v, %s, %v; ждали известного без картинки и без сверки", mark, checkedAt, known)
	}

	// Postgres хранит время до микросекунды.
	at := time.Now().Add(-time.Hour).Truncate(time.Microsecond)
	if err := s.PhotoChecked(ctx, userID, at); err != nil {
		t.Fatalf("PhotoChecked: %v", err)
	}
	if mark, checkedAt, known := picture(); !known || mark != (store.MediaMark{}) || !checkedAt.Equal(at) {
		t.Fatalf("сверен, фото нет: %v, %s, %v; ждали сверку %s", mark, checkedAt, known, at)
	}

	// Картинка беседы с тем же номером и картинка соседа — не его.
	people(t, s, 8000000003)
	put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)
	put(t, s, store.MediaPerson, "8000000003", "AQADother", "image/jpeg", jpeg)
	if mark, _, _ := picture(); mark != (store.MediaMark{}) {
		t.Fatalf("чужая картинка выдана за его: %v", mark)
	}
	first := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	if mark, checkedAt, _ := picture(); mark != (store.MediaMark{Key: first, Stamp: "AQADstamp1"}) ||
		!checkedAt.Equal(at) {
		t.Fatalf("с картинкой: %v, %s; ждали ключ %s и прежнюю сверку", mark, checkedAt, first)
	}
	second := put(t, s, store.MediaPerson, personRef, "AQADstamp2", "image/jpeg", jpeg)
	if mark, _, _ := picture(); mark != (store.MediaMark{Key: second, Stamp: "AQADstamp2"}) {
		t.Fatalf("после замены: %v, ждали ключ %s", mark, second)
	}
	if err := s.DropMedia(ctx, store.MediaPerson, personRef); err != nil {
		t.Fatal(err)
	}
	if mark, checkedAt, known := picture(); !known || mark != (store.MediaMark{}) || !checkedAt.Equal(at) {
		t.Fatalf("фото сняли: %v, %s, %v; ждали без картинки, сверка прежняя", mark, checkedAt, known)
	}

	// Нулевое время — «не проверялся»: в базе NULL, а не начало эпохи.
	if err := s.PhotoChecked(ctx, userID, time.Time{}); err != nil {
		t.Fatalf("PhotoChecked(0): %v", err)
	}
	if _, checkedAt, known := picture(); !known || !checkedAt.IsZero() {
		t.Fatalf("после сброса сверки: %s, %v; ждали нулевое время", checkedAt, known)
	}
	var null bool
	scan(t, address, "SELECT photo_checked_at IS NULL FROM telegram.people WHERE user_id = $1", []any{userID},
		&null)
	if !null {
		t.Fatal("нулевое время записано не как NULL")
	}
	// Профиль человека сверка не трогает.
	if person, found, err := s.Person(ctx, userID); err != nil || !found || person.FirstName != "Анна" {
		t.Fatalf("после сверок человек: %+v, %v, %v", person, found, err)
	}
}

func TestMediaStoredForServing(t *testing.T) {
	// Байты лежат несжатыми (JPEG, PNG и WebP уже сжаты — pglz только грел бы процессор на каждой отдаче); действующая
	// у владельца одна (media_current), чистка идёт по своему индексу (media_replaced).
	_, address := migratedAt(t)
	var storage string
	scan(t, address, `SELECT attstorage::text FROM pg_attribute
		WHERE attrelid = 'telegram.media'::regclass AND attname = 'bytes'`, nil, &storage)
	if storage != "e" {
		t.Errorf("хранение bytes: %q, ждали e (EXTERNAL)", storage)
	}
	for name, want := range map[string]string{
		"media_current":  "(kind, ref) WHERE (replaced_at IS NULL)",
		"media_replaced": "(replaced_at) WHERE (replaced_at IS NOT NULL)",
	} {
		var definition string
		scan(t, address, "SELECT indexdef FROM pg_indexes WHERE schemaname = 'telegram' AND indexname = $1",
			[]any{name}, &definition)
		if !strings.HasSuffix(definition, want) {
			t.Errorf("индекс %s: %q, ждали на %s", name, definition, want)
		}
	}
	var unique bool
	scan(t, address, `SELECT indisunique FROM pg_index WHERE indexrelid = 'telegram.media_current'::regclass`, nil,
		&unique)
	if !unique {
		t.Error("media_current не уникален")
	}
}

// people заводит людей в учёте: картинка человека кладётся только тому, кто в учёте есть.
func people(t *testing.T, s *store.Store, ids ...int64) {
	t.Helper()
	for _, id := range ids {
		if err := s.UpsertPerson(t.Context(), store.Person{UserID: id, FirstName: "Анна"}); err != nil {
			t.Fatalf("UpsertPerson: %v", err)
		}
	}
}

func TestOwnPictureYieldsOnlyToOwn(t *testing.T) {
	// Своя картинка человека (шаг 5, отпечаток `own:`): фото Telegram поверх неё не ложится — добыча, начатая до
	// своей картинки, кладёт фото уже после неё. Заменяет свою только своя.
	s, address := migratedAt(t)
	people(t, s, 8000000002)
	telegram := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	own := put(t, s, store.MediaPerson, personRef, store.MediaOwn+"1", "image/webp", webp)
	if own == telegram {
		t.Fatalf("своя картинка получила ключ фото Telegram: %s", own)
	}
	want := map[string]store.MediaMark{personRef: {Key: own, Stamp: store.MediaOwn + "1"}}
	if got := current(t, s, store.MediaPerson, personRef); !maps.Equal(got, want) {
		t.Fatalf("своя поверх фото Telegram: %v, ждали %v", got, want)
	}

	// Фото Telegram — отказ без записи: ключ — действующей своей, строк не прибавилось.
	if got := put(t, s, store.MediaPerson, personRef, "AQADstamp2", "image/jpeg", jpeg); got != own {
		t.Fatalf("фото Telegram поверх своей: ключ %s, ждали ключ своей %s", got, own)
	}
	if got := current(t, s, store.MediaPerson, personRef); !maps.Equal(got, want) {
		t.Fatalf("после фото Telegram действующая: %v, ждали свою %v", got, want)
	}
	if all, live := mediaRows(t, address); all != 2 || live != 1 {
		t.Fatalf("строк %d, действующих %d; ждали 2 и 1", all, live)
	}

	// Свою заменяет своя.
	second := put(t, s, store.MediaPerson, personRef, store.MediaOwn+"2", "image/png", png)
	if second == own {
		t.Fatalf("новая своя получила прежний ключ %s", own)
	}
	if got := current(t, s, store.MediaPerson, personRef)[personRef]; got != (store.MediaMark{Key: second,
		Stamp: store.MediaOwn + "2"}) {
		t.Fatalf("своя поверх своей: %v, ждали ключ %s", got, second)
	}

	// Правило — только о людях: у беседы отпечаток с тем же началом — обычный.
	odd := put(t, s, store.MediaChat, chatRef, "own:odd", "image/jpeg", jpeg)
	fresh := put(t, s, store.MediaChat, chatRef, "AQADchat", "image/jpeg", jpeg)
	if fresh == odd {
		t.Fatalf("фото беседы не заменило прежнее: ключ %s", fresh)
	}
}

func TestOwnPictureRace(t *testing.T) {
	// Своя картинка и фото Telegram кладутся разом (добыча в полёте, а человек ставит аватар; два процесса службы):
	// кто бы ни успел первым, действующая — своя, и её ключ — тот, что получил положивший её.
	address := migratedAddress(t)
	stores := []*store.Store{open(t, address), open(t, address)}
	for i := range 40 {
		id := int64(8000001000 + i)
		ref := strconv.FormatInt(id, 10)
		people(t, stores[0], id)
		if i%2 == 1 {
			// Через раз у человека уже лежит фото Telegram: гонка идёт и за замену, и за первую вставку.
			put(t, stores[0], store.MediaPerson, ref, "AQADbefore", "image/jpeg", jpeg)
		}
		stamps := []string{"AQADtelegram", store.MediaOwn + "1"}
		start := make(chan struct{})
		keys := make([]string, len(stores))
		errs := make([]error, len(stores))
		var wg sync.WaitGroup
		for n, s := range stores {
			wg.Go(func() {
				<-start
				keys[n], errs[n] = s.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: ref,
					Stamp: stamps[n], ContentType: "image/jpeg", Bytes: jpeg})
			})
		}
		close(start)
		wg.Wait()
		for n, err := range errs {
			if err != nil {
				t.Fatalf("круг %d, служба %d: %v", i+1, n+1, err)
			}
		}
		mark := current(t, stores[0], store.MediaPerson, ref)[ref]
		if mark.Stamp != store.MediaOwn+"1" || mark.Key != keys[1] {
			t.Fatalf("круг %d: действующая с отпечатком %q; ждали свою, с ключом её положившего", i+1, mark.Stamp)
		}
		if _, _, found := served(t, stores[0], keys[0]); !found {
			t.Fatalf("круг %d: по ключу добычи картинки нет", i+1)
		}
	}
}

func TestPutMediaNeedsPerson(t *testing.T) {
	// Картинка человека кладётся только тому, кто есть в учёте: добыча, что кончилась после «Удалить мои данные», не
	// оставляет строку без владельца. Беседам и эмодзи учёт людей не нужен.
	if store.MediaOwn != "own:" {
		t.Fatalf("MediaOwn = %q, ждали own:", store.MediaOwn)
	}
	s, address := migratedAt(t)
	for _, stamp := range []string{"AQADstamp1", store.MediaOwn + "1"} {
		key, err := s.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: personRef, Stamp: stamp,
			ContentType: "image/jpeg", Bytes: jpeg})
		if !errors.Is(err, store.ErrNoPerson) || key != "" {
			t.Fatalf("картинка человеку не из учёта = %q, %v; ждали ErrNoPerson", key, err)
		}
		if strings.Contains(err.Error(), personRef) {
			t.Fatalf("в ошибке номер человека: %v", err)
		}
	}
	if all, _ := mediaRows(t, address); all != 0 {
		t.Fatalf("после отказов в базе %d строк, ждали 0", all)
	}
	put(t, s, store.MediaChat, personRef, "AQADchat", "image/jpeg", jpeg)
	put(t, s, store.MediaEmoji, personRef, "AQADemoji", "image/webp", webp)

	// Человек без личности (его знают как добавившего бота) — в учёте: картинка кладётся.
	people(t, s, 8000000002)
	put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	// Та же картинка у того, кого стёрли вместе с картинками: снова отказ.
	if err := s.Erase(t.Context(), 8000000002, bytes.Repeat([]byte{7}, 32), time.Now); err != nil {
		t.Fatalf("Erase: %v", err)
	}
	if key, err := s.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: personRef, Stamp: "AQADstamp1",
		ContentType: "image/jpeg", Bytes: jpeg}); !errors.Is(err, store.ErrNoPerson) || key != "" {
		t.Fatalf("картинка стёртому = %q, %v; ждали ErrNoPerson", key, err)
	}
}

func TestDropMediaIf(t *testing.T) {
	// Добыча снимает картинку, только если действующая — всё ещё та, с которой добыча началась: своя картинка,
	// поставленная тем временем, остаётся.
	s, _ := migratedAt(t)
	ctx := t.Context()
	people(t, s, 8000000002)
	telegram := put(t, s, store.MediaPerson, personRef, "AQADstamp1", "image/jpeg", jpeg)
	own := put(t, s, store.MediaPerson, personRef, store.MediaOwn+"1", "image/webp", webp)
	for _, stamp := range []string{"AQADstamp1", "AQADother", ""} {
		if dropped, err := s.DropMediaIf(ctx, store.MediaPerson, personRef, stamp); err != nil || dropped {
			t.Fatalf("DropMediaIf(%q) = %v, %v; действующая — другая, ждали «не снято»", stamp, dropped, err)
		}
	}
	if got := current(t, s, store.MediaPerson, personRef)[personRef]; got.Key != own {
		t.Fatalf("действующая %+v, ждали свою с ключом %s", got, own)
	}
	// Отпечаток тот же — снята; по своему ключу отдаётся до чистки, как и заменённая раньше.
	if dropped, err := s.DropMediaIf(ctx, store.MediaPerson, personRef, store.MediaOwn+"1"); err != nil || !dropped {
		t.Fatalf("DropMediaIf с отпечатком действующей = %v, %v; ждали «снято»", dropped, err)
	}
	if got := current(t, s, store.MediaPerson, personRef); len(got) != 0 {
		t.Fatalf("после снятия действующая: %v", got)
	}
	for name, key := range map[string]string{"снятая": own, "заменённая": telegram} {
		if _, _, found := served(t, s, key); !found {
			t.Errorf("%s не отдаётся по своему ключу", name)
		}
	}
	// Картинки нет вовсе и чужой вид — не ошибка.
	if dropped, err := s.DropMediaIf(ctx, store.MediaChat, personRef, "AQADstamp1"); err != nil || dropped {
		t.Fatalf("DropMediaIf без картинки = %v, %v", dropped, err)
	}
}

func TestRetireOrphanEmoji(t *testing.T) {
	// Ruling 8: эмодзи, что не стоит ни у одной темы (админ перебирал значки), становится заменённым: по своему ключу
	// отдаётся ещё MediaKeep, потом его стирает обычная чистка. Эмодзи хоть одной темы остаётся действующим; снятый и
	// возвращённый на тему кладётся заново — с новым ключом. Картинки людей и бесед этот проход не трогает.
	s, address := migratedAt(t)
	ctx := t.Context()
	const (
		kept   = "5368324170671202286" // у темы
		orphan = "5368324170671202287" // тема с ним сменила значок
		shared = "5368324170671202288" // у двух тем; одна из них сменила значок
	)
	topics := []store.Topic{
		{ChatID: -100, ThreadID: 5, Name: "ДОТА", IconCustomEmojiID: kept},
		{ChatID: -100, ThreadID: 6, Name: "CS", IconCustomEmojiID: shared},
		{ChatID: -200, ThreadID: 7, Name: "Шахматы", IconCustomEmojiID: shared},
		{ChatID: -200, ThreadID: 8, Name: "Тихая", IconCustomEmojiID: orphan},
	}
	for _, topic := range topics {
		if err := s.UpsertTopic(ctx, topic); err != nil {
			t.Fatal(err)
		}
	}
	keptKey := put(t, s, store.MediaEmoji, kept, "AQADkept", "image/webp", webp)
	orphanKey := put(t, s, store.MediaEmoji, orphan, "AQADorphan", "image/webp", webp)
	sharedKey := put(t, s, store.MediaEmoji, shared, "AQADshared", "image/webp", webp)
	people(t, s, 8000000002)
	personKey := put(t, s, store.MediaPerson, personRef, "AQADperson", "image/jpeg", jpeg)
	chatKey := put(t, s, store.MediaChat, chatRef, "AQADchat", "image/jpeg", jpeg)
	for _, topic := range []store.Topic{
		{ChatID: -200, ThreadID: 7, Name: "Шахматы"},
		{ChatID: -200, ThreadID: 8, Name: "Тихая", IconCustomEmojiID: "5368324170671202299"},
	} {
		if err := s.UpsertTopic(ctx, topic); err != nil {
			t.Fatal(err)
		}
	}

	retired, err := s.RetireOrphanEmoji(ctx)
	if err != nil || retired != 1 {
		t.Fatalf("RetireOrphanEmoji = %d, %v; ждали один снятый", retired, err)
	}
	if got := current(t, s, store.MediaEmoji, kept, orphan, shared); !maps.Equal(got, map[string]store.MediaMark{
		kept: {Key: keptKey, Stamp: "AQADkept"}, shared: {Key: sharedKey, Stamp: "AQADshared"}}) {
		t.Fatalf("действующие эмодзи %v; ждали эмодзи тем без снятого", got)
	}
	if _, _, found := served(t, s, orphanKey); !found {
		t.Fatal("снятый эмодзи не отдаётся по своему ключу: идущая встреча держит его адрес ещё MediaKeep")
	}
	if got := current(t, s, store.MediaPerson, personRef)[personRef]; got.Key != personKey {
		t.Fatalf("проход эмодзи задел картинку человека: %v", got)
	}
	if got := current(t, s, store.MediaChat, chatRef)[chatRef]; got.Key != chatKey {
		t.Fatalf("проход эмодзи задел картинку беседы: %v", got)
	}
	var replaced time.Time
	scan(t, address, "SELECT replaced_at FROM telegram.media WHERE key = $1", []any{orphanKey}, &replaced)

	// Повтор — ничего, и время снятия он не освежает (иначе чистка откладывалась бы каждый час).
	if retired, err := s.RetireOrphanEmoji(ctx); err != nil || retired != 0 {
		t.Fatalf("повторный RetireOrphanEmoji = %d, %v; ждали 0", retired, err)
	}
	var again time.Time
	scan(t, address, "SELECT replaced_at FROM telegram.media WHERE key = $1", []any{orphanKey}, &again)
	if !again.Equal(replaced) {
		t.Fatalf("повтор сдвинул время снятия: %s → %s", replaced, again)
	}

	// Обычная чистка (PruneMedia, MediaKeep назад от часов службы): за час до срока снятый на месте, через час после
	// — стёрт; прочие — на месте.
	prune := func(at time.Time) int64 {
		t.Helper()
		pruned, err := s.PruneMedia(ctx, at.Add(-store.MediaKeep))
		if err != nil {
			t.Fatalf("PruneMedia: %v", err)
		}
		return pruned
	}
	if pruned := prune(replaced.Add(store.MediaKeep - time.Hour)); pruned != 0 {
		t.Fatalf("за час до срока вычищено %d", pruned)
	}
	if pruned := prune(replaced.Add(store.MediaKeep + time.Hour)); pruned != 1 {
		t.Fatalf("через час после срока вычищено %d, ждали один снятый эмодзи", pruned)
	}
	if _, _, found := served(t, s, orphanKey); found {
		t.Fatal("снятый эмодзи отдаётся и после срока")
	}
	for _, key := range []string{keptKey, sharedKey, personKey, chatKey} {
		if _, _, found := served(t, s, key); !found {
			t.Fatalf("чистка стёрла действующую картинку %s", key)
		}
	}

	// Значок вернули теме: действующего нет — эмодзи кладётся заново (добыча берёт его у Telegram снова), с новым
	// ключом, и проход его больше не снимает.
	if err := s.UpsertTopic(ctx, store.Topic{ChatID: -200, ThreadID: 8, Name: "Тихая",
		IconCustomEmojiID: orphan}); err != nil {
		t.Fatal(err)
	}
	back := put(t, s, store.MediaEmoji, orphan, "AQADorphan", "image/webp", webp)
	if back == orphanKey {
		t.Fatalf("вернувшийся эмодзи получил прежний ключ %s", back)
	}
	if retired, err := s.RetireOrphanEmoji(ctx); err != nil || retired != 0 {
		t.Fatalf("RetireOrphanEmoji после возврата = %d, %v; ждали 0", retired, err)
	}
	if got := current(t, s, store.MediaEmoji, orphan)[orphan]; got.Key != back {
		t.Fatalf("вернувшийся эмодзи: действующая %v, ждали ключ %s", got, back)
	}
}

func TestPutMediaReadCommittedWhateverTheDefault(t *testing.T) {
	// Ruling 24 (6): повтор PutMedia опирается на READ COMMITTED — каждая команда видит, что сосед закрепил до неё.
	// Транзакция задаёт уровень сама: база с умолчанием REPEATABLE READ (её настроил кто-то другой) не превращает
	// встречу двух записей в отказ «could not serialize access».
	s, address := migratedAt(t)
	run(t, address, `DO $$ BEGIN
		EXECUTE format('ALTER DATABASE %I SET default_transaction_isolation = %L', current_database(),
			'repeatable read');
	END $$`)
	people(t, s, 8000000002)
	// Новые соединения — уже с умолчанием REPEATABLE READ.
	strict := open(t, address)
	conn := connect(t, address)
	var level string
	if err := conn.QueryRow(t.Context(), "SHOW default_transaction_isolation").Scan(&level); err != nil ||
		level != "repeatable read" {
		t.Fatalf("умолчание базы %q, %v; ждали repeatable read", level, err)
	}
	// Сосед кладёт фото Telegram и ещё не закрепил его…
	for _, sql := range []string{
		"BEGIN",
		"SELECT 1 FROM telegram.people WHERE user_id = 8000000002 FOR KEY SHARE",
		`INSERT INTO telegram.media (key, kind, ref, stamp, content_type, bytes)
			VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'person', '8000000002', 'AQADtelegram', 'image/jpeg', '\xFFD8FF')`,
	} {
		if code := exec(t, conn, sql); code != "" {
			t.Fatalf("%s: %s", sql, code)
		}
	}
	// …а человек ставит свою: вставка ждёт соседа, а после его фиксации своя заменяет его фото.
	type result struct {
		key string
		err error
	}
	done := make(chan result, 1)
	go func() {
		key, err := strict.PutMedia(t.Context(), store.Media{Kind: store.MediaPerson, Ref: personRef,
			Stamp: store.MediaOwn + "1", ContentType: "image/webp", Bytes: webp})
		done <- result{key, err}
	}()
	waitsForLock(t, address)
	if code := exec(t, conn, "COMMIT"); code != "" {
		t.Fatalf("COMMIT: %s", code)
	}
	var got result
	select {
	case got = <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("PutMedia не закончился за 20 с")
	}
	if got.err != nil {
		t.Fatalf("PutMedia при умолчании REPEATABLE READ: %v", got.err)
	}
	if mark := current(t, s, store.MediaPerson, personRef)[personRef]; mark != (store.MediaMark{Key: got.key,
		Stamp: store.MediaOwn + "1"}) {
		t.Fatalf("действующая %+v; ждали свою с ключом %s", mark, got.key)
	}
}
