"""
Отдача файла воспроизведения (план «музыка по общим часам», задача 3): `<audio>` слушателя скачивает FLAC
трека по адресу с пропуском (HMAC) — без заголовка входа, диапазонами. Пропуск открывает один трек одной
комнаты до срока; чужой, просроченный и подделанный — 403, причём одинаково, есть такой трек или нет.
Часы службы (`/services/time`) — по ним клиент держит место в треке.
"""

import uuid

from test_services import Fixture, ROOM, track
from cord_services import keys, playback
from cord_services.store import TRACK_TTL, now

KEY = keys.derive("internal-test", keys.MUSIC)


class GrantTests(Fixture):
    def test_grant_is_stable_within_the_hour_and_never_outlives_the_file(self):
        hour = 3_600_000
        at = 500 * hour + 5
        fresh = {"createdAt": at}
        self.assertEqual(playback.expiry(fresh, at, TRACK_TTL), 501 * hour + 6 * hour)
        self.assertEqual(playback.expiry(fresh, at + hour - 10, TRACK_TTL), playback.expiry(fresh, at, TRACK_TTL))
        old = {"createdAt": at - TRACK_TTL + 1000}
        self.assertEqual(playback.expiry(old, at, TRACK_TTL), at + 1000)

    def test_grant_opens_one_track_of_one_room_until_it_expires(self):
        value = playback.grant(KEY, ROOM, "t1", 10_000)
        self.assertRegex(value, r"^10000\.[A-Za-z0-9_-]{43}$")
        ok = playback.allowed
        self.assertTrue(ok(KEY, ROOM, "t1", value, 9_999))
        self.assertFalse(ok(KEY, ROOM, "t1", value, 10_000))  # срок вышел
        self.assertFalse(ok(KEY, ROOM, "t2", value, 1))
        self.assertFalse(ok(KEY, str(uuid.uuid4()), "t1", value, 1))
        self.assertFalse(ok(KEY, ROOM, "t1", "99999" + value[5:], 1))  # срок подправили
        for junk in ("", "abc", "1.2.3", "10000.", ".x"):
            self.assertFalse(ok(KEY, ROOM, "t1", junk, 1))

    def test_grant_does_not_mix_room_and_track(self):
        """Разделитель — перевод строки: имя с ним сдвинуло бы границу комнаты и трека — такие не пускаем."""
        with self.assertRaises(ValueError):
            playback.grant(KEY, "a", "b\nc", 10_000)
        value = playback.grant(KEY, "ab", "c", 10_000)
        self.assertTrue(playback.allowed(KEY, "ab", "c", value, 1))
        self.assertFalse(playback.allowed(KEY, "a\nb", "c", value, 1))
        self.assertFalse(playback.allowed(KEY, "a", "b\nc", value, 1))
        self.assertFalse(playback.allowed(b"", "ab", "c", value, 1))

    def test_the_key_has_its_own_purpose(self):
        self.assertEqual(keys.MUSIC, "music-audio")
        self.assertEqual(self.app.state.music_key, KEY)


class AudioTests(Fixture):
    async def test_audio_is_served_in_ranges_without_a_login_header(self):
        await self.music.enqueue(ROOM, track(self.store, "One"))
        item = self.store.get(ROOM)["queue"][0]
        url = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
        size = (self.store.files / item["playback"]).stat().st_size
        whole = await self.client.get(url)
        self.assertEqual(whole.status_code, 200)
        self.assertEqual(whole.headers["content-type"], "audio/flac")
        self.assertEqual(whole.headers["cache-control"], "private, max-age=3600")
        self.assertEqual(whole.headers["accept-ranges"], "bytes")
        self.assertEqual(len(whole.content), size)
        part = await self.client.get(url, headers={"Range": "bytes=0-99"})
        self.assertEqual(
            (part.status_code, part.headers["content-range"], len(part.content)), (206, f"bytes 0-99/{size}", 100)
        )
        tail = await self.client.get(url, headers={"Range": "bytes=-10"})
        self.assertEqual((tail.status_code, len(tail.content)), (206, 10))
        beyond = await self.client.get(url, headers={"Range": f"bytes={size}-"})
        self.assertEqual((beyond.status_code, beyond.headers["content-range"]), (416, f"bytes */{size}"))
        self.assertEqual(beyond.headers["cache-control"], "no-store")
        # Ядро не спрашивалось: участие проверено при выдаче пропуска.
        self.assertEqual([c for c in self.calls if "/audio" in c[1]], [])

    async def test_audio_refuses_bad_grants_and_missing_files(self):
        await self.music.enqueue(ROOM, track(self.store, "One"))
        item = self.store.get(ROOM)["queue"][0]
        base = f"/api/v1/services/rooms/{ROOM}/music/tracks/{item['id']}/audio"
        self.assertEqual((await self.client.get(base)).status_code, 403)
        self.assertEqual((await self.client.get(base + "?grant=1.x")).status_code, 403)
        url = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
        (self.store.files / item["playback"]).unlink()
        self.assertEqual((await self.client.get(url)).status_code, 404)
        # Трека без файла воспроизведения адрес не получает вовсе.
        self.assertIsNone(playback.audio_url(KEY, ROOM, {**item, "playback": None}, now(), TRACK_TTL))

    def test_a_track_about_to_expire_gets_no_address(self):
        """Срок пропуска уже не в будущем (трек доживает последние мгновения) — адреса нет: сразу живая дорожка."""
        at = 500 * 3_600_000 + 5
        item = {"id": "t1", "playback": "x.flac", "createdAt": at - TRACK_TTL}
        self.assertEqual(playback.expiry(item, at, TRACK_TTL), at)
        self.assertIsNone(playback.audio_url(KEY, ROOM, item, at, TRACK_TTL))
        self.assertIsNone(playback.audio_url(KEY, ROOM, {**item, "createdAt": at - TRACK_TTL - 5000}, at, TRACK_TTL))
        url = playback.audio_url(KEY, ROOM, {**item, "createdAt": at - TRACK_TTL + 1}, at, TRACK_TTL)
        self.assertTrue(url.endswith("?grant=" + playback.grant(KEY, ROOM, "t1", at + 1)))
        self.assertTrue(playback.allowed(KEY, ROOM, "t1", url.split("grant=", 1)[1], at))

    async def test_a_bad_grant_looks_the_same_whether_the_track_exists_or_not(self):
        await self.music.enqueue(ROOM, track(self.store, "One"))
        item = self.store.get(ROOM)["queue"][0]
        good = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
        grant = good.split("grant=", 1)[1]
        other = str(uuid.uuid4())
        replies = [
            await self.client.get(f"/api/v1/services/rooms/{ROOM}/music/tracks/{item['id']}/audio?grant=1.{'A' * 43}"),
            await self.client.get(f"/api/v1/services/rooms/{ROOM}/music/tracks/{other}/audio?grant={grant}"),
            await self.client.get(f"/api/v1/services/rooms/{other}/music/tracks/{item['id']}/audio?grant={grant}"),
            await self.client.get(
                f"/api/v1/services/rooms/{ROOM}/music/tracks/{other}/audio?grant="
                + playback.grant(keys.derive("other-secret", keys.MUSIC), ROOM, other, now() + 10_000)
            ),
        ]
        for reply in replies:
            self.assertEqual(reply.status_code, 403)
            self.assertEqual(reply.json(), {"detail": "Пропуск к треку недействителен"})
            self.assertEqual(reply.headers["cache-control"], "no-store")
        # Просроченный пропуск своего трека — тот же ответ.
        expired = playback.grant(KEY, ROOM, item["id"], now() - 1)
        reply = await self.client.get(f"/api/v1/services/rooms/{ROOM}/music/tracks/{item['id']}/audio?grant={expired}")
        self.assertEqual((reply.status_code, reply.json()), (403, {"detail": "Пропуск к треку недействителен"}))

    async def test_only_the_queue_of_this_room_is_served(self):
        """Действующий пропуск трека, которого в очереди уже нет (ушёл в историю «назад» или удалён), — 404."""
        await self.music.enqueue(ROOM, track(self.store, "One"))
        item = self.store.get(ROOM)["queue"][0]
        url = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
        state = self.store.get(ROOM)
        state["history"] = [state["queue"].pop(0)]
        self.store.save(state)
        self.assertTrue((self.store.files / item["playback"]).is_file())
        reply = await self.client.get(url)
        self.assertEqual((reply.status_code, reply.json()), (404, {"detail": "Файл трека больше недоступен"}))
        self.assertEqual(reply.headers["cache-control"], "no-store")
        # Пропуск на несуществующий трек этой комнаты — тоже 404, ничего не отдаётся.
        ghost = str(uuid.uuid4())
        value = playback.grant(KEY, ROOM, ghost, now() + 10_000)
        reply = await self.client.get(f"/api/v1/services/rooms/{ROOM}/music/tracks/{ghost}/audio?grant={value}")
        self.assertEqual(reply.status_code, 404)

    async def test_only_a_playback_file_is_served(self):
        """Поле `playback` подменить некому, но и тогда исходник или чужой путь этим адресом не достать."""
        await self.music.enqueue(ROOM, track(self.store, "One"))
        state = self.store.get(ROOM)
        item = state["queue"][0]
        for name in (item["file"], "../services.sqlite"):
            state["queue"][0]["playback"] = name
            self.store.save(state)
            url = playback.audio_url(KEY, ROOM, state["queue"][0], now(), TRACK_TTL)
            self.assertEqual((await self.client.get(url)).status_code, 404)

    async def test_without_a_secret_no_grant_opens_anything(self):
        await self.music.enqueue(ROOM, track(self.store, "One"))
        item = self.store.get(ROOM)["queue"][0]
        url = playback.audio_url(KEY, ROOM, item, now(), TRACK_TTL)
        self.app.state.music_key = None
        self.assertEqual((await self.client.get(url)).status_code, 403)

    def test_store_track_reads_without_copying(self):
        self.assertIsNone(self.store.track(ROOM, "nope"))
        state = self.store.get(ROOM)
        state["queue"].append({"id": "t1", "playback": None})
        self.store.save(state)
        self.assertIs(self.store.track(ROOM, "t1"), self.store.cache[ROOM]["queue"][0])
        self.assertIsNone(self.store.track(str(uuid.uuid4()), "t1"))

    async def test_time_is_the_server_clock(self):
        reply = await self.client.get("/api/v1/services/time")
        self.assertEqual(reply.status_code, 200)
        self.assertLess(abs(reply.json()["now"] - now()), 1000)
        self.assertEqual(reply.headers["cache-control"], "no-store")


if __name__ == "__main__":
    import unittest

    unittest.main()
