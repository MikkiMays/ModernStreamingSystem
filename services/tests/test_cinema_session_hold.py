"""
Один сеанс эфира на комнату у площадки с удержанием (`Provider.holds_session`, сейчас — Twitch).

Замер 07.12.2026 на живом Twitch: опрос того же списка кусков — тот же сеанс, без новой рекламы, а новый
запрос главного плейлиста — даже по тому же адресу с тем же токеном — новый сеанс и новый преролл (≈ 30 с
рекламы); новый разбор — тоже. Поэтому переоткрытый плеер, плановое обновление подписи и опоздавший зритель
не должны ни разбирать эфир заново, ни спрашивать главный плейлист у площадки, пока комната его смотрит.

Сцена: поддельная площадка эфира — каждый её разбор выдаёт новый адрес главного (как новый токен Twitch), —
сеть, которая считает вопросы главного и списков кусков, и часы, которые тест двигает сам.
"""

import asyncio
import re
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qsl, urlsplit

import httpx
from fastapi import HTTPException

from cord_services.cinema import Cinema, Memo, Resolve
from cord_services.cinema.facade import SESSION_IDLE, SESSION_MAX
from cord_services.cinema.providers import PROVIDERS
from cord_services.cinema.registry import Features, HostPolicy, Kit, Provider, Registry
from cord_services.cinema.resolve import direct
from cord_services.cinema.transport.signer import ROOM as ROOM_VAR

NOW = 1_800_000_000.0
SECRET = "secret"
ROOM = "5f0c6a52-8a41-4d0e-9a7e-1c2b3d4e5f60"
OTHER = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
THIRD = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a"
# Срок адреса главного у площадки, что его пишет (`expire=` в адресе, как у YouTube): полчаса от разбора.
EXPIRE = 1800
# Главный плейлист эфира: у каждого разбора свой токен — свой сеанс у площадки.
USHER = "https://usher.example.tv/live/someone.m3u8?token={}"
# Список кусков одной ступени — абсолютным адресом, другой — относительным (`urljoin` от главного).
MASTER = (
    "#EXTM3U\n"
    "#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\n"
    "https://weaver.example.tv/v1/playlist/source-{token}.m3u8\n"
    "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360\n"
    "360p-{token}.m3u8\n"
)
MEDIA = (
    "#EXTM3U\n"
    "#EXT-X-VERSION:3\n"
    "#EXT-X-TARGETDURATION:2\n"
    "#EXT-X-MEDIA-SEQUENCE:100\n"
    "#EXTINF:2.000,live\n"
    "https://edge.example.tv/v1/segment/a.ts\n"
)


class Live(Provider):
    """Площадка эфира, у которой новый главный плейлист — новый сеанс: держит его кинозал."""

    id = "live"
    name = "Live"
    hosts = HostPolicy(("example.tv",))
    features = Features(live=True)
    content_id = re.compile(r"[a-z0-9_]{1,25}")
    # Разбор — вопрос API, не поток yt-dlp: полосы комнаты ему не нужны.
    heavy_source = False
    holds_session = True

    def __init__(self, kit):
        super().__init__(kit)
        self.parsed = 0

    async def source(self, ctx, kind, item_id, options):
        self.parsed += 1
        return direct("hls", USHER.format(f"{self.id}{self.parsed}"), live=True)


class Plain(Live):
    """Та же площадка, но без удержания: так кинозал обходится с остальными."""

    id = "plain"
    name = "Plain"
    holds_session = False


class Expiring(Live):
    """Площадка с удержанием, у которой сам адрес главного кончается (`expire=`): `EXPIRE` после разбора."""

    id = "expiring"
    name = "Expiring"

    async def source(self, ctx, kind, item_id, options):
        self.parsed += 1
        url = USHER.format(f"{self.id}{self.parsed}") + f"&expire={int(time.time()) + EXPIRE}"
        return direct("hls", url, live=True)


class SessionHoldTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.now = NOW
        clock = patch("time.time", side_effect=lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.masters = []
        self.polls = []
        # Эфир перезапущен: списки кусков прежнего сеанса площадка больше не отдаёт (404).
        self.restarted = False
        self.cinema = Cinema(SECRET, httpx.AsyncClient(transport=httpx.MockTransport(self.serve)))
        kit = Kit(memo=Memo(), image=lambda url: None, ytdlp=self.cinema.ytdlp)
        self.live = Live(kit)
        self.plain = Plain(kit)
        self.expiring = Expiring(kit)
        self.cinema.registry = Registry([self.live, self.plain, self.expiring])

    async def asyncTearDown(self):
        await self.cinema.close()

    def serve(self, request):
        url = str(request.url)
        if request.url.host == "usher.example.tv" and request.url.path == "/live/someone.m3u8":
            self.masters.append(url)
            return httpx.Response(200, text=MASTER.format(token=request.url.params["token"]))
        if self.restarted and request.url.host == "weaver.example.tv":
            return httpx.Response(404)
        if request.url.host in ("weaver.example.tv", "usher.example.tv"):
            self.polls.append(url)
            return httpx.Response(200, text=MEDIA)
        raise AssertionError(f"Неожиданный запрос наружу: {url}")

    async def open(self, room, provider="live", **extra):
        request = Resolve(provider=provider, contentId="someone", kind="channel", **extra)
        return await self.cinema.resolve(request, room=room)

    def origin(self, address):
        """Адрес площадки за нашей подписью — так, как его откроет прокси (и подпись ещё действует).

        Адрес под встречей (`…/cinema/r/<встреча>/playlist`) открывается с её номером: он часть подписи."""
        params = dict(parse_qsl(urlsplit(address).query))
        path = urlsplit(address).path.split("/")
        room = path[-2] if path[-3] == "r" else ""
        signer = self.cinema.signer
        return signer.open(path[-1], params["u"], params["e"], params["s"], params["p"], room=room)

    async def playlist(self, url, provider="live", room=ROOM):
        """Плейлист через прокси — под встречей, как его спрашивает маршрут `…/r/<встреча>/playlist`."""
        token = ROOM_VAR.set(room)
        try:
            return (await self.cinema.manifest(url, None, provider)).body.decode()
        finally:
            ROOM_VAR.reset(token)

    def children(self, master):
        """Адреса площадки за строками переписанного главного: списки кусков его ступеней."""
        return [self.origin(line) for line in master.splitlines() if line and not line.startswith("#")]

    def kept(self, memo):
        return {key: expiry - self.now for key, (expiry, _) in memo._items.items()}

    async def test_late_joiner_in_the_same_room_gets_the_same_session(self):
        first = await self.open(ROOM, adaptive=True)
        self.now += 60
        second = await self.open(ROOM, adaptive=True)
        self.assertEqual(self.live.parsed, 1)
        self.assertEqual(self.origin(second["url"]), self.origin(first["url"]))
        # Подпись — свежая: плановое обновление получает новый срок, а сеанс у площадки тот же.
        self.assertGreater(second["expiresAt"], first["expiresAt"])
        self.assertEqual(second["expiresAt"], first["expiresAt"] + 60_000)
        self.assertNotEqual(second["url"], first["url"])
        same = {"url": None, "expiresAt": None}
        self.assertEqual({**second, **same}, {**first, **same})
        self.assertEqual(self.kept(self.cinema.sessions), {f"live:channel:someone:{ROOM}": SESSION_MAX - 60})
        self.assertEqual(self.kept(self.cinema.sources), {})

    async def test_adaptive_or_not_a_room_shares_one_session(self):
        # Плановое обновление клиента спрашивает поток без `adaptive`, первый вопрос — с ним: эфир от этого не
        # меняется (он никогда не DASH), и сеанс у комнаты один.
        first = await self.open(ROOM, adaptive=True)
        second = await self.open(ROOM, adaptive=False)
        self.assertEqual(self.live.parsed, 1)
        self.assertEqual(self.origin(second["url"]), self.origin(first["url"]))

    async def test_other_room_gets_its_own_session(self):
        first = await self.open(ROOM)
        second = await self.open(OTHER)
        self.assertEqual(self.live.parsed, 2)
        self.assertNotEqual(self.origin(second["url"]), self.origin(first["url"]))

    async def test_refresh_starts_a_new_session(self):
        first = await self.open(ROOM)
        second = await self.open(ROOM, refresh=True)
        self.assertEqual(self.live.parsed, 2)
        self.assertNotEqual(self.origin(second["url"]), self.origin(first["url"]))
        # Дальше комната получает уже новый сеанс — без нового разбора.
        third = await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)
        self.assertEqual(self.origin(third["url"]), self.origin(second["url"]))

    async def test_master_is_held_while_its_media_is_polled(self):
        master = self.origin((await self.open(ROOM))["url"])
        first = await self.playlist(master)
        media = self.children(first)
        self.assertEqual(
            media,
            [
                "https://weaver.example.tv/v1/playlist/source-live1.m3u8",
                "https://usher.example.tv/live/360p-live1.m3u8",
            ],
        )
        # Пять минут плеер опрашивает список кусков каждые две секунды — тот, что задан относительно главного.
        for _ in range(150):
            self.now += 2
            await self.playlist(media[1])
        again = await self.playlist(master)
        self.assertEqual(self.masters, [master])
        self.assertEqual(len(self.polls), 150)
        # Из памяти — тот же главный, переписанный как обычно: подписи этого мига, адреса площадки те же.
        self.assertNotEqual(again, first)
        self.assertEqual(self.children(again), media)

    async def test_viewers_opening_the_player_together_ask_the_master_once(self):
        master = self.origin((await self.open(ROOM))["url"])
        answers = await asyncio.gather(*(self.playlist(master) for _ in range(3)))
        self.assertEqual(self.masters, [master])
        self.assertEqual(len(set(answers)), 1)

    async def test_idle_master_is_released(self):
        master = self.origin((await self.open(ROOM))["url"])
        await self.playlist(master)
        self.now += SESSION_IDLE + 1
        await self.playlist(master)
        self.assertEqual(self.masters, [master, master])

    async def test_a_released_session_is_parsed_anew(self):
        # Главный отпущен (списки кусков не опрашивали дольше `SESSION_IDLE`): сеанс у площадки кончился, а
        # токен в адресе первого разбора мог истечь. Следующее открытие без `refresh` — новый разбор, а не
        # старый адрес.
        first = await self.open(ROOM)
        master = self.origin(first["url"])
        await self.playlist(master)
        self.now += SESSION_IDLE + 1
        second = await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)
        self.assertNotEqual(self.origin(second["url"]), master)

    async def test_a_session_nobody_played_is_parsed_anew(self):
        await self.open(ROOM)
        self.now += SESSION_IDLE + 1
        await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)

    async def test_a_watched_session_outlives_the_idle_window(self):
        first = await self.open(ROOM)
        master = self.origin(first["url"])
        media = self.children(await self.playlist(master))[0]
        for _ in range(150):
            self.now += 2
            await self.playlist(media)
        second = await self.open(ROOM)
        self.assertEqual(self.live.parsed, 1)
        self.assertEqual(self.origin(second["url"]), master)

    async def test_rooms_do_not_share_a_held_master(self):
        # Ответ записи общий на весь сервер, и адрес главного у двух комнат бывает один и тот же: сеанс
        # площадки всё равно у каждой комнаты свой — один телевизор на комнату, а не на сервер.
        master = USHER.format("shared")
        for room in (ROOM, OTHER, ROOM, OTHER):
            await self.playlist(master, room=room)
        self.assertEqual(self.masters, [master, master])
        # Опрос кусков одной комнаты держит только её главный: другая, не смотревшая, спросит площадку заново.
        media = self.children(await self.playlist(master, room=OTHER))[0]
        for _ in range(150):
            self.now += 2
            await self.playlist(media, room=OTHER)
        await self.playlist(master, room=OTHER)
        self.assertEqual(self.masters, [master, master])
        await self.playlist(master, room=ROOM)
        self.assertEqual(self.masters, [master, master, master])

    async def test_session_max(self):
        master = self.origin((await self.open(ROOM))["url"])
        media = self.children(await self.playlist(master))[0]
        # Опрос идёт без перерыва — минуту за минутой, — и до шести часов главный держится.
        while self.now + 60 < NOW + SESSION_MAX:
            self.now += 60
            await self.playlist(media)
        await self.playlist(master)
        self.assertEqual(self.masters, [master])
        while self.now <= NOW + SESSION_MAX:
            self.now += 60
            await self.playlist(media)
        await self.playlist(master)
        self.assertEqual(self.masters, [master, master])
        # Ответ разбора комнаты тоже живёт не дольше: следующий зритель — уже новый разбор.
        await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)

    async def test_an_answer_without_our_signed_address_is_kept_as_usual(self):
        # Страховка: ответ, чей адрес не подписан нами, подписью не обновить — из памяти он уходил бы с
        # прежним `expiresAt`, и клиент обновлял бы его раз в секунду до шести часов. Он живёт обычный срок.
        real = self.cinema.resolver.resolve

        async def unsigned(*args, **kwargs):
            return {**await real(*args, **kwargs), "url": "/cinema/dash/abc"}

        with patch.object(self.cinema.resolver, "resolve", unsigned):
            await self.open(ROOM)
        self.assertEqual(self.kept(self.cinema.sessions), {f"live:channel:someone:{ROOM}": 45})

    async def test_a_session_whose_platform_address_runs_out_is_parsed_anew(self):
        # Адрес главного у площадки сам кончается (`expire=`): свежая подпись дальше него не уходит, и тот же
        # сеанс отдавался бы с тем же `expiresAt` — клиент обновлял бы подпись раз в секунду. Когда до конца
        # адреса меньше `SESSION_IDLE`, эфир разбирается заново.
        first = await self.open(ROOM, provider="expiring")
        deadline = int((NOW + EXPIRE) * 1000)
        self.assertEqual(first["expiresAt"], deadline)
        master = self.origin(first["url"])
        media = self.children(await self.playlist(master, "expiring"))[0]

        async def watch(until):
            while self.now + 60 <= until:
                self.now += 60
                await self.playlist(media, "expiring")

        await watch(NOW + EXPIRE / 2)
        middle = await self.open(ROOM, provider="expiring")
        self.assertEqual(self.expiring.parsed, 1)
        self.assertEqual(middle["expiresAt"], deadline)
        # Плановое обновление клиента — за минуту до конца; комната всё это время смотрит, главный держится.
        await watch(NOW + EXPIRE - 60)
        self.assertTrue(self.cinema.masters.holding(ROOM, master))
        renewed = await self.open(ROOM, provider="expiring")
        self.assertEqual(self.expiring.parsed, 2)
        self.assertEqual(renewed["expiresAt"], int((self.now + EXPIRE) * 1000))

    async def test_a_refused_media_playlist_releases_the_session(self):
        # Эфир перезапущен: площадка отказывает в списках кусков сеанса, плееры повторяют их снова и снова.
        # Отказ удержание не продлевает — главный отпущен сразу, и следующее открытие разбирает эфир заново.
        first = await self.open(ROOM)
        master = self.origin(first["url"])
        media = self.children(await self.playlist(master))[0]
        for _ in range(150):
            self.now += 2
            await self.playlist(media)
        self.restarted = True
        with self.assertRaises(HTTPException) as refused:
            await self.playlist(media)
        self.assertEqual(refused.exception.status_code, 502)
        self.assertFalse(self.cinema.masters.holding(ROOM, master))
        second = await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)
        self.assertNotEqual(self.origin(second["url"]), master)

    async def test_a_refusal_right_after_the_parse_releases_the_session_too(self):
        # Ответ моложе `SESSION_IDLE` годен, пока плеер его ещё не открыл; но плеер открыл, и площадка
        # отказала — этот сеанс кончился, ждать две минуты незачем.
        master = self.origin((await self.open(ROOM))["url"])
        media = self.children(await self.playlist(master))[0]
        self.restarted = True
        with self.assertRaises(HTTPException):
            await self.playlist(media)
        await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)
        # Новый сеанс — уже без отказа: следующий зритель получает его, а не ещё один разбор.
        await self.open(ROOM)
        self.assertEqual(self.live.parsed, 2)

    async def test_sweep_forgets_sessions_whose_master_was_released(self):
        # Ответ ушедшей комнаты не ждёт шести часов в памяти: уборка выбрасывает и те, чей сеанс уже кончился.
        watched = self.origin((await self.open(OTHER))["url"])
        media = self.children(await self.playlist(watched, room=OTHER))[0]
        await self.playlist(self.origin((await self.open(ROOM))["url"]))
        for _ in range(61):
            self.now += 2
            await self.playlist(media, room=OTHER)
        await self.open(THIRD)
        swept = self.cinema.sweep()
        # Смотрящая комната и только что открывшая (её плеер ещё не успел) — остаются; ушедшая — нет.
        self.assertEqual(
            set(self.kept(self.cinema.sessions)),
            {f"live:channel:someone:{OTHER}", f"live:channel:someone:{THIRD}"},
        )
        self.assertEqual(swept["cinema_answer"], 1)

    async def test_other_providers_unchanged(self):
        first = await self.open(ROOM, provider="plain")
        master = self.origin(first["url"])
        await self.playlist(master, "plain")
        media = self.children(await self.playlist(master, "plain"))[0]
        await self.playlist(media, "plain")
        await self.playlist(master, "plain")
        self.assertEqual(self.masters, [master, master, master])
        # Ответ разбора эфира — общий на все комнаты и на сорок пять секунд, как и был.
        second = await self.open(OTHER, provider="plain")
        self.assertEqual(second, first)
        self.assertEqual(self.plain.parsed, 1)
        self.assertEqual(self.kept(self.cinema.sources), {"plain:channel:someone:False": 45})
        self.assertEqual(self.kept(self.cinema.sessions), {})

    def test_only_twitch_holds_its_session(self):
        self.assertEqual([kind.id for kind in PROVIDERS if kind.holds_session], ["twitch"])


if __name__ == "__main__":
    unittest.main()
