-- Шаг 4б, волна 2: гостевые пропуски (docs/superpowers/specs/2026-12-08-telegram-online-design.md §4; план
-- `docs/superpowers/plans/2026-12-13-telegram-step4b-bind.md`, задача 10). Миграция только добавляет: служба прежней
-- версии (выкатка — две службы разом, откат) этой таблицы не знает и не трогает.

-- Пропуск — право одного гостя войти во встречу беседы без Telegram: участник беседы выдаёт ссылку
-- `…/g#<пропуск>`, первый нажавший «Войти гостем» забирает пропуск за своим устройством. Самого пропуска в базе нет —
-- только его хэш (token_hash, SHA-256 строки `pass:` + пропуск: 128 случайных бит не подобрать и по хэшу); ключа
-- устройства гостя — тоже только хэш (key_hash, SHA-256 строки `guest-key:` + ключ). id — номер пропуска для списка
-- и отзыва: 16 знаков base64url, к пропуску не сводится.
--
-- binding_id — привязка места к встрече, которой выдан пропуск: снята привязка — пропуск гаснет. issued_by — кто выдал
-- (people.user_id, но без внешнего ключа: «Удалить мои данные» стирает человека, а строка остаётся без имени), inviter
-- — его имя во встрече при выдаче (после «Удалить мои данные» — пусто). expires_at — срок первого входа (24 часа);
-- после входа пропуск живёт до закрытия встречи.
--
-- Забранный пропуск (claimed_at) несёт личность гостя (identity, 32 случайных байта — по ней ядро помнит гостя; хранит
-- её только служба) и хэш ключа его устройства; entered_at — первый удачный вход (ядро по нему узнаёт, что встреча с тех
-- пор закрывалась), guest_name — имя, под которым ядро гостя впустило (до входа — пусто). Конец пропуска — ended_at с
-- причиной: `revoked` (отозвал выдавший или админ), `unbound` (встречу отвязали), `closed` (встреча закрылась после
-- входа гостя), `erased` (выдавший удалил данные, а пропуск не забрали), `expired` (за 24 часа никто не вошёл),
-- `issuer_left` (выдавшего в беседе больше нет, а пропуск не забрали). Строка хранится 30 суток после конца — потом её
-- стирает служба.
CREATE TABLE passes (
    id         text        PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16}$'),
    token_hash bytea       NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    binding_id bigint      NOT NULL REFERENCES bindings (id),
    issued_by  bigint      NOT NULL,
    inviter    text        NOT NULL,
    issued_at  timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    identity   bytea       UNIQUE CHECK (octet_length(identity) = 32),
    key_hash   bytea       CHECK (octet_length(key_hash) = 32),
    claimed_at timestamptz,
    entered_at timestamptz,
    guest_name text        NOT NULL DEFAULT '',
    ended_at   timestamptz,
    end_reason text,
    -- Забран — значит, с личностью и хэшем ключа, и наоборот; вошёл — значит, забран; причина — только у законченного.
    CHECK ((claimed_at IS NULL) = (identity IS NULL) AND (claimed_at IS NULL) = (key_hash IS NULL)),
    CHECK (entered_at IS NULL OR claimed_at IS NOT NULL),
    CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);

-- Суточные пределы выдачи считаются под замком строки привязки: «10 на участника» — по паре (привязка, человек),
-- «50 на встречу» — по привязке; список пропусков встречи — по привязке, свежие первыми. «Удалить мои данные» находит
-- пропуска человека по всем привязкам — под замком его строки, без прохода по таблице.
CREATE INDEX passes_issuer ON passes (binding_id, issued_by, issued_at DESC);
CREATE INDEX passes_binding ON passes (binding_id, issued_at DESC);
CREATE INDEX passes_issued_by ON passes (issued_by);
