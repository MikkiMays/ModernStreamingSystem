import asyncio
import contextlib
import json
import tempfile
import unittest
import uuid
import wave
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException

from cord_services import keys, playback
from cord_services.app import create_app
from cord_services.core import Core
from cord_services.media import probe, stop_process
from cord_services.music import Music, present
from cord_services.store import Store, now

ROOM = str(uuid.uuid4())
HOST = str(uuid.uuid4())
GUEST = str(uuid.uuid4())
BOT = str(uuid.uuid4())


def audio(path, seconds=1):
    with wave.open(str(path), "wb") as f:
        f.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
        f.writeframes(b"\x00\x01" * int(48000 * seconds))


def track(store, title, age=0):
    key = str(uuid.uuid4())
    audio(store.files / key)
    return dict(
        id=key,
        file=key,
        title=title,
        artist="",
        duration=1,
        addedBy="Tester",
        source="upload",
        createdAt=now() - age,
    )


class Fixture(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.core = Core("http://core.test", "internal-test")
        await self.core.client.aclose()
        self.calls = []
        self.guest_status = "CONNECTED"
        self.host_status = "CONNECTED"
        self.closed = False
        self.integrations_allowed = False
        self.owner_present = False
        # Права, которые «ядро» кладёт в снимок участника (`you.can`), по id участника. None —
        # старое ядро, которое `you` не знает: служба решает по запасному правилу.
        self.rights = None
        # `participantCan` в `/internal/services`. None — старое ядро без этого поля.
        self.participant_can = None
        # Место музыкального бота в комнате. По умолчанию его нет: снимок спрашивают и те,
        # кто про бота ничего не знает, а лишний участник в нём менял бы их проверки.
        self.bot_present = False
        self.core.client = httpx.AsyncClient(
            transport=httpx.MockTransport(self.respond)
        )
        self.app = create_app(self.root, self.core)
        self.store = self.app.state.store
        self.music = self.app.state.music
        self.music.start = lambda _: None
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(self.app), base_url="http://services.test"
        )

    def respond(self, request):
        body = json.loads(request.content) if request.content else None
        self.calls.append(
            (
                request.method,
                request.url.path,
                body,
                request.headers.get("authorization"),
            )
        )
        # Служба называет себя ключом службы, а не самим секретом, и шлюзовой заголовок не шлёт (A14).
        assert request.headers["x-service-secret"] == keys.text("internal-test", keys.SERVICE)
        assert "x-internal-secret" not in request.headers
        path = request.url.path
        if path.endswith("/media/token"):
            return httpx.Response(200, json={"token": "test"})
        if path == "/api/v1/rooms/" + ROOM:
            if request.headers.get("authorization") not in (
                f"Bearer {HOST}.secret",
                f"Bearer {GUEST}.secret",
                # Снимок комнаты спрашивает и сам бот: по нему он понимает, ушли ли все.
                "Bearer bot.secret",
            ):
                return httpx.Response(403, json={"detail": "Forbidden"})
            viewer = request.headers["authorization"].removeprefix("Bearer ")
            you = (
                {}
                if self.rights is None
                else {"you": {"can": self.rights.get(viewer.split(".")[0], [])}}
            )
            return httpx.Response(
                200,
                json={
                    **you,
                    "id": ROOM,
                    "title": "Test",
                    "closedAt": 1 if self.closed else None,
                    "integrationsAllowed": self.integrations_allowed,
                    "participants": [
                        {
                            "id": HOST,
                            "name": "Host",
                            "status": self.host_status,
                            "owner": True,
                            "service": None,
                        },
                        {
                            "id": GUEST,
                            "name": "Guest",
                            "status": self.guest_status,
                            "owner": False,
                            "service": None,
                        },
                    ]
                    + (
                        [
                            {
                                "id": BOT,
                                "name": "Музыка",
                                "status": "CONNECTED",
                                "owner": False,
                                "service": "music",
                            }
                        ]
                        if self.bot_present
                        else []
                    ),
                },
            )
        if path == "/internal/services/" + ROOM:
            return httpx.Response(
                200,
                json={
                    "id": ROOM,
                    "title": "Test",
                    "code": "123456789",
                    "closedAt": 1 if self.closed else None,
                    "integrationsAllowed": self.integrations_allowed,
                    "ownerPresent": self.owner_present,
                    **(
                        {}
                        if self.participant_can is None
                        else {"participantCan": self.participant_can}
                    ),
                },
            )
        if path.endswith("/music"):
            return httpx.Response(
                200,
                json={
                    "roomId": ROOM,
                    "participantId": BOT,
                    "credential": "bot.secret",
                    "snapshot": {"title": "Test"},
                },
            )
        if path.endswith("/commands"):
            return httpx.Response(200, json={})
        raise AssertionError(path)

    async def asyncTearDown(self):
        await self.music.close()
        await self.client.aclose()
        await self.core.client.aclose()
        await self.app.state.yandex.http.aclose()
        self.store.db.close()
        self.tmp.cleanup()

    def headers(self, member=HOST):
        return {"Authorization": f"Bearer {member}.secret"}


class HttpTests(Fixture):
    async def test_only_admitted_host_can_enable_and_guests_can_control(self):
        base = "/api/v1/services/rooms/" + ROOM + "/music"
        payload = {"commandId": str(uuid.uuid4())}
        self.assertEqual(
            (
                await self.client.post(
                    base + "/enable", headers=self.headers(GUEST), json=payload
                )
            ).status_code,
            403,
        )
        self.assertEqual(
            (
                await self.client.post(
                    base + "/enable", headers=self.headers(), json=payload
                )
            ).status_code,
            200,
        )
        self.assertTrue(self.store.get(ROOM)["enabled"])
        self.integrations_allowed = True
        self.assertEqual(
            (
                await self.client.post(
                    base + "/commands",
                    headers=self.headers(GUEST),
                    json={**payload, "action": "pause"},
                )
            ).status_code,
            200,
        )
        # T14: убрать музыку может каждый, кому разрешены интеграции, — не только создатель.
        # Это старое ядро (без `you`): запасное правило службы — то же, что матрица ядра.
        self.assertEqual(
            (await self.client.delete(base, headers=self.headers(GUEST))).status_code,
            200,
        )
        self.assertFalse(self.store.get(ROOM)["enabled"])
        self.integrations_allowed = False
        refused = await self.client.delete(base, headers=self.headers(GUEST))
        self.assertEqual(refused.status_code, 403)
        self.assertIn("только себе", refused.json()["detail"])
        self.assertEqual(
            (await self.client.delete(base, headers=self.headers())).status_code, 200
        )
        for status in ("WAITING", "LEFT", "REMOVED", "EXPIRED"):
            self.guest_status = status
            self.assertEqual(
                (await self.client.get(base, headers=self.headers(GUEST))).status_code,
                403,
            )
        self.closed = True
        self.assertEqual(
            (await self.client.get(base, headers=self.headers())).status_code, 403
        )

    async def test_api_never_exposes_credentials_or_file_paths(self):
        await self.music.enable(ROOM, str(uuid.uuid4()))
        await self.music.enqueue(ROOM, track(self.store, "One"))
        response = await self.client.get(
            "/api/v1/services/rooms/" + ROOM + "/music", headers=self.headers()
        )
        self.assertEqual(response.status_code, 200)
        for secret in ("bot.secret", "admission", '"file"', str(self.root)):
            self.assertNotIn(secret, response.text)
        response = await self.client.get(
            "/api/v1/services/catalog", headers={"Origin": "https://another.test"}
        )
        self.assertEqual(response.status_code, 403)

    async def test_upload_is_validated_and_concurrent_retry_does_not_duplicate(self):
        path = self.root / "tone.wav"
        audio(path)
        url = f"/api/v1/services/rooms/{ROOM}/music/upload/{uuid.uuid4()}"
        replies = await asyncio.gather(
            *[
                self.client.put(
                    url,
                    headers={**self.headers(), "X-Filename": "tone.wav"},
                    content=path.read_bytes(),
                )
                for _ in range(2)
            ]
        )
        self.assertEqual([r.status_code for r in replies], [200, 200])
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 1)
        self.assertRegex(self.store.get(ROOM)["queue"][0]["playback"], r"\.flac$")
        bad = await self.client.put(
            f"/api/v1/services/rooms/{ROOM}/music/upload/{uuid.uuid4()}",
            headers=self.headers(),
            content=b"not audio",
        )
        self.assertEqual(bad.status_code, 400)
        # Исходник и его файл воспроизведения FLAC; второй FLAC повторного запроса убран.
        self.assertEqual(len(list(self.store.files.iterdir())), 2)

    async def test_the_old_telegram_bot_left_no_routes_behind(self):
        # Прежний бот `cord_meet_bot` снят: бот Cord — служба `cord-telegram`. Каталог не обещает ни бота,
        # ни источника музыки `telegram`, а привязки, Mini App E09 и ссылки организатора не отвечают.
        catalog = (await self.client.get("/api/v1/services/catalog")).json()
        # До панели «Подключить Telegram» (шаг 4) поле остаётся заглушкой: веб, загруженный до выкатки,
        # читает `catalog.telegram.webapp` без проверки. Бот в ней — никогда не «на связи».
        self.assertEqual(catalog["telegram"], {"username": None, "connected": False, "webapp": False})
        self.assertNotIn("telegram", catalog["sources"])
        for method, path in (
            ("POST", f"/api/v1/services/rooms/{ROOM}/telegram/link"),
            ("GET", f"/api/v1/services/rooms/{ROOM}/telegram"),
            ("DELETE", f"/api/v1/services/rooms/{ROOM}/telegram/links/{uuid.uuid4()}"),
            ("POST", "/api/v1/services/telegram/webapp/enter"),
            ("POST", "/api/v1/services/claims/preview"),
            ("POST", "/api/v1/services/claims/redeem"),
        ):
            with self.subTest(route=f"{method} {path}"):
                response = await self.client.request(
                    method, path, headers=self.headers(), json={"initData": "x", "token": "t" * 32}
                )
                self.assertEqual(response.status_code, 404, response.text)


MUSIC = f"/api/v1/services/rooms/{ROOM}/music"
YANDEX = f"/api/v1/services/rooms/{ROOM}/yandex"
CINEMA = f"/api/v1/services/rooms/{ROOM}/cinema"
# Каждый маршрут службы под проверкой участника — и действие, которое он спрашивает у ядра.
ROUTES = [
    ("GET", MUSIC, {}, "music.view"),
    ("POST", MUSIC + "/enable", {"json": {"commandId": str(uuid.uuid4())}}, "music.enable"),
    ("DELETE", MUSIC, {}, "music.remove"),
    (
        "POST",
        MUSIC + "/commands",
        {"json": {"commandId": str(uuid.uuid4()), "action": "pause"}},
        "music.control",
    ),
    ("PUT", MUSIC + f"/upload/{uuid.uuid4()}", {"content": b"x"}, "music.upload"),
    (
        "POST",
        MUSIC + "/search",
        {"json": {"source": "youtube", "query": "песня"}},
        "music.search",
    ),
    (
        "POST",
        MUSIC + "/link",
        {
            "json": {
                "url": "https://youtu.be/dQw4w9WgXcQ",
                "commandId": str(uuid.uuid4()),
            }
        },
        "music.link",
    ),
    ("GET", YANDEX, {}, "yandex.connect"),
    ("DELETE", YANDEX, {}, "yandex.disconnect"),
    ("POST", YANDEX + "/token", {"json": {"token": "t" * 24}}, "yandex.connect"),
    ("POST", YANDEX + "/auth", {}, "yandex.connect"),
    ("POST", YANDEX + "/auth/" + "a" * 24, {}, "yandex.connect"),
    ("DELETE", YANDEX + "/auth/" + "a" * 24, {}, "yandex.connect"),
    ("POST", YANDEX + "/search", {"json": {"query": "песня"}}, "yandex.search"),
    (
        "POST",
        YANDEX + "/queue",
        {"json": {"trackId": "1", "commandId": str(uuid.uuid4())}},
        "yandex.queue",
    ),
    ("GET", CINEMA + "/providers", {}, "cinema.browse"),
    ("GET", CINEMA + "/search?provider=youtube&query=a", {}, "cinema.browse"),
    ("GET", CINEMA + "/channel?provider=youtube&id=abc", {}, "cinema.browse"),
    ("GET", CINEMA + "/playlist?provider=youtube&id=abc", {}, "cinema.browse"),
    ("GET", CINEMA + "/categories?provider=twitch", {}, "cinema.browse"),
    ("GET", CINEMA + "/category?provider=twitch&id=1", {}, "cinema.browse"),
    ("GET", CINEMA + "/series?provider=rutube&id=1", {}, "cinema.browse"),
    ("GET", CINEMA + "/details?provider=youtube&id=abc", {}, "cinema.browse"),
    (
        "POST",
        CINEMA + "/resolve",
        {"json": {"provider": "youtube", "contentId": "abc"}},
        "cinema.resolve",
    ),
    ("POST", CINEMA + "/link", {"json": {"url": "https://example.test/v"}}, "cinema.browse"),
]


class PermissionTests(Fixture):
    """Служба не решает сама, а спрашивает ядро: действие маршрута должно быть в `you.can`."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        # Сами площадки и Яндекс здесь не нужны — только то, пустит ли маршрут. В сеть никто
        # не ходит: разрешённый запрос получает пустой ответ подставных методов.
        cinema = self.app.state.cinema
        for name in (
            "providers",
            "search",
            "channel",
            "playlist",
            "categories",
            "category",
            "series",
            "details",
            "resolve",
            "link",
        ):
            patcher = patch.object(cinema, name, AsyncMock(return_value={}))
            patcher.start()
            self.addCleanup(patcher.stop)
        yandex = self.app.state.yandex
        for name in ("connect", "start_auth", "poll_auth", "search", "enqueue"):
            patcher = patch.object(yandex, name, AsyncMock(return_value={}))
            patcher.start()
            self.addCleanup(patcher.stop)
        for name in ("search", "enqueue"):
            patcher = patch.object(
                self.app.state.sources, name, AsyncMock(return_value={})
            )
            patcher.start()
            self.addCleanup(patcher.stop)

    async def send(self, method, path, extra, member=GUEST):
        return await self.client.request(
            method, path, headers=self.headers(member), **extra
        )

    async def test_every_route_asks_the_core_for_its_own_action(self):
        everything = sorted({action for *_, action in ROUTES})
        for method, path, extra, action in ROUTES:
            with self.subTest(route=f"{method} {path}"):
                self.rights = {GUEST: [a for a in everything if a != action]}
                refused = await self.send(method, path, extra)
                self.assertEqual(refused.status_code, 403, refused.text)
                self.rights = {GUEST: [action]}
                allowed = await self.send(method, path, extra)
                self.assertNotEqual(allowed.status_code, 403, allowed.text)

    async def test_core_verdict_wins_over_the_old_fields(self):
        # Флаг выключен, но ядро разрешило: решает ядро, а не копия правила в службе.
        self.integrations_allowed = False
        self.rights = {GUEST: ["music.remove"]}
        self.assertEqual((await self.send("DELETE", MUSIC, {})).status_code, 200)
        # И наоборот: создатель без права в `you.can` получает отказ.
        self.rights = {HOST: []}
        refused = await self.send("DELETE", MUSIC, {}, member=HOST)
        self.assertEqual(refused.status_code, 403)

    async def test_guest_removes_music_only_while_integrations_are_open(self):
        # T14 с новым ядром: гость с правом на интеграции убирает музыку.
        await self.music.enable(ROOM, str(uuid.uuid4()))
        self.rights = {GUEST: ["integrations.use", "music.control", "music.remove"]}
        removed = await self.send("DELETE", MUSIC, {})
        self.assertEqual(removed.status_code, 200)
        self.assertFalse(removed.json()["enabled"])
        self.rights = {GUEST: ["music.view", "cinema.browse"]}
        refused = await self.send("DELETE", MUSIC, {})
        self.assertEqual(refused.status_code, 403)
        self.assertIn("только себе", refused.json()["detail"])

    async def test_old_core_fallback_follows_the_same_matrix(self):
        self.rights = None
        self.integrations_allowed = False
        for method, path, extra, action in ROUTES:
            with self.subTest(route=f"{method} {path}"):
                guest = await self.send(method, path, extra)
                host = await self.send(method, path, extra, member=HOST)
                if action.startswith(("cinema.", "music.view")):
                    self.assertNotEqual(guest.status_code, 403, guest.text)
                else:
                    self.assertEqual(guest.status_code, 403, guest.text)
                self.assertNotEqual(host.status_code, 403, host.text)

    async def test_absent_participants_hear_that_they_are_not_in_the_meeting(self):
        self.rights = {GUEST: []}
        self.guest_status = "WAITING"
        refused = await self.send("GET", MUSIC, {})
        self.assertEqual(refused.status_code, 403)
        self.assertEqual(refused.json()["detail"], "Сначала войдите во встречу")

    async def test_unknown_action_is_a_programming_error(self):
        with self.assertRaises(ValueError):
            await self.core.member(ROOM, f"Bearer {HOST}.secret", action="music.dance")


class QueueTests(Fixture):
    async def test_queue_controls_are_durable_and_idempotent(self):
        a, b, c = [track(self.store, title) for title in ("One", "Two", "Three")]
        for t in (a, b, c):
            await self.music.enqueue(ROOM, t)
        next_command = dict(commandId=str(uuid.uuid4()), action="next", trackId=c["id"])
        await self.music.command(ROOM, next_command)
        self.assertEqual(
            [t["title"] for t in self.store.get(ROOM)["queue"]], ["One", "Three", "Two"]
        )
        skip = dict(commandId=str(uuid.uuid4()), action="skip")
        await self.music.command(ROOM, skip)
        await self.music.command(ROOM, skip)
        self.assertEqual(
            [t["title"] for t in self.store.get(ROOM)["queue"]], ["Three", "Two"]
        )
        # Сыгранный трек держит история «назад» (R44); без неё файл уходит сразу.
        self.assertIn(a["file"], self.store.referenced())
        self.store.shed_history()
        self.assertFalse((self.store.files / a["file"]).exists())
        with self.assertRaises(HTTPException):
            await self.music.command(ROOM, {**skip, "action": "clear"})
        for action, extra in [
            ("seek", {"position": 5000}),
            ("pause", {}),
            ("play", {}),
            ("repeat", {"enabled": True}),
            ("skip", {}),
        ]:
            await self.music.command(
                ROOM, dict(commandId=str(uuid.uuid4()), action=action, **extra)
            )
        restored = Store(self.root)
        self.assertTrue(restored.get(ROOM)["repeat"])
        self.assertEqual(
            [t["title"] for t in restored.get(ROOM)["queue"]], ["Two", "Three"]
        )
        restored.db.close()

    async def test_adding_the_service_again_plays_instead_of_staying_paused(self):
        """ЗАЧЕМ. Это и есть «добавил музыку, а она молчит».

        Снятие сервиса со встречи ставило `paused`, очередь при этом оставалась. Добавление
        сервиса заново `paused` не снимало, поэтому бот заходил в комнату, очередь была видна,
        статус был честный — «на паузе», — а звука не появлялось, пока кто-нибудь не догадался
        нажать «продолжить». Со стороны это выглядело как «зависит от того, что добавлять
        раньше: треки или плеер».
        """
        await self.music.enable(ROOM, str(uuid.uuid4()))
        await self.music.enqueue(ROOM, track(self.store, "One"))
        await self.music.command(
            ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"}
        )
        self.assertTrue(self.store.get(ROOM)["paused"])
        await self.music.disable(ROOM)
        # Очередь переживает снятие сервиса, и треки можно добавлять, пока его нет.
        await self.music.enqueue(ROOM, track(self.store, "Two"))
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 2)

        state = await self.music.enable(ROOM, str(uuid.uuid4()))
        self.assertFalse(state["paused"])
        self.assertTrue(state["enabled"])

        # А перезапуск самого сервиса — не просьба человека: пауза его переживает.
        await self.music.command(
            ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"}
        )
        self.store.cache[ROOM]["admission"] = None
        await self.music.resume(ROOM)
        self.assertTrue(self.store.get(ROOM)["paused"])

    async def test_cleanup_drops_old_audio_and_invalidates_current_decoder(self):
        old = track(self.store, "Old", 86400001)
        recent = track(self.store, "New")
        for t in (old, recent):
            await self.music.enqueue(ROOM, t)
        epoch = self.store.get(ROOM)["epoch"]
        self.store.cleanup()
        self.assertEqual(self.store.get(ROOM)["epoch"], epoch + 1)
        self.assertEqual([t["title"] for t in self.store.get(ROOM)["queue"]], ["New"])
        self.assertFalse((self.store.files / old["file"]).exists())
        with patch("cord_services.music.MAX_TOTAL", 1):
            with self.assertRaises(HTTPException):
                self.music.check_quota(ROOM, 1)

    async def test_cleanup_forgets_rooms_that_stopped_using_music(self):
        # Запись о комнате, где музыку выключили сутки назад, не хранит ничего: очередь
        # пуста, а комнаты к этому времени уже нет и в ядре. Раньше такие записи копились
        # без предела — и не только на диске: ledger целиком поднимается в память при старте.
        old = track(self.store, "Old", 86400001)
        await self.music.enqueue(ROOM, old)
        state = self.store.get(ROOM)
        state["enabled"] = False
        state["lastHumanAt"] = 0
        self.store.save(state, changed=False)
        self.store.cleanup()
        self.assertNotIn(ROOM, self.store.cache)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM music").fetchone()[0], 0)
        self.assertFalse((self.store.files / old["file"]).exists())
        # Забытая комната — это чистый лист, а не отказ: включат музыку снова, и запись
        # заведётся заново.
        self.assertEqual(self.store.get(ROOM)["queue"], [])

    def test_joining_without_media_counts_as_a_person_for_thirty_seconds_only(self):
        """A2 (docs/abuse-model.md): забытая вкладка в JOINING не держит музыку во встрече."""
        seen = {}
        people = [
            {"id": HOST, "status": "JOINING", "generation": 1, "service": None},
            {"id": GUEST, "status": "WAITING", "generation": 1, "service": None},
            {"id": BOT, "status": "CONNECTED", "generation": 1, "service": "music"},
        ]
        self.assertEqual([p["id"] for p in present(people, BOT, seen, 1_000)], [HOST])
        self.assertEqual([p["id"] for p in present(people, BOT, seen, 30_999)], [HOST])
        self.assertEqual(present(people, BOT, seen, 31_000), [])
        # Новый вход (другое поколение) — новый отсчёт; на связи — человек без всякого срока.
        people[0] = {**people[0], "generation": 2}
        self.assertEqual([p["id"] for p in present(people, BOT, seen, 40_000)], [HOST])
        people[0] = {**people[0], "status": "CONNECTED"}
        self.assertEqual([p["id"] for p in present(people, BOT, seen, 999_000)], [HOST])
        # Ушедшего из JOINING служба забывает: память не растёт со встречей.
        self.assertEqual(seen, {})
        recovering = [{"id": GUEST, "status": "RECOVERING", "generation": 3, "service": None}]
        self.assertEqual(len(present(recovering, BOT, seen, 0)), 1)

    async def test_music_leaves_a_meeting_where_people_only_hang_in_joining(self):
        self.host_status = self.guest_status = "JOINING"
        self.bot_present = True
        clock = [1_000_000]
        respond = self.respond

        def ticking(request):
            if request.url.path == "/api/v1/rooms/" + ROOM:
                clock[0] += 5_000
            return respond(request)

        self.core.client = httpx.AsyncClient(transport=httpx.MockTransport(ticking))
        state = self.store.get(ROOM)
        state.update(enabled=True, lastHumanAt=clock[0])
        self.store.save(state)
        publisher = AsyncMock()
        publisher.connected = False
        admission = {"participantId": BOT, "credential": "bot.secret"}
        with patch("cord_services.music.now", lambda: clock[0]), patch(
            "cord_services.music.WATCH_SECONDS", 0
        ):
            watch = asyncio.create_task(self.music.watch(ROOM, admission, publisher))
            try:
                for _ in range(200):
                    await asyncio.sleep(0)
                    if not self.store.get(ROOM)["enabled"]:
                        break
            finally:
                watch.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await watch
        self.assertFalse(self.store.get(ROOM)["enabled"])
        # Тридцать секунд JOINING считались людьми, затем ещё минута без людей — и музыка ушла.
        self.assertGreaterEqual(clock[0] - 1_000_000, 90_000)
        self.assertLess(clock[0] - 1_000_000, 120_000)

    async def test_cleanup_keeps_a_room_that_is_still_playing(self):
        await self.music.enqueue(ROOM, track(self.store, "New"))
        state = self.store.get(ROOM)
        state["enabled"] = True
        state["lastHumanAt"] = 0
        self.store.save(state, changed=False)
        self.store.cleanup()
        self.assertIn(ROOM, self.store.cache)
        self.assertEqual([t["title"] for t in self.store.get(ROOM)["queue"]], ["New"])

    async def test_probe_rejects_external_playlist_and_accepts_audio(self):
        path = self.root / "source"
        path.write_text("#EXTM3U\nhttps://example.test/audio.mp3\n")
        with self.assertRaises(HTTPException):
            await probe(path)
        audio(path)
        self.assertAlmostEqual((await probe(path))["duration"], 1, places=2)

    async def test_stopping_a_process_nobody_is_reading_does_not_hang(self):
        """ЗАЧЕМ. Это ровно та поломка, из-за которой музыка замолкала навсегда.

        ffmpeg отдаёт данные быстрее, чем комната играет, поэтому к паузе, перемотке или
        переключению труба всегда полна: процесс стоит в записи, а её транспорт — на паузе,
        потому что читать перестали. asyncio завершает `wait()` только после того, как все
        трубы отсоединились, и прежняя остановка ждала этого вечно — даже убив процесс.
        Цикл воспроизведения оставался в `finally`, и на экране всё выглядело живым: статус
        «играет», очередь на месте, ошибок нет. Только звука больше не было никогда.

        Сейчас звук отдаёт отдельный процесс, но `stop_process` по-прежнему останавливает
        ffprobe в разборе файла, и обещание у него то же: она возвращает управление.
        """
        path = self.root / "long"
        audio(path, 5)
        process = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(path),
            "-f",
            "s16le",
            "pipe:1",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=16384,
        )
        try:
            for _ in range(5):
                await asyncio.wait_for(process.stdout.readexactly(3840), 5)
            await asyncio.sleep(0.3)
            await asyncio.wait_for(stop_process(process), 10)
            self.assertIsNotNone(process.returncode)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()

    async def test_pause_skip_and_seek_reach_the_publisher(self):
        """Очередь живёт здесь, звук — в отдельном процессе; связывает их эпоха.

        Раньше в этом месте проверялось, что источник LiveKit продолжает принимать кадры.
        Теперь кадров нет: воспроизведением занимается издатель, и проверять нужно ровно
        то, что до него доходит — какой трек, с какой позиции и когда замолчать.
        """
        first, second = track(self.store, "One"), track(self.store, "Two")
        await self.music.enqueue(ROOM, first)
        await self.music.enqueue(ROOM, second)
        state = self.store.get(ROOM)
        state.update(
            enabled=True,
            admission={
                "roomId": ROOM,
                "participantId": BOT,
                "credential": "bot.secret",
            },
        )
        self.store.save(state)
        commands = []
        moments = []
        events = asyncio.Queue()

        class FakePublisher:
            connected = True

            @classmethod
            async def start(cls, url, token, name="Музыка"):
                commands.append(("connect", url, token))
                return cls()

            async def play(self, path, position, epoch):
                commands.append(("play", Path(path).name, position, epoch))
                moments.append(now())

            async def pause(self):
                commands.append(("pause",))

            async def event(self, timeout):
                try:
                    return await asyncio.wait_for(events.get(), timeout)
                except TimeoutError:
                    return None

            async def close(self):
                commands.append(("close",))

        async def core_request(method, path, data=None, credential=None, headers=None):
            if path.endswith("/media/token"):
                return {"token": "test"}
            raise AssertionError(path)

        self.core.request = AsyncMock(side_effect=core_request)
        self.core.command = AsyncMock(return_value={})
        player = Music(self.store, self.core, "http://rtc.test")

        def started(file, place):
            """Последний `play`: этот файл, нынешняя эпоха, место — то, что общие часы покажут через
            `PUBLISHER_LEAD_MS` после отправки (столько звук издателя идёт до уха слушателя; на свежей
            команде `play` уходит за столько же до `anchor`). Это место команды плюс задержка цикла — обычно
            сотые доли секунды."""
            state = self.store.get(ROOM)
            kind, name, position, epoch = commands[-1]
            self.assertEqual((kind, name, epoch), ("play", file, state["epoch"]))
            due = playback.resume_at(state, moments[-1] + playback.PUBLISHER_LEAD_MS)
            self.assertLess(abs(position - due), 0.05)
            self.assertTrue(place <= position < place + 0.4, commands[-1])

        async def sent(kind, count=1):
            for _ in range(200):
                if len([c for c in commands if c[0] == kind]) >= count:
                    return
                await asyncio.sleep(0.01)
            self.fail(f"Издателю так и не отправили {kind}: {commands}")

        with patch("cord_services.music.Publisher", FakePublisher):
            task = asyncio.create_task(player.run(ROOM))
            try:
                await sent("play")
                self.assertEqual(commands[0][1], "ws://rtc.test")
                epoch = self.store.get(ROOM)["epoch"]
                started(first["file"], 0.0)
                # Позиция приходит от издателя и переживает перезапуск сервиса.
                await events.put({"event": "position", "epoch": epoch, "value": 0.4})
                await asyncio.sleep(0.05)
                self.assertAlmostEqual(self.store.get(ROOM)["position"], 0.4, places=3)

                await player.command(
                    ROOM, {"commandId": str(uuid.uuid4()), "action": "skip"}
                )
                await sent("play", 2)
                started(second["file"], 0.0)

                await player.command(
                    ROOM,
                    {
                        "commandId": str(uuid.uuid4()),
                        "action": "seek",
                        "position": 0.5,
                    },
                )
                await sent("play", 3)
                started(second["file"], 0.5)

                await player.command(
                    ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"}
                )
                await sent("pause")
                self.assertEqual(self.store.get(ROOM)["status"], "paused")

                await player.command(
                    ROOM, {"commandId": str(uuid.uuid4()), "action": "play"}
                )
                await sent("play", 4)
                epoch = self.store.get(ROOM)["epoch"]
                # Трек кончился сам: очередь двигается, эпоха меняется, файл убирается.
                await events.put({"event": "finished", "epoch": epoch, "value": 1.0})
                for _ in range(200):
                    if not self.store.get(ROOM)["queue"]:
                        break
                    await asyncio.sleep(0.01)
                self.assertEqual(self.store.get(ROOM)["queue"], [])
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        self.assertIn(("close",), commands)

    async def test_lost_publisher_is_brought_back_from_the_clock_position(self):
        """Обрыв связи с SFU при живой встрече — переподключение, а не ошибка (R04).

        ЗАЧЕМ ТЕСТ. Замирание хоста на полминуты роняло издателя, и музыка выходила из встречи
        с надписью «потерял соединение» — организатору приходилось добавлять её заново. Теперь
        служба поднимает издателя сама — с места по общим часам (`playback.resume_at`), а не с
        его последнего отчёта: слушатели с файлом обрыва не заметили. Комната на это время видит
        «переподключаемся».
        """
        self.bot_present = True
        one = track(self.store, "One") | {"duration": 300}
        await self.music.enqueue(ROOM, one)
        state = self.store.get(ROOM)
        state.update(
            enabled=True,
            paused=False,
            status="playing",
            admission={
                "roomId": ROOM,
                "participantId": BOT,
                "credential": "bot.secret",
            },
        )
        self.store.save(state)
        commands = []
        moments = []
        instances = []
        statuses = []

        class FakePublisher:
            def __init__(self):
                self.connected = True
                self.events = asyncio.Queue()
                instances.append(self)

            @classmethod
            async def start(cls, url, token, name="Музыка"):
                commands.append(("connect", token))
                statuses.append(self_outer.store.get(ROOM)["status"])
                return cls()

            async def play(self, path, position, epoch):
                commands.append(("play", Path(path).name, position, epoch))
                moments.append(now())

            async def pause(self):
                commands.append(("pause",))

            async def event(self, timeout):
                try:
                    return await asyncio.wait_for(self.events.get(), timeout)
                except TimeoutError:
                    return None

            async def close(self):
                self.connected = False
                commands.append(("close",))

        self_outer = self
        tokens = iter(["first", "second"])

        async def core_request(method, path, data=None, credential=None, headers=None):
            if path.endswith("/media/token"):
                return {"token": next(tokens)}
            if path == f"/api/v1/rooms/{ROOM}":
                response = self.respond(httpx.Request("GET", "http://core.test" + path, headers={"authorization": "Bearer " + credential}))
                return response.json()
            raise AssertionError(path)

        self.core.request = AsyncMock(side_effect=core_request)
        self.core.command = AsyncMock(return_value={})
        player = Music(self.store, self.core, "http://rtc.test")

        def started():
            """Последний `play` — с места, которое общие часы покажут через `PUBLISHER_LEAD_MS` после отправки."""
            state = self.store.get(ROOM)
            self.assertEqual(commands[-1][:2] + commands[-1][3:], ("play", one["file"], state["epoch"]))
            due = playback.resume_at(state, moments[-1] + playback.PUBLISHER_LEAD_MS)
            self.assertLess(abs(commands[-1][2] - due), 0.05)
            return commands[-1][2]

        async def sent(kind, count=1):
            for _ in range(300):
                if len([c for c in commands if c[0] == kind]) >= count:
                    return
                await asyncio.sleep(0.01)
            self.fail(f"Издателю так и не отправили {kind}: {commands}")

        with (
            patch("cord_services.music.Publisher", FakePublisher),
            patch("cord_services.music.RECONNECT_DELAYS", (0.01, 0.01)),
        ):
            # Место задаёт команда, как у людей: она ставит общие часы.
            await player.command(
                ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": 12.5}
            )
            task = asyncio.create_task(player.run(ROOM))
            try:
                await sent("play")
                epoch = self.store.get(ROOM)["epoch"]
                first = started()
                self.assertTrue(12.5 <= first < 13.5, commands[-1])
                await instances[0].events.put({"event": "position", "epoch": epoch, "value": 0.4})
                await asyncio.sleep(0.05)
                # Издатель сообщил, что голодает, — комната видит это, а не «играет».
                await instances[0].events.put({"event": "starved", "epoch": epoch})
                await asyncio.sleep(0.05)
                self.assertEqual(self.store.get(ROOM)["status"], "starved")
                await instances[0].events.put({"event": "recovered", "epoch": epoch})
                await asyncio.sleep(0.05)
                self.assertEqual(self.store.get(ROOM)["status"], "playing")
                # Связь с SFU оборвалась при живой встрече.
                await instances[0].events.put({"event": "closed", "message": "ICE failed"})
                await sent("connect", 2)
                await sent("play", 2)
                # Новый издатель встаёт туда, где общие часы, а не на 0,4 с своего последнего отчёта, —
                # и дальше первого старта: время шло.
                self.assertGreater(started(), first)
                self.assertEqual(self.store.get(ROOM)["epoch"], epoch)
                self.assertEqual(len(instances), 2)
                self.assertIn(("close",), commands)
                # Пока ждали, статус был «переподключаемся», ошибки нет.
                self.assertIn("reconnecting", statuses)
                self.assertIsNone(self.store.get(ROOM)["error"])
                self.assertEqual(self.store.get(ROOM)["status"], "playing")
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def _reconnect_fixture(self, *, connects_fail=0, paused=False):
        """Живая встреча, издатель, который обрывается по команде теста."""
        self.bot_present = True
        one = track(self.store, "One")
        await self.music.enqueue(ROOM, one)
        state = self.store.get(ROOM)
        state.update(
            enabled=True,
            paused=paused,
            position=1.0,
            status="paused" if paused else "playing",
            admission={
                "roomId": ROOM,
                "participantId": BOT,
                "credential": "bot.secret",
            },
        )
        self.store.save(state)
        instances = []
        attempts = {"connect": 0}

        class FakePublisher:
            def __init__(self):
                self.connected = True
                self.events = asyncio.Queue()
                instances.append(self)

            @classmethod
            async def start(cls, url, token, name="Музыка"):
                attempts["connect"] += 1
                if attempts["connect"] - 1 <= connects_fail and attempts["connect"] > 1:
                    raise ConnectionError("SFU не ответил")
                return cls()

            async def play(self, path, position, epoch):
                pass

            async def pause(self):
                pass

            async def event(self, timeout):
                try:
                    return await asyncio.wait_for(self.events.get(), timeout)
                except TimeoutError:
                    return None

            async def close(self):
                self.connected = False

        async def core_request(method, path, data=None, credential=None, headers=None):
            if path.endswith("/media/token"):
                return {"token": "t"}
            if path == f"/api/v1/rooms/{ROOM}":
                response = self.respond(
                    httpx.Request(
                        "GET", "http://core.test" + path, headers={"authorization": "Bearer " + credential}
                    )
                )
                return response.json()
            raise AssertionError(path)

        self.core.request = AsyncMock(side_effect=core_request)
        self.core.command = AsyncMock(return_value={})
        return FakePublisher, instances, attempts

    async def test_fifth_failure_in_a_row_is_an_error_but_a_recovered_publisher_starts_the_count_over(self):
        """Пять обрывов подряд — ошибка; но издатель, проживший две минуты, обнуляет счёт (R04)."""
        FakePublisher, instances, attempts = await self._reconnect_fixture()
        player = Music(self.store, self.core, "http://rtc.test")
        with (
            patch("cord_services.music.Publisher", FakePublisher),
            patch("cord_services.music.RECONNECT_DELAYS", (0.01,) * 5),
        ):
            task = asyncio.create_task(player.run(ROOM))
            try:
                for _ in range(200):
                    if instances:
                        break
                    await asyncio.sleep(0.01)
                # Пять обрывов подряд — пять попыток, всё ещё переподключаемся.
                for i in range(5):
                    await instances[-1].events.put({"event": "closed", "message": "ICE failed"})
                    for _ in range(200):
                        if len(instances) == i + 2:
                            break
                        await asyncio.sleep(0.01)
                    self.assertEqual(len(instances), i + 2)
                self.assertEqual(self.store.get(ROOM)["status"], "playing")
                # Шестой — за пределом попыток: ошибка встречи.
                await instances[-1].events.put({"event": "closed", "message": "ICE failed"})
                await asyncio.wait_for(task, 5)
                state = self.store.get(ROOM)
                self.assertEqual(state["status"], "error")
                self.assertTrue(state["error"])
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    async def test_a_failed_reconnect_is_retried_not_reported(self):
        """Токен не дали или издатель не поднялся — следующая попытка, а не «потерял соединение»."""
        FakePublisher, instances, attempts = await self._reconnect_fixture(connects_fail=2)
        player = Music(self.store, self.core, "http://rtc.test")
        with (
            patch("cord_services.music.Publisher", FakePublisher),
            patch("cord_services.music.RECONNECT_DELAYS", (0.01,) * 5),
        ):
            task = asyncio.create_task(player.run(ROOM))
            try:
                for _ in range(200):
                    if instances:
                        break
                    await asyncio.sleep(0.01)
                await instances[0].events.put({"event": "closed", "message": "ICE failed"})
                for _ in range(300):
                    if len(instances) == 2:
                        break
                    await asyncio.sleep(0.01)
                # Два неудачных подключения и третье удачное: четыре попытки, два издателя.
                self.assertEqual(attempts["connect"], 4)
                self.assertEqual(len(instances), 2)
                await asyncio.sleep(0.05)
                self.assertEqual(self.store.get(ROOM)["status"], "playing")
                self.assertIsNone(self.store.get(ROOM)["error"])
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_reconnect_during_a_pause_keeps_the_pause(self):
        """После переподключения статус — по желанию комнаты: пауза остаётся паузой."""
        FakePublisher, instances, attempts = await self._reconnect_fixture(paused=True)
        player = Music(self.store, self.core, "http://rtc.test")
        with (
            patch("cord_services.music.Publisher", FakePublisher),
            patch("cord_services.music.RECONNECT_DELAYS", (0.01,) * 5),
        ):
            task = asyncio.create_task(player.run(ROOM))
            try:
                for _ in range(200):
                    if instances:
                        break
                    await asyncio.sleep(0.01)
                await instances[0].events.put({"event": "closed", "message": "ICE failed"})
                for _ in range(300):
                    if len(instances) == 2:
                        break
                    await asyncio.sleep(0.01)
                await asyncio.sleep(0.05)
                self.assertEqual(self.store.get(ROOM)["status"], "paused")
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_room_ending_is_not_reported_as_a_broken_connection(self):
        """Все разошлись — это конец работы, а не поломка.

        ЗАЧЕМ ТЕСТ. Обрыв у издателя одинаковый в обоих случаях, и раньше он одинаково же и
        объяснялся: «Музыкальный сервис потерял соединение». Надпись переживала саму встречу
        и встречала следующего, кто открывал панель, — при том что добавление сервиса
        работало с первого нажатия. Проверяем обе половины: у закрытой комнаты ошибки нет, у
        живой с людьми — есть.
        """
        for closed, expected_error in ((True, False), (False, True)):
            with self.subTest(closed=closed):
                self.closed = closed
                self.bot_present = True
                state = self.store.get(ROOM)
                state.update(
                    enabled=True,
                    status="playing",
                    error=None,
                    admission={
                        "roomId": ROOM,
                        "participantId": BOT,
                        "credential": "bot.secret",
                    },
                )
                self.store.save(state)
                events = asyncio.Queue()
                events.put_nowait({"event": "closed", "message": "room closed"})

                class FakePublisher:
                    connected = True

                    @classmethod
                    async def start(cls, url, token, name="Музыка"):
                        return cls()

                    async def play(self, path, position, epoch):
                        pass

                    async def pause(self):
                        pass

                    async def event(self, timeout):
                        try:
                            return await asyncio.wait_for(events.get(), timeout)
                        except TimeoutError:
                            return None

                    async def close(self):
                        pass

                player = Music(self.store, self.core, "http://rtc.test")
                # Попытки переподключения — отдельный тест; здесь их ноль, чтобы видеть исход.
                with (
                    patch("cord_services.music.Publisher", FakePublisher),
                    patch("cord_services.music.RECONNECT_DELAYS", ()),
                ):
                    await player.run(ROOM)
                state = self.store.get(ROOM)
                self.assertEqual(bool(state["error"]), expected_error)
                self.assertEqual(
                    state["status"], "error" if expected_error else "disabled"
                )


if __name__ == "__main__":
    unittest.main()
