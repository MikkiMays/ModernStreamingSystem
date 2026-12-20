package keys

import (
	"bytes"
	"encoding/hex"
	"testing"
)

// secret — общий образец с ядром (`server/src/test/java/dev/mikki/stream/InternalKeysTest.java`) и службой Python
// (`services/tests/test_keys.py`): служба шлёт ровно тот ключ, который ядро ждёт.
const secret = "a-test-internal-secret-of-32-chars"

func TestRFC5869Case1(t *testing.T) {
	ikm := bytes.Repeat([]byte{0x0b}, 22)
	salt := []byte{0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c}
	info := []byte{0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9}
	const want = "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
	if got := hex.EncodeToString(hkdf(ikm, salt, info, 42)); got != want {
		t.Fatalf("OKM = %s, ждали %s", got, want)
	}
}

func TestServiceKeyMatchesCore(t *testing.T) {
	if got, want := Text(secret, Service), "0VpQEjXyrY1j1PlleKmCpXUw0obr6f_ZvOULDAArni4"; got != want {
		t.Fatalf("ключ службы = %s, ядро ждёт %s", got, want)
	}
	// Ключ «actor» ядро сверяет тем же образцом: имя назначения — часть формулы.
	if got, want := Text(secret, Actor), "qdy2X9k6l9pwl4VXq6QW8L96EYNnB24T_l-5WfS7b4g"; got != want {
		t.Fatalf("ключ actor = %s, ядро ждёт %s", got, want)
	}
}

func TestEveryPurposeHasItsOwnKey(t *testing.T) {
	service, actor := Derive(secret, Service), Derive(secret, Actor)
	if len(service) != 32 || len(actor) != 32 {
		t.Fatalf("длины ключей %d и %d, ждали 32", len(service), len(actor))
	}
	// Ключи только этой службы: подпись сессии, отзыв сессий, номера друзей в ответе хаба (HMAC пары «смотрящий —
	// друг»), хэши кодов привязки и кодов входа устройств (шаг 6.1).
	all := map[string][]byte{Service: service, Actor: actor}
	for _, purpose := range []string{Session, Revocation, Hub, BindCode, DeviceCode, DeviceShort} {
		all[purpose] = Derive(secret, purpose)
	}
	for purpose, key := range all {
		if bytes.Contains(key, []byte(secret)) {
			t.Fatalf("в ключе %s виден сам секрет", purpose)
		}
		for other, neighbour := range all {
			if other != purpose && bytes.Equal(key, neighbour) {
				t.Fatalf("у назначений %s и %s один ключ: зная один, получишь и соседний", purpose, other)
			}
		}
	}
	if Text(secret+"!", Service) == Text(secret, Service) {
		t.Fatal("другой секрет — тот же ключ")
	}
}

func TestNoSecretNoKey(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("ключ из пустого секрета выведен: его знает любой")
		}
	}()
	Derive("", Service)
}

func TestPurposeNames(t *testing.T) {
	// Имя назначения — часть формулы: переименование молча меняет ключ, и выданное прежним перестаёт сходиться
	// (сессии гаснут, отзывы теряют силу).
	for got, want := range map[string]string{
		Service:    "service",
		Actor:      "actor",
		Session:    "telegram-session",
		Revocation: "telegram-revocation",
		Hub:        "telegram-hub",
		BindCode:   "telegram-bind-code",
		DeviceCode: "telegram-device-code",

		DeviceShort: "telegram-device-short",
	} {
		if got != want {
			t.Errorf("назначение %q, ждали %q", got, want)
		}
	}
}
