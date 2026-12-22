"""
Общие часы музыки (план «музыка по общим часам», задача 4): блок `clock` в состоянии говорит слушателю,
какое место трека звучит в какой момент по часам службы, — и по нему же стартует издатель.

Часы привязаны к эпохе: всё, что меняет воспроизведение, уже двигает эпоху, а `Store.save` на новой
эпохе ставит новые часы — `anchor` на `LEAD_MS` вперёд (на паузе — на `PAUSE_LEAD_MS`), чтобы все успели
получить состояние и начали или остановились одновременно. Правки очереди эпоху не двигают и часы не
трогают. Клиент узнаёт о смене состояния долгим опросом; смена адреса с пропуском раз в час состоянием
не считается.

Издатель идёт по часам на `PUBLISHER_LEAD_MS` вперёд — столько его звук идёт до уха слушателя живой
дорожки — и на свежей команде стартует за столько же до `anchor` (итоговый обзор ветки, C1 и C2). Пока
бот входит в комнату, часов нет.
"""

import asyncio
import contextlib
import json
import os
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException

from test_services import BOT, Fixture, GUEST, HOST, ROOM, track
from cord_services import keys
from cord_services import music as music_module
from cord_services import playback
from cord_services.metrics import render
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


def cue(anchor):
    """Когда издатель получает `play` свежей команды: за `PUBLISHER_LEAD_MS` до `anchor`. Фора — замер, а не
    договорённость (подстроено по зонду 07.12.2026), поэтому тесты считают от константы, а не от числа."""
    return anchor - playback.PUBLISHER_LEAD_MS


async def prepared(source, files, duration, incoming):
    """Вместо ffmpeg: файл воспроизведения есть сразу — тесты часов не про кодирование."""
    name = f"{uuid.uuid4()}.flac"
    (files / name).write_bytes(b"fLaC" + bytes(64))
    return name


async def unprepared(source, files, duration, incoming):
    return None


class ClockMath(unittest.TestCase):
    def test_the_constants_are_the_agreed_ones(self):
        """`LEAD_MS` и срок опроса — договорённость. Фора издателя — замер пути живой дорожки (подстроено по
        зонду 07.12.2026) и в тестах не закреплена; пауза — на ту же фору; фора длиннее буфера слушателя (0,6 с)
        и короче `LEAD_MS`, иначе свежая команда дошла бы до издателя позже его старта."""
        self.assertEqual(
            (playback.LEAD_MS, playback.PAUSE_LEAD_MS, playback.WAIT_MAX),
            (1500, playback.PUBLISHER_LEAD_MS, 20.0),
        )
        # Перемотка и «играть» у того же трека — секунда, но не короче форы издателя.
        self.assertEqual(playback.SAME_TRACK_LEAD_MS, 1000)
        self.assertLess(playback.PUBLISHER_LEAD_MS, playback.SAME_TRACK_LEAD_MS)
        self.assertTrue(600 < playback.PUBLISHER_LEAD_MS < playback.LEAD_MS, playback.PUBLISHER_LEAD_MS)

    def test_the_alignment_limits_are_the_agreed_ones(self):
        """Издателя возвращают к часам при отставании больше 0,5 с и не чаще раза в 5 с; отставший отчёт
        в счёт, только если пришёл через 0,3 с после предыдущего."""
        self.assertEqual((music_module.ALIGN_DRIFT, music_module.ALIGN_EVERY_MS), (0.5, 5000))
        self.assertEqual((music_module.ALIGN_REPORTS, music_module.ALIGN_SETTLE_MS), (2, 2000))
        self.assertEqual(music_module.ALIGN_GAP_MS, 300)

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
            {"trackId": "a", "position": 7.0, "anchor": T + playback.PAUSE_LEAD_MS, "paused": True, "epoch": 3},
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
            # Цикл воспроизведения здесь не идёт (`Fixture`): вход бота в комнату — его шаг, сказанный вслух.
            self.music.entered(ROOM)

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
        self.assertEqual((self.clock()["position"], self.clock()["anchor"]), (30.0, T + 61_000))
        self.assertEqual(self.clock()["epoch"], self.store.get(ROOM)["epoch"])

    async def test_pause_stops_everyone_at_one_place(self):
        await self.queue("One")
        start = T + 60_000
        with at(start):
            await self.send("seek", position=30)
        # Играет 10 с после `anchor`; пауза по расписанию — через `PAUSE_LEAD_MS`, и место — на этот момент:
        # туда же успеет дойти живая дорожка, издатель которой идёт по часам на столько же вперёд.
        with at(start + 1000 + 10_000):
            public = await self.send("pause")
        clock = self.clock()
        place = 40 + playback.PAUSE_LEAD_MS / 1000
        self.assertIs(clock["paused"], True)
        self.assertAlmostEqual(clock["position"], place, places=6)
        self.assertEqual(clock["anchor"], start + 11_000 + playback.PAUSE_LEAD_MS)
        self.assertAlmostEqual(self.store.get(ROOM)["position"], place, places=6)
        self.assertAlmostEqual(public["position"], place, places=6)
        self.assertIs(public["paused"], True)

    async def test_play_resumes_from_the_paused_place(self):
        await self.queue("One")
        start = T + 60_000
        with at(start):
            await self.send("seek", position=30)
        with at(start + 11_000):
            await self.send("pause")
        # Отчёт издателя, догнавший паузу, часам не указ: место паузы — по часам.
        state = self.store.get(ROOM)
        state["position"] = 41.7
        self.store.save(state, changed=False)
        resumed = start + 500_000
        with at(resumed):
            await self.send("play")
        clock = self.clock()
        self.assertAlmostEqual(clock["position"], 40 + playback.PAUSE_LEAD_MS / 1000, places=6)
        self.assertEqual((clock["anchor"], clock["paused"]), (resumed + 1000, False))

    async def test_a_pause_before_the_anchor_does_not_rewind(self):
        """Пауза, пока все ещё стоят на `position` и ждут `anchor`: место — то же, а не раньше."""
        await self.queue("One")
        with at(T + 60_000):
            await self.send("seek", position=30)
        with at(T + 60_200):
            await self.send("pause")
        self.assertEqual(
            (self.clock()["position"], self.clock()["anchor"]), (30.0, T + 60_200 + playback.PAUSE_LEAD_MS)
        )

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
        self.assertEqual(
            (clock["position"], clock["anchor"], clock["paused"]), (0.0, T + 20_000 + playback.PAUSE_LEAD_MS, True)
        )

    async def test_queue_edits_do_not_touch_the_clock(self):
        one, two, three = await self.queue("One", "Two", "Three")
        before = self.clock()
        # Издатель отчитался о месте: правки очереди его не переписывают (ни часами, ни нулём).
        state = self.store.get(ROOM)
        state["position"] = 7.25
        self.store.save(state, changed=False)
        with at(T + 30_000):
            await self.send("move", trackId=three["id"], index=1)
            await self.send("shuffle")
            await self.send("repeat", enabled=True)
            await self.send("next", trackId=two["id"])
            await self.send("remove", trackId=two["id"])
            await self.music.enqueue(ROOM, self.song("Four"))
            public = await self.send("clear")
        self.assertEqual(self.clock(), before)
        self.assertEqual((self.store.get(ROOM)["position"], public["position"]), (7.25, 7.25))
        self.assertEqual([t["id"] for t in self.store.get(ROOM)["queue"]], [one["id"]])

    async def test_a_second_play_while_playing_changes_nothing(self):
        """Двое нажали «играть» разом: вторая команда не начинает трек заново — ни эпоха, ни часы,
        ни место не двигаются, издатель ничего не узнаёт; ответ — нынешнее состояние."""
        await self.queue("One")
        with at(T + 60_000):
            await self.send("seek", position=30)
        state = self.store.get(ROOM)
        state.update(position=37.5, status="playing")
        self.store.save(state, changed=False)
        before = self.store.get(ROOM)
        command = str(uuid.uuid4())
        with at(T + 70_000):
            public = await self.music.command(ROOM, {"commandId": command, "action": "play"})
            again = await self.music.command(ROOM, {"commandId": command, "action": "play"})
        after = self.store.get(ROOM)
        self.assertEqual(after, before)
        self.assertEqual(
            (after["epoch"], after["revision"], after["position"]), (before["epoch"], before["revision"], 37.5)
        )
        self.assertEqual(public, self.store.public(ROOM))
        self.assertEqual(again, public)
        self.assertEqual((public["clock"]["position"], public["clock"]["anchor"]), (30.0, T + 61_000))
        # Номер команды запомнен, как у любой другой: тот же номер с другим действием — отказ.
        with self.assertRaises(HTTPException) as refusal:
            await self.music.command(ROOM, {"commandId": command, "action": "pause"})
        self.assertEqual(refusal.exception.status_code, 409)
        # С паузы «играть» работает как прежде.
        with at(T + 80_000):
            await self.send("pause")
        with at(T + 90_000):
            await self.send("play")
        clock = self.clock()
        self.assertEqual((clock["paused"], clock["anchor"]), (False, T + 91_000))
        self.assertGreater(clock["epoch"], before["epoch"])

    async def test_a_second_play_still_kicks_music_that_is_not_well(self):
        """«Играть» при музыке не на паузе — пустая команда, только пока всё хорошо. Стоит ошибка или
        издатель не играет (входит, голодает, переподключается) — человек жмёт её, чтобы музыка пошла:
        команда, как прежде, снимает ошибку и начинает новую эпоху — издатель стартует заново."""
        await self.queue("One")
        with at(T + 60_000):
            await self.send("seek", position=30)
        moment = T + 70_000
        for trouble in (
            {"status": "playing", "error": "Не удалось воспроизвести трек"},
            {"status": "starved"},
            {"status": "reconnecting"},
            {"status": "connecting"},
        ):
            moment += 10_000
            state = self.store.get(ROOM)
            state.update({"error": None, **trouble})
            self.store.save(state)
            before = self.store.get(ROOM)
            with at(moment):
                public = await self.send("play")
            after = self.store.get(ROOM)
            self.assertEqual(after["epoch"], before["epoch"] + 1, trouble)
            self.assertIsNone(public["error"], trouble)
            # Место — по общим часам, новые часы — от него: слушатели с файлом идут дальше с того же места.
            place = playback.settle(before, moment)
            self.assertEqual((public["clock"]["position"], public["clock"]["anchor"]), (place, moment + 1000), trouble)
            self.assertIs(public["paused"], False)
        self.assertGreater(place, 60)

    async def test_finished_gives_the_next_track_an_anchor_at_the_end_of_the_previous(self):
        """Естественный переход (`finished`): издатель идёт на `PUBLISHER_LEAD_MS` впереди часов и сообщает о
        конце за столько же до того, как слушатели файла дойдут до конца, — `anchor` следующего трека через
        `PUBLISHER_LEAD_MS` совпадает с концом прежнего у них (следующий трек у них предзагружен), а издатель
        получает `play` сразу. Ручные команды — по-прежнему через `LEAD_MS`."""
        one, two = await self.queue("One", "Two")
        ended = T + 300_000
        with at(ended):
            self.music.finished(self.store.get(ROOM))
        clock = self.clock()
        self.assertEqual(
            (clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, ended + playback.PUBLISHER_LEAD_MS)
        )
        # Повтор с одним треком: тот же трек, но часы и эпоха новые — он начинается заново, тоже без паузы.
        with at(ended + 1000):
            await self.send("repeat", enabled=True)
        epoch = self.clock()["epoch"]
        again = ended + 600_000
        with at(again):
            self.music.finished(self.store.get(ROOM))
        clock = self.clock()
        self.assertEqual(
            (clock["trackId"], clock["position"], clock["anchor"]), (two["id"], 0.0, again + playback.PUBLISHER_LEAD_MS)
        )
        self.assertGreater(clock["epoch"], epoch)
        # Ручной переход — через `LEAD_MS`: слушателям файла нужно забрать состояние и, может быть, загрузить трек.
        with at(again + 10_000):
            await self.send("skip")
        self.assertEqual(self.clock()["anchor"], again + 11_500)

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
        # Включили снова: пока бот входит, часов нет; вошёл — часы от момента входа.
        with at(T + 4000):
            public = await self.music.enable(ROOM, str(uuid.uuid4()))
        self.assertIsNone(public["clock"])
        with at(T + 6000):
            self.music.entered(ROOM)
        clock = self.store.public(ROOM)["clock"]
        self.assertEqual((clock["trackId"], clock["anchor"]), (two["id"], T + 7500))

    async def test_a_restarted_service_resumes_from_the_saved_place_once_the_bot_is_in(self):
        """Перезапуск службы (`Music.resume`): бот выходит и входит снова. Пока он входит, часов нет —
        живая дорожка молчит, и слушателям с файлом незачем уходить вперёд; вошёл — новая эпоха с места,
        где музыку оставил издатель (его последний отчёт), `anchor` — после входа. Раньше часы шли как
        шли, и живая дорожка теряла и простой службы, и вход бота."""
        (one,) = await self.queue("One")
        state = self.store.get(ROOM)
        state["position"] = 42.0
        self.store.save(state, changed=False)
        epoch = state["epoch"]
        # Служба остановилась (`run` ушёл с флажком «вернуть»): бота во встрече нет.
        state = self.store.get(ROOM)
        state.update(admission=None, participantId=None, status="disabled")
        self.store.save(state)
        with at(T + 90_000):
            await self.music.resume(ROOM)
        public = self.store.public(ROOM)
        self.assertEqual((public["enabled"], public["status"], public["clock"]), (True, "connecting", None))
        with at(T + 93_000):
            self.music.entered(ROOM)
        clock = self.clock()
        self.assertEqual(
            (clock["trackId"], clock["position"], clock["anchor"], clock["paused"]), (one["id"], 42.0, T + 94_500, False)
        )
        self.assertEqual(self.store.get(ROOM)["epoch"], epoch + 1)

    async def test_a_paused_room_keeps_its_clock_through_the_bot_entering(self):
        """На паузе ждать некого: вошёл бот — часы те же, эпоха та же."""
        await self.queue("One")
        with at(T + 10_000):
            await self.send("pause")
        before, epoch = self.clock(), self.store.get(ROOM)["epoch"]
        state = self.store.get(ROOM)
        state.update(admission=None, participantId=None)
        self.store.save(state)
        with at(T + 90_000):
            await self.music.resume(ROOM)
        self.assertIsNone(self.store.public(ROOM)["clock"])
        self.assertTrue(self.store.public(ROOM)["paused"])
        with at(T + 93_000):
            self.music.entered(ROOM)
        self.assertEqual((self.clock(), self.store.get(ROOM)["epoch"]), (before, epoch))
        self.assertEqual(self.store.public(ROOM)["clock"]["paused"], True)

    async def test_commands_while_the_bot_enters_keep_the_place(self):
        """Пока бот входит, музыка не идёт ни у кого: пауза и «играть» берут сохранённое место, а не часы,
        которые никто не слышал."""
        await self.queue("One")
        with at(T + 30_000):
            await self.send("seek", position=20)
        state = self.store.get(ROOM)
        state.update(admission=None, participantId=None)
        self.store.save(state)
        with at(T + 90_000):
            await self.music.resume(ROOM)
        with at(T + 95_000):
            await self.send("pause")
        self.assertEqual(self.store.get(ROOM)["position"], 20.0)
        with at(T + 99_000):
            await self.send("play")
        self.assertEqual(self.store.get(ROOM)["position"], 20.0)
        self.assertIsNone(self.store.public(ROOM)["clock"])
        with at(T + 100_000):
            self.music.entered(ROOM)
        clock = self.clock()
        self.assertEqual((clock["position"], clock["anchor"], clock["paused"]), (20.0, T + 101_500, False))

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
        self.assertEqual(playback.resume_at(again.get(ROOM), T + 61_000 + 60_000), 90.0)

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
        self.assertEqual((body["paused"], body["position"], body["status"]), (False, 0.0, "idle"))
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


# Тесты долгого опроса идут на настоящем времени, а машина бывает занята: «сразу» — это заметно раньше
# срока ожидания (`WAIT`), а не «быстрее секунды».
WAIT = 10
PROMPT = WAIT / 2


class LongPollTests(Fixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.music.prepare = prepared
        await self.music.enable(ROOM, str(uuid.uuid4()))
        self.music.entered(ROOM)
        await self.music.enqueue(ROOM, track(self.store, "One") | {"duration": 300.0})

    def poll(self, after, wait, member=HOST):
        return self.client.get(f"{STATE}?after={after}&wait={wait}", headers=self.headers(member))

    async def test_long_poll_returns_as_soon_as_the_state_changes(self):
        revision = self.store.get(ROOM)["revision"]
        started = time.monotonic()
        waiting = asyncio.create_task(self.poll(revision, WAIT))
        await asyncio.sleep(0.1)
        self.assertFalse(waiting.done())
        await self.music.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"})
        reply = await asyncio.wait_for(waiting, WAIT)
        self.assertLess(time.monotonic() - started, PROMPT)
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertGreater(reply.json()["revision"], revision)
        self.assertIs(reply.json()["clock"]["paused"], True)
        self.assertEqual(reply.headers["cache-control"], "no-store")

    async def test_long_poll_wakes_every_waiter_of_the_room(self):
        revision = self.store.get(ROOM)["revision"]
        started = time.monotonic()
        waiting = [asyncio.create_task(self.poll(revision, WAIT, member)) for member in (HOST, GUEST, HOST)]
        await asyncio.sleep(0.1)
        await self.music.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": 30})
        replies = await asyncio.wait_for(asyncio.gather(*waiting), WAIT)
        self.assertLess(time.monotonic() - started, PROMPT)
        self.assertEqual([reply.json()["clock"]["position"] for reply in replies], [30.0] * 3)
        self.assertEqual(self.store.waiters, {})

    async def test_long_poll_times_out_with_the_same_state(self):
        revision = self.store.get(ROOM)["revision"]
        started = time.monotonic()
        reply = await self.poll(revision, 0.3)
        spent = time.monotonic() - started
        self.assertTrue(0.25 <= spent < PROMPT, spent)
        self.assertEqual(reply.json()["revision"], revision)
        # Никто не ждёт — записи о ждущих не остаётся.
        self.assertEqual(self.store.waiters, {})
        # Без параметров — как раньше, сразу; и с одним `after` без `wait` — тоже.
        for url in (STATE, f"{STATE}?after={revision}", f"{STATE}?wait={WAIT}"):
            started = time.monotonic()
            reply = await self.client.get(url, headers=self.headers())
            self.assertLess(time.monotonic() - started, PROMPT)
            self.assertEqual(reply.json()["revision"], revision)

    async def test_long_poll_answers_at_once_when_the_revision_is_another(self):
        """Клиент отстал — ответ сразу. Ревизия клиента больше нашей (запись о комнате забыта и начата
        заново) — тоже сразу: иначе он ждал бы, пока счёт не дорастёт до его числа."""
        revision = self.store.get(ROOM)["revision"]
        for after in (revision - 1, 0, revision + 100):
            started = time.monotonic()
            reply = await self.poll(after, WAIT)
            self.assertLess(time.monotonic() - started, PROMPT)
            self.assertEqual(reply.json()["revision"], revision)
        self.assertEqual(self.store.waiters, {})

    async def test_long_poll_wait_is_capped(self):
        self.assertEqual(playback.WAIT_MAX, 20.0)
        revision = self.store.get(ROOM)["revision"]
        with patch("cord_services.playback.WAIT_MAX", 0.2):
            started = time.monotonic()
            reply = await self.poll(revision, 999)
            self.assertLess(time.monotonic() - started, PROMPT)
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
        started = time.monotonic()
        waiting = asyncio.create_task(self.store.changed(ROOM, revision, WAIT))
        await asyncio.sleep(0.05)
        self.store.forget(ROOM)
        await asyncio.wait_for(waiting, WAIT)
        self.assertLess(time.monotonic() - started, PROMPT)
        self.assertEqual(self.store.waiters, {})


class Ticker:
    """Часы службы, которые идут только по слову теста."""

    def __init__(self, moment):
        self.moment = moment

    def __call__(self):
        return self.moment


@contextlib.contextmanager
def ticking(moment):
    """Время службы стоит на `moment`, пока тест его не сдвинет (`ticker.moment = ...`): и в сторе, и в музыке."""
    ticker = Ticker(moment)
    with patch("cord_services.store.now", ticker), patch("cord_services.music.now", ticker):
        yield ticker


class Stage(Fixture):
    """Комната с играющей музыкой и подменным издателем: что ему отправили и когда."""

    @contextlib.asynccontextmanager
    async def stage(self, seek=None, url=None, room=None, enable=False, start=None, queue=True):
        """`url` — адрес SFU узла встречи в ответе ядра на `media/token`, `room` — добавка к снимку
        комнаты. `enable` — музыку включают, как люди (`Music.enable`), а не записью «уже играет»;
        `start` — что сделать перед стартом издателя по адресу (вход бота можно задержать); `queue` —
        ставить ли трек в очередь заранее.

        Без `enable` сцена отдаётся, когда бот уже вошёл в комнату: эпоха и часы те, по которым издатель
        будет играть."""
        self.bot_present = True
        self.music.prepare = prepared
        one = track(self.store, "One") | {"duration": 300.0}
        if queue:
            await self.music.enqueue(ROOM, one)
        if not enable:
            state = self.store.get(ROOM)
            state.update(
                enabled=True,
                paused=False,
                status="playing",
                admission={"roomId": ROOM, "participantId": BOT, "credential": "bot.secret"},
            )
            self.store.save(state)
        plays = []
        pauses = []
        instances = []
        # Ответ ядра на `media/token` (тест меняет в нём адрес узла), когда его просили, добавка к снимку
        # комнаты и подмены: что сделать перед ответом на токен и перед стартом издателя по адресу.
        ticket = {"token": "test"} | ({"url": url} if url else {})
        asked = []
        room = dict(room or {})
        hooks = SimpleNamespace(token=None, start=start)

        class FakePublisher:
            def __init__(self, url):
                self.connected = True
                self.events = asyncio.Queue()
                self.url = url
                self.plays = []
                instances.append(self)

            @classmethod
            async def start(cls, url, token, name="Музыка"):
                if hooks.start:
                    await hooks.start(url)
                return cls(url)

            # Момент — по часам службы: тест может держать их сам (`ticking`).
            async def play(self, path, position, epoch):
                self.plays.append(position)
                plays.append((Path(path).name, position, epoch, music_module.now()))

            async def pause(self):
                pauses.append(music_module.now())

            async def event(self, timeout):
                try:
                    return await asyncio.wait_for(self.events.get(), timeout)
                except TimeoutError:
                    return None

            async def close(self):
                self.connected = False

        async def core_request(method, path, data=None, credential=None, headers=None):
            if path.endswith("/media/token"):
                asked.append(time.monotonic())
                if hooks.token:
                    await hooks.token()
                return dict(ticket)
            if path == f"/api/v1/rooms/{ROOM}":
                # Заголовок службы — как у настоящего `Core.request`: без него подменное ядро (`respond`)
                # падает, и снимок комнаты не доходит ни до сторожа, ни до `expected_end`.
                headers = {
                    "authorization": "Bearer " + credential,
                    "x-service-secret": keys.text("internal-test", keys.SERVICE),
                }
                request = httpx.Request("GET", "http://core.test" + path, headers=headers)
                return self.respond(request).json() | room
            if path == f"/internal/services/{ROOM}/music":
                # Место бота во встрече (`Music.enable`).
                return {"roomId": ROOM, "participantId": BOT, "credential": "bot.secret"}
            raise AssertionError(path)

        self.core.request = AsyncMock(side_effect=core_request)
        self.core.command = AsyncMock(return_value={})
        player = Music(self.store, self.core, "http://rtc.test")

        async def played(count):
            for _ in range(500):
                if len(plays) >= count:
                    return plays[count - 1]
                await asyncio.sleep(0.01)
            self.fail(f"Издателю так и не отправили play №{count}: {plays}")

        async def say(kind, **extra):
            """Событие издателя нынешней эпохи — и время службе его разобрать."""
            event = {"event": kind, "epoch": self.store.get(ROOM)["epoch"], **extra}
            await instances[-1].events.put(event)
            await asyncio.sleep(0.05)

        with (
            patch("cord_services.music.Publisher", FakePublisher),
            patch("cord_services.music.RECONNECT_DELAYS", (0.01, 0.01)),
        ):
            if seek is not None:
                # Место задаёт команда — как у людей, а не запись в состояние.
                await player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": seek})
            if enable:
                await player.enable(ROOM, str(uuid.uuid4()))
                task = player.tasks[ROOM]
            else:
                task = asyncio.create_task(player.run(ROOM))
                # Бот входит в комнату: до этого часов нет, после — новая эпоха с того же места.
                for _ in range(300):
                    if instances and not self.store.get(ROOM).get("entering"):
                        break
                    await asyncio.sleep(0.01)
            try:
                yield SimpleNamespace(
                    player=player,
                    plays=plays,
                    pauses=pauses,
                    instances=instances,
                    one=one,
                    played=played,
                    say=say,
                    ticket=ticket,
                    asked=asked,
                    room=room,
                    hooks=hooks,
                )
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    def due(self, moment):
        """Место, с которого издателю стартовать в `moment`: то, что часы покажут через `PUBLISHER_LEAD_MS` —
        столько идёт его звук до уха слушателя живой дорожки."""
        return playback.resume_at(self.store.get(ROOM), moment + playback.PUBLISHER_LEAD_MS)

    def started_by_the_clock(self, play):
        """`play` ушёл с места по часам на момент отправки; допуск — только на счёт времени, не на цикл."""
        _, position, _, moment = play
        self.assertLess(abs(position - self.due(moment)), 0.05, play)


class PublisherClockTests(Stage):
    async def test_a_fresh_command_starts_the_publisher_a_lead_ahead_of_the_clock(self):
        """Издатель получает `play` за `PUBLISHER_LEAD_MS` до `anchor` и с места, которое часы покажут через
        столько же: его звук идёт до уха слушателя живой дорожки примерно это время. Задержка цикла (десятки
        миллисекунд) прибавляется к месту, а не к отставанию."""
        async with self.stage(seek=12.5) as stage:
            epoch = self.store.get(ROOM)["epoch"]
            first = await stage.played(1)
            self.assertEqual((first[0], first[2]), (stage.one["file"], epoch))
            self.started_by_the_clock(first)
            # Не раньше места команды; запас сверху — на занятую машину, обычно это ≤ 0,1 с.
            self.assertTrue(12.5 <= first[1] < 13.5, first)
            await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": 100})
            second = await stage.played(2)
            self.started_by_the_clock(second)
            self.assertTrue(100 <= second[1] < 101, second)

    async def test_a_restarted_publisher_starts_where_the_clock_is(self):
        """Издатель упал и поднят заново: он встаёт на место по общим часам, а не на своё последнее.

        ЗАЧЕМ ТЕСТ. Слушатели с файлом играют по часам и обрыва издателя не замечают. Вернись он на
        место своего последнего отчёта — отстал бы от них, а его `finished` опоздал бы, и локальные
        слушатели ждали бы у конца трека. Фаза та же, что на свежей команде: место, которое часы
        покажут через `PUBLISHER_LEAD_MS`.
        """
        async with self.stage(seek=12.5) as stage:
            epoch = self.store.get(ROOM)["epoch"]
            first = await stage.played(1)
            self.started_by_the_clock(first)
            # Трек идёт уже двадцать секунд (часы — стенные), издатель успел отчитаться лишь о 0,4 с.
            state = self.store.get(ROOM)
            state["clock"]["anchor"] -= 20_000
            self.store.save(state, changed=False)
            await stage.say("position", value=0.4)
            self.assertAlmostEqual(self.store.get(ROOM)["position"], 0.4, places=3)
            clock = self.store.get(ROOM)["clock"]
            self.assertEqual((clock["position"], clock["epoch"]), (12.5, epoch))
            await stage.say("closed", message="ICE failed")
            second = await stage.played(2)
            self.assertEqual((second[0], second[2], len(stage.instances)), (stage.one["file"], epoch, 2))
            self.started_by_the_clock(second)
            # 12,5 с команды + 20 с хода (+ время самого теста): не 0,4 с отчёта и не 12,5 с.
            self.assertTrue(32.5 <= second[1] < 35, second)
            # Часы обрыва не заметили: эпоха и `anchor` те же, слушатели с файлом играют дальше.
            self.assertEqual(self.store.get(ROOM)["clock"], clock)

    async def test_a_publisher_started_after_the_end_asks_for_the_end(self):
        """Службу или издателя не было дольше, чем длился остаток трека: старт с конца — издатель сразу
        ответит `finished`, и очередь пойдёт дальше."""
        self.music.prepare = prepared
        with at(T):
            await self.music.enqueue(ROOM, track(self.store, "One") | {"duration": 300.0})
        state = self.store.get(ROOM)
        self.assertEqual(playback.resume_at(state, T + 1500 + 299_000), 299.0)
        self.assertEqual(playback.resume_at(state, T + 1500 + 3_600_000), 300.0)


class PhaseTests(Stage):
    """
    Фаза живой дорожки (итоговый обзор ветки, C1 и C2). Звук издателя доходит до уха слушателя живой
    дорожки примерно через `PUBLISHER_LEAD_MS` (запуск ffmpeg, сеть, буфер слушателя) — поэтому издатель
    идёт по часам на столько вперёд, а на свежей команде получает `play` за столько же до `anchor`: живая
    дорожка и файл звучат вместе. Пауза наступает у всех через `PAUSE_LEAD_MS` = `PUBLISHER_LEAD_MS` — там,
    куда издатель успел дойти, поэтому «играть» после неё ничего не повторяет. Пока бот входит в комнату,
    часов нет, а после входа трек начинается с того места, где стоял, — живая дорожка ничего не теряет.

    Время службы здесь стоит, пока тест его не сдвинет (`ticking`); издатель подменный и звучит в момент
    команды — его «отправленное» место считается от `play`.
    """

    async def quiet(self, stage, plays=0):
        """Издателю за это время не отправили нового `play`."""
        await asyncio.sleep(0.2)
        self.assertEqual(len(stage.plays), plays, stage.plays)

    async def appeared(self):
        """Часы снова есть в состоянии (бот вошёл) — их публичный вид."""
        for _ in range(300):
            clock = self.store.public(ROOM)["clock"]
            if clock is not None:
                return clock
            await asyncio.sleep(0.01)
        self.fail("часы так и не появились")

    async def test_a_fresh_command_reaches_the_publisher_a_lead_before_the_anchor(self):
        """(в) Свежая команда: издатель молчит до `anchor − PUBLISHER_LEAD_MS` и стартует с места команды."""
        with ticking(T) as clock:
            async with self.stage(seek=12.5) as stage:
                anchor = self.store.get(ROOM)["clock"]["anchor"]
                self.assertEqual(anchor, T + 1500)
                await self.quiet(stage)
                clock.moment = anchor - playback.PUBLISHER_LEAD_MS - 1
                await self.quiet(stage)
                clock.moment = anchor - playback.PUBLISHER_LEAD_MS
                first = await stage.played(1)
                self.assertEqual((first[0], first[1], first[3]), (stage.one["file"], 12.5, cue(T + 1500)))
                # Перемотка на минуте трека — то же правило. До своего момента издатель доигрывает прежнее
                # место, как и слушатели с файлом: паузы ему не шлют, тишины лишней нет.
                clock.moment = T + 60_000
                await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "seek", "position": 100})
                anchor = self.store.get(ROOM)["clock"]["anchor"]
                self.assertEqual(anchor, T + 61_000)
                await self.quiet(stage, 1)
                clock.moment = anchor - playback.PUBLISHER_LEAD_MS - 1
                await self.quiet(stage, 1)
                clock.moment = anchor - playback.PUBLISHER_LEAD_MS
                second = await stage.played(2)
                self.assertEqual((second[1], second[3]), (100.0, cue(T + 61_000)))
                self.assertEqual(stage.pauses, [])

    async def test_play_after_a_pause_repeats_nothing(self):
        """(а) «Пауза → играть»: живая дорожка продолжает с того, что издатель успел отправить, — не
        повторяет 1,2 с (так было: издатель шёл на `LEAD_MS` впереди часов, а место паузы бралось на
        `now + 200 мс`)."""
        with ticking(T) as clock:
            async with self.stage(seek=30) as stage:
                clock.moment = cue(T + 1500)
                first = await stage.played(1)
                # Десять секунд музыки — и пауза. Издатель получает её сразу.
                clock.moment = first[3] + 10_000
                await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"})
                for _ in range(300):
                    if stage.pauses:
                        break
                    await asyncio.sleep(0.01)
                self.assertEqual(stage.pauses, [clock.moment])
                # Последнее, что издатель отправил в комнату: место старта плюс десять секунд звука.
                sent = first[1] + (stage.pauses[0] - first[3]) / 1000
                paused = self.store.get(ROOM)["clock"]
                self.assertIs(paused["paused"], True)
                self.assertEqual(paused["anchor"], clock.moment + playback.PAUSE_LEAD_MS)
                self.assertAlmostEqual(paused["position"], sent, delta=0.1)
                # Через минуту — «играть»: издатель продолжает с того же места.
                clock.moment += 60_000
                await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "play"})
                anchor = self.store.get(ROOM)["clock"]["anchor"]
                await self.quiet(stage, 1)
                clock.moment = anchor - playback.PUBLISHER_LEAD_MS
                second = await stage.played(2)
                self.assertAlmostEqual(second[1], sent, delta=0.1)
                self.assertAlmostEqual(self.store.get(ROOM)["clock"]["position"], sent, delta=0.1)

    async def test_music_enabled_with_a_queue_starts_from_the_top_once_the_bot_is_in(self):
        """(б) Музыку включили с треком в очереди, бот входил три секунды. Раньше часы ставились при
        включении, и издатель «ради фазы» начинал с третьей секунды (при медленном входе — с середины
        трека или сразу `finished`). Теперь, пока бот входит, часов нет; вошёл — новая эпоха с того же
        места, `anchor` — после входа."""
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow(url):
            entered.set()
            await release.wait()

        with ticking(T) as clock:
            async with self.stage(enable=True, start=slow) as stage:
                await asyncio.wait_for(entered.wait(), 3)
                public = self.store.public(ROOM)
                self.assertEqual((public["enabled"], public["status"], public["clock"]), (True, "connecting", None))
                # Долгий опрос дождётся часов: их появление — смена состояния.
                waiting = asyncio.create_task(self.store.changed(ROOM, self.store.revision(ROOM), 5))
                await asyncio.sleep(0.05)
                self.assertFalse(waiting.done())
                clock.moment = T + 3000
                release.set()
                shown = await self.appeared()
                await asyncio.wait_for(waiting, 1)
                self.assertEqual(
                    (shown["trackId"], shown["position"], shown["anchor"], shown["paused"]),
                    (stage.one["id"], 0.0, T + 4500, False),
                )
                await self.quiet(stage)
                clock.moment = cue(T + 4500)
                first = await stage.played(1)
                self.assertEqual(
                    (first[0], first[1], first[2], first[3]),
                    (stage.one["file"], 0.0, self.store.get(ROOM)["epoch"], cue(T + 4500)),
                )

    async def test_a_track_queued_while_the_bot_enters_waits_for_it(self):
        """Музыку включили с пустой очередью и, пока бот входит, поставили трек: он тоже ждёт бота."""
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow(url):
            entered.set()
            await release.wait()

        with ticking(T) as clock:
            async with self.stage(enable=True, start=slow, queue=False) as stage:
                await asyncio.wait_for(entered.wait(), 3)
                clock.moment = T + 1000
                public = await self.music.enqueue(ROOM, stage.one)
                self.assertEqual((public["status"], public["clock"]), ("connecting", None))
                clock.moment = T + 5000
                release.set()
                shown = await self.appeared()
                self.assertEqual((shown["trackId"], shown["position"], shown["anchor"]), (stage.one["id"], 0.0, T + 6500))
                await self.quiet(stage)
                clock.moment = cue(T + 6500)
                first = await stage.played(1)
                self.assertEqual((first[1], first[3]), (0.0, cue(T + 6500)))

    async def test_the_next_track_follows_a_finished_one_without_a_pause(self):
        """Издатель доиграл трек (`finished`): следующий уходит ему сразу — в пределах шага цикла, часы службы
        стоят, — с начала, а `anchor` — момент `finished` плюс `PUBLISHER_LEAD_MS`. Пауза между треками у живой
        дорожки — только запуск ffmpeg, как до правок фазы (≈ 0,3 с), а не `PUBLISHER_LEAD_MS` свежей команды."""
        with ticking(T) as clock:
            async with self.stage(seek=290) as stage:
                two = track(self.store, "Two") | {"duration": 300.0}
                await self.music.enqueue(ROOM, two)
                clock.moment = cue(T + 1500)
                await stage.played(1)
                # Издатель отдал последний кадр — по его фазе за `PUBLISHER_LEAD_MS` до конца трека у слушателей
                # файла.
                clock.moment = cue(T + 1500 + 10_000)
                ended = clock.moment
                await stage.say("finished", value=300.0)
                await self.quiet(stage, 2)
                second = stage.plays[1]
                epoch = self.store.get(ROOM)["epoch"]
                self.assertEqual((second[0], second[1], second[2], second[3]), (two["file"], 0.0, epoch, ended))
                shown = self.store.get(ROOM)["clock"]
                anchor = ended + playback.PUBLISHER_LEAD_MS
                self.assertEqual((shown["trackId"], shown["position"], shown["anchor"]), (two["id"], 0.0, anchor))
                # Повтор одного трека — так же: тот же файл с начала, сразу.
                await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "repeat", "enabled": True})
                await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "clear"})
                clock.moment = ended + 300_000
                await stage.say("finished", value=300.0)
                await self.quiet(stage, 3)
                third = stage.plays[2]
                self.assertEqual((third[0], third[1], third[3]), (two["file"], 0.0, ended + 300_000))
                self.assertEqual(self.store.get(ROOM)["clock"]["anchor"], ended + 300_000 + playback.PUBLISHER_LEAD_MS)

    async def test_a_publisher_brought_back_mid_track_starts_a_lead_ahead_of_the_clock(self):
        """(г) Издатель упал посреди трека и поднят заново: с места, которое часы покажут через
        `PUBLISHER_LEAD_MS`, — сразу, без ожидания: `anchor` давно прошёл."""
        with ticking(T) as clock:
            async with self.stage(seek=12.5) as stage:
                clock.moment = cue(T + 1500)
                await stage.played(1)
                epoch, before = self.store.get(ROOM)["epoch"], self.store.get(ROOM)["clock"]
                clock.moment = T + 1500 + 40_000
                await stage.say("closed", message="ICE failed")
                second = await stage.played(2)
                self.assertEqual((second[2], second[3], len(stage.instances)), (epoch, T + 41_500, 2))
                self.assertAlmostEqual(second[1], 12.5 + 40 + playback.PUBLISHER_LEAD_MS / 1000, places=6)
                self.assertEqual(self.store.get(ROOM)["clock"], before)


class AlignTests(Stage):
    """Издатель отстал от общих часов (декодер молчал, машина замерла) — его возвращают на место по
    часам. Часы при этом не меняются: слушатели с файлом идут по ним и запинаться не должны.

    Выравнивание включается переключателем службы `CORD_MUSIC_ALIGN` — здесь он включён; по умолчанию
    выключено (`AlignSwitchTests`)."""

    def setUp(self):
        switch = patch.dict(os.environ, {"CORD_MUSIC_ALIGN": "1"})
        switch.start()
        self.addCleanup(switch.stop)
        # Окно после `play`, когда отчёты издателя не в счёт, и правило залпа — отдельными тестами; здесь
        # они мешают: события идут через 50 мс.
        for name in ("ALIGN_SETTLE_MS", "ALIGN_GAP_MS"):
            limit = patch(f"cord_services.music.{name}", 0)
            limit.start()
            self.addCleanup(limit.stop)

    async def test_a_stalled_decoder_is_brought_back_to_the_clock(self):
        async with self.stage(seek=12.5) as stage:
            epoch = self.store.get(ROOM)["epoch"]
            await stage.played(1)
            await stage.say("starved")
            self.assertEqual(self.store.get(ROOM)["status"], "starved")
            # Пять секунд тишины: декодер перезапущен самим издателем с его места — на 5 с позади часов.
            state = self.store.get(ROOM)
            state["clock"]["anchor"] -= 5000
            self.store.save(state, changed=False)
            clock = self.store.get(ROOM)["clock"]
            await stage.say("restart", value=12.9, message="декодер молчал 5 с")
            # Сам `restart` издателя не трогаем: его счёт попыток (три — и `failed`) должен дойти до конца,
            # если декодер так и не оживёт.
            self.assertEqual(len(stage.plays), 1)
            await stage.say("recovered", value=5.2)
            second = await stage.played(2)
            self.assertEqual((second[0], second[2]), (stage.one["file"], epoch))
            self.started_by_the_clock(second)
            # 12,5 с команды + 5 с тишины (+ время самого теста): живая дорожка догнала часы.
            self.assertTrue(17.5 <= second[1] < 20, second)
            # Часы те же — ни эпоха, ни `anchor`, ни место: подтянулась только живая дорожка.
            self.assertEqual(self.store.get(ROOM)["clock"], clock)
            self.assertEqual(self.store.get(ROOM)["epoch"], epoch)
            self.assertEqual(self.store.get(ROOM)["status"], "playing")
            # Новая заминка сразу следом — в пределах пяти секунд издателя больше не дёргаем.
            await stage.say("starved")
            await stage.say("recovered", value=3.0)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 2)
            # Выравнивание — в счёте `/metrics`: сколько раз живую дорожку дёрнули ради часов.
            self.assertEqual(stage.player.counters.alignments, 1)
            text = render(SimpleNamespace(music=stage.player, store=self.store))
            self.assertIn("# TYPE cord_music_alignments_total counter\n", text)
            self.assertIn("cord_music_alignments_total 1\n", text)

    async def test_a_short_hiccup_is_left_alone(self):
        async with self.stage(seek=12.5) as stage:
            await stage.played(1)
            for seconds in (0.3, 0.5):
                await stage.say("starved")
                await stage.say("recovered", value=seconds)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 1)
            self.assertEqual(self.store.get(ROOM)["status"], "playing")

    async def test_a_publisher_that_fell_behind_is_realigned(self):
        """Машина замерла, издатель сдвинул своё расписание и события об этом не шлёт: видно только по
        отчётам о месте — они отстали от часов."""
        async with self.stage(seek=12.5) as stage:
            epoch = self.store.get(ROOM)["epoch"]
            clock = self.store.get(ROOM)["clock"]
            await stage.played(1)
            await stage.say("position", value=self.due(now()))
            # Один отставший отчёт — ещё не отставание: его мог задержать занятый цикл службы.
            await stage.say("position", value=self.due(now()) - 2.0)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 1)
            await stage.say("position", value=self.due(now()) - 2.0)
            second = await stage.played(2)
            self.assertEqual((second[0], second[2]), (stage.one["file"], epoch))
            self.started_by_the_clock(second)
            self.assertEqual(self.store.get(ROOM)["clock"], clock)

    async def test_a_burst_of_reports_is_not_a_drift(self):
        """Цикл службы был занят, и накопленные отчёты разобраны разом: все, кроме первого, кажутся
        отставшими (их место — из прошлого). Залп — не отставание: отставший отчёт в счёт, только если
        пришёл через `ALIGN_GAP_MS` после предыдущего."""
        with patch("cord_services.music.ALIGN_GAP_MS", 300):
            async with self.stage(seek=12.5) as stage:
                epoch = self.store.get(ROOM)["epoch"]
                await stage.played(1)
                await stage.say("position", value=self.due(now()))
                await asyncio.sleep(0.35)
                for _ in range(3):
                    stage.instances[-1].events.put_nowait(
                        {"event": "position", "epoch": epoch, "value": self.due(now()) - 2.0}
                    )
                await asyncio.sleep(0.3)
                self.assertEqual(len(stage.plays), 1)
                self.assertEqual(stage.player.counters.alignments, 0)
                # Настоящее отставание: отставшие отчёты приходят порознь — выравниваем.
                for _ in range(2):
                    await asyncio.sleep(0.35)
                    await stage.say("position", value=self.due(now()) - 2.0)
                second = await stage.played(2)
                self.started_by_the_clock(second)
                self.assertEqual(stage.player.counters.alignments, 1)

    async def test_a_late_report_between_timely_ones_is_not_a_drift(self):
        async with self.stage(seek=12.5) as stage:
            await stage.played(1)
            for lag in (0.0, 2.0, 0.1, 2.0, 0.0, 0.3, 0.3):
                await stage.say("position", value=self.due(now()) - lag)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 1)

    async def test_alignment_is_not_repeated_within_five_seconds(self):
        async with self.stage(seek=12.5) as stage:
            await stage.played(1)
            for lag in (0.0, 2.0, 2.0):
                await stage.say("position", value=self.due(now()) - lag)
            await stage.played(2)
            # Снова отстал — и раз, и два, и три: до истечения пяти секунд второго выравнивания нет.
            for lag in (0.0, 2.0, 2.0, 2.0):
                await stage.say("position", value=self.due(now()) - lag)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 2)
            # Срок вышел, издатель всё ещё позади — выравниваем.
            with patch("cord_services.music.ALIGN_EVERY_MS", 0):
                await stage.say("position", value=self.due(now()) - 2.0)
                await stage.played(3)

    async def test_a_slow_start_is_not_mistaken_for_a_stall(self):
        """Издатель с первого отчёта позади на одну и ту же величину — это его запуск (ffmpeg, запас
        кадров), а не застой: новый `play` стоил бы тех же секунд и слышного рывка."""
        async with self.stage(seek=12.5) as stage:
            await stage.played(1)
            for _ in range(4):
                await stage.say("position", value=self.due(now()) - 2.0)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 1)

    async def test_reports_right_after_a_start_do_not_count(self):
        """Сразу после `play` в трубе ещё могут лежать отчёты и `recovered` прежнего декодера."""
        with patch("cord_services.music.ALIGN_SETTLE_MS", 60_000):
            async with self.stage(seek=12.5) as stage:
                await stage.played(1)
                await stage.say("recovered", value=3.0)
                for lag in (0.0, 2.0, 2.0, 2.0):
                    await stage.say("position", value=self.due(now()) - lag)
                await asyncio.sleep(0.2)
                self.assertEqual(len(stage.plays), 1)

    async def interrupted(self, stage, command):
        """Команда записана, пока цикл ждёт события издателя, и тем же ожиданием приходит `recovered`
        прежней эпохи: цикл разбирает событие раньше, чем видит команду."""
        epoch = self.store.get(ROOM)["epoch"]
        await stage.played(1)
        await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), **command})
        stage.instances[-1].events.put_nowait({"event": "recovered", "epoch": epoch, "value": 3.0})
        # Цикл ещё не просыпался: ни команды, ни события он не видел.
        self.assertEqual((len(stage.plays), stage.pauses), (1, []))
        self.assertGreater(self.store.get(ROOM)["epoch"], epoch)

    async def silenced(self, stage, status):
        """Издатель получил `pause` — один раз, и нового `play` не было."""
        for _ in range(300):
            if stage.pauses:
                break
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.1)
        self.assertEqual((len(stage.pauses), len(stage.plays)), (1, 1))
        self.assertEqual(self.store.get(ROOM)["status"], status)

    async def test_alignment_does_not_swallow_a_pause_that_is_not_sent_yet(self):
        """Иначе выравнивание сбросило бы «что играет», цикл решил бы, что издатель и так молчит, и
        `pause` не ушёл бы: живая дорожка играла бы при часах на паузе до следующей команды."""
        async with self.stage(seek=12.5) as stage:
            await self.interrupted(stage, {"action": "pause"})
            await self.silenced(stage, "paused")

    async def test_alignment_does_not_swallow_a_stop(self):
        async with self.stage(seek=12.5) as stage:
            await self.interrupted(stage, {"action": "stop"})
            await self.silenced(stage, "paused")

    async def test_alignment_does_not_swallow_the_removal_of_the_playing_track(self):
        async with self.stage(seek=12.5) as stage:
            await self.interrupted(stage, {"action": "remove", "trackId": stage.one["id"]})
            await self.silenced(stage, "idle")

    async def test_an_event_of_a_former_epoch_does_not_spend_the_alignment(self):
        """Перемотка и следом `recovered` прежней эпохи: это не выравнивание, и срок «раз в пять секунд»
        оно не тратит — настоящий застой сразу после перемотки выравнивается."""
        async with self.stage(seek=12.5) as stage:
            await self.interrupted(stage, {"action": "seek", "position": 100})
            second = await stage.played(2)
            self.started_by_the_clock(second)
            self.assertTrue(100 <= second[1] < 101, second)
            await asyncio.sleep(0.1)
            self.assertEqual(len(stage.plays), 2)
            await stage.say("starved")
            await stage.say("recovered", value=4.0)
            third = await stage.played(3)
            self.started_by_the_clock(third)

    async def test_a_paused_room_is_not_aligned(self):
        async with self.stage(seek=12.5) as stage:
            await stage.played(1)
            await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "pause"})
            await asyncio.sleep(0.2)
            await stage.say("recovered", value=5.0)
            await asyncio.sleep(0.2)
            self.assertEqual(len(stage.plays), 1)


class AlignSwitchTests(Stage):
    """Выравнивание по умолчанию выключено (итоговый обзор ветки, I1): пока локальный плеер не включён
    у всех, слушателей с файлом нет, и каждый новый `play` ради часов — только вторая запинка живой
    дорожки при настоящем застое. Включается `CORD_MUSIC_ALIGN=1`."""

    def setUp(self):
        switch = patch.dict(os.environ)
        switch.start()
        self.addCleanup(switch.stop)
        os.environ.pop("CORD_MUSIC_ALIGN", None)
        settle = patch("cord_services.music.ALIGN_SETTLE_MS", 0)
        settle.start()
        self.addCleanup(settle.stop)

    async def test_alignment_is_off_by_default(self):
        async with self.stage(seek=12.5) as stage:
            await stage.played(1)
            await stage.say("starved")
            await stage.say("recovered", value=5.0)
            await asyncio.sleep(0.4)
            for _ in range(3):
                await stage.say("position", value=self.due(now()) - 2.0)
                await asyncio.sleep(0.35)
            self.assertEqual(len(stage.plays), 1)
            self.assertEqual(stage.player.counters.alignments, 0)
            # Сторож при этом считает, как раньше: голодание и его секунды — в метриках.
            self.assertEqual((stage.player.counters.underruns, stage.player.counters.starved_seconds), (1, 5.0))

    async def test_only_an_explicit_yes_turns_it_on(self):
        for value, on in (("1", True), ("true", True), ("on", True), ("0", False), ("", False), ("no", False)):
            os.environ["CORD_MUSIC_ALIGN"] = value
            self.assertIs(Music(self.store, self.core, "http://rtc.test").aligning, on, value)


MSK = "wss://rtc-msk.cord.test"
MAIN = "wss://rtc-main.cord.test"
STEP = 0.1


class FollowTests(Stage):
    """Встреча переехала на другой узел медиа — издатель идёт за ней сам, не дожидаясь, пока SDK сдастся.

    ЗАЧЕМ. Замер 06.12.2026: SFU узла `msk` убит, ядро через 9 с перенесло комнату на `main`, люди
    вернулись через ≈ 6 с — а музыка через ≈ 64 с. Издатель подключён к адресу узла из ответа ядра на
    `media/token`; его SDK чинит связь с ПРЕЖНИМ адресом (resume и десять restart с растущими паузами —
    около минуты) и говорит `closed`, только когда сдался. Служба всё это время знала лишь
    `reconnecting` и ядро о новом адресе не спрашивала. Часы при переезде не меняются: слушатели с
    файлом идут по ним и запинаться не должны.
    """

    def setUp(self):
        step = patch("cord_services.music.FOLLOW_STEP", STEP)
        step.start()
        self.addCleanup(step.stop)

    def status(self):
        return self.store.get(ROOM)["status"]

    async def test_a_room_moved_to_another_node_takes_the_publisher_along(self):
        async with self.stage(seek=12.5, url=MSK) as stage:
            first = await stage.played(1)
            self.started_by_the_clock(first)
            self.assertEqual([p.url for p in stage.instances], [MSK])
            # Трек идёт уже двадцать секунд (часы — стенные).
            state = self.store.get(ROOM)
            state["clock"]["anchor"] -= 20_000
            self.store.save(state, changed=False)
            epoch, clock = self.store.get(ROOM)["epoch"], self.store.get(ROOM)["clock"]
            # SFU узла убит: SDK издателя чинит связь с прежним адресом и молчит об исходе.
            await stage.say("reconnecting")
            self.assertEqual(self.status(), "reconnecting")
            revision = self.store.revision(ROOM)
            # Ядро объявило узел мёртвым и перенесло комнату: на `media/token` оно отвечает новым адресом.
            stage.ticket["url"] = MAIN
            moved = time.monotonic()
            second = await stage.played(2)
            # Срок: шаг опроса адреса и старт издателя — не минута, пока SDK сдаётся.
            self.assertLess(time.monotonic() - moved, 10 * STEP)
            self.assertEqual([p.url for p in stage.instances], [MSK, MAIN])
            self.assertEqual(len(stage.instances[1].plays), 1)
            self.assertEqual((second[0], second[2]), (stage.one["file"], epoch))
            # Место — по часам: 12,5 с команды + 20 с хода (+ время самого теста).
            self.started_by_the_clock(second)
            self.assertTrue(32.5 <= second[1] < 35, second)
            # Часы переезда не заметили: эпоха, трек, место и `anchor` те же.
            self.assertEqual(self.store.get(ROOM)["clock"], clock)
            self.assertEqual(self.store.get(ROOM)["epoch"], epoch)
            self.assertEqual(self.store.get(ROOM)["queue"][0]["id"], stage.one["id"])
            await asyncio.sleep(0.1)
            self.assertEqual(self.status(), "playing")
            self.assertIsNone(self.store.get(ROOM)["error"])
            # Ревизию сдвинула одна запись — статус «переподключаемся» → «играет», как при `reconnected`:
            # слушателям с файлом будить нечего, кроме надписи.
            self.assertEqual(self.store.revision(ROOM), revision + 1)
            # Прежний издатель закрыт, переезд — в счёте переподключений.
            self.assertFalse(stage.instances[0].connected)
            self.assertEqual(stage.player.counters.reconnects, 1)
            # Новый издатель здоров: адрес больше не спрашиваем.
            settled = len(stage.asked)
            await asyncio.sleep(4 * STEP)
            self.assertEqual(len(stage.asked), settled)
            # Обрыв уже на новом узле — не переезд: служба помнит, куда перешла, и издателя не трогает.
            await stage.say("reconnecting")
            await asyncio.sleep(3 * STEP)
            await stage.say("reconnected")
            self.assertGreater(len(stage.asked), settled)
            self.assertEqual((len(stage.instances), len(stage.plays)), (2, 2))

    async def test_a_blip_on_the_same_node_leaves_the_publisher_alone(self):
        """Краткий обрыв связи с тем же узлом SDK чинит сам: адрес прежний — издателя не трогаем. И
        ядро не дёргаем зря: здоровый издатель адрес не спрашивает, больной — не чаще шага, и первый
        раз — через шаг (обычный обрыв к этому времени уже починен)."""
        async with self.stage(seek=12.5, url=MSK) as stage:
            await stage.played(1)
            clock = self.store.get(ROOM)["clock"]
            await asyncio.sleep(3 * STEP)
            self.assertEqual(len(stage.asked), 1)
            ailing = time.monotonic()
            await stage.say("reconnecting")
            self.assertEqual(self.status(), "reconnecting")
            self.assertEqual(len(stage.asked), 1)
            await asyncio.sleep(5 * STEP)
            await stage.say("reconnected")
            healthy = time.monotonic()
            probes = stage.asked[1:]
            self.assertGreaterEqual(len(probes), 1, probes)
            self.assertLessEqual(len(probes), (healthy - ailing) / STEP, probes)
            for earlier, later in zip([ailing] + probes, probes):
                self.assertGreaterEqual(later - earlier, STEP - 0.005, probes)
            # Связь вернулась — вопросы кончились.
            await asyncio.sleep(4 * STEP)
            self.assertEqual(stage.asked[1:], probes)
            self.assertEqual((len(stage.instances), len(stage.plays)), (1, 1))
            self.assertTrue(stage.instances[0].connected)
            self.assertEqual(self.status(), "playing")
            self.assertEqual(self.store.get(ROOM)["clock"], clock)
            self.assertEqual(stage.player.counters.reconnects, 0)

    async def moved_under(self, stage, command):
        """Комната переехала, и пока новый издатель входит в SFU нового узла, записана команда."""
        await stage.played(1)
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow(url):
            if url == MAIN:
                entered.set()
                await release.wait()

        stage.hooks.start = slow
        await stage.say("reconnecting")
        stage.ticket["url"] = MAIN
        await asyncio.wait_for(entered.wait(), 3)
        await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), **command})
        release.set()
        for _ in range(300):
            if len(stage.instances) == 2:
                break
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.2)
        self.assertEqual([p.url for p in stage.instances], [MSK, MAIN])

    async def test_a_pause_recorded_during_the_move_is_kept(self):
        """Новый издатель не начинает играть то, что остановили, пока он входил: место, эпоха и пауза —
        из состояния на момент после переезда, а не из того, что играло до него."""
        async with self.stage(seek=12.5, url=MSK) as stage:
            await self.moved_under(stage, {"action": "pause"})
            self.assertEqual((len(stage.plays), stage.instances[1].plays), (1, []))
            self.assertEqual(self.status(), "paused")
            clock = self.store.get(ROOM)["clock"]
            self.assertTrue(clock["paused"])
            # «Играть» — и новый издатель стартует с места паузы по новым часам.
            await stage.player.command(ROOM, {"commandId": str(uuid.uuid4()), "action": "play"})
            second = await stage.played(2)
            self.started_by_the_clock(second)
            self.assertAlmostEqual(second[1], clock["position"], delta=0.5)
            self.assertEqual(len(stage.instances[1].plays), 1)

    async def test_a_stop_recorded_during_the_move_is_kept(self):
        async with self.stage(seek=12.5, url=MSK) as stage:
            await self.moved_under(stage, {"action": "stop"})
            self.assertEqual((len(stage.plays), stage.instances[1].plays), (1, []))
            self.assertEqual(self.status(), "paused")
            self.assertEqual(self.store.get(ROOM)["position"], 0.0)

    async def test_a_seek_recorded_during_the_move_starts_the_new_publisher_there(self):
        async with self.stage(seek=12.5, url=MSK) as stage:
            await self.moved_under(stage, {"action": "seek", "position": 100})
            second = await stage.played(2)
            self.started_by_the_clock(second)
            self.assertTrue(100 <= second[1] < 101, second)
            self.assertEqual(len(stage.instances[1].plays), 1)

    async def test_a_failed_move_keeps_the_old_publisher_and_is_tried_again(self):
        """Ядро не ответило или новый узел не принял издателя — прежний остаётся (вдруг SDK его ещё
        вернёт), следующая попытка — через шаг."""
        async with self.stage(seek=12.5, url=MSK) as stage:
            await stage.played(1)
            refused = []

            async def no_answer():
                if len(stage.asked) == 2:
                    refused.append("token")
                    raise HTTPException(503, "Сервер встречи временно недоступен")

            async def no_room(url):
                if url == MAIN and "start" not in refused:
                    refused.append("start")
                    raise ConnectionError("SFU нового узла ещё не принимает")

            stage.hooks.token, stage.hooks.start = no_answer, no_room
            await stage.say("reconnecting")
            stage.ticket["url"] = MAIN
            second = await stage.played(2)
            self.assertEqual(refused, ["token", "start"])
            self.assertEqual([p.url for p in stage.instances], [MSK, MAIN])
            self.started_by_the_clock(second)
            # Старт — три вопроса о новом адресе: без ответа, с отказом узла и удачный.
            self.assertEqual(len(stage.asked), 4)
            self.assertEqual(stage.player.counters.reconnects, 1)

    async def test_a_hung_core_holds_the_loop_no_longer_than_the_timeout(self):
        """Ядро повисло на вопросе об адресе: цикл бросает его через `FOLLOW_TIMEOUT`, а не ждёт срока
        клиента HTTP (8 с) — всё это время он не слушает ни издателя, ни команд; следующий вопрос — через
        шаг."""
        with patch("cord_services.music.FOLLOW_TIMEOUT", 3 * STEP):
            async with self.stage(seek=12.5, url=MSK) as stage:
                await stage.played(1)
                hung = asyncio.Event()

                async def hang():
                    if len(stage.asked) == 2:
                        hung.set()
                        await asyncio.Event().wait()

                stage.hooks.token = hang
                await stage.say("reconnecting")
                await asyncio.wait_for(hung.wait(), 3)
                began = time.monotonic()
                stage.ticket["url"] = MAIN
                await stage.played(2)
                waited = time.monotonic() - began
                self.assertGreaterEqual(waited, 3 * STEP - 0.02)
                self.assertLess(waited, 3 * STEP + 5 * STEP)
                self.assertEqual(len(stage.asked), 3)
                self.assertEqual([p.url for p in stage.instances], [MSK, MAIN])

    async def test_a_publisher_brought_back_after_a_loss_is_already_on_the_new_node(self):
        """SDK сдался раньше, чем служба увидела переезд (`closed`): издатель поднимается заново — уже по
        новому адресу, и следующий обрыв на новом узле переездом не считается."""
        async with self.stage(seek=12.5, url=MSK) as stage:
            await stage.played(1)
            stage.ticket["url"] = MAIN
            await stage.say("closed", message="соединение с комнатой потеряно")
            await stage.played(2)
            self.assertEqual([p.url for p in stage.instances], [MSK, MAIN])
            await stage.say("reconnecting")
            await asyncio.sleep(4 * STEP)
            await stage.say("reconnected")
            self.assertGreater(len(stage.asked), 2)
            self.assertEqual((len(stage.instances), len(stage.plays)), (2, 2))
            self.assertTrue(stage.instances[1].connected)

    async def test_a_move_seen_in_the_room_snapshot_takes_a_healthy_publisher_along(self):
        """Встречу перевели руками (`media/move`) или узел пропал молча: издатель о беде не говорит —
        прежний SFU жив или связь ещё не признана потерянной. Переезд виден сторожу комнаты в снимке
        (`mediaMoves` вырос) — тогда адрес сверяется сразу. Пока счёт переездов прежний, сторож ядро
        о токене не спрашивает: одна сверка на первом снимке — и всё."""
        with patch("cord_services.music.WATCH_SECONDS", STEP / 2):
            async with self.stage(seek=12.5, url=MSK, room={"mediaNode": "msk", "mediaMoves": 0}) as stage:
                await stage.played(1)
                epoch, clock = self.store.get(ROOM)["epoch"], self.store.get(ROOM)["clock"]
                await asyncio.sleep(5 * STEP)
                self.assertEqual((len(stage.asked), len(stage.instances)), (2, 1))
                revision = self.store.revision(ROOM)
                stage.room.update(mediaNode="main", mediaMoves=1)
                stage.ticket["url"] = MAIN
                second = await stage.played(2)
                self.assertEqual([p.url for p in stage.instances], [MSK, MAIN])
                self.assertEqual((second[0], second[2]), (stage.one["file"], epoch))
                self.started_by_the_clock(second)
                self.assertEqual(self.store.get(ROOM)["clock"], clock)
                self.assertEqual(self.status(), "playing")
                # Статус и не менялся — переезд не будит никого из ждущих состояния.
                await asyncio.sleep(0.1)
                self.assertEqual(self.store.revision(ROOM), revision)
                settled = len(stage.asked)
                await asyncio.sleep(5 * STEP)
                self.assertEqual((len(stage.asked), len(stage.instances)), (settled, 2))


if __name__ == "__main__":
    unittest.main()
