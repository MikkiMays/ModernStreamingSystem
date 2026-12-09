-- Шаг 3: личности людей и привязки мест к встречам (docs/superpowers/specs/2026-12-08-telegram-online-design.md §5,
-- §7.2, §7.3, §8).

-- Личность Telegram — постоянный случайный номер человека для Cord: 32 байта crypto/rand, не выводится из
-- INTERNAL_SECRET, наружу не выходит никогда. По ней ядро помнит участника каждой встречи (хранит только её хэш).
-- Заводится при первой сессии Mini App; NULL — человек Mini App ещё не открывал (его знают, например, как
-- добавившего бота). Одна личность — один человек.
ALTER TABLE people ADD COLUMN identity bytea UNIQUE CHECK (identity IS NULL OR octet_length(identity) = 32);

-- Привязки: место → встреча ядра (room_id), с историей. method — как привязали (`created` — админ создал встречу в
-- Mini App; дальше — код привязки и `startgroup`); bound_by — кто привязал (people.user_id, но без внешнего ключа:
-- «удалить мои данные» стирает человека, а привязка остаётся без имени). Снятая привязка (revoked_at) остаётся
-- историей; revoke_reason — почему сняли (`room_gone` — встречи в ядре больше нет, …), только у снятой. Место —
-- из учёта (номер места не меняется никогда, строки мест не удаляются).
CREATE TABLE bindings (
    id            bigserial   PRIMARY KEY,
    place_id      text        NOT NULL REFERENCES places (id),
    room_id       text        NOT NULL,
    method        text        NOT NULL,
    bound_by      bigint      NOT NULL,
    bound_at      timestamptz NOT NULL DEFAULT now(),
    revoked_at    timestamptz,
    revoke_reason text        CHECK (revoke_reason IS NULL OR revoked_at IS NOT NULL)
);

-- У места одна действующая встреча: вторая привязка — отказ базы, а не тихая замена (двое админов разом жмут
-- «Создать встречу» — одна встреча побеждает).
CREATE UNIQUE INDEX bindings_active_place ON bindings (place_id) WHERE revoked_at IS NULL;
