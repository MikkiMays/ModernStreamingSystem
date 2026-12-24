"""
Запасной выход площадки (`CINEMA_FALLBACK_PROXY_<ID>`, `cinema/exits.py`).

22.12.2026: YouTube отвечал адресу основного выхода продукта «Sign in to confirm you're not a bot» на часть
роликов — каждый раз, с любым клиентом yt-dlp, — а с другого адреса те же ролики отдавал. Здесь проверяется:
тот же вопрос уходит запасным выходом, отказавший выход помнится, а за потоком и звуком идут ровно тем
выходом, где их адрес выдан (googlevideo привязывает его к IP). Сети нет: yt-dlp и httpx подменены.
"""

import pathlib
import tempfile
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

from test_cinema_reach import Clock, ytdlp_timeout
from test_services import ROOM

from cord_services.app import create_app
from cord_services.cinema import Cinema
from cord_services.cinema.exits import EXIT, HOLD, HOLD_NETWORK, Exits, elsewhere
from cord_services.cinema.guard import bind_room, bind_text
from cord_services.cinema.net import Net, NetConfig
from cord_services.cinema.providers.youtube import YouTube
from cord_services.cinema.reach import CLOSED, Reach
from cord_services.cinema.registry import HostPolicy
from cord_services.cinema.resolve import BLOCKED, YtDlp, ytdlp
from cord_services.cinema.transport.signer import PREFIX
from cord_services.core import Core

MAIN, SPARE = "http://cord:main-pass@127.0.0.1:3128", "http://cord:spare-pass@127.0.0.1:3130"
TWO = NetConfig(proxies={"youtube": MAIN}, fallbacks={"youtube": (SPARE,)})
PAGE = "https://www.youtube.com/watch?v=1aEImx74gLA"
BOT = "ERROR: [youtube] 1aEImx74gLA: Sign in to confirm you’re not a bot. Use --cookies"
GEO = "ERROR: [youtube] x: The uploader has not made this video available in your country"
COOKIES = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsecret-session-value\n"


class ScriptedYdl:
    """yt-dlp по сценарию: на каждый выход — своя очередь ответов (последний повторяется)."""

    script: dict = {}
    seen: list = []

    def __init__(self, params):
        self.proxy = params.get("proxy")
        self.seen.append((self.proxy, "cookiefile" in params))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def extract_info(self, address, download=False):
        answers = self.script[self.proxy]
        answer = answers.pop(0) if len(answers) > 1 else answers[0]
        if isinstance(answer, BaseException):
            raise answer
        return dict(answer)


class Scripted(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        ScriptedYdl.seen = []
        ScriptedYdl.script = {MAIN: [RuntimeError(BOT)], SPARE: [{"id": "x"}]}
        library = patch("yt_dlp.YoutubeDL", ScriptedYdl)
        library.start()
        self.addCleanup(library.stop)

    def door(self, config=TWO, **options):
        door = YtDlp(config, exits=Exits(config, clock=self.clock), **options)
        self.addCleanup(door.close)
        return door

    @property
    def asked(self):
        return [proxy for proxy, _ in ScriptedYdl.seen]


class ConfigTests(unittest.TestCase):
    def test_fallbacks_are_an_ordered_list_of_one_platform(self):
        config = NetConfig.from_env(
            {"CINEMA_PROXY_YOUTUBE": MAIN, "CINEMA_FALLBACK_PROXY_YOUTUBE": f"{SPARE}, socks5h://10.0.0.1:1080"}
        )
        self.assertEqual(config.fallbacks_for("youtube"), (SPARE, "socks5h://10.0.0.1:1080"))
        self.assertEqual(config.proxy_for("youtube"), MAIN)
        self.assertEqual(config.fallbacks_for("twitch"), ())
        # Имя площадки не путается с `CINEMA_PROXY_<ID>`: лишней площадки в настройке не появилось.
        self.assertEqual(set(config.proxies), {"youtube"})

    def test_a_bad_entry_is_skipped_without_its_value_in_the_log(self):
        with self.assertLogs("cord_services.cinema.net", "WARNING") as log:
            config = NetConfig.from_env({"CINEMA_FALLBACK_PROXY_YOUTUBE": f"ftp://u:hidden-word@x,{SPARE}"})
        self.assertEqual(config.fallbacks_for("youtube"), (SPARE,))
        self.assertNotIn("hidden-word", "".join(log.output))

    def test_the_spare_password_is_a_secret_too(self):
        self.assertIn("spare-pass", TWO.secrets())
        self.assertNotIn("spare-pass", repr(TWO))
        door = YtDlp(TWO)
        self.addCleanup(door.close)
        self.assertNotIn("spare-pass", door.explain(f"Unable to connect to proxy {SPARE}"))

    def test_a_fallback_nobody_uses_is_one_line_in_the_log(self):
        config = NetConfig(fallbacks={"link": (SPARE,), "youtube": (SPARE,)})
        with self.assertLogs("cord_services.cinema.facade", "WARNING") as log:
            Cinema("secret", net=config)
        said = [line for line in log.output if "CINEMA_FALLBACK_PROXY" in line]
        self.assertEqual(len(said), 1)
        self.assertIn("link", said[0])
        self.assertNotIn("spare-pass", said[0])


class ReasonTests(unittest.TestCase):
    def test_what_is_worth_asking_from_another_address(self):
        for text, why in (
            (BOT, "bot"),
            ("confirm you're not a bot", "bot"),
            ("The current session has been rate-limited by YouTube for up to an hour", "bot"),
            ("Unable to download API page: HTTP Error 429: Too Many Requests", "bot"),
            (GEO, "country"),
            ("ERROR: [youtube] x: Private video", None),
            ("ERROR: [youtube] x: Video unavailable", "country"),
            ("ERROR: [youtube] x: Video unavailable. This video is private", None),
        ):
            with self.subTest(text=text):
                self.assertEqual(elsewhere(RuntimeError(text)), why)
        self.assertEqual(elsewhere(ytdlp_timeout()), "network")
        # Наш собственный отказ (не трек, эфир, слишком длинный) другим выходом не лечится.
        self.assertIsNone(elsewhere(HTTPException(400, "Эфир в очередь не добавить")))


class FailoverTests(Scripted):
    def test_a_bot_check_asks_the_same_question_through_the_spare(self):
        found = self.door().extract(PAGE, {}, "youtube")
        self.assertEqual(self.asked, [MAIN, SPARE])
        self.assertEqual((found["id"], found["cord_exit"]), ("x", 1))

    def test_the_refusal_is_remembered_and_the_main_exit_is_tried_again_later(self):
        door = self.door()
        door.extract(PAGE, {}, "youtube")
        door.extract(PAGE, {}, "youtube")
        # Второй трек лишнего отказа не платит.
        self.assertEqual(self.asked, [MAIN, SPARE, SPARE])
        self.clock.now += HOLD + 1
        ScriptedYdl.script[MAIN] = [{"id": "y"}]
        found = door.extract(PAGE, {}, "youtube")
        self.assertEqual(self.asked[3:], [MAIN])
        self.assertEqual(found["cord_exit"], 0)

    def test_a_held_exit_is_still_the_last_resort(self):
        door = self.door()
        door.extract(PAGE, {}, "youtube")
        ScriptedYdl.script = {MAIN: [{"id": "y"}], SPARE: [RuntimeError(BOT)]}
        self.assertEqual(door.extract(PAGE, {}, "youtube")["cord_exit"], 0)
        # Ответил — значит, снова в строю, а отложен теперь запасной.
        door.extract(PAGE, {}, "youtube")
        self.assertEqual(self.asked, [MAIN, SPARE, SPARE, MAIN, MAIN])

    def test_a_dead_main_exit_is_the_same_story(self):
        ScriptedYdl.script[MAIN] = [ytdlp_timeout()]
        self.assertEqual(self.door().extract(PAGE, {}, "youtube")["cord_exit"], 1)

    def test_one_lost_connection_does_not_change_the_exit(self):
        ScriptedYdl.script[MAIN] = [ytdlp_timeout(), {"id": "y"}]
        door = self.door()
        self.assertEqual(door.extract(PAGE, {}, "youtube")["cord_exit"], 0)
        self.assertEqual(self.asked, [MAIN, MAIN])
        self.assertEqual(door.exits.current("youtube"), 0)

    def test_the_network_holds_an_exit_for_a_minute_not_a_quarter_of_an_hour(self):
        ScriptedYdl.script[MAIN] = [ytdlp_timeout()]
        door = self.door()
        door.extract(PAGE, {}, "youtube")
        self.assertEqual(door.exits.current("youtube"), 1)
        self.clock.now += HOLD_NETWORK + 1
        self.assertEqual(door.exits.current("youtube"), 0)

    def test_a_country_refusal_tries_the_other_exit_but_holds_nobody(self):
        door = self.door()
        ScriptedYdl.script[MAIN] = [RuntimeError(GEO)]
        self.assertEqual(door.extract(PAGE, {}, "youtube")["cord_exit"], 1)
        ScriptedYdl.script[MAIN] = [{"id": "y"}]
        self.assertEqual(door.extract(PAGE, {}, "youtube")["cord_exit"], 0)

    def test_any_other_refusal_is_final(self):
        ScriptedYdl.script[MAIN] = [RuntimeError("Private video")]
        with self.assertRaisesRegex(RuntimeError, "Private"):
            self.door().extract(PAGE, {}, "youtube")
        self.assertEqual(self.asked, [MAIN])

    def test_cookies_come_only_after_every_exit_refused(self):
        config = replace(TWO, cookies={"youtube": COOKIES})
        ScriptedYdl.script = {MAIN: [RuntimeError(BOT), {"id": "x"}], SPARE: [RuntimeError(BOT)]}
        found = self.door(config, cookies_fallback=["youtube"]).extract(PAGE, {}, "youtube")
        self.assertEqual(ScriptedYdl.seen, [(MAIN, False), (SPARE, False), (MAIN, True)])
        self.assertEqual(found["cord_exit"], 0)

    def test_without_the_setting_nothing_changes(self):
        config = NetConfig(proxies={"youtube": MAIN})
        with self.assertRaisesRegex(RuntimeError, "not a bot"):
            self.door(config).extract(PAGE, {}, "youtube")
        self.assertEqual(self.asked, [MAIN])
        ScriptedYdl.script[MAIN] = [{"id": "x"}]
        self.assertEqual(self.door(config).extract(PAGE, {}, "youtube"), {"id": "x"})

    def test_the_switch_is_one_line_in_the_log_without_passwords(self):
        door = self.door()
        with self.assertLogs("cord_services.cinema.exits", "WARNING") as log:
            door.extract(PAGE, {}, "youtube")
            door.extract(PAGE, {}, "youtube")
        self.assertEqual(len(log.output), 1)
        self.assertNotIn("pass", log.output[0])

    def test_the_cinema_says_what_to_do_when_every_exit_refused(self):
        ScriptedYdl.script[SPARE] = [RuntimeError(BOT)]
        with self.assertRaises(HTTPException) as refused:
            self.door().probe(PAGE, "youtube")
        self.assertEqual((refused.exception.status_code, refused.exception.detail), (502, BLOCKED))


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.clock = Clock()
        self.exits = Exits(TWO, clock=self.clock)
        self.net = Net(TWO, {"youtube": YouTube.hosts}.get, exits=self.exits)
        self.addAsyncCleanup(self.net.close)

    def port(self, client):
        return client._transport._pool._proxy_url.port

    async def test_each_exit_has_its_client(self):
        self.assertEqual(self.port(self.net.client_for("youtube", 0)), 3128)
        self.assertEqual(self.port(self.net.client_for("youtube", 1)), 3130)
        self.assertIs(self.net.client_for("youtube"), self.net.client_for("youtube", 0))

    async def test_the_request_exit_wins_over_the_current_one(self):
        self.exits.hold("youtube", 0, "bot")
        self.assertEqual(self.port(self.net.client_for("youtube")), 3130)
        token = EXIT.set(0)
        try:
            self.assertEqual(self.port(self.net.client_for("youtube")), 3128)
        finally:
            EXIT.reset(token)


class ProbeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.clock = Clock()
        config = NetConfig(proxies={"spot": MAIN}, fallbacks={"spot": (SPARE,)})
        self.exits = Exits(config, clock=self.clock)
        self.dead = {0}
        self.asked = []
        self.spot = SimpleNamespace(
            id="spot", name="Spot", hosts=HostPolicy(("spot.test",)), probe="https://spot.test/ping"
        )
        self.reach = Reach(self.client_for, exits=self.exits, clock=self.clock)

    def client_for(self, provider, exit=None):
        def answer(request):
            self.asked.append(exit)
            if exit in self.dead:
                raise httpx.ConnectError("нет сети")
            return httpx.Response(204)

        client = httpx.AsyncClient(transport=httpx.MockTransport(answer))
        self.addAsyncCleanup(client.aclose)
        return client

    async def test_a_dead_main_exit_does_not_close_the_platform(self):
        for _ in range(3):
            self.assertTrue(await self.reach.probe(self.spot))
        self.assertEqual(self.reach.gauge(self.spot).state, CLOSED)
        self.assertEqual(self.exits.current("spot"), 1)
        # Основной ожил — проба это видит и возвращает его, не дожидаясь срока.
        self.dead.clear()
        await self.reach.probe(self.spot)
        self.assertEqual(self.exits.current("spot"), 0)

    async def test_the_probe_does_not_forgive_a_bot_check(self):
        self.dead.clear()
        self.exits.hold("spot", 0, "bot")
        await self.reach.probe(self.spot)
        self.assertEqual(self.exits.current("spot"), 1)

    async def test_no_exit_answers(self):
        self.dead = {0, 1}
        self.assertFalse(await self.reach.probe(self.spot))
        self.assertEqual(self.asked, [0, 1])


class SignedExitTests(unittest.IsolatedAsyncioTestCase):
    """Адрес потока привязан к выходу: номер выхода едет в подписи и доводит за потоком туда же."""

    async def asyncSetUp(self):
        self.cinema = Cinema("secret", net=TWO)
        self.addAsyncCleanup(self.cinema.close)
        self.asked = []
        self.bodies = {}

        def client_for(provider, exit=None):
            chosen = exit if exit is not None else EXIT.get()

            def answer(request):
                self.asked.append((chosen, str(request.url)))
                return httpx.Response(200, content=self.bodies.get(str(request.url), b"x"))

            return httpx.AsyncClient(transport=httpx.MockTransport(answer))

        patcher = patch.object(self.cinema.net, "client_for", client_for)
        patcher.start()
        self.addCleanup(patcher.stop)

    async def settled(self, exit=1, **info):
        found = {
            "id": "x", "title": "T", "duration": 10, "thumbnail": "https://i.ytimg.com/vi/x/hq.jpg",
            "formats": [{"protocol": "m3u8", "manifest_url": "https://manifest.googlevideo.com/m.m3u8"}],
            "cord_exit": exit, **info,
        }  # fmt: skip
        return await self.cinema.resolver.settle(ytdlp(PAGE), found, None, "youtube", "x", False)

    @staticmethod
    def query(url):
        return {key: value[0] for key, value in parse_qs(urlsplit(url).query).items()}

    async def test_the_stream_address_names_its_exit_and_the_poster_does_not(self):
        found = await self.settled()
        self.assertEqual(self.query(found["url"])["x"], "1")
        self.assertNotIn("x", self.query(found["poster"]))
        self.assertIsNone(EXIT.get())
        self.assertNotIn("x", self.query((await self.settled(exit=None))["url"]))

    async def test_the_exit_cannot_be_rewritten(self):
        signed = self.query((await self.settled())["url"])
        opened = self.cinema.signer.open
        opened("playlist", signed["u"], signed["e"], signed["s"], "youtube", exit="1")
        for other in ("0", ""):
            with self.assertRaises(HTTPException) as refused:
                opened("playlist", signed["u"], signed["e"], signed["s"], "youtube", exit=other)
            self.assertEqual(refused.exception.status_code, 403)

    async def test_the_meeting_address_keeps_the_exit(self):
        url = (await self.settled())["url"]
        bound = bind_room(url, ROOM, self.cinema.signer)
        self.assertIn(f"/r/{ROOM}/", bound)
        self.assertEqual(self.query(bound)["x"], "1")
        text = bind_text(f'<BaseURL>{url.replace("&", "&amp;")}</BaseURL>', ROOM, self.cinema.signer)
        self.assertIn(f"/r/{ROOM}/", text)
        self.assertIn("x=1", text)

    async def test_everything_inside_the_playlist_goes_out_the_same_way(self):
        variant = "https://manifest.googlevideo.com/v.m3u8"
        self.bodies = {
            "https://manifest.googlevideo.com/m.m3u8":
                f"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n{variant}\n".encode(),
            variant: b"#EXTM3U\n#EXTINF:5,\nhttps://rr1.googlevideo.com/a.ts\n"
                     b"#EXTINF:5,\nhttps://rr1.googlevideo.com/b.ts\n#EXT-X-ENDLIST\n",
        }  # fmt: skip
        with self.cinema.through("youtube", "1"):
            master = await self.cinema.manifest("https://manifest.googlevideo.com/m.m3u8", None, "youtube")
            inner = master.body.decode().splitlines()[2]
            self.assertEqual(self.query(inner)["x"], "1")
            listed = (await self.cinema.manifest(variant, None, "youtube")).body.decode()
        key = listed.split("seg/")[1].split("/")[0]
        self.assertEqual(self.cinema.reels.find(key, 0).exit, 1)
        self.assertEqual({exit for exit, _ in self.asked}, {1})

    async def test_an_exit_that_is_gone_asks_to_open_the_video_again(self):
        with self.assertRaises(HTTPException) as refused:
            with self.cinema.through("youtube", "7"):
                self.fail("такого выхода нет")
        self.assertEqual(refused.exception.status_code, 410)

    async def test_dash_tracks_are_measured_through_the_exit_that_gave_them(self):
        seen = []

        async def ranges(net, url, gate):
            await net.get(url)
            seen.append(url)
            raise ValueError("дальше не нужно")

        with patch("cord_services.cinema.resolve.read_ranges", ranges), patch(
            "cord_services.cinema.resolve.candidates", lambda formats: formats
        ):
            await self.cinema.resolver.settle(
                ytdlp(PAGE, dash=True),
                {
                    "id": "x", "duration": 10, "cord_exit": 1,
                    "formats": [
                        {
                            "url": "https://rr1.googlevideo.com/v",
                            "protocol": "https",
                            "acodec": "opus",
                            "vcodec": "avc1",
                        }
                    ],
                },
                None, "youtube", "x", True,
            )  # fmt: skip
        self.assertEqual(seen, ["https://rr1.googlevideo.com/v"])
        self.assertEqual(self.asked, [(1, "https://rr1.googlevideo.com/v")])


class RouteTests(unittest.TestCase):
    """Те же адреса — через настоящие маршруты: выход из подписи доходит до клиента площадки."""

    def test_the_proxy_routes_use_the_signed_exit(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = {"CINEMA_PROXY_YOUTUBE": MAIN, "CINEMA_FALLBACK_PROXY_YOUTUBE": SPARE}
        with patch.dict("os.environ", env, clear=True):
            app = create_app(pathlib.Path(folder.name), Core("http://core.test", "internal-test"))
        self.addCleanup(app.state.store.db.close)
        cinema, asked = app.state.cinema, []

        def client_for(provider, exit=None):
            asked.append(EXIT.get())
            return httpx.AsyncClient(
                transport=httpx.MockTransport(lambda request: httpx.Response(200, content=b"x"))
            )

        token = EXIT.set(1)
        try:
            signed = cinema.signer.sign("https://rr1.googlevideo.com/a.ts", 60, "fetch", "youtube")
            pieces = ["https://rr1.googlevideo.com/b"] * 2
            reel = cinema.reels.remember("https://manifest.googlevideo.com/v", pieces, "youtube")
        finally:
            EXIT.reset(token)
        self.assertEqual(signed["x"], "1")
        client = TestClient(app)
        with patch.object(cinema.net, "client_for", client_for):
            self.assertEqual(client.get(PREFIX + "/fetch", params=signed).status_code, 200)
            self.assertEqual(client.get(PREFIX + "/fetch", params={**signed, "x": "0"}).status_code, 403)
            self.assertEqual(client.get(f"{PREFIX}/seg/{reel}/1").status_code, 200)
        self.assertEqual(asked, [1, 1])


if __name__ == "__main__":
    unittest.main()
