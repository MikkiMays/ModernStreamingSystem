#!/usr/bin/env bash
#
# Cord — тома стенда (`compose.stand.yaml`): машина пульта Hetzner — она же стенд `callcord.ru` (20.12.2026).
#
#   bash infra/stand/compose-test.sh
#
# Стенд — та же установка, что и пульт: службы в сети хоста с жёсткими портами, вторую установку рядом не поставить.
# В прежних томах установки (`modern-streaming_database`, `_uploads`, `_services-data`) лежит устаревшая копия продукта на
# момент переезда (20.12 14:53) — удалять её можно только словом владельца, а данные людей на стенд попадать не должны.
# Поэтому наложение `compose.stand.yaml` (в `.env` стенда `COMPOSE_FILE=compose.yaml:compose.stand.yaml`) переводит базу,
# вложения и данные служб на свои тома `cord-stand-*`; сертификаты (пульт и стенд на одном edge), пульт и мониторинг —
# прежние. Без наложения (продукт, аварийный подъём `promote.sh`) — прежние тома.
#
# Файлы копируются во временный каталог рядом с `.env` из заглушек; окружение вызывающего не просачивается (`env -i`).
# Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")/../.." && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
cp "$here/compose.yaml" "$work/compose.yaml"
[[ ! -f $here/compose.stand.yaml ]] || cp "$here/compose.stand.yaml" "$work/compose.stand.yaml"
printf 'DATABASE_PASSWORD=x\nDATABASE_URL=postgres://x\nINTERNAL_SECRET=x\n' >"$work/.env"

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }
expect() { if [[ $2 == "$3" ]]; then pass "$1"; else fail "$1" "получено «$2», ждали «$3»"; fi; }

# compose <ПЕРЕМЕННАЯ=значение…> -- <аргументы docker compose>: из каталога установки, как на машине.
compose() {
  local vars=()
  while [[ $1 != -- ]]; do vars+=("$1"); shift; done
  shift
  (cd "$work" && env -i PATH="$PATH" HOME="${HOME:-/root}" "${vars[@]}" docker compose "$@")
}

# volume <файл JSON config> <том> — настоящее имя тома Docker.
volume() {
  python3 -I -c '
import json, sys
print((json.load(open(sys.argv[1])).get("volumes") or {}).get(sys.argv[2], {}).get("name", "<нет>"))
' "$1" "$2"
}

PROFILES=COMPOSE_PROFILES=admin,monitoring
stand=$work/stand.json
plain=$work/plain.json
if compose "$PROFILES" COMPOSE_FILE=compose.yaml:compose.stand.yaml -- config --format json >"$stand" 2>"$work/err"; then
  pass "наложение стенда разбирается"
else
  fail "наложение стенда разбирается" "$(head -c 300 "$work/err")"
  echo '{}' >"$stand"
fi
compose "$PROFILES" -- config --format json >"$plain"

for v in database uploads services-data; do
  expect "стенд: том $v — свой" "$(volume "$stand" "$v")" "cord-stand-$v"
  expect "без наложения: том $v — прежний" "$(volume "$plain" "$v")" "modern-streaming_$v"
done
for v in certificates fleet-data metrics grafana alerts; do
  expect "стенд: том $v — общий с пультом" "$(volume "$stand" "$v")" "modern-streaming_$v"
done
expect "стенд: те же службы, что без наложения" \
  "$(compose "$PROFILES" COMPOSE_FILE=compose.yaml:compose.stand.yaml -- config --services 2>/dev/null | sort | tr '\n' ' ')" \
  "$(compose "$PROFILES" -- config --services | sort | tr '\n' ' ')"

printf '%s\n' "${results[@]}"
echo "тома стенда: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
