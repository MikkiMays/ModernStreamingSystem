#!/usr/bin/env bash
# Выход наружу для ядра Cord в России (ядро в Москве, 20.12.2026): поставить или обновить на машине за рубежом (машина
# пульта). Запускать на ней от root из каталога с этими файлами (вне репозитория: `/opt/cord/exit-proxy`, README.md).
#
#   sudo bash install.sh <адрес ядра> [ещё адреса…]
#
# Squid (`compose.yaml`, `squid.conf`) слушает только 127.0.0.1:3129: домены Telegram и SoundCloud, только CONNECT на
# 443, только с паролем. Снаружи — зашифрованный туннель stunnel на 8446 (TLS с общим ключом, без имени сервера и
# сертификата — DPI не видит ни имени площадки, ни строки CONNECT) и только с перечисленных адресов (ufw, комментарий
# `cord exit`). Туннель — своя служба systemd `cord-exit-tunnel` с автоперезапуском. Пароль прокси (`.password`) и ключ
# туннеля (`tunnel.psk`) создаются один раз здесь же (0600); в репозиторий и журналы не попадают. YouTube сюда не идёт:
# ядро ходит к прокси YouTube (s1) напрямую своим клиентом (`../youtube-proxy/client.sh`).
set -euo pipefail
cd "$(dirname "$0")"
[[ $# -ge 1 ]] || { echo "Нужен хотя бы один адрес ядра Cord: sudo bash install.sh <адрес> [ещё…]" >&2; exit 2; }
for ip in "$@"; do
  [[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "Не IPv4: $ip" >&2; exit 2; }
done
[[ $(id -u) == 0 ]] || { echo "Ставить — от root (sudo)." >&2; exit 2; }
umask 077
[[ -s .password ]] || openssl rand -hex 24 > .password
[[ -s tunnel.psk ]] || printf 'cord:%s\n' "$(openssl rand -hex 32)" > tunnel.psk
printf 'cord:%s\n' "$(openssl passwd -apr1 "$(cat .password)")" > passwd
chmod 644 passwd # Squid в контейнере читает файл своим пользователем; это хеш, не пароль.
docker compose pull -q
docker compose up -d --force-recreate
command -v stunnel4 >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq stunnel4 >/dev/null
# Служба пакета не нужна: у неё свой каталог настроек, а падение она не перезапускает.
systemctl disable --now stunnel4 >/dev/null 2>&1 || true
install -d -m 750 -o root -g stunnel4 /etc/cord
install -m 640 -o root -g stunnel4 tunnel.psk /etc/cord/exit-tunnel.psk
cat > /etc/cord/exit-tunnel.conf <<CONF
foreground = yes
pid =
syslog = no
[cord-exit]
accept = 0.0.0.0:8446
connect = 127.0.0.1:3129
ciphers = PSK
sslVersion = TLSv1.2
PSKsecrets = /etc/cord/exit-tunnel.psk
CONF
# umask 077 закрыл настройку и от самой службы.
chown root:stunnel4 /etc/cord/exit-tunnel.conf; chmod 640 /etc/cord/exit-tunnel.conf
cat > /etc/systemd/system/cord-exit-tunnel.service <<UNIT
[Unit]
Description=Cord: зашифрованный туннель выхода ядра (Telegram, SoundCloud)
After=network-online.target
Wants=network-online.target
[Service]
User=stunnel4
ExecStart=/usr/bin/stunnel4 /etc/cord/exit-tunnel.conf
Restart=always
RestartSec=3
NoNewPrivileges=true
[Install]
WantedBy=multi-user.target
UNIT
chmod 644 /etc/systemd/system/cord-exit-tunnel.service
systemctl daemon-reload
systemctl enable cord-exit-tunnel >/dev/null 2>&1
systemctl restart cord-exit-tunnel
while ufw status numbered | grep -q 'cord exit'; do
  n=$(ufw status numbered | grep -m1 'cord exit' | sed -E 's/^\[ *([0-9]+)\].*/\1/'); ufw --force delete "$n" >/dev/null
done
for ip in "$@"; do ufw allow from "$ip" to any port 8446 proto tcp comment 'cord exit' >/dev/null; done
sleep 2
docker compose ps --format '{{.Name}} {{.Status}}'
systemctl is-active cord-exit-tunnel
ss -ltn | grep -E ':(3129|8446) ' | awk '{print $4}'
echo "Готово. На ядре: PSK='<содержимое $(pwd)/tunnel.psk>' bash client.sh <адрес этой машины>; пароль прокси — в $(pwd)/.password"
