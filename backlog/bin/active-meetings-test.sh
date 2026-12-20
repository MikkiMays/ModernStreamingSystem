#!/usr/bin/env bash
#
# Cord — проверка `backlog/bin/active-meetings.sh` без Docker и без базы.
#
#   bash backlog/bin/active-meetings-test.sh
#
# На выходе скрипта держится правило выкатки «только без встреч»: 0 — пусто, 1 — идут, 2 — не знаю. Прежде из
# рабочей копии без `.env` он отвечал «встреч нет» с выходом 0, ничего не спросив: `docker compose` без `.env` не
# разбирает `compose.yaml`, а ошибку скрипт глушил (итоговое ревью освежения 12.12.2026, M-8). Здесь скрипт копируется
# во временную рабочую копию, установка продукта — соседний каталог (`CORD_PRODUCT_DIR`), а вместо `docker` — ловушка,
# которая записывает, из какого каталога её позвали, и отвечает по таблице случая. Окружение вызывающего не
# просачивается (`env -i`): `CORD_INSTALL` задаёт только сам случай.
#
# Машина без ядра (ядро в Москве, 20.12.2026): у установки есть `.local/product-ssh` — скрипт не спрашивает локальную
# базу (она остановлена — ответ был бы «встреч нет»), а спрашивает продукт по ssh. Вместо `ssh` — ловушка: пишет свои
# аргументы в журнал, печатает ответ и выходит с кодом случая (`FAKE_SSH_RC`).
#
# Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

checkout=$work/checkout
product=$work/product
mkdir -p "$checkout/backlog/bin" "$product" "$work/bin"
cp "$here/active-meetings.sh" "$checkout/backlog/bin/"

cat >"$work/bin/docker" <<'SH'
#!/usr/bin/env bash
args="$*"
echo "$(pwd -P) ${args//$'\n'/ }" >>"$FAKE_LOG"  # запрос SQL — в несколько строк, в журнал — одной
case "$*" in
  "compose ps --status running --services")
    if [[ ${FAKE_PS_RC:-0} != 0 ]]; then
      echo "error while interpolating services.postgres.environment.POSTGRES_PASSWORD: required variable DATABASE_PASSWORD is missing a value" >&2
      exit "$FAKE_PS_RC"
    fi
    printf '%s' "${FAKE_PS-}"
    exit 0 ;;
  "compose exec -T postgres psql "*)
    printf '%s' "${FAKE_PSQL-}"
    exit "${FAKE_PSQL_RC:-0}" ;;
esac
echo "ловушка docker: неожиданный вызов: $*" >&2
exit 99
SH
chmod +x "$work/bin/docker"

cat >"$work/bin/ssh" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_SSH_LOG"
[[ -z ${FAKE_SSH_OUT-} ]] || echo "$FAKE_SSH_OUT"
exit "${FAKE_SSH_RC:-0}"
SH
chmod +x "$work/bin/ssh"

STACK=$'gateway\npostgres\nserver\n'
MEETING='Планёрка · abc-defg-hij · узел main · людей: 2'

# layout <.env в рабочей копии: 0|1> <.env у продукта: 0|1>
layout() {
  rm -f "$checkout/.env" "$product/.env"
  if [[ $1 == 1 ]]; then : >"$checkout/.env"; fi
  if [[ $2 == 1 ]]; then : >"$product/.env"; fi
}

results=()
fails=0
ARGS=()
# check <имя> <выход> <строка в выводе> <каталог, из которого спрошен docker; - — docker не зван> [ПЕРЕМЕННАЯ=значение…]
check() {
  local name=$1 want_rc=$2 want_text=$3 want_dir=$4 out rc=0 problems=()
  shift 4
  : >"$work/log"
  : >"$work/ssh.log"
  out=$(env -i PATH="$work/bin:/usr/bin:/bin" HOME="$work" FAKE_LOG="$work/log" FAKE_SSH_LOG="$work/ssh.log" \
    CORD_PRODUCT_DIR="$product" "$@" bash "$checkout/backlog/bin/active-meetings.sh" ${ARGS[@]+"${ARGS[@]}"} 2>&1) || rc=$?
  [[ $rc == "$want_rc" ]] || problems+=("выход $rc, ждали $want_rc")
  grep -qF -- "$want_text" <<<"$out" || problems+=("в выводе нет «$want_text»")
  if [[ $want_dir == - ]]; then
    [[ ! -s $work/log ]] || problems+=("docker зван: $(head -1 "$work/log")")
  elif [[ ! -s $work/log ]]; then
    problems+=("docker не зван, ждали вопрос из $want_dir")
  elif grep -qvF -- "$want_dir " "$work/log"; then
    problems+=("docker зван не из $want_dir: $(grep -vF -- "$want_dir " "$work/log" | head -1)")
  fi
  if ((${#problems[@]})); then
    fails=$((fails + 1))
    results+=("  FAIL  $name — $(IFS=';'; echo "${problems[*]}")"$'\n'"        вывод: ${out//$'\n'/ | }")
  else
    results+=("  PASS  $name")
  fi
}

layout 0 0
check "нет .env ни в рабочей копии, ни у продукта — не знаю" 2 "нет .env ни в $checkout, ни в $product" -
check "CORD_INSTALL без .env — не знаю" 2 "в $checkout нет .env" - CORD_INSTALL="$checkout"

layout 0 1
check "рабочая копия без .env — спрашивает продукт, встреч нет" 0 "Живых встреч нет." "$product" FAKE_PS="$STACK"
check "рабочая копия без .env — говорит, что спрашивает продукт" 0 "спрашиваю установку $product" "$product" \
  FAKE_PS="$STACK"
check "рабочая копия без .env — встреча у продукта видна" 1 "$MEETING" "$product" FAKE_PS="$STACK" FAKE_PSQL="$MEETING"
check "docker compose не разобрал проект — не знаю, а не «встреч нет»" 2 "DATABASE_PASSWORD" "$product" FAKE_PS_RC=1
check "postgres не запущен — встреч нет" 0 "Стек Cord не поднят" "$product" FAKE_PS=$'gateway\n'
check "база не ответила — не знаю" 2 "Не удалось спросить базу ядра" "$product" FAKE_PS="$STACK" FAKE_PSQL_RC=2
check "CORD_INSTALL с .env — спрашивает его" 1 "Идут встречи:" "$product" CORD_INSTALL="$product" FAKE_PS="$STACK" \
  FAKE_PSQL="$MEETING"

layout 1 1
check "у рабочей копии свой .env — спрашивает её, не продукт" 0 "Живых встреч нет." "$checkout" FAKE_PS="$STACK"

# ── Машина без ядра: `.local/product-ssh` установки ─────────────────────────────────────────────────────────────────
# check_ssh <имя> <выход> <строка в выводе> <строка в журнале ssh> [ПЕРЕМЕННАЯ=значение…]: docker не зван ни разу
# (каталог «-» у check), а ssh зван с этой строкой.
check_ssh() {
  local name=$1 want_rc=$2 want_text=$3 want_ssh=$4
  shift 4
  check "$name" "$want_rc" "$want_text" - "$@"
  if [[ ${results[-1]} == "  PASS  $name" ]] && ! grep -qF -- "$want_ssh" "$work/ssh.log"; then
    results[-1]="  FAIL  $name — в журнале ssh нет «$want_ssh»: $(head -1 "$work/ssh.log")"
    fails=$((fails + 1))
  fi
}
layout 0 1
mkdir -p "$product/.local"
echo cord-ru >"$product/.local/product-ssh"
check_ssh "product-ssh: продукт ответил «встреч нет» — выход 0, локальный docker не зван" 0 "Живых встреч нет." \
  "cord-ru cd /opt/ModernStreamingSystem && backlog/bin/active-meetings.sh" FAKE_SSH_OUT="Живых встреч нет." FAKE_SSH_RC=0
check_ssh "product-ssh: ssh без пароля и с тайм-аутом" 0 "" "-o BatchMode=yes -o ConnectTimeout=10" FAKE_SSH_RC=0
check_ssh "product-ssh: говорит, кого спросил" 0 "Спрашиваю продукт: cord-ru" "cord-ru" FAKE_SSH_RC=0
check_ssh "product-ssh: встречи идут — выход 1" 1 "$MEETING" "cord-ru" FAKE_SSH_OUT="$MEETING" FAKE_SSH_RC=1
check_ssh "product-ssh: продукт сам не знает — выход 2" 2 "" "cord-ru" FAKE_SSH_RC=2
check_ssh "product-ssh: ssh не достучался — не знаю, а не «встреч нет»" 2 "Не знаю, идут ли встречи: cord-ru не ответил" \
  "cord-ru" FAKE_SSH_RC=255
check_ssh "product-ssh: чужой код — не знаю" 2 "cord-ru не ответил" "cord-ru" FAKE_SSH_RC=127
ARGS=(--node de)
check_ssh "product-ssh: --node доходит до продукта" 0 "" "backlog/bin/active-meetings.sh --node de" FAKE_SSH_RC=0
ARGS=()
echo 'root@cord-ru:/srv/cord' >"$product/.local/product-ssh"
check_ssh "product-ssh: каталог установки из файла" 0 "" "root@cord-ru cd /srv/cord && backlog/bin/active-meetings.sh" \
  FAKE_SSH_RC=0
printf 'cord-ru;reboot\n' >"$product/.local/product-ssh"
check "product-ssh: мусор в файле — не знаю, ssh не зван" 2 "product-ssh" - FAKE_SSH_RC=0
[[ ! -s $work/ssh.log ]] || { results[-1]="  FAIL  product-ssh: мусор в файле — ssh зван"; fails=$((fails + 1)); }
: >"$product/.local/product-ssh"
check "product-ssh пуст — прежний локальный вопрос" 0 "Живых встреч нет." "$product" FAKE_SSH_RC=255 FAKE_PS="$STACK"
[[ ! -s $work/ssh.log ]] || { results[-1]="  FAIL  product-ssh пуст — ssh зван"; fails=$((fails + 1)); }

# ── Среды (стенд callcord.ru на машине пульта, 20.12.2026): --env prod|dev или CORD_TARGET ─────────────────────────────
# Среда установки — `CORD_ENV` в её `.env` (нет — prod). `.local/product-ssh` значит «продукт — там»: `--env prod` всегда
# идёт туда, `--env dev` — к своей базе, только если установка — стенд. Без выбора — продукт, как прежде.
no_ssh() { # <имя случая>: ssh не зван
  [[ ! -s $work/ssh.log ]] || { results[-1]="  FAIL  $1 — ssh зван: $(head -1 "$work/ssh.log")"; fails=$((fails + 1)); }
}
layout 0 1
echo CORD_ENV=dev >"$product/.env"
echo cord-ru >"$product/.local/product-ssh"
ARGS=(--env dev)
check "стенд: --env dev — своя база, не продукт" 0 "Живых встреч нет." "$product" FAKE_PS="$STACK" FAKE_SSH_RC=255
no_ssh "стенд: --env dev — своя база, не продукт"
check "стенд: --env dev — встреча стенда видна" 1 "$MEETING" "$product" FAKE_PS="$STACK" FAKE_PSQL="$MEETING"
ARGS=(--env=dev)
check "стенд: --env=dev — то же" 0 "Живых встреч нет." "$product" FAKE_PS="$STACK" FAKE_SSH_RC=255
ARGS=(--env prod)
check_ssh "стенд: --env prod — продукт по ssh и сам продукт сверяет среду" 0 "" "backlog/bin/active-meetings.sh --env prod" \
  FAKE_SSH_RC=0
ARGS=()
check_ssh "стенд: без выбора — продукт, и сказано, как спросить стенд" 0 "--env dev" "cord-ru" FAKE_SSH_RC=0
check "стенд: CORD_TARGET=dev без флага — своя база" 0 "Живых встреч нет." "$product" CORD_TARGET=dev FAKE_PS="$STACK" \
  FAKE_SSH_RC=255
no_ssh "стенд: CORD_TARGET=dev без флага — своя база"
ARGS=(--node de --env dev)
check "стенд: --node вместе с --env — вопрос об узле своей базы" 0 "Живых встреч нет на узле de." "$product" FAKE_PS="$STACK"
ARGS=(--env qa)
check "неизвестная среда — не знаю, никого не спросив" 2 "prod или dev" - FAKE_SSH_RC=0
no_ssh "неизвестная среда — не знаю, никого не спросив"
ARGS=(--env)
check "--env без значения — не знаю, а не молчаливый продукт" 2 "prod или dev" - FAKE_SSH_RC=0
no_ssh "--env без значения — не знаю, а не молчаливый продукт"
# Машина пульта до стенда: `product-ssh` есть, `CORD_ENV` нет — своей среды «dev» у неё нет.
: >"$product/.env"
ARGS=(--env dev)
check "пульт без стенда: --env dev — стенда здесь нет, не знаю" 2 "стенда" - FAKE_SSH_RC=0
no_ssh "пульт без стенда: --env dev — стенда здесь нет, не знаю"
ARGS=(--env prod)
check_ssh "пульт без стенда: --env prod — продукт, а не остановленная копия" 0 "" "cord-ru" FAKE_SSH_RC=0
# Машина продукта: ни `product-ssh`, ни `CORD_ENV`.
rm -f "$product/.local/product-ssh"
check "продукт: --env prod — своя база" 0 "Живых встреч нет." "$product" FAKE_PS="$STACK"
ARGS=(--env dev)
check "продукт: --env dev — стенда здесь нет, не знаю" 2 "стенда" - FAKE_SSH_RC=0
# Стенд без `product-ssh`: где продукт — неизвестно.
echo CORD_ENV=dev >"$product/.env"
ARGS=(--env prod)
check "стенд без product-ssh: --env prod — не знаю" 2 "product-ssh" - FAKE_SSH_RC=0
no_ssh "стенд без product-ssh: --env prod — не знаю"
ARGS=()
check "стенд без product-ssh: без выбора — своя база" 0 "Живых встреч нет." "$product" FAKE_PS="$STACK"
ARGS=()

printf '%s\n' "${results[@]}"
echo "active-meetings: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
