-- Шаг 4б: привязка существующей встречи Cord к месту кодом (docs/superpowers/specs/2026-12-08-telegram-online-design.md
-- §7.4, §7.5, §8; план `docs/superpowers/plans/2026-12-13-telegram-step4b-bind.md`, задача 2). Миграция только
-- добавляет: служба прежней версии (выкатка — две службы разом, откат) пишет и читает свои столбцы, как раньше.

-- Коды привязки: создатель встречи в Cord получает код (короткий `XXXX-XXXX` и длинный `k…` в QR и ссылке), админ беседы
-- предъявляет его в Mini App или ссылкой `startgroup`. Самих кодов в базе нет — только их хэши (HMAC ключом
-- `telegram-bind-code`, 32 байта): база в чужих руках не даёт привязать чужую встречу. title — название встречи в ядре
-- при выдаче: им встреча снова назовётся после отвязки. Код живёт 10 минут (expires_at) и работает один раз (used_at);
-- «Обновить код» и «Отмена» отменяют прежний (canceled_at). Строка хранится сутки после выдачи — потом её стирает служба.
CREATE TABLE bind_codes (
    id          bigserial   PRIMARY KEY,
    room_id     text        NOT NULL,
    long_hash   bytea       NOT NULL CHECK (octet_length(long_hash) = 32),
    short_hash  bytea       NOT NULL CHECK (octet_length(short_hash) = 32),
    title       text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    canceled_at timestamptz
);

-- Среди живых (не использованных и не отменённых) у встречи один код, и хэш кода — у одного: две выдачи разом не
-- оставят встрече двух кодов, а совпавший хэш — отказ базы, и служба выдаёт другой код. Мёртвые строки хэш не держат:
-- тот же код может достаться другой встрече после использования прежнего.
CREATE UNIQUE INDEX bind_codes_live_room ON bind_codes (room_id) WHERE used_at IS NULL AND canceled_at IS NULL;
CREATE UNIQUE INDEX bind_codes_live_long ON bind_codes (long_hash) WHERE used_at IS NULL AND canceled_at IS NULL;
CREATE UNIQUE INDEX bind_codes_live_short ON bind_codes (short_hash) WHERE used_at IS NULL AND canceled_at IS NULL;
-- Поиск кода по хэшу находит и мёртвые строки (неверный ввод отличается от устаревшего): свои индексы, без условия.
CREATE INDEX bind_codes_long ON bind_codes (long_hash);
CREATE INDEX bind_codes_short ON bind_codes (short_hash);

-- Прежнее название встречи — каким оно было в ядре до привязки кодом: отвязка возвращает встрече его (название беседы
-- ей больше не подходит). Пусто — встречу создало место (`created`): её название и есть название беседы.
ALTER TABLE bindings ADD COLUMN prior_title text NOT NULL DEFAULT '';

-- Одна встреча — одно место: встреча, уже привязанная, второго места не получает (два админа разом предъявили один код,
-- код встречи из другой беседы). Индекс `bindings_active_room` (0007) остаётся: на нём стоят прежние запросы.
CREATE UNIQUE INDEX bindings_one_place ON bindings (room_id) WHERE revoked_at IS NULL;

-- Какое имя темы называет текст двери без встречи (Ruling 22 шага 4а): тему переименовали — дверь пора поправить. Пусто
-- — дверь беседы, дверь со встречей или двери нет. Без ограничения «только при двери» (как у door_title): служба прежней
-- версии стирает дверь, не зная этого столбца, и ограничение отвергло бы её запись.
ALTER TABLE places ADD COLUMN door_topic text NOT NULL DEFAULT '';

-- Выбор беседы из лички с ботом (кнопка `request_chat`): человек попросил выбрать беседу под номером запроса
-- request_id, Telegram прислал выбранную (chat_shared) — chat_id; NULL — ещё не выбрана. Строки живут час — потом их
-- стирает служба; человека стирают («Удалить мои данные») — его выборы уходят вместе с ним.
CREATE TABLE chat_choices (
    user_id    bigint      NOT NULL REFERENCES people (user_id) ON DELETE CASCADE,
    request_id integer     NOT NULL CHECK (request_id > 0),
    chat_id    bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, request_id)
);
