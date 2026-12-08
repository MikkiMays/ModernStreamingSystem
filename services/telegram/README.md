# Служба `telegram` — Cord в Telegram

`cord-telegram` — отдельный процесс на Go (проект — `docs/superpowers/specs/2026-12-08-telegram-online-design.md`
§8): бот `@cord_online_bot` длинным опросом, своя схема `telegram` в общей Postgres, пересылка обращений поддержки
владельцу. Наружу служба отдаёт только `/health` и `/metrics` на петле (`127.0.0.1:18400`).

- `cord-telegram` (или `cord-telegram serve`) — служба; останавливается по SIGTERM, идущим запросам даёт до 15 с.
- `cord-telegram healthcheck` — проверка здоровья для compose: код 0, если `/health` ответил `200`; в образе нет ни
  оболочки, ни wget.

`/health` — `200 {"status":"UP"}` или `503 {"status":"DOWN","reason":"…"}`.

**Без токена служба живёт**: `/health` отвечает, опроса Telegram нет.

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
docker run --rm -v "$PWD/services/telegram":/src -w /src -e GOFLAGS=-mod=mod \
  golang:1.26-bookworm@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81 \
  sh -c 'test -z "$(gofmt -l . | tee /dev/stderr)" && go vet ./... && go test ./...'
docker build -f services/telegram/Dockerfile .
```
