"""
Общие часы музыки (план «музыка по общим часам», задача 4): блок `clock` в состоянии говорит слушателю,
какое место трека звучит в какой момент по часам службы, — и по нему же стартует издатель.

Часы привязаны к эпохе: всё, что меняет воспроизведение, уже двигает эпоху, а `Store.save` на новой
эпохе ставит новые часы — `anchor` на `LEAD_MS` вперёд (на паузе — на `PAUSE_LEAD_MS`), чтобы все успели
получить состояние и начали или остановились одновременно. Правки очереди эпоху не двигают и часы не
трогают. Клиент узнаёт о смене состояния долгим опросом; смена адреса с пропуском раз в час состоянием
не считается.
"""

import asyncio
import contextlib
import json
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from test_services import BOT, Fixture, GUEST, HOST, ROOM, track
from cord_services import playback
from cord_services.music import Music
from cord_services.store import Store, TRACK_TTL, now

T = 1_800_000_000_000
STATE = f"/api/v1/services/rooms/{ROOM}/music"
PUBLIC = ("trackId", "position", "anchor", "paused", "url", "next")


@contextlib.contextmanager
def at(moment):
    """Время службы — и в сторе, и в музыке."""
    with patch("cord_services.store.now", return_value=moment), patch("cord_services.music.now", return_value=moment):
        yield


async def prepared(source, files, duration, incoming):
    """Вместо ffmpeg: файл воспроизведения есть сразу — тесты часов не про кодирование."""
    name = f"{uuid.uuid4()}.flac"
    (files / name).write_bytes(b"fLaC" + bytes(64))
    return name


async def unprepared(source, files, duration, incoming):
    return None


class ClockMath(unittest.TestCase):
    def test_the_constants_are_the_agreed_ones(self):
        self.assertEqual((playback.LEAD_MS, playback.PAUSE_LEAD_MS, playback.WAIT_MAX), (1500, 200, 20.0))

    def test_expected_is_position_plus_time_since_anchor(self):
        clock = {"position": 10.0, "anchor": T, "paused": False}
        self.assertEqual(playback.expected(clock, T + 2500), 12.5)
        self.assertEqual(playback.expected(clock, T - 1000), 9.0)
        self.assertEqual(playback.expected({**clock, "paused": True}, T + 2500), 10.0)

    def test_places_are_clamped_and_fall_back_to_the_saved_position(self):
        clock = {"trackId": "a", "position": 10.0, "anchor": T, "paused": False, "epoch": 3}
        state = {"queue": [{"id": "a", "duration": 60.0}], "position": 7.0, "paused": False, "epoch": 3}
        state["clock"] = clock
        for place in (playback.settle, playback.resume_at):
            self.assertEqual(place(state, T + 2500), 12.5)
            # До `anchor` все стоят на `position`: место раньше него не бывает.
            self.assertEqual(place(state, T - 1000), 10.0)
            # За концом трека — конец: издатель с него сразу ответит `finished`.
            self.assertEqual(place(state, T + 3_600_000), 60.0)
            self.assertEqual(place({**state, "clock": {**clock, "paused": True}}, T + 2500), 10.0)
            # Часов нет, или они не про первый трек, или не этой эпохи — место то, что сохранено.
            self.assertEqual(place({**state, "clock": None}, T + 2500), 7.0)
            self.assertEqual(place({key: value for key, value in state.items() if key != "clock"}, T + 2500), 7.0)
            self.assertEqual(place({**state, "clock": {**clock, "trackId": "b"}}, T + 2500), 7.0)
            self.assertEqual(place({**state, "epoch": 4}, T + 2500), 7.0)
            self.assertEqual(place({**state, "queue": []}, T + 2500), 7.0)

    def test_clock_for_anchors_a_lead_ahead_and_a_pause_sooner(self):
        state = {"queue": [{"id": "a", "duration": 60.0}], "position": 7.0, "paused": False, "epoch": 3}
        self.assertEqual(
            playback.clock_for(state, T),
            {"trackId": "a", "position": 7.0, "anchor": T + 1500, "paused": False, "epoch": 3},
        )
        self.assertEqual(
            playback.clock_for({**state, "paused": True}, T),
            {"trackId": "a", "position": 7.0, "anchor": T + 200, "paused": True, "epoch": 3},
        )
        self.assertIsNone(playback.clock_for({**state, "queue": []}, T))

    def test_view_hides_the_clock_of_disabled_music_and_of_another_track(self):
        clock = {"trackId": "a", "position": 7.0, "anchor": T, "paused": False, "epoch": 3}
        first, second = {"id": "a", "playback": "x"}, {"id": "b", "playback": "y"}
        state = {"enabled": True, "queue": [first, second], "epoch": 3, "clock": clock}
        url_for = lambda item: "/" + item["id"] if item.get("playback") else None
        self.assertEqual(
            playback.view(state, url_for),
            {"trackId": "a", "position": 7.0, "anchor": T, "paused": False, "url": "/a"}
            | {"next": {"trackId": "b", "url": "/b"}},
        )
        # Второго трека нет или у него нет файла — подгружать заранее нечего.
        self.assertIsNone(playback.view({**state, "queue": [first]}, url_for)["next"])
        self.assertIsNone(playback.view({**state, "queue": [first, {"id": "b", "playback": None}]}, url_for)["next"])
        # У первого нет файла — живая дорожка, но часы идут.
        live = playback.view({**state, "queue": [{"id": "a", "playback": None}, second]}, url_for)
        self.assertEqual((live["url"], live["position"], live["anchor"]), (None, 7.0, T))
        self.assertEqual(live["next"], {"trackId": "b", "url": "/b"})
        for hidden in (
            {**state, "enabled": False},
            {**state, "queue": []},
            {**state, "queue": [second, first]},
            {**state, "clock": None},
            {**state, "epoch": 4},
        ):
            self.assertIsNone(playback.view(hidden, url_for))


class ClockTests(Fixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.music.prepare = prepared
        with at(T):
            await self.music.enable(ROOM, str(uuid.uuid4()))

    def song(self, title, duration=300.0, created=None):
        # Срок трека и пропуска — по настоящим часам (адрес подписывает `app.now`), если тест не про срок.
        return track(self.store, title) | {"duration": duration, "createdAt": created or now()}

    async def queue(self, *titles, moment=T):
        songs = [self.song(title) for title in titles]
        with at(moment):
            for song in songs:
                await self.music.enqueue(ROOM, song)
        return songs

    async def send(self, action, **extra):
        return await self.music.command(ROOM, {"commandId": str(uuid.uuid4()), "action": action, **extra})

    def clock(self):
        return self.store.get(ROOM)["clock"]

    async def test_first_track_starts_a_lead_ahead(self):
        (one,) = await self.queue("One")
        state = self.store.get(ROOM)
        self.assertEqual(
            state["clock"],
            {"trackId": one["id"], "position": 0.0, "anchor": T + 1500, "paused": False, "epoch": state["epoch"]},
        )

    async def test_seek_moves_the_anchor(self):
        await self.queue("One")
        with at(T + 60_000):
            await self.send("seek", position=30)
        self.assertEqual((self.clock()["position"], self.clock()["anchor"]), (30.0, T + 61_500))
        self.assertEqual(self.clock()["epoch"], self.store.get(ROOM)["epoch"])

    async def test_pause_stops_everyone_at_one_place(self):
        await self.queue("One")
        start = T + 60_000
        with at(start):
            await self.send("seek", position=30)
        # Играет 10 с после `anchor`; пауза по расписанию — через 200 мс, и место — на этот момент.
        with at(start + 1500 + 10_000):
            public = await self.send("pause")
        clock = self.clock()
        self.assertIs(clock["paused"], True)
        self.assertAlmostEqual(clock["position"], 40.2, places=6)
        self.assertEqual(clock["anchor"], start + 11_700)
        self.assertAlmostEqual(self.store.get(ROOM)["position"], 40.2, places=6)
        self.assertAlmostEqual(public["position"], 40.2, places=6)
        self.assertIs(public["paused"], True)

    async def test_play_resumes_from_the_paused_place(self):
        await self.queue("One")
        start = T + 60_000
        with at(start):
            await self.send("seek", position=30)
        with at(start + 11_500):
            await self.send("pause")
        # Отчёт издателя, догнавший паузу, часам не указ: место паузы — по часам.
        state = self.store.get(ROOM)
        state["position"] = 41.7
        self.store.save(state, changed=False)
        resumed = start + 500_000
        with at(resumed):
            await self.send("play")
        clock = self.clock()
        self.assertAlmostEqual(clock["position"], 40.2, places=6)
        self.assertEqual((clock["anchor"], clock["paused"]), (resumed + 1500, False))

    async def test_a_pause_before_the_anchor_does_not_rewind(self):
        """Пауза, пока все ещё стоят на `position` и ждут `anchor`: место — то же, а не раньше."""
        await self.queue("One")
        with at(T + 60_000):
            await self.send("seek", position=30)
        with at(T + 60_500):
            await self.send("pause")
        self.assertEqual((self.clock()["position"], self.clock()["anchor"]), (30.0, T + 60_700))

    async def test_skip_previous_and_remove_follow_the_queue(self):
        one, two, three = await self.queue("One", "Two", "Three")
        with at(T + 10_000):
            await self.send("skip")
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, T + 11_500))
        # «Назад» на второй секунде трека по часам — предыдущий трек.
        with at(T + 11_500 + 2000):
            await self.send("previous")
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (one["id"], 0.0, T + 15_000))
        # «Назад» на сорок второй секунде — тот же трек сначала.
        with at(T + 15_000 + 42_000):
            await self.send("previous")
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (one["id"], 0.0, T + 58_500))
        self.assertEqual([t["id"] for t in self.store.get(ROOM)["queue"]], [one["id"], two["id"], three["id"]])
        # Удалили играющий — часы следующего.
        with at(T + 70_000):
            await self.send("remove", trackId=one["id"])
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, T + 71_500))

    async def test_stop_is_a_pause_at_the_start(self):
        await self.queue("One")
        with at(T + 20_000):
            await self.send("stop")
        clock = self.clock()
        self.assertEqual((clock["position"], clock["anchor"], clock["paused"]), (0.0, T + 20_200, True))

    async def test_queue_edits_do_not_touch_the_clock(self):
        one, two, three = await self.queue("One", "Two", "Three")
        before = self.clock()
        with at(T + 30_000):
            await self.send("move", trackId=three["id"], index=1)
            await self.send("shuffle")
            await self.send("repeat", enabled=True)
            await self.send("next", trackId=two["id"])
            await self.send("remove", trackId=two["id"])
            await self.music.enqueue(ROOM, self.song("Four"))
            await self.send("clear")
        self.assertEqual(self.clock(), before)
        self.assertEqual([t["id"] for t in self.store.get(ROOM)["queue"]], [one["id"]])

    async def test_finished_gives_the_next_track_a_fresh_anchor(self):
        one, two = await self.queue("One", "Two")
        ended = T + 300_000
        with at(ended):
            self.music.finished(self.store.get(ROOM))
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, ended + 1500))
        # Повтор с одним треком: тот же трек, но часы и эпоха новые — он начинается заново.
        with at(ended + 1000):
            await self.send("repeat", enabled=True)
        epoch = self.clock()["epoch"]
        again = ended + 600_000
        with at(again):
            self.music.finished(self.store.get(ROOM))
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, again + 1500))
        self.assertGreater(clock["epoch"], epoch)

    async def test_a_failed_track_hands_the_clock_to_the_next(self):
        one, two = await self.queue("One", "Two")
        with at(T + 5000):
            await self.music.failed_track(ROOM, one["id"], "Не удалось воспроизвести трек")
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, T + 6500))

    async def test_empty_queue_and_disabled_music_have_no_clock(self):
        await self.queue("One")
        self.assertIsNotNone(self.store.public(ROOM)["clock"])
        with at(T + 1000):
            public = await self.send("skip")
        self.assertIsNone(public["clock"])
        self.assertIsNone(self.clock())
        (two,) = await self.queue("Two", moment=T + 2000)
        self.assertEqual(self.store.public(ROOM)["clock"]["anchor"], T + 3500)
        with at(T + 3000):
            self.assertIsNone((await self.music.disable(ROOM))["clock"])
        with at(T + 4000):
            public = await self.music.enable(ROOM, str(uuid.uuid4()))
        self.assertEqual((public["clock"]["trackId"], public["clock"]["anchor"]), (two["id"], T + 5500))
        # Перезапуск службы (`Music.resume`): музыку возвращают, а не включают — часы идут как шли.
        state = self.store.get(ROOM)
        state.update(enabled=False, admission=None)
        self.store.save(state)
        self.assertIsNone(self.store.public(ROOM)["clock"])
        with at(T + 90_000):
            public = await self.music.enable(ROOM, str(uuid.uuid4()), resumed=True)
        self.assertEqual((public["clock"]["trackId"], public["clock"]["anchor"]), (two["id"], T + 5500))

    async def test_clock_survives_a_service_restart(self):
        await self.queue("One")
        with at(T + 60_000):
            await self.send("seek", position=30)
        before = self.clock()
        self.store.db.close()
        again = Store(self.root)
        self.addCleanup(again.db.close)
        self.assertEqual(again.get(ROOM)["clock"], before)
        # Место — по стенным часам: за минуту простоя трек ушёл на минуту.
        self.assertEqual(playback.resume_at(again.get(ROOM), T + 61_500 + 60_000), 90.0)

    async def test_a_state_saved_before_the_upgrade_gets_a_clock_on_first_save(self):
        (one,) = await self.queue("One")
        state = self.store.get(ROOM)
        del state["clock"]
        state["position"] = 63.2
        self.store.db.execute(
            "UPDATE music SET body=? WHERE room_id=?", (json.dumps(state, ensure_ascii=False), ROOM)
        )
        self.store.db.close()
        again = Store(self.root)
        self.addCleanup(again.db.close)
        old = again.get(ROOM)
        self.assertNotIn("clock", old)
        self.assertIsNone(again.public(ROOM)["clock"])
        self.assertEqual(playback.resume_at(old, T), 63.2)
        with at(T + 7000):
            again.save(old)
        clock = again.get(ROOM)["clock"]
        self.assertEqual(
            clock,
            {"trackId": one["id"], "position": 63.2, "anchor": T + 8500, "paused": False, "epoch": old["epoch"]},
        )

    async def test_cleanup_of_the_playing_track_restarts_the_clock(self):
        old = self.song("Old", created=T - TRACK_TTL + 60_000)
        fresh = self.song("Fresh", created=T)
        with at(T):
            await self.music.enqueue(ROOM, old)
            await self.music.enqueue(ROOM, fresh)
        self.assertEqual(self.clock()["trackId"], old["id"])
        with at(T + 120_000):
            self.store.cleanup()
        clock = self.clock()
        self.assertEqual((clock["trackId"], clock["position"], clock["anchor"]), (fresh["id"], 0.0, T + 121_500))

    async def test_public_clock_carries_urls_only_for_prepared_tracks(self):
        one, two = await self.queue("One", "Two")
        # Час не сменится посреди теста: адрес сравнивается между ответами.
        frozen = patch("cord_services.app.now", return_value=now())
        frozen.start()
        self.addCleanup(frozen.stop)
        reply = await self.client.get(STATE, headers=self.headers(GUEST))
        self.assertEqual(reply.status_code, 200, reply.text)
        body = reply.json()
        clock = body["clock"]
        self.assertEqual(tuple(clock), PUBLIC)
        self.assertEqual(
            (clock["trackId"], clock["position"], clock["anchor"], clock["paused"]), (one["id"], 0.0, T + 1500, False)
        )
        address = r"^/api/v1/services/rooms/%s/music/tracks/%s/audio\?grant=\d+\.[A-Za-z0-9_-]{43}$"
        self.assertRegex(clock["url"], address % (ROOM, one["id"]))
        self.assertEqual(clock["next"]["trackId"], two["id"])
        self.assertRegex(clock["next"]["url"], address % (ROOM, two["id"]))
        self.assertEqual((await self.client.get(clock["url"])).status_code, 200)
        self.assertEqual((await self.client.get(clock["next"]["url"])).status_code, 200)
        # Прежние поля на месте и того же вида: прежний клиент новых часов не замечает.
        former = ["roomId", "enabled", "paused", "position", "revision", "status", "error", "participantId"]
        former += ["repeat", "previous", "queue"]
        self.assertEqual(sorted(body), sorted(former + ["clock"]))
        self.assertEqual((body["paused"], body["position"], body["status"]), (False, 0.0, "connecting"))
        self.assertEqual(
            sorted(body["queue"][0]), ["addedBy", "artist", "cover", "duration", "id", "source", "title"]
        )
        # Служебное наружу не уходит: ни эпоха, ни имя файла воспроизведения.
        for secret in ('"epoch"', '"playback"', ".flac"):
            self.assertNotIn(secret, reply.text)
        # Ответ команды несёт те же часы и тот же адрес, что опрос: клиент не мечется между ними.
        command = await self.client.post(
            STATE + "/commands",
            headers=self.headers(HOST),
            json={"commandId": str(uuid.uuid4()), "action": "repeat", "enabled": True},
        )
        self.assertEqual(command.json()["clock"], clock)

    async def test_a_track_without_a_playback_file_keeps_the_clock_but_has_no_address(self):
        self.music.prepare = unprepared
        (one,) = await self.queue("One")
        self.music.prepare = prepared
        (two,) = await self.queue("Two")
        clock = (await self.client.get(STATE, headers=self.headers(GUEST))).json()["clock"]
        # Живая дорожка: адреса нет, остальное заполнено; следующий трек с файлом подгружается заранее.
        self.assertIsNone(clock["url"])
        self.assertEqual(
            (clock["trackId"], clock["position"], clock["anchor"], clock["paused"]), (one["id"], 0.0, T + 1500, False)
        )
        self.assertEqual(clock["next"]["trackId"], two["id"])
        self.assertIsNotNone(clock["next"]["url"])
        # И наоборот: у следующего файла нет — `next` пуст.
        with at(T + 5000):
            await self.send("skip")
        self.music.prepare = unprepared
        await self.queue("Three", moment=T + 6000)
        clock = (await self.client.get(STATE, headers=self.headers(GUEST))).json()["clock"]
        self.assertIsNotNone(clock["url"])
        self.assertIsNone(clock["next"])

    async def test_without_a_secret_the_clock_has_no_address(self):
        """Ключа пропусков нет (служба без секрета): адрес не строится, часы остаются — живая дорожка."""
        (one,) = await self.queue("One")
        await self.queue("Two")
        self.app.state.music_key = None
        reply = await self.client.get(STATE, headers=self.headers(GUEST))
        self.assertEqual(reply.status_code, 200, reply.text)
        clock = reply.json()["clock"]
        self.assertEqual((clock["trackId"], clock["url"], clock["next"]), (one["id"], None, None))
        # Стор без подписи (тесты, инструменты) — то же самое.
        self.store.sign = None
        self.assertIsNone(self.store.public(ROOM)["clock"]["url"])

    async def test_the_address_goes_only_to_those_the_core_lets_in(self):
        await self.queue("One")
        stranger = await self.client.get(STATE, headers={"Authorization": f"Bearer {uuid.uuid4()}.secret"})
        self.assertEqual(stranger.status_code, 403)
        self.assertNotIn("grant=", stranger.text)
        self.guest_status = "LEFT"
        gone = await self.client.get(STATE + "?after=0&wait=5", headers=self.headers(GUEST))
        self.assertEqual(gone.status_code, 403)
        self.assertNotIn("grant=", gone.text)

    async def test_a_new_hour_changes_the_address_but_not_the_state(self):
        """Адрес меняется раз в час вместе со сроком пропуска — это не изменение состояния: ревизия та же,
        ждущих никто не будит, трек у слушателя не перезагружается (клиент сверяет `trackId`)."""
        await self.queue("One")
        hour = 3_600_000
        moment = (now() // hour + 1) * hour - 50
        with patch("cord_services.app.now", return_value=moment):
            first = (await self.client.get(STATE, headers=self.headers())).json()
            same = (await self.client.get(STATE, headers=self.headers())).json()
        self.assertEqual(first["clock"]["url"], same["clock"]["url"])
        started = time.monotonic()
        with patch("cord_services.app.now", return_value=moment + 100):
            later = (
                await self.client.get(f"{STATE}?after={first['revision']}&wait=0.3", headers=self.headers())
            ).json()
        self.assertGreaterEqual(time.monotonic() - started, 0.25)
        self.assertNotEqual(later["clock"]["url"], first["clock"]["url"])
        self.assertEqual(later["revision"], first["revision"])
        self.assertEqual(
            {key: later["clock"][key] for key in ("trackId", "position", "anchor", "paused")},
            {key: first["clock"][key] for key in ("trackId", "position", "anchor", "paused")},
        )
        self.assertEqual(self.store.get(ROOM)["revision"], first["revision"])


class LongPollTests(Fixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.music.prepare = prepared
        await self.music.enable(ROOM, str(uuid.uuid4()))
        await self.music.enqueue(ROOM, track(self.store, "One") | {"duration": 300.0})

    def poll(self, after, wait, member=HOST):
        return self.client.get(f"{STATE}?after={after}&wait={wait}", headers=self.headers(member))

    async def test_long_poll_returns_as_soon_as_the_state_changes(self):
        revision = self.store.get(ROOM)["revision"]
        started = time.monotonic()
        waiting = asyncio.create_task(self.poll(revision, 5))
        await asyncio.sleep(0.1)
        self.assertFalse(waiting.done())
        await self.music.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"})
        reply = await asyncio.wait_for(waiting, 2)
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertGreater(reply.json()["revision"], revision)
        self.assertIs(reply.json()["clock"]["paused"], True)
        self.assertEqual(reply.headers["cache-control"], "no-store")

    async def test_long_poll_wakes_every_waiter_of_the_room(self):
        revision = self.store.get(ROOM)["revision"]
        waiting = [asyncio.create_task(self.poll(revision, 5, member)) for member in (HOST, GUEST, HOST)]
        await asyncio.sleep(0.1)
        await self.music.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": 30})
        replies = await asyncio.wait_for(asyncio.gather(*waiting), 2)
        self.assertEqual([reply.json()["clock"]["position"] for reply in replies], [30.0] * 3)
        self.assertEqual(self.store.waiters, {})

    async def test_long_poll_times_out_with_the_same_state(self):
        revision = self.store.get(ROOM)["revision"]
        started = time.monotonic()
        reply = await self.poll(revision, 0.3)
        spent = time.monotonic() - started
        self.assertTrue(0.25 <= spent < 1, spent)
        self.assertEqual(reply.json()["revision"], revision)
        # Никто не ждёт — записи о ждущих не остаётся.
        self.assertEqual(self.store.waiters, {})
        # Без параметров — как раньше, сразу; и с одним `after` без `wait` — тоже.
        for url in (STATE, f"{STATE}?after={revision}", f"{STATE}?wait=5"):
            started = time.monotonic()
            reply = await self.client.get(url, headers=self.headers())
            self.assertLess(time.monotonic() - started, 1)
            self.assertEqual(reply.json()["revision"], revision)

    async def test_long_poll_answers_at_once_when_the_revision_is_another(self):
        """Клиент отстал — ответ сразу. Ревизия клиента больше нашей (запись о комнате забыта и начата
        заново) — тоже сразу: иначе он ждал бы, пока счёт не дорастёт до его числа."""
        revision = self.store.get(ROOM)["revision"]
        for after in (revision - 1, 0, revision + 100):
            started = time.monotonic()
            reply = await self.poll(after, 5)
            self.assertLess(time.monotonic() - started, 1)
            self.assertEqual(reply.json()["revision"], revision)
        self.assertEqual(self.store.waiters, {})

    async def test_long_poll_wait_is_capped(self):
        self.assertEqual(playback.WAIT_MAX, 20.0)
        revision = self.store.get(ROOM)["revision"]
        with patch("cord_services.playback.WAIT_MAX", 0.2):
            started = time.monotonic()
            reply = await self.poll(revision, 999)
            self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(reply.json()["revision"], revision)

    async def test_long_poll_refuses_nonsense(self):
        for query in ("after=x&wait=1", "after=1&wait=nan", "after=1&wait=inf", "after=1&wait=-1", "after=-1&wait=1"):
            reply = await self.client.get(f"{STATE}?{query}", headers=self.headers())
            self.assertEqual(reply.status_code, 422, query)

    async def test_position_reports_do_not_wake_the_waiters(self):
        state = self.store.get(ROOM)
        revision = state["revision"]
        started = time.monotonic()
        waiting = asyncio.create_task(self.store.changed(ROOM, revision, 0.3))
        await asyncio.sleep(0.05)
        state["position"] = 12.0
        self.store.save(state, changed=False)
        await waiting
        self.assertGreaterEqual(time.monotonic() - started, 0.25)
        self.assertEqual(self.store.get(ROOM)["revision"], revision)

    async def test_a_cancelled_waiter_leaves_nothing_behind(self):
        """Клиент ушёл или служба останавливается: ожидание снимается и за собой ничего не держит."""
        revision = self.store.get(ROOM)["revision"]
        waiting = asyncio.create_task(self.store.changed(ROOM, revision, 30))
        await asyncio.sleep(0.05)
        self.assertIn(ROOM, self.store.waiters)
        waiting.cancel()
        await asyncio.gather(waiting, return_exceptions=True)
        self.assertTrue(waiting.cancelled())
        self.assertEqual(self.store.waiters, {})

    async def test_a_forgotten_room_lets_its_waiters_go(self):
        revision = self.store.get(ROOM)["revision"]
        waiting = asyncio.create_task(self.store.changed(ROOM, revision, 5))
        await asyncio.sleep(0.05)
        self.store.forget(ROOM)
        await asyncio.wait_for(waiting, 1)
        self.assertEqual(self.store.waiters, {})


class PublisherClockTests(Fixture):
    async def test_a_restarted_publisher_starts_where_the_clock_is(self):
        """Издатель упал и поднят заново: он встаёт на место по общим часам, а не на своё последнее.

        ЗАЧЕМ ТЕСТ. Слушатели с файлом играют по часам и обрыва издателя не замечают. Вернись он на
        место своего последнего отчёта — отстал бы от них, а его `finished` опоздал бы, и локальные
        слушатели ждали бы у конца трека.
        """
        self.bot_present = True
        self.music.prepare = prepared
        one = track(self.store, "One") | {"duration": 300.0}
        await self.music.enqueue(ROOM, one)
        state = self.store.get(ROOM)
        state.update(
            enabled=True,
            paused=False,
            status="playing",
            admission={"roomId": ROOM, "participantId": BOT, "credential": "bot.secret"},
        )
        self.store.save(state)
        plays = []
        instances = []

        class FakePublisher:
            def __init__(self):
                self.connected = True
                self.events = asyncio.Queue()
                instances.append(self)

            @classmethod
            async def start(cls, url, token, name="Музыка"):
                return cls()

            async def play(self, path, position, epoch):
                plays.append((Path(path).name, position, epoch, now()))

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
                return {"token": "test"}
            if path == f"/api/v1/rooms/{ROOM}":
                headers = {"authorization": "Bearer " + credential}
                return self.respond(httpx.Request("GET", "http://core.test" + path, headers=headers)).json()
            raise AssertionError(path)

        self.core.request = AsyncMock(side_effect=core_request)
        self.core.command = AsyncMock(return_value={})
        player = Music(self.store, self.core, "http://rtc.test")

        async def played(count):
            for _ in range(300):
                if len(plays) >= count:
                    return plays[count - 1]
                await asyncio.sleep(0.01)
            self.fail(f"Издателю так и не отправили play №{count}: {plays}")

        with (
            patch("cord_services.music.Publisher", FakePublisher),
            patch("cord_services.music.RECONNECT_DELAYS", (0.01, 0.01)),
        ):
            # Место задаёт команда — как у людей, а не запись в состояние.
            await player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": 12.5})
            epoch = self.store.get(ROOM)["epoch"]
            task = asyncio.create_task(player.run(ROOM))
            try:
                name, position, sent_epoch, _ = await played(1)
                self.assertEqual((name, sent_epoch), (one["file"], epoch))
                self.assertTrue(12.5 <= position < 14, position)
                # Трек идёт уже двадцать секунд (часы — стенные), издатель успел отчитаться лишь о 0,4 с.
                state = self.store.get(ROOM)
                state["clock"]["anchor"] -= 20_000
                self.store.save(state, changed=False)
                await instances[0].events.put({"event": "position", "epoch": epoch, "value": 0.4})
                await asyncio.sleep(0.05)
                self.assertAlmostEqual(self.store.get(ROOM)["position"], 0.4, places=3)
                clock = self.store.get(ROOM)["clock"]
                self.assertEqual((clock["position"], clock["epoch"]), (12.5, epoch))
                await instances[0].events.put({"event": "closed", "message": "ICE failed"})
                name, position, sent_epoch, moment = await played(2)
                self.assertEqual((name, sent_epoch, len(instances)), (one["file"], epoch, 2))
                self.assertGreaterEqual(position, 12.5)
                self.assertLess(abs(position - playback.expected(clock, moment)), 0.5)
                self.assertGreater(position, 30)
                # Часы обрыва не заметили: эпоха и `anchor` те же, слушатели с файлом играют дальше.
                self.assertEqual(self.store.get(ROOM)["clock"], clock)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_a_publisher_started_after_the_end_asks_for_the_end(self):
        """Службу или издателя не было дольше, чем длился остаток трека: старт с конца — издатель сразу
        ответит `finished`, и очередь пойдёт дальше."""
        self.music.prepare = prepared
        with at(T):
            await self.music.enqueue(ROOM, track(self.store, "One") | {"duration": 300.0})
        state = self.store.get(ROOM)
        self.assertEqual(playback.resume_at(state, T + 1500 + 299_000), 299.0)
        self.assertEqual(playback.resume_at(state, T + 1500 + 3_600_000), 300.0)


if __name__ == "__main__":
    unittest.main()
