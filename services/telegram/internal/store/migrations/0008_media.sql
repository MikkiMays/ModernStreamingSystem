-- Шаг 4а: картинки Telegram у себя (docs/superpowers/specs/2026-12-08-telegram-online-design.md §8) — фото людей и
-- бесед, эмодзи тем. Служба забирает их у Bot API, кладёт сюда и отдаёт со своего домена
-- (`/api/v1/telegram/media/<key>`): адрес файла у Telegram несёт токен бота и живёт час, браузеру его не показать.
--
-- Байты — в базе, а не на диске службы: её контейнер только для чтения и без томов, два процесса при выкатке видят
-- одно и то же, резервная копия базы уносит и картинки, «Удалить мои данные» (шаг 5) — одна команда.
--
-- key — 16 случайных байт в base64url: адрес с ним — и есть доступ к картинке, поэтому ключ не выводится ни из чего и
-- у каждой новой картинки новый (ответ по адресу можно кэшировать навсегда). kind — чья: `person` — человека,
-- `chat` — беседы, `emoji` — эмодзи темы; ref — номер человека, номер беседы или `custom_emoji_id`, текстом.
-- stamp — отпечаток источника (`file_unique_id` Telegram; свой аватар шага 5 — `own:…`): тот же отпечаток — та же
-- картинка, заново не кладётся. Тип — один из трёх растровых (SVG — документ со скриптами, а отдаётся это с нашего
-- домена), от вида не зависит; размер — не больше 512 КиБ.
-- replaced_at — картинку сменила новая или её сняли; NULL — действующая. Заменённая живёт ещё 7 суток (идущая
-- встреча держит прежний адрес в снимке до следующего входа человека), потом её стирает чистка.
CREATE TABLE media (
    key          text        PRIMARY KEY CHECK (key ~ '^[A-Za-z0-9_-]{22}$'),
    kind         text        NOT NULL CHECK (kind IN ('person', 'chat', 'emoji')),
    ref          text        NOT NULL CHECK (ref <> ''),
    stamp        text        NOT NULL CHECK (stamp <> ''),
    content_type text        NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    bytes        bytea       NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 524288),
    created_at   timestamptz NOT NULL DEFAULT now(),
    replaced_at  timestamptz
);

-- JPEG, PNG и WebP уже сжаты: pglz ничего не выиграл бы, а каждая отдача платила бы за распаковку.
ALTER TABLE media ALTER COLUMN bytes SET STORAGE EXTERNAL;

-- У владельца одна действующая картинка: вторая — отказ базы (два процесса службы кладут её разом — побеждает одна).
CREATE UNIQUE INDEX media_current ON media (kind, ref) WHERE replaced_at IS NULL;

-- Чистка заменённых — по времени замены, без обхода действующих.
CREATE INDEX media_replaced ON media (replaced_at) WHERE replaced_at IS NOT NULL;

-- Когда фото человека последний раз сверяли с Telegram; NULL — не сверяли. Вход во встречу по этой отметке решает,
-- спрашивать ли Telegram снова.
ALTER TABLE people ADD COLUMN photo_checked_at timestamptz;
