-- Шаг 6: вход через Telegram на сайте и полка аккаунта (docs/superpowers/specs/2026-12-08-telegram-online-design.md
-- §7.12; план `docs/superpowers/plans/2026-12-13-telegram-step6-login.md`, задача 4). Миграция только добавляет: служба
-- прежней версии (выкатка — две службы разом, откат) этих таблиц не знает и не трогает.

-- Попытки входа: человек нажал «Войти через Telegram», служба отправила его на страницу Telegram и ждёт возврата.
-- Самих `state` и якоря браузера (cookie попытки) в базе нет — только их SHA-256 (по 32 байта): база в чужих руках не
-- даёт закончить чужой вход. verifier — проверочная строка PKCE, nonce — одноразовое слово для токена: без кода,
-- который Telegram отдаёт только браузеру человека, они бесполезны. return_to — куда вернуть после входа: слово из
-- списка, а не адрес. Попытка живёт 10 минут (expires_at — по часам службы) и работает один раз: возврат стирает
-- строку той же командой, что читает её. Чья попытка, неизвестно до конца входа — к человеку строка не привязана.
CREATE TABLE web_logins (
    state_hash   bytea       PRIMARY KEY CHECK (octet_length(state_hash) = 32),
    binding_hash bytea       NOT NULL CHECK (octet_length(binding_hash) = 32),
    verifier     text        NOT NULL,
    nonce        text        NOT NULL,
    return_to    text        NOT NULL CHECK (return_to IN ('home', 'settings')),
    expires_at   timestamptz NOT NULL
);

-- Чистка истёкших попыток — раз в час, без прохода всей таблицы.
CREATE INDEX web_logins_expires ON web_logins (expires_at);

-- Сессии устройств: вход на сайте ставит cookie со случайными 32 байтами, в базе — только их SHA-256 (token_hash).
-- «Выйти» стирает строку — украденная копия cookie больше ничего не открывает. created_at — вход, seen_at — последний
-- записанный заход (пишется не чаще раза в час), expires_at — конец: 30 суток без захода, но не позже 180 суток от
-- входа; все три — по часам службы. У человека не больше 10 сессий (следит служба). Человека стирают («Удалить мои
-- данные») — его сессии уходят вместе с ним, той же транзакцией.
CREATE TABLE web_sessions (
    token_hash bytea       PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    user_id    bigint      NOT NULL REFERENCES people (user_id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL,
    seen_at    timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);

-- Сессии человека от давних к свежим: одиннадцатое устройство вытесняет самое давнее; по нему же идёт каскад при
-- стирании человека.
CREATE INDEX web_sessions_person ON web_sessions (user_id, created_at);

-- Полка аккаунта: встречи ядра (room_id), сохранённые человеком, вошедшим через Telegram. Право войти во встречу
-- держит ядро (`room_identities`), здесь — только список: saved_at — когда сохранил, entered_at — последний вход с
-- полки (у только что сохранённой — время сохранения), pinned — закреплена, alias — своё название (до 80 знаков; NULL
-- — нет). title и code — название и код встречи, какими их последний раз назвало ядро (NULL — пусто): главная
-- показывает полку и тогда, когда ядро молчит. Не больше 500 встреч на человека (следит служба). Человека стирают —
-- полка уходит вместе с ним, той же транзакцией.
CREATE TABLE shelf (
    user_id    bigint      NOT NULL REFERENCES people (user_id) ON DELETE CASCADE,
    room_id    uuid        NOT NULL,
    saved_at   timestamptz NOT NULL DEFAULT now(),
    entered_at timestamptz NOT NULL DEFAULT now(),
    pinned     boolean     NOT NULL DEFAULT false,
    alias      text        CHECK (char_length(alias) <= 80),
    title      text,
    code       text,
    PRIMARY KEY (user_id, room_id)
);

-- Порядок полки: закреплённые, затем по последнему входу, свежие первыми.
CREATE INDEX shelf_order ON shelf (user_id, pinned DESC, entered_at DESC);
