package store

// Посещения мест (шаг 3.1): «открывал Cord в этом месте» — для хаба шага 5 (spec §7.2, §7.8). Пишут их сессия Mini App
// дверью места и обновление по сессии, а не вход во встречу.

import (
	"context"
	"fmt"
)

// Visit отмечает, что человек userID открыл Cord в месте placeID: первое открытие — новая строка, следующие — только
// last_at = now(). Человек и место — из учёта (внешние ключи): иначе — ошибка базы.
func (s *Store) Visit(ctx context.Context, userID int64, placeID string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO visits (user_id, place_id) VALUES ($1, $2)
		ON CONFLICT (user_id, place_id) DO UPDATE SET last_at = now()`,
		userID, placeID)
	if err != nil {
		return fmt.Errorf("посещение: %w", err)
	}
	return nil
}
