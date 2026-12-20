#!/usr/bin/env bash
#
# Cord — дверь стенда `callcord.ru`: пароль сервера снят на срок или стоит.
#
#   infra/stand/door.sh open [минуты]   открыть на срок (по умолчанию 120, от 1 до 720); повтор — новый срок
#   infra/stand/door.sh close           закрыть сейчас (это же делает таймер по истечении срока)
#   infra/stand/door.sh status          открыта ли и до какого времени
#
# ЗАЧЕМ. Стенд — полный Cord на публичном имени. Открытый навсегда, он стал бы бесплатным сервером встреч для любого,
# кто найдёт имя. Поэтому стенд закрыт паролем сервера (`ACCESS_PASSWORD` в `.env`, его ставит `scripts/stand.mjs env`):
# посторонний видит только экран пароля. Сценарии e2e (`connect`, `meeting`, `download`) рассчитаны на сервер без пароля —
# перед прогоном дверь открывают на срок, а закрывает её таймер systemd (`cord-stand-door-close`), даже если о ней
# забыли. Человеку на стенде пароль не нужен вовсе, пока дверь открыта; закрытой — он в `.local/stand/access-password`
# (0600) и в выводе не печатается.
#
# Цена: ядро стенда читает пароль при старте, поэтому открытие и закрытие пересоздают его (`docker compose up -d
# --no-deps core`, около минуты). Повторное `open` при открытой двери только назначает новый срок, ядро не трогает.
#
# Только стенд (`CORD_ENV=dev` в `.env`): дверь продукта этот скрипт не трогает ни при каких аргументах.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT"
UNIT=cord-stand-door-close
PASSWORD_FILE=.local/stand/access-password
UNTIL_FILE=.local/stand/door-open-until
WAIT=${CORD_DOOR_WAIT:-600}

env_of() { sed -n "s/^$1=//p" .env 2>/dev/null | head -1; }
if [[ ! -f .env || $(env_of CORD_ENV) != dev ]]; then
  echo "Дверь — только у стенда (CORD_ENV=dev в .env), а эта установка — не стенд. Ничего не изменено." >&2
  exit 2
fi

is_open() { grep -q '^ACCESS_PASSWORD=$' .env || ! grep -q '^ACCESS_PASSWORD=' .env; }

# Пароль — в .env на место строки, остальное байт в байт; значение идёт через окружение, а не командную строку.
set_password() {
  local tmp
  tmp=$(mktemp .env.door.XXXXXX)
  DOOR_VALUE=$1 awk '
    /^ACCESS_PASSWORD=/ { print "ACCESS_PASSWORD=" ENVIRON["DOOR_VALUE"]; done = 1; next }
    { print }
    END { if (!done) print "ACCESS_PASSWORD=" ENVIRON["DOOR_VALUE"] }
  ' .env >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" .env
}

recreate_core() {
  local deadline=$((SECONDS + WAIT)) state
  docker compose up -d --no-deps core >/dev/null
  while :; do
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' \
      "$(docker compose ps -q core)" 2>/dev/null || echo missing)
    [[ $state == healthy ]] && return 0
    ((SECONDS < deadline)) || { echo "Ядро стенда не стало здоровым за $((WAIT / 60)) мин ($state): docker compose logs core" >&2; exit 1; }
    sleep 5
  done
}

until_text() { [[ -s $UNTIL_FILE ]] && date -u -d "@$(cat "$UNTIL_FILE")" '+%H:%M UTC %d.%m' || echo 'без срока'; }

case "${1:-}" in
  open)
    minutes=${2-120}
    if [[ ! $minutes =~ ^[0-9]+$ ]] || ((minutes < 1 || minutes > 720)); then
      echo "Срок — минуты от 1 до 720, получено «$minutes»." >&2
      exit 2
    fi
    if ! is_open; then
      [[ -s $PASSWORD_FILE ]] || {
        echo "Нет $PASSWORD_FILE — закрыть дверь потом было бы нечем. Пароль стенда — node scripts/stand.mjs env." >&2
        exit 1
      }
      set_password ''
      recreate_core
    fi
    # Прежний таймер — снять: срок считается от этого вызова.
    systemctl stop "$UNIT.timer" >/dev/null 2>&1 || true
    systemctl reset-failed "$UNIT.timer" "$UNIT.service" >/dev/null 2>&1 || true
    systemd-run --quiet --unit="$UNIT" --on-active="${minutes}m" --timer-property=AccuracySec=30s \
      /bin/bash "$ROOT/infra/stand/door.sh" close
    echo $(($(date +%s) + minutes * 60)) >"$UNTIL_FILE"
    echo "Дверь стенда открыта до $(until_text): пароль сервера снят, e2e и люди входят без него."
    ;;
  close)
    # Таймер — только снять: эта команда сама может идти из его службы, и её останавливать нельзя.
    systemctl stop "$UNIT.timer" >/dev/null 2>&1 || true
    if is_open; then
      [[ -s $PASSWORD_FILE ]] || { echo "Нет $PASSWORD_FILE — закрыть нечем: node scripts/stand.mjs env." >&2; exit 1; }
      set_password "$(head -n 1 "$PASSWORD_FILE")"
      recreate_core
    fi
    rm -f "$UNTIL_FILE"
    echo "Дверь стенда закрыта: без пароля сервера встреч не видно."
    ;;
  status)
    if is_open; then echo "Дверь стенда открыта до $(until_text)."; else echo "Дверь стенда закрыта."; fi
    ;;
  *)
    sed -n '3,7p' "$0" | sed 's/^# \?//'
    exit 2
    ;;
esac
