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
	"time"

	"github.com/jackc/pgx/v5"
)

// Виды картинок: чья она.
const (
	MediaPerson = "person" // фото человека; Ref — его номер
	MediaChat   = "chat"   // фото беседы; Ref — её номер
	MediaEmoji  = "emoji"  // эмодзи темы; Ref — custom_emoji_id
)

// MediaKeep — столько живёт заменённая картинка: идущая встреча держит прежний адрес в снимке до следующего входа
// человека. Цена — знающий адрес видит прежнее фото ещё неделю.
const MediaKeep = 7 * 24 * time.Hour

// MediaMaxBytes — больше картинка в базу не идёт (CHECK таблицы media): аватарка — десятки КиБ. Тот же предел держит
// скачивание картинки у Telegram (pictures.MaxPicture).
const MediaMaxBytes = 512 << 10

// Media — картинка для PutMedia. Ref — владелец текстом (номер человека или беседы, custom_emoji_id); Stamp —
// отпечаток источника (`file_unique_id` Telegram): тот же отпечаток — та же картинка. ContentType — `image/jpeg`,
// `image/png` или `image/webp`, от вида не зависит. Key PutMedia не читает: ключ выдаёт он сам.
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
	if len(m.Bytes) == 0 || len(m.Bytes) > MediaMaxBytes {
		return fmt.Errorf("картинка: %d байт — ждали от 1 до %d", len(m.Bytes), MediaMaxBytes)
	}
	return nil
}

// PutMedia кладёт картинку владельца (m.Kind, m.Ref) и возвращает её ключ. Действующая с тем же отпечатком — та же
// картинка: её ключ, без записи. Иначе в одной транзакции прежняя действующая становится заменённой (отдаётся по
// своему ключу ещё MediaKeep), а новая получает новый ключ. Два процесса службы кладут картинку одного владельца разом
// (перекрытие при выкатке) — побеждает одна, второй получает её ключ без ошибки.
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
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Действующая с тем же отпечатком (её только что положил сосед) остаётся: вставка ниже уступит ей.
		_, err := tx.Exec(ctx, `
			UPDATE media SET replaced_at = now()
			WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL AND stamp <> $3`,
			m.Kind, m.Ref, m.Stamp)
		if err != nil {
			return err
		}
		// Столкновение на media_current — сосед успел раньше: вставка ждёт конца его транзакции и уступает.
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
		return tx.QueryRow(ctx, "SELECT key FROM media WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL",
			m.Kind, m.Ref).Scan(&key)
	})
	if err != nil {
		return "", fmt.Errorf("картинка: %w", err)
	}
	return key, nil
}

// DropMedia — действующей картинки у владельца больше нет (фото сняли): она становится заменённой и отдаётся по
// своему ключу ещё MediaKeep. Нет действующей — ничего не меняется.
func (s *Store) DropMedia(ctx context.Context, kind, ref string) error {
	_, err := s.pool.Exec(ctx,
		"UPDATE media SET replaced_at = now() WHERE kind = $1 AND ref = $2 AND replaced_at IS NULL", kind, ref)
	if err != nil {
		return fmt.Errorf("снятие картинки: %w", err)
	}
	return nil
}

// EraseMedia стирает все картинки владельца сразу — и действующую, и заменённые: прежние адреса больше ничего не
// отдают («Удалить мои данные», шаг 5).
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
