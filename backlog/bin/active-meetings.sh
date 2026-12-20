#!/usr/bin/env bash
# Есть ли сейчас живые встречи Cord на этой машине — или на одном медиаузле.
#
#   backlog/bin/active-meetings.sh              # выход 0 — пусто, 1 — идут встречи (список), 2 — не знаю
#   backlog/bin/active-meetings.sh --node hel   # только встречи, чей узел медиа — hel (R195)
#   backlog/bin/active-meetings.sh --env dev    # среда: prod — продукт, dev — стенд (или CORD_TARGET=prod|dev)
#
# Смотрит в базу ядра: открытые комнаты, где есть живой человек (не бот) в статусе JOINING,
# CONNECTED или RECOVERING. Сборка на той же машине, что и SFU, душит звонки, поэтому перед
# каждой сборкой на проде — этот скрипт (его зовёт deploy.sh). Узел комнаты — `mediaNode` снимка;
# у комнат без него узел — управляющий (первая запись `infra/generated/nodes/registry.json` с `control: true`).
#
# Стек ищется по `.env` установки: `CORD_INSTALL`, иначе эта рабочая копия, иначе установка продукта
# `/opt/ModernStreamingSystem` (`CORD_PRODUCT_DIR` — только для теста `active-meetings-test.sh`). Без `.env`
# `docker compose` не разбирает `compose.yaml`, и прежде скрипт из worktree отвечал «встреч нет» с выходом 0,
# ничего не спросив (итоговое ревью освежения 12.12.2026, M-8) — а на этом выходе держится правило выкатки.
# Теперь «не знаю» — всегда выход 2: нет `.env`, `docker compose` не ответил, база не ответила.
#
# Машина без ядра (ядро в Москве, 20.12.2026): у установки машины пульта своя база остановлена (холодный резерв), и
# локальный вопрос ответил бы «встреч нет» — а на этом ответе держится правило выкатки. Поэтому файл установки
# `.local/product-ssh` — одна строка `<цель ssh>[:<каталог установки>]` (каталог по умолчанию
# `/opt/ModernStreamingSystem`) — велит спросить продукт: `ssh <цель> "cd <каталог> && backlog/bin/active-meetings.sh
# <те же аргументы>"`, без пароля и с тайм-аутом. Выходы 0/1/2 продукта — как есть; ssh не достучался или любой другой
# код — «не знаю», выход 2. Локальный docker тогда не спрашивается вовсе. Пустой файл — прежний локальный вопрос.
#
# Две среды на одной машине (стенд `callcord.ru` на машине пульта, 20.12.2026): у машины пульта своя база — уже не
# остановленная копия, а база стенда, где идут e2e. Вопрос «идут ли встречи» теперь называет среду: `--env prod|dev`
# (или `CORD_TARGET`, если флага нет). Среда установки — `CORD_ENV` в её `.env` (нет — `prod`). Правила:
#   • `.local/product-ssh` есть — продукт там: `--env prod` идёт к нему по ssh (и он сам сверяет, что он — продукт),
#     `--env dev` — к своей базе, только если установка — стенд (`CORD_ENV=dev`), иначе «не знаю»;
#   • файла нет — своя база отвечает только за свою среду; чужая — «не знаю» (стенд не знает, где продукт);
#   • без выбора — как прежде: есть файл — продукт (продукт не получит ложное «встреч нет»), нет — своя база.
# `deploy.sh` всегда называет среду той установки, которую выкатывает.
set -uo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PRODUCT=${CORD_PRODUCT_DIR:-/opt/ModernStreamingSystem}
if [[ -n ${CORD_INSTALL:-} ]]; then
  INSTALL=$CORD_INSTALL
elif [[ -f $REPO/.env ]]; then
  INSTALL=$REPO
elif [[ -f $PRODUCT/.env ]]; then
  INSTALL=$PRODUCT
  echo "В $REPO нет .env — спрашиваю установку $PRODUCT." >&2
else
  echo "Не знаю, идут ли встречи: нет .env ни в $REPO, ни в $PRODUCT. Укажите установку: CORD_INSTALL=<каталог>." >&2
  exit 2
fi
if [[ ! -f $INSTALL/.env ]]; then
  echo "Не знаю, идут ли встречи: в $INSTALL нет .env — стек Cord отсюда не виден." >&2
  exit 2
fi
cd "$INSTALL" || exit 2

# Среда вопроса: `--env X` или `--env=X` вынимается, остальные аргументы идут дальше как были.
target=${CORD_TARGET:-}
named=0
rest=()
while (($#)); do
  case $1 in
    --env) target=${2:-}; named=1; shift 2 || shift ;;
    --env=*) target=${1#--env=}; named=1; shift ;;
    *) rest+=("$1"); shift ;;
  esac
done
set -- ${rest[@]+"${rest[@]}"}
# Названная среда — только prod или dev: пустой `--env` не должен тихо стать «без выбора».
if ((named)) && [[ -z $target ]] || [[ -n $target && $target != prod && $target != dev ]]; then
  echo "Не знаю, идут ли встречи: среда — prod или dev, а не «$target»." >&2
  exit 2
fi
here=$(sed -n 's/^CORD_ENV=//p' .env | head -n 1)
here=${here:-prod}

product=$(head -n 1 .local/product-ssh 2>/dev/null | tr -d '[:space:]')
if [[ -n $product && $target == dev ]]; then
  if [[ $here != dev ]]; then
    echo "Не знаю, идут ли встречи: стенда здесь нет ($INSTALL — CORD_ENV=$here), а продукт — $product." >&2
    exit 2
  fi
  product=
elif [[ -z $product && -n $target && $target != "$here" ]]; then
  if [[ $target == prod ]]; then
    echo "Не знаю, идут ли встречи продукта: здесь стенд ($INSTALL), а где продукт — не сказано (.local/product-ssh)." >&2
  else
    echo "Не знаю, идут ли встречи стенда: стенда здесь нет ($INSTALL — CORD_ENV=$here)." >&2
  fi
  exit 2
fi
if [[ -n $product ]]; then
  host=${product%%:*} dir=/opt/ModernStreamingSystem
  [[ $product != *:* ]] || dir=${product#*:}
  if [[ ! $host =~ ^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$ || ! $dir =~ ^/[A-Za-z0-9._/-]+$ ]]; then
    echo "Не знаю, идут ли встречи: в $INSTALL/.local/product-ssh ждали «<цель ssh>[:<каталог>]», а там «$product»." >&2
    exit 2
  fi
  echo "Спрашиваю продукт: $host ($dir)." >&2
  [[ -n $target || $here != dev ]] || echo "Среда не названа — отвечает продукт; стенд здесь — --env dev." >&2
  remote="cd $(printf '%q' "$dir") && backlog/bin/active-meetings.sh"
  (($# == 0)) || remote+=" $(printf '%q ' "$@")"
  # Продукт сам сверяет, что он — продукт: ошибочный product-ssh на стенд дал бы «не знаю», а не чужой ответ.
  [[ $target != prod ]] || remote+=" --env prod"
  # -n: не читать stdin вызывающего (deploy.sh и node.sh зовут скрипт в цикле).
  ssh -n -o BatchMode=yes -o ConnectTimeout=10 "$host" "$remote"
  rc=$?
  case $rc in 0 | 1 | 2) exit "$rc" ;; esac
  echo "Не знаю, идут ли встречи: $host не ответил (ssh, код $rc)." >&2
  exit 2
fi

NODE=
if [[ ${1:-} == --node ]]; then NODE=${2:?--node <id>}; fi

if ! running=$(docker compose ps --status running --services 2>&1); then
  echo "Не знаю, идут ли встречи: docker compose в $INSTALL не ответил: $running" >&2
  exit 2
fi
if ! grep -qx postgres <<<"$running"; then
  echo "Стек Cord не поднят (postgres не запущен) — встреч нет."
  exit 0
fi

node_filter=
if [[ -n $NODE ]]; then
  control=$(node -p "try{JSON.parse(require('fs').readFileSync('infra/generated/nodes/registry.json','utf8')).nodes.find(n=>n.control).id}catch{''}" 2>/dev/null)
  if [[ $NODE == "$control" ]]; then
    node_filter="AND (r.s->>'mediaNode' IS NULL OR r.s->>'mediaNode' = '$NODE')"
  else
    node_filter="AND r.s->>'mediaNode' = '$NODE'"
  fi
fi

sql="SELECT coalesce(s->>'title', '?') || ' · ' || coalesce(s->>'code', '?') || ' · узел ' || coalesce(s->>'mediaNode', '${control:-main}') || ' · людей: ' || count(*)
FROM (SELECT state::jsonb AS s FROM rooms) r, jsonb_each(r.s->'members') m(id, v)
WHERE r.s->>'closedAt' IS NULL
  AND m.v->>'status' IN ('JOINING', 'CONNECTED', 'RECOVERING')
  AND (m.v->>'service') IS NULL
  $node_filter
GROUP BY s->>'title', s->>'code', s->>'mediaNode';"

if ! out=$(docker compose exec -T postgres psql -U streaming -d streaming -At -c "$sql" 2>&1); then
  echo "Не удалось спросить базу ядра: $out" >&2
  exit 2
fi

if [[ -z $out ]]; then
  echo "Живых встреч нет${NODE:+ на узле $NODE}."
  exit 0
fi
echo "Идут встречи${NODE:+ на узле $NODE}:"
sed 's/^/  /' <<<"$out"
exit 1
