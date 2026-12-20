#!/usr/bin/env bash
#
# Cord — проверка `backlog/bin/ship.sh` (выкатка продукта с машины сборки) без Docker, без ssh и без git.
#
#   bash backlog/bin/ship-test.sh
#
# Продукт — на `cord-ru`; образы собираются на машине сборки (Hetzner, стенд) и уезжают на ядро готовыми. Здесь
# проверяется порядок и отказы: встречи продукта спрошены первыми; код ядра перематывается до здешнего HEAD; на ядре
# перед заменой образа — метка отката; образы — по одному ssh на образ и не больше четырёх сразу (канал режет одиночные
# потоки); после загрузки идентификаторы сверены, и только тогда — `deploy.sh --prebuilt` на ядре. Холостой прогон
# (`--dry-run`) на ядре ничего не меняет: грузит только образы, равные уже работающим (проверка канала), и печатает
# остальное.
#
# Ловушки: `ssh` разбирает удалённую команду и отвечает за ядро (HEAD, идентификаторы образов, загрузка, выкатка);
# `docker`, `git`, `zstd`, `deploy.sh` и `active-meetings.sh` машины сборки пишут вызовы в журнал.
# Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

install=$work/install
bin=$work/bin
state=$work/state
mkdir -p "$install/backlog/bin" "$install/.local" "$bin" "$state"
[[ ! -f $here/ship.sh ]] || cp "$here/ship.sh" "$install/backlog/bin/"
printf 'APP_HOST=callcord.ru\nCORD_ENV=dev\n' >"$install/.env"

cat >"$install/backlog/bin/active-meetings.sh" <<'SH'
#!/bin/bash
echo "local active-meetings $*" >>"$FAKE_LOG"
exit "${FAKE_AM_RC:-0}"
SH
cat >"$install/backlog/bin/deploy.sh" <<'SH'
#!/bin/bash
echo "local deploy.sh $*" >>"$FAKE_LOG"
exit 0
SH
cat >"$bin/docker" <<'SH'
#!/bin/bash
echo "local docker $*" >>"$FAKE_LOG"
case "$*" in
  "image inspect -f {{.Id}} modern-streaming-"*) a="$*"; s=${a##*modern-streaming-}; echo "sha256:new-${s%%:*}" ;;
  "image inspect -f {{index .Config.Labels \"cord.build\"}} "*) echo "${FAKE_LABEL-abc1234}" ;;
  "save "*) s=${2#modern-streaming-}; echo "image:${s%%:*}" ;;
esac
exit 0
SH
cat >"$bin/git" <<'SH'
#!/bin/bash
echo "local git $*" >>"$FAKE_LOG"
case "$*" in
  "rev-parse --short HEAD") echo abc1234 ;;
  "rev-parse HEAD") echo abc1234000000000000000000000000000000000 ;;
  "status --porcelain"*) printf '%s' "${FAKE_DIRTY-}" ;;
  "bundle create "*) echo bundle >"$3" ;;
esac
exit 0
SH
printf '#!/bin/bash\ncat\n' >"$bin/zstd"
# Ядро: последняя часть аргументов ssh — команда на ядре.
cat >"$bin/ssh" <<'SH'
#!/bin/bash
cmd=${*: -1}
echo "ssh $cmd" >>"$FAKE_LOG"
case "$cmd" in
  # Ядро отвечает полным хешем (ship.sh сверяет полный: короткий у разных реп разной длины).
  *"git rev-parse HEAD"*)
    if [[ -f $STATE/merged ]]; then echo abc1234000000000000000000000000000000000; else echo "${FAKE_RHEAD-abc1234}000000000000000000000000000000000"; fi ;;
  *"git merge"*) [[ -n ${FAKE_NO_MERGE-} ]] || touch "$STATE/merged"; cat >/dev/null ;;
  *"cat >"*) cat >/dev/null ;;
  *"docker load"*)
    name=$(cat); name=${name#image:}
    touch "$STATE/active.$name"
    n=$(ls "$STATE" | grep -c '^active\.'); m=$(cat "$STATE/max" 2>/dev/null || echo 0)
    ((n > m)) && echo "$n" >"$STATE/max"
    sleep 0.3
    rm -f "$STATE/active.$name"
    [[ -n ${FAKE_LOAD_BROKEN-} ]] || touch "$STATE/loaded-$name" ;;
  *"docker image inspect -f {{.Id}} modern-streaming-"*)
    s=${cmd##*modern-streaming-}; s=${s%%:*}
    if [[ -f $STATE/loaded-$s ]]; then echo "sha256:new-$s"; else echo "${FAKE_RID-sha256:new-$s}"; fi ;;
esac
exit 0
SH
chmod +x "$bin"/* "$install/backlog/bin"/*

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }

run() { # <аргументы ship.sh…> [-- ПЕРЕМЕННАЯ=значение…]
  local args=() vars=()
  while (($#)) && [[ $1 != -- ]]; do args+=("$1"); shift; done
  [[ ${1-} != -- ]] || { shift; vars=("$@"); }
  : >"$work/log"; rm -f "$state"/*
  rc=0
  out=$(cd "$install" && env -i PATH="$bin:/usr/bin:/bin" HOME="$work" FAKE_LOG="$work/log" STATE="$state" \
    ${vars[@]+"${vars[@]}"} /bin/bash "$install/backlog/bin/ship.sh" ${args[@]+"${args[@]}"} 2>&1) || rc=$?
}
expect_rc() { if [[ $rc == "$2" ]]; then pass "$1"; else fail "$1" "выход $rc, ждали $2: ${out//$'\n'/ | }"; fi; }
called() { if grep -qF -- "$2" "$work/log"; then pass "$1"; else fail "$1" "нет «$2»: $(tr '\n' '|' <"$work/log" | cut -c1-600)"; fi; }
not_called() { if grep -qF -- "$2" "$work/log"; then fail "$1" "есть «$2»"; else pass "$1"; fi; }
before() { # <имя> <раньше> <позже>
  local a b
  a=$(grep -nF -- "$2" "$work/log" | head -1 | cut -d: -f1 || true)
  b=$(grep -nF -- "$3" "$work/log" | head -1 | cut -d: -f1 || true)
  if [[ -n $a && -n $b ]] && ((a < b)); then pass "$1"; else fail "$1" "«$2» строка ${a:-нет}, «$3» строка ${b:-нет}"; fi
}

# ── Отказы до любого действия ─────────────────────────────────────────────────────────────────────────────────────
run core
expect_rc "нет .local/product-ssh — выход 2" 2
[[ ! -s $work/log ]] && pass "нет product-ssh — ни одного вызова" || fail "нет product-ssh — ни одного вызова" "$(head -1 "$work/log")"
echo cord-ru >"$install/.local/product-ssh"
run fleet
expect_rc "служба машины сборки (fleet) — выход 2" 2
run
expect_rc "без служб — выход 2" 2

run core -- FAKE_AM_RC=1
expect_rc "встречи продукта идут — выход 1" 1
called "встречи спрошены у продукта" "local active-meetings --env prod"
not_called "встречи идут — на ядро ни одной команды" "ssh"
not_called "встречи идут — без сборки" "deploy.sh"
run core -- FAKE_AM_RC=2
expect_rc "о встречах продукта неизвестно — выход 1" 1
run core -- FAKE_DIRTY=" M web/src/App.tsx"
expect_rc "незакоммиченные правки — выход 1" 1
not_called "незакоммиченные правки — без сборки" "deploy.sh"

# ── Обычная выкатка: образ на ядре другой ──────────────────────────────────────────────────────────────────────────
run core -- FAKE_RID=sha256:old FAKE_RHEAD=0ld0000
expect_rc "выкатка — выход 0" 0
called "сборка здесь: deploy.sh --build-only" "local deploy.sh --build-only core"
called "код ядра — пакетом git и перемоткой" "git merge --ff-only FETCH_HEAD"
called "метка отката на ядре" "docker tag modern-streaming-core:latest cord-rollback-"
before "метка отката — до загрузки образа" "docker tag modern-streaming-core:latest" "docker load"
called "образ уехал по ssh" "zstd -dcq | docker load"
called "на ядре — подъём готового образа" "backlog/bin/deploy.sh --prebuilt core"
before "подъём — после загрузки" "docker load" "backlog/bin/deploy.sh --prebuilt"

run --drain core -- FAKE_RID=sha256:old
called "--drain доходит до ядра" "backlog/bin/deploy.sh --drain --prebuilt core"
run core -- FAKE_AM_RC=1 CORD_DEPLOY_FORCE=1 FAKE_RID=sha256:old
expect_rc "CORD_DEPLOY_FORCE=1 при встречах — выход 0" 0
called "CORD_DEPLOY_FORCE доходит до ядра" "CORD_DEPLOY_FORCE=1 backlog/bin/deploy.sh --prebuilt core"

run core -- FAKE_RID=sha256:old FAKE_LOAD_BROKEN=1
expect_rc "идентификатор после загрузки разошёлся — выход 1" 1
not_called "разошёлся — подъёма на ядре нет" "backlog/bin/deploy.sh"

run core -- FAKE_RHEAD=0ld0000 FAKE_NO_MERGE=1 FAKE_RID=sha256:old
expect_rc "ядро не перемоталось до HEAD — выход 1" 1
not_called "ядро не перемоталось — образ не везётся" "docker load"

run --no-build core -- FAKE_LABEL=0000000 FAKE_RID=sha256:old
expect_rc "--no-build: образ здесь не из HEAD — выход 1" 1
not_called "--no-build: без сборки" "deploy.sh --build-only"

run gateway core services sniffer insight -- FAKE_RID=sha256:old
expect_rc "пять образов — выход 0" 0
max=$(cat "$state/max" 2>/dev/null || echo 0)
((max >= 2 && max <= 4)) && pass "образы параллельно, не больше четырёх сразу ($max)" || fail "не больше четырёх сразу" "одновременно $max"

# ── Холостой прогон ───────────────────────────────────────────────────────────────────────────────────────────────
run --dry-run gateway insight
expect_rc "--dry-run при равных образах — выход 0" 0
called "--dry-run: равный образ всё равно едет (проверка канала)" "docker load"
not_called "--dry-run: метки отката нет" "docker tag"
not_called "--dry-run: подъёма на ядре нет" "backlog/bin/deploy.sh"
not_called "--dry-run: код ядра не трогается" "git merge"
not_called "--dry-run: без сборки" "local deploy.sh"
grep -qF "deploy.sh --prebuilt gateway insight" <<<"$out" && pass "--dry-run: напечатано, что сделал бы" ||
  fail "--dry-run: напечатано, что сделал бы" "${out//$'\n'/ | }"
run --dry-run core -- FAKE_RID=sha256:old FAKE_RHEAD=0ld0000
expect_rc "--dry-run при другом образе — выход 0" 0
not_called "--dry-run: другой образ не везётся" "docker load"
not_called "--dry-run: другой HEAD ядра не перематывается" "git fetch"

printf '%s\n' "${results[@]}"
echo "ship: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
