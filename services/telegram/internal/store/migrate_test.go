package store

import "testing"

// Номера вшитых миграций идут подряд с 1: пропуск или повтор номера — ошибка того, кто добавил файл.
func TestMigrationsAreNumberedInOrder(t *testing.T) {
	list, err := migrations()
	if err != nil {
		t.Fatalf("migrations: %v", err)
	}
	if len(list) == 0 {
		t.Fatal("ни одной вшитой миграции")
	}
	for i, m := range list {
		if m.version != i+1 {
			t.Fatalf("миграция %s: номер %d, ждали %d", m.name, m.version, i+1)
		}
		if m.sql == "" {
			t.Fatalf("миграция %s пустая", m.name)
		}
	}
}
