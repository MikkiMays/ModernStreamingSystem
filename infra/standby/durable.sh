#!/usr/bin/env bash
#
# Cord — долгая копия: из полного дампа базы — дамп без содержимого встреч (Р-205).
#
#   bash infra/standby/durable.sh <полный дамп> <куда положить>
#
# Зовёт её `pull.sh`, раз в сутки. Сама она ни продукта, ни каталога копии не знает: файл на входе, файл на выходе.
#
# ЗАЧЕМ. Полный дамп нужен, чтобы поднять продукт сразу после смерти машины, и живёт часы. Ошибку в данных замечают
# позже, через дни, — для неё нужны профили, избранное, аналитика и журналы, а не то, что люди сказали: содержимое по
# слову владельца (09.11.2026, `docs/architecture/data-retention.md`) живёт не дольше суток, и в копиях — тоже.
#
# КАК. Полный дамп разворачивается в одноразовой базе: в памяти, без сети, с диска хоста ей не видно ничего. Там
# каждая таблица сверяется с описью ниже, содержимое убирается, и снимается новый дамп. Поэтому продукт ради долгой
# копии не работает ни секунды, все таблицы в ней — из одного мгновения, а полный дамп заодно раз в сутки проверен
# настоящим восстановлением.
#
# ЧЕГО НЕТ В ОПИСИ, ТО НЕ УНОСИТСЯ. Новая таблица или новый столбец из миграции — отказ с именем, а не тихая копия:
# решить, метаданные это или содержимое, должен человек. В CI об этом говорит `durable-test.sh`: он собирает базу из
# самих миграций.
set -euo pipefail
umask 077

PG_IMAGE="${CORD_STANDBY_PG_IMAGE:-postgres:18.3-alpine}"
NAME="standby-durable-$$"

# ОПИСЬ: таблица | что с ней | столбцы | почему.
#   keep — целиком: метаданные или то, что по своему сроку живёт дольше суток;
#   cut  — строка остаётся, содержимое из неё убирается (как — в `scrub` ниже);
#   drop — без строк: содержимое или то, что и так живёт не дольше суток.
# Срок и вид каждой таблицы — `docs/architecture/data-retention.md`. Таблицы, которой в базе ещё нет, никто не ждёт.
TABLES='
public.flyway_schema_history | keep | installed_rank version description type script checksum installed_by installed_on execution_time success | учёт миграций: без него ядро не запустится
public.system_lock | keep | id | замок ядра, одна строка: без неё ядро не создаст встречу
public.rooms | cut | id state updated_at room_code last_seen_at place_founded e2ee | на встречу ссылаются избранное и личности; из записи остаются сведения о встрече и участниках
public.favorites | keep | profile_hash room_id member_id saved_at sort_order group_id pinned alias | избранное устройства
public.favorite_groups | keep | profile_hash id title sort_order created_at | группы избранного
public.room_identities | keep | identity_hash room_id member_id linked_at entered_at | личность Telegram и её место во встрече
public.meeting_participants | keep | id room_id room_code title participant_id display_name profile_hash ip client os door media_node joined_at left_at | журнал участников, год
public.meeting_stats | keep | room_id started_at ended_at end_reason peak_humans unique_devices human_seconds humans_now humans_since integrations messages expires_at quality_reports quality_seconds lossy_seconds rtt_ms_sum rtt_reports rtt_ms_max loss_permille_sum loss_reports jitter_ms_sum jitter_reports bitrate_kbps_sum bitrate_reports freezes freeze_seconds relay_reports codecs | итоги встреч, год; messages — счёт, а не слова
public.audit_events | keep | id happened_at expires_at action outcome code room_id room_code target_id actor_kind actor_id actor_name ip_hash profile_hash details ip | журнал действий, год
public.activity_daily | keep | day_utc meetings human_seconds peak_humans joins join_failures unique_devices expires_at | итоги дня, числа
public.blocks | keep | id kind subject reason created_at expires_at created_by lifted_at | блокировки
public.maintenance_windows | keep | id kind starts_at ends_at expires_at reason created_at started_at closed_at closed_how | технические работы
public.support_tickets | cut | id created_at topic message contact diagnostics status status_at notified_at from_key issues assignee priority tags first_response_at resolved_at archived_at paused_ms content_cleared_at | обращение — метаданные; его текст и диагностика — содержимое
public.support_notes | cut | id ticket_id created_at author kind text | смена статуса, назначения и меток — метаданные; заметка и ответ — содержимое
public.messages | drop | * | чат
public.room_events | drop | * | лента встречи: в ней те же сообщения, карточки и приглашения
public.e2ee_cards | drop | * | карточки шифрованной встречи: живут до её конца
public.attachments | drop | * | файлы чата: их имена — содержимое, сутки
public.room_boards | drop | * | доска
public.room_board_files | drop | * | картинки доски
public.command_receipts | drop | * | ответы команд для повтора: в них пропуска и ссылки, сутки
insight._sqlx_migrations | keep | version description installed_on success checksum execution_time | учёт миграций аналитики
insight.an_persons | keep | id merged_into first_at first_day first_call_day first_peer_at last_day landing source utm_source utm_medium utm_campaign client os country | аналитика: псевдонимы, 400 дней
insight.an_devices | keep | id person_id client os browser class fp fp_strength link created_at last_at cookie_at net asn country tz | то же
insight.an_profiles | keep | profile device_id created_at | то же
insight.an_sessions | keep | sid person_id device_id started_at last_at day client version os browser class country asn net vpn landing source utm_source utm_medium utm_campaign human reason via step errors | то же, 90 дней
insight.an_events | keep | at day sid person_id name room props | то же, 90 дней: машинные поля, без слов человека (`contracts/insight.md`)
insight.an_person_days | keep | person_id day sessions joins talk_s together_s with_peer confirmed cinema_s music_s game_s board_s mic_s cam_s screen_s errors error_sessions vpn_sessions invites | то же
insight.an_meetings | keep | id room node opened_at day closed_at creator peak joins person_s together_s mic_s cam_s screen_s bytes_up bytes_down summaries relay loss_sum rtt_sum freezes reconnects moves close_reason | то же
insight.an_calls | keep | id at day room person_id sid client os browser class country asn net vpn seconds path codec publish_codec rtt_ms loss jitter_ms bitrate_kbps freezes freeze_s lossy_s freezes_camera freezes_screen freezes_cinema freeze_le_300 freeze_le_1s freeze_le_3s freeze_gt_3s pauses pause_s retries_recovered retries_unchanged retries_skipped | то же
insight.an_integration_runs | keep | run room kind variant opener opened_at day closed_at peak person_s bytes stream_s errors stalls stall_ms close_reason | то же: вид и площадка, а не что смотрели
insight.an_integration_days | keep | day kind variant person_id seconds stalls stall_ms | то же
insight.an_errors | keep | key code scope version source cause first_at last_at count sessions persons sample | то же: образец — машинный текст
insight.an_error_days | keep | key day client os browser version node count sessions | то же
insight.an_error_people | keep | key day person_id count | то же
insight.an_traffic_days | keep | day class bot client os country net visits | то же
insight.an_counts | keep | day metric a b n | то же
insight.an_fact_ids | drop | * | от повтора пачки: несколько дней, новой базе не нужны
insight.an_proofs | drop | * | ответы «не робот»: до срока задачи
telegram.schema_migrations | keep | version applied_at | учёт миграций службы Telegram
telegram.bot_state | keep | key value updated_at | состояние бота: смещение опроса, номера карточек и эмодзи
telegram.people | cut | user_id first_name last_name username language_code created_at updated_at identity photo_checked_at identity_hash invisible cord_no | люди Telegram; отметка сверки фото снимается: самого фото в копии нет
telegram.chats | keep | id type title is_forum status bot_status can_pin can_manage_topics photo_file_unique_id added_by migrated_to left_at created_at updated_at | беседы: сообщений служба не хранит никогда
telegram.places | keep | id chat_id thread_id door_message_id door_pinned created_at gone_at door_hint door_lost door_title door_topic | места
telegram.topics | keep | chat_id thread_id name icon_color icon_custom_emoji_id closed created_at updated_at | темы бесед
telegram.bindings | keep | id place_id room_id method bound_by bound_at revoked_at revoke_reason title prior_title | привязки мест к встречам
telegram.visits | keep | user_id place_id first_at last_at member_at | кто открывал место
telegram.friends | keep | user_id friend_id first_at last_at | с кем человек был во встрече
telegram.revocations | keep | user_key before | отзыв сессий, 8 суток: без него отозванное снова действовало бы
telegram.passes | keep | id token_hash binding_id issued_by inviter issued_at expires_at identity key_hash claimed_at entered_at guest_name ended_at end_reason | гостевые пропуски, 30 суток после конца
telegram.web_sessions | keep | token_hash user_id created_at seen_at expires_at max_at | сессии сайта, до 180 суток
telegram.shelf | keep | user_id room_id saved_at entered_at pinned alias title code | полка аккаунта
telegram.media | drop | * | фото людей и бесед: содержимое; служба заберёт их у Telegram снова
telegram.handled_updates | drop | * | номера обработанных обновлений
telegram.bind_codes | drop | * | коды привязки, сутки
telegram.chat_choices | drop | * | выбор беседы, час
telegram.web_logins | drop | * | попытки входа, 10 минут
telegram.device_logins | drop | * | коды входа устройств, 10 минут
'

plan() { # таблица|что|столбцы — без причин и лишних пробелов
  sed -nE 's/^([a-z0-9_.]+) \| (keep|cut|drop) \| ([a-z0-9_ *]+) \| .+$/\1|\2|\3/p' <<<"$TABLES"
}

# Сверка описи с базой. Любое расхождение, от которого содержимое могло бы уехать молча, — ошибка с именами.
check() {
  printf '%s\n' 'CREATE TEMP TABLE plan(name text PRIMARY KEY, verdict text NOT NULL, columns text NOT NULL);' \
    "COPY plan FROM STDIN (DELIMITER '|');"
  plan
  printf '%s\n' '\.'
  cat <<'SQL'
CREATE TEMP VIEW held AS
  SELECT c.oid, format('%s.%s', n.nspname, c.relname) AS name
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  -- Разделы (`an_events_y2026m12`) описаны своей таблицей; виды данных не держат, материализованные — держат.
  WHERE c.relkind IN ('r', 'p', 'm', 'f') AND NOT c.relispartition AND c.relpersistence <> 't'
    AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\_%';
DO $$
DECLARE strange text;
BEGIN
  SELECT string_agg(name, ', ' ORDER BY name) INTO strange FROM held WHERE name NOT IN (SELECT name FROM plan);
  IF strange IS NOT NULL THEN RAISE EXCEPTION 'таблиц нет в описи durable.sh: %', strange; END IF;

  SELECT string_agg(h.name || '.' || a.attname, ', ' ORDER BY h.name, a.attnum) INTO strange
  FROM held h JOIN plan p USING (name) JOIN pg_attribute a ON a.attrelid = h.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE p.verdict <> 'drop' AND a.attname <> ALL (string_to_array(p.columns, ' '));
  IF strange IS NOT NULL THEN RAISE EXCEPTION 'столбцов нет в описи durable.sh: %', strange; END IF;

  -- Остающаяся таблица, что ссылается на пустую, не восстановилась бы.
  SELECT string_agg(k.name || ' → ' || d.name, ', ') INTO strange
  FROM pg_constraint f JOIN held k ON k.oid = f.conrelid JOIN held d ON d.oid = f.confrelid
    JOIN plan kp ON kp.name = k.name JOIN plan dp ON dp.name = d.name
  WHERE f.contype = 'f' AND kp.verdict <> 'drop' AND dp.verdict = 'drop';
  IF strange IS NOT NULL THEN RAISE EXCEPTION 'остающаяся таблица ссылается на пустую: %', strange; END IF;

  IF EXISTS (SELECT 1 FROM pg_largeobject_metadata) THEN
    RAISE EXCEPTION 'в базе большие объекты: в описи durable.sh их нет';
  END IF;
END $$;
SQL
}

# Содержимое из таблиц `cut`. Запись встречи (`rooms.state`) — перечнем того, что остаётся: поле, которого здесь нет,
# в копию не попадёт, и новое — тоже. Не остаются приглашения, кино, столы и итоги игр, доска, картинки участников.
scrub() {
  cat <<'SQL'
CREATE FUNCTION pg_temp.only(source json, keys text[]) RETURNS json LANGUAGE sql AS $$
  SELECT coalesce(json_object_agg(key, value ORDER BY place), '{}')
  FROM json_each(source) WITH ORDINALITY AS field(key, value, place) WHERE key = ANY (keys)
$$;
CREATE FUNCTION pg_temp.people(source json) RETURNS json LANGUAGE sql AS $$
  SELECT coalesce(json_object_agg(key, pg_temp.only(value, ARRAY[
      'id', 'name', 'via', 'invitedBy', 'secretHash', 'owner', 'service', 'approved', 'codeRequest', 'replacedBy',
      'status', 'generation', 'recoveryDeadline', 'clientReportedLoss', 'joinedAt', 'mediaSid', 'observedAt', 'atClose'
    ]) ORDER BY place), '{}')
  FROM json_each(source) WITH ORDINALITY AS field(key, value, place)
$$;
UPDATE rooms SET state = (
  SELECT json_object_agg(key, CASE key WHEN 'members' THEN pg_temp.people(value) ELSE value END ORDER BY place)
  FROM json_each(pg_temp.only(state::json, ARRAY[
      'id', 'title', 'code', 'createdAt', 'closedAt', 'emptySince', 'everConnected', 'startedAt', 'createdFrom',
      'createdBy', 'openedAt', 'endsAt', 'closedByServer', 'closedFor', 'closedWith', 'mediaNode', 'mediaMoves',
      'mediaMovedAt', 'mediaDrained', 'approvalRequired', 'integrationsAllowed', 'sequence', 'members', 'profiles',
      'placeLocked', 'pinnedAt'
    ])) WITH ORDINALITY AS field(key, value, place)
);
UPDATE support_tickets SET message = NULL, diagnostics = NULL;
UPDATE support_notes SET text = NULL WHERE kind NOT IN ('status', 'assign', 'priority', 'tags');
DO $$ BEGIN
  IF to_regclass('telegram.people') IS NOT NULL THEN UPDATE telegram.people SET photo_checked_at = NULL; END IF;
END $$;
SQL
}

# Последнее слово базы — какие таблицы обязаны быть в готовом дампе со своими строками.
remains() {
  echo "SELECT name FROM held JOIN plan USING (name) JOIN pg_class c ON c.oid = held.oid
    WHERE c.relkind = 'r' AND verdict <> 'drop' ORDER BY name;"
}

full="${1:-}" out="${2:-}"
[[ -s "$full" && -n "$out" && -d "$(dirname "$out")" ]] || { sed -n '3,5p' "$0" | sed 's/^# \?//' >&2; exit 2; }

tmp="$out.part"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -f "$tmp"; }
trap cleanup EXIT
db() { docker exec -i "$NAME" "$@"; }

# `timeout` — внутри контейнера: убитый насмерть скрипт не успел бы его убрать, и содержимое жило бы в памяти дальше.
docker run -d --rm --name "$NAME" --network none --tmpfs /var/lib/postgresql \
  -e POSTGRES_USER=streaming -e POSTGRES_DB=streaming -e POSTGRES_HOST_AUTH_METHOD=trust "$PG_IMAGE" \
  timeout 900 docker-entrypoint.sh postgres >/dev/null
# Первый запуск образа поднимает временный сервер и перезапускается: ждём конца инициализации (как `restore-check.sh`).
ready=0
for _ in $(seq 1 90); do
  if grep -q 'PostgreSQL init process complete' <<<"$(docker logs "$NAME" 2>&1)" &&
    db pg_isready -q -U streaming -d streaming; then ready=1; break; fi
  sleep 1
done
(( ready )) || { echo 'одноразовая база не поднялась' >&2; exit 1; }

# Ошибки — без подробностей: PostgreSQL приводит в них саму строку, а журнал таймера содержимого не держит.
db pg_restore --exit-on-error --no-owner -U streaming -d streaming <"$full" 2>/dev/null ||
  { echo "полный дамп не разворачивается; почему — bash infra/standby/restore-check.sh $full" >&2; exit 1; }
kept="$({ check; scrub; remains; } |
  db psql -qAt -v ON_ERROR_STOP=1 -v VERBOSITY=terse -v SHOW_CONTEXT=never --single-transaction -U streaming -d streaming -f -)"

empty=()
while IFS='|' read -r name verdict _; do
  [[ $verdict != drop ]] || empty+=("--exclude-table-data=$name")
done < <(plan)
# Без статистики планировщика: в ней лежат образцы значений столбцов.
db pg_dump -Fc --no-owner --no-statistics --no-large-objects "${empty[@]}" -U streaming -d streaming >"$tmp"

# Готовый дамп — по его же оглавлению: строки всех остающихся таблиц на месте, строк `drop` нет.
listing="$(db pg_restore -l <"$tmp")"
has() { grep -qF " TABLE DATA ${1/./ } " <<<"$listing"; }
[[ -n $kept ]] || { echo 'база не назвала ни одной остающейся таблицы' >&2; exit 1; }
while read -r name; do
  has "$name" || { echo "в долгой копии нет $name" >&2; exit 1; }
done <<<"$kept"
while IFS='|' read -r name verdict _; do
  [[ $verdict != drop ]] || ! has "$name" || { echo "в долгой копии есть строки $name" >&2; exit 1; }
done < <(plan)
mv "$tmp" "$out"
