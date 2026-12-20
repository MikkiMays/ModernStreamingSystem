package api

// Вход через Telegram в приложениях Cord для Windows и Android по коду устройства (шаг 6.1; план
// `docs/superpowers/plans/2026-12-20-telegram-app-login.md`; образец — RFC 8628). В оболочках вход сайта шага 6 не
// работает: страница уходит к Telegram, а Electron и Capacitor отдают чужой узел системному браузеру — cookie попытки
// и сессии остались бы там. Поэтому приложение не уходит никуда:
//
//   - `POST web/device` — приложение заводит код: секрет опроса (32 байта, знает только приложение), ссылочный код
//     `d…` (QR, ссылки) и короткий `XXXX-XXXX` (ввод руками). В учёте — их хэши (store.DeviceLogin);
//   - человек подтверждает код в Mini App (`https://t.me/<бот>?startapp=d…`: Telegram сам знает, кто он) или на сайте
//     (`/device?code=d…` — вход через Telegram шага 6 и «Подтвердить»); обе двери — ниже, спросом описания и
//     решением, с явным «Подтвердить» или «Отклонить»;
//   - `POST web/device/poll` — приложение опрашивает службу секретом; на одобренный код служба открывает сессию сайта
//     шага 6 и ставит cookie `__Host-cord-tg` ответом опроса: страница приложения — тот же источник
//     `https://cord.online`, и cookie — первой стороны (Electron — раздел `persist:cord`, Capacitor — CookieManager);
//   - `POST web/device/cancel` — окно входа закрыли: код стёрт, подтвердить его уже нельзя.
//
// Запросы приложения — только со страницы Cord (`ownOrigin`, как у входа на сайте): чужой сайт не заведёт код от имени
// человека и не узнает решения (заголовки вне браузера подделываются — поэтому подтверждение всегда требует выбрать код
// со своего экрана). Ступень — своя, `TELEGRAM_DEVICE_LOGIN`, и вход на сайте не `off`: иначе закрыты и выдача, и опрос
// (deviceOpen).
//
// В журнале — действие, итог или код отказа и причина словом: ни секрета опроса, ни кодов, ни их хэшей, ни значения
// cookie, ни номера человека.

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/botapi"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/devicecode"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/lang"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Пределы входа по коду. Адрес — от шлюза (у IPv6 — его сеть /64).
//
// Начала — как у входа на сайте: строка учёта от неопознанного. Опросы — раз в 5 с с каждого открытого окна входа:
// окно за 10 минут спрашивает 120 раз, 600 — пять приложений за одним адресом (NAT оператора, офис); отмены — в том же
// пределе. Темп одного кода — 3 за 10 с: опрос, вернувшийся из фона (человек подтвердил в Telegram и вернулся в
// приложение), спрашивает сразу и `slow_down` не получает (Review Focus 1), а клиент, что спрашивает чаще, — получает.
const (
	deviceStartsPerIP      = 20    // выданных кодов на адрес за 10 минут
	deviceStartsPerService = 20000 // выданных кодов на всю службу за 10 минут (ревью безопасности: потолок учёта)
	devicePollsPerIP       = 600   // опросов и отмен на адрес за 10 минут
	devicePaceCount        = 3     // опросов одного кода за devicePaceWindow, сверх — slow_down
	webLogoutAllsPerPerson = 10    // «Выйти везде» на человека в час
)

// Пределы подтверждения — на человека (номер Telegram из сессии сайта или initData), как у кода привязки: спросы и
// решения — 30 за 10 минут (страница спрашивает один раз и решает один раз), промахи — 10 за 10 минут, промахи
// короткого кода всей службой — 300 за 10 минут (перебор с многих аккаунтов: 30⁸ кодов, живых — единицы; за пределом
// короткие коды получают 429, ссылочные — 128 бит, их перебор бессмыслен — идут). Промах тратит только код, которого
// нет (или он истёк); «не код» промахом не считается: подобрать им нечего.
const (
	deviceTriesPerPerson        = 30  // спросов и решений кода на человека за 10 минут
	deviceMissesPerPerson       = 10  // промахов кода на человека за 10 минут
	deviceShortMissesPerService = 300 // промахов короткого кода на всю службу за 10 минут
)

// devicePaceWindow — окно темпа опроса одного кода.
const devicePaceWindow = 10 * time.Second

// Сроки опроса — в ответах приложению, в секундах (RFC 8628: interval; slow_down — плюс 5 с).
const (
	deviceInterval     = 5
	deviceSlowInterval = 10
)

// Итоги опроса — поле `status` ответа `web/device/poll`.
const (
	devicePending  = "pending"   // ждём решения человека
	deviceSlowDown = "slow_down" // спрашивайте реже
	deviceDenied   = "denied"    // человек отказал
	deviceExpired  = "expired"   // кода нет: срок, отмена, уже забран, человек удалил данные
	deviceOK       = "ok"        // вошли: cookie сессии в этом ответе
)

// deviceCodeTries — столько раз выдача заводит новый код, если хэш совпал с уже выданным (store.ErrDeviceTaken).
const deviceCodeTries = 3

// deviceOpen — вход по коду работает: его ступень (`TELEGRAM_DEVICE_LOGIN`, ревью безопасности — своя, по умолчанию
// `off`) не `off`, вход на сайте не `off` (сессия приложения — сессия сайта: при `off` обёртка её не пустит) и
// источник сайта известен (от него — ссылка подтверждения). Пары клиента OIDC он не требует: Mini App подтверждает
// без неё, а странице сайта она нужна только тому, кто ещё не вошёл на сайте, — это её отказ, а не приложения.
func (a *API) deviceOpen() bool {
	return a.deviceStage != config.WebLoginOff && a.webStage != config.WebLoginOff && a.webOrigin != ""
}

// deviceForAll — вход по коду открыт всем (обе ступени `on`): так каталог отвечает приложениям, показывать ли вход.
func (a *API) deviceForAll() bool {
	return a.deviceStage == config.WebLoginOn && a.webStage == config.WebLoginOn && a.deviceOpen()
}

// deviceAllowed — человек userID может подтвердить вход приложения: вход по коду открыт, и на ступенях `testers` (своей
// и сайта: пользоваться сессией сайта на ступени `testers` может только проверяющий) он проверяющий.
func (a *API) deviceAllowed(userID int64) bool {
	tester := a.tester != nil && a.tester(userID)
	return a.deviceOpen() && (a.deviceStage == config.WebLoginOn || tester) &&
		(a.webStage == config.WebLoginOn || tester)
}

// Система словом из User-Agent оболочки: человек видит её перед подтверждением.
var (
	androidVersion = regexp.MustCompile(`Android (\d{1,2})[.;) ]`)
)

// devicePlatform — система приложения client словом для экрана подтверждения: у Android — с версией («Android 14»),
// у приложения Windows — «Windows» (у разработчика — «macOS», «Linux»); не узнали — пусто или голое «Android».
// Только из знакомых слов: User-Agent присылает кто угодно, и в учёт и на экран он как есть не идёт.
func devicePlatform(client, agent string) string {
	if client == store.DeviceAndroid {
		if found := androidVersion.FindStringSubmatch(agent); found != nil {
			return "Android " + found[1]
		}
		return "Android"
	}
	switch {
	case strings.Contains(agent, "Windows"):
		return "Windows"
	case strings.Contains(agent, "Mac OS X"), strings.Contains(agent, "Macintosh"):
		return "macOS"
	case strings.Contains(agent, "Linux"):
		return "Linux"
	}
	return ""
}

// deviceClient — слово приложения из `X-Cord-Client`: только `desktop` и `android`, и только одно.
func deviceClient(r *http.Request) (string, bool) {
	values := r.Header.Values("X-Cord-Client")
	if len(values) != 1 || (values[0] != store.DeviceDesktop && values[0] != store.DeviceAndroid) {
		return "", false
	}
	return values[0], true
}

// deviceStartAnswer — ответ `web/device`.
type deviceStartAnswer struct {
	Device    string  `json:"device"`
	Code      string  `json:"code"`
	Link      string  `json:"link"`
	Telegram  *string `json:"telegram"`
	ExpiresIn int     `json:"expiresIn"`
	Interval  int     `json:"interval"`
}

// deviceStart — `POST web/device`, тело `{}`: приложение заводит код. Ответ — `200 {device, code, link, telegram,
// expiresIn, interval}`: секрет опроса, короткий код для экрана, ссылка подтверждения на сайте
// (`<источник>/device?code=<d…>`), ссылка Mini App (`https://t.me/<бот>?startapp=<d…>&mode=compact`; бот ещё не
// назвался — `null`), срок в секундах и интервал опроса.
//
// Порядок: источник (`403 TG_WEB_ORIGIN`) → предел выдач с адреса → служба готова и вход по коду открыт (`503
// TG_OFF`) → приложение — `X-Cord-Client` `desktop` или `android` (`400 INVALID_REQUEST`) → тело → код в учёте (хэш
// совпал с выданным — новый код, до трёх раз).
func (a *API) deviceStart(w http.ResponseWriter, r *http.Request) {
	const action = "web-device"
	w.Header().Set("Cache-Control", "no-store")
	if !a.ownOrigin(r) {
		a.stranger(w, r, action, refuseWebOrigin, "запрос не со страницы Cord")
		return
	}
	if !a.within(w, a.deviceStarts, a.addressKey(r), action, "") {
		return
	}
	b, ok := a.ready(w, r, action)
	if !ok {
		return
	}
	if !a.deviceOpen() {
		a.refused(w, action, refuseOff, "вход по коду или на сайте выключен, или источник сайта не задан")
		return
	}
	// Общий потолок выдач на службу — после ступени: выключенный вход его не тратит. Потолок учёта, а не предел
	// частоты: 20 000 за 10 минут — тысяча адресов по 20 выдач (повторное ревью: 600 закрывали 30 адресов IPv4).
	// Строка — сотни байт и живёт 10 минут, выдача стирает истёкшие: в худшем случае — десятки тысяч строк, мегабайты.
	// Цена — поток с тысячи адресов закрывает выдачу всем до конца окна.
	if !a.within(w, a.deviceStartsAll, "all", action, "") {
		return
	}
	client, ok := deviceClient(r)
	if !ok {
		a.refused(w, action, refuseInvalid, "приложение не названо или не из списка")
		return
	}
	if !decodeBody(r, &struct{}{}) {
		a.refused(w, action, refuseInvalid, "тело не разобрано")
		return
	}
	ctx, now := r.Context(), a.now()
	device := webSecret()
	var link, short string
	var err error
	for range deviceCodeTries {
		// Короткий — из ссылочного: пришедшему по ссылке служба покажет его среди ложных (deviceFind).
		link = devicecode.New()
		short = devicecode.Short(a.deviceShortKey, link)
		canon, _, _ := devicecode.Parse(short)
		err = b.Store.StartDeviceLogin(ctx, store.DeviceLogin{DeviceHash: webHash(device),
			CodeHash: devicecode.Hash(a.deviceKey, canon, false), LinkHash: devicecode.Hash(a.deviceKey, link, true),
			Client: client, Platform: devicePlatform(client, r.UserAgent()), CreatedAt: now,
			ExpiresAt: now.Add(store.DeviceLoginTTL)}, now)
		if !errors.Is(err, store.ErrDeviceTaken) {
			break
		}
	}
	if err != nil {
		a.failed(w, action, "", err)
		return
	}
	answer := deviceStartAnswer{Device: device, Code: short, Link: a.webOrigin + "/device?code=" + link,
		ExpiresIn: int(store.DeviceLoginTTL.Seconds()), Interval: deviceInterval}
	if b.Doors != nil {
		if bot := b.Doors.BotUsername(); bot != "" {
			miniApp := "https://t.me/" + bot + "?startapp=" + link + "&mode=compact"
			answer.Telegram = &miniApp
		}
	}
	a.log.Info("Сайт", "action", action, "client", client)
	writeJSON(w, http.StatusOK, answer)
}

// deviceSecret — секрет опроса из тела `{"device": "…"}`: 43 знака base64url (webToken). false — отказ уже отправлен.
func (a *API) deviceSecret(w http.ResponseWriter, r *http.Request, action string) (string, bool) {
	var body struct {
		Device string `json:"device"`
	}
	if !decodeBody(r, &body) || !webToken.MatchString(body.Device) {
		a.refused(w, action, refuseInvalid, "секрет опроса не по образцу")
		return "", false
	}
	return body.Device, true
}

// devicePoll — `POST web/device/poll {"device"}`: решение по коду. Ответ — `200 {"status", "interval"?}`: `pending`
// (и `interval`), `slow_down` (`interval` — 10), `denied`, `expired` или `ok` — и cookie сессии сайта тем же ответом.
//
// Порядок: источник → предел опросов с адреса → служба готова и ступень не `off` (`503 TG_OFF`; решение ждёт до
// срока) → секрет по образцу (`400`) → темп кода (`slow_down`) → учёт: решённый код забирается одной командой
// (второй опрос его не найдёт) → у одобренного — сессия по доказательству одобрившего (`proof_at`): человек удалил
// данные после одобрения — `expired`, и сессии нет.
func (a *API) devicePoll(w http.ResponseWriter, r *http.Request) {
	const action = "web-device-poll"
	w.Header().Set("Cache-Control", "no-store")
	if !a.ownOrigin(r) {
		a.stranger(w, r, action, refuseWebOrigin, "запрос не со страницы Cord")
		return
	}
	if !a.within(w, a.devicePolls, a.addressKey(r), action, "") {
		return
	}
	b, ok := a.ready(w, r, action)
	if !ok {
		return
	}
	// Ступень входа по коду — и у опроса: выключили — и уже одобренные коды сессий не открывают (решение ждёт до срока).
	if !a.deviceOpen() {
		a.stageRefused(w, r, action, "вход по коду или на сайте выключен")
		return
	}
	device, ok := a.deviceSecret(w, r, action)
	if !ok {
		return
	}
	ctx, now, hash := r.Context(), a.now(), webHash(device)
	if ok, _, _ := a.devicePace.take(string(hash), now); !ok {
		writeJSON(w, http.StatusOK, devicePollAnswer{Status: deviceSlowDown, Interval: deviceSlowInterval})
		return
	}
	login, found, err := b.Store.PollDeviceLogin(ctx, hash, now)
	switch {
	case err != nil:
		a.failed(w, action, "", err)
		return
	case !found:
		writeJSON(w, http.StatusOK, devicePollAnswer{Status: deviceExpired})
		return
	case login.State == store.DeviceDenied:
		a.log.Info("Сайт: вход по коду", "action", action, "result", deviceDenied, "client", login.Client)
		writeJSON(w, http.StatusOK, devicePollAnswer{Status: deviceDenied})
		return
	case login.State != store.DeviceApproved:
		writeJSON(w, http.StatusOK, devicePollAnswer{Status: devicePending, Interval: deviceInterval})
		return
	}
	// Доказательство входа — то, с чем человек одобрил код: время открытия его сессии сайта или auth_date initData.
	// Потолок — одобрившей сессии сайта (ревью безопасности): вход по коду не продлевает вход без Telegram.
	issue := store.Issue{UserKey: a.revocationKey(login.UserID), At: login.ProofAt}
	err = a.openWebSession(w, r, b, action, login.UserID, issue, login.Ceiling)
	switch {
	case errors.Is(err, store.ErrRevoked), errors.Is(err, store.ErrSessionCeiling):
		a.log.Info("Сайт: вход по коду не состоялся", "action", action, "result", deviceExpired, "reason",
			"человек удалил данные или вышел везде после одобрения, или одобрившая сессия кончилась")
		writeJSON(w, http.StatusOK, devicePollAnswer{Status: deviceExpired})
	case err != nil:
		a.failed(w, action, "", err)
	default:
		a.log.Info("Сайт: вход по коду", "action", action, "result", deviceOK, "client", login.Client)
		a.noticeLogin(r.Context(), b, login)
		writeJSON(w, http.StatusOK, devicePollAnswer{Status: deviceOK})
	}
}

// devicePollAnswer — ответ опроса: итог и (у `pending` и `slow_down`) интервал в секундах.
type devicePollAnswer struct {
	Status   string `json:"status"`
	Interval int    `json:"interval,omitempty"`
}

// deviceCancel — `POST web/device/cancel {"device"}`: окно входа закрыли — код стёрт. Ответ — `204` и без кода. В
// пределе опросов адреса; на любой ступени: убрать свой код можно всегда.
func (a *API) deviceCancel(w http.ResponseWriter, r *http.Request) {
	const action = "web-device-cancel"
	w.Header().Set("Cache-Control", "no-store")
	if !a.ownOrigin(r) {
		a.stranger(w, r, action, refuseWebOrigin, "запрос не со страницы Cord")
		return
	}
	if !a.within(w, a.devicePolls, a.addressKey(r), action, "") {
		return
	}
	b, ok := a.ready(w, r, action)
	if !ok {
		return
	}
	device, ok := a.deviceSecret(w, r, action)
	if !ok {
		return
	}
	if err := b.Store.CancelDeviceLogin(r.Context(), webHash(device)); err != nil {
		a.failed(w, action, "", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// deviceInfoAnswer — ответ спроса кода: какое приложение, система словом, когда выдан код и сколько ему осталось (в
// секундах) — то, что человек видит перед «Подтвердить». Choices — у любого спроса: настоящий короткий код и два
// ложных (выведенных из настоящего), по порядку знаков; человек выбирает тот, что на экране его приложения (RFC 8628
// §3.3.1). Набор и порядок у кода одни и те же при каждом спросе — пересечение спросов настоящий не выдаёт.
type deviceInfoAnswer struct {
	Client    string   `json:"client"`
	Platform  string   `json:"platform"`
	CreatedAt string   `json:"createdAt"`
	ExpiresIn int      `json:"expiresIn"`
	Choices   []string `json:"choices,omitempty"`
}

// deviceAsk — тело спроса и решения: код (короткий или ссылочный), у решения — одобрил ли человек, а у одобрения — какой
// короткий код он выбрал со своего экрана (Pick).
type deviceAsk struct {
	Code    string `json:"code"`
	Approve *bool  `json:"approve"`
	Pick    string `json:"pick"`
}

// deviceDecoys — сколько ложных кодов рядом с настоящим.
const deviceDecoys = 2

// deviceFind — живой ждущий код из тела запроса человека userID: спрос (decide false) и решение (decide true). false —
// отказ уже отправлен.
//
// Порядок: предел спросов и решений человека (`429`) → тело (у решения — с `approve`; `400 INVALID_REQUEST`) → код
// (`devicecode.Parse`; не код — `404 TG_CODE_INVALID`, промахом не считается) → пределы промахов — человека и, у
// короткого кода, всей службы — без траты (`429`) → учёт: кода нет или истёк — промах (тратит оба предела) и `404
// TG_CODE_INVALID`; решён — `410 TG_CODE_EXPIRED`.
func (a *API) deviceFind(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64,
	decide bool, bound string) (deviceAsk, store.DeviceLogin, []byte, bool, bool) {
	person := personKey(userID)
	var ask deviceAsk
	if !a.within(w, a.deviceTries, person, action, "") {
		return ask, store.DeviceLogin{}, nil, false, false
	}
	if !decodeBody(r, &ask) || (decide && ask.Approve == nil) {
		a.refused(w, action, refuseInvalid, "тело не разобрано")
		return ask, store.DeviceLogin{}, nil, false, false
	}
	canon, link, ok := devicecode.Parse(ask.Code)
	if !ok {
		a.refused(w, action, refuseCodeInvalid, "не код")
		return ask, store.DeviceLogin{}, nil, false, false
	}
	// Mini App — только код из ссылки своего запуска (bound — start_param initData): initData другого запуска чужой
	// код не подтвердит. Промахом не считается: подбирать здесь нечего.
	if bound != noBinding && (!link || canon != bound) {
		a.refused(w, action, refuseCodeInvalid, "код не из ссылки запуска Mini App")
		return ask, store.DeviceLogin{}, nil, false, false
	}
	// Одобрение — с выбранным коротким кодом по образцу, у любого кода (повторное ревью, H1): короткий код в адресе
	// страницы иначе одобрялся бы одной кнопкой. Выбор всегда — обход невозможен по построению, а не по честности
	// страницы.
	if decide && *ask.Approve {
		if _, pickLink, picked := devicecode.Parse(ask.Pick); !picked || pickLink {
			a.refused(w, action, refuseInvalid, "одобрение без выбранного кода")
			return ask, store.DeviceLogin{}, nil, false, false
		}
	}
	if !a.fits(w, a.deviceMisses, person, action, "") ||
		(!link && !a.fits(w, a.deviceShortMisses, "all", action, "")) {
		return ask, store.DeviceLogin{}, nil, false, false
	}
	hash := devicecode.Hash(a.deviceKey, canon, link)
	login, found, err := b.Store.DeviceByCode(r.Context(), hash, link, a.now())
	switch {
	case err != nil:
		a.failed(w, action, "", err)
	case !found:
		now := a.now()
		a.deviceMisses.take(person, now)
		if !link {
			a.deviceShortMisses.take("all", now)
		}
		a.refused(w, action, refuseCodeInvalid, "кода нет или он истёк")
	case login.State != store.DevicePending:
		a.refused(w, action, refuseCodeExpired, "код уже решён")
	default:
		return ask, login, hash, link, true
	}
	return ask, store.DeviceLogin{}, nil, false, false
}

// noBinding — запрос не из Mini App: код не привязан к ссылке запуска.
const noBinding = "\x00"

// deviceLook — спрос кода человеком userID: описание устройства для экрана подтверждения (deviceInfoAnswer); по
// ссылочному коду — и три кода на выбор. bound — код ссылки запуска Mini App (noBinding — сайт).
func (a *API) deviceLook(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64,
	bound string) {
	ask, login, _, link, ok := a.deviceFind(w, r, b, action, userID, false, bound)
	if !ok {
		return
	}
	left := int(login.ExpiresAt.Sub(a.now()).Seconds())
	genuine := devicecode.Format(a.genuineShort(ask.Code, link))
	choices := append(devicecode.Decoys(a.deviceShortKey, genuine, deviceDecoys), genuine)
	// По порядку знаков: порядок, как и набор, у каждого спроса один и тот же и о настоящем ничего не говорит.
	slices.Sort(choices)
	writeJSON(w, http.StatusOK, deviceInfoAnswer{Client: login.Client, Platform: login.Platform,
		CreatedAt: login.CreatedAt.UTC().Format(time.RFC3339), ExpiresIn: max(0, left), Choices: choices})
}

// genuineShort — настоящий короткий код (8 знаков, как из devicecode.Parse) для кода из тела: у ссылочного —
// выведенный из него, у короткого — он сам.
func (a *API) genuineShort(code string, link bool) string {
	text := strings.TrimSpace(code)
	if link {
		text = devicecode.Short(a.deviceShortKey, text)
	}
	canon, _, _ := devicecode.Parse(text)
	return canon
}

// deviceDecide — решение человека userID по коду: «Подтвердить» (вход по доказательству by: в proof_at ложится его
// момент) или «Отклонить». Ответ — `204`. Перед одобрением — enroll (Mini App заводит человека по initData: сессии
// сайта у него может не быть, а одобрение ссылается на строку человека); nil — не нужно. Человек удалил данные, пока
// шёл запрос, — отказ его доказательства (by.refused); код решили тем временем — `410 TG_CODE_EXPIRED`.
func (a *API) deviceDecide(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64, by proof,
	bound string, ceiling time.Time, enroll func(ctx context.Context) error) {
	ask, login, hash, link, ok := a.deviceFind(w, r, b, action, userID, true, bound)
	if !ok {
		return
	}
	ctx, approve := r.Context(), *ask.Approve
	// Выбор кода со своего экрана — у любого одобрения. Не тот — это, скорее всего, чужая ссылка или чужой код
	// (удалённый фишинг): код отклоняется (приложение злоумышленника получит `denied`), человеку — промах в пределе и
	// отказ.
	if approve {
		canon, _, _ := devicecode.Parse(ask.Pick)
		if subtle.ConstantTimeCompare([]byte(canon), []byte(a.genuineShort(ask.Code, link))) != 1 {
			a.deviceMisses.take(personKey(userID), a.now())
			if err := b.Store.DenyDeviceLogin(ctx, hash, link, a.now()); err != nil &&
				!errors.Is(err, store.ErrDeviceGone) {
				a.failed(w, action, "", err)
				return
			}
			a.refused(w, action, refuseCodeMismatch, "выбран не тот код — вход отклонён")
			return
		}
	}
	var err error
	if approve && enroll != nil {
		err = enroll(ctx)
	}
	if err == nil {
		if approve {
			err = b.Store.ApproveDeviceLogin(ctx, hash, link, userID, by.issue, a.now(), ceiling)
		} else {
			err = b.Store.DenyDeviceLogin(ctx, hash, link, a.now())
		}
	}
	switch {
	case errors.Is(err, store.ErrDeviceGone):
		a.refused(w, action, refuseCodeExpired, "код решили, пока шёл запрос")
		return
	case err != nil:
		a.unwritten(w, action, "", by, err)
		return
	}
	result := store.DeviceApproved
	if !approve {
		result = store.DeviceDenied
	}
	a.log.Info(journal(action)+": вход по коду", "action", action, "result", result, "client", login.Client)
	w.WriteHeader(http.StatusNoContent)
}

// webDeviceLook — `POST web/device/look {"code"}` со страницы `/device` сайта под сессией сайта (withWebSession:
// ступень сайта, источник, сессия; ступень входа по коду — deviceDoor).
func (a *API) webDeviceLook(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-device-look"
	if a.deviceDoor(w, r, action, s.UserID) {
		a.deviceLook(w, r, b, action, s.UserID, noBinding)
	}
}

// webDeviceConfirm — `POST web/device/confirm {"code", "approve", "pick"?}` со страницы `/device` сайта;
// доказательство — сессия сайта (момент её открытия), отозванному — `TG_WEB_SESSION`. Потолок новой сессии —
// потолок этой (ревью безопасности): вход по коду не продлевает вход без Telegram.
func (a *API) webDeviceConfirm(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-device-confirm"
	if a.deviceDoor(w, r, action, s.UserID) {
		a.deviceDecide(w, r, b, action, s.UserID, a.byWebSession(s), noBinding, s.Ceiling, nil)
	}
}

// deviceDoor — дверь подтверждения открыта человеку userID (deviceAllowed): вход по коду не выключен, а на ступенях
// `testers` он проверяющий. Иначе — `503 TG_OFF`.
func (a *API) deviceDoor(w http.ResponseWriter, r *http.Request, action string, userID int64) bool {
	switch {
	case !a.deviceOpen():
		a.stageRefused(w, r, action, "вход по коду или на сайте выключен")
	case !a.deviceAllowed(userID):
		a.stageRefused(w, r, action, "вход по коду — только проверяющим")
	default:
		return true
	}
	return false
}

// deviceFresh — подтверждение в Mini App — только свежим initData: не старше срока кода (10 минут). Mini App открыт
// ссылкой кода, и initData старше кода — запуск не этой ссылкой или открытый часами экран.
const deviceFresh = store.DeviceLoginTTL

// appDeviceLook — `POST app/device/look {"code"}` из Mini App, открытого ссылкой входа (`startapp=d…`), с initData
// (withInitData: подпись бота, свежесть, отзыв).
func (a *API) appDeviceLook(w http.ResponseWriter, r *http.Request, b *Backend, data webapp.InitData) {
	const action = "device-look"
	if a.deviceDoor(w, r, action, data.User.ID) {
		a.deviceLook(w, r, b, action, data.User.ID, data.StartParam)
	}
}

// appDeviceConfirm — `POST app/device/confirm {"code", "approve"}` из Mini App: доказательство — initData (auth_date).
// Одобряющий, которого нет в учёте (впервые в Cord), заводится с личностью по initData — как дверью беседы.
func (a *API) appDeviceConfirm(w http.ResponseWriter, r *http.Request, b *Backend, data webapp.InitData) {
	const action = "device-confirm"
	if !a.deviceDoor(w, r, action, data.User.ID) {
		return
	}
	if a.now().Sub(data.AuthDate) > deviceFresh {
		a.refused(w, action, refuseCodeExpired, "initData старше срока кода")
		return
	}
	user, by := data.User, a.byInitData(data)
	// Свежее доказательство Telegram — сессия приложения получит свои 180 суток (потолка нет).
	a.deviceDecide(w, r, b, action, user.ID, by, data.StartParam, time.Time{}, func(ctx context.Context) error {
		_, err := b.Store.EnsureIdentity(ctx, store.Person{UserID: user.ID, FirstName: user.FirstName,
			LastName: user.LastName, Username: user.Username, LanguageCode: user.LanguageCode}, by.issue)
		return err
	})
}

// noticeWait — срок сообщения о входе: оно уходит в фоне, вход его не ждёт.
const noticeWait = 10 * time.Second

// deviceApps — приложение словом для сообщения о входе (как его называет страница подтверждения).
var deviceApps = map[string][2]string{
	store.DeviceDesktop: {"Cord для Windows", "Cord for Windows"},
	store.DeviceAndroid: {"Cord для Android", "Cord for Android"},
}

// noticeLogin — после входа по коду бот пишет человеку в личку (ревью безопасности шага 6.1): какое приложение и
// система вошли в его аккаунт и что делать, если это не он. Время — само сообщение: Telegram показывает его по часам
// человека, а часового пояса служба не знает. Язык — человека (`internal/lang`). Бот может не суметь (человек боту не
// писал, заблокировал его) — вход от этого не зависит: в журнал — только метод и код отказа. Уходит в фоне.
func (a *API) noticeLogin(ctx context.Context, b *Backend, login store.DeviceLogin) {
	if b.Bot == nil {
		return
	}
	background, userID := context.WithoutCancel(ctx), login.UserID
	go func() {
		asked, cancel := context.WithTimeout(background, noticeWait)
		defer cancel()
		person, _, _, err := b.Store.Identity(asked, userID)
		if err != nil {
			return
		}
		names := deviceApps[login.Client]
		what := names[1]
		text := "New sign-in to your Cord account: %s%s. If it wasn't you, open Cord → Settings → Accounts → " +
			"Telegram and tap “Sign out everywhere”."
		if lang.Russian(person.LanguageCode, true) {
			what = names[0]
			text = "Новый вход в ваш аккаунт Cord: %s%s. Если это были не вы — откройте Cord → Настройки → Аккаунты " +
				"→ Telegram и нажмите «Выйти везде»."
		}
		platform := ""
		if login.Platform != "" {
			platform = ", " + login.Platform
		}
		params := struct {
			ChatID  int64  `json:"chat_id"`
			Text    string `json:"text"`
			Preview struct {
				Disabled bool `json:"is_disabled"`
			} `json:"link_preview_options"`
		}{ChatID: userID, Text: fmt.Sprintf(text, what, platform)}
		params.Preview.Disabled = true
		if err := b.Bot.Call(asked, "sendMessage", params, nil); err != nil {
			a.log.Info("Сайт: сообщение о входе по коду не ушло", "action", "web-device-poll", "reason",
				botFailure(err))
		}
	}()
}

// botFailure — отказ Bot API словом для журнала: код Telegram, без описания и параметров.
func botFailure(err error) string {
	var refused *botapi.Error
	if errors.As(err, &refused) {
		return "Telegram " + strconv.Itoa(refused.Code)
	}
	return "Telegram не ответил"
}

// webLogoutAll — `POST web/logout-all`: «Выйти везде» (ревью безопасности шага 6.1). Закрыты все сессии человека —
// сайт в любых браузерах и приложения, — одобренные, но не забранные коды, и отозвано всё выданное до этого мига
// (сессии Mini App и initData — открыть Mini App заново). Ответ — `204` и стёртая cookie этого браузера. Под сессией
// сайта (withWebSession: только со страницы Cord); предел — 10 в час на человека.
func (a *API) webLogoutAll(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session) {
	const action = "web-logout-all"
	if !a.within(w, a.webLogoutAlls, personKey(s.UserID), action, "") {
		return
	}
	if err := b.Store.CloseAllWebSessions(r.Context(), s.UserID, a.revocationKey(s.UserID), a.now()); err != nil {
		a.failed(w, action, "", err)
		return
	}
	dropSessionCookie(w)
	a.log.Info("Сайт", "action", action)
	w.WriteHeader(http.StatusNoContent)
}
