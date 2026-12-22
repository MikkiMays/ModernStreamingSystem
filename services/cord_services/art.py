"""Картинки найденных треков: с нашего адреса, а не с площадки (22.12.2026).

Браузер Cord чужие картинки не грузит (CSP `img-src 'self'`), и площадке незачем знать, кто во встрече что ищет.
У трека в очереди обложка — файл (`covers.py`); у найденного файла ещё нет, и заводить его ради строки, которую
пролистают, незачем. Поэтому в выдаче — подписанный адрес, а картинку по нему приносит служба.

АДРЕС ОТКРЫВАЕТ ТОЛЬКО ТО, ЧТО ПОДПИСАЛИ МЫ, и только с хостов картинок двух площадок: без подписи маршрут был
бы открытым прокси. Входа он не просит: `<img>` заголовок не пошлёт, а в картинке из открытого каталога нет
ничего личного. Размер, вид и срок ограничены; перенаправления не разрешены.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
from collections.abc import Callable
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Response

PATH = "/api/v1/services/music/art"
# Хост картинки → площадка, чьим выходом за ней идут.
HOSTS = {"i.ytimg.com": "youtube", "avatars.yandex.net": "yandex"}
# Миниатюра — десятки килобайт; больше — не миниатюра.
LIMIT = 512 * 1024
KINDS = {"image/jpeg", "image/png", "image/webp"}
LONGEST = 500
TIMEOUT = httpx.Timeout(8, connect=5)


class Art:
    """`client(площадка)` — клиент с её выходом наружу. Ключа нет (в бою не бывает) — картинок в выдаче нет."""

    def __init__(self, key: bytes | None, client: Callable[[str], httpx.AsyncClient]):
        self.key, self.client = key, client

    def _seal(self, url: str) -> str:
        digest = hmac.new(self.key, b"art\n" + url.encode(), hashlib.sha256).digest()
        return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()

    @staticmethod
    def _platform(url: str) -> str | None:
        try:
            parts = urlsplit(url)
            plain = parts.scheme == "https" and parts.port in (None, 443) and "@" not in parts.netloc
        except ValueError:
            return None
        return HOSTS.get(parts.hostname or "") if plain else None

    def address(self, url: str) -> str | None:
        """Наш адрес этой картинки; `None` — хост не из списка или подписать нечем."""
        if not self.key or len(url) > LONGEST or self._platform(url) is None:
            return None
        return PATH + "?" + urlencode({"u": url, "s": self._seal(url)})

    async def fetch(self, url: str) -> tuple[bytes, str] | None:
        """Картинка и её вид — или `None`: не ответили, не картинка, слишком велика."""
        platform = self._platform(url)
        if platform is None:
            return None
        try:
            async with self.client(platform).stream(
                "GET", url, timeout=TIMEOUT, follow_redirects=False
            ) as response:
                kind = response.headers.get("content-type", "").split(";")[0].strip().lower()
                if response.status_code != 200 or kind not in KINDS:
                    return None
                data = bytearray()
                async for piece in response.aiter_bytes(65536):
                    data += piece
                    if len(data) > LIMIT:
                        return None
                return bytes(data), kind
        except httpx.HTTPError:
            return None

    async def open(self, url: str, seal: str) -> Response:
        try:
            good = bool(self.key) and hmac.compare_digest(self._seal(url).encode(), seal.encode())
        except UnicodeEncodeError:
            good = False
        if not good:
            raise HTTPException(403, "Ссылка не подписана этим сервером")
        found = await self.fetch(url)
        if found is None:
            raise HTTPException(404, "Картинки нет")
        return Response(
            found[0],
            media_type=found[1],
            headers={"Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff"},
        )


def routes(art: Art) -> APIRouter:
    router = APIRouter()

    @router.get(PATH)
    async def picture(u: str = "", s: str = ""):
        return await art.open(u, s)

    return router
