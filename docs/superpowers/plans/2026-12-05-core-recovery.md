# Сервер: звонок переживает сбой ядра, узел не «умирает» ложно — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Заморозка или перезапуск ядра больше не выкидывает людей из идущих встреч, узел объявляется мёртвым по
времени и жалобам, а не по числу промахов, и встреча не уезжает на узел, который её не вместит.

**Architecture:** Меняются условия в существующих классах ядра (`room/Lifecycle`, `media/MediaReconciler`,
`media/NodeHealth`, `media/MediaService`, `nodes/MediaNodes`), два генератора настроек, шлюз медиаузла и очередь
обращений. Новых служб и таблиц нет. Каждая задача — свой тест и свой коммит.

**Tech Stack:** Java 25, Spring Boot 4.1, JUnit 5 + AssertJ, Testcontainers (PostgreSQL 18); Node 24 (`node --test`);
Caddy 2.11; Python 3.12 (`unittest`).

**Spec:** `docs/architecture/migration-2026-12.md`, раздел «3. Правки сервера»; причины № 1, 3, 8, 9, 12, 13 таблицы
«Причины жалоб».

## Global Constraints

- Тесты ядра — в контейнере Maven, из корня рабочей копии: `/opt/cord-ops/core-test.sh` (без аргументов — как в CI;
  `-Dtest=<Класс> test` — один класс; `--format` — форматтер). Прямой вызов ниже оставлен как справка:
  `docker run --rm --network host -v cord-m2:/root/.m2 -v "$PWD":/w -w /w -v /var/run/docker.sock:/var/run/docker.sock -e TESTCONTAINERS_RYUK_DISABLED=true maven:3.9.11-eclipse-temurin-25 mvn -B -pl server test -Dtest=<Класс>`.
  Перед коммитом Java — форматтер: тот же образ, `mvn -B -q -pl server com.spotify.fmt:fmt-maven-plugin:format`;
  строки комментариев — не длиннее 100 знаков, иначе форматтер переламывает их.
- Перед последним коммитом плана — как в CI: `mvn -B -pl server fmt:check verify` (743 теста, ≈ 2 минуты).
- Применённые миграции Flyway не меняются; новых миграций в этом плане нет. Контракты (`contracts/openapi.json`,
  `contracts/errors.json`) руками не правятся.
- Комментарии и сообщения коммитов — по-русски, в стиле соседних, с «почему» и датой 05.12.2026; сообщения журнала
  (`log.warn`) — по-английски, как соседние. В конце сообщения коммита — строка
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`. Ничего не пушить.
- Существующие тесты не удаляются и не ослабляются; если существующий тест закрепляет поведение, которое план меняет
  намеренно, он переписывается под новое правило, и в отчёте это названо.

## Review Focus

1. Настоящая смерть узла с людьми по-прежнему ведёт к переезду: молчание 6 с плюс жалобы кворума (тест в задаче 2).
2. Мёртвый пустой узел перестаёт получать новые встречи через 4 с, как раньше, хотя «мёртв» теперь через 20 с
   (тест в задаче 2).
3. После перезапуска ядра ушедший участник всё же получает `EXPIRED` — через одно окно восстановления, а не никогда
   (тест в задаче 1).
4. Явный отказ ядра (403) на `/rtc` остаётся отказом и на узле с новым шлюзом (тест в задаче 7).
5. Автоблок по остальным пределам адреса (входы, новые встречи, промахи кода) работает как раньше (тест в задаче 5).

---

### Task 1: Сроки восстановления переживают простой и перезапуск ядра

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/room/Lifecycle.java` (рядом с `sweepRoom`, строка 217)
- Modify: `server/src/main/java/dev/mikki/stream/media/MediaReconciler.java:47-53` (`deadlines`)
- Test: `server/src/test/java/dev/mikki/stream/RecoveryAfterStallTest.java` (новый; каркас контекста — как у
  `MediaNodesIntegrationTest`)

**Interfaces:**
- Produces: `public boolean Lifecycle.forgive(String id)` — `@Transactional`, под замком строки комнаты;
  `static final long MediaReconciler.STALL_MS = 3_000`.

Причина: сроки (`recoveryDeadline`, `emptySince`) — по настенным часам. Ядро стояло 30 с – 3 мин или
перезапускалось, первый же `sweepRoom` переводит в `EXPIRED` всех, кто был `RECOVERING`, а пустые комнаты считает
давно пустыми — хотя люди всё это время не могли ни восстановиться, ни вернуться.

- [ ] **Step 1: Падающие тесты**
  - участник `RECOVERING`, срок истёк; `deadlines()` вызван после разрыва больше `STALL_MS` — участник остаётся
    `RECOVERING`, `recoveryDeadline == now + recoverySeconds * 1000`;
  - первый вызов `deadlines()` после старта контекста ведёт себя как разрыв;
  - тот же участник, разрыва нет — `EXPIRED` (как раньше);
  - после прощения проходит ещё одно окно без возврата участника — `EXPIRED`;
  - `emptySince` старше порога закрытия пустой комнаты, разрыв был — комната не закрыта, `emptySince == now`.
- [ ] **Step 2: Запустить** — `-Dtest=RecoveryAfterStallTest`. Ожидается FAIL.
- [ ] **Step 3: Реализовать `forgive`:** каждому участнику с `recoveryDeadline != null` —
  `max(recoveryDeadline, now + recoverySeconds)`; `emptySince`, если задан, — `now`. Возвращает, изменилось ли что-то;
  сохраняет комнату только тогда. События `room.changed` не рассылает.
- [ ] **Step 4: Реализовать в `deadlines()`:** монотонные часы (`System.nanoTime`, подменяемые в тесте); первый проход
  или разрыв больше `STALL_MS` — перед обычным проходом `forgive` по всем комнатам и одна строка `log.warn` с длиной
  разрыва в секундах.
- [ ] **Step 5: Запустить** — `-Dtest='RecoveryAfterStallTest,PostgresIntegrationTest,IdleCoreTest'`. Ожидается PASS.
- [ ] **Step 6: Commit** — «Сроки восстановления: простой и перезапуск ядра не отнимают окно у людей».

### Task 2: Здоровье узла — по времени, без догоняющих опросов

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/media/NodeHealth.java:78-84,177,278-338`
- Test: `server/src/test/java/dev/mikki/stream/NodeHealthTest.java`

**Interfaces:**
- Produces: `static final long UNREACHABLE_AFTER_MS = 4_000`, `DEAD_WITH_PEOPLE_AFTER_MS = 6_000`,
  `DEAD_EMPTY_AFTER_MS = 20_000`, `OWN_STALL_MS = 3 * PERIOD_MS`.

Причина: `fixedRate` после заморозки ядра догоняет пропущенные опросы подряд, а правила считают промахи штуками —
четыре набегают за доли секунды (727 объявлений «мёртв» за три недели). Узлы при этом живы.

- [ ] **Step 1: Падающие тесты в `NodeHealthTest`**
  - четыре промаха за 100 мс, людей нет — узел не мёртв;
  - молчание `DEAD_EMPTY_AFTER_MS`, промахов не меньше четырёх, людей нет — мёртв;
  - два промаха и жалобы кворума через 1 с после первого промаха — не мёртв; через `DEAD_WITH_PEOPLE_AFTER_MS` — мёртв;
  - один человек на узле и он жалуется: мёртв только после `DEAD_EMPTY_AFTER_MS`;
  - «недоступен» наступает при двух промахах и `UNREACHABLE_AFTER_MS` молчания;
  - между тактами прошло больше `OWN_STALL_MS` — полосы промахов всех узлов начинаются заново (`failures == 0`).
- [ ] **Step 2: Запустить** — `-Dtest=NodeHealthTest`. Ожидается FAIL на первом, третьем и последнем.
- [ ] **Step 3: Реализовать:** `@Scheduled(fixedDelay = PERIOD_MS)`; в `missed` и `assess` к порогам по числу
  промахов добавить пороги по `now - state.since`; в `tick` — монотонная отметка прошлого такта и сброс полос при
  разрыве больше `OWN_STALL_MS` (с одной строкой `log.warn`). Правило C не трогать.
- [ ] **Step 4: Запустить** — `-Dtest='NodeHealthTest,MediaNodesIntegrationTest'`. Ожидается PASS; прежние тесты,
  закреплявшие «мёртв после N промахов», переписаны на время и названы в отчёте.
- [ ] **Step 5: Commit** — «Здоровье узлов: пороги по времени, опрос без догона после простоя ядра».

### Task 3: Встреча переезжает только на узел, который её вместит

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/nodes/MediaNodes.java` (рядом с `choose`, строка 290)
- Modify: `server/src/main/java/dev/mikki/stream/media/MediaService.java:128-139` (`evacuate`)
- Test: `server/src/test/java/dev/mikki/stream/nodes/MediaNodesTest.java`,
  `server/src/test/java/dev/mikki/stream/MediaNodesIntegrationTest.java`

**Interfaces:**
- Produces: `public Optional<MediaNode> MediaNodes.refuge(String from, int people)`.

Причина: `evacuate` зовёт `choose(null)` — без размера встречи и узла: 12 человек могут уехать на 2 ядра, и уезжает
даже узел управления.

- [ ] **Step 1: Падающие тесты**
  - `refuge("a", 12)`, живой узел `b` с `cores = 2` и без людей — пусто (`PEOPLE_PER_CORE = 15` → вмещает 30; взять
    `people = 31`, чтобы тест не зависел от запаса: пусто);
  - `refuge("a", 3)` на тот же узел — `b`;
  - на `b` уже 28 человек, `people = 3` — пусто;
  - `cores = 0` (не названы) — узел подходит, как раньше;
  - горячий, выключенный, недоступный узел и сам `from` — не подходят; из подходящих — наименее загруженный;
  - интеграционный: узел мёртв, встреча не помещается ни на один живой — `mediaNode` и `mediaMoves` не изменились,
    участники не переведены в `RECOVERING`.
- [ ] **Step 2: Запустить** — `-Dtest='MediaNodesTest,MediaNodesIntegrationTest'`. Ожидается FAIL.
- [ ] **Step 3: Реализовать `refuge`** (вместимость: `участники узла по последнему опросу + people ≤ cores × PEOPLE_PER_CORE`)
  и вызвать из `evacuate` с числом участников комнаты, у которых `mediaAllowed()` и статус `CONNECTED` или
  `RECOVERING`; пусто — `log.warn` «stays: no node fits N people» и следующая комната.
- [ ] **Step 4: Запустить** — те же классы. Ожидается PASS.
- [ ] **Step 5: Commit** — «Переезд встречи — только на узел, который её вместит».

### Task 4: Сверка не стоит на молчащем узле

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/media/MediaReconciler.java:65-107` (`reconcile`)
- Test: `server/src/test/java/dev/mikki/stream/MediaReconcilerTest.java` (новый или существующий класс сверки)

Причина: проход идёт по комнатам подряд, запрос к SFU ждёт до 3 с; узел молчит — каждая его комната стоит 3 с, и
статусы всех остальных встреч запаздывают.

- [ ] **Step 1: Падающий тест:** две комнаты на разных узлах, один помечен `unreachable` — `gateway.participants` для
  его комнаты не вызван, вторая комната сверена; то же для узла, помеченного `down`.
- [ ] **Step 2: Запустить.** Ожидается FAIL.
- [ ] **Step 3: Реализовать:** в начале цикла пропускать комнату, если
  `nodes.isUnreachable(id) || nodes.isDown(id)` для `nodes.resolve(room.mediaNode).id()`.
- [ ] **Step 4: Запустить** — класс теста и `PostgresIntegrationTest`. Ожидается PASS.
- [ ] **Step 5: Commit** — «Сверка с SFU: комнаты молчащего узла не задерживают остальные».

### Task 5: Сигналинг: сбой — это 503, а предел не закрывает адрес

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/shared/Problem.java`, `media/MediaService.java:90-114`,
  `access/RateLimits.java:98-109`, `api/InternalController.java:61`
- Test: `server/src/test/java/dev/mikki/stream/SignalingGateTest.java`, `HardeningTest.java`

**Interfaces:**
- Produces: `public static Problem Problem.unavailable()` (503); `public void RateLimits.addressQuiet(String key, int limit)`.

Причина: любая ошибка проверки, включая отказ базы, превращается в 403 — клиент считает доступ отозванным. Предел
подключений сигналинга помечен «по адресу», и массовое переподключение офиса за одним NAT закрывает адрес на 30 минут.

- [ ] **Step 1: Падающие тесты**
  - чтение комнаты бросает `DataAccessException` — ответ 503, не 403;
  - неверная подпись, чужой узел, участник не в комнате, истёкшее окно — 403 (как раньше);
  - сто отказов предела сигналинга с одного адреса — блок не создан;
  - одиннадцать отказов предела входа с одного адреса — блок создан (как раньше).
- [ ] **Step 2: Запустить** — `-Dtest='SignalingGateTest,HardeningTest'`. Ожидается FAIL на первом и третьем.
- [ ] **Step 3: Реализовать.** Код ошибки для 503 — существующий в `contracts/errors.json` со статусом 503 и нейтральным
  смыслом «временно недоступно»; если подходящего нет — добавить по правилам реестра (`scripts/errors_registry.py`)
  и назвать это в отчёте. В `authorizeSignaling` отказом доступа остаются `Problem` и ошибки разбора токена, прочее —
  `unavailable()`. `addressQuiet` — тот же счётчик и тот же 429, без `perAddress()`.
- [ ] **Step 4: Запустить** — те же классы. Ожидается PASS.
- [ ] **Step 5: Commit** — «Сигналинг: сбой проверки — 503, предел подключений — не повод для автоблока».

### Task 6: Генераторы: порты из настроек, предел памяти SFU доходит до узла

**Files:**
- Modify: `scripts/backbone-config.mjs:22,62-70,140-145`, `scripts/node-config.mjs:212-239`
- Test: `scripts/backbone-config.test.mjs`, `scripts/node-config.test.mjs`

**Interfaces:**
- Produces: `export function controlServices(env: Record<string, string>): { core: number; hooks: number }`.

Причина: порт вебхуков зашит (`8090`), а установка может задать `HOOKS_PORT` — вебхуки с узлов уходили в пустой порт
(745 потерянных). `--sfu-memory-mb` менял только оценку в реестре: в `node.env` нет `SFU_MEMORY`, предел контейнера
остаётся 1 ГБ (OOM 29.10.2026).

- [ ] **Step 1: Падающие тесты**
  - `controlServices({ HOOKS_PORT: '18090' })` → `{ core: 8080, hooks: 18090 }`; пустой объект → `{ core: 8080, hooks: 8090 }`;
    нечисловой или вне 1–65535 `HOOKS_PORT` — исключение с именем переменной;
  - конфигурация магистрали узла управления, собранная при `HOOKS_PORT=18090`, проксирует `hooks.<id>.cord` на
    `127.0.0.1:18090`;
  - `node.env` узла с `sfuMemoryMb = 4096` содержит `SFU_MEMORY=4096m` и `SFU_GOMEMLIMIT=3686MiB` (90 %); с 1024 —
    `SFU_MEMORY=1024m` и `SFU_GOMEMLIMIT=921MiB`.
- [ ] **Step 2: Запустить** — `node --test scripts/backbone-config.test.mjs scripts/node-config.test.mjs`. Ожидается FAIL.
- [ ] **Step 3: Реализовать;** `CONTROL_SERVICES` остаётся экспортом значений по умолчанию.
- [ ] **Step 4: Запустить** — те же файлы и `node --test scripts/*.test.mjs`. Ожидается PASS.
- [ ] **Step 5: Commit** — «Генераторы узлов: порт вебхуков из настроек, предел памяти SFU — в настройки узла».

### Task 7: Шлюз узла пропускает `/rtc`, когда ядро недоступно

**Files:**
- Modify: `infra/Caddyfile.node:25-38`
- Create: `infra/caddy-node-test.sh` (проверка в контейнерах, по образцу `infra/csp-check.sh`)

Причина: каждое подключение и восстановление сигналинга на узле ждёт ответа ядра. Ядро недоступно — люди на здоровом
узле не могут восстановить связь, хотя токен LiveKit проверяет сам (подпись, срок, комната).

- [ ] **Step 1: Написать `infra/caddy-node-test.sh`:** поднимает `caddy:2.11.3-alpine` с `Caddyfile.node` и две
  заглушки (ядро и SFU) в одной сети Docker, проверяет `curl`-ом через PROXY protocol (как `scripts/smoke.mjs`):
  ядро отвечает 200 — запрос дошёл до SFU; 403 — клиент получил 403, до SFU не дошло; 502, 503, 504 — дошёл до SFU;
  ядро выключено — дошёл до SFU; ядро молчит дольше 2 с — дошёл до SFU не позже чем через 3 с. Выход 0 — всё сошлось.
- [ ] **Step 2: Запустить** — `bash infra/caddy-node-test.sh`. Ожидается FAIL на случаях 5xx, «выключено» и «молчит».
- [ ] **Step 3: Реализовать в `Caddyfile.node`:** `forward_auth` заменить развёрнутой формой (обратный прокси к ядру с
  разбором ответа, по документации Caddy 2.11 — свериться через Context7): 2xx — дальше к SFU; 5xx, ошибка
  соединения и таймаут 2 с — тоже к SFU, с заголовком ответа `X-Cord-Auth: skipped`; остальные коды — клиенту как есть.
  Шапка-комментарий: что изменилось и чем это ограничено (отозванный участник при мёртвом ядре проходит, пока жив его
  токен; ядро, вернувшись, убирает его сверкой).
- [ ] **Step 4: Запустить** — `bash infra/caddy-node-test.sh`. Ожидается PASS.
- [ ] **Step 5: Commit** — «Шлюз узла: сигналинг не ждёт недоступное ядро».

### Task 8: Одно неотправленное обращение не останавливает очередь

**Files:**
- Modify: `services/cord_services/support.py:46-82`
- Test: `services/tests/test_support.py` (или существующий модуль с тестами `SupportRelay`)

Причина: очередь идёт по порядку и останавливается на первой ошибке — одно обращение, которое Telegram не принял,
навсегда закрывает путь остальным (доставлено 0 из 6).

- [ ] **Step 1: Падающие тесты**
  - три обращения, отправка второго бросает `HTTPException` — первое и третье отправлены и отмечены `sent`,
    `deliver()` вернул 2;
  - обращение, не принятое в прошлом круге, не отправляется повторно раньше своей отсрочки: 5 мин, затем 10, 20,
    не больше 60 мин;
  - очередь недоступна (ядро не ответило) — исключение наружу, как раньше.
- [ ] **Step 2: Запустить** — `docker compose run --rm --no-deps --network none --entrypoint python -v "$PWD/services/tests:/tests:ro" -e PYTHONPATH=/app:/tests services -m unittest test_support -v`. Ожидается FAIL.
- [ ] **Step 3: Реализовать:** отсрочки — в памяти объекта по номеру обращения (часы подменяются в тесте); в журнал —
  одно предупреждение на круг с числом неотправленных, без текста отказа Telegram.
- [ ] **Step 4: Запустить** — тот же модуль и весь набор служб (`-m unittest discover -s /tests`). Ожидается PASS.
- [ ] **Step 5: Полная проверка плана** — `mvn -B -pl server fmt:check verify`; `node --test scripts/*.test.mjs`;
  `bash infra/caddy-node-test.sh`. Ожидается: всё зелёное.
- [ ] **Step 6: Commit** — «Обращения: неотправленное ждёт своей отсрочки, остальные идут».
