"""
Фасад кинозала: проверка ввода → площадка из реестра → её метод → память → ответ.

О площадках он знает только то, что они сами о себе объявили (`features`): ни одной развилки
«YouTube это или Twitch» здесь нет. Ключи памяти — под именем площадки и с регистром id как у
неё, сроки — прежние: клиент к ним не привязан, но от них зависит, сколько раз мы ходим
наружу. Здесь же прокси поверх подписанных адресов — он общий для всех площадок, а выход
наружу у каждой свой (`net.py`).
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import functools
import gzip
import logging
import re
import time
import uuid
from dataclasses import asdict, dataclass
from typing import Any, Awaitable, Callable, Iterable, Literal, NamedTuple
from urllib.parse import parse_qsl, urljoin, urlsplit

import httpx
from fastapi import HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import address, drm, wire
from .captions import webvtt
from .egress import Egress, in_loop
from .limits import Window
from .memo import Memo
from .net import Net, NetConfig
from .paging import absolute, offset_of
from .providers import PROVIDERS
from .providers.link import Link as General
from .reach import Reach
from .registry import Ctx, HostPolicy, Kit, Provider, Registry
from .resolve import EXPIRED, Resolver, SourcePlan, YtDlp, check_reading
from .sniffer import Profile, Profiles, Sniffer
from .transport.playlists import Shelves, addresses, master_playlist, rewrite, unwieldy
from .transport.relay import OCTET, SEALED, Relay, media_type
from .transport.segments import Segments
from .transport.signer import ROOM, Signer, proxied, unpack

# Площадки музыки без двойника в кинозале (`sources.GATES`): их выход — тоже `CINEMA_PROXY_<ID>`
# (`CINEMA_PROXY_SOUNDCLOUD`, `CINEMA_PROXY_YANDEX`), и предупреждение «незнакомая площадка» о них — ложное.
MUSIC_ONLY = frozenset({"soundcloud", "yandex"})

logger = logging.getLogger(__name__)

# Обложки живут дольше: они не меняются и ничего не стоят.
IMAGE_TTL = 24 * 3600

# Сколько разборов ссылок (yt-dlp, секунды работы и запросы к площадке) комната может начать
# за минуту. Ответ из общей памяти в счёт не идёт — он ничего не стоит.
RESOLVES_PER_MINUTE = 30
# Сколько вставленных ссылок комната может спросить за минуту. Узнать ссылку своей площадки ничего
# не стоит, но за ней встанет общий путь — разбор чужой страницы, — и предел у маршрута один на
# оба: вставляют ссылки руками, по одной, и двадцать в минуту — это уже не человек. У самого разбора
# чужой страницы предел свой и строже (`providers/link.py`).
LINKS_PER_MINUTE = 20
# Сколько переадресаций подряд прокси проходит сам — у площадок, которым это нужно
# (`Provider.follows_redirects`). Каждый шаг — снова по политике хостов площадки.
REDIRECTS = 5
# Повторы запроса за сегментом или плейлистом после сбоя сети или 5xx площадки (`_open`).
RETRY_DELAYS = (0.2, 0.4, 0.8)
# Больше этого плейлист не читается в память. У площадки с любыми хостами («По ссылке») адрес
# плейлиста может вести на сервер того, кто вставил ссылку, а подписанный адрес живёт часы и
# открывается без входа: без предела один такой адрес держал бы в памяти службы сколько угодно. У
# площадок каталога хосты известны, и предел щедрее: тринадцатичасовой ролик YouTube — 11 МБ списка.
PLAYLIST_LIMIT = 8 * 1024 * 1024
CATALOG_PLAYLIST_LIMIT = 32 * 1024 * 1024
# Срок на весь плейлист, от запроса до последнего байта: плейлист, который цедят по байту, держал
# бы запрос сколько угодно. Настоящий приезжает за секунды.
PLAYLIST_DEADLINE = 20.0
# Срок на весь `resolve` площадки «По ссылке»: разбор страницы (30 с у выхода), проверки DRM и
# файлов — вместе, а не каждая своим сроком (переадресации одних проверок складывались в минуты).
LINK_RESOLVE_SECONDS = 40.0
# Жёсткий срок на один вопрос каталога площадки (поиск, канал, плейлист, разделы, сериал, страница
# ролика) — у всех площадок один (R112). Поиск YouTube на здоровом сервере (замеры 24.10): yt-dlp в
# контейнере службы стенда — 3,6–4,9 с и выброс 14,4 с при нагрузке машины 4,3 на 4 ядра, через API
# стенда — 10,6 и 15,2 с, разбор ролика — 3–5 с; Rutube и VK — 0,6–2,3 с. 25 с — запас в 1,7 раза над
# худшим выбросом, а не минуты: через «чёрную дыру» один поиск yt-dlp висел 160 с. Короче нельзя:
# выход за срок — сбой в счёт автомата (`reach.py`), и три медленных поиска на загруженном, но живом
# сервере не должны объявить YouTube недоступным. Вышел срок — отказ словами (504 `CINEMA_TIMEOUT`).
# Клиент ждёт на 5 с дольше (`web/src/core/cinema/reach.ts`).
CATALOG_DEADLINE = 25.0
# Срок на разбор ролика в поток (`resolve`): к разбору страницы добавляются второй заход yt-dlp с
# cookies после проверки на бота и чтение индексов DASH, поэтому на пять секунд больше каталога.
RESOLVE_DEADLINE = 30.0
# Потоков, в которых меряются и переписываются чужие плейлисты (`Cinema.manifest`) и переводятся чужие
# субтитры (`Cinema.subtitles`), и сколько работ ждут их сверх того: дальше — отказ 503, а не очередь без
# конца. Место занимается раньше, чем прочитан первый байт чужого тела: чтение плейлиста — это до 8 МБ в
# памяти, и сотня подписанных адресов одной ссылки не должна читать их разом.
REWRITE_THREADS = 2
REWRITE_WAITING = 8
# Готовый файл — кусками, как у YouTube (R172). `<video src>` просит файл открытым диапазоном (`bytes=N-`) и
# держит соединение, пока не дочитает: всё, что он не забрал, лежит в буферах сокетов по дороге (у Windows —
# до 16 МБ), и замер стенда показал 48 с фильма впереди просмотренного вместо 15–20 с, которые держит сам
# Chromium. Ответ на открытый диапазон поэтому — до границы куска в 2 МБ (5 с фильма в 3 Мбит/с): плеер сам
# спрашивает следующий кусок, когда тот ему нужен, — ровно столько впереди, сколько он решил держать, и ещё
# не больше куска в пути (22 с в том же замере). Границы кусков общие (кратные `FILE_CHUNK`): следующий
# вопрос начинается с границы у всех зрителей комнаты. Явный диапазон (`bytes=N-M`: DASH, Safari) — как есть.
FILE_CHUNK = 2 * 1024 * 1024
# Сколько чужих ответов подходящего размера (`Segments.largest`, 12 МБ) читается в общую память разом: каждый
# — до двух своих размеров в памяти, пока читается. Остальные в этот миг идут к зрителю потоком, мимо памяти.
FOREIGN_READS = 8
# Целый кусочек (HLS) — со своими сроками, а не с общими (`net.TIMEOUT`: соединение 20 с, чтение 60 с).
# Пока кусочек качается, его ждут все зрители комнаты (`Segments.lock`), а плеер спрашивает заново через
# 10 с без первого байта: застрявшее на минуту чтение держало бы всю комнату на крутящемся кружке, а
# повтор плеера вставал бы в очередь за ним же. Живой YouTube отдаёт кусок за 0,1–0,3 с (замер с машины
# ядра, 09.11.2026), самый тяжёлый (1080p60, 4–5 МБ) — за секунду; пауза в 8 с посреди тела — это уже
# обрыв, а не медленная площадка. Сорвалось тело — ещё одна попытка новым соединением (`SEGMENT_TRIES`).
SEGMENT_TIMEOUT = httpx.Timeout(8.0, connect=5.0)
SEGMENT_DEADLINE = 25.0
SEGMENT_TRIES = 2
# Чтение вперёд (`Cinema.ahead`): плеер спросил кусок N — следующий (N+1) качается в общую память сразу, а
# не когда плеер его попросит. Ответ к зрителю идёт после того, как кусок целиком у нас: без чтения вперёд
# каждый кусок стоил зрителю загрузки с площадки и затем своей, с ним — только своей. Особенно после
# перемотки: первый кусок нового места — две загрузки, следующие — уже одна. Одновременно — не больше
# `AHEAD_LIMIT` на сервер; только у площадок каталога (у чужих страниц своя память, `FOREIGN_READS`).
AHEAD_LIMIT = 8
# Площадка с удержанием сеанса (`Provider.holds_session`, Twitch): новый главный плейлист эфира — новый сеанс
# у площадки и новый преролл (≈ 30 с рекламы), опрос списков кусков того же главного — нет (замер 07.12.2026).
# Поэтому эфир такой площадки — один сеанс на комнату: главный плейлист помнится по встрече и адресу площадки,
# пока плеер опрашивает его списки кусков (без опроса `SESSION_IDLE` он отпускается и не держится дольше
# `SESSION_MAX`), а ответ разбора помнится комнатой, пока она держит его главный (или первые `SESSION_IDLE`
# после разбора), и отдаётся под свежей подписью. Главных в памяти — не больше `SESSIONS` (и ответов разбора
# таких эфиров — тоже).
SESSION_IDLE = 120
SESSION_MAX = 6 * 3600
SESSIONS = 256
REWRITES_BUSY = "Сервер сейчас занят видео других комнат — попробуйте ещё раз"
NOT_A_LINK = "Это не ссылка на страницу: нужен адрес, который начинается с https:// или http://"
DENIED_HOST = "Ссылки с этого сайта владелец сервера закрыл"


def deny_list(text: str | None) -> frozenset[str]:
    """Хосты из `CINEMA_LINK_HOSTS_DENY` (через запятую или пробел): строчными, без `www.` и точки в конце."""
    hosts = (part.strip().lower().rstrip(".") for part in re.split(r"[,\s]+", text or ""))
    return frozenset(host.removeprefix("www.") for host in hosts if host)


def denied(url: str, hosts: frozenset[str]) -> bool:
    """Закрыт ли хост ссылки (или домен над ним): `films.example` закрывает и `cdn.films.example`."""
    host = (urlsplit(url).hostname or "").lower().rstrip(".")
    return any(host == item or host.endswith("." + item) for item in hosts)
NO_PLAYLIST = "Площадка не отдала плейлист"
# Поток плеера страниц (`sniffer.py`) не отдаётся с его профилем — или профиля уже нет (служба
# перезапустилась). 410 плеер комнаты понимает как «подпись устарела» и просит поток заново (`refresh`).
STALE = "Поток устарел — плеер откроет его заново"
REFUSING = (401, 403, 410)

Kind = Literal["video", "channel"]

# Имя канала приходит от браузера и уходит в чужой адрес, поэтому проверяется здесь, а не
# «где-нибудь потом»: у YouTube это `UC…` или `@псевдоним`, у Twitch — логин. Проверка —
# `fullmatch`, а не `match` с `$`: `$` совпадает и перед завершающим переводом строки, и
# `UCabc\n` доезжал до адреса yt-dlp и до текста запроса GraphQL.
CHANNEL_ID = re.compile(r"[A-Za-z0-9_.@-]{1,80}")


class Resolve(BaseModel):
    # Площадку проверяет реестр, а не перечень в схеме: незнакомая или выключенная — это отказ
    # 400 с человеческим текстом, как и любой другой вопрос, на который у площадки ответа нет.
    provider: str = Field(max_length=32)
    contentId: str = Field(min_length=1, max_length=64, pattern=r"[A-Za-z0-9_-]+")
    kind: Kind = "video"
    adaptive: bool = False
    refresh: bool = False


class Link(BaseModel):
    # Длиннее двух тысяч знаков ссылок не бывает (`address.LONGEST`); что это вообще ссылка,
    # проверяет фасад — человеческим отказом, а не ошибкой схемы.
    url: str = Field(min_length=1, max_length=address.LONGEST)


# Что показывает страница канала. `about` — единственная без ленты: она про сам канал.
Tab = Literal["videos", "streams", "shorts", "playlists", "about"]

# Плейлист (`PL…`, `UU…`, `OLAK5uy_…`) проверяется тем же правилом, что и имя канала: строка
# уходит в чужой адрес, и всё, что не буква, цифра или знак из списка, до него не доходит.
CATALOG_ID = CHANNEL_ID
# Номер раздела проверяет площадка (`Provider.category_id`): у Twitch и Rutube это число, у VK
# Видео — её строка.
# Сериал и его сезон: у Rutube и ivi это числа. Общая форма здесь только
# отсекает то, чему в чужом адресе не место (слэши, точки, пробелы); свою форму площадка
# проверяет сама.
SERIES_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
SEASON_ID = SERIES_ID
# Больше субтитров не бывает: реплики трёхчасового фильма — пара сотен килобайт.
SUBTITLES_LIMIT = 2 * 1024 * 1024
# Срок на весь ответ субтитров, от запроса до последнего байта. Сроки httpx — на каждое чтение
# отдельно, и площадка, отдающая по байту раз в несколько секунд, держала бы запрос сколько
# угодно; файл в сотню килобайт за пятнадцать секунд приезжает с любой связью.
SUBTITLES_DEADLINE = 15.0


def _room(room: str) -> str:
    """
    Одно написание номера комнаты. Ядро принимает UUID в любом регистре, и счёт по строке из
    адреса давал бы каждой комнате свой предел на каждое её написание.
    """
    try:
        return str(uuid.UUID(room))
    except ValueError:
        return room


def _listed(names: list[str]) -> str:
    """«YouTube, Twitch и Rutube» — перечень словами, как его говорят, а не через запятую до конца."""
    return names[0] if len(names) == 1 else f"{', '.join(names[:-1])} и {names[-1]}"


def _checked(answer: Any) -> tuple[bool, str | None]:
    """Ответ `gather` с `return_exceptions`: исключение мимо `_availability` — тоже «недоступна»."""
    if isinstance(answer, BaseException):
        return False, "Не удалось проверить площадку"
    return answer


class Cinema:
    # Сколько ждать ответа площадки на «работаешь ли ты отсюда». Список площадок — первое, что
    # видит открывший кинозал, и дольше трёх секунд он ждать не должен.
    AVAILABILITY_TIMEOUT = 3.0

    def __init__(
        self,
        secret: str,
        client: httpx.AsyncClient | None = None,
        *,
        enabled: str | None = None,
        net: NetConfig | None = None,
        links: Any = None,
        sniffer: Sniffer | None = None,
        deny_hosts: str | None = None,
    ):
        """
        `enabled` — какие площадки включены, строкой как в `CINEMA_PROVIDERS`; пусто — все.
        `net` — выход наружу (`NetConfig.from_env`): прокси, cookies и разрешённые частные сети.
        `client` — один клиент httpx на все площадки вместо своих (так тесты подменяют сеть).
        `links` — где помнить номера ссылок «По ссылке» (`store.Links`); пусто — память процесса.
        `sniffer` — плеер страниц (`CINEMA_SNIFFER_URL`, контейнер `sniffer`); без него страницу, которую не
        понял yt-dlp, кинозал не открывает.
        `deny_hosts` — сайты, ссылки с которых «По ссылке» не открывает (`CINEMA_LINK_HOSTS_DENY`, A9): рычаг
        владельца после жалобы правообладателя или хостера.
        """
        self.denied_hosts = deny_list(deny_hosts)
        config = net or NetConfig()
        # Площадки с любыми хостами («По ссылке») без секрета не регистрируются вовсе (M14).
        # Их подпись держится на `INTERNAL_SECRET`; пустой — все подписи считаются на запасном «cord-cinema»,
        # который знает кто угодно, и `public_any` превращается в открытый прокси к любому публичному адресу.
        # У compose секрет обязателен (`:?`), но dev и запуск без compose этим не прикрыты — поэтому отказ
        # здесь, у самого кинозала: без секрета такие площадки просто выключены, с ясной строкой в журнале.
        self._providers = tuple(kind for kind in PROVIDERS if secret or not kind.hosts.public_any)
        closed = [kind.id for kind in PROVIDERS if kind not in self._providers]
        if closed:
            logger.warning(
                "кинозал: без INTERNAL_SECRET площадки с любыми хостами выключены (иначе открытый прокси): "
                "%s",
                ", ".join(closed),
            )
        # Подпись открывает адрес только по политике хостов своей площадки — и только
        # включённой: выключенная площадка не отдаёт через прокси ничего, даже по старой ссылке.
        self.signer = Signer(secret, self._hosts)
        self.segments = Segments()
        # Списки кусочков чужих страниц — на своей полке: выселить список каталога они не могут (`Shelves`).
        self.reels = Shelves(self.signer, self._foreign)
        # Чужие плейлисты («По ссылке») меряются и переписываются здесь, а не в цикле событий и не в
        # общем пуле `to_thread`: даже в пределах это до двадцати тысяч подписей (`Cinema.manifest`).
        self.rewrites = concurrent.futures.ThreadPoolExecutor(
            max_workers=REWRITE_THREADS, thread_name_prefix="cinema-rewrite"
        )
        # Сколько чужих плейлистов и субтитров сейчас читается, в этих потоках или в очереди к ним (считает
        # цикл событий; место занимает `_admit`).
        self.rewriting = 0
        # Чтения чужих ответов в общую память (`fetch`): не больше `FOREIGN_READS` разом.
        self.foreign_reads = asyncio.Semaphore(FOREIGN_READS)
        # Чтение вперёд (`ahead`): идущие задачи — чтобы их не собрал сборщик мусора, — и сколько их.
        self._ahead: set[asyncio.Task[None]] = set()
        # Сколько кусочков прочитано вперёд и сколько из них потом спросил зритель (метрики).
        self.read_ahead = 0
        self.catalog = Memo()
        self.sources = Memo(capacity=64)
        # Эфиры площадок с удержанием сеанса (`Provider.holds_session`): ответ разбора — по комнате и на часы
        # (`SESSION_MAX`, пока его главный держат), поэтому в своей памяти: общую память разборов (64 места на
        # всех) часы чужих эфиров не занимают, и разборы других комнат не выселяют сеанс комнаты раньше срока.
        # И их главные плейлисты — по встрече и адресу площадки.
        self.sessions = Memo(capacity=SESSIONS)
        self.masters = Masters()
        self.resolves = Window(
            RESOLVES_PER_MINUTE, 60.0, "Комната слишком часто открывает видео, подождите минуту"
        )
        self.links = Window(
            LINKS_PER_MINUTE, 60.0, "Комната слишком часто открывает ссылки, подождите минуту"
        )
        # Каждая площадка ходит наружу своим клиентом: своим прокси, под общей защитой «только
        # наружу» и тем браузером, какой она назвала (`net.py`).
        self.net = Net(config, self._hosts, client=client, agents=self._agent)
        # Достаёт ли сервер до каждой площадки (R112): проба и счёт запросов идут тем же клиентом
        # площадки — через её прокси, — что и каталог, и yt-dlp (`reach.py`).
        self.reach = Reach(self.net.client_for)
        # Сколько раз прокси переспрашивал площадку о сегменте после сбоя (`_open`, R04).
        self.retries = 0
        # yt-dlp площадки с любыми хостами («По ссылке») ходит наружу только через охраняемый выход:
        # её защита — та же, что у её клиента httpx, её прокси — тот же (`egress.py`). Поднимается
        # выход лениво, на первом разборе.
        self.egress = {
            kind.id: Egress(self.net.guard_for(kind.id), upstream=config.proxy_for(kind.id))
            for kind in self._providers
            if kind.hosts.public_any
        }
        self.book = links
        self.key = (secret or "cord-cinema").encode()
        # Плеер страниц и профили заголовков его потоков: пишет их площадка «По ссылке», читает прокси.
        self.sniffer = sniffer
        self.profiles = Profiles()
        # Кому cookies — только запасной ход, решает не эта строка, а сама площадка
        # (`Provider.cookies_fallback`, см. `providers/youtube.py`): здесь его просто собирают.
        self.ytdlp = YtDlp(
            config,
            cookies_fallback=(kind.id for kind in self._providers if kind.cookies_fallback),
            egress=self.egress,
        )
        self.resolver = Resolver(self.signer, self.ytdlp, self.image)
        self.registry = Registry((kind(self._kit(kind)) for kind in self._providers), enabled)
        if any(self.registry.find(provider) is not None for provider in self.egress):
            # Площадка с чужими страницами включена — предел на тело ответа сайта должен держаться на
            # этой сборке, иначе служба не поднимается (`resolve.check_reading`).
            check_reading()
        known = {kind.id for kind in PROVIDERS} | MUSIC_ONLY
        strangers = sorted((set(config.proxies) | set(config.cookies) | set(config.private)) - known)
        if strangers:
            # Опечатка в имени площадки не гасит кинозал, но и молча не проглатывается.
            logger.warning(
                "CINEMA_PROXY_*/CINEMA_COOKIES_*/CINEMA_PRIVATE_HOSTS_*: незнакомые площадки пропущены: "
                "%s (кинозал знает: %s)",
                ", ".join(strangers),
                ", ".join(sorted(known)),
            )

    def sweep(self) -> dict[str, int]:
        """Срок памяти кинозала (Р-134, уборка службы): кусочки видео и ответы площадок, чей срок вышел, —
        прочь, даже если их больше никто не спросит. Сколько забыто по видам.

        Ответ сеанса комнаты прочь и раньше своих шести часов — как только его сеанс кончился
        (`_ended`): комната ушла, главный отпущен, а ответ лежал бы до `SESSION_MAX`. Главные убираются
        первыми — по ним это и решается, и отпущенные считаются здесь, а не внутри проверки ответов."""
        masters = self.masters.sweep()
        return {
            "cinema_segment": self.segments.sweep(),
            "cinema_answer": self.catalog.sweep()
            + self.sources.sweep()
            + self.sessions.sweep(self._session_over)
            + masters,
        }

    async def close(self):
        await asyncio.gather(*(gate.close() for gate in self.egress.values()), return_exceptions=True)
        self.rewrites.shutdown(wait=False, cancel_futures=True)
        self.ytdlp.close()
        if self.sniffer is not None:
            await self.sniffer.close()
        await self.net.close()

    def _kit(self, kind: type[Provider]) -> Kit:
        # Память площадки — общая память под её именем: ключ одной площадки не может ни
        # прочитать, ни затереть ответ другой, даже при одинаковом номере ролика. Обложки она
        # подписывает своим именем: чужой хост её подпись не откроет.
        return Kit(
            memo=self.catalog.scope(kind.id),
            image=functools.partial(self.image, provider=kind.id),
            ytdlp=self.ytdlp,
            links=self.book,
            key=self.key,
            egress=self.egress.get(kind.id),
            sniffer=self.sniffer if kind.hosts.public_any else None,
            profiles=self.profiles,
        )

    def _hosts(self, provider: str) -> HostPolicy | None:
        found = self.registry.find(provider)
        return found.hosts if found else None

    def _foreign(self, provider: str) -> bool:
        """Чужие страницы: площадка с любыми хостами — или площадки нет вовсе (тогда строже всего)."""
        found = self.registry.find(provider)
        return found is None or found.hosts.public_any

    def _agent(self, provider: str) -> str | None:
        found = self.registry.find(provider)
        return found.user_agent if found else None

    def _ctx(self, room: str, source: Provider) -> Ctx:
        return Ctx(room=_room(room), net=self.net.client_for(source.id))

    async def _gate(self, source: Provider) -> None:
        """
        Площадка, которая отсюда заведомо не работает (ivi вне России, `Provider.gate`), отказывает раньше
        автомата и раньше вопроса к ней: «только в России» — правда, а «недоступна с этого сервера» от
        мигнувшей пробы и пустая витрина — нет (R172).
        """
        if type(source).gate is Provider.gate:
            return  # площадке проверять нечего — и клиента ей ради этого не собирают
        await source.gate(self.net.client_for(source.id))

    async def _ask(
        self,
        source: Provider,
        work: Callable[[], Awaitable[Any]],
        deadline: float | None = None,
        room: str = "",
    ) -> Any:
        """
        Вопрос к площадке — через её автомат и под общим сроком (`reach.Reach.call`).

        Площадка признана недоступной — отказ сразу, не трогая ни yt-dlp, ни пул; не уложилась в срок —
        отказ словами. `room` — только у тяжёлого вопроса (разбор ролика через yt-dlp): он идёт по полосам
        комнаты и сервера, заняты — `429 PLATFORM_BUSY`; вопросы каталога страница шлёт по пять разом, и
        полос им не нужно. «По ссылке» — мимо: её сайты чужие, и срок у её разбора свой.
        """
        if not self.reach.tracked(source):
            return await work()
        return await self.reach.call(
            source, work, CATALOG_DEADLINE if deadline is None else deadline, room=room or None
        )

    async def watch(self, more: Callable[[], Iterable[Provider]] | None = None) -> None:
        """
        Фоновая проба площадок на всё время службы (`app.py`, `lifespan`).

        `more` — площадки музыки без двойника в кинозале (`Sources.gates`): автомат у них тот же.
        """
        await self.reach.watch(lambda: list(self.registry) + (list(more()) if more else []))

    def metric_lines(self) -> list[str]:
        """Строки `/metrics` кинозала: доступность площадок, занятые ими потоки yt-dlp, полосы, повторы."""
        sources = list(self.registry)
        lines = self.reach.metric_lines(sources)
        name = "cord_cinema_ytdlp_threads"
        lines += [
            f"# HELP {name} Потоки yt-dlp, которые площадка занимает сейчас.",
            f"# TYPE {name} gauge",
        ]
        lines += [
            f'{name}{{provider="{source.id}"}} {self.ytdlp.busy.get(source.id, 0)}'
            for source in sources
            if self.reach.tracked(source)
        ]
        lines += self.reach.lane_lines()
        name = "cord_cinema_upstream_retries_total"
        lines += [
            f"# HELP {name} Повторы запроса к площадке за сегментом или плейлистом после сбоя (`_open`).",
            f"# TYPE {name} counter",
            f"{name} {self.retries}",
        ]
        name = "cord_cinema_read_ahead_total"
        lines += [
            f"# HELP {name} Кусочки HLS, прочитанные вперёд в общую память до вопроса плеера (`ahead`).",
            f"# TYPE {name} counter",
            f"{name} {self.read_ahead}",
        ]
        return lines

    def _able(self, provider: str, feature: str) -> Provider:
        """
        Площадка, у которой это есть.

        Отказ звучит раньше, чем разбирается остальной ввод, — как и тогда, когда проверка
        площадки стояла первой строкой метода: у Twitch «плейлистов нет» и с кривым адресом.
        """
        source = self.registry.get(provider)
        if not getattr(source.features, feature):
            raise source.refuse(feature)
        return source

    # --- площадки ----------------------------------------------------------------------

    async def providers(self) -> dict[str, list[wire.ProviderEntry]]:
        """
        Какие площадки включены, работают ли они отсюда и что у каждой есть.

        Недоступная с этого сервера (`reach.py`) — `available: false`, причина словами и `code`
        `CINEMA_UNREACHABLE`: по коду клиент называет причину на языке человека и отмечает площадку в
        каталоге. Её собственная проверка (страна у ivi) тогда не спрашивается: до площадки всё равно
        не дойти. Ответ о доступности — из памяти автомата; наружу список ходит только пробой площадки,
        закрытой пробой, и не чаще раза в полминуты (`Reach.refresh`) — так «Повторить» узнаёт правду.
        """
        listed = list(self.registry)
        # «Повторить» у недоступной площадки спрашивает этот список: закрытую пробой — проверить сейчас.
        await asyncio.gather(*(self.reach.refresh(source) for source in listed), return_exceptions=True)
        # Площадка, которая сама уже сказала, что отсюда не работает (ivi вне России), так и называется,
        # хоть бы её автомат и был открыт: «только в России» — правда, а мигнувшая проба — нет.
        down = {
            source.id: None if _refuses_itself(source) else self.reach.down(source) for source in listed
        }
        answers = await asyncio.gather(
            *(
                _ready((False, down[source.id])) if down[source.id] else self._availability(source)
                for source in listed
            ),
            return_exceptions=True,
        )
        entries: list[wire.ProviderEntry] = []
        for source, (available, reason) in zip(listed, map(_checked, answers)):
            entry: wire.ProviderEntry = {
                "id": source.id,
                "available": available,
                "reason": reason,
                "account": source.features.account,
                # Входить пока не во что: ни одной площадке кинозала аккаунт не нужен, поэтому
                # входов у комнаты нет (сам сейф входов, `accounts.Vault`, уже есть — для Яндекс Музыки).
                "connected": False,
                "features": {
                    name: value for name, value in asdict(source.features).items() if name != "account"
                },
            }
            if down[source.id]:
                entry["code"] = "CINEMA_UNREACHABLE"
            elif not available:
                # Своя причина площадки — кодом и тем, что к нему нужно (страна сервера у ivi): клиент
                # называет её на языке человека, а не русскими словами службы.
                entry.update(source.unavailable_extra())
            entries.append(entry)
        return {"providers": entries}

    async def _availability(self, source: Provider) -> tuple[bool, str | None]:
        """
        Проверка одной площадки — под своим сроком и своей защитой.

        Список площадок — первое, что видит открывший кинозал, и он не должен зависеть от
        самой медленной или самой сломанной из них: упавшая проверка — это «недоступна» у одной
        карточки, а не 500 на весь список, зависшая — «не ответила» через три секунды.
        """
        try:
            async with asyncio.timeout(self.AVAILABILITY_TIMEOUT):
                available, reason = await source.availability(self.net.client_for(source.id))
        except TimeoutError:
            return False, "Площадка не ответила вовремя"
        except Exception as error:
            # Текст исключения в журнал не идёт: в нём бывают адреса с ключами доступа.
            logger.warning("кинозал: проверка площадки %s упала: %s", source.id, type(error).__name__)
            return False, "Не удалось проверить площадку"
        return bool(available), reason

    # --- поиск и каталог -------------------------------------------------------------

    async def search(self, provider: str, query: str, cursor: str = "", *, room: str = "") -> dict[str, Any]:
        """
        Что показать по набранному — и что показать, пока не набрано ничего.

        Ответ один на все площадки: лента карточек, а над ней полки — каналы у YouTube,
        категории у Twitch. Полка приезжает только с первой порцией: листая ленту вниз,
        каналы второй раз не ищут.
        """
        source = self._able(provider, "search")
        offset = offset_of(cursor)
        ctx = self._ctx(room, source)
        await self._gate(source)
        return await self._ask(source, lambda: source.search(ctx, query.strip(), offset))

    async def channel(
        self, provider: str, channel_id: str, tab: Tab = "videos", cursor: str = "", *, room: str = ""
    ) -> dict[str, Any]:
        """
        Страница канала, вкладка за вкладкой.

        Вкладки здесь те же, что у площадки, и это не украшение: канал, у которого пять сотен
        роликов, десяток плейлистов и идущий прямо сейчас эфир, одной лентой не показывается
        никак. Каждая вкладка листается своей лентой; `about` ленты не имеет вовсе.
        """
        source = self._able(provider, "channels")
        if not CATALOG_ID.fullmatch(channel_id):
            raise HTTPException(400, "Непонятное имя канала")
        offset = offset_of(cursor)
        ctx = self._ctx(room, source)
        await self._gate(source)
        # Регистр в ключе — как у площадки: `UCabc` и `UCABC` у YouTube два разных канала.
        return await self.catalog.scope(source.id).get(
            f"channel:{channel_id}:{tab}:{offset}",
            lambda: self._ask(source, lambda: source.channel(ctx, channel_id, tab, offset)),
            # Память короткая нарочно: сверху у канала лежит самое свежее, и «самое свежее»
            # не должно означать «самое свежее полчаса назад».
            60,
        )

    async def playlist(
        self, provider: str, playlist_id: str, cursor: str = "", *, room: str = ""
    ) -> dict[str, Any]:
        """Плейлист целиком: его описание и ролики в том порядке, в котором их собрали."""
        source = self._able(provider, "playlists")
        if not CATALOG_ID.fullmatch(playlist_id):
            raise HTTPException(400, "Непонятный адрес плейлиста")
        offset = offset_of(cursor)
        ctx = self._ctx(room, source)
        await self._gate(source)
        return await self.catalog.scope(source.id).get(
            f"playlist:{playlist_id}:{offset}",
            lambda: self._ask(source, lambda: source.playlist(ctx, playlist_id, offset)),
            60,
        )

    async def categories(
        self, provider: str, query: str = "", cursor: str = "", *, room: str = ""
    ) -> dict[str, Any]:
        """Разделы площадки: что смотрят прямо сейчас, по играм и рубрикам."""
        source = self.registry.get(provider)
        if not source.features.categories:
            # Площадка без разделов отвечает пустым списком, а не отказом, — и раньше, чем
            # разбирается курсор: так кинозал отвечал всегда.
            return {"items": [], "next": None}
        offset = offset_of(cursor)
        ctx = self._ctx(room, source)
        await self._gate(source)
        return await self._ask(source, lambda: source.categories(ctx, query.strip(), offset))

    async def category(
        self, provider: str, category_id: str, cursor: str = "", *, room: str = ""
    ) -> dict[str, Any]:
        """Один раздел: его карточка и эфиры, которые идут в нём сейчас."""
        source = self._able(provider, "categories")
        if not source.category_id.fullmatch(category_id):
            raise HTTPException(400, "Непонятный раздел")
        offset = offset_of(cursor)
        ctx = self._ctx(room, source)
        await self._gate(source)
        return await self._ask(source, lambda: source.category(ctx, category_id, offset))

    async def series(
        self, provider: str, series_id: str, season: str = "", cursor: str = "", *, room: str = ""
    ) -> dict[str, Any]:
        """
        Страница сериала: шапка, сезоны и серии открытого сезона порциями.

        Сезон не выбран — площадка открывает свой первый. Память — как у страниц канала, но
        длиннее: серии у сериала появляются раз в неделю, а не раз в минуту.
        """
        source = self._able(provider, "series")
        if not SERIES_ID.fullmatch(series_id):
            raise HTTPException(400, "Непонятный адрес сериала")
        if season and not SEASON_ID.fullmatch(season):
            raise HTTPException(400, "Непонятный сезон")
        offset = offset_of(cursor)
        ctx = self._ctx(room, source)
        await self._gate(source)
        return await self.catalog.scope(source.id).get(
            f"series:{series_id}:{season}:{offset}",
            lambda: self._ask(source, lambda: source.series(ctx, series_id, season or None, offset)),
            300,
        )

    async def details(self, provider: str, content_id: str, kind: Kind, *, room: str = "") -> dict[str, Any]:
        source = self.registry.get(provider)
        # Форма адреса — площадки: она знает, какие id у неё бывают (`Provider.content_id`).
        if not source.content_id.fullmatch(content_id):
            raise HTTPException(400, "Непонятный адрес видео")
        ctx = self._ctx(room, source)
        await self._gate(source)
        return await self.catalog.scope(source.id).get(
            f"details:{kind}:{content_id}",
            lambda: self._ask(source, lambda: source.details(ctx, kind, content_id)),
            600,
        )

    def image(self, url: str, provider: str) -> str | None:
        """Обложка у нас, а не у площадки. Адрес без схемы получает её здесь — иначе он
        не прошёл бы политику хостов и картинка тихо пропала бы с карточки. Картинка с хоста
        чужой площадки не подписывается вовсе: её подпись всё равно ничего бы не открыла. Длиннее
        `address.LONGEST` — тоже нет: адрес обложки приходит из чужого ответа, а подписанный он лежит в общей
        памяти (`sources`) и уходит в каждый ответ `resolve` (I2)."""
        full = absolute(url)
        if not full or len(full) > address.LONGEST or not self.signer.allows(full, provider):
            return None
        return proxied(self.signer, full, "image", IMAGE_TTL, provider=provider)

    # --- вставленная ссылка -----------------------------------------------------------

    async def link(self, url: str, *, room: str = "") -> dict[str, Any]:
        """
        Куда ведёт ссылка, которую вставили в кинозал.

        Узнала её площадка — ответ `route`: какая площадка, что это (`kind`), номер в её форме и
        страница её сцены (`page`), — и клиент открывает сцену площадки сразу там. Не узнала ни
        одна — ответ `item`: карточка общего пути по ссылке и, пока его нет, `null` с причиной
        словами (`reason`). Ссылку на выключенную площадку узнают, но не открывают: настройку
        сервера ссылка не обходит.

        Свою ссылку площадки узнают по самому адресу (`match`), без запроса наружу. Чужую разбирает
        общий путь — площадка «По ссылке» (`providers/link.py`): yt-dlp через охраняемый выход, и на
        каждом шаге разбора тот же `match` — встроенный плеер своей площадки уходит в её сцену.
        Предел — на каждую ссылку (`LINKS_PER_MINUTE`), раньше разбора; у разбора — свой, строже.
        """
        url = url.strip()
        if not address.web(url):
            raise HTTPException(400, NOT_A_LINK)
        self.links.take(_room(room))
        found = self._route(url)
        if found is not None:
            # Ссылка на площадку, до которой этот сервер не достаёт, — отказ сразу, здесь же: сцена её
            # открылась бы только затем, чтобы отказать на странице ролика (R112).
            target = self.registry.find(found["route"]["provider"]) if "route" in found else None
            if target is not None:
                await self._gate(target)
                self.reach.refuse_if_down(target)
            return found
        # Сайт, который владелец закрыл после жалобы (A9), — отказ до yt-dlp: наружу не уходит ни запроса.
        if denied(url, self.denied_hosts):
            return {"item": None, "reason": DENIED_HOST}
        general = self.registry.find(General.id)
        if not isinstance(general, General):
            names = [source.name for source in self.registry]
            known = f": кинозал узнаёт ссылки {_listed(names)}" if names else ""
            return {"item": None, "reason": f"Эту ссылку пока не открыть{known}"}
        return await general.inspect(
            self._ctx(room, general), url, self._route, functools.partial(self._settle, general)
        )

    def _route(self, url: str) -> dict[str, Any] | None:
        """
        Чья это ссылка: `route` в сцену своей площадки, отказ словами, если площадка выключена, или
        `None` — своей площадки у ссылки нет. Только разбор адреса: зовётся и из потока yt-dlp.
        """
        for source in self.registry.known():
            found = source.match(url)
            if found is None:
                continue
            if self.registry.find(source.id) is None:
                off = f"Это ссылка на {source.name}, а эта площадка выключена на этом сервере"
                return {"item": None, "reason": off}
            route = {"provider": source.id, "kind": found.kind, "id": found.id, "page": found.page}
            return {"route": route}
        return None

    async def _settle(
        self, source: Provider, plan: SourcePlan, info: dict[str, Any], item_id: str
    ) -> dict[str, Any]:
        """
        Поток по уже разобранной странице — сразу в общую память `resolve`: «Смотреть вместе» после
        карточки не ждёт второго разбора той же страницы, и адрес у всей комнаты один. Эфир это или
        запись, знает только разбор потока (`Resolver.settle`) — под этим видом ответ и запоминается.
        """
        net = self.net.client_for(source.id)
        found = await self.resolver.settle(plan, info, net, source.id, item_id, True)
        kind = "channel" if found["live"] else "video"
        # DASH играет только браузер с MSE: браузеру без него (`adaptive` ложно) такой ответ не годится, и его
        # `resolve` разберёт поток сам.
        for adaptive in (True,) if found["kind"] == "dash" else (True, False):
            await self.sources.get(
                f"{source.id}:{kind}:{item_id}:{adaptive}", functools.partial(_ready, found), _kept_for
            )
        return found

    # --- разрешение ссылки в поток ---------------------------------------------------

    async def resolve(self, request: Resolve, *, room: str = "") -> dict[str, Any]:
        # Один разбор на всю комнату: пятеро зрителей открывают одно и то же видео в одну и ту
        # же минуту, и пять запросов к площадке ради одного ответа — это просто пять ожиданий.
        # Живой эфир держится меньше: его адреса обновляются чаще, чем меняется афиша.
        source = self.registry.get(request.provider)
        # Схема запроса проверяет только общий вид, а `pattern` у pydantic ищет совпадение, а не
        # сравнивает целиком: `aqz-KE-bpKQ&list=…` дописывал параметры в адрес страницы. Форму
        # целиком знает площадка — ей и решать, раньше памяти и раньше yt-dlp.
        if not source.content_id.fullmatch(request.contentId):
            raise HTTPException(400, "Непонятный адрес видео")
        await self._gate(source)
        # Эфир площадки с удержанием сеанса (Twitch): новый разбор — новый сеанс у площадки и новый преролл,
        # поэтому ответ — один на комнату (две комнаты — два сеанса, как два телевизора) и помнится, пока
        # комната держит его главный (`Masters`), а не 45 с: опоздавший и переоткрывший плеер получают тот же
        # сеанс. `adaptive` в ключе нет: эфир не бывает DASH (`Resolver.settle`), и браузер без MSE, как и
        # плановое обновление подписи (оно спрашивает без `adaptive`), не должен открывать комнате второй
        # сеанс. Ответ на всех — годный всем, поэтому без DASH.
        held = source.holds_session and request.kind == "channel"
        memo = self.sessions if held else self.sources
        if held:
            key = f"{source.id}:{request.kind}:{request.contentId}:{_room(room)}"
            request = request.model_copy(update={"adaptive": False})
        else:
            key = f"{source.id}:{request.kind}:{request.contentId}:{request.adaptive}"
        refresh = request.refresh
        if refresh and isinstance(source, General) and source.fresh(request.contentId):
            # Поток плеера страниц только что вытянут заново — по просьбе соседа по комнате: второй раз за
            # те же секунды страницу не открывают, ответ — тот, что уже есть.
            refresh = False
        if held and not refresh and self._ended(memo.peek(key), _room(room)):
            # Сеанс комнаты у площадки кончился: его главный отпущен, а адрес в ответе — с токеном первого
            # разбора, который мог и истечь. Новый сеанс теперь неизбежен — пусть он будет со свежим токеном.
            memo.forget(key)
        # Предел — на работу, а не на вопросы: готовый ответ и разбор, который уже идёт для
        # соседа по комнате, наружу ничего не стоят. Иначе комната из десяти человек упиралась бы
        # в предел за три ролика, а злоумышленник с `refresh` — нет. `refresh` — работа всегда,
        # кроме присоединения к идущему разбору. Предел проверяется раньше, чем `refresh`
        # забывает готовый ответ: отказ 429 не должен стоить комнате того, что у неё уже есть.
        #
        # Новый разбор ссылки «По ссылке» — ещё и под пределом комнаты у самой площадки
        # (`General.enter`): один разбор ссылки разом и десять в минуту на комнату — и вставленной,
        # и открытой по номеру. Иначе каждый номер серии с `refresh` занимал бы выход сервера сколько
        # угодно раз.
        entry = None
        if not (memo.pending(key) if refresh else memo.known(key)):
            if isinstance(source, General):
                entry = source.enter(_room(room))
            try:
                self.resolves.take(_room(room))
            except HTTPException:
                if entry is not None:
                    source.leave(_room(room), entry)
                raise
        if refresh:
            memo.forget(key)
            # Поток плеера страниц — вытянуть заново; кто присоединился к обновлению, которое уже идёт, его
            # не просит второй раз.
            if isinstance(source, General) and not memo.pending(key):
                source.renew(request.contentId)
        ctx = self._ctx(room, source)
        if held:
            kept = await memo.get(key, lambda: self._session(source, ctx, request, entry), _held_for)
            return self._resigned(kept.found)
        return await memo.get(key, lambda: self._resolve(source, ctx, request, entry), _kept_for)

    async def _session(self, source: Provider, ctx: Ctx, request: Resolve, entry: Any = None) -> _Session:
        """Разбор эфира для сеанса комнаты — и когда он сделан (`_ended`)."""
        found = await self._resolve(source, ctx, request, entry)
        return _Session(time.time(), found)

    def _ended(self, kept: _Session | None, room: str) -> bool:
        """
        Кончился ли у площадки сеанс, который комната помнит. Ответ эфира годен, пока он моложе
        `SESSION_IDLE` (плеер его ещё не успел открыть) или пока комната держит его главный
        (`Masters.holding`); иначе главный отпущен — сеанс у площадки кончился и так, а токен в адресе мог
        истечь.

        Раньше срока сеанс кончается в двух случаях. Площадка отказала в списке кусков этого главного
        уже после разбора (`Masters.refused`: эфир перезапущен) — ждать окончания первых `SESSION_IDLE`
        незачем. Адрес главного у площадки сам истекает (`expire=`) меньше чем через `SESSION_IDLE`:
        свежая подпись дальше него не уйдёт (`_resigned`), и тот же ответ отдавался бы с тем же
        `expiresAt` — клиент обновлял бы подпись раз в секунду; новый сеанс тут неизбежен, пусть он будет
        с новым адресом.
        """
        if kept is None or not kept.found["live"]:
            return False
        signed = _origin(kept.found["url"])
        if signed is None:
            return False  # не наш подписанный адрес: такой ответ живёт обычный срок (`_held_for`)
        origin = signed[1]
        moment = time.time()
        if self.resolver._expiry([origin]) - moment < SESSION_IDLE:
            return True
        refused = self.masters.refused(room, origin)
        if refused is not None and refused >= kept.born:
            return True
        if moment - kept.born <= SESSION_IDLE:
            return False
        return not self.masters.holding(room, origin)

    def _session_over(self, key: str, kept: _Session) -> bool:
        """`_ended` для уборки памяти сеансов: встреча — последнее поле ключа (`resolve`; в `_room`
        двоеточий нет)."""
        return self._ended(kept, key.rsplit(":", 1)[-1])

    def _resigned(self, found: dict[str, Any]) -> dict[str, Any]:
        """
        Ответ разбора сеанса комнаты — тот же адрес площадки (тот же сеанс), но под свежей подписью и с новым
        `expiresAt`: плановое обновление подписи у клиента (`refresh: false`) не стоит нового сеанса. Адрес
        площадки — из нашей же подписи (`u`): ответ лежит в своей памяти, и наружу этот адрес не уходит.
        """
        signed = _origin(found["url"])
        if signed is None:
            return found  # не подписанный нами адрес (DASH): переподписывать нечего
        route, origin, provider, profile = signed
        expires = self.resolver._expiry([origin])
        url = proxied(
            self.signer, origin, route, max(1, int(expires - time.time())), provider=provider, profile=profile
        )
        return {**found, "url": url, "expiresAt": int(expires * 1000)}

    async def _resolve(
        self, source: Provider, ctx: Ctx, request: Resolve, entry: Any = None
    ) -> dict[str, Any]:
        """
        Площадка говорит, откуда брать поток, а разбирает его общий `Resolver`. Место комнаты
        (`entry`) освобождается, когда кончился сам разбор, а не когда ушёл ждавший его запрос.
        """
        try:
            if not isinstance(source, General):

                async def resolved() -> dict[str, Any]:
                    plan = await source.source(ctx, request.kind, request.contentId, {})
                    return await self.resolver.resolve(
                        plan, ctx.net, source.id, request.contentId, request.adaptive
                    )

                lane = ctx.room if source.heavy_source else ""
                return await self._ask(source, resolved, RESOLVE_DEADLINE, room=lane)
            try:
                async with asyncio.timeout(LINK_RESOLVE_SECONDS):
                    plan = await source.source(ctx, request.kind, request.contentId, {})
                    return await self.resolver.resolve(
                        plan, ctx.net, source.id, request.contentId, request.adaptive
                    )
            except TimeoutError:
                raise HTTPException(504, EXPIRED) from None
        finally:
            if entry is not None:
                source.leave(ctx.room, entry)

    def dash(self, key: str) -> Response:
        return self.resolver.dash(key)

    # --- прокси ------------------------------------------------------------------------

    def _profile(self, profile_id: str) -> Profile | None:
        """
        Профиль потока по номеру из подписи (`h`). Номер есть, а профиля нет (служба перезапустилась, срок
        вышел) — 410: плеер комнаты попросит поток заново, и плеер страниц его вытянет.
        """
        if not profile_id:
            return None
        found = self.profiles.get(profile_id)
        if found is None:
            raise HTTPException(410, STALE)
        return found

    async def manifest(
        self, url: str, encodings: str | None, provider: str, profile_id: str = ""
    ) -> Response:
        """
        Плейлист площадки на наших адресах.

        Спрашивается несжатым, и сжатый вопреки просьбе — отказ: httpx распаковывает тело кусками, и
        один кусок сжатой «бомбы» — это десятки мегабайт ещё до проверки предела. Читается не больше
        `PLAYLIST_LIMIT` (у площадок каталога — `CATALOG_PLAYLIST_LIMIT`) и за `PLAYLIST_DEADLINE`. У потока
        плеера страниц — с заголовками его профиля (`profile_id`), и номер профиля уходит во все адреса
        внутри.

        У площадки с удержанием сеанса (`Provider.holds_session`) главный плейлист берётся из памяти, пока его
        списки кусков опрашивают (`Masters`): новый вопрос главного у площадки — новый сеанс с новой рекламой.
        Из памяти — только тело: переписывается оно как обычно, с подписями этого запроса.
        """
        source = self.registry.find(provider)
        foreign = self._foreign(provider)
        limit = PLAYLIST_LIMIT if foreign else CATALOG_PLAYLIST_LIMIT
        profile = self._profile(profile_id)
        # Чужой плейлист: место в переписывании — раньше первого прочитанного байта (`_admit`), мера, проверка
        # DRM, подписи и сжатие — в своих потоках, не в цикле событий.
        if foreign:
            self._admit()
        submitted = False
        try:
            load = functools.partial(self._playlist, url, provider, profile, limit)
            if source is not None and source.holds_session:
                raw, base = await self.masters.get(ROOM.get(), url, load)
            else:
                raw, base = await load()
            mark = profile.id if profile is not None else None
            if not foreign:
                return self._render(raw, base, source, provider, encodings, False, mark)
            waiting = self._offload(self._render, raw, base, source, provider, encodings, True, mark)
            submitted = True
            return await waiting
        finally:
            if foreign and not submitted:
                self._rewritten()

    async def _playlist(
        self, url: str, provider: str, profile: Profile | None, limit: int
    ) -> tuple[bytes, str]:
        """Тело плейлиста площадки (до `limit` байт, за `PLAYLIST_DEADLINE`) и адрес после переадресаций."""
        try:
            async with asyncio.timeout(PLAYLIST_DEADLINE):
                upstream = await self._open(
                    self.net.client_for(provider), url, {"Accept-Encoding": "identity"}, provider, profile
                )
                try:
                    if not _plain(upstream):
                        raise HTTPException(502, NO_PLAYLIST)
                    raw = await self._read(upstream, limit)
                finally:
                    await upstream.aclose()
        except TimeoutError:
            raise HTTPException(504, "Площадка не отдала плейлист вовремя") from None
        except HTTPException as error:
            # Обрыв, отказ площадки, сжатый вопреки просьбе и больше предела — плеер слышит одно.
            if error.status_code != 502:
                raise
            raise HTTPException(502, NO_PLAYLIST) from None
        return raw, str(upstream.url)

    def _admit(self) -> None:
        """
        Место для чужого плейлиста или чужих субтитров: чтение, работа в потоках переписывания и очередь к
        ним — не больше `REWRITE_THREADS + REWRITE_WAITING` разом; дальше — отказ 503, а не очередь без конца.
        Занимается до первого байта чужого тела, освобождает его `_offload` (когда кончилась работа) или сам
        занявший, если до работы дело не дошло.
        """
        if self.rewriting >= REWRITE_THREADS + REWRITE_WAITING:
            raise HTTPException(503, REWRITES_BUSY, headers={"Retry-After": "2"})
        self.rewriting += 1

    def _offload(self, work: Callable[..., Any], *args: Any) -> asyncio.Future[Any]:
        """
        Работа с чужим телом — в потоки переписывания. Её место (`_admit`) освобождается, когда кончилась
        сама работа, а не когда ушёл ждавший её запрос: ушедший запрос не отменяет того, что уже в потоке.
        """
        loop = asyncio.get_running_loop()
        job = self.rewrites.submit(work, *args)
        job.add_done_callback(lambda _: in_loop(loop, self._rewritten))
        return asyncio.wrap_future(job)

    def _rewritten(self) -> None:
        self.rewriting -= 1

    def _render(
        self,
        raw: bytes,
        base: str,
        source: Provider | None,
        provider: str,
        encodings: str | None,
        foreign: bool,
        profile: str | None = None,
    ) -> Response:
        """
        Плейлист на наших адресах. Чужой (`foreign`) — сначала мерой (`playlists.unwieldy`): восемь
        мегабайт однобуквенных строк стоили минут процессора и гигабайтов памяти, и отказ — раньше
        всякой подписи. Текстом байты становятся здесь, у чужого — уже в потоке переписывания: работа в
        очереди держит в памяти только свои байты, а не их текст (до четырёх байт на знак).
        """
        text = raw.decode("utf-8", errors="replace")
        if foreign and (refused := unwieldy(text, base)):
            raise HTTPException(502, f"Плейлист площадки не открыть: {refused}")
        # Список кусочков с ключом DRM (обычно он не в мастере, а здесь) — отказ, а не попытка.
        if source is not None and source.refuses_drm and drm.hls(text):
            raise HTTPException(403, drm.DRM)
        body = rewrite(text, base, self.signer, self.reels, provider=provider, profile=profile)
        headers = {"Cache-Control": "no-store", **SEALED}
        payload = body.encode()
        # Плейлист фильма — это тысячи почти одинаковых строк. Сжатие снимает с них ещё
        # порядок, и делать это стоит именно здесь: у сегментов сжимать нечего, они уже видео.
        if "gzip" in (encodings or "") and len(payload) > 4096:
            payload = gzip.compress(payload, 6)
            headers["Content-Encoding"] = "gzip"
        return Response(payload, media_type="application/vnd.apple.mpegurl", headers=headers)

    async def subtitles(self, url: str, provider: str, profile_id: str = "") -> Response:
        """
        Файл субтитров площадки — в WebVTT, как его читает `<track>`.

        Файл читается целиком (он маленький) и не больше предела: что больше двух мегабайт, то
        не субтитры, и держать это в памяти ради перевода незачем. Спрашивается он несжатым: сжатое
        тело httpx распаковывает кусками, и кусок сжатой «бомбы» — это десятки мегабайт в памяти
        ещё до проверки предела. Сжатый ответ вопреки просьбе — отказ: это не то, что спросили.
        Срок у всего ответа один (`SUBTITLES_DEADLINE`).

        Чужие субтитры («По ссылке») читаются под тем же местом, что и чужие плейлисты (`_admit`), и
        переводятся в тех же потоках, а не в цикле событий: TTML — это разбор XML в два мегабайта.
        """
        profile = self._profile(profile_id)
        foreign = self._foreign(provider)
        if foreign:
            self._admit()
        submitted = False
        try:
            try:
                async with asyncio.timeout(SUBTITLES_DEADLINE):
                    upstream = await self._open(
                        self.net.client_for(provider), url, {"Accept-Encoding": "identity"}, provider, profile
                    )
                    try:
                        if not _plain(upstream):
                            raise HTTPException(502, "Площадка не отдала данные")
                        body = await self._read(upstream, SUBTITLES_LIMIT)
                    finally:
                        await upstream.aclose()
            except TimeoutError:
                raise HTTPException(504, "Площадка не отдала субтитры вовремя") from None
            if foreign:
                waiting = self._offload(webvtt, body)
                submitted = True
                text = await waiting
            else:
                text = webvtt(body)
        finally:
            if foreign and not submitted:
                self._rewritten()
        return Response(
            text,
            media_type="text/vtt; charset=utf-8",
            headers={"Cache-Control": "private, max-age=600", **SEALED},
        )

    async def fetch(
        self, url: str, range_header: str | None, provider: str, profile_id: str = ""
    ) -> Response:
        if range_header and not re.fullmatch(r"bytes=(?:\d+-\d*|-\d+)", range_header):
            raise HTTPException(416, "Неверный диапазон байтов")
        if (
            range_header
            and (match := re.fullmatch(r"bytes=(\d+)-(\d+)", range_header))
            and int(match[1]) > int(match[2])
        ):
            raise HTTPException(416, "Неверный диапазон байтов")
        profile = self._profile(profile_id)
        # Частичный запрос (готовый файл, перемотка в нём) — напрямую, потоком; открытый — кусками.
        client = self.net.client_for(provider)
        if range_header:
            asked = {"Range": chunked(range_header)}
            return self._stream(await self._open(client, url, asked, provider, profile))
        # Целый сегмент — то, что просят все и одинаково: он идёт через общую память.
        cached = self.segments.get(url)
        if cached:
            return _kept(*cached)
        async with self.segments.lock(url):
            cached = self.segments.get(url)
            if cached:
                return _kept(*cached)
            try:
                async with asyncio.timeout(SEGMENT_DEADLINE):
                    found = await self._whole(client, url, provider, profile)
            except TimeoutError:
                raise HTTPException(504, "Площадка не отдала кусок видео вовремя") from None
            if isinstance(found, Relay):
                return found
            return _kept(*found)

    async def _whole(
        self, client: httpx.AsyncClient, url: str, provider: str, profile: Profile | None
    ) -> tuple[bytes, str] | Relay:
        """
        Целый кусочек — в общую память (вид для зрителя и байты) или, если туда он не ляжет, потоком к
        зрителю. Свои сроки (`SEGMENT_TIMEOUT`), и сорванное на середине тело — ещё раз новым соединением
        (`SEGMENT_TRIES`): кусок HLS, сорвавшийся у нас, плеер иначе ждал бы до своего повтора, а комната —
        с ним.
        """
        foreign = self._foreign(provider)
        for attempt in range(SEGMENT_TRIES):
            upstream = await self._open(client, url, {}, provider, profile, timeout=SEGMENT_TIMEOUT)
            if not self._storable(upstream) or (foreign and self.foreign_reads.locked()):
                # В общую память такой ответ не ляжет, поэтому и в нашу целиком не читается: он
                # идёт к зрителю потоком, как ответ на `Range`. Ждущие за этим замком пойдут
                # своими потоками — держать гигабайт ради них в памяти нельзя. Так же — чужой ответ,
                # пока `FOREIGN_READS` других уже читаются: сотня подписанных адресов одной ссылки
                # не должна держать в памяти сотню тел разом.
                return self._stream(upstream, "video/mp2t")
            async with self.foreign_reads if foreign else contextlib.nullcontext():
                try:
                    body = await self._read(upstream, broken=attempt + 1 < SEGMENT_TRIES)
                except _Broken:
                    self.retries += 1
                    continue
                finally:
                    await upstream.aclose()
            # В общую память — уже вид для зрителя (`relay.media_type`): чужой `text/html` не должен
            # дождаться там второго зрителя.
            kind = media_type(upstream.headers.get("content-type"), "video/mp2t")
            self.segments.put(url, body, kind)
            return body, kind
        # Недостижимо: последняя попытка читает без `_Broken`.
        raise HTTPException(502, "Площадка не отдала данные")

    def ahead(self, key: str, index: int) -> None:
        """
        Следующий кусок списка (`index + 1`) — в общую память заранее (`AHEAD_LIMIT`). Только у площадок
        каталога, только если его там ещё нет и никто его уже не качает. Ошибка здесь — не ошибка зрителя:
        спросит сам плеер, и тогда кусок пойдёт обычным путём.
        """
        if len(self._ahead) >= AHEAD_LIMIT:
            return
        try:
            reel = self.reels.find(key, index + 1)
        except HTTPException:
            return
        if self._foreign(reel.provider) or reel.profile or self.segments.get(reel.url) is not None:
            return
        if self.segments.lock(reel.url).locked():
            return
        task = asyncio.get_running_loop().create_task(self._read_ahead(reel.url, reel.provider))
        self._ahead.add(task)
        task.add_done_callback(self._ahead.discard)

    async def _read_ahead(self, url: str, provider: str) -> None:
        async with self.segments.lock(url):
            if self.segments.get(url) is not None:
                return
            try:
                async with asyncio.timeout(SEGMENT_DEADLINE):
                    found = await self._whole(self.net.client_for(provider), url, provider, None)
            except (HTTPException, TimeoutError, httpx.HTTPError):
                return
            if isinstance(found, Relay):
                # Не ляжет в память — значит, и вперёд его не читаем: соединение закрывается непрочитанным.
                await found.upstream.aclose()
                return
            self.read_ahead += 1

    async def _open(
        self,
        client: httpx.AsyncClient,
        url: str,
        headers: dict[str, str],
        provider: str = "",
        profile: Profile | None = None,
        *,
        timeout: httpx.Timeout | None = None,
    ) -> httpx.Response:
        """
        Ответ площадки с непрочитанным телом (`timeout` — свои сроки запроса вместо общих клиента).
        Переадресацию прокси проходит сам и только у площадок, которым это нужно
        (`Provider.follows_redirects`), каждым шагом по их политике хостов. Поток плеера страниц, которому
        сайт отказал (`REFUSING`), — 410: его профиль устарел, и плеер комнаты попросит поток заново.

        Сбой сети или 5xx площадки — не сразу отказ зрителю: ещё три попытки через 200/400/800 мс
        (`RETRY_DELAYS`, R04 «деградация без обрыва»). Сегмент HLS живёт секунды, и мигнувшая сеть до
        CDN раньше оборачивалась у всей комнаты ошибкой плеера и чёрным кадром; теперь зритель ждёт
        полторы секунды, не замечая. Отказ площадки словами (4xx) не повторяется: ответ не изменится.
        """
        for attempt, delay in enumerate((*RETRY_DELAYS, None)):
            try:
                upstream = await self._send(client, url, headers, provider, profile, timeout)
            except httpx.HTTPError:
                if delay is None:
                    raise HTTPException(502, "Площадка не отдала данные") from None
                self.retries += 1
                await asyncio.sleep(delay)
                continue
            if upstream.status_code < 300:
                return upstream
            await upstream.aclose()
            if profile is not None and upstream.status_code in REFUSING:
                raise HTTPException(410, STALE)
            if upstream.status_code >= 500 and delay is not None:
                self.retries += 1
                await asyncio.sleep(delay)
                continue
            raise HTTPException(502, "Площадка не отдала данные")
        raise HTTPException(502, "Площадка не отдала данные")  # недостижимо: последняя попытка выше

    async def _send(
        self,
        client: httpx.AsyncClient,
        url: str,
        headers: dict[str, str],
        provider: str,
        profile: Profile | None = None,
        timeout: httpx.Timeout | None = None,
    ) -> httpx.Response:
        """
        Запрос к площадке. Сам httpx переадресацию не проходит никогда: у площадки, которой она нужна,
        её проходит этот цикл — и шаг на хост не из её политики (или на закрытый порт) не делает.
        У остальных ответ 3xx так и остаётся ответом — и прокси его не отдаёт. Заголовки профиля потока
        считаются на каждом шаге заново: cookie уходит только своему хосту.
        """
        source = self.registry.find(provider) if provider else None
        follow = source is not None and source.follows_redirects
        for _ in range(REDIRECTS + 1):
            extra = profile.headers_for(url) if profile is not None else {}
            asked = {"timeout": timeout} if timeout is not None else {}
            request = client.build_request("GET", url, headers={**extra, **headers}, **asked)
            response = await client.send(request, stream=True, follow_redirects=False)
            location = response.headers.get("location")
            if not (follow and response.is_redirect and location):
                return response
            await response.aclose()
            url = urljoin(str(response.url), location)
            if not self.signer.allows(url, provider):
                raise httpx.RequestError("Переадресация на адрес вне политики площадки", request=request)
        return response

    def _storable(self, upstream: httpx.Response) -> bool:
        """
        Поместится ли ответ в общую память: размер объявлен, не больше предела, тело не сжато.

        Сжатое тело не распаковывается у нас вовсе — объявленный размер у него про сжатые байты,
        а распакованные могут оказаться в тысячу раз больше.
        """
        length = upstream.headers.get("content-length", "")
        return length.isdigit() and int(length) <= self.segments.largest and _plain(upstream)

    async def _read(
        self, upstream: httpx.Response, limit: int | None = None, *, broken: bool = False
    ) -> bytes:
        """Тело целиком — но не больше предела памяти, что бы площадка ни объявила.

        Сжатое тело сюда не попадает: кусочек видео — по `_storable`, субтитры спрашиваются
        несжатыми и сжатые отвергаются (`subtitles`), — поэтому байты те же, что пришли по сети, и
        предел — это ровно столько памяти, сколько занято. `broken` — сорванное на середине тело
        (обрыв, пауза дольше срока чтения) не отказ, а `_Broken`: спросивший попробует ещё раз."""
        largest = self.segments.largest if limit is None else limit
        body = bytearray()
        try:
            async for chunk in upstream.aiter_bytes():
                body.extend(chunk)
                if len(body) > largest:
                    raise HTTPException(502, "Площадка не отдала данные")
        except httpx.HTTPError:
            if broken:
                raise _Broken() from None
            raise HTTPException(502, "Площадка не отдала данные") from None
        return bytes(body)

    def _stream(self, upstream: httpx.Response, kind: str = OCTET) -> Relay:
        """
        Ответ площадки к зрителю: байты без распаковки и заголовки, которые их описывают, — кроме вида: он
        из белого списка (`relay.media_type`), а если площадка его не назвала — `kind`. Соединение с
        площадкой закрывает `Relay` — и тогда, когда зритель ушёл раньше первого байта.
        """
        passed = {
            name: value
            for name, value in upstream.headers.items()
            if name.lower() in ("content-length", "content-range", "accept-ranges", "content-encoding")
        }
        passed["Content-Type"] = media_type(upstream.headers.get("content-type"), kind)
        passed["Cache-Control"] = "private, max-age=600"
        passed.update(SEALED)
        return Relay(upstream, status_code=upstream.status_code, headers=passed)


class _Broken(Exception):
    """Тело ответа площадки сорвалось на середине — стоит спросить ещё раз (`Cinema._whole`)."""


class _Session(NamedTuple):
    """Ответ разбора эфира в сеансе комнаты (`Cinema.sessions`) и когда разбор сделан."""

    born: float
    found: dict[str, Any]


@dataclass
class _Master:
    """Главный плейлист в удержании: когда спрошен у площадки, когда опрошен, тело и его списки кусков."""

    started: float
    polled: float
    raw: bytes
    base: str
    children: tuple[str, ...]


class Masters:
    """
    Главные плейлисты площадок с удержанием сеанса (`Provider.holds_session`) — по встрече и адресу площадки.

    ЗАЧЕМ. У Twitch новый вопрос главного плейлиста — даже по тому же адресу с тем же токеном — новый сеанс и
    новый преролл, а опрос списков кусков того же главного — тот же сеанс (замер 07.12.2026). Плеер спрашивает
    главный на каждом открытии: переоткрытый плеер, опоздавший зритель и новая подпись после планового
    обновления получали новую рекламу. Здесь главный помнится, пока плеер опрашивает его списки кусков (их
    адреса — после `urljoin`, как у `rewrite`): каждый удачный опрос продлевает удержание. Без опроса
    `SESSION_IDLE` главный отпускается — сеанс у площадки кончился и так; дольше `SESSION_MAX` не держится
    вовсе.

    ОТКАЗ — КОНЕЦ СЕАНСА. Эфир перезапущен — площадка больше не отдаёт списки кусков сеанса (404, у нас
    502), а плееры повторяют их снова и снова. Если бы удержание продлевал сам вопрос, а не удачный ответ,
    мёртвый сеанс держался бы, пока его опрашивают, и опоздавший зритель и обновление подписи получали бы
    его. Поэтому отказ площадки в списке кусков отпускает главный сразу и помечает его (`refused`):
    следующее открытие разбирает эфир заново (`Cinema._ended`). Не дождались ответа (504) — удержание
    просто не продлено.

    ВСТРЕЧА В КЛЮЧЕ. Сеанс площадки — одной комнате, как один телевизор, а не всему серверу: ответ разбора
    записи общий на все комнаты (`Cinema.sources`), и адрес главного у двух комнат бывает один и тот же.
    Поэтому удержание, его списки кусков и первый вопрос — у каждой встречи свои (`ROOM` маршрута под
    встречей).

    Первый вопрос главного — один на всех зрителей встречи, кто спросил его разом (комната открывает плеер
    вместе): остальные ждут его ответа, как в `Memo`. Списки кусков сами не помнятся — их опрос идёт к
    площадке, как и шёл (одновременные вопросы одного списка в одной встрече ждут одного ответа).

    ПАМЯТЬ. Просроченное выбрасывается при каждом обращении (и уборкой службы, `sweep`); главных — не больше
    `capacity`, лишним уходит тот, кого дольше всех не опрашивали.
    """

    def __init__(self, capacity: int = SESSIONS):
        self.capacity = capacity
        # (Встреча, адрес площадки) → главный; порядок — от давно не опрошенных к только что опрошенным.
        self._held: dict[tuple[str, str], _Master] = {}
        # (Встреча, адрес списка кусков) → (встреча, адрес его главного).
        self._children: dict[tuple[str, str], tuple[str, str]] = {}
        self._flights: dict[tuple[str, str], asyncio.Future[tuple[bytes, str]]] = {}
        # (Встреча, адрес главного) → когда площадка отказала в списке кусков его сеанса. Живёт
        # `SESSION_IDLE`: дольше отпущенный главный кончает ответ комнаты и без отметки (`Cinema._ended`).
        self._refused: dict[tuple[str, str], float] = {}

    async def get(
        self, room: str, url: str, load: Callable[[], Awaitable[tuple[bytes, str]]]
    ) -> tuple[bytes, str]:
        """Тело плейлиста и его адрес после переадресаций: главный в удержании — из памяти, иначе — `load`."""
        self.sweep()
        key = (room, url)
        found = self._held.get(key)
        if found is not None:
            return found.raw, found.base
        flight = self._flights.get(key)
        if flight is None:
            # Чей это список кусков — на миг вопроса: удержание продлевает ответ на него, а не сам вопрос.
            flight = asyncio.ensure_future(self._load(key, load, self._children.get(key)))
            self._flights[key] = flight
            flight.add_done_callback(functools.partial(self._land, key))
        # Ушедший зритель не отменяет вопрос, которого ждут и другие.
        return await asyncio.shield(flight)

    def holding(self, room: str, url: str) -> bool:
        """Держит ли встреча этот главный сейчас: её плеер опрашивает его списки кусков."""
        self.sweep()
        return (room, url) in self._held

    def refused(self, room: str, url: str) -> float | None:
        """Когда площадка отказала в списке кусков этого главного встречи (за `SESSION_IDLE`), или `None`."""
        self.sweep()
        return self._refused.get((room, url))

    def sweep(self) -> int:
        """Отпустить главные без опроса дольше `SESSION_IDLE` или старше `SESSION_MAX`; сколько отпущено."""
        moment = time.time()
        stale = [
            key
            for key, found in self._held.items()
            if moment - found.polled > SESSION_IDLE or moment - found.started > SESSION_MAX
        ]
        for key in stale:
            self._drop(key)
        for key in [key for key, at in self._refused.items() if moment - at > SESSION_IDLE]:
            del self._refused[key]
        return len(stale)

    async def _load(
        self,
        key: tuple[str, str],
        load: Callable[[], Awaitable[tuple[bytes, str]]],
        master: tuple[str, str] | None = None,
    ) -> tuple[bytes, str]:
        """`load`, и по его исходу: главный (`master` списка кусков) продлить или при отказе отпустить, а
        пришедший главный — удержать."""
        try:
            raw, base = await load()
        except HTTPException as error:
            if master is not None and error.status_code == 502:
                self._refuse(master)
            raise
        if master is not None:
            self._poll(master)
        text = raw.decode("utf-8", errors="replace")
        if master_playlist(text):
            self._hold(key, raw, base, tuple(addresses(text, base)))
        return raw, base

    def _hold(self, key: tuple[str, str], raw: bytes, base: str, children: tuple[str, ...]) -> None:
        moment = time.time()
        self._drop(key)
        self._refused.pop(key, None)
        self._held[key] = _Master(moment, moment, raw, base, children)
        for child in children:
            self._children[(key[0], child)] = key
        while len(self._held) > self.capacity:
            self._drop(next(iter(self._held)))

    def _refuse(self, key: tuple[str, str]) -> None:
        """Площадка отказала в списке кусков этого главного: сеанс кончился — отпустить, запомнить когда."""
        self._drop(key)
        self._refused.pop(key, None)
        self._refused[key] = time.time()
        while len(self._refused) > self.capacity:
            del self._refused[next(iter(self._refused))]

    def _poll(self, key: tuple[str, str]) -> None:
        found = self._held.pop(key, None)
        if found is not None:
            found.polled = time.time()
            self._held[key] = found

    def _drop(self, key: tuple[str, str]) -> None:
        found = self._held.pop(key, None)
        if found is None:
            return
        for child in found.children:
            if self._children.get((key[0], child)) == key:
                del self._children[(key[0], child)]

    def _land(self, key: tuple[str, str], flight: asyncio.Future[tuple[bytes, str]]) -> None:
        if self._flights.get(key) is flight:
            del self._flights[key]
        # Отказ площадки, которого уже некому ждать, забирается здесь — иначе asyncio напишет о нём в журнал.
        if not flight.cancelled():
            flight.exception()


def chunked(range_header: str) -> str:
    """
    Открытый диапазон (`bytes=N-`) — до ближайшей границы куска (`FILE_CHUNK`); остальные — как есть. Ответ
    206 с правдивым `Content-Range` короче, чем просили, плеер дочитывает следующими вопросами сам — так
    отдают видео и CDN площадок; Chromium (и Electron) проверен замером R172.
    """
    found = re.fullmatch(r"bytes=(\d+)-", range_header)
    if not found:
        return range_header
    start = int(found[1])
    return f"bytes={start}-{(start // FILE_CHUNK + 1) * FILE_CHUNK - 1}"


def _kept_for(found: dict[str, Any]) -> float:
    """Сколько помнить ответ `resolve`: эфир — меньше минуты, запись — до получаса и не дольше подписи."""
    return min(45 if found["live"] else 1800, max(0, found["expiresAt"] / 1000 - time.time() - 60))


def _held_for(kept: _Session) -> float:
    """
    Сколько помнить ответ разбора эфира площадки с удержанием: сеанс комнаты — не дольше `SESSION_MAX`, а
    раньше его забывает `Cinema._ended`, когда комната отпустила главный. Подпись сроку не мешает — из памяти
    ответ уходит под свежей (`Cinema._resigned`). Не эфир — как обычно (`_kept_for`), и так же ответ, чей
    адрес подписан не нами (`_origin` его не разбирает): переподписать его нечем, из памяти он уходил бы с
    прежним `expiresAt`, и клиент обновлял бы подпись раз в секунду до шести часов.
    """
    if not kept.found["live"] or _origin(kept.found["url"]) is None:
        return _kept_for(kept.found)
    return SESSION_MAX


def _origin(address: str) -> tuple[str, str, str, str | None] | None:
    """
    Маршрут, адрес площадки, площадка и профиль из нашего подписанного адреса потока — или `None`, если это не
    подписанный адрес (`/dash/…`). Подпись не проверяется: адрес взят из своей же памяти, а не из запроса.
    """
    path, _, query = address.partition("?")
    route = path.rsplit("/", 1)[-1]
    params = dict(parse_qsl(query))
    if route not in ("playlist", "fetch") or "u" not in params:
        return None
    try:
        origin = unpack(params["u"])
    except ValueError:
        return None
    return route, origin, params.get("p", ""), params.get("h") or None


def _refuses_itself(source: Provider) -> bool:
    """Площадка уже знает по своей проверке, что отсюда не работает (`Provider.known_availability`)."""
    known = source.known_availability()
    return known is not None and not known[0]


async def _ready(value: Any) -> Any:
    """Готовое значение для общей памяти: считать нечего, оно уже есть."""
    return value


def _plain(upstream: httpx.Response) -> bool:
    """Тело не сжато: его байты — ровно те, что придут по сети."""
    return upstream.headers.get("content-encoding", "identity").strip().lower() in ("", "identity")


def _kept(body: bytes, kind: str) -> Response:
    """Кусочек из общей памяти: браузер держит его у себя, и отмотка назад не качает его снова."""
    return Response(
        body, media_type=media_type(kind), headers={"Cache-Control": "private, max-age=600", **SEALED}
    )
