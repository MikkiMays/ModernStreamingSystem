// Package store — база службы: схема `telegram` в общей Postgres продукта (таблицы ядра службе не видны, её — ядру),
// вшитые миграции, состояние бота и учёт обработанных обновлений Telegram.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Schema — схема службы в базе продукта.
const Schema = "telegram"

// offsetKey — ключ смещения `getUpdates` в bot_state. Ключ занят: пишет его только MarkHandled, не SetState.
const offsetKey = "offset"

// Store — пул соединений с базой. Пул ленивый: Open в базу не ходит, служба живёт и без неё, а первый запрос её
// ищет; готовность базы — Ready.
type Store struct {
	pool *pgxpool.Pool
	// draw — случайный номер Cord из отрезка [lo, hi] (cordNoDraw; тесты подменяют).
	draw func(lo, hi int) int
}

// Open — пул по адресу базы (`postgres://…`). `search_path` — только своя схема, что бы ни стояло в адресе.
func Open(ctx context.Context, dsn string) (*Store, error) {
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		// Текст разбора — без самой ошибки: в ней бывает адрес с паролем, а ошибка уходит в журнал.
		return nil, errors.New("store: адрес базы не разобран")
	}
	config.ConnConfig.RuntimeParams["search_path"] = Schema
	// Запрос, застрявший в базе, не держит службу: через полминуты он отменяется. Миграции ждут замка тоже не дольше.
	config.ConnConfig.RuntimeParams["statement_timeout"] = "30000"
	if config.ConnConfig.ConnectTimeout == 0 {
		// Без срока соединение с недоступной машиной ждёт таймаута TCP — минуты.
		config.ConnConfig.ConnectTimeout = 5 * time.Second
	}
	config.MaxConns = 4
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return nil, fmt.Errorf("store: пул базы: %w", err)
	}
	return &Store{pool: pool, draw: cordNoDraw}, nil
}

// Close закрывает соединения пула.
func (s *Store) Close() { s.pool.Close() }

// Ready — отвечает ли база.
func (s *Store) Ready(ctx context.Context) error { return s.pool.Ping(ctx) }

// State читает значение по ключу из bot_state в out (как json.Unmarshal); false — ключа нет, out не тронут.
func (s *Store) State(ctx context.Context, key string, out any) (bool, error) {
	var raw json.RawMessage
	err := s.pool.QueryRow(ctx, "SELECT value FROM bot_state WHERE key = $1", key).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("состояние %q: %w", key, err)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return false, fmt.Errorf("состояние %q: %w", key, err)
	}
	return true, nil
}

// SetState записывает значение по ключу в bot_state (как json.Marshal), заменяя прежнее. Ключ смещения — отказ:
// его пишет только MarkHandled (не строка — опрос встал бы, меньшее число — вернуло бы обработанные обновления).
func (s *Store) SetState(ctx context.Context, key string, v any) error {
	if key == offsetKey {
		return fmt.Errorf("состояние %q: ключ смещения пишет только отметка обновления", key)
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("состояние %q: %w", key, err)
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO bot_state (key, value) VALUES ($1, $2)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
		key, json.RawMessage(raw))
	if err != nil {
		return fmt.Errorf("состояние %q: %w", key, err)
	}
	return nil
}

// Offset — смещение для `getUpdates`: следующий update_id после последнего отмеченного; 0 — смещения нет (отметок
// ещё не было или оно сброшено).
func (s *Store) Offset(ctx context.Context) (int64, error) {
	offset, _, err := s.OffsetAt(ctx)
	return offset, err
}

// OffsetAt — смещение и когда оно последний раз сдвигалось (updated_at его строки: строку пишет только MarkHandled и
// только при сдвиге); 0 и нулевое время — смещения нет.
func (s *Store) OffsetAt(ctx context.Context) (int64, time.Time, error) {
	var offset int64
	var at time.Time
	err := s.pool.QueryRow(ctx, "SELECT value::bigint, updated_at FROM bot_state WHERE key = $1", offsetKey).
		Scan(&offset, &at)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, time.Time{}, nil
	}
	if err != nil {
		return 0, time.Time{}, fmt.Errorf("смещение: %w", err)
	}
	return offset, at, nil
}

// ResetOffset забывает смещение; отметки остаются. После недели без обновлений Telegram выбирает номер следующего
// наугад, и он может оказаться меньше сохранённого смещения: опрос тогда спрашивает без смещения, повторы отсекают
// отметки, а первая новая отметка заводит смещение заново — уже меньше прежнего.
func (s *Store) ResetOffset(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM bot_state WHERE key = $1", offsetKey); err != nil {
		return fmt.Errorf("сброс смещения: %w", err)
	}
	return nil
}

// Handled — отмечено ли обновление.
func (s *Store) Handled(ctx context.Context, updateID int64) (bool, error) {
	var handled bool
	err := s.pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM handled_updates WHERE update_id = $1)", updateID).
		Scan(&handled)
	if err != nil {
		return false, fmt.Errorf("обновление %d: %w", updateID, err)
	}
	return handled, nil
}

// MarkHandled отмечает обновление и в той же транзакции сдвигает смещение на updateID+1 (назад — никогда). Время
// сдвига — updated_at строки смещения: отметка ниже смещения его не трогает.
// false — обновление уже было отмечено: опрос его пропускает, смещение не трогается.
//
// Опрос отмечает обновление до обработки: при сбое посреди неё лучше потерять одно обновление, чем отправить ответ
// дважды. Два опроса разом с одним обновлением получат true ровно у одного: второй вставкой ждёт первого на ключе.
func (s *Store) MarkHandled(ctx context.Context, updateID int64) (bool, error) {
	fresh := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx,
			"INSERT INTO handled_updates (update_id) VALUES ($1) ON CONFLICT (update_id) DO NOTHING", updateID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		fresh = true
		_, err = tx.Exec(ctx, `
			INSERT INTO bot_state (key, value) VALUES ($1, to_jsonb($2::bigint))
			ON CONFLICT (key) DO UPDATE
			SET value = to_jsonb(greatest(bot_state.value::bigint, excluded.value::bigint)),
				updated_at = CASE WHEN excluded.value::bigint > bot_state.value::bigint
					THEN now() ELSE bot_state.updated_at END`,
			offsetKey, updateID+1)
		return err
	})
	if err != nil {
		return false, fmt.Errorf("отметка обновления %d: %w", updateID, err)
	}
	return fresh, nil
}

// PruneHandled забывает отметки старше before. Смещение остаётся: обновлений ниже него Telegram уже не отдаёт, так что
// старые отметки нужны только на случай повтора недавних.
func (s *Store) PruneHandled(ctx context.Context, before time.Time) error {
	if _, err := s.pool.Exec(ctx, "DELETE FROM handled_updates WHERE handled_at < $1", before); err != nil {
		return fmt.Errorf("чистка отметок: %w", err)
	}
	return nil
}
