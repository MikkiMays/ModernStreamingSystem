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
for tool in sed ls sort tail head stat date seq sleep basename cat install mkdir mv rm bash grep cut tr dirname wc du flock id cp chmod sha256sum mktemp; do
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
  # Оглавление дампа — FAKE_LISTING; сам дамп с «продукта» — слово, код его снятия — FAKE_DUMP_RC.
  *"pg_restore -l"*) cat "\$FAKE_LISTING" ;;
  *pg_dump*) echo dump; exit "\${FAKE_DUMP_RC:-0}" ;;
  *pg_restore*) cat >/dev/null ;;
  *_uploads*) exit "\${FAKE_UPLOADS_RC:-0}" ;;
  *sfu-sockets.mjs*) [[ -z "\${FAKE_SOCKETS:-}" ]] || echo "\$FAKE_SOCKETS"; exit "\${FAKE_SOCKETS_RC:-0}" ;;
esac
exit 0
SH
  chmod +x "$bin/$fake"
done
# Долгую копию снимает настоящий PostgreSQL — её проверяет `durable-test.sh`; здесь — ловушка с кодом FAKE_DURABLE_RC.
cat >"$install/infra/standby/durable.sh" <<'SH'
echo "durable $*" >>"$FAKE_LOG"
(( ${FAKE_DURABLE_RC:-0} == 0 )) || { echo 'таблиц нет в описи durable.sh: public.polls' >&2; exit 1; }
echo durable >"$2"
SH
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

# ── pull.sh: полный дамп — часы, долгий — раз в сутки, снятое до Р-205 досматривает прежнее правило ────────────────
listing=$work/listing
for table in $(sed -n '/^MUST_HAVE=(/,/^)/p' "$here/pull.sh" | sed '1d;$d'); do
  eval "printf '3; 0 1 TABLE DATA %s streaming\\n' $table" | sed -E 's/(DATA [a-z]+)\./\1 /'
done >"$listing"
copy=$work/copy
ago() { date -u -d "$1 ago" +%Y%m%dT%H%M%SZ; }
fresh() { rm -rf "$copy"; mkdir -p "$copy/pg"; }
aged() { local at; for at in "$@"; do echo old >"$copy/pg/streaming-$(ago "$at").dump"; done; }
ruled() { date -u -d "$1 ago" +%s >"$copy/pg/.content-rule"; }
pull() { run pull.sh -- CORD_STANDBY_SRC=cord-ru CORD_STANDBY_DEST="$copy" FAKE_LISTING="$listing" "$@"; }
count() { find "$copy/pg" -name "$1" | wc -l | tr -d ' '; }
held() { if [[ $2 == "$3" ]]; then pass "$1"; else fail "$1" "«$2», ждали «$3»; есть: $(ls "$copy/pg" | tr '\n' ' ')"; fi; }
there() { local at n=0; for at in "$@"; do [[ ! -e $copy/pg/streaming-$at.dump ]] || n=$((n + 1)); done; echo "$n"; }

[[ $(wc -l <"$listing") -gt 15 ]] && pass "pull.sh: перечень обязательных таблиц прочитан" ||
  fail "pull.sh: перечень обязательных таблиц прочитан" "$(wc -l <"$listing")"
fresh
pull
expect_rc "pull.sh: проход — выход 0" 0
held "pull.sh: один полный дамп и один долгий" "$(count 'streaming-*.dump'):$(count 'durable-*.dump')" 1:1
held "pull.sh: куска .incoming.dump не осталось" "$(count .incoming.dump)" 0
order=$(grep -oE '^ssh .*pg_dump|_uploads|^durable' "$work/log" | sed 's/^ssh .*/ssh/' | tr '\n' ',')
held "pull.sh: дамп → тома → долгая копия последней" "$order" "ssh,_uploads,durable,"
grep -q "^durable $copy/pg/streaming-.* $copy/pg/durable-" "$work/log" && pass "pull.sh: долгая копия — из только что снятой" ||
  fail "pull.sh: долгая копия — из только что снятой" "$(grep durable "$work/log")"
run pull.sh --status -- CORD_STANDBY_DEST="$copy"
said "pull.sh --status называет долгую копию" "долгая копия: durable-"
rm -f "$copy/pg"/streaming-*; pull
expect_rc "pull.sh: второй проход того же дня — выход 0" 0
grep -q '^durable' "$work/log" && fail "pull.sh: долгая копия — раз в сутки" "звана второй раз" ||
  pass "pull.sh: долгая копия — раз в сутки"

fresh; ruled '30 days'
aged '1 hour' '110 minutes' '130 minutes' '3 hours' '26 hours' '3 days'
pull
held "полные дампы: два часа и не меньше четырёх" "$(count 'streaming-*.dump')" 4
fresh; ruled '30 days'
aged '15 minutes' '30 minutes' '45 minutes' '60 minutes' '75 minutes' '119 minutes' '121 minutes'
pull
held "полные дампы: старше двух часов — удалён, моложе — все" "$(count 'streaming-*.dump')" 7
fresh; ruled '30 days'
aged '5 hours' '6 hours' '7 hours' '8 hours'
pull
held "источник молчал: последние четыре целы" "$(count 'streaming-*.dump')" 4

# Снятое до первого прохода с новым правилом: всё за сутки, последний каждого дня до 14 дней, старше — ничего.
fresh
day() { date -u -d "$1 days ago" +%Y%m%d; }
old=("$(ago '1 hour')" "$(ago '2 hours')" "$(ago '3 hours')" "$(ago '5 hours')" "$(ago '20 hours')" "$(ago '23 hours')")
daily=("$(day 3)T220000Z" "$(day 5)T230000Z" "$(day 12)T233000Z")
gone=("$(day 3)T100000Z" "$(day 5)T050000Z" "$(day 16)T120000Z")
for at in "${old[@]}" "${daily[@]}" "${gone[@]}"; do echo old >"$copy/pg/streaming-$at.dump"; done
pull
held "прежние дампы: за сутки — все" "$(there "${old[@]}")" 6
held "прежние дампы: последний каждого дня — на месте" "$(there "${daily[@]}")" 3
held "прежние дампы: остальное ушло, как уходило" "$(there "${gone[@]}")" 0
rule=$(cat "$copy/pg/.content-rule")
new=$(ls "$copy/pg" | sort | tail -1); new=${new#streaming-}
held "граница правил — первый новый дамп: он уже живёт часы, а не дни" \
  "$(date -u -d "${new:0:8} ${new:9:2}:${new:11:2}:${new:13:2}" +%s)" "$rule"
pull
held "прежние дампы: следующий проход их не трогает" "$(there "${old[@]}" "${daily[@]}")" 9
held "граница правил записана один раз" "$(cat "$copy/pg/.content-rule")" "$rule"

# Негодный дамп и молчащий источник: ни нового файла, ни удалений.
fresh; ruled '30 days'
aged '5 hours' '6 hours' '7 hours' '8 hours' '9 hours'
grep -v 'telegram people' "$listing" >"$work/short"
pull FAKE_LISTING="$work/short"
expect_rc "дамп без таблицы — выход 1" 1
said "дамп без таблицы — она названа" "нет данных таблиц: telegram.people"
held "дамп без таблицы — прежние целы, нового нет" "$(count 'streaming-*.dump'):$(count '.incoming.dump')" 5:0
pull FAKE_DUMP_RC=255
[[ $rc != 0 ]] && pass "источник молчит — выход не 0" || fail "источник молчит — выход не 0" "$rc"
held "источник молчит — прежние целы, куска нет" "$(count 'streaming-*.dump'):$(count '.incoming.dump')" 5:0
pull FAKE_UPLOADS_RC=12
[[ $rc != 0 ]] && pass "тома не скопировались — выход не 0" || fail "тома не скопировались — выход не 0" "$rc"
held "тома не скопировались — срок полных дампов всё равно соблюдён" "$(count 'streaming-*.dump')" 4

# Долгая копия: отказ не вредит полной и не удаляет прежние долгие; удача — удаляет старше 14 дней.
fresh
for at in '20 days' '13 days'; do echo old >"$copy/pg/durable-$(ago "$at").dump"; done
pull FAKE_DURABLE_RC=1
expect_rc "долгая копия не снялась — выход 1" 1
said "долгая копия не снялась — причина в журнале" "public.polls"
said "долгая копия не снялась — сказано, что полная на месте" "полная — на месте"
[[ -s $copy/last-ok ]] && pass "долгая копия не снялась — полная названа удачной" || fail "долгая не снялась — last-ok" "нет"
held "долгая копия не снялась — прежние долгие целы" "$(count 'streaming-*.dump'):$(count 'durable-*.dump')" 1:2
pull
expect_rc "следующий проход повторяет долгую копию" 0
held "долгие копии: 14 дней" "$(count 'durable-*.dump')" 2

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

# ── promote.sh: дамп на выбор — подъём из долгой копии (Р-205) ────────────────────────────────────────────────────
echo durable >"$dest/pg/durable-20261220T120000Z.dump"
run promote.sh --check -- CORD_STANDBY_DEST="$dest"
said "без выбора — последний полный, а не долгий" "Последний дамп: streaming-20261220T120000Z.dump"
run promote.sh --go -- CORD_STANDBY_DEST="$dest" CORD_STANDBY_DUMP="$dest/pg/durable-20261220T120000Z.dump"
expect_rc "названный дамп — выход 0" 0
said "названный дамп — им и заменена база" "Заменяю базу дампом durable-20261220T120000Z.dump"
said "долгая копия — сказано, чего в ней нет" "Это долгая копия"
run promote.sh --go -- CORD_STANDBY_DEST="$dest" CORD_STANDBY_DUMP="$dest/pg/none.dump"
expect_rc "названного дампа нет — выход 1" 1
quiet "названного дампа нет — ни одного вызова"
rm -f "$dest/pg"/durable-*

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
