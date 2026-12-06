#!/bin/bash
# НТ, слой D: настоящие браузеры. run_d.sh ИМЯ N [фон: none|m10|m20] [секунд камер] [секунд экрана]
set -u
LABEL=$1; N=$2; BG=${3:-none}; SEC=${4:-60}; SCR=${5:-30}
NT=/opt/cord-ops/nt; WEB=/opt/.worktrees/client-recovery/web
C6="--video-publishers 5 --audio-publishers 6 --subscribers 6 --layout 5x5 --no-simulcast --num-per-second 10"
/opt/ModernStreamingSystem/backlog/bin/active-meetings.sh | grep -q "Живых встреч нет" || { echo "встречи идут — стоп"; exit 3; }
BGPID=""
if [ "$BG" != none ]; then
  rooms=${BG#m}; dur=$((SEC + SCR + 110 + N * 8))
  (cd $NT && python3 -I nt_run.py "bg-$LABEL" --duration $dur --warmup 40 --rooms $rooms --stagger 0.3 --max-participants 50 -- $C6 > "$NT/results/bg-$LABEL.out" 2>&1) &
  BGPID=$!
  sleep 35
fi
cp $NT/zz-quality.probe.spec.ts $WEB/e2e/zz-quality.probe.spec.ts
(cd $WEB && NT_N=$N NT_SECONDS=$SEC NT_SCREEN_SECONDS=$SCR NT_LABEL=$LABEL PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test e2e/zz-quality.probe.spec.ts --reporter=line 2>&1 | tail -6 | cut -c1-300)
rm -f $WEB/e2e/zz-quality.probe.spec.ts
[ -n "$BGPID" ] && wait $BGPID
echo "готово: $LABEL"
