#!/usr/bin/env bash
# Запасной выход YouTube на сервере ядра: поставить или обновить. Запускать на нём от root из каталога с этими файлами
# (вне репозитория: `/opt/cord/youtube-local-proxy`, README.md).
#
#   sudo bash install.sh
#
# Squid слушает только 127.0.0.1:3130; наружу ничего не открывается, ufw и DNS хоста не меняются. Пароль (`.password`)
# создаётся один раз здесь же (0600); в репозиторий, в журналы и в вывод не попадает.
set -euo pipefail
cd "$(dirname "$0")"
[[ $# -eq 0 ]] || { echo "Параметров нет: sudo bash install.sh" >&2; exit 2; }
[[ $(id -u) == 0 ]] || { echo "Ставить — от root (sudo)." >&2; exit 2; }
umask 077
[[ -s .password ]] || openssl rand -hex 24 > .password
printf 'cord:%s\n' "$(openssl passwd -apr1 -in .password)" > passwd
chmod 644 passwd squid.conf # Squid в контейнере читает файлы своим пользователем; в passwd — хеш, не пароль.
docker compose pull -q
docker compose up -d --force-recreate
for _ in $(seq 30); do ss -ltnH 'sport = :3130' | grep -q . && break; sleep 0.5; done
docker compose ps --format '{{.Name}} {{.Status}}'
ss -ltnH 'sport = :3130' | awk '{print $4}'
# Пароль — через stdin curl, а не в командной строке: там его видели бы другие процессы.
code=$(printf 'proxy-user = "cord:%s"\n' "$(cat .password)" |
  curl -sS -K - -m 15 -o /dev/null -w '%{http_code}' -x http://127.0.0.1:3130 https://www.youtube.com/generate_204) || true
echo "YouTube через этот выход: ${code:-нет ответа} (ждали 204)"
[[ $code == 204 ]] || exit 1
echo "Готово. Дальше — строка CINEMA_FALLBACK_PROXY_YOUTUBE в .env ядра (README.md → «Поставить»)."
