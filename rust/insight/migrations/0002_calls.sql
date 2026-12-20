-- Итог звонка строкой на вход (М1, расследование замираний камеры 20.12.2026).
--
-- Браузер в конце звонка шлёт ядру итог: путь до медиаузла, кодеки, оборот, потери, джиттер, замирания. Ядро
-- складывало его в сумму на встречу, и на вопросы «у кого замирало», «на каком пути» и «на какой платформе»
-- данных не было: за 81 час камеры разрезы удалось сделать только по встречам, а один человек был в 73 % этих
-- часов. Теперь ядро шлёт итог ещё и фактом `call` (`contracts/insight.md` §2), и он ложится сюда строкой.
--
-- Платформа (`os`, `browser`, `class`, `country`, `asn`, `net`, `vpn`) переписывается из сессии аналитики этого
-- входа (`sid`) при записи: сессии живут 90 дней, строки итогов — как сводные (400 дней). `client` называет ядро
-- (`X-Cord-Client`). Чего браузер не измерил — `NULL`, а не ноль: средние по строкам не должны врать.
--
-- `IF NOT EXISTS` — ради отката: прежний образ службы этой миграции не знает, и перед ним отметку о ней убирают из
-- `_sqlx_migrations`, а таблицу оставляют (`docs/RELEASE.md` §5 «Откат»). Новый образ применяет миграцию снова — и не
-- падает на таблице, где уже лежат строки.
CREATE TABLE IF NOT EXISTS an_calls (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- Когда итог пришёл: конец звонка этого входа.
    at            timestamptz NOT NULL,
    day           date        NOT NULL,
    -- Псевдоним встречи: по аналитике встречу не открыть.
    room          text        NOT NULL DEFAULT '',
    person_id     bigint REFERENCES an_persons (id) ON DELETE CASCADE,
    sid           text        NOT NULL DEFAULT '',
    client        text        NOT NULL DEFAULT '',
    os            text        NOT NULL DEFAULT '',
    browser       text        NOT NULL DEFAULT '',
    class         text        NOT NULL DEFAULT '',
    country       text        NOT NULL DEFAULT '',
    asn           bigint,
    net           text        NOT NULL DEFAULT '',
    vpn           boolean     NOT NULL DEFAULT false,
    seconds       integer     NOT NULL DEFAULT 0,
    -- `direct-udp` | `direct-tcp` | `relay-udp` | `relay-tcp` | `relay-tls` | `unknown`.
    path          text        NOT NULL DEFAULT '',
    -- Кодек картинки, которую человек смотрел дольше всего, и кодек своей отдачи.
    codec         text        NOT NULL DEFAULT '',
    publish_codec text        NOT NULL DEFAULT '',
    rtt_ms        integer,
    -- Доля потерянных пакетов приёма, 0…1.
    loss          double precision,
    jitter_ms     integer,
    bitrate_kbps  integer,
    freezes       integer     NOT NULL DEFAULT 0,
    freeze_s      integer     NOT NULL DEFAULT 0,
    -- Секунд с потерями больше 5 %.
    lossy_s       integer     NOT NULL DEFAULT 0,
    -- Что замирало: чужие камеры, показ экрана, видео служебного участника (кинозал).
    freezes_camera integer    NOT NULL DEFAULT 0,
    freezes_screen integer    NOT NULL DEFAULT 0,
    freezes_cinema integer    NOT NULL DEFAULT 0,
    -- Надолго ли: не длиннее 0,3 с, 1 с, 3 с и длиннее трёх секунд.
    freeze_le_300 integer     NOT NULL DEFAULT 0,
    freeze_le_1s  integer     NOT NULL DEFAULT 0,
    freeze_le_3s  integer     NOT NULL DEFAULT 0,
    freeze_gt_3s  integer     NOT NULL DEFAULT 0,
    -- Паузы чужого видео от SFU: сколько раз и сколько секунд.
    pauses        integer     NOT NULL DEFAULT 0,
    pause_s       integer     NOT NULL DEFAULT 0,
    -- Попытки сторожа пути (перезапуск ICE): путь наладился, остался плохим, попытку отменила проба UDP.
    retries_recovered integer NOT NULL DEFAULT 0,
    retries_unchanged integer NOT NULL DEFAULT 0,
    retries_skipped   integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS an_calls_day ON an_calls (day);
CREATE INDEX IF NOT EXISTS an_calls_person ON an_calls (person_id, at);
