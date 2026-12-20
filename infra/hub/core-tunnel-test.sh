#!/usr/bin/env bash
#
# Cord — проверка `infra/hub/core-tunnel.sh` без root, без ssh и без systemd.
#
#   bash infra/hub/core-tunnel-test.sh
#
# - `--print` печатает настройки туннеля и юнит, ничего не ставя: 15 пробросов на адрес петли туннеля, порты SFU (6789,
#   7881) — со сдвигом +10000: SFU держит их на 0.0.0.0, и на машине пульта со своим SFU (стенд) тот же номер на
#   127.0.0.12 занят (EADDRINUSE), а будь он свободен — запрос ушёл бы в чужой SFU;
# - адрес привязки — только петля и не 127.0.0.1 (там службы самой машины пульта); без адреса ядра — выход 2;
# - `--check` находит занятый порт туннеля и называет его (выход 1);
# - каждая цель `%{CORE_ADDR}:<порт>` в `infra/monitoring/scrape.hub.yml` приходит туннелем.
#
# Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
script=$here/core-tunnel.sh
work=$(cd "$(mktemp -d)" && pwd -P)
holder=
cleanup() { [[ -z $holder ]] || kill "$holder" 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }

# run <аргументы…> — вывод в $out, код в $rc.
run() { rc=0; out=$(bash "$script" "$@" 2>&1) || rc=$?; }

run --print 192.0.2.7
if [[ $rc == 0 ]]; then pass "--print: выход 0"; else fail "--print: выход 0" "выход $rc: $out"; fi
grep -qx 'HOST=192.0.2.7' <<<"$out" && pass "--print: HOST" || fail "--print: HOST" "нет строки HOST=192.0.2.7"
grep -qx 'KEY=/root/.ssh/cord_core' <<<"$out" && pass "--print: ключ по умолчанию" || fail "--print: ключ по умолчанию" "нет KEY"
forwards=$(grep -o -- '-L [0-9.]*:[0-9]*:127\.0\.0\.1:[0-9]*' <<<"$(grep '^FORWARDS=' <<<"$out")" || true)
n=$(grep -c -- '-L' <<<"$forwards" || true)
[[ $n == 15 ]] && pass "--print: 15 пробросов" || fail "--print: 15 пробросов" "пробросов $n"
for want in '-L 127.0.0.12:8080:127.0.0.1:8080' '-L 127.0.0.12:3129:127.0.0.1:3129' \
  '-L 127.0.0.12:16789:127.0.0.1:6789' '-L 127.0.0.12:17881:127.0.0.1:7881'; do
  grep -qxF -- "$want" <<<"$forwards" && pass "--print: $want" || fail "--print: $want" "проброса нет"
done
for gone in '-L 127.0.0.12:6789:' '-L 127.0.0.12:7881:'; do
  grep -qF -- "$gone" <<<"$forwards" && fail "--print: порт SFU без сдвига ($gone)" "проброс есть" ||
    pass "--print: порт SFU без сдвига ($gone) — нет"
done
for unit in 'ExitOnForwardFailure=yes' 'ServerAliveInterval=15' 'ServerAliveCountMax=3' 'BatchMode=yes' \
  'UserKnownHostsFile=/etc/cord/known_hosts' 'Restart=always' 'RestartSec=5' 'EnvironmentFile=/etc/cord/core-tunnel.env'; do
  grep -qF -- "$unit" <<<"$out" && pass "юнит: $unit" || fail "юнит: $unit" "строки нет"
done

run --print --bind=127.0.0.13 --key=/root/.ssh/other 192.0.2.7
grep -qF -- '-L 127.0.0.13:8080:127.0.0.1:8080' <<<"$out" && grep -qx 'KEY=/root/.ssh/other' <<<"$out" &&
  pass "--bind и --key" || fail "--bind и --key" "выход $rc: $out"

for bad in 0.0.0.0 10.0.0.1 127.0.0.1 ::1 127.0.0.300; do
  run --print --bind=$bad 192.0.2.7
  if [[ $rc == 2 ]] && grep -q 'адрес петли' <<<"$out"; then pass "--bind=$bad — отказ"; else fail "--bind=$bad — отказ" "выход $rc: $out"; fi
done
run --print
[[ $rc == 2 ]] && pass "без адреса ядра — выход 2" || fail "без адреса ядра — выход 2" "выход $rc"
run --print '192.0.2.7;id'
[[ $rc == 2 ]] && pass "адрес ядра с мусором — выход 2" || fail "адрес ядра с мусором — выход 2" "выход $rc"
run --print --key='/root/key x' 192.0.2.7
[[ $rc == 2 ]] && pass "путь ключа с пробелом — выход 2" || fail "путь ключа с пробелом — выход 2" "выход $rc"

# --check: занять первый свободный порт туннеля на адресе привязки и ждать, что проверка его назовёт.
port=$(python3 -I - "$forwards" <<'PY'
import socket, sys
for line in filter(None, sys.argv[1].split("\n")):
    local = int(line.split()[1].split(":")[1])
    s = socket.socket()
    try:
        s.bind(("127.0.0.12", local))
        print(local)
        break
    except OSError:
        pass
    finally:
        s.close()
PY
)
if [[ -z $port ]]; then
  fail "--check: занятый порт" "на 127.0.0.12 нет ни одного свободного порта туннеля — проверить нечем"
else
  python3 -I -c 'import socket,sys,time; s=socket.socket(); s.bind(("127.0.0.12", int(sys.argv[1]))); s.listen(); open(sys.argv[2], "w").close(); time.sleep(60)' \
    "$port" "$work/ready" &
  holder=$!
  for _ in $(seq 50); do [[ -e $work/ready ]] && break; sleep 0.1; done
  run --check
  if [[ $rc == 1 ]] && grep -q "127.0.0.12:$port" <<<"$out"; then pass "--check: занятый порт $port назван"; else
    fail "--check: занятый порт $port назван" "выход $rc: $out"; fi
  kill "$holder" 2>/dev/null || true
  wait "$holder" 2>/dev/null || true
  holder=
fi

# Цели ядра машины пульта — только порты, которые туннель пробрасывает.
locals=$(sed -E 's/^-L [0-9.]+:([0-9]+):.*/\1/' <<<"$forwards")
for p in $(grep -o "%{CORE_ADDR}:[0-9]*" "$root/infra/monitoring/scrape.hub.yml" | cut -d: -f2 | sort -u); do
  grep -qx "$p" <<<"$locals" && pass "scrape.hub.yml: порт $p приходит туннелем" || fail "scrape.hub.yml: порт $p приходит туннелем" "проброса нет"
done

printf '%s\n' "${results[@]}"
echo "туннель ядра: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
