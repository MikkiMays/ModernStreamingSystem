#!/usr/bin/env bash
# Клиент выхода наружу на ядре Cord в России (ядро в Москве, 20.12.2026): 127.0.0.1:3129 → зашифрованно → squid на машине
# за рубежом (`install.sh` там). Запускать на ядре от root:
#
#   sudo PSK='cord:<ключ из tunnel.psk машины выхода>' bash client.sh <адрес машины выхода>
#
# Ключ — только через окружение: в командной строке его видели бы другие процессы. Затем (пароль — из `.password`
# машины выхода, значения в журналы не печатать):
#   в `.env` ядра:                    CINEMA_PROXY_SOUNDCLOUD=http://cord:<пароль>@127.0.0.1:3129
#   в `.local/telegram-online.env`:   HTTPS_PROXY=http://cord:<пароль>@127.0.0.1:3129
# и пересоздать службы `services` и `telegram`. Бот ходит наружу `http.DefaultTransport` (прокси из окружения), а к ядру —
# по `http://127.0.0.1:8080`, петля в прокси не идёт. Отказ выхода не обходится напрямую: запрос падает, бот молчит —
# `TelegramNotPolling` и Gatus «Выход к Telegram». YouTube — отдельный клиент к s1 (`../youtube-proxy/client.sh`).
set -euo pipefail
[[ $# -eq 1 && -n "${PSK:-}" ]] || { echo "Использование: PSK='cord:<ключ>' bash client.sh <адрес машины выхода>" >&2; exit 2; }
[[ $1 =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}|[a-z0-9][a-z0-9.-]*)$ ]] || { echo "Адрес машины выхода: IPv4 или имя, а не «$1»" >&2; exit 2; }
[[ $PSK =~ ^[A-Za-z0-9_-]+:[0-9a-fA-F]{32,}$ ]] || { echo "PSK: «<имя>:<ключ hex>» из tunnel.psk машины выхода" >&2; exit 2; }
[[ $(id -u) == 0 ]] || { echo "Ставить — от root (sudo)." >&2; exit 2; }
command -v stunnel4 >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq stunnel4 >/dev/null
systemctl disable --now stunnel4 >/dev/null 2>&1 || true
umask 077
install -d -m 750 -o root -g stunnel4 /etc/cord
printf '%s\n' "$PSK" > /etc/cord/exit-client.psk
chown root:stunnel4 /etc/cord/exit-client.psk; chmod 640 /etc/cord/exit-client.psk
cat > /etc/cord/exit-client.conf <<CONF
foreground = yes
pid =
syslog = no
[cord-exit]
client = yes
accept = 127.0.0.1:3129
connect = $1:8446
ciphers = PSK
sslVersion = TLSv1.2
PSKsecrets = /etc/cord/exit-client.psk
CONF
# umask 077 закрыл настройку и от самой службы.
chown root:stunnel4 /etc/cord/exit-client.conf; chmod 640 /etc/cord/exit-client.conf
cat > /etc/systemd/system/cord-exit-client.service <<UNIT
[Unit]
Description=Cord: зашифрованный туннель к выходу наружу (Telegram, SoundCloud)
After=network-online.target
Wants=network-online.target
[Service]
User=stunnel4
ExecStart=/usr/bin/stunnel4 /etc/cord/exit-client.conf
Restart=always
RestartSec=3
NoNewPrivileges=true
[Install]
WantedBy=multi-user.target
UNIT
chmod 644 /etc/systemd/system/cord-exit-client.service
systemctl daemon-reload
systemctl enable cord-exit-client >/dev/null 2>&1
systemctl restart cord-exit-client
sleep 1
systemctl is-active cord-exit-client
ss -ltn | grep -q '127.0.0.1:3129 ' && echo "Туннель слушает 127.0.0.1:3129"
