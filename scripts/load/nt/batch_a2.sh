#!/bin/bash
# Серия A2 (16 портов UDP) НТ SFU 06.12.2026 (предел памяти SFU 8 ГиБ): 1-на-1, комнаты по 6, большие, трансляция, слои.
cd "$(dirname "$0")"
run() { python3 -I nt_run.py "$@" | cut -c1-1500; rc=${PIPESTATUS[0]}; [ "$rc" = 3 ] && { echo "СТОП: живая встреча"; exit 3; }; sleep 12; }
C1="--video-publishers 2 --audio-publishers 2 --subscribers 1 --no-simulcast --num-per-second 10"

run p100  --duration 75  --warmup 20 --rooms 100 --stagger 0.1 --max-participants 10 -- $C1
run p150  --duration 85  --warmup 25 --rooms 150 --stagger 0.1 --max-participants 10 -- $C1

C6="--video-publishers 5 --audio-publishers 6 --subscribers 6 --layout 5x5 --no-simulcast --num-per-second 10"


run m30   --duration 85  --warmup 30 --rooms 30 --stagger 0.3 --max-participants 50 -- $C6
run m40   --duration 95  --warmup 35 --rooms 40 --stagger 0.3 --max-participants 50 -- $C6
big() { n=$1; shift; run b$n --duration $2 --warmup $1 --max-participants 300 -- --video-publishers $((n-1)) --audio-publishers $n --subscribers $n --layout 5x5 --no-simulcast --num-per-second 10; }
big 10 25 65; big 20 30 75; big 30 40 90; big 40 50 105; big 50 60 120
run w300  --duration 90  --warmup 40 --max-participants 1500 -- --video-publishers 1 --audio-publishers 1 --subscribers 300  --layout speaker --no-simulcast --num-per-second 15
run w600  --duration 110 --warmup 55 --max-participants 1500 -- --video-publishers 1 --audio-publishers 1 --subscribers 600  --layout speaker --no-simulcast --num-per-second 20
run w1000 --duration 130 --warmup 70 --max-participants 1500 -- --video-publishers 1 --audio-publishers 1 --subscribers 1000 --layout speaker --no-simulcast --num-per-second 25
# со слоями (simulcast): что даст шаг 2а — зрителям сетки уходит малый слой
run s20   --duration 75  --warmup 30 --max-participants 300 -- --video-publishers 19 --audio-publishers 20 --subscribers 20 --layout 5x5 --num-per-second 10
run s40   --duration 105 --warmup 50 --max-participants 300 -- --video-publishers 39 --audio-publishers 40 --subscribers 40 --layout 5x5 --num-per-second 10
run sm30  --duration 85  --warmup 30 --rooms 30 --stagger 0.3 --max-participants 50 -- --video-publishers 5 --audio-publishers 6 --subscribers 6 --layout 3x3 --num-per-second 10
echo DONE
