#!/usr/bin/env bash
#
# Cord — страховка: свежая копия действующего продукта на этой машине (холодный резерв).
#
#   bash infra/standby/pull.sh              забрать копию сейчас
#   sudo bash infra/standby/pull.sh --install   поставить таймер раз в 15 минут
#   bash infra/standby/pull.sh --status     когда была последняя удачная копия
#
# Откуда и куда — `/etc/cord/standby.env` (его читает юнит таймера) или окружение:
#   CORD_STANDBY_SRC=cord-ru                         цель ssh машины продукта (обязательно)
#   CORD_STANDBY_SRC_ROOT=/opt/ModernStreamingSystem  каталог установки там (это — по умолчанию)
#   CORD_STANDBY_DEST=/opt/cord-standby/ru            каталог копии здесь (обязательно)
# Умолчаний источника и каталога нет: прежние (s1, переезд 06.12) указывали на старую копию, и забытая переменная
# писала бы новую копию в её каталог, а чистка дампов ниже удаляла бы её дампы.
#
# ЗАЧЕМ. Продукт живёт на одной машине (с 20.12.2026 — ядро в Москве, один диск без RAID). Умри она — без копии вне
# её пропали бы профили устройств, избранное и вся аналитика. Этот скрипт держит здесь копию не старше 15 минут,
# из которой продукт поднимается на этой машине (`promote.sh`). Так же было на переезде 06.12 (`docs/architecture/`
# → план переезда, шаг 1) — тогда источником была старая машина.
#
# ЧТО ЗАБИРАЕТСЯ.
#   • база целиком — `pg_dump -Fc` (схемы `public`, `insight` и `telegram` в одной базе `streaming`);
#   • тома `services-data` (очереди музыки), `certificates` (ACME), `uploads`;
#   • `.env` и `infra/generated` — настройки и секреты установки;
#   • из `.local`: зеркало установщиков Windows, каталог серверов, PKI магистрали, `geo`, `*.env` (среди них —
#     токен бота `telegram-online.env`: его кладёт в продукт `promote.sh --go`).
#
# ЧЕГО ЗДЕСЬ НЕТ. Redis: в нём только пределы частоты и счётчики дня, персистентности у него
# нет и на самом продукте. SQLite служб копируется файлами на ходу: копия может застать
# незавершённую запись — для страховки этого достаточно, а при настоящем переезде службы
# сначала останавливаются (`docs/architecture/` → шаг 5), и тогда копия точная.
#
# ГЛАВНОЕ ПРАВИЛО: источник только читается. Ни одной команды, меняющей машину продукта.
#
# Дамп считается удачным, только если его оглавление читается `pg_restore -l` той же версией
# PostgreSQL, что стоит на продукте: пустой или оборванный файл копией не называется.
# Полную проверку восстановлением делает `infra/standby/restore-check.sh`.
set -euo pipefail
umask 077

SRC_HOST="${CORD_STANDBY_SRC:-}"
SRC_ROOT="${CORD_STANDBY_SRC_ROOT:-/opt/ModernStreamingSystem}"
PROJECT="${CORD_STANDBY_PROJECT:-modern-streaming}"
DEST="${CORD_STANDBY_DEST:-}"
PG_IMAGE="${CORD_STANDBY_PG_IMAGE:-postgres:18.3-alpine}"
# Все дампы за сутки, дальше — по одному на день.
KEEP_ALL_HOURS=24
KEEP_DAILY_DAYS=14
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

need() { # <переменная скрипта>:<имя в standby.env>… — без них ни одного вызова
  local pair name
  for pair in "$@"; do
    name=${pair%%:*}
    [[ -n "${!name}" ]] && continue
    echo "Не задан ${pair#*:}: /etc/cord/standby.env (CORD_STANDBY_SRC, CORD_STANDBY_DEST) или окружение." >&2
    exit 2
  done
}

if [[ "${1:-}" == "--status" ]]; then
  need DEST:CORD_STANDBY_DEST
  [[ -f "$DEST/last-ok" ]] || { echo 'Удачной копии ещё не было.'; exit 1; }
  cat "$DEST/last-ok"
  exit 0
fi

if [[ "${1:-}" == "--install" ]]; then
  for unit in cord-standby-pull.service cord-standby-pull.timer; do
    sed "s#@CORD_ROOT@#$ROOT#g" "$ROOT/infra/standby/$unit" > "/etc/systemd/system/$unit"
  done
  systemctl daemon-reload
  systemctl enable --now cord-standby-pull.timer
  systemctl list-timers cord-standby-pull.timer --no-pager | sed -n 1,3p
  exit 0
fi

need SRC_HOST:CORD_STANDBY_SRC DEST:CORD_STANDBY_DEST
[[ "$SRC_HOST" =~ ^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$ && "$DEST" == /* ]] ||
  { echo "Источник «$SRC_HOST» — цель ssh, каталог копии «$DEST» — абсолютный путь." >&2; exit 2; }
mkdir -p "$DEST"/{pg,volumes,config,local}
# Один проход за раз: затянувшийся проход не должен встретиться со следующим.
exec 9>"$DEST/.lock"
flock -n 9 || { log 'предыдущий проход ещё идёт — пропуск'; exit 0; }

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$DEST/pg/.incoming.dump"
dump="$DEST/pg/streaming-$stamp.dump"

# `nice`: продукт на той машине важнее копии.
"${SSH[@]}" "$SRC_HOST" \
  "nice -n 10 docker exec ${PROJECT}-postgres-1 sh -c 'pg_dump -Fc -U \"\$POSTGRES_USER\" \"\$POSTGRES_DB\"'" > "$tmp"
[[ -s "$tmp" ]] || { rm -f "$tmp"; log 'ОШИБКА: дамп пуст'; exit 1; }
entries="$(docker run --rm -v "$DEST/pg:/b:ro" "$PG_IMAGE" pg_restore -l /b/.incoming.dump | grep -c ' TABLE DATA ' || true)"
[[ "$entries" -ge 20 ]] || { rm -f "$tmp"; log "ОШИБКА: в дампе $entries таблиц с данными — меньше ожидаемого"; exit 1; }
mv "$tmp" "$dump"

sync_dir() { # <путь на источнике> <куда> [доп. ключи rsync…]
  local from="$1" to="$2"; shift 2
  mkdir -p "$to"
  rsync -a --delete -e "${SSH[*]}" "$@" "$SRC_HOST:$from/" "$to/"
}
for volume in services-data certificates uploads; do
  sync_dir "/var/lib/docker/volumes/${PROJECT}_${volume}/_data" "$DEST/volumes/$volume"
done
sync_dir "$SRC_ROOT/infra/generated" "$DEST/config/generated"
rsync -a -e "${SSH[*]}" "$SRC_HOST:$SRC_ROOT/.env" "$DEST/config/env"
# Из `.local` — только то, без чего продукт не поднять: остальное там — снимки экранов и черновики.
sync_dir "$SRC_ROOT/.local" "$DEST/local" \
  --include='/windows-releases/***' --include='/catalog/***' --include='/backbone/***' \
  --include='/geo/***' --include='/*.env' --include='/*.pem' --exclude='*'

# Хранение: всё за сутки, затем последний дамп каждого дня, затем ничего.
now="$(date -u +%s)"
declare -A kept_day=()
for file in $(ls -1 "$DEST/pg"/streaming-*.dump | sort -r); do
  name="$(basename "$file")"
  day="${name:10:8}"
  at="$(date -u -d "${day:0:4}-${day:4:2}-${day:6:2} ${name:19:2}:${name:21:2}:${name:23:2}" +%s)"
  age_h=$(( (now - at) / 3600 ))
  if (( age_h < KEEP_ALL_HOURS )); then continue; fi
  if (( age_h < KEEP_DAILY_DAYS * 24 )) && [[ -z "${kept_day[$day]:-}" ]]; then kept_day[$day]=1; continue; fi
  rm -f "$file"
done

size="$(du -h "$dump" | cut -f1)"
count="$(ls -1 "$DEST/pg"/streaming-*.dump | wc -l)"
printf '%s дамп %s (%s таблиц с данными), всего дампов %s, источник %s\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$size" "$entries" "$count" "$SRC_HOST" > "$DEST/last-ok"
log "готово: $(cat "$DEST/last-ok")"
