package store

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
