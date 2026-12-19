package api

import (
	"context"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

func TestLimiterBurstThenRate(t *testing.T) {
	// «30 за 10 минут»: 30 подряд, тридцать первый — отказ с ожиданием 20 с; через 20 с — ещё один; отказ в журнал —
	// только первый подряд.
	l := newLimiter(30, 10*time.Minute)
	at := now
	for i := range 30 {
		if ok, _, _ := l.take("u:1", at); !ok {
			t.Fatalf("запрос %d отвергнут", i+1)
		}
	}
	ok, wait, first := l.take("u:1", at)
	if ok || wait != 20*time.Second || !first {
		t.Fatalf("31-й: ok %v, ждать %s, первый %v; ждали отказ, 20 с, первый", ok, wait, first)
	}
	if ok, _, first := l.take("u:1", at.Add(time.Second)); ok || first {
		t.Fatalf("32-й: ok %v, первый %v; ждали отказ не первый", ok, first)
	}
	if ok, _, _ := l.take("u:2", at); !ok {
		t.Fatal("другой ключ — свой предел")
	}
	if ok, _, _ := l.take("u:1", at.Add(20*time.Second)); !ok {
		t.Fatal("через 20 с — можно")
	}
	if ok, _, first := l.take("u:1", at.Add(20*time.Second)); ok || !first {
		t.Fatalf("после разрешения отказ снова первый: ok %v, первый %v", ok, first)
	}
	// Через 10 минут тишины — снова 30 подряд.
	later := at.Add(31 * time.Minute)
	for i := range 30 {
		if ok, _, _ := l.take("u:1", later); !ok {
			t.Fatalf("после тишины запрос %d отвергнут", i+1)
		}
	}
}

func TestLimiterIsBounded(t *testing.T) {
	l := newLimiter(5, time.Hour)
	l.max = 16
	for i := range 100 {
		l.take("k"+strconv.Itoa(i), now.Add(time.Duration(i)*time.Second))
		if l.size() > 16 {
			t.Fatalf("ключей %d, предел 16", l.size())
		}
	}
	// Последний ключ помнится: его пятый запрос — ещё можно, шестой — нет.
	key := "k99"
	at := now.Add(99 * time.Second)
	for range 4 {
		l.take(key, at)
	}
	if ok, _, _ := l.take(key, at); ok {
		t.Fatal("последний ключ забыт")
	}
}

func TestLimiterEvictionIsBounded(t *testing.T) {
	// Аудит SEC-006: у предела ключей новый ключ не проходит всю карту под замком (8192 ключа на каждый новый адрес —
	// заливка превращала бы каждый отказ в полный проход): смотрится не больше evictProbe ключей.
	l := newLimiter(30, 10*time.Minute)
	for i := range limitKeys {
		l.take("ip:"+strconv.Itoa(i), now)
	}
	if l.size() != limitKeys {
		t.Fatalf("ключей %d, ждали %d", l.size(), limitKeys)
	}
	// Все живы (их окно не прошло): уходит ближайший к сбросу из просмотренных.
	if ok, _, _ := l.take("ip:new", now.Add(time.Second)); !ok {
		t.Fatal("новый ключ отвергнут")
	}
	if l.probed > evictProbe || l.probed == 0 {
		t.Fatalf("вытеснение просмотрело %d ключей, ждали от 1 до %d", l.probed, evictProbe)
	}
	if l.size() > limitKeys {
		t.Fatalf("ключей %d, предел %d", l.size(), limitKeys)
	}
	// Новый ключ помнится: его запросы считаются.
	for range 29 {
		l.take("ip:new", now.Add(time.Second))
	}
	if ok, _, _ := l.take("ip:new", now.Add(time.Second)); ok {
		t.Fatal("новый ключ забыт")
	}
	// Все сброшены (окно прошло): уходят сброшенные из просмотренных, и тоже не больше evictProbe.
	later := now.Add(time.Hour)
	if ok, _, _ := l.take("ip:later", later); !ok {
		t.Fatal("ключ после тишины отвергнут")
	}
	if l.probed > evictProbe || l.size() > limitKeys || l.size() < limitKeys-evictProbe {
		t.Fatalf("просмотрено %d, ключей %d", l.probed, l.size())
	}
}

func TestLimiterPeekDoesNotSpend(t *testing.T) {
	// peek — «можно ли», не засчитывая: создание встречи спрашивает предел до ядра, а тратит его только успех (L9).
	l := newLimiter(3, time.Hour)
	for range 10 {
		if ok, _, _ := l.peek("u:1", now); !ok {
			t.Fatal("peek без запросов — отказ")
		}
	}
	if l.size() != 0 {
		t.Fatalf("peek завёл ключ: ключей %d", l.size())
	}
	for i := range 3 {
		if ok, _, _ := l.take("u:1", now); !ok {
			t.Fatalf("запрос %d после peek отвергнут", i+1)
		}
		if ok, _, _ := l.peek("u:1", now); ok != (i < 2) {
			t.Fatalf("peek после %d запросов: %v", i+1, ok)
		}
	}
	ok, wait, first := l.peek("u:1", now)
	if ok || wait != 20*time.Minute || first {
		t.Fatalf("peek за пределом: ok %v, ждать %s, первый %v; ждали отказ, 20 мин, не первый", ok, wait, first)
	}
	if ok, wait, _ := l.take("u:1", now); ok || wait != 20*time.Minute {
		t.Fatalf("take за пределом: ok %v, ждать %s", ok, wait)
	}
	if ok, _, _ := l.peek("u:1", now.Add(20*time.Minute)); !ok {
		t.Fatal("через 20 минут peek — отказ")
	}
}

func TestNetworkKeysIPv6By64(t *testing.T) {
	for address, want := range map[string]string{
		"203.0.113.7":          "203.0.113.7",
		"2001:db8:1:2::1":      "2001:db8:1:2::/64",
		"2001:db8:1:2:ffff::9": "2001:db8:1:2::/64",
		"2001:db8:1:3::1":      "2001:db8:1:3::/64",
		"::ffff:203.0.113.7":   "203.0.113.7",
		"":                     "",
	} {
		if got := network(address); got != want {
			t.Errorf("network(%q) = %q, ждали %q", address, got, want)
		}
	}
}

func TestAskBudgetValues(t *testing.T) {
	// SEC-007: 60 спросов getChatMember на беседу за 30 с (затем 2 в секунду) и 100 на службу за 5 с (затем 20 в
	// секунду).
	b := AskBudget()
	for i := range 60 {
		if ok, _ := b.Take(-100, now); !ok {
			t.Fatalf("спрос %d беседы отвергнут", i+1)
		}
	}
	ok, wait := b.Take(-100, now)
	if ok || wait <= 0 || wait > time.Second {
		t.Fatalf("61-й спрос беседы: ok %v, ждать %s; ждали отказ меньше секунды", ok, wait)
	}
	if ok, _ := b.Take(-200, now); !ok {
		t.Fatal("другая беседа отвергнута")
	}
	// Отказ беседе бюджета службы не тратит: спросов службы 61, ещё 39 — из других бесед.
	for i := range 39 {
		if ok, _ := b.Take(int64(-300-i), now); !ok {
			t.Fatalf("спрос %d службы отвергнут", 62+i)
		}
	}
	ok, wait = b.Take(-999, now)
	if ok || wait <= 0 || wait > time.Second {
		t.Fatalf("101-й спрос службы: ok %v, ждать %s; ждали отказ меньше секунды", ok, wait)
	}
	// Затем 20 в секунду: через 50 мс у службы снова есть место.
	if ok, _ := b.Take(-999, now.Add(50*time.Millisecond)); !ok {
		t.Fatal("через 50 мс спрос службы отвергнут")
	}
	if ok, _ := b.Take(-998, now.Add(50*time.Millisecond)); ok {
		t.Fatal("через 50 мс прошли два спроса, ждали один")
	}
}

func TestHubAndMediaLimitValues(t *testing.T) {
	// Пределы шага 5: опрос хаба и спрос профиля — 240 за 10 минут на человека (три устройства с опросом раз в 15 с
	// — это 120, и ровно столько давало бы им редкие 429: Ruling 36); спросы членства хабом — 20 на беседу в минуту
	// (сверх общего бюджета getChatMember); спрос, на который Telegram не ответил о человеке, хаб повторяет раз в 5
	// минут; промахи картинок — 120 на адрес за 10 минут, своя корзина (Ruling 7); правки профиля — 20 за 10 минут,
	// смены аватара — 10 в час, попытки «Удалить мои данные» — 3 в час.
	a := newAPI(t, webapptest.Token, false)
	if a.mediaMisses == a.strangers {
		t.Fatal("промахи картинок делят корзину с отказами без опознания")
	}
	for _, c := range []struct {
		name   string
		l      *limiter
		count  int
		window time.Duration
	}{
		{"опросы хаба и спросы профиля", a.hubs, 240, 10 * time.Minute},
		{"спросы членства хабом", a.hubAsks, 20, time.Minute},
		{"повтор спроса хабом", a.hubRetries, 1, 5 * time.Minute},
		{"промахи картинок", a.mediaMisses, 120, 10 * time.Minute},
		{"правки профиля", a.meEdits, 20, 10 * time.Minute},
		{"смены аватара", a.meAvatars, 10, time.Hour},
		{"попытки удалить данные", a.meErases, 3, time.Hour},
	} {
		for i := range c.count {
			if ok, _, _ := c.l.take("k", now); !ok {
				t.Fatalf("%s: запрос %d отвергнут", c.name, i+1)
			}
		}
		every := c.window / time.Duration(c.count)
		if ok, wait, _ := c.l.take("k", now); ok || wait != every {
			t.Fatalf("%s: запрос %d: ok %v, ждать %s; ждали отказ и %s", c.name, c.count+1, ok, wait, every)
		}
		if ok, _, _ := c.l.take("k", now.Add(every)); !ok {
			t.Fatalf("%s: через %s — отказ", c.name, every)
		}
		if ok, _, _ := c.l.take("other", now); !ok {
			t.Fatalf("%s: другой ключ отвергнут", c.name)
		}
	}
	if hubsPerPerson != 240 || hubAsksPerChat != 20 || hubAsksPerRequest != 4 || hubTrust != 6*time.Hour ||
		mediaMissesPerIP != 120 || meEditsPerPerson != 20 || meAvatarsPerPerson != 10 || meErasesPerPerson != 3 {
		t.Fatal("пределы хаба, профиля и картинок разошлись с планом шага 5")
	}
	// Корзины профиля — свои: правка не тратит опросы хаба, а смена аватара — попытки удаления.
	for name, l := range map[string]*limiter{"правки": a.meEdits, "аватары": a.meAvatars, "удаления": a.meErases} {
		if l == a.hubs || l == a.sessions || l == a.strangers {
			t.Fatalf("предел профиля (%s) делит корзину с чужим", name)
		}
	}
	if a.meEdits == a.meAvatars || a.meAvatars == a.meErases || a.meEdits == a.meErases {
		t.Fatal("пределы профиля делят одну корзину")
	}
}

func TestKeyLocksOneAtATime(t *testing.T) {
	var locks keyLocks
	unlock, err := locks.lock(t.Context(), "p1")
	if err != nil {
		t.Fatal(err)
	}
	// Другой ключ — свой замок.
	other, err := locks.lock(t.Context(), "p2")
	if err != nil {
		t.Fatal(err)
	}
	other()
	var got atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		second, err := locks.lock(t.Context(), "p1")
		if err == nil {
			got.Store(true)
			second()
		}
	}()
	time.Sleep(20 * time.Millisecond)
	if got.Load() {
		t.Fatal("второй взял занятый замок")
	}
	unlock()
	<-done
	if !got.Load() {
		t.Fatal("второй не дождался замка")
	}
	// Ожидание кончается вместе с запросом.
	unlock, _ = locks.lock(t.Context(), "p1")
	defer unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	if _, err := locks.lock(ctx, "p1"); err == nil {
		t.Fatal("замок взят, хотя занят")
	}
}

func TestWebLimitValues(t *testing.T) {
	// Пределы входа на сайте (шаг 6): начала входа — 20 с адреса за 10 минут (план называл 10; раздел 5 сверки: за
	// NAT оператора это на грани, прецедент 4б — 20 у дверей гостя); возвраты от Telegram — 20 с адреса за 10 минут;
	// выходы с cookie по образцу — 30 с адреса за 10 минут; обмены кода — 60 в минуту на всю службу (Ruling 15
	// сверки: с нашей парой клиента Telegram засыпать нельзя). Корзины — свои.
	a := newAPI(t, webapptest.Token, false)
	for _, c := range []struct {
		name   string
		l      *limiter
		count  int
		window time.Duration
	}{
		{"начала входа", a.webLogins, 20, 10 * time.Minute},
		{"возвраты от Telegram", a.webCallbacks, 20, 10 * time.Minute},
		{"выходы", a.webLogouts, 30, 10 * time.Minute},
		{"строки журнала о возвратах без попытки", a.webNotes, 5, 10 * time.Minute},
		{"обмены кода", a.webExchanges, 60, time.Minute},
	} {
		for i := range c.count {
			if ok, _, _ := c.l.take("k", now); !ok {
				t.Fatalf("%s: запрос %d отвергнут", c.name, i+1)
			}
		}
		every := c.window / time.Duration(c.count)
		if ok, wait, _ := c.l.take("k", now); ok || wait != every {
			t.Fatalf("%s: запрос %d: ok %v, ждать %s; ждали отказ и %s", c.name, c.count+1, ok, wait, every)
		}
		if ok, _, _ := c.l.take("other", now); !ok {
			t.Fatalf("%s: другой ключ отвергнут", c.name)
		}
	}
	if webLoginsPerIP != 20 || webCallbacksPerIP != 20 || webLogoutsPerIP != 30 || webExchangesPerMinute != 60 ||
		webCallbackNotesPerIP != 5 {
		t.Fatal("пределы входа на сайте разошлись с планом шага 6 и его сверкой")
	}
	seen := map[*limiter]string{}
	for name, l := range map[string]*limiter{"начала входа": a.webLogins, "возвраты": a.webCallbacks,
		"выходы": a.webLogouts, "обмены": a.webExchanges, "строки журнала": a.webNotes,
		"отказы без опознания": a.strangers,
		"опросы хаба":          a.hubs, "запросы гостя": a.guestAsks} {
		if other, taken := seen[l]; taken {
			t.Fatalf("пределы «%s» и «%s» делят одну корзину", name, other)
		}
		seen[l] = name
	}
}
