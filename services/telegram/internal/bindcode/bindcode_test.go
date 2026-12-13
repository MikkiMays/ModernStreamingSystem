package bindcode

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"regexp"
	"strings"
	"testing"
)

func TestAlphabetHasNoLookalikes(t *testing.T) {
	// 30 знаков без тех, что путают на экране и на слух: 0 и O, 1, I и L, U и V.
	if len(Alphabet) != 30 {
		t.Fatalf("в алфавите %d знаков, ждали 30", len(Alphabet))
	}
	if Alphabet != "23456789ABCDEFGHJKMNPQRSTVWXYZ" {
		t.Fatalf("алфавит %q", Alphabet)
	}
	if strings.ContainsAny(Alphabet, "0O1ILU") {
		t.Fatalf("в алфавите %q есть похожие знаки", Alphabet)
	}
	seen := map[rune]bool{}
	for _, r := range Alphabet {
		if seen[r] {
			t.Fatalf("знак %q дважды", r)
		}
		seen[r] = true
	}
}

func TestParse(t *testing.T) {
	const long = "kAbCdEfGhIjKlMnOpQrStU_-"
	for _, tc := range []struct {
		text, canon string
		long, ok    bool
	}{
		{"k7m4 qx9p", "K7M4QX9P", false, true},
		{"K7M4-QX9P", "K7M4QX9P", false, true},
		{"  k7m4-qx9p\n", "K7M4QX9P", false, true},
		{"K7M4QX9P", "K7M4QX9P", false, true},
		{"K7 M4 - QX 9P", "K7M4QX9P", false, true},
		{long[:23], long[:23], true, true},
		{" " + long[:23] + " ", long[:23], true, true},
		// Длинный — с учётом регистра и только `k` в начале.
		{"K" + long[1:23], "", false, false},
		{long[:22], "", false, false},
		{long, "", false, false},
		{"k" + strings.Repeat("A", 21) + "=", "", false, false},
		// Короткий — ровно 8 знаков алфавита: O, 0, 1, I, L, U — не код.
		{"K7M4-QX9O", "", false, false},
		{"K7M4-QX90", "", false, false},
		{"K7M4-QX9U", "", false, false},
		{"K7M4-QX9", "", false, false},
		{"K7M4-QX9PP", "", false, false},
		{"K7M4_QX9P", "", false, false},
		{"", "", false, false},
		{"pAAAAAAAAAAAAAAAAAAAAAA", "", false, false},
		{strings.Repeat("K", 4096), "", false, false},
	} {
		canon, long, ok := Parse(tc.text)
		if canon != tc.canon || long != tc.long || ok != tc.ok {
			t.Errorf("Parse(%q) = %q, %v, %v; ждали %q, %v, %v", tc.text, canon, long, ok, tc.canon, tc.long, tc.ok)
		}
	}
}

func TestNewCodesParse(t *testing.T) {
	// Выданный код читается разбором: длинный — как есть, короткий — `XXXX-XXXX` из алфавита; коды не повторяются.
	shortForm := regexp.MustCompile(`^[` + Alphabet + `]{4}-[` + Alphabet + `]{4}$`)
	longs, shorts := map[string]bool{}, map[string]bool{}
	used := map[rune]bool{}
	for range 2000 {
		long, short := New()
		if canon, isLong, ok := Parse(long); !ok || !isLong || canon != long {
			t.Fatalf("длинный %q: разбор %q, %v, %v", long, canon, isLong, ok)
		}
		if !shortForm.MatchString(short) {
			t.Fatalf("короткий %q — не XXXX-XXXX из алфавита", short)
		}
		canon, isLong, ok := Parse(short)
		if !ok || isLong || canon != strings.ReplaceAll(short, "-", "") {
			t.Fatalf("короткий %q: разбор %q, %v, %v", short, canon, isLong, ok)
		}
		if longs[long] || shorts[short] {
			t.Fatalf("код повторился: %q, %q", long, short)
		}
		longs[long], shorts[short] = true, true
		for _, r := range canon {
			used[r] = true
		}
	}
	// 16 000 знаков из 30: каждый встречается — отбор не теряет конец алфавита.
	if len(used) != len(Alphabet) {
		t.Fatalf("в коротких кодах %d знаков алфавита из %d", len(used), len(Alphabet))
	}
}

func TestShortIndexIsUnbiased(t *testing.T) {
	// Отбор (Ruling 34): байты 240…255 не берутся — иначе первые 16 знаков выпадали бы чаще остальных.
	for b := range 256 {
		index, ok := pick(byte(b))
		if b >= 240 {
			if ok {
				t.Fatalf("байт %d взят", b)
			}
			continue
		}
		if !ok || index != b%30 {
			t.Fatalf("байт %d: %d, %v", b, index, ok)
		}
	}
}

func TestHash(t *testing.T) {
	// HMAC-SHA256 строки `k:` или `s:` и кода: длинный и короткий с одним текстом — разные хэши; ключ — свой.
	key := bytes.Repeat([]byte{7}, 32)
	want := hmac.New(sha256.New, key)
	want.Write([]byte("s:K7M4QX9P"))
	if got := Hash(key, "K7M4QX9P", false); !hmac.Equal(got, want.Sum(nil)) || len(got) != 32 {
		t.Fatalf("хэш короткого %x", got)
	}
	if bytes.Equal(Hash(key, "K7M4QX9P", false), Hash(key, "K7M4QX9P", true)) {
		t.Fatal("длинный и короткий с одним текстом — один хэш")
	}
	if bytes.Equal(Hash(key, "K7M4QX9P", false), Hash(bytes.Repeat([]byte{8}, 32), "K7M4QX9P", false)) {
		t.Fatal("другой ключ — тот же хэш")
	}
}
