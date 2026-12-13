-- Шаг 5: учёт хаба Mini App (docs/superpowers/specs/2026-12-08-telegram-online-design.md §7.8) — кто сейчас сидит во
-- встречах бесед человека, с кем он был, «Невидимка», номер Cord и отзыв сессий при «Удалить мои данные» (§7.10).

-- Хэш личности: ядро называет сидящих во встрече хэшами личностей (`room_identities`), служба узнаёт по нему своих
-- людей. Формула — как у ядра (`TelegramController.identityHash`) и у службы (`store.IdentityHash`): SHA-256 строки
-- `identity:` + base64url личности без `=`, hex. NULL — личности нет.
ALTER TABLE people ADD COLUMN identity_hash text UNIQUE;

-- «Невидимка»: человека нет среди лиц и в числе «Сейчас идут», у друзей нет его «где сейчас»; во встрече он виден.
ALTER TABLE people ADD COLUMN invisible boolean NOT NULL DEFAULT false;

-- Номер Cord (`#CORD-51971`): пять случайных цифр, не по порядку — по номеру не видно, сколько людей и кто раньше;
-- когда пятизначные заняты — шесть. NULL — ещё не присвоен (присваивает служба при первом показе профиля). После
-- «Удалить мои данные» номер у человека новый.
ALTER TABLE people ADD COLUMN cord_no integer UNIQUE CHECK (cord_no >= 10000);

-- Люди с личностью, заведённые до шага 5. Тех, кого служба прежней версии заведёт во время выкатки (и после отката),
-- дозаполняет сама служба при запуске (`store.FillIdentityHashes`).
UPDATE people
SET identity_hash = encode(sha256(convert_to(
    'identity:' || rtrim(translate(encode(identity, 'base64'), '+/', '-_'), '='), 'UTF8')), 'hex')
WHERE identity IS NOT NULL;

-- Когда членство человека в беседе места последний раз подтверждалось (дверь, `app/place`, сам хаб): кто сидит во
-- встречах беседы, хаб показывает, только пока подтверждение не старше 6 часов. У прежних посещений — время последнего
-- открытия: дверь пускала только участника.
ALTER TABLE visits ADD COLUMN member_at timestamptz;
UPDATE visits SET member_at = last_at;
ALTER TABLE visits ALTER COLUMN member_at SET DEFAULT now(), ALTER COLUMN member_at SET NOT NULL;

-- Друзья: с кем человек пересёкся во встрече, войдя через службу. Две строки на пару — «мои друзья» читаются одной
-- выборкой по индексу, а стирание любого из двоих уносит обе каскадом. first_at — первая общая встреча, last_at —
-- последняя; у человека остаются 500 самых свежих (чистит служба, пару — с обоих концов).
CREATE TABLE friends (
    user_id   bigint      NOT NULL REFERENCES people (user_id) ON DELETE CASCADE,
    friend_id bigint      NOT NULL REFERENCES people (user_id) ON DELETE CASCADE,
    first_at  timestamptz NOT NULL DEFAULT now(),
    last_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, friend_id),
    CHECK (user_id <> friend_id)
);

-- Недавние друзья человека — для вкладки «Друзья».
CREATE INDEX friends_recent ON friends (user_id, last_at DESC);

-- Строки, где человек — друг: по ним идёт каскад внешнего ключа friend_id при его стирании. Без индекса — проход всей
-- таблицы на каждое «Удалить мои данные».
CREATE INDEX friends_friend ON friends (friend_id);

-- Отзыв сессий: всё, что выдано человеку до момента before (сессия Mini App, initData), недействительно. user_key —
-- HMAC номера человека ключом `telegram-revocation` (32 байта): самого номера удалившего данные в базе нет. Не счётчик
-- в people — стирание человека стёрло бы и его. Строка живёт 8 суток (потолок сессии — 7), потом её чистит служба.
CREATE TABLE revocations (
    user_key bytea       PRIMARY KEY CHECK (octet_length(user_key) = 32),
    before   timestamptz NOT NULL
);
