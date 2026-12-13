# Telegram, шаг 6: вход через Telegram на сайте, полка аккаунта, перенос полки устройства — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** человек нажимает на cord.online «Войти через Telegram», подтверждает вход у Telegram — и на любом своём
устройстве видит одно и то же: встречи, сохранённые в аккаунт, свои беседы и «Сейчас идут», друзей; входит в них тем же
участником; «Выйти» и «Удалить мои данные» гасят вход.

**Architecture:** вход — OpenID Connect Telegram (code + PKCE S256), целиком в службе `telegram`: она ведёт человека к
`oauth.telegram.org`, меняет код на `id_token`, проверяет его по ключам Telegram, находит или заводит человека и его
личность (та же, что в Mini App) и ставит **сессию устройства** — случайный номер в cookie `HttpOnly`, хэш которого
лежит в таблице службы (выход и удаление данных стирают строку). Ядро про OIDC не знает: оно получает четыре двери личности —
связать личность с участником по его пропуску (звезда в аккаунт), отвязать, перенести избранное профиля устройства и
ответить о встречах полки — и входит личностью в обычную встречу уже существующей дверью `enterByIdentity` без
ручательства (`admit: false`). Полку аккаунта (список) хранит служба, право входа — строка `room_identities` ядра.
Беседы, «Сейчас идут» и друзья — готовые выборки хаба шага 5.

**Tech Stack:** Go 1.26.12 (служба; JWT и JWKS — стандартной библиотекой, новых модулей нет), Java 25 / Spring (ядро),
React 19 / TS, `@tanstack/react-query` 5 (веб), Postgres 18 (схема `telegram`).

**Spec:** `docs/superpowers/specs/2026-12-08-telegram-online-design.md` (§2 п. 11, §4, §7.12, §7.10 «Удалить мои
данные», §8 — ручки `web/*`, §10 п. 1, §11, §12 п. 4, §13 п. 6). Бриф —
`/opt/cord-ops/ledgers/2026-12-13-telegram-step6/brief-plan.md`. Наследство — `contracts/telegram.md` §8–9 («Шагам 4б, 6 и 8 на заметку»). Документация Telegram —
`https://core.telegram.org/bots/telegram-login`, `https://oauth.telegram.org/.well-known/openid-configuration` (сверено
13.12.2026, раздел «Telegram OIDC»). Строки кода — по `main` 5050c708, **до шага 4б**: после него сверяться с кодом.

**Вне объёма:** вход в клиентах Windows и Android (переход к Telegram там уходит в системный браузер, cookie не
вернётся — нужен вход по коду устройства; отдельный шаг 6.1, «Выбор владельца» п. 4); группы и ручной порядок у встреч
аккаунта; свой аватар с сайта (он меняется в Mini App); «Выйти везде»; факты `insight` и пульт (шаг 8); привязка
встреч, «Это я», гостевые пропуски (шаг 4б); поведение Mini App не меняется.

## Global Constraints

- Ограничения шагов 1–5 действуют целиком (Global Constraints плана `2026-12-12-telegram-step5-hub.md`): по-русски;
  применённые миграции не править (Flyway `V1`–`V21`, службы `0001`–`0009` и `0010`–`0011` шага 4б); номера людей
  Telegram, личность и её хэш, номера встреч ядра не выходят наружу и в журнал.
- **Секреты входа — только именами:** `TELEGRAM_OIDC_CLIENT_ID`, `TELEGRAM_OIDC_CLIENT_SECRET` лежат в
  `.local/telegram-online.env`; файл не читать и не печатать, значения — ни в репозиторий, ни в журнал, ни в вывод
  команд. В журнал и текст ошибки не попадают также `code`, `state`, `nonce`, `code_verifier`, `id_token`, значение
  cookie, пропуск встречи и секрет профиля устройства; `toString` записей ядра с ними — без них.
- Значения Telegram, закреплённые документацией: издатель `https://oauth.telegram.org`; вход
  `https://oauth.telegram.org/auth`; обмен `https://oauth.telegram.org/token`; ключи
  `https://oauth.telegram.org/.well-known/jwks.json`; `response_type=code`; `scope=openid profile`;
  `code_challenge_method=S256`; опознание клиента у обмена — `Authorization: Basic base64(client_id:client_secret)`;
  адрес возврата — ровно `https://cord.online/api/v1/telegram/web/callback`.
- Cookie: `__Secure-cord-tg` (сессия; `Path=/api/v1/telegram/`, `Max-Age=2592000`) и `__Secure-cord-tg-login`
  (попытка входа; `Path=/api/v1/telegram/web/`, `Max-Age=600`); обе `HttpOnly; Secure; SameSite=Lax`, без `Domain`.
- Автор коммитов — `Claude <noreply@anthropic.com>`; в конце сообщения — строка `Co-Authored-By` модели-исполнителя.
  Worktree — от свежего `origin/main`, а пока GitHub недоступен — от локального `main` после слияния шага 4б; не
  более двух субагентов сразу. Задачи 1, 2, 3, 5, 6 (доступ и безопасность) — Fable; 4, 7, 8, 10, 11 — Opus;
  выкатки 9 и 12 ведёт контролёр.
- Ядро — скилл `cord-server-tests`: Maven в контейнере, `fmt:format` перед тестами, перед слиянием полный
  `fmt:check verify` (в фоне, ~35 мин). **Миграция Flyway шагу не нужна** (`room_identities` — V20); если при
  исполнении она всё же понадобится — следующий номер после занятого шагом 4б (уточнить при исполнении:
  `ls server/src/main/resources/db/migration | sort -V | tail -3`). Внутренние двери в `contracts/openapi.json` не
  входят; `Favorite.owner` (задача 2) — только `backlog/bin/gen-contracts.sh`.
- Служба — образом Go из README («Проверка»): `gofmt`, `go vet`, `go test ./...`, `go test -race ./...`; тесты в сеть
  не ходят (Telegram и ядро — подменные серверы `httptest`). Миграция службы — следующий свободный номер после
  `0011_passes.sql` шага 4б, то есть `0012_web.sql` (в плане — `00NN_web.sql`; уточнить при исполнении: `ls
  services/telegram/internal/store/migrations`); только добавляет, проходит `TestTwoMigratorsAtOnce`. Реестр отказов —
  `python3 scripts/errors_registry.py --check`: шаг вводит ровно три кода (`TG_WEB_SESSION`, `TG_WEB_ORIGIN`,
  `TG_SHELF_FULL`).
- Веб: тексты — каталог i18n, 8 языков в том же изменении (скилл `cord-i18n`); экраны — скилл `frontend-design` от
  раздела «Выбор владельца»; Superdesign не использовать; кадры — `web/scripts/home-shots.mjs`,
  `settings-shots.mjs` (скилл `cord-verify-ui`): 320/390/768/1280/1920, обе темы, `ru` и `de`. CSP сайта не меняется:
  ни скриптов, ни кадров Telegram на странице нет — вход идёт переходом, а не всплывающим окном.
- **Задачи 10 и 11 не начинать до ответа владельца** («Выбор владельца» п. 1 и 2). Задачи 1–9 от облика не зависят.
- К продукту и Telegram исполнители задач 1–8, 10, 11 не ходят; выкатка — задачи 9 и 12, без идущих встреч
  (`CORD_INSTALL=/opt/ModernStreamingSystem backlog/bin/active-meetings.sh`), метки отката — до выкатки.

## Review Focus

1. **Чужой компьютер: вошёл, зашёл во встречу из аккаунта, нажал «Выйти».** На устройстве не остаётся ни полки
   аккаунта, ни бесед, ни строки «Недавние» с пропуском этой встречи, ни сохранённого списка; полка устройства цела —
   тесты в задаче 7 (`signOutLeavesNoAccountTraces`, `accountEntryStaysOutOfRecents`) и задаче 5
   (`TestLogoutClosesOnlyThisDevice`).
2. **Возврат от Telegram пришёл не так.** Страницу возврата обновили или открыли повторно, человек отказался у
   Telegram, возврат открыт в другом браузере, ссылку возврата подсунул посторонний, прошло больше 10 минут, вход
   начат в двух вкладках: человек видит главную с одной понятной фразой, сессия не ставится, ответа-JSON и `500` нет — тесты в
   задаче 5 (`TestCallbackTwiceGivesExpired`, `TestCallbackWithoutBindingCookie`, `TestCallbackForeignState`,
   `TestCallbackDenied`, `TestCallbackAfterTenMinutes`, `TestTwoTabsBothFinish`).
3. **«Удалить мои данные» в Mini App, пока сайт открыт или человек сидит во встрече, вошедшей из аккаунта.** Сайт на
   следующем же запросе тихо становится «не вошёл» (без экрана ошибки), человек из встречи выходит, его пропуск мёртв
   на всех устройствах, а полка устройства цела и по ней он возвращается — тесты в задаче 2
   (`forgetInOrdinaryRoomKillsPass`, `forgetKeepsDeviceShelf`), задаче 4
   (`TestEraseDropsWebSessionsAndShelf`), задаче 5 (`TestErasedPersonSessionIsRefused`) и задаче 7
   (`sessionGoneTurnsSignedOutQuietly`).
4. **Встречу с полки аккаунта потом привязали к беседе (шаг 4б), а человек в беседе не состоит — или его исключили.**
   Вход с полки не обходит членство: служба спрашивает Telegram, ядро без ручательства в такую встречу не пускает —
   тесты в задаче 2 (`knownIdentityWithoutVouchIsStoppedByPlaceLock`) и задаче 6
   (`TestEnterBoundShelfRoomAsksMembership`, `TestEnterBoundShelfRoomNotMember`).
5. **Telegram или ядро молчат.** Telegram не ответил на обмен кода, сменил ключи подписи, ответил мусором: вход — «не
   получилось, попробуйте ещё раз», а уже вошедшие работают (сессия от Telegram не зависит). Ядро не ответило: главная
   показывает полку аккаунта по последним известным названиям и беседы без «Сейчас идут», полка устройства видна —
   тесты в задаче 3 (`TestExchangeTelegramSilent`, `TestKeysRotate`), задаче 6 (`TestHomeWithoutCore`) и задаче 7
   (`homePollFailureKeepsList`).

Облик (320 px, длинные имена, восемь языков, клавиатура) проверяют кадры и тесты задач 10 и 11.

## Telegram OIDC: что сверено 13.12.2026

| Что | Значение | Откуда |
| --- | --- | --- |
| discovery | `https://oauth.telegram.org/.well-known/openid-configuration`; служба его не читает — адреса зашиты | сам документ |
| authorize | `GET https://oauth.telegram.org/auth?client_id&redirect_uri&response_type=code&scope&state&code_challenge&code_challenge_method=S256` | документация |
| token | `POST https://oauth.telegram.org/token`, форма `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`; `Authorization: Basic`; ответ `access_token`, `token_type`, `expires_in`, `id_token` | документация; discovery: `client_secret_basic`, `client_secret_post` |
| jwks | `https://oauth.telegram.org/.well-known/jwks.json`; подпись `RS256` (по умолчанию) или `ES256`; `EdDSA` и `ES256K` Telegram даёт только со `scope=openid` | документация, discovery |
| userinfo | нет | документация |
| scope | `openid` (обязателен: `sub`, `iss`, `iat`, `exp`), `profile` (`id`, `name`, `preferred_username`, `picture`), `phone`, `telegram:bot_access` | документация |
| claims | `iss`, `aud` (Client ID), `sub`, `iat`, `exp`, `id` (число — номер человека в Telegram), `name`, `given_name`, `family_name`, `preferred_username`, `picture` | пример в документации |
| PKCE | `S256` и `plain` поддержаны; «рекомендован» | discovery, документация |
| `redirect_uri` | только заранее внесённые в BotFather адреса (Login Widget → Allowed URLs: источник сайта и точный адрес возврата) | документация |

- **`sub` — не номер человека:** в примере `sub` и `id` разные. Человека учёта (`people.user_id`) называет `id`, а он
  приходит только со `scope=profile`.
- **`nonce`** описан только у JS-библиотеки Telegram; в ручном потоке о нём ни слова. **Отказ человека** (что
  приходит на адрес возврата), **срок кода** и **повторный вход без вопроса** не описаны.

## Решения архитектора

Каждое — с ценой ошибки. Имена и значения из этого раздела — обязательные для задач.

1. **Токен проверяет служба, ядро про вход не знает** — у службы уже есть люди, личности, отзыв и ключи; ядру хватает
   хэша личности. Цена ошибки: вход на сайте лежит вместе со службой; встречи и полка устройства от неё не зависят.
2. **Человека называет `id`, `scope=openid profile`; телефон и `telegram:bot_access` не просим** — меньше данных и
   короче вопрос у Telegram. Цена: если владелец переключит подпись на `EdDSA`/`ES256K`, Telegram отвергнет
   `profile` и вход встанет (в OWNER-ACTIONS — «алгоритм не менять»).
3. **JWT и JWKS — стандартной библиотекой Go** (`crypto/rsa`, `crypto/ecdsa`), только `RS256` и `ES256`, без нового
   модуля — как свой HKDF в `internal/keys`. Цена: свой разбор токена — зона ошибок; закрыта таблицей тестов задачи 3
   (`none`, подмена алгоритма, чужой ключ, сроки).
4. **`nonce` шлём всегда; в токене он есть — должен совпасть, нет — не отказ.** Токен приходит службе напрямую от
   Telegram по TLS в ответ на код с PKCE, так что `nonce` здесь — второй слой. Цена: никакой, если Telegram его не
   вернёт; строгий отказ при его отсутствии сломал бы вход целиком.
5. **Попытка входа — строка `web_logins`, одноразовая** (`DELETE … RETURNING`), а в cookie — отдельный случайный
   «якорь браузера»; `state` из адреса без якоря в cookie этого браузера не принимается. Так повтор возврата и чужая
   ссылка возврата отвергаются и при двух процессах службы в минуту выкатки. Цена: неопознанный запрос заводит строку
   на 10 минут — держит предел 10 начал входа с адреса за 10 минут.
6. **Начало входа — `POST web/login`, ответ `{url}`** (проект называл `GET`): страница сама уходит по адресу. Чужой
   сайт не может начать вход за человека переходом, а отказ («вход выключен») виден без ухода со страницы. Цена:
   без JavaScript входа нет — как и всего Cord.
7. **Сессия устройства — случайные 32 байта в cookie, в базе — SHA-256** (`web_sessions`), а не подписанный токен, как
   у Mini App: «Выйти» обязан гасить вход на украденной копии cookie, а срок здесь — недели. Срок: 30 суток без
   захода, 180 суток всего, не больше 10 устройств на человека (одиннадцатое вытесняет самое давнее). Цена: запрос к
   базе на каждый запрос сайта к службе — он уже есть (проверка отзыва).
8. **Удаление данных гасит вход дважды:** строки `web_sessions` и `shelf` уходят каскадом с человеком, и обёртка
   сверяет отзыв (`unrevoked`) по времени создания сессии. Цена: нет.
9. **Запросы сайта с изменением — только со своего источника:** `Origin` ровно `https://cord.online` и заголовок
   `X-Cord-Web: 1`, иначе `403 TG_WEB_ORIGIN`. `SameSite=Lax` одной не хватает: `admin.cord.online` и узлы
   `<id>.cord.online` для браузера — тот же сайт. Цена: клиент без `Origin` у `POST` (таких браузеров нет) не войдёт.
10. **Куда вернуть после входа — слово из списка** (`home`, `settings`), а не адрес: открытой переадресации нет;
    `redirect_uri` — постоянная настроек службы, из запроса не берётся никогда и уходит Telegram дважды одна и та же
    (вход и обмен). Итог входа — параметр `?tg=` главной (`ok`, `cancelled`, `expired`, `failed`, `closed`). Цена: нет.
11. **Полка аккаунта — таблица `shelf` службы; право входа — строка `room_identities` ядра.** Служба помнит последнее
    известное название и код (главная живёт и без ядра), истину о встрече каждый раз спрашивает у ядра. Цена: два
    места учёта; расхождение лечится само — ядро отвечает `gone`, служба стирает строку.
12. **«Без предела» — без продуктового предела; технический потолок 500 встреч на человека** (`409 TG_SHELF_FULL`).
    Встреча, в которую не заходили 7 суток, уходит сама (`saved-room`), так что до потолка человек не дойдёт; он —
    от автомата при публичном боте. Цена: человек с 500 живыми встречами получит отказ (в отчёте владельцу названо).
13. **Звезда в аккаунт и перенос полки идут через службу:** пропуск встречи (звезда) и секрет профиля устройства
    (перенос) едут в теле запроса службе, она передаёт их ядру ключом службы и не хранит. Обладатель секрета профиля и
    так владеет этой полкой — прав не прибавляется. Цена: секрет профиля проходит через память службы.
14. **Кто из двух участников останется за личностью** (личность уже связана во встрече, а приходит другой участник):
    создатель побеждает не-создателя, иначе остаётся прежний. Это и есть «вход тем участником, у кого больше прав».
    Цена: гость, сохранивший встречу раньше, а потом вошедший создателем с другого устройства и нажавший звезду,
    становится создателем и в аккаунте — так и задумано.
15. **Встреча, закрытая местом, на полку аккаунта не кладётся и без ручательства не открывается.** `link` и перенос
    её пропускают (`TELEGRAM_ONLY`), ядро на `admit: false` для известной личности в такой встрече отвечает
    `403 TELEGRAM_ONLY`, служба для привязанной встречи полки идёт дорогой двери беседы (членство, `admit: true`).
    Цена: создатель обычной встречи, привязанной к беседе, в которой он не состоит, со второго устройства через
    аккаунт не войдёт — на своём устройстве входит как раньше (spec §4).
16. **Забывание личности — по правилу шага 4б (его решение Р11), без своего:** участник, связанный с личностью,
    выходит из встречи, и его пропуск гаснет (`secretHash`) — и в обычной встрече, и у участника, вошедшего по коду и
    потом сохранившего встречу в аккаунт. Шаг 6 правило не меняет, а закрепляет тестами для обычной встречи: запись
    избранного устройства цела, и по ней человек возвращается. Цена: «Удалить мои данные» выводит человека и из
    обычной встречи, где он сидит со своего устройства, если она сохранена в аккаунт; второе правило («рождён на
    устройстве — остаётся») дало бы два поведения одной кнопки.
17. **Пометка «Telegram» в обычной встрече — у участника, связанного с личностью:** вошёл с полки аккаунта или нажал
    звезду, будучи вошедшим (пометка появляется сразу). Вошедший, зашедший по коду и не сохранивший встречу,
    не помечен: ядро о его входе на сайте не знает, а связь держала бы каждую его встречу неделю. Цена: один и тот же
    человек бывает с пометкой и без — вопрос вынесен владельцу (п. 3 «Выбора»).
18. **Имя:** в обычной встрече — то, что человек ввёл на экране входа; во встрече беседы — из Telegram, как в Mini
    App. `X-Cord-Client` ядру — слово клиента сайта (`web`, `desktop`, `android`; иное — `web`), а не `telegram`:
    «откуда» в аналитике остаётся правдой. Цена: нет.
19. **Встречи аккаунта не пишутся в «Недавние» устройства** и не кэшируются в `localStorage`; на устройстве живёт
    только отметка «здесь входили» (`cord:tg-signed:v1`) — без неё главная службу о входе не спрашивает (иначе каждый
    гость сайта тратил бы предел отказов без опознания своего адреса). Цена: вошедший не видит встречу аккаунта в
    «Недавних» — она в списке аккаунта.
20. **Выход не гасит пропуск уже выданного сеанса встречи.** Кто успел вынуть пропуск из памяти вкладки, вернётся по
    нему, пока человек не войдёт в эту встречу снова (новый вход заменяет сеанс). Цена: принята — так же ведёт себя
    любая встреча на чужом компьютере сегодня; честного следующего человека закрывает решение 19.
21. **Фото — прежней добычей Bot API (`pictures.Person`), адрес `picture` из токена не скачиваем** (нет запросов по
    адресу из чужих данных). Цена: у вошедшего, ни разу не открывавшего бота, фото может не добыться — буква; тогда
    отдельной правкой брать `picture` с узлов Telegram.
22. **Ступени включения — `TELEGRAM_WEB_LOGIN=off|testers|on`** (по умолчанию `off`): `testers` пускает только
    `TELEGRAM_TESTERS`, кнопку показывает устройство, открывшее `https://cord.online/?tg-preview=1`; `on` — всем.
    Цена: лишняя переменная; зато выключение — одна строка без отката образов.
23. **Вошедший у встречи на обеих полках входит аккаунтом**, кроме случая «на устройстве создатель, в аккаунте нет» —
    тогда устройством (`Favorite.owner`, задача 2). Звезда вошедшего сохраняет в аккаунт; снятие звезды убирает с
    обеих полок. Закрепление и своё название у встреч аккаунта есть, групп и ручного порядка нет (порядок —
    закреплённые, затем по последнему входу). Цена: вошедший не может положить новую встречу в группу — только
    встречи полки устройства.

## Стыки с шагом 4б

План 4б (`docs/superpowers/plans/2026-12-13-telegram-step4b-bind.md`, две волны) исполняется раньше. Сверено с ним в
том виде, в каком он лежит рядом; разойдётся исполнение — имена берутся из кода, смысл тот же.

| Что | Что даёт 4б | Что делает шаг 6 |
| --- | --- | --- |
| Миграции службы | `0010_binding.sql`, `0011_passes.sql` | своя — следующая, `0012_web.sql`; в плане — `00NN_web.sql` |
| Flyway | не вводит (`V22` — запасной номер) | не вводит; понадобится — следующий свободный |
| Связь личности с участником | `…/host` и `…/unhost` («Это я»): только создатель, только встреча, привязанная к месту, иначе `409 HOST_UNAVAILABLE` | вторая пара дверей `…/link`, `…/unlink` с обратным условием (любой участник, только обычная встреча); общий `linkIdentity` |
| Забывание гасит пропуск | `forgetIdentity` меняет `secretHash` сеансов личности (Р11), тест `forgetRotatesCredential` | не меняет; тесты обычной встречи (задача 2) |
| `PUT …/flags` | снятие `placeLocked` обнуляет `closedWith` и объявляется сидящим | опирается: отвязанная встреча снова открывается с полки без ручательства |
| `GET /api/v1/telegram/catalog` | `{username, ready}`, `Cache-Control: max-age=60` | поле `login` (задача 5); веб читает каталог тем же запросом, что панель «Подключить Telegram» |
| Гость | у гостя своя личность и `via: "guest"` | на полку гость не сохраняет: `link` отвечает `403` участнику с `via == "guest"` |
| Отказы | свои коды `TG_CODE_*`, `TG_PASS_*`, `TG_MEETING_IDLE` | ещё три; число в `TestRefusalsAreTheContract` — от числа после 4б |

Если шаг 6 начнут до слияния волны 4б-2, задачи 1–9 от неё не зависят; от волны 4б-1 зависят строки «Забывание» и
«`catalog`» — без них исполнитель делает их сам по тексту плана 4б (его задачи 1 и 3).

---

### Task 1: Ядро — двери личности для полки аккаунта

**Files:**
- Modify: `server/src/main/java/dev/mikki/stream/api/TelegramController.java`, `room/Contracts.java` (рядом с
  `PlacePresence`), `room/RoomService.java` (рядом с `linkIdentity` :633 и `identityPresence` :1694)
- Test: `server/src/test/java/dev/mikki/stream/TelegramRoomsTest.java` (идёт и как `TelegramRoomsPostgresTest`)

**Interfaces:**
- `Contracts.ShelfRoom(String roomId, String state, String title, String code, int people, boolean owner, boolean
  bound)`. `state`: `gone` — встречи нет или личность в ней не связана с участником из `room.members` (прочие поля —
  `null`, `0`, `false`: название чужой встречи не раскрывается); `closed`, `live`, `open` — как у `PlacePresence`.
  `people` — люди на связи; `owner` — связанный участник создатель; `bound` — встреча закрыта местом.
- `RoomService.linkByPass(String roomId, String identityHash, String credential, Look look): ShelfRoom`
  (`@Transactional`). Порядок: без замков — `authenticate` (сменённый сеанс и `REMOVED` — `403`), `historyAllowed`,
  `member.human()`, участник не гость (`via` не `"guest"`) — иначе `403 FORBIDDEN`; затем `rooms.lockGlobal()`, `lock(roomId)`, те же проверки ещё раз;
  `placeGate(room)`; связь по решению 14; у связанного участника `via = "telegram"`, а `avatar = look.avatar()` —
  только если своей картинки нет; изменилось видимое — `room.changed`, запись, `RoomChanged`.
- `RoomService.unlinkIdentity(String roomId, String identityHash): void`: общий замок, замок встречи; встреча закрыта
  местом или связи нет — ничего; иначе строка `room_identities` удалена, у её участника сняты `via` и картинка по
  образцу `TelegramController.AVATAR` (свою data URI не трогать).
- `RoomService.importFavorites(String identityHash, String profileHash, Look look): List<ShelfRoom>`: общий замок;
  избранное профиля по `room_id` (не больше 50 строк), по каждой — замок встречи; пропускаются: встречи нет,
  участника строки нет в `room.members`, встреча закрыта местом; остальное — как `linkByPass` с участником строки.
- `RoomService.shelf(String identityHash, List<String> roomIds): List<ShelfRoom>` — без замков, порядок ответа —
  порядок запроса.
- Двери (`TelegramController`, записи с `toString` без личности, пропуска, профиля и картинки):
  `POST /internal/telegram/rooms/{roomId}/link` `IdentityLink(identity, @NotBlank @Size(max = 512) credential,
  @Pattern(AVATAR) avatar)` → `ShelfRoom`; `POST …/rooms/{roomId}/unlink` `IdentityUnlink(identity)` → `204`;
  `POST /internal/telegram/identities/import` `IdentityImport(identity, @NotNull @Pattern("[A-Za-z0-9_-]{43}")
  profile, avatar)` → `List<ShelfRoom>`; `POST /internal/telegram/shelf` `ShelfAsk(identity, @NotNull @Size(max = 100)
  List<@NotNull UUID> rooms)` → `List<ShelfRoom>`.
- Пределы у `link` и `import` (как у избранного, `FavoriteController.caller`): `limits.address("shelf-ip:" + адрес,
  120)` при адресе от службы и `limits.member("shelf:" + identityHash, 60)`.

- [ ] **Step 1: Тесты** (`TelegramRoomsTest`):
  - `linkByPassMakesMemberReachableByIdentity`: обычная встреча `host()`, гость вошёл по коду, оба на связи; `link`
    пропуском гостя → `200`, `state == "live"`, `people == 2`, `owner == false`, `bound == false`; затем
    `enterByIdentity(admit = false)` → `200`, тот же человек новым сеансом, `via == "telegram"`.
  - `linkMarksMemberAtOnce`: после `link` снимок встречи несёт у участника `via: "telegram"` и присланную картинку;
    у участника со своей data URI картинка прежняя.
  - `linkPrefersOwner`: личность связана с гостем; `link` пропуском создателя → личность у создателя (`owner ==
    true`); обратный порядок — создатель остаётся.
  - `linkRefusals`: чужой пропуск, сменённый сеанс, ожидающий в лобби (`historyAllowed == false`), пропуск бота,
    пропуск гостя (`via == "guest"`, шаг 4б) — `403`; встреча беседы (`createAs`) — `403 TELEGRAM_ONLY`; встречи нет — `404 ROOM_NOT_FOUND`; ни в одном случае
    строки `room_identities` не появилось.
  - `unlinkDropsRowAndMark`: после `unlink` строки нет, `via` снят, `enterByIdentity(admit = false)` →
    `403 IDENTITY_UNKNOWN`; у встречи беседы `unlink` ничего не меняет; повтор — `204`.
  - `importLinksEveryFavorite`: у профиля три избранных (одна — встреча беседы создателя, одна удалена) → ответ из
    одной встречи, связана одна; профиль не по образцу — `400`.
  - `shelfTellsOnlyLinkedRooms`: связанная открытая, связанная завершённая, чужая, случайный UUID → `open`/`live`,
    `closed`, `gone` без названия, `gone`; порядок — как в запросе; 101 встреча — `400`.
  - `shelfDoorsNeedServiceKey`: четыре двери с одним `X-Internal-Secret` — `403` (дополнить
    `identityDoorsNeedServiceKeyBehindGateway`).
- [ ] **Step 2:** FAIL (`-Dtest='TelegramRoomsTest'`). **Step 3:** реализовать. **Step 4:** PASS
  `-Dtest='TelegramRooms*Test,RoomServiceTest,ServerAccessTest'`.
- [ ] **Step 5: Commit** — «Ядро: полка аккаунта — связать личность по пропуску, отвязать, перенести избранное,
  ответить о встречах».

### Task 2: Ядро — вход без ручательства, забывание в обычной встрече, `Favorite.owner`

**Files:**
- Modify: `room/RoomService.java` (`enterByIdentity` :579), `room/FavoriteService.java` (`Favorite`, `list`),
  `contracts/openapi.json` и `web/src/api/generated.ts` — только `backlog/bin/gen-contracts.sh`
- Test: `TelegramRoomsTest`, тест избранного, где сейчас проверяется `FavoriteService.list`

**Interfaces:**
- `enterByIdentity`: личность известна, `admit == false`, встреча закрыта местом → `placeGate(room)` до
  `returnMember`. Неизвестная личность без ручательства отвечает, как прежде, `403 IDENTITY_UNKNOWN`.
- `forgetIdentity` — код шага 4б (Р11), без правок: задача только закрепляет его поведение в обычной встрече. Если
  тесты ниже покажут, что участник обычной встречи не выходит или его пропуск жив, — довести `forgetIdentity` до
  правила Р11 и здесь.
- `FavoriteService.Favorite` получает последним полем `boolean owner` (`member != null && member.owner`).

- [ ] **Step 1: Тесты:**
  - `knownIdentityWithoutVouchIsStoppedByPlaceLock` (Review Focus 4): обычная встреча, личность связана (`link`),
    затем `telegramFlags(room, true, true)` → `enterByIdentity(admit = false)` → `403 TELEGRAM_ONLY`; с `admit = true`
    → `200`; флаги сняты → `admit = false` снова `200`.
  - `forgetInOrdinaryRoomKillsPass` (Review Focus 3): личность вошла в обычную встречу с полки и сидит;
    `forgetIdentity` → участник `LEFT`, остальные видят выход, снимок и `rejoin` его пропуском → `403`, строки
    `room_identities` нет, `enterByIdentity(admit = false)` → `403 IDENTITY_UNKNOWN`.
  - `forgetKeepsDeviceShelf` (Review Focus 3): гость вошёл по коду с профилем устройства, сохранил встречу в
    избранное устройства и в аккаунт (`link`); `forgetIdentity` → запись `favorites` этого профиля цела, `POST
    /api/v1/favorites/{id}/join` этим профилем → `200`, человек снова во встрече, пометки `via` у нового сеанса нет.
  - `favoriteCarriesOwner`: избранное создателя — `owner == true`, гостя — `false`, участника нет — `false`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; `backlog/bin/gen-contracts.sh` (в разнице — только `owner`).
  **Step 4:** PASS точечно; затем в фоне полный `mvn -B -pl server fmt:check verify` — 0 падений, итог в журнал
  исполнения.
- [ ] **Step 5: Commit** — «Ядро: вход личностью без ручательства не открывает встречу беседы»; «Контракты: создатель
  в записи избранного».

### Task 3: Служба — Telegram OIDC (`internal/oidc`)

**Files:**
- Create: `services/telegram/internal/oidc/oidc.go`, `keys.go` (JWKS), `token.go` (разбор и проверка `id_token`),
  `oidc_test.go`, `token_test.go`
- Modify: `internal/config/config.go`, `config_test.go`

**Interfaces:**
- `config.Config`: `OIDCClientID string` (`TELEGRAM_OIDC_CLIENT_ID`), `OIDCClientSecret Secret`
  (`TELEGRAM_OIDC_CLIENT_SECRET`), `OIDCIssuer string` (`TELEGRAM_OIDC_ISSUER`, по умолчанию
  `https://oauth.telegram.org`), `WebOrigin string` (`TELEGRAM_WEB_ORIGIN`, по умолчанию — схема и узел
  `TELEGRAM_MINIAPP_URL`), `WebLogin string` (`TELEGRAM_WEB_LOGIN`: `off`, `testers`, `on`; пусто — `off`, иное слово —
  ошибка запуска). Строка запуска называет `web_login` и есть ли пара клиента (`oidc: true|false`) — без значений.
- `oidc.Config{Issuer, ClientID string; ClientSecret config.Secret; RedirectURI string; HTTP *http.Client; Now
  func() time.Time}`; `oidc.New(Config) *Client`; `(*Client).Ready() bool` — пара клиента задана.
- `oidc.Attempt{State, Nonce, Verifier string}` — по 32 байта `crypto/rand`, base64url без `=` (43 знака);
  `oidc.NewAttempt() (Attempt, error)`; `oidc.Challenge(verifier string) string` — base64url без `=` от SHA-256.
- `(*Client).AuthURL(a Attempt) string` — параметры из Global Constraints и `nonce`.
- `oidc.Person{UserID int64; First, Last, Username string; IssuedAt time.Time}`; `(*Client).Exchange(ctx, code string,
  a Attempt) (Person, error)`. Ошибки: `ErrUnavailable` (Telegram не ответил: сеть, срок, `5xx`), `ErrRefused` (обмен
  отвергнут: `4xx`), `ErrToken` (токен не принят).
- Сроки и пределы: запрос к Telegram — 8 с, без переадресаций, ответ не больше 64 КиБ; ключи помнятся час;
  незнакомый `kid` — перечитать, но не чаще раза в минуту; RSA — не короче 2048 бит, EC — только P-256.
- Проверка токена: три части; `alg` — `RS256` или `ES256` и подходит виду ключа с этим `kid`; подпись; `iss` равен
  издателю; `aud` — строка, равная Client ID, или массив из одной такой строки; `exp` позже «сейчас − 60 с»; `iat` не
  позже «сейчас + 60 с» и не старше 10 минут; `nonce` — если есть, равен присланному (решение 4); `id` — целое
  больше нуля (число JSON, разбор через `json.Number`). Имя — `given_name` и `family_name`, а если обоих нет — `name`
  целиком в `First`.

- [ ] **Step 1: Тесты** (издатель — `httptest`, ключи RSA и P-256 рождаются в тесте):
  - `TestChallengeVector`: `Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") ==
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"` (RFC 7636, приложение B).
  - `TestAuthURL`: адрес начинается с `<issuer>/auth?`, параметры — ровно `client_id`, `redirect_uri`,
    `response_type=code`, `scope=openid profile`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`.
  - `TestExchangeHappy` (RS256 и ES256): запрос обмена несёт `Authorization: Basic` пары клиента, форму
    `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`; итог — `Person{UserID:
    987654321, First: "John", Last: "Doe", Username: "johndoe"}`.
  - `TestTokenRefused` — таблица, каждая строка даёт `ErrToken`: `alg: none`; `HS256` с открытым ключом как секретом;
    `RS256` с ключом EC; чужой ключ; `iss` иной; `aud` иной; `aud` — массив из двух; `exp` в прошлом; `iat` на 5
    минут вперёд; `iat` старше 10 минут; `nonce` иной; `id` строкой, нулём, дробью, нет вовсе; две части вместо
    трёх; токена в ответе нет.
  - `TestNonceAbsentIsAccepted` (решение 4).
  - `TestKeysRotate` (Review Focus 5): токен с новым `kid` — ключи перечитаны один раз, вход принят; второй
    незнакомый `kid` в ту же минуту — `ErrToken` без запроса ключей.
  - `TestExchangeTelegramSilent` (Review Focus 5): обмен отвечает `503`, рвёт соединение, молчит дольше срока, шлёт 1
    МиБ — `ErrUnavailable`; `400` — `ErrRefused`; переадресация не выполняется.
  - `TestNothingSecretInErrors`: текст любой ошибки не содержит кода, `code_verifier`, секрета клиента и токена.
  - `config_test.go`: имена переменных, значения по умолчанию, `TELEGRAM_WEB_LOGIN=maybe` — ошибка.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS `go test ./internal/oidc/... ./internal/config/...`,
  `-race`. **Step 5: Commit** — «Telegram: вход по OpenID Connect — обмен кода и проверка id_token».

### Task 4: Служба — учёт входа и полки

**Files:**
- Create: `internal/store/migrations/00NN_web.sql`, `internal/store/web.go`, `web_test.go`, `internal/store/shelf.go`,
  `shelf_test.go`
- Modify: `internal/store/meetings.go` (`EnsureIdentity` :60), `internal/poller/poller.go` (`prune` :333), README
  службы («База»)

**Interfaces:**
- `00NN_web.sql` (шапка — шаг 6, spec §7.12):
  - `web_logins(state_hash bytea PRIMARY KEY, binding_hash bytea NOT NULL, verifier text NOT NULL, nonce text NOT
    NULL, return_to text NOT NULL CHECK (return_to IN ('home', 'settings')), expires_at timestamptz NOT NULL)`, оба
    хэша — `CHECK (octet_length(...) = 32)`; индекс по `expires_at`.
  - `web_sessions(token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32), user_id bigint NOT NULL
    REFERENCES people (user_id) ON DELETE CASCADE, created_at, seen_at, expires_at timestamptz NOT NULL)`; индекс
    `(user_id, created_at)`.
  - `shelf(user_id bigint NOT NULL REFERENCES people (user_id) ON DELETE CASCADE, room_id uuid NOT NULL, saved_at,
    entered_at timestamptz NOT NULL DEFAULT now(), pinned boolean NOT NULL DEFAULT false, alias text CHECK
    (char_length(alias) <= 80), title text, code text, PRIMARY KEY (user_id, room_id))`; индекс `(user_id, pinned
    DESC, entered_at DESC)`.
- Значения: `WebLoginTTL = 10 * time.Minute`, `WebSessionIdle = 30 * 24 * time.Hour`, `WebSessionMax = 180 * 24 *
  time.Hour`, `WebSessionsPerPerson = 10`, `ShelfMax = 500`; `ErrShelfFull`.
- `StartWebLogin(ctx, WebLogin{StateHash, BindingHash []byte; Verifier, Nonce, ReturnTo string; ExpiresAt
  time.Time}) error`; `TakeWebLogin(ctx, stateHash []byte, now time.Time) (WebLogin, bool, error)` — одной командой
  `DELETE … RETURNING`, просроченная — `false`; `PruneWebLogins(ctx, now)`.
- `OpenWebSession(ctx, tokenHash []byte, userID int64, now time.Time, issue Issue) error` — в `guarded`: вставка,
  лишние сверх десяти самых свежих удалены, отзыв — последней командой (`ErrRevoked`); `WebSession(ctx, tokenHash,
  now) (WebSession{UserID int64; CreatedAt, ExpiresAt time.Time; Renewed bool}, bool, error)` — истёкшая — `false`;
  `seen_at` старше часа — обновить, `expires_at = min(now + WebSessionIdle, created_at + WebSessionMax)`, `Renewed =
  true`; `CloseWebSession(ctx, tokenHash)`; `PruneWebSessions(ctx, now)`.
- `ShelfPut(ctx, userID int64, rooms []ShelfSeen, now time.Time, issue Issue) (added int, err error)` — в `guarded`,
  уже лежащие обновляют название и код, сверх `ShelfMax` — `ErrShelfFull` без записи; `ShelfSeen{RoomID, Title, Code
  string}`; `ShelfNote(ctx, userID, rows []ShelfSeen)` — последние известные название и код; `ShelfEntered(ctx,
  userID, roomID, now)`; `ShelfEdit(ctx, userID, roomID, pinned *bool, alias *string) (ShelfRow, bool, error)`;
  `ShelfDrop(ctx, userID, roomIDs ...string)`; `Shelf(ctx, userID) ([]ShelfRow, error)` — закреплённые, затем по
  `entered_at` убыванию; `ShelfRow{RoomID string; SavedAt, EnteredAt time.Time; Pinned bool; Alias, Title, Code
  string}`; `ShelfHas(ctx, userID, roomID) (bool, error)`; `ShelfCount(ctx, userID) (int, error)`; `BoundPlaces(ctx,
  roomIDs []string) (map[string]string, error)` — встреча → место действующей привязки.
- `EnsureIdentity`: пустой язык не затирает прежний (у входа на сайте языка Telegram нет).

- [ ] **Step 1: Тесты:** `TestWebLoginIsTakenOnce` (второй `Take` — `false`; просроченная — `false`);
  `TestWebSessionLifetime` (жива 29 суток без захода, мертва на 31-е; при заходах раз в неделю мертва после 180
  суток; `Renewed` не чаще раза в час); `TestEleventhDeviceDropsOldest`; `TestOpenWebSessionRevoked` (отзыв позже
  `issue.At` → `ErrRevoked`, строки нет); `TestEraseDropsWebSessionsAndShelf` (Review Focus 3: после `Erase` ноль
  строк в обеих таблицах, `WebSession` — `false`); `TestShelfPutIsIdempotentAndCapped` (501-я — `ErrShelfFull`,
  повтор той же — не ошибка); `TestShelfOrder`; `TestBoundPlaces` (снятая привязка не в счёт);
  `TestEnsureIdentityKeepsLanguage`; `TestTwoMigratorsAtOnce` проходит.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; чистка `PruneWebLogins` и `PruneWebSessions` — в часовом `prune`.
  **Step 4:** PASS `go test ./internal/store/... ./internal/poller/...`, `-race`.
- [ ] **Step 5: Commit** — «Telegram: учёт входа на сайте и полки аккаунта».

### Task 5: Служба — вход, возврат, выход, сессия устройства

**Files:**
- Create: `internal/api/web.go`, `web_test.go`
- Modify: `internal/api/api.go` (`Options`, `New`, отказы, пределы), `main.go` (сборка `oidc.Client`), `limits_test.go`,
  `infra/caddy-node-test.sh` (случаи шлюза), `contracts/errors.json` (скриптом)

**Interfaces:**
- `Options`: `OIDC *oidc.Client`, `WebLogin string`, `WebOrigin string`, `Tester func(userID int64) bool`.
- Отказы: `refuseWebSession = {401, "TG_WEB_SESSION", "Вход через Telegram закончился. Войдите ещё раз"}`,
  `refuseWebOrigin = {403, "TG_WEB_ORIGIN", "Запрос пришёл не со страницы Cord"}`, `refuseShelfFull = {409,
  "TG_SHELF_FULL", "В аккаунте уже 500 встреч. Уберите одну, чтобы добавить эту"}`.
- Пределы: `webLoginsPerIP = 10` и `webCallbacksPerIP = 20` за 10 минут (адрес от шлюза, IPv6 — `/64`).
- `GET catalog` → `{"username", "ready", "login"}`; `login` — `WebLogin == "on"` и `OIDC.Ready()` (см. «Стыки»).
- `POST web/login`, тело `{"return"?: "home" | "settings"}` (нет — `home`) → `200 {"url"}` и cookie попытки. Проверки:
  источник (решение 9) → предел → готовность и `WebLogin != "off"` и `OIDC.Ready()` (иначе `503 TG_OFF`) → тело →
  `StartWebLogin` (хэши — SHA-256 от `state` и от якоря).
- `GET web/callback` → всегда `303` на `<WebOrigin>/?tg=<итог>` (при `return == "settings"` и `ok` — ещё
  `&open=accounts`), `Cache-Control: no-store`, cookie попытки стёрта. Порядок и итоги: предел → служба готова,
  `WebLogin != "off"` и `OIDC.Ready()` (нет — `failed`) → `state` по образцу (43 знака) и якорь в cookie (нет —
  `expired`) → `TakeWebLogin` (нет —
  `expired`) → якорь совпал за постоянное время (нет — `expired`) → `code` есть (нет — `cancelled`) → `Exchange`
  (`ErrUnavailable`, `ErrRefused`, `ErrToken` — `failed`) → ступень (`testers` и человек не проверяющий — `closed`) →
  `EnsureIdentity(person, Issue{UserKey, At: IssuedAt})` (`ErrRevoked` и сбой учёта — `failed`) → `OpenWebSession` →
  cookie сессии → `ok`. Фото человека — `Pictures.Person` в фоне, возврат его не ждёт.
- `POST web/logout` → `204` и стёртая cookie — и без сессии.
- `(*API).withWebSession(action string, h sessionHandler) http.HandlerFunc`: служба готова → у метода, кроме `GET` и
  `HEAD`, источник (иначе `TG_WEB_ORIGIN`) → cookie по образцу и `Store.WebSession` (нет — `TG_WEB_SESSION` через
  `stranger`, cookie стёрта) → `unrevoked(userID, CreatedAt)` → при `Renewed` — cookie заново → `h` с
  `webapp.Session{UserID, Origin: CreatedAt, Exp: ExpiresAt}` (место пусто). Все ответы `web/*` — `no-store`.

- [ ] **Step 1: Тесты** (`web_test.go`; Telegram — подменный издатель задачи 3):
  - `TestLoginStartsAttempt`: `200`, `url` ведёт к издателю с `state` и `code_challenge`; cookie попытки с
    атрибутами из Global Constraints; в `web_logins` одна строка без самого `state`.
  - `TestLoginNeedsOwnOrigin`: без `Origin`, с `https://admin.cord.online`, без `X-Cord-Web` — `403 TG_WEB_ORIGIN`.
  - `TestLoginOffAndUnconfigured`: `WebLogin == "off"` или пары клиента нет — `503 TG_OFF`; 11-й старт с адреса —
    `429`.
  - `TestCallbackHappy`: `303` на `https://cord.online/?tg=ok`, cookie сессии с атрибутами, человек в учёте с
    личностью, строка `web_sessions` с хэшем, а не значением cookie; `return = settings` — `&open=accounts`.
  - Review Focus 2: `TestCallbackTwiceGivesExpired` (второй тот же адрес — `expired`, второй сессии нет),
    `TestCallbackWithoutBindingCookie`, `TestCallbackForeignState` (своя cookie, чужой `state`),
    `TestCallbackDenied` (`error=access_denied`, кода нет — `cancelled`), `TestCallbackAfterTenMinutes`,
    `TestTwoTabsBothFinish` (два старта подряд: вторая cookie затирает первую — первая вкладка получает `expired`,
    вторая `ok`; ни одна не `500`), `TestCallbackTelegramFails` (`failed`, сессии нет).
  - `TestCallbackTestersOnly`: ступень `testers`, человек не из списка — `closed`, в учёте его нет.
  - `TestWebSessionGuards`: нет cookie, мусор, незнакомый номер — `401 TG_WEB_SESSION` и стёртая cookie; 31-й такой
    отказ с адреса — `429`.
  - `TestErasedPersonSessionIsRefused` (Review Focus 3): `Erase` человека → следующий запрос — `401 TG_WEB_SESSION`.
  - `TestLogoutClosesOnlyThisDevice` (Review Focus 1): две сессии человека; выход первой — её строка стёрта, вторая
    работает; повтор выхода — `204`.
  - `TestRefusalsAreTheContract`: число отказов выросло на три.
  - `TestNothingSecretInLog`: журнал удачного и неудачного входа не содержит кода, `state`, значения cookie, номера
    человека.
  - Шлюз (`infra/caddy-node-test.sh`): `Cookie` доходит до службы по `/api/v1/telegram/web/me`; `Set-Cookie` службы
    доходит до клиента; `GET …/web/callback?code=…&state=…` доходит со строкой запроса; `X-Service-Secret` по-прежнему
    срезан.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать; `python3 scripts/errors_registry.py` (реестр). **Step 4:** PASS `go
  test ./...`, `-race`; `infra/caddy-node-test.sh` — 0 FAIL.
- [ ] **Step 5: Commit** — «Telegram: вход на сайте — попытка, возврат от Telegram, сессия устройства, выход».

### Task 6: Служба — аккаунт на сайте: профиль, главная, полка, вход во встречу

**Files:**
- Create: `internal/api/account.go`, `account_test.go`
- Modify: `internal/api/hub.go` (выделить сборку ответа хаба), `internal/api/handlers.go` (выделить вход в место из
  `enter` :381), `internal/api/api.go` (маршруты, пределы), `internal/core/core.go`, `core_test.go`

**Interfaces:**
- `core.ShelfRoom{RoomID, State, Title, Code string; People int; Owner, Bound bool}`; `(*core.Client).Link(ctx,
  address, roomID, identity, credential, avatar string) (ShelfRoom, error)`; `Unlink(ctx, roomID, identity string)
  error`; `Import(ctx, address, identity, profile, avatar string) ([]ShelfRoom, error)`; `Shelf(ctx, identity
  string, rooms []string) ([]ShelfRoom, error)` — пачками по 100, срок 2 с, без повтора.
- `(*API).hubAnswerOf(ctx, b, action string, userID int64) (hubAnswer, bool)` — тело нынешнего `hubView`; `(*API)
  .enterPlace(…)` — тело нынешнего `enter` после разбора тела, с параметром слова клиента.
- Пределы: `shelfEditsPerPerson = 60` за 10 минут; `shelfImportsPerPerson = 5` в час; `web/home` и `web/me` — общий
  `hubs`; `web/enter` — общий `entries`.
- Маршруты (все через `withWebSession`):
  - `GET web/me`, `PATCH web/me`, `DELETE web/me` — прежние `me`, `editMe`, `eraseMe`; удаление ещё стирает cookie.
  - `GET web/home` → `{"me": {"name", "avatar"}, "live", "places", "friends", "shelf": [{"roomId", "title", "code",
    "state", "people", "owner", "bound", "pinned", "alias", "savedAt", "enteredAt"}]}`; `live`, `places`, `friends` —
    как `app/hub`. Полка: `Shelf` учёта → `core.Shelf`; `gone` — строка стёрта и в ответ не идёт; встреча с
    действующей привязкой, чьё место есть в `places`, в `shelf` не идёт (она — в беседах); ответы ядра ложатся в
    `ShelfNote`. Ядро молчит — `shelf` из учёта с последними `title` и `code`, `state: null`, `people: 0`.
  - `PUT web/shelf/{room}`, тело `{"credential"}` → строка полки. Порядок: предел → тело → в учёте меньше `ShelfMax`
    (иначе `TG_SHELF_FULL`) → `core.Link` (отказы ядра — как есть) → `ShelfPut`.
  - `PATCH web/shelf/{room}`, тело `{"pinned"?, "alias"?}` (`alias` — до 80 знаков, пустая строка снимает) → строка;
    строки нет — `404` без кода. `DELETE web/shelf/{room}` → `204`: `ShelfDrop`, затем `core.Unlink` (сбой — в
    журнал: без строки полки служба во встречу не ведёт).
  - `POST web/shelf/import`, тело `{"profile"}` (43 знака) → `{"added", "rooms"}`: `core.Import` → `ShelfPut`.
  - `POST web/enter`, тело `{"room"? | "place"?, "name"?, "commandId"?, "leave"?}` — ровно одно из `room` и `place`
    (иначе `400 INVALID_REQUEST`) → `Admission` ядра. `place` — `enterPlace`: членство, `admit: true`, имя из
    Telegram, друзья. `room`: строки полки нет — `403 IDENTITY_UNKNOWN` (фраза ядра); `BoundPlaces` назвал место —
    `enterPlace` с ним; иначе ядро `…/enter` с `admit: false`, имя — `name` (обрезанное до 40 знаков UTF-16; пусто —
    имя из Telegram), `commandId` — присланный UUID или свой. Итоги ядра: `404 ROOM_NOT_FOUND` — строка стёрта,
    `410 TG_MEETING_GONE`; `403 IDENTITY_UNKNOWN` — строка стёрта, отказ как есть; успех — `ShelfEntered`.
    `X-Cord-Client` ядру — по решению 18.

- [ ] **Step 1: Тесты** (`account_test.go`; ядро — подменное):
  - `TestHomeJoinsHubAndShelf`: в ответе беседы и «Сейчас идут» хаба и две встречи полки с состоянием от ядра;
    закреплённая — первой.
  - `TestHomeDropsGoneRooms`: ядро ответило `gone` — строки нет в ответе и в учёте.
  - `TestHomeHidesBoundRoomShownAsPlace`: встреча полки привязана к месту из `places` — в `shelf` её нет, в учёте
    строка цела.
  - `TestHomeWithoutCore` (Review Focus 5): ядро молчит — `200`, полка с последними названиями и `state: null`,
    `live` пуст.
  - `TestShelfPutLinksThenStores`: ядру ушли личность, пропуск и путь картинки; отказ ядра `403` — строки нет;
    повтор — тот же ответ; 501-я — `409 TG_SHELF_FULL` без запроса к ядру.
  - `TestShelfDeleteUnlinks`; `TestShelfPatch` (закреп и название; чужая встреча — `404`).
  - `TestImportStoresWhatCoreLinked`; шестой перенос за час — `429`; `profile` не по образцу — `400`.
  - `TestEnterShelfRoom`: ядру — `admit: false`, имя из тела, `X-Cord-Client: web`; ответ — `Admission` как есть;
    `entered_at` обновлён.
  - `TestEnterUnknownRoomIsRefusedWithoutCore`: строки полки нет — `403`, запроса к ядру нет.
  - `TestEnterBoundShelfRoomAsksMembership` и `TestEnterBoundShelfRoomNotMember` (Review Focus 4): привязанная
    встреча — спрошено членство, ядру `admit: true`; не участник — `403 TG_NOT_MEMBER`, запроса входа к ядру нет.
  - `TestEnterGoneRoomDropsRow`; `TestEnterPlaceRecordsFriends`; `TestEnterBothTargets` — `400`.
  - `TestWebEraseClearsCookie`: `DELETE web/me` — `204`, cookie стёрта, сессии нет.
  - `TestAccountRoutesNeedOrigin`: каждый изменяющий маршрут без своего источника — `403 TG_WEB_ORIGIN`.
- [ ] **Step 2:** FAIL. **Step 3:** реализовать (поведение `app/hub` и `app/enter` не меняется — их тесты зелёные
  без правок). **Step 4:** PASS `go test ./...`, `-race`.
- [ ] **Step 5: Commit** — «Telegram: аккаунт на сайте — главная, полка, перенос избранного, вход во встречу».

### Task 7: Веб — слой данных аккаунта (без нового облика)

**Files:**
- Create: `web/src/core/telegram-account.ts`, `telegram-account.test.ts`, `web/src/core/account-shelf.ts`,
  `account-shelf.test.ts`, `web/src/ui/useTelegramAccount.ts`, `useTelegramAccount.test.tsx`
- Modify: `web/src/core/invitation.ts` (`Destination`), `web/src/ui/Prejoin.tsx` (`admit` :135),
  `web/src/core/recent-meetings.ts` (`recordVisit` :120), `web/src/App.tsx`, `web/src/ui/useFavorites.ts`
  (`useFavoriteMembership`), `web/src/ui/MeetingHeader.tsx` (звезда), `web/src/i18n/locales/*.json`

**Interfaces:**
- `telegram-account.ts`: типы `AccountMe`, `AccountRoom` (строка `shelf` ответа `web/home`), `AccountHome`,
  `EnterTarget = { room: string } | { place: string }`; `accountApi`: `catalog()`, `login(returnTo: 'home' |
  'settings'): Promise<never>` (уходит по `url`), `logout()`, `me()`, `editMe(patch)`, `erase()`, `home()`,
  `save(admission)`, `edit(roomId, patch)`, `remove(roomId)`, `importDevice()` (шлёт `profileSecret()`),
  `enter(target, name, commandId, leave?)`. Каждый запрос — `credentials: 'same-origin'`, заголовки `X-Cord-Web: 1`
  и `clientHeaders()`; отказ — `ApiError` с кодом службы.
- Там же: `signedHint(): boolean` / `setSignedHint(on)` (`cord:tg-signed:v1`), `previewOn(): boolean`
  (`cord:tg-login-preview`), `takeLoginResult(): 'ok' | 'cancelled' | 'expired' | 'failed' | 'closed' | null` —
  читает `?tg=` и `?tg-preview=1|0`, убирает их из адреса; `markAccountEntry(roomId)`, `enteredByAccount(roomId)`,
  `forgetAccountEntries()` (`sessionStorage`, `cord:tg-entered:v1`; последняя стирает и допуски этих встреч из
  `core/recent.ts`).
- `account-shelf.ts`: `mergeShelves(device: SavedRoom[], account: AccountRoom[], places: HubPlace[]): ShelfEntry[]`
  — `ShelfEntry{roomId, title, code, source: 'device' | 'account' | 'both', by: 'device' | 'account', …}`; встреча на
  обеих — одна строка, `by` — по решению 23; `destinationOf(entry): Destination`.
- `Destination` получает `{ kind: 'account'; target: EnterTarget; title: string }`.
- `useTelegramAccount()` → `{available, status: 'out' | 'in' | 'checking', me, signIn(returnTo), signOut()}`;
  `available` — `clientKind() === 'web'` и (`catalog.login` или `previewOn()`); без `signedHint()` службу не
  спрашивает. `useAccountHome()` — опрос `web/home` раз в 15 с, пока главная видна, и при возврате на вкладку;
  неудачный опрос оставляет прежний список; `401 TG_WEB_SESSION` и `404` (служба без шага 6) — тихо `out`.
  `useSaved(roomId)` → `{saved, toggle(admission)}` — общая звезда обеих полок (решение 23).
- Тексты: `errors.TG_WEB_SESSION`, `TG_WEB_ORIGIN`, `TG_SHELF_FULL`; `account.result.{cancelled, expired, failed,
  closed}` — по-русски: «Вход отменён», «Вход не завершён — начните ещё раз», «Не получилось войти через Telegram.
  Попробуйте ещё раз», «Вход через Telegram пока открыт не всем». Остальные тексты облика — задачи 10 и 11.

- [ ] **Step 1: Тесты:**
  - `telegram-account.test.ts`: каждый изменяющий запрос несёт `X-Cord-Web: 1`; `takeLoginResult` возвращает итог и
    оставляет адрес `/`; при `ok` отметка «здесь входили» стоит; `tg-preview=1` ставит, `0` снимает.
  - `account-shelf.test.ts`: только устройство; только аккаунт; обе полки — одна строка, `by: 'account'`; на
    устройстве создатель, в аккаунте нет — `by: 'device'`; встреча полки, показанная беседой, не повторяется;
    порядок — закреплённые, затем по последнему входу.
  - `useTelegramAccount.test.tsx`: без отметки запросов к службе нет; `signOutLeavesNoAccountTraces` (Review Focus
    1): после `signOut` в `localStorage` нет ничего от аккаунта, кроме снятой отметки, кэш запросов аккаунта пуст,
    допуски встреч аккаунта стёрты; `sessionGoneTurnsSignedOutQuietly` (Review Focus 3): `401` опроса — состояние
    `out`, тоста об ошибке нет; `homePollFailureKeepsList` (Review Focus 5).
  - `recent-meetings.test.ts`: `accountEntryStaysOutOfRecents` — допуск встречи, вошедшей из аккаунта, в
    `cord:recent:v1` не пишется.
  - `prejoin.test.tsx`: назначение `account` зовёт `accountApi.enter` с целью, именем и `commandId`; у цели `place`
    поле имени закрыто и подписано «Имя — из Telegram»; отказ `ALREADY_IN_MEETING` — прежнее окно.
  - `meeting-header.test.tsx`: вошедший — звезда зовёт `accountApi.save`; не вошедший — `favoriteApi.save`; во
    встрече с `titleLocked` звезды нет.
- [ ] **Step 2:** FAIL (`npx vitest run <файл>`). **Step 3:** реализовать. **Step 4:** PASS точечно; `npx tsc -b`,
  `npm run format:check`, проверка i18n (скилл `cord-i18n`). Пока не вошёл никто, поведение сайта прежнее — `npm
  test` целиком зелёный.
- [ ] **Step 5: Commit** — «Веб: аккаунт Telegram — клиент службы, общая полка, вход во встречу из аккаунта».

### Task 8: Документы

**Files:**
- Modify: `contracts/telegram.md` (заголовок; новый §10 «Вход на сайте и полка аккаунта»; §1 — cookie и `X-Cord-Web`;
  §4 — три отказа; §5 — пределы; §7 — четыре двери; §8 — решения 15 и 16; §9 — что наследуют шаги 7–9),
  `services/telegram/README.md` (раздел «Вход на сайте»; «База»; «Переменные» — пять имён; «Выкатка и откат» → «Шаг
  6»), `contracts/headers.md` (`X-Cord-Web`; cookie службы), `docs/frontend.md` (аккаунт и полки),
  `backlog/OWNER-ACTIONS.md` (J.3: проверить Allowed URLs; алгоритм подписи не менять), `web/src/core/accounts.ts`
  (комментарий реестра: «учётной записи нет и не будет» больше не правда — вход через Telegram есть)

- [ ] **Step 1:** написать по фактическому коду задач 1–7, в стиле соседних разделов: что хранится о вошедшем (имя,
  @username, картинка — как у хаба; `sub` и телефон не хранятся), сроки сессии, что стирает «Выйти» и что —
  «Удалить мои данные», таблица итогов возврата, порядок проверок каждой ручки.
- [ ] **Step 2:** `python3 scripts/errors_registry.py --check` — без расхождений; ссылки разделов сходятся.
- [ ] **Step 3: Commit** — «Документы: контракт и README шага 6 (вход на сайте, полка аккаунта)».

### Task 9: Выкатка А — основа без облика (вход выключен)

- [ ] **Step 1:** итоговая проверка ветки (скилл `superpowers:requesting-code-review`, Fable): ядро — полный
  `fmt:check verify`; служба — `go test`, `-race`; веб — `npm test`, `tsc -b`, `format:check`, `npm run build`; шлюз —
  `caddy-node-test`. Слияние в локальный `main`.
- [ ] **Step 2:** без идущих встреч; метки отката `cord-rollback-<время>-{core,telegram,gateway}`; `deploy.sh core`,
  затем `deploy.sh telegram gateway`. `TELEGRAM_WEB_LOGIN` не задана — вход выключен.
- [ ] **Step 3: Проверка без Telegram** (ключ службы — в переменной оболочки, как в README «Откат ядра на образ до
  шага 3»; значения переменных не печатать):
  - служба и ядро здоровы; миграции службы — до номера `00NN`; строка запуска службы: `web_login=off`, `oidc=true`;
  - `POST http://127.0.0.1:8080/internal/telegram/shelf` с одним `X-Internal-Secret` — `403`; с ключом службы и
    телом `{"identity": "<43 знака A>", "rooms": []}` — `200 []`;
  - `GET https://cord.online/api/v1/telegram/web/me` без cookie — `401 TG_WEB_SESSION`; `POST …/web/login` с
    `Origin: https://cord.online` и `X-Cord-Web: 1` — `503 TG_OFF`; без `Origin` — `403 TG_WEB_ORIGIN`;
    `GET …/web/callback?state=x` — `303` на `/?tg=failed`;
  - `GET …/catalog` — `login: false`; главная сайта — прежняя; `scripts/smoke.mjs` — PASS; Mini App: `/tg` — `200`;
  - в журналах ядра, службы и шлюза за 10 минут ошибок нет.
- [ ] **Step 4:** запись в `backlog/journal/2026-12-NN-telegram-step6.md` (что выкачено, метки отката, что ждёт
  выбора владельца) и копия журнала исполнения в `/opt/cord-ops/ledgers/2026-12-13-telegram-step6/`.

**Откат выкатки А** (без идущих встреч, по службе; `docker tag <метка>-<служба>:latest
modern-streaming-<служба>:latest`, затем `docker compose up -d --no-deps <служба>`): шлюз и веб — прежний веб о
`web/*` не знает; служба — таблицы `00NN` остаются, прежний образ их не читает; ядро — прежний образ отвечает на новые
двери `404` без кода (служба — `503 TG_OFF`; главная вошедшего показала бы полку по последним названиям). Данных не
удалять.

### Task 10: Веб — облик входа  ·  **ждёт выбора владельца (п. 1)**

**Files (уточняются выбранным вариантом):**
- Modify: `web/src/core/accounts.ts` (запись `telegram` — вход, а не «Скоро»; в клиентах Windows и Android —
  по-прежнему «Скоро»), `web/src/ui/settings/AccountsSection.tsx`, `settings/ProfileSection.tsx`, `settings.css`,
  `web/src/ui/home/HomeShell.tsx`, `home.css`, `web/src/App.tsx` (тост итога входа), `web/src/i18n/locales/*.json`
- Create: `web/src/ui/account/AccountRow.tsx` (строка аккаунта, меню), `AccountPanel.tsx` (панель в «Аккаунтах»),
  `ImportShelf.tsx` (вопрос о переносе), `account.css`, тесты рядом

**Interfaces:** `useTelegramAccount`, `useAccountHome`, `accountApi` (задача 7). Нового в службе нет.

**Что входит при любом варианте (spec §7.12):**
- «Настройки → Аккаунты → Telegram»: не вошёл — «Войти»; вошёл — фото, имя, «Выйти» и раскрытая панель: «Невидимка»
  (`Switch`, пояснение — как в Mini App), «Удалить мои данные» (`Dialog` с тем, что сотрётся, кнопка `danger`).
- «Настройки → Профиль»: под карточкой — «Войти через Telegram» / «Вы вошли как {{name}} · Выйти».
- Кнопка входа: цвет марки Telegram из `brands.ts` (`paint('telegram')`), значок-самолётик, текст «Войти через
  Telegram»; пока браузер уходит к Telegram — кнопка занята («Открываем Telegram…»).
- Итог возврата — тост главной: `ok` — «Вы вошли как {{name}}»; прочие — фразы задачи 7.
- Вопрос о переносе — один раз на устройство после первого `ok`, если полка устройства не пуста: «На этом устройстве
  {{count}} встреч в избранном. Добавить их в аккаунт?» — «Добавить» / «Оставить только здесь»; ответ помнится
  (`cord:tg-import:v1`); «Добавить» — тост «Добавлено: {{count}}».
- «Выйти»: без вопроса; тост «Вы вышли. Встречи этого устройства остались здесь».

- [ ] **Step 1:** скилл `frontend-design` от выбранного варианта: план токенов и строения, сверка с брифом.
- [ ] **Step 2: Тесты:** строка «Аккаунтов» в трёх состояниях (`out`, `in`, недоступно — «Скоро»); вход зовёт
  `signIn('settings')` из настроек и `signIn('home')` с главной; вопрос о переносе показывается один раз, при пустой
  полке — никогда; «Оставить только здесь» не шлёт запросов; удаление данных — после подтверждения, затем состояние
  `out`; фокус после «Выйти» остаётся на строке; `aria-label` у кнопок; в клиенте Windows строки входа нет.
- [ ] **Step 3:** реализовать; тексты — 8 языков. **Step 4:** PASS; кадры `settings-shots.mjs` и `home-shots.mjs`
  (320/390/768/1280/1920, обе темы, `ru` и `de`, `overflowX == 0`), контраст (`scripts/check-contrast.mjs`).
- [ ] **Step 5: Commit** — «Веб: вход через Telegram — настройки, профиль, <выбранное место на главной>».

### Task 11: Веб — облик полки  ·  **ждёт выбора владельца (п. 2)**

**Files (уточняются выбранным вариантом):**
- Modify: `web/src/ui/home/HomeShell.tsx`, `FavoritesNav.tsx`, `RoomRow.tsx`, `home.css`, `web/src/home-entry.css`,
  `web/src/i18n/locales/*.json`
- Create: `web/src/ui/account/LiveNow.tsx`, `ChatsList.tsx`, `FriendsNow.tsx`, тесты рядом; общие с Mini App части —
  `Faces`, `LiveCount` (`telegram/hub/parts.tsx`) и `PlaceSign` (`telegram/Place.tsx`) переносятся в
  `web/src/ui/people/` со своими стилями на токенах сайта, Mini App берёт их оттуда же

**Interfaces:** `useAccountHome`, `mergeShelves`, `destinationOf`, `useSaved` (задача 7).

**Что входит при любом варианте:** «Сейчас идут» (лица в зелёном кольце `--success`, число, «Войти»); беседы и темы
(знак места, название темы крупно, беседа мелко, «встречи пока нет»); встречи аккаунта и устройства одним списком без
повторов; у встречи только этого устройства — тихий знак и пункт меню «Добавить в аккаунт»; у встречи аккаунта —
«Закрепить», «Переименовать у себя», «Скопировать код», «Убрать из аккаунта»; друзья, которые сейчас во встречах, с
«Зайти»; не вошёл — главная в точности прежняя.

- [ ] **Step 1:** скилл `frontend-design` от выбранного варианта.
- [ ] **Step 2: Тесты:** вошедший видит три источника без повторов; нажатие беседы ведёт на экран входа с целью
  `place`, встречи аккаунта — `room`; «Невидимка» других не показана (ответ службы рисуется как есть); пустые
  состояния: нет бесед — как попасть сюда («Нажмите „Открыть Cord“ в беседе Telegram»); неудачный опрос не стирает
  список; `gone` убирает строку; клавиатура (Tab, Enter, меню); 320 px без горизонтальной прокрутки.
- [ ] **Step 3:** реализовать; тексты — 8 языков. **Step 4:** PASS; кадры `home-shots.mjs` (те же размеры и языки;
  состояния: не вошёл, вошёл пусто, вошёл с идущими встречами, длинные названия), сцены — в `docs/screens.md`
  (`web/scripts/screens-doc.mjs`).
- [ ] **Step 5: Commit** — «Веб: главная вошедшего — „Сейчас идут“, беседы, полка аккаунта».

### Task 12: Выкатка Б — облик и включение

- [ ] **Step 1:** итоговая проверка ветки (Fable), полные прогоны веба; слияние; без идущих встреч, метки отката;
  `deploy.sh gateway`. В `.local/telegram-online.env` — строка `TELEGRAM_WEB_LOGIN=testers` (значение не секрет; файл
  не печатать), `docker compose up -d --no-deps telegram`.
- [ ] **Step 2: Проверка без владельца:** `catalog` — `login: false`; главная без `tg-preview` — прежняя;
  `https://cord.online/?tg-preview=1` — кнопка входа есть; `POST web/login` отвечает `200` с адресом издателя
  (адрес в журнал не писать); кадры продукта — скилл `cord-verify-ui`.
- [ ] **Step 3: Живая проверка владельца** (чек-лист в журнал): вход с ПК и с телефона (в том числе из России);
  отказ у Telegram — «Вход отменён»; звезда во встрече — встреча видна на втором устройстве, вход туда создателем;
  встреча беседы из браузера — тем же участником, что в Mini App; вопрос о переносе; «Невидимка»; «Выйти» — беседы и
  встречи аккаунта исчезли, полка устройства на месте; «Удалить мои данные» в Mini App — сайт вышел сам.
- [ ] **Step 4:** по слову владельца — `TELEGRAM_WEB_LOGIN=on`, перезапуск службы; `catalog` — `login: true`. Журнал
  `backlog/journal/…-telegram-step6.md`: итог, метки отката, что отложено; `backlog/OWNER-ACTIONS.md` — пункт J.3
  закрыт.

**Откат выкатки Б:** быстрее всего — `TELEGRAM_WEB_LOGIN=off` и перезапуск службы: `catalog` отвечает `login:
false`, сайт прячет вход и полку аккаунта у всех, новый вход — `503 TG_OFF`; сессии вошедших в учёте целы и оживут с
возвратом переменной. Полностью — образ `gateway` по метке. Данных не удалять.

---

## Выбор владельца

Облик делается от нынешней главной: графит и синий Cord, Inter, слева панель (марка, «Избранное», настройки), справа
синяя плита «Новая встреча» и «Войти по коду», ниже «Недавние». Новых цветов нет: цвет Telegram — только на кнопке
входа и значке у имени; «идёт» — зелёное кольцо вокруг лиц, тот же знак, что в хабе Mini App. Одно смелое место на
экран — лица в кольце; остальное — тихие списки.

### 1. Где и как войти

При любом варианте вход есть в «Настройки → Аккаунты» и в «Профиле» (так в проекте). Выбирается место на главной.

**В1. Строка аккаунта внизу панели — рекомендую.**

```
 не вошёл                        вошёл                           меню строки
┌───────────────────────────┐   ┌───────────────────────────┐   ┌─────────────────────┐
│ ◖ Cord               [⫷]  │   │ ◖ Cord               [⫷]  │   │ Невидимка      (◯ ) │
│ Избранное        1 из 10  │   │ …                         │   │ Аккаунт в настройках│
│ …                         │   │                           │   │ Выйти               │
│ ───────────────────────── │   │ ───────────────────────── │   └─────────────────────┘
│ ✈ Войти через Telegram    │   │ (И) Иван Петров        ⌄  │
│ ⚙ Настройки               │   │ ⚙ Настройки               │
│ ? Помощь                  │   │ ? Помощь                  │
└───────────────────────────┘   └───────────────────────────┘
```

- Плюсы: там же, где аккаунт у ChatGPT и Claude, — а панель уже сделана по их образцу; главное действие «Новая
  встреча» ни с чем не спорит; вошедший всегда видит, кем он вошёл; на телефоне строка — в выдвижном меню.
- Минусы: на телефоне вход спрятан под бургером; свёрнутая панель показывает только значок.

**В2. Только настройки.** На главной ничего не меняется; вход — в «Аккаунтах» и «Профиле».

- Плюсы: главная не тронута вовсе; меньше всего работы.
- Минусы: вход почти не найти, а полка аккаунта — главное в этом шаге; не видно, вошёл ли ты.

**В3. Плашка под входом на главной.**

```
│ ┌ Новая встреча ─────────┐ ┌ Войти по коду ─────────┐ │
│ └────────────────────────┘ └────────────────────────┘ │
│ ┌────────────────────────────────────────────────────┐│
│ │ ✈  Встречи и беседы — на всех ваших устройствах    ││
│ │    Войдите через Telegram              [ Войти ]   ││
│ └────────────────────────────────────────────────────┘│
│ Недавние                                               │
```

- Плюсы: вход видят все, и на телефоне без бургера.
- Минусы: рядом с плитой «Новая встреча» появляется второй призыв — главная перестаёт быть «одно действие»;
  «Недавние» уезжают ниже; после входа плашку всё равно надо чем-то заменить (нужна строка из В1).

**Рекомендация: В1.** Если важна заметность на телефоне — В1 и одноразовая подсказка под «Недавними» у тех, кто ещё
не входил (исчезает после первого закрытия).

### 2. Как выглядит полка вошедшего

**П1. Один список в панели с фильтром** (рабочий набросок проекта).

```
│ ◖ Cord               [⫷]  │
│ Сейчас идут               │
│ (◉)(◉)(◉) DOTA · Игры ● 6 │
│ (◉)(◉)    Север       ● 2 │
│ [ Все │ Беседы │ Избранное ]│
│ 📌 Планёрка               │
│ (Ф🎮) DOTA · Игры         │
│ ▸ Работа                  │
│ ☆ Созвон с Олегом      ▭  │   ▭ — только на этом устройстве
```

- Плюсы: всё в одном месте, сцена справа не меняется; фильтр понятен.
- Минусы: панель шириной 300 px тесна для лиц; на телефоне «Сейчас идут» спрятано под бургером — человек не увидит,
  что его люди во встрече; фильтр и группы избранного спорят за одно место.

**П2. Сцена показывает, что идёт; панель хранит списки — рекомендую.**

```
┌ панель ─────────────┐┌ сцена ───────────────────────────────────────────┐
│ ◖ Cord         [⫷]  ││ ┌ Новая встреча ───────┐ ┌ Войти по коду ──────┐ │
│ Беседы              ││ └──────────────────────┘ └─────────────────────┘ │
│ (Ф🎮) DOTA     ● 6  ││ Сейчас идут                                       │
│ (С)  Север          ││ ┌───────────────────────┐ ┌─────────────────────┐ │
│ Избранное           ││ │ (◉)(◉)(◉)(◉) +2   ● 6 │ │ (◉)(◉)          ● 2 │ │
│ 📌 Планёрка         ││ │ DOTA                  │ │ Север               │ │
│ ▸ Работа            ││ │ Игры по вечерам       │ │                     │ │
│ ☆ Созвон         ▭  ││ │ [       Войти       ] │ │ [      Войти      ] │ │
│ ─────────────────── ││ └───────────────────────┘ └─────────────────────┘ │
│ (И) Иван Петров  ⌄  ││ Друзья во встречах   (М) Маша · в DOTA    [Зайти] │
│ ⚙ Настройки         ││ Недавние                                          │
└─────────────────────┘└───────────────────────────────────────────────────┘
```

- Плюсы: главный вопрос вошедшего — «где сейчас мои люди» — отвечен на первом экране, и на телефоне тоже (сцена
  видна без бургера); лицам хватает места; панель остаётся списком встреч, как сейчас, плюс раздел «Беседы»; тот же
  знак, что в хабе Mini App, — человек узнаёт Cord в обоих местах; не вошёл — главная прежняя.
- Минусы: два места вместо одного (что идёт — справа, списки — слева); при шести и более идущих встречах «Недавние»
  уходят ниже экрана (показываем четыре карточки и «Ещё N»).

**П3. Вкладки в панели: «Избранное | Беседы».**

- Плюсы: проще всего; избранное остаётся как есть.
- Минусы: один из списков всегда спрятан; «Сейчас идут» всё равно нужно куда-то ставить; звезда вошедшего и встреча
  беседы живут в разных вкладках — «общего списка» из проекта нет.

**Рекомендация: П2.**

### 3. Пометка «Telegram» в обычной встрече

По умолчанию (решение 17): пометка — у того, кто вошёл во встречу из аккаунта или сохранил её в аккаунт; вошедший,
зашедший по коду и не сохранивший встречу, не помечен. Другой вариант — помечать каждого вошедшего в любой встрече
(отдельная небольшая дверь ядра; тогда фото и пометку Telegram видят все и там, где человек об этом не просил).
Рекомендую оставить по умолчанию. Ответ нужен, только если хочется иначе.

### 4. Клиенты Windows и Android

В этом шаге вход — только в браузере. В приложениях переход к Telegram открывается в системном браузере, и вход
остаётся там; нужен отдельный вход по коду с экрана (как у Яндекс Музыки). Предлагаю сделать шагом 6.1 после живой
проверки сайта. Ответ нужен, только если приложения нужны сразу.

### 5. Что сделать владельцу до выкатки Б

BotFather → @cord_online_bot → Bot Settings → Login Widget: в Allowed URLs стоят `https://cord.online` и
`https://cord.online/api/v1/telegram/web/callback`; алгоритм подписи (Advanced) — `RS256` или `ES256`, не `EdDSA` и не
`ES256K` (с ними Telegram не отдаёт имя и номер человека).

## Неуверенности

- `nonce`, ответ Telegram на отказ человека и срок кода в документации ручного потока не описаны — код к ним терпим
  (решение 4, итог `cancelled`), точное поведение покажет первый живой вход (задача 12).
- `id` в токене — по примеру документации число; придёт строкой — вход встанет на `ErrToken` (правка одной строки).
- Фото вошедшего, никогда не открывавшего бота, может не добыться через Bot API (решение 21).
- Страница `oauth.telegram.org` из России может не открываться — проверка на устройствах владельца (задача 12).
- План 4б сверен по тексту, а не по коду: он ещё не исполнен — стыки (таблица выше) перепроверить по `main` после
  его слияния, прежде всего `forgetIdentity` и номер миграции.
- В клиенте Windows веб тот же: строка «Аккаунтов» там остаётся «Скоро» по `clientKind()` — проверить на сборке.
