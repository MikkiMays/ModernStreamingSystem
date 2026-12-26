#!/usr/bin/env bash
# Cord — обновление сервера одной командой.
#
#   ./update.sh               обновить всё: код, образы, конфигурацию
#   ./update.sh --check       посмотреть, что изменилось; ничего не трогать
#   ./update.sh --yes         без вопросов, для cron и скриптов; идут встречи — отложить (выход 75)
#   ./update.sh --force       пересобрать, даже если ничего не изменилось
#   ./update.sh --keep-calls  не трогать SFU: идущие звонки переживут обновление
#
# ПОЧЕМУ НЕ «git pull && docker compose up -d». Эта пара команд пересобирает всё подряд,
# включая службу, которую не меняли, и перезапускает вообще все контейнеры — вместе с
# базой. А главное, она ничего не проверяет: если новая сборка не поднимется, сервер
# останется лежать, и вернуть его будет нечем.
#
# Здесь пересобирается только то, что действительно изменилось; прежние образы помечаются
# `cord-rollback-*` ДО сборки, и если после перезапуска сервер не отвечает — скрипт сам
# возвращает их обратно. Данные не удаляются ни при каком исходе: `docker compose down -v`
# тут нет и быть не может.
#
# Обновление перезапускает SFU, поэтому идущие звонки оборвутся. Это нормально: разговор
# начнут заново. Кому это дорого — `--keep-calls`, он пропустит всё, что трогает медиа,
# и скажет, что осталось доделать.
# -E: ловушка отката должна срабатывать и внутри функций, иначе неудачный перезапуск
# молча оставит сервер наполовину обновлённым.
set -Eeuo pipefail

CHECK=0 ASSUME_YES=0 FORCE=0 KEEP_CALLS=0
NODE_IMAGE="node:22-alpine"

die() { printf '\n\033[31mОшибка:\033[0m %s\n' "$*" >&2; exit 1; }
step() { printf '\n\033[1;36m==>\033[0m \033[1m%s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    \033[33m%s\033[0m\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    --force) FORCE=1; shift ;;
    --keep-calls) KEEP_CALLS=1; shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \?//'; exit 0 ;;
    *) die "Неизвестный параметр: $1" ;;
  esac
done

[[ -f compose.yaml ]] || die "Запускайте из каталога ModernStreamingSystem."
[[ -f .env ]] || die "Здесь нет .env — сервер ещё не установлен. Сначала ./setup.sh"
command -v git >/dev/null || die "Нужен git."
git rev-parse --git-dir >/dev/null 2>&1 || die "Это не git-репозиторий: обновлять нечего."
docker compose version >/dev/null 2>&1 || die "Нужен Docker с Compose v2. Возможно, нужен sudo."

step "Смотрим, что изменилось"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
REMOTE="$(git config "branch.$BRANCH.remote" || echo origin)"
git fetch --quiet "$REMOTE" "$BRANCH" || die "Не удалось получить обновления от $REMOTE."
BEFORE="$(git rev-parse HEAD)"
TARGET="$(git rev-parse FETCH_HEAD)"
note "Ветка $BRANCH, установлено ${BEFORE:0:7}"

if [[ "$BEFORE" == "$TARGET" ]]; then
  note "Это последняя версия."
  (( FORCE || CHECK )) || exit 0
else
  note "Доступно ${TARGET:0:7} — на $(git rev-list --count "$BEFORE..$TARGET") коммит(ов) вперёд:"
  # Не `| head`: при pipefail git, которому закрыли трубу, падает с SIGPIPE (141), и set -e
  # обрывал обновление на этом месте, как только коммитов набиралось больше пятнадцати.
  git --no-pager log --oneline --no-decorate -n 15 "$BEFORE..$TARGET" | sed 's/^/      /'
fi

# Что затронуто. Пересобирать службу, исходники которой не менялись, незачем.
CHANGED="$(git diff --name-only "$BEFORE" "$TARGET" 2>/dev/null || true)"
touched() { grep -Eq "$1" <<<"$CHANGED"; }
REBUILD=()
if (( FORCE )); then
  REBUILD=(insight gateway core services sniffer)
else
  # Служба аналитики (R239) — первой: ядро шлёт ей факты, и к его запуску она уже слушает.
  touched '^(rust/|infra/Dockerfile\.insight)' && REBUILD+=(insight)
  touched '^(web/|infra/Dockerfile\.web|infra/Caddyfile)' && REBUILD+=(gateway)
  touched '^(server/|pom\.xml|infra/Dockerfile\.server)' && REBUILD+=(core)
  # Плеер страниц кинозала собирается из services/ (охраняемый выход у него общий со службой).
  touched '^services/' && REBUILD+=(services sniffer)
fi
# `livekit-config.mjs` — тоже генератор (конфигурация SFU, с 06.12.2026 — и порты медиа по ядрам): без него в списке
# его правка до установленного сервера не доезжала.
REGENERATE=0; touched '^scripts/(configure|edge-config|livekit-config|turn-guard)\.mjs' && REGENERATE=1
# Стена сети плеера страниц: скрипт и его единицы systemd. Скрипт единицы зовут по пути, и его правка доходит
# сама, а вот файлы единиц (и новая единица — таймер) лежат копией в /etc/systemd/system, и раньше их ставили,
# только если стены не было вовсе: правка единицы до работающего сервера не доезжала никогда. `--install`
# повторяем — переписывает единицы своими файлами и ставит стену заново, — поэтому правка любого из них — повод
# поставить заново.
WALL=0; touched '^infra/(cord-sniffer-|sniffer-firewall\.sh)' && WALL=1
(( FORCE )) && WALL=1
# compose.yaml: пересоздаётся ровно то, у чего поменялась конфигурация. Меряем тем же хешем, по которому
# compose сам решает, пересоздавать ли контейнер (`config --hash '*'`), — до и после, у каждой службы.
# Медиа и базы (INFRA_SERVICES) идут прежним путём — с обрывом звонков, если поменялись они сами; свои
# службы — `up -d --no-deps` по одной (сборка — у тех, у кого она есть; `volume-init` — только пересоздание,
# раньше его изменения доезжали вместе с перезапуском баз). Посчитать не вышло — как раньше: всё сразу.
#
# ЧЕГО ХЕШ НЕ ВИДИТ: блок `build:` (context, dockerfile, target, args). Правка только его — без правки
# исходников службы — пересборку сама не вызовет; обычно вместе с ним меняются и исходники (services/, web/,
# server/, infra/Dockerfile.*), и тогда служба пересобирается по ним. Если нет — руками:
# `docker compose build <служба> && docker compose up -d --no-deps <служба>` (или `./update.sh --force`,
# но он пересобирает всё и перезапускает SFU).
INFRA_SERVICES=' edge livekit postgres redis tusd '
APP_BUILT=' gateway core services sniffer insight '
config_hashes() {
  git show "$1:compose.yaml" 2>/dev/null \
    | docker compose -f - --project-directory . config --hash '*' 2>/dev/null
}
INFRA=0
RECREATE=()
if touched '^compose\.yaml$'; then
  before_hash="$(config_hashes "$BEFORE" || true)"
  after_hash="$(config_hashes "$TARGET" || true)"
  if [[ -z "$before_hash" || -z "$after_hash" ]]; then
    warn "Не удалось сравнить compose.yaml по службам — обновляется всё, как раньше."
    changed_services="edge livekit postgres redis tusd insight gateway core services sniffer volume-init"
  else
    # Строки «служба хеш», которых не было до: изменённые и новые службы. Убранные — не трогаются.
    changed_services="$(comm -13 <(sort <<<"$before_hash") <(sort <<<"$after_hash") | awk '{print $1}')"
  fi
  for service in $changed_services; do
    if [[ "$INFRA_SERVICES" == *" $service "* ]]; then
      INFRA=1
    elif [[ "$APP_BUILT" == *" $service "* ]]; then
      [[ " ${REBUILD[*]} " == *" $service "* ]] || REBUILD+=("$service")
    else
      RECREATE+=("$service")
    fi
  done
fi
(( FORCE )) && INFRA=1

# Профиль monitoring (E10-B): его настройки — файлы (infra/monitoring/, infra/generated/alertmanager.yml), и
# хеш compose их правку не видит — такие службы пересоздаются здесь. Профиль выключен — не трогается ничего:
# названная по имени служба профиля запустилась бы и без него.
MONITORING_SERVICES=()
if grep -q '^COMPOSE_PROFILES=.*monitoring' .env 2>/dev/null; then
  if touched '^infra/monitoring/' || (( REGENERATE || FORCE )); then
    MONITORING_SERVICES=(victoriametrics vmalert alertmanager grafana gatus)
  fi
fi

if (( ${#REBUILD[@]} )); then note "Пересобрать: ${REBUILD[*]}"; else note "Пересобирать нечего."; fi
(( ${#MONITORING_SERVICES[@]} )) && note "Перечитать настройки мониторинга: ${MONITORING_SERVICES[*]}"
(( ${#RECREATE[@]} )) && note "Пересоздать по новой конфигурации: ${RECREATE[*]}"
(( REGENERATE )) && note "Перевыпустить конфигурацию: да (генератор изменился)"
(( WALL )) && note "Поставить заново стену сети плеера страниц: да (скрипт или единицы изменились)"
(( INFRA )) && note "Обновить образы БД/SFU/tusd: да"

# Медиа трогается, если меняли конфигурацию SFU или его образ.
RESTART_MEDIA=0
(( REGENERATE || INFRA )) && RESTART_MEDIA=1
if (( RESTART_MEDIA )); then
  if (( KEEP_CALLS )); then
    warn "Идущие звонки сохраняются, поэтому SFU и edge останутся прежними."
    warn "Их часть обновления придётся доделать отдельно — скрипт напомнит в конце."
  else
    warn "SFU будет перезапущен: идущие звонки оборвутся. Разговор начнут заново."
  fi
fi

# Генератор конфигурации — своим node или в контейнере. Аргументы передаются как есть.
configure() {
  if command -v node >/dev/null; then
    node scripts/configure.mjs "$@"
  else
    docker run --rm -v "$PWD:/w" -w /w "$NODE_IMAGE" \
      sh -c 'apk add --no-cache openssl >/dev/null && node scripts/configure.mjs "$@"' configure "$@"
  fi
}

# Имена topology.json против .env (ревью R200 §8.6). Перевыпуск без имён берёт их из topology.json и
# переписывает ими адресные ключи .env, edge.json и livekit.json: .env, поправленный руками (meet → cord.online),
# вернулся бы к прежним именам, и сервер ушёл бы со своего имени. `--refresh --check` ничего не пишет и печатает
# готовую команду, которая выровняет topology.json по .env; разошлось — обновление с перевыпуском не начинается.
TOPOLOGY_DRIFT=0
if (( CHECK || (REGENERATE && ! KEEP_CALLS) )); then
  if plan="$(configure --refresh --check 2>&1)"; then
    (( CHECK )) && sed 's/^/    /' <<<"$plan"
  else
    TOPOLOGY_DRIFT=1
    warn "Перевыпуск конфигурации так, как он есть, не пройдёт:"
    sed 's/^/      /' <<<"$plan"
  fi
fi

if (( CHECK )); then
  note "Это была проверка: ничего не изменено."
  exit 0
fi
if (( TOPOLOGY_DRIFT )); then
  die "Обновлению нужен перевыпуск конфигурации, а он сейчас переписал бы адреса (выше). Выровняйте topology.json командой из подсказки и запустите ./update.sh снова. Ничего не изменено."
fi

NOTHING_TO_DO=0
(( ! ${#REBUILD[@]} )) && (( ! ${#RECREATE[@]} )) && (( ! REGENERATE )) && (( ! INFRA )) && (( ! WALL )) \
  && (( ! ${#MONITORING_SERVICES[@]} )) && NOTHING_TO_DO=1

# Стену сети плеера страниц проверяет iptables, а ставит systemd — это root. Без root проверка «не прошла» бы,
# и работающий плеер страниц остановился бы зря, — поэтому отказ сразу, пока ничего не тронуто.
if (( ! NOTHING_TO_DO )) && (( EUID != 0 )) \
  && [[ WALL -eq 1 || " ${REBUILD[*]} " == *" sniffer "* || -n "$(docker compose ps -q sniffer 2>/dev/null)" ]]; then
  die "Плеер страниц работает только за стеной сети, а её проверяет iptables и ставит systemd — нужен root: sudo ./update.sh. Ничего не изменено."
fi

if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  warn "В отслеживаемых файлах есть свои правки:"
  git status --short --untracked-files=no | sed 's/^/      /'
  warn "Слияние может не пройти. Сохранить их: git stash"
  (( ASSUME_YES )) || { read -rp "    Продолжить? [y/N] " answer; [[ "$answer" == [yY] ]] || exit 1; }
fi

# Идущие встречи: сборка на той же машине, что и SFU, душит звонки, а перезапуск их обрывает. Человеку —
# список перед вопросом; cron (`--yes`) откладывает обновление до следующего раза, если не `--force`.
CALLS=0
if (( ! NOTHING_TO_DO )) && [[ -x backlog/bin/active-meetings.sh ]]; then
  meetings="$(backlog/bin/active-meetings.sh 2>&1)" && CALLS=0 || CALLS=$?
  if (( CALLS == 1 )); then
    warn "Сейчас идут встречи — сборка их замедлит, перезапуск оборвёт (--keep-calls оставит SFU):"
    sed 's/^/      /' <<<"$meetings"
    if (( ASSUME_YES && ! FORCE )); then
      note "Отложено до следующего запуска: идут встречи. Обновить всё равно — --force."
      exit 75
    fi
  fi
fi

if (( ! ASSUME_YES )) && (( ! NOTHING_TO_DO )); then
  read -rp $'\n    Обновить? [y/N] ' answer
  [[ "$answer" == [yY] ]] || { note "Отменено."; exit 1; }
fi

if [[ "$BEFORE" != "$TARGET" ]]; then
  step "Забираем изменения"
  git merge --ff-only "$TARGET" >/dev/null \
    || die "Ветка разошлась с $REMOTE. Разберитесь вручную: git status"
  note "Теперь $(git rev-parse --short HEAD)"
fi
if (( NOTHING_TO_DO )); then
  note "Изменились только документы или тесты — перезапускать нечего."
  exit 0
fi

# Метки для отката ставятся ДО сборки: после неё :latest указывает уже на новое.
ROLLBACK_TAG="cord-rollback-$(date +%Y%m%d-%H%M%S)"
TAGGED=()
if (( ${#REBUILD[@]} )); then
  step "Помечаем нынешние образы на случай отката"
  for service in "${REBUILD[@]}"; do
    image="$(docker compose images -q "$service" 2>/dev/null | head -1 || true)"
    if [[ -n "$image" ]]; then
      docker tag "$image" "$ROLLBACK_TAG-$service:latest"
      TAGGED+=("$service")
      note "$service → $ROLLBACK_TAG-$service"
    fi
  done
  # Прежние наборы отката здесь и заканчиваются. Откат — это «вернуть то, что работало
  # минуту назад», и такой набор ровно один: тот, что мы только что пометили. Всё, что
  # осталось от прошлых обновлений, с этого момента не откат, а полтора гигабайта на
  # каждое. Раньше здесь печаталось «удалите, когда убедитесь, что всё в порядке» — и не
  # удалял никто: к следующему дню про это забывают, а девять таких наборов съели 6 ГБ.
  for image in $(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep '^cord-rollback-' | grep -v "^$ROLLBACK_TAG-"); do
    docker rmi "$image" >/dev/null 2>&1 && note "убран прежний откат: $image"
  done
fi

rollback() {
  printf '\n\033[31m==>\033[0m \033[1mВозвращаем прежние образы\033[0m\n'
  for service in "${TAGGED[@]}"; do
    docker tag "$ROLLBACK_TAG-$service:latest" "modern-streaming-$service:latest" || true
    # Плеер страниц и при откате запускается только за стеной сети.
    if [[ "$service" == sniffer ]] && ! bash infra/sniffer-firewall.sh check >/dev/null 2>&1; then
      warn "sniffer: образ возвращён, но стены сети нет — не запускается"
      continue
    fi
    docker compose up -d --no-deps "$service" || true
    note "$service возвращён"
  done
  warn "Сервер работает на прежних образах. Код уже обновлён;"
  warn "откатить и его: git reset --hard $BEFORE"
}

ENV_RETARGETED=0
if (( REGENERATE )) && (( ! KEEP_CALLS )); then
  step "Перевыпускаем конфигурацию"
  # Секреты генератор не трогает: живые сессии переживают обновление. Адресные ключи `.env` (имена, режим,
  # порты, PUBLIC_URL, LIVEKIT_URL) он переписывает по топологии (R200 §8.6) — если они разошлись; имена, которые
  # разошлись с .env, проверка выше сюда не пустила. Соседние сайты на том же 443 записаны только в
  # infra/generated/topology.json — без него генератор откажется работать и скажет, чего ему не хватает.
  # Молча портить чужой сайт нельзя.
  BACKUP="infra/generated.before-$(date +%Y%m%d-%H%M%S)"
  cp -a infra/generated "$BACKUP"
  cp -p .env "$BACKUP/env.before"
  configure --refresh || die "Не удалось перевыпустить конфигурацию."
  note "Прежние конфиги рядом: $BACKUP"
  # Порты медиа SFU — по ядрам машины (06.12.2026): новый livekit.json может слушать больше UDP-портов, чем открыто.
  # Закрытый порт — соединения, которым SFU его выдал, остаются без UDP. Открыть до перезапуска SFU; без root или без
  # ufw — напомнить (брандмауэр хостинга — руками).
  SFU_UDP="$(grep -m1 -oE '"udp_port": *"?[0-9]+(-[0-9]+)?' infra/generated/livekit.json | grep -oE '[0-9]+(-[0-9]+)?$' | tr - :)" || true
  if [[ -n "$SFU_UDP" ]]; then
    if (( EUID == 0 )) && command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
      ufw allow "$SFU_UDP/udp" >/dev/null && note "ufw: порты медиа SFU $SFU_UDP/udp открыты"
    else
      warn "Порты медиа SFU — UDP $SFU_UDP: откройте их в брандмауэре (ufw allow $SFU_UDP/udp) и у хостинга."
    fi
  fi
  if ! cmp -s .env "$BACKUP/env.before"; then
    ENV_RETARGETED=1
    note ".env перенацелен (прежний — $BACKUP/env.before): core, gateway и services будут пересозданы"
  fi
fi

# Базы адресов службы аналитики (страна, сеть): нет их — скачать сейчас. Не вышло — служба работает без них,
# страна и сеть будут «неизвестно» (infra/geo/README.md); обновление из-за этого не останавливается.
if [[ " ${REBUILD[*]} " == *" insight "* ]] && [[ ! -s "${GEO_DIR:-.local/geo}/dbip-country-lite.mmdb" ]]; then
  step "Базы адресов для аналитики"
  bash infra/geo/update.sh >/dev/null 2>&1 && note "скачаны в ${GEO_DIR:-.local/geo}" \
    || warn "Не скачались — позже: bash infra/geo/update.sh"
fi

if (( ${#REBUILD[@]} )); then
  step "Собираем: ${REBUILD[*]}"
  note "Сборка services и sniffer идёт 5–10 минут в первый раз; дальше слои берутся из кэша."
  CORD_BUILD="$(git rev-parse --short HEAD)" docker compose build "${REBUILD[@]}" \
    || { warn "Сборка не удалась. Работающий сервер не тронут."; exit 1; }
fi

if (( INFRA )) && (( ! KEEP_CALLS )); then
  step "Обновляем образы инфраструктуры"
  docker compose pull --quiet postgres redis livekit tusd edge || true
fi

# Плеер страниц открывает чужие страницы в браузере без его песочницы: работает он только за стеной сети
# (`infra/sniffer-firewall.sh`). Её нет (правила сняли, единица не поставилась) или изменились сам скрипт стены
# и её единицы (WALL) — ставим заново; не вышло — остальное обновляется, а плеер страниц останавливается и не
# запускается.
if (( WALL )) || [[ " ${REBUILD[*]} " == *" sniffer "* || -n "$(docker compose ps -q sniffer 2>/dev/null)" ]]; then
  step "Стена сети плеера страниц"
  if (( WALL )) || ! systemctl is-enabled cord-sniffer-firewall.service >/dev/null 2>&1 \
    || ! systemctl is-enabled cord-sniffer-wall.timer >/dev/null 2>&1; then
    bash infra/sniffer-firewall.sh --install || true
  fi
  if ! bash infra/sniffer-firewall.sh check >/dev/null 2>&1; then
    bash infra/sniffer-firewall.sh apply >/dev/null 2>&1 || true
  fi
  if bash infra/sniffer-firewall.sh check >/dev/null 2>&1; then
    note "на месте (sudo bash infra/sniffer-firewall.sh check)"
  else
    warn "Стены нет — плеер страниц остановлен и не запускается. Поставить: sudo bash infra/sniffer-firewall.sh --install"
    kept=()
    for service in "${REBUILD[@]}"; do [[ "$service" == sniffer ]] || kept+=("$service"); done
    REBUILD=("${kept[@]}")
    # И откат его не поднимет: без стены прежний образ не лучше нового.
    kept=()
    for service in "${TAGGED[@]}"; do [[ "$service" == sniffer ]] || kept+=("$service"); done
    TAGGED=("${kept[@]}")
    docker compose stop sniffer >/dev/null 2>&1 || true
  fi
fi

step "Перезапускаем"
trap 'rollback; exit 1' ERR
# Одноразовые службы (`volume-init`) — первыми, и дождаться, пока доделают: остальные ждут того, что они
# делают с томами (раньше их так же дожидался `depends_on` при перезапуске баз). Код не 0 — откат.
ONESHOT_SERVICES=' volume-init '
for service in "${RECREATE[@]}"; do
  docker compose up -d --no-deps "$service"
  if [[ "$ONESHOT_SERVICES" == *" $service "* ]]; then
    docker compose wait "$service" >/dev/null
  fi
  note "$service"
done
for service in "${REBUILD[@]}"; do
  docker compose up -d --no-deps "$service"
  note "$service"
done
if (( ENV_RETARGETED )); then
  # .env читают при старте контейнера core, gateway и services (и probe мониторинга): перевыпуск переписал в нём
  # адреса, и без пересоздания они так и остались бы с прежними PUBLIC_URL и LIVEKIT_URL — Origin, адрес SFU.
  # Пересобранные уже пересозданы выше; базы адресов из .env не читают и не трогаются.
  for service in core gateway services probe; do
    [[ " ${REBUILD[*]} " == *" $service "* ]] && continue
    [[ "$service" == probe && -z "$(docker compose ps -q probe 2>/dev/null)" ]] && continue
    docker compose up -d --no-deps --force-recreate "$service"
    note "$service (новый .env)"
  done
fi
if (( ${#MONITORING_SERVICES[@]} )); then
  docker compose up -d --no-deps --force-recreate "${MONITORING_SERVICES[@]}"
  note "мониторинг: ${MONITORING_SERVICES[*]}"
fi
if (( RESTART_MEDIA )) && (( ! KEEP_CALLS )); then
  # Конфигурацию читают edge и SFU при старте; без пересоздания новые файлы не увидит никто.
  docker compose up -d --force-recreate edge livekit
  note "edge, livekit"
fi
if (( INFRA )) && (( ! KEEP_CALLS )); then
  docker compose up -d postgres redis tusd
  note "postgres, redis, tusd"
fi
trap - ERR

step "Проверяем"
deadline=$((SECONDS + 120))
healthy=0
while (( SECONDS < deadline )); do
  state="$(docker compose ps --format '{{.Service}} {{.Health}} {{.State}}' 2>/dev/null || true)"
  if ! grep -Eq 'unhealthy|restarting|exited' <<<"$state" && grep -q '^core .*healthy' <<<"$state"; then
    healthy=1; break
  fi
  sleep 3
done
docker compose ps --format 'table {{.Service}}\t{{.Status}}'
if (( ! healthy )); then
  warn "Службы не пришли в порядок за две минуты."
  rollback
  exit 1
fi

ORIGIN="$(sed -n 's/^PUBLIC_URL=//p' .env | head -1)"
if [[ -n "$ORIGIN" ]]; then
  # --insecure: в режиме без домена сертификат самоподписанный, и это не ошибка.
  # gateway пересоздан за мгновение до этого и ещё не слушает порт: один запрос получал 000
  # и откатывал исправную версию. Ждём ответа до 30 секунд. Без -f: curl сам пишет 000 при
  # обрыве, а с -f и `|| echo` код склеивался в «000000».
  deadline=$((SECONDS + 30))
  while :; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 --insecure "$ORIGIN" 2>/dev/null || true)"
    if [[ "$code" == 200 ]] || (( SECONDS >= deadline )); then break; fi
    sleep 2
  done
  if [[ "$code" == 200 ]]; then
    note "$ORIGIN отвечает 200"
  else
    warn "$ORIGIN ответил $code. Журнал: docker compose logs --tail 50 gateway core"
    rollback
    exit 1
  fi
fi

# Где SFU слушает медиа (Р-182): перевыпуск и перезапуск выше это меняют, а здоровье служб и адрес сервера отвечают
# исправно и без единого сокета медиа. Обновление из-за этого не откатывается: прежние образы сокетов не вернут.
if (( RESTART_MEDIA )) && (( ! KEEP_CALLS )); then
  SOCKETS="$(node scripts/sfu-sockets.mjs --wait=30 2>/dev/null)" || true
  case "$SOCKETS" in
    PASS*) note "$SOCKETS" ;;
    FAIL*|'SKIP (no-sfu)'*)
      warn "$SOCKETS"
      warn "Пока так, медиа у людей не идёт или идёт в обход. Что делать — docs/RELEASE.md, «Конфигурация SFU»." ;;
    *) note "Сокеты медиа SFU не проверены: ${SOCKETS:-нужен Node 20+ на хосте — node scripts/sfu-sockets.mjs}" ;;
  esac
fi

# Суточная уборка появилась позже самого сервера, и на машинах, поставленных до неё,
# `setup.sh` больше не запускают. Обновление — единственное место, где о ней можно
# вспомнить за хозяина; уже стоящий таймер `--install` просто перезаписывает своими же
# файлами, поэтому проверять «а не стоит ли он уже» незачем.
if ! systemctl is-enabled cord-tidy.timer >/dev/null 2>&1; then
  step "Ставим суточную уборку диска"
  bash infra/tidy.sh --install || warn "Не удалось. Поставить руками: sudo bash infra/tidy.sh --install"
fi
# Стена сети плеера страниц появилась позже самого сервера — так же, как уборка; её таймер — ещё позже.
if ! systemctl is-enabled cord-sniffer-firewall.service >/dev/null 2>&1 \
  || ! systemctl is-enabled cord-sniffer-wall.timer >/dev/null 2>&1; then
  step "Ставим стену сети плеера страниц"
  bash infra/sniffer-firewall.sh --install \
    || warn "Не удалось. Поставить руками: sudo bash infra/sniffer-firewall.sh --install"
fi
# Буфер приёма UDP у SFU (`infra/host`) — из тех же, что появились позже сервера: на машинах,
# поставленных до нагрузочной правки, его применяет обновление. Идемпотентно — перезаписывает
# своим же файлом. Нужен root (sysctl --system). SFU возьмёт буфер только после перезапуска.
if [[ -f infra/host/99-cord-livekit-udp.conf ]] \
  && ! diff -q infra/host/99-cord-livekit-udp.conf /etc/sysctl.d/99-cord-livekit-udp.conf >/dev/null 2>&1; then
  step "Буфер приёма UDP для SFU"
  if (( EUID == 0 )) \
    && install -m 0644 infra/host/99-cord-livekit-udp.conf /etc/sysctl.d/99-cord-livekit-udp.conf \
    && sysctl --system >/dev/null 2>&1; then
    note "rmem_max=16 МБ применён; SFU возьмёт буфер после перезапуска: docker compose restart livekit"
  else
    warn "Не удалось (нужен root). Руками: sudo install -m0644 infra/host/99-cord-livekit-udp.conf /etc/sysctl.d/ && sudo sysctl --system"
  fi
fi

step "Готово"
note "Версия: $(git rev-parse --short HEAD)"
if (( ${#TAGGED[@]} )); then
  note "Образы для отката: $ROLLBACK_TAG-*"
  note "Прежние наборы уже убраны; этот уйдёт при следующем обновлении или суточной уборке."
fi
if (( KEEP_CALLS )) && (( RESTART_MEDIA )); then
  warn "Осталось доделать, когда в комнатах никого не будет:"
  warn "  ./update.sh --force            (перевыпустит конфигурацию и обновит SFU)"
fi
note "Клиенты Windows обновятся сами; вкладка в браузере подхватит новое при перезагрузке."
