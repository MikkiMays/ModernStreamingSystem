-- Шаг 6.1: вход через Telegram в приложениях Windows и Android по коду устройства (план
-- `docs/superpowers/plans/2026-12-20-telegram-app-login.md`, задача 1; образец — RFC 8628). Миграция только добавляет:
-- служба прежней версии (выкатка — две службы разом, откат) таблицы не знает и не трогает, а более широкий CHECK
-- `web_logins.return_to` её попыткам не мешает.

-- Коды входа устройств: приложение заводит код и опрашивает службу секретом опроса, человек подтверждает код на сайте
-- или в Mini App. В базе нет ни секрета опроса, ни кодов — только хэши по 32 байта: device_hash — SHA-256 секрета
-- опроса (32 случайных байта, знает только приложение), code_hash — HMAC короткого кода `XXXX-XXXX` (ввод руками),
-- link_hash — HMAC ссылочного кода `d…` (QR и ссылки; 16 случайных байт); ключ HMAC — от INTERNAL_SECRET: короткий код
-- — 39 бит, и простой хэш база в чужих руках перебрала бы. client — какое приложение завело код (`desktop` —
-- Windows, `android`), platform — система словом из User-Agent (`Windows`, `Android 14`; пусто — не узнали): их
-- показывают человеку перед подтверждением. Код живёт 10 минут (expires_at — по часам службы) и решается один раз:
-- state `pending` → `approved` (user_id — кто одобрил, proof_at — момент его доказательства: время открытия сессии
-- сайта или auth_date initData; по нему опрос открывает сессию и сверяет отзыв) или `denied`. Опрос забирает решённую
-- строку одной командой `DELETE … RETURNING` — второй опрос её не находит. «Удалить мои данные» уносит одобренную, но
-- ещё не забранную строку каскадом.
CREATE TABLE device_logins (
    device_hash bytea       PRIMARY KEY CHECK (octet_length(device_hash) = 32),
    code_hash   bytea       NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
    link_hash   bytea       NOT NULL UNIQUE CHECK (octet_length(link_hash) = 32),
    client      text        NOT NULL CHECK (client IN ('desktop', 'android')),
    platform    text        NOT NULL DEFAULT '' CHECK (char_length(platform) <= 40),
    created_at  timestamptz NOT NULL,
    expires_at  timestamptz NOT NULL,
    state       text        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied')),
    user_id     bigint      REFERENCES people (user_id) ON DELETE CASCADE,
    proof_at    timestamptz,
    CHECK ((state = 'approved') = (user_id IS NOT NULL AND proof_at IS NOT NULL))
);

-- Чистка истёкших кодов — раз в час, без прохода всей таблицы.
CREATE INDEX device_logins_expires ON device_logins (expires_at);

-- Каскад «Удалить мои данные» по человеку — без прохода всей таблицы.
CREATE INDEX device_logins_user ON device_logins (user_id) WHERE user_id IS NOT NULL;

-- Вход на сайте со страницы подтверждения `/device` возвращает человека туда же: третье слово возврата.
ALTER TABLE web_logins
    DROP CONSTRAINT web_logins_return_to_check,
    ADD CONSTRAINT web_logins_return_to_check CHECK (return_to IN ('home', 'settings', 'device'));
