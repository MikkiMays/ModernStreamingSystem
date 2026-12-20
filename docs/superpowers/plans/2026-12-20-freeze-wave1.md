# Замирания камеры, волна 1: метрики и поведение на упорядоченном пути — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** дать измерения, которых не хватило расследованию замираний (итог звонка строкой на вход, разрезы
десятисекундной сводки, метка `kind`), и убрать то, чего переезд ядра в Москву не лечит: камера ступенью ниже и честная
подсказка на пути TCP/VPN, отказ от перезахвата камеры, когда кодировщику просто не дали полосы, причина остановки
камеры у зрителя.

**Architecture:** клиент считает всё из уже идущих опросов статистики (новых `getStats` нет) в маленьких чистых
модулях; сессия только соединяет их. Десятисекундная сводка несёт новые необязательные поля → ядро кладёт их в метры
Prometheus (время и разрезы — в VictoriaMetrics). Итог звонка несёт те же разрезы на весь звонок → ядро шлёт службе
`insight` факт `call` → строка `insight.an_calls` (человек, встреча, сессия аналитики → платформа). Остановка камеры
издателя доходит до зрителей через ядро полем участника (как `deafened`). Все поля необязательны в обе стороны: веб,
ядро и `insight` выкатываются в любом порядке.

**Tech Stack:** TypeScript / React 19 / vitest (`web/`), Java 25 / Spring / Micrometer (`server/`), Rust / sqlx
(`rust/insight`), VictoriaMetrics (`infra/monitoring`).

**Spec:** `/opt/cord-ops/ledgers/2026-12-20-camera-freezes/report.md` (П1–П8, М1–М5, К1–К5) и решение владельца 20.12:
«делать… максимальную стабильность и надёжность… если проблема в VPN, то можно вывести человеку предупреждалку…
через Telegram всё должно хорошо работать» — отступление от X10/R192 для упорядоченного пути разрешено.

## Global Constraints

- R189: камера не меняет кодек посреди потока; ступень — только `setParameters` на месте (`retune.ts`), без
  переопубликации. Лестница `docs/codecs.md` (AV1 → H.265 → VP9 → H.264) и кодеки SFU не трогаются.
- Отступление от X10/R192 («канал кадр не трогает») — **только** при `link.ordered` (TCP/TLS) и признаках беды; на UDP
  канал кадр по-прежнему не трогает.
- Применённые миграции не правятся: у `insight` — новая `0002_calls.sql`; у ядра миграций в этой волне нет.
- Контракты (`contracts/openapi.json`, `web/src/api/generated.ts`) — только `backlog/bin/gen-contracts.sh`.
- Новое поле `RoomState` — `@JsonInclude(NON_NULL)`.
- П8: в сводках и итогах — только числа в пределах и слова из перечислений; ни имён, ни адресов.
- Тексты — в каталоге на все восемь языков (`cord-i18n`), по-русски — исходник.
- Не в этой волне: слои камеры (К1), SFU 1.13.11 (И3), проба UDP на медиапорту (К3), факты по времени (М3).
- Ничего не выкатывать и не пушить; e2e против продукта не гонять. Тяжёлое — только при «Живых встреч нет».
- Коммиты — по задаче, по-русски, автор `Claude <noreply@anthropic.com>`.

## Review Focus

1. **Браузер без `totalFreezesDuration` или `freezeCount` (Firefox)** — гистограмма длительностей не выдумывается:
   замирания без длительности в корзины не идут (тест задачи 2).
2. **Старое ядро + новый веб и наоборот** — неизвестные поля пропускаются, отсутствующие — `null`: сводка и итог не
   отвергаются целиком (тесты задач 6, 7: прежние конструкторы и тело без новых полей).
3. **Камера и правда встала, а канал заодно узкий** — если источник кадров молчит (`media-source`), перезахват идёт как
   прежде; без свидетельства источника придержка не дольше 30 с (тест задачи 4).
4. **Устаревшая пометка «камера на паузе»** (издатель упал, не сняв её) — пометка живёт только в том же поколении
   участника и при `CONNECTED`; у зрителя она гаснет сама (тест задачи 5).
5. **Упорядоченный, но здоровый путь** (TCP, оборот 30 мс, замираний нет) — ни ступени, ни подсказки; подсказка,
   закрытая человеком, во встрече не возвращается (тесты задач 8, 9).

---

## Файлы

| Файл | Что в нём |
| --- | --- |
| `infra/monitoring/scrape.yml`, `scrape.hub.yml` | М4: у `cord_rx_*` класс дорожки возвращается в `kind` |
| `web/src/media/freeze-stats.ts` (новый) | источник видео, счёт замираний по источнику и корзинам, счёт пауз SFU |
| `web/src/media/rx-quality.ts`, `call-quality.ts` | новые поля сводки и итога |
| `web/src/media/path-retry.ts` | `RetryLog`: попытки сторожа пути и исход |
| `web/src/media/encoder-health.ts` | кадры источника, полоса отправителя, цель кодировщика; `encoderStarved` |
| `web/src/media/camera-guard.ts` | К4: «захват встал» и «кодировщику не дали полосы» |
| `web/src/media/ordered-path.ts` (новый) | К2: беда на упорядоченном пути и правило показа подсказки |
| `web/src/media/session.ts`, `web/src/core/meeting.ts` | проводка |
| `web/src/ui/MeetingView.tsx`, `Stage.tsx`, локали | подсказка пути; причина остановки камеры у зрителя |
| `server/.../activity/RxQuality.java`, `ClientQuality.java`, `InsightFacts.java`, `ClientErrors.java` | приём полей, метры, факт `call` |
| `server/.../room/{Contracts,RoomState,RoomService}.java`, `config/OpenApiConfig.java` | команда `camera.hold`, поле участника `cameraHold` |
| `rust/insight/migrations/0002_calls.sql`, `src/{db,fact}.rs`, `src/engine/{facts,store}.rs` | факт `call` → `an_calls` |
| `docs/observability.md`, `contracts/insight.md`, `backlog/DECISIONS.md` | описание метрик, факта, отступления от X10/R192 |

Общие имена полей (одни и те же в сводке `net`, в итоге звонка, в факте `call` — там в `snake_case`):
`freezesCamera`, `freezesScreen`, `freezesCinema`, `freezeLe300`, `freezeLe1s`, `freezeLe3s`, `freezeGt3s`, `pauses`,
`pauseSeconds`, `retriesRecovered`, `retriesUnchanged`, `retriesSkipped`. Все — неотрицательные целые, все необязательны.

---

### Task 1: М4 — метка `kind` у `cord_rx_*`

**Files:** Modify `infra/monitoring/scrape.yml`, `infra/monitoring/scrape.hub.yml` (задание `core`),
`scripts/scrape-roles.test.mjs`, `docs/observability.md` (§5, строка о метке).

Решение: метку цели не переименовываем (на `kind: local|remote` стоит пульт — `services/fleet/fleet/metrics.py`, и он же
читает `exported_kind` у `cord_integrations_active` и `cord_server_load_share`) и `honor_labels` не включаем (сломало бы
эти же запросы пульта). Правка точечная — `metric_relabel_configs` задания `core`: у рядов `cord_rx_.+` значение
`exported_kind` переносится в `kind`, `exported_kind` снимается. Цена ошибки: у `cord_rx_*` пропадает `kind=local|remote`
— его никто не читает (правила и дашборды держатся на `job` и `machine`).

- [ ] **Step 1:** тест в `scripts/scrape-roles.test.mjs`: «у задания core в обеих ролях класс дорожки cord_rx возвращён
  в kind» — в тексте обоих файлов между `job_name: core` и следующим `job_name:` есть `metric_relabel_configs` с
  `source_labels: [__name__, exported_kind]`, `regex: 'cord_rx_.+;(.+)'`, `target_label: kind` и вторым правилом
  `regex: 'cord_rx_.+'`, `target_label: exported_kind`, `replacement: ''`.
- [ ] **Step 2:** `node --test scripts/scrape-roles.test.mjs` → новый тест падает.
- [ ] **Step 3:** два правила в оба файла, с комментарием «зачем».
- [ ] **Step 4:** `node --test scripts/scrape-roles.test.mjs` → всё зелёное; `bash infra/monitoring/roles-test.sh` → выход 0.
- [ ] **Step 5:** живая проверка без продукта: одноразовый `victoria-metrics` того же образа с этим `scrape.yml`
  (цель `core` — заглушка с тремя рядами: `cord_rx_target_ms_count{kind="video"}`, `cord_integrations_active{kind="music"}`,
  `jvm_threads_live_threads`) → у первого `kind="video"` без `exported_kind`, у второго `kind="local"`,
  `exported_kind="music"`, у третьего `kind="local"`. Контейнер убрать.
- [ ] **Step 6:** коммит «Мониторинг: класс дорожки cord_rx возвращён в метку kind».

### Task 2: М2 (веб) — замирания по источнику, длительности, паузы SFU, сторож пути

**Files:** Create `web/src/media/freeze-stats.ts`, `freeze-stats.test.ts`. Modify `rx-quality.ts`, `rx-quality.test.ts`,
`path-retry.ts`, `path-retry.test.ts`, `playout-control.ts` (поле `source` у дорожки и замера).

**Interfaces (produces):**

```ts
// freeze-stats.ts
export type VideoSource = 'camera' | 'screen' | 'cinema';
/** Границы корзин длительности, с: ≤0,3 / ≤1 / ≤3 / дольше. */
export const FREEZE_EDGES_S = [0.3, 1, 3] as const;
export interface FreezeTally { camera: number; screen: number; cinema: number; lengths: [number, number, number, number] }
export function emptyTally(): FreezeTally;
/** `count` замираний источника за `seconds` секунд (разности счётчиков); `seconds` ≤ 0 — длительность неизвестна. */
export function tallyFreezes(tally: FreezeTally, source: VideoSource, count: number, seconds: number): void;
/** Поля сводки и итога из счёта; нулевые не пишутся. */
export function freezeFields(tally: FreezeTally): FreezeFields; // freezesCamera … freezeGt3s
export class PauseMeter {
  begin(id: string, now: number): void; end(id: string, now: number): void;
  retain(ids: ReadonlySet<string>, now: number): void;
  /** Сколько пауз началось и сколько секунд длились с прошлого вызова (идущая — до `now`). */
  take(now: number): { count: number; seconds: number };
}
// path-retry.ts
export type RetryOutcome = 'recovered' | 'unchanged' | 'skipped';
export const RETRY_VERDICT_MS = 20_000;
export class RetryLog { skipped(): void; started(now: number): void; observe(bad: boolean, now: number): void; take(): RetryOutcome[] }
// rx-quality.ts
RxObservation.source?: VideoSource;
RxNet: + двенадцать общих полей;  RxQuality.notePauses({count, seconds}); RxQuality.noteRetries(outcomes)
```

Правила: несколько замираний за один опрос делят длительность поровну; замирание без длительности в корзины не идёт;
`freezes` (прежнее поле) остаётся суммой по источникам; замер видео без `source` — `camera`. `RetryLog`: исход
`recovered` — первый хороший замер после `started`; `unchanged` — путь всё ещё плохой через `RETRY_VERDICT_MS` или
началась следующая попытка; `skipped` — проба UDP сказала «закрыт».

- [ ] **Step 1:** тесты `freeze-stats.test.ts`: корзины (`0.3` → первая, `0.31` → вторая, `3` → третья, `3.01` →
  четвёртая); `tallyFreezes(t,'screen',4,2)` → `screen 4`, вторая корзина `+4`; `seconds 0` → источник `+n`, корзины
  без изменений; `PauseMeter`: пауза 4 с, целиком в окне → `{1, 4}`; идущая пауза делится между окнами без двойного
  счёта (`begin 0`, `take 10` → `{1,10}`, `take 15` → `{0,5}`); `retain` закрывает ушедшую.
- [ ] **Step 2:** тесты `rx-quality.test.ts`: сводка с камерой и показом → `net.freezesCamera`, `net.freezesScreen`,
  `net.freezes` = сумма, корзины; `notePauses`/`noteRetries` → `pauses`, `pauseSeconds` (целые секунды, потолок 600
  на окно), `retriesRecovered|Unchanged|Skipped`; окно без событий полей не несёт.
- [ ] **Step 3:** тесты `path-retry.test.ts` на `RetryLog`: три исхода и «новая попытка закрывает прежнюю как unchanged».
- [ ] **Step 4:** прогон — падают.
- [ ] **Step 5:** реализация.
- [ ] **Step 6:** `npx vitest run src/media/freeze-stats.test.ts src/media/rx-quality.test.ts src/media/path-retry.test.ts` → зелёные.
- [ ] **Step 7:** коммит «Сводка приёма: замирания по источнику и длительности, паузы SFU, исходы сторожа пути (М2)».

### Task 3: М1 (веб) — итог звонка с разрезами и сессией аналитики

**Files:** Modify `web/src/media/call-quality.ts`, `call-quality.test.ts`, `web/src/core/insight.ts` (вынести
`sessionId()`), `web/src/core/meeting.ts` (`report`).

**Interfaces:** `CallReport` + двенадцать общих полей + `sid?: string` (сессия аналитики, 16–64 знака base64url).
`CallQuality.observeVideo(observations: readonly RxObservation[])`,
`CallQuality.notePauses({count, seconds})`, `CallQuality.noteRetries(outcomes)`. Платформу клиент не называет: её знает
`insight` по `sid` (`an_sessions`), а род клиента ядро берёт из `X-Cord-Client`.

- [ ] **Step 1:** тесты: `observeVideo` двумя опросами → `summary()` несёт `freezesCamera`/`freezesScreen` и корзины;
  паузы и исходы суммируются за звонок; без событий полей нет; потолки (`100_000` замираний, секунды паузы ≤ `seconds`).
- [ ] **Step 2:** прогон — падают. **Step 3:** реализация; `meeting.report` добавляет `sid`.
- [ ] **Step 4:** `npx vitest run src/media/call-quality.test.ts` → зелёные. **Step 5:** коммит «Итог звонка: разрезы
  замираний, паузы SFU, исходы сторожа пути, сессия аналитики (М1)».

### Task 4: К4 (издатель) — «захват встал» и «кодировщику не дали полосы»

**Files:** Modify `web/src/media/encoder-health.ts` (+тест), `camera-guard.ts` (+тест), `web/src/core/failure.ts`
(`camera-starved` в `KINDS`; машинная строка-подробность уходит в аналитику), `server/.../activity/ClientErrors.java`
(`camera-starved` в `KINDS`).

**Interfaces:**

```ts
// encoder-health.ts
UpstreamReading: + sourceFrames: number | null   // media-source.frames
                 + availableBps: number | null   // availableOutgoingBitrate выбранной пары
                 + targetBps: number | null      // сумма targetBitrate слоёв
/** Самый скромный слой — 100 кбит/с (`profiles.ts`): полосы меньше — кодировать нечем. */
export const STARVED_BPS = 100_000;
export function encoderStarved(s: { limitation: string; availableBps: number | null; targetBps: number | null }): boolean;
// camera-guard.ts
CameraLook: + capture: 'flowing' | 'stopped' | 'unknown';  + starved: boolean;
CameraKind: + 'camera-starved';
GuardDeps: + starving: (active: boolean) => void;
export const STARVED_PATIENCE_MS = 30_000;
```

Правило сторожа при кадрах, стоящих `STALL_MS`: источник молчит (`stopped`) → `stalled`, как прежде; полосы нет
(`starved`) и источник идёт (`flowing`) → не перезахватывать вовсе, `camera-starved` один раз, `starving(true)`; полосы
нет, а об источнике неизвестно → придержать до `STARVED_PATIENCE_MS`, потом `stalled`; полоса есть → `stalled`, как
прежде. Кадры пошли → `starving(false)`. Цена ошибки: если полосы и правда нет, а захват встал одновременно и браузер
не отдаёт `media-source`, камера стоит до 30 с вместо 6.

- [ ] **Step 1:** тесты `encoder-health.test.ts`: `readUpstream` читает три новых поля; `encoderStarved`: `bandwidth` →
  да; `availableBps 80_000` → да; `targetBps 0` → да; `unknown` + `availableBps 900_000` → нет; всё `null` → нет.
- [ ] **Step 2:** тесты `camera-guard.test.ts`: четыре случая правила выше + «кадры пошли — `starving(false)`» +
  «`camera-starved` один раз за остановку»; прежние тесты получают `capture: 'unknown', starved: false`.
- [ ] **Step 3:** прогон — падают. **Step 4:** реализация. **Step 5:** прогон двух файлов и `failure.test.ts` → зелёные.
- [ ] **Step 6:** коммит «Сторож камеры: кодировщик без полосы — не повод перезахватывать (К4)».

### Task 5: К4 (зритель) — причина остановки камеры издателя

**Files:** Modify `server/.../room/Contracts.java` (`camera\\.hold` в `COMMAND_TYPES`, `cameraHold` в `Participant`),
`RoomState.java` (`Member.cameraHold`, `cameraHoldGeneration`, оба `NON_NULL`), `RoomService.java` (команда, снимок),
`config/OpenApiConfig.java` (поле необязательно), тест ядра рядом с тестом `self.deafen`; контракты — генератором;
`web/src/media/session.ts` (`cameraHold: Store<'link' | 'device' | null>`), `web/src/core/meeting.ts` (команда на
смену, придержанные камеры — к `setRecoveringPeople`), `web/src/ui/Stage.tsx`, локали `stage.cameraHeldLink`,
`stage.cameraHeldDevice`.

Команда `camera.hold`, `text`: `link` (кодировщику не дали полосы), `device` (сторож лечит захват), пусто — снято.
Ядро хранит слово и поколение участника; в снимке `cameraHold` есть, только пока участник `CONNECTED` в том же
поколении. Зритель: пометка главнее «Картинка не обновляется» и «слабая связь» на плитке этой камеры; сторож чужих
камер такую камеру не переподписывает.

Тексты (ru): `cameraHeldLink` — «Камера на паузе: у собеседника слабая связь», `cameraHeldDevice` — «Камера
собеседника переподключается…».

- [ ] **Step 1:** тест ядра: `camera.hold` `link` → в снимке у участника `cameraHold: "link"`, событие `room.changed`;
  пустой текст → поля нет; чужое слово → поля нет; после смены поколения (переподключение) поля нет.
- [ ] **Step 2:** точечный прогон в контейнере Maven — падает. **Step 3:** реализация ядра. **Step 4:** прогон — зелёный.
- [ ] **Step 5:** (после задачи 6) `backlog/bin/gen-contracts.sh`.
- [ ] **Step 6:** тесты веба: `Stage` показывает слова по `cameraHold` поверх `silent`; `meeting` шлёт команду только на
  смену. **Step 7:** реализация веба, локали. **Step 8:** прогон, `node scripts/i18n/coverage.mjs`.
- [ ] **Step 9:** коммиты «Ядро: пометка участника cameraHold…» и «Зрителю — причина остановки камеры издателя (К4)».

### Task 6: М1 и М2 (ядро) — приём полей, метры, факт `call`

**Files:** Modify `RxQuality.java` (`Net`), `ClientQuality.java` (`Report`, `record`), `InsightFacts.java` (`call`),
`api/ApiController.java` (род клиента из `X-Cord-Client`); тесты `RxQualityTest`/`ActivityTest`/`InsightFactsTest`.

`Net` и `Report` получают двенадцать общих полей (`Integer`, `@Min(0)`, потолки: замирания `100_000`, секунды паузы
`86_400` у итога и `600` у сводки, исходы `1_000`); `Report` — ещё `sid` (`^[A-Za-z0-9_-]{16,64}$`). Прежние
конструкторы остаются. Метры из сводки:

| Метр | Метки |
| --- | --- |
| `cord.rx.freezes` | `source=camera\|screen\|cinema` |
| `cord.rx.freeze.lengths` | `length=le300ms\|le1s\|le3s\|gt3s` |
| `cord.rx.video.pauses`, `cord.rx.video.pause.seconds` | — |
| `cord.client.path.retries` | `outcome=recovered\|unchanged\|skipped` |

Метки `kind` у новых метров нет (её затирает цель). Факт `call` — человеку (`member.human()`), даже когда строки
встречи нет: `room`, `profile`, `client`, `sid`, `seconds`, `path`, `codec`, `publish_codec`, `rtt`, `loss` (0…1),
`jitter`, `bitrate`, `freezes`, `freeze_s`, `lossy_s` и двенадцать общих полей в `snake_case`.

- [ ] **Step 1:** тесты: сводка с новыми полями двигает счётчики с метками; итог с новыми полями даёт факт `call` с
  названными полями; тело без новых полей принимается как раньше. **Step 2:** точечный прогон — падают.
- [ ] **Step 3:** реализация. **Step 4:** `-Dtest=…` зелёные, `fmt:check`.
- [ ] **Step 5:** коммит «Ядро: разрезы замираний в метрах, итог звонка — фактом call (М1, М2)».

### Task 7: М1 (insight) — `an_calls`

**Files:** Create `rust/insight/migrations/0002_calls.sql`. Modify `src/db.rs` (вторая миграция), `src/fact.rs`
(`call` в `TYPES`), `src/engine/facts.rs`, `src/engine/store.rs`, `src/retention.rs` (срок сводных строк),
`tests/db/facts.rs`, `contracts/insight.md`.

`an_calls`: `id` identity, `at timestamptz`, `day date`, `room text` (псевдоним), `person_id bigint` (FK → `an_persons`,
`ON DELETE CASCADE`, может быть `NULL`), `sid text` (без FK), `client text`, `seconds int`, `path text`, `codec text`,
`publish_codec text`, `rtt_ms int NULL`, `loss double precision NULL`, `jitter_ms int NULL`, `bitrate_kbps int NULL`,
`freezes int`, `freeze_s int`, `lossy_s int`, двенадцать общих столбцов `int NOT NULL DEFAULT 0`. Индексы — `(day)`,
`(person_id, at)`. Платформа — соединением `an_calls.sid = an_sessions.sid` (ОС, браузер, класс, страна, ASN, VPN).

- [ ] **Step 1:** тест `a_call_report_becomes_a_row_per_entry_with_its_person_and_session`: два человека, два факта
  `call` (TCP с замираниями и UDP без) → две строки, `person_id` разные, соединение с `an_sessions` по `sid` даёт
  браузер; повтор пачки строк не удваивает; факт без `profile` даёт строку с `person_id IS NULL`.
- [ ] **Step 2:** `DATABASE_URL=… rust/cargo.sh test -p cord-insight call_report` — падает. **Step 3:** реализация.
- [ ] **Step 4:** `rust/cargo.sh fmt --check`, `clippy`, тесты службы — зелёные.
- [ ] **Step 5:** коммит «insight: итог звонка строкой на вход — an_calls (М1)».

### Task 8: К2 — камера ступенью ниже на упорядоченном пути

**Files:** Create `web/src/media/ordered-path.ts`, `ordered-path.test.ts`. Modify `session.ts`, `camera-load.ts`
(комментарий об отступлении), `backlog/DECISIONS.md`.

```ts
export interface PathSample {
  path: LinkPath; rttMs: number | null; jitterMs: number | null;
  /** Замираний чужих камер с прошлого замера. */ cameraFreezes: number;
  /** Свою отдачу душит канал (`starvedUplink`). */ starved: boolean;
}
export const TROUBLE_RTT_MS = 250; export const TROUBLE_JITTER_MS = 60;
export const TROUBLE_SAMPLES = 3; export const TROUBLE_WINDOW_MS = 30_000;
export const CALM_MS = 60_000; export const MAX_CALM_MS = 480_000; export const DIRECT_MS = 6_000;
export function pathTroubled(sample: PathSample): boolean; // только при isOrdered(path)
export class OrderedPath { readonly troubled: boolean; observe(sample: PathSample, now: number): boolean; reset(): void }
```

`troubled` включается после `TROUBLE_SAMPLES` плохих замеров за `TROUBLE_WINDOW_MS`; выключается через `CALM_MS` без
плохих замеров или через `DIRECT_MS` на пути `direct-udp`/`relay-udp`; путь `unknown` ничего не меняет; сорвалось в
течение минуты после возврата — терпение вдвое, до `MAX_CALM_MS`. Сессия: ступень камеры = ступень нагрузки + 1 при
`troubled`, не глубже лестницы `cameraLoadLadder`; применяется тем же `retuneCamera`; в журнал камеры — `camera-path`.

- [ ] **Step 1:** тесты: UDP с оборотом 800 мс — не `troubled`; TCP, оборот 30, без замираний, пять минут — не
  `troubled`; TCP и три замера с замираниями за 30 с — `troubled`; минута тишины — обратно; путь стал `direct-udp` —
  обратно через 6 с; `unknown` не возвращает; срыв после возврата удваивает терпение.
- [ ] **Step 2:** падают. **Step 3:** реализация и проводка. **Step 4:** `npx vitest run src/media/ordered-path.test.ts
  src/media/camera-load.test.ts src/media/session.test.ts` → зелёные.
- [ ] **Step 5:** коммит «Камера ступенью ниже, пока путь TCP/VPN и ему плохо (К2)».

### Task 9: К2 — подсказка человеку

**Files:** Modify `ordered-path.ts` (`PathHint`), `session.ts` (`pathHint: Store<boolean>`, `dismissPathHint()`),
`web/src/ui/MeetingView.tsx` (`ControlNotice`), `stage.css`, локали `meeting.view.pathHint`, `pathHintTelegram`,
`pathHintDismiss`; тесты `meeting-view.test.tsx`, `ordered-path.test.ts`. Облик — от текущей тихой строки
(`control-banner`), через скилл `frontend-design`.

```ts
export const HINT_SHOW_MS = 20_000; export const HINT_REPEAT_MS = 600_000;
export class PathHint { observe(troubled: boolean, now: number): boolean /* видна ли */; dismiss(): void }
```

Строка видна `HINT_SHOW_MS` с начала беды, повторяется не чаще раза в `HINT_REPEAT_MS`, пока беда длится; закрытая
человеком — до конца встречи не возвращается; строка удержания и «восстанавливаем» старше неё (одна строка за раз).

Тексты (ru): `pathHint` — «Соединение идёт через VPN или запасным путём — видео может подвисать. Если у вас включён
VPN, выключите его для Cord.»; `pathHintTelegram` — «Соединение идёт через VPN или запасным путём — видео может
подвисать. Если мешает, откройте встречу в браузере без VPN.»; `pathHintDismiss` — «Скрыть».

- [ ] **Step 1:** тесты `PathHint` (показ, срок, повтор, закрытие) и `ControlNotice` (строка есть при `pathHint`, нет
  без него, удержание старше, в Telegram — свой текст, «Скрыть» зовёт обработчик).
- [ ] **Step 2:** падают. **Step 3:** реализация, восемь локалей. **Step 4:** тесты, `node scripts/i18n/check.mjs`,
  `coverage.mjs` → зелёные. **Step 5:** коммит «Подсказка: связь идёт через VPN или TCP (К2)».

### Task 10: проводка М2 в сессии, документы, сквозная проверка

**Files:** Modify `session.ts` (источник видео у замеров, `PauseMeter` на `TrackStreamStateChanged`, `RetryLog` в
`restartIce`, подробность `camera-stalled`: `bwe=<кбит|na> lim=<причина> vis=<0|1> src=<flowing|stopped|na>`),
`docs/observability.md` (§4, §15), `infra/monitoring/grafana/dashboards.mjs` (+ порождённый JSON): четыре ряда на
«Cord — медиа».

- [ ] **Step 1:** проводка; `npx tsc -b`. **Step 2:** `grep` `web/e2e/*.spec.ts` на «Картинка не обновляется»,
  `control-banner`, `data-hold-notice`, `camera-stalled` — поправить ожидания, если задеты.
- [ ] **Step 3:** при «Живых встреч нет»: `npx vitest run` целиком, `npm run format:check`, i18n-проверки,
  `npm run build`; ядро — `fmt:check verify`; `insight` — тесты; `backlog/bin/gen-contracts.sh` (без расхождений).
- [ ] **Step 4:** коммиты «Сессия: источник видео, паузы SFU и сторож пути — в сводку и итог (М2)», «Документы…».

## Выкатка и откат (после ревью волны 20.12.2026)

Службы: `core` (поля сводки и итога, `camera.hold`, факт `call`), `gateway` (веб), `insight` (`an_calls`, миграция
`0002_calls.sql`). Поля необязательны в обе стороны — порядок любой; удобнее `insight` → `core` → `gateway`: факты
`call` от нового ядра старый `insight` отбрасывает поштучно как незнакомые (со счётчиком, пачка проходит), а веб без
нового ядра шлёт `camera.hold` впустую (повтор не чаще раза в минуту и только пока своя камера стоит). Метки отката —
на все три службы.

Откат `insight` с этой волны — **сначала** отметка миграции, таблица остаётся (`docs/RELEASE.md` §5 «Откат»):
`DELETE FROM insight._sqlx_migrations WHERE version = 2;` — иначе прежний образ не поднимется (`VersionMissing(2)`).
Миграция `0002_calls.sql` — `IF NOT EXISTS`: повторная выкатка примет оставленную таблицу со строками. С этой волны
`insight` сам пропускает миграции новее себя (`set_ignore_missing`), и следующий откат шага не потребует.
