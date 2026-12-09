// Package webapptest — строки `initData` для тестов: подписаны так, как это делает Telegram, по документации
// (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app), а не кодом службы. Тесты
// проверки, API и входа строят ими дверь беседы без настоящего Telegram.
package webapptest

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Token — токен бота в тестах: не настоящий бот.
const Token = "TEST_TOKEN_DO_NOT_USE"

// Sign — строка initData из полей fields, подписанная токеном token: пары `ключ=значение` по ключу через `\n`,
// ключ подписи — HMAC-SHA256 токена ключом «WebAppData», `hash` — hex. Значения в строке — в кодировке запроса.
func Sign(fields map[string]string, token string) string {
	keys := slices.Sorted(maps.Keys(fields))
	lines := make([]string, len(keys))
	for i, key := range keys {
		lines[i] = key + "=" + fields[key]
	}
	secret := hmac.New(sha256.New, []byte("WebAppData"))
	secret.Write([]byte(token))
	digest := hmac.New(sha256.New, secret.Sum(nil))
	digest.Write([]byte(strings.Join(lines, "\n")))
	values := url.Values{}
	for key, value := range fields {
		values.Set(key, value)
	}
	values.Set("hash", hex.EncodeToString(digest.Sum(nil)))
	return values.Encode()
}

// Door — initData двери беседы, подписанный token: Mini App открыт кнопкой места startParam в момент opened,
// человек user — поля WebAppUser Telegram (`id`, `first_name`, …).
func Door(token string, opened time.Time, user map[string]any, startParam string) string {
	person, err := json.Marshal(user)
	if err != nil {
		panic(err)
	}
	return Sign(map[string]string{
		"auth_date":     strconv.FormatInt(opened.Unix(), 10),
		"chat_instance": "-4200000000000000001",
		"chat_type":     "supergroup",
		"start_param":   startParam,
		"user":          string(person),
	}, token)
}
