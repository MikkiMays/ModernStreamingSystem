# Telegram, шаг 4б: привязка существующих встреч, отвязка, «Это я» и гостевые пропуски — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Создатель встречи Cord превращает её во встречу беседы Telegram по коду или QR, админ беседы и создатель её
отвязывают, создатель входит организатором из Telegram («Это я»), а человек не из беседы входит во встречу беседы по
личному гостевому пропуску; заодно закрываются хвосты шагов 3.1, 4а и 5.

**Architecture:** Согласие создателя — одноразовый код привязки (длинный `k…` в QR и `startgroup`, короткий
`XXXX-XXXX` для ввода): служба хранит только HMAC кодов, право создателя проверяет ядро по пропуску комнаты (новая
дверь `…/owner`), привязка пишется в учёт службы первой, флаги ядра («закрыта местом», «закреплена») ставятся следом и
сверяются с учётом при запуске и раз в час. Все пути привязки (ввод кода, QR в Mini App, камера телефона с
`requestChat`, `startgroup`) сходятся в одну функцию `Redeem` с сессией места. Гость — отдельная личность на пропуск:
служба заводит её при заборе пропуска и держит у себя, устройству гостя отдаёт ключ; ядро сажает гостя своей дверью
(`via: "guest"`, `invitedBy`) и не открывает ему завершённую встречу. Шаг выкатывается **двумя волнами**: 4б-1
(задачи 1–8: привязка, отвязка, «Это я», хвосты) и 4б-2 (задачи 9–12: гости).

**Tech Stack:** Go 1.26.12 (служба), Java 25 / Spring (ядро), React 19 / TS, `@tma.js/sdk` 3.3.0, `qrcode` 1.5.4,
`lucide-react` 0.577.0 (веб), Postgres 18 (схема `telegram`), Bot API 10.5.

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§2 анти-цели, §4, §5, §6, §7.1 п. 4, §7.2,
§7.4–7.6, §7.10, §8, §10, §11, §13 п. 4). Бриф — `/opt/cord-ops/ledgers/2026-12-13-telegram-step4b/brief-plan.md`.
Контракт до шага — `contracts/telegram.md` (§7–9). Решения владельца: 12.12 — название встречи беседы — из беседы и
не меняется; 13.12 — бот открыт всем (`TELEGRAM_PUBLIC=true`). Строки кода в плане — по `main` 5050c708.

**Вне объёма:** вход через Telegram на сайте и полки (шаг 6); альбомная раскладка (шаг 7); факты `insight` и экран
пульта (шаг 8) — шаг в `insight` не пишет ничего; вывод из идущей встречи исключённого из беседы (§14); клиенты
Windows и Android (поля `invitedBy` и `via: "guest"` они пропускают).

## Global Constraints

- Ограничения шагов 1–5 действуют целиком (Global Constraints планов `2026-12-12-telegram-step4a-look.md` и
  `2026-12-12-telegram-step5-hub.md`): по-русски; в журнал и вывод команд не попадают секреты, `initData`, сессия,
  личность и её хэш, пропуск комнаты, **код привязки (ни длинный, ни короткий), гостевой пропуск, ключ гостя**, ключ
  картинки, номера людей и бесед; применённые миграции (Flyway `V1`–`V21`, службы `0001`–`0009`) не править.
- Автор коммитов — `Claude <noreply@anthropic.com>`, в конце сообщения — `Co-Authored-By` модели-исполнителя. GitHub
  заблокирован: worktree — от локального `main`, push нет, CI нет — полные прогоны здесь.
- Не более двух субагентов сразу. Модели: задачи 1–4, 9, 10 (ядро, доступ, пределы) — Fable; 5–7, 11 — Opus; 8 и 12 —
  контролёр. Задачи службы 3 → 4 → 5 и 10 идут по одному (общие `internal/api`, `main.go`); ядро (1, 9) и веб (6, 7,
  11) — рядом со службой.
- Ядро — по скиллу `cord-server-tests`: Maven в контейнере, `fmt:format` перед тестами, перед слиянием — полный
  `fmt:check verify` с Testcontainers (в фоне, ~35 мин). **Миграций Flyway шаг не вводит** (всё новое — в записи
  комнаты и `room_identities`); понадобится — `V22__…`, только добавляющая. Двери `/internal/telegram/*` в
  `contracts/openapi.json` не входят; новое поле снимка (`Participant.invitedBy`) — только
  `backlog/bin/gen-contracts.sh`.
  Новые коды ядра — `python3 scripts/errors_registry.py`.
- Служба — образом Go из её `Dockerfile` с одноразовой Postgres (README службы, «Проверка»): `gofmt`, `go vet`,
  `go test ./...`, `go test -race ./...`. Тесты не ходят в сеть. Новых модулей в `go.mod` нет. Миграции —
  `0010_binding.sql` (волна 1) и `0011_passes.sql` (волна 2): только добавляют, работают при двух службах разом
  (`TestTwoMigratorsAtOnce`). Число отказов `TG_*` закреплено `TestRefusalsAreTheContract` — менять вместе с реестром.
- Точные значения проекта: код живёт **10 минут, один раз**; короткий код — `XXXX-XXXX` из 30 знаков
  `23456789ABCDEFGHJKMNPQRSTVWXYZ` (без `0 O 1 I L U`), без учёта регистра; длинный — `k` + 22 знака base64url;
  неверных кодов — **5 на человека и 20 на беседу за 10 минут**; пропуск — **24 ч на первый вход**, после входа — до
  закрытия встречи; **10 пропусков на участника и 50 на встречу в сутки**; цвет кнопки «Подключить Telegram» —
  `#2AABEE → #229ED9`.
- Привязка существующей встречи **не ставит** `rooms.place_founded`; название встречи беседы задаёт только служба.
- Бот не пишет в ленту ничего, кроме двери: привязка по `startgroup`, выбор беседы (`chat_shared`), отказы — молча.
- Тексты веба — каталог i18n, 8 языков в том же изменении (скилл `cord-i18n`, `web/src/i18n/GLOSSARY.md`); экраны —
  скилл `frontend-design` от раздела «Облик экранов»; Superdesign не использовать; кадры — `web/scripts/tg-shots.mjs`
  и `meeting-shots.mjs` (ночь/день, 390 и 320 px), скилл `cord-verify-ui`. CSP не меняется.
- К продукту и Telegram исполнители задач 1–7 и 9–11 не ходят; выкатка — задачи 8 и 12, без идущих встреч
  (`CORD_INSTALL=/opt/ModernStreamingSystem backlog/bin/active-meetings.sh` — из worktree без переменной он врёт).

## Review Focus

1. **Код привязки подбирают или предъявляют дважды.** Перебор коротких кодов с многих бесед и аккаунтов упирается в
   пределы (человек, беседа, вся служба) и не мешает привязке по QR; два админа разом предъявляют один код — привязано
   одно место; истёкший, отменённый и использованный код не привязывает; встреча, уже привязанная, второго места не
   получает — задача 2 (`TestBindByCodeOnce`, `TestBindByCodeTwoPlacesAtOnce`) и задача 3
   (`TestRedeemMissLimits`, `TestRedeemShortCodesThrottledLongStillWork`, `TestRedeemExpiredCanceledUsed`).
2. **Отвязали, пока во встрече сидят люди, или пока ядро не отвечает.** Сидящие остаются; вышедший человек Telegram
   больше не читает ни идущую, ни завершённую встречу по старому списку `closedWith`; флаги ядра догоняют учёт после
   сбоя и перезапуска; повторная отвязка ничего не ломает — задача 1 (`flagsOffClearsClosedWith`,
   `flagsChangeAnnouncesToSeated`), задача 4 (`TestUnbindWhileCoreDown`, `TestSettleAllHealsFlags`).
3. **«Это я» нажали, когда привязавший уже сидит во встрече рядовым участником, а потом он удалил данные.** Он
   выходит и возвращается организатором; прежний сеанс создателя получает «сеанс заменён»; после «Удалить мои данные»
   пропуск комнаты, выданный входу из Telegram, не возвращает в организаторы — задача 1
   (`hostRelinksSeatedBinder`, `forgetRotatesCredential`).
4. **Гостевую ссылку переслали, открыли на втором устройстве, её прочитал бот предпросмотра.** Чтение страницы и
   запрос «что за пропуск» пропуск не забирают; первый нажавший «Войти гостем» — единственный, и потерянный ответ его
   не запирает; второму — «Пропуск уже
   использован» без названия встречи; отозванный гость выходит и не возвращается; встреча закрылась и открылась
   заново — пропуск погас — задача 9 (`guestDoesNotOpenClosedMeeting`, `guestPassEndsWithMeeting`) и задача 10
   (`TestPassLookDoesNotClaim`, `TestPassSecondDeviceRefused`, `TestPassRevokeKicksGuest`).
5. **Бот открыт всем: пропусками и кодами спамят.** 11-й пропуск участника и 51-й пропуск встречи за сутки — отказ и
   после перезапуска службы (счёт — в базе); перебор пропусков и кодов с адреса — в общий предел отказов без
   опознания; переключатели `TELEGRAM_BIND_OFF` и `TELEGRAM_GUESTS_OFF` гасят выдачу без отката — задача 3
   (`TestBindOffSwitch`) и задача 10 (`TestPassDayLimitsSurviveRestart`, `TestGuestsOffSwitch`).

## Решения архитектора (с ценой ошибки)

| № | Решение | Цена ошибки |
| --- | --- | --- |
| Р1 | Две волны выкатки: 4б-1 привязка, 4б-2 гости | два окна без встреч; гости позже привязки на одну выкатку |
| Р2 | **Одна встреча — одно место** (уникальный индекс действующей привязки по `room_id`): название встречи — название места, у двух мест оно прыгало бы | создатель, которому нужна одна встреча на две беседы, её не получит; путь в API (`…/places/{place}`) оставлен множественным — снять предел можно без смены контракта |
| Р3 | Код — и есть согласие, привязка в один шаг (как в проекте), без второго подтверждения у создателя | подбор короткого кода: не больше 1800 промахов в час на всю службу, при 10 живых кодах — ≈ 3·10⁻⁸ в час; последствие обратимо — создатель видит «Привязано к…» и жмёт «Отвязать» |
| Р4 | Предупреждение и кнопка «Получить код» — до кода: код появляется только после согласия | один лишний щелчок |
| Р5 | Служба хранит HMAC кодов; у встречи один живой код; после перезагрузки панели — «Обновить код» | код с экрана пропадает при перезагрузке страницы |
| Р6 | Сначала привязка в учёте, потом флаги ядра; сбой ядра — привязка снимается; сверка флагов при запуске и раз в час | миллисекунды между привязкой и флагом встреча ещё пускает по коду |
| Р7 | Прежнее название **возвращается** при отвязке (`bindings.prior_title`; только у привязанных готовых встреч) | ядро не ответило — встреча остаётся с названием беседы, создатель переименует сам |
| Р8 | Отвязывают: админ беседы (свежий `getChatMember`) и создатель встречи (пропуск комнаты, `telegram.link`). Сидящие остаются, дверь — «Встречи пока нет», пропуски гаснут, гости досиживают | гость остаётся в разговоре до своего выхода; его может вывести создатель |
| Р9 | «Сменить встречу» — отвязка с причиной `replaced` и экран места без встречи | между двумя шагами (секунды) у места нет встречи |
| Р10 | «Это я» связывает с создателем личность **привязавшего** — и только её; есть обратное действие | создатель подтвердил чужого человека — тот входит организатором, пока создатель не нажмёт «Больше не входить организатором из Telegram» |
| Р11 | Забывание личности гасит и пропуск комнаты её участника (`secretHash`) | создатель, нажавший «Это я», а потом «Удалить мои данные», возвращается организатором только из избранного |
| Р12 | Ссылка пропуска — `https://cord.online/g#<пропуск>` (фрагмент, а не путь, как в §4): пропуск не доходит до шлюза, журналов, `Referer` и ботов предпросмотра | клиент, срезающий `#…`, покажет «Ссылка неполная» — проверить на устройствах владельца |
| Р13 | Пропуск забирает первый нажавший «Войти гостем», а не первый открывший страницу | переславший ссылку двоим не знает заранее, кто из них войдёт |
| Р14 | Гость не открывает завершённую встречу и не будит её | гость, пришедший раньше хозяев, видит «Встреча сейчас не идёт» |
| Р15 | Отзыв пропуска выводит гостя; отвязка и удаление данных пригласившего — нет (гаснут только не забранные) | гость удалившего данные досиживает до конца встречи |
| Р16 | Вторая строка гостя — «гость · приглашает Иван» (настоящее время вместо «пригласил» из §4: не зависит от рода) | расхождение с буквой проекта в одном слове |
| Р17 | «Новая тема со встречей» — два запроса веба (тема, затем обычное создание), сервер без особого пути | тема создана, а встреча нет (сбой между) — в списке тем у неё «Создать встречу» |
| Р18 | Переключатели `TELEGRAM_BIND_OFF`, `TELEGRAM_GUESTS_OFF` в `.local/telegram-online.env` | две переменные в README |
| Р19 | Общую основу с `YandexDeviceLogin` не выделяем: панель Telegram пишется рядом по его образцу | ~100 строк похожей вёрстки в двух местах |

## Данные, пределы, сроки

**Привязка.** Способы (`bindings.method`): `created`, `code` (ввод), `qr` (сканер Mini App), `camera` (камера
телефона → `requestChat`), `startgroup`. Причины снятия (`revoke_reason`): `admin`, `owner`, `replaced`,
`bot_removed`, `place_gone`, `room_gone`, `core_failed`.

| Предел | Ключ | Сколько | Где |
| --- | --- | --- | --- |
| запросы с пропуском комнаты (`rooms/*`) | адрес (`/64`) | 120 за 10 мин | до ядра |
| опрос панели (`GET rooms/{id}`) | встреча | 300 за 10 мин | до ядра |
| выданные коды | встреча / адрес | 6 в час / 10 в час | тратит выданный код |
| попытки предъявить код | человек | 10 за 10 мин | до тела |
| неверные коды | человек / беседа | 5 / 20 за 10 мин | проверка до поиска, тратит промах |
| неверные **короткие** коды | вся служба | 300 за 10 мин | за пределом короткие — `429`, длинные идут |
| привязки по коду | беседа | 10 в час | тратит удачная |
| «Это я» и обратное | встреча | 5 в час | до ядра |
| «Вернуть кнопку» | место | 3 в час | тратит удачная |
| новые темы | беседа / человек | 3 в час / 5 в час | тратит созданная |
| выбор беседы (`choose-chat`) | человек | 10 за 10 мин | до Telegram |
| попытки выдать пропуск | человек | 20 за 10 мин | до тела |
| выданные пропуски (**в базе**) | участник / встреча | 10 / 50 за 24 ч | под замком привязки |
| запросы гостя (`passes/*`) | адрес (`/64`) | 20 за 10 мин | до тела; промах — ещё и в отказы без опознания |

Пределы, кроме суточных пропусков, — в памяти (GCRA, как в `limits.go`). Сроки хранения: коды — сутки после выдачи;
выборы беседы — час; пропуски — 30 суток после конца; чистка — раз в час рядом с `PruneMedia`.

## Облик экранов

Скилл `frontend-design`, от текущего облика: графит и синий Cord, Inter Variable, токены `web/src/styles/tokens.css`
(`--surface-*`, `--accent`, `--brand-telegram`, `--brand-telegram-ink`, `--danger`); новых цветов и шрифтов нет,
кроме градиента кнопки из проекта.

**Предмет.** Две вещи из мира Cord в Telegram: *код* (согласие создателя) и *пропуск* (право гостя). Первое —
служебное: тихая панель, где главное — сам код. Второе — подарок человеку: единственное смелое место шага —
**пропуск нарисован билетом**: карточка с двумя полукруглыми вырезами по бокам и пунктиром отрыва между «кто
приглашает и куда» и «что сделать». Тот же билет — в листе «Пригласить гостя» и на странице гостя; значок гостя во
встрече — маленький билет в нейтральном кружке. Больше нигде украшений нет: списки, кнопки и листы — существующие
(`Button`, `Screen`, листы `ui/kit`).

**Принципы.** (1) Код читается с двух метров: короткий код — 28 px, `font-variant-numeric: tabular-nums`,
`letter-spacing: 0.08em`, две группы по четыре, без моноширинного шрифта. (2) Одно действие — одно имя по всему пути:
«Привязать» → «Привязано», «Отвязать» → «Отвязано», «Отозвать» → «Отозван». (3) Опасное (отвязка, отзыв) — вторым
шагом с названием беседы или именем гостя в вопросе, цвет `--danger` только у подтверждения. (4) Движение — только
ответом на действие: билет «отрывается» (правая часть уезжает на 6 px и гаснет, 180 мс) при «Скопировать» /
«Поделиться»; при `prefers-reduced-motion` — без движения. (5) Выравнивание — влево; центр — только экраны `Screen`
Mini App и страница гостя. (6) 320 px: QR 168 px, код переносится под QR, длинные названия — многоточием.

```
Cord, панель «Telegram» (создатель)        после «Получить код»
┌ Telegram ─────────────────── ✕ ┐        ┌──────────┐  K7M4-QX9P  ⧉
│ Встреча станет встречей беседы │        │    QR    │  ещё 9:41
│ Код перестанет пускать посто-  │        └──────────┘  Обновить код
│ ронних; участники беседы вой-  │        1 Откройте беседу в Telegram
│ дут сами, гостям — пропуски.   │        2 «Открыть Cord» → «Привязать существующую»
│ Название станет названием      │        3 Отсканируйте QR или введите код
│ беседы.                        │        ◌ Ждём подтверждения…
│ [➤ Получить код]  (градиент)   │        Бота ещё нет в беседе? [Добавить Cord в группу]
└────────────────────────────────┘
привязано: (●) ДОТА / Игры — «Привязал Иван (@ivan), 13 декабря»
           [Это я — входить организатором из Telegram]   [Отвязать]

Mini App, место без встречи (админ)        Mini App, лист «Встреча беседы»
        (● кружок места)                   ДОТА — привязал Иван, 13 декабря
   У беседы «ДОТА» пока нет встречи        [Пригласить гостя]
   [＋ Создать встречу]                    [Темы]            (форум, админ)
   [⌗ Привязать существующую]              [Вернуть кнопку в беседу]
   Как это работает                        [Сменить встречу]   [Отвязать]

Лист «Пригласить гостя»                    Страница гостя  cord.online/g#…
╭───────────────────╮╭────────╮                    (знак Cord)
│ Пропуск во встречу◖◗ на вход│            ╭──────────────────────────╮
│ «ДОТА»            ││ 23:59  │            │ Иван приглашает вас      │
╰───────────────────╯╰────────╯            │ во встречу «ДОТА»        │
[Поделиться]  [Скопировать ссылку]         ◖ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ◗
Ссылка на одного: первый вошедший          │ Ваше имя [____________]  │
забирает пропуск.                          │ [Войти гостем]           │
Мои пропуски — осталось 7 из 10            ╰──────────────────────────╯
 Олег, во встрече          [Отозвать]      Пропуск личный: после входа ссылка
 ждёт гостя, до 21:14      [Отозвать]      работает только на этом устройстве.
```

**Тексты (ru; остальные 7 языков — `cord-i18n`).** Предупреждение: «Встреча станет встречей беседы», «Код перестанет
пускать посторонних; участники беседы войдут сами, гостям — пропуски. Название встречи станет названием беседы.»
Шаги — как на макете. Подтверждение «Это я»: «{{name}} — это вы?» / «{{name}} будет входить из Telegram
организатором этой встречи. После такого входа это окно получит „сеанс заменён“; вернуться сюда можно из
избранного.» / «Да, это я». Отвязка: «Отвязать встречу от беседы „{{chat}}“?» / «Участники беседы больше не войдут
из Telegram. Встреча останется в Cord; пропуски гостей погаснут.» Отказы: `TG_CODE_INVALID` — «Код не подошёл.
Проверьте его или получите новый в Cord»; `TG_CODE_EXPIRED` — «Код устарел. Получите новый в Cord»;
`TG_PASS_UNKNOWN` — «Такого пропуска нет»; `TG_PASS_USED` — «Пропуск уже использован»; `TG_PASS_EXPIRED` — «Пропуск
больше не действует»; `TG_MEETING_IDLE` — «Встреча сейчас не идёт. Попросите пригласившего войти и откройте ссылку
снова». Гость: «гость · приглашает {{name}}», без имени — «гость»; значок — «Гость».

---

## Волна 4б-1 — привязка, отвязка, «Это я», хвосты

### Task 1: Ядро — право создателя, флаги при привязке и отвязке, «Это я», забывание гасит пропуск (Fable)

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/api/TelegramController.java`,
  `server/src/main/java/dev/mikki/stream/room/RoomService.java` (`telegramFlags` :1063-1084, `forgetIdentity`
  :1267-1311, рядом — новые методы), `server/src/main/java/dev/mikki/stream/room/Contracts.java`
- Test: `server/src/test/java/dev/mikki/stream/TelegramRoomsTest.java`, `TelegramRoomsPostgresTest.java`

**Interfaces (Produces):**
- `POST /internal/telegram/rooms/{roomId}/owner` `{credential, identity?}` → `200 Contracts.PlaceOwner {title,
  placeLocked, placeFounded, hosted}`. `RoomService.telegramOwner(String roomId, String credential, String
  identityHash)`: без записи; `authenticate` → участник на связи → `Permissions.require(…, Action.TELEGRAM_LINK)` →
  `requireOpen`; отказы — те же коды и статусы, что у `roomSettings` (чужой пропуск — `403`, не создатель — `403`,
  завершена — как там), нет встречи — `404 ROOM_NOT_FOUND`. `hosted` — личность `identityHash` связана со строкой
  создателя (`room_identities`); без `identity` — `false`.
- `POST …/rooms/{roomId}/host` `{credential, identity}` → `204`. `telegramHost(roomId, credential, identityHash)`:
  под замком; те же проверки; встреча не `placeLocked` или `placeFounded` — `409 HOST_UNAVAILABLE` («Вход
  организатором из Telegram есть только у встречи Cord, привязанной к беседе»); личность связана с другим участником
  — он, если занимает место, выходит как по «Выйти» (`depart`, `room.changed`), затем `linkIdentity(room.id,
  identityHash, creator.id)`; уже связана с создателем — ничего.
- `POST …/rooms/{roomId}/unhost` `{credential}` → `204`: строка `room_identities` создателя удалена; нет её — ничего.
- `PUT …/flags` (прежняя дверь): `placeLocked` снят — `room.closedWith = null`; флаги изменились у открытой встречи
  — `emit(room, "room.changed", …)` и `RoomChanged` (снимок несёт `titleLocked`).
- `forgetIdentity`: у каждого сеанса личности после выхода — новый случайный `secretHash` (пропуск мёртв: `403`);
  встречу, которую уборка удалила между чтением и замком, пропускать (ловить `404`, как `identityPresence`).
- Записи запросов (`OwnerAsk`, `HostLink`) — с `toString` без пропуска и личности; `credential` — `@NotBlank
  @Size(max = 512)`, `identity` — `@Pattern(IDENTITY)`.

- [ ] **Step 1: Тесты** (`TelegramRoomsTest`): `ownerDoorAnswersCreatorOnly` (создатель — 200 с названием; участник,
  ждущий в дверях, вышедший создатель, чужой пропуск — 403; завершённая — отказ `roomSettings`);
  `ownerDoorNeedsServiceKey` (секрет шлюза — 403); `flagsOffClearsClosedWith` (встреча беседы закрылась с двумя
  сидевшими → `flags{false,false}` → `closedWith == null`; снова `flags{true,true}` → прежний сидевший читает снимок
  — `403 TELEGRAM_ONLY`); `flagsChangeAnnouncesToSeated` (открытая встреча: событие `room.changed`, в снимке пропал
  `titleLocked`; повтор тех же флагов — события нет); `flagsOnExistingRoomKeepsCreatorDoor` (обычная встреча +
  `flags{true,true}`: создатель возвращается по пропуску, участник — `TELEGRAM_ONLY`, код — как неверный,
  `place_founded` — `false`); `hostLinksBinderToCreator` (после `host` вход личностью возвращает `owner: true`,
  прежний сеанс создателя — `SESSION_REPLACED`); `hostRelinksSeatedBinder` (Review Focus 3: привязавший сидит
  рядовым → `host` → он вышел, остальные видят выход; вход личностью — создатель); `hostUnavailable` (встреча без
  места и встреча, созданная личностью, — `409 HOST_UNAVAILABLE`); `unhostUnlinks` (вход личностью после `unhost` —
  новый рядовой участник); `forgetRotatesCredential` (Review Focus 3: после `forget` прежний пропуск сеанса —
  `403`, в том числе во встрече, с которой сняли `placeLocked`); `forgetSkipsVanishedRoom`;
  `forgetEmptiesClosedWith` (отложенное шага 5: `closedWith` из одного забытого → `null`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS; `python3 scripts/errors_registry.py`
  (`HOST_UNAVAILABLE`); `backlog/bin/gen-contracts.sh` — разницы в `openapi.json` нет.
- [ ] **Step 5: Commit** — «Ядро: право создателя для службы Telegram, флаги привязки объявляются, „Это я“».

### Task 2: Служба — учёт привязки: миграция `0010` и `store` (Fable)

**Files:**
- Create: `services/telegram/internal/store/migrations/0010_binding.sql`, `internal/store/binding.go`,
  `internal/store/binding_test.go`
- Modify: `internal/store/meetings.go` (`Binding`, `ActiveBinding`, причины и способы), `internal/store/places.go`
  (`Place.DoorTopic`, `SetDoor`, `SetDoorText`), `internal/keys/keys.go` (`BindCode = "telegram-bind-code"`)

**Миграция `0010_binding.sql`:**
- `bind_codes (id bigserial PK, room_id text NOT NULL, long_hash bytea NOT NULL, short_hash bytea NOT NULL, title
  text NOT NULL, created_at timestamptz DEFAULT now(), expires_at timestamptz NOT NULL, used_at timestamptz,
  canceled_at timestamptz)`, оба хэша — `octet_length = 32`; уникальные индексы **только среди живых** (`WHERE
  used_at IS NULL AND canceled_at IS NULL`): по `room_id` (`bind_codes_live_room`), по `long_hash`, по `short_hash`.
- `ALTER TABLE bindings ADD COLUMN prior_title text NOT NULL DEFAULT ''`; `CREATE UNIQUE INDEX bindings_one_place ON
  bindings (room_id) WHERE revoked_at IS NULL` (прежний `bindings_active_room` остаётся).
- `ALTER TABLE places ADD COLUMN door_topic text NOT NULL DEFAULT ''` — имя темы, которое называет текст двери без
  встречи (Ruling 22 шага 4а).
- `chat_choices (user_id bigint NOT NULL REFERENCES people (user_id) ON DELETE CASCADE, request_id integer NOT NULL
  CHECK (request_id > 0), chat_id bigint, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id,
  request_id))`.

**Interfaces (Produces):**
- `Binding` получает `PriorTitle string`, `BoundAt time.Time`; константы `BoundCode`, `BoundQR`, `BoundCamera`,
  `BoundStartgroup`, `RevokedAdmin`, `RevokedOwner`, `RevokedReplaced`, `RevokedBotRemoved`, `RevokedPlaceGone`,
  `RevokedCoreFailed`; ошибки `ErrRoomBound`, `ErrCodeSpent`, `ErrCodeClash`.
- `type BindCode struct { ID int64; RoomID, Title string; ExpiresAt time.Time }`
- `IssueCode(ctx, roomID, title string, longHash, shortHash []byte, ttl time.Duration) (BindCode, error)` — одной
  транзакцией отменяет живой код встречи и заводит новый; совпал хэш с чужим живым — `ErrCodeClash`.
- `LiveCode(ctx, roomID string) (BindCode, bool, error)`; `CancelCode(ctx, roomID string) error`;
  `CodeByHash(ctx, hash []byte, long bool) (code BindCode, live bool, found bool, err error)` — `live` ложь у
  истёкшего.
- `BindByCode(ctx, codeID int64, b Binding, issue Issue) (Binding, error)` — одной транзакцией: код помечен
  использованным (`WHERE used_at IS NULL AND canceled_at IS NULL AND expires_at > now()`, иначе `ErrCodeSpent`),
  привязка заведена (`ErrBound` — место занято, `ErrRoomBound` — встреча уже у другого места), отзыв проверен
  последней командой (`ErrRevoked`); при любой ошибке код остаётся живым.
- `RoomBinding(ctx, roomID string) (Binding, bool, error)`; `Unbind(ctx, placeID, roomID, reason string) (Binding,
  bool, error)` — снятая привязка целиком; `RevokeGoneBindings(ctx, chatID int64) ([]Binding, error)` — действующие
  привязки ушедших мест и не `active` беседы (`bot_removed` у ушедшей беседы, иначе `place_gone`);
  `ActiveBindings(ctx) ([]Binding, error)`; `RoomsUnboundSince(ctx, since time.Time) ([]string, error)` — встречи
  снятых привязок без действующей.
- `Choose(ctx, userID int64, requestID int32) error`; `Chosen(ctx, userID int64, requestID int32, chatID int64)
  (bool, error)` — пишет только в существующую строку; `Choice(ctx, userID int64, requestID int32) (chatID int64,
  ok bool, err error)`; `PruneBinding(ctx, now time.Time) error` (коды старше суток, выборы старше часа).

- [ ] **Step 1: Тесты** (`binding_test.go`): `TestIssueCodeReplacesLive`; `TestCodeByHashExpired`;
  `TestBindByCodeOnce` (второй вызов — `ErrCodeSpent`, привязка одна); `TestBindByCodeTwoPlacesAtOnce` (Review
  Focus 1: два места, один код, разом — одна привязка, у второго `ErrCodeSpent` или `ErrRoomBound`);
  `TestBindByCodePlaceTaken` (`ErrBound`, код жив); `TestBindByCodeRevokedIssue` (`ErrRevoked`, ни привязки, ни
  отметки кода); `TestUnbindReturnsPriorTitle`; `TestRevokeGoneBindings` (ушедшая беседа — `bot_removed`, ушедшая
  тема живой беседы — `place_gone`, живые места целы); `TestRoomsUnboundSince`; `TestChosenOnlyForAskedRequest`;
  `TestPruneBinding`; `TestTwoMigratorsAtOnce` — проходит с `0010`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS, `-race`.
- [ ] **Step 5: Commit** — «Telegram: учёт кодов привязки, прежнее название, одна встреча — одно место».

### Task 3: Служба — код из Cord и привязка по коду (Fable)

**Files:**
- Create: `services/telegram/internal/api/bind.go`, `internal/api/bind_test.go`, `internal/bindcode/bindcode.go`
  (+ тест)
- Modify: `internal/api/api.go` (отказы, пределы, маршруты, `Doors`), `internal/api/handlers.go` (`session`
  :151-200), `internal/core/core.go`, `internal/config/config.go` (`BindOff`), `internal/places/title.go` (`Rooms`),
  `main.go`

**Interfaces:**
- Consumes: задача 1 (двери ядра), задача 2 (`store`).
- `bindcode`: `New() (long, short string)` — `k` + 22 base64url (16 байт) и 8 знаков алфавита (вывод —
  `XXXX-XXXX`); `Parse(text string) (canon string, long bool, ok bool)` — длинный по образцу
  `^k[A-Za-z0-9_-]{22}$`, короткий — без учёта регистра, пробелы и дефисы убраны, ровно 8 знаков алфавита;
  `Hash(key []byte, canon string, long bool) []byte` — HMAC-SHA256 строки `k:`/`s:` + код ключом `keys.BindCode`.
- `core.Client`: `Owner(ctx, roomID, credential, identity string) (Owner, error)` (`Owner{Title string; PlaceLocked,
  PlaceFounded, Hosted bool}`), `Flags(ctx, roomID string, locked, pinned bool) error` (`ErrRoomGone` — только `404
  ROOM_NOT_FOUND`), `Host`, `Unhost`. Пропуск комнаты — только в теле, не в тексте ошибок.
- Отказы: `TG_CODE_INVALID` 404, `TG_CODE_EXPIRED` 410 (тексты — «Облик экранов»).
- `GET /api/v1/telegram/catalog` → `{username, ready}` без опознания, `Cache-Control: max-age=60`; `ready` — бот
  назвался, база подключена и привязка не выключена.
- Обёртка `withRoom(action, h)`: `Authorization: Bearer <пропуск комнаты>` (≤ 512), `{id}` — UUID, предел запросов по
  адресу → `core.Owner` → отказ ядра как есть (`coreRefused`; `403` — ещё и в счёт отказов без опознания); 404 без
  кода (ядро без двери) — `503 TG_OFF`.
- `POST rooms/{id}/codes` → `{code: "K7M4-QX9P", link: "https://t.me/<бот>?startapp=<k…>&mode=fullscreen",
  startgroup: "https://t.me/<бот>?startgroup=<k…>&admin=pin_messages+manage_topics+manage_chat", expiresAt,
  interval: 3}`; у встречи есть место — `409 TG_ALREADY_BOUND`; `ErrCodeClash` — до трёх новых кодов.
- `GET rooms/{id}` → `{place: {id, chatTitle, topicName, topic, picture, emoji} | null, bound: {by: {name,
  username} | null, at, method} | null, host: "off" | "on" | "unavailable", code: {expiresAt} | null}`; `host` —
  `unavailable` у `created`, у `placeFounded` и когда привязавший стёрт или без личности.
- `DELETE rooms/{id}/code` → `204`.
- `(*API).Redeem(ctx, RedeemAsk{UserID int64; PlaceID, Code, Method string; IssuedAt time.Time}) (store.Binding,
  *Refusal, time.Duration)` — общая функция всех путей; `IssuedAt` — когда выдано доказательство человека (сессия —
  её `o`, сообщение беседы — его время): по нему запись привязки проверяет отзыв; `time.Duration` — `Retry-After`.
  Порядок: привязка не выключена (`TG_OFF`) → код по образцу
  (`400 INVALID_REQUEST`, промахом не считается) → пределы промахов человека и беседы и, у короткого, службы
  (проверка) → место и беседа → членство мимо кэша → админ (`TG_NOT_ADMIN`) → замок места (`creating`) → у места нет
  встречи (`TG_ALREADY_BOUND`) → `CodeByHash`: нет — промах засчитан, `TG_CODE_INVALID`; истёк — `TG_CODE_EXPIRED` →
  предел привязок беседы (проверка) → `BindByCode` с `PriorTitle = code.Title`, `Title = places.Title(…)` (право
  создателя ядро проверило при выдаче кода — здесь пропуска комнаты нет) → `core.Flags(room, true, true)`
  (не ответило — один повтор; отказ —
  `Unbind(…, core_failed)`, `503 TG_OFF`; `ErrRoomGone` — `Unbind(…, room_gone)`, `410 TG_MEETING_GONE`) →
  `Doors.Retitle(place)` → `Doors.Refresh(place)` → пределы засчитаны.
- `POST app/places/current/redeem` `{code, via?: "qr" | "camera"}` → `200 {meeting: {roomId, title}}`; предел попыток
  — до тела; способ: `via` или `code`.
- `app/session` со `start_param` по образцу длинного кода: ответ — как у хаба плюс `link: {title} | null` (код жив —
  название встречи; иначе `null` и промах человеку); место по такому параметру не ищется; хаб человеку закрыт —
  ответ прежний, без `link`.
- `TELEGRAM_BIND_OFF` (`yes(...)`): выдача кода и `Redeem` — `503 TG_OFF`; отвязка и вход работают.

- [ ] **Step 1: Тесты**: `bindcode` — `TestAlphabetHasNoLookalikes` (30 знаков, нет `0O1ILU`), `TestParse`
  (`k7m4 qx9p`, `K7M4-QX9P`, длинный; `K7M4-QX9O` — не код); `bind_test.go` — `TestIssueCodeNeedsCreator` (ядро
  403 → 403 с кодом ядра), `TestIssueCodeAlreadyBound`, `TestIssueCodeLimits`, `TestStatusPendingAndBound`,
  `TestRedeemBindsAndRetitles` (привязка `code`, `prior_title` — прежнее название, ядру — флаги и название места,
  дверь поправлена, `place_founded` не трогается), `TestRedeemNotAdmin`, `TestRedeemPlaceTaken`,
  `TestRedeemExpiredCanceledUsed` (Review Focus 1), `TestRedeemMissLimits` (6-й промах человека и 21-й беседы —
  `429`, верный код после предела — тоже `429`), `TestRedeemShortCodesThrottledLongStillWork` (Review Focus 1),
  `TestRedeemCoreFailsUnbinds` (`core_failed`, код использован, `TG_OFF`), `TestSessionWithCodeStartParam`,
  `TestBindOffSwitch` (Review Focus 5), `TestCatalog`, `TestNoSecretsInLog` — дополнить: ни кода, ни пропуска
  комнаты; `TestRefusalsAreTheContract` — 14 отказов.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS, `-race`; `python3 scripts/errors_registry.py`.
- [ ] **Step 5: Commit** — «Telegram: код привязки из Cord и привязка существующей встречи к месту».

### Task 4: Служба — отвязка, «Сменить встречу», «Это я», уход бота, сверка флагов (Fable)

**Files:**
- Create: `services/telegram/internal/places/settle.go` (+ тест), `internal/api/unbind.go`, `internal/api/unbind_test.go`
- Modify: `internal/places/chats.go` (`Left` :105, выключение форума), `internal/places/title.go` (`Rooms`),
  `internal/api/api.go`, `internal/api/handlers.go` (`answerAt` :325 — перечитать привязку после `retitle`;
  `release` :999 — через `SettleFlags`), `main.go` (сверка при запуске и раз в час)

**Interfaces:**
- Consumes: задачи 1–3.
- `places.Rooms` получает `Flags(ctx, roomID string, locked, pinned bool) error`.
- `places.Service.SettleFlags(ctx, roomID string) error` — флаги по числу действующих привязок встречи (`n > 0`);
  `ErrRoomGone` — привязки встречи сняты (`room_gone`), двери поправлены.
- `places.Service.Unbound(ctx, b store.Binding) error` — после снятия привязки: `SettleFlags`; `PriorTitle` не пуст —
  `Rooms.Rename(room, PriorTitle)` (сбой — только в журнал); `Refresh(place)`. Зовётся и из `meetingGone`.
- `places.Service.SettleAll(ctx) error` — действующие привязки → `Flags(true, true)`; встречи
  `RoomsUnboundSince(48 ч)` → `Flags(false, false)`; первая недоступность ядра обрывает проход; между вызовами 50 мс.
- `Left` и выключение форума: `RevokeGoneBindings(chat)` → `Unbound` каждой.
- `DELETE app/places/current/meeting[?replace=1]` → `204`: членство мимо кэша, админ; нет встречи — `404
  TG_NO_MEETING`; причина `admin` или `replaced`; затем `Unbound`, `Presence.Forget(room)`.
- `GET app/places/current/meeting` → `{roomId, title, method, boundAt, boundBy: {name, username} | null, door:
  "pinned" | "posted" | "lost" | "none", canPin, canTopics, forum}` — админу беседы (членство из кэша).
- `DELETE rooms/{id}/places/{place}` (`withRoom`) → `204`, причина `owner`; место привязано не к этой встрече —
  `404 TG_NO_MEETING`.
- `POST rooms/{id}/host` → `204`: привязка встречи, способ не `created`, личность привязавшего (`Store.Identity`) —
  иначе `409` с кодом ядра `HOST_UNAVAILABLE`; `core.Host`. `DELETE rooms/{id}/host` → `core.Unhost`.

- [ ] **Step 1: Тесты**: `settle_test.go` — `TestSettleFlagsCountsBindings`, `TestSettleAllHealsFlags` (Review Focus
  2: привязка без флага и снятая привязка с флагом — оба догнаны; ядро недоступно — проход оборван без ошибок
  учёта), `TestUnboundRestoresPriorTitle`, `TestUnboundCreatedKeepsTitle`, `TestLeftRevokesBindings`
  (`bot_removed`, ядру — `flags{false,false}`); `unbind_test.go` — `TestUnbindByAdmin`, `TestUnbindNotAdmin`,
  `TestUnbindReplaced`, `TestUnbindTwiceIsNoMeeting`, `TestUnbindWhileCoreDown` (Review Focus 2: `204`, привязка
  снята, флаг догоняет `SettleAll`), `TestUnbindByCreatorCredential`, `TestUnbindOtherRoomPlace`,
  `TestHostLinksBinder`, `TestHostUnavailableForCreated`, `TestHostBinderErased`, `TestPlaceMeetingForAdminOnly`,
  `TestAnswerAfterRetitleGone` (отложенное 4а: после `ROOM_NOT_FOUND` в ответе `meeting: null`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS, `-race`.
- [ ] **Step 5: Commit** — «Telegram: отвязка, „Это я“, снятие привязок при уходе бота, сверка флагов ядра».

### Task 5: Служба — «Вернуть кнопку», «Темы», `startgroup`, выбор беседы (Opus)

**Files:**
- Create: `services/telegram/internal/api/topics.go` (+ тест), `internal/places/restore.go` (+ тест)
- Modify: `internal/places/doors.go` (`door` :172, `Refresh` :317, `retext` :402), `internal/places/topics.go`
  (`edit` :53), `internal/router/router.go` (`message` :142), `internal/botapi/types.go` (`ChatShared`,
  `PreparedKeyboardButton`, `ForumTopic`), `internal/api/api.go`, `main.go`

**Перед кодом** исполнитель читает `core.telegram.org/bots/api` (`savePreparedKeyboardButton`: `user_id`, `button` —
`KeyboardButton` с `request_chat`; `KeyboardButtonRequestChat`; `ChatAdministratorRights` — какие поля обязательны;
`ChatShared`; `createForumTopic`; `deleteMessage`).

**Interfaces:**
- **Ruling 22:** дверь темы без встречи помнит названное имя (`places.door_topic`): `Refresh` правит текст и при
  `Meeting == "" && DoorTopic != topic.Name`; переименование темы (`edit`) зовёт `Refresh` и у места без встречи.
- `places.Service.Restore(ctx, placeID string) error` — под замком `posting`: новая дверь (`postDoor`), прежнее
  сообщение — `deleteMessage` (отказ — не ошибка), отметка «потеряна» снята, закреп; пауза двери — `ErrDoorPaused`.
- `POST app/door` → `204`: админ мимо кэша; `ErrDoorPaused` — `429 TG_RATE_LIMIT`; канал — `410 TG_PLACE_GONE`.
- `GET app/topics` → `{general: {place, meeting}, topics: [{place, name, emoji, color, closed, meeting}]}` — админ,
  беседа — форум (иначе `topics: []`); до 100 тем по имени; место темы заводится при показе (`EnsurePlace`).
- `POST app/topics` `{name}` → `{place: {id, chatTitle, topicName, topic: true, picture, emoji: null}}`: админ мимо
  кэша; имя — `places.clean`, 1…128 знаков (иначе `400`); бот без `can_manage_topics` — `403 TG_BOT_NOT_ADMIN`;
  `createForumTopic` → тема в учёт → место. Встречу создаёт веб обычным путём (Р17).
- Роутер: `/start@<бот> k…` в группе от человека → `Redeem{PlaceID: место беседы (thread 0), Method: startgroup,
  IssuedAt: время сообщения}` (роутер получает `Redeem` интерфейсом из `main.go`);
  любой исход — без сообщения в беседу, отказ — в журнал кодом. Личное сообщение с `chat_shared` →
  `Store.Chosen(from.id, request_id, chat_id)`, без ответа.
- `POST app/choose-chat` (сессия хаба) → `{button: "<id PreparedKeyboardButton>", request: <int32>}`:
  `Store.Choose`, `savePreparedKeyboardButton` c `request_chat {request_id, chat_is_channel: false,
  bot_administrator_rights и user_administrator_rights с can_pin_messages, can_manage_topics, can_manage_chat,
  request_title: true}`.
- `POST app/chosen` `{request}` → `{state: "waiting"}` или `{state: "ready", place: "p…", forum}` — когда выбор
  записан и беседа с местом `thread 0` есть в учёте (бот в ней); дальше веб берёт сессию места (`app/place {place}`).

- [ ] **Step 1: Тесты**: `TestTopicDoorFollowsRename` (Ruling 22: дверь темы без встречи после переименования
  называет новое имя; без изменений — правки нет), `TestRestorePostsAndPins`, `TestRestoreDeletesOldDoor`,
  `TestRestoreNotAdmin`, `TestRestoreLimit` (4-я за час — `429`), `TestTopicsList`, `TestTopicsNotForum`,
  `TestNewTopicNeedsRight`, `TestNewTopicLimits`, `TestNewTopicNameCleaned` (`t.me/x` — не ссылка в двери),
  `TestStartgroupBinds` (в беседе — ни одного `sendMessage`, кроме двери), `TestStartgroupWrongCodeIsSilent`,
  `TestChooseChatAndChosen` (до `chat_shared` — `waiting`; чужой `request_id` не пишется).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS, `-race`.
- [ ] **Step 5: Commit** — «Telegram: вернуть дверь, темы, привязка по startgroup и выбор беседы».

### Task 6: Веб (Cord) — панель «Подключить Telegram» (Opus)

**Files:**
- Create: `web/src/core/telegram-link.ts` (+ тест), `web/src/ui/telegram/ConnectTelegram.tsx`,
  `web/src/ui/telegram/connect-telegram.css`, `web/src/ui/telegram/connect-telegram.test.tsx`
- Modify: `web/src/ui/integration-shelf.ts` (:41 — `soon` по каталогу), `web/src/ui/Services.tsx`,
  `web/src/ui/MeetingHeader.tsx` (:88), `web/src/ui/Sidebar.tsx` (:291), `web/src/i18n/locales/*.json`

**Interfaces:**
- Consumes: ручки задач 3–4.
- `class TelegramLinkApi(roomId, credential)`: `catalog()`, `status()`, `issue()`, `cancel()`, `unbind(placeId)`,
  `host()`, `unhost()` — `Authorization: Bearer`, ожидание 15 с; `404` без кода `TG_*` — «службы нет».
- Карточка Telegram: `catalog.ready` и (`you.can` содержит `telegram.link` или встреча уже привязана) — открывает
  панель; иначе прежнее «Скоро».
- `ConnectTelegram`: состояния `consent` → `code` (QR `link`, короткий код, «Скопировать», обратный отсчёт, «Обновить
  код», шаги, ссылка `startgroup`; опрос `status` раз в `interval` с, пока панель на экране) → `bound` (кружок места
  `PlaceSign`, кто и когда привязал, «Это я…» с подтверждением или «Больше не входить организатором из Telegram»,
  «Отвязать» с подтверждением). Закрыли панель с живым кодом — `cancel()`.
- Привязанная встреча в обычном вебе (`snapshot.titleLocked` без `meeting.telegram`): в шапке нет кода, приглашения
  и звезды у не-создателя (у создателя звезда остаётся: его избранное работает), в списке людей нет «Пригласить».

- [ ] **Step 1: Тесты**: «без согласия код не запрашивается»; «код и QR показаны, QR ведёт на `link`»; «срок вышел —
  „Обновить код“»; «`bound` — название места и имя привязавшего»; «„Это я“ спрашивает подтверждение с именем»;
  «„Отвязать“ зовёт `unbind` и возвращает `consent`»; «уход с кодом — `cancel`»; «не создателю панель недоступна»;
  «`titleLocked` прячет приглашение»; `telegram-link.test.ts` — пути, заголовок, разбор отказов.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать по «Облику экранов». **Step 4:** PASS; `tsc -b`, i18n (скилл
  `cord-i18n`), `node scripts/check-contrast.mjs`.
- [ ] **Step 5: Commit** — «Веб: панель „Подключить Telegram“ — код, QR, привязанное место, „Это я“».

### Task 7: Веб (Mini App) — привязать существующую, «Встреча беседы», «Темы», камера (Opus)

**Files:**
- Create: `web/src/telegram/bind/Redeem.tsx`, `bind/PlaceSheet.tsx`, `bind/Topics.tsx`, `bind/Pick.tsx`,
  `bind/bind.css`, тесты рядом
- Modify: `web/src/telegram/api.ts`, `web/src/telegram/sdk.ts` (`TelegramShell`), `web/src/telegram/hub/Home.tsx`,
  `web/src/telegram/Place.tsx`
  (`CreateMeeting` :119), `web/src/telegram/TelegramApp.tsx` (шаги), `web/src/telegram/Errors.tsx`,
  `web/src/core/meeting.ts` (`TelegramMeeting` :60), `web/src/ui/MeetingHeader.tsx`, `web/scripts/tg-shots.mjs`

**Перед кодом** исполнитель читает `https://telegram.org/js/telegram-web-app.js`: имя события моста и параметры
`requestChat(req_id)` (в `@tma.js/sdk` 3.3.0 его нет — свой `postEvent`), и `core.telegram.org/bots/webapps`
(`showScanQrPopup`, `qrTextReceived`).

**Interfaces:**
- `TelegramApi`: `redeem(code, via?)`, `unbind(replace?)`, `placeMeeting()`, `restoreDoor()`, `topics()`,
  `newTopic(name)`, `chooseChat()`, `chosen(request)`; `TelegramWelcome.link?: {title} | null`.
- `TelegramShell`: `scanQr(text): Promise<string | null>` — только `ios`, `android`, `android_x`, иначе `null`;
  `requestChat(buttonId): Promise<boolean>` — нет моста или клиент не умеет — `false`.
- Экран места без встречи (админ): «Создать встречу», «Привязать существующую», «Как это работает».
  `Redeem`: на телефоне — «Сканировать QR» (из текста QR берётся `startapp=` — длинный код; `via: "qr"`) и поле
  кода (маска `XXXX-XXXX`, без учёта регистра); на ПК — только поле. Успех — сразу вход (`app/enter`).
- `TelegramMeeting` получает `place?: { role: TelegramRole; open(): void }`; в шапке встречи беседы — кнопка
  «Встреча беседы», открывает `PlaceSheet` (админу и тому, у кого `you.can` содержит `telegram.link`): кто и когда
  привязал, «Темы» (форум), «Вернуть кнопку в беседу», «Сменить встречу», «Отвязать». Создатель не-админ отвязывает
  пропуском комнаты (`TelegramLinkApi.unbind`). После отвязки — выход из встречи на экран места.
- Запуск по длинному коду (`welcome.link`): экран `Pick` «Куда привязать встречу „{{title}}“?» → `chooseChat()` →
  `shell.requestChat` → опрос `chosen` раз в 2 с до 2 минут → форум — выбор темы (`Topics`: известные, «Вся беседа»,
  «Новая тема») → сессия места → `redeem(code, "camera")`. `requestChat` недоступен или `link: null` — экран
  «Откройте беседу и нажмите „Открыть Cord“ там» / «Код не подошёл».
- `Topics` в листе: список с «Создать встречу» у тем без встречи и «Новая тема со встречей» (`newTopic` → сессия
  места → `createMeeting`).
- В листе: `canPin: false` — строка «Cord не может закрепить кнопку: сделайте его администратором беседы»; `door:
  "lost"` — «Кнопку в беседе удалили» рядом с «Вернуть кнопку в беседу». `TG_ALREADY_BOUND` при привязке (второй
  админ успел раньше) — «У беседы уже есть встреча» и «Открыть её» (`app/enter`).
- Пустая «Главная» хаба (`hub/Home.tsx`): кнопка «Добавить Cord в беседу» — ссылка `https://t.me/<username из
  catalog>?startgroup=cord&admin=pin_messages+manage_topics+manage_chat` (`shell.openExternal`); каталог не ответил
  — кнопки нет.

- [ ] **Step 1: Тесты**: «админ без встречи видит обе кнопки»; «участник — прежний экран»; «короткий код в любом
  регистре уходит как введён, длинный берётся из QR-ссылки»; «`TG_CODE_INVALID` остаётся на экране ввода с
  текстом»; «на ПК сканера нет»; «лист: участнику — недоступен, админу — действия»; «„Отвязать“ после подтверждения
  ведёт на экран места»; «„Сменить встречу“ шлёт `replace`»; «запуск по коду: выбор беседы → тема → `redeem` с
  `camera`»; «`requestChat` не умеет — подсказка открыть беседу»; «новая тема — три запроса по порядку»;
  «`TG_ALREADY_BOUND` — „Открыть её“»; «`canPin: false` — предупреждение»;
  «пустая „Главная“ с каталогом — кнопка „Добавить Cord в беседу“»;
  `sdk.test.ts` — `scanQr` на `tdesktop` отвечает `null`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS; `tsc -b`, i18n, контраст, `vite build`; сцены
  `tg-shots.mjs`: `bind-setup`, `bind-redeem`, `bind-refused`, `place-sheet`, `topics`, `pick-chat`.
- [ ] **Step 5: Commit** — «Mini App: привязать существующую встречу, „Встреча беседы“, темы, выбор беседы».

### Task 8: Документы, кадры, выкатка 4б-1 и живая проверка (контролёр)

- [ ] `contracts/telegram.md`: заголовок и совместимость (веб старше службы — `catalog` 404: карточка «Скоро»,
  `redeem` 404 без кода — «недоступно»; служба старше веба — поле `link` и новые ручки прежний веб не зовёт); §3 —
  новые ручки; §4 — `TG_CODE_INVALID`, `TG_CODE_EXPIRED`; §5 — пределы таблицы этого плана; §7 — двери `owner`,
  `host`, `unhost`, новое поведение `flags`; §8 — «встреча, привязанная к месту» (создатель со своей дверью,
  `closedWith`, забывание гасит пропуск); §9 — что наследуют 4б-2, 6 и 8.
- [ ] `services/telegram/README.md`: раздел «Привязка» (код, порядок «учёт → флаги», сверка, причины снятия,
  переключатель); «Беседы и двери» — «Вернуть кнопку», строка :407 про старое имя темы заменена на исправленное
  поведение; «Хаб», после строки :447 — **цена недели без подтверждения (Ruling 40):** «правило прячет беседу и на
  опросах, где спросить не удалось (4 спроса на опрос, 20 в минуту на беседу, пауза Telegram, повтор раз в 5
  минут): давно не заходивший участник большой беседы может минуты не видеть её в хабе во время события; открытие
  Cord дверью беседы подтверждает членство сразу»; «База» — `0010`; «Переменные» — `TELEGRAM_BIND_OFF`; «Выкатка и
  откат» — раздел шага.
- [ ] `contracts/headers.md`, `docs/architecture/data-retention.md` (коды — сутки, выборы — час),
  `docs/deployment.md` (:124), `backlog/OWNER-ACTIONS.md` (чек-лист ниже).
- [ ] Кадры — `backlog/screens/telegram-4b/` (ночь/день, 390 и 320 px, `ru` и `de`; `overflowX == 0` у каждой
  сцены); ядро — полный `fmt:check verify`; служба — `go test` и `-race`; веб — полный vitest, `tsc -b`, i18n,
  контраст, `vite build`; шлюз — `infra/caddy-node-test.sh` со случаями `catalog`, `rooms/<uuid>/codes`,
  `app/topics`; итоговая проверка ветки (Fable), одна волна правок, слияние в локальный `main`.
- [ ] Выкатка и живая проверка — раздел «Порядок выкатки и отката», волна 1. Журнал —
  `backlog/journal/2026-12-13-telegram-step4b.md`; копия журнала исполнения — `/opt/cord-ops/ledgers/`.

---

## Волна 4б-2 — гостевые пропуски

### Task 9: Ядро — дверь гостя (Fable)

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/api/TelegramController.java`, `room/RoomService.java`
  (`enterByIdentity` :580-617, `returnMember` :712-850, `Look` :200), `room/RoomState.java` (`Member`),
  `room/Contracts.java` (`Participant`), `config/OpenApiConfig.java`; контракты — `backlog/bin/gen-contracts.sh`
- Test: `TelegramRoomsTest.java`, `ContractsValidationTest.java`

**Interfaces (Produces):**
- `POST /internal/telegram/rooms/{roomId}/guest` `{commandId, identity, name, invitedBy?, leave?, enteredAt?}` →
  `Admission` (`entries.admit("guest", …)` — новая дверь в журнале участников: проверить, что `activity` её
  принимает). `RoomService.enterGuest(String roomId, Rejoin request, String invitedBy, Long enteredAt, Entrant
  entrant)`: облик — `new Look("guest", null)`; допуск без лобби; расписка — как у входа личностью. `enteredAt` —
  мс первого удачного входа гостя по этому пропуску (его помнит служба); нет — это первый вход.
  - встреча не `placeLocked` — `410 GUEST_PASS_ENDED`;
  - `enteredAt == null` и встреча завершена — `409 GUEST_MEETING_CLOSED` (не открывается);
  - `enteredAt != null` и (встреча завершена или `openedAt != null && openedAt > enteredAt`) — `410
    GUEST_PASS_ENDED`;
  - личность связана с участником — `returnMember(…, reopens = false, admitted = true, service = true, look, …)`;
    иначе новый участник, как в `enterByIdentity`, с `member.invitedBy = invitedBy`.
- `RoomState.Member.invitedBy` (`NON_NULL`, ≤ 40 знаков, чистка `Names`); `returnMember` переносит его с прежней
  строки. `Contracts.Participant.invitedBy` (`NON_NULL`) — в снимке только у гостя.
- `Look` проверяет себя (отложенное 4а, Ruling 7): `via` — `"telegram"` или `"guest"`; у `"guest"` `avatar ==
  null`.
- Отзыв пропуска — прежняя дверь `identities/forget` с личностью гостя (после задачи 1 гасит и пропуск комнаты).

- [ ] **Step 1: Тесты**: `guestEntersWithoutLobby` (в снимке `via: "guest"`, `invitedBy`, аватарки нет);
  `guestReturnsSameMember` (второй вход той же личностью — тот же человек, `invitedBy` сохранён);
  `guestDoesNotOpenClosedMeeting` (Review Focus 4: `409`, встреча осталась завершённой, срок уборки не сдвинут);
  `guestPassEndsWithMeeting` (Review Focus 4: вошёл, встреча закрылась, участник беседы открыл заново — гостю с
  `enteredAt` `410`); `guestNeedsPlaceMeeting`; `guestCannotSaveFavorite` (`TELEGRAM_ONLY`);
  `guestForgottenLeavesAndCannotRejoin`; `guestCountsInPresenceWithoutFace` (`people` растёт, хэш в `seated`);
  `viaCannotBeForgedInBody` и `joinSavedKeepsVia`, `repeatCommandKeepsLook` (отложенное 4а, Ruling 7);
  `lookRejectsUnknownVia`; `participantInvitedByAbsentForOthers`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS; `gen-contracts.sh` (в `generated.ts` —
  `invitedBy?: string`); `errors_registry.py` (`GUEST_MEETING_CLOSED`, `GUEST_PASS_ENDED`).
- [ ] **Step 5: Commit** — «Ядро: дверь гостя — вход по пропуску службы, пометка и кто пригласил».

### Task 10: Служба — гостевые пропуски (Fable)

**Files:**
- Create: `services/telegram/internal/store/migrations/0011_passes.sql`, `internal/store/passes.go` (+ тест),
  `internal/api/passes.go`, `internal/api/passes_test.go`
- Modify: `internal/api/api.go` (отказы, пределы, маршруты), `internal/store/revocations.go` (`Erase` :143),
  `internal/places/settle.go` (`Unbound`), `internal/config/config.go` (`GuestsOff`), `main.go` (чистка)

**Миграция `0011_passes.sql`:** `passes (id text PK CHECK (id ~ '^[A-Za-z0-9_-]{16}$'), token_hash bytea NOT NULL
UNIQUE, binding_id bigint NOT NULL REFERENCES bindings (id), issued_by bigint NOT NULL, inviter text NOT NULL,
issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, identity bytea UNIQUE, key_hash bytea,
claimed_at timestamptz, entered_at timestamptz, guest_name text NOT NULL DEFAULT '', ended_at timestamptz, end_reason
text)`; хэши и личность
— по 32 байта; индексы `(issued_by, issued_at DESC)` и `(binding_id, issued_at DESC)`. `issued_by` — без внешнего
ключа.

**Interfaces:**
- Пропуск — 16 случайных байт base64url (22 знака); `token_hash = SHA-256("pass:" + пропуск)`; ключ гостя — 32
  байта base64url (43 знака), **его выбирает устройство гостя** до первого запроса и шлёт с каждым входом (ответ,
  потерянный в пути, не запирает гостя: повтор несёт тот же ключ), `key_hash = SHA-256("guest-key:" + ключ)`;
  личность гостя — 32 байта `crypto/rand`,
  хранит только служба. Причины конца: `revoked`, `unbound`, `closed`, `erased`, `expired`.
- `store`: `IssuePass(ctx, p Pass, perMember, perMeeting int, issue Issue) (Pass, error)` — под замком строки
  привязки (`FOR UPDATE`) считает выданные за 24 ч и отвечает `ErrPassLimit{RetryAfter}`; `PassByToken`;
  `ClaimPass(ctx, id string, identity, keyHash []byte, name string) (bool, error)` (`WHERE claimed_at IS NULL AND
  ended_at IS NULL AND expires_at > now()`); `PassEntered(ctx, id string, at time.Time) error` — первый удачный вход
  (пишется один раз); `EndPass(ctx, id, reason string) (Pass, bool, error)`;
  `EndBindingPasses(ctx, bindingID int64, reason string) error`; `Passes(ctx, bindingID, userID int64, all bool)
  ([]Pass, error)` — не законченные, до 50; `PrunePasses`. `Erase` в своей транзакции: не забранные пропуска
  человека — `erased`, `inviter` у всех его пропусков — пусто.
- Отказы: `TG_PASS_UNKNOWN` 404, `TG_PASS_USED` 410, `TG_PASS_EXPIRED` 410, `TG_MEETING_IDLE` 409.
- `POST app/passes` (сессия места; участник — членство из кэша; у места есть встреча) → `{id, url:
  "https://cord.online/g#<пропуск>", expiresAt}`; `inviter` — `participantName` выдавшего; суточный предел — `429`
  с `Retry-After` (не больше часа).
- `GET app/passes` → `{passes: [{id, state: "waiting" | "used", guest, inviter, mine, expiresAt}], left: {mine,
  meeting}}` — участнику свои, админу беседы — все.
- `DELETE app/passes/{id}` → `204`: выдавший или админ беседы (мимо кэша); чужая встреча или нет такого — `404
  TG_PASS_UNKNOWN`; забранный — `core.Forget(личность гостя)` (не ответило — `503 TG_OFF`, пропуск не тронут),
  затем `EndPass(revoked)`; уже законченный — `204`.
- `POST passes/look` `{pass, key?}` (без опознания) → `{inviter, title, claimed}`; забран и ключ не тот — `410
  TG_PASS_USED` **без названия**; закончен или истёк — `410 TG_PASS_EXPIRED`; нет — `404 TG_PASS_UNKNOWN`. Не
  забирает.
- `POST passes/enter` `{pass, name, key, leave?}` → `200` — `Admission` ядра как есть. Порядок: адрес от шлюза
  (`TG_OFF`) → гости не выключены → предел адреса → тело (`name` 1…40 знаков UTF-16, `key` — 43 знака base64url,
  иначе `400`) → пропуск → привязка
  действует (иначе `EndPass(unbound)`, `TG_PASS_EXPIRED`) → забран: ключ сходится, иначе `TG_PASS_USED`; не забран:
  снимок ядра (`Presence.Fresh`) — встреча не идёт → `409 TG_MEETING_IDLE` без забора; `ClaimPass` (опередили —
  `TG_PASS_USED`) → ядро (`…/guest`, `invitedBy = inviter`, `enteredAt` — из `entered_at`, если он есть). Ответы
  ядра: удача — `PassEntered` и `Admission` гостю; `GUEST_PASS_ENDED` — `EndPass(closed)`, `TG_PASS_EXPIRED`;
  `GUEST_MEETING_CLOSED` — `TG_MEETING_IDLE` (пропуск остаётся за этим устройством); `ROOM_NOT_FOUND` — привязка
  снята, `TG_PASS_EXPIRED`; отказ имени и `ALREADY_IN_MEETING` — как у входа.
- `Unbound` (задача 4) зовёт `EndBindingPasses(binding, unbound)`. `TELEGRAM_GUESTS_OFF`: выдача и вход гостя —
  `503 TG_OFF`; отзыв работает.

- [ ] **Step 1: Тесты**: `passes_test.go` (store) — `TestIssuePassDayLimits` (11-й участника, 51-й встречи),
  `TestPassDayLimitsSurviveRestart` (Review Focus 5: новый `Store` над той же базой), `TestClaimPassOnce`,
  `TestEraseEndsUnclaimedAndDropsInviter`; `passes_test.go` (api) — `TestIssuePassMemberOnly`,
  `TestIssuePassNoMeeting`, `TestPassLookDoesNotClaim` (Review Focus 4: десять `look` — пропуск не забран),
  `TestPassEnterClaimsAndAdmits` (ядру — `invitedBy`, без `enteredAt`; в учёте — хэш ключа, а не ключ),
  `TestPassEnterRetryAfterLostAnswer` (тот же ключ второй раз — вход, а не `TG_PASS_USED`),
  `TestPassSecondDeviceRefused` (Review Focus 4: без ключа и с чужим — `TG_PASS_USED`, названия нет),
  `TestPassReenterSameDevice` (ядру — `enteredAt` первого входа), `TestPassExpiredUnclaimed` (24 ч),
  `TestPassMeetingIdle` (не
  забран), `TestPassEndsWhenCoreSaysEnded`, `TestPassRevokeKicksGuest` (Review Focus 4: `forget`, затем `204`;
  повторный вход — `TG_PASS_EXPIRED`), `TestPassRevokeByAdminAndStranger`, `TestUnbindEndsPasses`,
  `TestGuestsOffSwitch` (Review Focus 5), `TestPassMissCountsAgainstAddress`, `TestNoSecretsInLog` — ни пропуска, ни
  ключа гостя, ни имени гостя; `TestRefusalsAreTheContract` — 18 отказов.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS, `-race`; `errors_registry.py`.
- [ ] **Step 5: Commit** — «Telegram: гостевые пропуски — выдача, забор первым устройством, отзыв».

### Task 11: Веб — гость во встрече, страница пропуска, «Пригласить гостя» (Opus)

**Files:**
- Create: `web/src/guest/GuestPage.tsx`, `guest/guest-api.ts`, `guest/guest.css`, `guest/Ticket.tsx`, тесты рядом;
  `web/src/telegram/bind/InviteGuest.tsx` (+ тест)
- Modify: `web/src/App.tsx` (:438 — путь `/g`), `web/src/ui/person-via.tsx`, `person-via.css`, `Sidebar.tsx`
  (:291, строка участника), `web/src/core/meeting.ts` (`TelegramMeeting`), `web/src/telegram/api.ts`,
  `web/src/telegram/bind/PlaceSheet.tsx`, `web/src/i18n/locales/*.json`, `web/scripts/meeting-shots.mjs`

**Interfaces:**
- `PersonVia`: `via === 'guest'` — на лице нейтральный кружок (`--surface-3`, знак цветом текста) со значком
  `Ticket`, в подписи плитки — тот же знак; имя — `meeting.via.guest` («Гость»). В списке людей у гостя вторая
  строка `meeting.guest.invitedBy` («гость · приглашает {{name}}»; без `invitedBy` — «гость»), обрезается
  многоточием.
- `Ticket({ lead, aside, children })` — карточка-билет (вырезы — `radial-gradient` в `mask`, пунктир отрыва —
  `border-left: dashed`), общая для листа и страницы.
- `guest-api.ts`: `look(pass, key?)`, `enter(pass, name, key, leave?)`; ключ гостя — 32 байта
  `crypto.getRandomValues` в base64url, заводится до первого `enter` и лежит в `localStorage`
  `cord.guest.<первые 8 знаков SHA-256 пропуска>` (хранилище недоступно — ключ живёт в памяти страницы); пропуск
  читается из `location.hash`, в запросах — только в теле.
- `GuestPage` (`/g`, ленивый чанк): нет фрагмента — «Ссылка неполная»; `look` → билет «{{inviter}} приглашает вас
  во встречу „{{title}}“», поле имени (≤ 40), «Войти гостем» → `MeetingView` со встречей в режиме
  `{mode: 'telegram', guest: true, rejoin}` (возврат — снова `enter` с ключом); отказы — экраном с текстом по коду;
  `ALREADY_IN_MEETING` — «Выйти оттуда и войти сюда». Гостю не показываются «Встреча беседы» и «Пригласить гостя».
- `TelegramMeeting.guests?: { open(): void }`; `TelegramApi`: `issuePass()`, `passes()`, `revokePass(id)`.
  `InviteGuest` (лист из «Встречи беседы» и кнопка «Пригласить гостя» в списке людей встречи беседы): билет с
  только что выданной ссылкой, «Поделиться» (`navigator.share`, иначе скрыта) и «Скопировать ссылку», остаток «из
  10», список пропусков с «Отозвать» (подтверждение с именем гостя).

- [ ] **Step 1: Тесты**: `person-via.test.tsx` — «guest на лице — кружок „Гость“», случай `['guest']` из «ничего»
  убрать; «вторая строка гостя с именем и без»; «у человека Telegram второй строки нет»; `GuestPage` — «без
  фрагмента — „Ссылка неполная“, запросов нет», «`look` не шлёт пропуск в адресе», «ключ заведён и сохранён до
  первого `enter`, при возврате уходит тот же», «`TG_PASS_USED` — экран без названия
  встречи», «`TG_MEETING_IDLE` — „Проверить снова“»; `InviteGuest` — «выдача показывает билет и ссылку с `#`»,
  «предел — текст с остатком 0», «„Отозвать“ после подтверждения убирает строку»; «гостю лист и кнопка недоступны».
- [ ] **Step 2:** FAIL. **Step 3:** реализовать по «Облику экранов». **Step 4:** PASS; `tsc -b`, i18n, контраст,
  `vite build`; сцены: `guest-page`, `guest-used`, `invite-guest`, `people-guest` (390 и 320, ночь и день).
- [ ] **Step 5: Commit** — «Веб: гость по пропуску — страница входа, билет, пометка во встрече».

### Task 12: Документы, кадры, выкатка 4б-2 и живая проверка (контролёр)

- [ ] `contracts/telegram.md` (§3 — пропуски, §4 — четыре отказа, §5, §7 — дверь гостя, §8 — гость в ядре, §9),
  README службы (раздел «Гостевые пропуски», `0011`, `TELEGRAM_GUESTS_OFF`, откат), `docs/architecture/
  data-retention.md` (пропуски — 30 суток после конца; имя гостя и пригласившего), `backlog/OWNER-ACTIONS.md`.
- [ ] Прогоны и кадры — как в задаче 8; шлюз — случаи `passes/look`, `passes/enter`, `/g` (отдаёт `index.html`);
  итоговая проверка (Fable), волна правок, слияние.
- [ ] Выкатка и живая проверка — волна 2; журнал дополнить; память и журналы исполнения обновить.

---

## Порядок выкатки и отката

**Обе волны** (из `/opt/ModernStreamingSystem`, только при `backlog/bin/active-meetings.sh` = 0):

1. Метки отката: `TAG=cord-rollback-$(date +%Y%m%d-%H%M%S)`; `docker tag modern-streaming-$s:latest $TAG-$s:latest`
   для `core`, `gateway`, `telegram`.
2. Волна 1, до выкатки: `SELECT count(*) FROM (SELECT 1 FROM telegram.bindings WHERE revoked_at IS NULL GROUP BY
   room_id HAVING count(*) > 1) d` — 0 (иначе индекс `bindings_one_place` не встанет и служба не запустится).
3. `backlog/bin/deploy.sh core`, затем `backlog/bin/deploy.sh telegram gateway`. Миграции службы — `0010` (волна 1),
   `0011` (волна 2); Flyway — без изменений. Новые переменные необязательны.
4. Без Telegram, волна 1: служба здорова, миграции — до 10; `GET /api/v1/telegram/catalog` — `ready: true`; `POST
   /internal/telegram/rooms/<uuid>/owner` на ядро с одним секретом шлюза — 403; `POST
   /api/v1/telegram/rooms/<uuid>/codes` без пропуска — отказ; в журнале службы строка сверки флагов без ошибок;
   `node scripts/smoke.mjs` — PASS; обычная встреча в браузере — приглашение и код на месте. Волна 2: миграции — до
   11; `POST /api/v1/telegram/passes/look` с выдуманным пропуском — `404 TG_PASS_UNKNOWN`;
   `https://cord.online/g` — 200.
5. Владелец, волна 1 (в `OWNER-ACTIONS.md`): создать встречу в браузере → «Telegram» → «Получить код» → привязать
   вводом кода на ПК, сканером на телефоне, камерой телефона с выбором беседы и ссылкой «Добавить Cord в группу»;
   встреча называется как беседа, код встречи посторонних не пускает, создатель в браузере входит как раньше; «Это
   я» → вход из Telegram организатором, окно браузера — «сеанс заменён», возврат из избранного; «Отвязать» из Cord и
   из Mini App — дверь «Встречи пока нет», прежнее название вернулось; «Сменить встречу»; удалить дверь руками →
   «Вернуть кнопку в беседу»; форум: «Темы», «Новая тема со встречей», переименовать тему без встречи — текст двери
   меняется; удалить бота из беседы — привязка снята. Волна 2: «Пригласить гостя» → ссылка в «Избранное» Telegram →
   открыть в браузере без Telegram → войти; **ссылка с `#` дошла целиком на iPhone, Android и Desktop** (Р12);
   вторым устройством — «Пропуск уже использован»; гость в списке — билет и «гость · приглашает …»; «Отозвать» —
   гость вышел; все вышли на минуту и вернулись — пропуск гостя погас.
6. За сутки в журнале службы и ядра нет кодов, пропусков, ключей гостей и пропусков комнат; пределы видны только
   первым отказом подряд.

**Откат** (без идущих встреч; `docker tag $TAG-<служба>:latest modern-streaming-<служба>:latest`, затем `docker
compose up -d --no-deps <служба>`). Быстрее отката — переключатели: `TELEGRAM_BIND_OFF=true` или
`TELEGRAM_GUESTS_OFF=true` в `.local/telegram-online.env` и пересоздание контейнера `telegram`.

- **Веб:** прежний веб не знает панели (карточка «Скоро»), поля `link` и страницы `/g` (откроется главная); гостя
  рисует без значка и второй строки. Привязанные встречи работают.
- **Служба:** `0010` и `0011` остаются. Прежняя служба привязки `code` читает как обычные (вход и название
  работают), прежнее название при её отвязках не возвращается (их у неё нет), привязки при уходе бота не снимает,
  флаги не сверяет — после возврата нового образа первая же сверка догоняет. Пропуска прежняя служба не знает:
  гости, что сидят, досиживают; ссылки отвечают 404.
- **Ядро:** прежний образ не знает дверей `owner`, `host`, `unhost`, `guest` (404 без кода — служба отвечает
  `TG_OFF`: кода не выдать, гостю не войти); флаги привязанных встреч он хранит и держит; `closedWith` при снятии
  флага не обнуляет и `room.changed` не шлёт — участники увидят снятие замка названия после перезагрузки снимка;
  `invitedBy` он стирает при записи комнаты (вернётся со следующим входом гостя). Перед откатом ядра ниже шага 3 —
  по-прежнему раздел README «Откат ядра на образ до шага 3».
- Код — `git revert` коммитов задачи в своём worktree и обычная выкатка. Данных не удалять.

**Шагам 6 и 8 на заметку:** личность теперь бывает у создателя обычной встречи Cord («Это я») — вход на сайте
(шаг 6) опирается на тот же `linkIdentity` и на то, что забывание гасит пропуск; предел «одна встреча — одно место»
снимается индексом `bindings_one_place` и правилом названия; факты привязки, отвязки (причины этого плана) и пропуска
(выдан, забран, отозван, истёк) для `insight` — шаг 8: учёт уже хранит способ, причину и времена.
