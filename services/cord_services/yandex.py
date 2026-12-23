"""Yandex Music provider through the maintained, unofficial yandex-music client.

Device Flow keeps passwords on Yandex. Only complete, account-authorized audio
is accepted; previews and DRM containers are never promoted to full tracks.

ВХОД БЕЗ ВСТРЕЧИ (R39, DECISIONS Р-15). Аккаунт комнаты подключается кодом устройства, и токен
остаётся на сервере в области встречи. «Настройки → Аккаунты» встречи не знают: там тот же код
устройства (`/services/yandex/device`), но токен отдаётся устройству один раз — оно хранит его там же,
где вставленный вручную, и подставляет при добавлении музыки, — а на сервере от входа остаётся только
зашифрованный код устройства, пока вход не кончился. Заголовка входа у этих маршрутов нет, поэтому
новых входов — не больше `DEVICE_PER_MINUTE` в минуту с адреса.

ПОВТОР (22.12.2026). API Яндекса ограничивает частоту по адресу сервера: в замере без аккаунта четвёртый
запрос за 0,6 с получал `429` с капчей, а через 0,7 с тот же вопрос проходил. Одно добавление трека — три
запроса подряд, поэтому мигнувший отказ повторяется здесь (`PAUSES`), а не показывается человеку. Повторяются
только вопросы и скачивание; в очередь трек ставится один раз, после них. Каждая неудача — строка журнала:
шаг и вид отказа, без токена, адреса, запроса и трека.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import uuid
from typing import Any, Awaitable, Callable
from urllib.parse import urlparse

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Header, HTTPException, Request
from fastapi import Path as Segment
from pydantic import BaseModel, Field
from yandex_music import ClientAsync
from yandex_music.utils.request_async import Request as YandexRequest
from yandex_music.exceptions import (
    BadRequestError,
    DeviceAuthError,
    NetworkError,
    NotFoundError,
    UnauthorizedError,
    YandexMusicError,
)

from . import covers
from .accounts import Vault
from .cinema.limits import Window
from .cinema.reach import Reach
from .sources import MUSIC as MUSIC_WORDS
from .sources import YANDEX_GATE
from .media import LONGEST, MAX_FILE, probe
from .refusal import Refusal
from .store import TRACK_TTL, now

# Новых входов по коду без встречи в минуту с одного адреса: человеку хватает одного-двух (код живёт
# пять минут), а больше — это уже чужой скрипт, который гоняет Яндекс через наш сервер.
DEVICE_PER_MINUTE = 5
# Паузы перед повторами: предел частоты отпускает меньше чем за секунду.
PAUSES = (0.7, 1.5)
# Срок одного вопроса к API вместе с повторами: каждую попытку сама библиотека обрывает через 5 с.
DEADLINE = 15
# Скачивание с повторами — не дольше: всё это время добавления комнаты ждут друг друга, а браузер — 180 с.
DOWNLOAD_SECONDS = 110
# Код ответа в тексте ошибки библиотеки: «… (429): b'…'». Сам текст в журнал не идёт — в нём тело ответа.
STATUS = re.compile(r"\((\d{3})\): b['\"]")
# Вход без встречи: код устройства, токен которого уходит устройству, а не в сейф комнаты.
OWN_DEVICE = "yandex-device-own"
# Хосты страницы входа, которые может назвать Яндекс: другой адрес под QR-кодом не показывается.
SIGN_IN_HOSTS = ("ya.ru", "oauth.yandex.ru", "passport.yandex.ru", "id.yandex.ru")


logger = logging.getLogger(__name__)


class Unserved(Exception):
    """Хранилище ответило не файлом: адрес протух, предел частоты, сбой."""


def answered(error: BaseException) -> int | None:
    """Код ответа Яндекса, если ошибка — ответ; `None` — обрыв, срок или непонятое тело."""
    if isinstance(error, BadRequestError):
        return 400
    if isinstance(error, NotFoundError):
        return 404
    found = STATUS.search(str(error)) if isinstance(error, NetworkError) else None
    return int(found[1]) if found else None


def passing(error: BaseException) -> bool:
    """Пройдёт ли отказ сам: предел частоты, сбой у Яндекса, сеть. Остальные ответы повтор не изменит."""
    status = answered(error)
    return status is None or status == 429 or status >= 500


def reason(error: BaseException) -> str:
    """Причина для журнала: вид ошибки и код ответа — без её текста."""
    if isinstance(error, Unserved):
        return str(error)
    status = answered(error)
    return type(error).__name__ + (f" {status}" if status else "")


def client_address(request: Request) -> str:
    """
    Адрес собеседника, каким его видел шлюз: последний в `X-Forwarded-For` (Caddy дописывает его сам,
    подставленное браузером остаётся левее), без шлюза — адрес соединения.
    """
    forwarded = request.headers.get("x-forwarded-for", "")
    last = forwarded.rsplit(",", 1)[-1].strip()
    if last:
        return last
    return request.client.host if request.client else ""


def sign_in_page(url: str) -> None:
    """Страница входа — только Яндекса: чужой адрес под QR-кодом увёл бы пароль человека не туда."""
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in SIGN_IN_HOSTS:
        raise HTTPException(502, "Яндекс ответил не так, как ожидалось — попробуйте позже")


class Yandex:
    def __init__(
        self, store, music, secret: str, reach: Reach | None = None, proxy: str | None = None
    ):
        self.store, self.music = store, music
        # Картинки найденного (`art.py`) — ставит `app.py`; нет — выдача без них.
        self.art = None
        # Выход наружу (`CINEMA_PROXY_YANDEX`): Яндекс Музыка отвечает `451 Unavailable For Legal Reasons`
        # адресам вне России (с 07.12.2026 продукт в Германии — так на каждый вопрос), поэтому и API, и
        # аудиофайл с обложкой идут через прокси площадки. Общий `CINEMA_PROXY` сюда не берётся: выход
        # кинозала бывает зарубежным (YouTube), и Яндекс ушёл бы с ним. В нём пароль — в журнал не пишется.
        self.proxy = proxy
        # Автомат площадки (`cinema/reach.py`, общий с кинозалом и музыкой): три сбоя сети подряд —
        # и Яндекс на время признан недоступным, вопросы к нему получают отказ сразу, а не через 15 с.
        self.reach = reach
        # Сейф общий для всех сохранённых входов (`cord_services.accounts.Vault`); Яндекс —
        # первый его жилец, под своим именем провайдера в общей таблице `integrations`.
        self.vault = Vault(store.db, secret)
        self.client_factory = self.client_for
        self.http = httpx.AsyncClient(
            timeout=httpx.Timeout(30, connect=8), follow_redirects=False, proxy=proxy
        )
        self.devices = Window(DEVICE_PER_MINUTE, 60, "Слишком много запросов. Подождите минуту")
        # Один вопрос к Яндексу разом на код входа без встречи; замок уходит вместе с кодом.
        self.device_locks: dict[str, asyncio.Lock] = {}
        logging.getLogger("yandex_music").setLevel(logging.ERROR)

    def client_for(self, token: str | None = None) -> ClientAsync:
        """Клиент API Яндекс Музыки — с выходом площадки, если он задан (вход по коду, поиск, трек)."""
        if self.proxy:
            return ClientAsync(token, request=YandexRequest(proxy_url=self.proxy))
        return ClientAsync(token)

    def account(self, scope):
        return self.vault.get("yandex", scope)

    def save(self, scope, value):
        self.vault.put("yandex", scope, value)

    def status(self, scope):
        account = self.account(scope)
        active = bool(
            account and (not account.get("expiresAt") or account["expiresAt"] > now())
        )
        return {"connected": active, "name": account.get("name") if active else None}

    def sweep_rooms(self, alive: set[str]) -> int:
        """Сейфы комнат, которых у музыки больше нет (R157).

        Подключённый к встрече аккаунт лежит в сейфе под `room:<id>`, и раньше эти записи не
        удалялись никогда: токены закончившихся встреч копились зашифрованными, хотя Р-15 обещает
        «на сервере не хранится». Комната музыки живёт, пока ею пользуются (`Store.cleanup`), —
        вместе с ней уходит и её вход.
        """
        removed = 0
        for scope in self.vault.scopes("yandex"):
            if not scope.startswith("room:") or scope[len("room:") :] in alive:
                continue
            # Подключили, а музыку ещё не включали — комнаты у музыки нет, но вход свежий: сутки
            # ему дают, как треку в очереди. У старых записей без `savedAt` срок давно вышел.
            account = self.vault.get("yandex", scope) or {}
            if (account.get("savedAt") or 0) > now() - TRACK_TTL:
                continue
            self.vault.delete("yandex", scope)
            removed += 1
        return removed

    def disconnect(self, scope):
        self.vault.delete("yandex", scope)
        pending = self.store.state("yandex-pending:" + scope)
        if pending:
            self.store.delete_claim(pending)
        return self.status(scope)

    async def request(self, ask: Callable[[], Awaitable[Any]], step: str = "вопрос", room: str | None = None):
        """Вопрос к API: `ask` зовётся заново на каждый повтор, `step` — его имя в журнале."""
        if self.reach is not None:
            # Срок у вопроса свой, автомат только считает исход (один на все повторы) и держит полосы.
            return await self.reach.call(
                YANDEX_GATE, lambda: self._request(ask, step), None, MUSIC_WORDS, room=room
            )
        return await self._request(ask, step)

    async def _request(self, ask: Callable[[], Awaitable[Any]], step: str):
        failure: BaseException | None = None
        try:
            async with asyncio.timeout(DEADLINE):
                for attempt in range(len(PAUSES) + 1):
                    try:
                        return await ask()
                    except UnauthorizedError:
                        logger.warning("музыка: Яндекс, %s: вход отклонён", step)
                        raise HTTPException(
                            401, "Яндекс Музыка отклонила авторизацию. Подключите аккаунт заново"
                        ) from None
                    except (YandexMusicError, httpx.HTTPError, TimeoutError) as error:
                        failure = error
                        logger.warning("музыка: Яндекс, %s: %s (попытка %d)", step, reason(error), attempt + 1)
                        if attempt == len(PAUSES) or not passing(error):
                            raise self._failed(error) from None
                    await asyncio.sleep(PAUSES[attempt])
        except TimeoutError as late:
            logger.warning("музыка: Яндекс, %s: нет ответа за %s с", step, DEADLINE)
            raise self._failed(failure or late) from None

    @staticmethod
    def _failed(error: BaseException) -> HTTPException:
        if answered(error) == 429:
            return Refusal(
                503,
                "MUSIC_BUSY",
                "Яндекс Музыка ограничила частоту запросов — повторите через минуту",
                headers={"Retry-After": "60"},
                extra={"source": "yandex"},
            )
        return HTTPException(502, "Яндекс Музыка временно не ответила. Повторите запрос")

    async def connect(self, scope, token, expires_in=None):
        status = await self.request(lambda: self.client_factory(token).account_status(), "вход")
        if not status or not status.account or not status.account.uid:
            raise HTTPException(401, "Не удалось подтвердить аккаунт Яндекс Музыки")
        name = status.account.display_name or status.account.login or "Яндекс Музыка"
        self.save(
            scope,
            {
                "token": token,
                "name": name[:120],
                "expiresAt": now() + expires_in * 1000 if expires_in else None,
                # Когда подключили — уборке (R157): вход комнаты без музыки живёт сутки.
                "savedAt": now(),
            },
        )
        return self.status(scope)

    async def start_auth(self, scope, member_id=None):
        async with self.music.locks["yandex-auth:" + scope]:
            pending = self.store.state("yandex-pending:" + scope)
            value = self.store.claim(pending) if pending else None
            if value and value["kind"] == "yandex-device" and value.get("member") == member_id:
                return self.auth_public(pending, value)
            code = await self.request(
                lambda: self.client_factory().request_device_code(device_name="Cord"), "код входа"
            )
            token = secrets.token_urlsafe(24)
            value = {
                "kind": "yandex-device",
                "scope": scope,
                # Кто начал вход (R157): токен устройству отдаётся только ему, а опросить вход по
                # чужому `auth_id` другой участник той же комнаты не может.
                "member": member_id,
                # Сырой Fernet, а не `vault.seal`: код устройства должен падать `InvalidToken`
                # при порче, а не тихо становиться `None`, — ровно как отвечало на это место
                # до выноса сейфа в отдельный модуль.
                "device": self.vault.fernet.encrypt(code.device_code.encode()).decode(),
                "userCode": code.user_code,
                "verificationUrl": code.verification_url,
                "interval": max(5, code.interval),
                "expiresAt": now() + code.expires_in * 1000,
                "nextPoll": now() + max(5, code.interval) * 1000,
            }
            sign_in_page(code.verification_url)
            self.store.put_claim(token, value, code.expires_in * 1000)
            self.store.set_state("yandex-pending:" + scope, token)
            return self.auth_public(token, value)

    @staticmethod
    def auth_public(token, value):
        return {
            "id": token,
            "userCode": value["userCode"],
            "verificationUrl": value["verificationUrl"],
            "interval": value["interval"],
            "expiresAt": value["expiresAt"],
            "status": "pending",
        }

    async def poll_auth(self, scope, token, member_id=None):
        async with self.music.locks["yandex-auth:" + scope]:
            completed = self.store.receipt("yandex-auth:" + scope, token)
            if completed:
                # Повтор после входа: аккаунт подключён, а токен второй раз не отдаётся (Р-15).
                return {"status": "connected", **self.status(scope)}
            value = self.store.claim(token)
            if (
                not value
                or value["kind"] != "yandex-device"
                or value["scope"] != scope
                or value.get("member") != member_id
            ):
                raise HTTPException(410, "Код входа истёк. Получите новый")
            if now() < value["nextPoll"]:
                return self.auth_public(token, value)
            try:
                code = self.vault.fernet.decrypt(value["device"].encode()).decode()
                authorization = await asyncio.wait_for(
                    self.client_factory().poll_device_token(code), 15
                )
            except DeviceAuthError as error:
                if "slow_down" in str(error):
                    value["interval"] += 5
                    authorization = None
                else:
                    self.store.delete_claim(token)
                    raise HTTPException(
                        410, "Вход отменён или код истёк. Получите новый"
                    ) from None
            except (YandexMusicError, TimeoutError, InvalidToken):
                raise HTTPException(
                    502, "Не удалось проверить вход в Яндекс. Повторите"
                ) from None
            if authorization:
                status = await self.connect(
                    scope, authorization.access_token, authorization.expires_in
                )
                self.store.remember("yandex-auth:" + scope, token, {"done": True})
                self.store.delete_claim(token)
                # Токен — и устройству того, кто входил (R157, Р-43): один раз, как у входа без
                # встречи. Иначе он жил только в сейфе этой комнаты, и следующая встреча снова
                # просила QR — «после перезахода токен отваливается».
                return {"status": "connected", **status, "token": authorization.access_token}
            value["nextPoll"] = now() + value["interval"] * 1000
            self.store.db.execute(
                "UPDATE claims SET body=? WHERE token=?", (json.dumps(value), token)
            )
            return self.auth_public(token, value)

    # --- вход без встречи (R39) ----------------------------------------------------------------

    def limit_device(self, address: str) -> None:
        """Не больше `DEVICE_PER_MINUTE` новых входов в минуту с адреса — отказ с кодом, как у ядра."""
        try:
            self.devices.take(address)
        except HTTPException as limited:
            raise Refusal(
                429,
                "RATE_LIMITED",
                "Слишком много запросов. Подождите минуту",
                headers=limited.headers,
            ) from None

    async def start_device(self):
        """Новый код устройства для входа без встречи: QR, код для ввода и страница Яндекса."""
        code = await self.request(
            lambda: self.client_factory().request_device_code(device_name="Cord"), "код входа"
        )
        sign_in_page(code.verification_url)
        token = secrets.token_urlsafe(24)
        value = {
            "kind": OWN_DEVICE,
            "device": self.vault.fernet.encrypt(code.device_code.encode()).decode(),
            "userCode": code.user_code,
            "verificationUrl": code.verification_url,
            "interval": max(5, code.interval),
            "expiresAt": now() + code.expires_in * 1000,
            "nextPoll": now() + max(5, code.interval) * 1000,
        }
        self.store.put_claim(token, value, code.expires_in * 1000)
        return self.auth_public(token, value)

    async def poll_device(self, token):
        """
        Подтвердил ли человек вход. Подтвердил — токен и имя аккаунта уходят устройству один раз, а код
        забывается: второй вопрос получит 410. Раньше срока (`nextPoll`) Яндекс не спрашивается.
        """
        lock = self.device_locks.setdefault(token, asyncio.Lock())
        try:
            async with lock:
                return await self._poll_device(token)
        finally:
            if self.store.claim(token) is None:
                self.device_locks.pop(token, None)

    async def _poll_device(self, token):
        value = self.store.claim(token)
        if not value or value.get("kind") != OWN_DEVICE:
            raise HTTPException(410, "Код входа истёк. Получите новый")
        if now() < value["nextPoll"]:
            return self.auth_public(token, value)
        try:
            code = self.vault.fernet.decrypt(value["device"].encode()).decode()
            authorization = await asyncio.wait_for(
                self.client_factory().poll_device_token(code), 15
            )
        except DeviceAuthError as error:
            if "slow_down" in str(error):
                value["interval"] += 5
                authorization = None
            else:
                self.store.delete_claim(token)
                raise HTTPException(
                    410, "Вход отменён или код истёк. Получите новый"
                ) from None
        except (YandexMusicError, TimeoutError, InvalidToken):
            raise HTTPException(
                502, "Не удалось проверить вход в Яндекс. Повторите"
            ) from None
        if authorization:
            self.store.delete_claim(token)
            return {
                "status": "connected",
                "token": authorization.access_token,
                "name": await self.account_name(authorization.access_token),
            }
        value["nextPoll"] = now() + value["interval"] * 1000
        self.store.db.execute(
            "UPDATE claims SET body=? WHERE token=?", (json.dumps(value), token)
        )
        return self.auth_public(token, value)

    async def account_name(self, token):
        """Имя аккаунта для строки «Подключено» — или `None`: без имени вход всё равно состоялся."""
        try:
            status = await asyncio.wait_for(self.client_factory(token).account_status(), 8)
        except (YandexMusicError, httpx.HTTPError, TimeoutError):
            return None
        account = getattr(status, "account", None)
        name = account and (account.display_name or account.login)
        return name[:120] if name else None

    def cancel_device(self, token):
        value = self.store.claim(token)
        if value and value.get("kind") == OWN_DEVICE:
            self.store.delete_claim(token)
        self.device_locks.pop(token, None)
        return {"cancelled": True}

    def client(self, scope):
        account = self.account(scope)
        if not account or not self.status(scope)["connected"]:
            raise HTTPException(
                401, "Сначала подключите аккаунт Яндекс Музыки в интеграциях Cord"
            )
        return self.client_factory(account["token"])

    @staticmethod
    def track_public(track):
        return {
            "id": str(track.id),
            "title": str(track.title or "Без названия")[:180],
            "artist": ", ".join(a.name for a in (track.artists or []))[:120],
            "duration": (track.duration_ms or 0) / 1000,
            # Длиннее часа очередь не возьмёт (`add`) — в выдаче он сразу недоступен (R116).
            "available": bool(track.available)
            and (track.duration_ms or 0) <= LONGEST * 1000,
        }

    async def search(self, scope, query):
        client = self.client(scope)
        query = query.strip()
        if re.fullmatch(r"\d{1,18}", query):
            tracks = await self.request(lambda: client.tracks([query]), "трек")
        elif query.startswith(("https://", "http://")):
            parsed = urlparse(query)
            if parsed.hostname not in (
                "music.yandex.ru",
                "music.yandex.com",
                "music.yandex.kz",
                "music.yandex.by",
                "music.yandex.uz",
            ):
                raise HTTPException(
                    400, "Вставьте ссылку на трек Яндекс Музыки или введите название"
                )
            match = re.search(r"/(?:track|tracks)/(\d+)(?:/|$)", parsed.path)
            if not match:
                raise HTTPException(
                    400,
                    "Пока поддерживаются ссылки на отдельные треки. Альбом можно найти по названию",
                )
            tracks = await self.request(lambda: client.tracks([match[1]]), "трек")
        else:
            result = await self.request(lambda: client.search(query, type_="track"), "поиск")
            tracks = result.tracks.results if result and result.tracks else []
        # Больше десяти панель не показывает (`MusicSearch.tsx`).
        return [{**self.track_public(t), "thumbnail": self.thumbnail(t)} for t in tracks[:10]]

    def thumbnail(self, track) -> str | None:
        uri = self.cover_uri(track)
        return self.art.address("https://" + uri.replace("%%", "100x100")) if uri and self.art else None

    @staticmethod
    def cover_uri(track) -> str | None:
        """Шаблон адреса обложки (`avatars.yandex.net/…/%%`): трека, а нет — его альбома."""
        uri = getattr(track, "cover_uri", None)
        if not isinstance(uri, str) or not uri:
            albums = getattr(track, "albums", None)
            uri = getattr(albums[0], "cover_uri", None) if isinstance(albums, list) and albums else None
        return uri if isinstance(uri, str) and uri else None

    @staticmethod
    def download_url(value):
        parsed = urlparse(value)
        host = parsed.hostname or ""
        if (
            parsed.scheme not in ("https", "http")
            or parsed.username
            or parsed.password
            or parsed.port not in (None, 80, 443)
            or not any(
                host.endswith("." + suffix)
                for suffix in (
                    "yandex.ru",
                    "yandex.net",
                    "yandex.com",
                    "yandex.kz",
                    "yandex.by",
                    "yandex.uz",
                )
            )
        ):
            raise HTTPException(502, "Яндекс Музыка не отдала трек — попробуйте другой")
        return parsed._replace(scheme="https", netloc=host).geturl()

    async def cover(self, track) -> str | None:
        """Обложка альбома трека — своим файлом (`covers.py`) или `None`, если не вышло.

        Адрес обложки Яндекс отдаёт шаблоном `avatars.yandex.net/…/%%`, размер подставляется вместо
        `%%`. Хост проверяется тем же правилом, что и адрес звука; картинка не дороже звука: не
        вышло за десять секунд — трек идёт без неё.
        """
        uri = self.cover_uri(track)
        if uri is None:
            return None
        try:
            url = self.download_url("https://" + uri.replace("%%", "400x400"))

            async def fetch() -> bytes | None:
                async with self.http.stream("GET", url) as response:
                    if response.status_code != 200:
                        return None
                    data = bytearray()
                    async for chunk in response.aiter_bytes(65536):
                        data += chunk
                        if len(data) > covers.SOURCE_LIMIT:
                            return None
                    return bytes(data)

            data = await asyncio.wait_for(fetch(), 10)
        except (HTTPException, httpx.HTTPError, TimeoutError):
            return None
        return await covers.from_bytes(data, self.store.files) if data else None

    async def _direct(self, client, track_id) -> str:
        """Прямой адрес лучшего звука трека. Живёт около минуты — перед повтором скачивания спрашивается заново."""
        infos = await self.request(lambda: client.tracks_download_info(track_id), "варианты звука")
        # Одного трека Яндекс предлагает несколько вариантов, и берётся лучший доступный,
        # а не первый попавшийся: сначала без потерь, затем по битрейту, при равном —
        # aac выше mp3. Раньше фильтр отбрасывал всё, кроме mp3, поэтому аккаунт с более
        # качественным вариантом всё равно слушал mp3.
        rank = {"flac": 3, "aac": 2, "mp3": 1}
        full = sorted(
            [i for i in infos or [] if not i.preview and i.codec in rank],
            key=lambda i: (
                rank[i.codec] == 3,
                i.bitrate_in_kbps or 0,
                rank[i.codec],
            ),
            reverse=True,
        )
        if not full:
            raise HTTPException(
                403,
                "Аккаунт не получил полный аудиофайл. Проверьте подписку Яндекс Плюс и доступность трека",
            )
        self.download_url(full[0].download_info_url)
        return self.download_url(
            await self.request(lambda: full[0].get_direct_link_async(), "адрес звука")
        )

    async def _download(self, client, track_id, url, path) -> None:
        """
        Звук целиком в файл. Оборвалось или адрес протух — ещё раз, по новому адресу и с начала файла: в очередь
        трек встаёт только после, поэтому повтор дубля не даёт.
        """
        for attempt in range(len(PAUSES) + 1):
            try:
                return await self._fetch(url, path)
            except (Unserved, httpx.HTTPError) as error:
                path.unlink(missing_ok=True)
                logger.warning("музыка: Яндекс, звук: %s (попытка %d)", reason(error), attempt + 1)
                if attempt == len(PAUSES):
                    raise HTTPException(
                        502, "Яндекс Музыка не отдала трек целиком — повторите или выберите другой"
                    ) from None
            await asyncio.sleep(PAUSES[attempt])
            url = await self._direct(client, track_id)

    async def _fetch(self, url, path) -> None:
        for _ in range(4):
            async with self.http.stream("GET", url) as response:
                if response.is_redirect:
                    url = self.download_url(response.headers.get("location", ""))
                    continue
                if response.status_code != 200:
                    raise Unserved(f"ответ {response.status_code}")
                if int(response.headers.get("content-length", "0")) > MAX_FILE:
                    raise HTTPException(413, "Аудиофайл превышает 50 МБ")
                size = 0
                with path.open("xb") as output:
                    async for chunk in response.aiter_bytes(65536):
                        size += len(chunk)
                        if size > MAX_FILE:
                            raise HTTPException(413, "Аудиофайл превышает 50 МБ")
                        output.write(chunk)
                return
        raise Unserved("переадресация по кругу")

    async def enqueue(self, room_id, scope, track_id, command_id, actor):
        async with self.music.locks["yandex-enqueue:" + room_id]:
            receipt = self.store.receipt("yandex-enqueue:" + room_id, command_id)
            if receipt:
                if receipt["trackId"] != track_id or receipt["scope"] != scope:
                    raise HTTPException(409, "Это действие уже выполнено")
                return self.store.public(room_id)
            client = self.client(scope)
            tracks = await self.request(lambda: client.tracks([track_id]), "трек")
            if not tracks or not tracks[0].available:
                raise HTTPException(
                    404, "Этот трек недоступен для подключённого аккаунта"
                )
            track = tracks[0]
            if not track.duration_ms or track.duration_ms > LONGEST * 1000:
                raise HTTPException(400, "Максимальная длительность трека — 60 минут")
            url = await self._direct(client, track_id)
            self.music.check_quota(room_id, 0)
            key = str(uuid.uuid4())
            path = self.store.files / key
            cover = None
            try:
                try:
                    async with asyncio.timeout(DOWNLOAD_SECONDS):
                        await self._download(client, track_id, url, path)
                except TimeoutError:
                    logger.warning("музыка: Яндекс, звук: дольше %d с", DOWNLOAD_SECONDS)
                    raise HTTPException(
                        504, "Яндекс Музыка отдаёт трек слишком медленно — попробуйте ещё раз"
                    ) from None
                metadata = await probe(path)
                if metadata["duration"] < track.duration_ms / 1000 - 5:
                    raise HTTPException(
                        403,
                        "Яндекс вернул только фрагмент трека. Проверьте доступ аккаунта к полной версии",
                    )
                public = self.track_public(track)
                cover = await self.cover(track)
                result = await self.music.enqueue(
                    room_id,
                    {
                        **public,
                        "id": key,
                        "file": key,
                        "duration": metadata["duration"],
                        "source": "yandex",
                        "addedBy": actor,
                        "createdAt": now(),
                        "cover": cover,
                    },
                )
                self.store.remember(
                    "yandex-enqueue:" + room_id,
                    command_id,
                    {"scope": scope, "trackId": track_id},
                )
                return result
            except BaseException:
                if not any(t["id"] == key for t in self.store.get(room_id)["queue"]):
                    path.unlink(missing_ok=True)
                    if cover:
                        (self.store.files / cover).unlink(missing_ok=True)
                raise


class Search(BaseModel):
    query: str = Field(min_length=1, max_length=300)


class Enqueue(BaseModel):
    trackId: str = Field(pattern=r"^\d{1,18}$")
    commandId: uuid.UUID


class Token(BaseModel):
    token: str = Field(min_length=20, max_length=1000, pattern=r"^[A-Za-z0-9_.-]+$")


# Номер входа без встречи — `secrets.token_urlsafe(24)`: 32 знака base64url.
DEVICE_ID = Segment(pattern=r"^[A-Za-z0-9_-]{16,64}$")


def device_routes(yandex):
    """Вход по коду устройства без встречи (R39): «Настройки → Аккаунты», токен — устройству."""
    router = APIRouter(prefix="/api/v1/services/yandex/device")

    @router.post("")
    async def start(request: Request):
        yandex.limit_device(client_address(request))
        return await yandex.start_device()

    @router.post("/{device_id}")
    async def poll(device_id: str = DEVICE_ID):
        return await yandex.poll_device(device_id)

    @router.delete("/{device_id}")
    async def cancel(device_id: str = DEVICE_ID):
        return yandex.cancel_device(device_id)

    return router


def routes(yandex, core):
    router = APIRouter(prefix="/api/v1/services/rooms/{room_id}/yandex")

    async def scope_for(room_id, authorization, action):
        _, member = await core.member(room_id, authorization, action=action)
        return "room:" + room_id, member

    @router.get("")
    async def status(room_id: str, authorization: str = Header()):
        scope, _ = await scope_for(room_id, authorization, "yandex.connect")
        return yandex.status(scope)

    @router.delete("")
    async def disconnect(room_id: str, authorization: str = Header()):
        scope, _ = await scope_for(room_id, authorization, "yandex.disconnect")
        return yandex.disconnect(scope)

    @router.post("/token")
    async def token(room_id: str, value: Token, authorization: str = Header()):
        scope, _ = await scope_for(room_id, authorization, "yandex.connect")
        return await yandex.connect(scope, value.token)

    @router.post("/auth")
    async def auth(room_id: str, authorization: str = Header()):
        scope, member = await scope_for(room_id, authorization, "yandex.connect")
        return await yandex.start_auth(scope, member.get("id"))

    @router.post("/auth/{auth_id}")
    async def poll(room_id: str, auth_id: str, authorization: str = Header()):
        scope, member = await scope_for(room_id, authorization, "yandex.connect")
        return await yandex.poll_auth(scope, auth_id, member.get("id"))

    @router.delete("/auth/{auth_id}")
    async def cancel(room_id: str, auth_id: str, authorization: str = Header()):
        scope, _ = await scope_for(room_id, authorization, "yandex.connect")
        value = yandex.store.claim(auth_id)
        if value and value.get("scope") == scope:
            yandex.store.delete_claim(auth_id)
        return {"cancelled": True}

    @router.post("/search")
    async def search(room_id: str, value: Search, authorization: str = Header()):
        scope, _ = await scope_for(room_id, authorization, "yandex.search")
        return await yandex.search(scope, value.query)

    @router.post("/queue")
    async def queue(room_id: str, value: Enqueue, authorization: str = Header()):
        scope, member = await scope_for(room_id, authorization, "yandex.queue")
        return await yandex.enqueue(
            room_id, scope, value.trackId, str(value.commandId), member["name"]
        )

    return router
