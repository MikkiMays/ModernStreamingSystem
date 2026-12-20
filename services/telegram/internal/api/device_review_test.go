package api

// Правки ревью безопасности шага 6.1: своя ступень входа по коду, выбор кода со своего экрана при подтверждении по
// ссылке (удалённый фишинг, RFC 8628 §3.3.1), сообщение ботом о новом входе, потолок сессии приложения — потолок
// одобрившей, привязка Mini App к коду из ссылки запуска и свежесть initData, «Выйти везде», общий потолок выдач,
// одновременное одобрение двумя дверями.

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/devicecode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp/webapptest"
)

// deviceSite — мир со ступенью входа на сайте web и своей ступенью входа по коду device.
func deviceSite(t *testing.T, web, device string) *site {
	t.Helper()
	return newSite(t, web, func(o *Options) { o.DeviceLogin = device })
}

func TestDeviceStageIsItsOwn(t *testing.T) {
	// Выключено по умолчанию: вход на сайте открыт, а в приложениях — нет.
	s := deviceSite(t, config.WebLoginOn, config.WebLoginOff)
	if r := s.app(store.DeviceDesktop, windowsAgent).call("web/device", "{}"); r.status != http.StatusServiceUnavailable ||
		r.code() != refuseOff.Code {
		t.Fatalf("ступень off: %d %s", r.status, r.raw)
	}
	if s.catalogDevice() || !s.catalogLogin() {
		t.Fatal("каталог при входе по коду off: device должен быть false, login — true")
	}
	// testers: выдать может любой (кто войдёт — неизвестно), подтвердить — только проверяющий, каталог — false.
	s = deviceSite(t, config.WebLoginOn, config.WebLoginTesters)
	if s.catalogDevice() {
		t.Fatal("каталог на ступени testers: device true")
	}
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	site := s.browser()
	site.enter(nina)
	if r := site.ask("confirm", pickBody(code.code, code.code)); r.status != http.StatusServiceUnavailable ||
		r.code() != refuseOff.Code {
		t.Fatalf("непроверяющий подтверждает на ступени testers: %d %s", r.status, r.raw)
	}
	s.tester(ninaID)
	if r := site.ask("confirm", pickBody(code.code, code.code)); r.status != http.StatusNoContent {
		t.Fatalf("проверяющий на ступени testers: %d %s", r.status, r.raw)
	}
	// Вход на сайте выключен — вход по коду тоже: сессия приложения — сессия сайта.
	s = deviceSite(t, config.WebLoginOff, config.WebLoginOn)
	if r := s.app(store.DeviceDesktop, windowsAgent).call("web/device", "{}"); r.status != http.StatusServiceUnavailable {
		t.Fatalf("вход на сайте off: %d %s", r.status, r.raw)
	}
	if s.catalogDevice() {
		t.Fatal("каталог при входе на сайте off: device true")
	}
}

func TestDeviceLinkLookOffersChoices(t *testing.T) {
	// Пришедшему по ссылке (QR, «Войти через браузер») служба показывает три кода: настоящий (выведен из ссылочного) и
	// два ложных.
	s := newSite(t, config.WebLoginOn)
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	if want := devicecode.Short(s.api.deviceShortKey, code.linkCode); code.code != want {
		t.Fatalf("короткий код %s не выведен из ссылочного (%s)", code.code, want)
	}
	site := s.browser()
	site.enter(nina)
	r := site.ask("look", codeBody(code.linkCode))
	choices, _ := r.body["choices"].([]any)
	if r.status != http.StatusOK || len(choices) != 3 {
		t.Fatalf("спрос по ссылке: %d %s", r.status, r.raw)
	}
	seen := map[string]bool{}
	for _, c := range choices {
		text, _ := c.(string)
		if !deviceShortShape.MatchString(text) || seen[text] {
			t.Fatalf("выбор %v", choices)
		}
		seen[text] = true
	}
	if !seen[code.code] {
		t.Fatalf("настоящего кода %s нет среди %v", code.code, choices)
	}
	// С повторного ревью (H1) выбор — и набравшему код руками: тот же набор (TestDeviceChoicesAreStable).
	if r := site.ask("look", codeBody(code.code)); r.body["choices"] == nil {
		t.Fatalf("набравшему код руками — без выбора: %s", r.raw)
	}
}

func TestDeviceLinkConfirmNeedsTheRightPick(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	site := s.browser()
	site.enter(nina)
	// «Подтвердить» по ссылке без выбора — 400; выбор не по образцу — тоже.
	for _, body := range []string{codeBody(code.linkCode, true), pickBody(code.linkCode, "не код")} {
		if r := site.ask("confirm", body); r.status != http.StatusBadRequest {
			t.Fatalf("подтверждение по ссылке %s: %d %s", body, r.status, r.raw)
		}
	}
	// Чужой код со «своего экрана» — вход отклонён (опрос — denied) и промах в пределе.
	wrong := devicecode.Decoys(s.api.deviceShortKey, code.code, 1)[0]
	if r := site.ask("confirm", pickBody(code.linkCode, wrong)); r.status != http.StatusConflict ||
		r.code() != refuseCodeMismatch.Code {
		t.Fatalf("неверный выбор: %d %s", r.status, r.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "denied" {
		t.Fatalf("после неверного выбора опрос: %q", status)
	}
	// Верный выбор (без учёта регистра и дефиса) — вход.
	second := desktop.start()
	if r := site.ask("confirm", pickBody(second.linkCode, strings.ToLower(strings.ReplaceAll(second.code, "-",
		"")))); r.status != http.StatusNoContent {
		t.Fatalf("верный выбор: %d %s", r.status, r.raw)
	}
	if status, _, _ := desktop.poll(second.device); status != "ok" {
		t.Fatalf("после верного выбора опрос: %q", status)
	}
	// «Отклонить» по ссылке выбора не требует: отказ безопасен.
	third := desktop.start()
	if r := site.ask("confirm", codeBody(third.linkCode, false)); r.status != http.StatusNoContent {
		t.Fatalf("отказ по ссылке: %d %s", r.status, r.raw)
	}
}

func TestDeviceMismatchCountsAsMiss(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	site := s.browser()
	site.enter(nina)
	for i := range deviceMissesPerPerson {
		code := desktop.start()
		wrong := devicecode.Decoys(s.api.deviceShortKey, code.code, 1)[0]
		if r := site.ask("confirm", pickBody(code.linkCode, wrong)); r.status !=
			http.StatusConflict {
			t.Fatalf("неверный выбор %d: %d %s", i+1, r.status, r.raw)
		}
		desktop.poll(code.device)
		s.later(5 * time.Second)
	}
	code := desktop.start()
	if r := site.ask("look", codeBody(code.linkCode)); r.status != http.StatusTooManyRequests {
		t.Fatalf("после %d неверных выборов: %d %s", deviceMissesPerPerson, r.status, r.raw)
	}
}

func TestDeviceLoginNoticeByBot(t *testing.T) {
	// После каждого входа по коду бот пишет человеку: какое приложение и система. Отказ Telegram вход не срывает.
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	s.approveInLedger(code.code, ninaID)
	s.world.tg.take()
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос: %q", status)
	}
	notice := waitSend(t, s)
	if !strings.Contains(notice, `"chat_id":8000000077`) || !strings.Contains(notice, "Cord для Windows") ||
		!strings.Contains(notice, "Выйти везде") {
		t.Fatalf("сообщение о входе: %s", notice)
	}
	if strings.Contains(notice, code.code) || strings.Contains(notice, code.device) {
		t.Fatalf("в сообщении код: %s", notice)
	}
	// Telegram отказал (человек не писал боту) — вход всё равно состоялся.
	s.world.tg.mu.Lock()
	s.world.tg.refuse["sendMessage"] = `{"ok":false,"error_code":403,"description":"Forbidden: bot can't initiate conversation"}`
	s.world.tg.mu.Unlock()
	second := desktop.start()
	s.approveInLedger(second.code, ninaID)
	if status, _, _ := desktop.poll(second.device); status != "ok" {
		t.Fatalf("опрос при отказе Telegram: %q", status)
	}
	waitSend(t, s)
}

// waitSend — первое sendMessage к Telegram за 3 с (сообщение о входе уходит в фоне).
func waitSend(t *testing.T, s *site) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if calls := s.world.tg.take("sendMessage"); len(calls) > 0 {
			return calls[0]
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("сообщения о входе нет")
	return ""
}

func TestDeviceSessionCeilingIsTheApprovers(t *testing.T) {
	// Сессия приложения, одобренная сессией сайта, кончается не позже одобрившей: вход по коду не продлевает вход
	// без Telegram сверх 180 суток. Заходы её не двигают.
	s := newSite(t, config.WebLoginOn)
	site := s.browser()
	site.enter(nina)
	opened := s.clock()
	for range 8 {
		s.later(21 * 24 * time.Hour)
		if me := site.me(); me.status != http.StatusOK {
			t.Fatalf("сессия сайта погасла раньше времени: %d", me.status)
		}
	}
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	if r := site.ask("confirm", pickBody(code.code, code.code)); r.status != http.StatusNoContent {
		t.Fatalf("подтверждение: %d %s", r.status, r.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос: %q", status)
	}
	ceiling := sessionCeiling(t, s, desktop.sessionValue())
	if want := opened.Add(store.WebSessionMax); !ceiling.Equal(want.Truncate(time.Microsecond)) {
		t.Fatalf("потолок сессии приложения %s, ждали потолок одобрившей %s", ceiling, want)
	}
	for range 3 {
		s.later(5 * 24 * time.Hour)
		desktop.me()
	}
	if me := desktop.me(); me.status != http.StatusUnauthorized {
		t.Fatalf("сессия приложения пережила потолок одобрившей: %d", me.status)
	}
}

func TestDeviceMiniAppApprovalGetsFullTerm(t *testing.T) {
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	if a := s.miniApp("confirm", borisUser, code.linkCode, pickBody(code.linkCode, code.code)); a.status !=
		http.StatusNoContent {
		t.Fatalf("подтверждение в Mini App: %d %s", a.status, a.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос: %q", status)
	}
	ceiling := sessionCeiling(t, s, desktop.sessionValue())
	if want := s.clock().Add(store.WebSessionMax); ceiling.Sub(want).Abs() > time.Second {
		t.Fatalf("потолок после Mini App %s, ждали %s", ceiling, want)
	}
}

func TestDeviceMiniAppIsBoundToItsLink(t *testing.T) {
	// Mini App принимает только код из ссылки своего запуска: initData другого запуска (без кода, с другим кодом)
	// чужой код не подтвердит. Подтверждение — только свежим initData (10 минут).
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code, other := desktop.start(), desktop.start()
	for name, start := range map[string]string{"без кода": "", "другой код": other.linkCode, "место": "pAAAA"} {
		if a := s.miniApp("confirm", borisUser, start, pickBody(code.linkCode, code.code)); a.status !=
			http.StatusNotFound || a.code() != refuseCodeInvalid.Code {
			t.Fatalf("%s: %d %s", name, a.status, a.raw)
		}
	}
	// Короткий код руками Mini App не принимает: у него нет экрана ввода, только ссылка.
	if a := s.miniApp("look", borisUser, code.linkCode, codeBody(code.code)); a.status != http.StatusNotFound {
		t.Fatalf("короткий код в Mini App: %d %s", a.status, a.raw)
	}
	stale := "tma " + webapptest.Door(webapptest.Token, s.clock().Add(-11*time.Minute), borisUser, code.linkCode)
	if a := s.request("app/device/look", stale, codeBody(code.linkCode), true); a.status != http.StatusOK {
		t.Fatalf("спрос с initData 11 минут: %d %s", a.status, a.raw)
	}
	if a := s.request("app/device/confirm", stale, pickBody(code.linkCode, code.code), true); a.status !=
		http.StatusGone || a.code() != refuseCodeExpired.Code {
		t.Fatalf("подтверждение с initData 11 минут: %d %s", a.status, a.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "pending" {
		t.Fatalf("после отказов код не ждёт: %q", status)
	}
}

func TestDeviceConcurrentApprovals(t *testing.T) {
	// Одновременно подтверждают сайт и Mini App: решение одно, второй — 410; приложение входит одним из двух.
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	site := s.browser()
	site.enter(nina)
	var wg sync.WaitGroup
	statuses := make([]int, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		statuses[0] = site.ask("confirm", pickBody(code.linkCode, code.code)).status
	}()
	go func() {
		defer wg.Done()
		statuses[1] = s.miniApp("confirm", borisUser, code.linkCode, pickBody(code.linkCode, code.code)).status
	}()
	wg.Wait()
	ok, gone := 0, 0
	for _, status := range statuses {
		switch status {
		case http.StatusNoContent:
			ok++
		case http.StatusGone:
			gone++
		}
	}
	if ok != 1 || gone != 1 {
		t.Fatalf("одновременные одобрения: %v; ждали одно 204 и одно 410", statuses)
	}
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос: %q", status)
	}
}

func TestSignOutEverywhere(t *testing.T) {
	// «Выйти везде»: закрыты все сессии человека — этот браузер, другой браузер, приложение; одобренный, но не
	// забранный код тоже не войдёт. Чужие сессии целы.
	s := newSite(t, config.WebLoginOn)
	here, there := s.browser(), s.browser()
	here.enter(nina)
	there.enter(nina)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	first := desktop.start()
	if r := here.ask("confirm", pickBody(first.code, first.code)); r.status != http.StatusNoContent {
		t.Fatal(r.raw)
	}
	desktop.poll(first.device)
	pending := s.app(store.DeviceAndroid, androidAgent)
	waiting := pending.start()
	if r := here.ask("confirm", pickBody(waiting.code, waiting.code)); r.status != http.StatusNoContent {
		t.Fatal(r.raw)
	}
	boris := s.browser()
	boris.ip = "198.51.100.9"
	boris.enter(map[string]any{"id": memberID, "given_name": "Борис"})
	s.later(time.Second)
	r := here.own(http.MethodPost, "web/logout-all", "")
	if r.status != http.StatusNoContent {
		t.Fatalf("выйти везде: %d %s", r.status, r.raw)
	}
	wantDropped(t, "выйти везде", r)
	for name, b := range map[string]*browser{"этот": here, "другой": there, "приложение": desktop.browser} {
		if me := b.me(); me.status != http.StatusUnauthorized {
			t.Fatalf("%s браузер после «Выйти везде»: %d", name, me.status)
		}
	}
	if status, _, _ := pending.poll(waiting.device); status != "expired" {
		t.Fatalf("одобренный код после «Выйти везде»: %q", status)
	}
	if me := boris.me(); me.status != http.StatusOK {
		t.Fatalf("Борис после «Выйти везде» Нины: %d", me.status)
	}
	// Без сессии — отказ сайта; не со страницы Cord — 403.
	if r := here.own(http.MethodPost, "web/logout-all", ""); r.status != http.StatusUnauthorized {
		t.Fatalf("повтор без сессии: %d", r.status)
	}
	if r := boris.send(http.MethodPost, Prefix+"web/logout-all", ""); r.status != http.StatusForbidden {
		t.Fatalf("не со страницы Cord: %d", r.status)
	}
}

func TestDeviceStartsServiceCap(t *testing.T) {
	// Общий потолок выдач на службу: поток с многих адресов не раздувает учёт.
	s := newSite(t, config.WebLoginOn)
	s.api.deviceStartsAll = newLimiter(2, 10*time.Minute)
	for i, ip := range []string{"198.51.100.1", "198.51.100.2", "198.51.100.3"} {
		a := s.app(store.DeviceDesktop, windowsAgent)
		a.ip = ip
		r := a.call("web/device", "{}")
		if want := http.StatusOK; i == 2 {
			if r.status != http.StatusTooManyRequests {
				t.Fatalf("сверх потолка службы: %d %s", r.status, r.raw)
			}
		} else if r.status != want {
			t.Fatalf("выдача %d: %d %s", i+1, r.status, r.raw)
		}
	}
}

func TestDeviceShortMissesServiceCap(t *testing.T) {
	// Промахи коротких кодов всей службой: за пределом короткие — 429, ссылочные (128 бит) идут.
	s := newSite(t, config.WebLoginOn)
	s.api.deviceShortMisses = newLimiter(2, 10*time.Minute)
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	for i, who := range []map[string]any{nina, {"id": memberID, "given_name": "Борис"}} {
		b := s.browser()
		b.ip = "198.51.100.1" + string(rune('0'+i))
		b.enter(who)
		wrong := devicecode.Decoys(s.api.deviceShortKey, code.code, 1)[0]
		if r := b.ask("look", codeBody(wrong)); r.status != http.StatusNotFound {
			t.Fatalf("промах %d: %d %s", i+1, r.status, r.raw)
		}
	}
	third := s.browser()
	third.ip = "198.51.100.30"
	third.enter(map[string]any{"id": adminID, "given_name": "Анна"})
	if r := third.ask("look", codeBody(code.code)); r.status != http.StatusTooManyRequests {
		t.Fatalf("короткий код за пределом службы: %d %s", r.status, r.raw)
	}
	if r := third.ask("look", codeBody(code.linkCode)); r.status != http.StatusOK {
		t.Fatalf("ссылочный за пределом службы: %d %s", r.status, r.raw)
	}
}

// sessionCeiling — потолок сессии с cookie value в учёте.
func sessionCeiling(t *testing.T, s *site, value string) time.Time {
	t.Helper()
	conn, err := pgx.Connect(t.Context(), s.address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	var ceiling time.Time
	if err := conn.QueryRow(t.Context(), "SELECT max_at FROM telegram.web_sessions WHERE token_hash = $1",
		hashOf(value)).Scan(&ceiling); err != nil {
		t.Fatalf("потолок сессии: %v", err)
	}
	return ceiling
}

// choicesOf — коды на выбор из ответа спроса, по порядку.
func choicesOf(t *testing.T, r reply) []string {
	t.Helper()
	raw, _ := r.body["choices"].([]any)
	out := make([]string, 0, len(raw))
	for _, c := range raw {
		text, _ := c.(string)
		out = append(out, text)
	}
	if r.status != http.StatusOK || len(out) != 3 {
		t.Fatalf("спрос: %d %s; ждали три кода на выбор", r.status, r.raw)
	}
	return out
}

func TestDeviceShortCodeNeedsPickToo(t *testing.T) {
	// Повторное ревью (H1): короткий код в адресе обходил выбор. Выбор из трёх — для любого кода: и пришедшему по
	// ссылке, и набравшему код руками; обход невозможен по построению, а не по честности страницы.
	s := newSite(t, config.WebLoginOn)
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	site := s.browser()
	site.enter(nina)
	if choices := choicesOf(t, site.ask("look", codeBody(code.code))); !slices.Contains(choices, code.code) {
		t.Fatalf("настоящего кода %s нет среди %v", code.code, choices)
	}
	if r := site.ask("confirm", codeBody(code.code, true)); r.status != http.StatusBadRequest {
		t.Fatalf("подтверждение короткого кода без выбора: %d %s", r.status, r.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "pending" {
		t.Fatalf("код без выбора не должен решиться: %q", status)
	}
	if r := site.ask("confirm", pickBody(code.code, code.code)); r.status != http.StatusNoContent {
		t.Fatalf("короткий код с выбором: %d %s", r.status, r.raw)
	}
	if status, _, _ := desktop.poll(code.device); status != "ok" {
		t.Fatalf("опрос: %q", status)
	}
}

func TestDeviceChoicesAreStable(t *testing.T) {
	// Повторное ревью (M1): ложные коды — из ссылочного кода, а не новые на каждый спрос, — иначе пересечение двух
	// спросов выдаёт настоящий. Набор и порядок одни и те же: на сайте, в Mini App, по ссылке и по короткому коду.
	s := newSite(t, config.WebLoginOn)
	code := s.app(store.DeviceDesktop, windowsAgent).start()
	site := s.browser()
	site.enter(nina)
	first := choicesOf(t, site.ask("look", codeBody(code.linkCode)))
	for name, again := range map[string][]string{
		"сайт ещё раз":   choicesOf(t, site.ask("look", codeBody(code.linkCode))),
		"короткий код":   choicesOf(t, site.ask("look", codeBody(code.code))),
		"Mini App":       choicesOf(t, reply{answer: s.miniApp("look", borisUser, code.linkCode, codeBody(code.linkCode))}),
		"Mini App снова": choicesOf(t, reply{answer: s.miniApp("look", borisUser, code.linkCode, codeBody(code.linkCode))}),
	} {
		if !slices.Equal(again, first) {
			t.Fatalf("%s: %v, а первый спрос — %v", name, again, first)
		}
	}
	if !slices.IsSorted(first) {
		t.Fatalf("коды не по порядку: %v", first)
	}
}

func TestDevicePollFollowsDeviceStage(t *testing.T) {
	// Ступень входа по коду выключили — уже одобренные коды сессий не открывают: опрос `503 TG_OFF`.
	s := newSite(t, config.WebLoginOn)
	s.person(ninaID, "Нина", "")
	desktop := s.app(store.DeviceDesktop, windowsAgent)
	code := desktop.start()
	s.approveInLedger(code.code, ninaID)
	s.options.DeviceLogin = config.WebLoginOff
	s.restart()
	if _, _, r := desktop.poll(code.device); r.status != http.StatusServiceUnavailable || r.code() != refuseOff.Code {
		t.Fatalf("опрос при входе по коду off: %d %s", r.status, r.raw)
	}
	if n := s.sessions(ninaID); n != 0 {
		t.Fatalf("сессий %d", n)
	}
}

func TestDeviceStartsServiceCapIsHigh(t *testing.T) {
	// Повторное ревью (L2): общий потолок выдач не закрывается горсткой адресов — сотни адресов по 20 выдач.
	if deviceStartsPerService < 500*deviceStartsPerIP {
		t.Fatalf("общий потолок %d закрывают %d адресов", deviceStartsPerService, deviceStartsPerService/deviceStartsPerIP)
	}
}
