# Telegram, шаг 5: хаб Mini App (Главная, Друзья, Магазин, Профиль) — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mini App, открытый из лички бота или его профиля (без места в `start_param`), становится хабом с нижней
навигацией: «Главная» (сейчас идут + мои беседы и темы), «Друзья», «Магазин» («Скоро»), «Профиль» (аватар, имя, номер
Cord, «Невидимка», поддержка, «Удалить мои данные» с отзывом личности и сессий).

**Architecture:** «Кто сейчас сидит» служба не хранит, а спрашивает у ядра снимком по встречам мест
(`POST /internal/telegram/presence`: по строкам `room_identities` ядро называет хэши личностей сидящих) и держит ответ
в памяти 5 с; «с кем я был» служба записывает сама в момент входа — пара «вошедший + каждый, кто уже сидит» в таблицу
`friends`. Хаб — одна ручка `GET app/hub` (сейчас идут, места, друзья), профиль — `GET/PATCH/DELETE app/me`; вход из
хаба — прежняя дверь: `app/place` принимает место и перевыпускает сессию на него. Отзыв — время, а не счётчик: строка
`revocations` гасит сессии и `initData`, выданные до удаления данных; ядро по `identities/forget` выводит человека из
встреч и отвязывает личность. Картинки людей, бесед и эмодзи тем — хранилище шага 4а (`telegram.media`). Веб —
каталог `web/src/telegram/hub/` с плавающей панелью вкладок.

**Tech Stack:** Go 1.26.12 (служба), Java 25 / Spring (ядро), React 19 / TS, `@tma.js/sdk` 3.3.0,
`@tanstack/react-query` 5 (веб), Postgres 18 (схема `telegram`).

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§2 анти-цели, §5, §7.8, §7.10 «Удалить мои
данные», §8, §9 «Данные людей», §11). Бриф шага — `/opt/cord-ops/ledgers/2026-12-12-telegram-step5/brief-plan.md`;
отзыв сессий — находка SEC-008 (`/opt/cord-ops/ledgers/2026-12-12-telegram-audit/triage.md`). Шаг 4а —
`docs/superpowers/plans/2026-12-12-telegram-step4a-look.md` (раздел «Для шага 5»): он исполняется и выкатывается
раньше. Строки кода в плане — по `main` f26f1f46, **до шага 4а**; после него сверяться с кодом.

**Вне объёма:** избранное в хабе (слово владельца); магазин по существу; вход на сайте и полки (шаг 6); привязка
существующих встреч, гостевые пропуски, отвязка, «Темы» (шаг 4б); факты `insight` и экран пульта (шаг 8) — этот шаг в
`insight` не пишет ничего; своё имя во встречах (имя — из Telegram); «убрать из друзей»; добыча картинок из Telegram
и пометка «Telegram» (шаг 4а).

## Global Constraints

- Ограничения шагов 1–4а действуют целиком (Global Constraints планов `2026-12-12-telegram-step3-1-hardening.md` и
  `2026-12-12-telegram-step4a-look.md`): по-русски; секреты, `initData`, сессия, личность, её хэш, пропуск и ключ
  картинки — не в журнале и не в выводе команд; номера людей не в репозитории; применённые миграции (Flyway
  `V1`–`V21`, службы `0001`–`0008`) не править.
- Автор коммитов — `Claude <noreply@anthropic.com>`; в конце сообщения — строка `Co-Authored-By` той модели, что
  исполняет задачу. GitHub заблокирован: worktree — от локального `main` после слияния шага 4а, push нет, CI нет —
  полные прогоны здесь.
- Не более двух субагентов сразу. Задачи 1, 4, 5, 6 (доступ и приватность) — Fable; 2, 3, 7–10 — Opus.
- Ядро — по скиллу `cord-server-tests`: Maven в контейнере, `fmt:format` перед тестами, перед слиянием — полный
  `fmt:check verify` с Testcontainers (в фоне, ~35 мин). Миграции Flyway шагу не нужны. Внутренние двери
  `/internal/telegram/*` в `contracts/openapi.json` не входят; если генератор всё же покажет разницу — только
  `backlog/bin/gen-contracts.sh`.
- Служба — образом Go из её `Dockerfile` с одноразовой Postgres (команда — README службы, «Проверка»): `gofmt`,
  `go vet`, `go test ./...`, `go test -race ./...`. Тесты не ходят в сеть: Bot API и ядро — подменные. Новых модулей
  в `go.mod` нет. Реестр ошибок — `python3 scripts/errors_registry.py --check`: новых отказов `TG_*` шаг не вводит.
- Миграция службы — `0009_hub.sql` (после `0008_media.sql` шага 4а; занят номер — следующий свободный). Только
  добавляет; работает при двух службах разом (`TestTwoMigratorsAtOnce`).
- Наружу (ответы `app/hub`, `app/me`, журнал) не выходят: номера людей Telegram, личность и её хэш, номера встреч
  ядра. В журнале хаба — действие, код отказа, номер места; удачный опрос хаба пишется уровнем Debug (он идёт каждые
  15 с).
- Тексты веба — каталог i18n, 8 языков в том же изменении (скилл `cord-i18n`, глоссарий `web/src/i18n/GLOSSARY.md`);
  экраны — скилл `frontend-design` от раздела «Облик экранов» этого плана; Superdesign не использовать (вход в аккаунт
  и выгрузка закрытого кода); кадры — `web/scripts/tg-shots.mjs` (ночь/день, 390 и 320 px), скилл `cord-verify-ui`.
- CSP Mini App не меняется: картинки — только со своего домена (`/api/v1/telegram/media/…`) и `data:`; шрифт — Inter
  Variable из бандла; скриптов и шрифтов со стороны нет.
- Членство в беседе — допуск мимо лобби; «никто» не кэшируется; Mini App не шлёт `X-Cord-Profile`; микрофон и камера
  при входе выключены; кодеки не трогать.
- К продукту и Telegram исполнители задач 1–9 не ходят; выкатка — только задача 10, без идущих встреч
  (`backlog/bin/active-meetings.sh`).

## Review Focus

1. **Человека исключили из беседы, а хаб у него открыт (или он откроет его завтра).** Он не должен видеть, кто сидит
   во встречах этой беседы, дольше 6 часов после последнего подтверждённого членства, беседа пропадает из его хаба при
   первом же отказе Telegram, войти он не может — тесты в задаче 5 (`TestHubHidesPresenceWithoutFreshMembership`,
   `TestHubDropsChatOfNonMember`) и задаче 4 (`TestPlaceNotMemberDropsVisits`).
2. **«Невидимка» сидит во встрече.** Её нет среди лиц, она не входит в число, у друзей нет её «где сейчас» и «Зайти»;
   встреча, где сидят одни «Невидимки», не показывается идущей; в самой встрече её видно — тесты в задаче 5
   (`TestHubHidesInvisible`, `TestHubMeetingOfInvisiblesIsNotLive`).
3. **«Удалить мои данные», а Mini App открыт на втором устройстве (или сессию украли).** Прежняя сессия и прежний
   `initData` больше не принимаются нигде; человек из встречи выходит; открыв Cord заново, он новый: без друзей, бесед
   и «Невидимки» — тесты в задаче 1 (`forgetIdentityLeavesMeetingsAndUnlinks`), задаче 4
   (`TestRevokedSessionIsRefusedEverywhere`, `TestInitDataOlderThanRevocationIsRefused`) и задаче 6
   (`TestEraseThenReopenIsNewPerson`).
4. **Хаб открыт часами; ядро перезапускается или сеть моргнула.** Опрос, который не удался, не стирает список и не
   показывает экран отказа; без ядра хаб отвечает беседами без «Сейчас идут», а не `TG_OFF`; сессия кончилась и
   `initData` устарел — экран «Сеанс закончился», а не вечная загрузка — тесты в задаче 5 (`TestHubWithoutCore`) и
   задаче 8 («опрос упал — список прежний», «`TG_SESSION` — экран „Сеанс закончился“»).
5. **Телефон 320 px, полный экран Telegram, длинные названия, восемь языков.** Панель вкладок не ложится на содержимое
   и жестовую полосу, первый ряд — не под кнопками Telegram, названия режутся многоточием, горизонтальной прокрутки
   нет — тест в задаче 7 («отступы панели и содержимого — из `--cord-inset-*`») и отчёт кадров задачи 10
   (`overflowX == 0` у каждой сцены хаба на 320 и 390, ночь и день, `ru` и `de`).

## Нужно от шага 4а

Сверено с планом 4а (`2026-12-12-telegram-step4a-look.md`, раздел «Для шага 5», задачи 1, 3–5, 7–8) в том виде, в
каком он лежит рядом; если его исполнение разойдётся с планом, исполнитель шага 5 берёт имена из кода, смысл тот же.

| Что берёт хаб | Из плана 4а | Как использует шаг 5 |
| --- | --- | --- |
| Хранилище | `telegram.media (key, kind, ref, stamp, content_type, bytes, …)`, `0008_media.sql`; действующая картинка — одна на (`kind`, `ref`) | читает действующие картинки людей, бесед и эмодзи соединением в своих выборках (без Telegram) |
| Адрес | `GET /api/v1/telegram/media/<ключ 22 знака>`, `api.MediaPath(key)`; в ответах — путь или `null` | поля `avatar`, `picture`, `emoji` ответов `app/hub` и `app/me` |
| Запись | `PutMedia(ctx, Media{Kind, Ref, Stamp, ContentType, Bytes})`, `DropMedia`, `EraseMedia`, `PhotoChecked`, `PersonPicture` | свой аватар — `PutMedia` с `kind = person` и `stamp` с началом `own:`; вернуть фото Telegram — `DropMedia` + `PhotoChecked(userID, time.Time{})`; удаление данных — `EraseMedia` |
| Свежесть фото | `pictures.Person(ctx, userID) string` — ключ действующей картинки; при `own:` Telegram не спрашивается; `pictures.Sniff` | зовётся и в сессии хаба (человек открыл Cord); `Sniff` проверяет свой аватар |
| Аватар во встрече | вход службой шлёт ядру путь из `pictures.Person` (`Participant.avatar` — путь службы) | свой аватар попадает во встречу сам, без правок входа |
| Сессия | `user: {name, language, avatar}`, `place: {id, chatTitle, topicName, topic, picture, emoji}` | места хаба — те же поля плюс `color`, `meeting`, `openedAt` |
| Веб | `avatarSource` и `Avatar` (`ui/primitives`) принимают путь службы и падают в букву; `PlaceMark` (`telegram/Place.tsx`) — кружок места с картинкой и эмодзи | лица хаба — `Avatar`; знак места — кружок из `PlaceMark`, вынесенный в `PlaceSign` (задача 8) |
| Название | встреча беседы называется как тема или беседа и не правится | карточка хаба называет место, а не встречу; строка §7.8 «своё название от создателя — главнее» отменена там же |

Чего в плане 4а нет и что шаг 5 делает сам: запись человека в учёт при открытии не дверью (задача 4); кружок цвета
темы с буквой, когда у темы нет эмодзи (задача 8); картинка крупнее 192 px из `AvatarCropper` (задача 9). **Одна
правка раздела «Для шага 5» плана 4а:** картинка человека бывает не только `image/jpeg` — свой аватар приходит
`image/webp`, `image/jpeg` или `image/png` (таблица 4а это уже допускает).

**Прямо:** «Главная» получается такой, как в §7.8: фото бесед и эмодзи тем план 4а берёт (его задача 5). Если его
живая проверка покажет, что миниатюры эмодзи тем непригодны, или эта задача из 4а выпадет, хаб от этого не ломается:
`picture` и `emoji` в ответе — `null`, знак места — кружок с буквой, у темы — кружок её цвета; вёрстка та же, и
картинки появятся без новой выкатки веба.

## Данные и приватность

- **Кто сейчас сидит** — ядро, снимком по запросу службы (задача 1): по встрече — состояние, число людей на связи и
  хэши личностей сидящих (из `room_identities`). Служба сопоставляет хэш с человеком по `people.identity_hash`.
  Событий «вошёл / вышел» ядро службе не шлёт.
- **С кем я был** — служба, в момент входа через неё (`app/enter`, создание): свежий снимок встречи → пары
  «вошедший — каждый сидящий или входящий» в `friends` (две строки на пару). Любые двое, кто пересёкся во встрече,
  получают пару: второй из них входил, когда первый уже сидел.
- **«Невидимка»** — `people.invisible`: человека нет в лицах и числе «Сейчас идут» и в «где сейчас» у друзей; в
  списках друзей он остаётся, друзей получает, во встрече виден.
- **Чьи встречи я вижу идущими** — встречи мест тех бесед, где я открывал Cord (`visits`), и только пока членство
  подтверждалось не раньше 6 часов назад (`visits.member_at`; подтверждают дверь, `app/place` и сам хаб).
- **Пределы:** 40 бесед и 200 мест на ответ хаба, 100 встреч на снимок ядра, 12 идущих встреч и 5 лиц на каждую, 200
  друзей в ответе и 500 в учёте на человека, встреча больше 30 сидящих друзей не заводит; опрос хаба — 120 за 10
  минут на человека; правки профиля — 20 за 10 минут, смена аватара — 10 в час, удаление данных — 3 в час.
- **Что хранится:** имя, @username, язык, картинка, «Невидимка», номер Cord, посещения, друзья — пока человек не
  удалил данные. После удаления остаётся строка `revocations` (HMAC номера человека и время, 8 суток) и его номер в
  `bindings.bound_by` / `chats.added_by` без имени (spec §7.10).

## Облик экранов

Скилл `frontend-design`, от текущего облика Mini App (`telegram.css`, `Screen`, тема Telegram из `theme.ts`). Образец
строения — полноэкранный @wallet (`/opt/assets/photo_2026-12-08_15-49-47.jpg`): содержимое под плавающими кнопками
Telegram, внизу плавающая панель. Облик свой: графит и синий Cord, Inter Variable, ничего от Cardbox.

**Предмет.** Cord — разговор голосом и видео, который живёт в беседе Telegram. Хаб отвечает на один вопрос: «где
сейчас мои люди и куда зайти». Самое характерное в мире Cord — лица в зелёном кольце голоса (`--voice`, плитка
участника). Оно и есть главный знак хаба: карточка идущей встречи показывает лица сидящих в кольце «идёт». Всё
остальное — тихие списки, как в самом Telegram.

**Токены** (новых цветов нет — только `styles/tokens.css` и то, что `theme.ts` взял у Telegram):

| Роль | Токен | Тёмная по умолчанию |
| --- | --- | --- |
| фон | `--bg` (фон Telegram) | `#111419` |
| карточка, группа строк, панель вкладок | `--surface-1` | `#1a1f28` |
| текст / второй план | `--text` / `--muted` | `#eef0f4` / `#939daf` |
| действие | `--accent-fill` + `--on-accent` (кнопка Telegram, если контрастна) | `#3564f3` |
| «идёт»: точка и кольцо лиц | `--success` | `#4fd48a` (светлая — `#176c3e`) |
| опасное | `--danger` | `#ff8a8f` |

Число сидящих пишется цветом `--text`, а не зелёным: `--success` на чужой теме Telegram контраст текста не обещает,
точке и кольцу хватает 3:1.

**Шрифт.** Одна гарнитура — Inter Variable. Название идущей встречи — `--text-xl` (24), `--weight-semibold`,
`--tracking-display`; заголовки разделов — `--text-lg` (20), semibold; строка — `--text-md` (16) semibold и
`--text-sm` (13) `--muted`; подписи вкладок — `--text-xs` (12) medium; числа — `font-variant-numeric: tabular-nums`.
Всё по левому краю, по центру — только шапка профиля и пустые состояния. Прописных подписей и «надзаголовков» нет; у
вкладки нет заголовка страницы — её называет панель.

**Строение.** Колонка `min(100%, 480px)` по центру (Desktop и Web — окно шире телефона), поля `--space-4` + зоны.
Верх — `--cord-inset-top` + `--space-3`: в полном экране первый ряд встаёт под кнопки Telegram. Между кнопками
Telegram, в их ряду, — знак Cord (`CordMark`, 22 px, `aria-hidden`), только при `data-telegram-fullscreen="true"`;
вне полного экрана шапку с именем бота рисует сам Telegram, и знака нет.

```
Главная                              Друзья                       Профиль
┌────────────────────────────┐      ┌──────────────────────┐     ┌──────────────────────┐
│ [✕ Закрыть]   ⫽   [⌄  ⋯]   │      │ Сейчас во встречах   │     │        ( фото 96 )✎  │
│                            │      │ (И) Иван Петров      │     │      Иван Петров     │
│ Сейчас идут                │      │     ● в DOTA · Игры  │     │    #CORD-51971  ⧉    │
│ ╭────────────────────────╮ │      │              [Зайти] │     │ ╭──────────────────╮ │
│ │ (◉)(◉)(◉)(◉) +2   ● 6  │ │      │ ──────────────────── │     │ │ Имя во встречах  │ │
│ │ DOTA                   │ │      │ Все                  │     │ │       Иван Петров│ │
│ │ Игры по вечерам        │ │      │ (М) Маша             │     │ │ Берётся из Tele… │ │
│ │ [        Войти       ] │ │      │ (О) Олег             │     │ │──────────────────│ │
│ ╰────────────────────────╯ │      └──────────────────────┘     │ │ Невидимка   (◯ ) │ │
│ ╭────────────────────────╮ │                                   │ ╰──────────────────╯ │
│ │(С) Север      (◉)(◉) 2 │ │      Магазин                      │ ╭──────────────────╮ │
│ ╰────────────────────────╯ │      ┌──────────────────────┐     │ │ Поддержка      › │ │
│ Мои беседы                 │      │         (🛍)          │     │ ╰──────────────────╯ │
│ ╭────────────────────────╮ │      │       Магазин        │     │  Удалить мои данные  │
│ │(Ф🎮) DOTA          ● 6 │ │      │   Скоро откроется.   │     └──────────────────────┘
│ │      Игры по вечерам   │ │      └──────────────────────┘
│ │(С)  Север    встречи…  │ │
│ ╰────────────────────────╯ │
│   ╭──────────────────────╮ │
│   │ ⌂     ☺     ▢     ◯  │ │  ← плавающая панель вкладок
│   ╰──────────────────────╯ │
└────────────────────────────┘
```

- **Панель вкладок** (`nav`, `aria-label` — «Разделы Cord»): плавает над нижней зоной — `bottom:
  calc(var(--cord-inset-bottom) + var(--space-3))`, ширина `min(100% − 32px, 360px)`, высота 64, `--radius-full`, фон
  `color-mix(in srgb, var(--surface-1) 78%, transparent)` с `backdrop-filter: blur(16px) saturate(1.4)`, волосок
  `--line`, тень `--shadow-3`. Четыре кнопки поровну: значок lucide 24 (`House`, `Users`, `ShoppingBag`,
  `CircleUser`) и подпись; активная — `--text` и плашка `--surface-3` под ней, плашка переезжает за `--motion-base`
  (`prefers-reduced-motion` — сразу); прочие — `--muted`. `aria-current="page"` у активной, цель нажатия ≥ 44 px,
  видимый фокус с клавиатуры. Содержимое прокручивается под панелью; нижнее поле списка — 64 + зона + `--space-10`.
- **Карточка идущей встречи** (первая — самая людная): `--surface-1`, `--radius-6`, поле `--space-5`. Ряд лиц — до
  пяти кружков 40 px внахлёст на 10 px, у каждого кольцо: `box-shadow: 0 0 0 2px var(--surface-1), 0 0 0 4px
  var(--success)`; остальные — кружок «+N» (`--surface-2`). Справа — точка «идёт» 8 px (`--success`, дышит:
  прозрачность 1 → 0,45 за 2,4 с; при `prefers-reduced-motion` стоит) и число. Ниже — название места (2 строки, дальше
  многоточие), беседа темы (`--muted`, 1 строка) и кнопка «Войти» (`Button primary lg`, во всю ширину). Карточка —
  `article`, нажимается кнопка. Вторая и следующие идущие встречи — строки в одной группе под карточкой: знак места,
  название, справа до трёх лиц 24 px в том же кольце и число; нажимается вся строка.
- **Строка места** (в группе `--surface-1`, `--radius-5`, волоски `--line` от начала текста): знак 48 px — фото беседы
  или кружок с буквой (пять пар `--avatar-N-*`, как `Avatar`); у темы поверх знака справа внизу значок 22 px с
  обводкой 2 px цвета группы — эмодзи темы или кружок цвета темы Telegram с её буквой (тёмная буква `#0a0c11`: к шести
  цветам тем Telegram контраст ≥ 7:1). Название темы (или беседы) — крупно, беседа — мелко. Справа: идёт — точка и
  число; встречи нет — «Встречи пока нет» (`--muted`); иначе пусто. Тема без известного имени — «Тема».
- **Друзья:** строка 60 px — лицо 44 px (фото или буква на цвете), имя; у тех, кто во встрече и не «Невидимка», —
  вторая строка «в DOTA · Игры по вечерам» с точкой «идёт» и кнопка «Зайти» (`Button secondary sm`, `aria-label` —
  «Зайти к {{name}}»). Сначала те, кто во встречах; заголовки «Сейчас во встречах» и «Все» — только когда есть обе
  части.
- **Профиль:** шапка по центру — фото 96 px, за шапкой — размытое пятно того же фото (`filter: blur(48px)
  saturate(1.3)`, прозрачность 0,35, маска вниз в ноль; фото нет — цвет пары буквы) — один личный штрих экрана. На
  фото — кнопка-карандаш 28 px → меню (`Menu`): «Выбрать фото», «Вернуть фото из Telegram» (только при своём). Имя —
  `--text-xl`; номер Cord — `--muted`, tabular, с кнопкой «Скопировать номер Cord». Группа: «Имя во встречах»
  (значение справа, пояснение «Берётся из Telegram») и «Невидимка» (`Switch`, пояснение). Группа: «Поддержка» → лист
  (`Drawer`, высота `85`) с формой обращения. Внизу — «Удалить мои данные» (`Button variant="quiet"`, текст цветом
  `--danger`) → `Dialog` с тем, что сотрётся; в диалоге — `Button variant="danger"` и «Не удалять».
- **Магазин:** одна сцена по центру (как `Screen`): значок `ShoppingBag` в тихом круге, «Магазин», «Скоро откроется.».
  Значка «скоро» на вкладке нет.
- **Пустые состояния** — по центру, без кнопок, которых нет: у «Главной» — как попасть сюда (кнопкой в беседе), у
  «Друзей» — кнопка «К беседам» (переводит на «Главную»).
- **Движение.** Одно своё: дыхание точки «идёт». Остальное отвечает на действие: плашка вкладки, смена вкладки —
  проявление за `--motion-fast` без сдвига, нажатие строки — `--surface-active`. Смена вкладки — `haptic('select')`,
  «Войти» и «Зайти» — `haptic('tap')`. Кнопки «Назад» Telegram на вкладках нет (вкладки равны), на экранах места,
  открытых из хаба, она возвращает в хаб.

**Решение (панель):** плавающая «пилюля» со стеклом, а не полоса во всю ширину — так выглядят нынешние Mini App
(@wallet), и жестовая полоса iPhone остаётся свободной — цена ошибки: на слабом WebView Android размытие может
тормозить прокрутку; тогда `backdrop-filter` снимается одной строкой, фон панели — сплошной `--surface-1`.

**Решение (знак в ряду кнопок Telegram):** только знак без слова, только в полном экране — цена ошибки: Telegram
сменит раскладку своего ряда, и знак окажется под его кнопкой; знак декоративный, убирается одной строкой CSS.

**Решение (идущие встречи столбцом, не каруселью):** все видны сразу, без жеста вбок рядом с жестом «назад» iOS — цена
ошибки: при шести и более идущих встречах «Мои беседы» уезжают ниже экрана.

---

### Task 1: Ядро — кто сидит во встречах мест и «забыть личность»

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/api/TelegramController.java`, `room/Contracts.java` (рядом с
  `Presence` :109), `room/RoomService.java` (рядом с `enterByIdentity` :557, `leaveFor` :1130, `presence` :1478)
- Test: `server/src/test/java/dev/mikki/stream/TelegramRoomsTest.java` (идёт и как `TelegramRoomsPostgresTest`)

**Interfaces:**
- `Contracts.PlacePresence(String roomId, String state, int people, List<String> seated, List<String> joining)`.
  `state` — как у `Contracts.Presence`: `gone` (встречи нет), `closed`, `live` (`people > 0`), `open`. `people` — люди
  (`human()`) в `CONNECTED` или `RECOVERING`. `seated` — `identity_hash` строк `room_identities` этой встречи, чей
  `member_id` — такой участник; `joining` — то же для `JOINING`. У `gone` и `closed` списки пусты.
- `RoomService.identityPresence(List<String> roomIds): List<Contracts.PlacePresence>` — без замка (`read`), по одной
  выборке `room_identities` на встречу; порядок ответа — порядок запроса.
- `TelegramController.PresenceAsk(@NotNull @Size(max = 100) List<@NotNull UUID> rooms)`; `POST
  /internal/telegram/presence` → `List<Contracts.PlacePresence>`.
- `TelegramController.IdentityForget(@NotNull @Pattern(regexp = IDENTITY) String identity)` (`toString` без личности);
  `POST /internal/telegram/identities/forget` → `204`, и когда забывать нечего.
- `RoomService.forgetIdentity(String identityHash): void` (`@Transactional`): общий замок (`rooms.lockGlobal()`), затем
  по строкам `room_identities` этого хэша — замок встречи; участник строки, если занимает место, уходит как по «Выйти»
  (`depart`), `avatar = null`, запись `room.profiles` этого участника убрана, `room.changed`, запись, `RoomChanged`
  (как `leaveFor`); в конце строки хэша удалены.

**Решение (снимок, а не события):** служба спрашивает ядро, когда хаб смотрят, а не ведёт свой учёт сидящих по
событиям ядра — учёт по событиям расходится после перезапуска любой из сторон и требует доставки «ровно один раз» —
цена ошибки: ядро на каждый спрос читает и разбирает запись каждой названной встречи; при тысячах встреч мест под
наблюдением понадобится столбец «на связи» в `rooms` (служба держит ответ 5 с и не спрашивает чаще).

**Решение (хэши только личностей):** в ответе — хэши из `room_identities`, а не `room.profiles`: хэши профилей
устройств (создатель привязанной встречи, гость — шаг 4б) службе не уходят; такие люди входят в `people` без лица —
цена ошибки: нет.

**Решение (общий замок у `forgetIdentity`):** вход берёт общий замок, затем встречу, затем чужие встречи (`leaveFor`);
забывание без общего замка могло бы встать с ним крест-накрест — цена ошибки: удаление данных ждёт идущий вход (доли
секунды).

**Решение (что остаётся в ядре):** строка участника остаётся со статусом `LEFT` и именем — как у любого ушедшего;
его сообщения живут срок содержимого. Пропуск такого участника бесполезен только потому, что личности до шага 4б есть
лишь у встреч, закрытых местом (`reader`, `placeGate`) — цена ошибки: создатель встречи беседы, удаливший данные,
оставляет её без ведущего, пока админ не сменит встречу (шаг 4б); записано в «Шагам на заметку».

- [ ] **Step 1: Тесты** (`TelegramRoomsTest`):
  - `identityHashVector`: `TelegramController.identityHash("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")` равно
    `af3a4a6e368bfbf94261dba894cf1ef0132f7b0aa46f016159c8886f8c1d41ea` (общий образец со службой, задача 2).
  - `presenceNamesSeatedIdentities`: встреча `createAs(me, …)`, создатель `connected`; вторая личность вошла
    (`enterAs`) и ещё `JOINING` → `state == "live"`, `people == 1`, `seated == [hash(me)]`, `joining ==
    [hash(friend)]`; вторая `connected` → `people == 2`, `seated` — оба хэша, `joining` пуст; вторая `leave` → один.
  - `presenceOfQuietRooms`: открытая пустая — `open`, `people == 0`; закрытая — `closed`, списки пусты; случайный UUID
    — `gone`; обычная встреча `host()` с человеком на связи — `live`, `people == 1`, `seated` пуст; порядок ответа —
    порядок запроса.
  - `presenceNeedsServiceKey`: дополнить `identityDoorsNeedServiceKeyBehindGateway` — `POST
    /internal/telegram/presence` и `…/identities/forget` с одним `X-Internal-Secret` → 403; 101 встреча в запросе с
    ключом службы → 400.
  - `forgetIdentityLeavesMeetingsAndUnlinks` (Review Focus 3): личность сидит во встрече А (`connected`) и вышла из Б;
    `rooms.forgetIdentity(hash)` → в А её участник `LEFT`, `generation` вырос, `avatar == null`,
    `storedTree(a).get("profiles")` без него; снимок его пропуском → `403 TELEGRAM_ONLY`; строк `room_identities` с
    этим хэшем — 0 в обеих; `identityPresence([a])` — без него; второй участник А цел.
  - `forgottenIdentityReturnsAsStranger`: после забывания `enterAs(a, me, true)` → 200, новый участник, `owner ==
    false` (хотя встречу создавал он); `rooms.enterByIdentity(…, admit = false, …)` → `403 IDENTITY_UNKNOWN`.
  - `forgetIsIdempotent`: два вызова подряд и вызов для незнакомого хэша — без исключения, комнаты не переписаны.
- [ ] **Step 2:** FAIL (`-Dtest='TelegramRoomsTest'`). **Step 3:** реализовать. **Step 4:** PASS
  `-Dtest='TelegramRooms*Test,RoomServiceTest,ServerAccessTest'`; затем в фоне полный `mvn -B -pl server fmt:check
  verify` — 0 падений, результат в журнал исполнения.
- [ ] **Step 5: Commit** — «Ядро: снимок сидящих во встречах мест и отзыв личности для службы Telegram».

### Task 2: Служба — учёт хаба: миграция и `store`

**Files:**
- Create: `services/telegram/internal/store/migrations/0009_hub.sql`, `internal/store/hub.go`, `hub_test.go`,
  `internal/store/revocations.go`, `revocations_test.go`
- Modify: `internal/store/meetings.go` (`EnsureIdentity` :40-58), `internal/store/visits.go`,
  `internal/keys/keys.go`, `internal/poller/poller.go` (`prune` :333), тесты `meetings_test.go`, `visits_test.go`,
  `keys_test.go`

**Interfaces:**
- Consumes (шаг 4а): таблица `media` (действующая — `replaced_at IS NULL`), `store.MediaMark{Key, Stamp}`.
- `0009_hub.sql` (шапка — что это шаг 5 и ссылка на spec §7.8):
  - `people`: `identity_hash text UNIQUE`, `invisible boolean NOT NULL DEFAULT false`, `cord_no integer UNIQUE CHECK
    (cord_no >= 10000)`; заполнение `identity_hash` у людей с личностью: `encode(sha256(convert_to('identity:' ||
    rtrim(translate(encode(identity, 'base64'), '+/', '-_'), '='), 'UTF8')), 'hex')`.
  - `visits`: `member_at timestamptz` — заполнить `last_at`, затем `NOT NULL DEFAULT now()`.
  - `friends(user_id bigint NOT NULL REFERENCES people (user_id) ON DELETE CASCADE, friend_id bigint NOT NULL
    REFERENCES people (user_id) ON DELETE CASCADE, first_at timestamptz NOT NULL DEFAULT now(), last_at timestamptz
    NOT NULL DEFAULT now(), PRIMARY KEY (user_id, friend_id), CHECK (user_id <> friend_id))`; `CREATE INDEX
    friends_recent ON friends (user_id, last_at DESC)`.
  - `revocations(user_key bytea PRIMARY KEY CHECK (octet_length(user_key) = 32), before timestamptz NOT NULL)`.
- `store.IdentityHash(identity []byte) string` — hex SHA-256 строки `identity:` + base64url без `=`; `EnsureIdentity`
  пишет `identity_hash` при вставке и дописывает пустой при обновлении.
- `Visit` ставит и `member_at = now()`. `ConfirmMember(ctx, userID, chatID int64) error` — `member_at = now()` у всех
  посещений человека в местах беседы. `DropChatVisits(ctx, userID, chatID int64) error` — удалить их.
- `type Profile struct { Person; Invisible bool; CordNo int; Picture MediaMark }`; `Profile(ctx, userID) (Profile,
  bool, error)` — человек с личностью и его действующая картинка; без номера Cord — присвоить: случайный из
  10000–99999, при занятом — ещё раз, после 8 неудач — из 100000–999999.
- `SetInvisible(ctx, userID int64, on bool) error`.
- `type Seated struct { UserID int64; Hash, FirstName, LastName, Picture string; Invisible bool }` (`Picture` — ключ
  действующей картинки или пусто); `PeopleByHash(ctx, hashes []string) ([]Seated, error)`.
- `Met(ctx, userID int64, others []int64) error` — в одной транзакции по две строки на пару (вставка или `last_at =
  now()`); затем у `userID` и у каждого из `others` остаются 500 самых свежих строк. Себя и повторы пропускает.
- `type Friend struct { UserID int64; Hash, FirstName, LastName, Picture string; Invisible bool; LastAt time.Time }`;
  `Friends(ctx, userID int64, limit int) ([]Friend, error)` — по `last_at` убыванию.
- `type HubPlace struct { ID string; ChatID int64; ChatTitle, ChatPicture string; ThreadID int64; TopicName string;
  TopicColor int; TopicEmoji, RoomID string; OpenedAt, MemberAt time.Time }` (`ChatPicture`, `TopicEmoji` — ключи
  картинок или пусто); `HubPlaces(ctx, userID int64) ([]HubPlace, error)`: беседы человека — до 40 бесед `active`, где
  у него есть посещение живого места, по последнему открытию; из них — места, что он открывал, и места с действующей
  привязкой (их он мог и не открывать: `OpenedAt` нулевое); не больше 200 строк, сначала открытые по `last_at`
  убыванию. `MemberAt` — наибольший `member_at` его посещений в этой беседе; `RoomID` — встреча действующей привязки
  или пусто.
- `keys.Revocation = "telegram-revocation"`, `keys.Hub = "telegram-hub"` (ключи только этой службы).
- `Revoke(ctx, userKey []byte, before time.Time) error` (повтор двигает `before` только вперёд); `Revoked(ctx,
  userKey []byte, issued time.Time) (bool, error)` — есть строка с `before >= issued`; `PruneRevocations(ctx, before
  time.Time) error`.
- `Erase(ctx, userID int64, userKey []byte, now time.Time) error` — одной транзакцией: строка отзыва `before = now` и
  удаление человека (каскад уносит посещения и друзей в обе стороны). Человека нет — отзыв всё равно записан.
- `poller.prune` раз в сутки зовёт и `PruneRevocations(now − 8 суток)` (потолок сессии — 7 суток).

**Решение (друзья — две строки на пару):** запрос «мои друзья» — одна выборка по индексу, каскад при удалении любого
из двоих — без кода — цена ошибки: вдвое больше строк (500 друзей — 1000 строк на человека).

**Решение (номер Cord):** `#CORD-` и пять случайных цифр, не по порядку — по номеру не видно, сколько людей и кто
раньше; после удаления данных номер новый — цена ошибки: обращение в поддержку со старым номером после удаления
данных не найдёт человека (так и должно быть).

**Решение (отзыв временем):** не счётчик поколений в `people` (удаление стирает и его), а строка «всё, что выдано до
момента T, недействительно» под HMAC номера человека — номера удалившего данные в базе нет — цена ошибки: при смене
`INTERNAL_SECRET` отзывы теряют силу (сессии при этом гаснут все — ключ подписи тот же секрет).

- [ ] **Step 1: Тесты** (`storetest`, своя база на тест):
  - `TestIdentityHashVector`: `IdentityHash([]byte{0,1,…,31})` — `af3a4a6e…d41ea` (тот же образец, что в ядре);
    `TestMigrationBackfillsIdentityHash`: человек с личностью, заведённый до `0009` (миграции до 8, вставка, затем
    `0009`), получает `identity_hash == IdentityHash(identity)`; без личности — `NULL`.
  - `TestEnsureIdentityWritesHash`; `TestVisitTouchesMemberAt`; `TestConfirmMemberTouchesWholeChat` (два места одной
    беседы обновлены, место другой — нет); `TestDropChatVisits`.
  - `TestProfileAssignsCordNoOnce` (10000 ≤ номер ≤ 99999, второй вызов — тот же); `TestCordNoRetriesWhenTaken`
    (источник случайных чисел подменён: первые два заняты — третий взят); `TestProfileCarriesPicture` (у человека с
    действующей картинкой — её ключ и `stamp`; заменённая не в счёт).
  - `TestMetIsSymmetricAndTouches`; `TestMetSkipsSelfAndDuplicates`; `TestMetKeepsFiveHundred` (501-й друг вытесняет
    самого давнего — у обоих концов); `TestFriendsGoWithPerson` (удалили человека — строк нет ни у него, ни у друзей).
  - `TestHubPlaces`: открытая тема, неоткрытая тема той же беседы с встречей (есть, `OpenedAt` нулевое), неоткрытая
    без встречи (нет), место ушедшее (нет), беседа `left` (нет), место чужой беседы (нет); порядок — по `last_at`;
    у беседы с картинкой и темы с эмодзи — их ключи.
  - `TestRevocation`: `Revoked(key, before − 1 с)` и `Revoked(key, before)` — да; `before + 1 с` — нет; чужой ключ —
    нет; повторный `Revoke` с ранним временем `before` не уменьшает; `PruneRevocations` снимает старые.
  - `TestEraseRemovesPersonAndRevokes` (человек, посещения, друзья — нет; `Revoked` — да; `bindings.bound_by` и
    `chats.added_by` на месте); `TestEraseUnknownPersonStillRevokes`; `TestTwoMigratorsAtOnce` проходит с `0009`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS (команда — README службы, «Проверка»).
- [ ] **Step 5: Commit** — «Telegram: учёт хаба — хэш личности, друзья, «Невидимка», номер Cord, отзыв сессий».

### Task 3: Служба — снимок сидящих и запись «были вместе»

**Files:**
- Create: `services/telegram/internal/presence/presence.go`, `presence_test.go`
- Modify: `internal/api/api.go` (`Backend` :77-82), `internal/api/handlers.go` (`enter` :225-296, `createMeeting`
  :298-394), `services/telegram/main.go` (`poll` :147-190), тесты `handlers_test.go`

**Interfaces:**
- Consumes (задача 1): `POST /internal/telegram/presence {rooms}` → `[{roomId, state, people, seated, joining}]`;
  (задача 2): `IdentityHash`, `PeopleByHash`, `Met`.
- `presence.Room{State string; People int; Seated, Joining []string}`; `presence.New(core Doer, now func()
  time.Time) *Cache` (`Doer` — `Do(ctx, method, path string, body, out any) error`, его даёт `core.Client`).
- `(*Cache).Rooms(ctx, ids []string) (map[string]Room, error)` — из памяти, если ответу о встрече меньше 5 с (`live`,
  `open`) или 60 с (`closed`, `gone`); остальное — одним запросом к ядру (больше 100 — пачками по 100), срок запроса 2
  с. `(*Cache).Fresh(ctx, id string) (Room, error)` — мимо памяти, ответ запоминает. `(*Cache).Forget(id string)`.
  Память — не больше 4096 встреч (полна — уходят самые старые ответы). Безопасен для одновременных вызовов.
- `Backend.Presence *presence.Cache` (его даёт `poll` вместе с ядром).
- `const friendsCrowd = 30`. `enter` и `createMeeting` после удачного ответа ядра, до ответа человеку:
  `Presence.Fresh(room)` → хэши `Seated` и `Joining` без своего → больше `friendsCrowd` — ничего; иначе `PeopleByHash`
  → `Met(userID, others)`. Любой сбой — только в журнал (`Warn`, без хэшей): войти он не мешает.

**Решение (пары в момент входа):** отдельной истории «кто с кем сидел» нет — из двоих, кто пересёкся, второй входил
при сидящем первом; закрытую встречу открывает вход через службу, поэтому память о `closed` на 60 с не прячет идущую
(`Fresh` её обновляет) — цена ошибки: создатель привязанной встречи Cord, вошедший своей дверью мимо службы (шаг 4б),
станет другом только тем, кто войдёт после него; гости (без личности) друзьями не становятся.

**Решение (толпа):** встреча, где сидит больше 30 человек, друзей не заводит — это эфир, а не компания, и один вход
не пишет сотни строк — цена ошибки: в большой встрече друзья не появляются.

- [ ] **Step 1: Тесты**: `TestRoomsCachesLiveForFiveSeconds` (два вызова за 4 с — один запрос к ядру; через 6 с —
  второй); `TestRoomsCachesClosedForMinute`; `TestRoomsAsksOnlyMissing` (из трёх встреч одна в памяти — в запросе
  две); `TestRoomsChunksByHundred` (150 встреч — два запроса); `TestFreshBypassesAndStores`;
  `TestRoomsCoreDownIsError` (ошибка, память не тронута); `TestEnterRecordsCompany` (подменное ядро: во встрече сидит
  человек Б, входит А → в `friends` обе строки); `TestEnterAloneRecordsNothing`; `TestEnterIntoCrowdRecordsNothing`
  (31 сидящий); `TestEnterSurvivesPresenceFailure` (ядро на `presence` отвечает 500 — вход 200, друзей нет);
  `TestCreateRecordsNothing` (создатель один); `TestNoSecretsInLog` — дополнить: хэшей личности в журнале нет.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS.
- [ ] **Step 5: Commit** — «Telegram: снимок сидящих из ядра; вошедшие вместе становятся друзьями».

### Task 4: Служба — сессия хаба, вход в место из хаба, отзыв сессий

**Files:**
- Modify: `services/telegram/internal/api/api.go` (`Options` :66-71, `withInitData` :191-211, `withSession`
  :213-232), `internal/api/handlers.go` (`sessionAnswer` :60-66, `session` :119-155, `reopen` :157-195, `roleIn`
  :446-484), `services/telegram/main.go` (`miniApp` :375), тесты `api_test.go`, `handlers_test.go`

**Interfaces:**
- Consumes (задача 2): `Revoked`, `DropChatVisits`, `keys.Revocation`; (шаг 4а): `Backend.Pictures.Person`.
- `Options.Hub func(userID int64) bool` — открыт ли человеку хаб по настройкам (в `main.go` — `gate.Allowed(cfg,
  id)`); `nil` — никому.
- Хаб открыт человеку, если `Options.Hub(id)` **или** он уже в учёте с личностью (открывал Cord дверью беседы).
- `app/session` без `start_param`: хаб открыт → `EnsureIdentity` (имя, @username, язык — из `initData`),
  `Pictures.Person` — как у сессии с местом (в ответе `user.avatar`), ответ `{session, user, place: null, role: null,
  meeting: null, hub: true}`; закрыт → прежний ответ с `hub: false`, человек в учёт не пишется. С местом — поля `hub`
  в ответе нет.
- `app/place` (сессия): тело необязательно — `{"place"?: "p…"}`. Есть `place` (не по образцу `^p[A-Za-z0-9_-]{22}$` —
  `400 INVALID_REQUEST`) — сессия перевыпускается **на это место** (человек и `o` прежние, срок — как у продления),
  дальше всё как у двери: место и беседа, членство из кэша, посещение, привязка. Нет `place` — как сегодня; у сессии
  без места ответ несёт `hub` по тому же правилу.
- `withSession`: после проверки подписи — `Store.Revoked(revocationKey(userID), s.Origin)`: да — `401 TG_SESSION`
  (причина в журнале — «сессия отозвана»), сбой базы — `503 TG_OFF`. `withInitData`: `Revoked(revocationKey(user.ID),
  data.AuthDate)` — да — `401 TG_INIT_DATA`. `revocationKey(userID)` — HMAC-SHA256 десятичной записи номера ключом
  `keys.Derive(secret, keys.Revocation)`.
- `roleIn`: ответ «никто» при боте-администраторе (ветка `TG_NOT_MEMBER`) зовёт `DropChatVisits(userID, chat.ID)` —
  сбой только в журнал. Ветки `TG_BOT_NOT_ADMIN`, `TG_PLACE_GONE`, `TG_OFF`, `TG_RATE_LIMIT` посещений не трогают.

**Решение (кому открыт хаб до запуска):** проверяющим и тем, кто уже открывал Cord дверью беседы проверяющих;
остальным — прежний экран «Откройте Cord из беседы» без записи в учёт — до `TELEGRAM_PUBLIC` посторонний не заводит
профиль и не грузит аватар — цена ошибки: участник беседы проверяющих, ни разу не нажавший дверь, хаба не увидит, пока
не нажмёт.

**Решение (вход из хаба — та же дверь):** место выбирает `app/place {place}`, а `app/enter` и создание по-прежнему
идут по месту сессии — одна проверка членства и одно «посещение» на оба пути; номер места — тот же, что в ссылке
двери, а сессия доказывает человека не хуже `initData` — цена ошибки: сессия, выданная дверью одной беседы, годится
открыть дверь другой беседы человека (членство проверяется всё равно).

**Решение (проверка отзыва на каждом запросе):** один запрос по первичному ключу в базе, а не память службы — две
службы в минуту выкатки и перезапуск отзыв не теряют — цена ошибки: +1 запрос к базе на каждый запрос Mini App.

- [ ] **Step 1: Тесты**: `TestSessionPrivate` — переписать на два случая: `TestSessionHubForTester` (`hub: true`,
  человек и личность в учёте, `place: null`, `user.avatar` — путь его картинки) и `TestSessionHubClosedForStranger`
  (`hub: false`, человека в учёте нет); `TestSessionHubForKnownPerson` (не проверяющий, но с личностью — `hub:
  true`); `TestPlaceRetargetsSession` (сессия без места + `{place}` → 200, `place.id` тот, новая сессия несёт место и
  прежний `o`, посещение записано); `TestPlaceRetargetFromAnotherPlace`; `TestPlaceBadPlaceIsInvalid` (`"x"` → 400
  `INVALID_REQUEST`); `TestPlaceRetargetNotMember` (403 `TG_NOT_MEMBER`); `TestPlaceNotMemberDropsVisits` (Review
  Focus 1: посещения человека в этой беседе удалены, в другой — целы; при `TG_BOT_NOT_ADMIN` — целы);
  `TestPlacePrivateSession` — дополнить: `hub` в ответе; `TestRevokedSessionIsRefusedEverywhere` (Review Focus 3:
  после `Revoke` сессия с `o` раньше отзыва — `401 TG_SESSION` на `app/place`, `app/enter` и создании; сессия с `o`
  позже — проходит; тот же случай для своих ручек добавляют задачи 5 и 6);
  `TestInitDataOlderThanRevocationIsRefused` (`auth_date` раньше отзыва — `401 TG_INIT_DATA`; позже — 200);
  `TestRevocationCheckFailureIsOff`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS; `python3 scripts/errors_registry.py --check`.
- [ ] **Step 5: Commit** — «Telegram: сессия хаба, вход в место из хаба, отзыв сессий и initData».

### Task 5: Служба — `GET app/hub`

**Files:**
- Create: `services/telegram/internal/api/hub.go`, `hub_test.go`
- Modify: `internal/api/api.go` (маршрут, пределы :92-98), `internal/api/limits_test.go`

**Interfaces:**
- Consumes: задача 2 (`HubPlaces`, `PeopleByHash`, `Friends`, `ConfirmMember`, `DropChatVisits`), задача 3
  (`Presence.Rooms`), задача 4 (`withSession` с отзывом), шаг 4а (`api.MediaPath`).
- `GET /api/v1/telegram/app/hub` (`Authorization: Session …`), ответ `200`, `Cache-Control: no-store`:

```json
{
  "live": [{ "place": "p…", "people": 6, "faces": [{ "name": "Иван Петров", "avatar": "/api/v1/telegram/media/…" }] }],
  "places": [{ "id": "p…", "chatTitle": "Игры по вечерам", "topicName": "DOTA", "topic": true,
               "picture": null, "emoji": null, "color": "#6FB9F0", "meeting": true,
               "openedAt": "2026-12-12T18:03:11Z" }],
  "friends": [{ "id": "…16 знаков", "name": "Маша", "avatar": null, "place": "p…" }]
}
```

- Порядок работы:
  1. предел `hubs` — 120 за 10 минут на человека; человек с личностью в учёте, иначе `401 TG_SESSION`;
  2. `HubPlaces`; встречи мест с привязкой (не больше 100, в порядке ответа) → `Presence.Rooms`; ядро не ответило —
     `Warn` в журнал и дальше так, будто никто не сидит;
  3. беседы, где есть встреча `live`: членство свежее (`MemberAt` моложе `hubTrust = 6 ч`) — показываем; иначе —
     `Members.Check(chat, user, false)`, но не больше 4 бесед на запрос и не больше 20 таких спросов на беседу в
     минуту (`hubAsks`): участник или админ — `ConfirmMember` и показываем; «никто» при боте-администраторе —
     `DropChatVisits`, беседы в ответе нет вовсе; всё прочее (бюджет, сбой, бот не админ, предел) — встречи этой
     беседы в этом ответе не идут (места остаются);
  4. хэши сидящих показанных встреч → `PeopleByHash`; видимые — не «Невидимки»;
  5. `live`: встречи, где `People − число сидящих «Невидимок» > 0`; `people` — эта разность; `faces` — до 5 видимых
     людей из учёта, кроме самого смотрящего (в `people` он входит): сначала мои друзья, затем по имени; порядок
     встреч — по `people` убыванию, затем по моему открытию; не больше 12;
  6. `friends`: `Friends(user, 200)`; `place` — место показанной идущей встречи, где друг сидит и он не «Невидимка»,
     иначе `null`; порядок — сначала с местом (по имени), затем по `last_at` убыванию; `id` — первые 16 знаков
     base64url от HMAC-SHA256 строки `<мой номер>:<номер друга>` ключом `keys.Hub`;
  7. `places`: места, что я открывал, плюс те, на которые ссылаются `live` и `friends`. Поля `id`, `chatTitle`,
     `topicName` (`null` — место беседы или имя темы неизвестно), `topic`, `picture`, `emoji` — как у места в ответе
     сессии (шаг 4а: путь `api.MediaPath` или `null`); `color` — `#RRGGBB` цвета значка темы или `null` (место беседы,
     цвет 0); `meeting` — есть действующая привязка; `openedAt` — RFC 3339 в UTC или `null`.
- Имя человека — `participantName(first, last)`; `avatar` — `api.MediaPath(ключ)` или `null`. В ответе нет номеров
  людей, хэшей, номеров встреч. Картинки хаб у Telegram не сверяет — только читает действующие.
- Журнал: удачный ответ — `Debug` (`action=hub`), отказы — как у прочих ручек.

**Решение (кому показывать идущие встречи):** встречи всех мест бесед, где человек открывал Cord (а не только
открытых им тем) — spec говорит «встречи моих бесед»; членство для показа подтверждается не реже раза в 6 часов —
цена ошибки: исключённый из беседы до 6 часов видит, кто сидит в её встречах (войти не может); срок — одна константа
`hubTrust`.

**Решение (бюджет Telegram у хаба):** не больше 4 новых спросов на запрос хаба и 20 на беседу в минуту, сверх общего
бюджета `getChatMember` — опрос хаба большой беседой не отнимает спросы у дверей — цена ошибки: в беседе на тысячи
людей «Сейчас идут» у части людей появляется со второго-третьего опроса.

**Решение («Невидимка» и число):** «Невидимки» вычитаются из числа, встреча из одних «Невидимок» не показывается
идущей — иначе число выдаёт, что там кто-то есть — цена ошибки: человек видит «никого», заходит — а там сидят.

**Решение («Зайти к нему»):** место друга называется, только если оно в моих беседах с подтверждённым членством —
название чужой беседы не раскрывается — цена ошибки: друг сидит в беседе, где я состою, но Cord там не открывал, — в
хабе он «не во встрече».

- [ ] **Step 1: Тесты** (подменные ядро и Bot API; люди А — смотрит, Б, В):
  - `TestHubShape`: А открывал тему «DOTA» беседы «Игры»; там сидят Б и В (друг А — В) → `live[0].people == 2`,
    `faces` — В, затем Б; `places[0]` — `chatTitle: "Игры"`, `topicName: "DOTA"`, `topic: true`, `color:
    "#6FB9F0"`, `meeting: true`, `openedAt` задан; у В с картинкой `avatar` — её путь, у Б — `null`;
    `friends[0].place` — это место; в теле нет ни номера человека, ни хэша, ни номера встречи (поиск подстрок).
  - `TestHubShowsUnopenedTopicOfMyChat` (идёт встреча темы, которую А не открывал: она в `live`, в `places` — с
    `openedAt: null`); `TestHubPlaceOfChat` (`topic: false`, `topicName: null`, `color: null`);
    `TestHubTopicWithoutNameAndColor` (`topic: true`, `topicName: null`, `color: null`); `TestHubPlacePictures`
    (беседа с картинкой и тема с эмодзи — пути; без них — `null`; запросов к Telegram нет).
  - `TestHubHidesInvisible` (Review Focus 2: Б — «Невидимка»: `people == 1`, в `faces` только В; у друга-«Невидимки»
    `place == null`); `TestHubMeetingOfInvisiblesIsNotLive` (сидит одна «Невидимка» — `live` пуст, место в `places`).
  - `TestHubCountsPeopleWithoutIdentity` (ядро: `people: 3`, `seated` — один хэш → `people == 3`, одно лицо);
    `TestHubOmitsViewerFace` (сижу я сам с другого устройства и Б — `people == 2`, в `faces` только Б).
  - `TestHubHidesPresenceWithoutFreshMembership` (Review Focus 1: `member_at` 7 часов назад, Telegram отвечает
    «участник» → один `getChatMember`, встреча показана, `member_at` обновлён; повтор — без спроса);
    `TestHubDropsChatOfNonMember` (Telegram отвечает `left`, бот — администратор → беседы нет ни в `live`, ни в
    `places`, посещения удалены); `TestHubKeepsPlacesWhenTelegramBusy` (бюджет исчерпан → `live` пуст, место в
    `places`, посещения целы); `TestHubAsksAtMostFourChats` (шесть бесед с идущими встречами и старым членством —
    четыре спроса, две беседы без `live`).
  - `TestHubWithoutCore` (Review Focus 4: ядро на `presence` не отвечает → 200, `live` пуст, `places` и `friends` на
    месте с `place: null`); `TestHubWithoutPerson` (`401 TG_SESSION`); `TestHubRevokedSession` (сессия с `o` раньше
    отзыва — `401 TG_SESSION`); `TestHubRateLimited` (121-й за 10 минут — `429 TG_RATE_LIMIT`);
    `TestHubFriendIdIsStableAndOpaque` (тот же друг — тот же `id`; у другого смотрящего — иной).
  - `TestHubIsQuietInLog` (на уровне Info удачный опрос журнал не пишет).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS.
- [ ] **Step 5: Commit** — «Telegram: хаб — сейчас идут, мои беседы и темы, друзья».

### Task 6: Служба — профиль `app/me`: «Невидимка», свой аватар, «Удалить мои данные»

**Files:**
- Create: `services/telegram/internal/api/me.go`, `me_test.go`
- Modify: `internal/api/api.go` (маршруты, пределы)

**Interfaces:**
- Consumes: задача 1 (`POST /internal/telegram/identities/forget {identity}`), задача 2 (`Profile`, `SetInvisible`,
  `Erase`), шаг 4а (`PutMedia`, `DropMedia`, `EraseMedia`, `PhotoChecked`, `pictures.Sniff`,
  `Backend.Pictures.Person`, `api.MediaPath`, `store.MediaPerson`).
- `GET /api/v1/telegram/app/me` → `{"name": "Иван Петров", "username": "ivan" | null, "avatar":
  "/api/v1/telegram/media/…" | null, "avatarOwn": false, "cordNo": "#CORD-51971", "invisible": false}`. `cordNo` —
  `#CORD-` и номер не короче пяти цифр; `avatarOwn` — `stamp` действующей картинки начинается с `own:`. Предел —
  общий с хабом; Telegram ручка не зовёт.
- `PATCH /api/v1/telegram/app/me` `{"invisible"?: bool, "avatar"?: string | null}` → тот же ответ. Предел — 20 за 10
  минут; смена аватара — ещё и 10 в час.
  - `avatar` — строка: `data:image/(webp|jpeg|png);base64,…`, не длиннее 52 000 знаков, байт после разбора — не
    больше 40 960, `pictures.Sniff` называет тот же тип, что в строке; иначе `400 INVALID_REQUEST`. Принятая —
    `PutMedia{Kind: MediaPerson, Ref: <номер>, Stamp: "own:" + первые 16 hex SHA-256 байтов, ContentType, Bytes}`.
  - `avatar: null` — `DropMedia(MediaPerson, <номер>)`, `PhotoChecked(userID, time.Time{})`, затем
    `Pictures.Person(ctx, userID)` (ждёт фото Telegram не дольше своего срока): в ответе — фото Telegram или `null`.
  - поля `avatar` нет — картинка не трогается.
- `DELETE /api/v1/telegram/app/me` → `204`. Предел — 3 в час. Порядок: личность человека → ядро
  `identities/forget` (до трёх попыток с паузой `retryPause`; не ответило — `503 TG_OFF`, ничего не стёрто) →
  `EraseMedia(MediaPerson, <номер>)` → `Erase`. Человека в учёте нет — `Erase` (отзыв) и `204`.

**Решение (свой аватар — в хранилище 4а, 320 px):** картинка во встрече — адрес службы (шаг 4а), бюджет записи
комнаты (3500 знаков) её больше не держит, поэтому свой аватар — квадрат до 320 px и до 40 КиБ, как копия фото
Telegram; тело запроса — в пределе 64 КиБ шлюза — цена ошибки: служба не пересчитывает картинку и верит размеру из
браузера в пределах 2048 px (`Sniff`), крупная по сторонам, но лёгкая картинка отдаётся как есть.

**Решение (порядок удаления):** сначала ядро, потом картинки, потом учёт — если ядро недоступно, человек видит «не
получилось» и ничего не потеряно; обратный порядок оставил бы сидящего во встрече «призрака», которого уже нечем
вывести — цена ошибки: второе устройство человека, вошедшее во встречу между шагами (доли секунды), останется в ней
до выхода; сбой базы после стирания картинок оставляет человека без аватара — повтор доводит удаление.

**Решение (имя — только чтение):** «Имя во встречах» показывается, не правится: имя встречи беседы — из Telegram —
цена ошибки: человеку, чьё имя Telegram ядро не принимает, профиль показывает имя Telegram, а во встрече он под
запасным; своё имя — отдельным шагом, если владелец попросит (поле в `people` и одна строка профиля).

- [ ] **Step 1: Тесты**: `TestMeShape` (поля точно; `cordNo` по образцу `^#CORD-\d{5,6}$`; второй вызов — тот же
  номер; `getUserProfilePhotos` не вызван); `TestMeInvisibleToggle` (`PATCH {invisible: true}` → в ответе и в учёте);
  `TestMeAvatarSet` (WebP 1×1 в data URI → строка `media` вида `person` со `stamp` на `own:` и типом `image/webp`;
  `avatarOwn: true`, `avatar` — новый путь); `TestMeAvatarSameTwiceKeepsKey`; `TestMeAvatarNullRestoresTelegram`
  (подменный Bot API отдаёт фото → `avatarOwn: false`, `avatar` — путь копии Telegram; фото нет → `null`);
  `TestMeAvatarRefused` (52 001 знак; 40 961 байт; `data:image/svg+xml`; PNG под именем `image/jpeg`; битый base64;
  не строка — каждый `400 INVALID_REQUEST`, строк `media` не прибавилось); `TestMePatchWithoutAvatarKeepsIt`;
  `TestMeLimits` (21-я правка за 10 минут и 11-й аватар за час — `429`); `TestOwnAvatarGoesToMeeting` (после `PATCH`
  вход шлёт ядру путь своей картинки); `TestEraseCallsCoreThenStore` (ядро получило личность человека; затем картинок
  человека и его самого нет, отзыв есть; прежний путь картинки — 404; ответ 204); `TestEraseCoreDownKeepsEverything`
  (ядро трижды 500 → `503 TG_OFF`, человек, друзья, картинка и сессия целы); `TestEraseThenReopenIsNewPerson`
  (Review Focus 3: после удаления та же сессия — `401 TG_SESSION`; тот же `initData` — `401 TG_INIT_DATA`; `initData`
  с `auth_date` позже — 200, личность другая, друзей нет, `invisible: false`, номер Cord другой); `TestEraseLimited`
  (4-й за час — `429`); `TestMeRevokedSession` (`GET`, `PATCH` и `DELETE` с отозванной сессией — `401 TG_SESSION`);
  `TestNoSecretsInLog` — дополнить: ни data URI, ни личности, ни ключа картинки.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS; `python3 scripts/errors_registry.py --check`;
  `docker build -f services/telegram/Dockerfile .`.
- [ ] **Step 5: Commit** — «Telegram: профиль Mini App — «Невидимка», свой аватар, удаление данных».

### Task 7: Веб — клиент службы и каркас хаба

**Files:**
- Create: `web/src/telegram/hub/Hub.tsx`, `hub/TabBar.tsx`, `hub/hub.css`, `hub/Hub.test.tsx`
- Modify: `web/src/telegram/api.ts`, `telegram/TelegramApp.tsx`, `telegram/sdk.ts` (`Haptic` :25, `haptic` :186),
  `telegram/insets.ts`, `telegram/main.tsx` (подключить `hub/hub.css` после `telegram.css`), 8 каталогов
  `web/src/i18n/locales/*.json`
- Test: `telegram/api.test.ts`, `telegram/TelegramApp.test.tsx`, `telegram/insets.test.ts`, `telegram/sdk.test.ts`

**Interfaces:**
- Consumes: задачи 4–6 (ручки и поля — как там); `TelegramPlace` с `picture` и `emoji` (шаг 4а).
- `api.ts`: `TelegramWelcome.hub?: boolean`; типы `HubPlace = TelegramPlace & { color: string | null; meeting:
  boolean; openedAt: string | null }`, `HubLive { place: string; people: number; faces: { name: string; avatar:
  string | null }[] }`, `HubFriend { id: string; name: string; avatar: string | null; place: string | null }`,
  `TelegramHub { live: HubLive[]; places: HubPlace[]; friends: HubFriend[] }`, `TelegramMe { name: string; username:
  string | null; avatar: string | null; avatarOwn: boolean; cordNo: string; invisible: boolean }`. Методы
  `TelegramApi`: `openAt(place: string): Promise<TelegramWelcome>` (`POST app/place {place}`, ответ принимается как у
  `open`), `hub(): Promise<TelegramHub>` (`GET`), `me(): Promise<TelegramMe>`, `updateMe(patch: { invisible?: boolean;
  avatar?: string | null }): Promise<TelegramMe>` (`PATCH`), `eraseMe(): Promise<void>` (`DELETE`; после удачи клиент
  забывает сессию). Все — с сессией и тем же порядком, что `withSession`: `TG_SESSION` → новая сессия по `initData` →
  один повтор; срок ожидания — 15 с.
- `TelegramShell.haptic('select')` — `hapticFeedback.selectionChanged`, в том же стиле «если клиент умеет», что
  соседние вызовы `sdk.ts` (в `@tma.js/sdk` 3.3.0 — `.ifAvailable()`).
- `insetVariables` отдаёт ещё `--tg-content-top` (верхняя зона кнопок Telegram, px) — по ней встаёт знак Cord.
- `TelegramApp`: `Step` получает `{ kind: 'hub' }` и `{ kind: 'erased' }`. `open()`: места нет и `welcome.hub` — хаб;
  иначе прежний `lobby`. Хаб открывал Mini App (`hubMode`) — тогда: `openPlace(id)` = `opening` → `api.openAt(id)` →
  та же развилка, что у двери (встреча — вход, админ — создание, участник — «Встречи пока нет»); «Закрыть» на экранах
  места и их отказов, `onHome` и «Выйти» из встречи возвращают в хаб (встреча освобождена, вопрос при закрытии снят,
  Mini App не закрывается); на экранах места кнопка «Назад» Telegram ведёт в хаб. Без `hubMode` всё как сегодня.
- `Hub({ api, shell, onOpenPlace, onErased, onFailed })`: `onFailed(error, retry)` — отказ самого хаба (первый
  запрос, конец сессии) уходит в общий экран отказа `TelegramApp`, как у двери: там «Закрыть» закрывает Mini App.
  Вкладки `home | friends | shop | profile` в состоянии компонента (первая — `home`), `TabBar({ tab, onTab })`;
  содержимое вкладок — заглушки до задач 8–9. Первый ответ хаба идёт под той же загрузкой, что шаг `opening`;
  `BootGate` — когда он пришёл.
- Тексты (ru; остальные 7 — в том же изменении): `telegram.hub.nav` — «Разделы Cord»; `telegram.hub.tabs.home` —
  «Главная», `.friends` — «Друзья», `.shop` — «Магазин», `.profile` — «Профиль».

- [ ] **Step 1: Тесты**: `api.test.ts` — «`openAt` шлёт `app/place` с `{place}` и сессией, `initData` не уходит»;
  «`hub()` — `GET` с сессией»; «`TG_SESSION` у `hub()` — новая сессия по `initData` и один повтор»; «`updateMe` —
  `PATCH` с телом как есть (`avatar: null` не теряется)»; «`eraseMe` — `DELETE`, следующий запрос идёт по
  `initData`». `insets.test.ts` — `--tg-content-top` равен верхней зоне кнопок Telegram. `sdk.test.ts` —
  `haptic('select')` зовёт `selectionChanged`. `TelegramApp.test.tsx` — «без места и `hub: true` — хаб с панелью
  вкладок, экрана „Откройте Cord из беседы“ нет»; «`hub` нет или `false` — прежний экран»; «нажатие места со встречей
  — `app/place {place}`, затем `app/enter`, встреча открыта»; «„Выйти“ из встречи в хабе — снова хаб, `shell.close`
  не вызван»; «дверь беседы: „Выйти“ закрывает Mini App, как раньше»; «место без встречи у участника из хаба —
  „Встречи пока нет“, „Закрыть“ и „Назад“ Telegram возвращают в хаб»; «отказ первого запроса хаба — экран отказа,
  „Закрыть“ закрывает Mini App». `Hub.test.tsx` — «четыре вкладки, активная с `aria-current="page"`»; «смена вкладки
  — `haptic('select')` и другое содержимое»; «отступы панели и содержимого — из `--cord-inset-*`» (Review Focus 5: у
  панели `bottom` и у списка нижнее поле заданы через `--cord-inset-bottom`, у колонки верх — через
  `--cord-inset-top`; проверка по правилам `hub.css`).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (панель и каркас — `frontend-design`, раздел «Облик экранов»).
  **Step 4:** PASS из `web/`: vitest тронутого, `npx tsc -b`, `npx prettier --check`, `node scripts/i18n/check.mjs`,
  `node scripts/i18n/coverage.mjs`, `node ../scripts/product-voice.mjs`, `npx vite build`.
- [ ] **Step 5: Commit** — «Mini App: хаб — каркас с панелью вкладок, вход в место из хаба».

### Task 8: Веб — «Главная» и «Друзья»

**Files:**
- Create: `web/src/telegram/hub/Home.tsx`, `hub/Friends.tsx`, `hub/useHub.ts`, `hub/Home.test.tsx`,
  `hub/Friends.test.tsx`
- Modify: `hub/Hub.tsx`, `hub/hub.css`, `web/src/telegram/Place.tsx` (`PlaceMark`), `telegram/telegram.css`, 8
  каталогов

**Interfaces:**
- Consumes (задача 7): `TelegramApi.hub()`, типы хаба, `onOpenPlace`, `onFailed`; (шаг 4а): `Avatar` из
  `ui/primitives` с путём службы, `PlaceMark` с картинкой и эмодзи.
- `useHub(api)` — `useQuery` с ключом `['telegram', 'hub']`: опрос раз в 15 с, только пока страница на экране, и при
  возврате на экран; неудачный опрос оставляет прежние данные. Отказ первого запроса и `TG_SESSION` после неудачной
  новой сессии — в `onFailed` (задача 7): экран `Refused`, как у двери.
- `PlaceSign({ place, size }: { place: TelegramPlace & { color?: string | null }; size: 48 | 64 })` в `Place.tsx` —
  кружок места, вынесенный из `PlaceMark` (тот рисует его же, размером 64): картинка беседы или буква; у темы значок
  22 px — эмодзи, а без него при `color` — кружок этого цвета с буквой темы (без `color` значка нет, как сегодня).
- Лица — `Avatar` (`ui/primitives`) в обёртке `.tg-face` с размером из `--face` (24, 40, 44); своего компонента
  картинки хаб не заводит: путь проверяет `avatarSource`, не загрузилась — буква.
- `Home({ hub, onOpenPlace })` и `Friends({ hub, onOpenPlace, onHome })` — по разделу «Облик экранов». Название места:
  имя темы, у темы без имени — `telegram.hub.places.topicUnnamed`, у беседы — её название; вторая строка — беседа,
  только у темы. «Мои беседы» — места с `openedAt`, по нему убыванию.
- Тексты (ru): `telegram.hub.live.title` — «Сейчас идут»; `.live.enter` — «Войти»; `.live.people` (четыре формы
  числа, `aria-label` числа сидящих) — `_one` «{{count}} человек во встрече», `_few` «{{count}} человека во встрече»,
  `_many` «{{count}} человек во встрече», `_other` «{{count}} человека во встрече»; `.live.more` (`aria-label` кружка
  «+N») — «ещё {{count}}»; `telegram.hub.places.title` — «Мои беседы»; `.places.noMeeting` — «Встречи пока нет»;
  `.places.topicUnnamed` — «Тема»; `.places.empty.title` — «Здесь появятся ваши беседы»; `.places.empty.body` —
  «Откройте Cord кнопкой в беседе или теме Telegram — она появится здесь, и войти в неё можно будет одним нажатием.»;
  `telegram.hub.friends.now` — «Сейчас во встречах»; `.friends.all` — «Все»; `.friends.where` — «в {{place}}»;
  `.friends.whereTopic` — «в {{topic}} · {{chat}}»; `.friends.join` — «Зайти»; `.friends.joinTo` — «Зайти к
  {{name}}»; `.friends.empty.title` — «Друзей пока нет»; `.friends.empty.body` — «Здесь появятся люди, с которыми вы
  были во встречах бесед.»; `.friends.empty.action` — «К беседам».

- [ ] **Step 1: Тесты**: `Home.test.tsx` — «самая людная идущая встреча — карточкой: название темы, беседа, до пяти
  лиц, кружок „+2“ (`aria-label` „ещё 2“) при семи, число, кнопка „Войти“ зовёт `onOpenPlace` с её местом»; «вторая
  идущая — строкой, нажатие строки зовёт `onOpenPlace`»; «идущих нет — раздела „Сейчас идут“ нет»; «„Мои беседы“ — по
  `openedAt` убыванию, места без `openedAt` в списке нет»; «тема без имени — „Тема“, беседа под ней»; «тема без эмодзи
  с цветом — кружок цвета темы с её буквой; с эмодзи — картинка»; «место без встречи — „Встречи пока нет“»; «ничего
  нет — „Здесь появятся ваши беседы“»; «опрос упал — список прежний, экрана отказа нет» (Review Focus 4);
  «`TG_SESSION` и устаревший `initData` — экран „Сеанс закончился“» (Review Focus 4). `Friends.test.tsx` — «друг во
  встрече темы — „в DOTA · Игры по вечерам“ и „Зайти“ с `aria-label` „Зайти к Маша“, нажатие зовёт `onOpenPlace`»;
  «друг во встрече беседы — „в Север“»; «друг без места — без второй строки и без кнопки»; «заголовки „Сейчас во
  встречах“ и „Все“ — только когда есть обе части»; «друзей нет — „Друзей пока нет“, „К беседам“ зовёт `onHome`».
  `TelegramApp.test.tsx` — «экран места из двери рисует тот же кружок, что раньше» (`PlaceMark` после выноса).
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (`frontend-design`). **Step 4:** PASS — как в задаче 7; сцены
  `hub-home`, `hub-home-empty`, `hub-friends`, `hub-friends-empty` посмотреть глазами на 390 и 320, ночь и день
  (сами сцены в `tg-shots.mjs` добавляет задача 10 — здесь достаточно dev-сервера с подменой).
- [ ] **Step 5: Commit** — «Mini App: Главная и Друзья хаба».

### Task 9: Веб — «Профиль» и «Магазин»

**Files:**
- Create: `web/src/telegram/hub/Profile.tsx`, `hub/Shop.tsx`, `hub/Profile.test.tsx`
- Modify: `hub/Hub.tsx`, `hub/hub.css`, `telegram/TelegramApp.tsx` (шаг `erased`), `web/src/core/avatar.ts`
  (`encodeAvatar` :75), `web/src/ui/AvatarCropper.tsx`, `web/src/ui/support/ReportForm.tsx` (:48), 8 каталогов
- Test: `web/src/core/avatar.test.ts`, `web/src/ui/support/support.test.tsx`

**Interfaces:**
- Consumes (задача 7): `me()`, `updateMe()`, `eraseMe()`; `openPicture` (`core/avatar.ts`) — как в
  `ui/settings/ProfileSection.tsx`.
- `core/avatar.ts`: `interface AvatarLimits { maxLength: number; sizes: readonly number[] }`; `roomAvatarLimits =
  { maxLength: avatarMaxLength, sizes: avatarSizes }`; `hubAvatarLimits = { maxLength: 52000, sizes: [320, 256, 192]
  }`; `encodeAvatar(bitmap, crop = wholePicture, limits = roomAvatarLimits)`. `AvatarCropper` получает необязательное
  `limits` и передаёт его в `encodeAvatar`; без него всё как сегодня.
- `Profile({ api, shell, onErased })`: данные — `useQuery(['telegram', 'me'])`. «Невидимка» переключается сразу, при
  отказе возвращается назад, под строкой — `failureText(error, 'telegram')` с `role="alert"`. Фото: «Выбрать фото» →
  файл → `AvatarCropper` с `hubAvatarLimits` → `updateMe({ avatar })`; «Вернуть фото из Telegram» → `updateMe({
  avatar: null })`. Номер Cord копируется в буфер, тост `telegram.hub.profile.number.copied`, `haptic('success')`.
  «Поддержка» — `Drawer` с лениво загруженной `ReportForm`. «Удалить мои данные» — `Dialog`; подтверждение →
  `eraseMe()` → `onErased()`; отказ — текст под кнопками, диалог открыт.
- `ReportForm({ contact?: string })` — начальное значение поля «Как с вами связаться»; профиль передаёт номер Cord и
  `@username`, если он есть (`#CORD-51971 · @ivan`). Без свойства — как сегодня.
- `TelegramApp`, шаг `erased`: `Screen` с `telegram.hub.profile.erase.done.*` и кнопкой «Закрыть» (`shell.close()`).
- `Shop()` — сцена «Скоро» (как `Screen`, значок `ShoppingBag` в `ScreenIcon`).
- Тексты (ru): `telegram.hub.shop.title` — «Магазин»; `.shop.body` — «Скоро откроется.»;
  `telegram.hub.profile.name.label` — «Имя во встречах»; `.name.hint` — «Берётся из Telegram»; `.number.copy` —
  «Скопировать номер Cord»; `.number.copied` — «Номер скопирован»; `.invisible.label` — «Невидимка»;
  `.invisible.hint` — «Друзья и участники ваших бесед не видят здесь, в какой вы встрече. В самой встрече вас
  видно.»; `.avatar.change` — «Сменить фото»; `.avatar.pick` — «Выбрать фото»; `.avatar.telegram` — «Вернуть фото из
  Telegram»; `.support` — «Поддержка»; `.erase.action` — «Удалить мои данные»; `.erase.title` — «Удалить мои
  данные?»; `.erase.body` — «Cord в Telegram забудет ваше имя, фото, друзей и беседы, где вы открывали Cord. Из
  встречи, в которой вы сейчас, вы выйдете. Ваши сообщения во встречах останутся. Вернуть данные будет нельзя.»;
  `.erase.keep` — «Не удалять»; `.erase.done.title` — «Данные удалены»; `.erase.done.body` — «Когда вы откроете Cord
  снова, он начнёт с чистого листа.».

- [ ] **Step 1: Тесты** (`Profile.test.tsx`): «имя, номер Cord и подсказка „Берётся из Telegram“ на месте, поля ввода
  имени нет»; «„Невидимка“ — `PATCH {invisible: true}`, переключатель включён до ответа»; «отказ — переключатель
  вернулся, текст отказа с `role="alert"`»; «выбор фото → кадрирование → `PATCH` с data URI, шапка показывает новое
  фото»; «„Вернуть фото из Telegram“ есть только при `avatarOwn`, шлёт `avatar: null`»; «копирование номера — буфер
  получил `#CORD-51971`, тост „Номер скопирован“»; «„Поддержка“ — форма с контактом `#CORD-51971 · @ivan`»;
  «„Удалить мои данные“ → диалог → „Не удалять“ — запроса нет»; «подтверждение — `DELETE`, затем экран „Данные
  удалены“, „Закрыть“ зовёт `shell.close`»; «отказ удаления (`503 TG_OFF`) — диалог открыт, текст отказа, данные на
  месте»; «Магазин — „Скоро откроется.“». `avatar.test.ts` — «без `limits` — прежний бюджет 3500 и размеры 192…64»;
  «`hubAvatarLimits` — первая попытка 320 px, строка не длиннее 52 000». `support.test.tsx` — «`contact` подставлен
  в поле; без него поле пустое».
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (`frontend-design`). **Step 4:** PASS — как в задаче 7; полный `npx
  vitest run`.
- [ ] **Step 5: Commit** — «Mini App: Профиль и Магазин хаба — «Невидимка», свой аватар, удаление данных».

### Task 10: Документы, кадры, выкатка и живая проверка (контроллер)

**Files:**
- Modify: `contracts/telegram.md`, `services/telegram/README.md`, `web/scripts/tg-shots.mjs`,
  `web/scripts/screens-catalog.mjs`, `web/scripts/figma-screens.mjs` (если каталог экранов там повторён)
- Create: `backlog/journal/<дата выкатки>-telegram-step5.md`

- [ ] **Кадры.** `tg-shots.mjs`: запуск без `start_param` и ответы `app/session` (`hub: true`), `app/hub`, `app/me`
  подменой маршрутов; сцены `hub-home`, `hub-home-empty`, `hub-friends`, `hub-friends-empty`, `hub-shop`,
  `hub-profile`, `hub-profile-own-photo`, `hub-erase`, `hub-erased` — ночь и день, ширины 390 и 320, языки `ru` и
  `de` (самые длинные подписи вкладок); названия в подмене — длинные («Игры по вечерам и выходным с друзьями», тема из
  40 знаков). В `report.json` у каждой сцены `overflowX == 0` (Review Focus 5); глазами — панель над жестовой
  полосой, первый ряд под кнопками Telegram, знак Cord между ними. В каталог экранов — записи `tg-hub-home`,
  `tg-hub-friends`, `tg-hub-shop`, `tg-hub-profile`. Коммит — «Кадры Mini App: сцены хаба».
- [ ] **Документы.** `contracts/telegram.md`: `hub` в ответе сессии; тело `app/place`; `GET app/hub`; `GET / PATCH /
  DELETE app/me`; отзыв (сессии и `initData`); пределы; `POST /internal/telegram/presence` и `identities/forget` в
  разделе «Что служба шлёт ядру». README службы: «Хаб» (откуда присутствие, друзья, «Невидимка», правило 6 часов,
  пределы), «База» (`0009`), как найти человека по номеру Cord для поддержки (`psql`, без вывода номеров в журнал),
  «Выкатка и откат» шага 5. Коммит — «Документы: контракт и README службы Telegram, шаг 5».
- [ ] **Перед слиянием.** Ревью всей ветки; полные прогоны: ядро `fmt:check verify`, служба с `-race`, веб, шлюз
  (`bash infra/csp-check.sh`, `bash infra/caddy-node-test.sh` — `@telegram_api` ведёт любой метод; если тест шлюза
  перечисляет методы — добавить случаи `GET`, `PATCH`, `DELETE`). Слияние в локальный `main` из
  `/opt/ModernStreamingSystem`.
- [ ] **Выкатка** — раздел ниже. **Журнал шага** — без SHA и номеров людей.

## Порядок выкатки и отката

**Выкатка** (из `/opt/ModernStreamingSystem`, только при `backlog/bin/active-meetings.sh` = 0, после выкатки шага 4а):

1. Метки отката: `TAG=cord-rollback-$(date +%Y%m%d-%H%M%S)`; `docker tag modern-streaming-$s:latest $TAG-$s:latest`
   для `core`, `gateway`, `telegram`.
2. `backlog/bin/deploy.sh core` — новых миграций Flyway нет; затем `backlog/bin/deploy.sh telegram gateway` —
   миграция службы `0009`, веб. Новых переменных окружения нет.
3. Без Telegram: ядро и служба здоровы, миграции службы — до 9; `SELECT count(*) FROM telegram.people WHERE identity
   IS NOT NULL AND identity_hash IS NULL` — 0; `POST /internal/telegram/presence` на ядро с одним `X-Internal-Secret`
   — 403, с ключом службы и `{"rooms": []}` — `[]` (ключ — в переменной оболочки, как в README, без вывода);
   `GET https://cord.online/api/v1/telegram/app/hub` и `…/app/me` без сессии — `401 TG_SESSION`; `node
   scripts/smoke.mjs` — PASS; за час в журнале службы нет строк хаба уровня Info, хэшей и ключей картинок.
4. Владелец, на своих устройствах (iPhone, Android, Telegram Desktop, Web): Mini App из лички бота и из его профиля —
   хаб, а не «Откройте Cord из беседы»; панель вкладок над жестовой полосой, первый ряд не под кнопками Telegram;
   беседа, где открывали Cord, — в «Моих беседах» с фото беседы и эмодзи темы, нажатие входит во встречу; «Выйти»
   возвращает в хаб; второй человек сидит во встрече — у первого «Сейчас идут» с его лицом и числом не позже чем
   через 20 с; после совместной встречи оба — в «Друзьях» друг у друга, «Зайти» входит к другу; «Невидимка» у второго
   — его нет в лицах, числе и «где сейчас», во встрече он виден; свой аватар — в профиле, в хабе у друга и во встрече
   (со следующим входом); «Вернуть фото из Telegram»; дневная и ночная тема Telegram; «Удалить мои данные» на одном
   устройстве — на втором «Сеанс закончился», из встречи человек вышел, после нового открытия — пустой хаб и новый
   номер Cord.

**Откат** (без идущих встреч; `docker tag $TAG-<служба>:latest modern-streaming-<служба>:latest`, затем `docker
compose up -d --no-deps <служба>`):

- **Веб** (`gateway`) — первым, если хаб не открывается или ломает вход дверью: прежний веб поле `hub` не читает и
  показывает «Откройте Cord из беседы»; двери бесед работают.
- **Служба** (`telegram`): `0009` остаётся — прежний образ новых столбцов и таблиц не читает; формат сессии не
  менялся, открытые Mini App работают. Пока стоит прежний образ, отзывы не действуют (сессия удалившего данные всё
  равно упрётся в «личности нет» у двери), а свой аватар Telegram не заменит (правило `own:` — шага 4а). После
  возврата нового образа — дозаполнить хэши людей, заведённых прежним: запрос заполнения из `0009` с условием
  `identity_hash IS NULL` (текст — в README).
- **Ядро** (`core`): прежний образ не знает `presence` и `identities/forget` — хаб отвечает без «Сейчас идут», друзья
  не пополняются, «Удалить мои данные» отвечает `TG_OFF` и ничего не стирает. Данных ядра шаг не менял.
- **Код** — `git revert` коммитов задачи в своём worktree и обычная выкатка.

**Шагам 4б, 6 и 8 на заметку:** отзыв личности (`forgetIdentity`) сейчас полагается на то, что личности есть только у
встреч, закрытых местом, — когда личность начнёт входить в обычные встречи («Это я», полка аккаунта), забывание должно
гасить и пропуск участника; создатель встречи беседы, удаливший данные, оставляет её без ведущего — «Сменить встречу»
шага 4б это лечит; гости по пропуску входят в число сидящих без лица; создатель привязанной встречи Cord входит мимо
службы и в «Друзья» попадает только через входы других; экран пульта (шаг 8) получает поиск человека по номеру Cord и
обезличенные факты хаба (открытия, входы из хаба) — этот шаг их не пишет; `GET /api/v1/telegram/catalog` (имя бота)
появится с шагом 4б — тогда пустой «Главной» можно дать кнопку «Добавить Cord в беседу».

## Поправки по итогам шага 4а

Итоговая проверка ветки шага 4а (13.12) нашла места, где раздел «Нужно от шага 4а» расходится с кодом, и окна,
которые закрывать шагу 5. Исполнитель берёт их в свои задачи; имена — из кода 4а.

- **Фото беседы при открытии места — `pictures.ChatOpened`, а не `Chat`.** API 4а зовёт `ChatOpened` (он же раз за
  жизнь процесса сверяет через `getChat` беседу без отпечатка фото); `Chat` — по событию беседы. Экрану места хаба —
  `ChatOpened`; списку бесед на «Главной» — `Chat` или чтение действующих картинок соединением, без `getChat` на
  каждую беседу без отпечатка.
- **Добыча в полёте против своей аватарки и стирания.** Добыча фото человека из Telegram, начатая до того, как он
  поставил свою картинку (`own:`) или удалил данные, своим `PutMedia` кладёт фото Telegram поверх `own:` (Ruling 14)
  и заново вставляет картинку человеку, которого `EraseMedia` и удаление из `people` только что стёрли (строка без
  владельца: адреса никто не знает, но данные остались). `PutMedia` для `kind = person` обязан отказать в обоих
  случаях условием в самой записи, а не проверкой до неё: например, пометка «стёрт» или «своя картинка» у человека,
  проверяемая в той же транзакции. Тест — гонка: добыча держится, тем временем `own:` или стирание, добыча
  отпущена — в базе своя картинка или ничего.
- **`Sniff` не смотрит размеры WebP.** В 4а WebP приходит только от Telegram (эмодзи 100×100); свой аватар шага 5
  проверяется `Sniff`-ом, и `RIFF….WEBP` с любым хвостом или WebP 16383×16383 в несколько КиБ прошли бы к каждому
  зрителю встречи. До приёма своих аватарок — разбор заголовка VP8, VP8L и VP8X со сторонами в том же пределе
  `sideMax`, тесты на каждый вид и на обрезанный заголовок.
- **Промахи по адресам картинок — своё ведро.** Сейчас `404` на `/media/` считаются в общее ведро неопознанных
  `strangers` (30 на адрес за 10 минут, Ruling 13). На экране хаба картинок десятки, после `EraseMedia` промахи станут
  обычными, а за NAT оператора ведро общее на всех — отдельный предел промахов картинок заводится вместе с хабом.
- **Таблица `media` только растёт.** Строки `emoji` не заменяются и не чистятся (`PruneMedia` убирает лишь
  заменённые) — админ, перебирающий значки темы, растит таблицу без предела числа строк; фото беседы остаётся после
  ухода бота (`Left`) и переезда группы. Чистить эмодзи, на которые не ссылается ни одна тема
  (`topics.icon_custom_emoji_id`), и снимать картинку беседы при `Left` и переезде.
- **Кэш картинки — `private, max-age=604800, immutable`** (Ruling 23, волна правок 4а): общие кэши (Cloudflare)
  картинку не хранят, браузер — 7 суток, столько же отдаётся заменённая. После «Удалить мои данные» адреса отвечают
  `404` сразу, но браузер, что картинку уже показал, держит её до 7 суток.
