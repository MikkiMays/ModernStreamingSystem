#!/bin/bash
# impair_http.sh on "<параметры netem>" | off | show — ухудшение пути «вход (TCP 443) → тестовый браузер этой машины».
#
# Файл музыки, лента и /services/time идут по HTTPS от входа (Caddy слушает *:443 в сети хоста). Браузеры зонда стоят
# на этой же машине: имя продукта разрешается в её адрес, а `ip route get <адрес>` даёт `dev lo` — их трафик идёт через
# петлю. Настоящие люди приходят через сетевую карту (`enp6s0`), и правила на `lo` их не касаются. На `lo` задевается
# только то, что ответ входа уходит в петлю: браузеры зонда и локальные проверки хоста (gatus) — им достаются те же
# потери, TCP их перешлёт.
#
# Устройство как у impair.sh (UDP SFU): prio с четырьмя полосами, приоритеты уходят только в полосы 0–2, в четвёртую
# (`netem`) — только то, что поймал фильтр: TCP с исходящим портом 443, IPv4 и IPv6. `off` снимает всё и безопасен
# в любом состоянии.
set -euo pipefail
DEV=lo
case "${1:-}" in
  off)
    tc qdisc del dev $DEV root 2>/dev/null || true
    echo "$DEV: чисто"
    ;;
  show)
    tc qdisc show dev $DEV
    tc filter show dev $DEV
    ;;
  on)
    [ -n "${2:-}" ] || { echo "нужны параметры netem, например \"loss 2%\"" >&2; exit 2; }
    tc qdisc del dev $DEV root 2>/dev/null || true
    tc qdisc add dev $DEV root handle 1: prio bands 4 priomap 1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1
    # shellcheck disable=SC2086 # параметры netem — несколько слов
    tc qdisc add dev $DEV parent 1:4 handle 40: netem $2
    tc filter add dev $DEV parent 1: protocol ip prio 1 u32 match ip protocol 6 0xff match ip sport 443 0xffff flowid 1:4
    tc filter add dev $DEV parent 1: protocol ipv6 prio 2 u32 match ip6 protocol 6 0xff match ip6 sport 443 0xffff flowid 1:4
    tc qdisc show dev $DEV | grep netem
    ;;
  *)
    echo "impair_http.sh on \"<netem>\" | off | show" >&2
    exit 2
    ;;
esac
