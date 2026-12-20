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
for tool in sed ls sort tail head stat date seq sleep basename cat install mkdir mv rm grep cut tr dirname wc du flock id; do
  path=$(command -v "$tool" || true)
  [[ -z $path || $path != /* ]] || ln -s "$path" "$bin/$tool"
done
for fake in docker ssh node rsync; do
  cat >"$bin/$fake" <<SH
#!/bin/bash
echo "$fake \$*" >>"\$FAKE_LOG"
case "\$*" in
  *pg_isready*)
    n=\$(( \$(cat "\$FAKE_PG" 2>/dev/null || echo 0) + 1 )); echo \$n >"\$FAKE_PG"
    (( n > \${FAKE_PG_READY_AFTER:-0} )) || exit 2 ;;
  *pg_restore*) cat >/dev/null ;;
esac
exit 0
SH
  chmod +x "$bin/$fake"
done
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

run promote.sh --go -- CORD_STANDBY_DEST="$dest" FAKE_PG_READY_AFTER=999 CORD_STANDBY_PG_WAIT=2
expect_rc "promote.sh --go: база не поднялась — выход 1" 1
said "promote.sh --go: база не поднялась — так и сказано" "база резерва не готова"
grep -q 'DROP DATABASE' "$work/log" && fail "promote.sh --go: база не поднялась — замены нет" "DROP DATABASE зван" ||
  pass "promote.sh --go: база не поднялась — замены нет"

printf '%s\n' "${results[@]}"
echo "страховка: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
