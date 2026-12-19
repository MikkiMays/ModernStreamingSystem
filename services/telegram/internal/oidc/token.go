package oidc

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	// skew — запас на расхождение часов службы и Telegram.
	skew = 60 * time.Second
	// maxAge — токен старше не принимается: он приходит в ответ на только что отданный код.
	maxAge = 10 * time.Minute
)

// verify разбирает и проверяет `id_token` (JWS в компактной записи, RFC 7515) и отдаёт человека из него. nonce —
// тот, что ушёл Telegram с этой попыткой.
//
// Порядок: три части → заголовок (`alg` — только RS256 или ES256; `crit` не принимается) → ключ набора по `kid`,
// вида, подходящего `alg` → подпись → и только потом поля тела: до проверки подписи телу веры нет, и причина отказа
// по нему не называется.
//
// Поля: `iss` равен издателю; `aud` — Client ID или номер бота, строкой или массивом из одной строки; `exp` позже
// «сейчас − 60 с»; `iat` не позже «сейчас + 60 с» и не старше 10 минут; `nbf`, если он есть, не позже «сейчас +
// 60 с»; `nonce`, если он есть, равен присланному (решение 4: нет — не отказ); `id` — номер человека: целое больше
// нуля, числом JSON или строкой из одних цифр.
func (c *Client) verify(ctx context.Context, token, nonce string) (Person, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return Person{}, rejected("в токене не три части")
	}
	var header struct {
		Alg  string          `json:"alg"`
		Kid  string          `json:"kid"`
		Crit json.RawMessage `json:"crit"`
	}
	if !part(parts[0], &header) {
		return Person{}, rejected("заголовок токена не разобран")
	}
	// `crit` — расширения, без понимания которых токен принимать нельзя (RFC 7515 §4.1.11); служба не знает ни одного.
	if header.Crit != nil {
		return Person{}, rejected("заголовок токена требует незнакомого (crit)")
	}
	if header.Alg != algRS256 && header.Alg != algES256 {
		return Person{}, rejected("alg токена — не RS256 и не ES256")
	}
	signature, ok := decode(parts[2])
	if !ok || len(signature) == 0 {
		return Person{}, rejected("подпись токена не разобрана")
	}
	signer, set, err := c.key(ctx, header.Kid, header.Alg, 0)
	if err != nil {
		return Person{}, err
	}
	// Подписаны сами знаки первых двух частей, как они пришли.
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !signer.verify(digest[:], signature) {
		// Telegram мог сменить ключ, оставив `kid`: ключи перечитываются (не чаще раза в минуту — тот же бюджет, что у
		// незнакомого `kid`), и подпись сверяется с ключом нового набора. Не перечитали, ключа нет или подпись не
		// сошлась и с ним — отказ один: о подписи.
		signer, _, err = c.key(ctx, header.Kid, header.Alg, set)
		if err != nil || !signer.verify(digest[:], signature) {
			return Person{}, rejected(mismatch)
		}
	}

	var claims map[string]json.RawMessage
	if !part(parts[1], &claims) || claims == nil {
		return Person{}, rejected("тело токена не разобрано")
	}
	if iss, ok := text(claims["iss"]); !ok || iss != c.issuer {
		return Person{}, rejected("iss — не наш издатель")
	}
	if !c.audience(claims["aud"]) {
		return Person{}, rejected("aud — не наш клиент и не номер бота")
	}
	now := c.now()
	exp, ok := moment(claims["exp"])
	if !ok {
		return Person{}, rejected("exp: нет или не время")
	}
	if !exp.After(now.Add(-skew)) {
		return Person{}, rejected("exp: срок токена вышел")
	}
	iat, ok := moment(claims["iat"])
	if !ok {
		return Person{}, rejected("iat: нет или не время")
	}
	if iat.After(now.Add(skew)) {
		return Person{}, rejected("iat: токен выдан в будущем")
	}
	if now.Sub(iat) > maxAge {
		return Person{}, rejected("iat: токен старше 10 минут")
	}
	// `nbf` в примере Telegram нет; если он есть — раньше него токен не действует (тот же запас на часы).
	if raw, present := claims["nbf"]; present && !null(raw) {
		nbf, ok := moment(raw)
		if !ok {
			return Person{}, rejected("nbf: не время")
		}
		if nbf.After(now.Add(skew)) {
			return Person{}, rejected("nbf: токен ещё не действует")
		}
	}
	// Решение 4: nonce шлём всегда; Telegram вернул его — он обязан совпасть, не вернул (или вернул null) — не отказ:
	// токен пришёл службе напрямую по TLS в ответ на код с PKCE, nonce здесь — второй слой.
	if raw, present := claims["nonce"]; present && !null(raw) {
		if got, ok := text(raw); !ok || got != nonce {
			return Person{}, rejected("nonce не совпал")
		}
	}
	rawID, present := claims["id"]
	if !present || null(rawID) {
		// Отдельное слово: `id` нет в `claims_supported` Telegram (preflight шага 6, Т-2) — по журналу должно быть
		// видно, что поля не прислали вовсе.
		return Person{}, rejected("в токене нет id")
	}
	userID, ok := personID(rawID)
	if !ok {
		return Person{}, rejected("id — не номер человека")
	}

	person := Person{UserID: userID, IssuedAt: iat}
	person.First, _ = text(claims["given_name"])
	person.Last, _ = text(claims["family_name"])
	person.Username, _ = text(claims["preferred_username"])
	person.First, person.Last = strings.TrimSpace(person.First), strings.TrimSpace(person.Last)
	person.Username = strings.TrimSpace(person.Username)
	if person.First == "" && person.Last == "" {
		// Обоих нет — имя целиком: `given_name` и `family_name` в `claims_supported` Telegram не названы.
		whole, _ := text(claims["name"])
		person.First = strings.TrimSpace(whole)
	}
	return person, nil
}

// part разбирает часть токена — JSON в base64url без `=` — в out. Запись — строгая (decode): знак `=`, перевод
// строки, любой знак не из алфавита и лишние биты в последнем знаке — не часть.
func part(encoded string, out any) bool {
	raw, ok := decode(encoded)
	if !ok {
		return false
	}
	return json.Unmarshal(raw, out) == nil
}

// null — поля нет по существу: JSON-`null`.
func null(raw json.RawMessage) bool { return bytes.Equal(bytes.TrimSpace(raw), []byte("null")) }

// text — значение поля, если оно строка JSON; число, массив, null и отсутствие поля — не строка.
func text(raw json.RawMessage) (string, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '"' {
		return "", false
	}
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	return value, true
}

// audience — `aud` токена называет нас: строка или массив из одной строки, равной Client ID или номеру бота
// (preflight шага 6, Ruling 17: «aud matches your Bot ID»). Массив из двух — токен выдан не только нам: отказ.
func (c *Client) audience(raw json.RawMessage) bool {
	aud, ok := text(raw)
	if !ok {
		var list []json.RawMessage
		if json.Unmarshal(raw, &list) != nil || len(list) != 1 {
			return false
		}
		if aud, ok = text(list[0]); !ok {
			return false
		}
	}
	if aud == "" {
		return false
	}
	return aud == c.clientID || aud == c.botID
}

// moment — время из поля-числа JSON: секунды от 1970 года, можно дробью (NumericDate, RFC 7519 §2). Строка, не число
// и число вне разумного (до 5138 года) — не время.
func moment(raw json.RawMessage) (time.Time, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || !(raw[0] == '-' || (raw[0] >= '0' && raw[0] <= '9')) {
		return time.Time{}, false
	}
	seconds, err := strconv.ParseFloat(string(raw), 64)
	if err != nil || math.IsNaN(seconds) || seconds <= 0 || seconds >= 1e11 {
		return time.Time{}, false
	}
	whole, fraction := math.Modf(seconds)
	return time.Unix(int64(whole), int64(fraction*1e9)).UTC(), true
}

// personID — номер человека в Telegram из поля `id`: число JSON или строка — в обоих случаях из одних цифр (ни
// знака, ни дроби, ни степени), больше нуля и в пределах int64.
func personID(raw json.RawMessage) (int64, bool) {
	digits := string(bytes.TrimSpace(raw))
	if quoted, ok := text(raw); ok {
		digits = quoted
	}
	if digits == "" || len(digits) > 32 {
		return 0, false
	}
	for _, sign := range digits {
		if sign < '0' || sign > '9' {
			return 0, false
		}
	}
	id, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || id <= 0 {
		return 0, false
	}
	return id, true
}
