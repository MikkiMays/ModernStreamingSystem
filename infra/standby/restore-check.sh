#!/usr/bin/env bash
#
# Cord — проверка страховочной копии настоящим восстановлением.
#
#   bash infra/standby/restore-check.sh            последний дамп
#   bash infra/standby/restore-check.sh <файл>     указанный дамп
#
# ЗАЧЕМ. Копия, которую ни разу не восстанавливали, — это надежда, а не копия.
# `pull.sh` проверяет только оглавление дампа; здесь дамп целиком разворачивается в
# одноразовую базу той же версии PostgreSQL, и считаются таблицы и строки по схемам.
# База живёт в памяти (tmpfs) и исчезает вместе с контейнером: на диске не остаётся ничего.
set -euo pipefail

DEST="${CORD_STANDBY_DEST:-/opt/cord-standby/s1}"
PG_IMAGE="${CORD_STANDBY_PG_IMAGE:-postgres:18.3-alpine}"
NAME="cord-standby-check-$$"

dump="${1:-$(ls -1 "$DEST/pg"/streaming-*.dump 2>/dev/null | sort | tail -1)}"
[[ -n "$dump" && -s "$dump" ]] || { echo 'Дампа нет — сначала infra/standby/pull.sh'; exit 1; }

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$NAME" --tmpfs /var/lib/postgresql \
  -e POSTGRES_USER=streaming -e POSTGRES_PASSWORD=check -e POSTGRES_DB=streaming \
  -v "$(dirname "$dump"):/b:ro" "$PG_IMAGE" >/dev/null
# Образ postgres при первом запуске поднимает временный сервер (только сокет), создаёт базу и перезапускается:
# `pg_isready` отвечает и временному серверу — до CREATE DATABASE или в миг перезапуска, и восстановление падало
# («database does not exist», «No such file or directory» у сокета; 20.12.2026). Ждём строку конца инициализации.
for _ in $(seq 1 90); do
  docker logs "$NAME" 2>&1 | grep -q 'PostgreSQL init process complete' &&
    docker exec "$NAME" pg_isready -q -U streaming -d streaming && break
  sleep 1
done

docker exec "$NAME" pg_restore --no-owner -U streaming -d streaming "/b/$(basename "$dump")"
echo "Восстановлено из $(basename "$dump"):"
docker exec "$NAME" psql -U streaming -d streaming -At -F ' | ' -c "
  select n.nspname as schema, count(*) as tables,
         sum((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint) as rows
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and n.nspname in ('public', 'insight', 'telegram')
  group by 1 order by 1"
