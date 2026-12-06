# Клиент: ложные перезапуски камеры и ложные переподключения — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Убрать из веб-клиента пять механизмов, из-за которых камера «моргает» у всех, человек видит «Восстанавливаем
связь» без обрыва, а встреча заканчивается при живом медиа.

**Architecture:** Правятся условия срабатывания существующих сторожей, сами сторожи остаются. Решения выносятся в
чистые функции рядом с уже существующими (`encoder-health.ts`, `local-networks.ts`, `path-retry.ts`), `session.ts`
только передаёт им данные. Каждая задача — свой тест и свой коммит.

**Tech Stack:** TypeScript, React 19, `livekit-client` 2.22.4 (версию не менять — это шаг 2а), Vitest, Prettier.

**Spec:** `docs/architecture/migration-2026-12.md`, раздел «2. Правки клиента»; причины № 2, 5, 6 таблицы «Причины
жалоб» там же.

## Global Constraints

- Рабочий каталог — `web/`. Проверка задачи: `npx vitest run <файлы задачи>`; перед последним коммитом —
  `npm test`, `npx tsc -b`, `npm run format:check`.
- Документированные случаи остаются рабочими — у каждого есть тест, он не удаляется и не ослабляется:
  R119 (толчок на живом узком канале хуже бездействия), R151 (опоздавший сигнал при идущем медиа — не потеря),
  R195 (VPN, включённый посреди встречи, виден по новому адресу), T50 (смена адреса — не ждать таймаута пинга).
- В каждом изменённом файле шапка-комментарий дополняется абзацем «что изменено 05.12.2026 и почему» — по-русски,
  в стиле соседних абзацев. Новых зависимостей нет.
- Файлы кодеков (`codec-policy.ts`, `codec-planner.ts`, `decode-caps.ts`, `profiles.ts`) не трогаются.
- Коммиты по-русски, автор `Claude <noreply@anthropic.com>`, в конце сообщения строка
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Review Focus

1. Настоящая остановка кодировщика в Firefox и Safari по-прежнему лечится: кадры стоят 6 с при активном слое —
   `stalled` (тест в задаче 1).
2. VPN включили посреди встречи, путь умер: переподключение начинается не позже прежнего — его даёт сторож молчания,
   а не отпечаток сетей (тест в задаче 2).
3. iPhone на сотовой сети с плохим путём, включили Wi-Fi: перезапуск ICE по-прежнему происходит сразу после
   подтверждённой смены сетей (тест в задаче 3).
4. Сигнал не вернулся и медиа остановилось: «Восстанавливаем связь» появляется сразу, удержание не длится
   (тест в задаче 4).
5. Участника действительно исключили: 410 на снимке по-прежнему заканчивает встречу (тест в задаче 6).

---

### Task 1: Сторож камеры не принимает «никто не смотрит» за поломку

**Files:**
- Modify: `web/src/media/encoder-health.ts` (рядом с `readUpstream`)
- Modify: `web/src/media/session.ts:3533-3541` (заполнение `cameraStats`)
- Test: `web/src/media/encoder-health.test.ts`, `web/src/media/camera-guard.test.ts`

**Interfaces:**
- Produces: `export function upstreamWatched(reading: UpstreamReading, encodings: readonly { active?: boolean }[] | null, paused: boolean): boolean`

Причина: `watched` считается как `layers > 0 && !dormant`, а `dormant` выставляется только по полю `active` отчёта
`outbound-rtp`. Firefox и Safari этого поля не отдают: слой, выключенный dynacast, выглядит как «кадры не
кодируются, а смотрят» — через 6 с камера перезахватывается (236 событий `camera-stalled`, почти без Chrome).
Состояние слоёв есть во всех браузерах в параметрах отправителя.

- [ ] **Step 1: Падающие тесты `upstreamWatched` в `encoder-health.test.ts`**

```ts
const reading = (over: Partial<UpstreamReading> = {}): UpstreamReading =>
  ({ width: 640, height: 480, fps: 30, bytes: 1, at: 1, limitation: 'none', dormant: false, layers: 1, top: null, ...over });

it('слой выключен в параметрах отправителя — не смотрят, даже если отчёт об этом молчит', () => {
  expect(upstreamWatched(reading(), [{ active: false }], false)).toBe(false);
});
it('хотя бы один слой активен — смотрят', () => {
  expect(upstreamWatched(reading({ layers: 2 }), [{ active: false }, { active: true }], false)).toBe(true);
});
it('отдача приостановлена SDK — не смотрят', () => {
  expect(upstreamWatched(reading(), [{ active: true }], true)).toBe(false);
});
it('отчёт называет спящий слой — не смотрят (как раньше)', () => {
  expect(upstreamWatched(reading({ dormant: true }), null, false)).toBe(false);
});
it('параметров нет, отчёт без спящих слоёв — смотрят (как раньше)', () => {
  expect(upstreamWatched(reading(), null, false)).toBe(true);
});
it('слоёв в отчёте нет — не смотрят', () => {
  expect(upstreamWatched(reading({ layers: 0 }), [{ active: true }], false)).toBe(false);
});
```

- [ ] **Step 2: Запустить** — `npx vitest run src/media/encoder-health.test.ts`. Ожидается FAIL: `upstreamWatched` не экспортирован.
- [ ] **Step 3: Реализовать `upstreamWatched` в `encoder-health.ts`.** Пустой массив `encodings` трактуется как `null`; `active === undefined` — слой активен.
- [ ] **Step 4: В `session.ts` заменить `watched: reading.layers > 0 && !reading.dormant`** на вызов
  `upstreamWatched(reading, encodingsOf(track), track.isUpstreamPaused)`, где `encodingsOf` читает
  `track.sender?.getParameters().encodings` в `try`: исключение или отсутствие отправителя — `null`.
- [ ] **Step 5: Тест в `camera-guard.test.ts`:** `watched: true`, `framesEncoded` не меняется `STALL_MS` — `heal` вызван с
  причиной `stalled`; `watched: false` при тех же кадрах — `heal` не вызван.
- [ ] **Step 6: Запустить** — `npx vitest run src/media/encoder-health.test.ts src/media/camera-guard.test.ts src/media/session.test.ts`. Ожидается PASS.
- [ ] **Step 7: Commit** — «Сторож камеры: выключенный слой — не поломка и в Firefox с Safari».

### Task 2: Отпечаток сетей — без ложных срабатываний и без разрыва живого пути

**Files:**
- Modify: `web/src/media/local-networks.ts`
- Modify: `web/src/media/session.ts:1874-1879` (`watchNetworks`)
- Test: `web/src/media/local-networks.test.ts`, `web/src/media/session.test.ts`

**Interfaces:**
- Produces: `export const NETWORK_CONFIRM_MS = 2_000`; `LocalNetworks.changed(now: number): Promise<boolean>` — сигнатура прежняя, семантика новая.

Причина: любое отличие отпечатка сразу вело к `nudge('online')` — закрытию живого сигнального сокета. Отпечаток
меняется и без смены сети: сбор не уложился в 2 с и вернул неполный набор; временные адреса IPv6 сменились.
Опрос остаётся (R195), меняются два правила.

- [ ] **Step 1: Падающие тесты в `local-networks.test.ts`**

  - сбор оборван по таймеру `GATHER_MS` до конца кандидатов — `localNetworks` возвращает `null`, а не неполный набор;
  - отпечаток изменился один раз и вернулся — `changed` ни разу не дал `true`;
  - отпечаток изменился и подтвердился следующей проверкой — `changed` дал `true` ровно один раз, на подтверждении;
  - после первого отличия следующая проверка разрешена через `NETWORK_CONFIRM_MS`, а не через `NETWORK_CHECK_MS`;
  - наборы, отличающиеся только адресами IPv6, считаются одинаковыми, если набор IPv4 не пуст и совпадает.

- [ ] **Step 2: Запустить** — `npx vitest run src/media/local-networks.test.ts`. Ожидается FAIL.
- [ ] **Step 3: Реализовать.** `localNetworks` различает «сбор завершён» и «таймер»; `LocalNetworks` хранит кандидата
  на новый отпечаток (`pending`) и подтверждает его следующей проверкой. Сравнение — по IPv4, если они есть, иначе
  по полному набору (сеть только IPv6, mDNS).
- [ ] **Step 4: Падающий тест в `session.test.ts`:** сети сменились, медиа идёт (`lastFlowAt` свежий, ICE `connected`) —
  `simulateScenario` не вызван, `pathRetry.wake` вызван; сети сменились, медиа не идёт 5 с — `simulateScenario` вызван
  (R195, T50).
- [ ] **Step 5: Реализовать в `watchNetworks`:** `pathRetry.wake()` всегда; `nudge('online')` — только если
  `Date.now() - this.lastFlowAt >= 5_000` или ICE не `connected`.
- [ ] **Step 6: Запустить** — `npx vitest run src/media/local-networks.test.ts src/media/session.test.ts src/media/reconnect-plan.test.ts`. Ожидается PASS.
- [ ] **Step 7: Commit** — «Смена сетей: подтверждение отпечатка и без resume на живом пути».

### Task 3: Пробуждение сторожа пути не снимает предел попыток

**Files:**
- Modify: `web/src/media/path-retry.ts`
- Test: `web/src/media/path-retry.test.ts`

**Interfaces:**
- Produces: `export const WAKE_GAP_MS = 20_000`

Причина: каждое `wake()` обнуляет счётчик и даёт попытку сразу; `connected()` зовёт `wake()` после каждого
переподключения, так что перезапуск ICE и resume могут подгонять друг друга в обход `MAX_ATTEMPTS`.

- [ ] **Step 1: Падающие тесты**

```ts
it('два пробуждения подряд на плохом пути — одна попытка', () => {
  const retry = new PathRetry();
  const bad = { connected: true, ordered: true, starved: false };
  retry.observe(bad, 0);
  retry.wake();
  expect(retry.observe(bad, 1_000)).toBe(true);
  retry.wake();
  expect(retry.observe(bad, 2_000)).toBe(false);
  retry.wake();
  expect(retry.observe(bad, 1_000 + WAKE_GAP_MS)).toBe(true);
});
it('первое пробуждение даёт попытку сразу, как раньше', () => {
  const retry = new PathRetry();
  const bad = { connected: true, ordered: false, starved: true };
  retry.observe(bad, 0);
  retry.wake();
  expect(retry.observe(bad, 100)).toBe(true);
});
```

- [ ] **Step 2: Запустить** — `npx vitest run src/media/path-retry.test.ts`. Ожидается FAIL на первом тесте.
- [ ] **Step 3: Реализовать:** помнить время последней попытки; пробуждение раньше `WAKE_GAP_MS` после неё попытку не
  даёт и счётчик не обнуляет, признак пробуждения остаётся до истечения интервала.
- [ ] **Step 4: Запустить** — тот же файл. Ожидается PASS, все 12 прежних тестов зелёные.
- [ ] **Step 5: Commit** — «Сторож пути: пробуждение — не чаще попытки раз в 20 с».

### Task 4: Свой толчок и опоздавший сигнал не показывают «Восстанавливаем связь», пока медиа идёт

**Files:**
- Modify: `web/src/media/session.ts:1937-1957` (`nudge`), `:2189-2200` (`signalLost`)
- Test: `web/src/media/session.test.ts`

**Interfaces:**
- Produces: `export const SIGNAL_HOLD_MAX_MS = 180_000` в `session.ts`

Причина. (а) Толчок `resume` — наш собственный: SDK сообщает `SignalReconnecting`, и в тихой комнате (никто не
говорит, видео на паузе — байты не растут) это сразу `lost()`: баннер с отсчётом и `media.lost` в ядро.
(б) Если сигнал не вернулся за `SIGNAL_GRACE_MS`, встреча уходит в окно на 20 с и заканчивается, хотя ICE жив и
медиа идёт — так выглядит недоступность ядра или шлюза узла.

- [ ] **Step 1: Падающие тесты в `session.test.ts`**

  - `SignalReconnecting` в течение `SIGNAL_GRACE_MS` после своего толчка, байты не растут, ICE `connected` —
    статус не `recovering`, `media.lost` не отправлен;
  - тот же случай, SDK затем сообщает `Reconnecting` — статус `recovering` сразу;
  - сигнал не вернулся за `SIGNAL_GRACE_MS`, медиа идёт — статус остаётся `connected`, ожидание продлевается;
  - сигнал не вернулся, медиа остановилось — `recovering` не позже следующего продления;
  - сигнал не вернулся за `SIGNAL_HOLD_MAX_MS` при идущем медиа — `recovering`;
  - `SignalReconnecting` без своего толчка, медиа не шло — `recovering` сразу (как раньше).

- [ ] **Step 2: Запустить** — `npx vitest run src/media/session.test.ts`. Ожидается FAIL на первом, третьем и пятом.
- [ ] **Step 3: Реализовать.** `nudge` при `resume` запоминает момент; `signalLost` идёт по пути отсрочки, если медиа
  идёт или толчок свой и ICE `connected`; таймер отсрочки по истечении зовёт `lost()` только если медиа не идёт,
  ICE не `connected` или с первой отсрочки прошло `SIGNAL_HOLD_MAX_MS`, иначе взводится снова на `SIGNAL_GRACE_MS`.
- [ ] **Step 4: Запустить** — тот же файл. Ожидается PASS, тесты R151 зелёные.
- [ ] **Step 5: Commit** — «Сигнал переподключается при идущем медиа — встреча продолжается».

### Task 5: снята 05.12.2026 — посылка неверна

Задача предлагала по ошибке `HISTORY_EXPIRED` перечитывать снимок вместо завершения встречи. Проверка по коду
ядра показала, что нынешнее поведение клиента верно: ядро выдаёт `HISTORY_EXPIRED` только для закрытой встречи,
чей срок хранения истории вышел (`server/…/room/RoomService.java:950-952`, ответ 410 «История встречи удалена»), —
это конечное состояние. Отставшему клиенту ядро и так присылает полный снимок (`replay` → пакет `snapshot`).
Причину ложного «доступ отозван» после заморозки ядра устраняют серверные правки
(`docs/superpowers/plans/2026-12-05-core-recovery.md`, задачи 1 и 5).

### Task 6: Неудачный снимок повторяется

**Files:**
- Modify: `web/src/core/meeting.ts:180-183` (таймер), `:476-493` (`fetchSnapshot`)
- Test: `web/src/core/meeting.test.ts`

Причина: ошибка снимка, не означающая конец встречи, проглатывается; повтор по таймеру идёт, только пока медиа или
сокет не `connected`. Если оба `connected`, пропущенный снимок (а с ним переезд на другой узел, права, состав)
ждёт следующего события.

- [ ] **Step 1: Падающие тесты:** `api.snapshot` отклонён сетевой ошибкой при `connected` медиа и сокете — через
  2 с запрос повторён; повтор удался — дальнейших запросов по таймеру нет; ошибка 410 — встреча закончена, повторов
  нет (как раньше).
- [ ] **Step 2: Запустить** — `npx vitest run src/core/meeting.test.ts`. Ожидается FAIL на первом.
- [ ] **Step 3: Реализовать:** признак «снимок устарел» ставится в `catch` для нетерминальных ошибок, снимается в
  `accept`; условие таймера дополняется им.
- [ ] **Step 4: Запустить** — тот же файл. Ожидается PASS.
- [ ] **Step 5: Полная проверка** — `npm test`, `npx tsc -b`, `npm run format:check`. Ожидается: всё зелёное.
- [ ] **Step 6: Commit** — «Снимок комнаты: неудачный запрос повторяется».

### Task 7: Удержание видно человеку; остатки повторной проверки (добавлена 06.12.2026)

**Files:**
- Modify: `web/src/media/session.ts`, `web/src/media/playout-control.ts`, `web/src/media/local-networks.ts`,
  `web/src/ui/MeetingView.tsx`, `web/src/ui/stage.css` (только если строке нужен свой модификатор),
  `web/src/i18n/locales/*.json` (восемь языков, порядком скилла `cord-i18n`), `docs/resilience.md`
- Test: `web/src/media/session.test.ts`, `web/src/media/local-networks.test.ts`, тест `MeetingView` рядом с существующими

**Interfaces:**
- Produces: поле состояния медиа `holdNotice: boolean` (рядом с `signalHeld`).

Причина. Итоговый обзор ветки: во время удержания сигнала статус остаётся «на связи», а переключение микрофона,
камеры и показа экрана ждёт очереди сигнала — человек говорит, его не слышат, и ничто на экране этого не объясняет.
Повторная проверка волны правок оставила четыре мелких дефекта; живой замер 06.12 дал ритм счётчиков STUN.

**A. Подсказка удержания**
- [ ] Тесты (сначала красные): удержание короче 3 с — `holdNotice` остаётся `false`; через `HOLD_NOTICE_AFTER_MS = 3_000`
  — `true`; переключение микрофона, камеры или показа экрана во время удержания — `true` сразу; конец удержания любым
  путём (сигнал вернулся, `lost()`, `dispose()`) — `false`, таймер снят.
- [ ] `MeetingView`: при `media.status === 'connected' && media.holdNotice` — тихая строка того же семейства, что
  `control-banner` (нейтральная поверхность, без предупреждающего цвета, без отсчёта, без значка, `role="status"`).
  Одна строка за раз: если одновременно восстанавливается сокет событий (`control === 'recovering'`), показывается
  только строка удержания с общим текстом. Жёлтый баннер `recovery-banner` — как и раньше, только при `recovering`.
- [ ] Тексты (ru — эталон, остальные семь языков по `cord-i18n`):
  `meeting.view.signalHeld` — «Связь с сервером восстанавливается. Разговор идёт, но микрофон, камера и показ экрана
  переключатся у остальных с задержкой.»;
  `meeting.view.signalHeldAll` — «Связь с сервером восстанавливается. Разговор идёт; чат и кнопки сработают с задержкой.»
- [ ] Тест отрисовки: строка есть при `holdNotice`, её нет при `signalHeld` без `holdNotice`, при обоих условиях —
  одна строка с текстом `signalHeldAll`.

**B. Остатки повторной проверки**
- [ ] `session.test.ts` «SDK ведёт переподключение сам: путь мёртв…» — стенд с затравкой (`pathFixture(() => 0.5)`):
  тест падал 2 раза из 11 из-за разброса пауз.
- [ ] Пропущенное чтение не выглядит ростом: счётчик соединения, не ответившего в этом такте, хранит прошлое значение;
  сброс — только в `connected()`. То же для счётчика по отчётам треков (пустой такт не обнуляет). Тест: мёртвый путь,
  `getStats` отвечает через раз — `pathAlive()` становится `false` в срок.
- [ ] `localNetworks.reset()` обесценивает идущий сбор (номер эпохи): результат сбора, начатого до сброса, не
  становится базой. Тест.
- [ ] Тест «таймер срока не переживает удержание», случай `lost`: таймеры считаются сразу после `lost()`, до `dispose()`.

**C. Окна по замеру 06.12.2026** (стенд, одиночный участник, выбранная пара: Chromium — рост не реже раза в 2,0 с;
Firefox — только `responsesReceived`, разрывы 4,1–5,3 с)
- [ ] `KEEPALIVE_ALIVE_MS` 7_000 → 10_000; `NETWORK_CHANGE_WATCH_MS` 10_000 → 12_000; тесты, комментарии и
  `docs/resilience.md` — с цифрами замера.

**D. Смена типа сети — признак, а не повод**
- [ ] `navigator.connection.type` (есть в Chrome на Android): событие `change`, при котором `type` отличается от
  прошлого известного (оба определены), идёт тем же путём, что подтверждённая смена отпечатка: пробуждение сторожа
  пути источником `network`, память на `NETWORK_CHANGE_WATCH_MS`, возобновление — только когда `pathAlive()` ложно.
  `change` без смены `type` остаётся поводом перечитать адреса. Тесты: `wifi → cellular` при мёртвом пути —
  возобновление; при живом — ни одного; `type` не определён — поведение прежнее.

- [ ] **Полная проверка** — `npm test`, `npx tsc -b`, `npm run format:check`, проверка переводов из `cord-i18n`.
- [ ] **Commit** — по одному на раздел A–D, по-русски.
