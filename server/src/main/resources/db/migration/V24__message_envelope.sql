-- Конверт сообщения шифрованной встречи длиннее открытого текста: до 32 771 знака.
--
-- Расширение VARCHAR в PostgreSQL — правка каталога: таблица не переписывается, прежние сообщения те же.
ALTER TABLE messages ALTER COLUMN content SET DATA TYPE VARCHAR(40000);
