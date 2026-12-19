package oidc

// Тесты мелких находок проверки задачи 3 (журнал шага 6, Ruling 5): очередь за ключами при молчащем Telegram, смена
// ключа под прежним `kid`, `nbf`, строгий base64, издатель только по https, обмен без попытки, 429.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
)

func TestKeysQueueIsBounded(t *testing.T) {
	// Telegram отвечает на обмен, а ключи не отдаёт вовсе (молчит). Запрос ключей — один за раз: без предела ожидания
	// двадцатый вход ждал бы двадцать сроков подряд, а за ним копились бы следующие. Каждый вход кончается отказом
	// «не получилось» не позже своего срока: очередь ждёт не дольше срока запроса, а весь обмен — не дольше двух.
	i := newIssuer(t)
	i.give(i.rs256(nil))
	hung := make(chan struct{})
	t.Cleanup(func() { close(hung) })
	i.server.Config.Handler = func(inner http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/jwks.json") {
				select {
				case <-r.Context().Done():
				case <-hung:
				}
				return
			}
			inner.ServeHTTP(w, r)
		})
	}(i.server.Config.Handler)
	client := i.client()
	const wait = 500 * time.Millisecond // срок запроса: настоящие 8 с тест не ждёт
	client.wait = wait
	const logins = 20
	var group sync.WaitGroup
	took := make(chan time.Duration, logins)
	failures := make(chan error, logins)
	for range logins {
		group.Go(func() {
			started := time.Now()
			_, err := client.Exchange(context.Background(), testCode, testAttempt)
			took <- time.Since(started)
			if !errors.Is(err, ErrUnavailable) || Reason(err) == "" {
				failures <- err
			}
		})
	}
	group.Wait()
	close(took)
	close(failures)
	for err := range failures {
		t.Fatalf("вход при молчащих ключах: ошибка = %v, ждали ErrUnavailable с причиной", err)
	}
	// Без предела последний из двадцати ждал бы 20 × 0,5 с = 10 с; с пределом — около секунды. Порог — с запасом на
	// медленную машину и детектор гонок.
	for spent := range took {
		if spent > 5*time.Second {
			t.Fatalf("вход ждал ключи %v: очередь за ключами не ограничена сроком", spent)
		}
	}
}

func TestExchangeIsBoundedAsAWhole(t *testing.T) {
	// У обмена свой крайний срок — два срока запроса, — а не только сроки отдельных запросов: вызывающий без срока
	// (обработчик возврата) не ждёт дольше, что бы ни шло внутри. Видно это на третьем запросе обмена: Telegram
	// медленно ответил на код (0,7 срока), медленно отдал ключи (ещё 0,7), подпись не сошлась — ключи перечитываются, и
	// этому запросу остаётся уже не целый срок, а остаток срока всего обмена (0,6). Без общего срока третий запрос
	// получил бы свой полный срок, и обмен тянулся бы до 2,4 срока.
	const wait = 2 * time.Second
	keys := testKeys()
	i := newIssuer(t)
	// Токен подписан другим ключом под тем же kid: первая сверка не сходится и ведёт к перечитыванию ключей.
	i.give(mint(map[string]any{"alg": "RS256", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsaOther)))
	var mu sync.Mutex
	asked := map[string]int{}
	i.server.Config.Handler = func(inner http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			asked[r.URL.Path]++
			slow := r.URL.Path == "/token" || asked[r.URL.Path] == 1
			mu.Unlock()
			if slow {
				select {
				case <-time.After(wait * 7 / 10):
				case <-r.Context().Done():
				}
			}
			inner.ServeHTTP(w, r)
		})
	}(i.server.Config.Handler)
	client := i.client()
	client.wait = wait
	if got := client.budget(); got != 2*wait {
		t.Fatalf("срок всего обмена %v, ждали два срока запроса", got)
	}
	var left []time.Duration
	inner := client.http.Transport
	if inner == nil {
		inner = http.DefaultTransport
	}
	client.http.Transport = roundTripper(func(r *http.Request) (*http.Response, error) {
		deadline, ok := r.Context().Deadline()
		if !ok {
			t.Error("запрос к издателю ушёл без срока")
		}
		mu.Lock()
		left = append(left, time.Until(deadline))
		mu.Unlock()
		return inner.RoundTrip(r)
	})
	started := time.Now()
	_, err := client.Exchange(context.Background(), testCode, testAttempt)
	if !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "подпись") {
		t.Fatalf("ошибка = %v, ждали ErrToken о подписи", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(left) != 3 {
		t.Fatalf("запросов к издателю %d, ждали три: обмен, ключи, перечитывание ключей", len(left))
	}
	// Первым двум — целый срок запроса; третьему — остаток срока всего обмена: около 0,6 срока. Порог — 0,8: без
	// общего срока запросу достался бы целый срок, а задержки ответов под нагрузкой остаток только уменьшают.
	for n, got := range left[:2] {
		if got > wait || got < wait*9/10 {
			t.Fatalf("запросу %d отведено %v, ждали срок запроса %v", n+1, got, wait)
		}
	}
	if left[2] > wait*8/10 {
		t.Fatalf("третьему запросу отведено %v — целый срок запроса: общего срока обмена нет (ждали остаток, около %v)",
			left[2], wait*6/10)
	}
	if took := time.Since(started); took > 2*wait+wait/2 {
		t.Fatalf("обмен шёл %v — дольше своего срока %v", took, 2*wait)
	}
}

// roundTripper — http.RoundTripper из функции.
type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestKeysRotateUnderTheSameKid(t *testing.T) {
	// Telegram сменил ключ, а `kid` оставил прежним: подпись знакомым ключом не сходится. Это стоит одного
	// перечитывания ключей — в том же бюджете «раз в минуту», что и незнакомый `kid`, — и вход новым ключом принят.
	keys := testKeys()
	i := newIssuer(t)
	client := i.client()
	if _, err := exchange(t, i, client, i.rs256(nil)); err != nil {
		t.Fatalf("вход до смены ключа: %v", err)
	}
	i.setKeys(rsaJWK("rsa-1", &keys.rsaOther.PublicKey), ecJWK("ec-1", &keys.ec.PublicKey))
	rotated := mint(map[string]any{"alg": "RS256", "kid": "rsa-1"}, i.claims(nil), byRSA(keys.rsaOther))
	if _, err := exchange(t, i, client, rotated); err != nil {
		t.Fatalf("вход ключом, сменённым под прежним kid: %v", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 2 {
		t.Fatalf("ключи спрошены %d раз, ждали 2: первое чтение и одно перечитывание", keyAsks)
	}
	// Прежний ключ снят: его подпись не сходится и с новым набором, а ключей ради неё в ту же минуту не спрашивают.
	_, err := exchange(t, i, client, i.rs256(nil))
	if !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "подпись") {
		t.Fatalf("токен прежним ключом: ошибка = %v, ждали ErrToken о подписи", err)
	}
	// Чужая подпись (ключа нет ни в одном наборе) — тоже без запроса ключей: бюджет минуты потрачен.
	i.clock.advance(30 * time.Second)
	forged := mint(map[string]any{"alg": "ES256", "kid": "ec-1"}, i.claims(nil), byEC(keys.ecOther))
	if _, err := exchange(t, i, client, forged); !errors.Is(err, ErrToken) {
		t.Fatalf("чужая подпись: ошибка = %v, ждали ErrToken", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 2 {
		t.Fatalf("ключи спрошены %d раз, ждали прежние 2: перечитывание — не чаще раза в минуту", keyAsks)
	}
	// Знакомый ключ рядом с отказами работает.
	if _, err := exchange(t, i, client, rotated); err != nil {
		t.Fatalf("знакомый ключ рядом с отказом: %v", err)
	}
	// Минута прошла — несошедшаяся подпись снова стоит одного запроса; набор тот же — отказ тот же.
	i.clock.advance(31 * time.Second)
	if _, err := exchange(t, i, client, forged); !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "подпись") {
		t.Fatalf("чужая подпись через минуту: ошибка = %v, ждали ErrToken о подписи", err)
	}
	if _, keyAsks := i.asks(); keyAsks != 3 {
		t.Fatalf("ключи спрошены %d раз, ждали 3", keyAsks)
	}
	// Перечитать не вышло (Telegram молчит о ключах) — отказ по-прежнему о подписи, прежний набор цел.
	i.clock.advance(2 * time.Minute)
	i.mu.Lock()
	i.keysCode, i.keysRaw = http.StatusBadGateway, "down"
	i.mu.Unlock()
	if _, err := exchange(t, i, client, forged); !errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "подпись") {
		t.Fatalf("чужая подпись, ключи не перечитаны: ошибка = %v, ждали ErrToken о подписи", err)
	}
	if _, err := exchange(t, i, client, rotated); err != nil {
		t.Fatalf("знакомый ключ после сорванного перечитывания: %v", err)
	}
}

func TestTokenNotBefore(t *testing.T) {
	// `nbf` Telegram в примере не шлёт, но если он есть — токен ещё не действует раньше него (запас на часы — 60 с).
	i := newIssuer(t)
	client := i.client()
	now := i.clock.now().Unix()
	for name, c := range map[string]struct {
		nbf any
		ok  bool
	}{
		"nbf сейчас":            {now, true},
		"nbf в прошлом":         {now - 3600, true},
		"nbf 60 с вперёд":       {now + 60, true},
		"nbf 61 с вперёд":       {now + 61, false},
		"nbf через час":         {now + 3600, false},
		"nbf дробью, в пределе": {float64(now) + 59.5, true},
		"nbf строкой":           {"1800000000", false},
		"nbf — не время":        {true, false},
	} {
		_, err := exchange(t, i, client, i.rs256(map[string]any{"nbf": c.nbf}))
		if c.ok && err != nil {
			t.Errorf("%s: %v, ждали вход", name, err)
		}
		if !c.ok && (!errors.Is(err, ErrToken) || !strings.Contains(Reason(err), "nbf")) {
			t.Errorf("%s: ошибка = %v, ждали ErrToken о nbf", name, err)
		}
	}
	// `nbf: null` — как нет поля.
	if _, err := exchange(t, i, client, mint(map[string]any{"alg": "RS256", "kid": "rsa-1"},
		withNull(i.claims(nil), "nbf"), byRSA(testKeys().rsa))); err != nil {
		t.Errorf("nbf null: %v, ждали вход", err)
	}
}

func TestTokenBase64IsStrict(t *testing.T) {
	// Части токена — base64url без `=` и ничего больше. Разбор Go по умолчанию молча пропускает переводы строк и
	// принимает лишние биты в последнем знаке: один и тот же токен имел бы несколько записей.
	keys := testKeys()
	i := newIssuer(t)
	client := i.client()
	good := i.rs256(nil)
	if _, err := exchange(t, i, client, good); err != nil {
		t.Fatalf("годный токен: %v", err)
	}
	parts := strings.Split(good, ".")
	// Последний знак подписи RSA 2048 (256 байт) несёт 2 значащих бита и 4 лишних: знак с теми же значащими битами и
	// ненулевыми лишними даёт те же байты подписи.
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	last := strings.IndexByte(alphabet, parts[2][len(parts[2])-1])
	if last < 0 || last%16 != 0 {
		t.Fatalf("последний знак подписи %q — ждали знак без лишних битов", parts[2][len(parts[2])-1])
	}
	loose := parts[2][:len(parts[2])-1] + string(alphabet[last+1])
	sign := func(header, body string) string {
		input := header + "." + body
		return input + "." + b64(byRSA(keys.rsa)(input))
	}
	for name, token := range map[string]string{
		"лишние биты в последнем знаке подписи": parts[0] + "." + parts[1] + "." + loose,
		"перевод строки в подписи":              parts[0] + "." + parts[1] + "." + parts[2][:40] + "\n" + parts[2][40:],
		"возврат каретки в подписи":             parts[0] + "." + parts[1] + "." + parts[2][:40] + "\r\n" + parts[2][40:],
		"перевод строки в конце подписи":        good + "\n",
		// Заголовок и тело с переводом строки подписаны как есть: подпись сходится, а запись — не base64url.
		"перевод строки в заголовке": sign(parts[0][:10]+"\n"+parts[0][10:], parts[1]),
		"перевод строки в теле":      sign(parts[0], parts[1][:10]+"\r\n"+parts[1][10:]),
	} {
		_, err := exchange(t, i, client, token)
		if !errors.Is(err, ErrToken) {
			t.Errorf("%s: ошибка = %v, ждали ErrToken", name, err)
		}
		// Часы вперёд: несошедшаяся подпись тратит бюджет перечитывания ключей.
		i.clock.advance(2 * time.Minute)
	}
	// И у ключей набора: модуль с переводом строки — не ключ.
	broken := rsaJWK("rsa-1", &keys.rsa.PublicKey)
	n := broken["n"].(string)
	broken["n"] = n[:20] + "\n" + n[20:]
	if _, ok := parseKey(mustJSON(broken)); ok {
		t.Error("ключ с переводом строки в модуле принят")
	}
	if _, ok := parseKey(mustJSON(rsaJWK("rsa-1", &keys.rsa.PublicKey))); !ok {
		t.Error("годный ключ не принят")
	}
}

func TestReadyNeedsASecureIssuer(t *testing.T) {
	// Издателю уходят секрет клиента и код входа: правило «только https, http — лишь у петли» держит не только разбор
	// настроек (config), но и сам клиент — собранный мимо config.Load, он к такому издателю не готов и в сеть не идёт.
	full := Config{ClientID: "a", ClientSecret: "s", RedirectURI: testRedirect}
	for issuer, want := range map[string]bool{
		"https://oauth.telegram.org":     true,
		"https://oauth.telegram.org/":    true,
		"http://127.0.0.1:9000":          true,
		"http://localhost:9000":          true,
		"http://[::1]:9000":              true,
		"http://oauth.telegram.org":      false,
		"http://10.0.0.5:9000":           false,
		"ftp://oauth.telegram.org":       false,
		"oauth.telegram.org":             false,
		"https://":                       false,
		"https://u:p@oauth.telegram.org": false,
		"https://oauth.telegram.org?a=1": false,
		"https://oauth.telegram.org#x":   false,
		"":                               false,
	} {
		cfg := full
		cfg.Issuer = issuer
		if got := New(cfg).Ready(); got != want {
			t.Errorf("издатель %q: Ready = %v, ждали %v", issuer, got, want)
		}
	}
	// Небезопасный издатель: обмен не идёт в сеть.
	i := newIssuer(t)
	i.give(i.rs256(nil))
	insecure := strings.Replace(i.server.URL, "127.0.0.1", "127.0.0.1.nip.invalid", 1)
	client := i.client(func(c *Config) { c.Issuer = insecure })
	if _, err := client.Exchange(context.Background(), testCode, testAttempt); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("издатель по http не на петле: ошибка = %v, ждали ErrUnavailable", err)
	}
	if token, keys := i.asks(); token != 0 || keys != 0 {
		t.Fatalf("запросов обмена %d, ключей %d; ждали ни одного", token, keys)
	}
}

func TestExchangeNeedsTheWholeAttempt(t *testing.T) {
	// Обмен без проверочной строки шёл бы без PKCE, без одноразового слова — без сверки `nonce`: попытка, потерявшая
	// их, — отказ без запроса.
	i := newIssuer(t)
	i.give(i.rs256(nil))
	for name, attempt := range map[string]Attempt{
		"нет проверочной строки": {State: testAttempt.State, Nonce: testAttempt.Nonce},
		"нет одноразового слова": {State: testAttempt.State, Verifier: testAttempt.Verifier},
		"пустая попытка":         {},
	} {
		_, err := i.client().Exchange(context.Background(), testCode, attempt)
		if !errors.Is(err, ErrRefused) || Reason(err) == "" {
			t.Errorf("%s: ошибка = %v, ждали ErrRefused с причиной", name, err)
		}
		clean(t, name, err, secrets()...)
	}
	if token, keys := i.asks(); token != 0 || keys != 0 {
		t.Fatalf("запросов обмена %d, ключей %d; ждали ни одного", token, keys)
	}
}

func TestExchangeTooManyRequestsIsRefused(t *testing.T) {
	// 429 от обмена — отказ (4xx), а не «Telegram не ответил»: в причине виден статус, присланного текста нет.
	i := newIssuer(t)
	i.answerWith(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "30")
		http.Error(w, "slow down "+testCode, http.StatusTooManyRequests)
	})
	_, err := i.client().Exchange(context.Background(), testCode, testAttempt)
	if !errors.Is(err, ErrRefused) || errors.Is(err, ErrUnavailable) || errors.Is(err, ErrToken) {
		t.Fatalf("429: ошибка = %v, ждали только ErrRefused", err)
	}
	if !strings.Contains(Reason(err), "429") {
		t.Fatalf("429: в причине %q нет статуса", Reason(err))
	}
	clean(t, "429", err, secrets()...)
	if _, keys := i.asks(); keys != 0 {
		t.Fatalf("ключи спрошены %d раз, хотя токена не было", keys)
	}
}

func TestClientIDStaysOutOfPrintAndErrors(t *testing.T) {
	// Client ID — не секрет в строгом смысле (он есть в адресе входа), но в журнал он не идёт: ни печатью клиента, ни
	// текстом и причиной отказа — даже когда Telegram повторяет его в ответе.
	i := newIssuer(t)
	i.answerWith(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"invalid_client","error_description":"client ` + testClientID + ` unknown"}`))
	})
	client := i.client()
	_, err := client.Exchange(context.Background(), testCode, testAttempt)
	if !errors.Is(err, ErrRefused) {
		t.Fatalf("ошибка = %v, ждали ErrRefused", err)
	}
	clean(t, "invalid_client", err, testClientID, testClientSecret)
	other := New(Config{Issuer: "https://oauth.telegram.org", ClientID: testClientID,
		ClientSecret: config.Secret(testClientSecret), BotID: testBotID, RedirectURI: testRedirect})
	for _, c := range []*Client{client, other} {
		for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%d", "%x", "%q"} {
			text := fmt.Sprintf(verb, c)
			for _, hidden := range []string{testClientID, testClientSecret, testBotID} {
				if strings.Contains(text, hidden) {
					t.Fatalf("печать клиента %s выдаёт пару клиента или номер бота: %s", verb, text)
				}
			}
		}
	}
}
