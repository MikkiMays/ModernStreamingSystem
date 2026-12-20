// Package devicecode — коды входа через Telegram в приложениях Cord (шаг 6.1, образец — RFC 8628): приложение
// показывает их человеку, а он подтверждает вход на сайте или в Mini App. Вида два, смысл один: ссылочный `d` + 22
// знака base64url (16 случайных байт, 128 бит) — в QR и ссылках (`/device?code=…`, `startapp=…`), короткий
// `XXXX-XXXX` — алфавит и вид кода привязки (`bindcode`: 30⁸, 39 бит) — для ввода руками; перебор короткого держат
// пределы промахов службы.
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
	"strings"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/bindcode"
)

// linkBytes — случайных байт ссылочного кода.
const linkBytes = 16

// linkText — ссылочный код: `d` и 22 знака base64url (16 байт без `=`). Приставка `d` разводит его с номером места
// (`p…`) и длинным кодом привязки (`k…`) в `startapp` Mini App.
var linkText = regexp.MustCompile(`^d[A-Za-z0-9_-]{22}$`)

// New — новый код из crypto/rand: ссылочный (`d…`) и короткий в виде для экрана (`XXXX-XXXX`).
func New() (link, short string) {
	raw := make([]byte, linkBytes)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw)
	// Короткий — тем же генератором, что код привязки (отбор без перекоса); его длинная часть здесь не нужна.
	_, short = bindcode.New()
	return "d" + base64.RawURLEncoding.EncodeToString(raw), short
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
