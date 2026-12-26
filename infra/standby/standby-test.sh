#!/usr/bin/env bash
#
# Cord — проверка страховки (`infra/standby/pull.sh`, `promote.sh`) без Docker, без ssh и без базы.
#
#   bash infra/standby/standby-test.sh
#
# Страховка с 20.12.2026 смотрит в обратную сторону: источник — действующий продукт (ядро в Москве), копия — на машине
# пульта. Источник и каталог копии задаются файлом `/etc/cord/standby.env` (юнит таймера читает его сам), а не правкой
# юнита; прежних умолчаний (s1) больше нет: забытая переменная писала бы копию в каталог старой копии s1 и чистила бы
# её дампы, а подъём взял бы её двухнедельную базу. На холодном резерве база остановлена — `promote.sh` сам поднимает
# её и ждёт готовности, прежде чем заменить.
#
# Скрипты копируются во временную установку; PATH — только каталог ловушек и нужных утилит: настоящие `docker`, `ssh` и
# `node` из теста недостижимы. Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

install=$work/install
bin=$work/bin
mkdir -p "$install/infra/standby" "$install/.local" "$bin"
cp "$here"/{pull.sh,promote.sh,cord-standby-pull.service} "$install/infra/standby/"
printf 'APP_HOST=stand.example\nPUBLIC_IP=192.0.2.9\nRTC_HOST=rtc.stand.example\nTURN_HOST=turn.stand.example\n' >"$install/.env"
for tool in sed ls sort tail head stat date seq sleep basename cat install mkdir mv rm grep cut tr dirname wc du flock id cp chmod sha256sum mktemp; do
  path=$(command -v "$tool" || true)
  [[ -z $path || $path != /* ]] || ln -s "$path" "$bin/$tool"
done
for fake in docker ssh node rsync; do
  # `node scripts/stand.mjs` — настоящий: он собирает .env продукта на машине стенда; остальное (configure.mjs,
  # sfu-sockets.mjs) — ловушка; ответ проверки сокетов SFU и её код — FAKE_SOCKETS и FAKE_SOCKETS_RC.
  cat >"$bin/$fake" <<SH
#!/bin/bash
echo "$fake \$*" >>"\$FAKE_LOG"
case "\$*" in
  *pg_isready*)
    n=\$(( \$(cat "\$FAKE_PG" 2>/dev/null || echo 0) + 1 )); echo \$n >"\$FAKE_PG"
    (( n > \${FAKE_PG_READY_AFTER:-0} )) || exit 2 ;;
  *pg_restore*) cat >/dev/null ;;
  *sfu-sockets.mjs*) [[ -z "\${FAKE_SOCKETS:-}" ]] || echo "\$FAKE_SOCKETS"; exit "\${FAKE_SOCKETS_RC:-0}" ;;
esac
exit 0
SH
  chmod +x "$bin/$fake"
done
real_node=$(command -v node)
mkdir -p "$install/scripts"
cp "$here/../../scripts/stand.mjs" "$install/scripts/"
mv "$bin/node" "$bin/node-fake"
cat >"$bin/node" <<SH
#!/bin/bash
[[ \$1 == scripts/stand.mjs ]] && exec "$real_node" "\$@"
exec "$bin/node-fake" "\$@"
SH
chmod +x "$bin/node"
# Страховка теста: из его PATH настоящий docker не виден.
[[ $(PATH=$bin command -v docker) == "$bin/docker" ]] || { echo "ловушка docker не первая в PATH — стоп" >&2; exit 1; }

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }

# run <скрипт> <аргументы…> [-- ПЕРЕМЕННАЯ=значение…] — вывод в $out, код в $rc, журнал ловушек — $work/log.
run() {
  local script=$1 args=() vars=()
  shift
  while (($#)) && [[ $1 != -- ]]; do args+=("$1"); shift; done
  [[ ${1-} != -- ]] || { shift; vars=("$@"); }
  : >"$work/log"; rm -f "$work/pg"
  rc=0
  out=$(cd "$install" && env -i PATH="$bin" HOME="$work" FAKE_LOG="$work/log" FAKE_PG="$work/pg" ${vars[@]+"${vars[@]}"} \
    /bin/bash "$install/infra/standby/$script" ${args[@]+"${args[@]}"} 2>&1) || rc=$?
}
expect_rc() { if [[ $rc == "$2" ]]; then pass "$1"; else fail "$1" "выход $rc, ждали $2: ${out//$'\n'/ | }"; fi; }
said() { if grep -qF -- "$2" <<<"$out"; then pass "$1"; else fail "$1" "в выводе нет «$2»: ${out//$'\n'/ | }"; fi; }
quiet() { if [[ ! -s $work/log ]]; then pass "$1"; else fail "$1" "зван: $(head -1 "$work/log")"; fi; }

# ── Юнит таймера: источник и каталог копии — файлом ───────────────────────────────────────────────────────────────
grep -qx 'EnvironmentFile=-/etc/cord/standby.env' "$here/cord-standby-pull.service" && pass "юнит читает /etc/cord/standby.env" ||
  fail "юнит читает /etc/cord/standby.env" "строки нет"

# ── Умолчаний s1 нет: без них случаи «без каталога» не тронут настоящую копию s1 и при старой версии скриптов ──────
safe=1
for f in pull.sh promote.sh; do
  if grep -qE 'cord-s1|cord-standby/s1' "$here/$f"; then fail "$f: нет умолчаний s1" "есть"; safe=0; else pass "$f: нет умолчаний s1"; fi
done

# ── pull.sh: без источника или каталога — отказ до любого вызова ──────────────────────────────────────────────────
empty=$work/empty
mkdir -p "$empty"
run pull.sh -- CORD_STANDBY_DEST="$empty"
expect_rc "pull.sh без CORD_STANDBY_SRC — выход 2" 2
said "pull.sh без источника называет файл настроек" /etc/cord/standby.env
quiet "pull.sh без источника — ни ssh, ни docker"
if ((safe)); then
  run pull.sh -- CORD_STANDBY_SRC=cord-ru
  expect_rc "pull.sh без CORD_STANDBY_DEST — выход 2" 2
  quiet "pull.sh без каталога — ни ssh, ни docker"
fi
[[ ! -e $empty/pg ]] && pass "pull.sh при отказе ничего не создал" || fail "pull.sh при отказе ничего не создал" "есть $empty/pg"

# ── promote.sh --check ────────────────────────────────────────────────────────────────────────────────────────────
run promote.sh --check -- CORD_STANDBY_DEST="$empty"
expect_rc "promote.sh --check без дампов — выход 1" 1
said "promote.sh --check без дампов — прежний ответ" "Нет ни одного дампа"
if ((safe)); then
  run promote.sh --check
  expect_rc "promote.sh без CORD_STANDBY_DEST — выход 2" 2
  said "promote.sh без каталога называет файл настроек" /etc/cord/standby.env
  quiet "promote.sh без каталога — ни одного вызова"
fi

# ── promote.sh --go: остановленная база поднимается и готова до замены ────────────────────────────────────────────
dest=$work/dest
mkdir -p "$dest/pg"
echo dump >"$dest/pg/streaming-20261220T120000Z.dump"
run promote.sh --go -- CORD_STANDBY_DEST="$dest" FAKE_PG_READY_AFTER=2 CORD_STANDBY_PG_WAIT=10
expect_rc "promote.sh --go — выход 0" 0
order=$(grep -nE 'compose stop |compose up -d postgres|pg_isready|DROP DATABASE' "$work/log" | sed -E 's/^([0-9]+):(docker )?(compose stop|compose up -d postgres|.*pg_isready|.*DROP DATABASE).*/\3/; s/.*pg_isready/pg_isready/; s/.*DROP DATABASE/DROP DATABASE/' | uniq | tr '\n' ',')
[[ $order == "compose stop,compose up -d postgres,pg_isready,DROP DATABASE," ]] &&
  pass "promote.sh --go: писатели стоп → база вверх → готова → замена" || fail "promote.sh --go: порядок" "$order"
[[ $(cat "$work/pg" 2>/dev/null) == 3 ]] && pass "promote.sh --go ждёт готовности базы (3 вопроса)" || fail "promote.sh --go ждёт готовности" "вопросов $(cat "$work/pg" 2>/dev/null)"

# ── promote.sh --go: сокеты медиа SFU (Р-182) — спрошены после его перезапуска; плохой ответ подъёма не останавливает ──
go() { run promote.sh --go -- CORD_STANDBY_DEST="$dest" "$@"; }
go FAKE_SOCKETS='PASS: SFU слушает медиа только на адресе узла'
expect_rc "сокеты SFU: PASS — выход 0" 0
said "сокеты SFU: PASS назван" "PASS: SFU слушает"
if grep -q 'ВНИМАНИЕ' <<<"$out"; then fail "сокеты SFU: PASS — без предупреждения" "есть"; else pass "сокеты SFU: PASS — без предупреждения"; fi
order=$(grep -oE 'compose restart edge livekit|sfu-sockets.mjs.*' "$work/log" | tr '\n' ',')
[[ $order == "compose restart edge livekit,sfu-sockets.mjs --wait=30," ]] &&
  pass "сокеты SFU: спрошены после перезапуска SFU, с ожиданием" || fail "сокеты SFU: порядок" "$order"
for bad in '1 FAIL: на порту медиа слушают и другие адреса' '2 SKIP (no-sfu): SFU не работает'; do
  go FAKE_SOCKETS="${bad#* }" FAKE_SOCKETS_RC="${bad%% *}"
  expect_rc "сокеты SFU: «${bad#* }» — подъём доведён, выход 0" 0
  said "сокеты SFU: «${bad#* }» — предупреждение" "ВНИМАНИЕ. ${bad#* }"
  said "сокеты SFU: «${bad#* }» — следующий шаг назван" "docker compose restart livekit"
  said "сокеты SFU: «${bad#* }» — про DNS всё равно сказано" "ГОТОВО. Осталось одно действие"
done
go FAKE_SOCKETS='SKIP (no-ss): нет команды ss' FAKE_SOCKETS_RC=2
expect_rc "сокеты SFU: проверить нечем — выход 0" 0
said "сокеты SFU: проверить нечем — так и сказано" "SKIP (no-ss)"
go FAKE_SOCKETS_RC=127
expect_rc "сокеты SFU: нет node или скрипта — выход 0" 0
said "сокеты SFU: нет node или скрипта — так и сказано" "не проверены"

run promote.sh --go -- CORD_STANDBY_DEST="$dest" FAKE_PG_READY_AFTER=999 CORD_STANDBY_PG_WAIT=2
expect_rc "promote.sh --go: база не поднялась — выход 1" 1
said "promote.sh --go: база не поднялась — так и сказано" "база резерва не готова"
grep -q 'DROP DATABASE' "$work/log" && fail "promote.sh --go: база не поднялась — замены нет" "DROP DATABASE зван" ||
  pass "promote.sh --go: база не поднялась — замены нет"

# ── Машина стенда (callcord.ru, 20.12.2026): подъём продукта — стенд в сторону, ключи продукта из копии ─────────────
stand_env='APP_HOST=callcord.ru
CORD_ENV=dev
PUBLIC_IP=192.0.2.9
RTC_HOST=rtc.callcord.ru
TURN_HOST=turn.callcord.ru
ADMIN_HOST=admin.example
GRAFANA_PASSWORD=grafana-of-hub
INTERNAL_SECRET=stand-internal
DATABASE_PASSWORD=stand-db
COMPOSE_FILE=compose.yaml:compose.stand.yaml
COMPOSE_PROFILES=admin,monitoring
MONITORING_CORE_ADDR=127.0.0.12
HUB_MACHINE=de
ACCESS_PASSWORD=door'
mkdir -p "$dest/config"
printf 'APP_HOST=cord.online\nPUBLIC_IP=198.51.100.7\nRTC_HOST=rtc-msk.cord.online\nINTERNAL_SECRET=prod-internal\nDATABASE_PASSWORD=prod-db\nCOMPOSE_PROFILES=exporters\nACCESS_PASSWORD=\n' >"$dest/config/env"
standify() { printf '%s\n' "$stand_env" >"$install/.env"; echo cord-ru >"$install/.local/product-ssh"; rm -rf "$install/.local/stand"; }
fingerprint() { (cd "$install" && cat .env .local/product-ssh 2>/dev/null | sha256sum); }

standify
before=$(fingerprint)
run promote.sh --check -- CORD_STANDBY_DEST="$dest"
expect_rc "стенд: --check — выход 0" 0
said "стенд: --check называет остановку стенда" "стенд callcord.ru остановится"
said "стенд: --check называет RTC резерва продукта" "rtc-de.cord.online"
said "стенд: --check говорит, что заменит копия" "modern-streaming_"
[[ $(fingerprint) == "$before" ]] && pass "стенд: --check ничего не меняет" || fail "стенд: --check ничего не меняет" "файлы изменены"
quiet "стенд: --check — ни docker, ни ssh"

run promote.sh --data -- CORD_STANDBY_DEST="$dest"
expect_rc "стенд: --data — отказ (база здесь — стенда)" 1
quiet "стенд: --data — ни одного вызова"
[[ $(fingerprint) == "$before" ]] && pass "стенд: --data ничего не меняет" || fail "стенд: --data ничего не меняет" "файлы изменены"

rm -f "$dest/config/env"
run promote.sh --go -- CORD_STANDBY_DEST="$dest"
expect_rc "стенд: нет .env продукта в копии — выход 1" 1
quiet "стенд: нет .env продукта — ни одного вызова"
printf 'APP_HOST=cord.online\nPUBLIC_IP=198.51.100.7\nRTC_HOST=rtc-msk.cord.online\nINTERNAL_SECRET=prod-internal\nDATABASE_PASSWORD=prod-db\nCOMPOSE_PROFILES=exporters\nACCESS_PASSWORD=\n' >"$dest/config/env"

# Копия .env — не продукта (чужое имя): отказ до остановки стенда, а не стенд стоит, а продукта нет.
cp "$dest/config/env" "$work/env.product"
sed -i 's/^APP_HOST=.*/APP_HOST=de.cord.online/' "$dest/config/env"
standify
before=$(fingerprint)
run promote.sh --go -- CORD_STANDBY_DEST="$dest" CORD_STANDBY_STALE_OK=1
expect_rc "стенд: копия .env не продукта — выход 1" 1
quiet "стенд: копия .env не продукта — стенд не остановлен"
[[ $(fingerprint) == "$before" ]] && pass "стенд: копия .env не продукта — файлы целы" || fail "стенд: копия не продукта — файлы целы" "изменены"
cp "$work/env.product" "$dest/config/env"

run promote.sh --go -- CORD_STANDBY_DEST="$dest" CORD_STANDBY_STALE_OK=1
expect_rc "стенд: --go — выход 0" 0
envline() { sed -n "s/^$1=//p" "$install/.env" | head -1; }
[[ $(envline INTERNAL_SECRET) == prod-internal ]] && pass "стенд: --go — ключи продукта из копии" || fail "стенд: ключи продукта" "$(envline INTERNAL_SECRET)"
[[ $(envline PUBLIC_IP) == 192.0.2.9 ]] && pass "стенд: --go — адрес этой машины" || fail "стенд: адрес машины" "$(envline PUBLIC_IP)"
[[ $(envline ADMIN_HOST) == admin.example ]] && pass "стенд: --go — пульт остаётся" || fail "стенд: пульт" "$(envline ADMIN_HOST)"
for k in COMPOSE_FILE CORD_ENV MONITORING_CORE_ADDR HUB_MACHINE; do
  grep -q "^$k=" "$install/.env" && fail "стенд: --go — без $k" "есть" || pass "стенд: --go — без $k"
done
[[ $(envline ACCESS_PASSWORD) == "" ]] && pass "стенд: --go — дверь продукта как у продукта" || fail "стенд: дверь продукта" "пароль стенда"
[[ $(envline COMPOSE_PROFILES) == admin,monitoring ]] && pass "стенд: --go — профили пульта" || fail "стенд: профили" "$(envline COMPOSE_PROFILES)"
saved=$(ls "$install"/.local/stand/env.* 2>/dev/null | head -1 || true)
[[ -n $saved ]] && grep -q '^INTERNAL_SECRET=stand-internal$' "$saved" && pass "стенд: --go — .env стенда сохранён" ||
  fail "стенд: .env стенда сохранён" "нет $install/.local/stand/env.*"
[[ ! -e $install/.local/product-ssh ]] && pass "стенд: --go — product-ssh убран" || fail "стенд: product-ssh убран" "есть"
grep -q 'configure.mjs.*--rtc=rtc-de.cord.online --turn=turn-de.cord.online' "$work/log" &&
  pass "стенд: --go — имена резерва продукта rtc-de/turn-de" || fail "стенд: имена rtc-de/turn-de" "$(grep configure "$work/log")"
grep -q 'configure.mjs.*--admin=admin.example' "$work/log" && pass "стенд: --go — пульт в конфигурации" || fail "стенд: --admin" "нет"
order=$(grep -nE 'compose stop .*livekit|compose up -d postgres' "$work/log" | sed -E 's/^[0-9]+:docker (compose stop|compose up -d postgres).*/\1/' | tr '\n' ',' || true)
[[ $order == "compose stop,compose up -d postgres," ]] && pass "стенд: --go — стенд остановлен до подъёма базы продукта" ||
  fail "стенд: стоп стенда до базы" "$order"
grep -q 'ALTER ROLE' "$work/log" && pass "стенд: --go — пароль базы — продукта" || fail "стенд: пароль базы" "нет ALTER ROLE"

printf '%s\n' "${results[@]}"
echo "страховка: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
