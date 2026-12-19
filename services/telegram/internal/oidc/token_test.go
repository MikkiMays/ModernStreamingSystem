package oidc

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// exchange — обмен кода у подменного издателя, отдающего token.
func exchange(t *testing.T, i *issuer, c *Client, token string) (Person, error) {
	t.Helper()
	i.give(token)
	return c.Exchange(context.Background(), testCode, testAttempt)
}

func TestTokenRefused(t *testing.T) {
	// Свой разбор токена — зона ошибок (решение 3): каждая строка — токен, который принять нельзя.
	keys := testKeys()
	i := newIssuer(t)
	now := i.clock.now().Unix()
	good := i.rs256(nil)
	parts := strings.Split(good, ".")

	// HS256 «открытым ключом как секретом»: подмена алгоритма — нападающий знает открытый ключ и подписывает им HMAC
	// в расчёте, что проверка возьмёт ключ набора секретом. Пробуются все записи ключа, какие проверка могла бы взять.
	der, err := x509.MarshalPKIXPublicKey(&keys.rsa.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	byHMAC := func(secret []byte) signer {
		return func(input string) []byte {
			mac := hmac.New(sha256.New, secret)
			mac.Write([]byte(input))
			return mac.Sum(nil)
		}
	}
	rs := map[string]any{"alg": "RS256", "typ": "JWT", "kid": "rsa-1"}
	es := map[string]any{"alg": "ES256", "typ": "JWT", "kid": "ec-1"}

	cases := map[string]string{
		"alg none без подписи":        mint(map[string]any{"alg": "none", "kid": "rsa-1"}, i.claims(nil), nil),
		"alg none с прежней подписью": mint(map[string]any{"alg": "none", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsa)),
		"alg None":            mint(map[string]any{"alg": "None"}, i.claims(nil), nil),
		"alg пуст":            mint(map[string]any{"alg": "", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsa)),
		"alg не назван":       mint(map[string]any{"kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsa)),
		"alg rs256 строчными": mint(map[string]any{"alg": "rs256", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsa)),
		"HS256 открытым ключом (PEM)": mint(map[string]any{"alg": "HS256", "kid": "rsa-1"}, i.claims(nil),
			byHMAC(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))),
		"HS256 открытым ключом (DER)": mint(map[string]any{"alg": "HS256", "kid": "rsa-1"}, i.claims(nil), byHMAC(der)),
		"HS256 открытым ключом (n)": mint(map[string]any{"alg": "HS256", "kid": "rsa-1"}, i.claims(nil),
			byHMAC(keys.rsa.N.Bytes())),
		"HS256 пустым секретом": mint(map[string]any{"alg": "HS256", "kid": "rsa-1"}, i.claims(nil), byHMAC(nil)),
		// Без kid и с подписью: чужой алгоритм отвергается по заголовку, а не поиском ключа — перечитывать ключи Telegram
		// ради него незачем (счёт запросов ключей — в конце теста).
		"alg none с подписью, без kid": mint(map[string]any{"alg": "none"}, i.claims(nil), byRSA(keys.rsa)),
		"HS256 без kid":                mint(map[string]any{"alg": "HS256"}, i.claims(nil), byHMAC(der)),
		"EdDSA без kid":                mint(map[string]any{"alg": "EdDSA"}, i.claims(nil), byEC(keys.ec)),
		"RS512":                        mint(map[string]any{"alg": "RS512", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsa)),
		"PS256":                        mint(map[string]any{"alg": "PS256", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsa)),
		"RS256 с ключом EC":            mint(map[string]any{"alg": "RS256", "kid": "ec-1"}, i.claims(nil), byRSA(keys.rsa)),
		"ES256 с ключом RSA":           mint(map[string]any{"alg": "ES256", "kid": "rsa-1"}, i.claims(nil), byEC(keys.ec)),
		"чужой ключ RSA":               mint(rs, i.claims(nil), byRSA(keys.rsaOther)),
		"чужой ключ EC":                mint(es, i.claims(nil), byEC(keys.ecOther)),
		"подпись пуста":                mint(rs, i.claims(nil), nil),
		"подпись ES256 пуста":          mint(es, i.claims(nil), nil),
		"подпись ES256 из нулей":       mint(es, i.claims(nil), func(string) []byte { return make([]byte, 64) }),
		"подпись ES256 не 64 байта": mint(es, i.claims(nil), func(input string) []byte {
			return append(byEC(keys.ec)(input), 0)
		}),
		"тело подменено после подписи": parts[0] + "." + b64(mustJSON(i.claims(map[string]any{"id": 111}))) + "." + parts[2],
		"заголовок требует незнакомого (crit)": mint(map[string]any{"alg": "RS256", "kid": "rsa-1", "crit": []string{"b64"},
			"b64": false}, i.claims(nil), byRSA(keys.rsa)),
		"kid не строкой": mint(map[string]any{"alg": "RS256", "kid": 1}, i.claims(nil), byRSA(keys.rsa)),

		"iss иной":                   i.rs256(map[string]any{"iss": "https://oauth.telegram.org.example.test"}),
		"iss с косой чертой":         i.rs256(map[string]any{"iss": i.server.URL + "/"}),
		"iss нет":                    i.rs256(map[string]any{"iss": nil}),
		"iss не строкой":             i.rs256(map[string]any{"iss": []string{i.server.URL}}),
		"aud иной":                   i.rs256(map[string]any{"aud": "another-client"}),
		"aud — массив из двух":       i.rs256(map[string]any{"aud": []string{testClientID, "another-client"}}),
		"aud — массив из двух своих": i.rs256(map[string]any{"aud": []string{testClientID, testClientID}}),
		"aud — пустой массив":        i.rs256(map[string]any{"aud": []string{}}),
		"aud — массив с чужим":       i.rs256(map[string]any{"aud": []string{"another-client"}}),
		"aud пуст":                   i.rs256(map[string]any{"aud": ""}),
		"aud нет":                    i.rs256(map[string]any{"aud": nil}),
		"aud числом":                 i.rs256(map[string]any{"aud": 700100900}),
		"aud — номер бота, которого клиент не знает": i.rs256(map[string]any{"aud": testBotID}),
		"exp в прошлом":          i.rs256(map[string]any{"iat": now - 300, "exp": now - 61}),
		"exp нет":                i.rs256(map[string]any{"exp": nil}),
		"exp строкой":            i.rs256(map[string]any{"exp": "9999999999"}),
		"exp не число":           i.rs256(map[string]any{"exp": true}),
		"iat на 5 минут вперёд":  i.rs256(map[string]any{"iat": now + 300}),
		"iat на 61 с вперёд":     i.rs256(map[string]any{"iat": now + 61}),
		"iat старше 10 минут":    i.rs256(map[string]any{"iat": now - 601}),
		"iat нет":                i.rs256(map[string]any{"iat": nil}),
		"iat строкой":            i.rs256(map[string]any{"iat": "1800000000"}),
		"iat безмерный":          i.rs256(map[string]any{"iat": 1e300}),
		"nonce иной":             i.rs256(map[string]any{"nonce": "another-nonce"}),
		"nonce пуст":             i.rs256(map[string]any{"nonce": ""}),
		"nonce числом":           i.rs256(map[string]any{"nonce": 1}),
		"nonce — чужой state":    i.rs256(map[string]any{"nonce": testAttempt.State}),
		"id словом":              i.rs256(map[string]any{"id": "johndoe"}),
		"id — строка с буквой":   i.rs256(map[string]any{"id": "98765x"}),
		"id — строка с минусом":  i.rs256(map[string]any{"id": "-987654321"}),
		"id — строка с пробелом": i.rs256(map[string]any{"id": " 987654321"}),
		"id — пустая строка":     i.rs256(map[string]any{"id": ""}),
		"id — строка-дробь":      i.rs256(map[string]any{"id": "987654321.0"}),
		"id нулём":               i.rs256(map[string]any{"id": 0}),
		"id — строка-ноль":       i.rs256(map[string]any{"id": "000"}),
		"id отрицательный":       i.rs256(map[string]any{"id": -987654321}),
		"id дробью":              i.rs256(map[string]any{"id": 987654321.5}),
		"id больше int64":        i.rs256(map[string]any{"id": json.Number("9223372036854775808")}),
		"id степенью":            i.rs256(map[string]any{"id": json.Number("1e9")}),
		"id массивом":            i.rs256(map[string]any{"id": []int{987654321}}),
		"id — да":                i.rs256(map[string]any{"id": true}),
		"id нет вовсе":           i.rs256(map[string]any{"id": nil}),
		"id нет, а sub — число":  i.rs256(map[string]any{"id": nil, "sub": "987654321"}),

		"две части вместо трёх": parts[0] + "." + parts[1],
		"четыре части":          good + "." + parts[2],
		"пять частей (JWE)":     good + ".a.b",
		"одна часть":            parts[1],
		"заголовок не base64":   "!!!." + parts[1] + "." + parts[2],
		"заголовок не JSON":     b64([]byte("not json")) + "." + parts[1] + "." + parts[2],
		"заголовок с `=`":       parts[0] + "=." + parts[1] + "." + parts[2],
		"тело не JSON": func() string {
			input := parts[0] + "." + b64([]byte("not json"))
			return input + "." + b64(byRSA(keys.rsa)(input))
		}(),
		"тело — массив": func() string {
			input := parts[0] + "." + b64([]byte(`["iss"]`))
			return input + "." + b64(byRSA(keys.rsa)(input))
		}(),
		"токена в ответе нет": "",
	}
	client := i.client()
	// Ключи — в памяти до таблицы: так видно, что ни один отказ из неё не стоил запроса ключей.
	if _, err := exchange(t, i, client, good); err != nil {
		t.Fatalf("годный токен до таблицы: %v", err)
	}
	for name, token := range cases {
		t.Run(name, func(t *testing.T) {
			person, err := exchange(t, i, client, token)
			if !errors.Is(err, ErrToken) {
				t.Fatalf("ошибка = %v, ждали ErrToken", err)
			}
			if errors.Is(err, ErrUnavailable) || errors.Is(err, ErrRefused) {
				t.Fatalf("ошибка %v — сразу двух видов", err)
			}
			if person != (Person{}) {
				t.Fatal("с отказом вернулся человек")
			}
			if Reason(err) == "" {
				t.Error("у отказа нет причины для журнала")
			}
			hidden := secrets("987654321", "johndoe", "John", "Doe", "another-client", "another-nonce")
			if token != "" {
				hidden = append(hidden, token)
			}
			clean(t, name, err, hidden...)
		})
	}
	// Тот же клиент после всех отказов годный токен принимает: отказ не портит ни ключей, ни клиента.
	if _, err := exchange(t, i, client, good); err != nil {
		t.Fatalf("годный токен после отказов: %v", err)
	}
	// Незнакомых ключей в таблице не было, а чужой алгоритм до поиска ключа не доходит. Ключи прочитаны дважды: при
	// первом входе и один раз — ради первой несошедшейся подписи (Telegram мог сменить ключ под прежним kid); прочие
	// несошедшиеся подписи той же минуты запроса не стоили.
	if _, keyAsks := i.asks(); keyAsks != 2 {
		t.Fatalf("ключи спрошены %d раз, ждали 2: первое чтение и одно перечитывание на всю таблицу", keyAsks)
	}
}

func mustJSON(value any) []byte {
	raw, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return raw
}

func TestTokenReasonNamesTheField(t *testing.T) {
	// Preflight, Ruling 17 и Т-2: `id` нет в `claims_supported` Telegram — если первый живой вход упрётся в токен,
	// журнал должен назвать, какого поля нет, словом и без значений.
	i := newIssuer(t)
	client := i.client()
	now := i.clock.now().Unix()
	for field, token := range map[string]string{
		"id":    i.rs256(map[string]any{"id": nil}),
		"aud":   i.rs256(map[string]any{"aud": "another-client"}),
		"iss":   i.rs256(map[string]any{"iss": "https://example.test"}),
		"exp":   i.rs256(map[string]any{"exp": now - 3600, "iat": now - 60}),
		"iat":   i.rs256(map[string]any{"iat": now - 3600}),
		"nonce": i.rs256(map[string]any{"nonce": "another-nonce"}),
		"kid":   mint(map[string]any{"alg": "RS256", "kid": "rsa-unknown"}, i.claims(nil), byRSA(testKeys().rsa)),
		"alg":   mint(map[string]any{"alg": "EdDSA", "kid": "rsa-1"}, i.claims(nil), byRSA(testKeys().rsa)),
	} {
		_, err := exchange(t, i, client, token)
		if !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), field) {
			t.Errorf("%s: причина %q (ошибка %v), ждали ErrToken с названием поля", field, Reason(err), err)
		}
		if !strings.Contains(err.Error(), Reason(err)) {
			t.Errorf("%s: причины нет в тексте ошибки %q", field, err)
		}
	}
	// «Нет id» и «id не номер» — разные слова: первое значит, что Telegram поля не прислал вовсе.
	_, absent := exchange(t, i, client, i.rs256(map[string]any{"id": nil}))
	_, wrong := exchange(t, i, client, i.rs256(map[string]any{"id": "x"}))
	if Reason(absent) == Reason(wrong) {
		t.Fatalf("причина одна на «id нет» и «id не номер»: %q", Reason(absent))
	}
	if Reason(nil) != "" || Reason(errors.New("чужая ошибка")) != "" {
		t.Fatal("у чужой ошибки и у успеха причины нет")
	}
}

func TestNonceAbsentIsAccepted(t *testing.T) {
	// Решение 4: nonce шлём всегда; в токене он есть — должен совпасть, нет — не отказ (в ручном потоке Telegram о
	// нём не пишет). JSON-`null` — то же «нет».
	i := newIssuer(t)
	client := i.client()
	for name, token := range map[string]string{
		"nonce нет":  i.rs256(map[string]any{"nonce": nil}),
		"nonce null": mint(map[string]any{"alg": "RS256", "kid": "rsa-1"}, withNull(i.claims(nil), "nonce"), byRSA(testKeys().rsa)),
	} {
		person, err := exchange(t, i, client, token)
		if err != nil || person.UserID != 987654321 {
			t.Fatalf("%s: человек %v, ошибка %v; ждали вход", name, person.UserID != 0, err)
		}
	}
}

func withNull(claims map[string]any, name string) map[string]any {
	claims[name] = nil
	return claims
}

func TestIDIsNumberOrDigits(t *testing.T) {
	// Preflight, Ruling 17: `id` — число JSON (как в примере документации) или строка из одних цифр.
	i := newIssuer(t)
	client := i.client()
	for name, id := range map[string]any{
		"число": 987654321, "строка цифр": "987654321", "большое число": json.Number("9223372036854775807"),
		"строка с нулями впереди": "00987654321",
	} {
		person, err := exchange(t, i, client, i.es256(map[string]any{"id": id}))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		want := int64(987654321)
		if name == "большое число" {
			want = 9223372036854775807
		}
		if person.UserID != want {
			t.Fatalf("%s: номер человека разобран неверно", name)
		}
	}
}

func TestAudIsBotID(t *testing.T) {
	// Preflight, Ruling 17 и Т-3: документация говорит «aud matches your Bot ID», а что Client ID и номер бота —
	// одно, не говорит. Принимается и то и другое — строкой или массивом из одной строки.
	i := newIssuer(t)
	client := i.client(func(c *Config) { c.BotID = testBotID })
	for name, aud := range map[string]any{
		"Client ID": testClientID, "номер бота": testBotID, "массив из Client ID": []string{testClientID},
		"массив из номера бота": []string{testBotID},
	} {
		if _, err := exchange(t, i, client, i.rs256(map[string]any{"aud": aud})); err != nil {
			t.Errorf("aud — %s: %v", name, err)
		}
	}
	for name, aud := range map[string]any{
		"чужой номер": "700100901", "оба сразу": []string{testClientID, testBotID}, "пусто": "",
		"номер бота числом": 700100900,
	} {
		if _, err := exchange(t, i, client, i.rs256(map[string]any{"aud": aud})); !errors.Is(err, ErrToken) {
			t.Errorf("aud — %s: ошибка = %v, ждали ErrToken", name, err)
		}
	}
}

func TestTokenWithoutKid(t *testing.T) {
	// Preflight, Ruling 17: о `kid` в заголовке документация молчит. Токен без него сверяется с единственным ключом
	// его алгоритма; ключей алгоритма несколько — выбирать не из чего, отказ.
	keys := testKeys()
	i := newIssuer(t)
	client := i.client()
	rs := mint(map[string]any{"alg": "RS256"}, i.claims(nil), byRSA(keys.rsa))
	es := mint(map[string]any{"alg": "ES256"}, i.claims(nil), byEC(keys.ec))
	for alg, token := range map[string]string{"RS256": rs, "ES256": es} {
		if _, err := exchange(t, i, client, token); err != nil {
			t.Fatalf("%s без kid при одном ключе алгоритма: %v", alg, err)
		}
	}
	// Чужим ключом — всё равно отказ: без kid сверка не слабее.
	foreign := mint(map[string]any{"alg": "RS256"}, i.claims(nil), byRSA(keys.rsaOther))
	if _, err := exchange(t, i, client, foreign); !errors.Is(err, ErrToken) {
		t.Fatalf("без kid чужим ключом: ошибка = %v, ждали ErrToken", err)
	}

	two := newIssuer(t)
	two.setKeys(rsaJWK("rsa-1", &keys.rsa.PublicKey), rsaJWK("rsa-2", &keys.rsaOther.PublicKey),
		ecJWK("ec-1", &keys.ec.PublicKey))
	twoClient := two.client()
	rs = mint(map[string]any{"alg": "RS256"}, two.claims(nil), byRSA(keys.rsa))
	if _, err := exchange(t, two, twoClient, rs); !errors.Is(err, ErrToken) {
		t.Fatalf("без kid при двух ключах RSA: ошибка = %v, ждали ErrToken", err)
	}
	// А ключ EC там один — ES256 без kid проходит.
	es = mint(map[string]any{"alg": "ES256"}, two.claims(nil), byEC(keys.ec))
	if _, err := exchange(t, two, twoClient, es); err != nil {
		t.Fatalf("ES256 без kid при одном ключе EC: %v", err)
	}
}

func TestKeysSkipForeignCurves(t *testing.T) {
	// Preflight, Ruling 17 и Т-4: в наборе Telegram четыре ключа — RSA без `use` (с `key_ops` и `ext`), P-256,
	// Ed25519 и secp256k1. Чужие виды и кривые пропускаются, а не роняют набор; `use` не обязателен.
	keys := testKeys()
	edPublic, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	i := newIssuer(t)
	i.setKeys(
		with(rsaJWK("oidc-1", &keys.rsa.PublicKey), map[string]any{"ext": true, "key_ops": []string{"verify"}}),
		ecJWK("oidc-es256-1", &keys.ec.PublicKey),
		jwk{"kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "use": "sig", "kid": "oidc-eddsa-1", "x": b64(edPublic)},
		// secp256k1: координаты чужой кривой — точки P-256 с ними нет.
		jwk{"kty": "EC", "crv": "secp256k1", "alg": "ES256K", "use": "sig", "kid": "oidc-es256k-1",
			"x": b64(keys.rsa.N.Bytes()[:32]), "y": b64(keys.rsa.N.Bytes()[32:64])},
	)
	client := i.client()
	rs := mint(map[string]any{"alg": "RS256", "kid": "oidc-1"}, i.claims(nil), byRSA(keys.rsa))
	es := mint(map[string]any{"alg": "ES256", "kid": "oidc-es256-1"}, i.claims(nil), byEC(keys.ec))
	for alg, token := range map[string]string{"RS256": rs, "ES256": es} {
		if _, err := exchange(t, i, client, token); err != nil {
			t.Fatalf("%s при наборе с чужими кривыми: %v", alg, err)
		}
	}
	if _, keyAsks := i.asks(); keyAsks != 1 {
		t.Fatalf("ключи спрошены %d раз, ждали 1", keyAsks)
	}
	// Токен, названный ключом чужого вида, не принимается: ни ES256 «ключом» secp256k1, ни подписью Ed25519.
	for name, token := range map[string]string{
		"ES256 с kid secp256k1": mint(map[string]any{"alg": "ES256", "kid": "oidc-es256k-1"}, i.claims(nil), byEC(keys.ec)),
		"ES256K":                mint(map[string]any{"alg": "ES256K", "kid": "oidc-es256k-1"}, i.claims(nil), byEC(keys.ec)),
		"EdDSA":                 mint(map[string]any{"alg": "EdDSA", "kid": "oidc-eddsa-1"}, i.claims(nil), byEC(keys.ec)),
	} {
		if _, err := exchange(t, i, client, token); !errors.Is(err, ErrToken) {
			t.Errorf("%s: ошибка = %v, ждали ErrToken", name, err)
		}
	}
}

func TestKeysUnfitAreNotTrusted(t *testing.T) {
	// Ключ набора, которым проверять нельзя, — не ключ: RSA короче 2048 бит, ключ не для подписи (`use: enc`,
	// `key_ops` без verify), точка не на кривой, запись-мусор. Набор при этом цел: годный ключ рядом работает.
	keys := testKeys()
	bad := ecJWK("ec-off-curve", &keys.ec.PublicKey)
	bad["y"] = bad["x"]
	i := newIssuer(t)
	i.mu.Lock()
	i.keysRaw = string(mustJSON(map[string]any{"keys": []any{
		rsaJWK("rsa-short", &keys.rsaShort.PublicKey),
		with(rsaJWK("rsa-enc", &keys.rsaOther.PublicKey), map[string]any{"use": "enc"}),
		with(ecJWK("ec-sign-only", &keys.ecOther.PublicKey), map[string]any{"use": nil, "key_ops": []string{"sign"}}),
		with(rsaJWK("rsa-ps256", &keys.rsaOther.PublicKey), map[string]any{"alg": "PS256"}),
		with(rsaJWK("rsa-even-e", &keys.rsaOther.PublicKey), map[string]any{"e": b64([]byte{1, 0, 0})}),
		with(rsaJWK("rsa-no-n", &keys.rsaOther.PublicKey), map[string]any{"n": nil}),
		bad,
		"не запись", 42, nil, map[string]any{"kty": 7},
		rsaJWK("rsa-1", &keys.rsa.PublicKey),
	}}))
	i.mu.Unlock()
	client := i.client()
	if _, err := exchange(t, i, client, i.rs256(nil)); err != nil {
		t.Fatalf("годный ключ рядом с негодными: %v", err)
	}
	for name, sign := range map[string]struct {
		alg, kid string
		by       signer
	}{
		"RSA 1024":             {"RS256", "rsa-short", byRSA(keys.rsaShort)},
		"use: enc":             {"RS256", "rsa-enc", byRSA(keys.rsaOther)},
		"key_ops без verify":   {"ES256", "ec-sign-only", byEC(keys.ecOther)},
		"ключ PS256 под RS256": {"RS256", "rsa-ps256", byRSA(keys.rsaOther)},
		"чётная экспонента":    {"RS256", "rsa-even-e", byRSA(keys.rsaOther)},
		"нет модуля":           {"RS256", "rsa-no-n", byRSA(keys.rsaOther)},
		"точка не на кривой":   {"ES256", "ec-off-curve", byEC(keys.ec)},
	} {
		// Часы вперёд: каждый из этих kid незнаком, а перечитывание ключей — не чаще раза в минуту.
		i.clock.advance(2 * time.Minute)
		token := mint(map[string]any{"alg": sign.alg, "kid": sign.kid}, i.claims(nil), sign.by)
		_, err := exchange(t, i, client, token)
		if !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "kid") {
			t.Errorf("%s: ошибка = %v, ждали ErrToken о kid: негодного ключа в наборе нет", name, err)
		}
	}
}

func TestKeysRotate(t *testing.T) {
	// Review Focus 5: Telegram сменил ключи подписи. Токен с новым kid — ключи перечитаны один раз, вход принят;
	// второй незнакомый kid в ту же минуту — отказ без запроса ключей.
	keys := testKeys()
	i := newIssuer(t)
	client := i.client()
	if _, err := exchange(t, i, client, i.rs256(nil)); err != nil {
		t.Fatalf("вход до смены ключей: %v", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 1 {
		t.Fatalf("ключи спрошены %d раз, ждали 1", keyAsks)
	}

	i.setKeys(rsaJWK("rsa-2", &keys.rsaOther.PublicKey), ecJWK("ec-1", &keys.ec.PublicKey))
	rotated := mint(map[string]any{"alg": "RS256", "kid": "rsa-2"}, i.claims(nil), byRSA(keys.rsaOther))
	if _, err := exchange(t, i, client, rotated); err != nil {
		t.Fatalf("вход новым ключом: %v", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 2 {
		t.Fatalf("ключи спрошены %d раз, ждали 2: первое чтение и одно перечитывание", keyAsks)
	}
	// Прежний ключ из набора ушёл — его токен больше не принимается (и ключей ради него не спрашивают: минута).
	if _, err := exchange(t, i, client, i.rs256(nil)); !errors.Is(err, ErrToken) {
		t.Fatalf("токен снятым ключом: ошибка = %v, ждали ErrToken", err)
	}

	i.clock.advance(30 * time.Second)
	unknown := mint(map[string]any{"alg": "RS256", "kid": "rsa-3"}, i.claims(nil), byRSA(keys.rsa))
	_, err := exchange(t, i, client, unknown)
	if !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "kid") {
		t.Fatalf("второй незнакомый kid в ту же минуту: ошибка = %v, ждали ErrToken о kid", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 2 {
		t.Fatalf("ключи спрошены %d раз, ждали прежние 2: перечитывание — не чаще раза в минуту", keyAsks)
	}
	// Знакомый ключ при этом работает.
	if _, err := exchange(t, i, client, rotated); err != nil {
		t.Fatalf("знакомый ключ рядом с отказом: %v", err)
	}

	// Минута прошла — незнакомый kid снова стоит одного запроса (и снова не найден).
	i.clock.advance(31 * time.Second)
	if _, err := exchange(t, i, client, unknown); !errors.Is(err, ErrToken) {
		t.Fatalf("незнакомый kid через минуту: ошибка = %v, ждали ErrToken", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 3 {
		t.Fatalf("ключи спрошены %d раз, ждали 3", keyAsks)
	}
}

func TestKeysAreRememberedForAnHour(t *testing.T) {
	keys := testKeys()
	i := newIssuer(t)
	client := i.client()
	for range 3 {
		if _, err := exchange(t, i, client, i.rs256(nil)); err != nil {
			t.Fatal(err)
		}
		i.clock.advance(19 * time.Minute)
	}
	if _, keyAsks := i.asks(); keyAsks != 1 {
		t.Fatalf("за 57 минут ключи спрошены %d раз, ждали 1", keyAsks)
	}
	// Час прошёл: ключи читаются заново, и снятому ключу веры больше нет.
	i.setKeys(rsaJWK("rsa-2", &keys.rsaOther.PublicKey))
	i.clock.advance(4 * time.Minute)
	if _, err := exchange(t, i, client, i.rs256(nil)); !errors.Is(err, ErrToken) {
		t.Fatalf("токен ключом, снятым из набора: ошибка = %v, ждали ErrToken", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 2 {
		t.Fatalf("через час ключи спрошены %d раз, ждали 2", keyAsks)
	}
}

func TestKeysSilent(t *testing.T) {
	// Review Focus 5: Telegram ответил на обмен, а ключей не дал или дал мусор — «не получилось, попробуйте ещё
	// раз» (ErrUnavailable), и следующий вход спрашивает ключи заново.
	i := newIssuer(t)
	client := i.client()
	good := i.rs256(nil)
	for name, set := range map[string]func(){
		"503":               func() { i.keysCode, i.keysRaw = http.StatusServiceUnavailable, "down" },
		"404":               func() { i.keysCode, i.keysRaw = http.StatusNotFound, "{}" },
		"не JSON":           func() { i.keysCode, i.keysRaw = 0, "<html>" },
		"нет keys":          func() { i.keysCode, i.keysRaw = 0, `{"key":[]}` },
		"keys не массив":    func() { i.keysCode, i.keysRaw = 0, `{"keys":{"kid":"rsa-1"}}` },
		"ни одного годного": func() { i.keysCode, i.keysRaw = 0, `{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"rsa-1"}]}` },
		"1 МиБ":             func() { i.keysCode, i.keysRaw = 0, `{"keys":[],"pad":"`+strings.Repeat("a", 1<<20)+`"}` },
	} {
		i.mu.Lock()
		set()
		i.mu.Unlock()
		_, before := i.asks()
		_, err := exchange(t, i, client, good)
		if !errors.Is(err, ErrUnavailable) || errors.Is(err, ErrToken) {
			t.Fatalf("ключи — %s: ошибка = %v, ждали ErrUnavailable", name, err)
		}
		if _, after := i.asks(); after != before+1 {
			t.Fatalf("ключи — %s: запросов ключей %d, ждали один", name, after-before)
		}
		clean(t, name, err, secrets(good)...)
	}
	i.mu.Lock()
	i.keysCode, i.keysRaw = 0, ""
	i.mu.Unlock()
	if _, err := exchange(t, i, client, good); err != nil {
		t.Fatalf("ключи вернулись: %v", err)
	}
}

func TestKeysFailedRereadKeepsTheOldSet(t *testing.T) {
	// Незнакомый kid, а перечитать ключи не вышло: прежний набор цел — знакомые ключи работают дальше.
	i := newIssuer(t)
	client := i.client()
	if _, err := exchange(t, i, client, i.rs256(nil)); err != nil {
		t.Fatal(err)
	}
	i.mu.Lock()
	i.keysCode, i.keysRaw = http.StatusBadGateway, "down"
	i.mu.Unlock()
	unknown := mint(map[string]any{"alg": "RS256", "kid": "rsa-9"}, i.claims(nil), byRSA(testKeys().rsa))
	if _, err := exchange(t, i, client, unknown); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("перечитывание сорвалось: ошибка = %v, ждали ErrUnavailable", err)
	}
	if _, err := exchange(t, i, client, i.es256(nil)); err != nil {
		t.Fatalf("знакомый ключ после сорванного перечитывания: %v", err)
	}
}

func TestKeysAreReadOnceForManyLogins(t *testing.T) {
	// Двадцать входов разом на пустой памяти ключей — один запрос ключей, а не двадцать; гонок нет (`-race`).
	i := newIssuer(t)
	client := i.client()
	i.give(i.rs256(nil))
	var wait sync.WaitGroup
	failures := make(chan error, 20)
	for range 20 {
		wait.Go(func() {
			if _, err := client.Exchange(context.Background(), testCode, testAttempt); err != nil {
				failures <- err
			}
		})
	}
	wait.Wait()
	close(failures)
	for err := range failures {
		t.Fatalf("вход из двадцати одновременных: %v", err)
	}
	if tokenAsks, keyAsks := i.asks(); tokenAsks != 20 || keyAsks != 1 {
		t.Fatalf("запросов обмена %d, ключей %d; ждали 20 и 1", tokenAsks, keyAsks)
	}
}

func TestTokenTimes(t *testing.T) {
	// Сроки с запасом на расхождение часов в 60 с: `exp` позже «сейчас − 60 с»; `iat` не позже «сейчас + 60 с» и не
	// старше 10 минут. Края — по обе стороны.
	i := newIssuer(t)
	client := i.client()
	now := i.clock.now().Unix()
	for name, c := range map[string]struct {
		claims map[string]any
		ok     bool
	}{
		"exp 59 с назад":         {map[string]any{"iat": now - 120, "exp": now - 59}, true},
		"exp 60 с назад":         {map[string]any{"iat": now - 120, "exp": now - 60}, false},
		"iat 60 с вперёд":        {map[string]any{"iat": now + 60}, true},
		"iat 61 с вперёд":        {map[string]any{"iat": now + 61}, false},
		"iat ровно 10 минут":     {map[string]any{"iat": now - 600}, true},
		"iat 10 минут и секунда": {map[string]any{"iat": now - 601}, false},
		"exp и iat дробью":       {map[string]any{"iat": float64(now) - 0.5, "exp": float64(now) + 3600.25}, true},
		"exp раньше iat, но жив": {map[string]any{"iat": now, "exp": now - 30}, true},
		"exp далеко":             {map[string]any{"exp": now + 10*365*24*3600}, true},
	} {
		_, err := exchange(t, i, client, i.rs256(c.claims))
		if c.ok && err != nil {
			t.Errorf("%s: %v, ждали вход", name, err)
		}
		if !c.ok && !errors.Is(err, ErrToken) {
			t.Errorf("%s: ошибка = %v, ждали ErrToken", name, err)
		}
	}
}

func TestPersonName(t *testing.T) {
	// Имя — `given_name` и `family_name`; обоих нет — `name` целиком в First (Т-2: `given_name` и `family_name` в
	// `claims_supported` Telegram нет). Поле не строкой — как если бы его не было: вход из-за имени не срывается.
	i := newIssuer(t)
	client := i.client()
	for name, c := range map[string]struct {
		claims                map[string]any
		first, last, username string
	}{
		"оба":                {nil, "John", "Doe", "johndoe"},
		"только name":        {map[string]any{"given_name": nil, "family_name": nil}, "John Doe", "", "johndoe"},
		"только given_name":  {map[string]any{"family_name": nil}, "John", "", "johndoe"},
		"только family_name": {map[string]any{"given_name": nil}, "", "Doe", "johndoe"},
		"пустые строки — как нет": {map[string]any{"given_name": " ", "family_name": ""}, "John Doe", "", "johndoe"},
		"имён нет вовсе": {map[string]any{"given_name": nil, "family_name": nil, "name": nil,
			"preferred_username": nil}, "", "", ""},
		"имя числом": {map[string]any{"given_name": 7, "family_name": nil, "name": []string{"x"},
			"preferred_username": true}, "", "", ""},
		"пробелы по краям": {map[string]any{"given_name": "  Анна ", "family_name": "\tК. "}, "Анна", "К.", "johndoe"},
	} {
		person, err := exchange(t, i, client, i.rs256(c.claims))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if person.First != c.first || person.Last != c.last || person.Username != c.username {
			t.Errorf("%s: имя %q %q (@%q), ждали %q %q (@%q)", name, person.First, person.Last, person.Username,
				c.first, c.last, c.username)
		}
	}
}
