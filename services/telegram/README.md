# Служба `telegram` — Cord в Telegram

`cord-telegram` — отдельный процесс на Go (проект — `docs/superpowers/specs/2026-12-08-telegram-online-design.md`
§8): бот `@cord_online_bot` длинным опросом, своя схема `telegram` в общей Postgres, пересылка обращений поддержки
владельцу. Наружу служба отдаёт только `/health` и `/metrics` на петле (`127.0.0.1:18400`).

- `cord-telegram` (или `cord-telegram serve`) — служба; останавливается по SIGTERM, идущим запросам даёт до 15 с.
- `cord-telegram healthcheck` — проверка здоровья для compose: код 0, если `/health` ответил `200`; в образе нет ни
  оболочки, ни wget.

`/health` — `200 {"status":"UP"}` или `503 {"status":"DOWN","reason":"…"}`.

**Без токена служба живёт**: `/health` отвечает, опроса Telegram нет.

**Без базы служба тоже живёт**: ищет её раз в 5 с, пока та не ответит и миграции не применятся (ответа попытка ждёт
не дольше 5 с — молчащая база её не подвешивает); до тех пор и когда база пропала —
`503 {"status":"DOWN","reason":"база"}`.

## Опрос

С токеном служба, подключившись к базе, опрашивает Bot API длинным `getUpdates` (`internal/poller`): `timeout` 50 с,
`allowed_updates` — `message`, `my_chat_member`, `callback_query`, смещение — из базы.

- Каждое обновление сначала отмечается (`MarkHandled`), потом обрабатывается. Ошибка обработчика не повторяется: в
  журнал — вид и `update_id`, без текста сообщения. Начатую обработку остановка службы не обрывает (до 10 с).
- Второй опрос того же бота (перекрытие при выкатке, лишний контейнер): Telegram отвечает 409 — опрос ждёт и
  повторяет, смещение не теряется.
- Сбой: пауза 5 с, с каждым сбоем подряд вдвое, не больше минуты; 429 — ровно `retry_after`. База недоступна —
  `getUpdates` не идёт: отметить полученное нечем.
- Перед первым кругом — `getWebhookInfo`: если у бота задан webhook, в журнале «у бота задан webhook», повтор через
  минуту; `deleteWebhook` служба сама не зовёт.
- Смещение, что не сдвигалось больше 6 суток, сбрасывается (`ResetOffset`), и `getUpdates` идёт без него: после
  недели без обновлений Telegram выбирает номер следующего наугад, и старое смещение «подтвердило» бы его, не
  показав. Повторы отсекают отметки.
- Раз в сутки отметки старше недели забываются (Telegram хранит неподтверждённые обновления сутки).

Метрики (появляются в `/metrics`, когда база подключена): `cord_telegram_polling` — 1, если последний `getUpdates`
удался; `cord_telegram_updates_total{kind}`; `cord_telegram_poll_errors_total{reason}` — `conflict`, `retry_after`,
`network`, `api`, `database`.

## Ответы бота

Обработчик опроса — `internal/router`; кому бот уже открыт — `internal/gate`: до запуска только проверяющим
(`TELEGRAM_TESTERS`), с `TELEGRAM_PUBLIC` — всем.

- Бота добавили в беседу или канал (`my_chat_member`: был вне беседы — `left`, `kicked` или `restricted` с
  `is_member: false`, — стал в ней — `member`, `administrator` или `restricted` с `is_member: true`; ограничение в
  супергруппе переживает выход): добавил проверяющий — бот остаётся молча; прочий — бот пишет «Cord в Telegram
  скоро…» (в канале — не пишет) и выходит (`leaveChat`). Выход не зависит от прощания: отказ или молчание Telegram на `sendMessage` (срок вызова — 4 с) его
  не отменяет.
- `/start` в личке (и `/start <параметр>`, `/start@cord_online_bot`): проверяющему — приветствие с кнопкой Mini App
  «Открыть Cord» (`TELEGRAM_MINIAPP_URL`), прочим — «Cord в Telegram скоро…» без кнопок.
- Нажатие кнопки поддержки (`support:…`) — обработчику поддержки; прочие — `answerCallbackQuery` без текста.
- Остальное — молча. Язык — по `language_code`: `ru`, `uk`, `be`, `kk` — русский, прочие и без языка — английский.
- В журнал и текст ошибок — только вид беседы, методы Bot API и отказы Telegram: ни текста сообщений, ни имён, ни
  названий бесед, ни id людей.

## Оформление бота

С токеном служба, подключившись к базе, сверяет оформление бота (`internal/profile`) — своей горутиной, рядом с
опросом: отказ Telegram опрос не держит. По порядку: `setMyName` «Cord»; `setMyDescription` и
`setMyShortDescription` — `ru` и без языка; `deleteMyCommands` — без языка и `ru` (команд на шаге 1 нет); кнопка меню
лички `setChatMenuButton` — Mini App «Cord» на `TELEGRAM_MINIAPP_URL`; `setMyDefaultAdministratorRights` (закреп,
темы, `can_manage_chat`; прочие — `false`); `setMySettings` (группы — да, приватность — вкл.); `setMyProfilePhoto` —
`internal/profile/assets/avatar.jpg` (JPG 640×640 из `/opt/assets/cord-bot-avatar.svg`: Telegram принимает фото
профиля только в JPG).

- В Telegram уходит только изменившееся: у каждого запроса своя отметка в `bot_state['profile']` — «метод[:язык]» →
  SHA-256 канонического JSON параметров (у фото — и SHA-256 файла). Правка описания не перезаливает фото (Telegram
  копит историю фото профиля), перезапуск службы не шлёт ничего.
- Отказ 4xx, кроме 429 (повтор ответит так же), пропускает только свой запрос: он без отметки, в журнале — метод,
  ключ и отказ Telegram (без параметров), остальные уходят. 429, 5xx и сбой сети обрывают круг; отметки прошедших
  запросов сохранены. Повтор неотмеченного — через час, а при 429 с `retry_after` дольше часа — через столько
  (`setMyName` после нескольких подряд Telegram запрещает на часы).

## База

Схема `telegram` общей Postgres (`internal/store`): таблицы ядра службе не видны, её — ядру. Миграции вшиты в файл
службы (`internal/store/migrations/NNNN_имя.sql`) и применяются при подключении по номеру, каждая в своей транзакции
под замком `pg_advisory_xact_lock(hashtext('cord-telegram-migrate'))`: две службы разом (перекрытие при выкатке)
друг другу не мешают. Учёт — `telegram.schema_migrations`. **Применённую миграцию не править** — только новый файл со
следующим номером.

- `bot_state` — состояние бота по ключу (jsonb); `offset` — смещение `getUpdates`, его пишет только `MarkHandled`
  (`SetState` этот ключ отвергает); `updated_at` его строки — время последнего сдвига (`OffsetAt`); `profile` —
  отметки оформления бота.
- `handled_updates` — отмеченные `update_id`. Опрос отмечает обновление **до** обработки (`MarkHandled`): в одной
  транзакции — отметка и сдвиг смещения на `update_id+1`, назад смещение не идёт; повтор того же обновления
  (сбой, второй опрос) второй раз не обрабатывается — лучше потерять одно при сбое, чем ответить дважды.

## Переменные

| Переменная | Откуда | По умолчанию | Что это |
| --- | --- | --- | --- |
| `CORD_ONLINE_TELEGRAM_BOT_TOKEN` | `.local/telegram-online.env` | — | токен бота; без него опроса нет |
| `DATABASE_URL` | `.env` | — (обязательна) | адрес базы: `jdbc:postgresql://узел:порт/база` ядра или `postgres://имя:пароль@узел:порт/база` |
| `DATABASE_USER`, `DATABASE_PASSWORD` | `.env` | — | имя и пароль базы, если их нет в самом адресе |
| `INTERNAL_SECRET` | `.env` | — (обязательна) | общий секрет, из которого выводится ключ службы к ядру |
| `CORE_URL` | | `http://127.0.0.1:8080` | ядро |
| `TELEGRAM_LISTEN` | | `127.0.0.1:18400` | адрес `/health` и `/metrics` |
| `TELEGRAM_API_URL` | | `https://api.telegram.org` | Bot API |
| `TELEGRAM_MINIAPP_URL` | | `https://cord.online/tg` | Mini App |
| `TELEGRAM_TESTERS` | `.local/telegram-online.env` | пусто | Telegram id проверяющих через запятую; номера людей в репозиторий не попадают |
| `TELEGRAM_PUBLIC` | | `false` | бот остаётся в любой беседе; «да» — только `1`, `true`, `yes`, `on` |

Токен, `INTERNAL_SECRET` и адрес базы с паролем не попадают ни в журнал, ни в текст ошибки.

## Проверка

Тем же образом Go, что собирает службу и проверяет её в CI (`.github/workflows/verify.yml`), из корня репозитория:

```bash
services/telegram/test-db.sh docker run --rm --network host -v "$PWD/services/telegram":/src -w /src \
  -e GOFLAGS=-mod=mod -e TELEGRAM_TEST_DATABASE_URL \
  golang:1.26-bookworm@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81 \
  sh -c 'test -z "$(gofmt -l . | tee /dev/stderr)" && go vet ./... && go test ./...'
docker build -f services/telegram/Dockerfile .
```

`test-db.sh` поднимает одноразовую Postgres (`postgres:18.3-alpine` по digest, как у `insight` в CI) на
`127.0.0.1:15433`, выполняет команду с `TELEGRAM_TEST_DATABASE_URL` в окружении и убирает контейнер; без команды —
печатает адрес и ждёт Ctrl-C. Каждый тест базы заводит себе свою базу на этом сервере (`internal/store/storetest`).
Без `TELEGRAM_TEST_DATABASE_URL` тесты базы пропускаются, а в CI (`CI` в окружении) — проваливаются.
