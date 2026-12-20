#!/usr/bin/env bash
# Выкатка продукта с машины сборки: собрать здесь, отвезти готовые образы на ядро, поднять там без сборки.
#
#   backlog/bin/ship.sh gateway core              # выкатить службы продукта
#   backlog/bin/ship.sh --drain core               # на ядре — дренаж перед подъёмом (deploy.sh --drain)
#   backlog/bin/ship.sh --dry-run gateway insight  # холостой прогон: на ядре ничего не меняется
#   backlog/bin/ship.sh --no-build core            # образы уже собраны здесь (deploy.sh --build-only) — не собирать
#
# ЗАЧЕМ. С 20.12.2026 продукт `cord.online` живёт на `cord-ru` (Москва), а собирать образы рядом с его живым SFU нельзя:
# сборка душит звонки. Собирает машина сборки (Hetzner, где стенд `callcord.ru`), ядро получает готовые образы. Цель —
# `.local/product-ssh` установки (`<цель ssh>[:<каталог>]`, как у `active-meetings.sh`).
#
# ПОРЯДОК.
#   1. Встречи продукта (`active-meetings.sh --env prod`): идут — отказ (или `--drain`/`CORD_DEPLOY_FORCE=1`), «не
#      знаю» — отказ. Рабочее дерево с правками отслеживаемых файлов — отказ: образ был бы не из HEAD.
#   2. Сборка здесь: `deploy.sh --build-only` — образы с меткой `cord.build` = HEAD.
#   3. Код ядра — до здешнего HEAD: `git bundle` по ssh и перемотка (`git merge --ff-only`); GitHub не нужен, и в
#      продукт уходит ровно этот коммит. Не перемоталось — отказ: на ядре свои коммиты.
#   4. Образы: равный по идентификатору уже на ядре — не везётся; иначе на ядре метка отката
#      `cord-rollback-<UTC>-<служба>:latest` и `docker save | zstd | ssh … docker load` — по одному ssh на образ, не
#      больше четырёх сразу: канал Германия → Москва режет одиночные потоки TCP, а несколько идут на полной скорости.
#   5. Идентификаторы сверены с обеих сторон; разошлись — отказ до подъёма.
#   6. На ядре — `deploy.sh [--drain] --prebuilt <службы>`: встречи ещё раз, блокировка, подъём, здоровье, сверка бандла.
#
# ХОЛОСТОЙ ПРОГОН (`--dry-run`): шаги 1, 3–5 только смотрят и печатают, что было бы. Единственное, что делается на ядре,
# — загрузка образов, равных уже работающим: такая загрузка ничего не меняет (тот же идентификатор, те же слои), зато
# проверяет канал и сверку. Сборки, перемотки кода, меток отката и подъёма нет.
#
# Откат: `ssh <ядро> "docker tag cord-rollback-<…>-<служба>:latest modern-streaming-<служба>:latest && cd <каталог> &&
# backlog/bin/active-meetings.sh && docker compose up -d --no-deps <служба>"` — команду печатает конец прогона.
set -euo pipefail

BIN=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$BIN/../.." && pwd)
cd "$REPO"

SHIPPABLE=" gateway core services sniffer insight telegram probe "
PARALLEL=4
DRAIN=0 DRY=0 BUILD=1
while [[ ${1:-} == --* ]]; do
  case $1 in
    --drain) DRAIN=1 ;;
    --dry-run) DRY=1 ;;
    --no-build) BUILD=0 ;;
    *) echo "Неизвестный ключ $1 (есть --drain, --dry-run, --no-build)" >&2; exit 2 ;;
  esac
  shift
done
(($#)) || { echo "Какие службы? Например: $0 gateway core" >&2; exit 2; }
for service in "$@"; do
  [[ $SHIPPABLE == *" $service "* ]] || {
    echo "«$service» на ядро не выкатывается (можно:$SHIPPABLE). Службы этой машины — backlog/bin/deploy.sh $service." >&2
    exit 2
  }
done

product=$(head -n 1 .local/product-ssh 2>/dev/null | tr -d '[:space:]' || true)
[[ -n $product ]] || { echo "Нет .local/product-ssh: куда выкатывать продукт, не сказано. ship.sh — с машины сборки." >&2; exit 2; }
host=${product%%:*} dir=/opt/ModernStreamingSystem
[[ $product != *:* ]] || dir=${product#*:}
if [[ ! $host =~ ^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$ || ! $dir =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "В .local/product-ssh ждали «<цель ssh>[:<каталог>]», а там «$product»." >&2
  exit 2
fi
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)
at_core() { "${SSH[@]}" "$host" "cd $(printf '%q' "$dir") && $1"; }
say() { printf '== %s\n' "$*"; }
dry() { printf '   (холостой прогон) %s\n' "$*"; }

# ── 1. Встречи продукта и чистое дерево ───────────────────────────────────────────────────────────────────────────
meetings=0
"$BIN/active-meetings.sh" --env prod || meetings=$?
case $meetings in
  0) ;;
  1)
    if ((DRAIN)); then say "встречи идут — на ядре дренаж дождётся их конца"
    elif [[ ${CORD_DEPLOY_FORCE:-0} == 1 ]]; then say "встречи идут, но CORD_DEPLOY_FORCE=1 — выкатываю"
    else echo "Идут встречи продукта — выкатка отложена (--drain — дождаться, CORD_DEPLOY_FORCE=1 — всё равно)." >&2; exit 1
    fi ;;
  *) echo "Неизвестно, идут ли встречи продукта — выкатка отложена." >&2; exit 1 ;;
esac
head=$(git rev-parse --short HEAD)
# Сверка — полным хешем: длину короткого git выбирает по числу объектов своей репы, и у ядра тот же коммит мог
# зваться длиннее (79b6d0e0 здесь, 79b6d0e03 там — 20.12.2026). Метка образа короткая — сверяется префиксом.
head_full=$(git rev-parse HEAD)
same_commit() { [[ ${#1} -ge 7 && $head_full == "$1"* ]]; }
if [[ -n $(git status --porcelain --untracked-files=no -- . ':!backlog' | head -1) ]]; then
  echo "В рабочем дереве правки отслеживаемых файлов — образ был бы не из $head. Сначала коммит." >&2
  exit 1
fi

# ── 2. Сборка здесь ───────────────────────────────────────────────────────────────────────────────────────────────
if ((BUILD && !DRY)); then
  "$BIN/deploy.sh" --build-only "$@"
fi
for service in "$@"; do
  label=$(docker image inspect -f '{{index .Config.Labels "cord.build"}}' "modern-streaming-$service:latest" 2>/dev/null || true)
  if ! same_commit "$label"; then
    if ((DRY)); then dry "образ $service здесь — из «${label:-без метки}», HEAD $head: выкатка пересобрала бы его"
    else echo "Образ $service здесь собран из «${label:-без метки}», а HEAD — $head. Без --no-build он соберётся сам." >&2; exit 1
    fi
  fi
done

# ── 3. Код ядра ───────────────────────────────────────────────────────────────────────────────────────────────────
core_head=$(at_core "git rev-parse HEAD")
if [[ $core_head != "$head_full" ]]; then
  if ((DRY)); then
    dry "код ядра ${core_head:0:9} → $head: пакет git и перемотка"
  else
    say "код ядра ${core_head:0:9} → $head"
    bundle=$(mktemp)
    trap 'rm -f "$bundle"' EXIT
    git bundle create -q "$bundle" HEAD
    "${SSH[@]}" "$host" "cat > /tmp/cord-ship.bundle" <"$bundle"
    at_core "git fetch -q /tmp/cord-ship.bundle HEAD && git merge --ff-only FETCH_HEAD >/dev/null; rc=\$?; rm -f /tmp/cord-ship.bundle; exit \$rc" </dev/null || true
    core_head=$(at_core "git rev-parse HEAD")
    [[ $core_head == "$head_full" ]] || { echo "Ядро не перемоталось до $head (там ${core_head:0:9}): свои коммиты на ядре? Стоп." >&2; exit 1; }
  fi
fi

# ── 4–5. Образы ───────────────────────────────────────────────────────────────────────────────────────────────────
stamp=$(date -u +%Y%m%d-%H%M%S)
status_dir=$(mktemp -d)
trap 'rm -rf "$status_dir" ${bundle:+"$bundle"}' EXIT
image_id() { docker image inspect -f '{{.Id}}' "modern-streaming-$1:latest" 2>/dev/null || true; }
core_image_id() { at_core "docker image inspect -f {{.Id}} modern-streaming-$1:latest 2>/dev/null || true" </dev/null; }
send() { # <служба> — образ одним ssh; код — в файл: фоновые задания не возвращают его порознь
  local rc=0
  docker save "modern-streaming-$1:latest" | zstd -T0 -3 -q | "${SSH[@]}" "$host" 'zstd -dcq | docker load -q >/dev/null' || rc=$?
  echo "$rc" >"$status_dir/$1"
}
sent=() rollback=()
for service in "$@"; do
  local_id=$(image_id "$service")
  [[ -n $local_id ]] || { echo "Здесь нет образа modern-streaming-$service:latest." >&2; exit 1; }
  core_id=$(core_image_id "$service")
  if [[ $core_id == "$local_id" ]]; then
    if ((DRY)); then sent+=("$service"); else say "$service: образ уже на ядре"; continue; fi
  elif ((DRY)); then
    dry "$service: на ядре ${core_id:0:19}, здесь ${local_id:0:19} — повёз бы, метка отката cord-rollback-$stamp-$service"
    continue
  else
    if [[ -n $core_id ]]; then
      at_core "docker tag modern-streaming-$service:latest cord-rollback-$stamp-$service:latest" </dev/null
      rollback+=("$service")
    fi
    sent+=("$service")
  fi
  # Не больше PARALLEL одновременно: следующий ждёт, пока кончится любой.
  while (($(jobs -rp | wc -l) >= PARALLEL)); do wait -n || true; done
  say "$service: везу на ядро"
  send "$service" &
done
wait || true
for service in ${sent[@]+"${sent[@]}"}; do
  [[ $(cat "$status_dir/$service" 2>/dev/null) == 0 ]] || { echo "$service: образ не доехал (ssh/docker load)." >&2; exit 1; }
  [[ $(core_image_id "$service") == "$(image_id "$service")" ]] ||
    { echo "$service: на ядре другой идентификатор образа после загрузки — подъёма не будет." >&2; exit 1; }
  say "$service: на ядре тот же образ, что здесь"
done

# ── 6. Подъём на ядре ─────────────────────────────────────────────────────────────────────────────────────────────
command="backlog/bin/deploy.sh"
if ((DRAIN)); then command+=" --drain"; fi
command+=" --prebuilt $*"
[[ ${CORD_DEPLOY_FORCE:-0} != 1 ]] || command="CORD_DEPLOY_FORCE=1 $command"
if ((DRY)); then
  dry "на ядре: $command"
  say "холостой прогон окончен: на ядре ничего не изменено"
  exit 0
fi
say "ядро: $command"
at_core "$command" </dev/null
for service in ${rollback[@]+"${rollback[@]}"}; do
  echo "   откат $service: ssh $host \"docker tag cord-rollback-$stamp-$service:latest modern-streaming-$service:latest && cd $dir && backlog/bin/active-meetings.sh && docker compose up -d --no-deps $service\""
done
