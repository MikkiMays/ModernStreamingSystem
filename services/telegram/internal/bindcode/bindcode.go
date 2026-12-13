// Package bindcode — код привязки встречи Cord к месту в Telegram (шаг 4б): создатель встречи получает его в Cord,
// админ беседы предъявляет в Mini App или ссылкой. У кода два вида с одним смыслом: длинный `k` + 22 знака base64url
// (16 случайных байт, 128 бит) — в QR и ссылках `startapp`/`startgroup`, короткий `XXXX-XXXX` — 8 знаков алфавита без
// похожих (30⁸ ≈ 6,6·10¹¹, 39 бит) — для ввода руками; перебор короткого держат пределы промахов службы.
//
// В учёте кода нет — только его хэш (Hash: HMAC ключом `keys.BindCode`). Сам код не печатается: ни в журнал, ни в
// текст ошибки.
package bindcode

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"strings"
)

// Alphabet — знаки короткого кода: цифры и латинские буквы без тех, что путают на экране и на слух (0 и O, 1, I и L,
// U и V — оставлена V).
const Alphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ"

const (
	// shortSize — знаков в коротком коде (без дефиса).
	shortSize = 8
	// longBytes — случайных байт длинного кода.
	longBytes = 16
	// parseMax — длиннее текст не разбирается: самый длинный код с пробелами и дефисами — десятки знаков.
	parseMax = 64
	// fair — байты меньше него делятся на 30 без перекоса (240 = 8·30); остальные отбрасываются (Ruling 34).
	fair = 256 - 256%len(Alphabet)
)

// longText — длинный код: `k` и 22 знака base64url (16 байт без `=`).
var longText = regexp.MustCompile(`^k[A-Za-z0-9_-]{22}$`)

// New — новый код из crypto/rand: длинный (`k…`) и короткий в виде для экрана (`XXXX-XXXX`).
func New() (long, short string) {
	raw := make([]byte, longBytes)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw)
	long = "k" + base64.RawURLEncoding.EncodeToString(raw)

	var out strings.Builder
	var pool [32]byte
	for out.Len() < shortSize+1 {
		rand.Read(pool[:])
		for _, b := range pool {
			index, ok := pick(b)
			if !ok {
				continue
			}
			if out.Len() == shortSize/2 {
				out.WriteByte('-')
			}
			out.WriteByte(Alphabet[index])
			if out.Len() == shortSize+1 {
				break
			}
		}
	}
	return long, out.String()
}

// pick — знак алфавита по случайному байту: отбор, а не просто остаток (`byte % 30` давал бы первым 16 знакам
// лишнюю долю). false — байт не годится, нужен следующий.
func pick(b byte) (int, bool) {
	if int(b) >= fair {
		return 0, false
	}
	return int(b) % len(Alphabet), true
}

// Parse — код из присланного текста: canon — как его хэширует Hash, long — длинный ли. Длинный — по образцу
// `k` + 22 знака base64url, с учётом регистра; короткий — без учёта регистра, пробелы и дефисы убраны, ровно 8 знаков
// алфавита. Края текста обрезаются. ok false — это не код (промахом не считается: подобрать им нечего).
func Parse(text string) (canon string, long bool, ok bool) {
	if len(text) > parseMax {
		return "", false, false
	}
	text = strings.TrimSpace(text)
	if longText.MatchString(text) {
		return text, true, true
	}
	short := strings.Map(func(r rune) rune {
		if r == '-' || r == ' ' {
			return -1
		}
		return r
	}, strings.ToUpper(text))
	if len(short) != shortSize {
		return "", false, false
	}
	for i := range len(short) {
		if strings.IndexByte(Alphabet, short[i]) < 0 {
			return "", false, false
		}
	}
	return short, false, true
}

// Hash — хэш кода canon (из Parse) в учёте: HMAC-SHA256 строки `k:` + код у длинного и `s:` + код у короткого ключом
// key (keys.BindCode). Приставка разводит виды: короткий и длинный с одним текстом — разные хэши.
func Hash(key []byte, canon string, long bool) []byte {
	prefix := "s:"
	if long {
		prefix = "k:"
	}
	h := hmac.New(sha256.New, key)
	h.Write([]byte(prefix + canon))
	return h.Sum(nil)
}
