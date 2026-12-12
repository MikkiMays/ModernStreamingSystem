# Telegram, шаг 3.1: укрепление после аудита — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** закрыть находки аудита 12.12.2026 по шагам 1–3 до шага 4: вышедший и исключённый не читают встречу беседы,
создатель встречи беседы входит только через службу, один человек не закрывает вход всем, у темы форума появляется
своя дверь, Mini App обновляется по сессии, а не по `initData`, и открывается только из клиента Telegram.

**Architecture:** ядро получает признак «встреча создана для места» (столбец `rooms.place_founded`, V21), одну
проверку для дверей чтения (`RoomService.reader`) и чистку строк сменённых сеансов; двери `/internal/telegram/*`
требуют ключ службы. Служба получает ручку `app/place` по сессии со скользящим сроком, дверь темы, бюджет
`getChatMember`, сроки сервера, миграцию `0007`. Веб: запуск только при мосте Telegram, язык по правилу бота,
обновление по сессии, настройки встречи без того, чего у встречи беседы нет.

**Tech Stack:** Java 25 / Spring, Flyway (ядро); Go 1.26.12 (служба); React 19 / TS (веб); Caddy 2.11.4 (шлюз).

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§4, §6, §7.2, §7.6, §7.10, §8, §10). Объём и
решения шага — разбор аудита `/opt/cord-ops/ledgers/2026-12-12-telegram-audit/triage.md` (раздел «Шаг 3.1»), находки
с доказательствами — `report-security.md` (SEC-*) и `report-correctness.md` (H/M/L) там же. Строки кода в плане — по
`main` 291ddaf8; сдвинулись — сверяться с кодом.

**Вне объёма** (раздел «Перенесено» разбора, не планируется): SEC-008, своя роль Postgres службы, «Вернуть кнопку»,
M8, M9, M10, L6, L13, раздел «Темы», пометки «Telegram»/«гость», освежение зависимостей прочих служб.

## Global Constraints

- Ограничения шагов 1–3 (`docs/superpowers/plans/2026-12-09-telegram-step3-enter.md`, раздел Global Constraints):
  по-русски; секреты, `initData`, сессия, личность и пропуск не в журнале и не в выводе команд; номера людей не в
  репозитории; применённые миграции (Flyway `V1`–`V20`, службы `0001`–`0006`) не править.
- Автор коммитов — `Claude <noreply@anthropic.com>`; в конце сообщения — строка `Co-Authored-By` той модели, что
  исполняет задачу. GitHub заблокирован: worktree — от локального `main`, push нет, CI нет — полные прогоны здесь.
- Не более двух субагентов сразу; задачи 1–2 (доступ в ядре) — Fable, остальные — Opus.
- Ядро — по скиллу `cord-server-tests`: Maven в контейнере, `fmt:format` перед тестами, перед слиянием — полный
  `fmt:check verify` с Testcontainers (в фоне, ~35 мин). Новые поля `RoomState` — `@JsonInclude(NON_NULL)`; миграция
  `V21__…` работает на Postgres и на H2 (`MODE=PostgreSQL`) и только добавляет (откат образа — `docs/RELEASE.md`).
- Ответы контроллеров ядра в этом шаге не меняются; если правка всё же изменила ответ — `contracts/openapi.json` и
  `web/src/api/generated.ts` только через `backlog/bin/gen-contracts.sh`. Реестр ошибок — `python3
  scripts/errors_registry.py` (он разбирает и `Refusal` службы), затем `node scripts/i18n/sync-errors.mjs` из `web/`.
- Тексты веба — каталог i18n, 8 языков в том же изменении (скилл `cord-i18n`, глоссарий `web/src/i18n/GLOSSARY.md`);
  экраны — скилл `frontend-design` от текущего облика (`telegram.css`, `Screen`), Superdesign не использовать (Ruling
  19); кадры — `cord-verify-ui` (ночь/день, 390 px).
- Служба — образом Go из её `Dockerfile` с одноразовой Postgres:
  `services/telegram/test-db.sh docker run --rm --network host -v "$PWD/services/telegram":/src -w /src -e
  GOFLAGS=-mod=mod -e TELEGRAM_TEST_DATABASE_URL <образ Go> sh -c 'test -z "$(gofmt -l . | tee /dev/stderr)" && go vet
  ./... && go test ./... && go test -race ./...'`. Тесты не ходят в сеть: Bot API и ядро — подменные.
- Членство в беседе — допуск мимо лобби и «щита»; «никто» не кэшируется (Ruling 24/F1); Mini App не шлёт
  `X-Cord-Profile`; микрофон и камера при входе выключены; кодеки не трогать.
- К продукту и Telegram исполнители задач 1–8 не ходят; выкатка — только задача 9, без идущих встреч.

## Review Focus

1. **Телефон уснул или связь пропала дольше окна восстановления во встрече беседы** → участник уже `LEFT`, после
   SEC-001 ядро отвечает ему `403 TELEGRAM_ONLY` на снимок и сокет; человек должен увидеть «Вход во встречу
   закончился» и «Вернуться во встречу», а не фразу про Telegram и не бесконечное переподключение — тесты в задаче 1
   (`lapsedSeatReadsAreRefused`) и задаче 7 («встреча беседы: снимок `403 TELEGRAM_ONLY` — конец „Вход во встречу
   закончился“ с `onReturn`», «сокет: ошибка `TELEGRAM_ONLY` — канал закрыт, новых соединений нет»).
2. **Ведущий нажал «Завершить для всех» (или встречу закрыли работы, потолок длительности)** → сидевшие в этот
   момент уже `LEFT`, но обязаны прочитать итог «Встреча завершена» — тест в задаче 1
   (`closedMeetingIsReadByThoseWhoSatInIt`).
3. **Настоящий клиент Telegram после SEC-009** (iOS, Android, Desktop, macOS, Web A/K) не должен попасть на «Откройте
   Cord из Telegram» — тесты в задаче 7 на каждый вид моста; живая проверка на устройствах владельца в задаче 9.
4. **Mini App открыт дольше часа** (экран «Встречи пока нет» висел час; встреча шла 13 часов) → «Проверить снова»,
   «Обновить» и «Вернуться во встречу» работают — тесты в задаче 4 (`TestPlaceRenewsSession`) и задаче 7 («второй
   `open()` идёт в `app/place` с сессией, `initData` не уходит», «через 6 часов — один тихий `app/place`»).
5. **Админ создаёт встречу в теме форума** → дверь появляется в этой теме, один раз, с названием встречи; встреча
   темы, созданная до 3.1, получает дверь при первом входе — тесты в задаче 5 (`TestRefreshPostsTopicDoor`,
   `TestRefreshPostsTopicDoorOnce`, `TestEnterTopicWithoutDoorRefreshes`).

---

### Task 1: Ядро — кто входит и кто читает встречу беседы (SEC-002, SEC-001)

**Files:**
- Create: `server/src/main/resources/db/migration/V21__place_founded.sql`
- Modify: `room/RoomRepository.java`, `room/RoomState.java`, `room/RoomService.java` (`createByIdentity` :172-185,
  `reopen` :626-645, `returnMember` :684, `placeGate` :894-908 — комментарий, `presence` :1411, `snapshot` :1431,
  `durakGames`/`games` :2143-2158, `close` :2377-2412, `replay` :2621), `events/RoomSocket.java:187`,
  `attachment/AttachmentService.java:181, 339`
- Test: `server/src/test/java/dev/mikki/stream/TelegramRoomsTest.java` (идёт и как `TelegramRoomsPostgresTest`)

**Interfaces:**
- `V21`: `ALTER TABLE rooms ADD COLUMN place_founded BOOLEAN NOT NULL DEFAULT FALSE;` и заполнение
  `UPDATE rooms SET place_founded = TRUE WHERE id IN (SELECT room_id FROM room_identities);`
- `RoomRepository.placeFounded(String roomId): boolean`; `markPlaceFounded(String roomId): void` — зовёт
  `createByIdentity` в `founded` рядом с `linkIdentity`.
- `RoomService.keepsOwnDoor(RoomState room, RoomState.Member member): boolean` = `member.owner &&
  !rooms.placeFounded(room.id)` — исключение §4 спеки: создатель обычной встречи Cord, которую привязали к месту.
- `returnMember`: `if (!service && previous.replacedBy == null && !keepsOwnDoor(room, previous)) placeGate(room);`
- `RoomState.closedWith: List<String>` (`NON_NULL`) — кто сидел во встрече в момент закрытия: `close()` пишет его
  только у `placeLocked` (id участников с `occupiesSeat()` до смены статуса), `reopen()` обнуляет.
- `public RoomState.Member reader(RoomState room, String credential)` — пропуск для дверей чтения: `authenticate`, а
  у `placeLocked` ещё и одно из: `member.occupiesSeat()`; встреча закрыта и `closedWith` содержит участника;
  `keepsOwnDoor`. Иначе `placeGate(room)` (`403 TELEGRAM_ONLY`, та же фраза). Закрытая перегрузка с `allowReplaced` —
  для `presence` (отказ там проглатывается: по встрече нет ответа).
- Двери чтения на `reader`: `snapshot`, `replay` (через него — `GET /rooms/{id}/events`, `resume` и каждая досылка
  `RoomSocket.flush`), `presence`, `games`, `durakGames`, `RoomSocket.enter`, `AttachmentService.list` и `download`.
  Не трогать: `client-report`, `QualityController`, команды, `media/token`, `BoardSocket` (там уже `mediaAllowed`).

**Решение (признак SEC-002):** столбец `rooms.place_founded`, а не поле `RoomState` и не строка `room_identities` —
образ шага 3 при откате стирает неизвестные поля `RoomState` любой записью комнаты (Ruling 7), и создатель снова
входил бы мимо службы; столбец старый образ не трогает (его `INSERT`/`UPDATE` называют столбцы явно). Заполнение
верно, потому что до шага 4 строки `room_identities` есть только у встреч, созданных `createForPlace` — цена ошибки:
если служба по ошибке впустила личность в обычную встречу (Ruling 12), её создатель не войдёт из браузера, пока она
«закрыта местом».

**Решение (итог закрытой встречи):** сидевшие в момент закрытия читают её до открытия заново (`closedWith`) — иначе
«Завершить для всех», конец по работам и потолок длительности не дошли бы до людей — цена ошибки: исключённый из
беседы, сидевший во встрече в момент закрытия, перечитывает то, что уже видел.

**Решение (создатель привязанной встречи Cord):** читает и возвращается по одному правилу `keepsOwnDoor` — на шаге 4
его «недавние» и избранное не должны ослепнуть — цена ошибки: нет (до шага 4 таких встреч нет).

**Решение (файлы после выхода):** вышедший сам не скачает файлы из «Истории» экрана конца, пока не вернётся —
следует из «вышедший читать не может» разбора — цена ошибки: неудобство; записать в README службы (задача 9).

- [ ] **Step 1: Тесты** (`TelegramRoomsTest`):
  - `placeFoundedMarksOnlyIdentityCreatedRooms`: после `createAs(me, …)` — `repository.placeFounded(id)` истинно;
    после `host()` и `flags(id, true, true)` — ложно.
  - `founderOfPlaceMeetingReturnsOnlyThroughService`: создатель `createAs`, во встрече сидит второй (вход личностью,
    `connected`), создатель `leave`; `rooms.rejoin` его пропуском → `403 TELEGRAM_ONLY`; `POST
    /api/v1/rooms/{id}/rejoin` с чужим `X-Cord-Profile` → 403, `$.code == "TELEGRAM_ONLY"`; `member(created).replacedBy
    == null`, число строк прежнее; `enterAs(roomId, me, false)` → 200 и `owner == true`.
  - `leftMemberCannotReadPlaceMeeting`: участник вошёл личностью, `connected`, `leave` (встреча открыта — в ней сидит
    создатель): `rooms.snapshot`, `rooms.replay(…, -1)`, `rooms.games`, `rooms.durakGames`, `files.list`,
    `files.download` готового вложения — каждый `403 TELEGRAM_ONLY`; `GET /api/v1/rooms/{id}/events` → 403 с тем же
    кодом; `rooms.presence(…)` → пустой список; `POST /rooms/{id}/client-report` → 204. Сокет событий
    (`events/RoomSocketDeliveryTest` или рядом): пакет `auth` вышедшего → пакет `error` с кодом `TELEGRAM_ONLY`, сокет
    закрыт; сидящему, который вышел при открытом сокете, следующая досылка не уходит, сокет закрыт.
  - `lapsedSeatReadsAreRefused` (Review Focus 1): участник `connected` → `media.lost` → часы за срок восстановления →
    `lifecycle.sweepRoom` → `LEFT`; `rooms.snapshot` → `403 TELEGRAM_ONLY`; `enterAs(roomId, friend, false)` → 200,
    снимок новым пропуском содержит его.
  - `closedMeetingIsReadByThoseWhoSatInIt` (Review Focus 2): создатель и участник сидят, третий вошёл и вышел
    раньше; команда `close` создателя; снимок участника — без отказа, `closedAt != null`; `replay` — без отказа;
    снимок третьего → `403 TELEGRAM_ONLY`; `storedTree(id).get("closedWith")` — два id; после `enterAs` участника
    (встреча открылась) `storedTree(id).has("closedWith")` ложно.
  - `unlockedRoomReadsUnchanged`: обычная встреча — вышедший читает снимок и ленту как прежде; после закрытия в
    записи комнаты нет `closedWith`.
  - `oldImageReadsRoom` — дополнить: запись без `closedWith` читается; `null` в запись не попадает.
  - `rejoinKeepsOneMeetingPerIdentity` — перевести на обычную встречу А (`host()` и `enterAs(a, me, true)`): возврат
    создателя встречи места по пропуску теперь отказ; утверждения о T52 прежние, утверждение `owner` убрать.
- [ ] **Step 2:** FAIL (`-Dtest='TelegramRoomsTest'`). **Step 3:** реализовать. **Step 4:** PASS
  `-Dtest='TelegramRooms*Test,RoomServiceTest,FavoriteOrderPostgresTest'` (Postgres — с сокетом Docker, как в скилле).
- [ ] **Step 5: Commit** — «Ядро: встречу беседы читает сидящий, создатель входит через службу».

### Task 2: Ядро — строки участников по людям (SEC-003, M5, M6)

**Files:**
- Modify: `room/RoomService.java` (`returnMember` :693-741, `checkDoor` :761-791)
- Test: `TelegramRoomsTest.java` (рядом с `rowLimitKeepsRecentIdentities`)

**Interfaces:**
- `returnMember` при `service == true`: после `previous.replacedBy = member.id` из `room.members` уходят строки `m` с
  `previous.id.equals(m.replacedBy)` (сеансы того же человека старше только что сменённого), затем
  `room.profiles.keySet().retainAll(room.members.keySet())`. У личности во встрече не больше двух строк: действующая
  и только что сменённая.
- `checkDoor` у предела 500 вычищает строку `m`, если `!m.occupiesSeat() && !m.owner && !retained.contains(m.id) &&
  (m.replacedBy != null || now() - m.joinedAt > config.retention().messages().toMillis())`.

**Решение (что удалять при возврате):** не только что сменённую строку, а те, что сменила она — прежнее устройство
должно получить `SESSION_REPLACED`, а не «доступ закрыт» (Ruling 5, 8); авторам чата строки не нужны: `Message`
несёт `participantId` и `name` сам. Только у входов службы: в обычном вебе третья вкладка со старым пропуском
получала бы 403 вместо 409 и теряла встречу из «недавних» (`App.tsx:270`) — цена ошибки: возвраты по пропуску в
обычных встречах копят строки до предела, как раньше; там их теперь снимает чистка у предела.

**Решение (создатель):** строка `owner` не вычищается никогда; при возврате флаг переходит новой строке, так что
такая строка во встрече одна — цена ошибки: нет.

- [ ] **Step 1: Тесты**:
  - `identityReturnsDoNotPileRows`: встреча `createAs`; вторая личность входит 6 раз подряд → `members` размера 3
    (создатель, действующая и сменённая строки человека); `rooms.rejoin` пропуском пятого входа → `409
    SESSION_REPLACED`; пропуском первого → 403.
  - `oneMemberCannotExhaustRowLimit`: личность входит 510 раз (`rooms.enterByIdentity`, новый `commandId`), затем
    другая личность `enterAs(…, true)` → 200 (не `429 SESSION_LIMIT`); `members.size() <= 5`.
  - `rowLimitNeverDropsOwner`: создатель `createAs`, `leave`; часы +8 суток; `crowd(roomId)`; новый вход → строка
    создателя в `members`; `enterAs(roomId, me, false)` → `owner == true`.
  - `rowLimitDropsReplacedRowsAtOnce`: обычная встреча; гость 499 раз возвращается по пропуску (`rooms.rejoin`) в
    пределах часа; вход нового по коду → без `SESSION_LIMIT`; действующая строка гостя цела.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS `-Dtest='TelegramRooms*Test,RoomServiceTest'`.
- [ ] **Step 5: Commit** — «Ядро: возврат личности не копит строки участников, создатель не вычищается».

### Task 3: Ядро — ключ службы у дверей Telegram; тихое закрытие комнаты SFU (SEC-005, шум `MediaRoomCloser`)

**Files:**
- Modify: `api/RequestGuard.java:78-87`, `api/TelegramController.java:20-23` (комментарий),
  `contracts/headers.md:74-75`, `media/MediaGateway.java:151-153`, `media/MediaRoomCloser.java:64-72`
- Test: `TelegramRoomsTest.java`, `MediaRoomCloserTest.java`; Create: `MediaGatewayCloseTest.java`

**Interfaces:**
- `RequestGuard`: путь `/internal/telegram/` пускает только `InternalKeys.isService(X-Service-Secret, …)`; один
  `X-Internal-Secret` — 403. Прочие `/internal/*` — как были.
- `MediaGateway.close(String nodeId, String roomId): boolean` — `false`, если SFU ответил 404 (Twirp `not_found`:
  пустую комнату SFU удалил сам по `departure_timeout`); прочий сбой — прежний `Problem 503 MEDIA_UNAVAILABLE`.
- `MediaRoomCloser.delete`: `false` → `log.debug`, не предупреждение.

**Решение (где проверка SEC-005):** в `RequestGuard`, а не в контроллере — одно место и тот же фильтр, что тесты уже
ставят в MockMvc; `/internal/services` и `/internal/support` не ужесточаются (в разборе только Telegram) — цена
ошибки: нет.

- [ ] **Step 1: Тесты**: `identityDoorsNeedServiceKeyBehindGateway` — `PUT …/flags`, `POST /internal/telegram/rooms`,
  `POST …/enter` с `X-Internal-Secret: config.internalSecret()` без ключа службы → 403; с обоими заголовками → 204 /
  200; `GET /internal/services/{id}` с одним секретом шлюза → 200. `MediaGatewayCloseTest` (подменный SFU на
  `com.sun.net.httpserver.HttpServer`): 404 → `false`; 500 → `Problem` 503 `MEDIA_UNAVAILABLE`; 200 → `true`.
  `MediaRoomCloserTest`: `missingSfuRoomIsNotAWarning` (`close` → `false`; в журнале `MediaRoomCloser` нет записей
  уровня WARN), `sfuFailureStillWarns` (`Problem` → одна запись WARN).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS
  `-Dtest='TelegramRooms*Test,MediaRoomCloserTest,MediaGatewayCloseTest,ServerAccessTest'`; затем в фоне полный
  `mvn -B -pl server fmt:check verify` (Testcontainers) — 0 падений, результат в журнал исполнения.
- [ ] **Step 5: Commit** — «Ядро: двери личности — только ключу службы»; «Ядро: комнаты SFU уже нет — не
  предупреждение».

### Task 3a: Ядро — проверки по пути смотрят путь, который маршрутизирует Spring (обход закодированной буквой)

Добавлена контроллером после задачи 3 (Ruling 8 журнала исполнения). Найдено исполнителем задачи 3 и подтверждено
живьём 12.12.2026: `https://cord.online/%61pi/v1/ping` → 200 JSON ядра, как `/api/v1/ping`; `/api/v1/%70ing` → 200.
Шлюз (Caddy) сопоставляет `@api` по раскодированному пути, а ядру отдаёт сырой; Spring раскодирует и ведёт в ту же
ручку. Проверки ядра по сырому `getRequestURI()` такой запрос не узнают:

- `BlockGuard` (`api/BlockGuard.java:75-79`): `guarded` по `uri.startsWith("/api/v1/")`, `FREE.contains(uri)`,
  `/api/v1/admin/`, `/internal/signaling-auth`, `/internal/telegram/` — заблокированный владельцем человек обходит
  блокировку путём `/%61pi/v1/…`;
- `RequestGuard.closed()` (`:179`): пароль сервера (`OPEN.contains(uri)`, `/api/v1/`, `/api/v1/admin/`) — на сервере с
  паролем вход без пароля;
- `RequestGuard` `BOARD_FILE.matcher(request.getRequestURI())` (`:121`) — предел тела файла доски по сырому пути:
  закодированный путь получит общий предел 16 КиБ (безвредно, но та же ошибка рода);
- `RequestGuard` `/internal/` (`:86`) — задача 3 уже проверяет и сырой, и `routed`.

**Files:**
- Create: `server/src/main/java/dev/mikki/stream/api/RoutedPath.java` — перенести туда `RequestGuard.routed`
  (`static String of(HttpServletRequest request)`), без изменения поведения; `RequestGuard` зовёт его.
- Modify: `api/BlockGuard.java`, `api/RequestGuard.java`
- Test: `ServerAccessTest.java` (пароль сервера), тест блокировок рядом с имеющимися (`BlockGuard`/`Blocks` —
  найти существующий тест блокировки по профилю или адресу и положить случаи туда), `infra/caddy-node-test.sh`

**Interfaces:**
- `RoutedPath.of(request)` — путь, как его сопоставит Spring MVC (`RequestPath.parse(...).pathWithinApplication()`,
  `valueToMatch()` сегментов: %-коды раскрыты, `;параметры` сняты); не разбирается — сырой.
- `BlockGuard.guarded`, `RequestGuard.closed()` (и `OPEN`/`FREE` — сравнение с тем же путём), `BOARD_FILE` — по
  `RoutedPath.of(request)`. Префикс `/internal/` — оставить как сделала задача 3 (сырой ИЛИ routed).
- Не отвергать закодированные пути целиком: законные запросы несут %-коды (имена файлов, кириллица).

**Тесты (MockMvc, по образцу соседних):**
- `encodedApiPathIsStillBlocked`: профиль (или адрес) заблокирован владельцем; `GET /api/v1/rooms/{id}` → 403
  `BLOCKED`; те же запросы путями `/%61pi/v1/rooms/{id}`, `/api/v1/%72ooms/{id}`, `/api/%761/rooms/{id}` и
  `/api/v1/rooms;x=1/{id}` (если Spring ведёт его в ту же ручку) → тот же 403 `BLOCKED`, ручка не вызвана.
- `encodedApiPathNeedsServerPassword` (`ServerAccessTest`): сервер с паролем; `GET /%61pi/v1/rooms/{id}` без сессии →
  401 `SERVER_PASSWORD_REQUIRED`; открытая ручка из `OPEN` закодированным путём (например `/api/v1/%70ing`) — как
  прямая (открыта).
- `encodedFreePathStaysFree` (блокировки): путь из `FREE` в закодированном виде ведёт себя как прямой.
- `boardFileLimitByRoutedPath`: `PUT` файла доски закодированным путём получает предел файла доски, а не 16 КиБ.
- `infra/caddy-node-test.sh`: случаи «шлюз отдаёт ядру `/%61pi/v1/ping` как `@api` — с подстановкой
  `X-Internal-Secret` и снятием `X-Service-Secret`/`X-Cord-Actor`», «`/internal/%74elegram/...` снаружи до ядра не
  доходит» — по образцу имеющихся случаев (если скрипт проверяет только маршрутизацию — проверить её).

- [ ] Step 1: тесты (RED). Step 2: FAIL. Step 3: реализовать. Step 4: PASS
  `-Dtest='ServerAccessTest,TelegramRooms*Test,<тест блокировок>'`; `bash infra/caddy-node-test.sh`; затем в фоне полный
  `mvn -B -pl server fmt:check verify` — 0 падений.
- [ ] Step 5: Commit — «Ядро: блокировки и пароль сервера — по пути, который маршрутизирует Spring».

### Task 4: Служба — обновление по сессии, продление, посещения, «бот не админ» (M1, M3, §7.2, L1, L12)

**Files:**
- Create: `services/telegram/internal/store/migrations/0007_visits.sql`, `internal/store/visits.go`, `visits_test.go`
- Modify: `internal/webapp/session.go`, `internal/api/api.go` (:47-61 отказы, :139-141 маршруты),
  `internal/api/handlers.go` (`session` :114-166, `roleIn` :407-423, `placeAnswer` :68-72), `contracts/errors.json`
  (скриптом), тесты `session_test.go`, `handlers_test.go`, `api_test.go` (число отказов — 12)

**Interfaces:**
- `0007`: `visits(user_id bigint NOT NULL REFERENCES people (user_id) ON DELETE CASCADE, place_id text NOT NULL
  REFERENCES places (id), first_at timestamptz NOT NULL DEFAULT now(), last_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, place_id))`; `CREATE INDEX visits_recent ON visits (user_id, last_at DESC)`; `CREATE INDEX
  bindings_active_room ON bindings (room_id) WHERE revoked_at IS NULL`. В шапке файла — строка: «Вернуть кнопку»,
  обещанная в `0004`, — шаг 4, не шаг 3.
- `Store.Visit(ctx, userID int64, placeID string) error` — вставка или `last_at = now()`.
- `webapp.Session{UserID, PlaceID, Exp, Origin}`; поле токена `o` (секунды; нет — `Origin = Exp − SessionTTL`);
  `const SessionMaxAge = 7 * 24 * time.Hour`; `webapp.Renewed(s Session, now time.Time) Session` — `Exp =
  min(now + SessionTTL, Origin + SessionMaxAge)`.
- `POST /api/v1/telegram/app/place` (`Authorization: Session <токен>`): предел `sessions` → человек из учёта
  (`Store.Identity`; нет — `TG_SESSION`) → место и беседа (`placeOf`) → членство из кэша (`roleIn`) → `Visit` →
  привязка → ответ той же формы, что `app/session`, с новой сессией (`Renewed`). Сессия без места — `{session, user,
  place: null, role: null, meeting: null}`.
- `app/session` пишет `Visit` после `EnsureIdentity` и выдаёт сессию с `Origin = now`.
- Место в ответах: `place: {id, chatTitle, topicName, topic}` — `topic: true` у места темы (`ThreadID != 0`), даже
  когда имя темы неизвестно.
- `refuseBotNotAdmin = Refusal{403, "TG_BOT_NOT_ADMIN", "Cord не видит участников беседы. Сделайте Cord
  администратором беседы"}`. `roleIn` принимает `chat store.Chat`: `chat.BotStatus != "administrator"` и (роль
  `RoleNone` или ошибка `ErrPlaceGone`) → `TG_BOT_NOT_ADMIN`; бот — администратор — прежние `TG_NOT_MEMBER` и
  `TG_PLACE_GONE`.

**Решение (срок продления):** продление — новые 12 ч от момента продления, но не дальше 7 суток от выдачи по
`initData`; членство проверяется при каждом продлении — встреча идёт дольше 12 ч, а отзыв сессий (SEC-008) перенесён,
потолок ограничивает жизнь украденного токена — цена ошибки: Mini App, открытый неделю, попросит открыть заново;
образ службы шага 3 токены с `o` не примет (`DisallowUnknownFields`), и после отката открытые Mini App переспросят
сессию по `initData`.

**Решение (M3):** отказ — по положению бота из учёта, а не по тексту Telegram: какими словами `getChatMember`
отвечает при скрытых участниках, неизвестно до живой проверки — цена ошибки: посторонний с пересланной дверью беседы,
где бот не админ, увидит «сделайте Cord администратором» вместо «только для участников» (названий это не
раскрывает); бота удалили, а событие ещё не дошло — тот же экран вместо «Cord больше не в беседе».

**Решение (посещения):** запись — при `app/session` и `app/place`, не при входе; внешний ключ на `people` с каскадом
— «Удалить мои данные» шага 5 сотрёт «открывал» вместе с человеком — цена ошибки: нет.

- [ ] **Step 1: Тесты**: `TestSessionOriginRoundTrip` (токен с `o`; без `o` — `Origin == Exp − 12h`);
  `TestRenewedSlidesButNotPastMaxAge` (`Origin` 6 суток 20 ч назад → `Exp == Origin + 7 суток`);
  `TestPlaceRenewsSession` (Review Focus 4: сессия выдана 11 ч назад, `initData` не шлётся → 200, новая сессия с
  `Exp == now + 12h`, поля ответа как у `app/session`, `getChatMember` не вызван — роль из кэша);
  `TestPlaceWithoutSession` (401 `TG_SESSION`); `TestPlaceNotMemberAnymore` (403 `TG_NOT_MEMBER`, без названий);
  `TestPlacePrivateSession` (`place: null`); `TestSessionRecordsVisit`, `TestVisitTouchesLastAt`,
  `TestVisitGoesWithPerson` (удалили человека — строк нет); `TestSessionBotNotAdmin` (бот `member`: ответ `left` →
  403 `TG_BOT_NOT_ADMIN`; отказ 400 `CHAT_ADMIN_REQUIRED` → то же; бот `administrator` и `left` → `TG_NOT_MEMBER`;
  `administrator` и 403 → `TG_PLACE_GONE`); `TestSessionTopicFlag` (тема без имени: `topicName: null`, `topic:
  true`; место беседы: `topic: false`); миграция `0007` — `TestTwoMigratorsAtOnce` проходит.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; `python3 scripts/errors_registry.py`. **Step 4:** PASS (команда из
  Global Constraints); `python3 scripts/errors_registry.py --check`.
- [ ] **Step 5: Commit** — «Telegram: обновление места по сессии, скользящий срок, посещения мест, отказ «бот не
  админ»».

### Task 5: Служба — дверь темы, дверь без предпросмотра ссылок (H1, SEC-010, M4 и L7 в коде)

**Files:**
- Modify: `services/telegram/internal/places/doors.go` (`MeetingText` :78-85, `doorMessage` :109-114,
  `editDoorMessage` :117-122, `Refresh` :265-281, комментарии :213-214, :336-339), `internal/places/chats.go:335`,
  `internal/api/handlers.go` (`enter` :237-238; комментарии `createMeeting` :247-249 и `release` :563-565)
- Test: `internal/places/meeting_test.go`, `doors_test.go`, `internal/api/handlers_test.go`

**Interfaces:**
- `doorMessage` и `editDoorMessage` несут `link_preview_options: {"is_disabled": true}` всегда (и эфемерный ответ
  `/cord`).
- `func doorTitle(title string) string` — название встречи для текста двери: после каждого знака `.`, `@`, `/`, `:`,
  за которым идёт не пробел и не конец строки, вставлен U+200B. `MeetingText` подставляет `doorTitle(title)`; в учёте
  (`bindings.title`, `places.door_title`) название прежнее.
- `Refresh`: место темы (`ThreadID != 0`) без двери (`DoorMessageID == 0`), не потерянной (`!DoorLost`), с встречей
  (`Meeting != ""`), беседа `active`, не канал, пауза двери прошла → `postDoor` в тему (язык добавившего бота, закреп
  — если можно). Постановка — под одним мьютексом службы мест; под ним место перечитывается, и дверь, появившаяся
  тем временем, второй не ставится. Место беседы без двери по-прежнему ведёт `settle`.
- `enter`: после удачного входа, если у места темы нет двери и она не потеряна, — `a.refreshDoor(…)`.
- Комментарии: «Вернуть кнопку» — шаг 4 (три места); проигравшая гонку встреча не «удаляется, как любая пустая», а
  живёт 7 суток от последнего входа — её держит строка `room_identities` (`RoomRepository.saved`).

**Решение (кто ставит дверь темы):** `Refresh` (его зовут создание и вход), а не `settle`: `settle` ведёт только
место беседы, раздел «Темы» — шаг 4 — цена ошибки: два процесса службы в минуту выкатки могут поставить две двери.

**Решение (обезвреживание названия):** U+200B после `.`, `@`, `/`, `:` — разрывает адреса, `t.me/…`, `@упоминания`
и `/команды`, не меняя вида текста; `parse_mode` у двери нет — цена ошибки: Telegram может связать текст и через
невидимый знак (проверить живьём в задаче 9; предпросмотр выключен в любом случае); скопированное из двери название
несёт невидимые знаки.

- [ ] **Step 1: Тесты**: `TestDoorTitleNeutralized` (`"t.me/joinchat"` → `"t.​me/​joinchat"`; `"@durov"` →
  `"@​durov"`; `"https://evil.example"` → `"https:​/​/​evil.​example"`; `"Планёрка. Итоги"`
  и `"ДОТА"` — без изменений); `TestMeetingDoorTextsExact` — дополнить случаем с адресом в названии;
  `TestDoorsDisableLinkPreview` (`sendMessage` двери, `editMessageText`, ответ `/cord` — в теле
  `link_preview_options.is_disabled == true`); `TestRefreshPostsTopicDoor` (Review Focus 5: место темы 77 с
  привязкой «ДОТА» без двери → один `sendMessage` с `message_thread_id: 77` и текстом `Встреча «ДОТА». Кнопка ниже
  открывает её прямо в Telegram, на весь экран.`, затем `pinChatMessage`; в учёте `DoorMessageID` и `DoorTitle ==
  "ДОТА"`); `TestRefreshPostsTopicDoorOnce` (два `Refresh` разом — один `sendMessage`);
  `TestRefreshLeavesLostAndMissingDoors` — поправить: место беседы без двери, тема без встречи и потерянная дверь
  темы — без вызовов Telegram; `TestRefreshTopicDoorRespectsPause`; `TestEnterTopicWithoutDoorRefreshes` (вход в
  привязанную тему без двери зовёт `Doors.Refresh` её места; с дверью — не зовёт).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS.
- [ ] **Step 5: Commit** — «Telegram: у встречи темы своя дверь; дверь без предпросмотра ссылок».

### Task 6: Служба — пределы, сроки, окружение, образ Go (SEC-004, SEC-006, SEC-007, L9, SEC-011, L10)

**Files:**
- Modify: `services/telegram/main.go` (`serve` :395-408, `poll` :164), `internal/api/limits.go`, `internal/api/api.go`
  (`stranger` :264-268, пределы :92-98), `internal/api/handlers.go` (`enter` :179-188, `createMeeting` :256-266,
  :294-296, :337-349, `roleIn`), `internal/webapp/membership.go`, `internal/webapp/initdata.go:52-60`,
  `infra/Caddyfile:254-256`, `infra/caddy-node-test.sh`, `compose.yaml:194-201`, `services/telegram/Dockerfile:4`,
  `.github/workflows/verify.yml` (образ в задании службы Telegram), `services/telegram/README.md` (команда проверки)
- Test: `main_test.go`, `internal/api/limits_test.go`, `api_test.go`, `handlers_test.go`,
  `internal/webapp/membership_test.go`

**Interfaces:**
- `func newServer(h http.Handler) *http.Server`: `ReadHeaderTimeout 5s`, `ReadTimeout 10s`, `WriteTimeout 45s`,
  `IdleTimeout 60s`, `MaxHeaderBytes 32 << 10`. Шлюз: `request_body { max_size 64KiB; read_timeout 10s }` у
  `@telegram_api` (Caddy 2.11.4 принимает; в более новых Caddy срок переехал в директиву `timeouts`).
- `func network(address string) string` — ключ отказов без опознания: IPv4 — адрес, IPv6 — сеть `/64`
  (`netip.PrefixFrom(addr, 64).Masked()`), пусто — пусто.
- `limiter.peek(key, now) (ok bool, wait time.Duration, first bool)` — не засчитывая; вытеснение у предела ключей
  смотрит не больше `evictProbe = 64` ключей (сброшенные из них уходят, иначе — ближайший к сбросу из них).
- Создание: `createTries` — 20 попыток на человека за 10 минут, до чтения тела; `creates` (5 в час) и `chatCreates`
  (10 в час) — `peek` до ядра, `take` после записи привязки. Вход: предел `entries` — до чтения тела.
- `webapp.Budget` — `Take(chatID int64, now time.Time) (ok bool, wait time.Duration)`; `(*Memberships).Limit(b
  Budget)`; `webapp.BusyError{RetryAfter time.Duration}`. Бюджет тратит только настоящий `getChatMember` (не ответ из
  кэша и не ожидание чужого спроса). Отказ Telegram с `retry_after` ставит паузу спросов до `now + min(retry_after, 5
  мин)`; в паузе и за бюджетом промах кэша — `BusyError`. `api.AskBudget() webapp.Budget`: 60 спросов на беседу за 30
  с и 100 на службу за 5 с. `roleIn`: `BusyError` → `429 TG_RATE_LIMIT` с `Retry-After`.
- `compose.yaml`, служба `telegram`: `env_file` — только `.local/telegram-online.env`; `environment` —
  `DATABASE_URL`, `DATABASE_USER`, `DATABASE_PASSWORD`, `INTERNAL_SECRET` подстановкой из `.env`.
- Образ: `golang:1.26.12-bookworm@sha256:<digest>` — digest из `docker buildx imagetools inspect
  golang:1.26.12-bookworm`; вышел патч новее — берётся он. Тот же образ — в задании CI службы и в README.
- Удалить: `Backend.Bot`, `InitData.ChatType`, `InitData.ChatInstance` (с разбором и строками тестов).

**Решение (бюджет):** 60 на беседу за 30 с (затем 2 в секунду) и 100 на службу за 5 с (затем 20 в секунду) —
большая беседа, открывшая встречу разом, проходит (участники потом в кэше 5 минут), а поток не-участников не доводит
бота до 429 — цена ошибки: в беседе, которую заливают посторонние, новый участник видит «Слишком много попыток» и
повторяет; уже вошедшие и другие беседы не страдают.

**Решение (L9):** час тратит только созданная встреча; попытки держит отдельный предел 20 за 10 минут — иначе
неудачи были бы бесплатным `getChatMember` мимо кэша — цена ошибки: два одновременных создания одного человека в
разных беседах могут оба пройти проверку на пятом слоте.

**Решение (окружение):** четыре переменные из `.env`; всё остальное службы (`CORD_ONLINE_TELEGRAM_BOT_TOKEN`,
`TELEGRAM_*`, `CORE_URL`) — в `.local/telegram-online.env` — цена ошибки: установка, державшая `TELEGRAM_PUBLIC` или
`CORE_URL` в `.env`, после выкатки их не увидит (на продукте их в `.env` нет; записать в README).

**Решение (образ):** издатель музыки (`services/Dockerfile`) остаётся на прежнем digest до потока освежения
зависимостей — цена ошибки: нет (комментарий Dockerfile о «том же образе» поправить).

- [ ] **Step 1: Тесты**: `TestServerTimeouts` (пять значений точно); в `caddy-node-test.sh` — «telegram: тело не
  дошло — шлюз рвёт» (заголовки с `Content-Length: 1024` и 10 байт тела: ответ не 200 или обрыв за 9–13 с, служба
  полного тела не получила); `TestStrangersKeyedByNetwork` (30 отказов с разных адресов `2001:db8:1:2::/64` → 31-й из
  той же сети 429 `TG_RATE_LIMIT`; `2001:db8:1:3::1` → 401; IPv4 — по адресу); `TestLimiterEvictionIsBounded` (8192
  живых ключа, новый ключ: просмотрено ≤ 64, размер ≤ 8192); `TestLimiterPeekDoesNotSpend`;
  `TestCreateLimitSpentOnlyBySuccess` (6 отказов ядра 503, затем успех → 200; после пяти успехов шестой → 429);
  `TestCreateTriesLimited` (21-я попытка за 10 минут → 429, и с неразобранным телом тоже);
  `TestEnterLimitBeforeBody`; `TestMembershipBudget` (бюджет отказал → `BusyError`, `getChatMember` не вызван; роль
  из кэша отвечается); `TestMembershipRetryAfterPausesAsks` (429 с `retry_after: 7` → промах в эти 7 с без вызова,
  после — вызов); `TestAskBudgetValues` (61-й спрос беседы за секунду — отказ, другая беседа проходит; 101-й общий —
  отказ); `TestSessionOverBudgetIsRateLimit` (429 `TG_RATE_LIMIT`, `Retry-After` ≥ 1).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS; `docker build -f services/telegram/Dockerfile .`;
  шлюз — `caddy validate`, `bash infra/csp-check.sh`, `bash infra/caddy-node-test.sh`; `docker compose config` тем
  же способом, что задание `deployment-config` CI: у `telegram` в окружении из `.env` ровно четыре переменные.
- [ ] **Step 5: Commit** — «Telegram: сроки сервера и шлюза, пределы по сети /64, бюджет getChatMember»;
  «Telegram: служба получает только свои переменные, образ Go 1.26.12».

### Task 7: Веб — запуск и сессия Mini App (SEC-009, M2, M1, M3, L1, L5, L8, `TELEGRAM_ONLY`)

**Files:**
- Modify: `web/src/telegram/sdk.ts` (:60-66), `telegram/api.ts`, `telegram/TelegramApp.tsx`, `telegram/Place.tsx`
  (:65-73), `telegram/Errors.tsx` (:42-55), `web/src/i18n/languages.ts` (:55-80), `web/src/core/control.ts`
  (:145-150), `web/src/core/meeting.ts` (:463-465, :546), 8 каталогов `web/src/i18n/locales/*.json`
- Test: `telegram/sdk.test.ts`, `telegram/api.test.ts`, `telegram/TelegramApp.test.tsx`, `i18n/i18n.test.ts` (:47-66),
  тесты `core/meeting` и `core/control` рядом

**Interfaces:**
- Consumes (задача 4): `POST /telegram/app/place` (`Authorization: Session …`) — ответ как у `app/session`;
  `place.topic: boolean`; отказ `TG_BOT_NOT_ADMIN` (403). Ядро (задача 1): `403 TELEGRAM_ONLY` участнику без места.
- `telegramBridge(win = window): 'webview' | 'external' | 'frame' | null` — `'webview'`: `typeof
  win.TelegramWebviewProxy?.postEvent === 'function'`; `'external'`: `typeof win.external?.notify === 'function'`;
  `'frame'`: `win.parent !== win` (в рамку `/tg` шлюз пускает только `https://web.telegram.org`). `startTelegram()`
  возвращает оболочку, только если есть и `initData`, и мост; иначе `null` → экран `Outside`.
- Язык (`detectLanguage`): окружение назвало язык — он, если Cord на него переведён; `uk`, `be`, `kk` → `ru`; иначе
  `en`, язык устройства не спрашивается. Окружение языка не назвало — как прежде.
- `TelegramApi`: `open()` — первый раз `app/session` по `initData`, дальше `app/place` по сессии; `TG_SESSION` или
  404 без кода службы (служба старше веба) → `app/session` по `initData`; если и он отказал `TG_INIT_DATA`, наружу
  уходит `TG_SESSION`. Тот же порядок у `withSession`. Продление: раз в 30 минут и при возврате страницы на экран —
  если сессии больше 6 часов, тихий `app/place`.
- Экран `TG_BOT_NOT_ADMIN` в `REFUSALS` (действие `reopen`). Шаг `create` — `{kind: 'create', place, title?,
  error?}`: отказ создания с кодом не `TG_*`, не `ALREADY_IN_MEETING`, со статусом 400–499 кроме 429 возвращает к
  полю с введённым названием и текстом `failureText(error, 'telegram')` под ним (`role="alert"`).
- `ControlChannel`: код ошибки `TELEGRAM_ONLY` — как `FORBIDDEN` (канал закрыт, `onRevoked(code)`). `Meeting` в
  режиме Telegram: `TELEGRAM_ONLY` от снимка или сокета → конец с `meeting.end.sessionTelegram`; вне режима — прежнее.
- Тексты (ru; остальные 7 — в том же изменении): `telegram.outside.title` — «Откройте Cord из Telegram»;
  `telegram.outside.body` — «Эта страница открывается кнопкой «Открыть Cord» в беседе Telegram.»;
  `telegram.create.titleTopicUnnamed` — «У этой темы пока нет встречи»; `telegram.refused.TG_BOT_NOT_ADMIN.title` —
  «Cord не видит участников беседы», `.body` — «Попросите администратора беседы сделать Cord администратором и
  обновите экран.»; `meeting.end.sessionTelegram` — «Вход во встречу закончился»; `errors.TG_BOT_NOT_ADMIN` —
  `sync-errors.mjs` и семь переводов.

**Решение (мост):** проверка синхронная, по тем же трём путям, что официальный `telegram-web-app.js`, без запроса к
клиенту — запуск не ждёт ответа моста — цена ошибки: клиент Telegram, у которого мост появляется позже первого
скрипта страницы, увидит «Откройте Cord из Telegram»; откат — один образ шлюза (Review Focus 3).

- [ ] **Step 1: Тесты**: `sdk.test.ts` — «`initData` в адресе, моста нет, страница не в рамке — оболочки нет»; «мост
  приложения — оболочка есть»; «`external.notify` — есть»; «в рамке — есть». `i18n.test.ts` — `uk` при устройстве
  `it-IT` → `ru`; `tr` при `ru-RU` → `en`; `pt-br` → `pt-BR`; выбор человека `de` важнее; без языка окружения —
  устройство. `api.test.ts` — «второй `open()` идёт в `app/place` с сессией, `initData` не уходит»; «`TG_SESSION` →
  `app/session` → повтор»; «сессия кончилась и `initData` устарел — ошибка `TG_SESSION`»; «`app/place` 404 —
  `app/session`»; «через 6 часов — один тихий `app/place`, сессия заменена; через 5 — ни одного».
  `TelegramApp.test.tsx` — «адрес с `tgWebAppData` в обычном браузере — „Откройте Cord из Telegram“, запросов к
  службе нет»; «`TG_BOT_NOT_ADMIN` — свой экран и „Обновить“»; «отказ ядра `400 TITLE_INVALID` при создании — поле с
  введённым названием и текстом отказа»; «тема без имени — „У этой темы пока нет встречи“». Встреча — «встреча
  беседы: снимок `403 TELEGRAM_ONLY` — конец „Вход во встречу закончился“ с `onReturn`»; «сокет: ошибка
  `TELEGRAM_ONLY` — канал закрыт, новых соединений нет»; «обычная встреча: 403 — как прежде».
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (экраны — `frontend-design`). **Step 4:** PASS из `web/`: vitest
  тронутого, `npx tsc -b`, `npx prettier --check`, `node scripts/i18n/check.mjs`, `node scripts/i18n/coverage.mjs`,
  `node scripts/i18n/sync-errors.mjs --check`, `node ../scripts/product-voice.mjs`, `npx vite build`; кадры новых
  экранов.
- [ ] **Step 5: Commit** — «Mini App: запуск только из Telegram, обновление по сессии, язык как у бота».

### Task 8: Веб — встреча беседы: настройки, тексты, мёртвый код (M7, L2, L3, L4, L10)

**Files:**
- Modify: `web/src/ui/MeetingSettings.tsx` (:109-131), `web/src/ui/settings/sections.ts` (:140-170),
  `ui/settings/SettingsWindow.tsx`, `web/src/telegram/sdk.ts`, `telegram/TelegramApp.tsx` (:78-83),
  `web/src/media/session.ts` (:960), `web/src/core/accounts.ts:59`, `web/scripts/screens-catalog.mjs` (:1165-1183),
  `web/scripts/figma-screens.mjs:1382`, 8 каталогов
- Delete: `web/src/telegram/media-probe.ts`, `media-probe.test.ts`
- Test: `ui/settings/sections.test.ts`, тест `MeetingSettings`, `telegram/TelegramApp.test.tsx`, тест `media/session`

**Interfaces:**
- `RowContext = 'browser' | 'desktop' | 'telegram'`; в `'telegram'` недоступны строки `profile-avatar`,
  `appearance-theme` и раздел `accounts`, остальное — как в `'browser'`; раздел без видимых строк не показывается.
  `SettingsWindow` берёт `'telegram'` при `currentPlatform().telegram`.
- `MeetingSettings` при `meeting.telegram`: вместо выбора «Кто может войти», подсказок и заметки о ссылке — строка
  `meeting.settings.chatAccess` — «Входят участники беседы»; сохранение шлёт прежний `approvalRequired`.
- `TelegramShell.theme(): 'dark' | 'light'` и `onTheme(handler): () => void`; `TelegramApp` тему встречи берёт из
  оболочки и в `dataset.theme` сам не пишет.
- `media.end.removedTelegram` — «Ведущий завершил встречу для вас. Войти снова можно из беседы» — вместо
  `media.end.removed` при `currentPlatform().telegram`.
- Каталоги экранов: запись `tg-media` убрать, у `tg-failed` источник — `telegram/Errors.tsx`,
  `services/telegram/internal/api`; комментарий `accounts.ts:59` — вход через Telegram, шаг 6 проекта от 08.12.2026.

- [ ] **Step 1: Тесты**: `sections.test.ts` — в `'telegram'` нет `accounts`, `profile-avatar`, `appearance-theme`;
  `audio`, `video`, `sounds` есть; `'browser'` и `'desktop'` прежние. `MeetingSettings` — «встреча беседы: выбора
  входа нет, есть „Входят участники беседы“; переименование шлёт `approvalRequired` снимка»; «обычная встреча —
  выбор на месте». `TelegramApp.test.tsx` — «Telegram сменил тему посреди встречи — тема встречи следует». Сессия
  медиа — «исключение во встрече беседы — „…можно из беседы“».
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS — как в задаче 7; полный `npx vitest run`; кадры
  настроек встречи в режиме Telegram.
- [ ] **Step 5: Commit** — «Mini App: в настройках встречи беседы нет входа по подтверждению, темы и аккаунтов».

### Task 9: Документы, выкатка и живая проверка (M4, L11, README; контроллер)

**Files:**
- Create: `contracts/telegram.md`, `backlog/journal/<дата выкатки>-telegram-step3-1.md`
- Modify: `services/telegram/README.md` (:106 и разделы «Mini App: API», «Беседы и двери», «Переменные», «Выкатка и
  откат»)

- [ ] **Документы.** `contracts/telegram.md` по образцу `contracts/insight.md`: заголовки шлюза; `app/session`,
  `app/place`, `app/enter`, `app/places/current/meeting` — запрос, ответ, пределы; сессия (12 ч, продление, потолок 7
  суток); двенадцать отказов `TG_*` со статусами; что служба шлёт ядру. README: новые ручки и отказ; дверь темы и
  предпросмотр; бюджет `getChatMember`, сеть `/64`; переменные из `.env`; «Вернуть кнопку» — шаг 4; файлы «Истории»
  после выхода; откат 3.1 (ниже). Коммит — «Документы: контракт службы Telegram, README шага 3.1».
- [ ] **Перед слиянием.** Итоговая проверка ветки (ревью всей ветки); полные прогоны: ядро `fmt:check verify`,
  служба с `-race`, веб, шлюз. Слияние в локальный `main` из `/opt/ModernStreamingSystem`.
- [ ] **Выкатка** — раздел ниже. **Журнал шага** — без SHA и номеров людей.

## Порядок выкатки и отката

**Выкатка** (из `/opt/ModernStreamingSystem`, только при `backlog/bin/active-meetings.sh` = 0):

1. Метки отката: `TAG=cord-rollback-$(date +%Y%m%d-%H%M%S)`; `docker tag modern-streaming-$s:latest
   $TAG-$s:latest` для `core`, `gateway`, `telegram`.
2. `backlog/bin/deploy.sh core` — Flyway `V21`. Проверить: версия схемы 21; `SELECT count(*) FROM rooms WHERE
   place_founded` равно `SELECT count(DISTINCT room_id) FROM room_identities`.
3. `backlog/bin/deploy.sh telegram gateway` — миграция службы `0007`, новое окружение, образ Go 1.26.12, веб.
   Новых переменных в `.env` нет.
4. Без Telegram: ядро и служба здоровы, миграции службы — до 7; `PUT /internal/telegram/rooms/<uuid>/flags` на
   ядро с одним `X-Internal-Secret` — 403 (секрет — в переменной оболочки, как в README, без вывода); `POST
   /api/v1/telegram/app/place` без сессии — `401 TG_SESSION`; `app/session` с мусором — `401 TG_INIT_DATA`;
   `https://cord.online/tg#tgWebAppData=x` в обычном браузере — «Откройте Cord из Telegram», запросов к
   `/api/v1/telegram/app/*` нет; имена переменных контейнера службы — без `ADMIN_PASSWORD`, `FLEET_KEY`,
   `SESSION_SECRET`, `LIVEKIT_API_SECRET`; строка запуска службы называет бота и проверяющих; `node
   scripts/smoke.mjs` — PASS; за сутки в журнале ядра нет «SFU room … was not deleted» у закрытых встреч.
5. Владелец, на своих устройствах: Mini App открывается на iPhone, Android, Telegram Desktop, macOS и в Telegram Web
   (не «Откройте Cord из Telegram»); встреча в теме форума — дверь в теме, закреплена; название с адресом
   (`t.me/x`) в двери — не ссылка, предпросмотра нет; свернуть Telegram на три минуты во встрече — «Вход во встречу
   закончился», «Вернуться во встречу» возвращает; «Завершить для всех» — у второго участника «Встреча завершена»;
   экран «Встречи пока нет» через час с лишним — «Проверить снова» работает; бот без прав админа в супергруппе —
   экран «Cord не видит участников беседы»; язык Telegram не из восьми — Mini App по-английски; настройки встречи —
   «Входят участники беседы».

**Откат** (без идущих встреч; образы — `docker tag $TAG-<служба>:latest modern-streaming-<служба>:latest`, затем
`docker compose up -d --no-deps <служба>`):

- Веб (`gateway`) — отдельно и первым, если клиент Telegram попал на «Откройте Cord из Telegram». Прежний веб с новым
  ядром: человек, потерявший место, видит фразу про Telegram вместо «Вход во встречу закончился» — до перезагрузки.
- Служба (`telegram`): `0007` остаётся (прежний образ таблицу и индекс не читает); сессии с полем `o` прежний образ
  не примет — открытые Mini App переспросят сессию по `initData`; `compose.yaml` — вернуть коммитом, иначе прежний
  образ поднимется с новым окружением (ему его хватает).
- Ядро (`core`): `V21` остаётся — столбец с умолчанием прежний образ не трогает; поле `closedWith` он сотрёт при
  записи комнаты (после возврата нового образа итог такой закрытой встречи сидевшим не прочесть — до её открытия).
  Откат дальше образа шага 3 — по README службы («Откат ядра на образ до шага 3»).
- Код — `git revert` коммитов задачи в своём worktree и обычная выкатка.

**Шагу 4 на заметку:** привязка существующей встречи Cord не ставит `place_founded` (создатель сохраняет вход из
браузера); `release` и отвязка — пересчёт флагов по всем привязкам (M9); срока чтения тела в шлюзе нет (решение 10
журнала исполнения: он рвал запросы без тела) — при обновлении Caddy его не возвращать, срок тела держит служба;
снятие `placeLocked` (`RoomService.telegramFlags`) не обнуляет `closedWith` — после отвязки и повторной привязки
завершённой встречи сидевшие когда-то в ней снова прочтут её: в шаге 4 обнулять `closedWith` при снятии флага (одна
строка в `telegramFlags`).
