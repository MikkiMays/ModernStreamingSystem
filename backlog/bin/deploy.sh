#!/usr/bin/env bash
# Выкатка служб Cord на этой машине: проверка встреч → блокировка → сборка → подъём →
# ожидание здоровья → сверка коммита образа с HEAD.
#
#   backlog/bin/deploy.sh gateway core          # нужные службы
#   CORD_DEPLOY_FORCE=1 backlog/bin/deploy.sh services   # выкатить, даже если идут встречи
#   backlog/bin/deploy.sh --drain core services          # дренаж: закрыть новые встречи, дождаться
#                                                        # конца идущих (до 15 мин), потом собрать
#   backlog/bin/deploy.sh --build-only core              # только собрать (метка cord.build = HEAD), без подъёма
#   backlog/bin/deploy.sh [--drain] --prebuilt core      # поднять готовые образы, без сборки
#
# Сборка отдельно от подъёма (ядро в Москве, 20.12.2026): собирать рядом с живым SFU продукта нельзя — сборка душит
# звонки. Машина сборки (Hetzner) делает `--build-only`: образ получает метку `cord.build` с коммитом HEAD, встречи не
# спрашиваются, ничего не поднимается. Образы уезжают на ядро (`backlog/bin/ship.sh`), а там `--prebuilt` поднимает
# их без сборки — только если метка каждого равна HEAD ядра: образ не из того кода, что лежит рядом, не поднимается.
#
# Встречи спрашиваются у той среды, которую выкатывают: `CORD_ENV` из `.env` установки (нет — prod). На машине
# стенда (`CORD_ENV=dev`) `deploy.sh` выкатывает стенд и спрашивает про стенд; продукт выкатывает `ship.sh`.
#
# Дренаж (W1b, docs/resilience.md): рычагом владельца (`POST /api/v1/admin/maintenance`, пароль
# `ADMIN_PASSWORD` из .env) ядро перестаёт создавать встречи — `503 MAINTENANCE`, главная говорит
# «сервер обновляется»; идущие встречи доигрывают, вход в них открыт. Как только `active-meetings.sh`
# пуст — сборка и подъём, как обычно. Флаг снимается на выходе всегда (`trap`), а перезапуск ядра
# сбрасывает его сам. Без `ADMIN_PASSWORD` в .env дренажа нет — скрипт откажет сразу.
#
# Никогда не делает `down` и `-v`: тома с базой и файлами не трогаются. Веб собирается внутрь
# `gateway`, правила и проверки — `core`, кинозал/музыка — `services`, бот Telegram — `telegram`.
set -euo pipefail

BIN=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$BIN/../.." && pwd)
LOCK=$REPO/backlog/.deploy.lock
cd "$REPO"

DRAIN=0 MODE=deploy
while [[ ${1:-} == --* ]]; do
  case $1 in
    --drain) DRAIN=1 ;;
    --build-only | --prebuilt)
      [[ $MODE == deploy ]] || { echo "--build-only и --prebuilt вместе: собрать или поднять готовое?" >&2; exit 2; }
      MODE=${1#--} ;;
    *) echo "Неизвестный ключ $1 (есть --drain, --build-only, --prebuilt)" >&2; exit 2 ;;
  esac
  shift
done
if ((DRAIN)) && [[ $MODE == build-only ]]; then
  echo "--drain с --build-only: сборка ничего не поднимает, дренировать нечего." >&2
  exit 2
fi
(($#)) || { echo "Какие службы? Например: $0 gateway core" >&2; exit 2; }

# Среда этой установки — о ней и спрашиваем встречи (`active-meetings.sh --env`).
HERE_ENV=$(sed -n 's/^CORD_ENV=//p' .env 2>/dev/null | head -1)
HERE_ENV=${HERE_ENV:-prod}
meetings() { "$BIN/active-meetings.sh" --env "$HERE_ENV"; }

head=$(git rev-parse --short HEAD)
# Метки `cord.build` короткие и пришли с машины сборки, где git мог выбрать другую длину — сверка префиксом полного хеша.
head_full=$(git rev-parse HEAD)
same_commit() { [[ ${#1} -ge 7 && $head_full == "$1"* ]]; }

# Готовые образы — только из кода, что лежит рядом: метка `cord.build` каждого равна HEAD. До любого вопроса и подъёма.
if [[ $MODE == prebuilt ]]; then
  for service in "$@"; do
    label=$(docker image inspect -f '{{index .Config.Labels "cord.build"}}' "modern-streaming-$service:latest" 2>/dev/null || true)
    if ! same_commit "$label"; then
      echo "Образ $service собран из «${label:-без метки}», а здесь HEAD $head — не поднимаю. Образ — ship.sh с машины сборки." >&2
      exit 1
    fi
  done
  echo "== готовые образы $* — из $head"
fi

# Сколько ждать, пока встречи кончатся сами (секунды), и как часто смотреть.
DRAIN_WAIT=${CORD_DRAIN_WAIT:-900}
DRAIN_POLL=30
CORE=http://127.0.0.1:${CORE_PORT:-8080}

# Рычаг владельца: `maintenance on|off`. Пароль — из .env, в командную строку curl он не попадает
# (тело запроса читается из stdin).
admin_token() {
  local password
  password=$(sed -n 's/^ADMIN_PASSWORD=//p' .env | head -1)
  [[ -n $password ]] || { echo "В .env нет ADMIN_PASSWORD — дренажу нечем включить обслуживание." >&2; return 1; }
  ADMIN_PASSWORD=$password python3 - "$CORE" <<'PY'
import json, os, sys, urllib.request
body = json.dumps({"password": os.environ["ADMIN_PASSWORD"]}).encode()
request = urllib.request.Request(sys.argv[1] + "/api/v1/admin/session", body, {"Content-Type": "application/json"})
with urllib.request.urlopen(request, timeout=20) as response:
    print(json.load(response)["token"])
PY
}

maintenance() {
  local state=$1 token
  token=$(admin_token) || return 1
  curl -fsS -o /dev/null -X POST "$CORE/api/v1/admin/maintenance" \
    -H "X-Cord-Admin: $token" -H 'Content-Type: application/json' \
    -d "{\"on\":$([[ $state == on ]] && echo true || echo false)}"
}

if [[ $MODE == build-only ]]; then
  : # Только сборка: встречи не спрашиваются, ничего не поднимается.
elif ((DRAIN)); then
  echo "== дренаж: обслуживание включено $(date -Is) — новые встречи не создаются"
  maintenance on || exit 1
  # Снять флаг при любом исходе: после перезапуска ядра его уже нет, и это не ошибка.
  trap 'maintenance off >/dev/null 2>&1 && echo "== обслуживание выключено $(date -Is)" || echo "== обслуживание снято перезапуском ядра"' EXIT
  waited=0
  while ! meetings; do
    if ((waited >= DRAIN_WAIT)); then
      if [[ ${CORD_DEPLOY_FORCE:-0} != 1 ]]; then
        echo "Встречи не кончились за $((DRAIN_WAIT / 60)) мин — выкатка отложена (CORD_DEPLOY_FORCE=1, чтобы всё равно)." >&2
        exit 1
      fi
      echo "Встречи не кончились за $((DRAIN_WAIT / 60)) мин, но CORD_DEPLOY_FORCE=1 — выкатываю." >&2
      break
    fi
    sleep "$DRAIN_POLL"
    waited=$((waited + DRAIN_POLL))
  done
  echo "== дренаж: встреч нет, ждали $((waited / 60)) мин $((waited % 60)) с"
elif ! meetings; then
  if [[ ${CORD_DEPLOY_FORCE:-0} != 1 ]]; then
    echo "Идут встречи — выкатка отложена (CORD_DEPLOY_FORCE=1, чтобы всё равно; --drain, чтобы дождаться)." >&2
    exit 1
  fi
  echo "Идут встречи, но CORD_DEPLOY_FORCE=1 — выкатываю." >&2
fi

dirty=$(git status --porcelain --untracked-files=no -- . ':!backlog' | head -1)
[[ -z $dirty ]] || echo "Внимание: в рабочем дереве есть незакоммиченные правки — образ не равен HEAD." >&2

exec 9>"$LOCK"
flock -w 1800 9 || { echo "Другая выкатка держит $LOCK дольше 30 минут" >&2; exit 1; }

# Без bake: compose 2.x отдаёт сборку BuildKit-у через bake, и под нагрузкой тот теряет задание
# («NotFound: forwarding Ping: no such job») — сборка падает на ровном месте.
export COMPOSE_BAKE=false
if [[ $MODE != prebuilt ]]; then
  echo "== сборка $* (коммит $head)"
  # Сеть хоста время от времени рвётся посреди загрузки (Maven, Go, npm — 19–20.10.2026); слои,
  # собранные до обрыва, остаются в кэше, поэтому повтор стоит минут, а не часа.
  for attempt in 1 2 3; do
    CORD_BUILD=$head docker compose build "$@" && break
    ((attempt < 3)) || { echo "Сборка не удалась трижды" >&2; exit 1; }
    echo "== сборка упала (попытка $attempt) — повтор через 30 с" >&2
    sleep 30
  done
fi
if [[ $MODE == build-only ]]; then
  echo "== собраны $* с меткой cord.build=$head; подъём — deploy.sh --prebuilt на машине установки (ship.sh)"
  exit 0
fi
# Ядро — первым и отдельно: шлюз и службы ждут его здоровья (`depends_on: service_healthy`) даже
# при `--no-deps`, если оно в той же команде, а на перегруженной машине Spring поднимается и за 14
# минут. Каждая служба поднимается и ждётся по очереди.
order=()
[[ " $* " == *" core "* ]] && order+=(core)
for service in "$@"; do [[ $service == core ]] || order+=("$service"); done

wait_healthy() {
  local service=$1 deadline=$((SECONDS + 1200)) id state
  while :; do
    id=$(docker compose ps -q "$service")
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo missing)
    case $state in
      healthy|running) echo "  $service: $state"; return ;;
      unhealthy|exited|dead|missing) echo "  $service: $state" >&2; docker compose logs --tail 40 "$service" >&2; exit 1 ;;
    esac
    ((SECONDS < deadline)) || { echo "  $service: не стал здоровым за 20 минут ($state)" >&2; exit 1; }
    sleep 5
  done
}

for service in "${order[@]}"; do
  echo "== подъём $service"
  docker compose up -d --no-deps "$service"
  wait_healthy "$service"
done

# Коммит вшит в страницу (`<meta name="cord-build">`, web/vite.config.ts); человеку он не показывается.
if [[ " $* " == *" gateway "* ]]; then
  built=$(docker compose exec -T gateway sh -c "grep -o 'name=\"cord-build\" content=\"[^\"]*\"' /srv/index.html" | sed -n 's/.*content="\([^"]*\)".*/\1/p')
  if same_commit "$built"; then
    echo "== gateway: бандл собран из $head"
  else
    echo "== gateway: в бандле нет $head — образ не из HEAD" >&2; exit 1
  fi
fi
docker compose ps
