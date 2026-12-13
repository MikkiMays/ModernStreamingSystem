package store

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

// files — миграции, вшитые в файл службы: `migrations/NNNN_имя.sql`, применяются по возрастанию номера.
//
//go:embed migrations/*.sql
var files embed.FS

// migration — одна вшитая миграция.
type migration struct {
	version int
	name    string
	sql     string
}

// migrations — вшитые миграции по номеру. Номер — числовая приставка имени до «_»; два файла с одним номером —
// ошибка, а не выбор наугад.
func migrations() ([]migration, error) {
	names, err := fs.Glob(files, "migrations/*.sql")
	if err != nil {
		return nil, err
	}
	list := make([]migration, 0, len(names))
	seen := map[int]string{}
	for _, name := range names {
		base := path.Base(name)
		prefix, _, ok := strings.Cut(base, "_")
		version, err := strconv.Atoi(prefix)
		if !ok || err != nil || version <= 0 {
			return nil, fmt.Errorf("миграция %s: имя не вида NNNN_имя.sql", base)
		}
		if other, twice := seen[version]; twice {
			return nil, fmt.Errorf("миграции %s и %s: один номер %d", other, base, version)
		}
		seen[version] = base
		sql, err := files.ReadFile(name)
		if err != nil {
			return nil, err
		}
		list = append(list, migration{version: version, name: base, sql: string(sql)})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].version < list[j].version })
	return list, nil
}

// Migrate создаёт схему `telegram` и применяет недостающие миграции, каждую в своей транзакции. Повтор безопасен:
// применённые пропускаются. Две службы разом (перекрытие при выкатке) не мешают друг другу: всё — под одним
// замком транзакции, и вторая видит работу первой уже готовой.
func (s *Store) Migrate(ctx context.Context) error { return s.migrate(ctx, math.MaxInt) }

// migrate — Migrate до номера last включительно (всё — у Migrate; меньше — только у тестов).
func (s *Store) migrate(ctx context.Context, last int) error {
	list, err := migrations()
	if err != nil {
		return err
	}
	// Схема и учёт версий — тоже под замком: два одновременных CREATE … IF NOT EXISTS в Postgres не атомарны, второй
	// падает на уникальном ключе каталога. Имена — полные: пока схемы нет, `search_path` никуда не ведёт.
	err = s.locked(ctx, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			CREATE SCHEMA IF NOT EXISTS `+Schema+`;
			CREATE TABLE IF NOT EXISTS `+Schema+`.schema_migrations (
				version    int         PRIMARY KEY,
				applied_at timestamptz NOT NULL DEFAULT now()
			)`)
		return err
	})
	if err != nil {
		return fmt.Errorf("схема %s: %w", Schema, err)
	}
	for _, m := range list {
		if m.version > last {
			break
		}
		err := s.locked(ctx, func(tx pgx.Tx) error {
			var applied bool
			err := tx.QueryRow(ctx,
				"SELECT EXISTS (SELECT 1 FROM "+Schema+".schema_migrations WHERE version = $1)", m.version).
				Scan(&applied)
			if err != nil || applied {
				return err
			}
			// Без параметров pgx шлёт текст простым протоколом — файл может состоять из нескольких команд.
			if _, err := tx.Exec(ctx, m.sql); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "INSERT INTO "+Schema+".schema_migrations (version) VALUES ($1)", m.version)
			return err
		})
		if err != nil {
			return fmt.Errorf("миграция %s: %w", m.name, err)
		}
	}
	return nil
}

// locked выполняет fn в транзакции под замком миграций службы: замок держится до её конца.
func (s *Store) locked(ctx context.Context, fn func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtext('cord-telegram-migrate'))"); err != nil {
			return err
		}
		return fn(tx)
	})
}
