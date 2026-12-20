#!/usr/bin/env bash
#
# Cord — туннель машины пульта к ядру продукта (ядро в Москве, 20.12.2026). Запускать на машине пульта от root.
#
#   sudo bash infra/hub/core-tunnel.sh <адрес ядра> [--key=/root/.ssh/cord_core] [--bind=127.0.0.12]
#   bash infra/hub/core-tunnel.sh --print <адрес ядра> [--key=…] [--bind=…]   настройки и юнит, ничего не ставя
#   bash infra/hub/core-tunnel.sh --check [--bind=…]                          свободны ли порты туннеля, ничего не ставя
#   sudo bash infra/hub/core-tunnel.sh --remove                               остановить и убрать
#
# ЗАЧЕМ. Пульт, мониторинг и выход остаются в Германии, ядро — в Москве. Метрики ядра и экспортёров, админ-API ядра,
# проверки Gatus «внутри» и путь выходов слушают на ядре только 127.0.0.1. Один SSH-туннель (порт 22, вход только
# ключом) приносит их сюда на отдельный адрес петли `127.0.0.12` — тот же номер порта, что на ядре: службы машины
# пульта на 127.0.0.1 (свой node-exporter, клиент выхода YouTube, squid выхода) с ним не спорят. Все потоки заводит
# машина пульта: входа с ядра сюда нет. Поток — килобайты в секунду, резка одиночных потоков канала ему не мешает.
#
# ПОРТЫ SFU — СО СДВИГОМ +10000. SFU (LiveKit) слушает метрики 6789 и TCP 7881 на 0.0.0.0. На машине со своим SFU
# (стенд) тот же номер на 127.0.0.12 занят (EADDRINUSE — туннель с ExitOnForwardFailure не поднялся бы вовсе), а будь
# он свободен — запрос к 127.0.0.12:6789 ответил бы её SFU, и пульт записал бы его ряды ядру продукта. Поэтому 6789 и
# 7881 ядра приходят сюда на 16789 и 17881: `scrape.hub.yml` (задание `livekit`) и Gatus («SFU по TCP», `CORE_SFU_TCP`
# в compose.yaml) это знают. Остальные порты служб ядра слушают только 127.0.0.1 — номер тот же.
#
# Кто ходит по туннелю: VictoriaMetrics (`infra/monitoring/scrape.hub.yml`, `MONITORING_CORE_ADDR=127.0.0.12`), Gatus
# (проверки «внутри» и выходы через прокси ядра 3128/3129), пульт (`FLEET_MACHINES`: ядро `http://127.0.0.12:8080`).
# Обрыв — `CoreLinkDown` (infra/monitoring/rules/cord.yml). Ключ ядра на машине пульта уже есть (`cord_core`), ключ хоста
# ядра запоминается при первом входе в `/etc/cord/known_hosts`.
set -euo pipefail

UNIT=cord-core-tunnel.service
ENV_FILE=/etc/cord/core-tunnel.env
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Порты ядра: ядро, метрики SFU, шлюз, загрузки, службы, аналитика, бот, куратор, машина, база, Redis, контейнеры,
# SFU по TCP, выход к YouTube (клиент туннеля на ядре), выход к Telegram и SoundCloud (клиент `infra/exit-proxy/`).
PORTS=(8080 6789 2019 1080 18100 18300 18400 9402 9100 9187 9121 19101 7881 3128 3129)
# Слушают на ядре 0.0.0.0 — здесь со сдвигом (см. шапку).
SHIFTED=(6789 7881)
SHIFT=10000

usage() { sed -n '5,8p' "$0" | sed 's/^# \?//' >&2; exit 2; }

mode=install host='' key=/root/.ssh/cord_core bind=127.0.0.12
for arg in "$@"; do
  case "$arg" in
    --print) mode=print ;;
    --check) mode=check ;;
    --remove) mode=remove ;;
    --key=*) key=${arg#--key=} ;;
    --bind=*) bind=${arg#--bind=} ;;
    -*) usage ;;
    *) [[ -z $host ]] || usage; host=$arg ;;
  esac
done

# Адрес привязки — только петля 127.0.0.0/8 и не 127.0.0.1: на 0.0.0.0 или адресе сети метрики и админ-API ядра
# увидел бы любой, а 127.0.0.1 занят службами самой машины пульта.
if ! python3 -I -c '
import ipaddress, sys
a = ipaddress.ip_address(sys.argv[1])
sys.exit(0 if a.version == 4 and a.is_loopback and str(a) != "127.0.0.1" else 1)
' "$bind" 2>/dev/null; then
  echo "--bind=$bind: только адрес петли 127.0.0.0/8, кроме 127.0.0.1 (там службы самой машины пульта)" >&2
  exit 2
fi
[[ $key =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "--key=$key: путь к ключу — /…, без пробелов" >&2; exit 2; }

local_port() { # <порт ядра> — номер на адресе туннеля
  local p=$1 s
  for s in "${SHIFTED[@]}"; do [[ $p == "$s" ]] && { echo $((p + SHIFT)); return; }; done
  echo "$p"
}

forwards() {
  local p out=()
  for p in "${PORTS[@]}"; do out+=("-L $bind:$(local_port "$p"):127.0.0.1:$p"); done
  printf '%s' "${out[*]}"
}

# Занятые порты туннеля на адресе привязки: пробная привязка без listen — ничего не перехватывает.
busy_ports() {
  local p list=()
  for p in "${PORTS[@]}"; do list+=("$(local_port "$p")"); done
  python3 -I - "$bind" "${list[@]}" <<'PY'
import socket, sys
for port in sys.argv[2:]:
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind((sys.argv[1], int(port)))
    except OSError:
        print(f"{sys.argv[1]}:{port}")
    finally:
        s.close()
PY
}

case "$mode" in
  check)
    busy=$(busy_ports)
    if [[ -n $busy ]]; then
      echo "Порты туннеля заняты — туннель с ExitOnForwardFailure не поднимется:" >&2
      sed 's/^/  /' <<<"$busy" >&2
      echo "Кто держит: ss -ltnp | grep -F '<адрес:порт>'" >&2
      exit 1
    fi
    echo "Порты туннеля на $bind свободны (${#PORTS[@]})."
    exit 0
    ;;
  remove)
    systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$UNIT" "$ENV_FILE"
    systemctl daemon-reload
    echo "Туннель ядра снят (ключ хоста ядра остаётся в /etc/cord/known_hosts)."
    exit 0
    ;;
esac

[[ -n $host ]] || usage
[[ $host =~ ^([0-9a-fA-F.:]+|[a-z0-9][a-z0-9.-]*)$ ]] || { echo "адрес ядра $host: IP или имя" >&2; exit 2; }
settings="HOST=$host
KEY=$key
FORWARDS=$(forwards)"

if [[ $mode == print ]]; then
  printf '# %s\n%s\n\n# /etc/systemd/system/%s\n' "$ENV_FILE" "$settings" "$UNIT"
  cat "$HERE/$UNIT"
  exit 0
fi

[[ $(id -u) == 0 ]] || { echo "Ставить — от root (sudo)." >&2; exit 2; }
[[ -r $key ]] || { echo "Нет ключа $key" >&2; exit 1; }
# Каталог /etc/cord делят клиенты stunnel (группа stunnel4 читает их настройки): права существующего не трогать.
[[ -d /etc/cord ]] || install -d -m 750 /etc/cord
# Переустановка: свой прежний туннель держит те же порты — сначала он, потом проверка.
systemctl stop "$UNIT" >/dev/null 2>&1 || true
busy=$(busy_ports)
if [[ -n $busy ]]; then
  echo "Порты туннеля заняты — туннель не ставлю:" >&2
  sed 's/^/  /' <<<"$busy" >&2
  exit 1
fi
(umask 077 && printf '%s\n' "$settings" > "$ENV_FILE")
install -m 644 "$HERE/$UNIT" "/etc/systemd/system/$UNIT"
systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
systemctl restart "$UNIT"
sleep 4
state=$(systemctl is-active "$UNIT" || true)
echo "$UNIT: $state"
[[ $state == active ]] || { journalctl -u "$UNIT" -n 5 --no-pager >&2 || true; exit 1; }
