"""Обращения в поддержку — из очереди ядра в Telegram владельца Cord (E13, T36).

Ядро хранит обращение и держит очередь недонесённых (`/internal/support/outbox`); бот её спрашивает,
отправляет каждое обращение готовым текстом в чат владельца и отмечает донесённым. Так обращение не
теряется, если Telegram недоступен или служба перезапускается посреди отправки: не отмеченное уйдёт
на следующем круге. Чат владельца знает ядро (`stream.support.notify-telegram-chat`), токен бота —
только служба.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Awaitable, Callable

log = logging.getLogger(__name__)

# Обращение — редкость; раз в 20 секунд хватает, чтобы владелец узнал почти сразу, и ничего не стоит.
INTERVAL = 20
# Отказ Telegram (чат не найден, бот не в чате) повторять каждые 20 секунд бессмысленно: обращение ждёт
# 5 минут, затем 10, 20, 40 — и дальше не реже раза в час. Ядро не ответило — круг повторяется через 5 минут.
BACKOFF = 300
BACKOFF_MAX = 3600


# Кнопки под обращением в Telegram владельца: статус, которым он ведёт обращение, — тот же, что на
# «Активности» (`/internal/support/{id}/status`, ядро меняет его, только если кнопку нажали в чате
# поддержки). `callback_data` — `support:<номер>:<статус>`, не больше 64 байт у Telegram.
STATUSES = {"open": ("В работу", "в работе"), "done": ("Решено", "решено")}
CALLBACK = re.compile(r"support:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(open|done)")


def keyboard(ticket: str, status: str = "new") -> dict:
    """Кнопки статуса; выбранный отмечен «✓», другой остаётся кнопкой (можно вернуть)."""
    row = [
        {
            "text": ("✓ " if status == key else "") + label,
            "callback_data": f"support:{ticket}:{key}",
        }
        for key, (label, _) in STATUSES.items()
    ]
    return {"inline_keyboard": [row]}


class SupportRelay:
    """Донести очередь обращений владельцу.

    До 05.12.2026 круг шёл по порядку и вставал на первом отказе: одно обращение, которое Telegram не
    принял, навсегда закрывало путь остальным (доставлено 0 из 6). Теперь отказ — дело одного
    обращения: оно ждёт своей отсрочки (`backoff`, по номеру, в памяти объекта), остальные идут.
    Недоступное ядро (очередь не прочитать, отметку не поставить) — по-прежнему исключение наружу.
    """

    def __init__(
        self,
        send: Callable[[str, dict], Awaitable[object]],
        core,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.send = send
        self.core = core
        self.clock = clock
        # Номер обращения → (сколько отказов подряд, когда пробовать снова).
        self.backoff: dict[str, tuple[int, float]] = {}
        # Отправлены, но ядро их не отметило: следующий круг только отмечает, а не шлёт второй раз.
        self.unmarked: set[str] = set()

    async def deliver(self) -> int:
        """Один круг: донести всё, что ждёт и чья отсрочка вышла. Сколько донесено."""
        pending = await self.core.request("GET", "/internal/support/outbox") or []
        # Память — только об обращениях, которые ещё в очереди: ушедшие иначе (отметили на «Активности»)
        # не копятся.
        present = {ticket["id"] for ticket in pending}
        self.backoff = {k: v for k, v in self.backoff.items() if k in present}
        self.unmarked &= present
        done = failed = waiting = 0
        try:
            for ticket in pending:
                number = ticket["id"]
                if number not in self.unmarked:
                    failures, retry_at = self.backoff.get(number, (0, 0.0))
                    if failures and self.clock() < retry_at:
                        waiting += 1
                        continue
                    try:
                        await self.send(
                            "sendMessage",
                            {
                                "chat_id": ticket["chat"],
                                "text": ticket["text"],
                                "disable_web_page_preview": True,
                                "reply_markup": keyboard(number),
                            },
                        )
                    except Exception:
                        # Отказ Telegram и обрыв связи с ним — одинаково дело этого обращения. Счётчик
                        # растёт, пока отсрочка не дошла до часа: дальше расти ему незачем.
                        if not failures or BACKOFF * 2 ** (failures - 1) < BACKOFF_MAX:
                            failures += 1
                        delay = min(BACKOFF * 2 ** (failures - 1), BACKOFF_MAX)
                        self.backoff[number] = (failures, self.clock() + delay)
                        failed += 1
                        continue
                    self.backoff.pop(number, None)
                    self.unmarked.add(number)
                await self.core.request("POST", f"/internal/support/{number}/sent")
                self.unmarked.discard(number)
                done += 1
        finally:
            # Только на круге с новой неудачей (05.12.2026): обращение, которое Telegram не примет никогда,
            # иначе писало бы строку каждые 20 секунд. И даже если круг прервала отметка в ядре.
            # Ни текста отказа (в нём может оказаться адрес с токеном бота), ни текста обращения.
            if failed:
                log.warning(
                    "Обращения в поддержку не донесены: %s (из них ждут отсрочки: %s)",
                    failed + waiting,
                    waiting,
                )
        return done

    async def run(self):
        while True:
            try:
                await self.deliver()
                await asyncio.sleep(INTERVAL)
            except asyncio.CancelledError:
                raise
            except Exception:
                # Отказы Telegram `deliver` держит сам; сюда доходит только ядро: очередь или отметка.
                log.warning("Очередь обращений недоступна, повтор через %s с", BACKOFF)
                await asyncio.sleep(BACKOFF)
