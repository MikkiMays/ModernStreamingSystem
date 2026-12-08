# Telegram, шаг 1: служба `services/telegram` и снятие прежнего бота — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** новая Go-служба опрашивает `@cord_online_bot`, держит свою схему в Postgres, оформляет бота, пускает в беседы
только проверяющих, доносит обращения поддержки владельцу; прежний бот и его логика стёрты из службы Python и веба.

**Architecture:** отдельный процесс `cord-telegram` (Go 1.26, `network_mode: host`, 127.0.0.1:18400) по образцу
`services/publisher` и `insight`: схема `telegram` в общей Postgres с вшитыми миграциями, длинный опрос `getUpdates`
с учётом `update_id`, свой тонкий клиент Bot API, ключ службы к ядру по формуле `keys.py`. Публичного API на этом шаге
нет — только `/health` и `/metrics` на петле.

**Tech Stack:** Go 1.26, `github.com/jackc/pgx/v5` (pgxpool), `net/http`, `log/slog`, `embed`,
`github.com/prometheus/client_golang` (как у publisher). Python 3.12 (FastAPI) — удаление. React 19/TS — удаление.

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§3, §7.1 п. 1, §7.11, §8, §13 шаг 1).

## Global Constraints

- Документы, коммиты, комментарии и тексты — по-русски, в стиле соседних; автор коммитов
  `git -c user.name=Claude -c user.email=noreply@anthropic.com commit`, последняя строка
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Коммиты локальные, без пуша.
- Токен бота, `INTERNAL_SECRET`, ключи и адреса Bot API с токеном не попадают ни в журнал, ни в текст ошибки, ни в
  ответ. Проверяется тестом (задача 4).
- Переменные службы: `CORD_ONLINE_TELEGRAM_BOT_TOKEN` (из `.local/telegram-online.env`), `DATABASE_URL`,
  `DATABASE_USER`, `DATABASE_PASSWORD`, `INTERNAL_SECRET` (из `.env`), `CORE_URL` (умолч. `http://127.0.0.1:8080`),
  `TELEGRAM_LISTEN` (умолч. `127.0.0.1:18400`), `TELEGRAM_API_URL` (умолч. `https://api.telegram.org`),
  `TELEGRAM_MINIAPP_URL` (умолч. `https://cord.online/tg`), `TELEGRAM_TESTERS` (через запятую, умолч. пусто — значение только в `.local/telegram-online.env`: номера людей не
  попадают в публичный репозиторий),
  `TELEGRAM_PUBLIC` (умолч. `false`; «да» — только `1/true/yes/on`).
- Схема `telegram`; применённую миграцию не править — только новые файлы.
- Длинный опрос — один процесс; `allowed_updates`: `["message","my_chat_member","callback_query"]`, `timeout` 50 с.
- Пересылка поддержки повторяет поведение `services/cord_services/support.py` (интервал 20 с, отсрочка 300 с → ×2 →
  потолок 3600 с, на обращение отдельно; «отправлено, но не отмечено» не шлётся второй раз).
- Выкатка — только без идущих встреч (`backlog/bin/active-meetings.sh`); жёсткие правила `/opt/CLAUDE.md`.
- Проверка Go — тем же образом, что CI: `golang:1.26-bookworm@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81`,
  `gofmt -l . && go vet ./... && go test ./...`. Тесты базы — с `TELEGRAM_TEST_DATABASE_URL` (временная Postgres
  `postgres:18.3-alpine`), без неё пропускаются с `t.Skip`.

## Review Focus

1. **Два опроса одновременно** (перекрытие при выкатке, второй контейнер): Telegram отвечает 409 на `getUpdates` —
   служба ждёт и повторяет, не падает в цикл перезапусков и не теряет смещение. Тест — задача 5.
2. **Сбой посреди обработки**: обновление обработано, смещение не записано — после перезапуска оно не обрабатывается
   второй раз (приветствие не уходит дважды). Тест — задача 5.
3. **Postgres недоступна при старте**: служба живёт, `/health` отвечает 503 «база», повторяет подключение, а не
   падает. Тест — задача 3.
4. **Оформление бота упёрлось в 429** (`setMyName` и др.): опрос всё равно идёт, отметка оформления не ставится,
   следующая попытка — при следующем запуске или через час. Тест — задача 6.
5. **Бота добавил не проверяющий**: бот пишет «скоро» и выходит; проверяющий — бот остаётся молча; при
   `TELEGRAM_PUBLIC=true` остаётся у всех. Тест — задача 7.

---

### Task 1: Каркас службы: модуль, настройки, `/health`, `/metrics`, образ

**Files:**
- Create: `services/telegram/go.mod`, `services/telegram/main.go`, `services/telegram/internal/config/config.go`,
  `services/telegram/internal/config/config_test.go`, `services/telegram/Dockerfile`, `services/telegram/README.md`
  (кратко: что это, переменные, как запустить тесты)
- Modify: `.github/workflows/verify.yml` (шаг «Verify the Telegram service» рядом с шагом издателя, с сервисом
  Postgres как у `insight`)

**Interfaces:**
- Produces: `config.Load(env func(string) string) (Config, error)`;
  `type Config struct { Token, CoreURL, Listen, APIURL, MiniAppURL, InternalSecret string; DB DBConfig; Testers map[int64]bool; Public bool }`;
  `type DBConfig struct { Host string; Port int; Name, User, Password string }`;
  `func (d DBConfig) ConnString(schema string) string` — строка pgx с `search_path=<schema>`.

- [ ] **Step 1: Тесты настроек** — `TestJDBCAddressWithSeparateCredentials`:
  `DATABASE_URL=jdbc:postgresql://127.0.0.1:5432/streaming`, `DATABASE_USER=streaming`, `DATABASE_PASSWORD=p` →
  `DB{Host:"127.0.0.1",Port:5432,Name:"streaming",User:"streaming",Password:"p"}`;
  `TestPlainPostgresAddress`: `postgres://u:pw@db:6543/x?sslmode=disable` → `Host:"db",Port:6543,Name:"x",User:"u",Password:"pw"`;
  `TestDefaults`: пустое окружение кроме обязательных → `Listen=="127.0.0.1:18400"`, `CoreURL=="http://127.0.0.1:8080"`,
  `MiniAppURL=="https://cord.online/tg"`, `len(Testers)==0`, `Public==false`;
  `TestPublicOnlyOnExplicitYes`: `"yes"→true`, `"0"`, `"нет"`, `""` → false;
  `TestTesters`: `" 1, 2 ,x"` → ошибка «TELEGRAM_TESTERS: не число»;
  `TestMissingRequired`: без `DATABASE_URL` или `INTERNAL_SECRET` → ошибка с именем переменной; без токена — **не**
  ошибка (служба живёт без бота: `/health` отвечает, опроса нет);
  `TestConnStringHasSchema`: `ConnString("telegram")` содержит `search_path=telegram`.
- [ ] **Step 2:** `go test ./internal/config/` — FAIL (нет пакета).
- [ ] **Step 3:** реализовать `config.Load` (разбор адреса — как `rust/insight/src/config.rs:127-160`).
- [ ] **Step 4:** `main.go`: `slog` в JSON без токена; HTTP-сервер на `cfg.Listen` с `/health` (200 `{"status":"UP"}`,
  503 `{"status":"DOWN","reason":"база"}` — поле заполнит задача 3) и `/metrics` (`promhttp`); остановка по SIGTERM с
  `context` (до 15 с). Бинарник `cord-telegram`, подкоманда `cord-telegram healthcheck` — запрос к `/health`, код 0/1
  (для compose, как `cord-insight healthcheck`).
- [ ] **Step 5:** `Dockerfile`: сборка на образе Go из Global Constraints (`CGO_ENABLED=0 go build -trimpath -ldflags '-s -w'`),
  итог — `gcr.io/distroless/static-debian12:nonroot` (закрепить по `@sha256`), `USER 10001:10001`,
  `ENTRYPOINT ["/cord-telegram"]`.
- [ ] **Step 6:** проверка образом Go из Global Constraints: `gofmt -l . && go vet ./... && go test ./...` — PASS;
  `docker build -f services/telegram/Dockerfile .` — успешно.
- [ ] **Step 7: Commit** — «Telegram: каркас службы cord-telegram — настройки, здоровье, метрики, образ».

### Task 2: Ключи и ядро

**Files:**
- Create: `services/telegram/internal/keys/keys.go`, `keys_test.go`, `services/telegram/internal/core/core.go`, `core_test.go`

**Interfaces:**
- Produces: `keys.Derive(secret, purpose string) []byte` (HKDF-SHA256, соль `cord-internal-secret`, 32 байта);
  `keys.Text(secret, purpose string) string` (base64url без `=`); константы `keys.Service = "service"`,
  `keys.Actor = "actor"`;
  `core.New(baseURL, internalSecret string, hc *http.Client) *Client`;
  `(*Client).Do(ctx, method, path string, body, out any) error` — шлёт `X-Service-Secret: keys.Text(secret, keys.Service)`,
  JSON; не-2xx → `*core.Error{Status int; Code, Detail string}` (из `{code, detail}` ядра).

- [ ] **Step 1: Тесты** — `TestRFC5869Case1`: `hkdf(0x0b×22, salt 0x00..0x0c, info 0xf0..0xf9, 42)` =
  `3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865`;
  `TestServiceKeyMatchesCore`: `Text("a-test-internal-secret-of-32-chars", Service)` =
  `0VpQEjXyrY1j1PlleKmCpXUw0obr6f_ZvOULDAArni4` (общий образец `services/tests/test_keys.py`);
  `TestCoreSendsServiceKeyAndParsesRefusal` (httptest): заголовок равен ключу; ответ 409 `{"code":"X","detail":"d"}` →
  `*core.Error{409,"X","d"}`; секрет не встречается в `err.Error()`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (образ Go).
- [ ] **Step 5: Commit** — «Telegram: ключи по назначению и клиент ядра».

### Task 3: Схема `telegram` и миграции

**Files:**
- Create: `services/telegram/internal/store/store.go`, `migrate.go`, `migrations/0001_init.sql`, `store_test.go`,
  `services/telegram/test-db.sh` (поднимает `postgres:18.3-alpine` на 127.0.0.1:15433 и печатает
  `TELEGRAM_TEST_DATABASE_URL`; `trap` убирает контейнер)
- Modify: `.github/workflows/verify.yml` — шаг «Verify the Telegram service» (задача 1) получает Postgres как у
  `insight` (сервис `postgres:18.3-alpine` той же задачи CI или свой, `--network host`) и `TELEGRAM_TEST_DATABASE_URL`
  в `docker run`, чтобы тесты базы в CI шли, а не пропускались (Ruling 6)

**Interfaces:**
- Produces: `store.Open(ctx, dsn string) (*Store, error)` (пул, `search_path=telegram`);
  `(*Store).Migrate(ctx) error` — `CREATE SCHEMA IF NOT EXISTS telegram`, таблица `schema_migrations(version int pk,
  applied_at timestamptz)`, вшитые `migrations/*.sql` по номеру, каждая в своей транзакции под
  `pg_advisory_xact_lock(hashtext('cord-telegram-migrate'))`;
  `(*Store).Ready(ctx) error` (ping); `(*Store).State(ctx, key string, out any) (bool, error)`,
  `(*Store).SetState(ctx, key string, v any) error` (jsonb);
  `(*Store).Offset(ctx) (int64, error)`, `(*Store).Handled(ctx, updateID int64) (bool, error)`,
  `(*Store).MarkHandled(ctx, updateID int64) (bool, error)` — в одной транзакции пишет `update_id` и сдвигает смещение на
  `update_id+1`; `false` — уже был (опрос его пропускает). Опрос отмечает обновление **до** обработки (Ruling 2 журнала:
  лучше потерять одно при сбое, чем отправить ответ дважды); `(*Store).PruneHandled(ctx, before time.Time) error`.
- `0001_init.sql`: `bot_state(key text primary key, value jsonb not null, updated_at timestamptz not null default now())`;
  `handled_updates(update_id bigint primary key, handled_at timestamptz not null default now())`.

- [ ] **Step 1: Тесты** (с `TELEGRAM_TEST_DATABASE_URL`, иначе `t.Skip`): `TestMigrateTwiceIsNoop`;
  `TestTwoMigratorsAtOnce` (две горутины `Migrate` — обе без ошибки, версия 1 одна);
  `TestStateRoundTrip`; `TestMarkHandledMovesOffset` (`MarkHandled(41)` → `true`, `Offset()==42`, `Handled(41)==true`; повтор
  `MarkHandled(41)` → `false`; `MarkHandled(40)` не уменьшает смещение); `TestHealthWhenDatabaseDown` (`Open` на закрытый порт → служба не падает:
  `Ready` — ошибка; `/health` из задачи 1 с этим `Store` → 503 `reason:"база"`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; в `main.go` — подключение с повтором раз в 5 с до успеха, `/health`
  смотрит `Ready`.
- [ ] **Step 4:** `./test-db.sh` + `go test ./...` — PASS.
- [ ] **Step 5: Commit** — «Telegram: схема telegram, вшитые миграции, учёт обновлений».

### Task 4: Тонкий клиент Bot API

**Files:**
- Create: `services/telegram/internal/botapi/client.go`, `types.go`, `client_test.go`

**Interfaces:**
- Produces: `botapi.New(baseURL, token string, hc *http.Client) *Client`;
  `(*Client).Call(ctx, method string, params, out any) error` (JSON);
  `(*Client).Upload(ctx, method string, fields map[string]string, files map[string]botapi.File, out any) error`
  (multipart; `type File struct{ Name string; Data []byte }`);
  `*botapi.Error{Method string; Code int; Description string; RetryAfter time.Duration}` — `Error()` без адреса и токена;
  типы: `Update{UpdateID int64; Message *Message; MyChatMember *ChatMemberUpdated; CallbackQuery *CallbackQuery}`,
  `Message`, `Chat`, `User{ID int64; IsBot bool; FirstName, LastName, Username, LanguageCode string}`,
  `ChatMemberUpdated{Chat Chat; From User; NewChatMember, OldChatMember ChatMember}`, `ChatMember{Status string}`,
  `CallbackQuery{ID string; From User; Message *Message; Data string}`, `InlineKeyboardButton` (`text`, `url`,
  `web_app`, `callback_data`, `style`, `icon_custom_emoji_id` — `omitempty`).

- [ ] **Step 1: Тесты** (httptest вместо `api.telegram.org`): `TestCallDecodesResult`; `TestOkFalseBecomesError`
  (`{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}` → `Code 400`, описание);
  `TestRetryAfterIsParsed` (`429`, `parameters.retry_after: 7` → `RetryAfter == 7s`);
  `TestTokenNeverInErrors`: токен `123:SECRET-token`; сетевой обрыв (сервер закрыт) и 500 → ни `err.Error()`, ни
  `fmt.Sprintf("%+v", err)` не содержат `SECRET-token` и `/bot`; `TestUploadIsMultipart` (поле `photo` =
  `attach://avatar`, файл `avatar` пришёл с теми же байтами).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (ошибки `net/http` с адресом не оборачивать — заменять своей с
  методом). **Step 4:** PASS. **Step 5: Commit** — «Telegram: тонкий клиент Bot API без утечки токена».

### Task 5: Опрос обновлений

**Files:**
- Create: `services/telegram/internal/poller/poller.go`, `poller_test.go`
- Modify: `services/telegram/main.go` (запуск опроса при непустом токене)

**Interfaces:**
- Consumes: `botapi.Client`, `store.Store` (`Offset`, `Handled`, `MarkHandled`).
- Produces: `type Handler func(ctx context.Context, u botapi.Update) error`;
  `poller.New(api *botapi.Client, st *store.Store, h Handler, log *slog.Logger) *Poller`; `(*Poller).Run(ctx) error`.
  Перед первым кругом — `getWebhookInfo`: задан `url` → журнал «у бота задан webhook» и ожидание 60 с с повтором (не
  `deleteWebhook`). Метрики: `cord_telegram_updates_total{kind}`, `cord_telegram_poll_errors_total{reason}`
  (`conflict`, `retry_after`, `network`, `api`), `cord_telegram_polling` (0/1).

- [ ] **Step 1: Тесты** (фальшивый Bot API на httptest + тестовая база): `TestHandlesEachUpdateOnce` (выдача
  `[{update_id:5},{6}]` → обработчик вызван для 5 и 6 по разу, следующий `getUpdates` с `offset:7`);
  `TestNoSecondRunAfterCrash` (опрос отметил `5` и «упал» посреди обработчика — заново получив `5` после перезапуска,
  обработчик не вызывается: отметка идёт до вызова); `TestConflictWaitsAndRetries` (первый ответ
  `409 Conflict: terminated by other getUpdates request` → пауза ≥ 5 с по часам теста, затем обычный круг, процесс
  жив); `TestHandlerErrorDoesNotStopPolling` (обработчик вернул ошибку на 5 → 5 отмечен обработанным, журнал без
  текста сообщения, 6 обработан); `TestWebhookSetBlocksPolling`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (часы — через внедряемую функцию `sleep`, чтобы тесты не ждали).
  Ошибка обработчика не повторяется бесконечно: обновление отмечается обработанным, в журнал — тип и `update_id`.
- [ ] **Step 4:** PASS. **Step 5: Commit** — «Telegram: длинный опрос с учётом обновлений и конфликтом опросов».

### Task 6: Оформление бота

**Files:**
- Create: `services/telegram/internal/profile/profile.go`, `profile_test.go`,
  `services/telegram/internal/profile/assets/avatar.jpg` (JPG 640×640 из `/opt/assets/cord-bot-avatar.svg`:
  `uv run --with resvg-py --with pillow python -I` со скриптом вне репозитория; Telegram принимает фото профиля
  только JPG — `InputProfilePhotoStatic`)
- Modify: `services/telegram/main.go` (применить после подключения к базе, до опроса; отказ не блокирует опрос)

**Interfaces:**
- Consumes: `botapi.Client.Call/Upload`, `store.State/SetState`.
- Produces: `profile.Desired(miniAppURL string) []profile.Request` (`type Request struct{ Method string; Params any; Files map[string]botapi.File }`);
  `profile.Apply(ctx, api, st, reqs) error` — отметки **по каждому запросу**: `bot_state['profile']` — словарь
  «ключ запроса (метод + язык) → SHA-256 канонического JSON его параметров (байты фото — их SHA-256)»; шлются только
  изменившиеся (правка текста не перезаливает фото — Telegram копит историю фото); отказ — выход, отметки уже
  прошедших запросов сохраняются.

Запросы (в этом порядке, тексты — точно):
1. `setMyName {name:"Cord"}`.
2. `setMyDescription {description: D_RU, language_code:"ru"}` и без `language_code` — `D_EN`, где
   `D_RU` = «Cord — видеовстречи, игры и кино прямо в Telegram. Добавьте бота в беседу — у неё появится своя встреча, а в
   группе с темами своя встреча будет у каждой темы. Кнопка «Открыть Cord» открывает её на весь экран, без регистрации.»;
   `D_EN` = “Cord — video meetings, games and movies right in Telegram. Add the bot to a group and it gets its own
   meeting; in a group with topics, every topic gets one. The “Open Cord” button opens it full screen, no sign-up.”
3. `setMyShortDescription` — ru: «Видеовстречи, игры и кино прямо в беседах Telegram.»; без языка: “Video meetings,
   games and movies right in Telegram chats.”
4. `deleteMyCommands {}` и `deleteMyCommands {language_code:"ru"}` (команд на этом шаге нет; `/cord` — шаг 2).
5. `setChatMenuButton {menu_button:{type:"web_app",text:"Cord",web_app:{url: miniAppURL}}}`.
6. `setMyDefaultAdministratorRights {for_channels:false, rights:{is_anonymous:false, can_manage_chat:true,
   can_pin_messages:true, can_manage_topics:true}}` (прочие права — `false`, перечислить явно, как в
   `services/cord_services/telegram.py:189-206`).
7. `setMySettings {can_join_groups:true, can_read_all_group_messages:false, supports_inline_queries:false,
   supports_guest_queries:false}`.
8. `setMyProfilePhoto` (multipart: `photo={"type":"static","photo":"attach://avatar"}`, файл `avatar` = `avatar.jpg`).

- [ ] **Step 1: Тесты** (фальшивый Bot API + база): `TestAppliesOnceThenSkips` (первый `Apply` — 11 вызовов, второй —
  0); `TestChangedTextReappliesOnlyIt` (сменили `D_RU` → ровно один вызов `setMyDescription` с `language_code:"ru"`,
  `setMyProfilePhoto` не вызван); `TestRateLimitedStopsTheRound` (`setMyName` → 429 `retry_after 3600` → `Apply`
  возвращает ошибку, отметки `setMyName` нет, последующие методы этого круга не вызваны);
  `TestAvatarIsJPEG640` (встроенный файл начинается с `FF D8 FF`, размер 640×640 через `image/jpeg.DecodeConfig`);
  `TestDescriptionsFitLimits` (описания ≤ 512, короткие ≤ 120 рун).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; в `main.go` — `Apply`, при ошибке повтор не раньше чем через час
  (таймер), опрос стартует сразу.
- [ ] **Step 4:** PASS. **Step 5: Commit** — «Telegram: оформление бота — имя, описания, меню, права, фото».

### Task 7: Проверяющие: вход в беседы и `/start` в личке

**Files:**
- Create: `services/telegram/internal/gate/gate.go`, `gate_test.go`, `services/telegram/internal/router/router.go`,
  `router_test.go`
- Modify: `services/telegram/main.go` (обработчик опроса = `router.Handle`)

**Interfaces:**
- Consumes: `config.Config.Testers/Public/MiniAppURL`, `botapi.Client`.
- Produces: `gate.Allowed(cfg config.Config, userID int64) bool` (`Public || Testers[userID]`);
  `router.New(api *botapi.Client, cfg config.Config, support router.CallbackHandler, log *slog.Logger) *Router`;
  `(*Router).Handle(ctx, u botapi.Update) error`; `type CallbackHandler func(ctx, *botapi.CallbackQuery) error` (задача 8).
- Язык: `user.language_code` начинается с `ru`, `uk`, `be`, `kk` → русский, иначе английский.

Поведение:
- `my_chat_member`, чат `group`/`supergroup`/`channel`, бот был вне беседы и стал в ней (Ruling 12: «в беседе» —
  `creator`/`administrator`/`member` или `restricted` с `is_member`; вход = `!inChat(old) && inChat(new)`) (бота добавили): `gate.Allowed(from.id)` → ничего (шаг 2 заведёт беседу); иначе `sendMessage` «Cord в Telegram скоро.
  Пока бот работает только у проверяющих — загляните чуть позже.» / “Cord in Telegram is coming soon. For now the bot
  works only for testers — check back a bit later.” (для канала — без сообщения) и `leaveChat`.
- `message` в личке с текстом `/start` (с параметром или без): разрешён → «Cord — встречи, игры и кино прямо в Telegram.
  Добавьте бота в беседу, и у неё появится своя встреча.» / “Cord — meetings, games and movies right in Telegram. Add
  the bot to a group and it gets its own meeting.” с кнопкой `{text:"Открыть Cord" / "Open Cord",
  web_app:{url: MiniAppURL}}`; не разрешён → «Cord в Telegram скоро — загляните чуть позже.» / “Cord in Telegram is
  coming soon — check back a bit later.” без кнопок.
- `callback_query` с данными `support:…` → `CallbackHandler`; прочие — `answerCallbackQuery` без текста.
- Остальное — молча (ни ответов, ни журнала текста сообщений).

- [ ] **Step 1: Тесты**: `TestNonTesterAddsBotBotLeaves` (вызовы `sendMessage` с русским текстом при
  `language_code:"ru"` и `leaveChat`); `TestTesterAddsBotBotStaysSilent` (0 вызовов); `TestPublicLetsEveryoneIn`;
  `TestChannelLeaveWithoutMessage`; `TestStartForTesterHasWebAppButton` (кнопка `web_app.url ==
  "https://cord.online/tg"`); `TestStartForOthersHasNoButtons`; `TestEnglishForOtherLanguages` (`language_code:"de"`);
  `TestBotWasRemovedIsIgnored` (новый статус `left` → 0 вызовов); `TestGroupTextIsIgnored`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: проверяющие — вход в
  беседы и приветствие в личке».

### Task 8: Пересылка обращений поддержки

**Files:**
- Create: `services/telegram/internal/support/relay.go`, `relay_test.go`
- Modify: `services/telegram/main.go` (круг раз в 20 с; обработчик кнопок — в `router.New`)

**Interfaces:**
- Consumes: `core.Client` (`GET /internal/support/outbox` → `[]{id, chat, text}`; `POST /internal/support/{id}/sent`;
  `PUT /internal/support/{id}/status {status:"OPEN"|"DONE", chat}` → `{number, …}`), `botapi.Client`.
- Produces: `support.NewRelay(core *core.Client, api *botapi.Client, now func() time.Time) *Relay`;
  `(*Relay).Deliver(ctx) (int, error)`; `(*Relay).Run(ctx)`; `support.Callback(core, api) router.CallbackHandler`.
- Кнопки: `[{text:"В работу", callback_data:"support:<id>:open"}, {text:"Решено", callback_data:"support:<id>:done"}]`,
  выбранная — с «✓ » в начале; разбор `^support:([0-9a-f-]{36}):(open|done)$`; ответ на нажатие —
  `answerCallbackQuery` всегда (текст «Обращение <number>: в работе|решено» или «Статус обращения меняется только в
  чате поддержки» при 403 ядра).

- [ ] **Step 1: Тесты** — перенести смысл `services/tests/test_support.py` (19 тестов) в Go: один отказ Telegram не
  задерживает остальные обращения; отсрочка 300 → 600 → … → 3600 с и не растёт дальше; отправленное, но не отмеченное
  в ядре не отправляется второй раз; ядро недоступно — ошибка наружу, круг через 300 с; журнал без текста обращения и
  отказа; нажатие кнопки: 200 ядра → `editMessageReplyMarkup` с «✓ Решено» и `answerCallbackQuery`; 403 ядра → только
  `answerCallbackQuery` с текстом про чат поддержки; чужие данные кнопки → `answerCallbackQuery` без текста.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: пересылка обращений
  поддержки владельцу — в новой службе».

### Task 9: Прежний бот — стереть из службы Python

**Files:**
- Delete: `services/cord_services/telegram.py`, `services/tests/test_telegram_webapp.py`
- Create: `services/cord_services/refusal.py` (класс `Refusal` из `webapp.py` дословно, с его докстрингом)
- Delete: `services/cord_services/webapp.py` (после переноса `Refusal`)
- Modify: импорты `Refusal` (`sources.py`, `yandex.py`, `app.py`, `cinema/reach.py`, `cinema/providers/ivi.py`,
  тесты `test_music_reach.py`, `test_cinema_ivi.py`, `test_reliability.py`, `test_cinema_reach.py`) →
  `from .refusal import Refusal`; `services/cord_services/app.py` — убрать: запуск бота и `SupportRelay`, параметры
  `telegram_enabled`/`webapp`, `catalog.telegram`, маршруты `/rooms/{id}/telegram*`, `/telegram/webapp/enter`,
  `/claims/preview`, `/claims/redeem` (их «web-host» выдавал только прежний бот), `"telegram"` из `MUSIC_SOURCES`;
  `services/cord_services/support.py` — удалить (живёт в Go); `services/cord_services/metrics.py` — убрать
  `cord_telegram_connected`; `services/cord_services/store.py` — убрать методы `telegram_link*`, `bindings`, `claims`
  (таблицы в SQLite остаются — не трогаем данные); `services/cord_services/core.py` — убрать `"telegram.link"` из
  карты действий; тесты `test_services.py`, `test_support.py` (удалить), `test_metrics.py` — убрать сценарии бота;
  `infra/monitoring/*` — правила/панели на `cord_telegram_connected` заменить на `cord_telegram_polling` (метрика задачи 5,
  её собирает тот же сборщик — добавить цель `127.0.0.1:18400`); `contracts/errors.json` — `python3
  scripts/errors_registry.py` (коды `TELEGRAM_*` уходят); `scripts/configure.mjs:371-385` — убрать запасной путь к
  `CORD_MEET_TELEGRAM_BOT_TOKEN` и чтение `.local/telegram.env` для оповещений (у них свой токен).

- [ ] **Step 1:** перенести `Refusal`, поправить импорты; `python3 -m pytest services/tests -q` (как в CI для службы) —
  PASS до удаления (точка отсчёта).
- [ ] **Step 2:** удалить код и тесты прежнего бота по списку; `grep -rn "telegram\|webapp" services/cord_services`
  — остаются только `keys.ACTOR` (формула общая) и упоминания в комментариях о музыке-источнике, если есть (убрать).
- [ ] **Step 3:** `python3 -m pytest services/tests -q` — PASS; `python3 scripts/errors_registry.py && python3
  scripts/errors_registry.py --check` — PASS; `node scripts/i18n/check.mjs` — PASS (переводы кодов `TELEGRAM_*`
  удалить из каталога, если проверка их ловит); `grep -rn cord_telegram_connected infra` — пусто.
- [ ] **Step 4: Commit** — «Службы: прежний бот cord_meet_bot стёрт — команды, Mini App E09, привязки, поддержка
  переехала в cord-telegram».

### Task 10: Веб — снять ветки прежнего бота

**Files:**
- Delete: `web/src/ui/TelegramGroup.tsx`, `web/src/ui/telegram-group.test.tsx`
- Modify: `web/src/ui/IntegrationShelf.tsx` (Telegram — всегда «Скоро» до шага 4; убрать `telegramNote`,
  `canLinkTelegram`), `web/src/ui/Services.tsx` (ветка открытия `TelegramGroup`), `web/src/core/invitation.ts`
  (вид `{kind:'telegram'}`), `web/src/ui/Prejoin.tsx` (ветка `destination.kind === 'telegram'` и запросы
  `/claims/*`), `web/src/core/services.ts` (тип каталога: `telegram` — необязательное и неиспользуемое поле — удалить;
  `MusicSource` оставить с `'telegram'` — старые треки в очередях показываются как раньше), `web/src/ui/music-playback.ts`
  (`MUSIC_SOURCES` без `'telegram'`), тексты i18n прежнего бота (`cord-i18n`), связанные тесты.
- Не трогать: `web/src/telegram/*` (SDK, тема, отступы — основа нового Mini App, шаг 3).

- [ ] **Step 1:** `grep -rn "TelegramGroup\|telegram.link\|claims/preview\|claims/redeem\|kind: 'telegram'" web/src web/e2e`
  — список мест; поправить.
- [ ] **Step 2:** `cd web && npx tsc -p . --noEmit && npx vitest run` — PASS; `node ../scripts/i18n/check.mjs` — PASS;
  e2e `web/e2e/settings-accounts.spec.ts:87` (ожидает «Скоро» у Telegram) — без изменений проходит по смыслу.
- [ ] **Step 3: Commit** — «Веб: ветки прежнего бота сняты — Telegram в витрине «Скоро» до новой привязки».

### Task 11: Compose, переменные, выкатка

**Files:**
- Modify: `compose.yaml` — служба `telegram`: `build: {context: ., dockerfile: services/telegram/Dockerfile}`,
  `network_mode: host`, `env_file: [.env, {path: .local/telegram-online.env, required: false}]`,
  `restart: unless-stopped`, `read_only: true`, `mem_limit: 128m`, `pids_limit: 64`, `cap_drop: [ALL]`,
  `security_opt: ['no-new-privileges:true']`, `stop_grace_period: 20s`, `depends_on: {postgres: {condition:
  service_healthy}, core: {condition: service_healthy}}`, `healthcheck: [CMD, /cord-telegram, healthcheck]`;
  комментарий над блоком — как у `insight` (зачем, что слушает, откуда секреты). У `services` убрать
  `.local/telegram.env` из `env_file`.
- Modify: `infra/monitoring` — цель сбора `127.0.0.1:18400` (если сборщик перечисляет цели явно).
- Modify: `backlog/OWNER-ACTIONS.md` — пункты §12 спеки (главный Mini App и заставка, взгляд на эмодзи, Login Widget к
  шагу 6); `backlog/journal/2026-12-08-telegram-step1.md` — журнал шага.
- Вне репозитория (при выкатке): `.env` — `SUPPORT_TELEGRAM_CHAT_ID=<Telegram id владельца>`; `.local/telegram-online.env` — `TELEGRAM_TESTERS=<он же>` (ядро читает
  `stream.support.notify-telegram-chat`).

- [ ] **Step 1:** `docker compose config -q` — без ошибок; `docker compose build telegram` — успешно.
- [ ] **Step 2: Прощание прежнего бота** (одноразовый скрипт в scratchpad, токен из `.local/telegram.env` в
  переменную, не печатать): `setMyDescription` «Cord переехал: @cord_online_bot» (и `language_code:"ru"`),
  `setMyShortDescription` то же, `deleteMyCommands`, `setChatMenuButton {menu_button:{type:"default"}}`, одно
  сообщение в его единственную беседу (`bindings` на продукте) — «Cord переехал в @cord_online_bot. Этот бот больше не
  работает.»; проверка `getMyDescription`.
- [ ] **Step 3: Выкатка** — `backlog/bin/active-meetings.sh` → 0 встреч, иначе ждать; из `/opt/ModernStreamingSystem`
  после слияния ветки: `docker compose up -d --build telegram services` и `docker compose up -d core` (новая
  переменная ядра); затем `rm .local/telegram.env`.
- [ ] **Step 4: Живая проверка** —
  `docker compose ps telegram` → healthy; `curl -s 127.0.0.1:18400/health` → `{"status":"UP"}`;
  `curl -s 127.0.0.1:18400/metrics | grep cord_telegram_polling` → `1`; Bot API (скрипт из scratchpad):
  `getMyName` = «Cord», `getMyDescription(language_code=ru)` = `D_RU`, `getChatMenuButton` = web_app «Cord»,
  фото профиля есть (`getUserProfilePhotos` бота ≥ 1); служба Python здорова и без бота
  (`curl -s 127.0.0.1:18100/api/v1/services/catalog` — без `telegram`, `sources` без `telegram`); владелец пишет
  `/start` — приходит приветствие с кнопкой; тестовое обращение в поддержку с сайта (тема «Другое», текст «Проверка
  доставки, шаг 1 Telegram») доходит до владельца с кнопками, «Решено» меняет статус в «Активности».
- [ ] **Step 5: Commit** (журнал, OWNER-ACTIONS) и слияние `feat/telegram-online` → `main` перемоткой.
