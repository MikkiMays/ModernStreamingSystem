#!/usr/bin/env bash
#
# Cord — проверка долгой копии (`infra/standby/durable.sh`, Р-205) на настоящем PostgreSQL. Нужен Docker.
#
#   bash infra/standby/durable-test.sh
#
# База собирается из самих миграций — ядра, аналитики и службы Telegram, — поэтому новая таблица или столбец, о которых
# опись `durable.sh` не знает, валит эту проверку в CI, а не долгую копию на сервере.
#
# В таблицы кладутся меченые слова: сообщение, имя файла, приглашение, доска, фото, обращение. Полный дамп обязан их
# содержать (иначе поиск слеп), долгий — ни одного; избранное, личности, журналы и аналитика в нём — на месте.
# База — в контейнере без сети, в памяти. Выход 0 — все случаи сошлись.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(cd "$(mktemp -d)" && pwd -P)
image=${CORD_STANDBY_PG_IMAGE:-postgres:18.3-alpine}
name=standby-durable-test-$$
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

results=()
fails=0
pass() { results+=("  PASS  $1"); }
fail() { results+=("  FAIL  $1 — $2"); fails=$((fails + 1)); }
expect() { if [[ $2 == "$3" ]]; then pass "$1"; else fail "$1" "получено «$2», ждали «$3»"; fi; }

pg() { docker exec -i "$name" "$@"; }
sql() { local db=$1; shift; pg psql -qAt -v ON_ERROR_STOP=1 -U streaming -d "$db" "$@"; }
dump() { pg pg_dump -Fc -U streaming "$1" >"$2"; }
# durable <полный> <долгий> — вывод в $out, код в $rc.
durable() { rc=0; out=$(bash "$here/durable.sh" "$1" "$2" 2>&1) || rc=$?; }

docker run -d --name "$name" --network none --tmpfs /var/lib/postgresql -e POSTGRES_USER=streaming \
  -e POSTGRES_DB=streaming -e POSTGRES_HOST_AUTH_METHOD=trust "$image" >/dev/null
ready=0
for _ in $(seq 1 90); do
  if grep -q 'PostgreSQL init process complete' <<<"$(docker logs "$name" 2>&1)" &&
    pg pg_isready -q -U streaming -d streaming; then ready=1; break; fi
  sleep 1
done
((ready)) || { echo 'база проверки не поднялась' >&2; exit 1; }

# ── Схемы — миграциями; учёт миграций заводят сами службы, здесь он — тех же столбцов ─────────────────────────────
{
  ls "$root"/server/src/main/resources/db/migration/V*.sql | sort -V | xargs cat
  cat <<'SQL'
CREATE TABLE flyway_schema_history (installed_rank int PRIMARY KEY, version text, description text, type text, script text,
  checksum int, installed_by text, installed_on timestamp DEFAULT now(), execution_time int, success boolean);
CREATE SCHEMA insight; SET search_path = insight;
CREATE TABLE _sqlx_migrations (version bigint PRIMARY KEY, description text, installed_on timestamptz DEFAULT now(),
  success boolean, checksum bytea, execution_time bigint);
SQL
  cat "$root"/rust/insight/migrations/*.sql
  echo "CREATE TABLE an_events_y2026m12 PARTITION OF an_events FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');"
  echo 'CREATE SCHEMA telegram; SET search_path = telegram;'
  echo 'CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz DEFAULT now());'
  cat "$root"/services/telegram/internal/store/migrations/*.sql
} | sql streaming -f - >/dev/null

# ── Меченые слова: ТАЙНА… — содержимое, ВИДНО… — то, что обязано остаться ─────────────────────────────────────────
# Поля `futureField` и `futureMemberField` — ещё не придуманные: перечень `durable.sh` не пропускает незнакомого.
cat >"$work/planted.sql" <<'SQL'
INSERT INTO flyway_schema_history(installed_rank, version, script, success) VALUES (24, '24', 'ВИДНО-миграция', true);
INSERT INTO rooms(id, state, updated_at, room_code) VALUES ('r1', '{"id":"r1","title":"ВИДНО-встреча","code":"123456789",
  "createdAt":1,"sequence":7,"profiles":{"m1":"p1"},
  "members":{"m1":{"id":"m1","name":"ВИДНО-Анна","secretHash":"h","owner":true,"status":"ONLINE","generation":2,
    "avatar":"ТАЙНА-картинка","futureMemberField":"ТАЙНА-участника"}},
  "invites":{"i1":{"id":"i1","secretHash":"ТАЙНА-приглашение","expiresAt":9}},"botInvite":"ТАЙНА-приглашение-бота",
  "messages":[{"text":"ТАЙНА-прежний-чат"}],"watch":{"title":"ТАЙНА-кино"},"board":{"openedBy":"ТАЙНА-стол-доски"},
  "poker":{"x":"ТАЙНА-покер"},"pokerGames":[{"x":"ТАЙНА-итог"}],"futureField":{"x":"ТАЙНА-будущего"}}', 1, '123456789');
INSERT INTO favorite_groups(profile_hash, id, title, sort_order, created_at) VALUES ('p1', 'g1', 'ВИДНО-группа', 0, 1);
INSERT INTO favorites(profile_hash, room_id, member_id, saved_at, sort_order, group_id, alias)
  VALUES ('p1', 'r1', 'm1', 1, 0, 'g1', 'ВИДНО-избранное');
INSERT INTO room_identities VALUES ('ВИДНО-личность', 'r1', 'm1', 1, 1);
INSERT INTO meeting_participants(id, room_id, participant_id, display_name, client, os, door, joined_at)
  VALUES ('e1', 'r1', 'm1', 'ВИДНО-участник', 'web', 'linux', 'invite', 1);
INSERT INTO audit_events(happened_at, expires_at, action, actor_kind, actor_name)
  VALUES (1, 2, 'room.create', 'member', 'ВИДНО-журнал');
INSERT INTO messages(id, room_id, participant_id, display_name, content, created_at)
  VALUES ('s1', 'r1', 'm1', 'Анна', 'ТАЙНА-сообщение', 1);
INSERT INTO room_events VALUES ('r1', 7, '{"text":"ТАЙНА-событие"}', 9);
INSERT INTO command_receipts(scope, command_id, fingerprint, response, expires_at)
  VALUES ('r1:m1', 'c1', 'f', 'ТАЙНА-ответ-команды', 9);
INSERT INTO attachments(id, room_id, owner_id, name, size_bytes, created_at)
  VALUES ('a1', 'r1', 'm1', 'ТАЙНА-файл.pdf', 1, 1);
INSERT INTO room_boards(room_id, scene, seq, epoch, updated_at) VALUES ('r1', 'ТАЙНА-доска', 1, 1, 1);
INSERT INTO room_board_files VALUES ('r1', 'f1', 'image/png', 1, 'ТАЙНА-картинка-доски', 1);
INSERT INTO e2ee_cards VALUES ('r1', 'm1', 'ТАЙНА-карточка', NULL, 1);
INSERT INTO support_tickets(id, created_at, topic, message, diagnostics, contact, status, status_at)
  VALUES ('t1', 1, 'other', 'ТАЙНА-обращение', 'ТАЙНА-диагностика', 'ВИДНО-контакт', 'new', 1);
INSERT INTO support_notes(ticket_id, created_at, author, kind, text) VALUES
  ('t1', 1, 'owner', 'note', 'ТАЙНА-заметка'), ('t1', 1, 'owner', 'reply', 'ТАЙНА-ответ'),
  ('t1', 1, 'owner', 'status', 'ВИДНО-статус'), ('t1', 1, 'owner', 'invented', 'ТАЙНА-нового-вида');
INSERT INTO insight.an_persons(first_at, first_day, last_day, landing)
  VALUES (now(), '2026-12-28', '2026-12-28', 'ВИДНО-аналитика');
INSERT INTO insight.an_events(at, day, name) VALUES ('2026-12-28', '2026-12-28', 'ВИДНО-событие-аналитики');
INSERT INTO telegram.people(user_id, first_name, photo_checked_at) VALUES (77, 'ВИДНО-Вера', now());
INSERT INTO telegram.shelf(user_id, room_id, title) VALUES (77, gen_random_uuid(), 'ВИДНО-полка');
INSERT INTO telegram.media(key, kind, ref, stamp, content_type, bytes)
  VALUES (repeat('k', 22), 'person', '77', 's', 'image/png', 'ТАЙНА-фото');
INSERT INTO telegram.web_logins VALUES (sha256('a'), sha256('b'), 'ТАЙНА-проверка', 'n', 'home', now());
SQL

sql streaming -f - <"$work/planted.sql" >/dev/null

planted() { grep -oE "$1-[^'\".]+" "$work/planted.sql" | sort -u; }
# found <файл> <метка> — какие из меченых слов есть в файле дампа. `pg_restore -f -` отдаёт всё его содержимое текстом;
# bytea в нём — шестнадцатерично, поэтому слово ищется в обоих видах.
found() {
  local word
  pg pg_restore -f - <"$1" >"$work/text"
  while read -r word; do
    grep -qF -e "$word" -e "$(printf '%s' "$word" | od -An -tx1 | tr -d ' \n')" "$work/text" && echo "$word" || true
  done < <(planted "$2")
}

dump streaming "$work/full.dump"
[[ -n $(planted ТАЙНА) && -n $(planted ВИДНО) ]] || { echo 'меченых слов нет — искать нечего' >&2; exit 1; }
expect 'полный дамп: содержимое — всё до слова' "$(found "$work/full.dump" ТАЙНА)" "$(planted ТАЙНА)"
expect 'полный дамп: метаданные — все до слова' "$(found "$work/full.dump" ВИДНО)" "$(planted ВИДНО)"
durable "$work/full.dump" "$work/durable.dump"
expect 'долгая копия снята' "$rc:$out" '0:'
expect 'долгая копия: содержимого — ни слова' "$(found "$work/durable.dump" ТАЙНА)" ''
expect 'долгая копия: метаданные — все до слова' "$(found "$work/durable.dump" ВИДНО)" "$(planted ВИДНО)"
expect 'долгая копия — только владельцу' "$(stat -c %a "$work/durable.dump")" 600
expect 'после себя — ни контейнера, ни куска' \
  "$(docker ps -aq --filter "name=^standby-durable-[0-9]+$" | wc -l | tr -d ' '):$(ls "$work" | grep -c part || true)" 0:0

# ── Копия восстанавливается: внешние ключи целы, встреча читается ────────────────────────────────────────────────
sql postgres -c 'CREATE DATABASE raised'
if pg pg_restore --exit-on-error --no-owner -U streaming -d raised <"$work/durable.dump" 2>"$work/err"; then
  pass 'долгая копия восстанавливается'
else
  fail 'долгая копия восстанавливается' "$(head -3 "$work/err")"
fi
expect 'избранное ведёт к встрече' \
  "$(sql raised -c "SELECT r.state::json->>'title' FROM favorites f JOIN rooms r ON r.id = f.room_id")" ВИДНО-встреча
expect 'счётчик ленты и участник — прежние' \
  "$(sql raised -c "SELECT state::json->>'sequence', state::json#>>'{members,m1,generation}' FROM rooms")" '7|2'
expect 'фото людей служба заберёт заново' \
  "$(sql raised -c 'SELECT count(*) FROM telegram.people WHERE photo_checked_at IS NULL')" 1

# ── Чего нет в описи, то копию останавливает ─────────────────────────────────────────────────────────────────────
refuses() { # <случай> <что изменить в базе> <что вернуть> <что назвать>
  sql streaming -c "$2" >/dev/null 2>&1
  dump streaming "$work/strange.dump"
  sql streaming -c "$3" >/dev/null 2>&1
  rm -f "$work/refused.dump"
  durable "$work/strange.dump" "$work/refused.dump"
  if ((rc != 0)) && [[ $out == *"$4"* && ! -e $work/refused.dump ]]; then pass "$1"; else fail "$1" "$rc: $out"; fi
}
refuses 'незнакомая таблица — отказ с её именем' 'CREATE TABLE polls(x text)' 'DROP TABLE polls' public.polls
refuses 'незнакомая схема — отказ' 'CREATE SCHEMA notes; CREATE TABLE notes.n(x text)' 'DROP SCHEMA notes CASCADE' notes.n
refuses 'незнакомый столбец остающейся таблицы — отказ' 'ALTER TABLE favorites ADD note text' \
  'ALTER TABLE favorites DROP note' public.favorites.note
refuses 'незнакомый столбец урезанной таблицы — отказ' 'ALTER TABLE rooms ADD topic text' \
  'ALTER TABLE rooms DROP topic' public.rooms.topic
refuses 'материализованный вид — отказ' 'CREATE MATERIALIZED VIEW words AS SELECT content FROM messages' \
  'DROP MATERIALIZED VIEW words' public.words
refuses 'остающаяся ссылается на пустую — отказ' \
  'ALTER TABLE blocks ADD CONSTRAINT f FOREIGN KEY (reason) REFERENCES messages(id)' \
  'ALTER TABLE blocks DROP CONSTRAINT f' 'public.blocks → public.messages'
refuses 'большой объект — отказ' "SELECT lo_from_bytea(4242, 'x')" 'SELECT lo_unlink(4242)' 'большие объекты'
# Отказ на самой строке: в ошибке PostgreSQL приводит её текст, а журнал таймера содержимого не держит.
refuses 'запись встречи не разбирается — отказ' "INSERT INTO rooms(id, state, updated_at) VALUES ('r2', 'ТАЙНА-обрывок', 1)" \
  "DELETE FROM rooms WHERE id = 'r2'" 'invalid input syntax for type json'
if [[ $out != *ТАЙНА* ]]; then pass 'отказ не пересказывает содержимого'; else fail 'отказ не пересказывает содержимого' "$out"; fi
head -c 20000 "$work/full.dump" >"$work/torn.dump"
durable "$work/torn.dump" "$work/refused.dump"
if ((rc != 0)) && [[ ! -e $work/refused.dump ]]; then pass 'оборванный полный дамп — отказ'; else fail 'оборванный полный дамп — отказ' "$rc"; fi

printf '%s\n' "${results[@]}"
echo "долгая копия: случаев ${#results[@]}, не сошлось $fails"
((fails == 0))
