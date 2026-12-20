# Выход наружу для ядра в России

Ядро Cord с 20.12.2026 живёт в Москве (`cord-ru`). Оттуда закрыты `api.telegram.org` и `oauth.telegram.org` (DPI режет
TLS) и частично SoundCloud. Бот (`services/telegram`), вход через Telegram и музыка SoundCloud ходят наружу через машину
пульта за рубежом:

```
ядро (Москва)                                машина пульта (за рубежом)
telegram, services                           stunnel :8446 ──► squid 127.0.0.1:3129 ──► Telegram, SoundCloud
  └► 127.0.0.1:3129 ── stunnel TLS-PSK ──►
```

- Между машинами — TLS с общим ключом, без имени сервера и сертификата: DPI не видит ни имени площадки, ни строки
  `CONNECT`. В обычном HTTP-прокси они шли бы открытым текстом.
- squid: только петля `127.0.0.1:3129`, только с паролем, только `CONNECT` на 443, только домены `.telegram.org`,
  `.soundcloud.com`, `.sndcdn.com`, `.soundcloud.cloud`. ufw пускает на 8446 только адреса ядра.
- YouTube сюда не идёт: ядро ходит к прокси YouTube на s1 напрямую своим клиентом (`../youtube-proxy/`).
- Отказ выхода не обходится прямым путём: запрос падает, бот молчит — `TelegramNotPolling`, Gatus «Выход к Telegram»
  (`ExitDown`).

## Поставить

Машина пульта (от root; файлы — вне репозитория, пароль и ключ создаются там один раз, 0600):

```bash
install -d -m 700 /opt/cord/exit-proxy && cp infra/exit-proxy/{squid.conf,compose.yaml,install.sh} /opt/cord/exit-proxy/
bash /opt/cord/exit-proxy/install.sh <адрес ядра>
```

Ядро (от root; ключ — через окружение, не в командной строке):

```bash
PSK='cord:<содержимое /opt/cord/exit-proxy/tunnel.psk машины пульта>' bash infra/exit-proxy/client.sh <адрес машины пульта>
```

Затем на ядре — адрес прокси с паролем из `/opt/cord/exit-proxy/.password` (значение в журналы не печатать):

- `.env`: `CINEMA_PROXY_SOUNDCLOUD=http://cord:<пароль>@127.0.0.1:3129` и `docker compose up -d --no-deps services`;
- `.local/telegram-online.env`: `HTTPS_PROXY=http://cord:<пароль>@127.0.0.1:3129` и
  `docker compose up -d --no-deps telegram`. Служба ходит наружу `http.DefaultTransport` (прокси из окружения), а к ядру
  — по петле, которую прокси не трогает.

На машине пульта Gatus проверяет выход тем же путём, что службы ядра, — через туннель ядра
(`MONITORING_PROXY_EXIT=http://cord:<пароль>@127.0.0.12:3129`, `infra/hub/core-tunnel.sh`).

## Проверить и откатить

С ядра через прокси: `https://api.telegram.org/` — 302, `https://oauth.telegram.org/.well-known/jwks.json` — 200,
`https://soundcloud.com/robots.txt` — 200; `https://example.org/` и неверный пароль — отказ прокси.

Откат: на машине пульта `systemctl disable --now cord-exit-tunnel`, `docker compose -f /opt/cord/exit-proxy/compose.yaml
stop`, удалить правила ufw с комментарием `cord exit`; на ядре `systemctl disable --now cord-exit-client` и убрать
строки прокси из `.env` и `.local/telegram-online.env`.

Тест без root и без сети — `bash infra/exit-proxy/test.sh` (CI): синтаксис, разбор squid, правила доступа живым squid.
