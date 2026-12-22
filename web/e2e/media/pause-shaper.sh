#!/usr/bin/env bash
# Узкий канал для e2e/media/pause-resume.spec.ts — снаружи netns: дождаться метки «база снята» ($D/ready),
# 25 с канал к netns `PAUSE_RATE` (120 кбит/с) (очередь 30 пакетов), потом снять; время начала и конца — в $D/shape-start, shape-end.
#   bash e2e/media/pause-shaper.sh <каталог меток> <путь к e2e/media/netns.sh>
set -u
D=$1; NETNS=$2
rm -f "$D/ready" "$D/shape-start" "$D/shape-end"
until [ -f "$D/ready" ]; do sleep 0.5; done
date +%s%3N > "$D/shape-start"
bash "$NETNS" shape-down rate "${PAUSE_RATE:-120kbit}" limit 30 >/dev/null
sleep 25
bash "$NETNS" clear
date +%s%3N > "$D/shape-end"
