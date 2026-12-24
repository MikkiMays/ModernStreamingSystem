"""
Выходы наружу одной площадки: основной и запасные — и какой из них сейчас годится.

ЗАЧЕМ. Площадка судит о нас по адресу. 22.12.2026 YouTube отвечал основному выходу продукта «Sign in to
confirm you're not a bot» на часть роликов — каждый раз, каким клиентом yt-dlp ни спрашивай, — а с другого
адреса отдавал их же. Поэтому у площадки бывает несколько выходов по порядку: `CINEMA_PROXY_<ID>` и за ним
`CINEMA_FALLBACK_PROXY_<ID>` (через запятую). Отказал один — тот же вопрос идёт следующим (`YtDlp.through`).

ПАМЯТЬ. Отказавший выход откладывается на `HOLD` (из-за сети — на `HOLD_NETWORK`, и только когда не вышло
и со второго раза тем же выходом): следующие вопросы сразу идут другим и лишнего отказа не
платят. Срок вышел — снова пробуется основной: он быстрее, а проверка на человека у YouTube не навсегда.
Отложенный не выброшен: когда отказали остальные, спрашивают и его. Отложенный из-за сети возвращает и проба
площадки (`reach.py`); проверку на человека проба не снимает — на пустую страницу YouTube отвечает всем.

СТРАНА. «Недоступно в вашей стране» — свойство ролика, а не выхода: спрашиваем другим, но никого не
откладываем. Запасной выход бывает в другой стране, и там закрыты другие ролики.

ОДИН ОТВЕТ — ОДИН ВЫХОД. Адреса googlevideo привязаны к IP, которому выданы: кусок, спрошенный другим
выходом, получает 403. Поэтому номер выхода едет с разобранным ответом (`EXIT_KEY`), в подписи каждого адреса
потока (`transport/signer.py`) и у звука музыки (`filling.Origin`), а `EXIT` называет его клиенту площадки
(`Net.client_for`). У площадки с одним выходом ничего этого нет: ответы и подписи те же, что были.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from contextvars import ContextVar
from typing import Callable

from fastapi import HTTPException

from .net import NetConfig
from .reach import network

logger = logging.getLogger(__name__)

# Каким выходом идёт нынешняя работа с потоком: ставит её маршрут подписанного адреса или разбор. Пусто —
# выход выбирает память (`Exits.current`): каталог, картинки, проба.
EXIT: ContextVar[int | None] = ContextVar("cinema_exit", default=None)
# Под этим ключом номер выхода лежит в ответе yt-dlp — только у площадки, у которой их несколько.
EXIT_KEY = "cord_exit"

# На сколько отказавший выход откладывается: один лишний отказ (2–3 с) на первый трек за четверть часа.
HOLD = 900.0
# Из-за сети — на минуту: из Москвы не устанавливается 4–8 % соединений с YouTube (замер 24.12.2026), и
# четверть часа чужим выходом за один потерянный пакет — это четверть часа проверок на человека.
HOLD_NETWORK = 60.0
# Дольше этого вопрос к одному выходу — и следующий в этом же вопросе уже не спрашивают: у ждущего кончается
# срок (`facade.CATALOG_DEADLINE`, `sources.RESOLVE_DEADLINE`). Следующий вопрос пойдёт другим выходом сразу.
SPARE_DEADLINE = 20.0

BOT, COUNTRY, NETWORK = "bot", "country", "network"
REASONS = {BOT: "проверка на человека", NETWORK: "до площадки не дойти"}

# Чем площадка отвечает вместо ролика, когда не поверила ни движку без JS, ни клиенту без cookies
# (https://github.com/yt-dlp/yt-dlp/wiki/EJS). Текст приходит от неё самой — апостроф бывает и типографским.
BOT_CHECK = re.compile(r"confirm you[’']re not a bot")
# Ограничение по адресу другими словами: предел запросов и капча вместо ролика.
THROTTLED = re.compile(r"rate-limited by YouTube|HTTP Error 429|requiring a captcha", re.I)
ABROAD = re.compile(r"(?:available|blocked) (?:in|from) your (?:country|location|region)", re.I)
# Голое «Video unavailable» YouTube говорит и про удалённый ролик, и про закрытый в стране выхода — отличить
# нельзя.
UNAVAILABLE = re.compile(r"\bVideo unavailable\s*$")


def elsewhere(error: BaseException) -> str | None:
    """Почему этот отказ стоит переспросить другим выходом; `None` — другой адрес ответа не изменит."""
    if isinstance(error, HTTPException):
        return None
    text = str(error)
    if BOT_CHECK.search(text) or THROTTLED.search(text):
        return BOT
    if ABROAD.search(text) or UNAVAILABLE.search(text):
        return COUNTRY
    return NETWORK if network(error) else None


class Exits:
    """Выходы площадок по настройке и память об отказавших. Спрашивают и цикл событий, и потоки yt-dlp."""

    def __init__(self, config: NetConfig, clock: Callable[[], float] = time.monotonic):
        self.config = config
        self.clock = clock
        # (площадка, номер выхода) → (до какого времени отложен, почему).
        self._held: dict[tuple[str, int], tuple[float, str]] = {}
        self._lock = threading.Lock()

    def proxies(self, provider: str) -> tuple[str | None, ...]:
        """Выходы площадки по порядку; `None` — напрямую."""
        main = self.config.proxy_for(provider)
        return (main, *(spare for spare in self.config.fallbacks_for(provider) if spare != main))

    def many(self, provider: str) -> bool:
        return len(self.proxies(provider)) > 1

    def knows(self, provider: str, exit: int) -> bool:
        return 0 <= exit < len(self.proxies(provider))

    def order(self, provider: str) -> list[int]:
        """В каком порядке спрашивать: сначала не отложенные, как в настройке, потом — чей срок ближе."""
        now = self.clock()
        with self._lock:
            held = {exit: until for (name, exit), (until, _) in self._held.items() if name == provider}
        every = range(len(self.proxies(provider)))
        return sorted(every, key=lambda exit: (max(held.get(exit, now), now), exit))

    def current(self, provider: str) -> int:
        return self.order(provider)[0]

    def hold(self, provider: str, exit: int, why: str) -> None:
        """Выход отказал: отложить. Одна строка в журнал — если из-за этого сменился нынешний."""
        if not self.many(provider):
            return
        before = self.current(provider)
        term = HOLD_NETWORK if why == NETWORK else HOLD
        with self._lock:
            self._held[provider, exit] = (self.clock() + term, why)
        after = self.current(provider)
        if after != before:
            logger.warning(
                "кинозал: площадка %s: выход %d отказал (%s) — идём выходом %d, вернёмся через %.0f мин",
                provider,
                before + 1,
                REASONS.get(why, why),
                after + 1,
                term / 60,
            )

    def release(self, provider: str, exit: int, why: str | None = None) -> None:
        """Выход ответил: снова в строю. `why` — снять, только если отложен по этой причине."""
        with self._lock:
            held = self._held.get((provider, exit))
            if held is not None and why in (None, held[1]):
                del self._held[provider, exit]
