// Package webapp — Mini App Telegram на стороне службы: проверка `initData` (кто открыл Mini App и какой дверью),
// сессия службы для следующих запросов и членство человека в беседе (`getChatMember`).
//
// Доверять можно только строке `Telegram.WebApp.initData`, проверенной HMAC по токену бота: `initDataUnsafe` браузера —
// то же самое без подписи. Ни строка, ни сессия, ни номер человека не попадают ни в журнал, ни в текст ошибки.
package webapp

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	// MaxAge — сколько живёт initData: строка, прожившая дольше часа, — уже не «только что открытый Mini App», а
	// чужая или сохранённая (spec §7.2, решение архитектора 17 прежней службы).
	MaxAge = time.Hour
	// FutureSkew — насколько auth_date может опережать часы службы: часы Telegram и машины расходятся, но больше
	// минуты — подделка или сбой.
	FutureSkew = time.Minute
	// maxInitData — длиннее строка не разбирается: настоящая — сотни байт (с photo_url — до пары КиБ).
	maxInitData = 16 << 10
)

// Почему initData не принят. Наружу — один код (`TG_INIT_DATA`); причина — для журнала, без самих данных.
var (
	ErrMalformed = errors.New("initData: не разобран")
	ErrSignature = errors.New("initData: подпись не сходится")
	ErrStale     = errors.New("initData: старше часа или из будущего")
)

// User — человек из initData (WebAppUser): номер, имя и фамилия, @username, язык интерфейса, адрес фото (пусто, если
// скрыто приватностью).
type User struct {
	ID           int64  `json:"id"`
	FirstName    string `json:"first_name"`
	LastName     string `json:"last_name"`
	Username     string `json:"username"`
	LanguageCode string `json:"language_code"`
	PhotoURL     string `json:"photo_url"`
}

// InitData — проверенное содержимое initData: кто открыл Mini App; StartParam — номер места из ссылки двери
// (`startapp`), пусто — Mini App открыт не дверью (из лички, меню бота); ChatType и ChatInstance — откуда открыт, со
// слов Telegram: беседу они не доказывают, её доказывает членство. AuthDate — когда Telegram выдал строку.
type InitData struct {
	User         User
	StartParam   string
	ChatType     string
	ChatInstance string
	AuthDate     time.Time
}

// VerifyInitData проверяет строку initData по https://core.telegram.org/bots/webapps (раздел «Validating data received
// via the Mini App») на момент now:
//
//  1. строка запроса, значения раскодированы; повтор ключа или перевод строки в ключе или значении — ErrMalformed:
//     иначе подпись проверялась бы над одним значением (одной разбивкой на пары), а читалось бы другое;
//  2. `hash` вынут; `signature` (Ed25519 для третьих сторон) остаётся в проверяемой строке — Telegram подписывает
//     HMAC все поля, кроме hash;
//  3. пары `ключ=значение` по ключу, через `\n`;
//  4. ключ — HMAC-SHA256 токена ключом «WebAppData», подпись — hex HMAC-SHA256 строки этим ключом; сравнение — за
//     постоянное время (ErrSignature);
//  5. auth_date не старше MaxAge и не впереди now больше чем на FutureSkew (ErrStale);
//  6. человек обязателен: без `user` с положительным номером войти некому (ErrMalformed).
func VerifyInitData(raw, botToken string, now time.Time) (InitData, error) {
	if raw == "" || len(raw) > maxInitData {
		return InitData{}, ErrMalformed
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return InitData{}, ErrMalformed
	}
	fields := make(map[string]string, len(values))
	for key, list := range values {
		// Перевод строки — разделитель пар в проверяемой строке: ключ или значение с ним сами выглядели бы ещё одной
		// парой, и подпись над одной разбивкой читалась бы другой. Telegram таких не выдаёт (в JSON он экранирован).
		if len(list) != 1 || strings.ContainsAny(key, "\r\n") || strings.ContainsAny(list[0], "\r\n") {
			return InitData{}, ErrMalformed
		}
		fields[key] = list[0]
	}
	received, ok := fields["hash"]
	if !ok {
		return InitData{}, ErrMalformed
	}
	delete(fields, "hash")
	keys := slices.Sorted(maps.Keys(fields))
	lines := make([]string, len(keys))
	for i, key := range keys {
		lines[i] = key + "=" + fields[key]
	}
	secret := hmac.New(sha256.New, []byte("WebAppData"))
	secret.Write([]byte(botToken))
	digest := hmac.New(sha256.New, secret.Sum(nil))
	digest.Write([]byte(strings.Join(lines, "\n")))
	// Telegram пишет hex строчными; иное написание — не его подпись.
	if !hmac.Equal([]byte(hex.EncodeToString(digest.Sum(nil))), []byte(received)) {
		return InitData{}, ErrSignature
	}

	seconds, err := strconv.ParseInt(fields["auth_date"], 10, 64)
	if err != nil {
		return InitData{}, ErrMalformed
	}
	issued := time.Unix(seconds, 0)
	if age := now.Sub(issued); age > MaxAge || age < -FutureSkew {
		return InitData{}, ErrStale
	}
	var user User
	if err := json.Unmarshal([]byte(fields["user"]), &user); err != nil || user.ID <= 0 {
		return InitData{}, ErrMalformed
	}
	return InitData{
		User:         user,
		StartParam:   fields["start_param"],
		ChatType:     fields["chat_type"],
		ChatInstance: fields["chat_instance"],
		AuthDate:     issued,
	}, nil
}
