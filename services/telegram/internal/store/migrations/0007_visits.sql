-- Шаг 3.1: посещения мест и привязки по встрече (docs/superpowers/specs/2026-12-08-telegram-online-design.md §7.2,
-- §7.8, §8).
-- «Вернуть кнопку», обещанная в `0004`, — шаг 4, не шаг 3.

-- Посещения: человек открывал Cord в месте (Mini App дверью места — `app/session`, обновление по сессии —
-- `app/place`; вход во встречу не в счёт). first_at — первое открытие, last_at — последнее: хаб шага 5 показывает «мои
-- беседы и темы» по последнему открытию. Человека стирают («Удалить мои данные», шаг 5) — его посещения уходят вместе с
-- ним; место — из учёта (строки мест не удаляются).
CREATE TABLE visits (
    user_id  bigint      NOT NULL REFERENCES people (user_id) ON DELETE CASCADE,
    place_id text        NOT NULL REFERENCES places (id),
    first_at timestamptz NOT NULL DEFAULT now(),
    last_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, place_id)
);

-- Недавние места человека — для хаба.
CREATE INDEX visits_recent ON visits (user_id, last_at DESC);

-- Действующие привязки встречи: место по встрече ядра (её удалили, переименовали) находится без обхода всей истории
-- привязок.
CREATE INDEX bindings_active_room ON bindings (room_id) WHERE revoked_at IS NULL;
