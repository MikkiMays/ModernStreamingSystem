// Package api — API Mini App на сервере службы: `/api/v1/telegram/*`, куда шлюз ведёт браузер
// (`infra/Caddyfile`, `@telegram_api`). Маршрутизатор проверяет то, что общее у всех ручек: готова ли служба
// (TG_OFF), кто пришёл — initData Telegram или сессия службы — и адрес человека от шлюза; ответы по существу — у
// обработчиков (handlers.go; хаб — hub.go; профиль — me.go). Картинки (`media/<ключ>`, media.go) — без опознания:
// доступ к картинке — сам адрес с её ключом.
//
// С шага 5 опознанный запрос ещё и не отозван: всё, что выдано человеку до его «Удалить мои данные» (сессия — по
// времени выдачи, initData — по auth_date), не принимается ни одной ручкой — проверка стоит в обёртках, а не в
// обработчиках (unrevoked).
//
// Шаг 4б: панель «Подключить Telegram» в Cord приходит с пропуском комнаты создателя (`Authorization: Bearer`,
// withRoom, bind.go): код привязки, его отмена и опрос, отвязка и «Это я» (unbind.go); право создателя решает ядро.
// Каталог (`catalog`) — без опознания. Админ беседы отвязывает встречу и смотрит лист «Встреча беседы» сессией;
// возвращает дверь в беседу, смотрит и заводит темы (topics.go); человек выбирает беседу для привязки кнопкой
// request_chat (`choose-chat`, `chosen`). Гостевые пропуски (passes.go): участник беседы выдаёт, смотрит и отзывает их
// сессией; гость смотрит пропуск и входит по нему без опознания (`passes/look`, `passes/enter`).
//
// Шаг 6: вход через Telegram на сайте (web.go) — `web/login`, `web/callback`, `web/logout` и ручки сайта под cookie
// сессии устройства (withWebSession): профиль `web/me`, главная `web/home`, полка аккаунта `web/shelf/*` и вход во
// встречу `web/enter` (account.go). Каталог говорит, открыт ли вход (`login`). Шаг 6.1: вход в приложениях по коду
// устройства (device.go) — `web/device*`; каталог говорит, открыт ли он (`device`).
//
// Отказ — `{code, detail}` с кодом TG_*: веб показывает по коду свой экран на языке человека. В журнал — только
// действие, код и причина отказа: ни initData, ни сессии, ни номера человека, ни пропуска комнаты, ни кода привязки,
// ни гостевого пропуска и ключа гостя, ни кода входа, `state` и значений cookie сайта, ни номера встречи полки и
// секрета профиля устройства.
package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/config"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/core"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/keys"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/oidc"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/places"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/presence"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/store"
	"github.com/MikkiMays/ModernStreamingSystem/services/telegram/internal/webapp"
)

// Prefix — путь API за шлюзом.
const Prefix = "/api/v1/telegram/"

// MaxBody — больше тело запроса не читается: шлюз режет так же (`request_body max_size 64KiB`), а на петлю можно
// прийти и мимо него.
const MaxBody = 64 << 10

// Refusal — отказ API: статус HTTP, код TG_* и готовая фраза по-русски (для других языков веб берёт текст по коду).
type Refusal struct {
	Status int
	Code   string
	Detail string
}

// Отказы API — контракт с Mini App (план шага 3, задача 4; TG_BOT_NOT_ADMIN — шаг 3.1; коды привязки и гостевые
// пропуска — шаг 4б) и с сайтом (шаг 6): TG_WEB_SESSION — cookie сессии сайта не принята (веб тихо становится «не
// вошёл»; ответ всегда несёт стёртую cookie — refuse), TG_WEB_ORIGIN — запрос с изменением пришёл не со страницы
// Cord, TG_SHELF_FULL — полка аккаунта полна (её двери — account.go).
var (
	refuseInitData     = Refusal{401, "TG_INIT_DATA", "Telegram не подтвердил вход. Откройте Cord из беседы ещё раз"}
	refuseSession      = Refusal{401, "TG_SESSION", "Сеанс Cord в Telegram закончился. Откройте Cord из беседы ещё раз"}
	refuseNotMember    = Refusal{403, "TG_NOT_MEMBER", "Встреча — только для участников этой беседы"}
	refuseNotAdmin     = Refusal{403, "TG_NOT_ADMIN", "Это может только администратор беседы"}
	refuseBotNotAdmin  = Refusal{403, "TG_BOT_NOT_ADMIN", "Cord не видит участников беседы. Сделайте Cord администратором беседы"}
	refusePlaceUnknown = Refusal{404, "TG_PLACE_UNKNOWN", "Такой беседы в Cord нет. Откройте Cord кнопкой в беседе"}
	refusePlaceGone    = Refusal{410, "TG_PLACE_GONE", "Cord больше нет в этой беседе или теме"}
	refuseNoMeeting    = Refusal{404, "TG_NO_MEETING", "Встречи пока нет. Её создаёт администратор беседы"}
	refuseAlreadyBound = Refusal{409, "TG_ALREADY_BOUND", "У этой беседы уже есть встреча"}
	refuseMeetingGone  = Refusal{410, "TG_MEETING_GONE", "Встречи беседы больше нет"}
	refuseRateLimit    = Refusal{429, "TG_RATE_LIMIT", "Слишком часто. Попробуйте чуть позже"}
	refuseOff          = Refusal{503, "TG_OFF", "Cord в Telegram сейчас недоступен. Попробуйте позже"}
	refuseCodeInvalid  = Refusal{404, "TG_CODE_INVALID", "Код не подошёл. Проверьте его или получите новый в Cord"}
	refuseCodeExpired  = Refusal{410, "TG_CODE_EXPIRED", "Код устарел. Получите новый в Cord"}
	refusePassUnknown  = Refusal{404, "TG_PASS_UNKNOWN", "Такого пропуска нет"}
	refusePassUsed     = Refusal{410, "TG_PASS_USED", "Пропуск уже использован"}
	refusePassExpired  = Refusal{410, "TG_PASS_EXPIRED", "Пропуск больше не действует"}
	refuseMeetingIdle  = Refusal{409, "TG_MEETING_IDLE",
		"Встреча сейчас не идёт. Попросите пригласившего войти и откройте ссылку снова"}
	refuseWebSession = Refusal{401, "TG_WEB_SESSION", "Вход через Telegram закончился. Войдите ещё раз"}
	refuseWebOrigin  = Refusal{403, "TG_WEB_ORIGIN", "Запрос пришёл не со страницы Cord"}
	refuseShelfFull  = Refusal{409, "TG_SHELF_FULL", "В аккаунте уже 500 встреч. Уберите одну, чтобы добавить эту"}
	// refuseCodeMismatch — шаг 6.1: подтверждая вход по ссылке, человек выбрал не тот код, что на экране приложения.
	refuseCodeMismatch = Refusal{409, "TG_CODE_MISMATCH",
		"Код не совпал с экраном приложения. Вход отклонён — получите в приложении новый код"}
	refusals = []Refusal{refuseInitData, refuseSession, refuseNotMember, refuseNotAdmin, refuseBotNotAdmin,
		refusePlaceUnknown, refusePlaceGone, refuseNoMeeting, refuseAlreadyBound, refuseMeetingGone, refuseRateLimit,
		refuseOff, refuseCodeInvalid, refuseCodeExpired, refusePassUnknown, refusePassUsed, refusePassExpired,
		refuseMeetingIdle, refuseWebSession, refuseWebOrigin, refuseShelfFull, refuseCodeMismatch}
)

// Options — настройки API: токен бота (им подписан initData; пусто — бота нет, API отвечает TG_OFF), INTERNAL_SECRET
// (им шлюз доказывает X-Real-IP; из него же — ключи сессий и отзыва), часы и журнал (nil — time.Now и
// slog.Default()). Hub — открыт ли человеку хаб по настройкам (до запуска — проверяющим, после — всем:
// gate.Allowed); nil — никому. Кроме них хаб открыт тому, кто уже открывал Cord дверью беседы (hubOpen). BindOff —
// привязка кодом выключена (TELEGRAM_BIND_OFF): выдача кода и Redeem — TG_OFF, отвязка и вход работают. GuestsOff —
// гостевые пропуски выключены (TELEGRAM_GUESTS_OFF): выдача пропуска и двери гостя — TG_OFF, отзыв и список работают.
// MiniAppURL — адрес Mini App (TELEGRAM_MINIAPP_URL): с его начала (`схема://узел`) строится ссылка пропуска
// `…/g#<пропуск>`; пусто или не адрес — пропуска не выдаются (TG_OFF).
//
// Вход на сайте (шаг 6, web.go). OIDC — клиент входа через Telegram (nil или без пары клиента — входа нет). WebLogin —
// ступень (TELEGRAM_WEB_LOGIN: config.WebLoginOff, WebLoginTesters, WebLoginOn; иное и пусто — выключено). WebOrigin —
// источник сайта, как его пишет браузер (config.Config.WebOrigin): с ним знак в знак сверяется `Origin` запросов с
// изменением, на его главную ведёт возврат от Telegram; пусто — запросы сайта не принимаются. Tester — проверяющий
// ли человек (TELEGRAM_TESTERS): только им вход открыт на ступени `testers`; nil — никому.
type Options struct {
	BotToken       config.Secret
	InternalSecret config.Secret
	Now            func() time.Time
	Log            *slog.Logger
	Hub            func(userID int64) bool
	BindOff        bool
	GuestsOff      bool
	MiniAppURL     string
	OIDC           *oidc.Client
	WebLogin       string
	WebOrigin      string
	Tester         func(userID int64) bool
	// DeviceLogin — ступень входа в приложениях по коду (шаг 6.1, TELEGRAM_DEVICE_LOGIN): те же слова, что у WebLogin;
	// иное и пусто — выключено.
	DeviceLogin string
}

// Backend — то, без чего API по существу не отвечает: база службы, ядро, членство в беседах (Bot API —
// getChatMember) и двери мест. Его даёт опрос (Attach), когда у службы есть токен и база подключена; до тех пор API
// отвечает TG_OFF. Doors — с именем бота (getMe), позже прочего: до тех пор дверь после создания встречи не правится
// сразу — дверь беседы поправит её событие (places.Service.settle сверяет дверь с привязкой), а дверь темы поставит
// первый вход; встреча не переименовывается при открытии места. Pictures — картинки из Telegram (шаг 4а); nil —
// картинок нет: в ответах avatar, picture и emoji null, ядру поле не идёт. Presence — кто сидит во встречах мест
// (снимок ядра, шаг 5); nil — как ядро, что не ответило: вход друзей не записывает, хаб отвечает без «Сейчас идут».
type Backend struct {
	Store    *store.Store
	Core     *core.Client
	Members  *webapp.Memberships
	Doors    Doors
	Pictures Pictures
	Presence *presence.Cache
	// Bot — вызов Bot API (botapi.Client): шаг 6.1 пишет им человеку о новом входе по коду; nil — не пишет.
	Bot BotCaller
}

// BotCaller — вызов метода Bot API (botapi.Client.Call).
type BotCaller interface {
	Call(ctx context.Context, method string, params, out any) error
}

// Doors — двери мест, названия и флаги их встреч (places.Service): Refresh — текст двери по привязке места, у темы с
// встречей без двери — дверь в теме; Retitle — встреча места называется как беседа или тема (ядро, привязка, дверь);
// BotUsername — имя бота из getMe: на нём ссылки кода привязки и каталог (шаг 4б). Шаг 4б, задача 4: SettleFlags —
// флаги встречи беседы в ядре по учёту, под замком встречи (одним на привязку, отвязку и сверку, Ruling 32), и
// привязана ли встреча (ошибка places.ErrLedger — учёт не ответил, ядро не спрошено); Unbind — отвязка места от
// встречи с доводкой (флаги, прежнее название, дверь) под замком места (Ruling 11). Задача 5: Restore — «Вернуть
// кнопку» (новая дверь места; places.ErrDoorPaused, places.ErrPlaceGone); NewTopic — новая тема форума (createForumTopic)
// с её учётом и местом; ChatButton — кнопка выбора беседы человеку (savePreparedKeyboardButton). Invite — карточка
// «Пригласить друзей» в беседу места.
type Doors interface {
	Refresh(ctx context.Context, placeID string) error
	Retitle(ctx context.Context, placeID string) error
	BotUsername() string
	SettleFlags(ctx context.Context, roomID string) (bool, error)
	Unbind(ctx context.Context, placeID, roomID, reason string) (store.Binding, bool, error)
	Restore(ctx context.Context, placeID string) error
	Invite(ctx context.Context, placeID string, inv places.Invitation) error
	NewTopic(ctx context.Context, chatID int64, name string) (store.Place, store.Topic, error)
	ChatButton(ctx context.Context, userID int64, requestID int32, language string) (string, error)
}

// Pictures — картинки из Telegram (pictures.Service): ключ действующей картинки или пусто (её нет, Telegram не
// ответил вовремя). Ошибок нет: вход без картинки не срывается. Person (человек) ждёт добычу не дольше
// pictures.FirstWait; ChatOpened (фото беседы при открытии места; беседу без отпечатка фото один раз сверяет с
// Telegram) и Emoji (эмодзи темы) не ждут Telegram никогда — добыча идёт в фоне.
type Pictures interface {
	Person(ctx context.Context, userID int64) string
	ChatOpened(ctx context.Context, chat store.Chat) string
	Emoji(ctx context.Context, customEmojiID string) string
}

// Пределы API (план шага 3, задача 5; шаг 3.1 — L9, SEC-006). Человек — номер Telegram из initData или сессии; запрос
// без опознания — адрес человека от шлюза, у IPv6 — его сеть /64 (без адреса — одна общая корзина). Пределы входа и
// попыток создания — до чтения тела (SEC-004). Час созданий тратит только созданная встреча (L9): отказ ядра или базы
// его не тратит, а попытки держит свой предел — иначе неудачи были бы бесплатным getChatMember мимо кэша.
//
// Шаг 5. Опрос хаба — раз в 15 с с каждого открытого Mini App, и тот же предел делит профиль (`GET app/me`): 240 за
// 10 минут — три устройства человека (120 опросов) с запасом на профиль и возврат на экран; ровно 120 давали бы
// человеку с тремя устройствами редкие 429 (Ruling 36). Правки профиля, смена аватара и «Удалить мои данные» — me.go.
// Спросы членства хабом — hub.go. Промахи картинок — своя корзина на адрес, а не корзина отказов без опознания: на
// экране хаба картинок десятки, после «Удалить мои данные» промахи обычны, а за NAT оператора адрес общий — промахи
// не должны запирать вход в Mini App. Цена — перебор ключей картинок получает 120 попыток вместо 30 (ключ — 128
// бит: перебор бессмыслен).
const (
	sessionsPerPerson    = 30  // сессий (app/session и app/place) на человека за 10 минут
	entriesPerPerson     = 20  // входов на человека за 10 минут
	createTriesPerPerson = 20  // попыток создать встречу на человека за 10 минут
	createsPerPerson     = 5   // созданных встреч на человека в час
	createsPerChat       = 10  // созданных встреч на беседу в час
	strangersPerIP       = 30  // отказов без опознания (initData, сессия, служба не готова) на адрес за 10 минут
	hubsPerPerson        = 240 // опросов хаба и спросов профиля на человека за 10 минут
	hubAsksPerChat       = 20  // спросов членства хабом на беседу в минуту
	mediaMissesPerIP     = 120 // промахов картинок на адрес за 10 минут
	meEditsPerPerson     = 20  // правок профиля на человека за 10 минут
	meAvatarsPerPerson   = 10  // смен аватара (своя картинка или возврат фото Telegram) на человека в час
	meErasesPerPerson    = 3   // попыток «Удалить мои данные» на человека в час
)

// Пределы привязки кодом (шаг 4б; план — «Данные, пределы, сроки»; Ruling 2). Запрос с пропуском комнаты — по адресу
// человека от шлюза (/64): записи (выдача и отмена кода, отвязка, «Это я») — 120 за 10 минут, а опрос панели (`GET
// rooms/{id}`, раз в 3 с, пока на экране код) — свой предел: 600 за 10 минут на адрес (до ядра) и 300 на встречу
// (проверка до ядра, засчитывает опрос, чей пропуск ядро приняло: знающий номер встречи без пропуска не гасит её
// панель). Панель одной встречи и панели разных встреч за одним адресом (вкладки, NAT оператора) 429 не получают; две
// вкладки одной встречи (2 опроса в 3 с) исчерпают её 300 примерно за 30 минут — веб молча ждёт Retry-After. Отказ
// ядра «пропуск не тот» и «встречи нет» — ещё и в счёт отказов без опознания адреса, а у опроса — и в счёт записей
// адреса (у записи он уже засчитан). Выданные коды тратит только выданный. Код предъявляют: попытки — до тела (и до
// getChatMember у роутера: предел — внутри Redeem); промахи — проверка до Telegram и ещё раз под замком места перед
// поиском, тратит только не найденный код; короткие промахи всей службы — за пределом короткие коды 429, длинные (QR)
// идут; привязки по коду тратит удачная.
//
// Задача 4 (раздел 5 сверки): отвязка в Mini App — 20 попыток за 10 минут на человека, до членства (каждая — спрос
// Telegram мимо кэша); лист «Встреча беседы» — в общем пределе хаба; «Это я» и обратное — 5 в час на встречу.
const (
	roomTriesPerIP        = 120 // записей и отказов ядра с пропуском комнаты на адрес за 10 минут
	roomPollsPerRoom      = 300 // опросов панели на встречу за 10 минут
	roomPollsPerIP        = 600 // опросов панели на адрес за 10 минут
	codesPerRoom          = 6   // выданных кодов на встречу в час
	codesPerIP            = 10  // выданных кодов на адрес в час
	redeemTriesPerPerson  = 10  // попыток предъявить код на человека за 10 минут
	missesPerPerson       = 5   // неверных кодов на человека за 10 минут
	missesPerChat         = 20  // неверных кодов на беседу за 10 минут
	shortMissesPerService = 300 // неверных коротких кодов на всю службу за 10 минут
	bindsPerChat          = 10  // привязок по коду на беседу в час
	unbindTriesPerPerson  = 20  // попыток отвязать встречу в Mini App на человека за 10 минут
	hostsPerRoom          = 5   // «Это я» и обратного на встречу в час
)

// Задача 5 (раздел 5 сверки, Ruling 33): «Вернуть кнопку» и новая тема спрашивают Telegram о человеке мимо кэша — их
// попытки считаются до членства; список тем — свой предел на человека; выбор беседы — до Telegram; опрос выбора (раз в
// 2 с до 2 минут) — с запасом на два выбора подряд. Возвращённые двери и новые темы тратит только удавшееся.
const (
	doorTriesPerPerson  = 20  // попыток «Вернуть кнопку» на человека за 10 минут
	restoresPerPlace    = 3   // возвращённых дверей на место в час
	invitesPerPlace     = 3   // приглашений «Пригласить друзей» на место за 10 минут
	topicReadsPerPerson = 60  // спросов списка тем на человека за 10 минут
	topicTriesPerPerson = 20  // попыток завести тему на человека за 10 минут
	topicsPerChat       = 3   // новых тем на беседу в час
	topicsPerPerson     = 5   // новых тем на человека в час
	choosesPerPerson    = 10  // кнопок выбора беседы на человека за 10 минут
	chosenPerPerson     = 120 // опросов выбора беседы на человека за 10 минут
)

// Пределы аккаунта на сайте (шаг 6, задача 6; account.go). Правки полки — звезда, «Убрать из аккаунта», закрепление и
// своё название — в одном пределе на человека; перенос полки устройства — в своём: он идёт под общим замком ядра.
// Главная и профиль сайта делят предел опросов хаба (hubsPerPerson), вход во встречу с сайта — предел входов Mini App
// (entriesPerPerson): человек один, откуда бы он ни пришёл.
const (
	shelfEditsPerPerson   = 60 // правок полки аккаунта на человека за 10 минут
	shelfImportsPerPerson = 5  // переносов полки устройства на человека в час
)

// retryPause — пауза перед повтором запроса к ядру, что не ответил: ядро на этой же машине, перезапуск или замок —
// секунды.
const retryPause = 500 * time.Millisecond

// API — маршрутизатор `/api/v1/telegram/*`. Безопасен для одновременных запросов.
type API struct {
	token      string
	gateway    [sha256.Size]byte
	sessionKey []byte
	// revocation — ключ HMAC номера человека в учёте отзыва (revocationKey).
	revocation []byte
	// hubKey — ключ HMAC номеров друзей в ответе хаба (friendID).
	hubKey []byte
	// hub — открыт ли человеку хаб по настройкам (Options.Hub); nil — никому.
	hub     func(userID int64) bool
	now     func() time.Time
	log     *slog.Logger
	backend atomic.Pointer[Backend]
	mux     *http.ServeMux

	sessions, entries, createTries, creates, chatCreates, strangers *limiter
	// Шаг 5: опросы хаба (человек), спросы членства хабом (беседа; пара «человек — беседа» — повтор спроса без ответа
	// о человеке, hub.go) и промахи картинок (адрес).
	hubs, hubAsks, hubRetries, mediaMisses *limiter
	// Профиль (me.go): правки, смены аватара и попытки удалить данные — все на человека.
	meEdits, meAvatars, meErases *limiter
	// Шаг 4б: пропуск комнаты — записи и отказы ядра (адрес), опрос панели (встреча и адрес), выданные коды (встреча и
	// адрес); код привязки — попытки и промахи (человек), промахи беседы, короткие промахи службы, привязки беседы;
	// попытки отвязки (человек) и «Это я» (встреча).
	roomTries, roomPolls, roomPollsIP, roomCodes, ipCodes         *limiter
	redeemTries, personMisses, chatMisses, shortMisses, chatBinds *limiter
	unbindTries, hosts                                            *limiter
	// Задача 5: попытки «Вернуть кнопку» (человек) и возвращённые двери (место); спросы списка тем, попытки и новые
	// темы (человек; темы — и беседа); кнопки выбора беседы и опросы выбора (человек).
	doorTries, restores, topicReads, topicTries, chatTopics, personTopics *limiter
	// invites — приглашения в беседу (invite.go), по месту.
	invites              *limiter
	chooses, chosenPolls *limiter
	// bindKey — ключ HMAC кодов привязки в учёте (keys.BindCode); bindOff — привязка кодом выключена (Options.BindOff).
	bindKey []byte
	bindOff bool
	// Гостевые пропуски (passes.go): попытки выдать и отозвать (человек), запросы гостя (адрес); guestsOff — пропуски
	// выключены (Options.GuestsOff); guestURL — адрес страницы гостя (guestPage; пусто — пропуска не выдаются).
	passTries, passRevokeTries, guestAsks *limiter
	guestsOff                             bool
	guestURL                              string
	// Вход на сайте (web.go): клиент входа через Telegram, ступень (webStage), источник сайта, проверяющие; начала
	// входа, возвраты и выходы (адрес), строки журнала о возвратах без попытки и об отказах ступени (адрес),
	// обмены кода (вся служба).
	oidc                                              *oidc.Client
	webStage, webOrigin                               string
	tester                                            func(userID int64) bool
	webLogins, webCallbacks, webLogouts, webExchanges *limiter
	webNotes                                          *limiter
	// Аккаунт на сайте (account.go): правки полки и переносы полки устройства (человек); что ядро сказало о полке
	// человека — на homeRemember; shelfSilent — ядро не ответило о полке: в журнал — первый отказ подряд.
	shelfEdits, shelfImports *limiter
	shelves                  shelfMemory
	// Вход в приложениях по коду (шаг 6.1, device.go): ключи HMAC кодов и вывода короткого кода (keys.DeviceCode,
	// keys.DeviceShort), ступень (deviceStage); выдачи и опросы (адрес), выдачи всей службы, темп опроса (код); спросы,
	// решения и промахи (человек), промахи коротких кодов (вся служба); «Выйти везде» (человек).
	deviceKey, deviceShortKey                    []byte
	deviceStage                                  string
	deviceStartsAll, webLogoutAlls               *limiter
	deviceStarts, devicePolls, devicePace        *limiter
	deviceTries, deviceMisses, deviceShortMisses *limiter
	shelfSilent                                  atomic.Bool
	// coreSilent — ядро не ответило хабу о сидящих: в журнал — первый отказ подряд (seatedIn).
	coreSilent atomic.Bool
	// creating — создание встречи места, привязка к нему кодом и отвязка идут по одному на место. Флаги встречи в ядре
	// ставятся по одному на встречу замком службы мест (Doors.SettleFlags, Ruling 32), отвязка — под её замком места.
	creating keyLocks
	// retryPause — пауза перед повтором к ядру (тесты — короче).
	retryPause time.Duration
}

// New — API по настройкам. Пустой INTERNAL_SECRET — ошибка программы (keys.Derive): config.Load его не пропускает.
func New(o Options) *API {
	a := &API{
		token: o.BotToken.Reveal(),
		// Секрет шлюза сравнивается по SHA-256: за постоянное время и без утечки его длины.
		gateway:    sha256.Sum256([]byte(o.InternalSecret.Reveal())),
		sessionKey: keys.Derive(o.InternalSecret.Reveal(), keys.Session),
		revocation: keys.Derive(o.InternalSecret.Reveal(), keys.Revocation),
		hubKey:     keys.Derive(o.InternalSecret.Reveal(), keys.Hub),
		bindKey:    keys.Derive(o.InternalSecret.Reveal(), keys.BindCode),
		deviceKey:  keys.Derive(o.InternalSecret.Reveal(), keys.DeviceCode),

		deviceShortKey: keys.Derive(o.InternalSecret.Reveal(), keys.DeviceShort),
		deviceStage:    webStage(o.DeviceLogin),
		bindOff:        o.BindOff,
		guestsOff:      o.GuestsOff,
		guestURL:       guestPage(o.MiniAppURL),
		hub:            o.Hub,
		now:            o.Now,
		log:            o.Log,
		mux:            http.NewServeMux(),

		sessions:    newLimiter(sessionsPerPerson, 10*time.Minute),
		entries:     newLimiter(entriesPerPerson, 10*time.Minute),
		createTries: newLimiter(createTriesPerPerson, 10*time.Minute),
		creates:     newLimiter(createsPerPerson, time.Hour),
		chatCreates: newLimiter(createsPerChat, time.Hour),
		strangers:   newLimiter(strangersPerIP, 10*time.Minute),
		hubs:        newLimiter(hubsPerPerson, 10*time.Minute),
		hubAsks:     newLimiter(hubAsksPerChat, time.Minute),
		hubRetries:  newLimiter(1, hubRetry),
		mediaMisses: newLimiter(mediaMissesPerIP, 10*time.Minute),
		meEdits:     newLimiter(meEditsPerPerson, 10*time.Minute),
		meAvatars:   newLimiter(meAvatarsPerPerson, time.Hour),
		meErases:    newLimiter(meErasesPerPerson, time.Hour),
		retryPause:  retryPause,

		roomTries:    newLimiter(roomTriesPerIP, 10*time.Minute),
		roomPolls:    newLimiter(roomPollsPerRoom, 10*time.Minute),
		roomPollsIP:  newLimiter(roomPollsPerIP, 10*time.Minute),
		roomCodes:    newLimiter(codesPerRoom, time.Hour),
		ipCodes:      newLimiter(codesPerIP, time.Hour),
		redeemTries:  newLimiter(redeemTriesPerPerson, 10*time.Minute),
		personMisses: newLimiter(missesPerPerson, 10*time.Minute),
		chatMisses:   newLimiter(missesPerChat, 10*time.Minute),
		shortMisses:  newLimiter(shortMissesPerService, 10*time.Minute),
		chatBinds:    newLimiter(bindsPerChat, time.Hour),
		unbindTries:  newLimiter(unbindTriesPerPerson, 10*time.Minute),
		hosts:        newLimiter(hostsPerRoom, time.Hour),

		doorTries:    newLimiter(doorTriesPerPerson, 10*time.Minute),
		restores:     newLimiter(restoresPerPlace, time.Hour),
		invites:      newLimiter(invitesPerPlace, 10*time.Minute),
		topicReads:   newLimiter(topicReadsPerPerson, 10*time.Minute),
		topicTries:   newLimiter(topicTriesPerPerson, 10*time.Minute),
		chatTopics:   newLimiter(topicsPerChat, time.Hour),
		personTopics: newLimiter(topicsPerPerson, time.Hour),
		chooses:      newLimiter(choosesPerPerson, 10*time.Minute),
		chosenPolls:  newLimiter(chosenPerPerson, 10*time.Minute),

		passTries:       newLimiter(passTriesPerPerson, 10*time.Minute),
		passRevokeTries: newLimiter(passRevokeTriesPerPerson, 10*time.Minute),
		guestAsks:       newLimiter(guestAsksPerIP, 10*time.Minute),

		oidc:         o.OIDC,
		webStage:     webStage(o.WebLogin),
		webOrigin:    o.WebOrigin,
		tester:       o.Tester,
		webLogins:    newLimiter(webLoginsPerIP, 10*time.Minute),
		webCallbacks: newLimiter(webCallbacksPerIP, 10*time.Minute),
		webLogouts:   newLimiter(webLogoutsPerIP, 10*time.Minute),
		webExchanges: newLimiter(webExchangesPerMinute, time.Minute),
		webNotes:     newLimiter(webCallbackNotesPerIP, 10*time.Minute),

		shelfEdits:   newLimiter(shelfEditsPerPerson, 10*time.Minute),
		shelfImports: newLimiter(shelfImportsPerPerson, time.Hour),

		deviceStarts: newLimiter(deviceStartsPerIP, 10*time.Minute),
		devicePolls:  newLimiter(devicePollsPerIP, 10*time.Minute),
		devicePace:   newLimiter(devicePaceCount, devicePaceWindow),

		deviceStartsAll: newLimiter(deviceStartsPerService, 10*time.Minute),
		webLogoutAlls:   newLimiter(webLogoutAllsPerPerson, time.Hour),
		deviceTries:     newLimiter(deviceTriesPerPerson, 10*time.Minute),
		deviceMisses:    newLimiter(deviceMissesPerPerson, 10*time.Minute),

		deviceShortMisses: newLimiter(deviceShortMissesPerService, 10*time.Minute),
	}
	if a.now == nil {
		a.now = time.Now
	}
	if a.log == nil {
		a.log = slog.Default()
	}
	// Обработчики — handlers.go.
	a.mux.HandleFunc("POST "+Prefix+"app/session", a.withInitData("session", a.session))
	a.mux.HandleFunc("POST "+Prefix+"app/place", a.withSession("place", a.reopen))
	a.mux.HandleFunc("POST "+Prefix+"app/enter", a.withSession("enter", a.enter))
	a.mux.HandleFunc("POST "+Prefix+"app/places/current/meeting", a.withSession("create", a.createMeeting))
	// Хаб — hub.go.
	a.mux.HandleFunc("GET "+Prefix+"app/hub", a.withSession("hub", a.hubView))
	// Профиль — me.go.
	a.mux.HandleFunc("GET "+Prefix+"app/me", a.withSession("me", a.me))
	a.mux.HandleFunc("PATCH "+Prefix+"app/me", a.withSession("me-edit", a.editMe))
	a.mux.HandleFunc("DELETE "+Prefix+"app/me", a.withSession("erase", a.eraseMe))
	// Картинки — media.go: без опознания, `HEAD` — тем же маршрутом.
	a.mux.HandleFunc("GET "+Prefix+"media/{key}", a.media)
	// Привязка кодом (шаг 4б) — bind.go: каталог без опознания, панель Cord — пропуском комнаты, Mini App — сессией.
	a.mux.HandleFunc("GET "+Prefix+"catalog", a.catalog)
	a.mux.HandleFunc("GET "+Prefix+"rooms/{id}", a.withRoom("status", roomPoll, a.roomStatus))
	a.mux.HandleFunc("POST "+Prefix+"rooms/{id}/codes", a.withRoom("code", roomIssue, a.issueCode))
	a.mux.HandleFunc("DELETE "+Prefix+"rooms/{id}/code", a.withRoom("code-cancel", roomWrite, a.cancelCode))
	a.mux.HandleFunc("POST "+Prefix+"app/places/current/redeem", a.withSession("redeem", a.redeem))
	// Отвязка, лист «Встреча беседы» и «Это я» (шаг 4б, задача 4) — unbind.go.
	a.mux.HandleFunc("DELETE "+Prefix+"app/places/current/meeting", a.withSession("unbind", a.unbind))
	a.mux.HandleFunc("GET "+Prefix+"app/places/current/meeting", a.withSession("meeting", a.placeMeeting))
	a.mux.HandleFunc("DELETE "+Prefix+"rooms/{id}/places/{place}", a.withRoom("unbind-owner", roomWrite,
		a.ownerUnbind))
	a.mux.HandleFunc("POST "+Prefix+"rooms/{id}/host", a.withRoom("host", roomWrite, a.host))
	a.mux.HandleFunc("DELETE "+Prefix+"rooms/{id}/host", a.withRoom("unhost", roomWrite, a.unhost))
	// «Пригласить друзей» — invite.go: пропуск любого сидящего во встрече, а не только создателя.
	a.mux.HandleFunc("POST "+Prefix+"rooms/{id}/invite", a.invite)
	// «Вернуть кнопку», темы и выбор беседы (шаг 4б, задача 5) — topics.go.
	a.mux.HandleFunc("POST "+Prefix+"app/door", a.withSession("door", a.restoreDoor))
	a.mux.HandleFunc("GET "+Prefix+"app/topics", a.withSession("topics", a.topicsList))
	a.mux.HandleFunc("POST "+Prefix+"app/topics", a.withSession("topic", a.newTopic))
	a.mux.HandleFunc("POST "+Prefix+"app/choose-chat", a.withSession("choose-chat", a.chooseChat))
	a.mux.HandleFunc("POST "+Prefix+"app/chosen", a.withSession("chosen", a.chosen))
	// Гостевые пропуски (шаг 4б, волна 2) — passes.go: выдача, список и отзыв — сессией места; двери гостя — без
	// опознания (право — сам пропуск и ключ устройства).
	a.mux.HandleFunc("POST "+Prefix+"app/passes", a.withSession("pass", a.issuePass))
	a.mux.HandleFunc("GET "+Prefix+"app/passes", a.withSession("passes", a.passList))
	a.mux.HandleFunc("DELETE "+Prefix+"app/passes/{id}", a.withSession("pass-revoke", a.revokePass))
	a.mux.HandleFunc("POST "+Prefix+"passes/look", a.passLook)
	a.mux.HandleFunc("POST "+Prefix+"passes/enter", a.passEnter)
	// Вход через Telegram на сайте (шаг 6) — web.go: начало входа и выход — со страницы Cord, возврат от Telegram —
	// переходом, ручки сайта — cookie сессии устройства.
	a.mux.HandleFunc("POST "+Prefix+"web/login", a.webLoginStart)
	a.mux.HandleFunc("GET "+Prefix+"web/callback", a.webCallback)
	a.mux.HandleFunc("POST "+Prefix+"web/logout", a.webLogout)
	a.mux.HandleFunc("GET "+Prefix+"web/me", a.withWebSession("web-me", a.webMe))
	// Аккаунт на сайте (шаг 6, задача 6) — account.go: профиль, главная, полка аккаунта, перенос полки устройства и
	// вход во встречу. Все — под cookie сессии устройства; изменяющие — только со страницы Cord (проверка — в
	// обёртке).
	a.mux.HandleFunc("PATCH "+Prefix+"web/me", a.withWebSession("web-me-edit", a.webEditMe))
	a.mux.HandleFunc("DELETE "+Prefix+"web/me", a.withWebSession("web-erase", a.webEraseMe))
	a.mux.HandleFunc("GET "+Prefix+"web/home", a.withWebSession("web-home", a.webHome))
	a.mux.HandleFunc("PUT "+Prefix+"web/shelf/{room}", a.withWebSession("web-shelf-put", a.shelfPut))
	a.mux.HandleFunc("PATCH "+Prefix+"web/shelf/{room}", a.withWebSession("web-shelf-edit", a.shelfEdit))
	a.mux.HandleFunc("DELETE "+Prefix+"web/shelf/{room}", a.withWebSession("web-shelf-drop", a.shelfDrop))
	a.mux.HandleFunc("POST "+Prefix+"web/shelf/import", a.withWebSession("web-import", a.shelfImport))
	a.mux.HandleFunc("POST "+Prefix+"web/enter", a.withWebSession("web-enter", a.webEnter))
	// Шаг 6.1: вход в приложениях по коду устройства (device.go).
	a.mux.HandleFunc("POST "+Prefix+"web/device", a.deviceStart)
	a.mux.HandleFunc("POST "+Prefix+"web/device/poll", a.devicePoll)
	a.mux.HandleFunc("POST "+Prefix+"web/device/cancel", a.deviceCancel)
	a.mux.HandleFunc("POST "+Prefix+"web/logout-all", a.withWebSession("web-logout-all", a.webLogoutAll))
	a.mux.HandleFunc("POST "+Prefix+"web/device/look", a.withWebSession("web-device-look", a.webDeviceLook))
	a.mux.HandleFunc("POST "+Prefix+"web/device/confirm", a.withWebSession("web-device-confirm", a.webDeviceConfirm))
	a.mux.HandleFunc("POST "+Prefix+"app/device/look", a.withInitData("device-look", a.appDeviceLook))
	a.mux.HandleFunc("POST "+Prefix+"app/device/confirm", a.withInitData("device-confirm", a.appDeviceConfirm))
	return a
}

// Attach даёт API базу, Bot API, ядро и членство; nil — снова TG_OFF.
func (a *API) Attach(b *Backend) { a.backend.Store(b) }

// ServeHTTP — маршруты API; чужой путь — 404, чужой метод — 405. Умения клиента человека кладутся в контекст здесь, до
// маршрута: ни одна дверь, что ведёт в ядро, их не забудет.
func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.mux.ServeHTTP(w, withCaps(r)) }

// Format — API, случайно напечатанный fmt или slog, не выдаёт ни токена, ни секрета, ни ключей сессий, отзыва, хаба и
// кодов привязки, ни пары клиента входа на сайте: неэкспортированные поля fmt печатает отражением, мимо их методов.
func (a *API) Format(f fmt.State, _ rune) { _, _ = fmt.Fprint(f, "api.API(", Prefix, ")") }

// ClientIP — адрес человека от шлюза: X-Real-IP, только если шлюз доказал себя секретом установки (X-Internal-Secret
// = INTERNAL_SECRET; сравнение за постоянное время), и только один настоящий адрес. Иначе — пусто: заголовок —
// то, что набрал присылающий. Ключу службы (X-Service-Secret) здесь не верят: это заявление службы ядру, а не
// шлюза службе. Адрес — в обычной записи (IPv4 из IPv6 — как IPv4).
func (a *API) ClientIP(r *http.Request) string {
	proof := r.Header.Values("X-Internal-Secret")
	if len(proof) != 1 {
		return ""
	}
	digest := sha256.Sum256([]byte(proof[0]))
	if subtle.ConstantTimeCompare(digest[:], a.gateway[:]) != 1 {
		return ""
	}
	forwarded := r.Header.Values("X-Real-IP")
	if len(forwarded) != 1 {
		return ""
	}
	address, err := netip.ParseAddr(strings.TrimSpace(forwarded[0]))
	if err != nil {
		return ""
	}
	return address.Unmap().String()
}

// initDataHandler — обработчик, которому пришёл проверенный initData (`Authorization: tma <initData>`).
type initDataHandler func(w http.ResponseWriter, r *http.Request, b *Backend, data webapp.InitData)

// sessionHandler — обработчик, которому пришла действующая сессия службы (`Authorization: Session <токен>`).
type sessionHandler func(w http.ResponseWriter, r *http.Request, b *Backend, s webapp.Session)

// withInitData — ручка, куда Mini App приходит с initData: служба готова, тело не больше MaxBody, строка подписана
// ботом, свежа и выдана Telegram после последнего «Удалить мои данные» человека (unrevoked). Иначе — TG_OFF или
// TG_INIT_DATA; причина — в журнал (без самой строки).
func (a *API) withInitData(action string, h initDataHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, ok := a.ready(w, r, action)
		if !ok {
			return
		}
		raw, ok := credential(r, "tma")
		if !ok {
			a.stranger(w, r, action, refuseInitData, "нет initData")
			return
		}
		data, err := webapp.VerifyInitData(raw, a.token, a.now())
		if err != nil {
			a.stranger(w, r, action, refuseInitData, err.Error())
			return
		}
		if !a.unrevoked(w, r, b, action, data.User.ID, data.AuthDate, refuseInitData, "initData отозван") {
			return
		}
		h(w, r, b, data)
	}
}

// withSession — ручка, куда Mini App приходит с сессией службы: служба готова, тело не больше MaxBody, сессия
// подписана ключом службы, не истекла и выдана по initData после последнего «Удалить мои данные» человека (unrevoked;
// продление времени выдачи не меняет — продлённая отозвана вместе с первой). Иначе — TG_OFF или TG_SESSION.
func (a *API) withSession(action string, h sessionHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, ok := a.ready(w, r, action)
		if !ok {
			return
		}
		token, ok := credential(r, "Session")
		if !ok {
			a.stranger(w, r, action, refuseSession, "нет сессии")
			return
		}
		s, err := webapp.Verify(a.sessionKey, token, a.now())
		if err != nil {
			a.stranger(w, r, action, refuseSession, err.Error())
			return
		}
		if !a.unrevoked(w, r, b, action, s.UserID, s.Origin, refuseSession, "сессия отозвана") {
			return
		}
		h(w, r, b, s)
	}
}

// unrevoked — выданное человеку userID в момент issued (сессия — время её выдачи по initData, initData — auth_date)
// не отозвано: человек не удалял данные после этого момента (store.Erase пишет отзыв; выданное в ту же секунду, что
// удаление, тоже отозвано: issued — целые секунды, отзыв — с долями). Отозвано — отказ refusal (TG_SESSION или
// TG_INIT_DATA) с причиной reason в журнале, по пределу отказов без опознания (stranger): человек, чьё доказательство
// отозвано, не опознан. Учёт не ответил — TG_OFF: «не знаю» — не «годится».
//
// Проверка — запрос к базе по первичному ключу на каждый запрос Mini App, а не память службы: две службы в минуту
// выкатки и перезапуск отзыв не теряют.
func (a *API) unrevoked(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64,
	issued time.Time, refusal Refusal, reason string) bool {
	revoked, err := b.Store.Revoked(r.Context(), a.revocationKey(userID), issued)
	switch {
	case err != nil:
		a.failed(w, action, "", err)
	case revoked:
		a.stranger(w, r, action, refusal, reason)
	default:
		return true
	}
	return false
}

// revocationKey — ключ человека userID в учёте отзыва (store.Revoked, store.Erase): HMAC-SHA256 десятичной записи
// его номера ключом keys.Revocation — самого номера удалившего данные в базе нет. В журнал и наружу не идёт.
func (a *API) revocationKey(userID int64) []byte {
	h := hmac.New(sha256.New, a.revocation)
	h.Write([]byte(strconv.FormatInt(userID, 10)))
	return h.Sum(nil)
}

// ready — служба готова отвечать по существу: есть бот и подключена база. Заодно тело запроса ограничено MaxBody.
func (a *API) ready(w http.ResponseWriter, r *http.Request, action string) (*Backend, bool) {
	b := a.backend.Load()
	if a.token == "" || b == nil {
		a.stranger(w, r, action, refuseOff, "бот не настроен или база не подключена")
		return nil, false
	}
	r.Body = http.MaxBytesReader(w, r.Body, MaxBody)
	return b, true
}

// credential — значение заголовка Authorization со схемой scheme (без учёта регистра, как у любой схемы HTTP).
func credential(r *http.Request, scheme string) (string, bool) {
	got, value, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	value = strings.TrimSpace(value)
	return value, ok && strings.EqualFold(got, scheme) && value != ""
}

// journal — чьим именем действие action пишется в журнал: ручки сайта (`web-…`, web.go) — «Сайт», прочие — «Mini
// App». По строке журнала видно, откуда отказ или сбой, и без разбора поля action.
func journal(action string) string {
	if strings.HasPrefix(action, "web-") {
		return "Сайт"
	}
	return "Mini App"
}

// refused отвечает отказом и пишет в журнал действие, код и причину — без данных человека.
func (a *API) refused(w http.ResponseWriter, action string, refusal Refusal, reason string) {
	a.log.Info(journal(action)+": отказ", "action", action, "code", refusal.Code, "reason", reason)
	refuse(w, refusal, 0)
}

// stranger — отказ запросу, чей человек не опознан (нет initData или сессии, они не сошлись, служба не готова):
// такие запросы бесплатны для присылающего, и предел на них — по адресу человека от шлюза, у IPv6 — по его сети /64
// (strangersPerIP, SEC-006: смена адреса в своей сети не даёт новых отказов). За пределом — TG_RATE_LIMIT, а в журнал
// — только первый отказ подряд: мусор не заливает журнал.
func (a *API) stranger(w http.ResponseWriter, r *http.Request, action string, refusal Refusal, reason string) {
	if a.within(w, a.strangers, "ip:"+network(a.ClientIP(r)), action, "") {
		a.refused(w, action, refusal, reason)
	}
}

// within — запрос по ключу key (человек, беседа, адрес) укладывается в предел l: да — он засчитан. Нет — отказ
// TG_RATE_LIMIT с Retry-After, в журнал — только первый подряд (ключа в журнале нет: это человек или адрес).
func (a *API) within(w http.ResponseWriter, l *limiter, key, action, place string) bool {
	ok, wait, first := l.take(key, a.now())
	return a.limited(w, ok, wait, first, action, place)
}

// fits — как within, но запрос не засчитан (limiter.peek): засчитает его потом take, если дело удалось.
func (a *API) fits(w http.ResponseWriter, l *limiter, key, action, place string) bool {
	ok, wait, first := l.peek(key, a.now())
	return a.limited(w, ok, wait, first, action, place)
}

// limited — ответ предела: ok — дальше; нет — отказ TG_RATE_LIMIT с Retry-After.
func (a *API) limited(w http.ResponseWriter, ok bool, wait time.Duration, first bool, action, place string) bool {
	if ok {
		return true
	}
	refuse(w, *a.throttled(first, action, place), wait)
	return false
}

// throttled — отказ TG_RATE_LIMIT по пределу частоты без ответа (его пишет вызвавший — с Retry-After); в журнал —
// только первый подряд (first).
func (a *API) throttled(first bool, action, place string) *Refusal {
	if first {
		a.log.Info(journal(action)+": отказ", "action", action, "code", refuseRateLimit.Code, "place", place,
			"reason", "предел частоты")
	}
	limit := refuseRateLimit
	return &limit
}

// refuse — ответ отказом: статус, `{code, detail}`; retryAfter > 0 — и Retry-After в целых секундах (вверх). Отказ
// TG_WEB_SESSION — откуда бы он ни вышел, из обёртки или из обработчика, — несёт ещё и стёртую cookie сессии сайта:
// значение, которое службе больше ничего не говорит, в браузере не остаётся (сверка шага 6, Ruling 12).
func refuse(w http.ResponseWriter, refusal Refusal, retryAfter time.Duration) {
	if refusal.Code == refuseWebSession.Code {
		dropSessionCookie(w)
	}
	if retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(retryAfter.Seconds()))))
	}
	w.Header().Set("Content-Type", "application/problem+json")
	writeJSON(w, refusal.Status, struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}{refusal.Code, refusal.Detail})
}

// writeJSON — ответ status с телом v в JSON. Тип содержимого, если его не поставили раньше, — application/json.
func writeJSON(w http.ResponseWriter, status int, v any) {
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(status)
	// Ошибка записи — клиент ушёл: статус уже отправлен, сказать ему больше нечего.
	_ = json.NewEncoder(w).Encode(v)
}
