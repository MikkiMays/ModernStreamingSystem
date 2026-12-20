// Package devicecode — коды входа через Telegram в приложениях Cord (шаг 6.1, образец — RFC 8628): приложение
// показывает их человеку, а он подтверждает вход на сайте или в Mini App. Вида два, смысл один: ссылочный `d` + 22
// знака base64url (16 случайных байт, 128 бит) — в QR и ссылках (`/device?code=…`, `startapp=…`), короткий
// `XXXX-XXXX` — алфавит и вид кода привязки (`bindcode`: 30⁸, 39 бит) — для ввода руками; перебор короткого держат
// пределы промахов службы.
//
// Короткий код выводится из ссылочного (Short: HMAC ключом `keys.DeviceShort`), а не берётся наугад: пришедшему по
// ссылке служба показывает настоящий короткий код среди ложных (Decoys) и просит выбрать тот, что на экране его
// приложения (RFC 8628 §3.3.1, ревью безопасности шага 6.1: удалённый фишинг ссылкой).
//
// В учёте кода нет — только его хэш (Hash: HMAC ключом `keys.DeviceCode`). Сам код не печатается: ни в журнал, ни в
// текст ошибки.
package devicecode

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
)

// linkBytes — случайных байт ссылочного кода.
const linkBytes = 16

// linkText — ссылочный код: `d` и 22 знака base64url (16 байт без `=`). Приставка `d` разводит его с номером места
// (`p…`) и длинным кодом привязки (`k…`) в `startapp` Mini App.
var linkText = regexp.MustCompile(`^d[A-Za-z0-9_-]{22}$`)

// New — новый ссылочный код (`d…`) из crypto/rand; короткий к нему — Short.
func New() string {
	raw := make([]byte, linkBytes)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw)
	return "d" + base64.RawURLEncoding.EncodeToString(raw)
}

// shortSize — знаков короткого кода без дефиса.
const shortSize = 8

// fair — байты меньше него делятся на длину алфавита без перекоса (240 = 8·30), как у кода привязки.
var fair = 256 - 256%len(bindcode.Alphabet)

// Short — короткий код ссылочного link в виде для экрана (`XXXX-XXXX`): знаки алфавита кода привязки из потока
// HMAC-SHA256(key, `short:` + link + номер блока) с отбором без перекоса. Один ссылочный и ключ — один короткий; без
// ключа (`keys.DeviceShort`) короткий по ссылочному не вывести.
func Short(key []byte, link string) string { return derive(key, "short:"+link) }

// derive — короткий код в виде для экрана из потока HMAC-SHA256(key, seed + номер блока).
func derive(key []byte, seed string) string {
	var out strings.Builder
	for block := byte(0); out.Len() < shortSize+1; block++ {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(seed))
		h.Write([]byte{block})
		for _, b := range h.Sum(nil) {
			if int(b) >= fair {
				continue
			}
			if out.Len() == shortSize/2 {
				out.WriteByte('-')
			}
			out.WriteByte(bindcode.Alphabet[int(b)%len(bindcode.Alphabet)])
			if out.Len() == shortSize+1 {
				break
			}
		}
	}
	return out.String()
}

// Decoys — n ложных коротких кодов к настоящему genuine (в любом виде, что принимает Parse), не равных ему и друг
// другу: их показывают рядом с настоящим. Выводятся из настоящего (HMAC ключом key, `decoy:` + код + номер), а не
// берутся наугад: каждый спрос того же кода получает тот же набор, и пересечение двух спросов настоящий код не выдаёт
// (повторное ревью шага 6.1, M1). Без ключа ложные от настоящего не отличить.
func Decoys(key []byte, genuine string, n int) []string {
	canon, _, _ := Parse(genuine)
	shown := Format(canon)
	out := make([]string, 0, n)
	for i := 0; len(out) < n; i++ {
		candidate := derive(key, "decoy:"+canon+":"+strconv.Itoa(i))
		if candidate == shown || slices.Contains(out, candidate) {
			continue
		}
		out = append(out, candidate)
	}
	return out
}

// Format — короткий код canon (8 знаков, как из Parse) в виде для экрана: `XXXX-XXXX`.
func Format(canon string) string {
	if len(canon) != shortSize {
		return canon
	}
	return canon[:shortSize/2] + "-" + canon[shortSize/2:]
}

// Parse — код из присланного текста: canon — как его хэширует Hash, link — ссылочный ли. Ссылочный — по образцу `d` +
// 22 знака base64url, с учётом регистра; короткий — как у кода привязки (`bindcode.Parse`: без учёта регистра,
// пробелы и дефисы убраны, ровно 8 знаков алфавита). Края текста обрезаются. Длинный код привязки (`k…`) — не код
// входа. ok false — это не код (промахом не считается: подобрать им нечего).
func Parse(text string) (canon string, link bool, ok bool) {
	trimmed := strings.TrimSpace(text)
	if len(text) <= 64 && linkText.MatchString(trimmed) {
		return trimmed, true, true
	}
	canon, long, ok := bindcode.Parse(text)
	if !ok || long {
		return "", false, false
	}
	return canon, false, true
}

// Hash — хэш кода canon (из Parse) в учёте: HMAC-SHA256 строки `d:` + код у ссылочного и `s:` + код у короткого
// ключом key (keys.DeviceCode). Приставка разводит виды: один текст обоими видами — разные хэши.
func Hash(key []byte, canon string, link bool) []byte {
	prefix := "s:"
	if link {
		prefix = "d:"
	}
	h := hmac.New(sha256.New, key)
	h.Write([]byte(prefix + canon))
	return h.Sum(nil)
}
