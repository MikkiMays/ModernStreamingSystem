#!/bin/bash
# impair.sh on "<параметры netem>" | off — потери только для UDP, уходящего с портов SFU через lo (тестовые слушатели
# на этой же машине). Настоящие люди ходят через сетевую карту и не затрагиваются.
#
# Порты: маски 0x1EC0/0xfff0 и 0x1ED0/0xfff0 — 7872–7903, в том числе медиапорты SFU 7882–7897. Действует только на SFU
# этой машины (узел `main`): звук узла `msk` приходит через сетевую карту. Путь файла музыки (TCP 443) — impair_http.sh.
set -e
if [ "$1" = off ]; then tc qdisc del dev lo root 2>/dev/null || true; echo "lo: чисто"; exit 0; fi
tc qdisc del dev lo root 2>/dev/null || true
tc qdisc add dev lo root handle 1: prio bands 4 priomap 1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1
tc qdisc add dev lo parent 1:4 handle 40: netem $2
tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip protocol 17 0xff match ip sport 0x1EC0 0xfff0 flowid 1:4
tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip protocol 17 0xff match ip sport 0x1ED0 0xfff0 flowid 1:4
tc filter add dev lo parent 1: protocol ipv6 prio 2 u32 match ip6 protocol 17 0xff match ip6 sport 0x1EC0 0xfff0 flowid 1:4
tc filter add dev lo parent 1: protocol ipv6 prio 2 u32 match ip6 protocol 17 0xff match ip6 sport 0x1ED0 0xfff0 flowid 1:4
tc qdisc show dev lo | grep netem
