package store

// Учёт хаба Mini App (шаг 5, spec §7.8): профиль человека с номером Cord и «Невидимкой», люди по хэшу личности (ядро
// называет ими сидящих во встрече), друзья — с кем человек пересёкся во встрече, — и места его бесед. Тексты ошибок —
// без номеров людей, бесед и мест, без имён и хэшей: ошибки уходят в журнал.

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// FriendsKeep — столько самых свежих друзей остаётся у человека в учёте.
const FriendsKeep = 500

// Пределы списка мест хаба: бесед и строк.
const (
	hubChats  = 40
	hubPlaces = 200
)

// Номер Cord — пять случайных цифр; cordNoTries занятых подряд — шесть цифр, ещё столько же — ошибка.
const (
	cordNoMin, cordNoMax         = 10000, 99999
	cordNoWideMin, cordNoWideMax = 100000, 999999
	cordNoTries                  = 8
)

// Profile — человек с личностью, как его показывает вкладка «Профиль»: «Невидимка», номер Cord и действующая
// картинка (нулевая — её нет; отпечаток с началом MediaOwn — своя, а не фото Telegram).
type Profile struct {
	Person
	Invisible bool
	CordNo    int
	Picture   MediaMark
}

// Seated — человек из учёта, найденный по хэшу личности: ядро назвало его сидящим во встрече. Picture — ключ
// действующей картинки или пусто.
type Seated struct {
	UserID                             int64
	Hash, FirstName, LastName, Picture string
	Invisible                          bool
}

// Friend — друг человека: с кем он пересёкся во встрече, и когда последний раз (LastAt). Hash — хэш личности друга
// (по нему видно, сидит ли он сейчас), Picture — ключ действующей картинки или пусто.
type Friend struct {
	UserID                             int64
	Hash, FirstName, LastName, Picture string
	Invisible                          bool
	LastAt                             time.Time
}

// HubPlace — место в хабе человека: беседа (её название и ключ картинки) и тема (ThreadID 0 — место всей беседы;
// имя, цвет значка и ключ картинки эмодзи). Пустой ключ — картинки нет. RoomID — встреча действующей привязки или
// пусто; OpenedAt — когда человек открывал это место последний раз (нулевое — не открывал: место попало в список
// из-за встречи); MemberAt — когда его членство в беседе подтверждалось последний раз.
type HubPlace struct {
	ID                     string
	ChatID                 int64
	ChatTitle, ChatPicture string
	ThreadID               int64
	TopicName              string
	TopicColor             int
	TopicEmoji, RoomID     string
	OpenedAt, MemberAt     time.Time
}

// cordNoDraw — случайное число из отрезка [lo, hi]. crypto/rand с Go 1.24 не возвращает ошибку (при сбое источника
// падает весь процесс).
func cordNoDraw(lo, hi int) int {
	n, _ := rand.Int(rand.Reader, big.NewInt(int64(hi-lo+1)))
	return lo + int(n.Int64())
}

// Profile — профиль человека userID; false — человека нет или у него нет личности (Mini App не открывал).
//
// Чтение, которое пишет: у человека ещё нет номера Cord — Profile его присваивает (случайный из пяти цифр; занят —
// другой; cordNoTries занятых подряд — из шести цифр) и возвращает уже с ним. Присвоенный номер не меняется.
func (s *Store) Profile(ctx context.Context, userID int64) (Profile, bool, error) {
	var p Profile
	err := s.pool.QueryRow(ctx, `
		SELECT p.user_id, p.first_name, p.last_name, p.username, p.language_code, p.invisible, coalesce(p.cord_no, 0),
			coalesce(m.key, ''), coalesce(m.stamp, '')
		FROM people AS p
		LEFT JOIN media AS m ON m.kind = $2 AND m.ref = p.user_id::text AND m.replaced_at IS NULL
		WHERE p.user_id = $1 AND p.identity IS NOT NULL`, userID, MediaPerson).
		Scan(&p.UserID, &p.FirstName, &p.LastName, &p.Username, &p.LanguageCode, &p.Invisible, &p.CordNo,
			&p.Picture.Key, &p.Picture.Stamp)
	if errors.Is(err, pgx.ErrNoRows) {
		return Profile{}, false, nil
	}
	if err != nil {
		return Profile{}, false, fmt.Errorf("профиль: %w", err)
	}
	if p.CordNo == 0 {
		no, found, err := s.assignCordNo(ctx, userID)
		if err != nil || !found {
			return Profile{}, false, err
		}
		p.CordNo = no
	}
	return p, true, nil
}

// assignCordNo присваивает человеку номер Cord, если его ещё нет, и возвращает действующий; false — человека успели
// стереть. Занятость решает база (уникальность cord_no): два человека разом одного номера не получат. Два спроса
// одного человека разом — номер получает один, второй читает его же.
func (s *Store) assignCordNo(ctx context.Context, userID int64) (int, bool, error) {
	for try := range 2 * cordNoTries {
		lo, hi := cordNoMin, cordNoMax
		if try >= cordNoTries {
			lo, hi = cordNoWideMin, cordNoWideMax
		}
		var no int
		err := s.pool.QueryRow(ctx,
			"UPDATE people SET cord_no = $2 WHERE user_id = $1 AND cord_no IS NULL RETURNING cord_no",
			userID, s.draw(lo, hi)).Scan(&no)
		var pg *pgconn.PgError
		switch {
		case err == nil:
			return no, true, nil
		case errors.As(err, &pg) && pg.Code == "23505" && pg.ConstraintName == "people_cord_no_key":
			continue
		case !errors.Is(err, pgx.ErrNoRows):
			return 0, false, fmt.Errorf("номер Cord: %w", err)
		}
		// Строка не тронута: номер уже есть (его только что присвоил соседний спрос) или человека нет.
		err = s.pool.QueryRow(ctx, "SELECT coalesce(cord_no, 0) FROM people WHERE user_id = $1", userID).Scan(&no)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && no == 0) {
			return 0, false, nil
		}
		if err != nil {
			return 0, false, fmt.Errorf("номер Cord: %w", err)
		}
		return no, true, nil
	}
	return 0, false, errors.New("номер Cord: свободный не нашёлся")
}

// SetInvisible включает или выключает «Невидимку» человека. Человека нет в учёте — ничего не пишется, и это не
// ошибка.
func (s *Store) SetInvisible(ctx context.Context, userID int64, on bool) error {
	if _, err := s.pool.Exec(ctx, "UPDATE people SET invisible = $2 WHERE user_id = $1", userID, on); err != nil {
		return fmt.Errorf("«Невидимка»: %w", err)
	}
	return nil
}

// PeopleByHash — люди учёта с хэшами личности hashes, одним запросом, по возрастанию номера. Хэша нет в учёте (сидит
// не человек Telegram или его данные стёрты) — его нет в ответе; повторы хэшей не в счёт.
func (s *Store) PeopleByHash(ctx context.Context, hashes []string) ([]Seated, error) {
	if len(hashes) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT p.user_id, p.identity_hash, p.first_name, p.last_name, coalesce(m.key, ''), p.invisible
		FROM people AS p
		LEFT JOIN media AS m ON m.kind = $2 AND m.ref = p.user_id::text AND m.replaced_at IS NULL
		WHERE p.identity_hash = ANY($1)
		ORDER BY p.user_id`, hashes, MediaPerson)
	if err != nil {
		return nil, fmt.Errorf("люди по хэшу: %w", err)
	}
	seated, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Seated, error) {
		var p Seated
		err := row.Scan(&p.UserID, &p.Hash, &p.FirstName, &p.LastName, &p.Picture, &p.Invisible)
		return p, err
	})
	if err != nil {
		return nil, fmt.Errorf("люди по хэшу: %w", err)
	}
	return seated, nil
}

// Met записывает, что человек userID пересёкся во встрече с каждым из others: в одной транзакции по две строки на
// пару — новая или last_at = now() у прежней. Затем у него и у каждого из них остаются FriendsKeep самых свежих
// друзей; вытесненная пара уходит с обоих концов — иначе один числил бы другого другом, а тот его — нет. Себя и
// повторы Met пропускает; кого нет в учёте (успел удалить данные) — тоже, остальные пары записываются; нет в учёте
// самого userID — ничего.
//
// Строки людей берутся под замок по возрастанию номера (правило — у withPerson): две встречи с общим человеком пишут
// друзей по очереди, а стирание человека ждёт конца записи.
func (s *Store) Met(ctx context.Context, userID int64, others []int64) error {
	ids := []int64{userID}
	for _, other := range others {
		if !slices.Contains(ids, other) {
			ids = append(ids, other)
		}
	}
	if len(ids) < 2 {
		return nil
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx,
			"SELECT user_id FROM people WHERE user_id = ANY($1) ORDER BY user_id FOR NO KEY UPDATE", ids)
		if err != nil {
			return err
		}
		known, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		if len(known) < 2 || !slices.Contains(known, userID) {
			return nil
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO friends (user_id, friend_id)
			SELECT $1::bigint, other FROM unnest($2::bigint[]) AS other WHERE other <> $1
			UNION ALL
			SELECT other, $1::bigint FROM unnest($2::bigint[]) AS other WHERE other <> $1
			ON CONFLICT (user_id, friend_id) DO UPDATE SET last_at = now()`, userID, known)
		if err != nil {
			return err
		}
		// Лишние — те, что у человека из known стоят дальше FriendsKeep по свежести; с каждой уходит и встречная.
		_, err = tx.Exec(ctx, `
			WITH stale AS (
				SELECT person AS user_id, old.friend_id
				FROM unnest($1::bigint[]) AS person
				CROSS JOIN LATERAL (
					SELECT friend_id FROM friends WHERE user_id = person
					ORDER BY last_at DESC, friend_id OFFSET $2) AS old),
			pairs AS (
				SELECT user_id, friend_id FROM stale
				UNION
				SELECT friend_id, user_id FROM stale)
			DELETE FROM friends AS f USING pairs
			WHERE f.user_id = pairs.user_id AND f.friend_id = pairs.friend_id`, known, FriendsKeep)
		return err
	})
	if err != nil {
		return fmt.Errorf("друзья: %w", err)
	}
	return nil
}

// Friends — друзья человека userID, от свежих к давним, не больше limit (не положительный — никого).
func (s *Store) Friends(ctx context.Context, userID int64, limit int) ([]Friend, error) {
	if limit <= 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT p.user_id, coalesce(p.identity_hash, ''), p.first_name, p.last_name, coalesce(m.key, ''), p.invisible,
			f.last_at
		FROM friends AS f
		JOIN people AS p ON p.user_id = f.friend_id
		LEFT JOIN media AS m ON m.kind = $3 AND m.ref = p.user_id::text AND m.replaced_at IS NULL
		WHERE f.user_id = $1
		ORDER BY f.last_at DESC, f.friend_id
		LIMIT $2`, userID, limit, MediaPerson)
	if err != nil {
		return nil, fmt.Errorf("друзья: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Friend, error) {
		var f Friend
		err := row.Scan(&f.UserID, &f.Hash, &f.FirstName, &f.LastName, &f.Picture, &f.Invisible, &f.LastAt)
		return f, err
	})
	if err != nil {
		return nil, fmt.Errorf("друзья: %w", err)
	}
	return list, nil
}

// HubPlaces — места хаба человека userID. Беседы — не больше hubChats: `active`, где у него есть посещение живого
// места, по последнему открытию. Из их живых мест — те, что он открывал, и те, у которых есть действующая привязка
// (их он мог и не открывать: OpenedAt нулевое). Не больше hubPlaces строк: сначала открытые, от свежих к давним,
// затем неоткрытые — по свежести беседы и номеру темы. MemberAt — самое свежее подтверждение членства среди его
// посещений в беседе (и в ушедших её местах: членство — одно на беседу).
func (s *Store) HubPlaces(ctx context.Context, userID int64) ([]HubPlace, error) {
	rows, err := s.pool.Query(ctx, `
		WITH mine AS (
			SELECT p.chat_id, max(v.last_at) FILTER (WHERE p.gone_at IS NULL) AS opened_at,
				max(v.member_at) AS member_at
			FROM visits AS v
			JOIN places AS p ON p.id = v.place_id
			WHERE v.user_id = $1
			GROUP BY p.chat_id),
		recent AS (
			SELECT mine.chat_id, mine.opened_at, mine.member_at, c.title
			FROM mine
			JOIN chats AS c ON c.id = mine.chat_id
			WHERE c.status = $2 AND mine.opened_at IS NOT NULL
			ORDER BY mine.opened_at DESC, mine.chat_id
			LIMIT $3)
		SELECT p.id, p.chat_id, r.title, coalesce(cm.key, ''), p.thread_id, coalesce(t.name, ''),
			coalesce(t.icon_color, 0), coalesce(em.key, ''), coalesce(b.room_id, ''), v.last_at, r.member_at
		FROM recent AS r
		JOIN places AS p ON p.chat_id = r.chat_id AND p.gone_at IS NULL
		LEFT JOIN visits AS v ON v.user_id = $1 AND v.place_id = p.id
		LEFT JOIN bindings AS b ON b.place_id = p.id AND b.revoked_at IS NULL
		LEFT JOIN topics AS t ON t.chat_id = p.chat_id AND t.thread_id = p.thread_id
		LEFT JOIN media AS cm ON cm.kind = $4 AND cm.ref = p.chat_id::text AND cm.replaced_at IS NULL
		LEFT JOIN media AS em ON em.kind = $5 AND em.ref = t.icon_custom_emoji_id AND em.replaced_at IS NULL
		WHERE v.user_id IS NOT NULL OR b.id IS NOT NULL
		ORDER BY v.last_at DESC NULLS LAST, r.opened_at DESC, p.chat_id, p.thread_id
		LIMIT $6`, userID, ChatActive, hubChats, MediaChat, MediaEmoji, hubPlaces)
	if err != nil {
		return nil, fmt.Errorf("места хаба: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (HubPlace, error) {
		var p HubPlace
		var opened *time.Time
		err := row.Scan(&p.ID, &p.ChatID, &p.ChatTitle, &p.ChatPicture, &p.ThreadID, &p.TopicName, &p.TopicColor,
			&p.TopicEmoji, &p.RoomID, &opened, &p.MemberAt)
		if opened != nil {
			p.OpenedAt = *opened
		}
		return p, err
	})
	if err != nil {
		return nil, fmt.Errorf("места хаба: %w", err)
	}
	return list, nil
}
