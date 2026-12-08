from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import unquote

from fastapi import FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from . import covers, keys, playback
from .cinema import Cinema
from .cinema import routes as cinema_routes
from .cinema.net import NetConfig
from .cinema.sniffer import Sniffer, key_for
from .core import Core
from .insight import Usage
from .media import MAX_FILE, probe
from .metrics import render as render_metrics
from .music import Music
from .refusal import Refusal
from .retention import Retention
from .sources import PLATFORMS, Sources
from .store import TRACK_TTL, Store, now
from .webapp import enabled, max_age, release, startgroup_url
from .yandex import Yandex, device_routes, routes

# Источники музыки по порядку, в котором их видит человек. `MUSIC_SOURCES` — включённые через
# запятую, пусто — все. YouTube и SoundCloud выключаются здесь одной строкой (E06-B, T18).
MUSIC_SOURCES = ("upload", "telegram", "yandex", "youtube", "soundcloud")


# Адрес файла воспроизведения: кэш ответа задаёт сам маршрут, а не `boundary`.
AUDIO_PATH = re.compile(r"/api/v1/services/rooms/[^/]+/music/tracks/[^/]+/audio")


def music_sources(value: str | None) -> list[str]:
    wanted = {part.strip().lower() for part in (value or "").split(",") if part.strip()}
    return [source for source in MUSIC_SOURCES if not wanted or source in wanted]


class Command(BaseModel):
    commandId: uuid.UUID
    action: Literal[
        "pause",
        "play",
        "skip",
        "stop",
        "clear",
        "repeat",
        "shuffle",
        "seek",
        "remove",
        "next",
        "move",
        # «Назад» (R44): сначала, если трек идёт дольше трёх секунд, иначе — предыдущий (`Music.back`).
        "previous",
    ]
    trackId: str | None = Field(default=None, max_length=36)
    position: float | None = Field(default=None, ge=0, le=3600, allow_inf_nan=False)
    enabled: bool | None = None
    # Куда встаёт трек у `move`: первое место — играющий, поэтому не меньше единицы.
    index: int | None = Field(default=None, ge=1, le=99)


class Operation(BaseModel):
    commandId: uuid.UUID


class MusicSearch(BaseModel):
    source: Literal["youtube", "soundcloud"]
    query: str = Field(min_length=1, max_length=300)


class MusicLink(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    commandId: uuid.UUID


class WebAppEntry(BaseModel):
    # `Telegram.WebApp.initData` как есть. Telegram кладёт туда пользователя, чат и подпись — это
    # сотни байт; потолок с запасом, но не «любой длины».
    initData: str = Field(min_length=1, max_length=4096)


class Claim(BaseModel):
    token: str = Field(min_length=20, max_length=100)
    name: str = Field(default="", max_length=40)
    commandId: uuid.UUID | None = None


def create_app(
    root: Path | None = None,
    core: Core | None = None,
    *,
    telegram_enabled: bool = True,
    webapp: bool | None = None,
):
    if core is None and len(os.environ.get("INTERNAL_SECRET", "")) < 32:
        # Без секрета служба не может доказать ядру, что она своя, а подписи кинозала считались бы на
        # запасном ключе, известном каждому, кто видел код (A14 docs/abuse-model.md). Лучше не подняться.
        raise RuntimeError("INTERNAL_SECRET должен быть не короче 32 символов")
    store = Store(root or Path(os.environ.get("CORD_SERVICES_ROOT", "/data")))
    core = core or Core(
        os.environ.get("CORD_CORE_URL", "http://127.0.0.1:8080"),
        os.environ.get("INTERNAL_SECRET", ""),
    )
    music = Music(
        store,
        core,
        os.environ.get("LIVEKIT_INTERNAL_URL", "http://127.0.0.1:7880"),
        os.environ.get("LIVEKIT_URL", ""),
    )
    # Трафик и время кинозала и музыки — службе аналитики на петле этой машины (R239, `insight.py`).
    # Адреса нет (`INSIGHT_URL` пуст) — счёт не ведётся.
    usage = Usage(os.environ.get("INSIGHT_URL", ""), core.secret)
    music.usage = usage
    # Адрес этой установки пишет `scripts/configure.mjs` в `.env`, compose передаёт его сюда; своего
    # адреса по умолчанию у службы нет — без PUBLIC_URL запросы с чужим Origin не пропускаются вовсе.
    public_url = os.environ.get("PUBLIC_URL", "").rstrip("/")
    # Какие площадки кинозала включены на этой установке: имена через запятую, пусто — все.
    # Выход наружу — CINEMA_PROXY, CINEMA_PROXY_<ID>, CINEMA_COOKIES_<ID> и
    # CINEMA_PRIVATE_HOSTS — читается здесь же и один раз (`cinema/net.py`).
    # Плеер страниц — контейнер `sniffer` (`CINEMA_SNIFFER_URL`, у compose — 127.0.0.1:18103); ключ входа в
    # него — из внутреннего секрета, сам секрет туда не уходит (`cinema/sniffer.py`).
    sniffer_url = os.environ.get("CINEMA_SNIFFER_URL", "").strip()
    net = NetConfig.from_env(os.environ)
    cinema = Cinema(
        # Подписи адресов прокси — своим ключом, а не самим секретом установки (A14, `keys.py`).
        keys.derive(core.secret, keys.CINEMA).hex() if core.secret else "",
        enabled=os.environ.get("CINEMA_PROVIDERS"),
        net=net,
        # Номера ссылок «По ссылке» переживают перезапуск: комната, открывшая фильм по ссылке,
        # досматривает его и после выкатки.
        links=store.links,
        sniffer=Sniffer(sniffer_url, key_for(core.secret)) if sniffer_url and core.secret else None,
        # Сайты, ссылки с которых владелец закрыл после жалобы (A9): через запятую.
        deny_hosts=os.environ.get("CINEMA_LINK_HOSTS_DENY"),
    )
    # Яндекс Музыка — тем же автоматом площадок, что кинозал и музыка (`cinema/reach.py`).
    # Свой выход Яндекса (`CINEMA_PROXY_YANDEX`), без общего `CINEMA_PROXY`: см. `Yandex.__init__`.
    yandex = Yandex(store, music, core.secret, reach=cinema.reach, proxy=net.proxies.get("yandex"))
    # Срок содержимого (Р-134): уборка ниже, счёт — в `/metrics`.
    retention = Retention()
    sources_on = music_sources(os.environ.get("MUSIC_SOURCES"))
    sources = Sources(
        cinema.ytdlp,
        store,
        music,
        [source for source in sources_on if source in PLATFORMS],
        # Достаёт ли сервер до YouTube — один счёт с кинозалом (`cinema/reach.py`, R112).
        reach=cinema.reach,
        provider=cinema.registry.find,
    )
    telegram = None
    background = []
    # Mini App Telegram (E09): кнопка «Открыть встречу» в беседе и вход по ней. По умолчанию выключен —
    # витрина тогда показывает Telegram «Скоро» (T30, П5).
    webapp_on = enabled(os.environ.get("TELEGRAM_WEBAPP_ENABLED")) if webapp is None else webapp

    @asynccontextmanager
    async def lifespan(app):
        nonlocal telegram
        logging.getLogger("httpx").setLevel(logging.WARNING)
        logging.getLogger("httpcore").setLevel(logging.WARNING)
        for room in store.rooms():
            if room["enabled"]:
                background.append(asyncio.create_task(music.resume(room["roomId"])))
        if telegram_enabled and os.environ.get("CORD_MEET_TELEGRAM_BOT_TOKEN"):
            from .telegram import Telegram

            telegram = Telegram(
                os.environ["CORD_MEET_TELEGRAM_BOT_TOKEN"],
                store,
                core,
                music,
                public_url,
                yandex=yandex,
                webapp=webapp_on,
                short_name=os.environ.get("TELEGRAM_WEBAPP_SHORT_NAME", "").strip(),
                init_data_age=max_age(os.environ.get("TELEGRAM_INITDATA_MAX_AGE")),
            )
            app.state.telegram = telegram
            background.append(asyncio.create_task(telegram.run(), name="telegram"))
            # Обращения в поддержку — в Telegram владельца (E13): тем же ботом, из очереди ядра.
            from .support import SupportRelay

            background.append(
                asyncio.create_task(SupportRelay(telegram.api, core).run(), name="support")
            )

        async def clean():
            while True:
                await asyncio.sleep(300)
                # Одна неудачная уборка не должна останавливать все следующие: без них не
                # истекают сроки треков и не уходят осиротевшие файлы до перезапуска службы.
                # Срок содержимого — сутки (Р-134, `retention.py`): стор, вход Яндекса, память кинозала.
                try:
                    retention.sweep(store, cinema, yandex)
                except Exception:
                    logging.getLogger(__name__).exception("Уборка хранилища музыки не удалась")

        background.append(asyncio.create_task(clean(), name="cleanup"))
        background.append(asyncio.create_task(usage.run(), name="insight-usage"))
        # Достаёт ли сервер до площадок кинозала (R112): первая проба — сразу, дальше фоном
        # (`cinema/reach.py`). Только у запущенной службы: тесты без `lifespan` в сеть не ходят.
        background.append(asyncio.create_task(cinema.watch(sources.gates), name="cinema-reach"))
        yield
        for task in background:
            task.cancel()
        await asyncio.gather(*background, return_exceptions=True)
        await music.close()
        sources.close()
        if telegram:
            await telegram.client.aclose()
        await yandex.http.aclose()
        await cinema.close()
        await usage.close()
        await core.client.aclose()
        store.db.close()

    app = FastAPI(
        title="Cord services",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.store, app.state.core, app.state.music = store, core, music
    app.state.yandex = yandex
    app.state.telegram = None
    app.state.webapp = webapp_on
    app.state.cinema = cinema
    app.state.sources = sources
    app.state.retention = retention
    app.state.usage = usage
    # Ключ пропусков к файлам воспроизведения. Без секрета (в бою не бывает) пропуска не выдаются и не
    # принимаются.
    app.state.music_key = keys.derive(core.secret, keys.MUSIC) if core.secret else None

    def sign(room_id: str, track: dict) -> str | None:
        # Адрес файла воспроизведения для часов состояния (`Store.public`). Состояние музыки отдают
        # только маршруты, спросившие у ядра право участника (`core.member`), — так пропуск и попадает
        # лишь к тем, кто во встрече. Ключа нет — адреса нет: слушатель играет живой дорожкой.
        key = app.state.music_key
        if not key:
            return None
        try:
            return playback.audio_url(key, room_id, track, now(), TRACK_TTL)
        except ValueError:
            return None

    store.sign = sign
    app.include_router(routes(yandex, core))
    app.include_router(device_routes(yandex))
    app.include_router(cinema_routes(cinema, core, usage=usage))

    @app.middleware("http")
    async def boundary(request: Request, call_next):
        origin = request.headers.get("origin")
        if origin and origin != public_url:
            return JSONResponse(
                {"detail": "Источник запроса не разрешён"}, status_code=403
            )
        length = request.headers.get("content-length", "0")
        if not length.isdigit() or int(length) > MAX_FILE:
            return JSONResponse(
                {"detail": "Максимальный размер аудиофайла — 50 МБ"}, status_code=413
            )
        response = await call_next(request)
        # Кинозал отвечает за свои заголовки сам: сегменты видео должны лежать в кэше
        # браузера, иначе отмотка назад скачивает уже скачанное — и с нашего же канала. Обложка
        # трека под своим именем не меняется никогда — её кэш задаёт маршрут обложек. Файл трека
        # по пропуску `<audio>` перечитывает диапазонами — его кэш задаёт маршрут звука, а отказы
        # (403, 404, 416) своего кэша не задают и остаются `no-store`.
        path = request.url.path
        own = AUDIO_PATH.fullmatch(path) and "cache-control" in response.headers
        if not own and not path.startswith(
            ("/api/v1/services/cinema/", "/api/v1/services/music/covers/")
        ):
            response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.exception_handler(Refusal)
    async def refused(_: Request, error: Refusal):
        # Отказ с кодом — как у ядра: `code` для перевода, `detail` по-русски (E14); рядом —
        # значения, которые клиенту нужны не словами (`extra`), и заголовки отказа (`Retry-After`).
        return JSONResponse(
            {**error.extra, "code": error.code, "detail": error.detail},
            status_code=error.status_code,
            headers=error.headers,
        )

    def bot_ready() -> bool:
        bot = app.state.telegram
        return bool(bot and bot.ready and store.state("bot_status") == "polling")

    @app.get("/health")
    async def health():
        return {"status": "UP"}

    @app.get("/metrics")
    async def metrics():
        return PlainTextResponse(
            render_metrics(app.state), media_type="text/plain; version=0.0.4"
        )

    @app.get("/api/v1/services/catalog")
    async def catalog():
        return {
            "services": [
                {
                    "id": "music",
                    "name": "Музыка",
                    "description": "Общая очередь и музыка во встрече",
                }
            ],
            "telegram": {
                "username": store.state("bot_username") or None,
                "connected": bot_ready(),
                # Витрина включает Telegram по этому полю (E06-B-5): флаг установки и живой бот.
                "webapp": app.state.webapp and bot_ready(),
            },
            "sources": sources_on,
            # Площадки из `sources`, до которых этот сервер сейчас не достаёт (R112): панель музыки
            # отмечает их и не ждёт поиска, который всё равно получит отказ.
            "unreachable": await sources.unreachable(),
            "maxFileBytes": MAX_FILE,
        }

    @app.get("/api/v1/services/rooms/{room_id}/music")
    async def state(
        room_id: str,
        authorization: str = Header(),
        after: int | None = Query(default=None, ge=0),
        wait: float = Query(default=0, ge=0, allow_inf_nan=False),
    ):
        # Долгий опрос: с `after` (ревизия, которую клиент уже видел) и `wait` (секунды) ответ ждёт смены
        # состояния — пауза и перемотка доходят до слушателей за доли секунды, а не за период опроса.
        # Без параметров — сразу, как раньше. Право проверено до ожидания; ждать дольше
        # `playback.WAIT_MAX` служба не станет, а при её остановке uvicorn снимает ждущих сам
        # (`--timeout-graceful-shutdown`, `services/Dockerfile`).
        await core.member(room_id, authorization, action="music.view")
        if after is not None and wait > 0:
            await store.changed(room_id, after, min(wait, playback.WAIT_MAX))
        return store.public(room_id)

    @app.post("/api/v1/services/rooms/{room_id}/music/enable")
    async def enable(room_id: str, operation: Operation, authorization: str = Header()):
        room, _ = await core.member(room_id, authorization, action="music.enable")
        # Активная интеграция в комнате одна. Ядро скажет то же самое при создании места для
        # бота, но здесь отказ приходит раньше — до того, как человек дождётся подключения.
        if room.get("watch"):
            raise HTTPException(409, "Во встрече открыт кинозал. Сначала закройте его")
        return await music.enable(room_id, str(operation.commandId))

    @app.delete("/api/v1/services/rooms/{room_id}/music")
    async def disable(room_id: str, authorization: str = Header()):
        # Убрать — то же право, что добавить (T14): раньше сюда пускали только создателя, и бота,
        # которого включил гость, до прихода создателя не мог убрать никто.
        await core.member(room_id, authorization, action="music.remove")
        return await music.disable(room_id)

    @app.post("/api/v1/services/rooms/{room_id}/music/commands")
    async def command(room_id: str, command: Command, authorization: str = Header()):
        await core.member(room_id, authorization, action="music.control")
        return await music.command(room_id, command.model_dump(mode="json"))

    @app.put("/api/v1/services/rooms/{room_id}/music/upload/{command_id}")
    async def upload(
        room_id: str,
        command_id: uuid.UUID,
        request: Request,
        authorization: str = Header(),
        x_filename: str = Header(default="Аудиофайл"),
    ):
        _, member = await core.member(room_id, authorization, action="music.upload")
        scope = "upload:" + room_id + ":" + member["id"]
        async with music.locks[scope + ":" + str(command_id)]:
            if store.receipt(scope, str(command_id)):
                return store.public(room_id)
            music.check_quota(room_id, int(request.headers.get("content-length", 0)))
            track_id = str(uuid.uuid4())
            path = store.files / track_id
            cover = None
            total = 0
            try:
                with path.open("xb") as output:
                    async for chunk in request.stream():
                        total += len(chunk)
                        if total > MAX_FILE:
                            raise HTTPException(
                                413, "Максимальный размер аудиофайла — 50 МБ"
                            )
                        output.write(chunk)
                if total == 0:
                    raise HTTPException(400, "Файл пуст")
                metadata = await probe(path)
                cover = await covers.extract(path, store.files)
                track = {
                    "id": track_id,
                    "file": track_id,
                    **metadata,
                    "title": metadata["title"] or Path(unquote(x_filename)).name[:180],
                    "addedBy": member["name"],
                    "source": "upload",
                    "createdAt": now(),
                    "cover": cover,
                }
                result = await music.enqueue(room_id, track)
                store.remember(scope, str(command_id), {"trackId": track_id})
                return result
            except BaseException:
                path.unlink(missing_ok=True)
                if cover:
                    (store.files / cover).unlink(missing_ok=True)
                raise

    @app.post("/api/v1/services/rooms/{room_id}/music/search")
    async def search(room_id: str, value: MusicSearch, authorization: str = Header()):
        await core.member(room_id, authorization, action="music.search")
        return await sources.search(room_id, value.source, value.query)

    @app.post("/api/v1/services/rooms/{room_id}/music/link")
    async def add_link(room_id: str, value: MusicLink, authorization: str = Header()):
        _, member = await core.member(room_id, authorization, action="music.link")
        return await sources.enqueue(
            room_id, value.url, str(value.commandId), member["name"]
        )

    @app.get("/api/v1/services/music/covers/{name}")
    async def cover(name: str):
        # Без заголовка входа: `<img>` его не пошлёт, а CSP пускает картинки только со своего
        # адреса. Имя — новый UUID, не выводится из трека; отдаётся только обложка, которую держит
        # чья-то очередь, — звук и прочие файлы хранилища этим путём не достать.
        if not re.fullmatch(covers.NAME, name) or name not in store.referenced():
            raise HTTPException(404, "Обложки нет")
        path = store.files / name
        if not path.is_file():
            raise HTTPException(404, "Обложки нет")
        return FileResponse(
            path,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=86400, immutable"},
        )

    @app.get("/api/v1/services/rooms/{room_id}/music/tracks/{track_id}/audio")
    async def audio(room_id: str, track_id: str, grant: str = ""):
        # Без заголовка входа и без похода в ядро: `<audio>` шлёт десятки запросов диапазонов, а участие
        # во встрече проверено при выдаче пропуска. Сначала пропуск — он не зависит от того, есть ли
        # трек: на чужой, просроченный и подделанный ответ один, что бы ни лежало в очереди. Отдаётся
        # только файл воспроизведения трека очереди этой комнаты — исходник и история «назад» нет.
        # Пропуск и адрес с ним в журнал не пишутся (uvicorn запущен с `--no-access-log`).
        if not playback.allowed(app.state.music_key, room_id, track_id, grant, now()):
            raise HTTPException(403, "Пропуск к треку недействителен")
        item = store.track(room_id, track_id)
        name = item.get("playback") if item else None
        path = store.files / name if name and re.fullmatch(playback.NAME, name) else None
        if path is None or not path.is_file():
            raise HTTPException(404, "Файл трека больше недоступен")
        return FileResponse(
            path,
            media_type="audio/flac",
            headers={"Cache-Control": "private, max-age=3600"},
        )

    @app.get("/api/v1/services/time")
    async def time():
        # Часы службы: по ним клиент держит место в треке. `no-store` ставит `boundary`.
        return {"now": now()}

    @app.post("/api/v1/services/rooms/{room_id}/telegram/link")
    async def link(room_id: str, authorization: str = Header()):
        # Привязка открывает беседе встречу — решение создателя, флаг здесь не участвует (T30).
        room, member = await core.member(room_id, authorization, action="telegram.link")
        if not store.state("bot_username"):
            raise HTTPException(503, "Telegram-бот ещё не подключён")
        profile = store.state("room-profile:" + room_id)
        if not profile:
            profile = secrets.token_urlsafe(32)
            store.set_state("room-profile:" + room_id, profile)
        await core.request(
            "PUT",
            f"/api/v1/favorites/{room_id}",
            {"roomCredential": authorization.removeprefix("Bearer ")},
            profile,
        )
        # 24 символа base64url: годится и для `/bind <код>`, и для `startgroup=` (до 64 символов).
        token = secrets.token_urlsafe(18)
        store.put_claim(
            token,
            {
                "kind": "bind",
                "roomId": room_id,
                "profile": profile,
                "title": room["title"],
                "ownerName": member["name"],
            },
        )
        username = store.state("bot_username")
        return {
            "command": "/bind@" + username + " " + token,
            "expiresAt": now() + 900000,
            # Одной кнопкой: Telegram добавит бота в выбранную группу и пришлёт туда `/start <код>`.
            "startgroupUrl": startgroup_url(username, token),
        }

    @app.get("/api/v1/services/rooms/{room_id}/telegram")
    async def telegram_links(room_id: str, authorization: str = Header()):
        """Какие беседы открывают эту встречу кнопкой Mini App — видит тот, кто может привязать."""
        await core.member(room_id, authorization, action="telegram.link")
        return {
            "links": [
                {
                    "id": link["id"],
                    "chatTitle": link["chatTitle"],
                    "since": link["createdAt"],
                    "pinned": bool(link.get("pinned")),
                }
                for link in store.room_telegram_links(room_id)
            ]
        }

    @app.delete("/api/v1/services/rooms/{room_id}/telegram/links/{link_id}")
    async def telegram_unlink(room_id: str, link_id: str, authorization: str = Header()):
        """Отвязать беседу из встречи — то же право, что привязать (T30)."""
        await core.member(room_id, authorization, action="telegram.link")
        link = store.telegram_link(link_id)
        if not link or link["roomId"] != room_id or link["revokedAt"]:
            raise HTTPException(404, "Эта беседа уже отвязана")
        bot = app.state.telegram
        await release(store, link, bot.api if bot else None)
        return await telegram_links(room_id, authorization)

    @app.post("/api/v1/services/telegram/webapp/enter")
    async def webapp_enter(entry: WebAppEntry):
        """
        Вход из Mini App: без заголовка входа — пропуск здесь `initData`, подписанная токеном бота.
        Ответ — приглашение и имя; во встречу браузер входит сам (`web/src/telegram`).
        """
        bot = app.state.telegram
        if not app.state.webapp or not bot:
            raise Refusal(404, "TELEGRAM_WEBAPP_OFF", "Вход из Telegram на этом сервере выключен")
        return await bot.webapp_enter(entry.initData)

    @app.post("/api/v1/services/claims/preview")
    async def preview(claim: Claim):
        value = store.claim(claim.token)
        if not value or value["kind"] != "web-host":
            raise HTTPException(
                410, "Ссылка организатора истекла. Запросите новую у бота"
            )
        return {
            "roomId": value["roomId"],
            "title": value["title"],
            "name": value.get("ownerName", ""),
        }

    @app.post("/api/v1/services/claims/redeem")
    async def redeem(claim: Claim):
        if not claim.commandId or not claim.name.strip():
            raise HTTPException(400, "Укажите имя")
        async with music.locks["claim:" + claim.token]:
            scope = "claim:" + claim.token
            prior = store.receipt(scope, str(claim.commandId))
            if prior:
                return prior
            value = store.claim(claim.token)
            if not value or value["kind"] != "web-host":
                raise HTTPException(
                    410, "Ссылка организатора уже использована или истекла"
                )
            admission = await core.request(
                "POST",
                f"/api/v1/favorites/{value['roomId']}/join",
                {"name": claim.name.strip(), "commandId": str(claim.commandId)},
                value["profile"],
            )
            invite = await core.request(
                "POST", f"/internal/services/{value['roomId']}/invite"
            )
            admission["inviteUrl"] = invite["url"]
            store.remember(scope, str(claim.commandId), admission)
            store.delete_claim(claim.token)
            return admission

    return app
