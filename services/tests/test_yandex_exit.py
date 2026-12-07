"""
Выход Яндекс Музыки наружу (`CINEMA_PROXY_YANDEX`).

07.12.2026: после переезда продукта в Германию Яндекс Музыка отвечает адресу сервера `451 Unavailable For Legal
Reasons` на каждый вопрос API — поиск, трек, вход; с российского узла тот же запрос проходит. Поэтому у Яндекса
свой выход, как у YouTube и ivi: и API (`ClientAsync`), и скачивание аудиофайла с обложкой (`Yandex.http`) идут
через прокси площадки. Проверка поведенческая: поддельный прокси на петле записывает, куда его просили
соединить, — до настоящего Яндекса тест не доходит.
"""

import asyncio
import os
import unittest
from unittest.mock import patch

import httpx

from test_services import Fixture
from cord_services.app import create_app
from cord_services.cinema.facade import MUSIC_ONLY
from cord_services.cinema.providers import PROVIDERS
from cord_services.sources import GATES
from cord_services.yandex import Yandex


class FakeProxy:
    """Прокси, который запоминает строку запроса и заголовки и отказывает (`403`)."""

    async def start(self):
        self.seen: list[tuple[str, list[str]]] = []
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        port = self.server.sockets[0].getsockname()[1]
        self.url = f"http://cord:s3cret-pass@127.0.0.1:{port}"
        return self

    async def handle(self, reader, writer):
        line = (await reader.readline()).decode().strip()
        headers = []
        while True:
            header = await reader.readline()
            if header in (b"\r\n", b"\n", b""):
                break
            headers.append(header.decode().strip())
        self.seen.append((line, headers))
        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        writer.close()

    async def stop(self):
        self.server.close()
        await self.server.wait_closed()


class YandexExitTests(Fixture):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.proxy = await FakeProxy().start()

    async def asyncTearDown(self):
        await self.proxy.stop()
        await super().asyncTearDown()

    def connects(self):
        return [line for line, _ in self.proxy.seen]

    async def test_api_questions_go_through_the_proxy(self):
        yandex = Yandex(self.store, self.app.state.music, "s" * 32, proxy=self.proxy.url)
        with self.assertRaises(Exception):
            await asyncio.wait_for(yandex.client_factory("token").account_status(), 10)
        self.assertEqual(self.connects(), ["CONNECT api.music.yandex.net:443 HTTP/1.1"])
        headers = self.proxy.seen[0][1]
        self.assertTrue(any(h.lower().startswith("proxy-authorization: basic ") for h in headers), headers)

    async def test_device_login_goes_through_the_proxy(self):
        yandex = Yandex(self.store, self.app.state.music, "s" * 32, proxy=self.proxy.url)
        with self.assertRaises(Exception):
            await asyncio.wait_for(yandex.client_factory().request_device_code(device_name="Cord"), 10)
        self.assertEqual(len(self.connects()), 1)
        self.assertRegex(self.connects()[0], r"^CONNECT oauth\.yandex\.\w+:443 ")

    async def test_audio_and_cover_downloads_go_through_the_proxy(self):
        yandex = Yandex(self.store, self.app.state.music, "s" * 32, proxy=self.proxy.url)
        try:
            with self.assertRaises(httpx.ProxyError):
                await yandex.http.get("https://s123iva.storage.yandex.net/get-mp3/x")
        finally:
            await yandex.http.aclose()
        self.assertEqual(self.connects(), ["CONNECT s123iva.storage.yandex.net:443 HTTP/1.1"])

    async def test_without_an_exit_yandex_is_reached_directly(self):
        yandex = Yandex(self.store, self.app.state.music, "s" * 32)
        try:
            self.assertIsNone(yandex.client_factory("token")._request.proxy_url)
            self.assertIsNone(yandex.proxy)
        finally:
            await yandex.http.aclose()

    async def test_the_app_takes_the_exit_from_cinema_proxy_yandex(self):
        with patch.dict(os.environ, {"CINEMA_PROXY_YANDEX": self.proxy.url}):
            app = create_app(self.root, self.core, telegram_enabled=False)
        self.assertEqual(app.state.yandex.proxy, self.proxy.url)
        # Пароль прокси не виден в `repr`: журналы его не получат.
        self.assertNotIn("s3cret-pass", repr(app.state.yandex))

    async def test_the_general_exit_is_not_forced_on_yandex(self):
        # Общий `CINEMA_PROXY` — выход кинозала; Яндекс берёт только свой, иначе смена выхода кинозала
        # (например, на зарубежный ради YouTube) молча унесла бы и Яндекс за границу.
        with patch.dict(os.environ, {"CINEMA_PROXY": self.proxy.url}, clear=False):
            os.environ.pop("CINEMA_PROXY_YANDEX", None)
            app = create_app(self.root, self.core, telegram_enabled=False)
        self.assertIsNone(app.state.yandex.proxy)


class KnownExitNames(unittest.TestCase):
    def test_every_music_only_platform_is_a_known_exit_name(self):
        # `CINEMA_PROXY_SOUNDCLOUD` и `CINEMA_PROXY_YANDEX` — не опечатки: кинозал не пишет о них «незнакомая площадка».
        cinema = {kind.id for kind in PROVIDERS}
        self.assertEqual(set(GATES) - cinema, set(MUSIC_ONLY))
