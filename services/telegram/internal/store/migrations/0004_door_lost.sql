-- Шаг 2: потерянная дверь (docs/superpowers/specs/2026-12-08-telegram-online-design.md §7.10 «Дверь удалили руками»).
-- Telegram ответил на правку или закреп двери, что её сообщения нет («message to edit not found», «message to pin not
-- found», MESSAGE_ID_INVALID): дверь удалили в беседе — возможно, намеренно. door_lost — служба такую дверь больше не
-- трогает и новую сама не ставит: вернёт её человек кнопкой «Вернуть кнопку» (шаг 3). Признак сбрасывают новая дверь
-- (SetDoor), ожившее место (бота добавили снова) и переезд группы. У потерянной двери нет номера сообщения.
ALTER TABLE places ADD COLUMN door_lost boolean NOT NULL DEFAULT false
    CHECK (NOT door_lost OR door_message_id IS NULL);
