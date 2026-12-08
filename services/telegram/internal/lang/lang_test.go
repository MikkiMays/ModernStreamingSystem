package lang

import "testing"

func TestRussian(t *testing.T) {
	for _, c := range []struct {
		code    string
		unknown bool
		want    bool
	}{
		{"ru", false, true},
		{"ru-RU", false, true},
		{"RU", false, true},
		{"uk", false, true},
		{"be", false, true},
		{"kk", false, true},
		{"kk-KZ", true, true},
		{"en", true, false},
		{"en-US", true, false},
		{"pt-br", true, false},
		{"de", true, false},
		// Неизвестный по виду код — не «языка нет»: он есть, и он не русский.
		{"xx", true, false},
		// Языка нет — решает вызывающий: роутеру — английский, дверям — русский.
		{"", false, false},
		{"", true, true},
	} {
		if got := Russian(c.code, c.unknown); got != c.want {
			t.Errorf("Russian(%q, %v) = %v, ждали %v", c.code, c.unknown, got, c.want)
		}
	}
}
