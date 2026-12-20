# Telegram, шаг 6.1: вход через Telegram в приложениях Windows и Android — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** в приложениях Cord для Windows и Android есть «Войти через Telegram»: приложение показывает QR и короткий
код, человек подтверждает вход на телефоне в Telegram (Mini App) или в браузере на сайте, и приложение само становится
«вошёл» — с той же полкой аккаунта, беседами и друзьями, что на сайте; «Выйти» — как на сайте.

**Architecture:** вход по коду устройства по образцу RFC 8628 целиком в службе `telegram`. Приложение (веб внутри
оболочки, источник `https://cord.online`) заводит сессию устройства (`POST web/device`): секрет опроса (32 байта, в учёте
— SHA-256), ссылочный код `d…` (16 байт, для QR и ссылок) и короткий `XXXX-XXXX` (для ввода руками; в учёте оба —
HMAC). Подтверждают две двери: Mini App (`https://t.me/<бот>?startapp=d…` — Telegram сам знает человека по `initData`)
и страница сайта `https://cord.online/device` (вход через Telegram шага 6 → явное «Подтвердить»/«Отклонить» с описанием
устройства). Приложение опрашивает `POST web/device/poll`; на `ok` служба открывает сессию сайта шага 6 и ставит cookie
`__Host-cord-tg` ответом опроса — у оболочки тот же источник, cookie первая сторона. Дальше всё — ручки сайта шага 6.

**Tech Stack:** Go 1.26 (служба, без новых модулей), React 19 / TS, `@tanstack/react-query` 5, `qrcode` (уже в вебе),
Postgres 18 (схема `telegram`).

**Spec:** выбор владельца 13.12 (`/opt/cord-ops/ledgers/2026-12-13-telegram-step6/owner-choice.md`, п. 4: «Приложения
Windows/Android — шаг 6.1, вход по коду с экрана»), слово владельца 20.12 («в приложении на Windows нет кнопки „Войти в
Telegram“, и там всё ещё „скоро“»), бриф контролёра 20.12 (схема RFC 8628, пять пунктов), шаг 6 — `contracts/telegram.md`
§2.3, §10 и `services/telegram/README.md` «Вход на сайте».

**Отступление от брифа (обосновано):** вторая дверь подтверждения — Mini App. В Android-оболочке (Capacitor, `server.url`
= `https://cord.online`) ссылка на свой же узел открывается внутри WebView, а не в браузере: «Открыть в браузере»
страницы `cord.online/device` там без новой сборки APK невозможна. Ссылка `t.me` — чужой узел, Capacitor отдаёт её
системе (`ACTION_VIEW`), и открывается Telegram. На Windows QR с телефона ведёт туда же — в Telegram, где человек уже
вошёл, без входа OIDC в браузере телефона. Страница сайта остаётся для всех прочих случаев (браузер на компьютере,
Telegram на телефоне нет под рукой). Цена ошибки — лишняя дверь с тем же учётом и теми же пределами.

**Вне объёма:** новые сборки клиента Windows и APK (не нужны: Electron отдаёт любую `https`-ссылку с `target=_blank`
системе — `setWindowOpenHandler` → `shell.openExternal`; Capacitor отдаёт системе чужие узлы); «Выйти везде»; вход в
WinUI-оболочке (v1) не проверяется отдельно — тот же веб.

## Global Constraints

- По-русски: код, комментарии, журналы, документы. Автор коммитов — `Claude <noreply@anthropic.com>`, последняя строка —
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Применённые миграции службы (`0001`–`0012`) не править; новая — `0013_device.sql`, только добавляет (и расширяет
  CHECK `web_logins.return_to` словом `device`).
- В журнал и текст ошибок не попадают: секрет опроса, ссылочный и короткий коды, их хэши, значения cookie, номер
  человека. Журнал — действие (`web-device…` → «Сайт», `device-…` → «Mini App»), итог или код отказа, причина словом.
- Сроки: код живёт 10 минут (`DeviceLoginTTL`), опрос — раз в 5 с (`interval: 5`), `slow_down` → `interval: 10`.
- Короткий код — алфавит и вид `bindcode` (`XXXX-XXXX`, 30⁸); ссылочный — `d` + 22 знака base64url (16 байт).
- Клиенты, которым служба выдаёт код: только `X-Cord-Client` `desktop` и `android` (иначе `400 INVALID_REQUEST`).
- Пределы (служба, память): начала — 20 с адреса за 10 минут; опросы и отмены — 600 с адреса за 10 минут; темп опроса
  одного кода — 3 за 10 с (сверх — `slow_down`); спросы и решения — 30 на человека за 10 минут; промахи — 10 на
  человека за 10 минут; промахи коротких кодов — 300 на всю службу за 10 минут (ссылочные идут и за ним).
- Ступень — `TELEGRAM_WEB_LOGIN`: `off` — всё `503 TG_OFF`; `testers` — подтверждает только проверяющий; `on` — все.
  Каталог: `device: true` только на `on`, при готовой службе и известном источнике сайта.
- Контракты ядра не меняются (`gen-contracts.sh` не нужен), ядро не трогается, шлюз — без правок (`/api/v1/telegram/*`
  уже идёт к службе с cookie, `/device` — SPA, `X-Frame-Options: DENY` у неё уже есть).
- Новые фразы — во всех 8 локалях (скилл `cord-i18n`), отказы — существующие коды (`TG_CODE_INVALID`, `TG_CODE_EXPIRED`,
  `TG_RATE_LIMIT`, `TG_OFF`, `TG_WEB_SESSION`, `TG_WEB_ORIGIN`, `INVALID_REQUEST`).
- Проверки службы — `services/telegram/test-db.sh <команда>` (только с командой), `go vet`, `/opt/cord-ops/bin/staticcheck`;
  веба — точечный `npx vitest run`, затем `npm test`, `npx tsc -b`, `npm run format:check`, `npm run build`.

## Review Focus

1. Человек на Android подтвердил в Telegram и вернулся в приложение: опрос, стоявший в фоне, обязан спросить сразу на
   `visibilitychange` и не получить `slow_down` (темп 3 за 10 с) — тест темпа в задаче 3, тест возврата — задача 6.
2. Чужой QR/код (удалённый фишинг): страница и Mini App называют устройство и время, предупреждают «подтверждайте,
   только если вход начали вы»; «Отклонить» гасит код — опрос отвечает `denied` (задачи 4, 7).
3. Код, решённый один раз, второй раз не решается и не открывает вторую сессию: повтор опроса после `ok` — `expired`
   (задача 3); повтор «Подтвердить» — `410 TG_CODE_EXPIRED` (задача 4).
4. «Удалить мои данные» между «Подтвердить» и опросом: сессия не открывается (каскад и отзыв по `proof_at`) — задача 3.
5. Вход с `/device` без сессии сайта: возврат от Telegram ведёт обратно на `/device` (не на главную), код не теряется
   (`sessionStorage`) — задачи 4 и 7.

---

### Task 1: Учёт — миграция `0013_device.sql` и `store/device.go`

**Files:**
- Create: `services/telegram/internal/store/migrations/0013_device.sql`
- Create: `services/telegram/internal/store/device.go`, `services/telegram/internal/store/device_test.go`
- Modify: `services/telegram/internal/store/web.go` (константа `WebReturnDevice`, проверка в `StartWebLogin`)

**Interfaces:**
- Produces:
  - `const DeviceLoginTTL = 10 * time.Minute`; `DeviceDesktop = "desktop"`, `DeviceAndroid = "android"`;
    `DevicePending = "pending"`, `DeviceApproved = "approved"`, `DeviceDenied = "denied"`; `WebReturnDevice = "device"`.
  - `var ErrDeviceTaken, ErrDeviceGone error`.
  - `type DeviceLogin struct { DeviceHash, CodeHash, LinkHash []byte; Client, Platform string; CreatedAt, ExpiresAt
    time.Time; State string; UserID int64; ProofAt time.Time }` с `String/Format/GoString/LogValue/MarshalJSON` без
    хэшей (как `WebLogin`).
  - `(*Store) StartDeviceLogin(ctx, l DeviceLogin, now time.Time) error` — `ErrDeviceTaken` на повтор хэша кода/ссылки.
  - `(*Store) DeviceByCode(ctx, hash []byte, link bool, now time.Time) (DeviceLogin, bool, error)` — живая строка
    (`expires_at > now`) в любом состоянии.
  - `(*Store) ApproveDeviceLogin(ctx, hash []byte, link bool, userID int64, issue Issue, now time.Time) error` — под
    `guarded(issue)` и замком строки человека (`ErrRevoked` — человека нет или отозван); не ждущая или истёкшая —
    `ErrDeviceGone`. Пишет `state=approved`, `user_id`, `proof_at = issue.At`.
  - `(*Store) DenyDeviceLogin(ctx, hash []byte, link bool, now time.Time) error` — `ErrDeviceGone` так же.
  - `(*Store) PollDeviceLogin(ctx, deviceHash []byte, now time.Time) (DeviceLogin, bool, error)` — решённая строка
    забирается (`DELETE … RETURNING`, одноразово), ждущая возвращается как есть; решённая между двумя командами —
    как ждущая (её заберёт следующий опрос); `false` — нет или истекла.
  - `(*Store) CancelDeviceLogin(ctx, deviceHash []byte) error`, `(*Store) PruneDeviceLogins(ctx, now) error`.

Схема (`0013_device.sql`):

```sql
CREATE TABLE device_logins (
    device_hash bytea PRIMARY KEY CHECK (octet_length(device_hash) = 32),
    code_hash   bytea NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
    link_hash   bytea NOT NULL UNIQUE CHECK (octet_length(link_hash) = 32),
    client      text  NOT NULL CHECK (client IN ('desktop', 'android')),
    platform    text  NOT NULL DEFAULT '' CHECK (char_length(platform) <= 40),
    created_at  timestamptz NOT NULL,
    expires_at  timestamptz NOT NULL,
    state       text  NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied')),
    user_id     bigint REFERENCES people (user_id) ON DELETE CASCADE,
    proof_at    timestamptz,
    CHECK ((state = 'approved') = (user_id IS NOT NULL AND proof_at IS NOT NULL))
);
CREATE INDEX device_logins_expires ON device_logins (expires_at);
CREATE INDEX device_logins_user ON device_logins (user_id) WHERE user_id IS NOT NULL;
ALTER TABLE web_logins DROP CONSTRAINT web_logins_return_to_check,
    ADD CONSTRAINT web_logins_return_to_check CHECK (return_to IN ('home', 'settings', 'device'));
```

- [ ] **Step 1: тесты учёта** (`device_test.go`, база — `storetest.Database`): `TestDeviceLoginLifecycle` (старт →
  `DeviceByCode` по короткому и по ссылке → `ApproveDeviceLogin` → `PollDeviceLogin` отдаёт `approved` с `UserID` и
  `ProofAt` → второй опрос `false`); `TestDeviceLoginDeny` (опрос → `denied`, затем `false`); `TestDeviceLoginExpiry`
  (в миг `ExpiresAt` — не находится ни спросом, ни опросом; решить нельзя — `ErrDeviceGone`); `TestDeviceDecideOnce`
  (второе решение — `ErrDeviceGone`); `TestDeviceTakenHash` (тот же хэш кода — `ErrDeviceTaken`);
  `TestDeviceApproveRevoked` (человека нет — `ErrRevoked`; отзыв новее `issue.At` — `ErrRevoked`, строка ждёт);
  `TestDeviceEraseCascades` (`Erase` человека уносит одобренную строку); `TestDeviceStartValidates` (хэш не 32 байта,
  клиент не из списка, платформа длиннее 40, срок не в пределах 10 минут — ошибка без записи);
  `TestDevicePruneAndCancel`; `TestWebLoginReturnDevice` (`StartWebLogin` с `return_to = device` принимается);
  `TestDeviceLoginStringHidesHashes` (`%v`, `%#v`, slog JSON — без байтов хэшей).
- [ ] **Step 2:** `services/telegram/test-db.sh go test ./internal/store/ -run 'Device|WebLoginReturnDevice'` — FAIL
  (нет типов).
- [ ] **Step 3:** миграция и `device.go` по Interfaces.
- [ ] **Step 4:** та же команда — PASS; `services/telegram/test-db.sh go test ./internal/store/` — PASS (миграция не
  ломает прежние тесты, в т. ч. `migrate_test.go`).
- [ ] **Step 5:** коммит «Служба Telegram, шаг 6.1: учёт входа по коду устройства (миграция 0013)».

### Task 2: Коды входа — пакет `internal/devicecode`

**Files:**
- Create: `services/telegram/internal/devicecode/devicecode.go`, `devicecode_test.go`
- Modify: `services/telegram/internal/keys/keys.go` (`DeviceCode = "telegram-device-code"`), его тест (ключ отличен от
  прочих)

**Interfaces:**
- Produces: `devicecode.New() (link, short string)` — ссылочный `d` + 22 знака base64url (16 байт `crypto/rand`) и
  короткий `XXXX-XXXX` (короткая часть `bindcode.New`); `devicecode.Parse(text string) (canon string, link bool, ok
  bool)` — ссылочный по `^d[A-Za-z0-9_-]{22}$` (с регистром), иначе короткий через `bindcode.Parse` (длинный код
  привязки `k…` — не код входа, `ok=false`); `devicecode.Hash(key []byte, canon string, link bool) []byte` — HMAC-SHA256
  `d:`+код или `s:`+код.

- [ ] **Step 1: тесты:** `TestNewShapes` (ссылочный — образец, короткий — `^[2-9A-HJ-NP-TV-Z]{4}-[…]{4}$`, 1000 разных);
  `TestParse` (`"  dAAAA…  "` → ссылка; `"abcd efgh"` → `ABCDEFGH`, короткий; `"kAAAA…"` (22 знака) → не код;
  длиннее 64 → не код); `TestHashSeparatesKinds` (одинаковый текст как ссылка и как короткий — разные хэши; другой ключ —
  другой хэш).
- [ ] **Step 2:** `cd services/telegram && go test ./internal/devicecode/ ./internal/keys/` — FAIL.
- [ ] **Step 3:** реализация.
- [ ] **Step 4:** та же команда — PASS.
- [ ] **Step 5:** коммит «Служба Telegram, шаг 6.1: коды входа по коду устройства».

### Task 3: Дверь приложения — `web/device`, `web/device/poll`, `web/device/cancel`, каталог, уборка

**Files:**
- Create: `services/telegram/internal/api/device.go`, `services/telegram/internal/api/device_test.go`
- Modify: `internal/api/api.go` (поля, пределы, маршруты), `internal/api/bind.go` (`catalog`: поле `device`),
  `internal/api/web.go` (вынести открытие сессии из `finishLogin` в `a.openWebSession`),
  `internal/poller/poller.go` (`pruneWeb` зовёт `PruneDeviceLogins`) и его тест

**Interfaces:**
- Consumes: Task 1 (`store.*Device*`), Task 2 (`devicecode.*`), `keys.DeviceCode`.
- Produces:
  - `POST web/device` (только со страницы Cord: `ownOrigin`) → `200 {"device", "code", "link", "telegram",
    "expiresIn": 600, "interval": 5}`; `link` = `<источник>/device?code=<d…>`; `telegram` =
    `https://t.me/<бот>?startapp=<d…>&mode=compact` или `null` (бот не назвался). Порядок: источник (`403
    TG_WEB_ORIGIN`) → предел начал с адреса (`429`) → служба готова и `deviceOpen()` (`503 TG_OFF`) → `X-Cord-Client`
    (`400 INVALID_REQUEST`) → строка учёта (до трёх попыток на `ErrDeviceTaken`).
  - `POST web/device/poll {"device"}` → `200 {"status": "pending"|"slow_down"|"denied"|"expired"|"ok", "interval"?}`;
    `ok` — `Set-Cookie: __Host-cord-tg` (сессия шага 6, `proof` — `ProofAt` строки). Порядок: источник → предел
    опросов с адреса → служба готова и ступень не `off` → секрет по образцу 43 знаков (`400`) → темп кода
    (`slow_down`, `interval: 10`) → учёт.
  - `POST web/device/cancel {"device"}` → `204` (и без строки).
  - Каталог: `"device": bool` — ступень `on`, источник есть, служба готова.
  - `func (a *API) openWebSession(w http.ResponseWriter, r *http.Request, b *Backend, action string, userID int64,
    issue store.Issue) error` — закрыть прежнюю сессию этого браузера, открыть новую, поставить cookie, фото в фоне.

- [ ] **Step 1: тесты** (`device_test.go`, мир `newSite`): `TestDeviceStart` (ответ по форме, `Cache-Control: no-store`,
  строка в учёте с `client=desktop`, `platform=Windows` из `User-Agent`; Android-UA → `Android 14`; ссылки — по форме,
  `telegram` с именем бота); `TestDeviceStartGuards` (без `Origin`/`X-Cord-Web` — `403`; `X-Cord-Client: web` — `400`;
  ступень `off` — `503`; 21-е начало с адреса — `429`); `TestDevicePollPending` (`pending`, `interval: 5`);
  `TestDevicePollPace` (три опроса подряд — `pending`, четвёртый в ту же секунду — `slow_down`, через 4 с — снова
  `pending`); `TestDevicePollApprovedOpensSession` (одобрено в учёте → `ok`, cookie `__Host-cord-tg` с атрибутами шага 6,
  `web/me` этой cookie — профиль одобрившего; второй опрос — `expired`); `TestDevicePollDenied`;
  `TestDevicePollAfterErase` (одобрил, затем «Удалить мои данные» — `expired`, сессии нет); `TestDevicePollReplacesOldSession`
  (браузер приложения уже вошёл как A, одобрил B — строка A закрыта); `TestDeviceCancel`; `TestDeviceCatalog`
  (`device` true только на `on`); `TestDeviceNothingSecretInLog` (в журнале нет секрета, кодов и номера человека).
  Темп в тесте — часами мира (`w.later`).
- [ ] **Step 2:** `services/telegram/test-db.sh go test ./internal/api/ -run 'Device|Catalog'` — FAIL.
- [ ] **Step 3:** реализация; `finishLogin` переходит на `openWebSession` без смены поведения.
- [ ] **Step 4:** та же команда — PASS; затем `services/telegram/test-db.sh go test ./internal/api/ ./internal/poller/`
  — PASS (прежние тесты входа целы).
- [ ] **Step 5:** коммит «Служба Telegram, шаг 6.1: код устройства — выдача, опрос, отмена; каталог `device`».

### Task 4: Двери подтверждения — `web/device/look|confirm`, `app/device/look|confirm`, возврат на `/device`

**Files:**
- Modify: `services/telegram/internal/api/device.go`, `device_test.go`, `web.go` (`web/login` принимает `return:
  "device"`; возврат ведёт на `<источник>/device?tg=<итог>` при любом итоге после забранной попытки), `web_test.go`
  (`landed` знает путь `/device`), `api.go` (маршруты)

**Interfaces:**
- Produces:
  - `POST web/device/look {"code"}` (под сессией сайта) и `POST app/device/look {"code"}` (`Authorization: tma …`) →
    `200 {"client", "platform", "createdAt" (RFC 3339), "expiresIn"}`; `404 TG_CODE_INVALID` — нет такого; `410
    TG_CODE_EXPIRED` — уже решён; `429` — предел.
  - `POST web/device/confirm {"code", "approve": bool}`, `POST app/device/confirm` — `204`; те же отказы; Mini App
    одобряет после `EnsureIdentity` человека из `initData`; ступень `testers` — только проверяющему (`503 TG_OFF`).
  - Порядок спроса и решения: предел попыток человека (`deviceTries`) → тело и `devicecode.Parse` (не код —
    `404 TG_CODE_INVALID`, без промаха) → пределы промахов человека и (у короткого) службы — `peek` → учёт → промах
    тратит оба предела.
- [ ] **Step 1: тесты:** `TestDeviceLookAndApproveOnSite` (приложение начало, сайт вошёл (`enter`), спросил по короткому и
  по ссылочному коду — описание; одобрил — опрос `ok`); `TestDeviceDenyOnSite`; `TestDeviceConfirmTwice` (второе — `410`);
  `TestDeviceLookNeedsSession` (`401 TG_WEB_SESSION`) и `TestDeviceConfirmNeedsOwnOrigin` (`403`);
  `TestDeviceMisses` (10 промахов человека — 11-й `429`; не код — промахом не считается; ссылочные промахи не тратят
  предел службы); `TestDeviceMiniAppApprove` (человек, которого нет в учёте, одобряет через `initData` — заводится,
  опрос `ok`, `web/me` — он); `TestDeviceMiniAppTesters` (ступень `testers`: непроверяющий — `503`, проверяющий — `204`);
  `TestLoginReturnsToDevice` (`web/login {"return":"device"}` → возврат `303` на `/device?tg=ok`; отказ после забранной
  попытки — `/device?tg=cancelled`).
- [ ] **Step 2:** `services/telegram/test-db.sh go test ./internal/api/ -run 'Device|ReturnsToDevice|Login'` — FAIL.
- [ ] **Step 3:** реализация.
- [ ] **Step 4:** `services/telegram/test-db.sh go test ./...` — PASS; `go vet ./...`, `/opt/cord-ops/bin/staticcheck
  ./...`, `gofmt -l .` — пусто.
- [ ] **Step 5:** коммит «Служба Telegram, шаг 6.1: подтверждение входа на сайте и в Mini App».

### Task 5: Документы службы и контракт

**Files:** `contracts/telegram.md` (введение — совместимость шага 6.1; §3.8 — `device`; §5 — пределы; новый §10.11
«Вход в приложениях по коду (шаг 6.1)»; §10.2 — `return: "device"`), `services/telegram/README.md` («Вход на сайте» —
абзац «Вход в приложениях», «База» — `0013`, «Опрос» — уборка, «Выкатка и откат» — шаг 6.1).

- [ ] **Step 1:** правки текста по сделанному в задачах 1–4 (ручки, порядок, итоги, пределы, сроки, журнал, выкатка:
  служба раньше веба, миграция только добавляет, откат образа службы безопасен).
- [ ] **Step 2:** `npx prettier --check contracts/telegram.md services/telegram/README.md` из `web/` — PASS.
- [ ] **Step 3:** коммит «Шаг 6.1: контракт и README службы — вход в приложениях по коду».

### Task 6: Веб — вход в приложении (окно с QR и кодом)

**Files:**
- Create: `web/src/core/telegram-device.ts`, `web/src/core/telegram-device.test.ts`
- Create: `web/src/ui/account/DeviceLogin.tsx`, `web/src/ui/account/device-login.css`,
  `web/src/ui/account/device-login.test.tsx`
- Modify: `web/src/core/telegram-account.ts` (экспорт `webCall`; `login('device')`), `web/src/core/telegram-link.ts`
  (`TelegramCatalog.device?: boolean`), `web/src/ui/useTelegramAccount.ts` (сессия и каталог — и в приложениях;
  `available`, `leaves`), `web/src/ui/account/TelegramButton.tsx` (`useSignIn` → в приложении открывает окно:
  `dialog: ReactNode`), `AccountRow.tsx`, `AccountPanel.tsx`, `LoginHint.tsx` (рисуют `signIn.dialog`; во встрече в
  приложении вход есть), локали ×8, их тесты (`account.test.tsx`, `Settings.test.tsx`).

**Interfaces:**
- Produces (`core/telegram-device.ts`): `type DeviceStart = { device: string; code: string; link: string; telegram:
  string | null; expiresIn: number; interval: number }`; `type DevicePoll = { status: 'pending' | 'slow_down' | 'denied'
  | 'expired' | 'ok'; interval?: number }`; `deviceApi.start(): Promise<DeviceStart>`, `.poll(device, signal?)`,
  `.cancel(device)`, `.look(code)`, `.confirm(code, approve)` (сайт); `deviceLoginHere(): boolean` (`clientKind()`
  `desktop` или `android`); `type DeviceInfo = { client: 'desktop' | 'android'; platform: string; createdAt: string;
  expiresIn: number }`.
- Produces (`DeviceLogin.tsx`): `<DeviceLoginDialog open onOpenChange onSignedIn />` — заводит код при открытии, QR
  (SVG, `QRCode.toString`) ссылки `telegram` (нет — `link`), короткий код с «Скопировать», обратный отсчёт, «Открыть
  Telegram» (`telegram`), на Windows — «Войти через браузер» (`link`), на Android — без QR и без браузера; опрос по
  `interval`, в скрытой вкладке ждёт и спрашивает сразу на `visibilitychange`; `ok` — `setSignedHint(true)`,
  `invalidateQueries(ACCOUNT_QUERY)`, тост, закрытие; `denied`/`expired` — фраза и «Новый код»; закрытие с живым кодом
  — `cancel`.
- [ ] **Step 0:** скилл `frontend-design:frontend-design` — облик окна от панели «Подключить Telegram»
  (`ui/telegram/ConnectTelegram.tsx`, `connect-telegram__*`) и строки «Аккаунты → Telegram».
- [ ] **Step 1: тесты:** `telegram-device.test.ts` — запросы по форме (`X-Cord-Web: 1`, `X-Cord-Client`, тела);
  `device-login.test.tsx` — окно рисует код и QR, опрос `pending` → `ok` ставит отметку «здесь входили» и закрывает
  окно; `denied` и `expired` — фраза и «Новый код»; закрытие отменяет код; скрытая вкладка не опрашивает и спрашивает
  при возврате; на Android нет QR и «Войти через браузер». `account.test.tsx`/`Settings.test.tsx` — в приложении с
  каталогом `device: true` «Войти через Telegram» вместо «Скоро», без него — «Скоро»; кнопка открывает окно, а не уходит.
- [ ] **Step 2:** `npx vitest run <эти файлы>` — FAIL.
- [ ] **Step 3:** реализация и фразы `account.device.*` во всех 8 локалях.
- [ ] **Step 4:** те же тесты — PASS.
- [ ] **Step 5:** коммит «Веб, шаг 6.1: вход через Telegram в приложениях — окно с QR и кодом».

### Task 7: Веб — страница `/device` и дверь Mini App

**Files:**
- Create: `web/src/ui/account/DeviceApprove.tsx` (общее: описание устройства, предупреждение, кнопки, итог),
  `web/src/ui/account/DevicePage.tsx` (страница сайта), `web/src/telegram/DeviceDoor.tsx` (Mini App), тесты к трём
- Modify: `web/src/App.tsx` (путь `/device` — своя дверь, лениво), `web/src/telegram/TelegramApp.tsx` (старт с `d…` —
  `DeviceDoor` вместо потока места), `web/src/telegram/api.ts` (`deviceLook`, `deviceConfirm` с `tma`), локали ×8

**Interfaces:**
- Consumes: Task 6 (`deviceApi.look/confirm`, `DeviceInfo`), `accountApi.me/login`, `takeLoginReturn`.
- Produces: `<DeviceApprove info code who busy onDecide />`; `DevicePage` — состояния `checking` → `out` (кнопка входа
  через Telegram с возвратом `device`, код — в `sessionStorage['cord:tg-device:v1']`) → `enter` (поле кода) → `ask`
  (описание и решение) → `done` (`approved`/`denied`); код из `?code=` убирается из адреса.
- [ ] **Step 0:** скилл `frontend-design:frontend-design` — страница от облика гостевой страницы `/g` и экрана Mini App.
- [ ] **Step 1: тесты:** страница без сессии — кнопка входа, `login('device')` и код в `sessionStorage`; возврат
  `?tg=ok` — код из хранилища, спрос, «Подтвердить» → `confirm(code, true)` и «Готово»; «Отклонить» → `confirm(code,
  false)`; `TG_CODE_INVALID` — поле кода с фразой; Mini App с `start_param` `d…` — `DeviceDoor`, а не `app/session`;
  решение — `app/device/confirm` с `tma`, «Закрыть» закрывает Mini App.
- [ ] **Step 2:** `npx vitest run <эти файлы>` — FAIL.
- [ ] **Step 3:** реализация и фразы `account.approve.*` во всех 8 локалях.
- [ ] **Step 4:** те же тесты — PASS.
- [ ] **Step 5:** коммит «Веб, шаг 6.1: подтверждение входа приложения — страница /device и Mini App».

### Task 8: Проверка целиком

- [ ] `services/telegram/test-db.sh go test ./...`; `go vet ./...`; `/opt/cord-ops/bin/staticcheck ./...`; `gofmt -l .`
- [ ] `cd web && npm test`, `npx tsc -b`, `npm run format:check`, `npm run build`, `node scripts/i18n/check.mjs`,
  `node scripts/i18n/coverage.mjs`
- [ ] Числа тестов — в отчёт; коммит правок, если были.
