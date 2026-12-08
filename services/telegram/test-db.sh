#!/usr/bin/env bash
# Одноразовая Postgres для тестов базы службы Telegram — тот же образ по digest, что у задачи `insight` в CI.
#
#   services/telegram/test-db.sh                — поднять, напечатать TELEGRAM_TEST_DATABASE_URL и ждать Ctrl-C;
#   services/telegram/test-db.sh команда [арг…] — поднять, выполнить команду с TELEGRAM_TEST_DATABASE_URL в окружении
#                                                 и убрать сервер; код выхода — код команды (так зовёт CI).
#
# Сервер слушает только петлю (127.0.0.1:15433; другой порт — TELEGRAM_TEST_DB_PORT), данные — в памяти. Контейнер —
# со своим именем, `trap` убирает его при любом выходе. Контейнеры продукта (`modern-streaming-*`) скрипт не трогает.
set -euo pipefail

image='postgres:18.3-alpine@sha256:54451ecb8ab38c24c3ec123f2fd501303a3a1856a5c66e98cecf2460d5e1e9d7'
port="${TELEGRAM_TEST_DB_PORT:-15433}"
name="cord-telegram-test-db-$$-$RANDOM"
# Пароль одноразового сервера на петле — не секрет.
password='telegram-test'

trap 'docker rm -fv "$name" > /dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM HUP

docker run -d --rm --name "$name" -p "127.0.0.1:$port:5432" -e POSTGRES_PASSWORD="$password" \
  --tmpfs /var/lib/postgresql "$image" > /dev/null

# Пока идёт первичная настройка, временный сервер образа слушает только сокет: ответ по TCP — уже рабочий сервер.
ready=''
for _ in $(seq 120); do
  if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ -z "$ready" ]; then
  echo "test-db.sh: Postgres не поднялась за минуту" >&2
  docker logs "$name" >&2 || true
  exit 1
fi

export TELEGRAM_TEST_DATABASE_URL="postgres://postgres:$password@127.0.0.1:$port/postgres"
echo "TELEGRAM_TEST_DATABASE_URL=$TELEGRAM_TEST_DATABASE_URL"
if [ "$#" -gt 0 ]; then
  "$@"
  exit
fi
echo "test-db.sh: Postgres готова; Ctrl-C — убрать" >&2
while true; do
  sleep 3600
done
