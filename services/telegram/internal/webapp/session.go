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
// человека, пока Mini App открыт; продление (Renewed) даёт ещё столько же. Браузер хранит её только в памяти: закрыл
// Mini App — сессии нет.
const SessionTTL = 12 * time.Hour

// SessionMaxAge — дальше этого от выдачи по initData сессия не продлевается: отозвать сессию можно только вместе со
// всеми сессиями человека («Удалить мои данные», шаг 5 — учёт отзыва службы), поэтому потолок ограничивает жизнь
// украденного токена. Mini App, открытый неделю, попросит открыть его заново.
const SessionMaxAge = 7 * 24 * time.Hour

// Почему сессия не принята. Наружу — один код (`TG_SESSION`): Mini App открывают заново.
var (
	ErrSession        = errors.New("сессия Mini App не принята")
	ErrSessionExpired = fmt.Errorf("%w: срок вышел", ErrSession)
)

// Session — сессия службы: человек Telegram, место, к которому она выдана (пусто — Mini App открыт не дверью), до
// какого момента она действует и когда её выдали по initData (Origin; продления его не меняют).
type Session struct {
	UserID  int64
	PlaceID string
	Exp     time.Time
	Origin  time.Time
	// Ceiling — только у сессии сайта (шаг 6.1): дальше какого мига заходы её не продлят. В токен Mini App не пишется.
	Ceiling time.Time
}

// Renewed — сессия s, продлённая в момент now: ещё SessionTTL от now, но не дальше SessionMaxAge от выдачи. Человек,
// место и время выдачи — прежние. s — проверенная (Verify): время выдачи у неё есть.
func Renewed(s Session, now time.Time) Session {
	s.Exp = now.Add(SessionTTL)
	if ceiling := s.Origin.Add(SessionMaxAge); ceiling.Before(s.Exp) {
		s.Exp = ceiling
	}
	return s
}

// sessionKind — метка вида токена в теле: тем же ключом («telegram-session») служба будет подписывать и другие токены
// (пропуск гостя, вход на сайте), и без метки токен одного вида с подходящими полями прошёл бы за другой.
const sessionKind = "s"

// claims — тело токена. Имена короткие: токен едет в заголовке каждого запроса. Kind — первым полем. Origin — время
// выдачи (секунды); его нет у токенов образа шага 3 и у сессий без времени выдачи — тогда выдача за SessionTTL до
// срока. Образ шага 3 токенов с `o` не примет (лишнее поле): после отката Mini App переспросит сессию по initData.
type claims struct {
	Kind    string `json:"t"`
	UserID  int64  `json:"u"`
	PlaceID string `json:"p,omitempty"`
	Exp     int64  `json:"e"`
	Origin  int64  `json:"o,omitempty"`
}

// Sign — токен сессии: тело (JSON) и его подпись HMAC-SHA256 ключом key, каждое — base64url без `=`, через точку.
// Ключ — HKDF «telegram-session» из INTERNAL_SECRET (keys.Session): токен непрозрачен для браузера и не подделывается
// без секрета установки, а другие ключи из того же секрета им не раскрываются. Срок и время выдачи — с точностью до
// секунды; без времени выдачи (нулевое Origin) поля `o` в токене нет.
func Sign(key []byte, s Session) string {
	c := claims{Kind: sessionKind, UserID: s.UserID, PlaceID: s.PlaceID, Exp: s.Exp.Unix()}
	if !s.Origin.IsZero() {
		c.Origin = s.Origin.Unix()
	}
	body, err := json.Marshal(c)
	if err != nil {
		// Тело — строки и числа: не собраться оно не может.
		panic(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(body)
	return encoded + "." + base64.RawURLEncoding.EncodeToString(mac(key, encoded))
}

// Verify проверяет токен на момент now: подпись ключом key (за постоянное время), разбор тела, метку вида, срок, время
// выдачи (не позже срока). Любая поломка — ErrSession; срок вышел — ErrSessionExpired (она тоже ErrSession).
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
		c.Exp <= 0 || c.Origin < 0 || c.Origin > c.Exp {
		return Session{}, ErrSession
	}
	exp := time.Unix(c.Exp, 0)
	if !now.Before(exp) {
		return Session{}, ErrSessionExpired
	}
	origin := exp.Add(-SessionTTL)
	if c.Origin != 0 {
		origin = time.Unix(c.Origin, 0)
	}
	return Session{UserID: c.UserID, PlaceID: c.PlaceID, Exp: exp, Origin: origin}, nil
}

// mac — подпись тела токена (его base64url) ключом key.
func mac(key []byte, encoded string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(encoded))
	return h.Sum(nil)
}
