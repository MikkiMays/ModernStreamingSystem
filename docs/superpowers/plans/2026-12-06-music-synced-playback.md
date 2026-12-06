# Музыка во встрече: локальное воспроизведение по общим часам — план реализации

> **Исполнителям:** план рассчитан на исполнение по задачам (superpowers:subagent-driven-development или executing-plans). Исполнитель задачи видит только свою задачу и шапку. Шаги — флажками `- [ ]`.

**Goal:** слушатель встречи играет трек локально из файла FLAC, скачанного по HTTPS, а место держит по общим серверным часам; живая дорожка бота остаётся запасным путём.

**Architecture:** служба `services` при постановке в очередь готовит FLAC рядом с исходником, отдаёт его по пропуску в адресе (HMAC) с `Range`, ведёт в состоянии музыки блок `clock` (перестраивается на каждой смене `epoch`) и будит клиентов долгим опросом. Клиент сверяет часы (`/services/time`), получает состояние лентой встречи (`MusicFeed`), играет `<audio>` через `AudioContext` встречи модулем `music-player.ts` (чистая функция `planSync`), а `MediaSession` на это время глушит и отписывает дорожку бота. Издатель Go работает как раньше и получает те же команды.

**Tech Stack:** Python 3.12 / FastAPI 0.141 / Starlette 1.6 (`FileResponse` умеет `Range`) / ffmpeg (в образе есть); Go 1.26 (издатель); React 19 / TypeScript / vitest 5 / livekit-client 2.22.4; Java 25 / Spring Boot (только сводка качества); Playwright (зонд).

**Spec:** `/opt/.worktrees/music-sync/docs/superpowers/specs/2026-12-06-music-synced-playback-design.md`

## Global Constraints

- Работа только в `/opt/.worktrees/music-sync` (ветка `feat/music-synced-playback`). `/opt/ModernStreamingSystem` (стенд), `/opt/ModernStreamingSystem.Windows` и `mobile/` не трогать.
- Коммиты, комментарии и документы — по-русски, в стиле соседних. Автор — как настроен в репозитории (`Claude <noreply@anthropic.com>`), в конце сообщения — строка `Co-Authored-By` модели-исполнителя, как в `git log`. `git config` не менять.
- Никаких `git push`, force-push, `reset --hard`, `docker compose down -v`. Выкатку (стенд и прод) делает только главная сессия.
- Контракты (`contracts/openapi.json`, `web/src/api/generated.ts`) — только `backlog/bin/gen-contracts.sh`. Служба `services` в контракт не входит (`openapi_url=None`); её типы пишутся руками в `web/src/core/services.ts`.
- i18n: новая строка для человека — только ключом в `web/src/i18n/locales/ru.json` и сразу в `en, es, fr, it, zh-Hans, de, pt-BR`; проверка `node scripts/i18n/check.mjs` и `node scripts/i18n/coverage.mjs` из `web/`. Ошибки человеку — через `failureText`.
- Не трогать: кодеки и лестницу качества (`codec-policy.ts`, `codec-planner.ts`, `profiles.ts`), профили запаса (`playout.ts`), `receive-hold*`, RED издателя (кроме битрейта по умолчанию в задаче 1), CSP (`infra/Caddyfile`), стену sniffer.
- Совместимость обязательна в обе стороны: прежний клиент с новой службой и новый клиент со старой службой слышат музыку живой дорожкой. Прежние поля состояния музыки (`position`, `paused`, `status`, `queue`…) формы не меняют.
- В `.ts/.tsx` не появляется новой кириллицы вне каталога переводов (храповик), кроме комментариев.
- Окружение этого worktree:
  - `.env` нет, поэтому `docker compose run` не работает. Тесты служб запускать готовым образом стенда с подмонтированным кодом:
    `docker run --rm --network none --entrypoint python -v "$PWD/services/cord_services:/app/cord_services:ro" -v "$PWD/services/tests:/tests:ro" -e PYTHONPATH=/app:/tests modern-streaming-services:latest -m unittest <модуль> -v` (ниже — **`SVC <модуль>`**).
  - Полный прогон перед сдачей: `docker build -f services/Dockerfile -t cord-services-test:music-sync .` и `... -m unittest discover -s /tests`.
  - `web/node_modules` нет: перед первой веб-задачей один раз `cd web && npm ci`.
  - Веб-тест: `npx vitest run --pool=forks --maxWorkers=1 --testTimeout=60000 <файл>` (ниже — **`WEB <файл>`**). Перед сдачей веб-задачи: `npx tsc -b`, `npx prettier --check <файлы>`.
  - Go: `docker run --rm -v "$PWD/services/publisher":/src -w /src -e GOFLAGS=-mod=mod golang:1.26-bookworm sh -c "gofmt -l . && go vet ./... && go test ./..."`.
- Тесты служб не ходят в сеть: локально стоит `--network none`, а в CI сеть есть.

## Review Focus

Пять мест, где спецификация подразумевает поведение, а обычные тесты задач его не поймают. У каждого — тест и задача-владелец.

1. **Двойной звук на переходах** (локальный плеер включился, откат, полное переподключение LiveKit). Проверено по коду: `RemoteTrackPublication.setSubscribed(false)` в livekit-client 2.22.4 только шлёт сигнал, звук идёт до ответа SFU; после переподключения SDK подписывается на всё заново.
   Тест (задача 7, `session.test.ts`): «бот не звучит, пока музыка локальная» — усиление дорожки бота равно 0 до вызова `setSubscribed(false)`; плитки бота нет в `media.tracks`; пришедший `TrackSubscribed` бота при локальном режиме плитку не возвращает. Плюс живая проверка в задаче 10: `packetsReceived` дорожки бота не растёт.
2. **Конец трека: издатель против часов.** `finished` издателя приходит примерно на 1,2 с раньше, чем локальный плеер доиграет (издатель стартует сразу, локальный — через `LEAD_MS`). После перезапуска издателя или службы его позиция отстаёт от часов.
   Тесты: задача 4 — `test_finished_gives_the_next_track_a_fresh_anchor`, `test_a_restarted_publisher_starts_where_the_clock_is`, `test_clock_survives_a_service_restart`; задача 6 — «хвост доигрывает до конца, но не дольше нового anchor».
3. **Адрес с пропуском меняется, трек — нет.** Срок пропуска входит в адрес; смена адреса на каждом ответе перезагружала бы `<audio>` посреди трека и обходила кэш.
   Тесты: задача 3 — `test_grant_is_stable_within_the_hour_and_never_outlives_the_file`; задача 6 — «тот же `trackId` с новым `url` не трогает `src`».
4. **Музыка после паузы, ухода или потери службы.** Плеер живёт вне React и вне LiveKit, остановить его может только явный код.
   Тесты: задача 6 — «`dispose` и `apply(null)` освобождают элемент, таймеров не остаётся», «лента молчит 15 с — тишина»; задача 7 — «конец встречи и статус не LIVE гасят плеер».
5. **Долгий опрос.** (а) uvicorn при остановке ждёт идущие запросы до запуска `lifespan`-завершения; висящие опросы съедают `stop_grace_period: 20s`, бот не выходит из комнат чисто. (б) Новый клиент со старой службой, которая не знает `after`/`wait`, крутит запросы без паузы.
   Тесты: задача 4 — `test_long_poll_wait_is_capped`, флаг `--timeout-graceful-shutdown` в `services/Dockerfile`; задача 7 — «быстрый ответ без новой ревизии — следующий запрос не раньше `MUSIC_POLL_MS`»; задача 10 — остановка `services` на стенде с открытым опросом укладывается в 10 с, бот вышел.

## Сводка задач

| № | Задача | Модель | Зависит от |
| --- | --- | --- | --- |
| 1 | Издатель: 152 кбит/с по умолчанию | Opus | — |
| 2 | Служба: файл воспроизведения FLAC, пределы, уборка | Opus | — |
| 3 | Служба: пропуск, отдача с `Range`, `/time` | Opus | 2 |
| 4 | Служба: блок `clock`, издатель по часам, долгий опрос | Fable | 2, 3 |
| 5 | Клиент: общие часы и чистая синхронизация | Fable | — (форма JSON из шапки задачи) |
| 6 | Клиент: модуль плеера | Fable | 5 |
| 7 | Клиент: лента музыки, граница с `session.ts` и встречей | Fable | 5, 6 |
| 8 | Клиент: полоса по часам, «подгружается», диагностика, сводка, i18n | Opus | 7 |
| 9 | Ядро: `music` в сводке качества, контракты, документы | Opus | 8 |
| 10 | Живой зонд | Fable | 1–9 выкачены на стенд главной сессией |

Параллельно можно начинать 1, 2 и 5. Цепочки: 2→3→4 и 5→6→7→8→9.

---

### Task 1: Издатель — `CORD_MUSIC_BITRATE=152k` по умолчанию

**Модель:** Opus. **Зависит от:** —.

**Files:**
- Modify: `services/publisher/main.go:109-118` (комментарий и константа), `:145` (значение по умолчанию)
- Modify: `services/publisher/red.go:28-32` (комментарий о цене)
- Test: `services/publisher/red_test.go`
- Modify: `docs/resilience.md:99,178`, `docs/INTEGRATIONS.md:768` (число 160 → 152 и почему)

**Interfaces:**
- Consumes: `redPayload(primary []byte, previous [][]byte, budget int) []byte`, `redBudget = 1180`, `setting(name, fallback string) string`.
- Produces: `const defaultBitrate = "152k"`; `func frameBytes(bitrate string) int` — байт на кадр 20 мс (`"152k"` → 380; нераспознанное → 0).

Замер планировщика (ffmpeg 4.4.2, те же флаги, 60 с шум + тон):

| Битрейт | Средний кадр | Пакетов с двумя копиями |
| --- | --- | --- |
| 160k | 400,9 байта | 0,1–0,3 % |
| 152k | 380,9 байта | 99,6–100 % |

Не помещаются только первые кадры трека. Формула: `1 + 3·F + 8 ≤ 1180`, то есть `F ≤ 390`.

- [ ] **Шаг 1. Падающий тест** `TestDefaultBitrateLeavesRoomForTwoRedCopies` в `red_test.go`:

```go
if defaultBitrate != "152k" { t.Fatalf("битрейт по умолчанию %s", defaultBitrate) }
if got := frameBytes(defaultBitrate); got != 380 { t.Fatalf("кадр %d байт", got) }
frame := make([]byte, frameBytes(defaultBitrate)+1) // +1 — TOC
got := redPayload(frame, [][]byte{frame, frame}, redBudget)
if len(got) != 1+2*4+3*381 { t.Fatalf("пакет %d байт: две копии не поместились", len(got)) } // 1152
if got[0]&0x80 == 0 || got[4]&0x80 == 0 || got[8] != opusPayloadType { t.Fatal("в заголовке не два блока повтора") }
old := make([]byte, frameBytes("160k")+1) // 401
if n := len(redPayload(old, [][]byte{old, old}, redBudget)); n != 1+4+2*401 { t.Fatalf("160k: ждали одну копию, пакет %d", n) } // 807
```

- [ ] **Шаг 2. Убедиться, что падает:** команда Go из шапки → `undefined: defaultBitrate`, `undefined: frameBytes`.
- [ ] **Шаг 3. Реализовать:** константа и `frameBytes` в `main.go`; `decode()` берёт `setting("CORD_MUSIC_BITRATE", defaultBitrate)`. Комментарии: почему 152 (кадр ≈ 381 байт, три кадра и 9 байт заголовков — 1152 ≤ 1180).
- [ ] **Шаг 4. Прогнать:** та же команда → `ok`, `gofmt -l` пуст.
- [ ] **Шаг 5. Документы:** три строки в `docs/resilience.md` и `docs/INTEGRATIONS.md`.
- [ ] **Шаг 6. Коммит:** «Издатель музыки: 152 кбит/с по умолчанию — две копии RED помещаются в пакет».

---

### Task 2: Служба — файл воспроизведения FLAC, пределы хранилища, уборка

**Модель:** Opus. **Зависит от:** —.

**Files:**
- Create: `services/cord_services/playback.py`
- Modify: `services/cord_services/covers.py:88-90` (`files_of`)
- Modify: `services/cord_services/media.py:31-32` (`MAX_ROOM`, `MAX_TOTAL`)
- Modify: `services/cord_services/music.py:83-96` (`Counters`), `:103-118` (`__init__`), `:179-192` (`check_quota`), `:194-214` (`enqueue`)
- Modify: `services/cord_services/metrics.py:14-41` (`MUSIC_COUNTERS`)
- Test: `services/tests/test_music_playback.py` (новый)
- Modify tests: `services/tests/test_services.py:346` (число файлов после загрузки 1 → 2), плюс по одной проверке в существующих тестах постановки в очередь в `test_services.py` (Telegram, ~`:1384`), `test_music_sources.py`, `test_yandex.py`

**Interfaces:**
- Consumes: `media.stop_process(process)`, `Store.files: Path`, `store.size_of(path)`, приёмы запуска ffmpeg из `covers.extract` (`-nostdin -v error -protocol_whitelist file,pipe`).
- Produces (`playback.py`):
  - `MAX_PLAYBACK = 512 * 1024 * 1024`, `PREPARE_SECONDS = 60`, `NAME = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.flac"`.
  - `async def describe(path: Path) -> dict | None` → `{"codec": str, "rate": int, "channels": int, "bits": int, "lossless": bool}` (ffprobe первого звукового потока; `bits` — `bits_per_raw_sample`, для PCM — из `sample_fmt`; `lossless` — кодек из `flac, alac, wavpack, ape, tta, pcm_*`).
  - `def target(stream: dict) -> dict` → `{"rate": int, "bits": 16 | 24}`: частота источника, но не выше 48000; 24 только при `lossless and bits > 16`.
  - `async def prepare(source: Path, files: Path, duration: float) -> str | None` — имя `<uuid>.flac` в `files` или `None`.
- Produces (остальное):
  - Поле трека `"playback": str | None` — имя файла в `store.files`; в `Store.public` не попадает.
  - `covers.files_of(track)` возвращает и `track["playback"]`, если он есть.
  - `Music.prepare` — атрибут-функция (по умолчанию `playback.prepare`), тесты подменяют его.
  - `Counters.prepared`, `Counters.unprepared`; метрики `cord_music_playback_prepared_total`, `cord_music_playback_failed_total`.
  - `media.MAX_ROOM = 2 * 1024**3`, `media.MAX_TOTAL = 20 * 1024**3`.

Решения, которые исполнитель сам не принимает:
- Подготовка живёт в одном месте — `Music.enqueue`, **до** взятия замка комнаты. Это общая воронка загрузки, ссылок, Яндекса и Telegram; `sources.py`, `yandex.py`, `telegram.py` не правятся.
- Не больше двух ffmpeg разом: `asyncio.Semaphore(2)`.
- Неудача подготовки (не звук, срок 60 с, файл больше 512 МиБ, подготовленный короче источника больше чем на 1 с) — не ошибка: `playback=None`, трек встаёт в очередь и играет живой дорожкой.
- Треки без поля `playback` (поставлены до выкатки, вернулись из истории) не доготавливаются: живут не дольше суток (`TRACK_TTL`) и играют живой дорожкой.
- FLAC кодируется всегда, даже если источник уже FLAC: без метаданных и картинок, стерео, с дизерингом при переходе к 16 бит. Строка ffmpeg:
  `-threads 1 -i <src> -vn -sn -dn -map 0:a:0 -map_metadata -1 -ac 2 -af aresample=<rate>:resampler=soxr:precision=28:osf=<s16|s32>:dither_method=triangular_hp [-bits_per_raw_sample 24] -c:a flac -compression_level 5 -fs <MAX_PLAYBACK> -f flac -y <target>`.
- Квота: размер комнаты — сумма исходника и файла воспроизведения каждого трека очереди; `incoming` в `enqueue` — сумма обоих новых файлов.
- Если `enqueue` отказал или трек уже в очереди (повтор), только что подготовленный файл удаляется здесь же.

- [ ] **Шаг 1. Падающие тесты** (`test_music_playback.py`, классы на `Fixture` из `test_services`):

```python
def test_target_keeps_the_source_rate_up_to_48k_and_24_bits_only_for_lossless(self):
    T = playback.target
    self.assertEqual(T({"codec": "mp3", "rate": 44100, "bits": 0, "lossless": False}), {"rate": 44100, "bits": 16})
    self.assertEqual(T({"codec": "flac", "rate": 96000, "bits": 24, "lossless": True}), {"rate": 48000, "bits": 24})
    self.assertEqual(T({"codec": "flac", "rate": 44100, "bits": 16, "lossless": True}), {"rate": 44100, "bits": 16})
    self.assertEqual(T({"codec": "pcm_s24le", "rate": 48000, "bits": 24, "lossless": True}), {"rate": 48000, "bits": 24})
    self.assertEqual(T({"codec": "opus", "rate": 48000, "bits": 0, "lossless": False}), {"rate": 48000, "bits": 16})
    self.assertEqual(T({"codec": "aac", "rate": 22050, "bits": 0, "lossless": False}), {"rate": 22050, "bits": 16})

async def test_enqueue_prepares_a_stereo_flac_and_keeps_the_original(self):
    item = track(self.store, "One")                       # WAV 48 кГц, моно, 16 бит, 1 с
    await self.music.enqueue(ROOM, item)
    saved = self.store.get(ROOM)["queue"][0]
    self.assertRegex(saved["playback"], "^" + playback.NAME + "$")
    made = self.store.files / saved["playback"]
    self.assertEqual(made.read_bytes()[:4], b"fLaC")
    self.assertTrue((self.store.files / item["file"]).is_file())
    info = await playback.describe(made)
    self.assertEqual((info["codec"], info["channels"], info["rate"], info["bits"]), ("flac", 2, 48000, 16))
    self.assertEqual(self.music.counters.prepared, 1)

async def test_a_file_that_cannot_be_prepared_still_plays_the_old_way(self):
    key = str(uuid.uuid4()); (self.store.files / key).write_bytes(b"ID3 not audio")
    await self.music.enqueue(ROOM, {**track(self.store, "Bad"), "id": key, "file": key})
    self.assertIsNone(self.store.get(ROOM)["queue"][0]["playback"])
    self.assertEqual(list(self.store.files.glob("*.flac")), [])
    self.assertEqual(self.music.counters.unprepared, 1)

async def test_prepare_gives_up_on_time_and_on_size_without_leaving_files(self):
    item = track(self.store, "One")
    with patch("cord_services.playback.PREPARE_SECONDS", 0.001):
        self.assertIsNone(await playback.prepare(self.store.files / item["file"], self.store.files, 1.0))
    with patch("cord_services.playback.MAX_PLAYBACK", 1000):
        self.assertIsNone(await playback.prepare(self.store.files / item["file"], self.store.files, 1.0))
    self.assertEqual(list(self.store.files.glob("*.flac")), [])

async def test_the_room_quota_counts_both_files_and_a_refused_track_leaves_no_flac(self):
    first = track(self.store, "One"); await self.music.enqueue(ROOM, first)
    held = sum(size_of(self.store.files / n) for n in files_of(self.store.get(ROOM)["queue"][0]))
    with patch("cord_services.music.MAX_ROOM", held + 10):
        with self.assertRaises(HTTPException) as refused:
            await self.music.enqueue(ROOM, track(self.store, "Two"))
    self.assertEqual(refused.exception.status_code, 413)
    self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)

def test_limits(self):
    self.assertEqual((media.MAX_ROOM, media.MAX_TOTAL), (2 * 1024**3, 20 * 1024**3))

async def test_the_flac_lives_and_dies_with_its_track(self):
    one, two = track(self.store, "One", 86400001), track(self.store, "Two")
    for item in (one, two): await self.music.enqueue(ROOM, item)
    old = self.store.get(ROOM)["queue"][0]["playback"]
    self.assertIn(old, self.store.referenced())
    self.store.cleanup()                                  # первому треку больше суток
    self.assertFalse((self.store.files / old).exists())
    self.assertTrue((self.store.files / self.store.get(ROOM)["queue"][0]["playback"]).exists())

async def test_a_repeated_enqueue_makes_one_flac_and_state_never_names_it(self):
    item = track(self.store, "One")
    await self.music.enqueue(ROOM, dict(item)); await self.music.enqueue(ROOM, dict(item))
    self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)
    self.assertNotIn("playback", json.dumps(self.store.public(ROOM)))
```

Плюс `"playback" in queue[0]` в одном существующем тесте каждого источника и строка метрик в стиле `test_metrics.py`.

- [ ] **Шаг 2. Убедиться, что падают:** `SVC test_music_playback` → `ModuleNotFoundError: cord_services.playback`.
- [ ] **Шаг 3. Реализовать** по интерфейсам. `prepare` пишет во временное имя и переименовывает готовый файл: уборка и подсчёт места не должны видеть полуфайл (как `store.incoming` у `sources.py`).
- [ ] **Шаг 4. Прогнать:** `SVC test_music_playback`, затем `SVC test_services`, `SVC test_music_previous`, `SVC test_music_sources`, `SVC test_yandex`, `SVC test_retention`, `SVC test_metrics`. Поправить `test_services.py:346` (после загрузки два файла: исходник и FLAC).
- [ ] **Шаг 5. Коммит:** «Музыка: файл воспроизведения FLAC при постановке в очередь, пределы 2 ГБ на комнату и 20 ГБ всего».

---

### Task 3: Служба — пропуск, отдача файла с `Range`, `GET /services/time`

**Модель:** Opus. **Зависит от:** 2.

**Files:**
- Modify: `services/cord_services/keys.py:27-32` (новое назначение)
- Modify: `services/cord_services/playback.py` (пропуск)
- Modify: `services/cord_services/store.py` (чтение трека без копии очереди, рядом с `revision`, `:108-116`)
- Modify: `services/cord_services/app.py:241-262` (`boundary`: не ставить `no-store` на адрес звука), новые маршруты рядом с `cover` (`:399-413`)
- Test: `services/tests/test_music_audio.py` (новый)

**Interfaces:**
- Consumes: `track["playback"]` (задача 2), `keys.derive(secret, purpose) -> bytes`, `store.now()`, `store.TRACK_TTL`, `starlette FileResponse` (сам отвечает `206`/`416`/`Accept-Ranges`).
- Produces:
  - `keys.MUSIC = "music-audio"`.
  - `playback.GRANT_TTL_MS = 6 * 3600 * 1000`, `playback.GRANT_STEP_MS = 3600 * 1000`.
  - `playback.expiry(track: dict, at: int, ttl: int) -> int` = `min((at // GRANT_STEP_MS + 1) * GRANT_STEP_MS + GRANT_TTL_MS, track["createdAt"] + ttl)`.
  - `playback.grant(key: bytes, room_id: str, track_id: str, expires: int) -> str` = `f"{expires}.{b64url(HMAC-SHA256(key, f'{room_id}\n{track_id}\n{expires}'))}"` без `=` (MAC — 43 знака).
  - `playback.allowed(key: bytes, room_id: str, track_id: str, value: str, at: int) -> bool` (`hmac.compare_digest`; мусор и просрочка → `False`).
  - `playback.audio_url(key: bytes, room_id: str, track: dict, at: int, ttl: int) -> str | None` → `/api/v1/services/rooms/{room}/music/tracks/{track}/audio?grant=…`; `None`, если у трека нет `playback`.
  - `Store.track(room_id: str, track_id: str) -> dict | None` — трек очереди из кэша без `deepcopy`; только чтение.
  - `GET /api/v1/services/rooms/{room_id}/music/tracks/{track_id}/audio?grant=` — без `Authorization`. `403 {"detail": "Пропуск к треку недействителен"}`; `404 {"detail": "Файл трека больше недоступен"}`; иначе `FileResponse(media_type="audio/flac", headers={"Cache-Control": "private, max-age=3600"})`.
  - `GET /api/v1/services/time` → `{"now": <мс эпохи>}`, без входа, `Cache-Control: no-store`.
  - `app.state.music_key: bytes` — ключ пропусков (`keys.derive(core.secret, keys.MUSIC)`).

Решения:
- Маршрут звука не ходит в ядро: `<audio>` шлёт десятки запросов диапазонов. Участие во встрече проверено при выдаче пропуска (состояние музыки отдаётся только после `core.member(..., "music.view")`).
- Срок пропуска округлён вверх до часа плюс 6 часов и обрезан сроком жизни трека. Адрес меняется не чаще раза в час — см. Review Focus 3.
- Отдаётся только трек из **очереди** этой комнаты с существующим файлом. История «назад» не отдаётся.
- Шлюз и CSP править не нужно (проверено): `media-src 'self' blob:` (`infra/Caddyfile`, снипет `csp`) покрывает свой адрес; блок `@services` (`infra/Caddyfile:225-231`) — `reverse_proxy` без `encode`, без таймаутов и буферизации ответа, `Range` проходит, `max_size 1MB` касается только тела запроса.

- [ ] **Шаг 1. Падающие тесты** (`test_music_audio.py`, `Fixture`; `KEY = keys.derive("internal-test", keys.MUSIC)`):

```python
def test_grant_is_stable_within_the_hour_and_never_outlives_the_file(self):
    hour = 3_600_000; at = 500 * hour + 5
    fresh = {"createdAt": at}
    self.assertEqual(playback.expiry(fresh, at, TRACK_TTL), 501 * hour + 6 * hour)
    self.assertEqual(playback.expiry(fresh, at + hour - 10, TRACK_TTL), playback.expiry(fresh, at, TRACK_TTL))
    old = {"createdAt": at - TRACK_TTL + 1000}
    self.assertEqual(playback.expiry(old, at, TRACK_TTL), at + 1000)

def test_grant_opens_one_track_of_one_room_until_it_expires(self):
    value = playback.grant(KEY, ROOM, "t1", 10_000)
    self.assertRegex(value, r"^10000\.[A-Za-z0-9_-]{43}$")
    ok = playback.allowed
    self.assertTrue(ok(KEY, ROOM, "t1", value, 9_999))
    self.assertFalse(ok(KEY, ROOM, "t1", value, 10_000))                 # срок вышел
    self.assertFalse(ok(KEY, ROOM, "t2", value, 1))
    self.assertFalse(ok(KEY, str(uuid.uuid4()), "t1", value, 1))
    self.assertFalse(ok(KEY, ROOM, "t1", "99999" + value[5:], 1))        # срок подправили
    for junk in ("", "abc", "1.2.3", "10000.", ".x"):
        self.assertFalse(ok(KEY, ROOM, "t1", junk, 1))

async def test_audio_is_served_in_ranges_without_a_login_header(self):
    await self.music.enqueue(ROOM, track(self.store, "One"))
    item = self.store.get(ROOM)["queue"][0]
    url = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
    size = (self.store.files / item["playback"]).stat().st_size
    whole = await self.client.get(url)
    self.assertEqual(whole.status_code, 200)
    self.assertEqual(whole.headers["content-type"], "audio/flac")
    self.assertEqual(whole.headers["cache-control"], "private, max-age=3600")
    self.assertEqual(whole.headers["accept-ranges"], "bytes")
    self.assertEqual(len(whole.content), size)
    part = await self.client.get(url, headers={"Range": "bytes=0-99"})
    self.assertEqual((part.status_code, part.headers["content-range"], len(part.content)), (206, f"bytes 0-99/{size}", 100))
    tail = await self.client.get(url, headers={"Range": "bytes=-10"})
    self.assertEqual((tail.status_code, len(tail.content)), (206, 10))
    beyond = await self.client.get(url, headers={"Range": f"bytes={size}-"})
    self.assertEqual((beyond.status_code, beyond.headers["content-range"]), (416, f"bytes */{size}"))

async def test_audio_refuses_bad_grants_and_missing_files(self):
    await self.music.enqueue(ROOM, track(self.store, "One"))
    item = self.store.get(ROOM)["queue"][0]
    base = f"/api/v1/services/rooms/{ROOM}/music/tracks/{item['id']}/audio"
    self.assertEqual((await self.client.get(base)).status_code, 403)
    self.assertEqual((await self.client.get(base + "?grant=1.x")).status_code, 403)
    url = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
    (self.store.files / item["playback"]).unlink()
    self.assertEqual((await self.client.get(url)).status_code, 404)
    # Трека без файла воспроизведения адрес не получает вовсе.
    self.assertIsNone(playback.audio_url(KEY, ROOM, {**item, "playback": None}, now(), TRACK_TTL))

async def test_time_is_the_server_clock(self):
    reply = await self.client.get("/api/v1/services/time")
    self.assertEqual(reply.status_code, 200)
    self.assertLess(abs(reply.json()["now"] - now()), 1000)
    self.assertEqual(reply.headers["cache-control"], "no-store")
```

- [ ] **Шаг 2. Убедиться, что падают:** `SVC test_music_audio` → `AttributeError: module 'cord_services.keys' has no attribute 'MUSIC'`.
- [ ] **Шаг 3. Реализовать.** В `boundary` — третье исключение из `no-store`: путь по `re.fullmatch(r"/api/v1/services/rooms/[^/]+/music/tracks/[^/]+/audio", path)`. Пусто `core.secret` (в бою не бывает) — пропуска не выдаются.
- [ ] **Шаг 4. Прогнать:** `SVC test_music_audio`, `SVC test_services`, `SVC test_keys`.
- [ ] **Шаг 5. Коммит:** «Музыка: отдача файла трека по пропуску с диапазонами и часы службы».

---

### Task 4: Служба — блок `clock`, издатель по часам, долгий опрос

**Модель:** Fable. **Зависит от:** 2, 3.

**Files:**
- Modify: `services/cord_services/playback.py` (часы — чистые функции)
- Modify: `services/cord_services/store.py:118-129` (`save`: часы на смене эпохи, сигнал ждущим), `:134-162` (`public`: блок `clock`), новый `changed()`
- Modify: `services/cord_services/music.py:216-301` (`command`: место по часам в начале), `:403-418` (старт издателя с места по часам)
- Modify: `services/cord_services/app.py:311-314` (маршрут состояния: `after`, `wait`), в `create_app` — `store.sign`
- Modify: `services/Dockerfile` (последняя строка `CMD`: `"--timeout-graceful-shutdown", "5"`)
- Test: `services/tests/test_music_clock.py` (новый)
- Modify tests: `services/tests/test_services.py:891-1000` (`test_lost_publisher_is_brought_back_from_the_saved_position`)

**Interfaces:**
- Consumes: `playback.audio_url(key, room_id, track, at, ttl)` и `app.state.music_key` (задача 3); `state["epoch"]`, `state["revision"]`; `Store.save` как единственная воронка записи состояния.
- Produces (`playback.py`):
  - `LEAD_MS = 1500`, `PAUSE_LEAD_MS = 200`, `WAIT_MAX = 20.0`.
  - `expected(clock: dict, at: int) -> float` — `clock["position"]` на паузе, иначе `position + (at - anchor) / 1000`.
  - `settle(state: dict, at: int) -> float` — место первого трека по часам, зажатое в `[0, duration]`; часов нет или они не про `queue[0]` → `state["position"]`.
  - `clock_for(state: dict, at: int) -> dict | None` — `None`, если очередь пуста; иначе `{"trackId", "position": state["position"], "anchor": at + (PAUSE_LEAD_MS if state["paused"] else LEAD_MS), "paused", "epoch": state["epoch"]}`.
  - `resume_at(state: dict, at: int) -> float` — с какого места запускать издателя: `min(duration, max(clock.position, expected(clock, at)))`; часов нет → `state["position"]`.
  - `view(state: dict, url_for) -> dict | None` — публичный блок.
- Produces (остальное):
  - `Store.sign: Callable[[str, dict], str | None] | None`; `create_app` ставит `lambda room_id, track: playback.audio_url(key, room_id, track, now(), TRACK_TTL)`.
  - `async Store.changed(room_id: str, after: int, timeout: float) -> None` — возвращается, когда `revision > after` или вышел срок.
  - `GET /api/v1/services/rooms/{room}/music?after=<int>&wait=<сек>` — без параметров как раньше; с ними ждёт не дольше `min(wait, WAIT_MAX)`.
- **Форма JSON (её потребляют задачи 5–8):** в ответе состояния музыки новое поле

```json
"clock": {
  "trackId": "…", "position": 63.2, "anchor": 1796571234567, "paused": false,
  "url": "/api/v1/services/rooms/<room>/music/tracks/<track>/audio?grant=<срок>.<mac>",
  "next": { "trackId": "…", "url": "…" }
}
```

`clock` равен `null`, когда музыка не `enabled`, очередь пуста или часы не про `queue[0]`. `url` равен `null`, если у трека нет файла воспроизведения (слушать живую дорожку). `next` равен `null`, если второго трека нет или у него нет файла. Для паузы `anchor` — момент остановки на `position`.

Решения (здесь главное содержание задачи):
- **Часы привязаны к эпохе.** Эпоха уже растёт на всём, что меняет воспроизведение: `enable`, `disable`, постановка в пустую очередь, `pause/play/skip/stop/seek/previous`, удаление играющего, `finished`, `failed_track`, истёкший трек в `Store.cleanup` (`store.py:317-319`). Поэтому часы перестраиваются в одном месте — в `Store.save`: если `(value.get("clock") or {}).get("epoch") != value["epoch"]`, то `value["clock"] = playback.clock_for(value, now())`. Ни одна точка смены эпохи не правится и не может быть забыта. Старые записи без `clock` получают его при первой записи.
- **Место паузы и «назад» — по часам, не по отчёту издателя.** В начале `Music.command`, до разбора действия: `state["position"] = playback.settle(state, at)`, где `at = now() + PAUSE_LEAD_MS` для `pause` и `now()` для остальных. Отчёты издателя `position` по-прежнему пишут `state["position"]` (прежние клиенты, аналитика), но на часы не влияют.
- **Пауза по расписанию** (уточнение спецификации): `anchor = now + 200 мс`, `position` — место в этот момент; клиенты останавливаются одновременно. Издателю `pause` уходит сразу, как раньше.
- **Издатель стартует с места по часам:** в цикле `run` вместо `state["position"]` в `publisher.play(...)` идёт `playback.resume_at(state, now())`. На свежей команде это ровно `clock.position`. После перезапуска издателя или службы — текущее место по часам: прежние и новые слушатели не расходятся, `finished` приходит вовремя. Место за концом трека зажимается в `duration`, издатель сам ответит `finished`.
- **Конец трека определяет издатель** (`finished`), как в спецификации. Сторожа «по часам» нет (см. вопросы в конце).
- **Перезапуск службы:** `clock` лежит в теле состояния, `anchor` — стенные часы сервера; `enable(resumed=True)` эпоху не меняет, часы продолжают идти.
- **`enabled` бывает снят без смены эпохи** (`_watch`, `finally` цикла `run`), поэтому `view` смотрит на `enabled` сам.
- **Доставка — долгий опрос, а не событие комнаты.** У службы нет канала событий в комнату: у ядра для служб только `/internal/services/{room}` — `music`, `invite`, `cinema-traffic` (`ServiceController.java`). Опрос раз в 2 с не укладывается ни в `LEAD_MS`, ни в «пауза в пределах 100 мс». Сигнал — `asyncio.Event` на комнату, который `Store.save(changed=True)` выставляет и снимает из словаря. Записи позиции (`changed=False`) никого не будят.
- **Остановка службы:** uvicorn ждёт идущие запросы до `lifespan`-завершения, отсюда флаг `--timeout-graceful-shutdown 5` (Review Focus 5).

- [ ] **Шаг 1. Падающие тесты** (`test_music_clock.py`). Время подменяется в обоих модулях:

```python
@contextlib.contextmanager
def at(moment):
    with patch("cord_services.store.now", return_value=moment), patch("cord_services.music.now", return_value=moment):
        yield
T = 1_800_000_000_000
```

| Тест | Утверждения |
| --- | --- |
| `test_expected_is_position_plus_time_since_anchor` | `expected({"position": 10.0, "anchor": T, "paused": False}, T + 2500) == 12.5`; до якоря (`T - 1000`) → `9.0`; `paused: True` → `10.0` |
| `test_first_track_starts_a_lead_ahead` | `with at(T): enqueue` → `clock == {"trackId": id, "position": 0.0, "anchor": T + 1500, "paused": False, "epoch": epoch}` |
| `test_seek_moves_the_anchor` | `at(T+60_000)`: `seek 30` → `position == 30.0`, `anchor == T + 61_500` |
| `test_pause_stops_everyone_at_one_place` | после `seek 30` в `T0`: `at(T0 + 1500 + 10_000)` `pause` → `paused is True`, `position == 40.2`, `anchor == T0 + 11_700`; `state["position"] == 40.2` |
| `test_play_resumes_from_the_paused_place` | `at(T1)` `play` → `position == 40.2`, `anchor == T1 + 1500`, `paused is False` |
| `test_skip_previous_and_remove_follow_the_queue` | `skip` → `trackId` второго, `position == 0.0`, `anchor == now + 1500`; `previous` при месте по часам 2,0 с → предыдущий трек, при 42,0 с → тот же с `0.0`; `remove` играющего → часы следующего |
| `test_queue_edits_do_not_touch_the_clock` | `move`, `shuffle`, `repeat`, `clear`, `next` → `clock` тот же объект по значению |
| `test_finished_gives_the_next_track_a_fresh_anchor` | `at(T2): self.music.finished(self.store.get(ROOM))` → `trackId` следующего, `anchor == T2 + 1500`; с `repeat` и одним треком — тот же `trackId`, новые `anchor` и `epoch` |
| `test_empty_queue_and_disabled_music_have_no_clock` | `skip` последнего → `public["clock"] is None`; `disable` → `None`; `enable` → новый `anchor`; `enable(resumed=True)` → `anchor` прежний |
| `test_clock_survives_a_service_restart` | `self.store.db.close(); Store(self.root).get(ROOM)["clock"]` равен прежнему |
| `test_a_state_saved_before_the_upgrade_gets_a_clock_on_first_save` | удалить `clock` из тела в SQLite, открыть `Store`, `save` → `clock["epoch"] == state["epoch"]` |
| `test_cleanup_of_the_playing_track_restarts_the_clock` | первый трек старше суток → после `cleanup()` часы второго |
| `test_public_clock_carries_urls_only_for_prepared_tracks` | у обоих треков есть `playback` → `url` и `next.url` по `^/api/v1/services/rooms/<ROOM>/music/tracks/<id>/audio\?grant=\d+\.[A-Za-z0-9_-]{43}$`, `GET url` → 200; у первого `playback=None` → `clock["url"] is None`; прежние ключи ответа на месте; в тексте ответа нет `"epoch"`, `"playback"`, `.flac` |
| `test_a_restarted_publisher_starts_where_the_clock_is` | по образцу `test_services.py:891`: место задаётся командой `seek 12.5`; первый `play` — `12.5 ≤ позиция < 14`; издатель отчитался `0.4`, затем `closed` → второй `play` с позицией `≥ 12.5` и в пределах 0,5 с от `playback.expected(clock, now())`, а не `0.4` |
| `test_long_poll_returns_as_soon_as_the_state_changes` | `GET …/music?after=<rev>&wait=5` в задаче; через 0,1 с `pause` → ответ быстрее 1 с, `revision > rev`, `clock["paused"] is True` |
| `test_long_poll_times_out_with_the_same_state` | `wait=0.3` без изменений → ответ через 0,25–1 с с той же `revision`; без параметров — сразу |
| `test_long_poll_wait_is_capped` | `playback.WAIT_MAX == 20.0`; `patch WAIT_MAX = 0.2`, `wait=999` → ответ быстрее 1 с |
| `test_position_reports_do_not_wake_the_waiters` | `save(state, changed=False)` не завершает `store.changed(ROOM, rev, 0.3)` раньше срока |

- [ ] **Шаг 2. Убедиться, что падают:** `SVC test_music_clock` → `AttributeError: … 'expected'`.
- [ ] **Шаг 3. Реализовать** по решениям выше. `Store.public` добавляет `"clock": playback.view(value, lambda track: self.sign(room_id, track) if self.sign else None)`.
- [ ] **Шаг 4. Прогнать:** `SVC test_music_clock`, затем `SVC test_services` (переписать `test_lost_publisher…`: место командой `seek`, сравнение с допуском; имя → `…_from_the_clock_position`), `SVC test_music_previous`, `SVC test_retention`. В `test_pause_skip_and_seek_reach_the_publisher` равенства `0.0`/`0.5` остаются верными, пока цикл отправляет `play` раньше 1,5 с после команды.
- [ ] **Шаг 5. Коммит:** «Музыка: общие часы в состоянии, издатель стартует по ним, долгий опрос состояния».

---

### Task 5: Клиент — общие часы и чистая синхронизация

**Модель:** Fable. **Зависит от:** — (форма `clock` — в задаче 4, продублирована ниже).

**Files:**
- Create: `web/src/media/music-sync.ts`, `web/src/media/music-sync.test.ts`
- Create: `web/src/core/server-clock.ts`, `web/src/core/server-clock.test.ts`
- Modify: `web/src/core/services.ts:49-62` (тип `MusicClock`, поле `clock`), `:124` (`state` с `after`/`wait`), `servicesApi.time`

**Interfaces:**
- Consumes: `request<T>(path, init, credential)` из `web/src/api/client.ts` (срок по умолчанию 8 с — долгому опросу нужен свой `signal`); `Store` из `web/src/core/store.ts`.
- Produces (`services.ts`):

```ts
export interface MusicClock {
  trackId: string; position: number; anchor: number; paused: boolean;
  url: string | null;
  next: { trackId: string; url: string } | null;
}
// MusicState: clock?: MusicClock | null   — старая служба поля не шлёт
// MusicApi.state(wait?: { after: number; seconds: number; signal: AbortSignal }): Promise<MusicState>
//   → GET /services/rooms/{room}/music[?after=&wait=], срок запроса seconds + 5 с
// servicesApi.time(): Promise<{ now: number }>   → GET /services/time, срок 3 с
```

- Produces (`music-sync.ts`):

```ts
export const SYNC_QUIET_S = 0.008, SYNC_SEEK_S = 0.25, RATE_GAIN = 0.5, RATE_LIMIT = 0.02;
export function expectedPosition(clock: Pick<MusicClock, 'position' | 'anchor' | 'paused'>, serverNow: number): number;
export function clockPosition(clock: Pick<MusicClock, 'position' | 'anchor' | 'paused'>, serverNow: number, duration: number): number; // зажато в [0, duration]
export type SyncAction = { kind: 'none' } | { kind: 'rate'; rate: number } | { kind: 'seek'; to: number };
export function planSync(input: { expected: number; currentTime: number; outputLatency: number; playing: boolean; seekCost: number }): SyncAction;
export function musicGain(volumes: Record<string, number>, participantId: string | null, deafened: boolean, outputVolume: number): number;
```

- Produces (`server-clock.ts`):

```ts
export interface ClockSample { sentAt: number; receivedAt: number; serverNow: number } // местное время — performance.timeOrigin + performance.now()
export function pickOffset(samples: readonly ClockSample[]): { offset: number; rtt: number } | null; // проба с наименьшим оборотом; меньше трёх проб — null
export class ServerClock {
  constructor(fetchTime?: () => Promise<{ now: number }>, local?: () => number);
  readonly state: Store<{ offset: number; rtt: number; at: number } | null>;
  start(): void;   // серия из 7 запросов подряд, повтор раз в 5 минут и на visibilitychange → visible
  now(): number | null; // null — ещё не сверены
  dispose(): void;
}
```

Решения:
- `planSync`: `drift = currentTime − expected − outputLatency`.
  - не играет или `|drift| > 0,25` → `seek` на `expected + outputLatency + seekCost`;
  - `|drift| > 0,008` → `rate = 1 − clamp(drift × 0,5, ±0,02)`;
  - иначе `none` (плеер ставит скорость 1).
- Местное время — `performance.timeOrigin + performance.now()`, не `Date.now()`: перевод системных часов посреди встречи не сдвигает музыку.
- Пробы с оборотом больше 1000 мс отбрасываются. `offset = serverNow + rtt/2 − receivedAt`.
- `musicGain` повторяет формулу `AudioLayer` (`web/src/ui/Stage.tsx:228`): `deafened ? 0 : (volumes[id] ?? 1) * outputVolume / 100`.

- [ ] **Шаг 1. Падающие тесты.** `music-sync.test.ts` (границы — по обе стороны, без точного равенства из-за плавающей точки):

```ts
const at = (drift: number, extra = {}) =>
  planSync({ expected: 100, currentTime: 100 + drift, outputLatency: 0, playing: true, seekCost: 0, ...extra });
it.each([
  [0, 'none', 1], [0.0079, 'none', 1], [-0.0079, 'none', 1],
  [0.0081, 'rate', 0.99595], [0.03, 'rate', 0.985], [-0.03, 'rate', 1.015],
  [0.04, 'rate', 0.98], [0.1, 'rate', 0.98], [-0.1, 'rate', 1.02], [0.2499, 'rate', 0.98], [-0.2499, 'rate', 1.02],
])('расхождение %f с → %s', (drift, kind, rate) => {
  const action = at(drift);
  expect(action.kind).toBe(kind);
  if (action.kind === 'rate') expect(action.rate).toBeCloseTo(rate, 5);
});
it('дальше четверти секунды — перемотка на общее место', () => {
  expect(at(0.2501)).toEqual({ kind: 'seek', to: 100 });
  expect(at(-0.2501)).toEqual({ kind: 'seek', to: 100 });
});
it('не играет, а должен — перемотка с поправкой на вывод и на саму перемотку', () => {
  expect(at(0, { playing: false, outputLatency: 0.05, seekCost: 0.08 })).toEqual({ kind: 'seek', to: expect.closeTo(100.13, 5) });
});
it('задержка вывода входит в расхождение', () => {
  expect(at(0.05, { outputLatency: 0.05 }).kind).toBe('none');
  expect(at(0, { outputLatency: 0.2 })).toEqual({ kind: 'rate', rate: expect.closeTo(1.02, 5) });
});
it('ожидаемое место', () => {
  const clock = { position: 10, anchor: 1_000_000, paused: false };
  expect(expectedPosition(clock, 1_002_500)).toBe(12.5);
  expect(expectedPosition(clock, 998_500)).toBe(8.5);
  expect(expectedPosition({ ...clock, paused: true }, 1_002_500)).toBe(10);
  expect(clockPosition(clock, 1_400_000, 200)).toBe(200);
  expect(clockPosition(clock, 0, 200)).toBe(0);
});
it('громкость музыки — как у дорожки бота', () => {
  expect(musicGain({ bot: 0.5 }, 'bot', false, 80)).toBeCloseTo(0.4);
  expect(musicGain({}, 'bot', false, 100)).toBe(1);
  expect(musicGain({ bot: 2 }, 'bot', true, 100)).toBe(0);
});
```

`server-clock.test.ts`:
- `pickOffset([{sentAt: 0, receivedAt: 100, serverNow: 5050}, {sentAt: 200, receivedAt: 240, serverNow: 5225}, {sentAt: 300, receivedAt: 390, serverNow: 5340}])` → `{ offset: 5005, rtt: 40 }`.
- Две пробы → `null`; проба с `rtt` 1500 не участвует.
- `ServerClock` с подставными `fetchTime` и `local`: после `start()` сделано ровно 7 запросов, `now()` равен `local() + offset`; через 5 минут фальш-таймеров — ещё 7; `visibilitychange` → видимая — ещё серия; `dispose()` → таймеров нет.

- [ ] **Шаг 2. Убедиться, что падают:** `WEB src/media/music-sync.test.ts src/core/server-clock.test.ts` → `Failed to resolve import`.
- [ ] **Шаг 3. Реализовать** по интерфейсам.
- [ ] **Шаг 4. Прогнать:** те же файлы; `npx tsc -b`.
- [ ] **Шаг 5. Коммит:** «Музыка: общие часы клиента и чистая функция синхронизации».

---

### Task 6: Клиент — модуль плеера `music-player.ts`

**Модель:** Fable. **Зависит от:** 5.

**Files:**
- Create: `web/src/media/music-player.ts`, `web/src/media/music-player.test.ts`

**Interfaces:**
- Consumes: `MusicClock`, `expectedPosition`, `planSync` (задача 5); `Store`.
- Produces:

```ts
export type FallbackReason = 'unsupported' | 'clock' | 'no-url' | 'format' | 'stalled' | 'blocked';
export interface MusicPlayerState {
  mode: 'idle' | 'local' | 'live';
  buffering: boolean;           // «подгружается»
  fallback: FallbackReason | null;
  driftMs: number | null;       // последнее расхождение
  stalls: number;               // остановок на подгрузку за встречу
  aheadS: number;               // запас загрузки вперёд
}
export interface MusicReport { mode: 'local' | 'live'; driftMs?: number; stalls: number; fallback?: FallbackReason }
export interface MusicPlayerDeps {
  context: AudioContext | null;
  serverNow: () => number | null;
  /** Вызывается синхронно ДО первого звука локального плеера и ПОСЛЕ его остановки. */
  onMode: (mode: 'local' | 'live', reason?: FallbackReason) => void;
  createAudio?: () => HTMLAudioElement;
}
export const SYNC_TICK_MS = 250, PRELOAD_BEFORE_END_S = 30, STALL_FALLBACK_MS = 10_000,
  TAIL_GRACE_S = 2.5, FEED_LOST_MS = 15_000, MAX_STALL_FALLBACKS = 2;
export class MusicPlayer {
  constructor(deps: MusicPlayerDeps);
  readonly state: Store<MusicPlayerState>;
  apply(clock: MusicClock | null): void;
  setGain(value: number): void;
  setFeedAlive(alive: boolean): void;
  retry(): void;                // после жеста: снять 'blocked'
  report(): MusicReport | null; // сводка за окно: медиана |расхождения|, прирост остановок; null — музыки не было
  dispose(): void;
}
```

Решения:
- **Граф:** `<audio preload="auto">` без `crossOrigin` (свой адрес) → `context.createMediaElementSource(el)` → общий `GainNode` плеера → `context.destination`. Выбор динамика наследуется: LiveKit зовёт `audioContext.setSinkId`. У элемента `preservesPitch = false` (и `webkitPreservesPitch`, `mozPreservesPitch`).
- **Режим `local`** — только пока трек с `url` действительно играется локально. В остальное время `live`.
- **Причины `live`:** нет `context` или `canPlayType('audio/flac') === ''` → `unsupported` (до конца встречи); `serverNow()` ещё `null` → `clock` (до сверки); `url === null` → `no-url` (до следующего трека).
- **Адрес:** `src` ставится один раз на `trackId`. Новый `url` у того же трека игнорируется и берётся только для одной повторной попытки после сетевой ошибки элемента.
- **Старт:** до `anchor` элемент стоит на `position`. Таймер — на `anchor − outputLatency − оценка задержки play()` (скользящая, начальная 0); точность доводит цикл. `outputLatency = (context.outputLatency ?? 0) + (context.baseLatency ?? 0)`.
- **Цикл 250 мс** — только при неприостановленных часах после `anchor`. После перемотки решения не принимаются до `seeked`. Стоимость перемотки — скользящее среднее времени от присвоения `currentTime` до `seeked`, зажатое в 0…1 с, начальное 0,05.
- **Пауза:** `serverNow < anchor` → играет до `anchor`, затем `pause()` и `currentTime = position`; иначе сразу.
- **Подгрузка:** `waiting`/`stalled` после `anchor` → `buffering = true`, `stalls += 1` (один раз на эпизод). Данные вернулись → ближайший такт цикла сам перемотает на общее место.
- **Откат:**
  - `error` элемента: одна повторная попытка со свежим `url`, затем `format` (до конца встречи);
  - 10 с подряд должен играть, а `readyState < 3` → `stalled` (до конца этого трека; после двух таких — до конца встречи);
  - `play()` отвергнут `NotAllowedError` → `blocked` (до `retry()`).
  Порядок жёсткий: остановить и освободить элемент → `onMode('live', причина)`.
- **Захват:** `onMode('local')` → только потом первый `play()`.
- **Следующий трек:** осталось меньше 30 с и есть `clock.next` → второй элемент `preload="auto"`. Смена часов на его `trackId` → он становится текущим без новой загрузки; `next` сменился → предзагруженный освобождается.
- **Хвост:** смена трека, когда старому элементу осталось не больше `TAIL_GRACE_S` и он играет, — старый доигрывает до `ended`, но не дольше нового `anchor`; иначе останавливается сразу. Причина — Review Focus 2.
- **Лента молчит** дольше `FEED_LOST_MS` (`setFeedAlive(false)`) → пауза и `buffering`; вернулась → обычная синхронизация. Нового трека без часов плеер не начинает никогда.
- **Освобождение:** `pause()`, `removeAttribute('src')`, `load()`, `disconnect()` узлов, снятие слушателей и таймеров. `apply(null)` → освобождение, `mode: 'idle'`, `onMode('live')`.

- [ ] **Шаг 1. Падающие тесты** (`music-player.test.ts`): `FakeAudio extends EventTarget` (`currentTime`, `paused`, `readyState`, `playbackRate`, `duration`, `src`, `error`, `buffered`, `play()`, `pause()`, `load()`, `canPlayType()` со счётчиками вызовов), подставной контекст (`createMediaElementSource`, `createGain`, `destination`, `outputLatency: 0.02`, `baseLatency: 0`), `vi.useFakeTimers()`, управляемый `serverNow`. Часы: `{ trackId: 'a', position: 0, anchor: 10_000, paused: false, url: '/a?grant=1.x', next: null }`, `serverNow` начинает с 9 000.

| Тест | Утверждения |
| --- | --- |
| «до anchor стоит, стартует по таймеру» | после `apply`: `preload === 'auto'`, `src` кончается на `/a?grant=1.x`, `play` не вызван; после `advanceTimersByTime(1000)`: `play` один раз; порядок вызовов `['onMode:local', 'play']` |
| «тот же трек с новым адресом не перезагружается» | `apply({...clock, url: '/a?grant=2.y'})` → `src` прежний, `load` 0 раз, элемент тот же |
| «малое расхождение правится скоростью» | `currentTime = expected + latency + 0.03` → после такта `playbackRate ≈ 0.985`; `drift = 0` → `1`; `state.driftMs ≈ 30` |
| «большое — перемоткой» | `currentTime = expected + 0.4` → `currentTime ≈ expected + 0.02 + 0.05`; до `seeked` следующий такт ничего не меняет |
| «пауза по расписанию» | `apply({...clock, paused: true, position: 42, anchor: now + 200})` → `pause` 0 раз; через 200 мс — `pause` 1 раз, `currentTime === 42`; `anchor` в прошлом — сразу |
| «нет часов — тишина и освобождение» | `apply(null)` → `pause`, `src` снят, `load` вызван, узлы отключены, `onMode` последним получил `'live'`, `state.mode === 'idle'` |
| «`dispose` не оставляет таймеров» | после `dispose()` — `vi.getTimerCount() === 0`, повторный `apply` ничего не создаёт |
| «подгрузка считается и откатывает через 10 с» | `waiting` → `buffering: true`, `stalls: 1`; 10 с при `readyState = 2` → `onMode('live', 'stalled')`, элемент освобождён; новый `trackId` → снова `local`; после второго такого отката третий трек — сразу `live` |
| «формат не играет» | `canPlayType → ''` → `onMode('live', 'unsupported')`, элемент не создан; `error` с кодом 4 дважды → `'format'`, следующий трек тоже `live` |
| «автозапуск отклонён» | `play()` отвергает `DOMException('', 'NotAllowedError')` → `onMode('live', 'blocked')`; `retry()` + тот же `apply` → `local` |
| «следующий трек подгружается за 30 с до конца» | `duration = 200`, место 171 → создан второй элемент с `next.url`; `apply` с `trackId` следующего → новых элементов нет, играет подгруженный; `next` сменился → прежний подгруженный освобождён |
| «хвост доигрывает, но не дольше нового anchor» | старому осталось 1,2 с, пришли часы нового трека с `anchor = now + 1500` → `pause` старого не вызван до `ended`; тот же случай с остатком 2,4 с → `pause` старого ровно в `anchor`; остаток 60 с → `pause` сразу |
| «лента молчит 15 с — тишина» | `setFeedAlive(false)`, 15 с → `pause`, `buffering: true`; `setFeedAlive(true)` → такт перематывает и играет |
| «нет файла или часов — живая дорожка» | `url: null` → `onMode('live', 'no-url')`, элемент не создан; `serverNow → null` → `'clock'`, а когда появилось — тот же `apply` даёт `local` |
| «громкость» | `setGain(0.4)` до старта → `gain.value === 0.4`; на ходу → `setTargetAtTime(0.4, …)` |
| «сводка» | три такта с расхождениями 4, 10, 30 мс и один `waiting` → `report()` равен `{ mode: 'local', driftMs: 10, stalls: 1 }`; второй вызов → `stalls: 0` |

- [ ] **Шаг 2. Убедиться, что падают:** `WEB src/media/music-player.test.ts` → `Failed to resolve import "./music-player"`.
- [ ] **Шаг 3. Реализовать** по решениям. Все обращения к браузеру — через `deps` и элемент; модуль не импортирует `livekit-client` и React.
- [ ] **Шаг 4. Прогнать:** файл теста; `npx tsc -b`; `npx prettier --check src/media/music-player*.ts`.
- [ ] **Шаг 5. Коммит:** «Музыка: локальный плеер по общим часам — старт, подстройка, предзагрузка, откат».

---

### Task 7: Клиент — лента музыки, граница с `session.ts` и встречей

**Модель:** Fable. **Зависит от:** 5, 6 (форма JSON — задача 4).

**Files:**
- Create: `web/src/core/music-feed.ts`, `web/src/core/music-feed.test.ts`
- Modify: `web/src/media/session.ts`: поле рядом с `audioContext` (`:544-548`), `shouldSubscribe` (`:564-569`), `collectTracks` (`:2757-2787`), `unlockAudio` (`:2360-2362`), `dispose` (`:4070-4110`); новые `applyMusic`, `setLocalMusic`
- Modify: `web/src/media/platform.ts` (разрешение локальной музыки)
- Modify: `web/src/core/meeting.ts`: конструктор (`:160-167`), обработка снимка (`:356`), `end` (`:840-843`), `dispose` (`:892-895`)
- Modify: `web/src/ui/music/useMusic.ts:36-66` (`Shared.pollers` уходит), `:69`, `:99-119` (источник состояния — лента), `update`, `retry`
- Test: `web/src/media/session.test.ts` (новый `describe('музыка локально')`), `web/src/media/platform.test.ts`, `web/src/ui/music/useMusic.test.tsx`, `web/src/ui/music/music-mini.test.tsx` (подставная встреча получает `music`)

**Interfaces:**
- Consumes: `MusicApi.state(wait?)`, `MusicState.clock`, `ServerClock`, `MusicPlayer`, `musicGain`; в `session.ts` — `applyVolumeNow(track, volume)` (`web/src/media/volume.ts`), `this.volumes`, `this.deafened`, `this.preferences`, `this.serviceParticipants`, `syncSubscriptions`, `refreshTracks`.
- Produces:

```ts
// web/src/core/music-feed.ts
export const MUSIC_POLL_MS = 2000, MUSIC_WAIT_S = 20;
export class MusicFeed {
  constructor(api: Pick<MusicApi, 'state'>);
  readonly state: Store<MusicState | undefined>;
  readonly failed: Store<boolean>;       // последний запрос не удался
  readonly alive: Store<boolean>;        // false — ответов нет дольше 15 с
  setPresent(present: boolean): void;    // бот музыки во встрече и я на связи
  want(token: symbol): () => void;       // экран просит состояние и без бота (открытый виджет)
  accept(next: MusicState): void;        // ответ команды; принимается, если revision не меньше текущей
  refresh(): void;
  dispose(): void;
}
// web/src/media/platform.ts
export const MUSIC_MODE_KEY = 'cord:music';   // 'local' | 'live' — рычаг поддержки
export function localMusicAllowed(platform: Platform, storage?: Pick<Storage, 'getItem'>): boolean;
// web/src/media/session.ts (MediaSession)
readonly music: MusicPlayer;                  // создаётся в конструкторе с audioContext встречи
readonly musicMode: Store<'idle' | 'local' | 'live'>;
applyMusic(state: MusicState | undefined, feedAlive: boolean): void;
// web/src/core/meeting.ts (Meeting)
readonly music: MusicFeed;
```

Решения:
- **Лента живёт во встрече, а не в React.** Сейчас состояние опрашивает `useMusic` через react-query и только пока смонтирован мини-плеер; плееру нужен источник, не зависящий от экрана. `useMusic` читает `useStore(meeting.music.state)`, `update(next)` → `meeting.music.accept(next)`, `retry` → `meeting.music.refresh()`, `music.isError` → `meeting.music.failed`, `poll: true` → `meeting.music.want(token)`. Запрос каталога остаётся в react-query. Предсказание нажатий (`foresee`) не меняется; плеер читает только подтверждённое службой состояние.
- **Цикл ленты:** `state({ after: ревизия, seconds: 20 })`. Ответ быстрее 500 мс без новой ревизии (старая служба не ждёт) → следующий запрос через `MUSIC_POLL_MS`. Ошибка → пауза 1, 2, 4, 8 с. Лента работает, пока `present` или есть хоть один `want`; иначе идущий запрос отменяется, состояние остаётся последним.
- **Встреча:** на каждом снимке `music.setPresent(я LIVE && !ended && есть участник service === 'music' в LIVE)`. Подписка на `music.state` и `music.alive` → `media.applyMusic(state, alive)`. `end()` и `dispose()` → `music.dispose()` и `media.applyMusic(undefined, false)` до `media.dispose()`.
- **`applyMusic`:** часы идут плееру, только если `localMusicAllowed(...)` и `state.enabled`; иначе `music.apply(null)`. Первый ненулевой `clock` запускает `ServerClock.start()`. Громкость: подписки на `volumes`, `deafened`, `preferences` → `music.setGain(musicGain(...))` с `participantId` из состояния. Ползунок в `MusicWidget.tsx:161-168` не меняется.
- **Разрешение по платформе** (расхождение спецификации с кодом, см. конец): по умолчанию включено на ПК (браузер и оболочка Windows) и выключено при `platform.mobile` и `platform.telegram`. `localStorage['cord:music'] = 'local' | 'live'` перекрывает.
- **Глушение бота** (`onMode` плеера → `setLocalMusic(participantId | null)`), порядок обязателен:
  1. у каждой подписанной аудиодорожки бота — `applyVolumeNow(track, 0)` (усиление в ноль сразу);
  2. флаг `localMusic = participantId`;
  3. `collectTracks()` — плитка аудио этого участника в `tracks` не попадает, пока флаг стоит, поэтому `AudioLayer` элемент не создаёт и громкость не возвращает;
  4. `syncSubscriptions()` — `shouldSubscribe` отвечает `false` для `Track.Source.Microphone` этого участника.
  Возврат: снять флаг → `syncSubscriptions()` → `refreshTracks()`.
- `resetLivePair` и сторожа уже спрашивают `shouldSubscribe` (`session.ts:1945`) — дорожку бота они не вернут. `musicPlayoutMs()` при отписке даёт 0, это верно.
- `unlockAudio()` дополнительно зовёт `this.music.retry()`.

- [ ] **Шаг 1. Падающие тесты.**

`music-feed.test.ts` (подставной `api.state`, фальш-таймеры):
- «долгий опрос несёт ревизию»: после первого ответа `{revision: 4}` следующий вызов — `state({ after: 4, seconds: 20, signal })`.
- «старое состояние не затирает новое»: `accept({revision: 6})`, затем ответ опроса `{revision: 5}` → в `state` ревизия 6.
- «быстрый ответ без новой ревизии — следующий запрос не раньше `MUSIC_POLL_MS`»: `api.state` отвечает сразу той же ревизией → за 1 900 мс ровно один вызов, после 2 000 — второй.
- «ошибки — с паузой»: три отказа подряд → вызовы на 0, 1 000, 3 000 мс; `failed === true`; через 15 с без ответа `alive === false`; первый ответ возвращает оба.
- «без бота и без экранов лента молчит»: `setPresent(false)` → идущий запрос отменён (`signal.aborted`), новых нет; `want()` → запросы пошли; его отписка → снова тишина.
- «`dispose` отменяет запрос и не оставляет таймеров».

`session.test.ts`, `describe('музыка локально')` (по образцу тестов `watchScreen`, `:930-960`, и `musicPlayoutMs`, `:3625-3646`). Бот `bot` с публикацией `{ source: Track.Source.Microphone, isSubscribed: true, isDesired: true, track: { kind: 'audio', gainNode: { gain }, setVolume, attachedElements: [el] }, setSubscribed }`, человек `ann` с такой же:
- «бот не звучит, пока музыка локальная»: `setLocalMusic('bot')` → `gain.value === 0`; порядок вызовов `['gain=0', 'setSubscribed(false)']`; после микрозадачи в `media.tracks.get()` нет плитки с `participantId === 'bot'`, плитка `ann` на месте, её `setSubscribed` не вызывался.
- «подписка, пришедшая заново, не возвращает звук»: событие `TrackSubscribed` бота при стоящем флаге → плитки нет, `setSubscribed(false)` вызван ещё раз.
- «откат возвращает дорожку»: `setLocalMusic(null)` → `setSubscribed(true)`, плитка бота снова в `tracks`.
- «служебная переподписка не трогает бота»: при флаге `shouldSubscribe('bot', Track.Source.Microphone) === false`, а `Track.Source.ScreenShareAudio` и чужой микрофон — по прежним правилам.
- «конец встречи гасит плеер»: `media.dispose()` → `media.music.state.get().mode === 'idle'`, у плеера вызван `dispose`.
- «громкость музыки идёт плееру»: `media.setVolume('bot', 0.5)` при `outputVolume: 80` → `music.setGain` получил `0.4`; `deafened.set(true)` → `0`.
- «мобильной платформе часы не отдаются»: `applyMusic` с `clock` при `localMusicAllowed → false` → `music.apply(null)`.

`platform.test.ts`: `localMusicAllowed({ os: 'other', mobile: false, standalone: false, app: false, telegram: false })` → `true`; `os: 'android', mobile: true` → `false`; `os: 'ios'` → `false`; `telegram: true` → `false`; хранилище `'local'` → `true` на любой; `'live'` → `false` на любой; хранилище бросает → значение по умолчанию.

`useMusic.test.tsx`: подставная встреча получает `music: new MusicFeed(api)`. Тест «один опрос на встречу» переписывается: два потребителя с `poll: true` — один цикл ленты; команда кладёт ответ в ленту (`meeting.music.state.get().revision`).

- [ ] **Шаг 2. Убедиться, что падают:** `WEB src/core/music-feed.test.ts` → нет модуля; `WEB src/media/session.test.ts -t "музыка локально"` → `media.setLocalMusic is not a function`.
- [ ] **Шаг 3. Реализовать** по решениям. `MUSIC_POLL_MS` переезжает в `music-feed.ts`, `useMusic.ts` его реэкспортирует.
- [ ] **Шаг 4. Прогнать:** четыре файла тестов, затем `WEB src/media/session.test.ts` целиком (долгий, ~4 600 строк), `WEB src/ui/music`, `npx tsc -b`.
- [ ] **Шаг 5. Коммит:** «Музыка: лента состояния встречи; локальный плеер глушит и отписывает дорожку бота, откат возвращает её».

---

### Task 8: Клиент — полоса по часам, «подгружается», диагностика, сводка качества, i18n

**Модель:** Opus. **Зависит от:** 7.

**Files:**
- Modify: `web/src/ui/music-playback.ts:36-40` (`foresee`), новая функция места по часам
- Modify: `web/src/ui/MusicPlayer.tsx:24-40` (`playerStatus`, `soundsNow`), `:47-71` (`usePlayback`), пропсы `MusicPlayer`
- Modify: `web/src/ui/music/MusicWidget.tsx:161-168`, `web/src/ui/music/MusicMini.tsx:165-172, 196-200` (передать локальное состояние; `data-music-mode`)
- Modify: `web/src/ui/Diagnostics.tsx:126,151,202,305` (строка и текст отчёта)
- Modify: `web/src/media/rx-quality.ts:46-60` (`RxSummary.music`), `web/src/media/session.ts:1218-1219`
- Modify: `web/src/i18n/locales/{ru,en,es,fr,it,zh-Hans,de,pt-BR}.json`
- Test: `web/src/ui/music-playback.test.ts`, `web/src/ui/music/music-mini.test.tsx`, `web/src/ui/diagnostics.test.tsx`, `web/src/media/rx-quality.test.ts`

**Interfaces:**
- Consumes: `MusicState.clock`, `clockPosition` (задача 5); `meeting.media.music.state: Store<MusicPlayerState>`, `meeting.media.music.report()`, `meeting.media.musicMode`, `ServerClock.now()` и `.state` (задачи 6–7). Сессия отдаёт часы наружу методом `musicClockNow(): number | null` — добавить его в `MediaSession` здесь, если задача 7 не оставила.
- Produces:
  - `music-playback.ts`: `export function needlePosition(state: MusicState, serverNow: number | null, legacy: number): number` — есть `state.clock` и `serverNow` → `clockPosition(clock, serverNow, duration)`, иначе `legacy`.
  - `foresee` при действующем предсказании отдаёт `clock: null`: полоса и «пауза» показывают нажатие, пока служба не подтвердила.
  - `MusicPlayer` (компонент) получает `local?: { mode: 'idle' | 'local' | 'live'; buffering: boolean }` и `clockNow?: () => number | null`.
  - `RxSummary.music?: { mode: 'local' | 'live'; driftMs?: number; stalls: number; fallback?: 'unsupported' | 'clock' | 'no-url' | 'format' | 'stalled' | 'blocked' }` — только когда музыка во встрече есть; старое ядро поле пропускает (Jackson у ядра неизвестное не отвергает).
  - Признак для e2e и зонда: `data-music-mode="local|live"` на корне мини-плеера (`.music-mini`).
  - Ключи каталога: `music.player.status.buffering` («Подгружается»), `diagnostics.music.label` («Музыка»), `diagnostics.music.local` («играет с устройства, расхождение {{ms}} мс»), `diagnostics.music.live` («живая дорожка»), `diagnostics.music.reasons.{unsupported,clock,no-url,format,stalled,blocked}`, `diagnostics.music.stalls_one/_few/_many/_other` («подгрузок: {{count}}»).

Решения:
- Полоса: есть `clock` — место по часам в обоих режимах (у живой дорожки это приближение в пределах полсекунды); нет `clock` (старая служба) — прежний расчёт с `behind`.
- `soundsNow`: в локальном режиме — `!!queue[0] && !paused && !local.buffering`. Статус издателя `starved`/`reconnecting` локальному слушателю не показывается: он их не слышит.
- `playerStatus`: `local.mode === 'local' && local.buffering` → «Подгружается» (перед «Играет»).
- Отказ автозапуска отдельной кнопки не получает: `blocked` уводит на живую дорожку, а существующая кнопка «Включить звук» (`MeetingView.tsx:512`, `unlockAudio`) возвращает локальный плеер. Новых строк для этого нет.
- Диагностика: строка «Музыка» рядом с «Запас буфера приёма»; в копируемый отчёт — латиницей, без перевода: `music: local drift=3ms stalls=0 ahead=24s clock=-12ms/38ms` или `music: live (stalled)`.
- Громкость и ползунок: кода не добавляется (ползунок пишет `volumes[participantId]`, плеер его читает); нужен только тест, что `MusicWidget` по-прежнему зовёт `setVolume(participantId, …)`.

- [ ] **Шаг 1. Падающие тесты.**
  - `music-playback.test.ts`: `needlePosition({...STATE, clock: { trackId: 'a', position: 10, anchor: 1_000_000, paused: false, url: null, next: null }}, 1_005_000, 99) === 15`; `paused: true` → `10`; без `clock` → `99`; `serverNow: null` → `99`; за концом трека → `duration`. `foresee(served, { base: served.revision, patch: { paused: true } }).clock === null`; после подтверждения — `clock` службы.
  - `music-mini.test.tsx`: при `music.state = { mode: 'local', buffering: true }` в полосе текст «Подгружается», эквалайзера нет, у `.music-mini` атрибут `data-music-mode="local"`; при `mode: 'live'` и статусе службы `starved` — «Источник не успевает» (как было); при `mode: 'local'` и `starved` — «Играет».
  - `diagnostics.test.tsx`: `mode: 'local', driftMs: 3, stalls: 2` → строка «Музыка» с «играет с устройства, расхождение 3 мс» и «подгрузок: 2»; `mode: 'live', fallback: 'stalled'` → «живая дорожка» и причина; в тексте отчёта есть `music: local drift=3ms stalls=2`.
  - `rx-quality.test.ts` (или тест сессии у `:1218`): сводка несёт `music: { mode: 'local', driftMs: 10, stalls: 1 }`, когда `report()` не `null`, и не несёт поля, когда `null`.
  - Тест `MusicWidget`: движение ползунка громкости зовёт `meeting.media.setVolume('bot', 0.5)`.
- [ ] **Шаг 2. Убедиться, что падают:** `WEB src/ui/music-playback.test.ts` → `needlePosition is not a function`.
- [ ] **Шаг 3. Реализовать.** Строки — селекторами `t(($) => $.…)`; переводы по `web/src/i18n/GLOSSARY.md`; формы числа свои у каждого языка (скилл `cord-i18n`).
- [ ] **Шаг 4. Прогнать:** четыре файла тестов; `npx tsc -b`; `npx prettier --check` на тронутое; `node scripts/i18n/check.mjs`; `node scripts/i18n/coverage.mjs`; `WEB src/i18n/coverage.test.ts`.
- [ ] **Шаг 5. Коммит:** «Музыка: полоса прогресса по общим часам, пометка «Подгружается», способ и расхождение в диагностике и сводке качества».

---

### Task 9: Ядро — `music` в сводке качества, контракты, документы

**Модель:** Opus. **Зависит от:** 8 (форма `RxSummary.music`); документы — после задач 1–8.

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/activity/RxQuality.java:117-143` (запись `Music`, поле в `RxSummary`, оба укороченных конструктора), `record(...)` (`:150+`)
- Test: `server/src/test/java/dev/mikki/stream/activity/RxQualityMusicTest.java` (новый)
- Regenerate: `contracts/openapi.json`, `web/src/api/generated.ts` — только `backlog/bin/gen-contracts.sh`
- Modify docs: `docs/resilience.md` (новый раздел и строки таблицы файлов), `docs/INTEGRATIONS.md:751` (пределы и способ доставки), `docs/architecture/data-retention.md:42` (файл воспроизведения — тот же срок), `docs/observability.md` (~`:201-204`, новые метрики), `docs/abuse-model.md` (маршрут звука без заголовка входа: что даёт пропуск)

**Interfaces:**
- Consumes: JSON клиента `music: { mode, driftMs?, stalls, fallback? }` (задача 8).
- Produces:
  - `RxQuality.Music(@NotNull @Pattern(regexp = "local|live") String mode, @Min(0) @Max(10_000) Integer driftMs, @Min(0) @Max(1_000) Integer stalls, @Pattern(regexp = "unsupported|clock|no-url|format|stalled|blocked") String fallback)`; `RxSummary` получает последним полем `@Valid Music music` (необязательное).
  - Метры: `cord.music.playback.reports{mode}` (counter — доля слушателей по способу), `cord.music.drift.ms` (DistributionSummary, SLO `5, 10, 15, 25, 40, 80, 150, 250`; только `mode=local` с `driftMs`), `cord.music.stalls` (counter), `cord.music.fallback{reason}` (counter).

- [ ] **Шаг 1. Падающий тест** `RxQualityMusicTest` (`SimpleMeterRegistry`):

```java
var quality = new RxQuality(registry);
quality.record(new RxQuality.RxSummary(List.of(), null, null, null, null, null, new RxQuality.Music("local", 12, 2, null)));
quality.record(new RxQuality.RxSummary(List.of(), null, null, null, null, null, new RxQuality.Music("live", null, 0, "stalled")));
assertThat(registry.counter("cord.music.playback.reports", "mode", "local").count()).isEqualTo(1.0);
assertThat(registry.counter("cord.music.playback.reports", "mode", "live").count()).isEqualTo(1.0);
assertThat(registry.summary("cord.music.drift.ms").totalAmount()).isEqualTo(12.0);
assertThat(registry.counter("cord.music.stalls").count()).isEqualTo(2.0);
assertThat(registry.counter("cord.music.fallback", "reason", "stalled").count()).isEqualTo(1.0);
// Сводка без поля (прежний веб) — как раньше.
quality.record(new RxQuality.RxSummary(List.of()));
```

Плюс проверка валидатором: `mode: "radio"` и `driftMs: -1` — нарушения.

- [ ] **Шаг 2. Убедиться, что падает:** `docker run --rm -v cord-m2:/root/.m2 -v "$PWD":/w -w /w maven:3.9.11-eclipse-temurin-25 mvn -B -pl server test -Dtest=RxQualityMusicTest` → ошибка компиляции (`cannot find symbol Music`).
- [ ] **Шаг 3. Реализовать**, отформатировать: `mvn -B -q -pl server com.spotify.fmt:fmt-maven-plugin:format` (тем же образом). Существующие вызовы конструкторов `RxSummary` в тестах (`InsightFactsTest`, `ActivityTest`, `InsightTest`) остаются рабочими через укороченные конструкторы.
- [ ] **Шаг 4. Прогнать:** `-Dtest='RxQualityMusicTest,ActivityTest,InsightFactsTest'`, затем `fmt:check`.
- [ ] **Шаг 5. Контракты:** `backlog/bin/gen-contracts.sh`; в диффе только `Music` и поле `music` у `RxSummary`. Руками сгенерированное не править.
- [ ] **Шаг 6. Документы** (по-русски, со «зачем»). В `docs/resilience.md` — раздел «Музыка: файл по HTTPS и общие часы (06.12.2026)»:
  - жалоба и замер из спецификации;
  - почему файл, а не живая дорожка; почему FLAC;
  - часы: `anchor`, `LEAD_MS = 1500`, пауза по расписанию 200 мс, пороги 8 мс / 250 мс / ±2 %;
  - почему часы перестраиваются на смене эпохи;
  - почему издатель стартует с места по часам, и что конец трека по-прежнему за ним (хвост у клиента);
  - почему долгий опрос, а не событие комнаты;
  - откаты и их причины;
  - что глушится и отписывается;
  - рычаг `localStorage['cord:music']` и платформы по умолчанию;
  - пределы 2 ГБ / 20 ГБ, файл воспроизведения не больше 512 МиБ, уборка вместе с исходником;
  - чем проверять (зонд задачи 10 и его критерии).
  В таблицу файлов в конце документа — `playback.py`, `music-player.ts`, `music-sync.ts`, `music-feed.ts`, `server-clock.ts`.
- [ ] **Шаг 7. Коммит:** два коммита — «Ядро: способ воспроизведения музыки, расхождение и подгрузки в сводке качества» (код и контракты) и «Документы: музыка по общим часам — как устроено и почему».

---

### Task 10: Живой зонд

**Модель:** Fable. **Зависит от:** задачи 1–9 выкачены на стенд главной сессией (`services`, `gateway`, `core`). Сам зонд ничего не выкатывает; запуск — только когда `backlog/bin/active-meetings.sh` говорит, что встреч нет; `tc` — только на `lo`.

**Files:**
- Create: `scripts/load/nt/music.probe.spec.ts.txt` (из `/opt/cord-ops/music/zz-music.probe.spec.ts`; расширение `.txt`, как у `quality.probe.spec.ts.txt`, чтобы Playwright и `tsc` репозитория его не подхватывали)
- Create: `scripts/load/nt/analyze_music.py`, `scripts/load/nt/run_music.sh`, `scripts/load/nt/impair_http.sh` (из `/opt/cord-ops/music/*`)
- Modify: `scripts/load/README.md` (строка таблицы «Музыка: зонд синхронности»)
- Итоги — в `.local/load/music/` (вне git) и короткая сводка в `docs/load/2026-12-music-sync.md`

**Interfaces:**
- Consumes: `data-music-mode` на `.music-mini` (задача 8); `localStorage['cord:music']` (задача 7); `clock` в ответе `GET /api/v1/services/rooms/{room}/music`; `GET /api/v1/services/time`; команды `seek`, `pause`, `play`, `skip`.
- Produces: `…/<метка>.json` с полями ниже и отчёт `analyze_music.py`.

Что менять в зонде:
1. **Откуда снимать звук.** Сейчас `listen()` собирает дорожки из `RTCPeerConnection.getReceivers()` в своём `AudioContext`. Добавить init-скрипт: обёртка `AudioContext.prototype.createMediaElementSource` запоминает `{ ctx, node, element }` в `window.__cordTaps`, а при уже поднятом анализаторе сразу подключает новый узел (предзагруженный элемент следующего трека появляется позже). Анализатор (тот же `AudioWorkletProcessor` с Гёрцелем 1 кГц и 3 кГц) поднимается в **контексте встречи** (`taps[0].ctx.audioWorklet.addModule(blob)`; `bypassCSP: true` уже стоит) и подключается от узла источника, до усиления плеера: громкость и «звук встречи» на замер не влияют. `captureStream()` не использовать: у элемента, заведённого в `MediaElementAudioSourceNode`, он даёт вторую ветку вывода и в Chromium меняет маршрутизацию.
2. **Время.** Вместо `wall − frameMs` по моменту прихода сообщения ворклет шлёт номер отсчёта, страница переводит его через `ctx.getOutputTimestamp()` (`contextTime` ↔ `performanceTime`) в `performance.timeOrigin + performanceTime` и добавляет `ctx.outputLatency`. Получается момент, когда отсчёт слышен. Оба браузера на одной машине — часы общие.
3. **Что снимать у каждого слушателя:**
   - щелчки (момент и номер секунды трека по порядку от старта или перемотки);
   - провалы тона (как сейчас);
   - `toneEnd` и `toneStart` — моменты исчезновения и появления тона с точностью блока 256 отсчётов (5,3 мс), нужны для паузы, старта и перемотки. Сейчас пауза меряется последним щелчком с шагом 1 с — для критерия 100 мс не годится;
   - режим (`data-music-mode`), `clock` из состояния, смещение часов (`/time`, 7 проб);
   - `inbound-rtp` дорожки бота: `packetsReceived` до и после фазы.
4. **Сценарий одной встречи** (предел новых встреч в час не обходится):
   - фаза `base` 60 с;
   - `seek` на 30 с;
   - фаза `loss2` 60 с, фаза `loss5` 60 с;
   - `pause` → 4 с → `play`;
   - `skip` на второй загруженный трек (тот же файл) — проверка предзагрузки и стыка;
   - последняя фаза `mixed`: второму слушателю через `page.evaluate` ставится `localStorage['cord:music']='live'` и страница перезагружается — сравнение локального и живого слушателя, только для отчёта.
5. **Ухудшение канала.** Файл идёт по TCP 443 от входа, а не по UDP от SFU. `impair_http.sh` — тот же `prio` + `netem` на `lo`, фильтры `ip protocol 6` и `sport 443` (IPv4 и IPv6). Настоящие люди ходят через сетевую карту и не задеты. Прежний `impair.sh` (UDP SFU) нужен только для фазы `mixed`.
6. **Узлы.** Два прогона: `NT_NODE=main` и `NT_NODE=msk`. Файл в обоих случаях отдаёт вход продукта — это и проверяет цель 5.

**Критерии** (`analyze_music.py` печатает «прошёл/не прошёл» по каждому):

| Что | Порог |
| --- | --- |
| Расхождение слушателей по щелчкам в фазах `base`, `loss2`, `loss5` (без первых 3 с после старта или перемотки) | каждое ≤ 40 мс, медиана модуля ≤ 15 мс |
| Провалы тона по отсчётам в `base`, `loss2`, `loss5` | 0 |
| Пауза: разница `toneEnd` слушателей | ≤ 100 мс |
| Старт после `play`, `seek`, `skip`: разница `toneStart` слушателей | ≤ 100 мс; через 3 с расхождение снова ≤ 40 мс |
| Двойной звук: `packetsReceived` дорожки бота у слушателя в режиме `local` | не растёт за фазу |
| Режим | оба слушателя `local` во всех фазах, кроме `mixed`; ни одного отката при потерях до 5 % |
| Хвост и стык на `skip` и на естественном конце трека | тон старого трека не обрывается раньше конца файла больше чем на 50 мс; тоны не накладываются |

**Проверки руками на стенде** (в отчёт):
- `curl -s -o /dev/null -D- -H 'Range: bytes=0-99' 'https://<стенд><clock.url>'` → `206`, `Content-Range`, `Accept-Ranges: bytes`, без `Content-Encoding` (шлюз не сжал).
- `docker compose stop services` при открытом долгом опросе укладывается в 10 с; в журнале ядра бот вышел (`leave`); после `up` состояние музыки `enabled`, часы прежние (`anchor` не сменился).
- Живой звонок без наушников: эхо музыки собеседникам не возвращается (риск «Эхо» из спецификации).
- Оболочка Windows (текущая сборка, страница со стенда): режим `local`, звук идёт в выбранный динамик, ползунок музыки работает.

- [ ] **Шаг 1.** Перенести файлы, применить правки 1–5; файл тона и щелчков описать командой `ffmpeg -f lavfi …` в шапке зонда (150 с, 1 кГц слева, щелчок 3 кГц 20 мс раз в секунду справа).
- [ ] **Шаг 2.** Сухой прогон без потерь на стенде: `PLAYWRIGHT_BASE_URL=https://callcord.ru`, копия спека в `web/e2e/` на время запуска, как в `run_music.sh`.
- [ ] **Шаг 3.** Прогоны `main` и `msk` с фазами; `analyze_music.py`.
- [ ] **Шаг 4.** Если критерий расхождения не выполнен — крутить только в `music-player.ts`: оценка задержки `play()`, стоимость перемотки, учёт `baseLatency`. Пороги 8 / 250 / ±2 % не менять без возврата к владельцу.
- [ ] **Шаг 5. Коммит:** «Зонд музыки: звук локального плеера, расхождение слушателей, пауза и перемотка; итоги 06.12.2026».

---

## Где спецификация неточна или расходится с кодом

1. **«Прежние клиенты (Android, старые сборки Windows)» таких клиентов не описывают.** Android — оболочка Capacitor со страницей сервера (`mobile/capacitor.config.json`: `server.url = https://cord.online`), Windows — Electron, грузящий `origin.url` (`desktop/src/main/windows/main.ts:271`). Оба получают новый веб сразу после выкатки `gateway`; «прежний клиент» — только вкладка, открытая до выкатки. Решение в плане: разрешение по платформе (`localMusicAllowed`): ПК и оболочка Windows — локально, мобильные и Mini App — живая дорожка до отдельной проверки, рычаг `localStorage['cord:music']`. Правок в `mobile/` и в репозитории Windows не нужно: у Windows `autoplayPolicy: 'no-user-gesture-required'`, запасной CSP с `media-src 'self'`, политика приходит с сервера.
2. **«Изменение `clock` рассылается событием комнаты, если такой механизм есть» — его нет.** У службы нет пути к сокету комнаты. Опрос идёт раз в 2 с и только пока смонтирован мини-плеер (`useMusic`, `poll: present || open`). Решение: лента встречи с долгим опросом. Обычный опрос, даже учащённый до 500 мс, не даёт «пауза в пределах 100 мс».
3. **Пауза без расписания.** «На паузу — `paused: true` и `position`» даёт разброс на разницу времён доставки. Решение: `anchor = now + 200 мс` и у паузы.
4. **В `clock` нет следующего трека**, а предзагрузке нужен его адрес. Добавлено `next: { trackId, url } | null`; `url` текущего может быть `null`.
5. **`LEAD_MS` и издатель.** `lead = 25` у издателя — число накопленных кадров, а не задержка: ffmpeg отдаёт их за десятки миллисекунд. Прежний слушатель слышит старт через 0,9–1,1 с после команды, локальный — через 1,5 с. Следствие: `finished` приходит примерно на 1,2 с раньше локального конца. Решение: правило хвоста в плеере. Альтернатива на усмотрение владельца — уменьшить `LEAD_MS` до 1000–1200 после замера зондом.
6. **«Позиция сохраняется, издатель продолжает с неё» против часов.** После перезапуска издателя или службы его сохранённая позиция отстаёт от часов на время простоя. Решение: издатель стартует с места по часам (`resume_at`). Существующий тест `test_lost_publisher_is_brought_back_from_the_saved_position` меняет смысл.
7. **Пропуск в адресе меняет адрес.** Срок входит в адрес; без округления он менялся бы на каждом ответе. Решение: срок округляется до часа (6–7 ч, не дольше жизни трека), клиент не меняет `src` у того же `trackId`.
8. **Размер FLAC длинных треков.** Спецификация считает 4 минуты. Очередь берёт треки до 60 минут: это 300–400 МБ при 16/44,1 и до ~1 ГБ при 24/48 — половина предела комнаты одним треком. Решение: файл воспроизведения не больше 512 МиБ, иначе трек играет живой дорожкой. Замер: FLAC кодируется примерно в 450 раз быстрее реального времени на одном потоке (10 минут шума за 1,3 с), подготовка при постановке укладывается в сроки клиента (180 с у ссылок и Яндекса).
9. **«81 % пакетов идут с одной копией» при 160 кбит/с.** По замеру планировщика (ffmpeg 4.4.2, синтетика) — почти все (99,7 %), а при 152 кбит/с две копии помещаются в 99,6–100 % пакетов, не «всегда»: первые кадры трека крупнее. Тест задачи 1 — арифметический; в образе Go из CI ffmpeg нет.
10. **«Сводка качества»** принадлежит ядру (`RxQuality`, контракт). Нужны правка ядра и генерация контрактов (задача 9) и выкатка `core`. Старое ядро лишнее поле пропускает, порядок выкатки свободный.
11. **Посредник `boundary`** (`app.py:257-260`) ставит `Cache-Control: no-store` на всё, кроме кинозала и обложек; без исключения `private, max-age=3600` из спецификации не дошёл бы до браузера. Учтено в задаче 3.
12. **Шлюз и CSP:** правок не требуется (см. задачу 3). Вход объявляет только `http/1.1` (`scripts/edge-config.mjs:190`): у браузера шесть соединений на адрес, из них до трёх займут долгий опрос и два элемента `<audio>`.
13. **«Зонд `scripts/load/nt/` (музыка)»** в репозитории отсутствует: готовый лежит в `/opt/cord-ops/music`, снимает только дорожки WebRTC и меряет паузу щелчками с шагом 1 с.
14. **FLAC из ffmpeg — без таблицы перемотки (SEEKTABLE).** Перемотка у браузера идёт делением пополам с запросами диапазонов. «Перемотка точная» верно, «быстрая» — надо мерить (зонд, задача 10).
15. **Остановка службы.** Долгий опрос и `stop_grace_period: 20s`: без `--timeout-graceful-shutdown` бот не выходит из комнат чисто. В спецификации этого нет; учтено в задаче 4.

## Вопросы, на которые код не отвечает

1. Включать ли локальный плеер на iOS Safari, в Android-оболочке и в Mini App Telegram в первой выкатке? Поведение `<audio>` в фоне, при блокировке экрана и при `AudioContext` в `suspended` код не описывает. В плане — выключено, рычагом включается.
2. Нужен ли сторож «конец трека по часам», если издатель молчит (переподключение до 23 с, пять попыток)? Тогда локальные слушатели ждут тишиной у конца трека. В плане — нет, конец за издателем, как в спецификации.
3. Досоздавать ли FLAC трекам, поставленным до выкатки? В плане — нет: живая дорожка, через сутки таких треков не остаётся.
4. Трафик музыки для аналитики (`usage.count` считает размер трека один раз при постановке). С отдачей FLAC каждому слушателю фактический трафик другой — считать ли по отданным байтам?
5. Кэш браузера `private, max-age=3600` против срока содержимого Р-134: копия трека может прожить в кэше слушателя до часа после удаления с сервера. Приемлемо?
6. Что сообщает `AudioContext.outputLatency` в оболочке Windows с Bluetooth-гарнитурой и есть ли оно в Safari — в коде не используется нигде, проверяется только живьём.
7. Нагрузка на цикл событий службы: файлы отдаёт тот же процесс uvicorn, что ведёт музыку и кинозал. При десятках слушателей и загрузке «сколько даст канал» — нужен ли предел скорости, или отдача файла шлюзом (том `services-data` в `gateway` сейчас не смонтирован)?
8. Маршруты `/services/time` и звука без заголовка входа: нужен ли им предел частоты на шлюзе — решать по `docs/abuse-model.md`.
9. Есть ли у входа (L4) или у провайдера срок простоя соединения меньше 20 с — в `scripts/edge-config.mjs` его нет, но проверяется только на стенде.

