"""Файл воспроизведения: стерео FLAC рядом с исходником трека (план «музыка по общим часам», задача 2).

ЗАЧЕМ. Слушатель играет трек сам, из файла, скачанного по HTTPS, а место держит по общим часам; живая
дорожка бота остаётся запасным путём. Исходник для этого не годится: он чужой — любой формат и кодек,
что принёс человек или площадка, с метаданными и картинками внутри. Отдаём только то, что сделали
сами: FLAC без метаданных и картинок, всегда стерео, частота источника (но не выше 48 кГц), 24 бита
только у источника без потерь глубже 16 бит, иначе 16 с дизерингом.

ПОЧЕМУ FLAC ВСЕГДА, даже из FLAC. Перекодирование без потерь стоит секунд одного ядра, а взамен файл
гарантированно наш: один кодек на всех клиентах, предсказуемый размер, ничего лишнего внутри.

НЕУДАЧА — НЕ ОШИБКА. Не звук, не уложились в `deadline`, заведомо или на деле больше `MAX_PLAYBACK`,
вышло короче источника больше чем на секунду — `prepare` отдаёт `None`, и трек играет живой дорожкой.
Причина — одной строкой в журнал, без имён файлов.

У YouTube (`sources.py`, 22.12.2026) файла FLAC нет: его звук уже сжат, и слушатель играет сам исходник,
пока он докачивается (`filling.py`).

Здесь же — пропуск к файлу (задача 3) и общие часы (задача 4): чистые функции внизу модуля.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import math
import os
import re
import uuid
from pathlib import Path
from urllib.parse import quote

from .media import stop_process

logger = logging.getLogger(__name__)

# Больше этого файл воспроизведения не готовится: час стерео 48 кГц / 24 бита во FLAC — около 600 МиБ,
# и такой трек остаётся на живой дорожке, а не съедает квоту комнаты.
MAX_PLAYBACK = 512 * 1024 * 1024
# Наибольший срок одного ffmpeg: час звука во FLAC на одном потоке укладывается с большим запасом.
# Короткому треку столько не нужно — `deadline` даёт по длительности.
PREPARE_SECONDS = 60
# Оптимистичная оценка сжатия FLAC для раннего отказа: музыка сжимается до 55–70 % PCM, и отказываем без
# ffmpeg, только когда файл не поместился бы в `MAX_PLAYBACK`, даже сжавшись вдвое, — то есть заведомо.
# Час CD-качества (635 МБ PCM) проходит; не влезет на деле — обрежет `-fs`, и файл не годится.
BEST_RATIO = 0.5
# Имя на диске и в адресе — новый UUID: не выводится ни из трека, ни из комнаты.
NAME = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:flac|webm|m4a)"
# Вид файла для `<audio>` — по расширению: FLAC готовит `prepare`, остальное — исходник площадки как есть.
MIME = {"flac": "audio/flac", "webm": "audio/webm", "m4a": "audio/mp4"}
# Кодеки без потерь: только у них глубина больше 16 бит что-то значит.
LOSSLESS = {"flac", "alac", "wavpack", "ape", "tta"}
# Глубина PCM по формату отсчёта, когда `bits_per_raw_sample` пуст.
SAMPLE_BITS = {"u8": 8, "u8p": 8, "s16": 16, "s16p": 16, "s32": 32, "s32p": 32, "flt": 32, "fltp": 32,
               "s64": 64, "s64p": 64, "dbl": 64, "dblp": 64}
# Насколько готовый файл может быть короче источника: дольше — обрезан, и такой не годится.
SHORTER = 1.0


def _number(value, cast=int):
    try:
        number = cast(value)
    except (TypeError, ValueError):
        return 0
    return number if math.isfinite(number) and number > 0 else 0


async def _inspect(path: Path) -> dict | None:
    """ffprobe первого звукового потока: его описание и длительность — или `None`, если звука нет."""
    process = await asyncio.create_subprocess_exec(
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-select_streams",
        "a:0",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name,sample_rate,channels,sample_fmt,bits_per_raw_sample",
        "-of",
        "json",
        str(path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 12)
        if process.returncode or len(output) > 65536:
            return None
        data = json.loads(output)
    except (TimeoutError, ValueError):
        return None
    finally:
        await stop_process(process)
    streams = [s for s in data.get("streams") or () if s.get("codec_type") == "audio"]
    if not streams:
        return None
    stream = streams[0]
    codec = str(stream.get("codec_name") or "")
    bits = _number(stream.get("bits_per_raw_sample"))
    if not bits and codec.startswith("pcm_"):
        bits = SAMPLE_BITS.get(str(stream.get("sample_fmt") or ""), 0)
    rate = _number(stream.get("sample_rate"))
    if not codec or not rate:
        return None
    return {
        "codec": codec,
        "rate": rate,
        "channels": _number(stream.get("channels")),
        "bits": bits,
        "lossless": codec in LOSSLESS or codec.startswith("pcm_"),
        "duration": _number((data.get("format") or {}).get("duration"), float),
    }


async def describe(path: Path) -> dict | None:
    """Первый звуковой поток файла: кодек, частота, каналы, глубина и без потерь ли он — или `None`."""
    info = await _inspect(path)
    if info is None:
        return None
    return {key: info[key] for key in ("codec", "rate", "channels", "bits", "lossless")}


def target(stream: dict) -> dict:
    """Во что кодировать: частота источника, но не выше 48 кГц; 24 бита — только без потерь и глубже 16."""
    rate = min(int(stream.get("rate") or 0), 48000) or 48000
    bits = 24 if stream.get("lossless") and int(stream.get("bits") or 0) > 16 else 16
    return {"rate": rate, "bits": bits}


def deadline(duration: float) -> float:
    """Срок ffmpeg по длительности трека: 5 с плюс секунда на каждые 30 с звука, но не больше `PREPARE_SECONDS`."""
    return min(PREPARE_SECONDS, 5 + max(duration, 0) / 30)


def _fails(reason: str) -> None:
    logger.info("музыка: файл воспроизведения не подготовлен: %s", reason)


async def prepare(source: Path, files: Path, duration: float, incoming: Path) -> str | None:
    """Готовит FLAC из `source` — имя `<uuid>.flac` в `files` или `None`.

    Пишется во временное имя в `incoming` (`Store.incoming`, как куски скачивания `sources.py`) и
    переезжает в `files` только готовым: уборка и подсчёт места полуфайла не видят.
    """
    stream = await _inspect(source)
    if stream is None:
        _fails("не звук")
        return None
    plan = target(stream)
    # Длительность трека не названа — та, что увидел ffprobe; нет и её — ноль: срок и оценка от него.
    seconds = duration or stream.get("duration") or 0
    # PCM — всегда два канала, частота и глубина — те, что пойдут в файл; сжатие — оптимистичное.
    if seconds * plan["rate"] * 2 * (plan["bits"] // 8) * BEST_RATIO > MAX_PLAYBACK:
        _fails("заведомо больше предела")
        return None
    name = f"{uuid.uuid4()}.flac"
    partial = incoming / f"{uuid.uuid4()}.flac.part"
    depth = ["-bits_per_raw_sample", "24"] if plan["bits"] == 24 else []
    sample = "s32" if plan["bits"] == 24 else "s16"
    try:
        process = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-threads",
            "1",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            str(source),
            "-vn",
            "-sn",
            "-dn",
            "-map",
            "0:a:0",
            "-map_metadata",
            "-1",
            "-ac",
            "2",
            "-af",
            f"aresample={plan['rate']}:resampler=soxr:precision=28:osf={sample}"
            ":dither_method=triangular_hp",
            *depth,
            "-c:a",
            "flac",
            "-compression_level",
            "5",
            "-fs",
            str(MAX_PLAYBACK),
            "-f",
            "flac",
            "-y",
            str(partial),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        late = False
        try:
            await asyncio.wait_for(process.wait(), deadline(seconds))
        except TimeoutError:
            late = True
        finally:
            await stop_process(process)
        if late:
            _fails("срок вышел")
            return None
        size = partial.stat().st_size if partial.is_file() else 0
        if process.returncode != 0:
            _fails(f"ffmpeg завершился с кодом {process.returncode}")
            return None
        # `-fs` обрезает на пределе: файл, дошедший до него, неполон.
        if not 0 < size < MAX_PLAYBACK:
            _fails("пустой файл" if not size else "больше предела")
            return None
        made = await _inspect(partial)
        if made is None or made["codec"] != "flac":
            _fails("вышел не FLAC")
            return None
        if made["duration"] < seconds - SHORTER:
            _fails("короче источника")
            return None
        os.replace(partial, files / name)
        return name
    except OSError as error:
        # Текст `OSError` несёт путь — в журнал только вид ошибки.
        _fails(type(error).__name__)
        return None
    finally:
        partial.unlink(missing_ok=True)


# Пропуск к файлу (задача 3): `<audio>` заголовка входа не пошлёт, поэтому право читать файл несёт адрес.
# Участие во встрече проверено, когда отдавали состояние музыки с этим адресом. Срок — до конца часа плюс
# 6 часов: адрес меняется не чаще раза в час и не перезагружает `<audio>` посреди трека. Дольше файла
# пропуск не живёт.
GRANT_TTL_MS = 6 * 3600 * 1000
GRANT_STEP_MS = 3600 * 1000
# Срок — до 20 цифр, MAC — 43 знака base64url: всё прочее отвергается, не доходя до HMAC.
_GRANT = re.compile(r"([0-9]{1,20})\.([A-Za-z0-9_-]{43})")


def expiry(track: dict, at: int, ttl: int) -> int:
    """Срок пропуска: начало следующего часа плюс `GRANT_TTL_MS`, но не позже конца жизни трека."""
    return min((at // GRANT_STEP_MS + 1) * GRANT_STEP_MS + GRANT_TTL_MS, track["createdAt"] + ttl)


def _mac(key: bytes, room_id: str, track_id: str, expires: int) -> str:
    # Перевод строки — разделитель: имя с ним сдвинуло бы границу между комнатой и треком.
    if "\n" in room_id or "\n" in track_id:
        raise ValueError("Перевод строки в имени комнаты или трека")
    digest = hmac.new(key, f"{room_id}\n{track_id}\n{expires}".encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


def grant(key: bytes, room_id: str, track_id: str, expires: int) -> str:
    """Пропуск `<срок>.<HMAC>` к файлу одного трека одной комнаты."""
    return f"{expires}.{_mac(key, room_id, track_id, expires)}"


def allowed(key: bytes, room_id: str, track_id: str, value: str, at: int) -> bool:
    """Пропуск выдан этим ключом этому треку этой комнаты и не истёк к `at`. Мусор — `False`."""
    found = _GRANT.fullmatch(value or "")
    if not key or not found or "\n" in room_id or "\n" in track_id:
        return False
    expires = int(found.group(1))
    good = hmac.compare_digest(_mac(key, room_id, track_id, expires), found.group(2))
    return good and at < expires


def audio_url(key: bytes, room_id: str, track: dict, at: int, ttl: int) -> str | None:
    """Адрес файла воспроизведения трека с пропуском; `None` — трек играет живой дорожкой.

    `None` — файла нет или срок пропуска уже не в будущем (трек доживает последние мгновения): адрес,
    по которому сразу ответят 403, слушателю не нужен.
    """
    if not track.get("playback"):
        return None
    expires = expiry(track, at, ttl)
    if expires <= at:
        return None
    value = grant(key, room_id, track["id"], expires)
    return (
        f"/api/v1/services/rooms/{quote(room_id, safe='')}/music/tracks/{quote(track['id'], safe='')}"
        f"/audio?grant={value}"
    )


# Общие часы (задача 4): блок `clock` состояния музыки говорит, какое место трека (`position`, с) звучит
# в какой момент по часам службы (`anchor`, мс). Слушатель с файлом играет по ним сам, издатель по ним
# стартует — поэтому они не расходятся, кто бы когда ни подключился и что бы ни перезапускалось.
#
# `anchor` ставится вперёд на `LEAD_MS`: у всех есть время получить состояние и подготовиться, старт — в
# один момент.
#
# Живую дорожку слышно не тогда, когда издатель получил команду, а примерно через `PUBLISHER_LEAD_MS`:
# запуск ffmpeg и запас первых кадров, сеть, буфер слушателя (≈ 0,6 с). Поэтому издатель идёт по часам на
# столько вперёд — отдаёт в комнату место, которое часы покажут через `PUBLISHER_LEAD_MS`, — а на свежей
# команде получает `play` не сразу, а в `anchor − PUBLISHER_LEAD_MS` (`cue`): живая дорожка и файл звучат
# вместе. Раньше издатель стартовал сразу и на `LEAD_MS` вперёд: живая дорожка звучала на 0,4–0,6 с
# впереди часов, а после паузы повторяла ≈ 1,2 с (итоговый обзор ветки, C1).
#
# Пауза у слушателей файла наступает через `PAUSE_LEAD_MS` = `PUBLISHER_LEAD_MS`, и место паузы — часы на
# этот момент: ровно то, что издатель успел отправить, когда получил `pause` (он получает её сразу). На
# «играть» повтора нет ни у кого.
#
# 790 мс — подстроено по зонду 07.12.2026 (`docs/load/2026-12-music-sync.md`): с прежней оценкой 900 живая
# дорожка звучала на 62–143 мс раньше файла — путь «команда → услышано» ≈ 0,77 с на `main` и ≈ 0,81 с на `msk`.
# Разойдутся снова — правится эта одна константа и её копия в вебе (`MUSIC_PUBLISHER_LEAD_MS`,
# `web/src/core/services.ts`).
LEAD_MS = 1500
# Перемотка и «играть» с паузы — у того же трека: файл у слушателей открыт, нужно забрать состояние и, самое
# большее, один диапазон. Секунда вместо полутора (22.12.2026); не успел — догоняет по часам, как и раньше.
SAME_TRACK_LEAD_MS = 1000
PUBLISHER_LEAD_MS = 790
PAUSE_LEAD_MS = PUBLISHER_LEAD_MS
# Дольше долгий опрос состояния не ждёт, сколько бы ни просил клиент: короче сроков шлюзов на пути.
WAIT_MAX = 20.0


def expected(clock: dict, at: int) -> float:
    """Место трека по часам в момент `at`: на паузе — `position`, иначе оно идёт от `anchor`."""
    if clock["paused"]:
        return clock["position"]
    return clock["position"] + (at - clock["anchor"]) / 1000


def _current(state: dict) -> dict | None:
    """Часы состояния, если они про то, что сейчас первое в очереди, и этой эпохи; иначе `None`.

    `None` — запись прежнего выпуска (часов ещё нет), очередь пуста или бот ещё входит в комнату
    (`entering`): тогда место — `state["position"]`. Пока бот входит, музыку не слышит никто — часам,
    поставленным до входа, идти незачем (итоговый обзор ветки, C2): вошёл — новая эпоха с этого места
    (`Music.entered`).
    """
    clock = state.get("clock")
    queue = state["queue"]
    if state.get("entering"):
        return None
    if not clock or not queue or clock["trackId"] != queue[0]["id"] or clock["epoch"] != state["epoch"]:
        return None
    return clock


def settle(state: dict, at: int) -> float:
    """Место первого трека по часам в момент `at`, в пределах трека — с него считают паузу и «назад».

    До `anchor` все стоят на `position` и ждут: места раньше него не бывает. За концом трека — конец.
    Часов нет или они не про первый трек — место то, что сохранено в состоянии.
    """
    clock = _current(state)
    if clock is None:
        return state["position"]
    return min(float(state["queue"][0]["duration"]), max(0.0, clock["position"], expected(clock, at)))


def resume_at(state: dict, at: int) -> float:
    """Место по часам в момент `at` для издателя — зажатое так же, как `settle`.

    Издателю его дают на `PUBLISHER_LEAD_MS` вперёд (`Music.run`: `resume_at(state, now() +
    PUBLISHER_LEAD_MS)`): его звук дойдёт до слушателя как раз тогда. На свежей команде издатель получает
    `play` в `cue`, и это место команды; после перезапуска издателя, переезда на другой узел и
    выравнивания — то, до которого часы дошли: живая дорожка и слушатели с файлом не расходятся, а
    `finished` приходит вовремя. Место за концом трека — конец: издатель сразу ответит `finished`.
    """
    return settle(state, at)


def cue(state: dict) -> int | None:
    """Когда издателю отправить `play`: за `PUBLISHER_LEAD_MS` до `anchor` — или `None`, сразу.

    `None` — часов нет (запись прежнего выпуска) или они на паузе. Момент в прошлом (перезапуск издателя,
    переезд, выравнивание: `anchor` давно прошёл) — тоже сразу, с места по часам.
    """
    clock = _current(state)
    if clock is None or clock["paused"]:
        return None
    return clock["anchor"] - PUBLISHER_LEAD_MS


def clock_for(state: dict, at: int, lead: int = LEAD_MS) -> dict | None:
    """Новые часы состояния на его нынешней эпохе; `None` — очередь пуста.

    `position` — место из состояния (его уже поставила команда), `anchor` — когда оно прозвучит: через
    `lead` (`LEAD_MS`; у естественного перехода к следующему треку — `PUBLISHER_LEAD_MS`, `Music.finished`),
    а у паузы — через `PAUSE_LEAD_MS` (момент, когда все остановятся на `position`).
    """
    if not state["queue"]:
        return None
    return {
        "trackId": state["queue"][0]["id"],
        "position": state["position"],
        "anchor": at + (PAUSE_LEAD_MS if state["paused"] else lead),
        "paused": state["paused"],
        "epoch": state["epoch"],
    }


def view(state: dict, url_for) -> dict | None:
    """Часы для слушателя — или `None`, когда играть по ним нечего.

    `None`: музыка не во встрече (`enabled` снимают и без смены эпохи), очередь пуста, часы не про первый
    трек, бот ещё входит в комнату (`entering`: часы появятся новой эпохой после входа, `Music.entered`).
    `url` — адрес файла с пропуском (`url_for(track)`), `None` — файла нет: слушать живую дорожку,
    часы при этом те же. `next` — следующий трек с файлом, чтобы подгрузить заранее. Эпоха — служебная.
    """
    clock = _current(state) if state["enabled"] else None
    if clock is None:
        return None
    queue = state["queue"]
    following = queue[1] if len(queue) > 1 else None
    ahead = url_for(following) if following else None
    return {
        "trackId": clock["trackId"],
        "position": clock["position"],
        "anchor": clock["anchor"],
        "paused": clock["paused"],
        "url": url_for(queue[0]),
        "next": {"trackId": following["id"], "url": ahead} if ahead else None,
    }
