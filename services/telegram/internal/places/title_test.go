package places

import (
	"strings"
	"testing"
	"unicode/utf16"
)

func TestTitle(t *testing.T) {
	// Review Focus 5: встреча места называется как тема, иначе как беседа, иначе «Cord» — чистка как у ядра
	// (`Names.clean`): невидимые и переворачивающие знаки уходят, пробелы — по одному; не длиннее 80 знаков UTF-16,
	// обрезка по целым знакам. Ядро с таким названием не отвечает TITLE_INVALID.
	letters := strings.Repeat("я", 79)
	for _, c := range []struct {
		name, topic, chat, want string
	}{
		{"тема", "ДОТА", "Игры", "ДОТА"},
		{"имени темы нет — беседа", "", "Игры", "Игры"},
		{"тема из невидимых — беседа", "\u200b\u200d", "Игры", "Игры"},
		{"ни темы, ни беседы", "", "", "Cord"},
		{"беседа из невидимых и пробелов", " \u2060\ufeff\u00ad ", "\u202e\u200e\t", "Cord"},
		{"100 букв — 80", strings.Repeat("б", 100), "Игры", strings.Repeat("б", 80)},
		{"эмодзи на границе", letters + "😀" + "хвост", "Игры", letters},
		{"пробелы по одному", "  a \n b ", "Игры", "a b"},
		{"подмена направления", "A\u202eb", "Игры", "Ab"},
		{"широкие пробелы", "a\u2003\u2003b\u3000", "Игры", "a b"},
		{"управляющие", "a\x00b\x7fc\u0085", "Игры", "abc"},
		{"пробел на границе обрезки", strings.Repeat("ж", 79) + " конец", "Игры", strings.Repeat("ж", 79)},
	} {
		got := Title(c.topic, c.chat)
		if got != c.want {
			t.Errorf("%s: Title(%q, %q) = %q, ждали %q", c.name, c.topic, c.chat, got, c.want)
		}
		if n := len(utf16.Encode([]rune(got))); n == 0 || n > 80 {
			t.Errorf("%s: %d знаков UTF-16", c.name, n)
		}
	}
}

func TestClip(t *testing.T) {
	// Обрезка — по целым знакам Юникода (эмодзи — два знака UTF-16) и без пробела на конце; короткое — как есть.
	for _, c := range []struct {
		s    string
		max  int
		want string
	}{
		{"Анна", 40, "Анна"},
		{"ab😀", 3, "ab"},
		{"ab😀", 4, "ab😀"},
		{"ab cd", 3, "ab"},
		{"", 5, ""},
	} {
		if got := Clip(c.s, c.max); got != c.want {
			t.Errorf("Clip(%q, %d) = %q, ждали %q", c.s, c.max, got, c.want)
		}
	}
}
