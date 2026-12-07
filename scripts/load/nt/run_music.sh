#!/bin/bash
# run_music.sh МЕТКА [УЗЕЛ] — зонд музыки: одна встреча на продукте, все фазы, ухудшение канала по имени фазы, сводка.
#
#   NT_DRY=1          без ухудшения канала (сухой прогон)
#   NT_BASE, NT_LOSS, NT_MIXED — длительность фаз, с (60, 60, 40)
#   NT_MIXED_NET      netem для UDP SFU в смешанной фазе (по умолчанию — без ухудшения; только узел main)
#   NT_OUT            каталог итогов (по умолчанию .local/load/music репозитория, вне git)
#   NT_BASE_URL       адрес продукта (https://cord.online)
#
# Перед запуском — живых встреч нет (`backlog/bin/active-meetings.sh` установки). Ухудшение — только на `lo` и только
# в фазах loss2/loss5 (impair_http.sh); снимается в любом исходе (trap), при смерти Playwright и через NT_IMPAIR_MAX с.
set -uo pipefail
LABEL=${1:?метка}
NODE=${2:-main}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
WEB=$REPO/web
OUT=${NT_OUT:-$REPO/.local/load/music}
INSTALL=${CORD_INSTALL:-/opt/ModernStreamingSystem}
BASE_URL=${NT_BASE_URL:-https://cord.online}
FILE=${NT_FILE:-/var/tmp/cord-nt-music/probe-tone-click-noise.flac}
IMPAIR_MAX=${NT_IMPAIR_MAX:-100}
SPEC=$WEB/e2e/zz-music.probe.spec.ts
mkdir -p "$OUT"

"$INSTALL/backlog/bin/active-meetings.sh" >/dev/null
code=$?
if [ $code -ne 0 ]; then
  echo "active-meetings.sh: код $code — идут встречи или состояние неизвестно; зонд не запускается"
  exit 3
fi

if [ ! -f "$FILE" ]; then
  mkdir -p "$(dirname "$FILE")"
  ffmpeg -v error -y -f lavfi \
    -i "aevalsrc=exprs='0.25*sin(2*PI*1000*t)+0.04*(2*random(0)-1)|if(lt(mod(t\,1)\,0.02)\,0.5*sin(2*PI*3000*t)\,0)+0.04*(2*random(1)-1)':s=48000:d=150" \
    -c:a flac -sample_fmt s16 "$FILE" || exit 2
fi

WATCH=
PW=
cleanup() {
  "$HERE/impair_http.sh" off >/dev/null 2>&1
  rm -f "$SPEC"
  [ -n "$WATCH" ] && kill "$WATCH" 2>/dev/null
  [ -n "$PW" ] && kill "$PW" 2>/dev/null
}
trap cleanup EXIT
trap 'exit 130' INT TERM

LOG=$OUT/$LABEL.impair.log
: >"$LOG"
rm -f "$OUT/$LABEL.phase"
cp "$HERE/music.probe.spec.ts.txt" "$SPEC"
(
  cd "$WEB" && NT_LABEL=$LABEL NT_NODE=$NODE NT_FILE=$FILE NT_OUT=$OUT PLAYWRIGHT_BASE_URL=$BASE_URL \
    npx playwright test e2e/zz-music.probe.spec.ts --reporter=line >"$OUT/$LABEL.pw.log" 2>&1
) &
PW=$!

(
  last="" since=0
  while kill -0 "$PW" 2>/dev/null; do
    p=$(cat "$OUT/$LABEL.phase" 2>/dev/null)
    [ "$p" = done ] && break
    if [ -n "$p" ] && [ "$p" != "$last" ]; then
      # Сколько трафика прошло через ухудшение за прошлую фазу и сколько отброшено.
      stats=$(tc -s qdisc show dev lo 2>/dev/null | grep -A1 netem | grep -o 'Sent [0-9]* bytes [0-9]* pkt (dropped [0-9]*' | head -1)
      [ -n "$stats" ] && echo "$(date +%s%3N) $last stats $stats" >>"$LOG"
      net=""
      case "$p" in
        loss2) net="loss 2%" ;;
        loss5) net="loss 5%" ;;
      esac
      [ -n "${NT_DRY:-}" ] && net=""
      if [ -n "$net" ]; then
        "$HERE/impair_http.sh" on "$net" >/dev/null
      elif [[ $p == mixed* && -n ${NT_MIXED_NET:-} && -z ${NT_DRY:-} ]]; then
        net="udp ${NT_MIXED_NET}"
        "$HERE/impair.sh" on "$NT_MIXED_NET" >/dev/null
      else
        "$HERE/impair_http.sh" off >/dev/null
      fi
      echo "$(date +%s%3N) $p ${net:-off}" >>"$LOG"
      echo "$(date +%T) фаза $p: ${net:-без ухудшения}"
      last=$p since=$SECONDS
    fi
    # Предохранитель: фаза с ухудшением не длится дольше NT_IMPAIR_MAX — значит, зонд завис.
    if [ -n "$last" ] && [ $((SECONDS - since)) -gt "$IMPAIR_MAX" ] && tc qdisc show dev lo | grep -q netem; then
      "$HERE/impair_http.sh" off >/dev/null
      echo "$(date +%s%3N) $last off-timeout" >>"$LOG"
      echo "$(date +%T) ухудшение снято по сроку"
    fi
    sleep 0.3
  done
  "$HERE/impair_http.sh" off >/dev/null
  echo "$(date +%s%3N) end off" >>"$LOG"
) &
WATCH=$!

wait "$PW"
status=$?
PW=
wait "$WATCH"
WATCH=
"$HERE/impair_http.sh" off >/dev/null
rm -f "$SPEC"
grep -E "passed|failed|Error|expect|Timeout|✘|✓" "$OUT/$LABEL.pw.log" | head -12 | cut -c1-300
echo "Playwright: код $status; итог — $OUT/$LABEL.json"
[ -f "$OUT/$LABEL.json" ] && python3 -I "$HERE/analyze_music.py" "$OUT/$LABEL.json"
exit $status
