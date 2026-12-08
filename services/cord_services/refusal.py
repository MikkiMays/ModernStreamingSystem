"""Отказ службы со стабильным кодом — общий для музыки, Яндекса и кинозала."""

from __future__ import annotations

from typing import Any, Mapping

from fastapi import HTTPException


class Refusal(HTTPException):
    """
    Отказ со стабильным кодом: `{"code": …, "detail": …}`, как у ядра (RFC 7807, E14).

    Коды службы попадают в `contracts/errors.json` тем же сборщиком, что и коды ядра
    (`scripts/errors_registry.py` ищет `Refusal(статус, "КОД", "текст")`), поэтому текст — одна
    строка-литерал прямо в вызове.

    `extra` — значения рядом с кодом, которые клиенту нужны не словами (кинозал: `provider`, чтобы
    назвать площадку на языке человека); `headers` — заголовки ответа (`Retry-After`).
    """

    def __init__(
        self,
        status: int,
        code: str,
        detail: str,
        *,
        headers: Mapping[str, str] | None = None,
        extra: Mapping[str, Any] | None = None,
    ):
        super().__init__(status, detail, headers=dict(headers) if headers else None)
        self.code = code
        self.extra = dict(extra or {})
