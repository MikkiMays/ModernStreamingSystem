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
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import uuid
from pathlib import Path

from .media import stop_process

logger = logging.getLogger(__name__)

# Больше этого файл воспроизведения не готовится: час стерео 48 кГц / 24 бита во FLAC — около 600 МиБ,
# и такой трек остаётся на живой дорожке, а не съедает квоту комнаты.
MAX_PLAYBACK = 512 * 1024 * 1024
# Наибольший срок одного ffmpeg: час звука во FLAC на одном потоке укладывается с большим запасом.
# Короткому треку столько не нужно — `deadline` даёт по длительности.
PREPARE_SECONDS = 60
# Худшее сжатие FLAC, на которое рассчитывает ранний отказ: отказываем без ffmpeg, только когда даже
# при сжатии до этой доли PCM файл не помещается в `MAX_PLAYBACK`.
WORST_RATIO = 0.85
# Имя на диске и в адресе — новый UUID: не выводится ни из трека, ни из комнаты.
NAME = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.flac"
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
    seconds = duration or stream["duration"]
    # PCM — оценка сверху: всегда два канала, частота и глубина — те, что пойдут в файл.
    if seconds * plan["rate"] * 2 * (plan["bits"] // 8) * WORST_RATIO > MAX_PLAYBACK:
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
        if made["duration"] < duration - SHORTER:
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
