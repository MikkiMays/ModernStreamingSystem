#!/usr/bin/env bash
#
# Cord — поднять продукт на этой машине из страховочной копии.
#
#   bash infra/standby/promote.sh --check          что будет сделано, ничего не трогая
#   sudo bash infra/standby/promote.sh --data      только обновить данные резерва свежей копией
#   sudo bash infra/standby/promote.sh --go        резерв становится продуктом
#
# Каталог копии — `CORD_STANDBY_DEST` (тот же, что у `pull.sh`, обычно `/opt/cord-standby/ru`), обязательно: прежнее
# умолчание вело к старой копии s1 (переезд 06.12), и забытая переменная подняла бы её давнюю базу.
#
# Дамп — последний полный. Другой называет `CORD_STANDBY_DUMP=<файл>`: ошибку заметили поздно, и поднимать надо из
# долгой копии (`durable-*.dump`, Р-205). В ней профили, избранное, аналитика и встречи без содержимого: ни сообщений,
# ни файлов, ни приглашений — их создают заново.
#
# ЗАЧЕМ. Продукт живёт на одной машине (с 20.12.2026 — ядро в Москве, один диск без RAID), здесь — её
# холодный резерв: копия не старше 15 минут (`pull.sh`), база остановлена. Когда машина продукта
# умрёт, решать «что делать» будет некогда: порядок записан здесь и проверен заранее. Этим же
# порядком шёл плановый переезд 06.12 (`docs/architecture/migration-2026-12.md`, шаг 5) — с той
# разницей, что там старое ядро сначала останавливали и снимали последнюю копию руками (`pull.sh`),
# а здесь берётся последняя снятая таймером.
#
# ЧТО ДЕЛАЕТ `--go`.
#   1. Останавливает здесь всё, что пишет в базу.
#   2. Поднимает остановленную базу резерва и ждёт её готовности (до `CORD_STANDBY_PG_WAIT`, 60 с);
#      заменяет её последним дампом; кладёт тома служб и сертификатов.
#   3. Возвращает настройкам имя продукта (`configure.mjs --refresh --app=<имя продукта>`):
#      секреты те же, что на старой машине, поэтому профили устройств остаются действительными.
#   4. Включает Telegram-бота: кладёт токен `.local/telegram-online.env` (в резерве его нет — служба `telegram`
#      живёт без опроса: два опроса одного бота конфликтуют).
#   5. Поднимает стек, печатает, какую запись DNS переключить, и последним — где SFU слушает медиа (Р-182).
#
# ЧЕГО НЕ ДЕЛАЕТ. DNS не трогает: запись продукта переключает человек или сессия с доступом
# к Cloudflare — это единственное действие, которое видят пользователи, и оно последнее.
# Медиаузлы не подключает: после аварийного подъёма все встречи идут через узел этой
# машины; узлы возвращаются `scripts/node-config.mjs`, когда пожар потушен.
#
# ЗАЩИТА. Замена базы — уничтожение того, что в ней было. Скрипт отказывается работать, если
# эта установка уже называется именем продукта: тогда база здесь — уже настоящая.
#
# МАШИНА СТЕНДА (с 20.12.2026 на Hetzner — стенд `callcord.ru`, `CORD_ENV=dev`). В `.env` этой установки — ключи стенда,
# а не продукта, и база стенда живёт в своих томах (`compose.stand.yaml`). Поэтому `--go` здесь сначала отводит стенд в
# сторону: его `.env` и порождённые файлы — в `.local/stand/` (0600), его службы останавливаются, его тома `cord-stand-*`
# не трогаются; `.env` продукта собирается из копии (`config/env`: ключи продукта) с ключами этой машины — адрес,
# пульт, память (`scripts/stand.mjs product-env`); `.local/product-ssh` убирается. Продукт поднимается на прежних томах
# установки `modern-streaming_*` — там лежит копия на момент переезда ядра 20.12.2026, её заменяет свежий дамп (так
# подъём заменял базу резерва всегда). Имена RTC и TURN — резерва продукта (`rtc-de`, `turn-de.cord.online`, переменные
# `CORD_PROMOTE_RTC`/`CORD_PROMOTE_TURN`): имена продукта — в зоне продукта. `--data` на машине стенда нет: её база —
# база стенда. Пока продукт здесь, стенда нет; вернуть его — `.env` из `.local/stand/env.<время>` и `docker compose up -d`
# (после того как продукт уедет обратно).
set -euo pipefail
umask 077

DEST="${CORD_STANDBY_DEST:-}"
PRODUCT_HOST="${CORD_PRODUCT_HOST:-cord.online}"
MAX_AGE_MIN="${CORD_STANDBY_MAX_AGE_MIN:-30}"
PG_WAIT="${CORD_STANDBY_PG_WAIT:-60}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

mode="${1:-}"
case "$mode" in --check|--data|--go) ;; *) sed -n '3,7p' "$0" | sed 's/^# \?//'; exit 2 ;; esac
[[ "$DEST" == /* ]] || {
  echo "Не задан CORD_STANDBY_DEST — каталог копии (/etc/cord/standby.env, обычно /opt/cord-standby/ru)." >&2
  exit 2
}

say() { printf '%s\n' "$*"; }
env_of() { sed -n "s/^$1=//p" .env | head -1; }

[[ -f .env ]] || { say 'Нет .env: резерв здесь не установлен.'; exit 1; }
here="$(env_of APP_HOST)"
if [[ "$here" == "$PRODUCT_HOST" ]]; then
  say "Эта установка уже называется $PRODUCT_HOST — база здесь настоящая. Отказ."
  exit 1
fi
stand=0
[[ "$(env_of CORD_ENV)" != dev ]] || stand=1
if (( stand )); then
  if [[ "$mode" == --data ]]; then
    say "Здесь стенд $here: его база — база стенда, данными продукта её не обновляют. Подъём продукта — --go."
    exit 1
  fi
  [[ -s "$DEST/config/env" ]] || {
    say "Нет $DEST/config/env — копии .env продукта: ключей продукта на машине стенда больше нигде нет. Отказ."
    exit 1
  }
fi
if [[ -n "${CORD_STANDBY_DUMP:-}" ]]; then
  dump="$CORD_STANDBY_DUMP"; which='Названный'
  [[ -s "$dump" ]] || { say "Нет дампа $dump"; exit 1; }
else
  dump="$(ls -1 "$DEST/pg"/streaming-*.dump 2>/dev/null | sort | tail -1 || true)"; which='Последний'
  [[ -n "$dump" && -s "$dump" ]] || { say 'Нет ни одного дампа — сначала infra/standby/pull.sh'; exit 1; }
fi
age_min=$(( ($(date +%s) - $(stat -c %Y "$dump")) / 60 ))
ip="$(env_of PUBLIC_IP)"; rtc="$(env_of RTC_HOST)"; turn="$(env_of TURN_HOST)"; admin="$(env_of ADMIN_HOST)"
if (( stand )); then
  rtc="${CORD_PROMOTE_RTC:-rtc-de.cord.online}"; turn="${CORD_PROMOTE_TURN:-turn-de.cord.online}"
fi

say "Резерв: $here на $ip. $which дамп: $(basename "$dump"), возраст $age_min мин."
if (( age_min > MAX_AGE_MIN )) && [[ "${CORD_STANDBY_STALE_OK:-}" != 1 ]]; then
  say "Дамп старше $MAX_AGE_MIN мин. Источник недоступен? Тогда повторите с CORD_STANDBY_STALE_OK=1 —"
  say "люди потеряют изменения за эти $age_min мин."
  [[ "$mode" == --check ]] || exit 1
fi
[[ "${dump##*/}" != durable-* ]] ||
  say 'Это долгая копия: сообщений, файлов, досок и приглашений в ней нет, встречи и избранное — есть.'
if [[ "$mode" == --check ]]; then
  if (( stand )); then
    say 'Проверка: ничего не изменено. Здесь стенд — --go сделает эту машину продуктом:'
    say "  стенд $here остановится: его .env — в .local/stand/env.<время>, тома cord-stand-* не тронуты; стенда нет,"
    say "    пока продукт здесь;"
    say "  .env продукта — из копии $DEST/config/env (ключи продукта) с адресом, пультом и памятью этой машины;"
    say "  база и файлы продукта — на томах modern-streaming_* (там копия на 20.12.2026 — её заменит дамп);"
    say "  имя $PRODUCT_HOST, RTC $rtc, TURN $turn, пульт ${admin:-нет}; затем DNS $PRODUCT_HOST → $ip."
  else
    say 'Проверка: ничего не изменено. --data обновит данные резерва, --go сделает его продуктом:'
    say "  имя $here → $PRODUCT_HOST (RTC $rtc, TURN $turn остаются), затем переключить DNS $PRODUCT_HOST → $ip."
  fi
  exit 0
fi

if (( stand )); then
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  # .env продукта — до остановки стенда: копия не продукта (или сбой сборки) — отказ, пока стенд ещё работает.
  node scripts/stand.mjs product-env --from="$DEST/config/env" --out=.env.product >/dev/null ||
    { rm -f .env.product; say "Не собрать .env продукта из $DEST/config/env — стенд не тронут. Отказ."; exit 1; }
  say "0. Отвожу стенд $here в сторону…"
  mkdir -p .local/stand
  install -m 600 .env ".local/stand/env.$stamp"
  mkdir -p ".local/stand/generated.$stamp"
  cp -a infra/generated/. ".local/stand/generated.$stamp/" 2>/dev/null || true
  # Всё стенда, что держит его тома и порты; edge, пульт и мониторинг поднимутся заново с .env продукта.
  docker compose stop core services insight telegram gateway tusd sniffer probe livekit postgres redis \
    postgres-exporter redis-exporter >/dev/null 2>&1
  mv .env.product .env
  rm -f .local/product-ssh
  say "   .env стенда — .local/stand/env.$stamp; .env продукта — из копии с ключами этой машины."
fi

# `telegram` — тоже: её схема в той же базе, и служба, нашедшая пустую базу, завела бы схему раньше `pg_restore`.
writers=(core services insight telegram gateway tusd)
say '1. Останавливаю всё, что пишет в базу…'
docker compose stop "${writers[@]}" >/dev/null 2>&1

pg=modern-streaming-postgres-1
# На холодном резерве база остановлена: без неё `psql` ниже упал бы, а писатели уже стоят.
say "2. Поднимаю базу резерва (готовность — до $PG_WAIT с)…"
docker compose up -d postgres >/dev/null 2>&1
ready=0
for _ in $(seq "$PG_WAIT"); do
  docker exec "$pg" sh -c 'pg_isready -q -U "$POSTGRES_USER"' >/dev/null 2>&1 && { ready=1; break; }
  sleep 1
done
if (( ! ready )); then
  say "   база резерва не готова за $PG_WAIT с: docker compose logs postgres. Писатели остановлены, база не тронута."
  exit 1
fi
say "   Заменяю базу дампом $(basename "$dump")…"
docker exec "$pg" sh -c 'psql -q -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE IF EXISTS \"$POSTGRES_DB\" WITH (FORCE)" -c "CREATE DATABASE \"$POSTGRES_DB\" OWNER \"$POSTGRES_USER\""'
docker exec -i "$pg" sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$dump"
# Пароль роли — из .env этой установки: тома могли завести с другим (на машине стенда — копия до переезда). Пароль идёт
# в psql через stdin встроенным printf оболочки контейнера, а не строкой команды.
docker exec "$pg" sh -c 'printf "ALTER ROLE \"%s\" PASSWORD '"'"'%s'"'"';\n" "$POSTGRES_USER" "$POSTGRES_PASSWORD" | psql -q -U "$POSTGRES_USER" -d postgres' >/dev/null
docker exec "$pg" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F " | " -c "select schemaname, count(*), sum(n_live_tup) from pg_stat_user_tables group by 1 order by 1"' | sed 's/^/   /'

fill_volume() { # <имя тома> <каталог копии> [merge — дополнить, не стирая]
  [[ -d "$2" ]] || return 0
  local wipe='rm -rf /to/* /to/.[!.]* 2>/dev/null; '
  [[ "${3:-}" != merge ]] || wipe=''
  docker run --rm -v "modern-streaming_$1:/to" -v "$2:/from:ro" alpine:3.22 \
    sh -c "${wipe}cp -a /from/. /to/"
}
say '   тома служб и вложений…'
fill_volume services-data "$DEST/volumes/services-data"
fill_volume uploads "$DEST/volumes/uploads"

if [[ "$mode" == --data ]]; then
  docker compose up -d "${writers[@]}" >/dev/null 2>&1
  say 'Данные резерва обновлены, имя прежнее.'
  exit 0
fi

say "3. Возвращаю имя продукта $PRODUCT_HOST…"
# Сертификаты — дополнить: в томе и сертификат пульта этой машины, его стирать незачем.
fill_volume certificates "$DEST/volumes/certificates" merge
node scripts/configure.mjs --refresh --mode=strict --app="$PRODUCT_HOST" --rtc="$rtc" --turn="$turn" --ip="$ip" \
  ${admin:+--admin="$admin"} | tail -2

say '4. Включаю Telegram-бота…'
[[ -f "$DEST/local/telegram-online.env" ]] &&
  install -m 600 "$DEST/local/telegram-online.env" .local/telegram-online.env

say '5. Поднимаю стек…'
docker compose up -d >/dev/null 2>&1
docker compose restart edge livekit >/dev/null 2>&1
say ''
say "ГОТОВО. Осталось одно действие: запись DNS $PRODUCT_HOST → $ip (срок жизни записи — минута)."
say "Проверка до переключения: curl --resolve $PRODUCT_HOST:443:$ip https://$PRODUCT_HOST/api/v1/ping"
if (( stand )); then
  say "Стенд остановлен (.env — .local/stand/env.$stamp, тома cord-stand-* целы). Копия резерва больше не нужна, её источник"
  say "мёртв: systemctl disable --now cord-standby-pull.timer. Пульт: машина de — теперь ядро продукта (.local/fleet.env)."
fi

# Где SFU слушает медиа (Р-182). Последним: DNS уже можно переключать, ответа (до 30 с) никто не ждёт, и подъём из-за него
# не отменяется — только говорит, что медиа ещё не в порядке.
sockets="$(node scripts/sfu-sockets.mjs --wait=30 2>/dev/null)" || true
say ''
case "$sockets" in
  PASS*) say "$sockets" ;;
  FAIL*|'SKIP (no-sfu)'*)
    say "ВНИМАНИЕ. $sockets"
    say 'Медиа у людей не пойдёт или пойдёт в обход: docker compose logs livekit, затем docker compose restart livekit'
    say 'и снова node scripts/sfu-sockets.mjs --wait=30.' ;;
  *) say "Сокеты медиа SFU не проверены: ${sockets:-нужен Node 20+ на хосте — node scripts/sfu-sockets.mjs}" ;;
esac
