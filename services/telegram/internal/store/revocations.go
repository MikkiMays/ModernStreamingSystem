package store

// Отзыв сессий и «Удалить мои данные» (шаг 5, spec §7.10). Отзыв — строка «всё, что выдано человеку до момента
// before, недействительно» под ключом userKey — HMAC номера человека (`keys.Revocation`): самого номера удалившего
// данные в базе нет. Тексты ошибок — без ключей и номеров людей: ошибки уходят в журнал.

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// RevocationKeep — столько живёт строка отзыва: на сутки дольше потолка сессии Mini App (7 суток) — сессий, что она
// отзывала, после этого уже не бывает.
const RevocationKeep = 8 * 24 * time.Hour

// revocationKeySize — длина ключа отзыва в байтах (HMAC-SHA256; ограничение таблицы revocations).
const revocationKeySize = 32

// eraseTries — столько раз Erase повторяет транзакцию, которую Postgres снял из-за взаимной блокировки.
const eraseTries = 3

// revokeSQL — отзыв: новая строка или прежняя с более поздним из двух времён (назад отзыв не идёт).
const revokeSQL = `
	INSERT INTO revocations (user_key, before) VALUES ($1, $2)
	ON CONFLICT (user_key) DO UPDATE SET before = greatest(revocations.before, excluded.before)`

// checkRevocationKey — годится ли ключ отзыва базе: то же держит CHECK таблицы, но отказ здесь — с понятным текстом.
func checkRevocationKey(userKey []byte) error {
	if len(userKey) != revocationKeySize {
		return fmt.Errorf("отзыв: ключ %d байт — ждали %d", len(userKey), revocationKeySize)
	}
	return nil
}

// Revoke отзывает всё, что выдано под ключом userKey до момента before. Повтор двигает before только вперёд.
func (s *Store) Revoke(ctx context.Context, userKey []byte, before time.Time) error {
	if err := checkRevocationKey(userKey); err != nil {
		return err
	}
	if _, err := s.pool.Exec(ctx, revokeSQL, userKey, before); err != nil {
		return fmt.Errorf("отзыв: %w", err)
	}
	return nil
}

// Revoked — отозвано ли выданное под ключом userKey в момент issued: есть отзыв с before не раньше issued (выданное
// в тот же миг, что отзыв, — отозвано).
func (s *Store) Revoked(ctx context.Context, userKey []byte, issued time.Time) (bool, error) {
	var revoked bool
	err := s.pool.QueryRow(ctx,
		"SELECT EXISTS (SELECT 1 FROM revocations WHERE user_key = $1 AND before >= $2)", userKey, issued).
		Scan(&revoked)
	if err != nil {
		return false, fmt.Errorf("отзыв: %w", err)
	}
	return revoked, nil
}

// PruneRevocations стирает отзывы с before раньше before (обычно — RevocationKeep назад).
func (s *Store) PruneRevocations(ctx context.Context, before time.Time) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM revocations WHERE before < $1", before); err != nil {
		return fmt.Errorf("чистка отзывов: %w", err)
	}
	return nil
}

// Erase — «Удалить мои данные»: одной транзакцией стирает картинки человека userID (и действующую, и заменённые —
// прежние адреса больше ничего не отдают), записывает отзыв под ключом userKey с before = now и стирает самого
// человека; каскад уносит его посещения и друзей в обе стороны. Его номер без имени остаётся в привязках и у бесед,
// которые он добавил. Человека нет в учёте — отзыв всё равно записан.
//
// Первым замком — строка человека FOR UPDATE (правило — у withPerson): запись его картинки в полёте (PutMedia)
// кончается до стирания и стирается вместе со всем, а начатая после — получает отказ: картинки без владельца не
// остаётся. Транзакцию, которую Postgres снял из-за взаимной блокировки с соседом (чистка картинок, пара друзей на
// пределе FriendsKeep), Erase повторяет до eraseTries раз.
func (s *Store) Erase(ctx context.Context, userID int64, userKey []byte, now time.Time) error {
	if err := checkRevocationKey(userKey); err != nil {
		return err
	}
	var err error
	for try := range eraseTries {
		if try > 0 {
			// Сосед, с которым столкнулись, успевает пройти.
			select {
			case <-ctx.Done():
				return fmt.Errorf("стирание данных: %w", err)
			case <-time.After(time.Duration(try) * 100 * time.Millisecond):
			}
		}
		err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			var one int
			err := tx.QueryRow(ctx, "SELECT 1 FROM people WHERE user_id = $1 FOR UPDATE", userID).Scan(&one)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if _, err := tx.Exec(ctx, "DELETE FROM media WHERE kind = $1 AND ref = $2", MediaPerson,
				strconv.FormatInt(userID, 10)); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, revokeSQL, userKey, now); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "DELETE FROM people WHERE user_id = $1", userID)
			return err
		})
		var pg *pgconn.PgError
		if err == nil || !errors.As(err, &pg) || pg.Code != "40P01" {
			break
		}
	}
	if err != nil {
		return fmt.Errorf("стирание данных: %w", err)
	}
	return nil
}
