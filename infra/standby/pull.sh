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
# ДВА ДАМПА, ДВЕ ЦЕЛИ (Р-205).
#   • полный, каждый проход, — поднять продукт сразу после смерти машины: в нём всё, и встречи продолжаются. Живёт
#     2 часа, но последние четыре остаются всегда: замолчавший источник не съедает резерв;
#   • долгий, раз в сутки, 14 дней, — ошибка, замеченная поздно: профили, избранное, аналитика, журналы и ни одного
#     сообщения, файла, приглашения или доски (`durable.sh` — там же опись таблиц).
# Раньше полные дампы жили две недели, а содержимое встреч по слову владельца (09.11.2026,
# `docs/architecture/data-retention.md`) живёт не дольше суток. Дампы, снятые до этого правила, досматривает прежнее:
# все за сутки, затем последний каждого дня, через 14 дней — ничего. Раньше их срока здесь не удаляется ничто.
# Тома — зеркало (`rsync --delete`): стёртое на продукте исчезает и здесь, со следующим проходом.
# Источник замолчал — остаётся последнее снятое, сколько бы ни прошло: ради этого часа копия и делается.
#
# ЧЕГО ЗДЕСЬ НЕТ. Redis: в нём только пределы частоты и счётчики дня, персистентности у него
# нет и на самом продукте. SQLite служб копируется файлами на ходу: копия может застать
# незавершённую запись — для страховки этого достаточно, а при настоящем переезде службы
# сначала останавливаются (`docs/architecture/` → шаг 5), и тогда копия точная.
#
# ГЛАВНОЕ ПРАВИЛО: источник только читается. Ни одной команды, меняющей машину продукта.
#
# Дамп считается удачным, только если его оглавление читается `pg_restore -l` той же версией
# PostgreSQL, что стоит на продукте, и в нём есть данные таблиц `MUST_HAVE`: пустой, оборванный или снятый не с той
# базы файл копией не называется.
# Полную проверку восстановлением делает `infra/standby/restore-check.sh`.
set -euo pipefail
umask 077

SRC_HOST="${CORD_STANDBY_SRC:-}"
SRC_ROOT="${CORD_STANDBY_SRC_ROOT:-/opt/ModernStreamingSystem}"
PROJECT="${CORD_STANDBY_PROJECT:-modern-streaming}"
DEST="${CORD_STANDBY_DEST:-}"
PG_IMAGE="${CORD_STANDBY_PG_IMAGE:-postgres:18.3-alpine}"
# Полные дампы: два часа, но не меньше четырёх последних. Долгие: 14 дней.
KEEP_FULL_HOURS=2
KEEP_FULL_MIN=4
KEEP_DURABLE_DAYS=14
# Прежнее правило — для полных дампов, снятых до Р-205: все за сутки, затем последний каждого дня.
OLD_ALL_HOURS=24
OLD_DAILY_DAYS=14
# Без данных этих таблиц продукт не поднять или поднимать незачем. Здесь только давние таблицы: скрипт бывает новее
# продукта, и таблица из ещё не выкаченной миграции не должна браковать хорошую копию.
MUST_HAVE=(
  public.{flyway_schema_history,system_lock,rooms,room_events,messages,attachments,favorites,favorite_groups}
  public.{room_identities,meeting_participants,meeting_stats,audit_events}
  insight.{_sqlx_migrations,an_persons,an_profiles,an_sessions}
  telegram.{schema_migrations,people,places,bindings,shelf}
)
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
  durable="$(ls -1 "$DEST/pg" | grep '^durable-.*[.]dump$' | sort | tail -1 || true)"
  echo "долгая копия: ${durable:-ещё не было}"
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
# Оборванный проход не оставляет на диске кусок базы.
trap 'rm -f "$tmp"' EXIT

# `nice`: продукт на той машине важнее копии.
"${SSH[@]}" "$SRC_HOST" \
  "nice -n 10 docker exec ${PROJECT}-postgres-1 sh -c 'pg_dump -Fc -U \"\$POSTGRES_USER\" \"\$POSTGRES_DB\"'" > "$tmp"
[[ -s "$tmp" ]] || { log 'ОШИБКА: дамп пуст'; exit 1; }
listing="$(docker run --rm -v "$DEST/pg:/b:ro" "$PG_IMAGE" pg_restore -l /b/.incoming.dump)" ||
  { log 'ОШИБКА: оглавление дампа не читается'; exit 1; }
missing=()
for table in "${MUST_HAVE[@]}"; do
  grep -qF " TABLE DATA ${table/./ } " <<<"$listing" || missing+=("$table")
done
(( ${#missing[@]} == 0 )) || { log "ОШИБКА: в дампе нет данных таблиц: ${missing[*]}"; exit 1; }
mv "$tmp" "$dump"

taken() { # <файл дампа> — когда снят, секунды: время — в имени
  local at="${1##*/}"; at="${at#*-}"
  date -u -d "${at:0:4}-${at:4:2}-${at:6:2} ${at:9:2}:${at:11:2}:${at:13:2}" +%s
}

# Хранение полных дампов — сразу за удачным новым, до томов: сбой копирования файлов срока содержимому не продлевает.
# Всё, что снято до первого прохода с этим правилом, досматривает прежнее; через 14 дней таких дампов не останется.
rule="$DEST/pg/.content-rule"
[[ -s "$rule" ]] || taken "$dump" > "$rule"
since="$(cat "$rule")"
now="$(date -u +%s)"
fresh=0
declare -A kept_day=()
for file in $(ls -1 "$DEST/pg"/streaming-*.dump | sort -r); do
  (( fresh += 1 )); (( fresh > KEEP_FULL_MIN )) || continue
  at="$(taken "$file")"
  age=$(( now - at ))
  if (( at >= since )); then
    (( age < KEEP_FULL_HOURS * 3600 )) || rm -f "$file"
    continue
  fi
  day="$(date -u -d "@$at" +%Y%m%d)"
  (( age >= OLD_ALL_HOURS * 3600 )) || continue
  if (( age < OLD_DAILY_DAYS * 86400 )) && [[ -z "${kept_day[$day]:-}" ]]; then kept_day[$day]=1; continue; fi
  rm -f "$file"
done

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

size="$(du -h "$dump" | cut -f1)"
count="$(ls -1 "$DEST/pg"/streaming-*.dump | wc -l)"
entries="$(grep -c ' TABLE DATA ' <<<"$listing")"
printf '%s дамп %s (%s таблиц с данными), всего дампов %s, источник %s\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$size" "$entries" "$count" "$SRC_HOST" > "$DEST/last-ok"
log "готово: $(cat "$DEST/last-ok")"

# Долгая копия — последней: её отказ резерву не вредит, но проход называется неудачным, и следующий повторит.
# Старые долгие уходят только за удачной новой.
if ! compgen -G "$DEST/pg/durable-${stamp:0:8}T*.dump" >/dev/null; then
  bash "$ROOT/infra/standby/durable.sh" "$dump" "$DEST/pg/durable-$stamp.dump" ||
    { log 'ОШИБКА: долгая копия не снята (причина — строкой выше); полная — на месте'; exit 1; }
  for file in "$DEST/pg"/durable-*.dump; do
    (( now - $(taken "$file") < KEEP_DURABLE_DAYS * 86400 )) || rm -f "$file"
  done
  log "долгая копия: durable-$stamp.dump, $(du -h "$DEST/pg/durable-$stamp.dump" | cut -f1)"
fi
