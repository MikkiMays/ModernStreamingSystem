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
// прежние адреса больше ничего не отдают), записывает отзыв под ключом userKey с before = clock() (часы берутся прямо
// перед транзакцией) и стирает самого человека; каскад уносит его посещения и друзей в обе стороны. Его номер без
// имени остаётся в привязках и у бесед, которые он добавил.
//
// После фиксации отзыв пишется ещё раз — с clock() на этот миг: стирание могло ждать чужую запись (замки ниже) и
// повторяться, а второе устройство тем временем — получить сессию позже первого отзыва. Выданное до фиксации
// отозвано целиком; открывший Cord после неё — новый человек. Часы — службы (те же, что подписывают сессии), а не
// базы. Сорвалась вторая запись — ошибка: данные стёрты, а повтор нажатия допишет отзыв (человека уже нет).
//
// Человека нет в учёте (второе нажатие, второе устройство) — только отзыв, без стирания: строки нет — нет и её замка,
// и DELETE после него унёс бы человека, заведённого заново, пока шло это стирание, — а он уже новый.
//
// Первым замком — строка человека FOR UPDATE (правило — у withPerson): запись его картинки в полёте (PutMedia)
// кончается до стирания и стирается вместе со всем, а начатая после — получает отказ: картинки без владельца не
// остаётся. Транзакцию, которую Postgres снял из-за взаимной блокировки с соседом (чистка картинок, пара друзей на
// пределе FriendsKeep), Erase повторяет до eraseTries раз.
func (s *Store) Erase(ctx context.Context, userID int64, userKey []byte, clock func() time.Time) error {
	if err := checkRevocationKey(userKey); err != nil {
		return err
	}
	now := clock()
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
			if errors.Is(err, pgx.ErrNoRows) {
				_, err := tx.Exec(ctx, revokeSQL, userKey, now)
				return err
			}
			if err != nil {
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
	if _, err := s.pool.Exec(ctx, revokeSQL, userKey, clock()); err != nil {
		return fmt.Errorf("стирание данных: отзыв после стирания: %w", err)
	}
	return nil
}
