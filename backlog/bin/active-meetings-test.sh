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
# check <имя> <выход> <строка в выводе> <каталог, из которого спрошен docker; - — docker не зван> [ПЕРЕМЕННАЯ=значение…]
check() {
  local name=$1 want_rc=$2 want_text=$3 want_dir=$4 out rc=0 problems=()
  shift 4
  : >"$work/log"
  out=$(env -i PATH="$work/bin:/usr/bin:/bin" HOME="$work" FAKE_LOG="$work/log" CORD_PRODUCT_DIR="$product" "$@" \
    bash "$checkout/backlog/bin/active-meetings.sh" 2>&1) || rc=$?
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

printf '%s\n' "${results[@]}"
echo "active-meetings: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
