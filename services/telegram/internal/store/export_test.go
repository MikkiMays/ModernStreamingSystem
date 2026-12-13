package store

import "context"

// EmbeddedVersions — номера вшитых миграций по возрастанию. Только для тестов: внешний пакет store_test сверяет с
// ними учёт применённых версий, не зная, сколько миграций в службе сейчас.
func EmbeddedVersions() ([]int, error) {
	list, err := migrations()
	if err != nil {
		return nil, err
	}
	versions := make([]int, len(list))
	for i, m := range list {
		versions[i] = m.version
	}
	return versions, nil
}

// MigrateUpTo применяет вшитые миграции с номерами не больше last. Только для тестов: так заводится база «до шага»,
// чтобы проверить, что следующая миграция делает с прежними данными.
func (s *Store) MigrateUpTo(ctx context.Context, last int) error { return s.migrate(ctx, last) }

// SetCordNoDraw подменяет источник случайных номеров Cord. Только для тестов: так проверяется перебор при занятом
// номере.
func (s *Store) SetCordNoDraw(draw func(lo, hi int) int) { s.draw = draw }
