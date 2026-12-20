#!/usr/bin/env bash
#
# Cord — проверка `backlog/bin/deploy.sh` без Docker, без git и без базы.
#
#   bash backlog/bin/deploy-test.sh
#
# Продукт с 20.12.2026 — на `cord-ru`, а собирать образы рядом с его живым SFU нельзя: сборка душит звонки. Поэтому
# выкатка делится на два шага: `--build-only` на машине сборки (Hetzner) — образ с меткой коммита `cord.build`, без
# подъёма и без вопроса о встречах; `--prebuilt` на ядре — без сборки, только если метка каждого образа равна HEAD ядра
# (иначе образ не из того кода, что лежит рядом с ним), дальше — прежние встречи, блокировка, подъём, здоровье.
# Вопрос о встречах называет среду той установки, которую выкатывают (`CORD_ENV` в `.env`, по умолчанию prod): на
# машине стенда `deploy.sh` выкатывает стенд и спрашивает про стенд, а не про продукт.
#
# Скрипт копируется во временную установку; `docker`, `git`, `flock` и `active-meetings.sh` — ловушки, которые пишут
# вызовы в журнал. Метки `cord.build` в `compose.yaml` проверяются настоящим `docker compose config`.
# Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }

# ── Метка коммита у каждого собираемого образа (настоящий compose) ─────────────────────────────────────────────────
cp "$repo/compose.yaml" "$work/compose.yaml"
printf 'DATABASE_PASSWORD=x\nDATABASE_URL=postgres://x\nINTERNAL_SECRET=x\n' >"$work/.env"
(cd "$work" && env -i PATH="$PATH" HOME="${HOME:-/root}" CORD_BUILD=abc1234 COMPOSE_PROFILES=admin,monitoring \
  docker compose config --format json) >"$work/config.json"
for s in gateway core services sniffer insight telegram fleet probe; do
  label=$(python3 -I -c '
import json, sys
print(((json.load(open(sys.argv[1]))["services"][sys.argv[2]].get("build") or {}).get("labels") or {}).get("cord.build", "<нет>"))
' "$work/config.json" "$s")
  [[ $label == abc1234 ]] && pass "compose: образ $s несёт метку cord.build" || fail "compose: образ $s несёт метку cord.build" "$label"
done

# ── Установка с ловушками ─────────────────────────────────────────────────────────────────────────────────────────
install=$work/install
bin=$work/bin
mkdir -p "$install/backlog/bin" "$bin"
cp "$here/deploy.sh" "$install/backlog/bin/"
cat >"$install/backlog/bin/active-meetings.sh" <<'SH'
#!/bin/bash
echo "active-meetings $*" >>"$FAKE_LOG"
exit "${FAKE_AM_RC:-0}"
SH
cat >"$bin/docker" <<'SH'
#!/bin/bash
echo "${CORD_BUILD:+CORD_BUILD=$CORD_BUILD }docker $*" >>"$FAKE_LOG"
case "$*" in
  "image inspect -f"*) echo "${FAKE_LABEL-}" ;;
  "compose ps -q "*) echo id-of-service ;;
  inspect*) echo healthy ;;
esac
exit 0
SH
cat >"$bin/git" <<'SH'
#!/bin/bash
case "$*" in
  "rev-parse --short HEAD") echo abc1234 ;;
  "rev-parse HEAD") echo abc1234000000000000000000000000000000000 ;;
esac
exit 0
SH
printf '#!/bin/bash\nexit 0\n' >"$bin/flock"
chmod +x "$bin"/* "$install/backlog/bin"/*

run() { # <строки .env через \n> <аргументы deploy.sh…> [-- ПЕРЕМЕННАЯ=значение…]
  local env=$1 args=() vars=()
  shift
  while (($#)) && [[ $1 != -- ]]; do args+=("$1"); shift; done
  [[ ${1-} != -- ]] || { shift; vars=("$@"); }
  printf '%b' "$env" >"$install/.env"
  : >"$work/log"
  rc=0
  out=$(cd "$install" && env -i PATH="$bin:/usr/bin:/bin" HOME="$work" FAKE_LOG="$work/log" ${vars[@]+"${vars[@]}"} \
    /bin/bash "$install/backlog/bin/deploy.sh" ${args[@]+"${args[@]}"} 2>&1) || rc=$?
}
expect_rc() { if [[ $rc == "$2" ]]; then pass "$1"; else fail "$1" "выход $rc, ждали $2: ${out//$'\n'/ | }"; fi; }
called() { if grep -qF -- "$2" "$work/log"; then pass "$1"; else fail "$1" "нет «$2»: $(tr '\n' '|' <"$work/log")"; fi; }
not_called() { if grep -qF -- "$2" "$work/log"; then fail "$1" "есть «$2»"; else pass "$1"; fi; }
count() { grep -cF -- "$1" "$work/log" || true; }

PROD='APP_HOST=cord.online\n'
STAND='APP_HOST=callcord.ru\nCORD_ENV=dev\n'

run "$PROD" --prebuilt core -- FAKE_LABEL=0000000
expect_rc "--prebuilt: метка образа не HEAD — выход 1" 1
not_called "--prebuilt: метка не HEAD — ни одного подъёма" "compose up"
not_called "--prebuilt: метка не HEAD — ни одной сборки" "compose build"
grep -qF "0000000" <<<"$out" && pass "--prebuilt: сказано, из какого коммита образ" || fail "--prebuilt: сказано, из какого коммита" "$out"

run "$PROD" --prebuilt core -- FAKE_LABEL=
expect_rc "--prebuilt: образ без метки — выход 1" 1

run "$PROD" --prebuilt core -- FAKE_LABEL=abc1234
expect_rc "--prebuilt: метка = HEAD — выход 0" 0
called "--prebuilt: подъём core" "docker compose up -d --no-deps core"
not_called "--prebuilt: без сборки" "compose build"
called "--prebuilt: встречи спрошены у своей среды (prod)" "active-meetings --env prod"

run "$PROD" --prebuilt core -- FAKE_LABEL=abc1234 FAKE_AM_RC=1
expect_rc "--prebuilt: идут встречи — выход 1" 1
not_called "--prebuilt: идут встречи — без подъёма" "compose up"

run "$PROD" --build-only core gateway
expect_rc "--build-only — выход 0" 0
[[ $(count "compose build") == 1 ]] && pass "--build-only: одна сборка" || fail "--build-only: одна сборка" "$(count "compose build")"
called "--build-only: сборка с меткой HEAD" "CORD_BUILD=abc1234 docker compose build core gateway"
not_called "--build-only: без подъёма" "compose up"
not_called "--build-only: встречи не спрашиваются" "active-meetings"

run "$PROD" --build-only --prebuilt core
expect_rc "--build-only с --prebuilt — выход 2" 2
not_called "--build-only с --prebuilt — ни одного вызова docker" "docker"
run "$PROD" --drain --build-only core
expect_rc "--drain с --build-only — выход 2" 2
run "$PROD" --prebuilt
expect_rc "--prebuilt без служб — выход 2" 2

run "$STAND" core
expect_rc "стенд: обычная выкатка — выход 0" 0
called "стенд: встречи спрошены у стенда" "active-meetings --env dev"
called "стенд: сборка и подъём" "docker compose up -d --no-deps core"

printf '%s\n' "${results[@]}"
echo "deploy: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
