"""Small durable ledger. One service process owns playback and SQLite writes."""

from __future__ import annotations

import asyncio
import json
import copy
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable

from . import playback
from .covers import files_of


# Сколько живёт принесённое в комнату: и сам файл в очереди, и запись о комнате после того,
# как музыку в ней выключили. Сутки — один срок на оба, потому что вопрос один: «этим ещё
# пользуются?». Разные числа здесь означали бы, что запись переживает собственную очередь
# неизвестно зачем.
TRACK_TTL = 86400000


def now() -> int:
    return int(time.time() * 1000)


def size_of(path: Path) -> int:
    """Размер файла — или ноль, если его уже нет.

    Каталог звука живой: скачивание с площадки (`sources.py`) пишет и удаляет свои куски из потока
    пула, пока цикл событий считает место. Файл, пропавший между «есть ли он» и «сколько весит», —
    это не ошибка запроса, а ноль байт.
    """
    try:
        return path.stat().st_size
    except OSError:
        return 0


def older_than(path: Path, seconds: float) -> bool:
    """Не менялся ли файл дольше `seconds`. Пропавший — не старый: убирать нечего."""
    try:
        return path.stat().st_mtime < time.time() - seconds
    except OSError:
        return False


def initial(room_id: str) -> dict[str, Any]:
    return {
        "roomId": room_id,
        "enabled": False,
        "paused": False,
        "queue": [],
        "position": 0.0,
        "epoch": 0,
        "revision": 0,
        "status": "disabled",
        "error": None,
        "participantId": None,
        "repeat": False,
        "admission": None,
        "updatedAt": now(),
        "lastHumanAt": now(),
    }


class Store:
    def __init__(self, root: Path):
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.root = root
        self.files = root / "audio"
        self.files.mkdir(mode=0o700, exist_ok=True)
        # Недокачанное с площадок (`sources.py`): yt-dlp пишет сюда куски и миниатюру, а в `audio/`
        # переезжает только готовый файл — уборка и подсчёт места не видят чужих полуфайлов.
        self.incoming = root / "incoming"
        self.incoming.mkdir(mode=0o700, exist_ok=True)
        self.db = sqlite3.connect(root / "services.sqlite", isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.execute("PRAGMA busy_timeout=5000")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS music(room_id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS bindings(scope TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS claims(token TEXT PRIMARY KEY, body TEXT NOT NULL, expires_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS receipts(scope TEXT NOT NULL, command_id TEXT NOT NULL, body TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(scope, command_id));
            CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS telegram_links(
                id TEXT PRIMARY KEY, scope TEXT NOT NULL, room_id TEXT NOT NULL, body TEXT NOT NULL,
                created_at INTEGER NOT NULL, revoked_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS telegram_links_scope ON telegram_links(scope, revoked_at);
            CREATE INDEX IF NOT EXISTS telegram_links_room ON telegram_links(room_id, revoked_at);
            CREATE TABLE IF NOT EXISTS cinema_links(
                id TEXT PRIMARY KEY, body TEXT NOT NULL, expires_at INTEGER NOT NULL,
                size INTEGER NOT NULL DEFAULT 0
            );
        """)
        self.links = Links(self.db)

        self.cache = {
            room_id: json.loads(body)
            for room_id, body in self.db.execute("SELECT room_id,body FROM music")
        }
        self.flushed = {}
        # Кто ждёт смены состояния комнаты (долгий опрос, `changed`): `save` будит всех и забывает.
        self.waiters: dict[str, set[asyncio.Future]] = {}
        # Адрес файла воспроизведения с пропуском для комнаты и трека — ставит `create_app` (ключ у него).
        # Нет — в часах нет адресов, и слушатели играют живой дорожкой.
        self.sign: Callable[[str, dict], str | None] | None = None

    def get(self, room_id: str) -> dict:
        return copy.deepcopy(self.cache.get(room_id, initial(room_id)))

    def revision(self, room_id: str) -> int:
        """Сколько раз состояние менялось — без копии всей очереди.

        Цикл воспроизведения спрашивает об этом много раз в секунду, чтобы пауза и
        перемотка были слышны сразу, а не через долю секунды. Копировать ради этого
        сотню треков было бы дорого.
        """
        value = self.cache.get(room_id)
        return value["revision"] if value else 0

    def track(self, room_id: str, track_id: str) -> dict | None:
        """Трек очереди комнаты из кэша — без копии; только для чтения.

        Отдача файла трека (`<audio>` слушателя) приходит десятками запросов диапазонов на
        трек, и копировать ради каждого всю очередь незачем. История «назад» сюда не входит.
        """
        value = self.cache.get(room_id)
        for item in value["queue"] if value else ():
            if item["id"] == track_id:
                return item
        return None

    def save(self, value: dict, *, changed: bool = True):
        """Единственная воронка записи состояния музыки.

        ЧАСЫ. Всё, что меняет воспроизведение, двигает эпоху — команды, конец и отказ трека, включение и
        снятие музыки, истёкший трек в уборке. Поэтому общие часы (`playback.py`) перестраиваются здесь,
        на смене эпохи, а не в каждой такой точке: ни одну нельзя забыть. Запись прежнего выпуска, где
        часов ещё нет, получает их при первой же записи.

        ЖДУЩИЕ. Запись, сменившая ревизию, будит долгий опрос комнаты (`changed`). Отчёты издателя о
        позиции (`changed=False`) ревизию не двигают и никого не будят.
        """
        if changed:
            value["revision"] += 1
            value["updatedAt"] = now()
        if (value.get("clock") or {}).get("epoch") != value["epoch"]:
            value["clock"] = playback.clock_for(value, now())
        self.cache[value["roomId"]] = copy.deepcopy(value)
        if changed:
            self.wake(value["roomId"])
        if not changed and now() - self.flushed.get(value["roomId"], 0) < 1000:
            return
        self.flushed[value["roomId"]] = now()
        self.db.execute(
            "INSERT INTO music VALUES (?,?) ON CONFLICT(room_id) DO UPDATE SET body=excluded.body",
            (value["roomId"], json.dumps(value, ensure_ascii=False)),
        )

    def wake(self, room_id: str) -> None:
        for waiter in self.waiters.pop(room_id, ()):
            if not waiter.done():
                waiter.set_result(None)

    async def changed(self, room_id: str, after: int, timeout: float) -> None:
        """Ждёт, пока ревизия комнаты перестанет быть `after`, но не дольше `timeout` секунд.

        «Перестанет быть», а не «станет больше»: запись о комнате могут забыть и начать заново (`forget`),
        и клиент со старым большим числом иначе ждал бы, пока счёт до него не дорастёт.

        Ожидание кончается записью состояния, сроком или отменой задачи (остановка службы) и за собой
        ничего не оставляет. Клиент, бросивший запрос, его не снимает: сервер об этом не узнаёт, и
        ожидание живёт до своего срока — не дольше `playback.WAIT_MAX`.
        """
        if self.revision(room_id) != after or timeout <= 0:
            return
        waiter = asyncio.get_running_loop().create_future()
        waiting = self.waiters.setdefault(room_id, set())
        waiting.add(waiter)
        try:
            await asyncio.wait_for(waiter, timeout)
        except TimeoutError:
            pass
        finally:
            waiting.discard(waiter)
            if not waiting and self.waiters.get(room_id) is waiting:
                del self.waiters[room_id]

    def rooms(self) -> list[dict]:
        return copy.deepcopy(list(self.cache.values()))

    def public(self, room_id: str) -> dict:
        value = self.get(room_id)
        return {
            key: value[key]
            for key in [
                "roomId",
                "enabled",
                "paused",
                "position",
                "revision",
                "status",
                "error",
                "participantId",
                "repeat",
            ]
        } | {
            # Есть ли куда «назад» (R44): история сыгранных — без самих треков, она служебная.
            "previous": bool(value.get("history")),
            # Общие часы и адреса файлов воспроизведения (`playback.view`). Адрес с пропуском считается
            # на каждый ответ и в состоянии не хранится: его смена раз в час ревизию не двигает.
            "clock": playback.view(
                value, lambda track: self.sign(room_id, track) if self.sign else None
            ),
        } | {
            "queue": [
                {
                    k: track[k]
                    for k in ["id", "title", "artist", "duration", "addedBy", "source"]
                }
                # Обложка — имя файла `<uuid>.jpg`, по которому её отдаёт служба, или `None`.
                | {"cover": track.get("cover")}
                for track in value["queue"]
            ]
        }

    def receipt(self, scope: str, command_id: str) -> dict | None:
        row = self.db.execute(
            "SELECT body FROM receipts WHERE scope=? AND command_id=? AND expires_at>?",
            (scope, command_id, now()),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def remember(self, scope: str, command_id: str, value: dict):
        self.db.execute(
            "INSERT INTO receipts VALUES (?,?,?,?) ON CONFLICT(scope,command_id) DO UPDATE SET body=excluded.body, expires_at=excluded.expires_at",
            (scope, command_id, json.dumps(value), now() + 86400000),
        )

    def binding(self, scope: str) -> dict | None:
        row = self.db.execute(
            "SELECT body FROM bindings WHERE scope=?", (scope,)
        ).fetchone()
        return json.loads(row[0]) if row else None

    def bind(self, scope: str, value: dict):
        self.db.execute(
            "INSERT INTO bindings VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body",
            (scope, json.dumps(value)),
        )

    def unbind(self, scope: str):
        self.db.execute("DELETE FROM bindings WHERE scope=?", (scope,))

    # Привязки Mini App (E09): номер из кнопки `startapp` → беседа и встреча. Отозванная остаётся
    # строкой с `revoked_at`: старая кнопка тогда отвечает «привязка снята», а не «не найдено».
    def put_telegram_link(self, link_id: str, scope: str, room_id: str, body: dict):
        self.db.execute(
            "INSERT INTO telegram_links(id,scope,room_id,body,created_at) VALUES (?,?,?,?,?)",
            (link_id, scope, room_id, json.dumps(body, ensure_ascii=False), now()),
        )

    def update_telegram_link(self, link_id: str, body: dict):
        self.db.execute(
            "UPDATE telegram_links SET body=? WHERE id=?",
            (json.dumps(body, ensure_ascii=False), link_id),
        )

    def _links(self, where: str, args: tuple) -> list[dict]:
        rows = self.db.execute(
            "SELECT id,scope,room_id,body,created_at,revoked_at FROM telegram_links WHERE "
            + where
            + " ORDER BY created_at",
            args,
        ).fetchall()
        return [
            {
                **json.loads(body),
                "id": link_id,
                "scope": scope,
                "roomId": room_id,
                "createdAt": created_at,
                "revokedAt": revoked_at,
            }
            for link_id, scope, room_id, body, created_at, revoked_at in rows
        ]

    def telegram_link(self, link_id: str) -> dict | None:
        found = self._links("id=?", (link_id,))
        return found[0] if found else None

    def active_telegram_link(self, scope: str) -> dict | None:
        found = self._links("scope=? AND revoked_at IS NULL", (scope,))
        return found[-1] if found else None

    def room_telegram_links(self, room_id: str) -> list[dict]:
        return self._links("room_id=? AND revoked_at IS NULL", (room_id,))

    def chat_telegram_links(self, chat_id) -> list[dict]:
        """Действующие привязки беседы во всех её темах (`scope` = `<чат>:<тема>`)."""
        return self._links("scope LIKE ? AND revoked_at IS NULL", (f"{int(chat_id)}:%",))

    def revoke_telegram_link(self, link_id: str):
        self.db.execute(
            "UPDATE telegram_links SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
            (now(), link_id),
        )

    def claim(self, token: str) -> dict | None:
        row = self.db.execute(
            "SELECT body FROM claims WHERE token=? AND expires_at>?", (token, now())
        ).fetchone()
        return json.loads(row[0]) if row else None

    def put_claim(self, token: str, value: dict, ttl: int = 900000):
        self.db.execute(
            "INSERT INTO claims VALUES (?,?,?)", (token, json.dumps(value), now() + ttl)
        )

    def delete_claim(self, token: str):
        self.db.execute("DELETE FROM claims WHERE token=?", (token,))

    def state(self, key: str, default: str = "") -> str:
        row = self.db.execute("SELECT value FROM state WHERE key=?", (key,)).fetchone()
        return row[0] if row else default

    def set_state(self, key: str, value: str):
        self.db.execute(
            "INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )

    def referenced(self) -> set[str]:
        """Файлы, которые держит хоть одна очередь или история «назад»: звук и обложки."""
        return {
            name
            for room in self.cache.values()
            for track in [*room["queue"], *room.get("history", ())]
            for name in files_of(track)
        }

    def shed_history(self) -> bool:
        """
        Забыть историю «назад» во всех комнатах и убрать её файлы, которых не держит ни одна очередь:
        место на сервере кончилось, а история — удобство, а не очередь. `True` — было что забыть.
        """
        files = []
        for room in self.rooms():
            if room.get("history"):
                files += [name for track in room["history"] for name in files_of(track)]
                room["history"] = []
                self.save(room)
        self.prune_files(files)
        return bool(files)

    def prune_files(self, files: list[str]):
        referenced = self.referenced()
        for name in files:
            if name not in referenced:
                (self.files / name).unlink(missing_ok=True)

    def forget(self, room_id: str):
        self.cache.pop(room_id, None)
        self.flushed.pop(room_id, None)
        self.db.execute("DELETE FROM music WHERE room_id=?", (room_id,))
        self.wake(room_id)

    def cleanup(self) -> dict[str, int]:
        """Сроки стора (Р-134: принесённое в комнату — не дольше суток): треки очереди и истории «назад» и
        их файлы, забытые комнаты музыки, расписки, номера ссылок кинозала, осиротевшие и недокачанные
        файлы. Сколько ушло по видам — для `cord_retention_deleted_total`."""
        gone = {"music_track": 0, "music_room": 0, "cinema_link": 0, "audio_file": 0}
        for room in self.rooms():
            expired = [
                track
                for track in room["queue"]
                if track.get("createdAt", 0) <= now() - TRACK_TTL
            ]
            if expired:
                gone["music_track"] += len(expired)
                if room["queue"][0] in expired:
                    room["epoch"] += 1
                    room["position"] = 0.0
                room["queue"] = [
                    track for track in room["queue"] if track not in expired
                ]
                self.save(room)
                self.prune_files(
                    [name for track in expired for name in files_of(track)]
                )
            # История «назад» живёт тем же сроком, что и очередь: старый трек не возвращается.
            stale = [
                track
                for track in room.get("history", [])
                if track.get("createdAt", 0) <= now() - TRACK_TTL
            ]
            if stale:
                gone["music_track"] += len(stale)
                room = self.get(room["roomId"])
                room["history"] = [
                    track for track in room["history"] if track not in stale
                ]
                self.save(room)
                self.prune_files([name for track in stale for name in files_of(track)])
            # Пустая запись о музыке комнаты, которой давно не пользовались, не хранит
            # ничего: очередь пуста, музыка выключена, пропуск бота в комнату протух. А
            # запись остаётся — и не только в файле: весь ledger поднимается в память при
            # старте, то есть каждая встреча, где когда-либо включали музыку, занимает место
            # до перезапуска службы. Ядро свою комнату к этому моменту уже удалило; здесь
            # исчезает её тень. Понадобится снова — `initial()` заведёт запись заново.
            #
            # Срок считается по `lastHumanAt`, а не по `updatedAt`, и это не мелочь:
            # `updatedAt` двигает любая запись, включая ту, что делает сама уборка строкой
            # выше. По нему комната, у которой только что истекла очередь, выглядела бы
            # свежей — и держалась бы ещё сутки после каждой уборки. `lastHumanAt` отвечает
            # на нужный вопрос и меняется только от людей в комнате.
            if (
                not room["enabled"]
                and not room["queue"]
                and room.get("lastHumanAt", room["updatedAt"]) <= now() - TRACK_TTL
            ):
                self.forget(room["roomId"])
                gone["music_room"] += 1
        self.db.execute("DELETE FROM claims WHERE expires_at<=?", (now(),))
        self.db.execute("DELETE FROM receipts WHERE expires_at<=?", (now(),))
        gone["cinema_link"] += self.links.sweep()
        referenced = self.referenced()
        for path in self.files.iterdir():
            # Держит файл только очередь или история, а у них срок — сутки от добавления трека (Р-134).
            if path.name not in referenced and older_than(path, 3600):
                path.unlink(missing_ok=True)
                gone["audio_file"] += 1
        # Куски скачивания, которое оборвалось вместе со службой или отменой, — тот же час.
        for path in self.incoming.iterdir():
            if older_than(path, 3600):
                path.unlink(missing_ok=True)
                gone["audio_file"] += 1
        return gone


# Потолки таблицы номеров ссылок (M12). Уборка по сроку идёт раз в сутки, а флудить вставками можно куда
# чаще: без потолков таблица растёт весь день, а файл SQLite не сжимается никогда. Номеров — не больше
# `LINKS_ROW_CAP`, байт в них — не больше `LINKS_BYTE_CAP` (запись одного номера ≤ 256 КБ,
# `providers/link.RECORD_LIMIT`, и один потолок числа пускал бы в файл до 12 ГиБ). Сверх — уходят самые
# давние по сроку: у всех срок — сутки от последней записи, поэтому «давний срок» = «давно не трогали».
LINKS_ROW_CAP = 50_000
LINKS_BYTE_CAP = 256 * 1024 * 1024
# Потолки проверяются не на каждой записи, а раз в столько записанных номеров или байт (N1): проверка —
# проход по индексу всей таблицы, а пишут в неё из цикла событий службы — прямо во время разбора ссылки.
# Сверх потолка таблица успевает вырасти не больше чем на эту порцию, а подрезается до девяти десятых
# потолка — следующая подрезка через десятую его часть, а не на следующей же записи.
LINKS_CHECK_ROWS = 500
LINKS_CHECK_BYTES = 4 * 1024 * 1024


class Links:
    """
    Ссылки кинозала «По ссылке»: непрозрачный номер → адрес страницы и что на ней нашлось.

    Номер уходит в комнату и в ядро (`watch.open`), а адрес остаётся здесь: по номеру поток
    разбирается снова — у каждого зрителя, через сутки после вставки, после перезапуска службы, —
    и адрес, присланный браузером, служба не берёт никогда. Поэтому таблица на диске, а не память
    процесса. Срок — сутки от последней записи: столько живёт и всё остальное, что принесли в
    комнату. Номеров не больше `LINKS_ROW_CAP`, а байт в них — `LINKS_BYTE_CAP`; лишние — самые
    давние — уходят (M12).
    """

    def __init__(
        self, db: sqlite3.Connection, cap: int = LINKS_ROW_CAP, byte_cap: int = LINKS_BYTE_CAP
    ):
        self.db = db
        self.cap = cap
        self.byte_cap = byte_cap
        self.check_rows = LINKS_CHECK_ROWS
        self.check_bytes = LINKS_CHECK_BYTES
        self._rows = 0
        self._bytes = 0
        columns = {row[1] for row in db.execute("PRAGMA table_info(cinema_links)")}
        if "size" not in columns:
            # Таблица прежнего выпуска — без размера записи: он дописывается один раз, при первом запуске.
            db.execute("ALTER TABLE cinema_links ADD COLUMN size INTEGER NOT NULL DEFAULT 0")
            db.execute("UPDATE cinema_links SET size=length(CAST(body AS BLOB))")
        # Срок, номер и размер — в индексе: подсчёт и подрезка ходят только по нему, мимо самих записей
        # (они лежат в страницах переполнения, и путь через них стоил полмиллисекунды на мегабайт таблицы).
        db.execute("CREATE INDEX IF NOT EXISTS cinema_links_age ON cinema_links(expires_at, id, size)")
        self._trim()

    def get(self, key: str) -> dict | None:
        row = self.db.execute(
            "SELECT body FROM cinema_links WHERE id=? AND expires_at>?", (key, now())
        ).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, key: str, value: dict, ttl: float) -> None:
        self.put_many({key: value}, ttl)

    def put_many(self, values: dict[str, dict], ttl: float) -> None:
        """Сразу несколько — одной записью на диск: серии плейлиста приезжают порцией по тридцать."""
        expires = now() + int(ttl * 1000)
        rows = []
        for key, value in values.items():
            body = json.dumps(value, ensure_ascii=False)
            rows.append((key, body, expires, len(body.encode())))
        # Соединение без неявных транзакций (`isolation_level=None`): порцию объединяет своя.
        self.db.execute("BEGIN")
        try:
            self.db.executemany(
                "INSERT INTO cinema_links(id, body, expires_at, size) VALUES (?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET "
                "body=excluded.body, expires_at=excluded.expires_at, size=excluded.size",
                rows,
            )
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        self.db.execute("COMMIT")
        self._rows += len(rows)
        self._bytes += sum(row[3] for row in rows)
        if self._rows >= self.check_rows or self._bytes >= self.check_bytes:
            self._trim()

    def _trim(self) -> None:
        """Потолки числа и байт: сверх любого — до девяти десятых обоих, самые давние по сроку уходят."""
        self._rows = self._bytes = 0
        rows, size = self.db.execute("SELECT count(*), total(size) FROM cinema_links").fetchone()
        if rows <= self.cap and size <= self.byte_cap:
            return
        self.db.execute(
            "DELETE FROM cinema_links WHERE id IN (SELECT id FROM ("
            "SELECT id, row_number() OVER newest AS place, sum(size) OVER newest AS held FROM cinema_links "
            "WINDOW newest AS (ORDER BY expires_at DESC, id DESC ROWS UNBOUNDED PRECEDING)"
            ") WHERE place > ? OR held > ?)",
            (self.cap * 9 // 10, self.byte_cap * 9 // 10),
        )

    def sweep(self) -> int:
        """Номера, чей срок вышел (сутки от последней записи); сколько ушло."""
        return self.db.execute("DELETE FROM cinema_links WHERE expires_at<=?", (now(),)).rowcount
