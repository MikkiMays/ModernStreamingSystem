#!/usr/bin/env bash
#
# Cord — дверь стенда (`infra/stand/door.sh`) без Docker и без systemd.
#
#   bash infra/stand/door-test.sh
#
# Стенд `callcord.ru` закрыт паролем сервера (`ACCESS_PASSWORD`): иначе это бесплатный сервер встреч для любого, кто
# найдёт имя. e2e (`connect`, `meeting`) рассчитаны на сервер без пароля — им дверь открывают на срок, а закрывает её
# таймер systemd. Скрипт копируется во временную установку; вместо `docker`, `systemd-run` и `systemctl` — ловушки,
# которые пишут вызовы в журнал. Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

install=$work/install
bin=$work/bin
mkdir -p "$install/infra/stand" "$install/.local/stand" "$bin"
cp "$here/door.sh" "$install/infra/stand/"
PASSWORD=door-secret-value-42
for fake in docker systemd-run systemctl; do
  cat >"$bin/$fake" <<SH
#!/bin/bash
echo "$fake \$*" >>"\$FAKE_LOG"
case "\$*" in
  "compose ps -q core") echo core-id ;;
  inspect*) echo healthy ;;
esac
exit 0
SH
  chmod +x "$bin/$fake"
done

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }

stand() { # <строки .env>
  printf '%s\n' "$@" >"$install/.env"
  printf '%s\n' "$PASSWORD" >"$install/.local/stand/access-password"
  rm -f "$install/.local/stand/door-open-until"
}
run() {
  : >"$work/log"
  rc=0
  out=$(cd "$install" && env -i PATH="$bin:/usr/bin:/bin" HOME="$work" FAKE_LOG="$work/log" \
    /bin/bash "$install/infra/stand/door.sh" "$@" 2>&1) || rc=$?
}
expect_rc() { if [[ $rc == "$2" ]]; then pass "$1"; else fail "$1" "выход $rc, ждали $2: ${out//$'\n'/ | }"; fi; }
said() { if grep -qF -- "$2" <<<"$out"; then pass "$1"; else fail "$1" "в выводе нет «$2»: ${out//$'\n'/ | }"; fi; }
called() { if grep -qF -- "$2" "$work/log"; then pass "$1"; else fail "$1" "нет вызова «$2»: $(tr '\n' '|' <"$work/log")"; fi; }
not_called() { if grep -qF -- "$2" "$work/log"; then fail "$1" "есть вызов «$2»"; else pass "$1"; fi; }
password_in_env() { sed -n 's/^ACCESS_PASSWORD=//p' "$install/.env"; }
no_secret() { if grep -qF -- "$PASSWORD" <<<"$out"; then fail "$1" "пароль в выводе"; else pass "$1"; fi; }

# ── Не стенд: ни одного вызова ─────────────────────────────────────────────────────────────────────────────────────
stand APP_HOST=cord.online "ACCESS_PASSWORD="
run open 60
expect_rc "не стенд — выход 2" 2
said "не стенд — сказано почему" "CORD_ENV=dev"
[[ ! -s $work/log ]] && pass "не стенд — ни docker, ни systemd" || fail "не стенд — ни docker, ни systemd" "$(head -1 "$work/log")"

# ── Открыть на срок ────────────────────────────────────────────────────────────────────────────────────────────────
stand APP_HOST=callcord.ru CORD_ENV=dev "ACCESS_PASSWORD=$PASSWORD" ADMISSION_OPEN=true
run open 90
expect_rc "open 90 — выход 0" 0
[[ -z $(password_in_env) ]] && pass "open: пароль в .env снят" || fail "open: пароль в .env снят" "остался"
grep -q '^ACCESS_PASSWORD=$' "$install/.env" && pass "open: строка ACCESS_PASSWORD на месте" || fail "open: строка на месте" "нет"
grep -q '^ADMISSION_OPEN=true$' "$install/.env" && pass "open: прочие ключи .env целы" || fail "open: прочие ключи целы" "нет"
[[ $(stat -c %a "$install/.env") == 600 ]] && pass "open: .env — 0600" || fail "open: .env — 0600" "$(stat -c %a "$install/.env")"
called "open: ядро пересоздано" "docker compose up -d --no-deps core"
called "open: закрытие — таймером через 90 мин" "--on-active=90m"
called "open: таймер зовёт close" "door.sh close"
said "open: сказано, до какого времени" "открыта до"
no_secret "open: пароль не в выводе"

run open 30
expect_rc "повторный open — выход 0" 0
not_called "повторный open — ядро не трогается" "docker"
called "повторный open — новый срок" "--on-active=30m"

run status
said "status при открытой — «открыта»" "открыта"

# ── Закрыть ───────────────────────────────────────────────────────────────────────────────────────────────────────
run close
expect_rc "close — выход 0" 0
[[ $(password_in_env) == "$PASSWORD" ]] && pass "close: пароль из файла — в .env" || fail "close: пароль в .env" "другой"
called "close: ядро пересоздано" "docker compose up -d --no-deps core"
called "close: таймер снят" "systemctl stop cord-stand-door-close.timer"
not_called "close: не останавливает свою же службу таймера" "stop cord-stand-door-close.service"
no_secret "close: пароль не в выводе"
run status
said "status после close — «закрыта»" "закрыта"
no_secret "status: пароль не в выводе"

run close
not_called "close при закрытой — ядро не трогается" "docker"

# ── Негодные сроки и нет пароля ───────────────────────────────────────────────────────────────────────────────────
for bad in 0 721 x ""; do
  run open "$bad"
  expect_rc "open «$bad» — выход 2" 2
done
rm -f "$install/.local/stand/access-password"
run open 60
expect_rc "нет файла пароля — выход 1 (закрыть потом было бы нечем)" 1
not_called "нет файла пароля — ядро не трогается" "docker"

printf '%s\n' "${results[@]}"
echo "дверь стенда: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
