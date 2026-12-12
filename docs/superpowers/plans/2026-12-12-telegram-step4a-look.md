# Telegram, шаг 4а: облик Telegram во встрече — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** во встрече беседы человек выглядит как в Telegram — его фото и пометка «Telegram», — а встреча называется
так, как беседа или тема, где она привязана, и переименовать её можно только там; служба начинает хранить и отдавать
со своего домена картинки людей, бесед и эмодзи тем — на них встанет хаб шага 5.

**Architecture:** служба копирует картинки из Bot API (`getUserProfilePhotos`, `getChat`, `getCustomEmojiStickers` →
`getFile` → файл) в таблицу `telegram.media` и отдаёт их по неугадываемому адресу `/api/v1/telegram/media/<ключ>`;
этот адрес она называет ядру при входе, ядро кладёт его в `Participant.avatar` и ставит участнику `via: "telegram"`.
Название встречи места — функция от Telegram (`places.Title`): служба шлёт его ядру новой внутренней дверью
`PUT /internal/telegram/rooms/{id}/title`, а ядро отклоняет переименование встречи, закрытой местом, всем остальным.
Веб рисует аватарку по адресу службы, значок на лице в списке и знак в подписи плитки; Mini App создаёт встречу
одной кнопкой.

**Tech Stack:** Java 25 / Spring (ядро, без миграции Flyway); Go 1.26.12, стандартная библиотека — новых зависимостей
нет (служба, миграция `0008`); React 19 / TS (веб); Caddy 2.11.9 (шлюз — без правок правил).

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§3, §4, §5 «Человек», §7.2, §7.3, §7.8, §8,
§9, §10, §11). Объём — бриф `/opt/cord-ops/ledgers/2026-12-12-telegram-step4a/brief-plan.md` и решения владельца
12.12.2026: пометка и аватарки — первыми; **название встречи беседы — то, что указано в беседе Telegram, где она
привязана, и изменено быть не может**. Хвосты аудита — `/opt/cord-ops/ledgers/2026-12-12-telegram-audit/triage.md` и
журнал шага 3.1 (`…/2026-12-12-telegram-step3-1-hardening/progress.md`: «Имя» в настройках Mini App, имя темы в
`DoorText`). Строки кода — по `main` f26f1f46; сдвинулись — сверяться с кодом.

**Вне объёма:** гостевые пропуски, пометка «гость» по существу и привязка существующих встреч (шаг 4б — здесь только
место под них); хаб, свой аватар в профиле, «Удалить мои данные», «Невидимка» (шаг 5); значок на «Сейчас» пульта
(шаг 8); `photo_url` из `initData` как источник фото (решение в задаче 4); SEC-008.

## Global Constraints

- Ограничения шагов 1–3.1 (`docs/superpowers/plans/2026-12-12-telegram-step3-1-hardening.md`, Global Constraints):
  по-русски; секреты, `initData`, сессия, личность и пропуск не в журнале и не в выводе команд; номера людей не в
  репозитории; применённые миграции (Flyway `V1`–`V21`, службы `0001`–`0007`) не править.
- Новое в журнале не появляется: ключ картинки (адрес с ним — и есть доступ к ней), `file_id`, `file_path`, номера
  людей и бесед, названия бесед и тем. В журнал — вид картинки (`person`/`chat`/`emoji`), метод Bot API, код отказа.
- Автор коммитов — `Claude <noreply@anthropic.com>`; в конце сообщения — строка `Co-Authored-By` той модели, что
  исполняет задачу. GitHub заблокирован: worktree — от локального `main`, push нет, CI нет — полные прогоны здесь.
- Не более двух субагентов сразу; задачи 1–3 (ядро, отдача чужих байтов со своего домена) — Fable, остальные — Opus.
  Цепочки ядра (1–2) и службы (3–6) файлами не пересекаются и могут идти рядом; веб (7–8) — после задачи 2.
- Ядро — по скиллу `cord-server-tests`: Maven в контейнере, `fmt:format` перед тестами, перед слиянием — полный
  `fmt:check verify` с Testcontainers (в фоне, ~35 мин). Новые поля `RoomState.Member` и снимка —
  `@JsonInclude(NON_NULL)`. Миграции Flyway в этом шаге нет: новое живёт в записи комнаты.
- Контракты (`contracts/openapi.json`, `web/src/api/generated.ts`) — только `backlog/bin/gen-contracts.sh`, один раз,
  в задаче 2 (на обе задачи ядра: сборка образа ядра на машине продукта — одна). Реестр ошибок — `python3
  scripts/errors_registry.py`, затем `node scripts/i18n/sync-errors.mjs` из `web/`.
- Служба — образом Go из её `Dockerfile` с одноразовой Postgres (команда — `services/telegram/README.md`,
  «Проверка»: `gofmt`, `go vet`, `go test ./...`, `go test -race ./...`). Тесты не ходят в сеть: Bot API и ядро —
  подменные. Новых модулей в `go.mod` нет: картинки разбираются стандартной библиотекой (`image/jpeg`, `image/png`).
- Тексты веба — каталог i18n, 8 языков в том же изменении (скилл `cord-i18n`, глоссарий
  `web/src/i18n/GLOSSARY.md`); облик — скилл `frontend-design` от текущего (решения — в задаче 7; Superdesign не
  использовать); кадры — `cord-verify-ui` (ночь/день, 390 и 1440 px).
- Членство в беседе — допуск мимо лобби; Mini App не шлёт `X-Cord-Profile`; микрофон и камера при входе выключены;
  кодеки не трогать. К продукту и Telegram исполнители задач 1–8 не ходят (документация Bot API — Context7 или
  `core.telegram.org`: имена полей в плане — по памяти архитектора, исполнитель задач 3–5 сверяет их до кода);
  выкатка — только задача 9, без идущих встреч.

## Review Focus

1. **У человека нет фото, оно скрыто приватностью или Telegram отвечает медленно** → вход во встречу не ждёт
   картинку дольше 2,5 с и не срывается, участник — с инициалами — тесты в задаче 4 (`TestPersonWithoutPhoto`,
   `TestPersonSlowTelegramDoesNotHoldSession`).
2. **Служба Telegram недоступна или картинку уже вычистили, а встреча идёт** → на плитке и в списке инициалы, а не
   битая картинка — тест в задаче 7 («адрес службы не загрузился — буква»), задаче 3 (`TestMediaReplacedStillServed`).
3. **Беседу или тему переименовали, пока встреча закрыта или ядро не отвечало** → встреча не открывается от
   переименования, а название догоняет при первом же открытии Cord в этом месте — тесты в задаче 2
   (`serviceRenamesClosedMeetingWithoutOpeningIt`) и задаче 6 (`TestRenameWhenCoreDown`).
4. **Встреча беседы, созданная до шага 4а со своим названием** → при первом открытии называется как беседа или
   тема, дверь — по новому названию; организатор видит название текстом, без поля — тесты в задаче 6
   (`TestCustomTitleFromStep3IsReplaced`) и задаче 8 («встреча беседы: поля названия нет»).
5. **Имя темы или беседы из одних невидимых знаков, длиннее 80 знаков, с эмодзи на границе, с адресом** → встреча
   создаётся с непустым названием не длиннее 80 знаков UTF-16, а дверь без встречи не делает из имени темы ссылку —
   тесты в задаче 6 (`TestTitle`, `TestDoorTextNeutralizesTopicName`).

---

### Task 1: Ядро — пометка и аватарка участника от службы

**Files:**
- Modify: `api/TelegramController.java` (`IdentityCreate` :48-60, `IdentityEnter` :67-78, обе ручки),
  `room/RoomState.java` (`Member` :441), `room/Contracts.java` (`Participant` :291), `room/RoomService.java`
  (`createByIdentity` :174, `enterByIdentity` :557, `returnMember` :658, сборка `Participant` :1353)
- Test: `server/src/test/java/dev/mikki/stream/TelegramRoomsTest.java` (идёт и как `TelegramRoomsPostgresTest`)

**Interfaces:**
- `RoomState.Member.via: String` (`NON_NULL`) — откуда человек: `"telegram"`; `"guest"` — занято под шаг 4б (там же
  появится `invitedBy`); у остальных поля нет.
- `Contracts.Participant.via: String` (`NON_NULL`) — последним полем записи.
- `TelegramController.AVATAR = "/api/v1/telegram/media/[A-Za-z0-9_-]{22}"`; `IdentityCreate.avatar` и
  `IdentityEnter.avatar` — `@Pattern(regexp = AVATAR) String avatar`, необязательное.
- `RoomService.Look(String via, String avatar)`; `createByIdentity(Create, Look, Entrant)`,
  `enterByIdentity(String roomId, Rejoin, boolean admit, Look, Entrant)`. Контроллер передаёт `new Look("telegram",
  request.avatar())`. Участник, созданный или вернувшийся через эти двери, получает `via` и `avatar` из `Look` —
  и `null` тоже (человек убрал фото). В расписку входа (`IdentityEntry`) аватарка не входит.
- `returnMember` без `Look` (возврат по пропуску): новая строка наследует `previous.via`, а при `via != null` — и
  `previous.avatar` (устройство такого человека картинку не шлёт).
- Команда `profile.avatar` — без изменений: только data URI. `Lifecycle` — без изменений.

**Решение (аватарка — адрес службы, а не data URI):** `Participant.avatar` человека Telegram — путь
`/api/v1/telegram/media/<ключ>` на своём домене, а не картинка внутри записи комнаты: фото 320 px вместо ~96 px,
что влезают в 3500 знаков, снимок встречи не растёт на 3,5 КиБ с участника, и те же адреса нужны хабу. Строгий
образец в ядре и в вебе, ставит его только служба ключом службы — «картинка не может назвать адрес, куда пойдёт
браузер» остаётся правдой: адрес только свой — цена ошибки: служба лежит — у людей инициалы (Review Focus 2);
оверлей клиента Windows и прежний веб рисуют таких людей инициалами.

**Решение (кто ставит `via`):** ядро, каждой строке, вошедшей дверями `/internal/telegram/*`, а не поле запроса —
забыть его нельзя, подделать нечем — цена ошибки: на шаге 6 вошедший через Telegram в браузере в обычную встречу
тоже будет помечен «Telegram» (так и задумано: пометка — о личности, не о приложении).

- [ ] **Step 1: Тесты** (`TelegramRoomsTest`; `createAs`/`enterAs` получают перегрузку с `avatar`):
  - `telegramEntrantsCarryViaAndAvatar`: `createAs(me, "Игры", avatar)` с
    `"/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAA"` → `$.snapshot.participants[0].via == "telegram"`, `.avatar` —
    тот же путь; `enterAs` второго без `avatar` → `via == "telegram"`, `avatar == null`.
  - `reentryRefreshesAvatar`: вход с путём A, вход с путём B → у участника B; вход без `avatar` → `null`.
  - `avatarMustBeServicePath`: `avatar` = `"https://evil.example/x.jpg"`, `"data:image/png;base64,AAAA"`,
    `"/api/v1/telegram/media/../AAAAAAAAAAAAAAAAAAA"`, ключ в 21 и 23 знака, путь с `?x=1` → `400
    INVALID_REQUEST`, строк участников не прибавилось.
  - `ordinaryEntrantsHaveNoVia`: `host()` и вход по коду — в JSON участников и в `storedTree` нет `via`.
  - `profileAvatarCommandTakesOnlyDataUri`: команда `profile.avatar` с путём службы → `400 INVALID_AVATAR`.
  - `viaSurvivesReturnByPass`: `createAs` с аватаркой, `flags(id, false, false)`, `leave`, `rooms.rejoin` пропуском →
    у новой строки `via == "telegram"` и та же аватарка.
  - `oldImageReadsRoom` — дополнить: участник без `via` читается; `null` в запись не попадает.
  - `identityDoorsIgnoreUnknownFields`: вход с лишним полем `"future": 1` в теле → 200 — на этом стоит откат
    ядра: прежний образ получает от новой службы поле `avatar`, которого не знает.
- [ ] **Step 2:** FAIL (`-Dtest='TelegramRoomsTest'`). **Step 3:** реализовать. **Step 4:** PASS
  `-Dtest='TelegramRooms*Test,RoomServiceTest'`.
- [ ] **Step 5: Commit** — «Ядро: участник из Telegram — с пометкой и аватаркой от службы» (контракты — задача 2).

### Task 2: Ядро — название встречи беседы задаёт только служба

**Files:**
- Modify: `api/TelegramController.java` (новая ручка), `room/RoomService.java` (`roomSettings` :1021-1034, рядом с
  `telegramFlags` :990 — `telegramTitle`; три сборки `Snapshot` :1157, :1391, :1518), `room/Contracts.java`
  (`Snapshot` :338), `config/OpenApiConfig.java` (поле необязательное), `contracts/errors.json` (скриптом),
  `contracts/openapi.json` и `web/src/api/generated.ts` (генератором), `contracts/headers.md` (строка о двери)
- Test: `TelegramRoomsTest.java`

**Interfaces:**
- `PUT /internal/telegram/rooms/{roomId}/title`, тело `RoomTitle(@NotBlank @Size(max = 80) String title)` → `204`;
  ключ службы (`RequestGuard` уже закрывает весь `/internal/telegram/`); нет встречи — `404 ROOM_NOT_FOUND`.
- `RoomService.telegramTitle(String roomId, String title): void` — под замком встречи: `Names.title(title)`; то же
  название — выход без записи; иначе `room.title`, `room.changed` (только у открытой), `rooms.save`. Завершённую
  встречу не открывает, `emptySince`, `closedWith` и сроки уборки не трогает.
- `roomSettings`: после проверки права и `requireOpen` — `var title = Names.title(settings.title())`; встреча
  `placeLocked` и `!title.equals(room.title)` → `Problem(409, "TITLE_LOCKED", "Название встречи задаёт беседа
  Telegram")`. То же название с другим `approvalRequired` — как прежде.
- `Contracts.Snapshot.titleLocked: Boolean` (`NON_NULL`) — `TRUE` у встречи `placeLocked`, иначе поля нет; во всех
  трёх сборках снимка.

**Решение (по какому признаку):** `placeLocked` («встреча сейчас привязана к месту»), а не `place_founded`
(«создана для места») — слова владельца «название — то, что указано в беседе, где она привязана»: встреча Cord,
привязанная на шаге 4б, тоже называется по беседе, а отвязанная снова переименовывается создателем — цена ошибки:
создатель привязанной встречи Cord теряет своё название на время привязки (шаг 4б скажет об этом в предупреждении).

**Решение (как веб узнаёт):** поле снимка `titleLocked`, а не право `you.can` — у права отрицательный смысл при
откате: новый веб с прежним ядром спрятал бы название у всех встреч — цена ошибки: ещё одно поле снимка.

- [ ] **Step 1: Тесты**:
  - `serviceRenamesPlaceMeeting`: `createAs(me, "Игры")`; `PUT …/title {"title":"ДОТА"}` ключом службы → 204,
    снимок `title == "ДОТА"`, `sequence` вырос; тот же запрос ещё раз → 204, `sequence` прежний; с одним
    `X-Internal-Secret` → 403; чужой номер → `404 ROOM_NOT_FOUND`; пустое, 81 знак → `400 INVALID_REQUEST`;
    `"​"` → `400 TITLE_INVALID`.
  - `serviceRenamesClosedMeetingWithoutOpeningIt` (Review Focus 3): все вышли, `emptied`; `PUT …/title` → 204;
    `closedAt` на месте, `storedTree(id).get("title")` новое, `closedWith` прежний, `rooms.last_seen_at` не сдвинулся.
  - `placeMeetingTitleIsLockedForItsOwner`: создатель `PUT /api/v1/rooms/{id}/settings {title:"Моё",
    approvalRequired:false}` → 409, `$.code == "TITLE_LOCKED"`, название прежнее; с прежним названием → 200;
    снимок: `titleLocked == true`.
  - `unlockedRoomRenamesAsBefore`: `host()` — переименование 200, в снимке нет `titleLocked`; после
    `flags(id, true, true)` — 409 и `titleLocked`; после `flags(id, false, false)` — снова 200.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; `python3 scripts/errors_registry.py`;
  `backlog/bin/gen-contracts.sh` (в `generated.ts`: `Participant.via`, `Snapshot.titleLocked`, `IdentityEnter.avatar`,
  `RoomTitle`). **Step 4:** PASS `-Dtest='TelegramRooms*Test,RoomServiceTest,ServerAccessTest'`; `python3
  scripts/errors_registry.py --check`; затем в фоне полный `mvn -B -pl server fmt:check verify` — 0 падений, итог в
  журнал исполнения.
- [ ] **Step 5: Commit** — «Ядро: встречу беседы переименовывает только служба»; «Контракты: пометка участника,
  название по беседе».

### Task 3: Служба — хранилище картинок и их отдача со своего домена

**Files:**
- Create: `services/telegram/internal/store/migrations/0008_media.sql`, `internal/store/media.go`,
  `internal/store/media_test.go`, `internal/api/media.go`, `internal/api/media_test.go`
- Modify: `internal/botapi/client.go` (+ `Download`), `internal/botapi/client_test.go`, `internal/api/api.go`
  (маршрут :151-154), `infra/caddy-node-test.sh` (случай картинки)

**Interfaces:**
- `0008`:
  ```sql
  CREATE TABLE media (
      key          text        PRIMARY KEY CHECK (key ~ '^[A-Za-z0-9_-]{22}$'),
      kind         text        NOT NULL CHECK (kind IN ('person', 'chat', 'emoji')),
      ref          text        NOT NULL CHECK (ref <> ''),
      stamp        text        NOT NULL CHECK (stamp <> ''),
      content_type text        NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
      bytes        bytea       NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 524288),
      created_at   timestamptz NOT NULL DEFAULT now(),
      replaced_at  timestamptz
  );
  ALTER TABLE media ALTER COLUMN bytes SET STORAGE EXTERNAL;
  CREATE UNIQUE INDEX media_current ON media (kind, ref) WHERE replaced_at IS NULL;
  CREATE INDEX media_replaced ON media (replaced_at) WHERE replaced_at IS NOT NULL;
  ALTER TABLE people ADD COLUMN photo_checked_at timestamptz;
  ```
  `key` — 16 случайных байт в base64url; `ref` — чья картинка: номер человека, номер беседы, `custom_emoji_id`
  (текстом); `stamp` — `file_unique_id` источника; `replaced_at` — картинку сменила новая или её сняли.
- `store.Media{Key, Kind, Ref, Stamp, ContentType string; Bytes []byte}`; `store.MediaPerson = "person"`,
  `MediaChat = "chat"`, `MediaEmoji = "emoji"`; `store.MediaKeep = 7 * 24 * time.Hour`.
- `PutMedia(ctx, m Media) (key string, err error)` — действующая с тем же `stamp` — её ключ без записи; иначе в
  одной транзакции прежняя действующая получает `replaced_at = now()`, новая вставляется с новым ключом; столкновение
  на `media_current` (второй процесс службы) — ключ победившей, без ошибки.
- `DropMedia(ctx, kind, ref) error` — действующей больше нет (`replaced_at = now()`); `EraseMedia(ctx, kind, ref)
  error` — все строки стёрты сразу (шаг 5, «Удалить мои данные»); `PruneMedia(ctx, before time.Time) (int64, error)`
  — удалить заменённые раньше `before`.
- `MediaByKey(ctx, key) (contentType string, bytes []byte, found bool, err error)` — и заменённую, пока не вычищена.
- `CurrentMedia(ctx, kind string, refs []string) (map[string]store.MediaMark, error)`, `MediaMark{Key, Stamp}` —
  пачкой, для списков хаба.
- `PersonPicture(ctx, userID int64) (mark MediaMark, checkedAt time.Time, known bool, err error)` — одним запросом
  (`people LEFT JOIN media`); `PhotoChecked(ctx, userID int64, at time.Time) error` — нулевое `at` пишет `NULL`
  («не проверялся»).
- `botapi.(*Client).Download(ctx, filePath string, max int64) ([]byte, error)` — `GET <base>/file/bot<токен>/<путь>`;
  путь — только `^[A-Za-z0-9_./-]{1,256}$`, без сегмента `..` и без `/` в начале (иначе ошибка без запроса); ответ
  не 200 — `*Error{Method: "file", Code}`; длиннее `max` — ошибка; текст ошибок — без адреса и токена (`failure`).
- `GET /api/v1/telegram/media/{key}` (без опознания; `HEAD` — тем же маршрутом): найдена — `200`, `Content-Type` из
  строки, `Content-Length`, `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`; ключ не по
  образцу или не найден — `404` без тела с `Cache-Control: no-store`, в счёт предела неопознанных (`strangers`: 31-й
  промах с адреса за 10 минут — `429 TG_RATE_LIMIT`); готовность — по `Backend` (нет базы или токена — его нет):
  `503 TG_OFF`. Удачная отдача в журнал не пишется.
- `api.MediaPath(key string) string` — `"/api/v1/telegram/media/" + key`; пустой ключ — пустая строка.

**Решение (где лежат байты):** в Postgres (`bytea`), а не «кэш на диске службы» (§8 проекта): контейнер службы
`read_only`, без томов; два процесса при выкатке видят одно и то же; резервная копия базы уносит и картинки;
«Удалить мои данные» — одна строка SQL. Картинка — десятки КиБ, клиент берёт её один раз (`immutable`) — цена
ошибки: база растёт на ~20 КиБ с человека; пул службы в 4 соединения делят API и картинки — при тысячах людей
картинки уезжают на диск или в кэш шлюза отдельным шагом.

**Решение (адрес — неугадываемый и вечный):** ключ случайный и новый у каждой новой картинки, поэтому ответ можно
кэшировать навсегда; заменённая живёт ещё 7 суток — идущая встреча держит прежний адрес в снимке до следующего входа
человека — цена ошибки: знающий адрес видит фото, пока его не вычистят (адрес выдаётся только в снимке встречи и
ответах Mini App).

- [ ] **Step 1: Тесты**: база — `TestPutMediaReplacesCurrent` (второй `stamp` — новый ключ, первый отдаётся по
  `MediaByKey` и несёт `replaced_at`), `TestPutMediaSameStampKeepsKey`, `TestPutMediaRace` (две горутины — одна
  действующая, без ошибки), `TestDropMedia`, `TestEraseMedia`, `TestPruneMedia` (заменённая 8 суток назад ушла,
  6 суток и действующая — на месте), `TestMediaRejectsBigOrForeignType` (524 289 байт, `image/svg+xml`),
  `TestPersonPicture`, `TestTwoMigratorsAtOnce` проходит с `0008`. Bot API — `TestDownload`,
  `TestDownloadRefusesOddPath` (`../x`, `/abs`, `a b`, `x?y` — запроса нет), `TestDownloadTooBig`,
  `TestDownloadErrorHidesToken`. API — `TestMediaServesBytes` (байты и шесть заголовков точно; `HEAD` — 200 без
  тела), `TestMediaUnknownKey` (404 и `no-store`: неизвестный, 21 знак, `..`; 31-й промах — 429),
  `TestMediaReplacedStillServed` (Review Focus 2), `TestMediaBeforeBackend` (503), `TestNoSecretsInLog` — дополнить:
  отдача картинки ничего не пишет. Шлюз — «telegram: картинка — к службе, тип и кэш как у службы, без
  `Content-Encoding`».
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (команда службы); `bash infra/caddy-node-test.sh`.
- [ ] **Step 5: Commit** — «Telegram: хранилище картинок и их отдача со своего домена».

### Task 4: Служба — аватарки людей из Telegram

**Files:**
- Create: `services/telegram/internal/pictures/pictures.go`, `person.go`, `sniff.go`, `pictures_test.go`
- Modify: `internal/api/api.go` (`Backend` :79-84), `internal/api/handlers.go` (`personAnswer` :65, `enterRequest`
  :85, `createRequest` :93, `session` :120, `reopen` :161, `enter` :236, `createMeeting` :322), `main.go` (`poll`
  :147), `internal/api/handlers_test.go`, `main_test.go`

**Interfaces:**
- Consumes (задача 3): `PutMedia`, `DropMedia`, `PersonPicture`, `PhotoChecked`, `PruneMedia`, `Download`,
  `api.MediaPath`. Ядро (задача 1): поле `avatar` дверей личности.
- `pictures.Telegram` — `Call(ctx, method string, params, out any) error` и `Download(ctx, path string, max int64)
  ([]byte, error)` (ему отвечает `*botapi.Client`). `pictures.New(tg Telegram, st *store.Store, now func() time.Time,
  log *slog.Logger) *Service`; `(*Service).Run(ctx)` — раз в час `PruneMedia(now − store.MediaKeep)`.
- Значения: `PersonFresh = 24 * time.Hour`; `FirstWait = 2500 * time.Millisecond`; `FetchWait = 8 * time.Second`
  (одна добыча целиком); `MaxPicture = 512 << 10`; разом — не больше 4 добыч; пауза предмета после неудачи — 10
  минут, после `retry_after` — пауза всех добыч до него, не дольше 5 минут; пауз в памяти — не больше 4096.
- `(*Service).Person(ctx, userID int64) string` — ключ действующей картинки человека или пусто; ошибок не
  возвращает (в журнал). Человека нет в `people` — пусто. Проверен меньше `PersonFresh` назад — ключ из учёта, без
  Telegram. Проверен давно — ключ из учёта сразу, добыча в фоне. Не проверялся никогда — ждёт добычу не дольше
  `FirstWait` (и не дольше `ctx`), добыча доводится в фоне. Одновременные спросы одного человека ждут одну добычу.
  Действующий `stamp` начинается с `own:` (своя картинка, шаг 5) — Telegram не спрашивается вовсе.
- Добыча человека: `getUserProfilePhotos {user_id, limit: 1}` → фото нет — `DropMedia`, `PhotoChecked`; размер —
  `pickSize(sizes, 320)`: наименьший с короткой стороной ≥ 320, иначе самый большой; его `file_unique_id` равен
  действующему `stamp` — только `PhotoChecked`; иначе `getFile {file_id}` (`file_size` > `MaxPicture` — неудача) →
  `Download(file_path, MaxPicture)` → `Sniff` — только `image/jpeg` → `PutMedia` → `PhotoChecked`.
- `pictures.Sniff(data []byte) (contentType string, ok bool)` — JPEG (`FF D8 FF`) и PNG (подпись 8 байт) — ещё и
  `image.DecodeConfig`: стороны от 1 до 2048; WebP — `RIFF….WEBP` (декодера в стандартной библиотеке нет — только
  заголовок); прочее — `false`.
- `api.Pictures` — `Person(ctx, userID int64) string`, а с задачи 5 — `Chat`, `Emoji`; `Backend.Pictures` (nil —
  картинок нет, поля ответов пустые). `main.go`: `pictures.New(api, s, time.Now, slog.Default())` рядом с
  `members`, `Run` — в `background`.
- Ответ `app/session` и `app/place`: `user: {name, language, avatar}` — `avatar` — путь (`api.MediaPath`) или
  `null`. Сессия без места — `avatar: null` (человек в учёт не пишется; хаб шага 5 это меняет).
- `enterRequest.Avatar`, `createRequest.Avatar` (`json:"avatar,omitempty"`) — путь; спрашивается `Person` после
  `Identity`, до `toCore`; повтор с запасным именем несёт ту же аватарку. В `session` `Person` зовётся после
  `EnsureIdentity`, в `reopen` — после `Identity`.

**Решение (источник фото):** только Bot API (`getUserProfilePhotos` → `getFile`), `photo_url` из `initData` не
читается: один доверенный узел, который служба уже зовёт, и `file_unique_id` показывает смену фото без скачивания;
`photo_url` — второй узел (`t.me`) с неизвестным поведением для адресов дата-центра и ещё один путь, который без
Telegram не проверить — цена ошибки: если у кого-то `photo_url` есть, а боту Telegram фото не отдаёт, человек
останется с инициалами; проверяется живьём в задаче 9, запасной путь тогда — отдельная малая правка.

**Решение (байты как есть):** картинка проверяется (вид по подписи, размеры, предел) и отдаётся без перекодирования
с `nosniff` и своим типом — без потери качества и без ресайза в контейнере на 128 МБ; исполняемой её не сделать —
цена ошибки: метаданные файла Telegram уходят как есть (фото профиля Telegram пережимает сам).

**Решение (сроки):** раз в сутки на человека, первый раз — с ожиданием до 2,5 с, дальше — в фоне; новая аватарка
попадает во встречу со следующим входом — цена ошибки: сменивший фото видит старое до суток; первый вход человека,
у которого Telegram ответил медленнее 2,5 с, — с инициалами.

- [ ] **Step 1: Тесты** (`pictures`, подменный Bot API на `httptest`): `TestPersonFirstFetch` (вызовы ровно
  `getUserProfilePhotos`, `getFile` размера 320, файл; строка `person`, `stamp` — его `file_unique_id`,
  `image/jpeg`; `photo_checked_at` стоит); `TestPersonFreshSkipsTelegram`; `TestPersonStaleRefreshesInBackground`
  (+25 ч: тот же `stamp` — один `getUserProfilePhotos`, ключ прежний; новый `stamp` — сразу прежний ключ, затем
  новый, прежний ещё отдаётся); `TestPersonWithoutPhoto` (Review Focus 1: `total_count: 0` — пусто, прежняя
  снята); `TestPersonSlowTelegramDoesNotHoldSession` (Review Focus 1: Telegram отвечает через 5 с — пусто не
  позже `FirstWait`, позже картинка появляется сама); `TestPersonConcurrentAsksFetchOnce` (10 спросов — один
  `getUserProfilePhotos`); `TestPersonNotJpeg` (SVG, PNG, GIF, HTML — картинки нет, 10 минут без вызовов);
  `TestPersonTooBig` (`file_size` 600 КиБ — без скачивания; файл длиннее заявленного — отвергнут);
  `TestPersonRetryAfter` (429 с `retry_after: 30` — 30 с без вызовов); `TestPersonOwnPictureIsNotReplaced` (`stamp`
  `own:1` — вызовов нет); `TestPersonUnknown` (нет в `people` — пусто без вызовов); `TestPickSize` ([160, 320, 640]
  → 320; [160] → 160; [640, 1280] → 640); `TestSniff`; `TestFetchLogsNoPeople` (в журнале нет номера человека,
  `file_id`, пути, ключа, токена). API: `TestSessionCarriesAvatar` (`user.avatar` — путь; без фото — `null`; из
  лички — `null`), `TestEnterSendsAvatarToCore`, `TestCreateSendsAvatarToCore`, `TestSpareNameKeepsAvatar`,
  `TestEnterWithoutPictures` (`Backend.Pictures == nil` — поля `avatar` в теле ядру нет).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (имена полей Bot API — сверить по документации). **Step 4:** PASS;
  `docker build -f services/telegram/Dockerfile .`.
- [ ] **Step 5: Commit** — «Telegram: аватарки людей — копия из Telegram, во встречу и в ответ сессии».

### Task 5: Служба — картинки бесед и эмодзи тем

**Files:**
- Create: `services/telegram/internal/pictures/chat.go`, `emoji.go`
- Modify: `internal/pictures/pictures_test.go`, `internal/places/places.go` (`Service`), `internal/places/chats.go`
  (`save` :303), `internal/places/topics.go` (`topic`, `edit`, `learn`), `internal/api/handlers.go` (`placeAnswer`
  :72, `answerAt` :198, `topicName` :529), `main.go`, тесты `chats_test.go`, `topics_test.go`, `handlers_test.go`

**Interfaces:**
- `(*Service).Chat(ctx, chat store.Chat) string` — не ждёт никогда. `chat.PhotoFileUniqueID` пуст — действующая
  снимается, ответ пуст, Telegram не зовётся; равен действующему `stamp` — её ключ; иначе — прежний ключ (или
  пусто) сразу и добыча в фоне: `getChat {chat_id}` → `photo.small_file_id` (фото нет — `DropMedia`) → `getFile` →
  `Download` → `Sniff` — только `image/jpeg` → `PutMedia` со `stamp` = `chat.PhotoFileUniqueID` и `ref` = номер
  беседы. Неудача — пауза предмета на час.
- `(*Service).Emoji(ctx, customEmojiID string) string` — не ждёт. Пустой номер — пусто; картинка есть — ключ (не
  обновляется никогда); иначе пусто и добыча в фоне: `getCustomEmojiStickers {custom_emoji_ids: [id]}` → первый
  стикер; файл — `thumbnail.file_id`, если `is_animated` или `is_video` (миниатюры нет — неудача), иначе `file_id`;
  `getFile` (`file_size` > 256 КиБ — неудача) → `Download` → `Sniff` — `image/webp`, `image/png` или `image/jpeg` →
  `PutMedia` (`ref` — номер эмодзи, `stamp` — `file_unique_id`). Неудача — пауза на сутки.
- `places.Pictures` — `Chat(ctx, store.Chat) string`, `Emoji(ctx, string) string`; `(*places.Service).Show(p
  Pictures)` (nil — не зовётся). `save` зовёт `Chat`, когда беседа новая или сменился `PhotoFileUniqueID`;
  `topic`/`edit`/`learn` зовут `Emoji` после `UpsertTopic` с непустым номером эмодзи.
- `placeAnswer`: `picture` — путь картинки беседы или `null`; `emoji` — путь эмодзи темы или `null`. `answerAt`
  читает тему целиком (`topicName` → `topicOf(ctx, b, place) (store.Topic, error)`) и зовёт `Pictures.Chat` и
  `Pictures.Emoji` — так картинку получают и беседы, что были в учёте до шага 4а.

**Решение (беседы и эмодзи тем — в этом шаге):** да: «Главная» хаба строится из карточек «эмодзи темы поверх
аватарки беседы» (§7.8), и без картинок это экран из кружков с буквами; добыча — та же цепочка, что у людей, плюс
по одному вызову; а потребитель есть уже здесь — кружок места в Mini App (задача 8) — цена ошибки: если миниатюры
эмодзи окажутся непригодными (проверка — задача 9), хаб рисует цветной кружок темы с буквой, как и задумано проектом.

**Решение (размер фото беседы):** малый (`small_file_id`, 160 px), а не 640 px: в списках хаба и на экране места
это кружок до 56 px, десять бесед — 80 КиБ, а не 600 — цена ошибки: крупно (шапка беседы) фото будет мягким;
понадобится — меняется одной строкой и перекачивается по смене `stamp`.

- [ ] **Step 1: Тесты**: `TestChatPictureFetch` (`getChat` → `getFile` по `small_file_id` → строка `chat`, `stamp` =
  `PhotoFileUniqueID`), `TestChatPictureUnchangedNoCalls`, `TestChatPhotoDeleted`, `TestChatPhotoChangedKeepsOld`
  (сразу прежний ключ, после добычи — новый), `TestChatFetchFailurePauses` (`getChat` 403 — час без вызовов, в
  журнале только вид беседы и код); `TestEmojiStatic` (WebP), `TestEmojiAnimatedUsesThumbnail`,
  `TestEmojiVideoWithoutThumbnail` (картинки нет, сутки без вызовов), `TestEmojiSharedAcrossTopics` (одна добыча,
  одна строка), `TestEmojiOddBytes` (байты `.tgs` — отвергнуты). Места — `TestNewChatPhotoAsksPicture` (сообщение с
  `new_chat_photo` — один `Chat`; обычное сообщение — ни одного), `TestTopicEmojiAsksPicture` (создание темы с
  эмодзи, правка эмодзи — `Emoji`; эмодзи сняли — нет). API — `TestSessionCarriesPlacePictures` (`place.picture` и
  `place.emoji` — пути; беседа без фото и тема без эмодзи — `null`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS.
- [ ] **Step 5: Commit** — «Telegram: картинки бесед и эмодзи тем — копия со своего домена».

### Task 6: Служба — встреча называется как беседа или тема

**Files:**
- Create: `services/telegram/internal/places/title.go`, `title_test.go`
- Modify: `internal/core/core.go` (+ `Rename`, `ErrRoomGone`), `internal/places/places.go`, `internal/places/chats.go`
  (`Observe` :128), `internal/places/topics.go`, `internal/places/doors.go` (`DoorText` :66), `internal/store/places.go`
  (+ `BoundPlaces`, `PlaceOf`), `internal/api/api.go` (`Doors` :87), `internal/api/handlers.go` (`createMeeting`,
  `enter`, `answerAt`; `retitle` :639 и `meetingTitle` :748 — удалить), `main.go`, тесты рядом

**Interfaces:**
- Consumes (задача 2): `PUT /internal/telegram/rooms/{id}/title {"title": …}` → 204; `404 ROOM_NOT_FOUND`.
- `places.Title(topicName, chatTitle string) string` — название встречи места: первое непустое из имени темы и
  названия беседы после чистки, иначе `"Cord"`. Чистка — как `Names.clean` ядра без нормализации: убрать
  управляющие, U+00AD, U+200B–U+200F, U+202A–U+202E, U+2060–U+2069, U+FEFF; пробельные — по одному, края обрезать;
  не длиннее 80 знаков UTF-16, обрезка по целым знакам Юникода без пробела на конце (`clip` переезжает сюда
  экспортом `places.Clip`, `api` берёт его отсюда).
- `core.ErrRoomGone`; `(*core.Client).Rename(ctx, roomID, title string) error` — `ErrRoomGone` только на `404` с
  кодом `ROOM_NOT_FOUND` (404 без кода — прежнее ядро: обычная ошибка).
- `places.Rooms` — `Rename(ctx, roomID, title string) error`; `(*places.Service).Rooms(r Rooms)`.
- `(*places.Service).Retitle(ctx, placeID string) error` — под своим замком места (`titling`, не `posting`: его
  берёт сам `Refresh` у темы без двери): место, беседа, тема и привязка перечитываются; привязки нет или место ушло
  — ничего; `want := Title(…)`; `want` равно названию привязки — только `Refresh`; иначе `Rooms.Rename` (срок
  вызова — 3 с) → `RetitleBinding(place, room, want)` → `Refresh`. `ErrRoomGone` — привязка снята (`room_gone`),
  `Refresh`. Прочая ошибка — возвращается, привязка прежняя.
- `Store.BoundPlaces(ctx, chatID int64) ([]Place, error)` — живые места беседы с действующей привязкой;
  `Store.PlaceOf(ctx, chatID, threadID int64) (Place, bool, error)` — без заведения.
- `Observe`: название беседы сменилось против учёта — `Retitle` каждому из `BoundPlaces`; правка темы с именем или
  `learn`, узнавший имя, — `Retitle` месту темы. Ошибки — в ответ обработчика (журнал опроса), учёт уже записан.
- `api.Doors` — добавляется `Retitle(ctx, placeID string) error`.
- `createMeeting`: тело — `{leave?}`, поле `title` не читается; название — `places.Title(topic.Name, chat.Title)`;
  в привязку пишется оно же, а не название из ответа ядра.
- `enter`: привязка названа не так, как `places.Title(…)`, — `Doors.Retitle` до входа в ядро (сбой — в журнал, вход
  идёт); `retitle` после входа удаляется: название из ядра службе больше не указ.
- `answerAt`: `meeting.title` — всегда `places.Title(…)`; расходится с привязкой — `Doors.Retitle` тут же (сбой — в
  журнал).
- `DoorText`: имя темы — через `doorTitle` (SEC-010; ответ `/cord` идёт тем же `door`).

**Решение (кто источник названия):** Telegram; `bindings.title` — название, которое служба последним донесла до
ядра, в записи службы (`places.Title`), а не в записи ядра: равенство с желаемым проверяется строкой, без спроса
ядра; дверь пишет его же — цена ошибки: название в двери и во встрече может отличаться нормализацией Юникода
(глазом не видно).

**Решение (когда догонять):** на событии переименования и при каждом открытии Cord в месте (сессия, обновление,
вход) — без обхода всех привязок по расписанию — цена ошибки: переименование, пришедшее, пока ядро не отвечало,
видно в двери и во встрече только после первого открытия Cord в этом месте (Review Focus 3).

**Решение (встречи со своим названием):** встречи бесед, созданные на шагах 3–3.1 с названием из поля, при первом
открытии переименуются по беседе или теме — так сказал владелец; прежние названия не сохраняются — цена ошибки:
тестовые встречи проверяющих потеряют свои названия (их единицы).

- [ ] **Step 1: Тесты**: `TestTitle` (Review Focus 5: («ДОТА», «Игры») → «ДОТА»; («», «Игры») → «Игры»;
  (`"​‍"`, «Игры») → «Игры»; («», «») → «Cord»; 100 букв → 80; 79 букв и эмодзи → 79 букв; `"  a \n b "`
  → `"a b"`; `"A‮b"` → `"Ab"`); `TestCreateIgnoresAskedTitle` (тело `{"title":"Моя"}` — ядру ушло имя темы,
  привязка — оно же); `TestCreateTitleDefaults` — поправить (тема → беседа → «Cord»); `TestCreateKeepsCoreTitle` →
  `TestCreateBindsOwnTitle`; `TestChatRenamedRenamesMeeting` (`new_chat_title` → `PUT …/title` ключом службы,
  привязка, `editMessageText` «Встреча «Игры 2». …»); `TestTopicRenamedRenamesMeeting` (правка имени — переименование
  и дверь темы; правка только эмодзи — без вызова ядра); `TestTopicNameLearnedRenamesMeeting`;
  `TestRenameWhenCoreDown` (Review Focus 3: ядро 503 — привязка прежняя, `Observe` вернул ошибку; затем `app/enter` —
  переименование до входа, вход 200; ядро снова 503 на переименование — вход всё равно 200); `TestRenameRoomGone`
  (привязка снята `room_gone`, дверь без встречи); `TestRenameOldCoreKeepsBinding` (404 без кода — привязка на
  месте); `TestRetitleOnce` (два разом — один `PUT`); `TestSessionShowsChatTitle`;
  `TestCustomTitleFromStep3IsReplaced` (Review Focus 4: привязка «Вечер с друзьями», беседа «Игры» → после
  `app/session` ядру ушло «Игры», дверь — «Встреча «Игры». …»); `TestEnterRenamesDoor` — удалить;
  `TestDoorTextNeutralizesTopicName` (Review Focus 5: тема `t.me/x` — в тексте двери без встречи и в ответе `/cord`
  `t.​me/​x`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (с `-race`).
- [ ] **Step 5: Commit** — «Telegram: встреча беседы называется как беседа или тема и переименовывается за ними».

### Task 7: Веб — аватарка по адресу службы и пометка «Telegram»

**Files:**
- Create: `web/src/ui/person-via.tsx`, `web/src/ui/person-via.css`, `web/src/ui/person-via.test.tsx`
- Modify: `web/src/core/avatar.ts`, `web/src/core/avatar.test.ts`, `web/src/ui/primitives.tsx` (`Avatar` :124-148),
  `web/src/ui/Sidebar.tsx` (`VoiceAvatar` :635), `web/src/ui/Stage.tsx` (подпись плитки :432-444), 8 каталогов
  `web/src/i18n/locales/*.json`

**Interfaces:**
- Consumes: `Participant.via?: string` и `Participant.avatar` (задачи 1–2, `generated.ts`).
- `avatarSource(src: string | null | undefined): string | null` (`core/avatar.ts`) — `data:image/…` как есть; путь
  по образцу `^/api/v1/telegram/media/[A-Za-z0-9_-]{22}$` как есть; прочее — `null`.
- `Avatar` берёт картинку через `avatarSource`; `<img>` не загрузился (`error`) — буква, как без картинки; новый
  `src` — новая попытка. Прочие места (`useDesktopOverlay`, `preferences`) не меняются.
- `PersonVia({ via, at }: { via?: string; at: 'face' | 'caption' })` — рисует только `via === 'telegram'`;
  `'guest'` и неизвестное — ничего (шаг 4б). Доступное имя — `meeting.via.telegram` («Из Telegram»), `role="img"`,
  `title` с тем же текстом.

**Облик (скилл `frontend-design`, от текущего):** пометка — о происхождении человека, а не о его состоянии, и во
встрече беседы она есть почти у каждого. Привычный ход — плашка «Telegram» рядом с именем — отвергнут: отнимает
ширину у имени и превращает список в столбец одинаковых ярлыков. Вместо него — язык самих мессенджеров: значок
источника на лице.

```
список участников                         плитка
┌───────────────────────────────┐         ┌────────────────────────┐
│ (лицо)  Иван Петров      🎧 … │         │         видео          │
│     ●   Участник              │         │ ┌───────────────┐      │
└───────────────────────────────┘         │ │ 🔇 Иван  ➤   │      │
  ● — кружок на «4 часа» лица             └─┴───────────────┴──────┘
```

- **Лицо в списке (`at="face"`):** кружок 16 px в правом нижнем углу `.voice-avatar` (соседом `.avatar`, не внутри:
  у того `overflow: hidden`), сдвиг −2 px наружу; заливка `var(--brand-telegram)`, знак — `Send` из `lucide-react`
  10 px, `stroke-width: 2.5`, цвет `var(--brand-telegram-ink)` (тот же знак, которым Cord уже называет Telegram на
  витрине и в «Аккаунтах»); вырез — кольцо 2 px `var(--surface-1)`. Кольцо говорящего проходит под значком.
- **Подпись плитки (`at="caption"`):** тот же знак 13 px после имени, цветом подписи (`currentColor`) с
  `opacity: .72` — на видео цвет бренда спорил бы с красным «микрофон выключен». В обёртке `.person-via`
  (`flex: none`), чтобы не попасть под `.person-caption > svg` (красный) и под обрезку `span`.
- Одно смелое место — значок на лице; на крупной аватарке плитки, за столами игр и в чате пометки нет. Движения
  нет. Слов нет: шаг 4б добавит гостю слова во вторую строку («гость · пригласил Иван» — формула проекта §4) и
  нейтральный кружок с билетом тем же компонентом.
- Тексты (ru; остальные 7 — в том же изменении): `meeting.via.telegram` — «Из Telegram».

- [ ] **Step 1: Тесты**: `avatar.test.ts` — `avatarSource`: data URI и путь службы проходят; `https://…`, `//evil`,
  `/api/v1/rooms/x`, путь с `?`, с `/../`, ключ в 21 и 23 знака, `javascript:` — `null`. `person-via.test.tsx` —
  «`telegram` на лице — кружок с именем „Из Telegram“»; «в подписи — знак в `.person-via`»; «`guest`, пусто —
  ничего»; «адрес службы — `<img>` с этим адресом»; «адрес службы не загрузился — буква» (Review Focus 2); «новый
  адрес после ошибки — снова `<img>`». Список — «участник из Telegram: значок внутри `.voice-avatar`; обычный — без
  него»; плитка — «текст подписи по-прежнему начинается с имени» (`stage-pin.test.tsx` остаётся зелёным).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS из `web/`: vitest тронутого, `npx tsc -b`, `npx
  prettier --check`, `node scripts/i18n/check.mjs`, `node scripts/i18n/coverage.mjs`, `node
  scripts/check-contrast.mjs`, `node ../scripts/product-voice.mjs`, `npx vite build`; кадры списка и плитки (ночь и
  день, 390 и 1440) — в `backlog/screens/telegram-4a/`.
- [ ] **Step 5: Commit** — «Веб: аватарка человека Telegram по адресу службы, значок Telegram на лице».

### Task 8: Веб (Mini App) — встреча одной кнопкой, название без правки, место с картинкой

**Files:**
- Modify: `web/src/telegram/Place.tsx` (`PlaceMark` :31, `CreateMeeting` :56-115), `telegram/TelegramApp.tsx`
  (`Draft` :44, `Step` :50, `correctable` :64, `admit` :122, шаг `create` :238), `telegram/api.ts`
  (`TelegramPlace`, `TelegramWelcome`, `createMeeting`), `telegram/telegram.css`, `web/src/ui/MeetingSettings.tsx`,
  `web/src/ui/meeting-settings.css`, `web/src/ui/settings/sections.ts` (`ROWS` :189),
  `ui/settings/SettingsWindow.tsx` (:352-368), 8 каталогов
- Test: `telegram/TelegramApp.test.tsx`, `telegram/api.test.ts`, `ui/meeting-settings.test.tsx`,
  `ui/settings/sections.test.ts`

**Interfaces:**
- Consumes: `Snapshot.titleLocked` (задача 2); `user.avatar`, `place.picture`, `place.emoji` (задачи 4–5);
  `avatarSource` (задача 7); служба не читает `title` при создании (задача 6).
- `TelegramApi.createMeeting(leave?: string)` — тело `{leave}`. `TelegramPlace.picture?: string | null`,
  `emoji?: string | null`; `TelegramWelcome.user.avatar?: string | null`.
- `CreateMeeting({ place, onCreate }: { place: TelegramPlace; onCreate: () => Promise<void> })` — заголовок прежний
  (`createTitle`), текст и одна кнопка «Создать встречу»; поля, `TITLE_MAX`, `title`, `error` нет. Шаг `create` —
  `{ kind: 'create', place }`; `Draft` и `correctable` удаляются: любой отказ создания — экран отказа с «Повторить».
- `PlaceMark`: `place.picture` (через `avatarSource`) — картинкой в кружке, не загрузилась — буква; `place.emoji` —
  значком 22 px в правом нижнем углу кружка (тот же приём, что значок на лице в задаче 7), нет — без значка.
- `MeetingSettings`: `const fixed = snapshot.titleLocked === true || meeting.telegram`. При `fixed` вместо поля —
  название текстом и строка `meeting.settings.chatTitle`; сохранение шлёт `title: snapshot.title`; «Сохранить»
  считает изменением только вход и интеграции.
- `ROWS['profile-name'].not = 'telegram'` — раздел «Профиль» в Mini App пуст и не показывается; кнопка профиля в
  шапке списка настроек (`.settings-profile`) в `'telegram'` не рисуется.
- Тексты (ru; остальные 7 — в том же изменении): `telegram.create.bodyChat` — «Встреча называется как беседа.
  Участники входят в неё той же кнопкой, что и вы.»; `telegram.create.bodyTopic` — «Встреча называется как тема.
  Участники беседы входят в неё той же кнопкой, что и вы.»; `meeting.settings.chatTitle` — «Название — из Telegram.
  Переименуйте беседу или тему, и встреча переименуется сама.»; `errors.TITLE_LOCKED` — `sync-errors.mjs` и семь
  переводов. Удаляются `telegram.create.body` и `telegram.create.field`.

**Решение («Имя» в настройках Mini App):** раздел «Профиль» и его шапка уходят из настроек встречи беседы целиком:
имя и фото там — из Telegram, а свой профиль — вкладка хаба шага 5 — цена ошибки: до шага 5 сменить имя во встрече
беседы можно только в Telegram (подхватывается со следующим открытием двери).

- [ ] **Step 1: Тесты**: `TelegramApp.test.tsx` — «админ без встречи: одна кнопка „Создать встречу“, поля ввода
  нет; запрос создания — без `title`»; «тема — „Встреча называется как тема…“»; «отказ ядра при создании (400) —
  экран отказа с „Повторить“» (вместо теста L8); «место с картинкой — `<img>` в кружке, с эмодзи — значок; без них
  — буква». `meeting-settings.test.tsx` — «встреча беседы: поля названия нет, название текстом, сохранение
  интеграций шлёт прежнее название» (Review Focus 4); «`titleLocked` в снимке вне Mini App — так же»; «обычная
  встреча — поле на месте». `sections.test.ts` — в `'telegram'` нет раздела `profile`; настройки в `'telegram'` —
  без кнопки профиля.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS — как в задаче 7 и `node
  scripts/i18n/sync-errors.mjs --check`; полный `npx vitest run`; кадры экрана создания, настроек встречи и настроек
  Mini App.
- [ ] **Step 5: Commit** — «Mini App: встреча создаётся одной кнопкой и называется как беседа».

### Task 9: Документы, выкатка и живая проверка (контроллер)

**Files:**
- Create: `backlog/journal/<дата выкатки>-telegram-step4a.md`
- Modify: `contracts/telegram.md`, `services/telegram/README.md`, `docs/screens.md` (генератором, если изменился
  каталог экранов)

- [ ] **Документы.** `contracts/telegram.md`: ручка картинок (§3), поля `user.avatar`, `place.picture`,
  `place.emoji`, тело создания без `title`, что служба шлёт ядру (`avatar`, дверь `…/title`), раздел «Для шага 5»
  этого плана — как раздел контракта. README: «Картинки» (источники, сроки, пределы, паузы, что в журнале), `0008`,
  «Название встречи», имя темы в двери, откат 4а. Журнал — отступления от проекта: картинки в базе, а не на диске;
  `photo_url` не читается; без SHA и номеров людей. Коммит — «Документы: контракт и README шага 4а».
- [ ] **Перед слиянием.** Ревью всей ветки; полные прогоны: ядро `fmt:check verify`, служба с `-race`, веб, шлюз.
  Слияние в локальный `main` из `/opt/ModernStreamingSystem`.
- [ ] **Выкатка** — раздел ниже.

## Для шага 5

То, на что опирается хаб. Меняется только с правкой этого раздела.

- **Адрес картинки:** `GET /api/v1/telegram/media/<ключ>` — ключ 22 знака `[A-Za-z0-9_-]`; без опознания; `image/jpeg`
  (фото Telegram людей и бесед), `image/webp` | `image/png` | `image/jpeg` (эмодзи тем и своя аватарка человека —
  шаг 5, `stamp` `own:`: отдача и проверка вида в задаче 3 не должны быть заперты на JPEG у `kind = person`); кэшируется навсегда (`immutable`) — у новой
  картинки новый ключ. Путь собирает `api.MediaPath(key)`; в ответах службы картинка — путь или `null`.
- **Хранение:** таблица `telegram.media (key, kind, ref, stamp, content_type, bytes, created_at, replaced_at)`;
  `kind` — `person` (`ref` — номер человека), `chat` (номер беседы), `emoji` (`custom_emoji_id`); действующая —
  `replaced_at IS NULL`, одна на (`kind`, `ref`); заменённая отдаётся ещё 7 суток. `people.photo_checked_at` — когда
  человека последний раз сверяли с Telegram.
- **Чтение пачкой (списки хаба):** `Store.CurrentMedia(ctx, kind, refs) map[ref]MediaMark{Key, Stamp}` — без
  Telegram. В SQL: `LEFT JOIN media m ON m.kind = 'person' AND m.ref = p.user_id::text AND m.replaced_at IS NULL`.
- **Свежесть:** фото человека сверяется, когда он сам открывает Cord (`pictures.Person`, раз в сутки); друзей по
  списку хаб не сверяет. Фото беседы — по событию беседы и при открытии её места (`pictures.Chat(ctx, chat)`), эмодзи
  темы — `pictures.Emoji(ctx, topic.IconCustomEmojiID)`; оба не ждут: первый ответ может быть `null`, следующий —
  с картинкой.
- **Своя аватарка (профиль хаба):** `PutMedia` с `kind = person` и `stamp`, начинающимся с `own:`, — Telegram её не
  заменяет; вернуть фото Telegram — `DropMedia` и `PhotoChecked(userID, time.Time{})`.
- **«Удалить мои данные»:** `Store.EraseMedia(ctx, store.MediaPerson, <номер>)` — адреса перестают отвечать сразу;
  в идущих встречах — инициалы.
- **Поля людей:** `people (user_id, first_name, last_name, username, language_code, identity, photo_checked_at)`;
  имя во встречах — `participantName(first, last)`; в ответе сессии — `user: {name, language, avatar}`. Сессия,
  открытая не дверью, человека в учёт пока не пишет (`avatar: null`) — хабу нужно писать (`EnsureIdentity`) и там.
- **Места:** `place: {id, chatTitle, topicName, topic, picture, emoji}`; название встречи места — всегда
  `places.Title(topicName, chatTitle)`, своего названия у встречи беседы нет (строка §7.8 «своё название от
  создателя — главнее» отменена решением владельца 12.12); цвет темы — `topics.icon_color`.
- **Ядро:** `Participant.via` (`"telegram"`; `"guest"` — шаг 4б), `Participant.avatar` — тот же путь.
- **Веб:** `avatarSource` и `Avatar` (`ui/primitives`) принимают путь службы и сами падают в букву; `PersonVia`
  (`ui/person-via`); `PlaceMark` (`telegram/Place.tsx`) — кружок места с картинкой и эмодзи.

## Порядок выкатки и отката

**Выкатка** (из `/opt/ModernStreamingSystem`, только при `backlog/bin/active-meetings.sh` = 0):

1. Метки отката: `TAG=cord-rollback-$(date +%Y%m%d-%H%M%S)`; `docker tag modern-streaming-$s:latest
   $TAG-$s:latest` для `core`, `gateway`, `telegram`.
2. `backlog/bin/deploy.sh core` — миграций Flyway нет; новая дверь `…/title`, поля `avatar`, `via`, `titleLocked`.
3. `backlog/bin/deploy.sh telegram gateway` — миграция службы `0008`, веб. Новых переменных нет.
4. Без Telegram: ядро и служба здоровы, миграции службы — до 8; `PUT /internal/telegram/rooms/<uuid>/title` на ядро
   с одним `X-Internal-Secret` — 403 (секрет — в переменной оболочки, без вывода); `GET
   https://cord.online/api/v1/telegram/media/AAAAAAAAAAAAAAAAAAAAAA` — 404 с `Cache-Control: no-store`; `node
   scripts/smoke.mjs` — PASS; обычная встреча в браузере: переименование работает, пометок нет.
5. Владелец, на своих устройствах: войти во встречу беседы — на плитке и в списке фото из Telegram и значок; второй
   человек без фото — буква и значок; `SELECT kind, count(*) FROM telegram.media GROUP BY kind` — есть `person` и
   `chat` (а у темы с эмодзи — `emoji`); экран места — фото беседы в кружке, у темы — её эмодзи; переименовать
   беседу и тему в Telegram — название во встрече и текст двери меняются без действий в Cord; встреча со старым
   своим названием после открытия называется как беседа; в настройках встречи названия-поля нет; «Создать встречу» —
   одна кнопка; тема с именем `t.me/x` — в двери не ссылка; в настройках Mini App нет «Профиля». Записать в журнал:
   у кого фото не появилось и было ли оно скрыто приватностью (решение об источнике, задача 4); каким пришёл эмодзи
   темы (задача 5).
6. За сутки в журнале службы нет номеров людей, `file_id` и ключей картинок; отказы добычи — только кодами.

**Откат** (без идущих встреч; образы — `docker tag $TAG-<служба>:latest modern-streaming-<служба>:latest`, затем
`docker compose up -d --no-deps <служба>`):

- Веб (`gateway`): прежний веб рисует людей Telegram буквами (адрес службы он не принимает), на экране создания
  снова поле — введённое название служба не читает; попытка переименовать встречу беседы — отказ ядра текстом.
- Служба (`telegram`): `0008` остаётся (прежний образ таблицу не читает); люди входят без аватарки, пометку ядро
  ставит само; переименования беседы до встречи не доходят, а вход прежней службы пишет в привязку название из ядра
  — после возврата нового образа первое открытие места снова приводит название к беседе.
- Ядро (`core`): прежний образ поле `avatar` пропускает, двери `…/title` не знает — служба пишет ошибку в журнал,
  привязки не снимает (404 без кода); `via` он стирает при записи комнаты — вернётся со следующим входом человека;
  встречу беседы снова можно переименовать из настроек — после возврата нового образа служба вернёт название беседы.
- Код — `git revert` коммитов задачи в своём worktree и обычная выкатка. Данных не удалять (картинки остаются в базе).

**Шагу 4б на заметку:** привязка существующей встречи зовёт `Retitle` сразу после `Bind` (встреча получает название
беседы; прежнее название, если его возвращать при отвязке, хранить в привязке — решение 4б); гость входит своей
дверью ядра с `Look("guest", null)` и `invitedBy`; `PersonVia` получает вид `guest`; перенесённое из 3.1 остаётся
(`closedWith` при снятии флага, пересчёт флагов по всем привязкам, «Вернуть кнопку», раздел «Темы»).
