# Telegram, шаг 3: вход во встречу беседы из Mini App — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** человек открывает дверь беседы → Mini App проверяет его через службу → есть встреча — он сразу во встрече
(тот же участник с любого устройства, создатель — создатель); нет встречи — админ создаёт её в один шаг, участник
видит «встречи пока нет». Встреча беседы закрыта местом (посторонний по коду не войдёт) и не удаляется, пока привязана.

**Architecture:** ядро получает «участника по личности» (таблица `room_identities`, флаги комнаты `placeLocked` и
`pinnedAt`, внутренние вызовы `/internal/telegram/*` с ключом службы). Служба `services/telegram` проверяет `initData`,
выдаёт подписанную сессию, проверяет членство (`getChatMember`), хранит личность человека и привязку места к встрече,
входит в ядро от имени личности и отдаёт браузеру только пропуск (`Admission`). Шлюз ведёт `/api/v1/telegram/*` в
службу. Веб: новый поток Mini App (`web/src/telegram/`) и режим встречи без профиля устройства.

**Tech Stack:** Java 25 / Spring (ядро), Flyway, Go 1.26 (служба), React 19 / TS (веб), Caddy.

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§4, §5, §6, §7.2, §7.3, §7.10, §8, §10, §11).

## Global Constraints

- Ограничения шагов 1–2 (`docs/superpowers/plans/2026-12-08-telegram-step1-service.md`,
  `…-telegram-step2-places.md`): по-русски, автор коммитов Claude + `Co-Authored-By: Claude Opus 5.5
  <noreply@anthropic.com>`, секреты/`initData`/личность/пропуск не в журнале, номера людей не в репозитории,
  применённые миграции не править.
- Ядро — по скиллу `cord-server-tests` (Maven в контейнере, `fmt:format` перед тестами, CI — `fmt:check verify`);
  новые поля `RoomState` — `@JsonInclude(NON_NULL)` (откат на старый образ читает комнату); миграция `V20__…` должна
  работать и на H2 (`MODE=PostgreSQL`). Контракты — только `backlog/bin/gen-contracts.sh`; реестр ошибок —
  `python3 scripts/errors_registry.py`; тексты веба — каталог i18n, 8 языков (скилл `cord-i18n`).
- Ядро хранит не личность, а `Secrets.hash("identity:" + личность)`; служба хранит личность (32 байта `crypto/rand`,
  base64url) у человека в своей схеме.
- Членство в беседе — допуск: вход личностью обходит лобби (`approvalRequired`) и «щит».
- Mini App не шлёт `X-Cord-Profile` при входе во встречу беседы и не пишет «недавние» и избранное устройства.
- Микрофон и камера при входе из Mini App выключены (§7.2).
- Выкатка — только без идущих встреч; ядро собирается долго — в фоне.

## Review Focus

1. **Пересланная дверь у не-участника** → служба отвечает `TG_NOT_MEMBER` без названия встречи; ядро не знает о
   попытке — тест в задаче 5 (`TestEnterNotMember`).
2. **Посторонний с кодом встречи беседы** → ядро отвечает как на неверный код (не раскрывает, что встреча есть) —
   тест в задаче 3 (`placeLockedCodeLooksInvalid`).
3. **Тот же человек открывает Mini App на втором устройстве** → тот же участник, первое устройство получает
   «сеанс заменён», создатель остаётся создателем — тест в задаче 2 (`identityReentersSameMember`).
4. **`initData` старше часа или подделана** → `TG_INIT_DATA`, без входа — тест в задаче 4 (эталонная строка).
5. **Привязанная встреча пустует неделю** → не удаляется; отвязанная — живёт ещё 7 дней (а не удаляется сразу) —
   тест в задаче 1 (`pinnedRoomSurvivesRetention`, `unpinnedTelegramRoomKeepsSevenDays`).

---

### Task 1: Ядро — хранение личностей и флаги комнаты

**Files:**
- Create: `server/src/main/resources/db/migration/V20__room_identities.sql`,
  `server/src/main/java/dev/mikki/stream/api/TelegramController.java` (только `PUT /internal/telegram/rooms/{id}/flags`
  в этой задаче), тест `server/src/test/java/dev/mikki/stream/TelegramRoomsTest.java`
- Modify: `room/RoomState.java` (+`Boolean placeLocked`, `Long pinnedAt`, `NON_NULL`), `room/Lifecycle.java:493-517`
  (закреплённую не удалять), `room/RoomRepository.java:100-106` (`saved` учитывает `room_identities`),
  `api/ServiceController.java` (`Info` + `placeLocked`, `pinned`)

**Interfaces:**
- `V20`: `room_identities(identity_hash VARCHAR(64), room_id VARCHAR(36) REFERENCES rooms(id) ON DELETE CASCADE,
  member_id VARCHAR(36) NOT NULL, linked_at BIGINT NOT NULL, entered_at BIGINT NOT NULL, PRIMARY KEY(identity_hash,
  room_id))`, индекс `(room_id)`.
- `PUT /internal/telegram/rooms/{id}/flags` `{placeLocked: boolean, pinned: boolean}` → 204; `pinned:true` ставит
  `pinnedAt=now` (повтор не сдвигает), `false` — `null`; несуществующая комната → 404; охрана — как `/internal/services`.
- `Lifecycle`: комнату с `pinnedAt != null` не удалять по сроку; `saved()` = есть строки в `favorites` **или** в
  `room_identities` (снятая с места встреча Telegram живёт 7 дней от `lastSeenAt`, а не удаляется сразу).

- [ ] **Step 1: Тесты**: `flagsRoundTrip` (флаги видны в `GET /internal/services/{id}`); `flagsNeedServiceKey` (без
  ключа — 403/401 как у соседей); `pinnedRoomSurvivesRetention` (закреплённая, пустая, `lastSeenAt` 30 дней назад —
  после прохода `Lifecycle` жива); `unpinnedTelegramRoomKeepsSevenDays` (есть строка `room_identities`, флаг снят —
  удаляется только после 7 дней); `oldImageReadsRoom` (JSON без новых полей читается; с полями — поля `NON_NULL`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (`-Dtest=TelegramRoomsTest,…` и затронутые).
- [ ] **Step 5: Commit** — «Ядро: личности во встрече и флаги «закрыта местом» и «закреплена»».

### Task 2: Ядро — создание и вход личностью

**Files:**
- Modify: `api/TelegramController.java`, `room/RoomService.java` (`reopen` вынести из `:473-496`; `returnMember`
  переписывает `room_identities.member_id` как `favorites` `:546-550`; новый вход личностью), `api/ClientAddress.java`
  (`X-Real-IP` верить при ключе службы), `api/BlockGuard.java:75-77` (охранять `/internal/telegram/`),
  `api/Entries.java:85` (клиент `telegram` и по `X-Cord-Client: telegram`), `contracts/insight.md:86` (дверь
  `telegram`), тест `TelegramRoomsTest.java`

**Interfaces:**
- `POST /internal/telegram/rooms` `{commandId, identity, title≤80, name≤40, leave?}` + заголовки `X-Real-IP`,
  `X-Cord-Client` → `Admission` (как `POST /api/v1/rooms`): `approvalRequired=false`, `placeLocked=true`,
  `pinnedAt=now`, строка `room_identities` для участника-создателя; T52 и пределы — по хэшу личности как профилю
  (`Entrant.profileHash`) и по адресу из `X-Real-IP`.
- `POST /internal/telegram/rooms/{id}/enter` `{commandId, identity, name≤40, leave?, admit: boolean}` → `Admission`:
  строка есть и участник не удалён окончательно → `returnMember` (тот же участник, `owner` сохраняется; закрытая
  встреча открывается через `reopen`); строки нет и `admit` → новый участник сразу допущен (как служебный `:790-794`,
  без лобби и «щита») + строка; иначе `403 IDENTITY_UNKNOWN`. Повтор с тем же `commandId` — тот же ответ.
- Отказ T52 — `409 ALREADY_IN_MEETING{roomId,title}` как у обычного входа.

- [ ] **Step 1: Тесты**: `createByIdentity` (создатель — `owner`, `placeLocked`, `pinned`, строка есть);
  `identityReentersSameMember` (второй вход той же личностью — тот же `participantId`, прежний пропуск →
  `SESSION_REPLACED`, `owner` сохранён); `admitBypassesLobby` (у встречи `approvalRequired=true` — вход личностью сразу
  допущен); `unknownIdentityWithoutAdmit` (403 `IDENTITY_UNKNOWN`); `enterReopensClosedRoom`; `oneMeetingPerIdentity`
  (в другой встрече — 409 `ALREADY_IN_MEETING`, с `leave` — переход); `realIpOnlyWithServiceKey` (без ключа `X-Real-IP`
  не влияет на пределы); `sameCommandIdSameAdmission`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (+ `MeetingLimitsTest`, `AbuseLimitsTest`,
  `ServerAccessTest`, `FavoriteOrderPostgresTest`). **Step 5: Commit** — «Ядро: создание и вход личностью Telegram».

### Task 3: Ядро — встреча закрыта местом

**Files:**
- Modify: `room/RoomService.java` (`placeGate` в `join` `:672-677`, `joinCode` `:354`, `returnMember`),
  `contracts/errors.json` (через `scripts/errors_registry.py`), каталоги i18n веба (8 языков, ключ кода
  `TELEGRAM_ONLY`), контракты (`backlog/bin/gen-contracts.sh`, если снимок/ответы изменились), тест

**Interfaces:**
- При `placeLocked`: `join` по приглашению → `403 TELEGRAM_ONLY` («Эта встреча открывается из беседы Telegram»);
  `joinCode` → тот же ответ, что на неверный код (`CODE_INVALID` — не раскрывать существование); `returnMember` (возврат
  и избранное) → `403 TELEGRAM_ONLY`, кроме участника-создателя и входов службы.

- [ ] **Step 1: Тесты**: `placeLockedInviteRefused`, `placeLockedCodeLooksInvalid` (ответ побайтно как у неверного
  кода), `placeLockedFavoriteRefusedExceptOwner`, `unlockedRoomUnchanged`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; `errors_registry.py`, перевод `TELEGRAM_ONLY` во все 8 каталогов,
  `gen-contracts.sh` при изменении контрактов. **Step 4:** PASS + проверки i18n (`node scripts/i18n/check.mjs` и прочие
  из CI). **Step 5: Commit** — «Ядро: встреча беседы закрыта для входа по коду и ссылке».

### Task 4: Служба — `initData`, сессия, личность, привязки, API и шлюз

**Files:**
- Create: `services/telegram/internal/webapp/initdata.go` (+тест), `session.go` (+тест), `membership.go` (+тест),
  `services/telegram/internal/store/migrations/0005_identities_bindings.sql`, `services/telegram/internal/api/api.go`
  (маршрутизатор `/api/v1/telegram/*` на сервере службы), тесты
- Modify: `services/telegram/internal/core/core.go` (вариант `Do` с заголовками `X-Real-IP`, `X-Cord-Client`),
  `services/telegram/main.go` (маршруты), `infra/Caddyfile` (маршрут `@telegram_api path /api/v1/telegram/*` выше
  `@api`: `reverse_proxy 127.0.0.1:18400 { header_up X-Internal-Secret {$INTERNAL_SECRET}; header_up X-Real-IP
  {remote_host}; header_up -X-Service-Secret; header_up -X-Cord-Actor }`, `request_body max_size 64KB`),
  `infra/csp-check.sh`/тест шлюза при наличии

**Interfaces:**
- `webapp.VerifyInitData(raw, botToken string, now time.Time) (InitData, error)` — HMAC по
  https://core.telegram.org/bots/webapps (ключ `HMAC_SHA256("WebAppData", token)`, `hash` исключить, `signature`
  оставить в строке, пары по ключу через `\n`, сравнение за постоянное время), повтор ключа — ошибка, `auth_date` не
  старше 3600 с и не из будущего больше 60 с; `InitData{User{ID, FirstName, LastName, Username, LanguageCode,
  PhotoURL}; StartParam; ChatType; ChatInstance}`. Эталон — тест прежней службы Python (`git show
  8eba5c70:services/tests/test_telegram_webapp.py`, токен `5768337691:…`, `hash=c501b71e…`).
- Сессия: `webapp.Sign(key, Session{UserID, PlaceID, Exp}) string` / `Verify(key, token, now) (Session, error)` — ключ
  HKDF `telegram-session` из `INTERNAL_SECRET` (`keys.Derive`), срок 12 ч, base64url; в браузере — только в памяти.
- Членство: `Memberships.Check(ctx, chatID, userID, fresh bool) (Role, error)` — `getChatMember`; `creator`,
  `administrator` → `admin`; `member`, `restricted`+`is_member` → `member`; иначе `none`; кэш 5 мин (в памяти, ≤ 4096),
  `fresh` — без кэша (для действий админа).
- `0005`: `people.identity bytea UNIQUE` (заводится при первой сессии), `bindings(id bigserial PK, place_id text NOT
  NULL, room_id text NOT NULL, method text NOT NULL, bound_by bigint NOT NULL, bound_at timestamptz NOT NULL DEFAULT
  now(), revoked_at timestamptz, revoke_reason text)`, уникальный частичный индекс `(place_id) WHERE revoked_at IS NULL`.
- Шлюз → служба: `X-Real-IP` служба принимает только при `X-Internal-Secret` = `INTERNAL_SECRET` (иначе адрес — пустой).
- Отказы API — `{code, detail}` с кодами `TG_INIT_DATA` (401), `TG_SESSION` (401), `TG_NOT_MEMBER` (403), `TG_NOT_ADMIN`
  (403), `TG_PLACE_UNKNOWN` (404), `TG_PLACE_GONE` (410), `TG_NO_MEETING` (404), `TG_ALREADY_BOUND` (409),
  `TG_MEETING_GONE` (410), `TG_RATE_LIMIT` (429, `Retry-After`), `TG_OFF` (503 — бот не настроен).

- [ ] **Step 1: Тесты**: `TestInitDataReferenceVector`, `TestInitDataTamperedField`, `TestInitDataDuplicateKey`,
  `TestInitDataStale`/`Future`, `TestInitDataSignatureKept`; `TestSessionRoundTrip`, `TestSessionExpired`,
  `TestSessionForged`; `TestMembershipRoles`, `TestMembershipCache` (второй вызов без `getChatMember`, `fresh` — с
  ним); `TestRealIPOnlyWithInternalSecret`; миграция 0005 (`TestTwoMigratorsAtOnce` проходит; частичный индекс —
  вторая активная привязка места отвергается).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (маршрутизатор с заглушками обработчиков задачи 5 — 501).
  **Step 4:** PASS; `caddy validate`/тест шлюза, если есть. **Step 5: Commit** — «Telegram: initData, сессия,
  членство, личности и привязки; шлюз ведёт /api/v1/telegram».

### Task 5: Служба — сессия, вход и создание встречи

**Files:**
- Create: `services/telegram/internal/api/handlers.go`, `handlers_test.go`
- Modify: `services/telegram/internal/places/doors.go` (текст двери с встречей), `internal/store` (привязки, личность)

**Interfaces:**
- `POST /api/v1/telegram/app/session` (`Authorization: tma <initData>`): проверка → место по `StartParam` (нет —
  `{place:null}`: открыт из лички, экран «откройте из беседы») → беседа учтена и `active` (иначе `TG_PLACE_UNKNOWN`/
  `TG_PLACE_GONE`) → членство (`none` → `TG_NOT_MEMBER`, без названий) → личность человека (завести/прочитать, имя и
  @username обновить) → ответ `{session, user:{name, language}, place:{id, chatTitle, topicName}, role,
  meeting:{roomId, title}|null}`. Пределы: 30 сессий на человека за 10 мин.
- `POST /api/v1/telegram/app/enter` (`Authorization: Session <токен>`): членство (кэш) → активная привязка (нет →
  `TG_NO_MEETING`) → ядро `enter` с `admit:true`, `name` = имя и фамилия до 40, `X-Real-IP`, `X-Cord-Client: telegram`,
  `leave` из тела → ответ ядра `Admission` как есть; ядро 404 → привязка снимается (`room_gone`), дверь «встречи нет»,
  `TG_MEETING_GONE`; 409 `ALREADY_IN_MEETING` — пробросить (`code`, `roomId`, `title`). Пределы: 20 входов за 10 мин.
- `POST /api/v1/telegram/app/places/current/meeting` `{title?}` (админ, членство `fresh`): привязки нет (иначе
  `TG_ALREADY_BOUND`) → ядро `rooms` (создатель — личность админа, `title` = из тела или имя темы/беседы, до 80) →
  привязка (`method=created`) → дверь места правится на текст с встречей → ответ `Admission` (админ сразу во встрече).
  Пределы: 5 созданий на человека в час, 10 на беседу в час.
- Текст двери с встречей (точно): RU «Встреча «{title}». Кнопка ниже открывает её прямо в Telegram, на весь экран.» /
  EN “Meeting “{title}”. The button below opens it right in Telegram, full screen.”; без встречи — текст шага 2.
  Правка двери — `editMessageText` с той же кнопкой; пауза и «потерянная дверь» шага 2 соблюдаются.
- Журнал: только вид действия, код отказа, номер места; ни `initData`, ни сессии, ни личности, ни пропуска.

- [ ] **Step 1: Тесты** (фальшивые Bot API и ядро, база): `TestSessionFromDoor` (поля ответа), `TestSessionPrivate`
  (`place:null`), `TestSessionUnknownPlace`, `TestEnterNotMember` (без названия встречи в ответе),
  `TestEnterBound` (запрос к ядру — тело и заголовки точно; ответ — `Admission` ядра), `TestEnterMeetingGone`
  (привязка снята, дверь поправлена), `TestEnterAlreadyInMeeting` (409 с `roomId`), `TestCreateByAdmin` (ядро
  `rooms`, привязка, правка двери), `TestCreateByMemberRefused` (`TG_NOT_ADMIN`), `TestCreateTwiceAlreadyBound`,
  `TestRateLimits`, `TestNoSecretsInLog` (initData, сессия, личность, пропуск — не в журнале).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Telegram: сессия Mini App,
  вход во встречу беседы и создание встречи админом».

### Task 6: Веб — поток Mini App и встреча без профиля устройства

**Files:**
- Modify/Create: `web/src/telegram/TelegramApp.tsx` и экраны рядом (`Place.tsx` — «Создать встречу» / «Встречи пока
  нет», `Errors.tsx`), `web/src/telegram/api.ts` (клиент службы: `session`, `enter`, `createMeeting`; токен в памяти),
  `web/src/core/meeting.ts` и/или `web/src/api/client.ts` (режим «встреча беседы»: без `X-Cord-Profile` при возврате —
  возврат через службу `enter`; без «недавних»; без звёздочки избранного), i18n (8 языков), тесты рядом,
  `web/scripts/tg-shots.mjs` (кадры новых экранов)

**Interfaces:**
- Поток: `initData` → `session` → `meeting` есть → `enter` → `new Meeting(admission, {micOn:false, cameraOn:false,
  …}, {mode:'telegram', rejoin: () => api.enter(…)})` → `MeetingView`; `meeting:null` + `role:'admin'` → экран
  «У беседы/темы «…» пока нет встречи» с полем названия (по умолчанию — тема/беседа) и кнопкой «Создать встречу» →
  `createMeeting` → встреча; `role:'member'` → «Встречи пока нет. Её создаёт администратор беседы»; `place:null` →
  экран «Откройте Cord из беседы» (существующий `Outside`, текст — нынешний); ошибки `TG_*` и `ALREADY_IN_MEETING`
  («Выйти оттуда и войти сюда» → `enter` с `leave`) — экранами, не алертами.
- Дизайн экранов — скиллы `frontend-design` и `superdesign` (от текущего облика `telegram.css`/`Screen`), проверка
  кадрами — `cord-verify-ui` (ночь/день, 390 px).

- [ ] **Step 1: Тесты** (vitest, подменённая служба): поток «есть встреча» (вызовы `session`→`enter`, `Meeting` создан
  с выключенными мик/камерой, профиль устройства не прочитан); «нет встречи, админ» (создание → встреча);
  «нет встречи, участник»; каждая ошибка → свой экран; «уже во встрече» → `leave`; возврат после обрыва идёт через
  `enter`, а не `RoomApi.rejoin` с профилем; «недавние» и избранное не тронуты.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (`tsc -b`, vitest, i18n, prettier, `vite build`,
  кадры). **Step 5: Commit** — «Mini App: вход во встречу беседы, создание встречи, экраны отказов».

### Task 7: Веб — доступ к камере и микрофону в Telegram Web

**Files:**
- Create: `web/src/telegram/media-access.ts`, тест
- Modify: `web/src/telegram/main.tsx` (установка до первого `getUserMedia`)

**Interfaces:**
- Только когда Mini App в iframe (Telegram Web A/K: `window.parent !== window` и нет `TelegramWebviewProxy`):
  `postEvent('web_app_check_media_access', {shim_installed:true})`; события `media_access_checked` (`supported`,
  `camera`, `microphone`: `granted|denied|not_requested|unavailable`, `reload_required`), `media_access_requested`,
  `media_access_changed`; перед `getUserMedia` для `not_requested` — `postEvent('web_app_request_media_access',
  {camera, microphone})` и ждать `media_access_requested`; `denied` → `NotAllowedError`, `unavailable` →
  `NotFoundError`; `reload_required` → `NotAllowedError` и подсказка «перезагрузите Mini App». Поведение — по
  официальному `telegram-web-app.js?65` (переписать своё, не копировать: лицензия не указана). В приложениях
  iOS/Android/Desktop — ничего не менять.

- [ ] **Step 1: Тесты**: не iframe → не установлено; iframe + `supported` → запрос перед `getUserMedia`, ожидание
  ответа, вызов настоящего `getUserMedia`; `denied` → `NotAllowedError` без вызова; `reload_required`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS. **Step 5: Commit** — «Mini App: доступ к камере и
  микрофону в Telegram Web».

### Task 8: Выкатка и живая проверка (контроллер)

- [ ] Финальная проверка ветки → слияние → без встреч: `deploy.sh core` (Flyway V20), `deploy.sh telegram gateway`.
- [ ] Живьём: `/internal/telegram/*` закрыт без ключа; `/api/v1/telegram/app/session` с мусором → `TG_INIT_DATA`.
  Владелец: дверь беседы → «Создать встречу» → он во встрече (микрофон выключен; включить — работает); со второго
  устройства (ПК) той же дверью — тот же участник, создатель; второй человек из беседы входит; посторонний по коду
  встречи — «неверный код»; дверь в беседе показывает «Встреча «…»».
- [ ] Журнал шага и README службы (без SHA и номеров людей).
