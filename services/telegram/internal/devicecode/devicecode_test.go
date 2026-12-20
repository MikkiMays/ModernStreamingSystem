package devicecode

import (
	"bytes"
	"regexp"
	"strings"
	"testing"
)

var (
	linkShape  = regexp.MustCompile(`^d[A-Za-z0-9_-]{22}$`)
	shortShape = regexp.MustCompile(`^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$`)
)

func TestNewShapes(t *testing.T) {
	// Ссылочный код — `d` и 16 случайных байт в base64url, короткий — вид кода привязки `XXXX-XXXX`; повторов нет.
	links, shorts := map[string]bool{}, map[string]bool{}
	for range 1000 {
		link, short := New()
		if !linkShape.MatchString(link) {
			t.Fatalf("ссылочный код %q не по образцу", link)
		}
		if !shortShape.MatchString(short) {
			t.Fatalf("короткий код %q не по образцу", short)
		}
		if links[link] || shorts[short] {
			t.Fatalf("повтор кода: %q %q", link, short)
		}
		links[link], shorts[short] = true, true
	}
}

func TestParse(t *testing.T) {
	link, _ := New()
	for text, want := range map[string]struct {
		canon    string
		link, ok bool
	}{
		"  " + link + "\n":            {link, true, true},
		"abcd efgh":                   {"ABCDEFGH", false, true},
		"ABCD-EFGH":                   {"ABCDEFGH", false, true},
		"d" + strings.Repeat("A", 21): {"", false, false},
		// Длинный код привязки (`k…`) — не код входа: его здесь не ищут.
		"k" + strings.Repeat("A", 22): {"", false, false},
		// Ссылочный код с регистром: прописные — другой код, а не он же.
		strings.ToUpper(link) + "x": {"", false, false},
		strings.Repeat("A", 65):     {"", false, false},
		"ABCD-EFG0":                 {"", false, false},
		"":                          {"", false, false},
	} {
		canon, isLink, ok := Parse(text)
		if canon != want.canon || isLink != want.link || ok != want.ok {
			t.Fatalf("Parse(%q) = %q, %v, %v; ждали %q, %v, %v", text, canon, isLink, ok, want.canon, want.link,
				want.ok)
		}
	}
}

func TestHashSeparatesKinds(t *testing.T) {
	key, other := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
	short, link := Hash(key, "ABCDEFGH", false), Hash(key, "ABCDEFGH", true)
	if len(short) != 32 || len(link) != 32 {
		t.Fatalf("длины хэшей %d и %d, ждали 32", len(short), len(link))
	}
	if bytes.Equal(short, link) {
		t.Fatal("один текст ссылочным и коротким — один хэш")
	}
	if bytes.Equal(short, Hash(other, "ABCDEFGH", false)) {
		t.Fatal("другой ключ — тот же хэш")
	}
	if !bytes.Equal(short, Hash(key, "ABCDEFGH", false)) {
		t.Fatal("хэш одного кода разный")
	}
}
