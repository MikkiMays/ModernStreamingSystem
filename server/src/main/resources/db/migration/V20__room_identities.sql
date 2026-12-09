-- Участник по внешней личности (Telegram, шаг 3; spec §10 п. 1): «встреча + личность → участник».
--
-- Личность — случайный секрет, который служба `telegram` выдаёт человеку и хранит у себя. Ядро держит только
-- её хэш (`Secrets.hash("identity:" + личность)`), как хэш профиля в `favorites`: по таблице не войти ни во
-- встречу, ни в службу. По строке вход личностью возвращает того же участника — с любого устройства, и
-- создатель остаётся создателем.
--
-- Строка — ещё и «встречу кто-то держит»: пока она есть, завершённая встреча живёт срок сохранённой
-- (`stream.retention.saved-room`) от последнего входа, как сохранённая в избранное (`RoomRepository.saved`), а
-- не уходит вместе с разговором. Удаление встречи уносит строки (`ON DELETE CASCADE`).
--
-- `linked_at` — когда личность связана с участником, `entered_at` — когда ею входили последний раз; мс от эпохи.
CREATE TABLE room_identities (
  identity_hash VARCHAR(64) NOT NULL,
  room_id VARCHAR(36) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  member_id VARCHAR(36) NOT NULL,
  linked_at BIGINT NOT NULL,
  entered_at BIGINT NOT NULL,
  PRIMARY KEY (identity_hash, room_id)
);
CREATE INDEX room_identity_room ON room_identities(room_id);
