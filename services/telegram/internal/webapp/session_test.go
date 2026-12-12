package webapp

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
)

// sessionKey — ключ сессий из общего тестового секрета (тот же образец, что у ключа службы).
func sessionKey() []byte { return keys.Derive("a-test-internal-secret-of-32-chars", keys.Session) }

func TestSessionRoundTrip(t *testing.T) {
	now := time.Unix(1765300000, 0)
	for _, s := range []Session{
		{UserID: 8000000002, PlaceID: "pAAAAAAAAAAAAAAAAAAAAAA", Exp: now.Add(SessionTTL)},
		// Mini App из лички: места нет, сессия — только к человеку.
		{UserID: 1, Exp: now.Add(time.Second)},
	} {
		token := Sign(sessionKey(), s)
		// Токен — base64url без `=`: едет в заголовке, браузер держит его только в памяти.
		for _, r := range token {
			if !strings.ContainsRune("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.", r) {
				t.Fatalf("в токене %q знак %q не из base64url", token, r)
			}
		}
		got, err := Verify(sessionKey(), token, now)
		if err != nil {
			t.Fatalf("Verify(Sign(%+v)): %v", s, err)
		}
		if got.UserID != s.UserID || got.PlaceID != s.PlaceID || !got.Exp.Equal(s.Exp) {
			t.Fatalf("сессия = %+v, ждали %+v", got, s)
		}
	}
}

func TestSessionExpired(t *testing.T) {
	now := time.Unix(1765300000, 0)
	token := Sign(sessionKey(), Session{UserID: 7, PlaceID: "pAAAAAAAAAAAAAAAAAAAAAA", Exp: now.Add(SessionTTL)})
	if _, err := Verify(sessionKey(), token, now.Add(SessionTTL-time.Second)); err != nil {
		t.Fatalf("за секунду до срока: %v, ждали принять", err)
	}
	for _, later := range []time.Duration{SessionTTL, SessionTTL + time.Second, 30 * 24 * time.Hour} {
		if _, err := Verify(sessionKey(), token, now.Add(later)); !errors.Is(err, ErrSessionExpired) {
			t.Errorf("через %s: ошибка %v, ждали ErrSessionExpired", later, err)
		}
	}
}

func TestSessionForged(t *testing.T) {
	now := time.Unix(1765300000, 0)
	s := Session{UserID: 7, PlaceID: "pAAAAAAAAAAAAAAAAAAAAAA", Exp: now.Add(SessionTTL)}
	token := Sign(sessionKey(), s)
	body, mac, _ := strings.Cut(token, ".")

	// Чужое тело с прежней подписью: другой человек, другое место, срок дольше.
	other := Sign(sessionKey(), Session{UserID: 8, PlaceID: s.PlaceID, Exp: s.Exp})
	otherBody, _, _ := strings.Cut(other, ".")
	longer := Sign(sessionKey(), Session{UserID: 7, PlaceID: s.PlaceID, Exp: s.Exp.Add(30 * 24 * time.Hour)})
	longerBody, _, _ := strings.Cut(longer, ".")
	flipped := []byte(mac)
	flipped[0] ^= 1
	wrongKey := keys.Derive("another-internal-secret-of-32-ch", keys.Session)

	for name, forged := range map[string]string{
		"чужой человек":         otherBody + "." + mac,
		"срок дольше":           longerBody + "." + mac,
		"подпись испорчена":     body + "." + string(flipped),
		"подпись обрезана":      body + "." + mac[:len(mac)-1],
		"без подписи":           body,
		"пустая подпись":        body + ".",
		"лишняя часть":          token + ".x",
		"пусто":                 "",
		"мусор":                 "не токен",
		"подпись ключом службы": Sign(keys.Derive("a-test-internal-secret-of-32-chars", keys.Service), s),
		"другой секрет":         Sign(wrongKey, s),
		"тело не JSON":          signRaw(sessionKey(), "not json"),
		"без человека":          signRaw(sessionKey(), `{"t":"s","p":"pAAAAAAAAAAAAAAAAAAAAAA","e":1765343200}`),
		"без срока":             signRaw(sessionKey(), `{"t":"s","u":7,"p":"pAAAAAAAAAAAAAAAAAAAAAA"}`),
		"лишнее поле":           signRaw(sessionKey(), `{"t":"s","u":7,"p":"","e":1765343200,"admin":true}`),
	} {
		if _, err := Verify(sessionKey(), forged, now); !errors.Is(err, ErrSession) {
			t.Errorf("%s: ошибка %v, ждали ErrSession", name, err)
		}
	}
}

// signRaw — токен с телом body, подписанный верным ключом: так проверяется разбор тела после подписи.
func signRaw(key []byte, body string) string {
	encoded := base64.RawURLEncoding.EncodeToString([]byte(body))
	return encoded + "." + base64.RawURLEncoding.EncodeToString(mac(key, encoded))
}

func TestSessionKindMarked(t *testing.T) {
	// Тот же ключ («telegram-session») может подписать и другие токены службы (пропуск гостя, вход на сайте): у
	// каждого вида своя метка в теле, и токен одного вида не проходит за другой, даже с теми же полями.
	now := time.Unix(1765300000, 0)
	token := Sign(sessionKey(), Session{UserID: 7, PlaceID: "pAAAAAAAAAAAAAAAAAAAAAA", Exp: now.Add(SessionTTL)})
	encoded, _, _ := strings.Cut(token, ".")
	body, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(body), `{"t":"s",`) {
		t.Fatalf("тело сессии %s — без метки вида \"t\":\"s\" первым полем", body)
	}
	for name, forged := range map[string]string{
		"без метки":     signRaw(sessionKey(), `{"u":7,"p":"pAAAAAAAAAAAAAAAAAAAAAA","e":1765343200}`),
		"другой вид":    signRaw(sessionKey(), `{"t":"g","u":7,"p":"pAAAAAAAAAAAAAAAAAAAAAA","e":1765343200}`),
		"пустой вид":    signRaw(sessionKey(), `{"t":"","u":7,"p":"pAAAAAAAAAAAAAAAAAAAAAA","e":1765343200}`),
		"вид не строка": signRaw(sessionKey(), `{"t":1,"u":7,"p":"pAAAAAAAAAAAAAAAAAAAAAA","e":1765343200}`),
	} {
		if _, err := Verify(sessionKey(), forged, now); !errors.Is(err, ErrSession) {
			t.Errorf("%s: ошибка %v, ждали ErrSession", name, err)
		}
	}
	if _, err := Verify(sessionKey(), signRaw(sessionKey(),
		`{"t":"s","u":7,"p":"pAAAAAAAAAAAAAAAAAAAAAA","e":1765343200}`), now); err != nil {
		t.Fatalf("сессия с меткой: %v", err)
	}
}
