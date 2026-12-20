#!/usr/bin/env bash
#
# Cord — роли машин в `compose.yaml` (переезд ядра в Москву, 20.12.2026): ядро без своего мониторинга и машина пульта
# с мониторингом чужого ядра — без правки порождённых файлов, одними переменными `.env`.
#
#   bash infra/monitoring/roles-test.sh
#
# - профиль `exporters`: только экспортёры и куратор — у машины ядра нет ни VictoriaMetrics, ни Grafana, ни пульта;
# - профиль `monitoring` по-прежнему включает все четыре экспортёра (установка «всё на одной машине»);
# - без новых переменных — прежние файлы целей и реестра; `MONITORING_SCRAPE` и `FLEET_NODES_DIR` их меняют;
# - Gatus: адрес продукта (`MONITORING_PUBLIC_URL`), адрес ядра (`CORE_ADDR`), прокси выходов; прокси ivi и Яндекса
#   (squid на msk) больше нет.
#
# `compose.yaml` копируется во временный каталог рядом с `.env` из заглушек, окружение вызывающего не просачивается
# (`env -i`): секреты установки тест не читает и не печатает. Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")/../.." && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
cp "$here/compose.yaml" "$work/compose.yaml"
# Обязательные переменные compose (`:?`) — заглушками: тесту нужен разбор файла, а не секреты установки.
printf 'DATABASE_PASSWORD=x\nDATABASE_URL=postgres://x\nINTERNAL_SECRET=x\n' >"$work/.env"

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }

# compose <ПЕРЕМЕННАЯ=значение…> -- <аргументы docker compose>
compose() {
  local vars=()
  while [[ $1 != -- ]]; do vars+=("$1"); shift; done
  shift
  env -i PATH="$PATH" HOME="${HOME:-/root}" "${vars[@]}" docker compose -f "$work/compose.yaml" "$@"
}

# envof <файл JSON config> <служба> <переменная> — значение из `environment` службы; нет переменной — «<нет>».
envof() {
  python3 -I -c '
import json, sys
env = json.load(open(sys.argv[1]))["services"][sys.argv[2]].get("environment") or {}
print(env.get(sys.argv[3], "<нет>"))
' "$1" "$2" "$3"
}

# bind <файл JSON config> <служба> <цель> — источник тома службы, смонтированного в <цель>.
bind() {
  python3 -I -c '
import json, sys
volumes = json.load(open(sys.argv[1]))["services"][sys.argv[2]].get("volumes") or []
print(next((v["source"] for v in volumes if v["target"] == sys.argv[3]), ""))
' "$1" "$2" "$3"
}

# ── Профиль exporters: экспортёры и куратор без хранилища метрик и пульта ──────────────────────────────────────────
services=$(compose COMPOSE_PROFILES=exporters -- config --services)
for s in node-exporter postgres-exporter redis-exporter probe; do
  if grep -qx "$s" <<<"$services"; then pass "exporters: есть $s"; else fail "exporters: есть $s" "службы нет"; fi
done
for s in grafana victoriametrics vmalert alertmanager gatus fleet; do
  if grep -qx "$s" <<<"$services"; then fail "exporters: нет $s" "служба есть"; else pass "exporters: нет $s"; fi
done

# ── Профиль monitoring: прежняя установка «всё на одной машине» ────────────────────────────────────────────────────
services=$(compose COMPOSE_PROFILES=monitoring -- config --services)
for s in node-exporter postgres-exporter redis-exporter probe victoriametrics gatus; do
  if grep -qx "$s" <<<"$services"; then pass "monitoring: есть $s"; else fail "monitoring: есть $s" "службы нет"; fi
done

# ── Без новых переменных — прежние пути и адреса ───────────────────────────────────────────────────────────────────
plain=$work/plain.json
compose COMPOSE_PROFILES=monitoring,admin PUBLIC_URL=https://cord.example -- config --format json >"$plain"
expect() { # <имя> <получено> <ожидалось>
  if [[ $2 == "$3" ]]; then pass "$1"; else fail "$1" "получено «$2», ждали «$3»"; fi
}
expect "без переменных: цели VictoriaMetrics — scrape.yml" "$(bind "$plain" victoriametrics /etc/vm/scrape.yml)" \
  "$work/infra/monitoring/scrape.yml"
expect "без переменных: реестр пульта — infra/generated/nodes" "$(bind "$plain" fleet /nodes)" \
  "$work/infra/generated/nodes"
expect "без переменных: CORE_ADDR VictoriaMetrics — 127.0.0.1" \
  "$(envof "$plain" victoriametrics CORE_ADDR)" 127.0.0.1
expect "без переменных: HUB_MACHINE — hub" \
  "$(envof "$plain" victoriametrics HUB_MACHINE)" hub
expect "без переменных: CORE_ADDR Gatus — 127.0.0.1" \
  "$(envof "$plain" gatus CORE_ADDR)" 127.0.0.1
expect "без переменных: SFU по TCP — 127.0.0.1:7881" "$(envof "$plain" gatus CORE_SFU_TCP)" 127.0.0.1:7881
expect "без переменных: Gatus смотрит PUBLIC_URL" \
  "$(envof "$plain" gatus PUBLIC_URL)" https://cord.example
expect "без переменных: выход Gatus — заведомо несуществующий прокси" \
  "$(envof "$plain" gatus EXIT_PROXY)" http://proxy-not-set.invalid:1
expect "без переменных: YouTube Gatus — заведомо несуществующий прокси" \
  "$(envof "$plain" gatus CINEMA_PROXY_YOUTUBE)" \
  http://proxy-not-set.invalid:1
for k in CINEMA_PROXY_IVI CINEMA_PROXY_YANDEX; do
  expect "Gatus: прокси $k (squid на msk) снят" "$(envof "$plain" gatus "$k")" "<нет>"
done

# ── Машина пульта: цели, реестр, адрес ядра и продукта, прокси выходов — переменными ───────────────────────────────
hub=$work/hub.json
compose COMPOSE_PROFILES=monitoring,admin PUBLIC_URL=https://stand.example CINEMA_PROXY_YOUTUBE=http://c:p@127.0.0.1:3128 \
  MONITORING_SCRAPE=scrape.hub.yml FLEET_NODES_DIR=/x/nodes MONITORING_CORE_ADDR=127.0.0.12 \
  MONITORING_PUBLIC_URL=https://cord.example MONITORING_PROXY_YOUTUBE=http://c:p@127.0.0.12:3128 \
  MONITORING_PROXY_EXIT=http://c:p@127.0.0.12:3129 HUB_MACHINE=de -- config --format json >"$hub"
expect "пульт: цели VictoriaMetrics — scrape.hub.yml" "$(bind "$hub" victoriametrics /etc/vm/scrape.yml)" \
  "$work/infra/monitoring/scrape.hub.yml"
expect "пульт: реестр — FLEET_NODES_DIR" "$(bind "$hub" fleet /nodes)" /x/nodes
expect "пульт: CORE_ADDR VictoriaMetrics" \
  "$(envof "$hub" victoriametrics CORE_ADDR)" 127.0.0.12
expect "пульт: HUB_MACHINE" "$(envof "$hub" victoriametrics HUB_MACHINE)" de
expect "пульт: CORE_ADDR Gatus" "$(envof "$hub" gatus CORE_ADDR)" 127.0.0.12
expect "пульт: SFU по TCP — порт туннеля со сдвигом" "$(envof "$hub" gatus CORE_SFU_TCP)" 127.0.0.12:17881
expect "пульт: Gatus смотрит продукт, а не своё имя" \
  "$(envof "$hub" gatus PUBLIC_URL)" https://cord.example
expect "пульт: YouTube Gatus — через туннель ядра" \
  "$(envof "$hub" gatus CINEMA_PROXY_YOUTUBE)" http://c:p@127.0.0.12:3128
expect "пульт: выход Gatus — через туннель ядра" \
  "$(envof "$hub" gatus EXIT_PROXY)" http://c:p@127.0.0.12:3129

printf '%s\n' "${results[@]}"
echo "роли compose: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
