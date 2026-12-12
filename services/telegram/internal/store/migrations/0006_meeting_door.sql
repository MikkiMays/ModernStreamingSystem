-- Шаг 3: встреча в двери места (docs/superpowers/specs/2026-12-08-telegram-online-design.md §5 «Дверь», §7.3).

-- Название встречи привязки — как его вернуло ядро (Admission.snapshot.title): его называют дверь места и ответ сессии
-- Mini App, не спрашивая ядро. Вход через службу приносит новое название, если встречу переименовали. Пусто — только у
-- привязок до этой миграции, а их нет: привязки пишет шаг 3.
ALTER TABLE bindings ADD COLUMN title text NOT NULL DEFAULT '';

-- Какую встречу называет текст двери (door_title): пусто — дверь без встречи (текст шага 2). Telegram текста сообщения
-- не возвращает, а правка двери могла не пройти (пауза двери, отказ Telegram): учёт событий беседы сверяет название с
-- действующей привязкой и правит дверь, когда можно. Без двери названия нет.
ALTER TABLE places ADD COLUMN door_title text NOT NULL DEFAULT ''
    CHECK (door_title = '' OR door_message_id IS NOT NULL);
