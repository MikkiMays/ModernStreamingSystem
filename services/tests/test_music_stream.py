"""Трек YouTube играет, пока докачивается: очередь, выдача слушателю, издатель, отказы, перезапуск, картинки."""

import asyncio
import re
import subprocess
import threading
import uuid
from unittest.mock import patch

import httpx
from fastapi import HTTPException

from test_services import Fixture, GUEST, ROOM
from cord_services import art, filling, keys, music, playback, sources
from cord_services.store import TRACK_TTL, now

VIDEO = "dQw4w9WgXcQ"
PAGE = f"https://www.youtube.com/watch?v={VIDEO}"
LINK = f"/api/v1/services/rooms/{ROOM}/music/link"
SEARCH = f"/api/v1/services/rooms/{ROOM}/music/search"


def song(path, seconds=120):
    """Opus в WebM с указателем мест в начале — как отдаёт YouTube. Шум, чтобы файл весил по-настоящему."""
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"anoisesrc=d={seconds}:r=48000:a=0.3", "-ac", "2",
         "-c:a", "libopus", "-b:a", "128k", "-f", "webm", "-cues_to_front", "1", "-y", str(path)],
        check=True,
    )  # fmt: skip


class StreamFixture(Fixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.integrations_allowed = True
        made = self.root / "song.webm"
        song(made)
        self.data = made.read_bytes()
        # Сколько байт файла площадка пока готова отдать и чем отвечает.
        self.open = len(self.data)
        self.status = 206
        self.ranges = []
        self.resolved = 0
        self.info = {
            "id": VIDEO, "title": "Song", "channel": "Artist", "duration": 120, "live_status": "not_live",
            "ext": "webm", "acodec": "opus", "vcodec": "none", "protocol": "https",
            "filesize": len(self.data), "url": "https://rr1.googlevideo.com/a", "http_headers": {"User-Agent": "UA"},
        }  # fmt: skip
        self.sources = self.app.state.sources
        site = httpx.AsyncClient(transport=httpx.MockTransport(self.site))
        self.addAsyncCleanup(site.aclose)
        self.addAsyncCleanup(self.music.close)
        self.sources.client = lambda platform: site
        self.sources.art.client = lambda platform: site

        def run(platform, options, work):
            test = self

            class Ydl:
                def extract_info(self, page, download=False):
                    test.assertFalse(download)
                    test.resolved += 1
                    return dict(test.info)

            return work(Ydl())

        for patcher in (
            patch.object(self.sources, "_run", side_effect=run),
            patch.object(filling, "BACKOFF", (0, 0, 0)),
            patch.object(filling, "REFUSED_PAUSE", 0),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def site(self, request):
        if request.url.host == "i.ytimg.com":
            return httpx.Response(200, headers={"content-type": "image/jpeg"}, content=self.picture())
        a, b = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", request.headers["range"]).groups())
        self.ranges.append(a)
        if self.status != 206:
            return httpx.Response(self.status)
        test = self

        class Body(httpx.AsyncByteStream):
            async def __aiter__(self):
                at = a
                while at <= b:
                    while at >= test.open and test.status == 206:
                        await asyncio.sleep(0.001)
                    if test.status != 206:
                        raise httpx.ReadError("оборвалось")
                    piece = test.data[at : min(at + 16384, b + 1)]
                    at += len(piece)
                    yield piece

        return httpx.Response(206, headers={"content-range": f"bytes {a}-{b}/{len(self.data)}"}, stream=Body())

    def picture(self):
        path = self.root / "p.jpg"
        if not path.exists():
            subprocess.run(
                ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180", "-frames:v", "1", str(path)],
                check=True,
            )
        return path.read_bytes()

    async def add(self, command=None):
        return await self.client.post(
            LINK, headers=self.headers(GUEST),
            json={"url": f"https://youtu.be/{VIDEO}", "commandId": command or str(uuid.uuid4())},
        )  # fmt: skip

    def address(self, item):
        return playback.audio_url(self.app.state.music_key, ROOM, item, now(), TRACK_TTL)


class StreamTests(StreamFixture):
    async def test_the_track_is_queued_and_audible_before_the_file_is_whole(self):
        self.open = 400_000
        response = await asyncio.wait_for(self.add(), 10)
        self.assertEqual(response.status_code, 200, response.text)
        shown = response.json()["queue"][0]
        self.assertEqual((shown["title"], shown["artist"], shown["source"]), ("Song", "Artist", "youtube"))
        self.assertRegex(shown["cover"], r"\.jpg$")
        # Ни адреса площадки, ни страницы, ни имени файла слушателю не говорят.
        for secret in ("googlevideo", '"page"', ".webm"):
            self.assertNotIn(secret, response.text)
        item = self.store.get(ROOM)["queue"][0]
        self.assertAlmostEqual(item["duration"], 120, delta=1)
        self.assertFalse((self.store.files / item["file"]).exists())
        # Слушатель: диапазон с известным полным размером, вид — как у площадки.
        part = await self.client.get(self.address(item), headers={"Range": "bytes=100-299"})
        self.assertEqual((part.status_code, part.content), (206, self.data[100:300]))
        self.assertEqual(part.headers["content-range"], f"bytes 100-299/{len(self.data)}")
        self.assertEqual(part.headers["content-type"], "audio/webm")
        self.assertEqual(part.headers["accept-ranges"], "bytes")
        # Издатель: тот же маршрут на петле, а не путь к файлу.
        source = await self.music.source_of(ROOM, item)
        self.assertTrue(source.startswith("http://127.0.0.1:18100/api/v1/services/rooms/"))
        # Квота считает весь файл, хотя он ещё не пришёл.
        self.assertEqual(self.music.weight(item["file"]), len(self.data))
        # Пришёл целиком — лежит на месте, и всё то же отдаётся с диска.
        self.open = len(self.data)
        await self.music.fillings[item["file"]].task
        await asyncio.sleep(0)
        self.assertEqual(self.music.fillings, {})
        self.assertEqual((self.store.files / item["file"]).read_bytes(), self.data)
        whole = await self.client.get(self.address(item))
        self.assertEqual((whole.status_code, whole.content), (200, self.data))
        self.assertEqual(whole.headers["content-type"], "audio/webm")
        self.assertEqual(await self.music.source_of(ROOM, item), str(self.store.files / item["file"]))
        self.assertEqual(list(self.store.incoming.iterdir()), [])

    async def test_open_ranges_answer_206_and_a_miss_answers_416(self):
        self.open = 400_000
        await self.add()
        item = self.store.get(ROOM)["queue"][0]
        miss = await self.client.get(self.address(item), headers={"Range": f"bytes={len(self.data)}-"})
        self.assertEqual((miss.status_code, miss.headers["content-range"]), (416, f"bytes */{len(self.data)}"))
        self.open = len(self.data)
        opened = await self.client.get(self.address(item), headers={"Range": "bytes=0-"})
        self.assertEqual((opened.status_code, opened.content), (206, self.data))

    async def test_a_removed_track_stops_downloading(self):
        self.open = 400_000
        with patch.object(filling, "CHUNK", 500_000):
            await self.add()
            item = self.store.get(ROOM)["queue"][0]
            job = self.music.fillings[item["file"]]
            await self.music.command(
                ROOM, {"commandId": str(uuid.uuid4()), "action": "remove", "trackId": item["id"]}
            )
            self.open = len(self.data)
            await asyncio.gather(job.task, return_exceptions=True)
        self.assertEqual(list(self.store.incoming.iterdir()), [])
        self.assertFalse((self.store.files / item["file"]).exists())
        self.assertIsNone(self.store.get(ROOM)["error"])

    async def test_a_platform_that_gave_up_midway_is_said_and_the_next_track_plays(self):
        self.open = 400_000
        await self.add()
        await self.add()
        first, second = self.store.get(ROOM)["queue"]
        # Второй ещё не докачан, но и не отказал: иначе исход решал бы порядок двух отказов.
        await self.music.fillings[second["file"]].close()
        await asyncio.sleep(0)
        self.status = 500
        await asyncio.gather(*(job.task for job in list(self.music.fillings.values())), return_exceptions=True)
        await asyncio.gather(*self.music.failing)
        state = self.store.get(ROOM)
        self.assertIn("перестала отдавать", state["error"])
        # Второй ждёт своей очереди: дойдёт черёд — попробуем снова.
        self.assertEqual([t["id"] for t in state["queue"]], [second["id"]])
        self.status, self.open = 206, len(self.data)
        self.assertIsNotNone(await self.music.source_of(ROOM, second))

    async def test_a_restart_midway_starts_the_file_again(self):
        self.open = 400_000
        await self.add()
        item = self.store.get(ROOM)["queue"][0]
        await self.music.fillings[item["file"]].close()
        await asyncio.sleep(0)
        self.assertEqual(self.music.fillings, {})
        self.open = len(self.data)
        # Слушатель пришёл раньше издателя — докачка начинается и ради него, и она одна на всех.
        replies = await asyncio.gather(*(self.client.get(self.address(item)) for _ in range(3)))
        self.assertEqual([r.content == self.data for r in replies], [True] * 3)

    async def test_a_refused_start_falls_back_to_the_whole_download(self):
        self.status = 403
        with patch.object(self.sources, "_download", side_effect=RuntimeError("дошли до запасного пути")):
            with self.assertRaises(RuntimeError):
                await self.add()
        self.assertEqual(self.store.get(ROOM)["queue"], [])
        self.assertEqual(list(self.store.files.iterdir()), [])

    async def test_a_preview_is_not_a_track(self):
        self.info["duration"] = 300
        refused = await self.add()
        self.assertEqual(refused.status_code, 403)
        self.assertIn("фрагмент", refused.json()["detail"])
        self.assertEqual((self.store.get(ROOM)["queue"], list(self.store.files.iterdir())), ([], []))

    async def test_formats_the_player_cannot_take_go_the_old_way(self):
        good = self.sources._origin(self.info)
        self.assertEqual((good.size, good.mime), (len(self.data), "audio/webm"))
        for bad in (
            {"protocol": "m3u8_native"}, {"filesize": None}, {"acodec": "vorbis"}, {"vcodec": "vp9"},
            {"ext": "mp3"}, {"filesize": 51 * 1024 * 1024}, {"url": None},
        ):  # fmt: skip
            with self.subTest(bad=bad):
                self.assertIsNone(self.sources._origin({**self.info, **bad}))

    async def test_the_first_found_is_resolved_ahead_and_the_click_costs_nothing(self):
        entries = [{"id": VIDEO, "title": "Song", "duration": 120}, {"id": "AAAAAAAAAAA", "title": "B", "duration": 5}]
        with patch.object(self.sources.ytdlp, "extract", return_value={"entries": entries}):
            found = await self.client.post(
                SEARCH, headers=self.headers(GUEST), json={"source": "youtube", "query": "song"}
            )
        self.assertEqual(found.status_code, 200)
        await asyncio.gather(*self.sources._warming)
        self.assertEqual(self.resolved, 1)
        self.assertEqual((await self.add()).status_code, 200)
        self.assertEqual(self.resolved, 1)


class ExitTests(StreamFixture):
    """Адрес googlevideo привязан к выходу, которым получен: за звуком идут им же (`cinema/exits.py`)."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.exit = 1
        self.used = []
        self.refusing = set()
        run = self.sources._run

        def client(platform, exit=None):
            async def site(request):
                self.used.append(exit)
                return httpx.Response(403) if exit in self.refusing else await self.site(request)

            found = httpx.AsyncClient(transport=httpx.MockTransport(site))
            self.addAsyncCleanup(found.aclose)
            return found

        self.sources.client = client
        self.enterContext(
            patch.object(self.sources, "_run", lambda *args: {**run(*args), "cord_exit": self.exit})
        )

    async def test_the_sound_is_fetched_through_the_exit_that_resolved_it(self):
        response = await self.add()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(set(self.used), {1})

    async def test_a_new_address_from_another_exit_brings_its_client(self):
        self.refusing = {1}
        resolve = self.sources._resolve

        async def fresh(*args, **options):
            if options.get("fresh"):
                self.exit = 0
            return await resolve(*args, **options)

        with patch.object(self.sources, "_resolve", fresh):
            response = await self.add()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((self.used[0], self.used[-1]), (1, 0))

    async def test_when_every_exit_is_refused_the_person_hears_what_to_do(self):
        asked = []

        def through(*_):
            asked.append(1)
            raise RuntimeError("Sign in to confirm you’re not a bot")

        self.enterContext(patch.object(self.sources, "_run", through))
        self.enterContext(patch.object(self.sources.ytdlp.exits, "many", return_value=True))
        with self.assertLogs("cord_services.sources", "WARNING") as log:
            response = await self.add()
        self.assertEqual((response.status_code, response.json()["code"]), (502, "MUSIC_REFUSED"))
        self.assertIn("другую запись", response.json()["detail"])
        # Все выходы уже спрошены: второй круг тех же отказов — только ожидание.
        self.assertEqual(len(asked), 1)
        self.assertIn("проверка на человека", log.output[-1])


class ReviewTests(StreamFixture):
    """Находки ревью 22.12.2026: сироты, место, глухой цикл, общий автомат площадки."""

    async def act(self, action, **extra):
        return await self.music.command(ROOM, {"commandId": str(uuid.uuid4()), "action": action, **extra})

    async def test_a_song_removed_within_its_only_chunk_leaves_no_file(self):
        self.open = 400_000
        await self.add()
        item = self.store.get(ROOM)["queue"][0]
        job = self.music.fillings[item["file"]]
        await self.act("remove", trackId=item["id"])
        self.open = len(self.data)
        await asyncio.gather(job.task, return_exceptions=True)
        self.assertFalse((self.store.files / item["file"]).exists())
        self.assertEqual(list(self.store.incoming.iterdir()), [])

    async def test_shed_history_does_not_hide_what_is_still_downloading(self):
        self.open = 400_000
        await self.add()
        state = self.store.get(ROOM)
        state["history"] = [
            {"id": "h", "file": "hist", "title": "", "artist": "", "duration": 1, "addedBy": "", "source": "yandex",
             "createdAt": now()}
        ]  # fmt: skip
        self.store.save(state)
        (self.store.files / "hist").write_bytes(b"x")
        with patch.object(music, "MAX_TOTAL", int(len(self.data) * 1.5)):
            with self.assertRaises(HTTPException) as refused:
                self.music.check_quota(str(uuid.uuid4()), len(self.data))
        self.assertEqual(refused.exception.status_code, 413)

    async def test_the_room_hears_commands_while_a_lost_file_is_looked_for(self):
        await self.add()
        item = self.store.get(ROOM)["queue"][0]
        path = self.store.files / item["file"]
        while item["file"] in self.music.fillings or not path.is_file():
            await asyncio.sleep(0.01)
        path.unlink()
        opened, real, calls = asyncio.Event(), self.music.source_of, []

        async def slow(*args):
            await opened.wait()
            return await real(*args)

        class Publisher:
            connected = True

            async def play(self, path, position, epoch):
                calls.append(("play", epoch))

            async def pause(self):
                calls.append(("pause", None))

            async def event(self, timeout):
                await asyncio.sleep(0.01)

            async def close(self):
                pass

        async def start(*_):
            return Publisher()

        async def until(done):
            async with asyncio.timeout(5):
                while not done():
                    await asyncio.sleep(0.01)

        state = self.store.get(ROOM)
        state.update(enabled=True, admission={"roomId": ROOM, "credential": "bot.secret", "participantId": "b"})
        self.store.save(state)
        with (
            patch.object(self.music, "source_of", slow),
            patch.object(self.music, "start_publisher", start),
            patch.object(playback, "cue", return_value=None),
        ):
            running = asyncio.create_task(self.music.run(ROOM))
            await until(lambda: calls)
            await self.act("pause")
            await until(lambda: self.store.get(ROOM)["status"] == "paused")
            opened.set()
            await asyncio.sleep(0.2)
            # Файл нашёлся на паузе: играть нечего, пока не попросят.
            self.assertEqual(calls, [("pause", None)])
            await self.act("play")
            await until(lambda: len(calls) == 2)
            self.assertEqual(calls[1], ("play", self.store.get(ROOM)["epoch"]))
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)

    async def test_busy_downloads_do_not_count_as_a_silent_youtube(self):
        held = threading.Event()
        self.addCleanup(held.set)
        for _ in range(2):
            self.sources.pool.submit(held.wait)
        with patch.object(sources, "RESOLVE_DEADLINE", 2):
            self.assertEqual((await self.add()).status_code, 200)

    async def test_closed_before_its_first_step_it_cleans_up(self):
        origin = filling.Origin("https://rr1.googlevideo.com/a", len(self.data), "audio/webm")
        partial = self.root / "partial"
        made = filling.Filling(partial, self.root / "target", origin, self.sources.client("x"), None)
        await made.close()
        self.assertFalse(partial.exists())
        with self.assertRaises(filling.Broken):
            await made.until(0, 1)


class ArtTests(StreamFixture):
    async def test_only_signed_pictures_of_known_hosts_are_opened(self):
        made = self.sources.art
        address = made.address(f"https://i.ytimg.com/vi/{VIDEO}/mqdefault.jpg")
        reply = await self.client.get(address)
        self.assertEqual((reply.status_code, reply.headers["content-type"]), (200, "image/jpeg"))
        self.assertEqual(reply.headers["x-content-type-options"], "nosniff")
        self.assertIn("max-age", reply.headers["cache-control"])
        for spoiled in (address[:-1] + ("A" if address[-1] != "A" else "B"), address.replace(VIDEO, "AAAAAAAAAAA"),
                        art.PATH, art.PATH + "?u=https://i.ytimg.com/x&s=я"):  # fmt: skip
            with self.subTest(address=spoiled):
                self.assertEqual((await self.client.get(spoiled)).status_code, 403)
        for foreign in ("https://evil.test/a.jpg", "http://i.ytimg.com/a.jpg", "https://i.ytimg.com:8443/a.jpg",
                        "https://x@i.ytimg.com/a.jpg", "https://i.ytimg.com.evil.test/a.jpg"):  # fmt: skip
            with self.subTest(foreign=foreign):
                self.assertIsNone(made.address(foreign))
                self.assertIsNone(await made.fetch(foreign))

    async def test_what_is_not_a_small_picture_is_not_passed_on(self):
        answers = [
            httpx.Response(200, headers={"content-type": "text/html"}, content=b"<script>"),
            httpx.Response(200, headers={"content-type": "image/svg+xml"}, content=b"<svg/>"),
            httpx.Response(200, headers={"content-type": "image/jpeg"}, content=b"x" * (art.LIMIT + 1)),
            httpx.Response(302, headers={"location": "http://127.0.0.1/"}),
        ]
        for answer in answers:
            client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _, a=answer: a), follow_redirects=True)
            made = art.Art(keys.derive("internal-test", keys.ART), lambda _: client)
            self.assertIsNone(await made.fetch("https://i.ytimg.com/a.jpg"))
            await client.aclose()
