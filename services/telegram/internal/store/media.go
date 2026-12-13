package store

// Картинки Telegram у себя (шаг 4а): фото людей и бесед, эмодзи тем. Служба забирает их у Bot API и отдаёт со своего
// домена по ключу (`internal/api`, `media/<key>`); здесь — хранилище. Тексты ошибок — без ключей и без владельцев:
// адрес с ключом — и есть доступ к картинке, а ошибки уходят в журнал.

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Виды картинок: чья она.
const (
	MediaPerson = "person" // фото человека; Ref — его номер
	MediaChat   = "chat"   // фото беседы; Ref — её номер
	MediaEmoji  = "emoji"  // эмодзи темы; Ref — custom_emoji_id
)

// MediaOwn — начало отпечатка своей картинки человека (шаг 5: он выбрал её сам, а не Telegram): `own:` и номер
// содержимого. Такую картинку фото Telegram не заменяет (PutMedia) и добыча не спрашивает (`pictures.Person`).
const MediaOwn = "own:"

// ErrNoPerson — картинка человеку, которого нет в учёте (его данные стёрты): отказ без записи.
var ErrNoPerson = errors.New("картинка: человека нет в учёте")

// putTries — столько раз PutMedia кладёт картинку, если действующую между его командами сменил сосед.
const putTries = 4

// MediaKeep — столько живёт заменённая картинка: идущая встреча держит прежний адрес в снимке до следующего входа
// человека. Цена — знающий адрес видит прежнее фото ещё неделю.
const MediaKeep = 7 * 24 * time.Hour

// MediaMaxBytes — больше картинка в базу не идёт (CHECK таблицы media): аватарка — десятки КиБ. Тот же предел держит
// скачивание картинки у Telegram (pictures.MaxPicture).
const MediaMaxBytes = 512 << 10

// Media — картинка для PutMedia. Ref — владелец текстом (номер человека или беседы, custom_emoji_id); Stamp —
// отпечаток источника (`file_unique_id` Telegram; у своей картинки человека — с началом MediaOwn): тот же отпечаток —
// та же картинка. ContentType — `image/jpeg`, `image/png` или `image/webp`, от вида не зависит. Key PutMedia не
// читает: ключ выдаёт он сам.
type Media struct {
	Key, Kind, Ref, Stamp, ContentType string
	Bytes                              []byte
}

// MediaMark — действующая картинка владельца: ключ (по нему её отдают) и отпечаток источника (по нему видно, сменилась
// ли она в Telegram). Нулевое значение — картинки нет.
type MediaMark struct {
	Key, Stamp string
}

// newMediaKey — новый ключ картинки: 16 случайных байт в base64url без `=` (22 знака).
func newMediaKey() string {
	raw := make([]byte, 16)
	rand.Read(raw)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// check — годится ли картинка базе; то же держат CHECK таблицы, но отказ здесь — без похода в базу с половиной
// мегабайта и с понятным текстом.
func (m Media) check() error {
	switch m.Kind {
	case MediaPerson, MediaChat, MediaEmoji:
	default:
		return fmt.Errorf("картинка: вид %q — ждали %s, %s или %s", m.Kind, MediaPerson, MediaChat, MediaEmoji)
	}
	switch m.ContentType {
	case "image/jpeg", "image/png", "image/webp":
	default:
		return fmt.Errorf("картинка: тип %q — ждали image/jpeg, image/png или image/webp", m.ContentType)
	}
	if m.Ref == "" || m.Stamp == "" {
		return errors.New("картинка: нет владельца или отпечатка источника")
	}
	if m.Kind == MediaPerson {
		if _, err := strconv.ParseInt(m.Ref, 10, 64); err != nil {
			return errors.New("картинка: владелец — не номер человека")
		}
	}
	if len(m.Bytes) == 0 || len(m.Bytes) > MediaMaxBytes {
		return fmt.Errorf("картинка: %d байт — ждали от 1 до %d", len(m.Bytes), MediaMaxBytes)
	}
	return nil
}

// PutMedia кладёт картинку владельца (m.Kind, m.Ref) и возвращает ключ его действующей картинки после вызова.
// Действующая с тем же отпечатком — та же картинка: её ключ, без записи. Иначе в одной транзакции прежняя действующая
// становится заменённой (отдаётся по своему ключу ещё MediaKeep), а новая получает новый ключ. Два процесса службы
// кладут картинку одного владельца разом (перекрытие при выкатке) — ошибки нет ни у кого, действующая одна.
//
// У человека (MediaPerson) — два правила, оба — условием в самой записи, а не проверкой до неё (шаг 5):
//   - человека нет в учёте — ErrNoPerson без записи. Его строка берётся FOR KEY SHARE на всю транзакцию (правило
//     замков — у withPerson): «Удалить мои данные» (Erase) либо ждёт конца записи и стирает и эту картинку, либо
//     кончается раньше — и тогда отказ. Добыча фото, начатая до стирания, строку без владельца не оставит;
//   - свою картинку (отпечаток с началом MediaOwn) заменяет только своя: фото Telegram поверх неё не ложится, и
//     PutMedia возвращает ключ своей — без записи и без ошибки. Добыча, начатая до своей картинки, её не затрёт.
func (s *Store) PutMedia(ctx context.Context, m Media) (string, error) {
	if err := m.check(); err != nil {
		return "", err
	}
	// Обычно картинка та же, что уже лежит, — без записи в базу.
	var key string
	err := s.pool.QueryRow(ctx,
		"SELECT key FROM media WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL AND stamp = $3",
		m.Kind, m.Ref, m.Stamp).Scan(&key)
	if err == nil {
		return key, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("картинка: %w", err)
	}
	fresh := newMediaKey()
	// yields — кладут фото Telegram человеку: перед своей картинкой оно уступает.
	yields := m.Kind == MediaPerson && !strings.HasPrefix(m.Stamp, MediaOwn)
	// Уровень — явно READ COMMITTED, что бы ни стояло умолчанием базы: повтор ниже опирается на то, что каждая команда
	// видит закреплённое соседом до неё (при REPEATABLE READ вставка, уступившая соседу, — отказ 40001).
	err = pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		if m.Kind == MediaPerson {
			// Ref — номер человека: это проверил check.
			person, _ := strconv.ParseInt(m.Ref, 10, 64)
			var one int
			err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR KEY SHARE", person).Scan(&one)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNoPerson
			}
			if err != nil {
				return err
			}
		}
		// Каждая команда видит то, что сосед закрепил до неё, но не то, что он закрепит между командами: вставка,
		// уступившая чужой действующей, смотрит, чья та, и, если её можно заменить, повторяет всё сначала.
		for range putTries {
			// Действующая с тем же отпечатком (её только что положил сосед) остаётся: вставка ниже уступит ей. Своя
			// картинка человека остаётся перед фото Telegram.
			_, err := tx.Exec(ctx, `
				UPDATE media SET replaced_at = now()
				WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL AND stamp <> $3
					AND NOT ($4::boolean AND starts_with(stamp, $5))`,
				m.Kind, m.Ref, m.Stamp, yields, MediaOwn)
			if err != nil {
				return err
			}
			// Столкновение на media_current — действующая у владельца есть: вставка ждёт конца транзакции соседа и
			// уступает.
			tag, err := tx.Exec(ctx, `
				INSERT INTO media (key, kind, ref, stamp, content_type, bytes) VALUES ($1, $2, $3, $4, $5, $6)
				ON CONFLICT (kind, ref) WHERE replaced_at IS NULL DO NOTHING`,
				fresh, m.Kind, m.Ref, m.Stamp, m.ContentType, m.Bytes)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 1 {
				key = fresh
				return nil
			}
			var current, stamp string
			err = tx.QueryRow(ctx, "SELECT key, stamp FROM media WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL",
				m.Kind, m.Ref).Scan(&current, &stamp)
			if errors.Is(err, pgx.ErrNoRows) {
				// Действующую сняли между вставкой и чтением.
				continue
			}
			if err != nil {
				return err
			}
			if stamp == m.Stamp || (yields && strings.HasPrefix(stamp, MediaOwn)) {
				key = current
				return nil
			}
		}
		return errors.New("действующая меняется быстрее, чем кладётся новая")
	})
	if errors.Is(err, ErrNoPerson) {
		return "", ErrNoPerson
	}
	if err != nil {
		return "", fmt.Errorf("картинка: %w", err)
	}
	return key, nil
}

// dropMediaSQL — снятие действующей картинки владельца ($1 — вид, $2 — владелец): она становится заменённой. Тем же
// текстом снимают картинку беседы выход бота (MarkChatLeft) и переезд группы (MigrateChat) — в своих транзакциях.
const dropMediaSQL = "UPDATE media SET replaced_at = now() WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL"

// DropMedia — действующей картинки у владельца больше нет (фото сняли): она становится заменённой и отдаётся по
// своему ключу ещё MediaKeep. Нет действующей — ничего не меняется. Снимает любую, и свою картинку человека тоже
// («Вернуть фото из Telegram»); добыче — DropMediaIf.
func (s *Store) DropMedia(ctx context.Context, kind, ref string) error {
	if _, err := s.pool.Exec(ctx, dropMediaSQL, kind, ref); err != nil {
		return fmt.Errorf("снятие картинки: %w", err)
	}
	return nil
}

// DropMediaIf — DropMedia с условием: действующая картинка владельца снимается, только если её отпечаток — stamp;
// true — снята. Так снимает добыча: фото в Telegram больше нет, а действующая — всё ещё та, с которой добыча началась.
// Другая (человек тем временем поставил свою) остаётся.
func (s *Store) DropMediaIf(ctx context.Context, kind, ref, stamp string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE media SET replaced_at = now() WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL AND stamp = $3`,
		kind, ref, stamp)
	if err != nil {
		return false, fmt.Errorf("снятие картинки: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// EraseMedia стирает все картинки владельца сразу — и действующую, и заменённые: прежние адреса больше ничего не
// отдают. Картинки человека при «Удалить мои данные» стирает не он, а Erase — в одной транзакции с самим человеком.
func (s *Store) EraseMedia(ctx context.Context, kind, ref string) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM media WHERE kind = $1 AND ref = $2", kind, ref); err != nil {
		return fmt.Errorf("стирание картинок: %w", err)
	}
	return nil
}

// PruneMedia стирает картинки, заменённые раньше before (обычно — MediaKeep назад), и возвращает, сколько стёрто.
// Действующие не трогает.
func (s *Store) PruneMedia(ctx context.Context, before time.Time) (int64, error) {
	tag, err := s.pool.Exec(ctx, "DELETE FROM media WHERE replaced_at < $1", before)
	if err != nil {
		return 0, fmt.Errorf("чистка картинок: %w", err)
	}
	return tag.RowsAffected(), nil
}

// RetireOrphanEmoji снимает эмодзи, что не стоит ни у одной темы (topics.icon_custom_emoji_id; админ сменил или убрал
// значок), и возвращает, сколько снято. Снятый — как заменённый: отдаётся по своему ключу ещё MediaKeep (идущая
// встреча держит адрес), потом его стирает PruneMedia. Значок вернули теме — действующего нет, и добыча кладёт эмодзи
// заново, с новым ключом (цена — одна добыча у Telegram). Без этого эмодзи не уходили бы никогда: картинка эмодзи по
// номеру не меняется, и заменённой не становится. Зовётся часовой чисткой (pictures.Run) до PruneMedia.
func (s *Store) RetireOrphanEmoji(ctx context.Context) (int64, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE media AS m SET replaced_at = now()
		WHERE m.kind = $1 AND m.replaced_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM topics AS t WHERE t.icon_custom_emoji_id = m.ref)`, MediaEmoji)
	if err != nil {
		return 0, fmt.Errorf("эмодзи без тем: %w", err)
	}
	return tag.RowsAffected(), nil
}

// MediaByKey — картинка по ключу: тип и байты; false — такой нет. Заменённая отдаётся тоже, пока её не вычистили.
func (s *Store) MediaByKey(ctx context.Context, key string) (contentType string, bytes []byte, found bool, err error) {
	err = s.pool.QueryRow(ctx, "SELECT content_type, bytes FROM media WHERE key = $1", key).
		Scan(&contentType, &bytes)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, false, nil
	}
	if err != nil {
		return "", nil, false, fmt.Errorf("картинка: %w", err)
	}
	return contentType, bytes, true, nil
}

// CurrentMedia — действующие картинки вида kind у владельцев refs одним запросом (списки хаба): владелец → ключ и
// отпечаток. У кого действующей нет — того нет в ответе.
func (s *Store) CurrentMedia(ctx context.Context, kind string, refs []string) (map[string]MediaMark, error) {
	marks := make(map[string]MediaMark, len(refs))
	if len(refs) == 0 {
		return marks, nil
	}
	rows, err := s.pool.Query(ctx,
		"SELECT ref, key, stamp FROM media WHERE kind = $1 AND ref = ANY($2) AND replaced_at IS NULL", kind, refs)
	if err != nil {
		return nil, fmt.Errorf("картинки: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var ref string
		var mark MediaMark
		if err := rows.Scan(&ref, &mark.Key, &mark.Stamp); err != nil {
			return nil, fmt.Errorf("картинки: %w", err)
		}
		marks[ref] = mark
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("картинки: %w", err)
	}
	return marks, nil
}

// PersonPicture — что служба знает о фото человека, одним запросом: действующая картинка (нулевая — её нет) и когда
// фото последний раз сверяли с Telegram (нулевое время — не сверяли). known false — человека нет в учёте.
func (s *Store) PersonPicture(ctx context.Context, userID int64) (mark MediaMark, checkedAt time.Time, known bool,
	err error) {
	var checked *time.Time
	err = s.pool.QueryRow(ctx, `
		SELECT coalesce(m.key, ''), coalesce(m.stamp, ''), p.photo_checked_at
		FROM people AS p
		LEFT JOIN media AS m ON m.kind = $2 AND m.ref = p.user_id::text AND m.replaced_at IS NULL
		WHERE p.user_id = $1`, userID, MediaPerson).
		Scan(&mark.Key, &mark.Stamp, &checked)
	if errors.Is(err, pgx.ErrNoRows) {
		return MediaMark{}, time.Time{}, false, nil
	}
	if err != nil {
		return MediaMark{}, time.Time{}, false, fmt.Errorf("фото человека: %w", err)
	}
	if checked != nil {
		checkedAt = *checked
	}
	return mark, checkedAt, true, nil
}

// PhotoChecked отмечает, что фото человека сверили с Telegram в момент at; нулевое at пишет NULL — «не проверялся».
// Человека нет в учёте — ничего не пишется, и это не ошибка.
func (s *Store) PhotoChecked(ctx context.Context, userID int64, at time.Time) error {
	var checked *time.Time
	if !at.IsZero() {
		checked = &at
	}
	if _, err := s.pool.Exec(ctx, "UPDATE people SET photo_checked_at = $2 WHERE user_id = $1", userID,
		checked); err != nil {
		return fmt.Errorf("сверка фото: %w", err)
	}
	return nil
}
