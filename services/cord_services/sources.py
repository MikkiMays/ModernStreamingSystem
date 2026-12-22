"""Музыка с площадки без аккаунта: YouTube через yt-dlp кинозала (T18).

ЧТО И ПОЧЕМУ ТАК. Яндекс Музыка просит аккаунт с подпиской у кого-то во встрече. Большая часть того, что
люди хотят включить, лежит на YouTube, и yt-dlp, который уже стоит в образе ради кинозала, достаёт оттуда
звук без ключей. Берём только то, что площадка отдаёт анонимному посетителю: без входа, без DRM, без платного
слоя. Решение и риск — `DECISIONS.md` (E06-B). SoundCloud и загрузка своих файлов убраны по слову владельца
(22.12.2026).

ДВЕРЬ В YT-DLP ОДНА — кинозала (`cinema.resolve.YtDlp`): те же выходы наружу (основной отказал проверкой на
человека — тот же вопрос идёт запасным, `cinema/exits.py`) и запасные cookies YouTube. Адрес звука привязан к
выходу, которым получен, — за звуком идут им же (`Origin.exit`).
Ссылки узнаются точным списком хостов, и только отдельный трек; yt-dlp получает
`allowed_extractors` своей площадки, поэтому общий разборщик страниц не участвует никогда — ссылка
на что-то третье до него не доходит.

ТРЕК ВСТАЁТ В ОЧЕРЕДЬ СРАЗУ (22.12.2026). От yt-dlp нужен только разбор (адрес звука, 2–3 с): его ответ
помнится (`RESOLVED_TTL`), а для первого найденного готовится заранее — нажали «+», а адрес уже есть. Звук
качает `filling.py`: пришло начало — трек в очереди и играет, остальное докачивается за спиной. Исходник уже
сжат (Opus или AAC), и слушатель получает его как есть: FLAC из него был бы в восемь раз больше без единого
лишнего бита качества. Площадка не назвала размер или отдаёт звук не одним файлом — прежний путь: скачать
целиком (`_download`) в своём пуле и подготовить FLAC.

АВТОМАТ ПЛОЩАДКИ — тоже кинозала (`cinema/reach.py`, R112). Сервер, который не достаёт до YouTube
(московский), отвечал на поиск музыки так же, как каталогу: вечным ожиданием — yt-dlp ждёт каждое чтение
по 20 с. Поиск и треки YouTube идут тем же выходом, поэтому и счёт у них общий с кинозалом: три сбоя или
срока подряд у музыки закрывают YouTube и кинозалу, и наоборот. Пока площадка закрыта, поиск и ссылка
получают отказ сразу (`MUSIC_UNREACHABLE`), не трогая ни yt-dlp, ни пул, ни предел поисков комнаты; у
поиска — жёсткий срок (`SEARCH_DEADLINE`, `MUSIC_TIMEOUT`). У площадки без автомата — только срок.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import math
import os
import threading
import time
import uuid
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Iterable, TypeVar

from fastapi import HTTPException

from . import covers
from .art import Art
from .cinema import address
from .cinema.limits import Window
from .cinema.memo import Memo
from .cinema.providers.youtube import LINK_HOSTS, PLAYERS, SHORT_HOSTS, VIDEO_LINK
from .cinema.reach import RECHECK, Reach, Words
from .cinema.registry import HostPolicy
from .cinema.exits import BOT, EXIT_KEY, REASONS, elsewhere
from .cinema.resolve import YtDlp
from .filling import Broken, Filling, Origin
from .media import LONGEST, MAX_FILE, probe
from .refusal import Refusal
from .store import now

if TYPE_CHECKING:
    import httpx

    from .cinema.registry import Provider

T = TypeVar("T")

logger = logging.getLogger(__name__)

# Сколько результатов поиска у площадки: пять видно сразу, остальное — «Показать ещё» (`MusicSearch.tsx`).
RESULTS = 10
# Сколько поисков и скачиваний по ссылке комната может начать за минуту. Ответ из памяти не в счёт.
SEARCHES_PER_MINUTE = 20
LINKS_PER_MINUTE = 20
# Сколько помнится ответ поиска: тот же вопрос второго участника не идёт к площадке.
SEARCH_TTL = 300
# Жёсткий срок на поиск — тот же, что у вопроса каталога кинозала (`facade.CATALOG_DEADLINE`): поиск
# YouTube на здоровом сервере — 3–5 с у yt-dlp и до 15 с при нагрузке машины, а через «чёрную дыру» он
# висел бы минуты. Выход за срок — сбой в счёт автомата площадки. Клиент ждёт на 5 с дольше.
SEARCH_DEADLINE = 25.0
# Сколько помнится разбор трека. Адрес звука YouTube живёт около шести часов; протухший раньше срока
# спрашивается заново на первом же отказе (`filling.py`).
RESOLVED_TTL = 1800
# Срок разбора одного ролика и начала его звука: дольше человек уже не ждёт, а решает, что сломалось.
RESOLVE_DEADLINE = 45.0
HEAD_DEADLINE = 20.0
# Обложка дольше этого трек не держит.
COVER_DEADLINE = 3.0
# Скачивание целиком — не дольше: трек в 50 МБ с живой площадки приезжает за секунды, а дольше
# браузер ждать ответа не станет (`AbortSignal.timeout(180000)` у панели).
DOWNLOAD_SECONDS = 110
# У площадки звук короче обещанного больше чем на столько — это фрагмент, а не трек.
SHORTFALL = 5

FLAT = {
    "quiet": True,
    "no_warnings": True,
    "skip_download": True,
    "extract_flat": True,
    "cachedir": False,
    "socket_timeout": 20,
}
# Звук целиком, лучший — если влезает в предел файла, иначе худший из звуковых (тридцатиминутный
# микс в Opus 130 кбит/с — это уже 30 МБ). Видео не берётся никогда.
FORMAT = f"bestaudio[filesize<?{MAX_FILE}][filesize_approx<?{MAX_FILE}]/worstaudio"

# Звук одним файлом, который играет любой браузер с нашим плеером: вид для `<audio>` и расширение по контейнеру.
CONTAINERS = {("webm", "opus"): ("audio/webm", "webm"), ("m4a", "mp4a"): ("audio/mp4", "m4a")}
CONTAINERS_EXT = {mime: "." + ext for mime, ext in CONTAINERS.values()}

# Картинка ролика — по его номеру: она есть у каждого.
THUMBNAIL = "https://i.ytimg.com/vi/{}/mqdefault.jpg"

NOT_A_TRACK = (
    "Подойдёт ссылка на ролик YouTube — или найдите трек по названию"
)
SWITCHED_OFF = "Этот источник музыки выключен на сервере"
LIVE = "Эфир в очередь не добавить — только запись"
TOO_LONG = "Нужен трек до 60 минут"
FRAGMENT = "Площадка отдаёт только фрагмент этого трека — целиком его не получить"
TOO_BIG = "Трек больше 50 МБ — такие очередь не берёт"
TOO_SLOW = "Площадка отдаёт трек слишком медленно — попробуйте ещё раз"


def unreachable(source: str, name: str, wait: float = RECHECK[0]) -> Refusal:
    """Отказ сразу: площадка отсюда недоступна. `source` — чтобы клиент назвал её на своём языке."""
    return Refusal(
        503,
        "MUSIC_UNREACHABLE",
        name + " недоступен с этого сервера",
        headers={"Retry-After": str(max(1, math.ceil(wait)))},
        extra={"source": source},
    )


def refused(source: str, name: str) -> Refusal:
    """Площадка не поверила серверу (проверка на человека) ни одним выходом: трек цел, помогает другая запись."""
    return Refusal(
        502,
        "MUSIC_REFUSED",
        name + " не отдал этот трек нашему серверу — выберите другую запись этой песни или повторите позже",
        extra={"source": source},
    )


def late(source: str, name: str) -> Refusal:
    """Отказ по сроку: площадка не ответила на поиск за `SEARCH_DEADLINE`."""
    return Refusal(
        504,
        "MUSIC_TIMEOUT",
        name + " не ответил вовремя — попробуйте ещё раз",
        extra={"source": source},
    )


# Отказы автомата кинозала — словами и кодами музыки.
MUSIC = Words(unreachable, late)


@dataclass(frozen=True)
class Gate:
    """
    Площадка музыки без двойника в кинозале — Яндекс Музыка: свой автомат в том же
    `Reach` (W1b шаг 6, не второй автомат). Поля — те, что автомат спрашивает у площадки кинозала:
    имя, хосты (не «любые»), адрес пробы. У Яндекса пробы нет: его клиент ходит своим httpx, и проба мимо
    него врала бы, — автомат там считает только настоящие запросы.
    """

    id: str
    name: str
    hosts: HostPolicy
    probe: str | None = None


GATES = {
    "yandex": Gate("yandex", "Яндекс Музыка", HostPolicy(("api.music.yandex.net",))),
}
YANDEX_GATE = GATES["yandex"]


@dataclass(frozen=True)
class Platform:
    id: str
    name: str
    # Префикс поиска yt-dlp и разборщики, которые ему разрешены.
    search: str
    search_extractors: tuple[str, ...]
    extractors: tuple[str, ...]


PLATFORMS = {
    "youtube": Platform(
        "youtube", "YouTube", "ytsearch", ("youtube:search",), ("youtube",)
    ),
}


class TooBig(Exception):
    """Скачанное перевалило за предел файла: крючок прогресса оборвал загрузку."""


class TooSlow(Exception):
    """Скачивание шло дольше `DOWNLOAD_SECONDS`: крючок прогресса оборвал загрузку."""


def recognize(url: str) -> tuple[str, str] | None:
    """Площадка и единый адрес трека — или `None`, если это не ссылка на отдельный трек.

    Единый адрес нужен дважды: yt-dlp получает его, а не то, что вставил человек (метки, `list=`,
    `si=`), и по нему же узнаётся повтор той же команды.
    """
    found = address.parse(url) if isinstance(url, str) else None
    if found is None:
        return None
    if found.host in SHORT_HOSTS:
        video = found.path[0] if len(found.path) == 1 else ""
    elif found.host in LINK_HOSTS and found.path:
        head, rest = found.path[0], found.path[1:]
        if head == "watch" and not rest:
            video = found.query.get("v", "")
        elif head in PLAYERS and len(rest) == 1:
            video = rest[0]
        else:
            video = ""
    else:
        return None
    if not VIDEO_LINK.fullmatch(video):
        return None
    return "youtube", f"https://www.youtube.com/watch?v={video}"


def _text(value: Any, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _seconds(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and value > 0 else None


def _live(info: dict[str, Any]) -> bool:
    return bool(info.get("is_live")) or info.get("live_status") in (
        "is_live",
        "is_upcoming",
        "post_live",
    )


class Sources:
    """
    Поиск и скачивание с площадок без аккаунта. Один на службу.

    `reach` — автомат площадок кинозала, `provider` — включённая площадка кинозала по имени
    (`Registry.find`): у музыкальной площадки, которая есть и в кинозале, счёт доступности общий.
    """

    def __init__(
        self,
        ytdlp: YtDlp,
        store,
        music,
        enabled: Iterable[str] = PLATFORMS,
        *,
        reach: Reach | None = None,
        provider: Callable[[str], Provider | None] | None = None,
        client: Callable[..., httpx.AsyncClient] | None = None,
        art: Art | None = None,
    ):
        self.ytdlp, self.store, self.music = ytdlp, store, music
        self.reach, self.provider = reach, provider
        # Клиент площадки (`Net.client_for`: её выход и её хосты) — для звука по частям и картинок.
        # Нет его — трек качается целиком, как раньше.
        self.client, self.art = client, art
        self.resolved = Memo(128)
        self._warming: set[asyncio.Task] = set()
        self.enabled = frozenset(source for source in enabled if source in PLATFORMS)
        self.memo = Memo(256)
        self.searches = Window(
            SEARCHES_PER_MINUTE, 60, "Слишком много поисков подряд — подождите минуту"
        )
        self.links = Window(
            LINKS_PER_MINUTE, 60, "Слишком много треков подряд — подождите минуту"
        )
        self.pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=2, thread_name_prefix="music-download"
        )
        # Скачиваний сейчас нет ни одного: всё в `incoming/` — остаток прошлого запуска.
        for leftover in self.store.incoming.iterdir():
            leftover.unlink(missing_ok=True)

    def close(self) -> None:
        self.pool.shutdown(wait=False, cancel_futures=True)

    def platform(self, source: str) -> Platform:
        if source not in self.enabled:
            raise HTTPException(400, SWITCHED_OFF)
        return PLATFORMS[source]

    # ---------- доступность площадки ----------

    def gate(self, source: str) -> Provider | Gate | None:
        """
        Автомат площадки: площадка кинозала под тем же именем (YouTube), иначе своя (`GATES`:
        Яндекс) — или `None` без автомата вовсе, тогда у музыки только срок.
        """
        if self.reach is None:
            return None
        found = self.provider(source) if self.provider is not None else None
        if found is not None and self.reach.tracked(found):
            return found
        return GATES.get(source)

    def gates(self) -> list[Gate]:
        """Свои площадки включённых источников — для фоновой пробы и `/metrics` (`app.py`)."""
        if self.reach is None:
            return []
        # Яндекс — не источник `PLATFORMS` (у него свой вход), но автомат и метрики у него здесь же.
        return [
            gate
            for source, gate in GATES.items()
            if (source in self.enabled or source not in PLATFORMS) and self.gate(source) is gate
        ]

    def metric_lines(self) -> list[str]:
        """Строки `/metrics` своих площадок — `cord_music_*`, тем же автоматом."""
        if self.reach is None:
            return []
        return self.reach.metric_lines(self.gates(), prefix="cord_music")

    def refuse_if_down(self, platform: Platform) -> None:
        """Отказ сразу, если площадка признана недоступной, — до предела комнаты и места в очереди."""
        gate = self.gate(platform.id)
        if gate is not None:
            self.reach.refuse_if_down(gate, MUSIC)

    async def _ask(
        self,
        platform: Platform,
        work: Callable[[], Awaitable[T]],
        deadline: float | None,
        room: str | None = None,
    ) -> T:
        """
        Вопрос к площадке: через её автомат, если он есть, по полосе комнаты (`Lanes`) и под сроком
        (`None` — срок у работы свой).
        """
        gate = self.gate(platform.id)
        if gate is not None:
            return await self.reach.call(gate, work, deadline, MUSIC, room=room)
        scope = asyncio.timeout(deadline)
        try:
            async with scope:
                return await work()
        except TimeoutError:
            if not scope.expired():
                raise
            raise late(platform.id, platform.name) from None

    async def unreachable(self) -> list[str]:
        """
        Включённые площадки, до которых этот сервер сейчас не достаёт (`catalog.unreachable`).

        Закрытую пробой сначала спрашивают снова, если с прошлой пробы прошло полминуты
        (`Reach.refresh`): «Повторить» в панели музыки спрашивает каталог заново и узнаёт правду
        сейчас, а не через минуты фоновой проверки.
        """
        gates = {
            source: gate
            for source in PLATFORMS
            if source in self.enabled and (gate := self.gate(source)) is not None
        }
        await asyncio.gather(
            *(self.reach.refresh(gate) for gate in gates.values()), return_exceptions=True
        )
        return [source for source, gate in gates.items() if self.reach.down(gate) is not None]

    # ---------- поиск ----------

    async def search(
        self, room_id: str, source: str, query: str
    ) -> list[dict[str, Any]]:
        platform = self.platform(source)
        query = " ".join(query.split())
        if len(query) < 2:
            raise HTTPException(400, "Напишите название трека или исполнителя")
        # Недоступная отсюда площадка — отказ сразу: ни yt-dlp, ни места в пуле, ни поиска из предела.
        self.refuse_if_down(platform)
        key = f"{platform.id}:{query.lower()}"
        if not self.memo.known(key):
            self.searches.take(room_id)
        # Поток — на месте площадки в пуле кинозала (`YtDlp.offload_for`): YouTube, до которого нет
        # сети, держит поток минутами, и места у него те же, что у кинозала. Срок и счёт автомата — у
        # общего ответа, а не у каждого ждущего: пятеро с одним вопросом — один сбой, а не пять.
        # Отказ памятью не запоминается (`Memo`): следующий вопрос снова идёт к площадке.
        found = await self.memo.get(
            key,
            lambda: self._ask(
                platform,
                lambda: self.ytdlp.offload_for(platform.id, self._search, platform, query),
                SEARCH_DEADLINE,
                room_id,
            ),
            SEARCH_TTL,
        )
        self._warm(platform, found)
        return found

    def _warm(self, platform: Platform, found: list[dict[str, Any]]) -> None:
        """
        Разбор первого найденного — заранее: чаще всего добавляют его, и две-три секунды yt-dlp проходят, пока
        человек читает выдачу. Только один разом.
        """
        first = next((item["url"] for item in found if item["available"]), None)
        if self.client is None or first is None or self._warming or self.resolved.known(first):
            return

        async def work() -> None:
            try:
                await self._resolve(platform, first, None)
            except Exception as error:
                # Не вышло заранее — разберётся по нажатию и там скажет словами.
                logger.info("музыка: разбор заранее не удался: %s", type(error).__name__)

        task = asyncio.create_task(work(), name="music-warm")
        self._warming.add(task)
        task.add_done_callback(self._warming.discard)

    def _search(self, platform: Platform, query: str) -> list[dict[str, Any]]:
        options = {**FLAT, "allowed_extractors": list(platform.search_extractors)}
        try:
            found = self.ytdlp.extract(
                f"{platform.search}{RESULTS}:{query}", options, platform.id
            )
        # yt_dlp поднимает свои типы; наружу — отказ площадки, не 500.
        except Exception as error:
            logger.info(
                "музыка: поиск %s не удался: %s", platform.id, self.ytdlp.explain(error)
            )
            raise HTTPException(
                502, f"{platform.name} не ответил. Повторите поиск"
            ) from None
        tracks = []
        for entry in found.get("entries") or []:
            if not isinstance(entry, dict):
                continue
            item = self._item(platform, entry)
            if item:
                tracks.append(item)
        return tracks

    def _item(self, platform: Platform, entry: dict[str, Any]) -> dict[str, Any] | None:
        video = entry.get("id")
        if not isinstance(video, str) or not VIDEO_LINK.fullmatch(video):
            return None
        duration = _seconds(entry.get("duration"))
        # Длительность выдача уже знает: ролик длиннее часа помечен сразу (R116), а не «+», после
        # которого скачивание откажет «Нужен трек до 60 минут». Неизвестная длительность — не
        # отказ: её проверит разбор ссылки (`_check`).
        long = duration is not None and duration > LONGEST
        return {
            "url": f"https://www.youtube.com/watch?v={video}",
            "title": _text(entry.get("title"), 180) or "Без названия",
            "artist": _text(entry.get("channel") or entry.get("uploader"), 120),
            "duration": duration or 0.0,
            "available": not _live(entry) and not long,
            "source": platform.id,
            "thumbnail": self.art.address(THUMBNAIL.format(video)) if self.art else None,
        }

    # ---------- трек по ссылке ----------

    async def enqueue(
        self, room_id: str, url: str, command_id: str, actor: str
    ) -> dict:
        known = recognize(url)
        if not known:
            raise HTTPException(400, NOT_A_TRACK)
        source, page = known
        platform = self.platform(source)
        scope = "music-link:" + room_id
        async with self.music.locks[scope]:
            receipt = self.store.receipt(scope, command_id)
            if receipt:
                if receipt["url"] != page:
                    raise HTTPException(409, "Это действие уже выполнено")
                return self.store.public(room_id)
            # Площадка отсюда недоступна — отказ сразу, до предела комнаты и места в хранилище.
            self.refuse_if_down(platform)
            self.links.take(room_id)
            self.music.check_quota(room_id, 0)
            if self.client is not None:
                info = await self._resolve(platform, page, room_id)
                if info["origin"] is not None:
                    result = await self._start(room_id, platform, page, info, actor)
                    if result is not None:
                        self.store.remember(scope, command_id, {"url": page})
                        return result
            key = str(uuid.uuid4())
            cover = None
            path = None
            # Поток yt-dlp снаружи не прервать — но он сам спрашивает этот флаг на каждом куске.
            stop = threading.Event()
            loop = asyncio.get_running_loop()
            work = loop.run_in_executor(
                self.pool, self._download, platform, page, key, stop
            )
            try:
                try:
                    # Скачивание — через автомат площадки: не дошло до неё — сбой в общий счёт с
                    # кинозалом, дошло — счёт сначала. Срок у него свой (`DOWNLOAD_SECONDS`).
                    found = await self._ask(
                        platform, lambda: asyncio.shield(work), None, room_id
                    )
                except TooBig:
                    raise HTTPException(413, TOO_BIG) from None
                except TooSlow:
                    raise HTTPException(504, TOO_SLOW) from None
                # Готовый файл переезжает к остальному звуку одним переименованием: до этого его
                # не видят ни подсчёт места, ни уборка.
                path = self.store.files / found["path"].name
                os.replace(found["path"], path)
                metadata = await probe(path)
                if metadata["duration"] < found["duration"] - SHORTFALL:
                    raise HTTPException(403, FRAGMENT)
                if found["thumbnail"]:
                    cover = await covers.extract(found["thumbnail"], self.store.files)
                result = await self.music.enqueue(
                    room_id,
                    {
                        "id": key,
                        "file": path.name,
                        "title": found["title"] or metadata["title"] or "Без названия",
                        "artist": found["artist"] or metadata["artist"],
                        "duration": metadata["duration"],
                        "source": platform.id,
                        "addedBy": actor,
                        "createdAt": now(),
                        "cover": cover,
                    },
                )
                self.store.remember(scope, command_id, {"url": page})
                return result
            except BaseException:
                stop.set()
                if not work.done():
                    # Отменили запрос, а поток ещё качает: подчищаем, когда он остановится.
                    work.add_done_callback(lambda _: self._forget(key, path, cover))
                else:
                    self._forget(key, path, cover)
                raise
            finally:
                for leftover in self.store.incoming.glob(f"{key}*"):
                    leftover.unlink(missing_ok=True)

    async def _resolve(
        self, platform: Platform, page: str, room_id: str | None, fresh: bool = False
    ) -> dict[str, Any]:
        """Разбор ролика без скачивания: проверки, подписи и адрес звука (`origin`, `None` — не одним файлом)."""
        if fresh:
            self.resolved.forget(page)
        return await self.resolved.get(
            page,
            lambda: self._ask(
                platform,
                # На месте площадки в общем пуле, как поиск: свой пул музыки могут занять два скачивания, и
                # ожидание в нём сочли бы молчанием YouTube — а автомат у него общий с кинозалом.
                lambda: self.ytdlp.offload_for(platform.id, self._inspect, platform, page),
                RESOLVE_DEADLINE,
                room_id,
            ),
            RESOLVED_TTL,
        )

    def _inspect(self, platform: Platform, page: str) -> dict[str, Any]:
        """Разбор в потоке пула. Один повтор на необъяснённый отказ — как у скачивания."""
        options = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "cachedir": False,
            "socket_timeout": 20,
            "format": FORMAT,
            "allowed_extractors": list(platform.extractors),
        }

        def work(ydl: Any) -> dict[str, Any]:
            info = ydl.extract_info(page, download=False) or {}
            duration = self._check(info)
            return {**self._words(info), "duration": duration, "origin": self._origin(info)}

        found = self._twice(platform, lambda: self._run(platform, options, work))
        exit = found.pop(EXIT_KEY, None)
        if exit is not None and found["origin"] is not None:
            found["origin"] = replace(found["origin"], exit=exit)
        return found

    @staticmethod
    def _words(info: dict[str, Any]) -> dict[str, str]:
        return {
            "title": _text(info.get("track") or info.get("title"), 180),
            "artist": _text(info.get("artist") or info.get("channel") or info.get("uploader"), 120),
        }

    @staticmethod
    def _origin(info: dict[str, Any]) -> Origin | None:
        """Адрес звука, если площадка отдаёт его одним файлом известного размера и понятного браузеру вида."""
        chosen = (info.get("requested_formats") or [info])[0]
        codec = str(chosen.get("acodec") or "").split(".")[0]
        kind = CONTAINERS.get((str(chosen.get("ext")), codec))
        size, url = chosen.get("filesize"), chosen.get("url")
        if (
            kind is None
            or chosen.get("protocol") != "https"
            or chosen.get("vcodec") not in (None, "none")
            or not isinstance(size, int)
            or not 0 < size <= MAX_FILE
            or not isinstance(url, str)
        ):
            return None
        # Cookies yt-dlp кладёт отдельным полем; звук анонимному посетителю отдаётся и без них.
        headers = {str(k): str(v) for k, v in (chosen.get("http_headers") or {}).items()}
        since = chosen.get("available_at")
        return Origin(url, size, kind[0], headers, since if isinstance(since, (int, float)) else 0)

    def _fill(self, platform: Platform, page: str, name: str, origin: Origin, wanted) -> Filling:
        def through(origin: Origin) -> Origin:
            if origin.exit is None:
                return origin
            return replace(origin, client=self.client(platform.id, origin.exit))

        async def again() -> Origin:
            found = (await self._resolve(platform, page, None, fresh=True))["origin"]
            if found is None:
                raise Broken("звук больше не отдаётся одним файлом")
            return through(found)

        return Filling(
            self.store.incoming / name,
            self.store.files / name,
            through(origin),
            self.client(platform.id),
            again,
            wanted,
        )

    async def _start(
        self, room_id: str, platform: Platform, page: str, info: dict[str, Any], actor: str
    ) -> dict | None:
        """
        Трек в очередь, как только пришло начало звука. `None` — начало не пришло или это не то, что обещали:
        тогда трек качается прежним путём, целиком.
        """
        origin: Origin = info["origin"]
        key = str(uuid.uuid4())
        name = key + CONTAINERS_EXT[origin.mime]
        self.music.check_quota(room_id, origin.size)
        placed = False
        filling = self._fill(
            platform, page, name, origin, lambda: not placed or name in self.store.referenced()
        )
        picture = asyncio.create_task(self._cover(platform, page))
        try:
            try:
                await asyncio.wait_for(filling.head(), HEAD_DEADLINE)
                metadata = await probe(filling.partial if not filling.complete else filling.target)
            except (Broken, TimeoutError, HTTPException) as error:
                logger.info("музыка: начало звука не пришло: %s", type(error).__name__)
                return None
            if metadata["duration"] < info["duration"] - SHORTFALL:
                raise HTTPException(403, FRAGMENT)
            cover = await picture
            track = {
                "id": key,
                "file": name,
                # Слушатель играет тот же файл: он уже сжат, и FLAC из него только раздул бы загрузку.
                "playback": name,
                "title": info["title"] or "Без названия",
                "artist": info["artist"],
                "duration": metadata["duration"],
                "source": platform.id,
                "addedBy": actor,
                "createdAt": now(),
                "cover": cover,
                # Откуда докачать, если служба остановится раньше конца файла (`refill`).
                "page": page,
            }
            result = await self.music.place(room_id, track, filling)
            placed = True
            return result
        finally:
            if not placed:
                await filling.close()
                (self.store.files / name).unlink(missing_ok=True)
                # Обложка — дождаться, а не бросить: брошенная дописала бы файл уже после уборки.
                cover = await asyncio.shield(picture)
                if cover:
                    (self.store.files / cover).unlink(missing_ok=True)

    async def refill(self, track: dict) -> Filling | None:
        """Файл трека очереди, не докачанный до остановки службы, — заново с той же страницы; `None` — не вышло."""
        known = recognize(track.get("page") or "")
        if known is None or self.client is None or known[0] not in self.enabled:
            return None
        platform, name = PLATFORMS[known[0]], track["file"]
        try:
            origin = (await self._resolve(platform, known[1], None))["origin"]
        except HTTPException:
            return None
        if origin is None or not name.endswith(CONTAINERS_EXT[origin.mime]):
            return None
        return self._fill(platform, known[1], name, origin, lambda: name in self.store.referenced())

    async def _cover(self, platform: Platform, page: str) -> str | None:
        """Обложка ролика — своим файлом (`covers.py`) или `None`: трек из-за картинки не ждёт и не срывается."""
        try:
            async with asyncio.timeout(COVER_DEADLINE):
                data = await self.art.fetch(THUMBNAIL.format(page.rsplit("=", 1)[1])) if self.art else None
                return await covers.from_bytes(data[0], self.store.files) if data else None
        except (HTTPException, TimeoutError):
            return None

    def _forget(self, key: str, path: Path | None, cover: str | None) -> None:
        """Не вошедшее в очередь — с диска: куски и миниатюра, переехавший звук, обложка."""
        for leftover in self.store.incoming.glob(f"{key}*"):
            leftover.unlink(missing_ok=True)
        referenced = self.store.referenced()
        for name in [path.name if path else None, cover]:
            if name and name not in referenced:
                (self.store.files / name).unlink(missing_ok=True)

    def _download(
        self,
        platform: Platform,
        page: str,
        key: str,
        stop: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Разбор, проверки и скачивание — в потоке пула, одним открытым yt-dlp, в `incoming/`."""
        started = time.monotonic()

        def hook(progress: dict[str, Any]) -> None:
            if (progress.get("downloaded_bytes") or 0) > MAX_FILE:
                raise TooBig()
            if stop is not None and stop.is_set():
                raise TooSlow()
            if time.monotonic() - started > DOWNLOAD_SECONDS:
                raise TooSlow()

        files = self.store.incoming
        options = {
            "quiet": True,
            "no_warnings": True,
            "noprogress": True,
            "noplaylist": True,
            "cachedir": False,
            "socket_timeout": 20,
            "format": FORMAT,
            "outtmpl": {
                "default": str(files / f"{key}.%(ext)s"),
                "thumbnail": str(files / f"{key}.thumb.%(ext)s"),
            },
            "writethumbnail": True,
            "max_filesize": MAX_FILE,
            "progress_hooks": [hook],
            "retries": 2,
            "fragment_retries": 2,
            "concurrent_fragment_downloads": 1,
            # Кусками по 10 МБ: YouTube режет скорость длинным запросам целого файла.
            "http_chunk_size": 10 * 1024 * 1024,
            "overwrites": True,
            # Время файла — время скачивания, а не `Last-Modified` площадки: по нему уборка
            # отличает свежее от забытого.
            "updatetime": False,
            "allowed_extractors": list(platform.extractors),
        }

        def work(ydl: Any) -> dict[str, Any]:
            info = ydl.extract_info(page, download=False) or {}
            duration = self._check(info)
            done = ydl.process_ie_result(info, download=True) or {}
            downloads = done.get("requested_downloads") or []
            path = (
                Path(downloads[0]["filepath"])
                if downloads and downloads[0].get("filepath")
                else None
            )
            if path is None or not path.is_file():
                # yt-dlp молча пропускает формат больше `max_filesize`, если размер знал заранее.
                raise TooBig()
            if path.stat().st_size > MAX_FILE:
                raise TooBig()
            thumbnail = next(iter(sorted(files.glob(f"{key}.thumb.*"))), None)
            return {
                "path": path,
                "duration": duration,
                **self._words(info),
                "thumbnail": thumbnail,
            }

        return self._twice(platform, lambda: self._run(platform, options, work))

    def _twice(self, platform: Platform, attempt_once: Callable[[], T]) -> T:
        started = time.monotonic()
        # Один повтор на необъяснённый отказ площадки: на живой пробе YouTube раз из трёх не отдал
        # ролик, который со второго раза пришёл за две секунды. Срок — общий на обе попытки.
        for attempt in (1, 2):
            try:
                return attempt_once()
            except (HTTPException, TooBig, TooSlow):
                raise
            except Exception as error:  # yt_dlp поднимает свои типы — решает текст
                text = str(error)
                if TooBig.__name__ in text or "max-filesize" in text:
                    raise TooBig() from None
                if TooSlow.__name__ in text:
                    raise TooSlow() from None
                reason = self.ytdlp.explain(error)
                blocked = elsewhere(error) == BOT
                # Проверку на человека с того же адреса повтор не снимает, а все выходы уже спрошены.
                once = blocked and self.ytdlp.exits.many(platform.id)
                if attempt == 1 and not once and time.monotonic() - started < DOWNLOAD_SECONDS / 2:
                    logger.info("музыка: %s, повтор после: %s", platform.id, reason)
                    continue
                # Предупреждением: журнал службы на продукте показывает только их, и отказы были не видны.
                logger.warning(
                    "музыка: %s не отдал трек: %s", platform.id, REASONS.get(elsewhere(error), reason[:200])
                )
                if blocked:
                    raise refused(platform.id, platform.name) from None
                raise HTTPException(
                    502, f"{platform.name} не отдал трек. Попробуйте другой"
                ) from None
        raise AssertionError("недостижимо")

    @staticmethod
    def _check(info: dict[str, Any]) -> float:
        """Можно ли этот разбор в очередь — и сколько секунд площадка обещает."""
        if info.get("_type") in ("playlist", "multi_video"):
            raise HTTPException(400, NOT_A_TRACK)
        if _live(info):
            raise HTTPException(400, LIVE)
        duration = _seconds(info.get("duration"))
        if duration is None or duration > LONGEST:
            raise HTTPException(400, TOO_LONG)
        formats = [f for f in info.get("formats") or [] if isinstance(f, dict)]
        if formats and all("preview" in str(f.get("format_id", "")) for f in formats):
            raise HTTPException(403, FRAGMENT)
        return duration

    def _run(
        self, platform: Platform, options: dict[str, Any], work: Callable[[Any], Any]
    ) -> Any:
        """
        Открытый yt-dlp площадки тем выходом, который ответит (`YtDlp.through`: запасной выход, потом cookies).
        Номер выхода — в ответе под `EXIT_KEY`, если их у площадки несколько.
        """
        found, exit = self.ytdlp.through(platform.id, options, work)
        return found if exit is None else {**found, EXIT_KEY: exit}
