from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import random
import uuid
from collections import defaultdict
from urllib.parse import urlsplit
from dataclasses import dataclass

from fastapi import HTTPException

from .core import Core
from . import playback
from .filling import Filling
from .covers import files_of
from .media import MAX_ROOM, MAX_TOTAL
from .publisher import Publisher
from .store import Store, now, size_of

logger = logging.getLogger(__name__)

# Как часто бот музыки смотрит на комнату: кто в ней остался и жив ли он сам.
WATCH_SECONDS = 5
# Сколько раз и с какими паузами поднимать издателя заново, когда связь с SFU оборвалась, а
# встреча жива (R04). Раньше любой обрыв значил «музыка вышла из встречи с ошибкой»: после
# замирания хоста на полминуты организатору приходилось добавлять сервис заново.
RECONNECT_DELAYS = (1.0, 2.0, 4.0, 8.0, 8.0)
# Первый старт издателя: сколько попыток и пауза между ними. Вход в SFU на замирающем хосте не
# всегда укладывается в срок готовности издателя (20 с), а одна неудача гасила музыку до нового
# нажатия организатора (финальный прогон 25.10).
START_ATTEMPTS = 3
START_PAUSE = 2.0
# Издатель, проживший столько после подключения, считается восстановившимся: счёт попыток с него
# начинается заново (иначе редкие обрывы за вечер сложились бы в «пятую неудачу»).
RECONNECT_WINDOW_MS = 120000
# Сколько участник может висеть в JOINING без медиа и всё ещё считаться человеком (A2,
# `docs/abuse-model.md`): дольше — забытая вкладка или скрипт, и музыка ради него не играет.
JOINING_GRACE_MS = 30_000
# «Назад» в плеере (R44, DECISIONS Р-14): сколько сыгранных треков помнится вместе с файлами и после
# скольких секунд трека «назад» начинает его сначала, а не возвращает предыдущий — как у любого плеера.
HISTORY = 20
RESTART_AFTER = 3.0
# Сколько секунд трек ждёт свободного кодировщика файла воспроизведения, прежде чем встать в очередь без него.
PREPARE_WAIT = 5
# Выравнивание издателя по общим часам (`Music.run`). Декодер молчал или машина замерла — издатель
# отстаёт от часов на время простоя, а слушатели с файлом идут по часам: живая дорожка расходится с
# ними, и `finished` опаздывает. Отстал больше `ALIGN_DRIFT` секунд — издателю заново шлётся `play` с
# места по часам; сами часы не меняются. Не чаще раза в `ALIGN_EVERY_MS`: каждый такой `play` — слышный
# рывок живой дорожки. Первые `ALIGN_SETTLE_MS` после `play` события издателя не в счёт: в трубе ещё
# могут лежать отчёты прежнего декодера, а первый кадр нового издатель помечает `recovered` с длиной
# тишины, накопленной до команды. Отставание по отчётам о месте засчитывается только на
# `ALIGN_REPORTS` отчётах подряд: один мог задержать занятый цикл службы. И только по отчётам, пришедшим
# не раньше `ALIGN_GAP_MS` после предыдущего: цикл, занятый дольше полсекунды, разбирает накопленные
# отчёты залпом, и все, кроме первого, кажутся отставшими — их место из прошлого.
#
# Выравнивание по умолчанию ВЫКЛЮЧЕНО (`CORD_MUSIC_ALIGN=1` включает), пока локальный плеер не включён у
# всех (итоговый обзор ветки, I1): слушателей с файлом нет, а для живой дорожки новый `play` при настоящем
# застое — вторая запинка вслед за первой. Сколько раз выравнивали — `cord_music_alignments_total`.
ALIGN_DRIFT = 0.5
ALIGN_EVERY_MS = 5000
ALIGN_SETTLE_MS = 2000
ALIGN_REPORTS = 2
ALIGN_GAP_MS = 300
# Встреча переехала на другой узел медиа (узел умер — ядро перенесло комнату; ведущий перевёл её
# руками): издатель идёт за ней сам (`Music.run`, `follow`). Его SDK чинит связь с ПРЕЖНИМ адресом —
# resume, потом десять restart с растущими паузами, около минуты — и говорит `closed`, только когда
# сдался: комната, куда люди вернулись за секунды, минуту сидела без музыки (замер 06.12.2026: 64 с).
# Поэтому, пока издатель чинит связь (`reconnecting` и ещё не `reconnected`), у ядра раз в
# `FOLLOW_STEP` секунд спрашивается свежий `media/token`: адрес в нём другой — издатель поднимается на
# новом узле сразу. Первый вопрос — через шаг: обычный обрыв на том же узле SDK к этому времени уже
# починил. Шаг не меньше двух секунд: ядро даёт на `media/token` 60 запросов в минуту на участника, и
# минута опроса не должна съесть токен для обычного переподключения. Ответа ядра ждём не дольше
# `FOLLOW_TIMEOUT`: цикл в это время не читает события издателя.
FOLLOW_STEP = 2.0
FOLLOW_TIMEOUT = 2.0


def played(state: dict, track: dict) -> list[dict]:
    """
    Трек сыгран — доигран или пропущен: в историю «назад». Отдаёт треки, выпавшие из истории сверх
    `HISTORY`, — их файлы больше никому не нужны, если их не держит очередь (`Store.prune_files`).
    """
    history = state.setdefault("history", [])
    history.append(track)
    dropped = history[:-HISTORY]
    del history[:-HISTORY]
    return dropped


def present(participants: list[dict], own_id: str, joining: dict[str, int], at: int) -> list[dict]:
    """
    Люди во встрече глазами бота музыки: не боты, на связи или восстанавливают её — и вошедшие (JOINING),
    но только первые `JOINING_GRACE_MS`. Ядро не говорит, с какого момента человек входит, поэтому
    отсчёт — с первого раза, когда бот увидел его в JOINING (`joining`: участник и поколение → когда);
    новый вход — новое поколение и новый отсчёт. Ушедших из JOINING словарь забывает здесь же.
    """
    found = []
    waiting = set()
    for person in participants:
        if person.get("id") == own_id or person.get("service"):
            continue
        status = person.get("status")
        if status in ("CONNECTED", "RECOVERING"):
            found.append(person)
        elif status == "JOINING":
            key = f"{person.get('id')}:{person.get('generation')}"
            waiting.add(key)
            since = joining.setdefault(key, at)
            if at - since < JOINING_GRACE_MS:
                found.append(person)
    for key in [key for key in joining if key not in waiting]:
        del joining[key]
    return found


@dataclass
class Counters:
    """
    Сторож издателя в числах (`/metrics`, W1b шаг 3): сколько раз декодер голодал, сколько секунд
    комната слышала тишину вместо музыки, сколько раз издатель переподключался к SFU и сколько раз
    декодер перезапускался. Без меток: ни встречи, ни трека (П8). «Трек лагает» становится графиком.
    """

    underruns: int = 0
    starved_seconds: float = 0.0
    reconnects: int = 0
    decoder_restarts: int = 0
    # Треки, которые источник не отдал: пропущены, комната играет следующий.
    skipped: int = 0
    # Файл воспроизведения FLAC при постановке в очередь (`playback.py`): готов / не вышел.
    prepared: int = 0
    unprepared: int = 0
    # Сколько раз издателя вернули к общим часам (`ALIGN_*`, включается `CORD_MUSIC_ALIGN`).
    alignments: int = 0


def standing(state: dict) -> str:
    """Статус по тому, что хотят сейчас: пауза остаётся паузой, а не «переподключаемся» навсегда."""
    if state["queue"] and not state["paused"]:
        return "playing"
    return "paused" if state["queue"] else "idle"


def _ws(url: str) -> str:
    return url.replace("http://", "ws://").replace("https://", "wss://")


class Music:
    def __init__(self, store: Store, core: Core, rtc_url: str, public_rtc_url: str = ""):
        self.store = store
        self.core = core
        self.rtc_url = _ws(rtc_url)
        # Публичный адрес SFU узла управления (`LIVEKIT_URL`): по нему видно, что комната живёт здесь же и
        # издателю короче идти в локальный SFU (`rtc_url`), а не по кругу через edge.
        self.public_host = urlsplit(_ws(public_rtc_url)).hostname if public_rtc_url else None
        self.locks = defaultdict(asyncio.Lock)
        self.tasks: dict[str, asyncio.Task] = {}
        self.stopping = False
        # С какого момента бот видит каждого вошедшего без медиа (`present`), по комнатам.
        self.joining: dict[str, dict[str, int]] = defaultdict(dict)
        self.counters = Counters()
        # Куда рассказывать о трафике и времени музыки для аналитики (R239, `insight.py`); нет — не считаем.
        self.usage = None
        # Подготовка файла воспроизведения (`playback.prepare`; тесты подменяют) и не больше двух ffmpeg
        # разом: каждый держит ядро до минуты, а машина та же, что ведёт встречи.
        self.prepare = playback.prepare
        self.preparing = asyncio.Semaphore(2)
        # Файлы, которые ещё докачиваются (`filling.py`), — по имени. `refill` ставит `app.py`
        # (`Sources.refill`): файл трека, не докачанный до остановки службы.
        self.fillings: dict[str, Filling] = {}
        self.refill = None
        # Адрес этой же службы для ffmpeg издателя: недокачанный файл он читает маршрутом звука, как слушатель.
        self.own_url = os.environ.get("CORD_SERVICES_SELF", "http://127.0.0.1:18100").rstrip("/")
        # Выравнивать ли издателя по общим часам (`ALIGN_*`): только явное «да» в `CORD_MUSIC_ALIGN`.
        self.failing: set[asyncio.Task] = set()
        self.aligning = (os.environ.get("CORD_MUSIC_ALIGN") or "").strip().lower() in ("1", "true", "yes", "on")

    def start(self, room_id: str):
        if room_id not in self.tasks or self.tasks[room_id].done():
            self.tasks[room_id] = asyncio.create_task(
                self.run(room_id), name="music-" + room_id
            )

    async def enable(self, room_id: str, command_id: str, resumed: bool = False):
        """Добавляет музыку во встречу. `resumed` — это перезапуск сервиса, а не просьба.

        ЗАЧЕМ РАЗНИЦА. «Пауза» — это решение человека, и переживать перезапуск она обязана.
        Но раньше её же ставило снятие сервиса со встречи, а снятие с неё ничего не снимало:
        очередь переживала удаление, а `paused` вместе с ней. Кто убирал музыку и добавлял её
        снова, получал бота в комнате, полную очередь — и тишину, потому что состояние было
        «на паузе» ещё с прошлого раза. Отсюда и «надо сначала добавить плеер, а потом треки»:
        порядок был ни при чём, важно было, добавляли ли сервис второй раз.
        """
        async with self.locks[room_id]:
            state = self.store.get(room_id)
            if state["enabled"]:
                self.start(room_id)
                return self.store.public(room_id)
            pending_id = state.get("pendingCommandId") or command_id
            state["pendingCommandId"] = pending_id
            self.store.save(state)
            admission = await self.core.add_music(room_id, pending_id)
            state = self.store.get(room_id)
            # Бот входит в комнату: до его входа часов нет (`entering`, `Music.entered`).
            state.update(
                enabled=True,
                status="connecting",
                error=None,
                admission=admission,
                participantId=admission["participantId"],
                lastHumanAt=now(),
                pendingCommandId=None,
                entering=True,
            )
            if not resumed:
                state.update(paused=False, epoch=state["epoch"] + 1)
            self.store.save(state)
            self.start(room_id)
            return self.store.public(room_id)

    async def disable(self, room_id: str):
        async with self.locks[room_id]:
            state = self.store.get(room_id)
            state.update(enabled=False, status="disabled", epoch=state["epoch"] + 1)
            self.store.save(state)
            task = self.tasks.pop(room_id, None)
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            if state["admission"]:
                with contextlib.suppress(HTTPException):
                    await self.core.command(state["admission"], "leave")
            state = self.store.get(room_id)
            state.update(admission=None, participantId=None, status="disabled")
            self.store.save(state)
            return self.store.public(room_id)

    def check_quota(self, room_id: str, incoming: int, already_stored: bool = False):
        state = self.store.get(room_id)
        if len(state["queue"]) >= 100:
            raise HTTPException(409, "В очереди уже 100 треков")
        # Комната держит исходник и файл воспроизведения каждого трека очереди.
        # У трека YouTube это один файл; недокачанный лежит не здесь, но место за ним уже занято.
        room_size = sum(
            self.weight(name)
            for t in state["queue"]
            for name in {t["file"], t.get("playback")}
            if name
        )
        total = self.stored()
        adding = 0 if already_stored else incoming
        if total + adding > MAX_TOTAL and self.store.shed_history():
            # История «назад» — удобство, а не очередь: место под новый трек сначала берётся у неё.
            total = self.stored()
        if room_size + incoming > MAX_ROOM or total + adding > MAX_TOTAL:
            raise HTTPException(
                413, "Хранилище музыки заполнено. Удалите треки из очереди"
            )

    def stored(self) -> int:
        """Сколько места занято: готовые файлы и докачиваемые — целиком, место за ними уже занято."""
        return sum(size_of(p) for p in self.store.files.iterdir()) + sum(
            filling.size for filling in self.fillings.values()
        )

    def at_hand(self, track: dict) -> bool:
        """Ответит ли `source_of` сразу, не спрашивая площадку."""
        name = track["file"]
        return (
            name in self.fillings
            or (self.store.files / name).is_file()
            or not (track.get("page") and self.refill)
        )

    def weight(self, name: str) -> int:
        filling = self.fillings.get(name)
        return filling.size if filling is not None else size_of(self.store.files / name)

    async def place(self, room_id: str, track: dict, filling: Filling) -> dict:
        """Трек, чей файл ещё докачивается, — в очередь сразу: готовить нечего, играется исходник."""
        async with self.locks[room_id]:
            self.check_quota(room_id, filling.size)
            state = self.store.get(room_id)
            was_empty = not state["queue"]
            state["queue"].append(track)
            if was_empty:
                state.update(position=0.0, paused=False, epoch=state["epoch"] + 1)
            # До записи состояния: издатель проснётся на нём и сразу спросит файл.
            self.follow_filling(room_id, track, filling)
            self.store.save(state)
            self.counters.prepared += 1
            if self.usage is not None:
                self.usage.count(room_id, "music", track.get("source"), filling.size)
            return self.store.public(room_id)

    def follow_filling(self, room_id: str, track: dict, filling: Filling) -> None:
        name = track["file"]
        self.fillings[name] = filling

        def done(task: asyncio.Task) -> None:
            if self.fillings.get(name) is filling:
                del self.fillings[name]
            if task.cancelled() or filling.error is None or self.stopping:
                return
            # Играет сейчас — пропускаем с причиной; ждёт в очереди — дойдёт черёд, докачается заново
            # (`source_of`). Кто первый, решается здесь: к началу `failed_track` очередь может сдвинуться.
            queue = self.store.get(room_id)["queue"]
            if queue and queue[0]["id"] == track["id"]:
                again = asyncio.ensure_future(
                    self.failed_track(room_id, track["id"], "Площадка перестала отдавать трек")
                )
                self.failing.add(again)
                again.add_done_callback(self.failing.discard)

        filling.task.add_done_callback(done)

    async def source_of(self, room_id: str, track: dict) -> str | None:
        """Откуда издателю читать трек: путь к готовому файлу или адрес недокачанного; `None` — читать нечего."""
        name = track["file"]
        path = self.store.files / name
        if name not in self.fillings and not path.is_file() and track.get("page") and self.refill:
            # Спросить могут разом издатель и слушатели: докачка у файла одна.
            async with self.locks["refill:" + name]:
                if name not in self.fillings and not path.is_file():
                    filling = await self.refill(track)
                    if filling is not None:
                        self.follow_filling(room_id, track, filling)
        if name in self.fillings:
            address = self.store.sign(room_id, track) if self.store.sign else None
            return self.own_url + address if address else None
        return str(path) if path.is_file() else None

    async def enqueue(self, room_id: str, track: dict):
        """
        Трек в очередь — общая воронка Яндекса и ссылок, которые качаются целиком. Сначала, до замка комнаты,
        готовится файл воспроизведения FLAC (`playback.py`): до минуты ffmpeg не должны держать команды
        комнаты. Не вышел — `playback=None`, и трек играет живой дорожкой. Оба кодировщика заняты дольше
        `PREPARE_WAIT` — тоже живая дорожка: добавивший трек ждёт ответа, и чужая очередь к ffmpeg не
        должна его держать. Отказ квоты или повтор —
        только что сделанный FLAC убирается здесь же; трек, который помещается без FLAC, встаёт без него.
        """
        source = self.store.files / track["file"]
        source_size = source.stat().st_size
        if any(t["id"] == track["id"] for t in self.store.get(room_id)["queue"]):
            return self.store.public(room_id)
        # Квота без FLAC — до подготовки: заведомо отвергнутому треку ffmpeg не нужен.
        self.check_quota(room_id, source_size, already_stored=True)
        made = None
        try:
            await asyncio.wait_for(self.preparing.acquire(), PREPARE_WAIT)
        except TimeoutError:
            logger.info("музыка: файл воспроизведения не подготовлен: кодировщики заняты")
        else:
            try:
                made = await self.prepare(
                    source, self.store.files, float(track["duration"]), self.store.incoming
                )
            except Exception as error:
                logger.warning("музыка: файл воспроизведения не подготовлен: %s", type(error).__name__)
            finally:
                self.preparing.release()
        kept = False
        try:
            async with self.locks[room_id]:
                try:
                    self.check_quota(
                        room_id,
                        source_size + (size_of(self.store.files / made) if made else 0),
                        already_stored=True,
                    )
                except HTTPException as refusal:
                    # Место кончилось, пока шёл ffmpeg. Файл воспроизведения — удобство, а не условие:
                    # без него трек играет живой дорожкой. Помещается без FLAC — FLAC прочь, трек встаёт
                    # (итоговый обзор ветки, I2); не помещается и так — отказ, как раньше.
                    if not made or refusal.status_code != 413:
                        raise
                    (self.store.files / made).unlink(missing_ok=True)
                    made = None
                    self.check_quota(room_id, source_size, already_stored=True)
                track = {**track, "playback": made}
                state = self.store.get(room_id)
                if any(t["id"] == track["id"] for t in state["queue"]):
                    return self.store.public(room_id)
                was_empty = not state["queue"]
                state["queue"].append(track)
                if was_empty:
                    state.update(position=0.0, paused=False, epoch=state["epoch"] + 1)
                self.store.save(state)
                kept = True
                # Счёт — только поставленным трекам (M1): отвергнутый квотой и повтор не играют никак.
                if made:
                    self.counters.prepared += 1
                else:
                    self.counters.unprepared += 1
                # Трафик музыки для аналитики — размер трека, скачанного в очередь встречи (R239).
                if self.usage is not None:
                    self.usage.count(room_id, "music", track.get("source"), source_size)
                return self.store.public(room_id)
        finally:
            if made and not kept:
                (self.store.files / made).unlink(missing_ok=True)

    async def command(self, room_id: str, command: dict):
        async with self.locks[room_id]:
            scope = "music:" + room_id
            prior = self.store.receipt(scope, command["commandId"])
            fingerprint = {k: v for k, v in command.items() if k != "commandId"}
            if prior:
                if prior["request"] != fingerprint:
                    raise HTTPException(409, "Это действие уже выполнено")
                return self.store.public(room_id)
            state = self.store.get(room_id)
            previous_files = [
                name for track in state["queue"] for name in files_of(track)
            ]
            # Выпавшие из истории сверх `HISTORY`: их файлы уходят вместе с прежними файлами очереди.
            dropped: list[dict] = []
            action = command["action"]
            if (
                action == "play"
                and not state["paused"]
                and state["status"] == "playing"
                and not state["error"]
            ):
                # «Играть» при играющей музыке (двое нажали разом) — не новая команда воспроизведения:
                # эпоха, часы и место те же, иначе трек у всех запнулся бы на `LEAD_MS`. Номер команды
                # запоминается, как у любой другой. Только пока всё хорошо: стоит ошибка или издатель
                # не играет (входит, голодает, переподключается) — команда, как прежде, снимает ошибку и
                # начинает новую эпоху: человек жмёт «играть», чтобы музыка пошла.
                self.store.remember(scope, command["commandId"], {"request": fingerprint})
                return self.store.public(room_id)
            # Место паузы и «назад» — по общим часам (`playback.settle`), а не по последнему отчёту
            # издателя: его отчёт — то, что он отправил, а не то, что уже звучит. Правки очереди место не
            # трогают.
            if action == "pause":
                # Пауза — по расписанию: место на момент через `PAUSE_LEAD_MS`, когда все остановятся
                # разом (`Store.save` поставит туда же `anchor`). Это же место издатель, идущий по часам на
                # `PUBLISHER_LEAD_MS` = `PAUSE_LEAD_MS` вперёд, успел отправить, получив `pause` сразу:
                # живая дорожка встаёт там же, и «играть» ничего не повторит.
                state["position"] = playback.settle(state, now() + playback.PAUSE_LEAD_MS)
                state["paused"] = True
            elif action == "play":
                # С паузы: место паузы — то, что в часах; запоздавший отчёт издателя ему не указ.
                state["position"] = playback.settle(state, now())
                state["paused"] = False
            elif action == "skip":
                if state["queue"]:
                    track = state["queue"].pop(0)
                    if state["repeat"]:
                        state["queue"].append(track)
                    dropped = played(state, track)
                state["position"] = 0.0
            elif action == "previous":
                state["position"] = playback.settle(state, now())
                self.back(state)
            elif action == "stop":
                state.update(paused=True, position=0.0)
            elif action == "clear":
                state["queue"] = state["queue"][:1]
            elif action == "repeat":
                state["repeat"] = bool(command.get("enabled"))
            elif action == "shuffle":
                tail = state["queue"][1:]
                random.shuffle(tail)
                state["queue"] = state["queue"][:1] + tail
            elif action == "seek":
                if state["queue"]:
                    state["position"] = min(
                        state["queue"][0]["duration"],
                        max(0.0, float(command.get("position") or 0)),
                    )
            elif action in ("remove", "next"):
                target = command.get("trackId")
                index = next(
                    (i for i, t in enumerate(state["queue"]) if t["id"] == target), None
                )
                if index is None:
                    raise HTTPException(404, "Трек уже удалён")
                if action == "next":
                    if index > 0:
                        state["queue"].insert(1, state["queue"].pop(index))
                else:
                    state["queue"].pop(index)
                    if index == 0:
                        state["position"] = 0.0
                        state["epoch"] += 1
            elif action == "move":
                # Перетаскивание в очереди (T18): трек встаёт на место `index`. Играющий не
                # переставляется — его место первое, и сдвинуть его значило бы переключить трек.
                target = command.get("trackId")
                index = next(
                    (i for i, t in enumerate(state["queue"]) if t["id"] == target), None
                )
                if index is None:
                    raise HTTPException(404, "Трек уже удалён")
                if index == 0:
                    raise HTTPException(409, "Играющий трек не переставляется")
                place = min(
                    max(1, int(command.get("index") or 1)), len(state["queue"]) - 1
                )
                state["queue"].insert(place, state["queue"].pop(index))
            else:
                raise HTTPException(400, "Музыка не знает этого действия — обновите страницу")
            if action in ("pause", "play", "skip", "stop", "seek", "previous"):
                state["epoch"] += 1
            if action in ("play", "seek"):
                state["clock"] = playback.clock_for(state, now(), playback.SAME_TRACK_LEAD_MS)
            state["error"] = None
            self.store.save(state)
            self.store.remember(scope, command["commandId"], {"request": fingerprint})
            self.store.prune_files(
                previous_files + [name for track in dropped for name in files_of(track)]
            )
            return self.store.public(room_id)

    def back(self, state: dict) -> None:
        """
        «Назад»: трек идёт дольше `RESTART_AFTER` — он же сначала; иначе — последний сыгранный снова
        первым и с начала, а игравший становится следующим. Сыгранного нет — тоже сначала.

        С повтором сыгранный уже стоит в конце очереди — он переезжает вперёд, а не встаёт вторым
        экземпляром: номер трека в очереди один. Трек истории, чей файл уже убран (срок, место), —
        пропускается.
        """
        history = state.setdefault("history", [])
        if not state["queue"] or state["position"] <= RESTART_AFTER:
            while history:
                back = history.pop()
                index = next(
                    (i for i, t in enumerate(state["queue"]) if t["id"] == back["id"]),
                    None,
                )
                if index is not None:
                    state["queue"].insert(0, state["queue"].pop(index))
                    break
                if back["file"] in self.fillings or (self.store.files / back["file"]).is_file():
                    state["queue"].insert(0, back)
                    break
        state["position"] = 0.0

    def entered(self, room_id: str) -> None:
        """
        Издатель вошёл в комнату (`ready`). Пока он входил — после включения музыки, перезапуска службы, с
        треком, поставленным в пустую очередь, — часов не было (`entering`): живая дорожка молчала, и слушать
        по часам было нечего. Теперь — новая эпоха с того же места (`position`: место включения, команды или
        последнего отчёта издателя до перезапуска), `anchor` — через `LEAD_MS` от входа: трек начинается
        там, где стоял, а не на время входа дальше (итоговый обзор ветки, C2: при медленном входе с повторами
        терялись десятки секунд, а трек короче входа пропадал целиком). На паузе и без очереди ждать
        некого: часы те же.
        """
        state = self.store.get(room_id)
        state.update(status="idle", error=None)
        if state.get("entering"):
            state["entering"] = False
            if state["queue"] and not state["paused"]:
                state["epoch"] += 1
        self.store.save(state)

    def finished(self, latest: dict) -> None:
        """Издатель доиграл первый трек: он уходит из очереди в историю «назад» (с повтором — и в конец).

        Следующий трек — естественный переход, а не свежая команда: `anchor` через `PUBLISHER_LEAD_MS`, а не
        `LEAD_MS`. Издатель идёт по часам на столько вперёд и сообщает `finished` примерно за столько же до того,
        как слушатели файла дойдут до конца, — новый `anchor` совпадает у них с концом прежнего трека (следующий
        предзагружен за 30 с), а издатель получает `play` сразу (`cue` = сейчас): между треками у живой дорожки
        только запуск ffmpeg, без лишних 0,6 с. Ручные команды остаются на `LEAD_MS`: слушателям файла нужно
        забрать состояние и, может быть, загрузить трек.
        """
        done = latest["queue"].pop(0)
        if latest["repeat"]:
            latest["queue"].append(done)
        dropped = played(latest, done)
        latest.update(position=0.0, epoch=latest["epoch"] + 1)
        # Часы новой эпохи — здесь, а не в `Store.save` (тот ставит `LEAD_MS`): эпоха у них уже своя.
        latest["clock"] = playback.clock_for(latest, now(), playback.PUBLISHER_LEAD_MS)
        self.store.save(latest)
        self.store.prune_files(
            files_of(done) + [name for track in dropped for name in files_of(track)]
        )

    async def run(self, room_id: str):
        """Держит музыку в комнате: издатель, очередь и позиция.

        Очередь, эпохи и сроки живут здесь, звук — в отдельном процессе. Эпоха это то, что
        связывает одно с другим: любая команда, меняющая воспроизведение, увеличивает её, и
        события старой эпохи уже не имеют силы. Поэтому пауза, перемотка и переключение
        действуют сразу и не спорят с тем, что было отправлено до них.
        """
        publisher = None
        watcher = None
        # Поиск пропавшего файла трека у площадки: (id трека, задача).
        lookup: tuple[str, asyncio.Task] | None = None
        # Прежние издатели, от которых ушли на другой узел (`follow`) и которые ещё закрываются.
        retired: set[asyncio.Task] = set()
        try:
            state = self.store.get(room_id)
            # Бот входит в комнату — и после `enable`, и после перезапуска службы с ботом, оставшимся во
            # встрече (`resume`): пока он не вошёл, часов нет (`entered`).
            if not state.get("entering"):
                state["entering"] = True
                self.store.save(state)
            admission = state["admission"]
            try:
                token = await self.core.request(
                    "POST",
                    f"/api/v1/rooms/{room_id}/media/token",
                    credential=admission["credential"],
                )
            except HTTPException as error:
                if error.status_code != 410:
                    raise
                snapshot = await self.core.request(
                    "GET",
                    f"/api/v1/rooms/{room_id}",
                    credential=admission["credential"],
                )
                if snapshot.get("closedAt"):
                    raise
                await self.core.command(admission, "leave")
                admission = await self.core.add_music(room_id, str(uuid.uuid4()))
                state = self.store.get(room_id)
                state.update(
                    admission=admission, participantId=admission["participantId"]
                )
                self.store.save(state)
                token = await self.core.request(
                    "POST",
                    f"/api/v1/rooms/{room_id}/media/token",
                    credential=admission["credential"],
                )
            # Адрес SFU, к которому подключён издатель: по нему видно, что встреча переехала (`follow`).
            url = self.publisher_url(token)
            publisher = await self.start_publisher(token["token"], url)
            link = Link(publisher)
            self.entered(room_id)
            watcher = asyncio.create_task(self.watch(room_id, admission, link))
            playing: tuple[str, int] | None = None
            # Выравнивание издателя по общим часам (`ALIGN_*`): когда ему отправлен последний `play`,
            # когда его выравнивали в последний раз, наименьшее отставание его отчётов от часов после
            # этого `play` (запуск ffmpeg и запас кадров — постоянная часть, её выравнивание не уберёт)
            # и сколько отчётов подряд отстали от неё больше `ALIGN_DRIFT`; когда пришёл предыдущий отчёт
            # (`ALIGN_GAP_MS`).
            played_at = 0
            aligned_at = 0
            best: float | None = None
            late = 0
            reported_at = 0

            def align(reason: str) -> None:
                nonlocal playing, aligned_at
                at = now()
                if not self.aligning:
                    return
                if playing is None or at - played_at < ALIGN_SETTLE_MS or at - aligned_at < ALIGN_EVERY_MS:
                    return
                # Выравнивают только то, что должно играть и сейчас. Команда могла быть записана, пока
                # цикл ждал события издателя: пауза, «стоп», удаление играющего, перемотка. Событие
                # прежней эпохи тогда не повод ни сбрасывать «что играет» (цикл решил бы, что издатель
                # и так молчит, и `pause` до него не дошёл бы), ни тратить срок выравнивания.
                current = self.store.get(room_id)
                if (
                    current["paused"]
                    or not current["queue"]
                    or (current["queue"][0]["id"], current["epoch"]) != playing
                ):
                    return
                # Часы не трогаем: цикл сам отправит `play` с места по ним, эпоха и `anchor` те же.
                aligned_at = at
                playing = None
                self.counters.alignments += 1
                logger.warning("Music publisher realigned to the clock in room %s: %s", room_id, reason)

            reconnects = 0
            connected_at = now()
            # Переезд встречи на другой узел (`FOLLOW_*`): чинит ли издатель связь с SFU и когда у ядра в
            # последний раз спрашивали адрес.
            ailing = False
            asked_at = 0

            def due() -> bool:
                """Пора ли сверить адрес SFU: издатель чинит связь или сторож увидел переезд в снимке."""
                return (ailing or link.moved) and now() - asked_at >= FOLLOW_STEP * 1000

            async def follow() -> None:
                """
                Сверяет адрес SFU встречи с тем, к которому подключён издатель. Тот же — издателя не
                трогаем: связь с прежним узлом SDK чинит сам. Другой — встреча переехала: новый издатель
                поднимается на новом узле, прежний закрывается (узлы разные — друг другу они не мешают).
                Ядро не ответило или новый узел не принял — прежний издатель остаётся, следующая попытка
                через шаг.

                Часы не трогаем: `playing` сбрасывается, и цикл сам отправит новому издателю `play` с
                места по часам — или ничего, если за время переезда записали паузу или «стоп»: новый
                издатель молчит, пока ему не сказали играть.
                """
                nonlocal publisher, url, ailing, asked_at, playing, connected_at
                flagged, link.moved = link.moved, False
                try:
                    token = await asyncio.wait_for(self.ticket(room_id, admission), FOLLOW_TIMEOUT)
                    target = self.publisher_url(token)
                    if target == url:
                        return
                    logger.warning("Music publisher follows the room %s to another media node", room_id)
                    fresh = await asyncio.wait_for(Publisher.start(target, token["token"]), 30)
                except Exception as error:
                    # Конец встречи и отобранное место увидят сторож комнаты и `closed` издателя; здесь
                    # отказ — только повод спросить ещё раз.
                    link.moved = link.moved or flagged
                    logger.warning(
                        "Music publisher could not follow the room %s: %s %s",
                        room_id,
                        type(error).__name__,
                        getattr(error, "detail", None) or str(error) or "no answer in time",
                    )
                    return
                finally:
                    # Шаг — от конца вопроса, а не от начала: между двумя вопросами цикл успевает
                    # разобрать события издателя, даже когда ядро отвечает дольше шага.
                    asked_at = now()
                old, publisher = publisher, fresh
                link.publisher = publisher
                url, ailing, connected_at = target, False, now()
                self.counters.reconnects += 1
                # Прежнего закрываем в стороне: его выход из комнаты мёртвого узла может ждать секунды,
                # а музыка на новом узле их ждать не должна.
                closing = asyncio.create_task(old.close())
                retired.add(closing)
                closing.add_done_callback(retired.discard)
                state = self.store.get(room_id)
                if state["status"] != standing(state):
                    state["status"] = standing(state)
                    self.store.save(state)
                playing = None

            # С какого момента издатель молчит при живом треке (`starved`) — для счёта секунд, если
            # сам издатель длительность не назвал.
            starved_at: int | None = None
            while True:
                state = self.store.get(room_id)
                if not state["enabled"]:
                    break
                queue = state["queue"]
                wanted = (
                    None
                    if state["paused"] or not queue
                    else (queue[0]["id"], state["epoch"])
                )
                # Когда отправить издателю ждущий `play` (`playback.cue`); `None` — ждать нечего.
                waiting: int | None = None
                looking: asyncio.Task | None = None
                if wanted != playing:
                    if wanted is None:
                        await publisher.pause()
                        playing = None
                    else:
                        cue = playback.cue(state)
                        if cue is not None and now() < cue:
                            # Свежая команда: издатель звучит у слушателя через `PUBLISHER_LEAD_MS`, а
                            # слушатели с файлом — с `anchor`. До своего момента он доигрывает прежнее
                            # место — как и слушатели с файлом, — или молчит, если не играл.
                            waiting = cue
                        else:
                            current = queue[0]
                            if lookup is not None and lookup[0] != current["id"]:
                                lookup[1].cancel()
                                lookup = None
                            if lookup is None and not self.at_hand(current):
                                # Файла нет, и площадку спрашивают до `RESOLVE_DEADLINE`. Цикл этого не ждёт:
                                # пауза, «дальше» и события издателя должны доходить; прежний трек молчит.
                                lookup = (
                                    current["id"],
                                    asyncio.create_task(self.source_of(room_id, current)),
                                )
                                await publisher.pause()
                            if lookup is not None and not lookup[1].done():
                                looking = lookup[1]
                        if waiting is None and looking is None:
                            path = (
                                lookup[1].result()
                                if lookup is not None
                                else await self.source_of(room_id, current)
                            )
                            lookup = None
                            if path is None:
                                await self.failed_track(
                                    room_id, current["id"], "Файл трека больше недоступен"
                                )
                                continue
                            # Старт — с места, которое общие часы покажут через `PUBLISHER_LEAD_MS`: тогда
                            # его и услышат. На свежей команде это место команды (`play` ушёл в `cue`),
                            # после перезапуска издателя, переезда и выравнивания — то, до которого часы
                            # дошли; фаза живой дорожки относительно часов всегда одна.
                            await publisher.play(
                                path,
                                playback.resume_at(state, now() + playback.PUBLISHER_LEAD_MS),
                                state["epoch"],
                            )
                            playing = wanted
                            played_at, best, late, reported_at = now(), None, 0, 0
                    status = "playing" if wanted else ("paused" if queue else "idle")
                    state = self.store.get(room_id)
                    if state["status"] != status:
                        state["status"] = status
                        self.store.save(state)
                elif wanted is None and state["status"] == "playing":
                    # Паузу нажали, пока издатель ещё не начал: молчит он и так, но сказать об этом надо.
                    state["status"] = standing(state)
                    self.store.save(state)
                if due():
                    await follow()
                    continue
                # Пауза и перемотка должны быть слышны сразу, поэтому ждём коротко и часто.
                # Чтобы это ничего не стоило, за изменениями следит номер ревизии, а полное
                # состояние — с очередью на сотню треков — читается только когда он сдвинулся.
                seen = self.store.revision(room_id)
                event = None
                while (
                    not event
                    and self.store.revision(room_id) == seen
                    and not due()
                    and (waiting is None or now() < waiting)
                    and (looking is None or not looking.done())
                ):
                    event = await publisher.event(0.05)
                if not event:
                    continue
                kind = event.get("event")
                if kind == "closed":
                    # Встреча кончилась — это конец работы; жива — поднимаем издателя заново
                    # с места по общим часам (`playback.resume_at`): слушатели с файлом обрыва не
                    # заметили и ушли вперёд. Место в комнате SFU держит `departure_timeout`.
                    if await self.expected_end(room_id) is not None:
                        raise ConnectionError(
                            event.get("message") or "Связь с комнатой потеряна"
                        )
                    if now() - connected_at >= RECONNECT_WINDOW_MS:
                        reconnects = 0
                    state = self.store.get(room_id)
                    state.update(status="reconnecting")
                    self.store.save(state)
                    await publisher.close()
                    while True:
                        if reconnects >= len(RECONNECT_DELAYS):
                            raise ConnectionError(
                                event.get("message") or "Связь с комнатой потеряна"
                            )
                        delay = RECONNECT_DELAYS[reconnects]
                        reconnects += 1
                        logger.warning(
                            "Music publisher lost the room %s, reconnecting in %.0fs (%d)",
                            room_id,
                            delay,
                            reconnects,
                        )
                        await asyncio.sleep(delay)
                        try:
                            publisher, url = await self.connect(room_id, admission)
                        except asyncio.CancelledError:
                            raise
                        except Exception as error:
                            # Токен не дали или издатель не поднялся — это ещё одна попытка,
                            # а не ошибка встречи.
                            logger.warning("Music publisher did not come back: %s", error)
                            continue
                        break
                    link.publisher = publisher
                    connected_at = now()
                    ailing = False
                    self.counters.reconnects += 1
                    state = self.store.get(room_id)
                    state["status"] = standing(state)
                    self.store.save(state)
                    playing = None
                    continue
                if kind == "restart":
                    # Сторож издателя: декодер молчал пять секунд и перезапущен с той же позиции.
                    # Причина — в журнале (stderr ffmpeg уходит туда же), число — в метрике.
                    self.counters.decoder_restarts += 1
                    logger.warning(
                        "Music decoder restarted in room %s: %s", room_id, event.get("message")
                    )
                    continue
                if kind in ("reconnecting", "starved", "recovered", "reconnected"):
                    if kind == "reconnecting":
                        # Издатель чинит связь с SFU: вдруг встреча уже на другом узле (`follow`).
                        if not ailing:
                            ailing, asked_at = True, now()
                    elif kind == "reconnected":
                        ailing = False
                    if kind == "starved":
                        self.counters.underruns += 1
                        starved_at = now()
                    elif kind == "recovered":
                        value = event.get("value")
                        if isinstance(value, (int, float)):
                            seconds = float(value)
                        else:
                            seconds = (now() - starved_at) / 1000 if starved_at else 0.0
                        self.counters.starved_seconds += max(0.0, seconds)
                        starved_at = None
                        # Пока декодер молчал, часы шли: издатель позади них на время тишины. Сюда же
                        # приходит перезапуск декодера сторожем издателя (`restart`): первый кадр
                        # нового декодера — это `recovered`. На сам `restart` издателя не трогаем:
                        # новый `play` обнулил бы его счёт попыток, и сломанный трек никогда не дошёл
                        # бы до `failed`.
                        if seconds > ALIGN_DRIFT and playing and event.get("epoch") == playing[1]:
                            align(f"декодер молчал {seconds:.1f} с")
                    # Состояние источника видно комнате: «играет» и тишина неотличимы на слух.
                    state = self.store.get(room_id)
                    if state["status"] in ("playing", "starved", "reconnecting"):
                        state["status"] = (
                            "starved"
                            if kind == "starved"
                            else "reconnecting" if kind == "reconnecting" else "playing"
                        )
                        self.store.save(state)
                    continue
                epoch = event.get("epoch")
                position = event.get("value")
                latest = self.store.get(room_id)
                if latest["epoch"] != epoch or not latest["queue"]:
                    continue
                if kind == "position" and isinstance(position, (int, float)):
                    before = latest["position"]
                    latest["position"] = min(
                        latest["queue"][0]["duration"], max(0.0, float(position))
                    )
                    # Секунды звучания — аналитике: только ход вперёд, перемотка и новый трек не в счёт.
                    if self.usage is not None:
                        self.usage.played(
                            room_id,
                            "music",
                            latest["queue"][0].get("source"),
                            latest["position"] - before,
                        )
                    # Позиция — прежним клиентам и аналитике; общие часы от неё не зависят. Писать её на
                    # диск двадцать раз в секунду незачем: хранилище обновляется, файл — раз в секунду.
                    self.store.save(latest, changed=False)
                    # Издатель сдвигает своё расписание, когда машина замерла, и события об этом не шлёт:
                    # отставание видно только по отчётам. Мерим его от лучшего отчёта после `play` — и
                    # только по отчётам, пришедшим порознь: залп накопленных отчётов (цикл был занят) не
                    # в счёт ни в одну сторону.
                    spaced = now() - reported_at >= ALIGN_GAP_MS
                    reported_at = now()
                    if playing and spaced and now() - played_at >= ALIGN_SETTLE_MS:
                        sent = playback.resume_at(latest, now() + playback.PUBLISHER_LEAD_MS)
                        offset = float(position) - sent
                        if best is None or offset >= best:
                            best, late = offset, 0
                        elif best - offset > ALIGN_DRIFT:
                            late += 1
                        else:
                            late = 0
                        if late >= ALIGN_REPORTS:
                            align(f"отчёты о месте отстали от часов на {best - offset:.1f} с")
                elif kind == "finished":
                    self.finished(latest)
                    playing = None
                elif kind == "failed":
                    await self.failed_track(
                        room_id,
                        latest["queue"][0]["id"],
                        "Не удалось воспроизвести трек",
                    )
                    playing = None
        except asyncio.CancelledError:
            raise
        except Exception:
            reason = await self.expected_end(room_id)
            if reason:
                logger.info("Music left the room %s: %s", room_id, reason)
                if not self.stopping:
                    state = self.store.get(room_id)
                    state.update(enabled=False, status="disabled", error=None)
                    self.store.save(state)
            else:
                logger.exception("Music playback failed")
                state = self.store.get(room_id)
                state.update(
                    status="error",
                    error="Музыкальный сервис потерял соединение. Организатор может подключить его заново.",
                )
                self.store.save(state)
        finally:
            if watcher:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)
            if publisher:
                await publisher.close()
            # Прежние издатели, от которых ушли на другой узел (`follow`), могут ещё закрываться.
            if lookup is not None:
                lookup[1].cancel()
                await asyncio.gather(lookup[1], return_exceptions=True)
            await asyncio.gather(*retired, return_exceptions=True)
            state = self.store.get(room_id)
            if state["admission"]:
                with contextlib.suppress(HTTPException):
                    await self.core.command(state["admission"], "leave")
            state = self.store.get(room_id)
            resume = self.stopping and state["enabled"]
            state.update(enabled=resume, admission=None, participantId=None)
            if state["status"] != "error":
                state["status"] = "disabled"
            self.store.save(state)

    def publisher_url(self, token: dict) -> str:
        """
        Куда подключать издателя: в SFU узла комнаты (R195, R228). Ядро кладёт адрес узла в ответ на
        `media/token` (`MediaToken.url`). Раньше издатель всегда шёл в SFU узла управления: встреча на
        другом узле (из Москвы — `msk`) получала «Играет» без звука — бот публиковал в пустую комнату на
        чужом SFU (10.11.2026, владелец: «пропал звук в интеграции музыки»). Узел управления — свой SFU по
        внутреннему адресу, как прежде; адреса нет (старое ядро, тесты) — тоже он.
        """
        url = _ws(str(token.get("url") or ""))
        if not url or urlsplit(url).hostname == self.public_host:
            return self.rtc_url
        return url

    async def start_publisher(self, token: str, url: str | None = None) -> Publisher:
        """Первый издатель — с повторами (R04).

        На замирающем хосте вход в SFU иногда не укладывается в срок готовности издателя (стенд
        25.10: steal 30 %, Redis у ядра отвечал дольше 500 мс), и одна неудача выключала музыку до
        нового нажатия организатора. Повторы — только на старте: дальше обрывы ловит цикл `run`.
        """
        for attempt in range(1, START_ATTEMPTS + 1):
            try:
                return await asyncio.wait_for(Publisher.start(url or self.rtc_url, token), 30)
            except (ConnectionError, TimeoutError) as error:
                if attempt == START_ATTEMPTS:
                    raise
                logger.warning(
                    "Издатель музыки не запустился (попытка %d из %d): %s",
                    attempt,
                    START_ATTEMPTS,
                    error,
                )
                await asyncio.sleep(START_PAUSE)
        raise ConnectionError("Издатель музыки не запустился")

    async def ticket(self, room_id: str, admission: dict) -> dict:
        """Свежий ответ ядра на `media/token`: токен и адрес SFU узла, на котором встреча сейчас."""
        return await self.core.request(
            "POST",
            f"/api/v1/rooms/{room_id}/media/token",
            credential=admission["credential"],
        )

    async def connect(self, room_id: str, admission: dict) -> tuple[Publisher, str]:
        """Новый издатель на то же место: свежий токен, тот же участник. Отдаёт и адрес SFU, куда он вошёл."""
        token = await self.ticket(room_id, admission)
        url = self.publisher_url(token)
        return await asyncio.wait_for(Publisher.start(url, token["token"]), 30), url

    async def expected_end(self, room_id: str) -> str | None:
        """Почему оборвалась связь: встречи больше нет — или это всё-таки сбой.

        ЗАЧЕМ. Когда все расходятся, комната закрывается, SFU распускает её, и издатель
        честно сообщает «closed». Для цикла воспроизведения это исключение, и раньше любое
        исключение означало одно: «Музыкальный сервис потерял соединение. Организатор может
        подключить его заново». Надпись оставалась в хранилище комнаты и встречала того, кто
        заходил в панель в следующий раз, — при том что ничего не сломалось и добавление
        сервиса работало с первого нажатия. Жалоба «ошибка есть, а всё работает» — про это.

        Разница не выводится из самого обрыва: он в обоих случаях одинаковый. Спросить надо
        комнату. Закрытая встреча, отсутствующее место, отобранное право, снятый флажок и
        разошедшиеся люди — это конец работы, а не поломка; всё остальное — поломка, и о ней
        по-прежнему говорится вслух.

        @returns причина для журнала, если конец ожидаемый, иначе None.
        """
        state = self.store.get(room_id)
        if self.stopping:
            return "служба останавливается"
        if not state["enabled"]:
            return "сервис уже сняли со встречи"
        admission = state["admission"]
        if not admission:
            return "во встрече нет нашего места"
        try:
            snapshot = await self.core.request(
                "GET",
                f"/api/v1/rooms/{room_id}",
                credential=admission["credential"],
            )
        except HTTPException as error:
            # Ядро отвечает «нельзя» ровно тогда, когда комнаты или нас в ней больше нет.
            if error.status_code in (403, 404, 410):
                return "комната недоступна нашему пропуску"
            return None
        except Exception:
            # Ядро не ответило вовсе — про комнату мы ничего не знаем, значит это сбой.
            return None
        if snapshot.get("closedAt"):
            return "встреча завершена"
        member = next(
            (
                p
                for p in snapshot["participants"]
                if p["id"] == admission["participantId"]
            ),
            None,
        )
        if member is None or member["status"] in ("LEFT", "EXPIRED", "REMOVED"):
            return "наше место во встрече освободили"
        if not [
            p
            for p in snapshot["participants"]
            if not p.get("service")
            and p["status"] in ("JOINING", "CONNECTED", "RECOVERING")
        ]:
            return "во встрече не осталось людей"
        return None

    async def watch(self, room_id: str, admission: dict, link: "Link"):
        try:
            await self._watch(room_id, admission, link)
        finally:
            self.joining.pop(room_id, None)

    async def _watch(self, room_id: str, admission: dict, link: "Link"):
        while True:
            await asyncio.sleep(WATCH_SECONDS)
            try:
                snapshot = await self.core.request(
                    "GET",
                    f"/api/v1/rooms/{room_id}",
                    credential=admission["credential"],
                )
                member = next(
                    (
                        p
                        for p in snapshot["participants"]
                        if p["id"] == admission["participantId"]
                    ),
                    None,
                )
                if snapshot.get("closedAt") or not member:
                    state = self.store.get(room_id)
                    state["enabled"] = False
                    self.store.save(state)
                    return
                # Встреча переехала на другой узел (`mediaMoves` в снимке вырос): пусть цикл сверит адрес
                # SFU (`follow`), даже если издатель о беде не говорит — ведущий перевёл встречу руками и
                # прежний SFU жив, или узел пропал молча и SDK потерю ещё не признал. Первый снимок —
                # тоже повод: переезд между токеном издателя и этим снимком иначе остался бы незамеченным.
                # Пока счёт переездов прежний, это не стоит ядру ни одного запроса.
                moves = snapshot.get("mediaMoves")
                if isinstance(moves, int) and moves != link.moves:
                    link.moves = moves
                    link.moved = True
                humans = present(
                    snapshot["participants"],
                    admission["participantId"],
                    self.joining[room_id],
                    now(),
                )
                if (
                    member["status"] in ("JOINING", "RECOVERING")
                    and link.publisher.connected
                ):
                    await self.core.request(
                        "POST",
                        f"/api/v1/rooms/{room_id}/commands",
                        {
                            "commandId": str(uuid.uuid4()),
                            "type": "media.restored",
                            "generation": member["generation"],
                        },
                        admission["credential"],
                    )
                state = self.store.get(room_id)
                if humans:
                    state["lastHumanAt"] = now()
                elif now() - state["lastHumanAt"] >= 60000:
                    state["enabled"] = False
                self.store.save(state, changed=False)
            except HTTPException as error:
                if error.status_code in (403, 404, 410):
                    state = self.store.get(room_id)
                    state["enabled"] = False
                    self.store.save(state)
                    return
                # HTTP recovery must not interrupt an otherwise working audio stream.

    async def failed_track(self, room_id: str, track_id: str, message: str):
        """
        Источник трека не отдал звук: трек выпадает из очереди, комната играет следующий, причина —
        в `error` состояния плеера (его показывает панель музыки). Сообщения в чат от бота нет: роль
        службы в ядре команд не имеет (`Permissions.role` → `BOT`).
        """
        async with self.locks[room_id]:
            state = self.store.get(room_id)
            if state["queue"] and state["queue"][0]["id"] == track_id:
                self.counters.skipped += 1
                failed = state["queue"].pop(0)
                state.update(position=0.0, epoch=state["epoch"] + 1, error=message)
                self.store.save(state)
                self.store.prune_files(files_of(failed))

    async def resume(self, room_id: str):
        state = self.store.get(room_id)
        if state["admission"]:
            self.start(room_id)
            return
        state["enabled"] = False
        self.store.save(state)
        try:
            await self.enable(room_id, str(uuid.uuid4()), resumed=True)
        except HTTPException:
            state = self.store.get(room_id)
            state.update(
                enabled=False,
                status="error",
                error="Не удалось восстановить музыкальный сервис. Добавьте его во встречу ещё раз.",
            )
            self.store.save(state)

    async def close(self):
        self.stopping = True
        tasks = list(self.tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(*(filling.close() for filling in list(self.fillings.values())))


class Link:
    """Текущий издатель комнаты: после переподключения объект меняется, ссылка — нет."""

    def __init__(self, publisher: Publisher):
        self.publisher = publisher
        # Счёт переездов встречи из последнего снимка комнаты и просьба сторожа сверить адрес SFU.
        self.moves: int | None = None
        self.moved = False
