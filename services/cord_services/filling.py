"""Файл, который уже играет, пока ещё докачивается (22.12.2026).

ЗАЧЕМ. Трек с YouTube вставал в очередь только целиком: разбор (2–3 с), скачивание, перекодирование во FLAC —
около шести секунд на обычную песню и десятки на часовой микс, — а потом слушатель тянул FLAC в восемь раз
больше исходника. Теперь в очередь трек встаёт, как только пришло начало файла: слушатель и издатель читают
его отсюда, а остальное докачивается у них за спиной — как у самого YouTube.

КАК. Размер площадка называет сразу, поэтому на диске лежит файл полного размера с дырами, а здесь — список
готовых отрезков. Качает одна задача: подряд от начала, кусками (`CHUNK`: длинный запрос целого файла YouTube
замедляет). Кто-то ждёт место, до которого ещё далеко (перемотка), — задача бросает текущий кусок и идёт
туда, а пропущенное добирает потом. Читатель получает байты по мере прихода и ждёт только те, которых нет.

ГДЕ ЛЕЖИТ. До последнего байта — в `incoming/`, готовый переезжает в `files/` одним переименованием: файл в
`files/` всегда целый, и обрыв службы посреди скачивания не оставит дырявого трека под видом настоящего.

ОТКАЗ. Адрес звука живёт часы, но YouTube отвечает 403 и на свежий — случайно, примерно на
каждый третий запрос, а тот же адрес сразу после отдаёт (замер 22.12.2026). Поэтому отказ — это быстрый повтор
(`REFUSED_PAUSE`), и только `REFUSALS` отказов подряд — новый адрес (`source`, полторы секунды); сделанное остаётся. Сбои подряд без единого нового байта — не больше `ATTEMPTS`, и всё:
читатели получают `Broken`, файл убирается.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

import httpx

logger = logging.getLogger(__name__)

# Один запрос к площадке — не больше этого: на длинный запрос целого файла YouTube отдаёт звук медленно.
CHUNK = 10 * 1024 * 1024
PIECE = 64 * 1024
# Ждут место не дальше этого от того, что уже качается, — оно придёт само, прыгать незачем.
# Через сколько скачанного спрашивать, нужен ли трек ещё: ответ обходит очереди всех комнат.
CHECK = 1024 * 1024
NEAR = 512 * 1024
# С этого трек готов звучать: заголовок с указателем мест и первые ≈ 15 с звука Opus.
HEAD = 256 * 1024
# Неудач подряд, после которых ни байта не прибавилось.
ATTEMPTS = 4
BACKOFF = (0.3, 1.0, 2.5)
# Отказов (403) подряд, после которых адрес считается протухшим, и пауза между повторами.
REFUSALS = 4
REFUSED_PAUSE = 0.1
# Сколько раз за файл просим новый адрес.
RENEWALS = 3
PATIENCE = 8.0
# Площадка молчит посреди ответа.
TIMEOUT = httpx.Timeout(15, connect=8)


class Broken(Exception):
    """Источник не отдал файл до конца."""


class Refused(Exception):
    """Отказ, после которого надо просто спросить ещё раз: счёт у него свой (`REFUSALS`, `RENEWALS`)."""


@dataclass(frozen=True)
class Origin:
    """Где лежит звук у площадки: адрес, заголовки, с которыми его отдают, и полный размер."""

    url: str
    size: int
    mime: str
    headers: dict[str, str] = field(default_factory=dict)
    # С какого момента (секунды эпохи) площадка отдаёт по этому адресу: раньше — отказ.
    since: float = 0
    # Каким выходом наружу адрес получен (`cinema/exits.py`; `None` — выход у площадки один) и клиент этого
    # выхода: адрес привязан к IP, другой выход получит 403. Новый адрес бывает уже от другого выхода.
    exit: int | None = None
    client: httpx.AsyncClient | None = field(default=None, repr=False, compare=False)


class Filling:
    """Один докачиваемый файл. `source` — новый адрес того же звука взамен отказавшего."""

    def __init__(
        self,
        partial: Path,
        target: Path,
        origin: Origin,
        client: httpx.AsyncClient,
        source: Callable[[], Awaitable[Origin]],
        wanted: Callable[[], bool] = lambda: True,
    ):
        self.partial, self.target = partial, target
        self.origin, self.client, self.source, self.wanted = origin, client, source, wanted
        self.size, self.mime = origin.size, origin.mime
        self.error: Exception | None = None
        self.complete = False
        # Готовые отрезки [начало, конец) по возрастанию, без касаний.
        self._spans: list[tuple[int, int]] = []
        # Места, которых сейчас ждут читатели, в порядке прихода.
        self._waiting: dict[object, int] = {}
        self._news = asyncio.Event()
        # Отказов подряд у нынешнего адреса и сколько адресов уже сменили.
        self._refused = self._renewed = 0
        with partial.open("xb") as made:
            made.truncate(self.size)
        self._file = partial.open("r+b", buffering=0)
        self.task = asyncio.create_task(self._run(), name="music-filling")

    # ---------- чтение ----------

    def ready(self, at: int) -> int:
        """До какого места подряд от `at` файл уже есть; `at`, если этого байта ещё нет."""
        for start, end in self._spans:
            if start <= at < end:
                return end
        return at

    async def until(self, at: int, end: int) -> int:
        """Ждёт хотя бы один байт с места `at`; ответ — докуда (не дальше `end`) можно читать."""
        token = object()
        try:
            while True:
                have = self.ready(at)
                if have > at:
                    return min(have, end)
                if self.error is not None:
                    raise Broken() from self.error
                self._waiting[token] = at
                await self._news.wait()
        finally:
            self._waiting.pop(token, None)

    async def head(self) -> None:
        """Ждёт начало файла (`HEAD`)."""
        goal, at = min(HEAD, self.size), 0
        while at < goal:
            at = await self.until(at, goal)

    async def read(self, start: int, end: int) -> AsyncIterator[bytes]:
        """Байты [start, end) по мере прихода. Свой дескриптор: переезд готового файла чтению не мешает."""
        with (self.target if self.complete else self.partial).open("rb", buffering=0) as file:
            at = start
            while at < end:
                stop = min(await self.until(at, end), at + PIECE)
                data = os.pread(file.fileno(), stop - at, at)
                if not data:
                    raise Broken()
                at += len(data)
                yield data

    # ---------- скачивание ----------

    def _add(self, start: int, end: int) -> None:
        spans = []
        for a, b in self._spans:
            if b < start or a > end:
                spans.append((a, b))
            else:
                start, end = min(start, a), max(end, b)
        self._spans = sorted([*spans, (start, end)])
        news, self._news = self._news, asyncio.Event()
        news.set()

    def _gap(self) -> tuple[int, int] | None:
        """Что качать дальше: место, которого ждут дольше всех, иначе — первая дыра от начала."""
        waited = next((at for at in self._waiting.values() if self.ready(at) == at), None)
        at = waited if waited is not None else self.ready(0)
        if at >= self.size:
            return None
        following = min((a for a, _ in self._spans if a > at), default=self.size)
        return at, min(following, at + CHUNK)

    def _elsewhere(self, at: int) -> bool:
        """Ждут ли места, до которого отсюда далеко, — и никого, кто ждёт то, что сейчас придёт."""
        places = [place for place in self._waiting.values() if self.ready(place) == place]
        return bool(places) and not any(at <= place <= at + NEAR for place in places)

    async def _run(self) -> None:
        failures = 0
        try:
            while (gap := self._gap()) is not None:
                if not self.wanted():
                    raise asyncio.CancelledError()
                before = sum(b - a for a, b in self._spans)
                try:
                    await self._fetch(*gap)
                    failures = 0
                except Refused:
                    await asyncio.sleep(REFUSED_PAUSE)
                except (httpx.HTTPError, Broken, OSError) as error:
                    if sum(b - a for a, b in self._spans) > before:
                        failures = 0
                    failures += 1
                    if failures >= ATTEMPTS or isinstance(error, OSError):
                        raise
                    logger.info("музыка: докачка запнулась (%d): %s", failures, type(error).__name__)
                    await asyncio.sleep(BACKOFF[min(failures, len(BACKOFF)) - 1])
            # Обычная песня — один кусок: пока он шёл, трек могли снять, и готовый файл лёг бы сиротой.
            if not self.wanted():
                raise asyncio.CancelledError()
            self._file.close()
            os.replace(self.partial, self.target)
            self.complete = True
        except asyncio.CancelledError:
            self._fail(Broken("отменено"))
            raise
        except Exception as error:  # отказ площадки, сети или диска — читателям и очереди, а не в никуда
            logger.warning("музыка: файл не докачан: %s", type(error).__name__)
            self._fail(error)

    def _fail(self, error: Exception) -> None:
        self.error = error
        self._file.close()
        self.partial.unlink(missing_ok=True)
        news, self._news = self._news, asyncio.Event()
        news.set()

    async def _fetch(self, start: int, end: int) -> None:
        # Не дольше нескольких секунд: чужим часам верим, но не настолько, чтобы ждать минуты.
        await asyncio.sleep(min(max(self.origin.since - time.time(), 0), PATIENCE))
        headers = {**self.origin.headers, "Range": f"bytes={start}-{end - 1}", "Accept-Encoding": "identity"}
        client = self.origin.client or self.client
        async with client.stream("GET", self.origin.url, headers=headers, timeout=TIMEOUT) as response:
            if response.status_code in (401, 403, 404, 410):
                self._refused += 1
                if self._refused < REFUSALS:
                    raise Refused()
                if self._renewed >= RENEWALS:
                    raise Broken()
                self._renewed += 1
                logger.info("музыка: адрес звука протух (%d) — спрашиваем новый", response.status_code)
                fresh = await self.source()
                # Другой размер или вид — другой файл: дописывать его к начатому нельзя.
                if (fresh.size, fresh.mime) != (self.size, self.mime):
                    raise Broken()
                self.origin, self._refused = fresh, 0
                raise Refused()
            whole = response.status_code == 200 and start == 0 and end == self.size
            if not whole and not (
                response.status_code == 206
                and response.headers.get("content-range") == f"bytes {start}-{end - 1}/{self.size}"
            ):
                raise Broken()
            self._refused = 0
            at = asked = start
            async for data in response.aiter_bytes(PIECE):
                data = data[: end - at]
                view = memoryview(data)
                done = 0
                while done < len(view):
                    done += os.pwrite(self._file.fileno(), view[done:], at + done)
                self._add(at, at + len(data))
                at += len(data)
                if at >= end or self._elsewhere(at):
                    return
                if at - asked >= CHECK:
                    asked = at
                    if not self.wanted():
                        raise asyncio.CancelledError()
            raise Broken()

    async def close(self) -> None:
        """Бросить: файл больше не нужен или служба останавливается."""
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        # Отменили раньше первого шага: `_run` не начинался и за собой не убрал.
        if not self.complete and self.error is None:
            self._fail(Broken("отменено"))


RANGE = re.compile(r"bytes=(\d*)-(\d*)")


def span(header: str | None, size: int) -> tuple[int, int] | None:
    """Диапазон запроса [начало, конец); нет заголовка или он не один отрезок — весь файл; `None` — мимо файла."""
    found = RANGE.fullmatch(header.strip()) if header else None
    if found is None or not (found[1] or found[2]):
        return 0, size
    if not found[1]:
        length = min(int(found[2]), size)
        return (size - length, size) if length else None
    start = int(found[1])
    end = min(int(found[2]) + 1, size) if found[2] else size
    return (start, end) if start < end else None
