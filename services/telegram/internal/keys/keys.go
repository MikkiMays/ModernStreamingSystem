// Package keys — ключи по назначению из INTERNAL_SECRET (A14 docs/abuse-model.md).
//
// ЗАЧЕМ. Сам секрет установки к ядру не уходит: заголовок X-Service-Secret едет по сети с каждым запросом и может
// осесть в чьём-то журнале, а секретом же подписаны адреса кинозала и запечатан сейф входов. Каждое назначение
// получает свой ключ HKDF-SHA256 (RFC 5869): зная один, не получить ни соседний, ни сам секрет.
//
// Формула одна на ядро (`server/.../access/InternalKeys.java`), службу Python (`services/cord_services/keys.py`)
// и эту службу: соль `cord-internal-secret`, `info` — имя назначения, 32 байта; строкой — base64url без `=`.
// Общий образец — `keys_test.go`, `services/tests/test_keys.py` и `InternalKeysTest.java`.
package keys

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
)

// Назначения. Имя — часть формулы: переименование меняет ключ.
const (
	Service = "service" // заголовок X-Service-Secret службы к ядру
	Actor   = "actor"   // HMAC номера пользователя Telegram в X-Cord-Actor
	// Session — подпись сессии Mini App (`internal/webapp`). Ключ только этой службы: ядро и службы Python его не
	// выводят, общего образца у него нет.
	Session = "telegram-session"
	// Revocation — HMAC номера человека в учёте отзыва сессий (`store.Revoke`, шаг 5): номера удалившего данные в
	// базе нет, а его прежние сессии и initData узнаются по этому ключу. Ключ только этой службы.
	Revocation = "telegram-revocation"
	// Hub — номера друзей в ответе хаба (шаг 5): наружу идёт не номер человека в Telegram, а HMAC пары «смотрящий —
	// друг». Ключ только этой службы.
	Hub = "telegram-hub"
	// BindCode — HMAC кода привязки в учёте кодов (`store.IssueCode`, шаг 4б): в базе — только хэши короткого и
	// длинного кода, и база в чужих руках не даёт привязать чужую встречу. Ключ только этой службы.
	BindCode = "telegram-bind-code"
	// DeviceCode — HMAC кодов входа устройств (`store.StartDeviceLogin`, шаг 6.1): в базе — только хэши короткого и
	// ссылочного кода, и база в чужих руках не даёт подтвердить чужой вход. Ключ только этой службы.
	DeviceCode = "telegram-device-code"
	// DeviceShort — вывод короткого кода входа из ссылочного (`devicecode.Short`, ревью безопасности шага 6.1): по
	// ссылке служба знает короткий код и просит человека выбрать его со своего экрана. Ключ только этой службы.
	DeviceShort = "telegram-device-short"
)

const salt = "cord-internal-secret"

// Derive — 32 байта ключа назначения purpose из секрета установки. Пустой секрет — ошибка программы, а не
// окружения (настройки без INTERNAL_SECRET служба не запускают): ключ из пустой строки знает любой.
func Derive(secret, purpose string) []byte {
	if secret == "" {
		panic("keys: INTERNAL_SECRET не задан — ключу не из чего выводиться")
	}
	return hkdf([]byte(secret), []byte(salt), []byte(purpose), 32)
}

// Text — ключ строкой для заголовка: base64url без `=` (43 знака), как у ядра.
func Text(secret, purpose string) string {
	return base64.RawURLEncoding.EncodeToString(Derive(secret, purpose))
}

// hkdf — HKDF-SHA256 (RFC 5869): извлечь, затем растянуть до length байт. Своя, а не golang.org/x/crypto/hkdf:
// пятнадцать строк против новой зависимости, а верность держит тест RFC 5869.
func hkdf(ikm, salt, info []byte, length int) []byte {
	if len(salt) == 0 {
		salt = make([]byte, sha256.Size)
	}
	extract := hmac.New(sha256.New, salt)
	extract.Write(ikm)
	prk := extract.Sum(nil)

	out := make([]byte, 0, length+sha256.Size)
	var block []byte
	for counter := byte(1); len(out) < length; counter++ {
		expand := hmac.New(sha256.New, prk)
		expand.Write(block)
		expand.Write(info)
		expand.Write([]byte{counter})
		block = expand.Sum(nil)
		out = append(out, block...)
	}
	return out[:length]
}
