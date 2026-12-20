package devicecode

import (
	"bytes"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var (
	linkShape  = regexp.MustCompile(`^d[A-Za-z0-9_-]{22}$`)
	shortShape = regexp.MustCompile(`^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$`)
)

func TestNewShapes(t *testing.T) {
	// Ссылочный код — `d` и 16 случайных байт в base64url, короткий — вид кода привязки `XXXX-XXXX`, выведенный из
	// ссылочного; повторов нет.
	key := bytes.Repeat([]byte{7}, 32)
	links, shorts := map[string]bool{}, map[string]bool{}
	for range 1000 {
		link := New()
		short := Short(key, link)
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
	link := New()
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

func TestShortComesFromTheLink(t *testing.T) {
	// Ремедиация удалённого фишинга (шаг 6.1): по ссылочному коду служба сама знает короткий — и может спросить
	// человека, какой код у него на экране. Один ссылочный и ключ — один короткий; другой ключ — другой короткий.
	key, other := bytes.Repeat([]byte{7}, 32), bytes.Repeat([]byte{8}, 32)
	link := New()
	if first, again := Short(key, link), Short(key, link); first != again {
		t.Fatal("короткий код одного ссылочного — разный")
	}
	if Short(key, link) == Short(other, link) {
		t.Fatal("другой ключ — тот же короткий код")
	}
	canon, isLink, ok := Parse(Short(key, link))
	if !ok || isLink || len(canon) != 8 {
		t.Fatalf("выведенный короткий код не разбирается: %q %v %v", canon, isLink, ok)
	}
}

func TestDecoysDifferFromTheCode(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	for range 200 {
		link := New()
		real := Short(key, link)
		decoys := Decoys(key, real, 2)
		if len(decoys) != 2 || decoys[0] == decoys[1] || decoys[0] == real || decoys[1] == real {
			t.Fatalf("ложные коды %v при настоящем %s", decoys, real)
		}
		for _, decoy := range decoys {
			if !shortShape.MatchString(decoy) {
				t.Fatalf("ложный код %q не по образцу", decoy)
			}
		}
	}
}

func TestDecoysAreStable(t *testing.T) {
	// Повторное ревью шага 6.1 (M1): тот же настоящий код — те же ложные, в любом виде записи; другой ключ — другие.
	key, other := bytes.Repeat([]byte{7}, 32), bytes.Repeat([]byte{8}, 32)
	genuine := Short(key, New())
	first := Decoys(key, genuine, 2)
	canon, _, _ := Parse(genuine)
	if again := Decoys(key, strings.ToLower(canon), 2); !slices.Equal(first, again) {
		t.Fatalf("ложные коды разные: %v и %v", first, again)
	}
	if slices.Equal(first, Decoys(other, genuine, 2)) {
		t.Fatal("другой ключ — те же ложные коды")
	}
	if Format(canon) != genuine {
		t.Fatalf("Format(%q) = %q, ждали %q", canon, Format(canon), genuine)
	}
}
