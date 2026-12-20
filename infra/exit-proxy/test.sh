#!/usr/bin/env bash
#
# Cord — проверка выхода наружу (`infra/exit-proxy/`) без root, без stunnel и без внешней сети.
#
#   bash infra/exit-proxy/test.sh
#
# - синтаксис `install.sh` и `client.sh`; без адреса ядра и без PSK они отказывают (выход 2), ничего не ставя;
# - `squid -k parse` образом из `compose.yaml` выхода; в `squid.conf` — только петля 3129, `deny all`, нет `allow all`;
# - правила доступа — настоящим squid в контейнере без сети: без пароля и с неверным — 407, чужой домен — 403, не
#   CONNECT и CONNECT не на 443 — 403; с верным паролем к Telegram и SoundCloud доступ разрешён (дальше squid не
#   достаёт до площадки — сети нет, — но это уже не отказ доступа: не 403 и не 407). Прямого пути в обход нет: служба
#   с неверным паролем получает отказ прокси, а не ответ площадки.
#
# Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
container=
cleanup() { [[ -z $container ]] || docker rm -f "$container" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }
expect() { if [[ $2 == "$3" ]]; then pass "$1"; else fail "$1" "получено «$2», ждали «$3»"; fi; }

for f in install.sh client.sh; do
  if bash -n "$here/$f" 2>"$work/err"; then pass "bash -n $f"; else fail "bash -n $f" "$(head -1 "$work/err")"; fi
done

# Отказы до любых действий: скрипты копируются во временный каталог — ничего рядом с репозиторием не создаётся.
cp "$here"/{install.sh,client.sh,squid.conf,compose.yaml} "$work/"
rc=0; out=$(cd "$work" && env -i PATH="$PATH" bash install.sh 2>&1) || rc=$?
expect "install.sh без адреса ядра — выход 2" "$rc" 2
rc=0; out=$(cd "$work" && env -i PATH="$PATH" bash install.sh '1.2.3.4;id' 2>&1) || rc=$?
expect "install.sh с мусором вместо адреса — выход 2" "$rc" 2
[[ ! -e $work/.password && ! -e $work/tunnel.psk ]] && pass "install.sh при отказе ничего не создал" ||
  fail "install.sh при отказе ничего не создал" "есть .password или tunnel.psk"
rc=0; out=$(cd "$work" && env -i PATH="$PATH" bash client.sh 192.0.2.7 2>&1) || rc=$?
expect "client.sh без PSK — выход 2" "$rc" 2
rc=0; out=$(cd "$work" && env -i PATH="$PATH" PSK='cord:x' bash client.sh 2>&1) || rc=$?
expect "client.sh без адреса машины выхода — выход 2" "$rc" 2
rc=0; out=$(cd "$work" && env -i PATH="$PATH" PSK='cord:x' bash client.sh '192.0.2.7 -x' 2>&1) || rc=$?
expect "client.sh с мусором вместо адреса — выход 2" "$rc" 2

conf=$here/squid.conf
grep -qx 'http_port 127.0.0.1:3129' "$conf" && pass "squid: только петля 3129" || fail "squid: только петля 3129" "нет строки"
[[ $(grep -c '^http_port' "$conf") == 1 ]] && pass "squid: один http_port" || fail "squid: один http_port" "их несколько"
grep -qx 'http_access deny all' "$conf" && pass "squid: deny all" || fail "squid: deny all" "нет строки"
grep -q '^http_access allow all' "$conf" && fail "squid: нет allow all" "есть" || pass "squid: нет allow all"
for d in .telegram.org .soundcloud.com .sndcdn.com .soundcloud.cloud; do
  grep -qE "^acl exit dstdomain( [^ ]+)* \\$d( |$)" "$conf" && pass "squid: домен $d" || fail "squid: домен $d" "нет"
done
for line in 'cache deny all' 'via off' 'forwarded_for delete' 'access_log none'; do
  grep -qx "$line" "$conf" && pass "squid: $line" || fail "squid: $line" "нет строки"
done

image=$(sed -nE 's/^ *image: *([^ ]+).*/\1/p' "$here/compose.yaml" | head -1)
if [[ -z $image ]]; then
  fail "образ squid в compose.yaml" "не найден"
else
  # Пароль для проверки — свой, одноразовый; хеш — тем же способом, что в install.sh.
  pass=$(openssl rand -hex 12)
  printf 'cord:%s\n' "$(openssl passwd -apr1 "$pass")" >"$work/passwd"
  chmod 644 "$work/passwd"
  rc=0; out=$(docker run --rm --network none -v "$conf:/etc/squid/squid.conf:ro" -v "$work/passwd:/etc/squid/passwd:ro" \
    "$image" squid -k parse 2>&1) || rc=$?
  expect "squid -k parse" "$rc" 0
  # Имена площадок — на петлю контейнера (`/etc/hosts`): разрешённый запрос сразу получает отказ соединения (503), а не
  # ждёт тайм-аута DNS без сети. Сам `squid.conf` — тот же, что ставится.
  allowed=(api.telegram.org oauth.telegram.org soundcloud.com cf-media.sndcdn.com playback.media-streaming.soundcloud.cloud)
  hosts=()
  for h in "${allowed[@]}"; do hosts+=(--add-host "$h:127.0.0.1"); done
  container=$(docker run -d --network none "${hosts[@]}" -v "$conf:/etc/squid/squid.conf:ro" \
    -v "$work/passwd:/etc/squid/passwd:ro" "$image")
  for _ in $(seq 60); do
    docker exec "$container" bash -c 'exec 3<>/dev/tcp/127.0.0.1/3129' 2>/dev/null && break
    sleep 0.5
  done
  # ask <метод> <цель> [пароль] — код ответа squid на запрос к 127.0.0.1:3129 внутри его контейнера.
  ask() {
    local auth=''
    [[ -z ${3-} ]] || auth="Proxy-Authorization: Basic $(printf 'cord:%s' "$3" | base64 -w0)"$'\r\n'
    docker exec -i "$container" bash -c 'exec 3<>/dev/tcp/127.0.0.1/3129; cat >&3; head -1 <&3' \
      <<<"$1 $2 HTTP/1.1"$'\r\n'"Host: ${2%%:*}"$'\r\n'"$auth"$'\r\n' 2>/dev/null | awk '{print $2}' | tr -d '\r'
  }
  expect "без пароля — 407" "$(ask CONNECT api.telegram.org:443)" 407
  expect "неверный пароль — 407" "$(ask CONNECT api.telegram.org:443 wrong)" 407
  expect "чужой домен с паролем — 403" "$(ask CONNECT example.org:443 "$pass")" 403
  expect "CONNECT не на 443 — 403" "$(ask CONNECT api.telegram.org:80 "$pass")" 403
  expect "не CONNECT — 403" "$(ask GET http://api.telegram.org/ "$pass")" 403
  for h in "${allowed[@]}"; do
    target=$h:443
    code=$(ask CONNECT "$target" "$pass")
    [[ -n $code && $code != 403 && $code != 407 ]] && pass "с паролем к $target — доступ разрешён ($code без сети)" ||
      fail "с паролем к $target — доступ разрешён" "ответ «$code»"
  done
fi

printf '%s\n' "${results[@]}"
echo "выход наружу: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
