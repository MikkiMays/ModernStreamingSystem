#!/bin/bash
# НТ 06.12.2026, продолжение: чистые комнаты по 6, смесь «обычный вечер», ядро Cord, музыка.
cd "$(dirname "$0")"
run() { python3 -I nt_run.py "$@" | cut -c1-1500; rc=${PIPESTATUS[0]}; [ "$rc" = 3 ] && { echo "СТОП: живая встреча"; exit 3; }; sleep 12; }
C1="--video-publishers 2 --audio-publishers 2 --subscribers 1 --no-simulcast --num-per-second 10"
C6="--video-publishers 5 --audio-publishers 6 --subscribers 6 --layout 5x5 --no-simulcast --num-per-second 10"
run m10 --duration 65 --warmup 20 --rooms 10 --stagger 0.3 --max-participants 50 -- $C6
run m20 --duration 75 --warmup 25 --rooms 20 --stagger 0.3 --max-participants 50 -- $C6
run m25 --duration 80 --warmup 28 --rooms 25 --stagger 0.3 --max-participants 50 -- $C6
# смесь: 120 человек — 36 звонков 1-на-1, 6 комнат по 6, одна комната на 20
python3 -I nt_run.py mixp --duration 90 --warmup 35 --rooms 36 --stagger 0.1 --max-participants 10 -- $C1 | cut -c1-900 &
python3 -I nt_run.py mixm --duration 90 --warmup 35 --rooms 6 --stagger 0.3 --max-participants 50 -- $C6 | cut -c1-900 &
python3 -I nt_run.py mixb --duration 90 --warmup 35 --max-participants 300 -- --video-publishers 19 --audio-publishers 20 --subscribers 20 --layout 5x5 --no-simulcast --num-per-second 10 | cut -c1-900 &
wait; sleep 15
echo "=== ЯДРО"
export LOAD_OUT=/opt/cord-ops/nt/results/core; mkdir -p $LOAD_OUT
/opt/ModernStreamingSystem/backlog/bin/active-meetings.sh | grep -q "Живых встреч нет" || { echo "встречи идут — ядро пропущено"; exit 3; }
bash /opt/ModernStreamingSystem/scripts/load/batch-core.sh 2>&1 | cut -c1-600
bash /opt/ModernStreamingSystem/scripts/load/core-shadow.sh down
echo "=== МУЗЫКА"
cd /opt/ModernStreamingSystem/scripts/load
/opt/ModernStreamingSystem/backlog/bin/active-meetings.sh | grep -q "Живых встреч нет" && { python3 music_run.py mus1 1 10 60 2>&1 | tail -2 | cut -c1-600; sleep 8; python3 music_run.py mus8 8 5 60 2>&1 | tail -2 | cut -c1-600; sleep 8; python3 music_run.py mus16 16 0 60 2>&1 | tail -2 | cut -c1-600; }
echo DONE
