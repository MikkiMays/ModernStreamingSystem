-- Карточки участников шифрованной встречи: открытые ключи и подпись, а с ними — имя участника открытым текстом
-- и хэш его картинки. Ядро их не разбирает.
--
-- Одна карточка на строку участника: первая записанная остаётся до конца встречи, другую ядро не принимает.
-- `profile` — запись о картинке участника; её обновляет он сам. Уходят вместе со встречей.
CREATE TABLE e2ee_cards (
    room_id VARCHAR(36) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    member_id VARCHAR(36) NOT NULL,
    card VARCHAR(1366) NOT NULL,
    profile VARCHAR(342),
    created_at BIGINT NOT NULL,
    PRIMARY KEY (room_id, member_id)
);
