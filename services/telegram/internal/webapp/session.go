package webapp

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// SessionTTL — срок сессии Mini App (spec §7.2): встреча может идти полдня, а initData живёт час — сессия держит
// человека, пока Mini App открыт. Браузер хранит её только в памяти: закрыл Mini App — сессии нет.
const SessionTTL = 12 * time.Hour

// Почему сессия не принята. Наружу — один код (`TG_SESSION`): Mini App открывают заново.
var (
	ErrSession        = errors.New("сессия Mini App не принята")
	ErrSessionExpired = fmt.Errorf("%w: срок вышел", ErrSession)
)

// Session — сессия службы: человек Telegram, место, к которому она выдана (пусто — Mini App открыт не дверью), и
// до какого момента она действует.
type Session struct {
	UserID  int64
	PlaceID string
	Exp     time.Time
}

// sessionKind — метка вида токена в теле: тем же ключом («telegram-session») служба будет подписывать и другие токены
// (пропуск гостя, вход на сайте), и без метки токен одного вида с подходящими полями прошёл бы за другой.
const sessionKind = "s"

// claims — тело токена. Имена короткие: токен едет в заголовке каждого запроса. Kind — первым полем.
type claims struct {
	Kind    string `json:"t"`
	UserID  int64  `json:"u"`
	PlaceID string `json:"p,omitempty"`
	Exp     int64  `json:"e"`
}

// Sign — токен сессии: тело (JSON) и его подпись HMAC-SHA256 ключом key, каждое — base64url без `=`, через точку.
// Ключ — HKDF «telegram-session» из INTERNAL_SECRET (keys.Session): токен непрозрачен для браузера и не подделывается
// без секрета установки, а другие ключи из того же секрета им не раскрываются. Срок — с точностью до секунды.
func Sign(key []byte, s Session) string {
	body, err := json.Marshal(claims{Kind: sessionKind, UserID: s.UserID, PlaceID: s.PlaceID, Exp: s.Exp.Unix()})
	if err != nil {
		// Тело — строки и числа: не собраться оно не может.
		panic(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(body)
	return encoded + "." + base64.RawURLEncoding.EncodeToString(mac(key, encoded))
}

// Verify проверяет токен на момент now: подпись ключом key (за постоянное время), разбор тела, метку вида, срок.
// Любая поломка — ErrSession; срок вышел — ErrSessionExpired (она тоже ErrSession).
func Verify(key []byte, token string, now time.Time) (Session, error) {
	encoded, signature, ok := strings.Cut(token, ".")
	if !ok || encoded == "" || strings.Contains(signature, ".") {
		return Session{}, ErrSession
	}
	// Strict — у токена одна запись: хвостовые биты base64 не дают второй строки той же подписи.
	got, err := base64.RawURLEncoding.Strict().DecodeString(signature)
	if err != nil || !hmac.Equal(got, mac(key, encoded)) {
		return Session{}, ErrSession
	}
	body, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil {
		return Session{}, ErrSession
	}
	var c claims
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&c); err != nil || decoder.More() || c.Kind != sessionKind || c.UserID <= 0 ||
		c.Exp <= 0 {
		return Session{}, ErrSession
	}
	exp := time.Unix(c.Exp, 0)
	if !now.Before(exp) {
		return Session{}, ErrSessionExpired
	}
	return Session{UserID: c.UserID, PlaceID: c.PlaceID, Exp: exp}, nil
}

// mac — подпись тела токена (его base64url) ключом key.
func mac(key []byte, encoded string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(encoded))
	return h.Sum(nil)
}
