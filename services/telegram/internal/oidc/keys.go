package oidc

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	// keysTTL — сколько помнятся ключи Telegram. Заголовков кэша его ответ не несёт; час — своё решение: ключ, снятый
	// из набора, перестаёт приниматься не позже чем через час.
	keysTTL = time.Hour
	// rereadEvery — незнакомый `kid` стоит перечитывания ключей (Telegram сменил ключ), но не чаще раза в минуту.
	rereadEvery = time.Minute
	// minRSABits, maxRSABits — ключ RSA короче 2048 бит не принимается; длиннее 8192 — тоже: проверка подписи таким
	// ключом — работа, которую служба по чужому слову не делает.
	minRSABits = 2048
	maxRSABits = 8192
)

// Алгоритмы подписи токена, которые принимает служба (решение 3). EdDSA и ES256K Telegram даёт только со
// `scope=openid` — без `id` человека; вход их не просит и не проверяет.
const (
	algRS256 = "RS256"
	algES256 = "ES256"
)

// key — открытый ключ набора: ровно одного вида. Вид ключа и решает, чем проверяется подпись.
type key struct {
	kid string
	rsa *rsa.PublicKey
	ec  *ecdsa.PublicKey
}

// fits — ключ годится алгоритму alg заголовка токена: RS256 — только RSA, ES256 — только P-256.
func (k key) fits(alg string) bool {
	switch alg {
	case algRS256:
		return k.rsa != nil
	case algES256:
		return k.ec != nil
	}
	return false
}

// verify — подпись signature над digest (SHA-256 строки `заголовок.тело`) этим ключом. Заголовок токена сюда не
// доходит: проверка — та, что у вида ключа.
func (k key) verify(digest, signature []byte) bool {
	switch {
	case k.rsa != nil:
		return rsa.VerifyPKCS1v15(k.rsa, crypto.SHA256, digest, signature) == nil
	case k.ec != nil:
		// JWS (RFC 7518 §3.4): подпись ES256 — R и S по 32 байта подряд, не ASN.1.
		if len(signature) != 64 {
			return false
		}
		r, s := new(big.Int).SetBytes(signature[:32]), new(big.Int).SetBytes(signature[32:])
		return ecdsa.Verify(k.ec, digest, r, s)
	}
	return false
}

// parseKeys разбирает набор ключей (JWKS, RFC 7517). Запись, которой проверять нельзя или нечем, пропускается, а не
// роняет набор: в наборе Telegram рядом с RSA и P-256 лежат Ed25519 и secp256k1 (preflight шага 6, Т-4). Ошибка —
// только когда ответ не набор или годных ключей в нём нет.
func parseKeys(raw []byte) ([]key, error) {
	var set struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.Unmarshal(raw, &set); err != nil || set.Keys == nil {
		return nil, unavailable("ключи: ответ не разобран")
	}
	var keys []key
	for _, entry := range set.Keys {
		if k, ok := parseKey(entry); ok {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return nil, unavailable("ключи: в наборе нет годных ключей")
	}
	return keys, nil
}

// parseKey — одна запись набора. Годится ключ для проверки подписи RS256 или ES256:
//   - `use`, если назван, — `sig`; `key_ops`, если названы, — с `verify`. Обязательны они не оба: ключ RSA Telegram
//     идёт без `use`;
//   - `alg`, если назван, — тот, что у вида ключа: RSA под PS256 или RS512 службе не ключ;
//   - RSA — модуль от 2048 до 8192 бит, экспонента нечётная, от 3 и не больше 2³¹−1;
//   - EC — только кривая P-256, и точка на ней лежит.
func parseKey(entry json.RawMessage) (key, bool) {
	var j struct {
		Kty    string   `json:"kty"`
		Use    *string  `json:"use"`
		KeyOps []string `json:"key_ops"`
		Alg    string   `json:"alg"`
		Kid    string   `json:"kid"`
		N      string   `json:"n"`
		E      string   `json:"e"`
		Crv    string   `json:"crv"`
		X      string   `json:"x"`
		Y      string   `json:"y"`
	}
	if err := json.Unmarshal(entry, &j); err != nil {
		return key{}, false
	}
	if j.Use != nil && *j.Use != "sig" {
		return key{}, false
	}
	if j.KeyOps != nil && !contains(j.KeyOps, "verify") {
		return key{}, false
	}
	switch j.Kty {
	case "RSA":
		if j.Alg != "" && j.Alg != algRS256 {
			return key{}, false
		}
		n, okN := number(j.N)
		e, okE := number(j.E)
		if !okN || !okE || n.BitLen() < minRSABits || n.BitLen() > maxRSABits || !e.IsInt64() {
			return key{}, false
		}
		if exponent := e.Int64(); exponent >= 3 && exponent <= 1<<31-1 && exponent%2 == 1 {
			return key{kid: j.Kid, rsa: &rsa.PublicKey{N: n, E: int(exponent)}}, true
		}
	case "EC":
		if j.Crv != "P-256" || (j.Alg != "" && j.Alg != algES256) {
			return key{}, false
		}
		x, okX := number(j.X)
		y, okY := number(j.Y)
		if !okX || !okY || x.BitLen() > 256 || y.BitLen() > 256 {
			return key{}, false
		}
		// Несжатая точка: 0x04, X и Y по 32 байта. Разбор проверяет, что точка лежит на кривой.
		point := make([]byte, 65)
		point[0] = 4
		x.FillBytes(point[1:33])
		y.FillBytes(point[33:])
		if public, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point); err == nil {
			return key{kid: j.Kid, ec: public}, true
		}
	}
	return key{}, false
}

func contains(list []string, word string) bool {
	for _, item := range list {
		if item == word {
			return true
		}
	}
	return false
}

// number — целое из base64url без `=` (RFC 7518 §6: старший байт первым); пусто или не base64url — нет числа.
func number(text string) (*big.Int, bool) {
	raw, ok := decode(text)
	if !ok || len(raw) == 0 {
		return nil, false
	}
	return new(big.Int).SetBytes(raw), true
}

// decode — байты из base64url без `=`, строго: знак не из алфавита, `=`, перевод строки (разбор Go по умолчанию их
// молча пропускает) и лишние биты в последнем знаке — не запись. У одних и тех же байтов запись одна.
func decode(text string) ([]byte, bool) {
	if strings.ContainsAny(text, "\r\n") {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(text)
	return raw, err == nil
}

// keyring — память ключей Telegram.
type keyring struct {
	// gate — очередь к Telegram за ключами: один запрос за раз. Вставший в очередь ждёт не дольше своего контекста, а
	// дождавшись — смотрит, не прочитал ли ключи тот, кто был перед ним.
	gate chan struct{}

	mu       sync.Mutex
	keys     []key
	loadedAt time.Time // когда набор прочитан; нулевое — ни разу
	// rereadAt — когда ключи последний раз перечитывали при свежем наборе: из-за незнакомого kid или несошедшейся
	// подписи; нулевое — ни разу.
	rereadAt time.Time
	// set — номер прочитанного набора: растёт с каждым чтением; 0 — ни разу. По нему видно, сменился ли набор с тех
	// пор, как его ключом не сошлась подпись.
	set uint64
}

// Исходы поиска ключа в памяти.
const (
	keyFound  = iota // ключ есть и годится алгоритму
	keyMisfit        // ключи есть, а выбрать нельзя: вид ключа не тот или без kid их несколько
	keyAbsent        // набор свежий, а такого ключа в нём нет
	keyStale         // набора нет или он старше keysTTL
)

// pick ищет в памяти ключ для токена с заголовком (kid, alg) и называет номер набора, в котором искал. Токен без
// `kid` (о нём документация Telegram молчит) сверяется с единственным ключом своего алгоритма (preflight шага 6,
// Ruling 17).
func (r *keyring) pick(now time.Time, kid, alg string) (key, int, string, uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.loadedAt.IsZero() || now.Sub(r.loadedAt) >= keysTTL || now.Before(r.loadedAt) {
		return key{}, keyStale, "", r.set
	}
	var fit []key
	named := false
	for _, k := range r.keys {
		if kid != "" && k.kid != kid {
			continue
		}
		named = true
		if k.fits(alg) {
			fit = append(fit, k)
		}
	}
	switch {
	case kid != "" && len(fit) > 0:
		return fit[0], keyFound, "", r.set
	case kid != "" && named:
		return key{}, keyMisfit, "alg не подходит ключу с этим kid", r.set
	case kid != "":
		return key{}, keyAbsent, "ключа с таким kid в наборе нет", r.set
	case len(fit) == 1:
		return fit[0], keyFound, "", r.set
	case len(fit) > 1:
		return key{}, keyMisfit, "в токене нет kid, а ключей его alg в наборе несколько", r.set
	default:
		return key{}, keyAbsent, "в токене нет kid, и ключа его alg в наборе нет", r.set
	}
}

// mismatch — причина отказа, когда подпись токена не сошлась ни с прежним ключом, ни с перечитанным.
const mismatch = "подпись токена не сошлась"

// key — ключ для токена с заголовком (kid, alg) и номер набора, из которого он взят: из памяти, а если набора нет,
// он старше часа или такого ключа в нём нет — из заново прочитанного набора. Ради незнакомого ключа набор
// перечитывается не чаще раза в минуту: дальше — ErrToken без запроса. Ключи не прочитаны — ErrUnavailable; прежний
// набор при этом цел, пока ему нет часа, а следующий вход спрашивает ключи заново (до этого места доходит только
// токен, который Telegram выдал на годный код, — засыпать Telegram запросами ключей снаружи нельзя).
//
// distrust — номер набора, ключом которого подпись этого токена не сошлась (0 — такого нет): Telegram мог сменить
// ключ, оставив `kid`. Ключ из того же набора тогда — как незнакомый: стоит одного перечитывания в том же бюджете
// «раз в минуту», а если набор с тех пор уже сменился (его перечитал соседний вход) — берётся ключ нового набора.
//
// Запрос ключей — один за раз, и очередь к нему ждёт не дольше срока запроса: когда Telegram о ключах молчит, входы
// не копятся друг за другом, а отвечают «не получилось».
func (c *Client) key(ctx context.Context, kid, alg string, distrust uint64) (key, uint64, error) {
	pick := func(now time.Time) (key, int, string, uint64) {
		found, state, why, set := c.keys.pick(now, kid, alg)
		if state == keyFound && distrust != 0 && set == distrust {
			return key{}, keyAbsent, mismatch, set
		}
		return found, state, why, set
	}
	found, state, why, set := pick(c.now())
	switch state {
	case keyFound:
		return found, set, nil
	case keyMisfit:
		return key{}, set, rejected(why)
	}

	queue := time.NewTimer(c.wait)
	defer queue.Stop()
	select {
	case c.keys.gate <- struct{}{}:
		defer func() { <-c.keys.gate }()
	case <-queue.C:
		return key{}, set, unavailable("ключи: очередь к Telegram не дошла за срок запроса")
	case <-ctx.Done():
		return key{}, set, unavailable("ключи: " + cause(ctx, ctx.Err()))
	}
	// Пока ждали очереди, ключи мог прочитать другой вход.
	now := c.now()
	found, state, why, set = pick(now)
	switch state {
	case keyFound:
		return found, set, nil
	case keyMisfit:
		return key{}, set, rejected(why)
	case keyAbsent:
		c.keys.mu.Lock()
		recent := !c.keys.rereadAt.IsZero() && now.Sub(c.keys.rereadAt) < rereadEvery && !now.Before(c.keys.rereadAt)
		if !recent {
			c.keys.rereadAt = now
		}
		c.keys.mu.Unlock()
		if recent {
			return key{}, set, rejected(why)
		}
	}

	status, raw, err := c.ask(ctx, http.MethodGet, "/.well-known/jwks.json", nil)
	if err != nil {
		return key{}, set, err
	}
	if status < 200 || status > 299 {
		return key{}, set, unavailable(fmt.Sprintf("ключи: ответ %d", status))
	}
	keys, err := parseKeys(raw)
	if err != nil {
		return key{}, set, err
	}
	c.keys.mu.Lock()
	c.keys.keys, c.keys.loadedAt = keys, now
	c.keys.set++
	c.keys.mu.Unlock()

	// Набор только что прочитан: недоверие к прежнему на него не переходит.
	found, state, why, set = c.keys.pick(now, kid, alg)
	if state != keyFound {
		// Только что прочитанный набор ключа не дал: второй раз подряд его не читают.
		return key{}, set, rejected(why)
	}
	return found, set, nil
}
