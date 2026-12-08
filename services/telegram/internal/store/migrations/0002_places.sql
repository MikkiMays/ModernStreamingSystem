-- Шаг 2: люди, беседы, места и темы (docs/superpowers/specs/2026-12-08-telegram-online-design.md §5, §7.10, §8).
-- Содержимое сообщений бесед не хранится никогда: только номера бесед и тем, названия, эмодзи и цвет темы, права бота
-- и кто его добавил. Внешних ключей от мест и тем к беседам нет: переезд группы в супергруппу меняет chat_id, а номер
-- места остаётся прежним.

-- Люди Telegram, которых служба знает (пока — кто добавил бота в беседу): имя, @username и язык из профиля Telegram.
-- Пустая строка — поля в профиле нет.
CREATE TABLE people (
    user_id       bigint      PRIMARY KEY CHECK (user_id > 0),
    first_name    text        NOT NULL DEFAULT '',
    last_name     text        NOT NULL DEFAULT '',
    username      text        NOT NULL DEFAULT '',
    language_code text        NOT NULL DEFAULT '',
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Беседы, где есть или был бот: группа, супергруппа (форум — is_forum), канал. Состояние: active — бот в беседе;
-- left — бот вышел или исключён (left_at — когда); migrated — группа стала супергруппой migrated_to, её места и темы
-- переехали туда. bot_status — положение бота из Telegram (`member`, `administrator`…), пусто — неизвестно;
-- can_pin / can_manage_topics — его права. Фото — только file_unique_id (сам файл не скачивается). added_by — кто
-- добавил бота (people.user_id; NULL — неизвестно: беседа учтена по сообщению, а не по добавлению).
CREATE TABLE chats (
    id                   bigint      PRIMARY KEY,
    type                 text        NOT NULL,
    title                text        NOT NULL DEFAULT '',
    is_forum             boolean     NOT NULL DEFAULT false,
    status               text        NOT NULL CHECK (status IN ('active', 'left', 'migrated')),
    bot_status           text        NOT NULL DEFAULT '',
    can_pin              boolean     NOT NULL DEFAULT false,
    can_manage_topics    boolean     NOT NULL DEFAULT false,
    photo_file_unique_id text        NOT NULL DEFAULT '',
    added_by             bigint,
    migrated_to          bigint,
    left_at              timestamptz,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Места: беседа целиком (thread_id = 0, у форума — General) или тема форума. id — публичный номер места (`p` + 22
-- знака base64url из 16 случайных байт), уходит в ссылку двери и не меняется никогда: ни при переезде группы, ни при
-- повторном добавлении бота. Дверь — сообщение бота в месте (door_message_id; NULL — двери нет), door_pinned —
-- закреплена ли. gone_at — место ушедшее (бот вышел, тему удалили, форум выключили); оживает с тем же номером.
CREATE TABLE places (
    id              text        PRIMARY KEY CHECK (id ~ '^p[A-Za-z0-9_-]{22}$'),
    chat_id         bigint      NOT NULL,
    thread_id       bigint      NOT NULL CHECK (thread_id >= 0),
    door_message_id bigint,
    door_pinned     boolean     NOT NULL DEFAULT false CHECK (NOT door_pinned OR door_message_id IS NOT NULL),
    created_at      timestamptz NOT NULL DEFAULT now(),
    gone_at         timestamptz,
    UNIQUE (chat_id, thread_id)
);

-- Темы форума: имя, цвет и эмодзи значка (custom_emoji_id; пусто — без своего эмодзи), закрыта ли. Пустое имя —
-- тема известна, имя ещё нет (например, её закрыли раньше, чем бот увидел создание).
CREATE TABLE topics (
    chat_id              bigint      NOT NULL,
    thread_id            bigint      NOT NULL CHECK (thread_id > 0),
    name                 text        NOT NULL DEFAULT '',
    icon_color           integer     NOT NULL DEFAULT 0,
    icon_custom_emoji_id text        NOT NULL DEFAULT '',
    closed               boolean     NOT NULL DEFAULT false,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (chat_id, thread_id)
);
