-- Служба Cord в Telegram (docs/superpowers/specs/2026-12-08-telegram-online-design.md §8). Схема `telegram` базы
-- продукта: таблицы ядра (Flyway, схема public) службе не видны, её таблицы — ядру. Миграции вшиты в службу и
-- применяются по номеру (`internal/store/migrate.go`); применённую не править — только новый файл со следующим номером.

-- Состояние бота по ключу: смещение `getUpdates` (`offset`), отметка оформления и прочее — значение jsonb.
CREATE TABLE bot_state (
    key        text        PRIMARY KEY,
    value      jsonb       NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Отмеченные обновления Telegram: повтор того же update_id (сбой после отметки, второй опрос при выкатке) второй
-- раз не обрабатывается. Отметка ставится до обработки; старые строки чистит служба.
CREATE TABLE handled_updates (
    update_id  bigint      PRIMARY KEY,
    handled_at timestamptz NOT NULL DEFAULT now()
);
