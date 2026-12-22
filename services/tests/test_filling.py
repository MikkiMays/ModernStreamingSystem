"""Файл, который играет, пока докачивается (`filling.py`): порядок, перемотка вперёд, отказы, диапазоны."""

import asyncio
import re
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from cord_services import filling
from cord_services.filling import Broken, Filling, Origin, span

DATA = bytes((i * 7 + i // 251) % 256 for i in range(3 * 1024 * 1024))


class Slow(httpx.AsyncByteStream):
    """Ответ площадки кусками; `gate` — сколько байт файла можно отдать прямо сейчас."""

    def __init__(self, site, start, end):
        self.site, self.start, self.end = site, start, end

    async def __aiter__(self):
        at = self.start
        while at < self.end:
            while self.site.held(at):
                await asyncio.sleep(0.001)
            data = DATA[at : min(at + 32768, self.end)]
            at += len(data)
            yield data


class Site:
    def __init__(self):
        self.asked: list[tuple[int, int]] = []
        self.statuses: list[int] = []
        # Места от `hold` и дальше (до `free`) площадка пока не отдаёт.
        self.hold: int | None = None
        self.free: int | None = None
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self.answer))

    def held(self, at):
        return self.hold is not None and at >= self.hold and (self.free is None or at < self.free)

    async def answer(self, request):
        a, b = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", request.headers["range"]).groups())
        self.asked.append((a, b + 1))
        if self.statuses and (status := self.statuses.pop(0)) != 206:
            return httpx.Response(status)
        return httpx.Response(
            206, headers={"content-range": f"bytes {a}-{b}/{len(DATA)}"}, stream=Slow(self, a, b + 1)
        )


class FillingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.site = Site()
        self.renewed = 0
        self.origin = Origin("https://media.test/a", len(DATA), "audio/webm")
        for patcher in (patch.object(filling, "BACKOFF", (0, 0, 0)), patch.object(filling, "REFUSED_PAUSE", 0), patch.object(filling, "CHUNK", 1024 * 1024)):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def renew(self):
        self.renewed += 1
        return self.origin

    def make(self, **extra):
        made = Filling(
            self.root / "part", self.root / "done", self.origin, self.site.client, extra.pop("source", self.renew), **extra
        )
        self.addAsyncCleanup(made.close)
        return made

    async def all(self, made, start=0, end=len(DATA)):
        return b"".join([data async for data in made.read(start, end)])

    async def test_the_whole_file_arrives_in_chunks_and_moves_into_place(self):
        made = self.make()
        self.assertEqual(await self.all(made), DATA)
        await made.task
        self.assertTrue(made.complete)
        self.assertEqual((self.root / "done").read_bytes(), DATA)
        self.assertFalse((self.root / "part").exists())
        self.assertEqual(self.site.asked, [(0, 1 << 20), (1 << 20, 2 << 20), (2 << 20, 3 << 20)])
        # Готовый файл читается так же.
        self.assertEqual(await self.all(made, 5, 1000), DATA[5:1000])

    async def test_the_head_is_playable_long_before_the_end(self):
        self.site.hold = 300_000
        made = self.make()
        await asyncio.wait_for(made.head(), 2)
        self.assertEqual(await self.all(made, 0, 1000), DATA[:1000])
        self.assertFalse(made.complete)
        self.assertFalse((self.root / "done").exists())

    async def test_a_seek_ahead_is_served_first_and_the_gap_is_filled_later(self):
        # Площадка застряла в начале, а человек перемотал к концу.
        self.site.hold, self.site.free = 600_000, 2_500_000
        made = self.make()
        await made.head()
        far = asyncio.create_task(self.all(made, 2_600_000, 2_700_000))
        await asyncio.sleep(0.02)
        self.site.hold = 640_000
        self.assertEqual(await asyncio.wait_for(far, 2), DATA[2_600_000:2_700_000])
        self.assertIn(2_600_000, [start for start, _ in self.site.asked])
        self.site.hold = None
        self.assertEqual(await asyncio.wait_for(self.all(made), 5), DATA)
        await made.task
        self.assertEqual((self.root / "done").read_bytes(), DATA)

    async def test_a_refused_address_is_renewed_and_the_work_goes_on(self):
        # Случайные отказы — тот же адрес ещё раз; `REFUSALS` подряд — новый.
        for statuses, renewed in (([206, 403, 403, 403, 206], 0), ([206] + [403] * 4, 1)):
            with self.subTest(statuses=statuses):
                self.site.statuses, self.renewed = list(statuses), 0
                made = self.make()
                self.assertEqual(await self.all(made), DATA)
                self.assertEqual(self.renewed, renewed)
                await made.task

    async def test_an_address_that_opens_later_is_not_asked_before(self):
        self.origin = Origin("https://media.test/a", len(DATA), "audio/webm", {}, time.time() + 0.15)
        made = self.make()
        await asyncio.sleep(0.05)
        self.assertEqual(self.site.asked, [])
        self.assertEqual(await self.all(made, 0, 100), DATA[:100])

    async def test_another_file_behind_the_new_address_is_not_glued_on(self):
        async def other():
            return Origin("https://media.test/b", 5, "audio/webm")

        self.site.statuses = [206] + [403] * 9
        made = self.make(source=other)
        with self.assertRaises(Broken):
            await self.all(made)
        self.assertFalse((self.root / "part").exists())
        self.assertFalse((self.root / "done").exists())

    async def test_endless_refusals_end_and_wake_everyone(self):
        self.site.statuses = [500] * 20
        made = self.make()
        readers = [asyncio.create_task(self.all(made, at, at + 10)) for at in (0, 2_000_000)]
        for reader in readers:
            with self.assertRaises(Broken):
                await asyncio.wait_for(reader, 2)
        self.assertEqual(len(self.site.asked), filling.ATTEMPTS)

    async def test_an_unwanted_file_stops_and_leaves_nothing(self):
        wanted = True
        self.site.hold = 100_000
        made = self.make(wanted=lambda: wanted)
        await asyncio.sleep(0.02)
        wanted, self.site.hold = False, None
        await asyncio.gather(made.task, return_exceptions=True)
        self.assertFalse((self.root / "part").exists())
        self.assertEqual(len(self.site.asked), 1)


class SpanTests(unittest.TestCase):
    def test_ranges(self):
        for header, answer in (
            (None, (0, 100)),
            ("bytes=0-", (0, 100)),
            ("bytes=10-19", (10, 20)),
            ("bytes=90-500", (90, 100)),
            ("bytes=-10", (90, 100)),
            ("bytes=-500", (0, 100)),
            ("bytes=100-", None),
            ("bytes=-0", None),
            ("bytes=20-10", None),
            ("bytes=0-1,5-6", (0, 100)),
            ("lines=1", (0, 100)),
        ):
            with self.subTest(header=header):
                self.assertEqual(span(header, 100), answer)
