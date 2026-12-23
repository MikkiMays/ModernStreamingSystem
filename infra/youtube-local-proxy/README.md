# Запасной выход YouTube на сервере ядра

YouTube судит о сервере по адресу. Основной выход продукта — s1 (`../youtube-proxy/`): быстрый, но на часть роликов его
адресу отвечают «Sign in to confirm you're not a bot» — каждый раз, с любым клиентом yt-dlp (22.12.2026: `1aEImx74gLA`,
`kJQP7kiw5Fk`, `9bZkp7q19f0`). С адреса ядра в Москве те же ролики отдаются; мешал только DNS хостера, который имён YouTube
не разрешает. Этот squid спрашивает имена у 1.1.1.1 сам:

```
служба (музыка, кинозал)
  ├► 127.0.0.1:3128 ── stunnel ──► s1 ──► YouTube      основной, CINEMA_PROXY_YOUTUBE
  └► 127.0.0.1:3130 ── squid (DNS 1.1.1.1) ──► YouTube  запасной, CINEMA_FALLBACK_PROXY_YOUTUBE
```

- Только петля, только с паролем, только `CONNECT` на 443, только домены YouTube (список тот же, что у s1; сверяет
  `test.sh`). DNS хоста, ufw и остальные площадки не затронуты.
- Кто каким выходом идёт, решает служба (`services/cord_services/cinema/exits.py`): отказал основной — тот же вопрос идёт
  запасным, четверть часа новые вопросы сразу идут им, потом снова пробуется основной. За звуком и видео идут тем же
  выходом, которым получен адрес: googlevideo привязывает его к IP.
- Почему не основным: отсюда YouTube медленнее (22.12.2026 — 55–140 Мбит/с против 290 через s1), а записи, закрытые
  правообладателем для России, не отдаются — такие служба переспрашивает через s1.
- Адрес наружу должен быть один. У `cord-ru` IPv6 нет; появится — закрепить IPv4 (`tcp_outgoing_address` и запрет `dst
  ipv6`), иначе адрес, выданный по IPv4, спросят по IPv6 и получат 403.

## Поставить

На сервере ядра, от root (файлы — вне репозитория, пароль создаётся там один раз, 0600):

```bash
install -d -m 700 /opt/cord/youtube-local-proxy
cp /opt/ModernStreamingSystem/infra/youtube-local-proxy/{squid.conf,compose.yaml,install.sh} /opt/cord/youtube-local-proxy/
bash /opt/cord/youtube-local-proxy/install.sh
```

Строка `.env` ядра — без вывода пароля на экран, и пересоздать службу (выкатка — без идущих встреч):

```bash
cd /opt/ModernStreamingSystem
grep -q '^CINEMA_FALLBACK_PROXY_YOUTUBE=' .env || printf 'CINEMA_FALLBACK_PROXY_YOUTUBE=http://cord:%s@127.0.0.1:3130\n' \
  "$(cat /opt/cord/youtube-local-proxy/.password)" >> .env
docker compose up -d --no-deps services
```

## Проверить и откатить

`install.sh` сам спрашивает `youtube.com/generate_204` через прокси и ждёт 204. В работе смена выхода — строка журнала
службы: «площадка youtube: выход 1 отказал (проверка на человека) — идём выходом 2».

Откат: убрать строку `CINEMA_FALLBACK_PROXY_YOUTUBE` из `.env`, пересоздать `services`, затем `docker compose -f
/opt/cord/youtube-local-proxy/compose.yaml down`.

Тест без root и без сети — `bash infra/youtube-local-proxy/test.sh` (CI): синтаксис, список доменов, правила доступа живым
squid.
