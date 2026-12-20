package api

// Вход через Telegram на сайте (шаг 6, spec §7.12; план — задача 5). Четыре двери и обёртка:
//
//   - `POST web/login` — «Войти через Telegram»: служба заводит попытку входа и отдаёт адрес входа у Telegram;
//     страница уходит по нему сама (решение 6);
//   - `GET web/callback` — возврат от Telegram: код меняется на токен, человек записывается в учёт, открывается
//     сессия устройства; ответ — всегда переход на главную сайта с итогом `?tg=…`;
//   - `POST web/logout` — «Выйти»: сессия этого устройства закрыта;
//   - `GET web/me` — профиль вошедшего;
//   - withWebSession — обёртка ручек сайта: кто пришёл, решает cookie сессии.
//
// Чем держится вход:
//
//   - Попытка — строка учёта под SHA-256 от `state`, одноразовая, на 10 минут; в cookie браузера — отдельный случайный
//     якорь, и `state` из адреса без якоря этого браузера не принимается (решение 5): повтор возврата, чужая ссылка
//     возврата и возврат в другом браузере кончаются ничем.
//   - Сессия устройства — 32 случайных байта в cookie, в учёте — их SHA-256 (решение 7): «Выйти» гасит и украденную
//     копию. Срок — 30 суток без захода, 180 всего.
//   - Cookie — `HttpOnly; Secure; SameSite=Lax`, без `Domain`, обе с префиксом `__Host-` на пути `/`: сессия —
//     `__Host-cord-tg`, якорь попытки — `__Host-cord-tg-login` (сверка шага 6, П-5; сессия — решение контролёра 12
//     после проверки задачи 5). Cookie с этим префиксом браузер принимает только от самого `cord.online`: соседнее
//     имя `*.cord.online` свою не подложит и чужую сессию человеку не подсунет (с `__Secure-` и `Domain=cord.online`
//     могло бы). Цена пути `/` — cookie идёт с каждым запросом к сайту; чтобы её не видели ядро и прочие службы,
//     шлюз вырезает обе из `Cookie` всюду, кроме пути службы (`infra/Caddyfile`, `@site_cookies_elsewhere`). Запрос
//     с двумя cookie одного имени — всё равно отказ (защита в глубину: браузер без поддержки префикса).
//   - Запросы с изменением — только со страницы Cord (решение 9): `Origin` ровно сайта и заголовок `X-Cord-Web: 1`.
//     `SameSite=Lax` одной не хватает: `admin.cord.online` и узлы `<id>.cord.online` для браузера — тот же сайт.
//   - Куда вернуть после входа — слово из списка, а не адрес; адрес возврата от Telegram — постоянная службы
//     (решение 10): открытой переадресации нет.
//   - «Удалить мои данные» гасит вход дважды (решение 8): сессии уходят каскадом с человеком, и обёртка сверяет отзыв
//     по времени открытия сессии. Вход, законченный после удаления, отвергает запись в учёт: её доказательство —
//     момент выдачи токена Telegram (`iat`), а не «сейчас».
//   - Ступень `TELEGRAM_WEB_LOGIN` — выключатель на сервере (решение 22, сверка — Ruling 16): `off` закрывает вход и
//     ручки сайта (сессии целы), `testers` пускает только проверяющих, `on` — всех. Выход работает всегда.
//
// В журнале — действие, итог и причина словом: ни кода, ни `state`, ни `nonce`, ни проверочной строки, ни токена, ни
// значений cookie, ни номера человека, ни пары клиента, ни присланного `Origin`.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"regexp"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/oidc"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Cookie входа на сайте.
const (
	// sessionCookie — сессия устройства: значение — 32 случайных байта в base64url.
	sessionCookie = "__Host-cord-tg"
	// loginCookie — якорь браузера попытки входа.
	loginCookie = "__Host-cord-tg-login"
	// cookiePath — путь обеих cookie. Префикс `__Host-` требует пути `/` и запрещает `Domain`: такую cookie ставит
	// только сам `cord.online`.
	cookiePath = "/"
	// sessionCookieAge, loginCookieAge — сроки cookie в секундах: 30 суток и 10 минут, как сроки учёта.
	sessionCookieAge = int(store.WebSessionIdle / time.Second)
	loginCookieAge   = int(store.WebLoginTTL / time.Second)
)

// Пределы входа на сайте. Адрес — от шлюза, у IPv6 — его сеть /64 (network); без адреса — одна общая корзина.
//
// Начала входа: план называл 10 с адреса за 10 минут, сверка (раздел 5, п. 8) — 20: за NAT оператора сотовой сети 10
// — на грани, а строка попытки стоит килобайты и живёт 10 минут (прецедент шага 4б — 20 у дверей гостя). Возвраты —
// 20 с адреса: сверх предела человек видит «не получилось», а не 429 — это его переход, а не запрос страницы.
// Обмены кода — на всю службу (сверка, Ruling 15): каждый — запрос к Telegram с нашей парой клиента, и с тысячи
// адресов их набралась бы тысяча в минуту; до обмена доходит только возврат со своей попыткой и своим якорем.
// Выходы с cookie по образцу — запись в учёт от неопознанного: свой предел на адрес.
//
// Предел возвратов тратит только возврат, который идёт в учёт, — со `state` и якорем по образцу. Возврат без cookie
// попытки дешёв и предела не тратит: иначе любая страница сожгла бы человеку его возвраты запросами картинок на
// адрес возврата (cookie `SameSite=Lax` с ними не идёт), и он не смог бы войти. Чтобы такие запросы не заливали
// журнал, о дешёвых отказах адреса пишется не больше пяти строк за 10 минут.
const (
	webLoginsPerIP        = 20 // начал входа на адрес за 10 минут
	webCallbacksPerIP     = 20 // возвратов от Telegram со `state` и якорем по образцу на адрес за 10 минут
	webCallbackNotesPerIP = 5  // строк журнала о возвратах без попытки и об отказах ступени на адрес за 10 минут
	webLogoutsPerIP       = 30 // выходов с cookie по образцу на адрес за 10 минут
	webExchangesPerMinute = 60 // обменов кода у Telegram на всю службу в минуту
)

// Итог входа — значение `tg` в адресе главной, куда ведёт возврат (решение 10): веб показывает по нему одну фразу.
const (
	loginOK        = "ok"        // вошёл
	loginCancelled = "cancelled" // человек отказался у Telegram: кода нет
	loginExpired   = "expired"   // попытки нет: повтор возврата, чужая ссылка, другой браузер, прошло 10 минут
	loginFailed    = "failed"    // не получилось: Telegram, учёт, пределы, вход выключен — «попробуйте ещё раз»
	loginClosed    = "closed"    // вход пока только проверяющим
)

const (
	// codeMax — длиннее код возврата не меняется: у Telegram он — десятки знаков.
	codeMax = 2048
	// photoWait — срок фонового спроса фото вошедшего (сам спрос ждёт не дольше pictures.FirstWait).
	photoWait = 10 * time.Second
	// logoutCookies — столько cookie сессии закрывает один выход (в запросе их больше одной — защита в глубину).
	logoutCookies = 4
)

// webToken — значение cookie сессии, якоря и `state`: 32 случайных байта в base64url без `=` — ровно 43 знака.
var webToken = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// webSecret — новое случайное значение для cookie: 32 байта crypto/rand в base64url без `=`.
func webSecret() string {
	raw := make([]byte, 32)
	// crypto/rand.Read с Go 1.24 не возвращает ошибку (при сбое источника падает весь процесс).
	rand.Read(raw)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// webHash — под чем значение (cookie сессии, якорь, `state`) лежит в учёте: SHA-256 его знаков.
func webHash(value string) []byte {
	sum := sha256.Sum256([]byte(value))
	return sum[:]
}

// putCookie ставит cookie службы: `HttpOnly; Secure; SameSite=Lax`, без `Domain` и `Expires` — срок только `Max-Age`.
func putCookie(w http.ResponseWriter, name, value, path string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: path, MaxAge: maxAge, HttpOnly: true, Secure: true,
		SameSite: http.SameSiteLaxMode})
}

// dropCookie стирает cookie службы name: те же путь и атрибуты, `Max-Age=0`.
func dropCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{Name: name, Path: cookiePath, MaxAge: -1, HttpOnly: true, Secure: true,
		SameSite: http.SameSiteLaxMode})
}

// dropSessionCookie стирает cookie сессии этого браузера.
func dropSessionCookie(w http.ResponseWriter) { dropCookie(w, sessionCookie) }

// dropLoginCookie стирает cookie попытки.
func dropLoginCookie(w http.ResponseWriter) { dropCookie(w, loginCookie) }

// Сколько cookie одного имени пришло в запросе.
const (
	cookieNone    = iota // ни одной
	cookieOne            // одна, по образцу
	cookieBroken         // одна, не по образцу
	cookieSeveral        // больше одной: при `__Host-` так быть не должно — какая из них чужая, служба не знает
)

// oneCookie — значение cookie name, если она в запросе одна и по образцу webToken.
func oneCookie(r *http.Request, name string) (string, int) {
	found := r.CookiesNamed(name)
	switch {
	case len(found) == 0:
		return "", cookieNone
	case len(found) > 1:
		return "", cookieSeveral
	case !webToken.MatchString(found[0].Value):
		return "", cookieBroken
	}
	return found[0].Value, cookieOne
}

// webStage — ступень входа из настроек: незнакомое слово и пусто — выключено.
func webStage(value string) string {
	switch value {
	case config.WebLoginTesters, config.WebLoginOn:
		return value
	}
	return config.WebLoginOff
}

// loginOpen — вход на сайте работает: ступень не `off`, источник сайта известен, пара клиента задана (и издатель —
// по https: oidc.Client.Ready).
func (a *API) loginOpen() bool {
	return a.webStage != config.WebLoginOff && a.webOrigin != "" && a.oidc != nil && a.oidc.Ready()
}

// loginForAll — вход открыт всем (ступень `on`): так каталог отвечает сайту, показывать ли кнопку входа.
func (a *API) loginForAll() bool { return a.webStage == config.WebLoginOn && a.loginOpen() }

// ownOrigin — запрос пришёл со страницы Cord (решение 9): заголовок `Origin` один и равен источнику сайта знак в
// знак, заголовок `X-Cord-Web` один и равен `1`. Свой заголовок чужой сайт без согласия службы поставить не может
// (CORS служба не отвечает), а `Origin` браузер ставит сам. Служба без источника сайта не верит никому.
func (a *API) ownOrigin(r *http.Request) bool {
	origins, marks := r.Header.Values("Origin"), r.Header.Values("X-Cord-Web")
	return a.webOrigin != "" && len(origins) == 1 && origins[0] == a.webOrigin && len(marks) == 1 && marks[0] == "1"
}

// addressKey — ключ пределов по адресу человека от шлюза (у IPv6 — сеть /64).
func (a *API) addressKey(r *http.Request) string { return "ip:" + network(a.ClientIP(r)) }

// webLoginStart — `POST web/login`, тело `{"return"?: "home" | "settings"}` (нет — `home`): начало входа. Ответ —
// `200 {"url"}` — адрес входа у Telegram — и cookie попытки с якорем браузера.
//
// Порядок: источник (чужой — `403 TG_WEB_ORIGIN`) → предел начал входа с адреса — до тела (SEC-004) → служба готова,
// ступень не `off` и пара клиента задана (иначе `503 TG_OFF`: страница видит отказ, не уходя к Telegram) → тело
// (`400 INVALID_REQUEST`) → попытка в учёте: хэши `state` и якоря, проверочная строка PKCE и одноразовое слово, срок
// — 10 минут по часам службы.
//
// Кто начинает вход, неизвестно до возврата — на ступени `testers` начать может любой, а не войдёт не проверяющий.
func (a *API) webLoginStart(w http.ResponseWriter, r *http.Request) {
	const action = "web-login"
	w.Header().Set("Cache-Control", "no-store")
	if !a.ownOrigin(r) {
		a.stranger(w, r, action, refuseWebOrigin, "запрос не со страницы Cord")
		return
	}
	if !a.within(w, a.webLogins, a.addressKey(r), action, "") {
		return
	}
	b, ok := a.ready(w, r, action)
	if !ok {
		return
	}
	if !a.loginOpen() {
		a.refused(w, action, refuseOff, "вход на сайте выключен или пара клиента не задана")
		return
	}
	var body struct {
		Return *string `json:"return"`
	}
	if !decodeBody(r, &body) {
		a.refused(w, action, refuseInvalid, "тело не разобрано")
		return
	}
	returnTo := store.WebReturnHome
	if body.Return != nil {
		if returnTo = *body.Return; returnTo != store.WebReturnHome && returnTo != store.WebReturnSettings &&
			returnTo != store.WebReturnDevice {
			a.refused(w, action, refuseInvalid, "куда вернуть — не из списка")
			return
		}
	}
	attempt, err := oidc.NewAttempt()
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	anchor, now := webSecret(), a.now()
	err = b.Store.StartWebLogin(r.Context(), store.WebLogin{StateHash: webHash(attempt.State),
		BindingHash: webHash(anchor), Verifier: attempt.Verifier, Nonce: attempt.Nonce, ReturnTo: returnTo,
		ExpiresAt: now.Add(store.WebLoginTTL)}, now)
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	putCookie(w, loginCookie, anchor, cookiePath, loginCookieAge)
	a.log.Info("Сайт", "action", action)
	writeJSON(w, http.StatusOK, struct {
		URL string `json:"url"`
	}{a.oidc.AuthURL(attempt)})
}

// webCallback — `GET web/callback?code=…&state=…`: возврат от Telegram. Ответ — всегда `303` на главную сайта с
// итогом `?tg=<итог>` (после входа из настроек — ещё `&open=accounts`; вход, начатый со страницы подтверждения входа
// приложения, — на `/device?tg=<итог>`, шаг 6.1): это переход человека, и ни JSON, ни `500`, ни 429 он увидеть не
// должен. Без кэша и с `Referrer-Policy: no-referrer` — адрес с кодом не уходит дальше.
//
// Только `GET`: под маршрут `GET` подходит и `HEAD` (предпросмотр ссылки, проверка адреса), а он забрал бы попытку,
// не показав человеку ничего, — ему `405`.
func (a *API) webCallback(w http.ResponseWriter, r *http.Request) {
	header := w.Header()
	header.Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		header.Set("Allow", http.MethodGet)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	result, returnTo := a.finishLogin(w, r)
	path := "/"
	if returnTo == store.WebReturnDevice {
		// Вход начат со страницы подтверждения входа приложения (шаг 6.1): туда же — с любым итогом.
		path = "/device"
	}
	target := a.webOrigin + path + "?tg=" + result
	if result == loginOK && returnTo == store.WebReturnSettings {
		target += "&open=accounts"
	}
	header.Set("Referrer-Policy", "no-referrer")
	header.Set("Location", target)
	w.WriteHeader(http.StatusSeeOther)
}

// finishLogin — возврат от Telegram по существу: итог входа и куда вернуть (у итога `ok`). Cookie сессии ставит сам.
//
// Порядок и итоги: служба готова, ступень не `off`, пара клиента задана (`failed`) → `state` по образцу и якорь в
// cookie (`expired`) → предел возвратов с адреса (`failed`) → попытка забрана из учёта одной командой — по хэшам
// `state` и якоря разом и только живая (`expired`) → якорь и `state` сверены ещё раз за постоянное время (`expired`)
// → код есть (`cancelled`) → предел обменов на службу (`failed`) → обмен кода и проверка токена (`failed`) → ступень
// `testers` и человек не проверяющий (`closed`) → человек в учёте с личностью (`failed`) → сессия устройства
// (`failed`) → cookie сессии → `ok`.
//
// Предел возвратов стоит после дешёвых проверок, а не первым: его тратит только возврат, идущий в учёт (см.
// пределы). О дешёвых отказах (служба не готова, нет `state` или якоря) в журнал — не больше webCallbackNotesPerIP
// строк с адреса за 10 минут.
//
// Cookie попытки стирает возврат, который попытку забрал (и тот, чья cookie не годится: не по образцу или их две).
// Возврат, не нашедший своей попытки, cookie не трогает: она — другой попытки этого браузера (вход начат в двух
// вкладках), и та вкладка заканчивает вход; ненужная cookie умирает сама через 10 минут.
//
// Запись человека и сессии идёт по доказательству входа — моменту выдачи токена (`iat`), а не «сейчас»: человек
// удалил данные, пока шёл возврат, — отзыв новее токена, и вход не заводит его заново (store.ErrRevoked).
//
// Браузер пришёл с прежней сессией (человек входит ещё раз, тем же аккаунтом или другим) — её строка закрывается
// перед открытием новой: значение прежней cookie перестаёт быть входом, и она не занимает одно из десяти устройств
// человека ещё 30 суток. Закрывается только после проверенного токена: несостоявшийся вход прежнюю сессию не трогает.
// Прежняя закрыта, а новая не открылась (сбой учёта, человека стёрли) — cookie прежней стирается тем же ответом: её
// значение уже ничего не открывает (волна правок А).
//
// Фото человека спрашивается в фоне (решение 21: прежней добычей Bot API, адрес `picture` из токена не скачивается):
// возврат его не ждёт.
func (a *API) finishLogin(w http.ResponseWriter, r *http.Request) (result, returnTo string) {
	const action = "web-callback"
	ctx, now := r.Context(), a.now()
	// taken — куда вернуть по забранной попытке: отказ после неё ведёт туда же, где вход начинали (`/device`).
	taken := ""
	fail := func(level slog.Level, result, reason string, more ...any) (string, string) {
		a.log.Log(ctx, level, "Сайт: вход не состоялся",
			append([]any{"action", action, "result", result, "reason", reason}, more...)...)
		return result, taken
	}
	// cheap — отказ, до учёта не дошедший: такие запросы шлёт кто угодно и сколько угодно.
	cheap := func(result, reason string) (string, string) {
		if ok, _, _ := a.webNotes.take(a.addressKey(r), now); ok {
			return fail(slog.LevelInfo, result, reason)
		}
		return result, ""
	}
	b := a.backend.Load()
	if a.token == "" || b == nil || !a.loginOpen() {
		return cheap(loginFailed, "служба не готова, вход выключен или пара клиента не задана")
	}
	query := r.URL.Query()
	states := query["state"]
	anchor, held := oneCookie(r, loginCookie)
	if held == cookieBroken || held == cookieSeveral {
		dropLoginCookie(w)
	}
	switch {
	case len(states) != 1 || !webToken.MatchString(states[0]):
		return cheap(loginExpired, "state нет или он не по образцу")
	case held == cookieSeveral:
		return cheap(loginExpired, "две cookie попытки в запросе")
	case held != cookieOne:
		return cheap(loginExpired, "cookie попытки нет или она не по образцу")
	}
	if ok, _, first := a.webCallbacks.take(a.addressKey(r), now); !ok {
		if first {
			return fail(slog.LevelInfo, loginFailed, "предел возвратов с адреса")
		}
		return loginFailed, ""
	}
	state := states[0]
	stateHash, bindingHash := webHash(state), webHash(anchor)
	login, found, err := b.Store.TakeWebLogin(ctx, stateHash, bindingHash, now)
	if err != nil {
		return fail(slog.LevelError, loginFailed, "учёт не ответил", "error", storeFailure(err))
	}
	if !found {
		return fail(slog.LevelInfo, loginExpired, "попытки нет: повтор возврата, чужая ссылка, другой браузер или срок")
	}
	// Попытка забрана: её cookie больше ничего не значит.
	dropLoginCookie(w)
	taken = login.ReturnTo
	// Учёт уже сверил оба хэша условием запроса; вторая сверка — за постоянное время и на случай ошибки в запросе.
	if subtle.ConstantTimeCompare(login.StateHash, stateHash) != 1 ||
		subtle.ConstantTimeCompare(login.BindingHash, bindingHash) != 1 {
		return fail(slog.LevelError, loginExpired, "якорь попытки не сошёлся")
	}
	codes := query["code"]
	if len(codes) != 1 || codes[0] == "" {
		return fail(slog.LevelInfo, loginCancelled, "кода нет: человек отказался у Telegram")
	}
	if len(codes[0]) > codeMax {
		return fail(slog.LevelInfo, loginFailed, "код длиннее предела")
	}
	if ok, _, first := a.webExchanges.take("all", now); !ok {
		if first {
			return fail(slog.LevelWarn, loginFailed, "предел обменов кода на службу")
		}
		return loginFailed, ""
	}
	person, err := a.oidc.Exchange(ctx, codes[0], oidc.Attempt{State: state, Nonce: login.Nonce,
		Verifier: login.Verifier})
	if err != nil {
		// Причина — слово пакета oidc: вид отказа, статус и код RFC; присланного Telegram в ней нет.
		return fail(slog.LevelWarn, loginFailed, oidc.Reason(err), "kind", exchangeKind(err))
	}
	if a.webStage == config.WebLoginTesters && (a.tester == nil || !a.tester(person.UserID)) {
		return fail(slog.LevelInfo, loginClosed, "вход на сайте — только проверяющим")
	}
	// Доказательство входа — токен Telegram: его момент — `iat`.
	issue := store.Issue{UserKey: a.revocationKey(person.UserID), At: person.IssuedAt}
	// Языка токен не несёт: пустой язык прежнего в учёте не затирает.
	_, err = b.Store.EnsureIdentity(ctx, store.Person{UserID: person.UserID, FirstName: person.First,
		LastName: person.Last, Username: person.Username}, issue)
	if err == nil {
		err = a.openWebSession(w, r, b, action, person.UserID, issue, time.Time{})
	}
	switch {
	case errors.Is(err, store.ErrRevoked):
		return fail(slog.LevelInfo, loginFailed, erasedReason)
	case err != nil:
		return fail(slog.LevelError, loginFailed, "учёт не ответил", "error", storeFailure(err))
	}
	a.log.Info("Сайт: вход", "action", action, "result", loginOK)
	return loginOK, login.ReturnTo
}

// openWebSession — человеку userID в этом браузере открывается сессия сайта по доказательству issue: возврат от
// Telegram (момент выдачи токена; ceiling нулевой — 180 суток) и опрос входа по коду (момент доказательства
// одобрившего, ceiling — потолок одобрившей сессии сайта, device.go). Cookie сессии ставит сам — со сроком сессии; фото человека спрашивает в фоне (решение 21): вход его не ждёт. Ошибка — store.ErrRevoked (человек
// удалил данные после доказательства) или сбой учёта; тогда новой сессии нет.
//
// Браузер пришёл с прежней сессией (человек входит ещё раз, тем же аккаунтом или другим) — её строка закрывается
// перед открытием новой: значение прежней cookie перестаёт быть входом, и она не занимает одно из десяти устройств
// человека ещё 30 суток, а одиннадцатое устройство не вытесняет чужое, когда место освобождает сам входящий. Не
// закрылась — вход от этого не срывается: строка истечёт сама. Прежняя закрыта, а новая не открылась — cookie прежней
// стирается тем же ответом: её значение уже ничего не открывает (волна правок А).
func (a *API) openWebSession(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64,
	issue store.Issue, ceiling time.Time) error {
	ctx := r.Context()
	closed := false
	if old, presented := oneCookie(r, sessionCookie); presented == cookieOne {
		if closing := b.Store.CloseWebSession(ctx, webHash(old)); closing != nil {
			a.log.Warn(journal(action)+": прежняя сессия браузера не закрыта", "action", action,
				"error", storeFailure(closing))
		} else {
			closed = true
		}
	}
	token := webSecret()
	if err := b.Store.OpenWebSessionUntil(ctx, webHash(token), userID, a.now(), issue, ceiling); err != nil {
		if closed {
			dropSessionCookie(w)
		}
		return err
	}
	age := sessionCookieAge
	if !ceiling.IsZero() {
		age = max(1, min(age, int(math.Ceil(ceiling.Sub(a.now()).Seconds()))))
	}
	putCookie(w, sessionCookie, token, cookiePath, age)
	if pictures := b.Pictures; pictures != nil {
		background := context.WithoutCancel(ctx)
		go func() {
			asked, cancel := context.WithTimeout(background, photoWait)
			defer cancel()
			pictures.Person(asked, userID)
		}()
	}
	return nil
}

// exchangeKind — вид отказа обмена кода словом для журнала.
func exchangeKind(err error) string {
	switch {
	case errors.Is(err, oidc.ErrUnavailable):
		return "Telegram не ответил"
	case errors.Is(err, oidc.ErrRefused):
		return "обмен кода отвергнут"
	case errors.Is(err, oidc.ErrToken):
		return "токен не принят"
	}
	return "сбой"
}

// webLogout — `POST web/logout`: «Выйти». Ответ — `204` и стёртая cookie сессии — и без сессии, и при повторе.
// Строка сессии в учёте стёрта: значение cookie, и украденное тоже, больше ничего не открывает. Другие устройства
// человека не тронуты.
//
// Запрос с изменением — только со страницы Cord (сверка, Ruling 6): чужой сайт человека не разлогинит. Выход работает
// на любой ступени входа: закрыть вход на устройстве можно всегда.
//
// Cookie в браузере стёрта при любом ответе после проверки источника: на чужом компьютере главное — чтобы входа не
// осталось на нём. Учёт не ответил или предел исчерпан — `503 TG_OFF` или `429`: строка сессии могла остаться (она
// истечёт сама), и страница это видит.
//
// В запросе две cookie сессии (при `__Host-` так быть не должно — защита в глубину) — закрываются обе названные
// сессии: своя закрыта наверняка, а закрытие чужой человеку не вредит.
func (a *API) webLogout(w http.ResponseWriter, r *http.Request) {
	const action = "web-logout"
	w.Header().Set("Cache-Control", "no-store")
	if !a.ownOrigin(r) {
		a.stranger(w, r, action, refuseWebOrigin, "запрос не со страницы Cord")
		return
	}
	found := r.CookiesNamed(sessionCookie)
	dropSessionCookie(w)
	var tokens []string
	for _, c := range found {
		if webToken.MatchString(c.Value) && len(tokens) < logoutCookies {
			tokens = append(tokens, c.Value)
		}
	}
	if len(tokens) == 0 {
		// Закрывать нечего: учёт не нужен.
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if !a.within(w, a.webLogouts, a.addressKey(r), action, "") {
		return
	}
	b, ok := a.ready(w, r, action)
	if !ok {
		return
	}
	for _, token := range tokens {
		if err := b.Store.CloseWebSession(r.Context(), webHash(token)); err != nil {
			a.failed(w, action, "", err)
			return
		}
	}
	a.log.Info("Сайт", "action", action)
	w.WriteHeader(http.StatusNoContent)
}

// withWebSession — ручка, куда сайт приходит с cookie сессии устройства. Обработчик получает человека так же, как
// ручки Mini App — сессией службы: человек, время открытия (по нему пишутся и сверяются отзывы) и срок; места у
// сессии сайта нет.
//
// Порядок: служба готова и вход не выключен (`503 TG_OFF`; сессии при этом целы — сверка, Ruling 16; отказ
// выключенного входа не тратит отказы без опознания адреса: их делит Mini App, а сайт опрашивает службу сам) → у метода,
// кроме `GET` и `HEAD`, запрос со страницы Cord (`403 TG_WEB_ORIGIN`) → cookie одна и по образцу, сессия в учёте
// жива (иначе `401 TG_WEB_SESSION` и стёртая cookie — сайт тихо становится «не вошёл»; в счёт отказов без опознания
// адреса) → на ступени `testers` сессия не проверяющего — `503 TG_OFF` → сессия открыта после последнего «Удалить мои
// данные» человека (unrevoked) → заход записан (не чаще раза в час) — cookie ставится заново, со сроком сессии.
//
// Отказ ступени (`off`, `testers` не проверяющему) — обычное состояние, а не событие: вкладка вошедшего опрашивает
// службу раз в 15 секунд. В журнал о нём — не больше webCallbackNotesPerIP строк с адреса за 10 минут (stageRefused).
//
// Все ответы — `Cache-Control: no-store`.
func (a *API) withWebSession(action string, h sessionHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		b, ok := a.ready(w, r, action)
		if !ok {
			return
		}
		if a.webStage == config.WebLoginOff {
			a.stageRefused(w, r, action, "вход на сайте выключен")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !a.ownOrigin(r) {
			a.stranger(w, r, action, refuseWebOrigin, "запрос не со страницы Cord")
			return
		}
		token, held := oneCookie(r, sessionCookie)
		switch held {
		case cookieNone:
			a.stranger(w, r, action, refuseWebSession, "нет cookie сессии")
			return
		case cookieBroken:
			a.stranger(w, r, action, refuseWebSession, "cookie сессии не по образцу")
			return
		case cookieSeveral:
			a.stranger(w, r, action, refuseWebSession, "две cookie сессии в запросе")
			return
		}
		now := a.now()
		session, found, err := b.Store.WebSession(r.Context(), webHash(token), now)
		if err != nil {
			a.failed(w, action, "", err)
			return
		}
		if !found {
			a.stranger(w, r, action, refuseWebSession, "сессии нет: закрыта, вытеснена, истекла или человек стёрт")
			return
		}
		if a.webStage == config.WebLoginTesters && (a.tester == nil || !a.tester(session.UserID)) {
			a.stageRefused(w, r, action, "вход на сайте — только проверяющим")
			return
		}
		if !a.unrevoked(w, r, b, action, session.UserID, session.CreatedAt, refuseWebSession, "сессия отозвана") {
			return
		}
		if session.Renewed {
			// Срок cookie — срок сессии: 30 суток от захода, а под потолок 180 суток — сколько осталось.
			left := int(math.Ceil(session.ExpiresAt.Sub(now).Seconds()))
			putCookie(w, sessionCookie, token, cookiePath, max(1, min(left, sessionCookieAge)))
		}
		h(w, r, b, webapp.Session{UserID: session.UserID, Origin: session.CreatedAt, Exp: session.ExpiresAt,
			Ceiling: session.Ceiling})
	}
}

// stageRefused — отказ ступени входа ручке сайта: `503 TG_OFF`. Строка журнала — через webNotes (не больше
// webCallbackNotesPerIP с адреса за 10 минут): вкладки опрашивают службу, и при выключенном входе строка на каждый
// запрос заливала бы журнал. Отказы без опознания адреса отказ ступени не тратит (их делит Mini App).
func (a *API) stageRefused(w http.ResponseWriter, r *http.Request, action, reason string) {
	if ok, _, _ := a.webNotes.take(a.addressKey(r), a.now()); ok {
		a.refused(w, action, refuseOff, reason)
		return
	}
	refuse(w, refuseOff, 0)
}

// webMe — `GET web/me`: профиль вошедшего на сайте — тот же, что у Mini App (`GET app/me`), и в том же пределе
// опросов. Профиля нет — отказ сайта (`TG_WEB_SESSION`), а не Mini App: веб тихо выходит только по нему.
func (a *API) webMe(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	a.profile(w, r, b, "web-me", s.UserID, refuseWebSession)
}
