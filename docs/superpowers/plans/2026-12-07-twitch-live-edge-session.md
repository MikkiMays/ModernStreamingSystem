# Эфиры Twitch: край эфира без отката и один сеанс на комнату — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Кнопка LIVE в кинозале не отматывает назад и ведёт к настоящему краю эфира, а переоткрытие плеера,
обновление подписи и опоздавший участник не заказывают у Twitch новый просмотр с новой рекламой.

**Architecture:** Клиент (hls.js 1.7.3) считает запас до края по настоящей длине кусков, а не по объявленной
`EXT-X-TARGETDURATION`, и прыгает к краю только вперёд. Служба держит у Twitch один сеанс эфира на комнату:
помнит ответ разбора комнаты и главный плейлист площадки, пока его списки кусков кто-то опрашивает; клиент при
плановом обновлении и первом переоткрытии просит тот же сеанс (`refresh: false`), новый — только если тот умер.

**Tech Stack:** веб — React 19, TypeScript, hls.js 1.7.3, vitest; служба — Python 3.12, FastAPI, httpx, unittest.

**Spec:** этот документ; основание — замеры 07.12.2026 (зонд `/opt/cord-ops/repro/2026-12-07/zz-twitch-ads.spec.ts`,
итог `twitch.json`) и решение владельца: «без аккаунта совсем, пункты исправляй», «точно делаем законным нормальным
путём».

## Что установлено замером (основание каждого решения)

- Twitch объявляет `#EXT-X-TARGETDURATION:5`, а куски по 2,0 с. hls.js с `liveSyncDurationCount: 3` держит
  `3 × 5 = 15 с` от края: LIVE при отставании 14 с не сдвинул видео (41,0 → 41,5 при крае 52,4).
- Преролл (30,235 с, `CLASS="twitch-stitched-ad"`, `X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"`) приходит растущим
  плейлистом с начала рекламы; плеер смотрит ближе к краю, чем `liveSyncPosition`, — LIVE во время рекламы
  отмотал 18 → 10 с, 8 с рекламы проиграны снова, отсчёт плашки 0:13 → 0:17.
- Опрос того же списка кусков — тот же сеанс, без новой рекламы. **Новый запрос главного плейлиста — даже по тому
  же адресу с тем же токеном — новый сеанс и новый преролл**; новый разбор yt-dlp — тоже.
- Плашка рекламы эфира уже есть и работает на Twitch (R150, `ad-breaks.ts`, `.watch-live-ad`): «Перерыв на рекламу
  у площадки · 0:31 … 0:02». Её не трогаем.

## Global Constraints

- Рекламу не вырезать, не подменять и не обходить: никаких иных `playerType`, чужих регионов, удаления
  рекламных кусков или подмены их другим потоком — только честный показ и отсутствие **лишних** сеансов.
- Один сеанс Twitch — на **одну комнату**, не на весь сервер: две комнаты на одном канале — два сеанса.
- Поведение остальных площадок (YouTube, VK, Rutube, ivi, «По ссылке») не меняется: правка задержки — только когда
  объявленная длина куска заметно больше настоящей, удержание сеанса — только у площадок с флагом.
- Числа: запас до края — `3 ×` средняя настоящая длина куска, не меньше `4 с`; поправка — только если
  `targetduration > 1.5 × средняя`; удержание сеанса — `SESSION_IDLE = 120 с` без опроса его списков кусков и
  не дольше `SESSION_MAX = 6 ч`.
- Документы, комментарии и коммиты — по-русски в стиле соседних; автор `Claude <noreply@anthropic.com>`, последняя
  строка коммита — `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Контракт ответа `resolve` для клиента не меняется (`url`, `expiresAt`, `live`, …); новых строк интерфейса нет.

## Review Focus

1. Эфир YouTube или VK, где объявленная длина куска совпадает с настоящей, — задержка та же, что была (поправки нет).
2. Эфир закончился или перезапущен, пока сеанс удерживается, — плеер не застревает: переоткрытие тем же сеансом
   не помогло → второе — с `refresh: true`, новый сеанс.
3. Вторая комната на том же канале через минуту — свой сеанс (свой разбор и свой главный плейлист), не чужой.
4. Память службы: удерживаемые главные плейлисты освобождаются через `SESSION_IDLE` без опроса и не копятся.
5. LIVE во время рекламы: видео не идёт назад, отсчёт плашки не растёт.

---

### Task 1: Край эфира — по настоящей длине кусков и только вперёд (веб)

**Files:**
- Create: `web/src/ui/cinema/theater/live-edge.ts`
- Create: `web/src/ui/cinema/theater/live-edge.test.ts`
- Modify: `web/src/ui/cinema/theater/engines/hls.ts` (обработчик `Hls.Events.LEVEL_LOADED`, ≈ стр. 299)
- Modify: `web/src/ui/cinema/theater/useRoomSync.ts` (`resync`, ≈ стр. 409–435)
- Test: `web/src/ui/cinema/theater/useRoomSync.test.ts` (если `resync` там уже проверяется — дописать)

**Interfaces:**
- Produces: `liveLatency(targetDuration: number, durations: readonly number[]): number | null` — запас до края в
  секундах или `null`, если поправка не нужна; `liveJump(current: number, edge: number | null | undefined): number | null`
  — куда прыгать по LIVE (`null` — не прыгать).

- [ ] **Step 1: Тесты `live-edge.test.ts`**

```ts
describe('liveLatency', () => {
  it('Twitch: объявлено 5 с, куски по 2 с — запас 6 с', () => {
    expect(liveLatency(5, Array(16).fill(2))).toBe(6);
  });
  it('объявленная совпадает с настоящей — поправки нет', () => {
    expect(liveLatency(2, [2, 2, 2])).toBeNull();
    expect(liveLatency(6, [6, 6, 5.9])).toBeNull();
  });
  it('не меньше 4 с при совсем коротких кусках', () => {
    expect(liveLatency(5, [1, 1, 1, 1])).toBe(4);
  });
  it('нет кусков или мусор — поправки нет', () => {
    expect(liveLatency(5, [])).toBeNull();
    expect(liveLatency(Number.NaN, [2, 2])).toBeNull();
  });
});
describe('liveJump', () => {
  it('край впереди — прыгаем к нему', () => expect(liveJump(40, 50)).toBe(50));
  it('край позади (растущий преролл) — назад не идём', () => expect(liveJump(18, 10)).toBeNull());
  it('уже у края (меньше полсекунды) — не трогаем', () => expect(liveJump(49.8, 50)).toBeNull());
  it('край неизвестен — не прыгаем', () => expect(liveJump(40, null)).toBeNull());
});
```

- [ ] **Step 2: Прогон — падает** (`cd web && npx vitest run src/ui/cinema/theater/live-edge.test.ts`; модуля нет).

- [ ] **Step 3: `live-edge.ts`** — две чистые функции по тестам; средняя — по последним (до 10) длинам кусков.

- [ ] **Step 4: hls.js.** В `LEVEL_LOADED` для `data.details.live`: `liveLatency(details.targetduration,
  details.fragments.map((f) => f.duration))`; не `null` и отличается от `hls.targetLatency` больше чем на 0,5 с —
  `hls.targetLatency = value` (по документации hls.js 1.7 это ставит `liveSyncDuration` и сбрасывает счёт застреваний).
  Тест в `engines/hls.test.ts` по образцу соседних: событие с `targetduration: 5` и кусками по 2 с ставит
  `targetLatency` 6; с `targetduration: 2` — не трогает.

- [ ] **Step 5: `resync`.** У эфира: `const to = liveJump(element.currentTime, playback.current?.liveSyncPosition)`;
  `to !== null` — `element.currentTime = to`; край неизвестен — как прежде `reload()`; край позади — не трогать
  позицию, только `play()`, если стоит. Тест: `liveSyncPosition` позади `currentTime` → `currentTime` не меняется.

- [ ] **Step 6: Весь набор веба и типы** — `cd web && npx vitest run --pool=forks --maxWorkers=2` и `npx tsc -b`: зелёно.

- [ ] **Step 7: Коммит** «Кинозал, эфир: край по настоящей длине кусков, LIVE не отматывает назад».

### Task 2: Один сеанс эфира на комнату у площадок с удержанием (служба)

**Files:**
- Modify: `services/cord_services/cinema/registry.py` (флаг `Provider`)
- Modify: `services/cord_services/cinema/providers/twitch.py` (`holds_session = True`)
- Modify: `services/cord_services/cinema/facade.py` (`resolve` ≈ стр. 740–790, `_kept_for`, `manifest` ≈ стр. 829)
- Test: `services/tests/test_cinema_session_hold.py` (новый, по образцу тестов `facade.resolve`/`manifest` в
  `services/tests/test_cinema*.py`)
- Modify: `docs/INTEGRATIONS.md` (раздел кинозала о Twitch: реклама, LIVE, один сеанс на комнату)

**Interfaces:**
- Produces: `Provider.holds_session: ClassVar[bool] = False` («новый главный плейлист — новый сеанс у площадки с новой
  рекламой»); константы `SESSION_IDLE = 120`, `SESSION_MAX = 6 * 3600` в `facade.py`.
- Контракт для Task 3: `resolve` с `refresh: false` у площадки с удержанием возвращает **тот же сеанс** (тот же
  адрес площадки за подписью) **со свежей подписью** (`url` и `expiresAt` новые); `refresh: true` — новый сеанс.

- [ ] **Step 1: Тесты (падают)** — `test_cinema_session_hold.py`, с поддельной площадкой эфира (флаг включён) и
  счётчиками вызовов разбора и запросов главного плейлиста к площадке:
  - `test_late_joiner_in_the_same_room_gets_the_same_session` — второй `resolve` той же комнаты через 60 с
    (часы подменены): разбор один, адрес площадки тот же, `expiresAt` второго ответа позже первого.
  - `test_other_room_gets_its_own_session` — та же площадка и канал из другой комнаты: второй разбор.
  - `test_refresh_starts_a_new_session` — `refresh: true`: новый разбор.
  - `test_master_is_held_while_its_media_is_polled` — главный плейлист спрошен, затем список кусков опрашивается
    каждые 2 с 5 минут (часы подменены), затем главный снова: к площадке за главным — один запрос.
  - `test_idle_master_is_released` — без опроса кусков 121 с: главный — второй запрос к площадке.
  - `test_session_max` — опрос идёт, но прошло больше 6 ч: главный — запрос к площадке заново.
  - `test_other_providers_unchanged` — площадка без флага: главный каждый раз к площадке, ответ разбора эфира — 45 с.
- [ ] **Step 2: Прогон — падает** (`docker run … modern-streaming-services:latest -m unittest test_cinema_session_hold`).
- [ ] **Step 3: Реализация.**
  - Ключ памяти разбора у площадки с удержанием и эфира — с комнатой; срок — `SESSION_MAX`, а не 45 с.
  - Ответ из памяти у такой площадки — копия с новой подписью того же адреса площадки и новым `expiresAt` (адрес
    площадки — из сохранённого рядом с ответом или из подписи; на выбор исполнителя, наружу он не уходит).
  - `manifest` у такой площадки: главный плейлист (`master_playlist`) помнится по адресу площадки; его дочерние
    адреса (после `urljoin`) отмечаются; опрос дочернего продлевает удержание; удержание кончается через
    `SESSION_IDLE` без опроса или по `SESSION_MAX`; ответ из памяти переписывается как обычно (подписи свежие).
  - Память удержаний ограничена: просроченные выбрасываются при каждом обращении; размер — не больше 256 главных.
- [ ] **Step 4: Прогон нового теста и всего набора служб** — 1035 + новые, `OK`.
- [ ] **Step 5: Документ** — в `docs/INTEGRATIONS.md` у Twitch: реклама — от площадки (преролл ≈ 30 с на каждый новый
  сеанс), кинозал не вырезает её и показывает плашку; сеанс один на комнату и держится, пока его смотрят.
- [ ] **Step 6: Коммит** «Кинозал: один сеанс эфира Twitch на комнату — без лишних прероллов».

### Task 3: Клиент просит тот же сеанс при обновлении и первом переоткрытии (веб)

**Files:**
- Modify: `web/src/ui/cinema/theater/useSource.ts` (`renewSource`, таймер `expiresAt`, `expired`, `recover`)
- Test: `web/src/ui/cinema/theater/useSource.test.ts`

**Interfaces:**
- Consumes: контракт Task 2 (`refresh: false` → тот же сеанс со свежей подписью).
- Produces: `renewSource(adaptive?: boolean, refresh?: boolean)` — второй параметр, по умолчанию `true`.

- [ ] **Step 1: Тесты (падают):**
  - `scheduled renewal of a live stream keeps the session` — источник `{ kind: 'hls', live: true, expiresAt }`:
    по таймеру `api.resolve` вызван с `refresh: false`.
  - `scheduled renewal of a recording is unchanged` — `live: false`: `refresh: true`.
  - `expired live stream asks the same session first` — первый 403/410: `refresh: false`, второй — `true`.
  - `first reopen of a live stream reuses the address, the second asks a new session` — `recover(true)` у эфира:
    первый раз — тот же источник новым объектом (без `resolve`), второй в окне — `resolve` с `refresh: true`.
- [ ] **Step 2: Прогон — падает.**
- [ ] **Step 3: Реализация** по тестам; у записей и файлов поведение прежнее.
- [ ] **Step 4: Весь набор веба, `tsc -b`, prettier по изменённым** — зелёно.
- [ ] **Step 5: Коммит** «Кинозал, эфир: обновление подписи и первое переоткрытие — тем же сеансом».

## Проверка после выкатки (контролёр)

Зонд `zz-twitch-ads.spec.ts` на продукте (живой канал Twitch): LIVE во время преролла — `currentTime` не
уменьшается, отсчёт плашки не растёт; после рекламы LIVE — отставание от конца `seekable` ≈ 6 ± 2 с; второй
участник через 60 с — без своего преролла (в его плейлистах нет нового `stitched-ad` ID). Плюс e2e `watch.spec.ts`.
