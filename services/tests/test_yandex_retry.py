"""
Яндекс Музыка: мигнувший отказ не доходит до человека, а окончательный — виден в журнале.

22.12.2026, замер с адреса продукта без аккаунта: на четвёртый запрос за 0,6 с `api.music.yandex.net` отвечает
`429` страницей капчи (`X-Yandex-Captcha: 429`), а через 0,7 с — снова `200`. Одно добавление трека — три-четыре
запроса подряд, и повтора у службы не было: человек видел «временно не ответила», а журнал молчал.
"""

import asyncio
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException
from yandex_music.exceptions import BadRequestError, NetworkError, NotFoundError, TimedOutError, UnauthorizedError

from test_services import Fixture, ROOM, audio
from cord_services.refusal import Refusal
from cord_services.yandex import Yandex

SCOPE = "room:" + ROOM
TITLE, TOKEN = "Тайное Название", "SECRET_TOKEN"
CAPTCHA = NetworkError("Unknown HTTPError (429): b'<!DOCTYPE html>'")


class RetryFixture(Fixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.yandex = self.app.state.yandex
        self.fake = SimpleNamespace()
        self.yandex.client_factory = lambda *args, **kwargs: self.fake
        self.yandex.save(SCOPE, {"token": TOKEN, "name": "Tester"})
        self.track = SimpleNamespace(
            id=123, title=TITLE, artists=[SimpleNamespace(name="Artist")], duration_ms=1000, available=True
        )
        self.link = AsyncMock(side_effect=[f"https://cdn.yandex.net/{n}.mp3" for n in range(9)])
        self.fake.tracks = AsyncMock(return_value=[self.track])
        self.fake.tracks_download_info = AsyncMock(
            return_value=[
                SimpleNamespace(
                    preview=False,
                    codec="mp3",
                    bitrate_in_kbps=320,
                    download_info_url="https://music.yandex.ru/download-info/123",
                    get_direct_link_async=self.link,
                )
            ]
        )
        wav = self.root / "source.wav"
        audio(wav)
        self.data = wav.read_bytes()
        self.answers, self.asked = [], []

        def respond(request):
            self.asked.append(request.url.path)
            answer = self.answers.pop(0) if self.answers else 200
            if isinstance(answer, Exception):
                raise answer
            return httpx.Response(answer, content=self.data if answer == 200 else b"")

        await self.yandex.http.aclose()
        self.yandex.http = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        self.enterContext(patch("cord_services.yandex.PAUSES", (0, 0)))

    async def add(self, command=None):
        return await self.yandex.enqueue(ROOM, SCOPE, "123", command or str(uuid.uuid4()), "Tester")

    def queue(self):
        return self.store.get(ROOM)["queue"]


class QuestionTests(RetryFixture):
    async def test_a_passing_refusal_of_each_step_does_not_reach_the_person(self):
        good = self.fake.tracks_download_info.return_value
        self.fake.tracks = AsyncMock(side_effect=[CAPTCHA, [self.track]])
        self.fake.tracks_download_info = AsyncMock(side_effect=[TimedOutError(), good])
        self.link.side_effect = [NetworkError("Bad Gateway"), "https://cdn.yandex.net/a.mp3"]
        await self.add()
        self.assertEqual(len(self.queue()), 1)

    async def test_search_is_repeated_too(self):
        found = SimpleNamespace(tracks=SimpleNamespace(results=[self.track]))
        self.fake.search = AsyncMock(side_effect=[CAPTCHA, CAPTCHA, found])
        self.assertEqual(len(await self.yandex.search(SCOPE, "песня")), 1)

    async def test_a_lasting_limit_is_said_with_an_action_and_logged_without_private_things(self):
        self.fake.search = AsyncMock(side_effect=CAPTCHA)
        with self.assertLogs("cord_services.yandex", "WARNING") as log:
            with self.assertRaises(Refusal) as refused:
                await self.yandex.search(SCOPE, TITLE)
        self.assertEqual((refused.exception.status_code, refused.exception.code), (503, "MUSIC_BUSY"))
        self.assertIn("через минуту", refused.exception.detail)
        self.assertEqual(self.fake.search.await_count, 3)
        said = "\n".join(log.output)
        self.assertIn("поиск", said)
        self.assertIn("429", said)
        for private in (TITLE, TOKEN, "DOCTYPE", "http"):
            self.assertNotIn(private, said)

    async def test_an_answer_is_not_asked_again(self):
        for error, status in ((BadRequestError("x"), 502), (NotFoundError("x"), 502), (UnauthorizedError("x"), 401)):
            with self.subTest(error=type(error).__name__):
                self.fake.search = AsyncMock(side_effect=error)
                with self.assertRaises(HTTPException) as refused:
                    await self.yandex.search(SCOPE, "песня")
                self.assertEqual(refused.exception.status_code, status)
                self.assertEqual(self.fake.search.await_count, 1)

    async def test_the_whole_question_has_one_deadline(self):
        yandex = Yandex(self.store, self.app.state.music, "s" * 32)
        self.addAsyncCleanup(yandex.http.aclose)
        with patch("cord_services.yandex.DEADLINE", 0.05), patch("cord_services.yandex.PAUSES", (60, 60)):
            with self.assertRaises(HTTPException) as refused:
                await yandex.request(AsyncMock(side_effect=CAPTCHA))
        self.assertEqual(refused.exception.status_code, 503)


class DownloadTests(RetryFixture):
    async def test_a_broken_download_takes_a_fresh_link_and_queues_one_track(self):
        for first in (httpx.ReadError("оборвалось"), 403, 410, 503):
            with self.subTest(first=first):
                before = len(self.queue())
                self.asked.clear()
                self.answers = [first]
                command = str(uuid.uuid4())
                await self.add(command)
                await self.add(command)
                self.assertEqual(len(self.queue()), before + 1)
                # Прямая ссылка живёт минуту — повтор идёт по новой.
                self.assertEqual(len(set(self.asked)), 2)

    async def test_a_download_that_never_works_leaves_nothing_behind(self):
        self.answers = [httpx.ReadError("x")] * 3
        with self.assertLogs("cord_services.yandex", "WARNING") as log:
            with self.assertRaises(HTTPException) as refused:
                await self.add()
        self.assertEqual(refused.exception.status_code, 502)
        self.assertEqual(len(self.asked), 3)
        self.assertEqual(self.queue(), [])
        self.assertEqual(list(self.store.files.iterdir()), [])
        said = "\n".join(log.output)
        self.assertIn("ReadError", said)
        for private in (TITLE, TOKEN, "cdn.yandex", "123"):
            self.assertNotIn(private, said)

    async def test_too_big_is_an_answer_not_a_failure(self):
        with patch("cord_services.yandex.MAX_FILE", 10):
            with self.assertRaises(HTTPException) as refused:
                await self.add()
        self.assertEqual(refused.exception.status_code, 413)
        self.assertEqual(len(self.asked), 1)
        self.assertEqual(list(self.store.files.iterdir()), [])

    async def test_a_hanging_download_does_not_hold_the_room_forever(self):
        async def hang(request):
            await asyncio.sleep(60)

        await self.yandex.http.aclose()
        self.yandex.http = httpx.AsyncClient(transport=httpx.MockTransport(hang))
        with patch("cord_services.yandex.DOWNLOAD_SECONDS", 0.05):
            with self.assertRaises(HTTPException) as refused:
                await self.add()
        self.assertEqual(refused.exception.status_code, 504)
        self.assertFalse(self.app.state.music.locks["yandex-enqueue:" + ROOM].locked())


if __name__ == "__main__":
    unittest.main()
