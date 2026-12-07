"""
Файл воспроизведения (план «музыка по общим часам», задача 2): при постановке в очередь служба готовит
рядом с исходником стерео FLAC — его слушатели скачают и сыграют сами. Неудача подготовки не ошибка:
трек встаёт в очередь и играет живой дорожкой, как раньше. Файл живёт и умирает вместе с треком и
входит в квоту комнаты.
"""

import asyncio
import json
import uuid
import wave
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

from test_services import Fixture, ROOM, track
from cord_services import media, playback
from cord_services import music as music_module
from cord_services.covers import files_of
from cord_services.metrics import render
from cord_services.store import size_of


class TargetTests(Fixture):
    def test_target_keeps_the_source_rate_up_to_48k_and_24_bits_only_for_lossless(self):
        T = playback.target
        self.assertEqual(T({"codec": "mp3", "rate": 44100, "bits": 0, "lossless": False}), {"rate": 44100, "bits": 16})
        self.assertEqual(T({"codec": "flac", "rate": 96000, "bits": 24, "lossless": True}), {"rate": 48000, "bits": 24})
        self.assertEqual(T({"codec": "flac", "rate": 44100, "bits": 16, "lossless": True}), {"rate": 44100, "bits": 16})
        self.assertEqual(T({"codec": "pcm_s24le", "rate": 48000, "bits": 24, "lossless": True}), {"rate": 48000, "bits": 24})
        self.assertEqual(T({"codec": "opus", "rate": 48000, "bits": 0, "lossless": False}), {"rate": 48000, "bits": 16})
        self.assertEqual(T({"codec": "aac", "rate": 22050, "bits": 0, "lossless": False}), {"rate": 22050, "bits": 16})

    def test_limits(self):
        self.assertEqual((media.MAX_ROOM, media.MAX_TOTAL), (2 * 1024**3, 20 * 1024**3))

    def test_metrics_count_prepared_and_failed_files(self):
        counters = SimpleNamespace(prepared=3, unprepared=1)
        text = render(SimpleNamespace(music=SimpleNamespace(tasks={}, counters=counters)))
        self.assertIn("# TYPE cord_music_playback_prepared_total counter\n", text)
        self.assertIn("cord_music_playback_prepared_total 3\n", text)
        self.assertIn("cord_music_playback_failed_total 1\n", text)


class PlaybackTests(Fixture):
    async def test_enqueue_prepares_a_stereo_flac_and_keeps_the_original(self):
        item = track(self.store, "One")  # WAV 48 кГц, моно, 16 бит, 1 с
        await self.music.enqueue(ROOM, item)
        saved = self.store.get(ROOM)["queue"][0]
        self.assertRegex(saved["playback"], "^" + playback.NAME + "$")
        made = self.store.files / saved["playback"]
        self.assertEqual(made.read_bytes()[:4], b"fLaC")
        self.assertTrue((self.store.files / item["file"]).is_file())
        info = await playback.describe(made)
        self.assertEqual((info["codec"], info["channels"], info["rate"], info["bits"]), ("flac", 2, 48000, 16))
        self.assertEqual(self.music.counters.prepared, 1)

    async def test_a_file_that_cannot_be_prepared_still_plays_the_old_way(self):
        key = str(uuid.uuid4())
        (self.store.files / key).write_bytes(b"ID3 not audio")
        await self.music.enqueue(ROOM, {**track(self.store, "Bad"), "id": key, "file": key})
        self.assertIsNone(self.store.get(ROOM)["queue"][0]["playback"])
        self.assertEqual(list(self.store.files.glob("*.flac")), [])
        self.assertEqual(self.music.counters.unprepared, 1)

    async def test_prepare_gives_up_on_time_and_on_size_without_leaving_files(self):
        item = track(self.store, "One")
        with patch("cord_services.playback.PREPARE_SECONDS", 0.001):
            self.assertIsNone(await playback.prepare(self.store.files / item["file"], self.store.files, 1.0, self.store.incoming))
        # Оценку заранее отключаем: проверяется предел самого ffmpeg (`-fs`).
        with patch("cord_services.playback.MAX_PLAYBACK", 1000), patch("cord_services.playback.BEST_RATIO", 0):
            self.assertIsNone(await playback.prepare(self.store.files / item["file"], self.store.files, 1.0, self.store.incoming))
        self.assertEqual(list(self.store.files.glob("*.flac")), [])
        # Полуфайлы — во `incoming/`, и там тоже ничего не осталось.
        self.assertEqual(list(self.store.incoming.iterdir()), [])

    async def test_a_deep_lossless_source_keeps_24_bits_at_48k(self):
        source = self.store.files / str(uuid.uuid4())
        with wave.open(str(source), "wb") as f:
            f.setparams((2, 3, 96000, 0, "NONE", "not compressed"))
            f.writeframes(b"\x00\x01\x02" * 2 * 96000)
        self.assertEqual(
            {k: v for k, v in (await playback.describe(source)).items() if k != "codec"},
            {"rate": 96000, "channels": 2, "bits": 24, "lossless": True},
        )
        name = await playback.prepare(source, self.store.files, 1.0, self.store.incoming)
        info = await playback.describe(self.store.files / name)
        self.assertEqual((info["codec"], info["channels"], info["rate"], info["bits"]), ("flac", 2, 48000, 24))

    async def test_a_prepared_file_shorter_than_the_source_is_dropped(self):
        item = track(self.store, "One")  # 1 с звука, а трек будто бы длится 3 с
        self.assertIsNone(await playback.prepare(self.store.files / item["file"], self.store.files, 3.0, self.store.incoming))
        self.assertEqual(list(self.store.files.glob("*.flac")), [])

    async def test_the_room_quota_counts_both_files_and_a_refused_track_leaves_no_flac(self):
        first = track(self.store, "One")
        await self.music.enqueue(ROOM, first)
        held = sum(size_of(self.store.files / n) for n in files_of(self.store.get(ROOM)["queue"][0]))
        with patch("cord_services.music.MAX_ROOM", held + 10):
            with self.assertRaises(HTTPException) as refused:
                await self.music.enqueue(ROOM, track(self.store, "Two"))
        self.assertEqual(refused.exception.status_code, 413)
        self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)

    async def test_a_flac_that_does_not_fit_is_dropped_and_the_track_plays_live(self):
        """Исходник помещается, а исходник с FLAC — нет (итоговый обзор ветки, I2): файл воспроизведения —
        удобство, а не условие. Раньше отказ квоты под замком давал 413 на треке, который без FLAC встал бы;
        теперь FLAC убирается, а трек встаёт без него и играет живой дорожкой."""
        first = track(self.store, "One")
        await self.music.enqueue(ROOM, first)
        held = sum(size_of(self.store.files / n) for n in files_of(self.store.get(ROOM)["queue"][0]))
        second = track(self.store, "Two")
        source = size_of(self.store.files / second["file"])
        with patch("cord_services.music.MAX_ROOM", held + source + 10):
            public = await self.music.enqueue(ROOM, second)
        queued = self.store.get(ROOM)["queue"]
        self.assertEqual([t["id"] for t in queued], [first["id"], second["id"]])
        self.assertIsNone(queued[1]["playback"])
        self.assertEqual([t["id"] for t in public["queue"]], [first["id"], second["id"]])
        # Готовый FLAC второго трека убран; файл первого на месте.
        self.assertEqual(list(self.store.files.glob("*.flac")), [self.store.files / queued[0]["playback"]])
        self.assertEqual((self.music.counters.prepared, self.music.counters.unprepared), (1, 1))

    async def test_a_track_that_no_longer_fits_at_all_is_refused_and_leaves_no_flac(self):
        """Место кончилось, пока шёл ffmpeg, — и не только под FLAC: 413, готовый FLAC прочь, в счёт не идёт."""
        first = track(self.store, "One")
        await self.music.enqueue(ROOM, first)
        held = sum(size_of(self.store.files / n) for n in files_of(self.store.get(ROOM)["queue"][0]))
        second = track(self.store, "Two")
        source = size_of(self.store.files / second["file"])
        real = self.music.prepare
        self.addCleanup(setattr, music_module, "MAX_ROOM", music_module.MAX_ROOM)

        async def prepare(*args):
            made = await real(*args)
            # Пока шёл ffmpeg, комнату заполнили.
            music_module.MAX_ROOM = held + source - 1
            return made

        self.music.prepare = prepare
        with self.assertRaises(HTTPException) as refused:
            await self.music.enqueue(ROOM, second)
        self.assertEqual(refused.exception.status_code, 413)
        self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 1)
        self.assertEqual((self.music.counters.prepared, self.music.counters.unprepared), (1, 0))

    async def test_only_queued_tracks_count_as_played_live(self):
        """`cord_music_playback_failed_total` — треки, которые играют живой дорожкой (M1): трек без FLAC,
        которому квота отказала, и повтор, убранный под замком, в счёт не идут."""
        first = track(self.store, "One")
        await self.music.enqueue(ROOM, first)
        held = sum(size_of(self.store.files / n) for n in files_of(self.store.get(ROOM)["queue"][0]))
        second = track(self.store, "Two")
        source = size_of(self.store.files / second["file"])
        self.addCleanup(setattr, music_module, "MAX_ROOM", music_module.MAX_ROOM)

        async def crowded(*args):
            music_module.MAX_ROOM = held + source - 1
            return None

        self.music.prepare = crowded
        with self.assertRaises(HTTPException):
            await self.music.enqueue(ROOM, second)
        self.assertEqual(self.music.counters.unprepared, 0)
        music_module.MAX_ROOM = media.MAX_ROOM

        async def unprepared(*args):
            await asyncio.sleep(0.01)
            return None

        self.music.prepare = unprepared
        third = track(self.store, "Three")
        await asyncio.gather(self.music.enqueue(ROOM, dict(third)), self.music.enqueue(ROOM, dict(third)))
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 2)
        self.assertEqual(self.music.counters.unprepared, 1)

    async def test_the_flac_lives_and_dies_with_its_track(self):
        one, two = track(self.store, "One", 86400001), track(self.store, "Two")
        for item in (one, two):
            await self.music.enqueue(ROOM, item)
        old = self.store.get(ROOM)["queue"][0]["playback"]
        self.assertIn(old, self.store.referenced())
        self.store.cleanup()  # первому треку больше суток
        self.assertFalse((self.store.files / old).exists())
        self.assertTrue((self.store.files / self.store.get(ROOM)["queue"][0]["playback"]).exists())

    async def test_a_repeated_enqueue_makes_one_flac_and_state_never_names_it(self):
        item = track(self.store, "One")
        real = self.music.prepare
        calls = []

        async def prepare(*args):
            calls.append(args)
            return await real(*args)

        self.music.prepare = prepare
        await self.music.enqueue(ROOM, dict(item))
        await self.music.enqueue(ROOM, dict(item))
        # Повтор отвечает сразу, ffmpeg второй раз не запускается.
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)
        self.assertEqual((self.music.counters.prepared, self.music.counters.unprepared), (1, 0))
        self.assertNotIn("playback", json.dumps(self.store.public(ROOM)))

    async def test_a_track_queued_twice_at_once_keeps_one_flac(self):
        """Два одновременных запроса одного трека: оба готовят, второй под замком видит повтор и убирает свой."""
        item = track(self.store, "One")
        real = self.music.prepare
        calls = []

        async def prepare(*args):
            calls.append(args)
            return await real(*args)

        self.music.prepare = prepare
        await asyncio.gather(self.music.enqueue(ROOM, dict(item)), self.music.enqueue(ROOM, dict(item)))
        # Оба запроса прошли первую проверку повтора до подготовки — ffmpeg работал дважды.
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 1)
        self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)
        # Засчитан только файл, оставшийся у трека.
        self.assertEqual(self.music.counters.prepared, 1)

    async def test_tracks_from_old_queues_are_not_prepared(self):
        """Трек без поля `playback` (поставлен до выкатки) так и играет живой дорожкой: досоздавать FLAC некому."""
        item = track(self.store, "Old")
        state = self.store.get(ROOM)
        state["queue"].append(item)
        self.store.save(state)
        self.assertEqual(files_of(self.store.get(ROOM)["queue"][0]), [item["file"]])
        await self.music.enqueue(ROOM, track(self.store, "New"))
        self.assertNotIn("playback", self.store.get(ROOM)["queue"][0])
        self.assertEqual(len(list(self.store.files.glob("*.flac"))), 1)

    async def test_no_more_than_two_encoders_at_once(self):
        running = 0
        peak = 0

        async def prepare(source, files, duration, incoming):
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.05)
            running -= 1
            return None

        self.music.prepare = prepare
        await asyncio.gather(*[self.music.enqueue(ROOM, track(self.store, str(n))) for n in range(5)])
        self.assertEqual(peak, 2)
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 5)


    async def test_an_error_in_prepare_still_queues_the_track(self):
        async def prepare(*args):
            raise RuntimeError("сбой кодировщика")

        self.music.prepare = prepare
        with self.assertLogs("cord_services.music", "INFO") as logs:
            await self.music.enqueue(ROOM, track(self.store, "One"))
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 1)
        self.assertIsNone(self.store.get(ROOM)["queue"][0]["playback"])
        self.assertEqual((self.music.counters.prepared, self.music.counters.unprepared), (0, 1))
        self.assertEqual(len(logs.records), 1)
        self.assertIn("RuntimeError", logs.output[0])
        # Одна строка: без трассировки, где могли бы оказаться пути и имена файлов.
        self.assertNotIn("Traceback", logs.output[0])

    async def test_waiting_for_an_encoder_gives_up_after_a_while(self):
        """Бот Telegram обрабатывает обновления по одному: очередь к ffmpeg не должна держать его дольше `PREPARE_WAIT`."""
        self.assertEqual(music_module.PREPARE_WAIT, 5)
        calls = []

        async def prepare(*args):
            calls.append(args)
            return None

        self.music.prepare = prepare
        await self.music.preparing.acquire()
        await self.music.preparing.acquire()
        try:
            with patch("cord_services.music.PREPARE_WAIT", 0.05):
                await asyncio.wait_for(self.music.enqueue(ROOM, track(self.store, "One")), 2)
        finally:
            self.music.preparing.release()
            self.music.preparing.release()
        self.assertEqual(calls, [])
        self.assertEqual(len(self.store.get(ROOM)["queue"]), 1)
        self.assertIsNone(self.store.get(ROOM)["queue"][0]["playback"])
        self.assertEqual(self.music.counters.unprepared, 1)
        # Семафор не потерял мест: следующий трек готовится как обычно.
        self.music.prepare = playback.prepare
        await self.music.enqueue(ROOM, track(self.store, "Two"))
        self.assertIsNotNone(self.store.get(ROOM)["queue"][1]["playback"])


class LimitTests(Fixture):
    def test_the_deadline_follows_the_duration(self):
        self.assertEqual(playback.deadline(0), 5)
        self.assertEqual(playback.deadline(300), 15)
        self.assertEqual(playback.deadline(1650), 60)
        self.assertEqual(playback.deadline(3600), 60)

    async def test_prepare_keeps_to_the_duration_deadline(self):
        item = track(self.store, "One")
        with patch("cord_services.playback.deadline", lambda duration: 0.001):
            self.assertIsNone(
                await playback.prepare(self.store.files / item["file"], self.store.files, 1.0, self.store.incoming)
            )
        self.assertEqual(list(self.store.files.glob("*.flac")), [])

    async def spy(self, *args):
        """`prepare` с записью запущенных программ: какие и с какими аргументами."""
        real = asyncio.create_subprocess_exec
        started = []

        async def exec_(*argv, **kwargs):
            started.append(argv)
            return await real(*argv, **kwargs)

        with patch("cord_services.playback.asyncio.create_subprocess_exec", exec_):
            made = await playback.prepare(*args)
        return made, started

    async def test_a_file_that_cannot_fit_is_refused_without_ffmpeg(self):
        item = track(self.store, "One")  # 1 с: в стерео 48 кГц / 16 бит без сжатия — 192 000 байт
        source = self.store.files / item["file"]
        # 192 000 × 0,5 = 96 000: даже при оптимистичной оценке сжатия в 90 000 не войти — ffmpeg не нужен.
        with patch("cord_services.playback.MAX_PLAYBACK", 90_000):
            with self.assertLogs("cord_services.playback", "INFO") as logs:
                made, started = await self.spy(source, self.store.files, 1.0, self.store.incoming)
        self.assertIsNone(made)
        self.assertEqual([argv[0] for argv in started], ["ffprobe"])
        self.assertEqual(len(logs.records), 1)
        self.assertNotIn(item["file"], logs.output[0])
        # 100 000 больше оценки — пробуем: отказ только заведомо не влезающему, а тишина сжимается
        # куда лучше 0,5, и файл помещается.
        with patch("cord_services.playback.MAX_PLAYBACK", 100_000):
            made, started = await self.spy(source, self.store.files, 1.0, self.store.incoming)
        self.assertRegex(made, "^" + playback.NAME + "$")
        self.assertIn("ffmpeg", [argv[0] for argv in started])

    def test_an_hour_of_cd_quality_passes_the_early_check(self):
        """Час 44,1 кГц / 16 бит стерео — 635 МБ PCM; FLAC музыки (55–70 %) влезает, и оценка его не режет."""
        self.assertEqual(playback.BEST_RATIO, 0.5)
        self.assertLess(3600 * 44100 * 2 * 2 * playback.BEST_RATIO, playback.MAX_PLAYBACK)
        # Четыре часа 48 кГц / 24 бита не влезут ни при каком сжатии — отказ без ffmpeg остаётся.
        self.assertGreater(4 * 3600 * 48000 * 2 * 3 * playback.BEST_RATIO, playback.MAX_PLAYBACK)

    async def test_prepare_survives_a_missing_duration(self):
        """Длительность трека не названа: берётся из ffprobe, а нет и там — ноль; `TypeError` не выходит."""
        item = track(self.store, "One")
        source = self.store.files / item["file"]
        for duration in (None, 0):
            made = await playback.prepare(source, self.store.files, duration, self.store.incoming)
            self.assertRegex(made, "^" + playback.NAME + "$")
        real = playback._inspect

        async def bare(path):
            found = await real(path)
            if path != source:
                return found
            return found and {key: value for key, value in found.items() if key != "duration"}

        with patch("cord_services.playback._inspect", bare):
            made = await playback.prepare(source, self.store.files, None, self.store.incoming)
        self.assertRegex(made, "^" + playback.NAME + "$")

    async def test_the_partial_file_goes_to_the_given_incoming_directory(self):
        item = track(self.store, "One")
        scratch = self.root / "scratch"
        scratch.mkdir()
        made, started = await self.spy(self.store.files / item["file"], self.store.files, 1.0, scratch)
        self.assertIsNotNone(made)
        ffmpeg = [argv for argv in started if argv[0] == "ffmpeg"][0]
        self.assertTrue(ffmpeg[-1].startswith(str(scratch) + "/"), ffmpeg[-1])
        self.assertEqual(list(scratch.iterdir()), [])

    async def test_a_failure_is_one_line_without_file_names(self):
        key = str(uuid.uuid4())
        (self.store.files / key).write_bytes(b"ID3 not audio")
        with self.assertLogs("cord_services.playback", "INFO") as logs:
            self.assertIsNone(await playback.prepare(self.store.files / key, self.store.files, 1.0, self.store.incoming))
        self.assertEqual(len(logs.records), 1)
        self.assertNotIn("\n", logs.output[0])
        self.assertNotIn(key, logs.output[0])
        self.assertNotIn(str(self.root), logs.output[0])


if __name__ == "__main__":
    import unittest

    unittest.main()
