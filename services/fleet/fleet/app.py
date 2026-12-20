"""HTTP пульта: `/api/fleet/*` (§6.5). Служба слушает 127.0.0.1:18200; снаружи — только через шлюз машины пульта на
имени `ADMIN_HOST`, который ставит `X-Real-IP` и срезает `X-Fleet-Agent`."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

import httpx
from fastapi import Depends, FastAPI, Query, Request, Response
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from . import catalog
from .auth import AGENT, OWNER, Actor, Auth
from .core_link import CoreLink
from .errors import (
    AUTH_DISABLED,
    CSRF_REJECTED,
    ENVIRONMENT_MISMATCH,
    FORBIDDEN,
    MACHINE_NO_CORE,
    NOT_FOUND,
    OPERATION_INVALID,
    Problem,
    problem_handler,
)
from .executor import Executor, Jobs, SshExecutor
from .machines import Machine, Machines, parse
from .metrics import Metrics
from .notify import Daily, Telegram
from .fleet_map import FleetMap, environment, environment_state
from .settings import SESSION_LIFETIME, Settings, from_env
from .store import Store

log = logging.getLogger("fleet")
PREFIX = "/api/fleet"
GRAFANA_TTL = 30.0
# Среды пульта (Р-149, 20.12.2026): имена API и подписи переключателя «Прод / Дев».
Env = Literal["product", "dev"]
ENV_TITLES = {"product": "Прод", "dev": "Дев"}


class Login(BaseModel):
    password: str = Field(max_length=200)
    code: str = Field(max_length=12)


class JobRequest(BaseModel):
    kind: str = Field(max_length=40)
    machine: str = Field(max_length=16)
    args: dict[str, Any] = Field(default_factory=dict)
    dryRun: bool = True


class Drain(BaseModel):
    on: bool


class MaintenanceNow(BaseModel):
    graceSeconds: int | None = Field(default=None, ge=0, le=3600)
    endsAt: str | None = Field(default=None, max_length=40)
    reason: str | None = Field(default=None, max_length=200)


class MaintenanceSchedule(BaseModel):
    startsAt: str = Field(max_length=40)
    endsAt: str | None = Field(default=None, max_length=40)
    reason: str | None = Field(default=None, max_length=200)


class MaintenanceExtend(BaseModel):
    endsAt: str = Field(max_length=40)


class CloseRoom(BaseModel):
    blockCreator: bool = False
    term: str | None = Field(default=None, max_length=40)


class Block(BaseModel):
    kind: Literal["ip", "profile"] | None = None
    subject: str | None = Field(default=None, max_length=64, pattern=r"^[A-Za-z0-9_-]*$")
    roomId: str | None = Field(default=None, pattern=r"^[0-9a-f-]{36}$")
    memberId: str | None = Field(default=None, pattern=r"^[0-9a-f-]{36}$")
    term: str | None = Field(default=None, max_length=40)
    reason: str | None = Field(default=None, max_length=200)


class SupportStatus(BaseModel):
    status: Literal["NEW", "OPEN", "WAITING", "DONE", "ARCHIVED"]


class SupportUpdate(BaseModel):
    assignee: str | None = Field(default=None, max_length=40, pattern=r"^[\w@. -]*$")
    priority: Literal["low", "normal", "high", "urgent"] | None = None
    tags: str | None = Field(default=None, max_length=400)


class SupportNote(BaseModel):
    kind: Literal["note", "reply"]
    text: str = Field(min_length=1, max_length=4000)


class NodeAdd(BaseModel):
    form: dict[str, Any]
    dryRun: bool = True


class App:
    """Связка состояния службы: настройки, хранилище, вход, машины, ядра, задачи, метрики."""

    def __init__(
        self,
        settings: Settings,
        store: Store,
        machines: Machines,
        live_executor: Executor | None = None,
        dry_executor: Executor | None = None,
        metrics: Metrics | None = None,
        core_client: httpx.AsyncClient | None = None,
        telegram: Telegram | None = None,
    ) -> None:
        self.settings = settings
        self.store = store
        self.auth = Auth(settings, store)
        self.machines = machines
        self.metrics = metrics or Metrics(settings.metrics_url, settings.alerts_url)
        self.fleet_map = FleetMap(self.metrics)
        self.core_client = core_client
        self.cores: dict[str, CoreLink] = {}
        self.jobs: Jobs | None = None
        self._live, self._dry = live_executor, dry_executor
        # Уведомления владельцу (`notify.py`): итоги дня аналитики продукта и сбой задачи пульта.
        self.telegram = telegram or Telegram(settings.notify_token, settings.notify_chat)
        self.daily = Daily(
            self.telegram,
            self.product_report,
            hour=settings.digest_hour,
            offset_hours=settings.digest_offset,
            marker=settings.data_dir / "digest.day",
            url=f"https://{settings.admin_host}/analytics" if settings.admin_host else "",
        )
        self._tasks: list[asyncio.Task] = []
        self._grafana: tuple[float, bool] | None = None

    async def grafana_ok(self) -> bool:
        """Отвечает ли Grafana пульта (`FLEET_GRAFANA_URL/api/health`); ответ помнится полминуты."""
        url = self.settings.grafana_url
        if not url:
            return False
        cached = self._grafana
        if cached and time.monotonic() - cached[0] < GRAFANA_TTL:
            return cached[1]
        try:
            response = await self.metrics.client.get(url + "/api/health", timeout=2.0)
            ok = response.status_code == 200
        except httpx.HTTPError:
            ok = False
        self._grafana = (time.monotonic(), ok)
        return ok

    def start(self) -> None:
        live = self._live or SshExecutor(known_hosts=str(self.settings.data_dir / "known_hosts"))
        self.jobs = Jobs(self.store, self.settings, live, self._dry, on_finish=self._job_finished)
        self.store.audit_prune()
        if self.daily.enabled:
            self._tasks.append(asyncio.create_task(self.daily.run(), name="fleet-digest"))

    async def close(self) -> None:
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        for link in self.cores.values():
            await link.close()
        await self.metrics.close()
        await self.telegram.close()

    async def product_report(self, section: str, params: dict[str, str]) -> dict[str, Any]:
        """Отчёт аналитики продукта — через админ-API его ядра, тем же путём, что читает пульт."""
        machine = next((m for m in self.machines if m.core and m.core.kind and environment(m) == "product"), None)
        if not machine:
            raise Problem(409, MACHINE_NO_CORE, "У продукта нет ядра с учётными данными пульта")
        return await self.core(machine.id).get("/api/v1/admin/insight/" + section, params)

    def with_core(self) -> list[Machine]:
        """Машины, у ядра которых есть учётные данные пульта, — их ящики и рычаги доступны."""
        return [m for m in self.machines if m.core and m.core.kind]

    def core(self, machine_id: str) -> CoreLink:
        machine = self.machines.get(machine_id)
        link = self.cores.get(machine.id)
        if not link:
            link = self.cores[machine.id] = CoreLink(machine, self.core_client)
        return link

    async def _job_finished(self, job) -> None:
        self.store.audit(
            job.actor,
            f"job.{job.kind}",
            "ok" if job.status == "ok" else "failed",
            target=job.machine,
            args=job.args,
            detail=job.summary,
            job_id=job.id,
        )
        if job.status != "ok" and not job.dry_run:
            # Сбой настоящей задачи — владельцу сразу: в журнал пульта заглядывают не каждый час.
            summary = (job.summary or "").strip()[:200]
            await self.telegram.send(
                f"Пульт: задача «{job.kind}» на машине {job.machine} не удалась." + (f"\n{summary}" if summary else "")
            )
        if job.kind == "status" and job.status == "ok" and not job.dry_run:
            self.store.save_machine_state(job.machine, {"lines": [line["text"] for line in self.store.lines(job.id)]})


def live_totals(views: list[dict[str, Any]]) -> dict[str, Any]:
    """Сводка флота над карточками: встречи, люди, экраны, интеграции, трафик и самая загруженная машина."""

    def total(path: tuple[str, ...]) -> float:
        out = 0.0
        for view in views:
            value: Any = view
            for key in path:
                value = value.get(key) if isinstance(value, dict) else None
            out += value or 0
        return out

    integrations = 0.0
    for view in views:
        integrations += sum(v or 0 for v in ((view.get("core") or {}).get("integrations") or {}).values())
    busiest = max(
        (v for v in views if (v.get("load") or {}).get("cpu") is not None),
        key=lambda v: v["load"]["cpu"],
        default=None,
    )
    return {
        "meetings": total(("core", "live")),
        "waiting": total(("core", "waiting")),
        "humans": total(("core", "connected")),
        "screens": total(("core", "screens")),
        "bots": total(("core", "bots")),
        "integrations": integrations,
        "netInMbps": total(("load", "netInMbps")),
        "netOutMbps": total(("load", "netOutMbps")),
        "busiest": {"machine": busiest["id"], "cpu": busiest["load"]["cpu"]} if busiest else None,
    }


def create_app(state: App | None = None) -> FastAPI:
    if state is None:
        settings = from_env()
        store = Store(settings.data_dir / "fleet.db")
        state = App(settings, store, Machines(parse(settings.machines_source, settings.core_credentials)))

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        state.start()
        try:
            yield
        finally:
            await state.close()

    app = FastAPI(title="Cord fleet", version="1", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.add_exception_handler(Problem, problem_handler)
    app.state.fleet = state
    settings = state.settings

    # ── Вход и доступ ────────────────────────────────────────────────────────────────────────────
    def real_ip(request: Request) -> str | None:
        return request.headers.get("x-real-ip")

    def client_ip(request: Request) -> str:
        return real_ip(request) or (request.client.host if request.client else "127.0.0.1")

    @app.middleware("http")
    async def gate(request: Request, call_next):
        path = request.url.path
        if not path.startswith(PREFIX):
            return PlainTextResponse("", status_code=404)
        if path == PREFIX + "/health":
            return await call_next(request)
        if not settings.enabled:
            return JSONResponse(
                {"status": 404, "code": AUTH_DISABLED, "detail": "Пульт на этом сервере не настроен"}, status_code=404
            )
        ip = real_ip(request)
        if ip is not None and not settings.allows(ip):
            return PlainTextResponse("", status_code=404)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    def actor_of(request: Request) -> Actor | None:
        # R211: сертификат владельца проверен на входе (`edge`), шлюз пульта сказал об этом своим заголовком. Ставит
        # его только блок пульта на своём порту, а пришло через шлюз — значит, есть `X-Real-IP`.
        if (
            settings.edge_cert
            and request.headers.get("x-cord-edge-cert") == "verified"
            and real_ip(request) is not None
        ):
            return Actor(OWNER, None, client_ip(request))
        token = request.cookies.get(settings.cookie_name)
        session = state.auth.session(token)
        if session:
            return Actor(OWNER, session, client_ip(request))
        if state.auth.agent(request.headers.get("x-fleet-agent"), real_ip(request)):
            return Actor(AGENT, None, client_ip(request))
        return None

    def current(request: Request) -> Actor:
        actor = Auth.require(actor_of(request))
        if request.method in ("POST", "PUT", "DELETE", "PATCH") and actor.kind == OWNER:
            if request.headers.get("x-fleet-request") != "1":
                raise Problem(403, CSRF_REJECTED, "Запрос без заголовка пульта отклонён")
            state.auth.check_origin(request.headers.get("origin"), request.headers.get("host"))
        return actor

    def allow(actor: Actor, group: str) -> None:
        if actor.kind == AGENT and not state.auth.agent_may(group):
            raise Problem(403, FORBIDDEN, f"Ключу агента операции группы «{group}» не разрешены")

    def record(actor: Actor, action: str, outcome: str, **fields: Any) -> None:
        state.store.audit(actor.kind, action, outcome, session_id=actor.session_id, ip=actor.ip, **fields)

    # ── Среда, на которой открыт пульт (20.12.2026) ──────────────────────────────────────────────
    # Изменяющий запрос пульта несёт `X-Fleet-Environment` — среду, которую человек видит на экране. Машина другой среды —
    # отказ до ядра и до задачи: вкладка «Дев» не выкатит продукт, даже если в соседней вкладке выбран «Прод». Без
    # заголовка (ключ агента, вкладка до выкатки) — как прежде.
    def chosen_environment(request: Request) -> str | None:
        raw = (request.headers.get("x-fleet-environment") or "").strip()
        if not raw:
            return None
        if raw not in ENV_TITLES:
            raise Problem(400, OPERATION_INVALID, "Среда пульта — product или dev")
        return raw

    def same_environment(actor: Actor, request: Request, machine: Machine) -> None:
        chosen, actual = chosen_environment(request), environment(machine)
        if chosen and chosen != actual:
            detail = (
                f"Машина {machine.id} — в среде «{ENV_TITLES[actual]}», а пульт открыт на «{ENV_TITLES[chosen]}». "
                "Переключите среду и повторите."
            )
            record(actor, "environment.mismatch", "refused", target=machine.id, args={"chosen": chosen, "path": request.url.path}, detail=detail)
            raise Problem(409, ENVIRONMENT_MISMATCH, detail, environment=actual)

    def acting(request: Request, actor: Actor = Depends(current)) -> Actor:
        """Вход рычага над машиной из пути (`/core/{machine}/…`, `/support/{machine}/…`, `/nodes/{machine}/…`)."""
        machine = request.path_params.get("machine")
        if machine:
            same_environment(actor, request, state.machines.get(machine))
        return actor

    def env_members(env: str | None) -> list[Machine] | None:
        return None if env is None else [m for m in state.machines if environment(m) == env]

    def set_cookie(response: Response, token: str) -> None:
        response.set_cookie(
            settings.cookie_name,
            token,
            max_age=SESSION_LIFETIME,
            httponly=True,
            secure=not settings.insecure_dev,
            samesite="strict",
            path="/",
        )

    # ── Служебное ────────────────────────────────────────────────────────────────────────────────
    @app.get(PREFIX + "/health")
    async def health():
        return {"ok": True, "enabled": settings.enabled, "executor": settings.executor, "machines": len(state.machines)}

    @app.post(PREFIX + "/auth/login", status_code=204)
    async def login(body: Login, request: Request, response: Response):
        if request.headers.get("x-fleet-request") != "1":
            raise Problem(403, CSRF_REJECTED, "Запрос без заголовка пульта отклонён")
        state.auth.check_origin(request.headers.get("origin"), request.headers.get("host"))
        token, _ = state.auth.login(body.password, body.code, client_ip(request), request.headers.get("user-agent"))
        set_cookie(response, token)
        response.status_code = 204
        return response

    @app.post(PREFIX + "/auth/logout", status_code=204)
    async def logout(response: Response, actor: Actor = Depends(current)):
        if actor.session:
            state.auth.logout(actor.session)
        response.delete_cookie(settings.cookie_name, path="/")
        response.status_code = 204
        return response

    @app.get(PREFIX + "/auth/me")
    async def me(actor: Actor = Depends(current)):
        session = actor.session
        return {
            "actor": actor.kind,
            "since": session.created_at if session else None,
            "expiresAt": session.created_at + SESSION_LIFETIME if session else None,
            "allowIps": bool(settings.allow_ips),
            "executor": {"mode": settings.executor, "sshMachines": list(settings.ssh_machines)},
            "adminHost": settings.admin_host or None,
            "auth": "edge-cert" if settings.edge_cert else "password",
            "agentOps": list(settings.agent_ops),
            "grafana": await state.grafana_ok(),
        }

    @app.get(PREFIX + "/auth/sessions")
    async def sessions(actor: Actor = Depends(current)):
        allow(actor, "sessions")
        return [
            {
                "id": s.id,
                "ip": s.ip,
                "userAgent": s.user_agent,
                "createdAt": s.created_at,
                "lastSeenAt": s.last_seen_at,
                "current": actor.session is not None and s.id == actor.session.id,
            }
            for s in state.store.sessions()
        ]

    @app.delete(PREFIX + "/auth/sessions", status_code=204)
    async def drop_sessions(response: Response, actor: Actor = Depends(current)):
        if actor.kind != OWNER:
            raise Problem(403, FORBIDDEN, "Сессии гасит только владелец")
        n = state.store.delete_sessions()
        record(actor, "auth.sessions_cleared", "ok", detail=f"{n} сессий")
        response.delete_cookie(settings.cookie_name, path="/")
        response.status_code = 204
        return response

    @app.delete(PREFIX + "/auth/sessions/{id}", status_code=204)
    async def drop_session(id: str, actor: Actor = Depends(current)):
        if actor.kind != OWNER:
            raise Problem(403, FORBIDDEN, "Сессии гасит только владелец")
        if not state.store.delete_session(id):
            raise Problem(404, NOT_FOUND, "Такой сессии нет")
        record(actor, "auth.session_dropped", "ok", target=id)
        return Response(status_code=204)

    # ── Обзор, машины, каталог ───────────────────────────────────────────────────────────────────
    async def safe(coroutine):
        try:
            return {"data": await coroutine, "error": None}
        except Problem as error:
            return {"data": None, "error": error.body()}

    @app.get(PREFIX + "/overview")
    async def overview(actor: Actor = Depends(current)):
        allow(actor, "read")
        machines = []
        metrics = await state.metrics.machines(list(state.machines))
        for machine in state.machines:
            entry: dict[str, Any] = machine.view()
            entry["metrics"] = metrics[machine.id]
            saved = state.store.machine_state(machine.id)
            entry["status"] = {"lines": saved[0].get("lines", []), "updatedAt": saved[1]} if saved else None
            if machine.core and machine.core.kind:
                entry["now"] = await safe(state.core(machine.id).get("/api/v1/admin/now"))
                entry["maintenance"] = await safe(state.core(machine.id).get("/api/v1/admin/maintenance/window"))
            else:
                entry["now"] = entry["maintenance"] = None
            machines.append(entry)
        return {
            "serverTime": int(time.time()),
            "machines": machines,
            "alerts": await state.metrics.alerts(),
            "jobs": [j.view() for j in state.store.jobs(limit=10)],
            "executor": {"mode": settings.executor, "sshMachines": list(settings.ssh_machines)},
        }

    @app.get(PREFIX + "/machines")
    async def machines(actor: Actor = Depends(current)):
        allow(actor, "read")
        return state.machines.views()

    @app.get(PREFIX + "/operations")
    async def operations(actor: Actor = Depends(current)):
        return [op.describe() for op in catalog.OPERATIONS.values()]

    # ── Ядро машины: чтение и рычаги ─────────────────────────────────────────────────────────────
    READS = {
        "now": "/api/v1/admin/now",
        "server": "/api/v1/admin/server",
        "blocks": "/api/v1/admin/blocks",
        "maintenance": "/api/v1/admin/maintenance/window",
        "drain": "/api/v1/admin/maintenance",
        "meetings": "/api/v1/admin/meetings",
        "quality": "/api/v1/admin/quality",
        "audit": "/api/v1/admin/audit",
        # Журнал участников встреч (Р-134): кто, откуда (полный адрес), когда; для встречи или за период.
        "participants": "/api/v1/admin/participants",
        "nodes": "/api/v1/nodes",
    }

    @app.get(PREFIX + "/core/{machine}/{what}")
    async def core_read(machine: str, what: str, request: Request, actor: Actor = Depends(current)):
        allow(actor, "read")
        path = READS.get(what)
        if not path:
            raise Problem(404, NOT_FOUND, f"Ядро не отдаёт «{what}»")
        params = {k: v for k, v in request.query_params.items() if k in ("from", "to", "tz", "group", "code", "outcome", "ip", "room", "cursor", "limit")}
        return await state.core(machine).get(path, params or None)

    # ── Аналитика (R239): отчёты службы `insight` ядра среды ─────────────────────────────────────
    # Пульт не знает, где живёт служба: он называет среду, `fleet` находит её ядро и спрашивает отчёт через
    # админ-API ядра — тем же каналом, что и остальное чтение (contracts/insight-reports.md).
    INSIGHT_SECTION = re.compile(r"[a-z]{1,24}(/[^/?#]{1,160})?")

    @app.get(PREFIX + "/insight/{section:path}")
    async def insight(section: str, request: Request, env: Literal["product", "dev"] = "product", actor: Actor = Depends(current)):
        allow(actor, "read")
        if not INSIGHT_SECTION.fullmatch(section):
            raise Problem(404, NOT_FOUND, f"Нет раздела аналитики «{section}»")
        machine = next((m for m in state.machines if m.core and environment(m) == env), None)
        if not machine:
            raise Problem(409, MACHINE_NO_CORE, "В этой среде нет ядра")
        params = {k: v for k, v in request.query_params.items() if k in ("from", "to", "view", "strict", "compare")}
        # Ключ группы ошибок несёт «~» и точки; остальное в нём кодируется заново — в путь ядра не попадёт ничего лишнего.
        path = "/".join(quote(part, safe="~.-_") for part in section.split("/"))
        return await state.core(machine.id).get("/api/v1/admin/insight/" + path, params or None)

    async def lever(actor: Actor, machine: str, action: str, call, *, target: str | None = None, args: dict[str, Any] | None = None):
        try:
            result = await call
        except Problem as error:
            record(actor, action, "refused" if error.status < 500 else "failed", target=target or machine, args=args, detail=error.detail)
            raise
        record(actor, action, "ok", target=target or machine, args=args)
        return result if result is not None else Response(status_code=204)

    @app.post(PREFIX + "/core/{machine}/maintenance/now")
    async def maintenance_now(machine: str, body: MaintenanceNow, actor: Actor = Depends(acting)):
        allow(actor, "maintenance")
        payload = body.model_dump(exclude_none=True)
        return await lever(actor, machine, "maintenance.now", state.core(machine).post("/api/v1/admin/maintenance/window/now", payload), args=payload)

    @app.post(PREFIX + "/core/{machine}/maintenance/schedule")
    async def maintenance_schedule(machine: str, body: MaintenanceSchedule, actor: Actor = Depends(acting)):
        allow(actor, "maintenance")
        payload = body.model_dump(exclude_none=True)
        return await lever(actor, machine, "maintenance.schedule", state.core(machine).post("/api/v1/admin/maintenance/window/schedule", payload), args=payload)

    @app.post(PREFIX + "/core/{machine}/maintenance/extend")
    async def maintenance_extend(machine: str, body: MaintenanceExtend, actor: Actor = Depends(acting)):
        allow(actor, "maintenance")
        payload = body.model_dump()
        return await lever(actor, machine, "maintenance.extend", state.core(machine).post("/api/v1/admin/maintenance/window/extend", payload), args=payload)

    @app.delete(PREFIX + "/core/{machine}/maintenance")
    async def maintenance_finish(machine: str, actor: Actor = Depends(acting)):
        allow(actor, "maintenance")
        return await lever(actor, machine, "maintenance.finish", state.core(machine).delete("/api/v1/admin/maintenance/window"))

    @app.post(PREFIX + "/core/{machine}/drain")
    async def drain(machine: str, body: Drain, actor: Actor = Depends(acting)):
        allow(actor, "drain")
        return await lever(actor, machine, "drain.on" if body.on else "drain.off", state.core(machine).post("/api/v1/admin/maintenance", {"on": body.on}), args={"on": body.on})

    @app.post(PREFIX + "/core/{machine}/rooms/{room}/close")
    async def close_room(machine: str, room: str, body: CloseRoom, actor: Actor = Depends(acting)):
        allow(actor, "abuse")
        if len(room) != 36:
            raise Problem(400, NOT_FOUND, "Код встречи — UUID")
        payload = body.model_dump(exclude_none=True)
        return await lever(actor, machine, "room.close", state.core(machine).post(f"/api/v1/admin/rooms/{room}/close", payload), target=f"{machine}:{room}", args=payload)

    @app.post(PREFIX + "/core/{machine}/blocks")
    async def add_block(machine: str, body: Block, actor: Actor = Depends(acting)):
        allow(actor, "abuse")
        payload = body.model_dump(exclude_none=True)
        return await lever(actor, machine, "block.add", state.core(machine).post("/api/v1/admin/blocks", payload), args=payload)

    @app.delete(PREFIX + "/core/{machine}/blocks/{id}")
    async def lift_block(machine: str, id: str, actor: Actor = Depends(acting)):
        allow(actor, "abuse")
        if len(id) > 64:
            raise Problem(400, NOT_FOUND, "Код блока слишком длинный")
        return await lever(actor, machine, "block.lift", state.core(machine).delete(f"/api/v1/admin/blocks/{id}"), target=f"{machine}:{id}")

    @app.delete(PREFIX + "/core/{machine}/shield")
    async def clear_shield(machine: str, actor: Actor = Depends(acting)):
        allow(actor, "abuse")
        return await lever(actor, machine, "shield.clear", state.core(machine).delete("/api/v1/admin/shield"))

    # ── Флот — live (R209) ───────────────────────────────────────────────────────────────────────
    @app.get(PREFIX + "/live")
    async def live(actor: Actor = Depends(current)):
        """Живой снимок флота раз в 5 с: ряды VictoriaMetrics по машинам и встречи каждого ядра."""
        allow(actor, "read")
        machines = list(state.machines)
        cores = state.with_core()
        snapshot, *nows = await asyncio.gather(
            state.metrics.live(machines), *(safe(state.core(m.id).get("/api/v1/admin/now")) for m in cores)
        )
        now_by_id = {m.id: box for m, box in zip(cores, nows)}
        views = []
        for machine in machines:
            view = {**machine.view(), **snapshot["machines"][machine.id]}
            view["now"] = now_by_id.get(machine.id)
            views.append(view)
        # Сводка по средам (Р-149): продукт и стенд не складываются — переключатель «Прод / Дев» берёт свою.
        by_env = {env: live_totals([v for v in views if v["environment"] == env]) for env in ("product", "dev")}
        return {
            "serverTime": int(time.time()),
            "error": snapshot["error"],
            "machines": views,
            "totals": live_totals(views),
            "totalsByEnvironment": by_env,
        }

    @app.get(PREFIX + "/environments")
    async def environments(actor: Actor = Depends(current)):
        """Среды пульта: продукт и стенд — их машины и ядро (машина с ядром и учётными данными пульта)."""
        allow(actor, "read")
        out = []
        for env, title in (("product", "Прод"), ("dev", "Дев")):
            members = [m for m in state.machines if environment(m) == env]
            core = next((m.id for m in members if m.core and m.core.kind), None)
            out.append({"id": env, "title": title, "machines": [m.id for m in members], "core": core})
        return {"environments": out}

    @app.get(PREFIX + "/live/history")
    async def live_history(minutes: int = Query(default=30, ge=5, le=360), actor: Actor = Depends(current)):
        allow(actor, "read")
        return await state.metrics.history(list(state.machines), minutes)

    # ── Состояние среды и карта флота (R240, admin-console-v2.md §4–§5) ──────────────────────────
    @app.get(PREFIX + "/state")
    async def environment_states(actor: Actor = Depends(current)):
        """Одно состояние на среду — «всё работает», «внимание», «сбой» — с причиной (Р-150)."""
        allow(actor, "read")
        machines = list(state.machines)
        cores = state.with_core()
        snapshot, alerts, *nows = await asyncio.gather(
            state.metrics.live(machines),
            state.metrics.alerts(),
            *(safe(state.core(m.id).get("/api/v1/admin/now")) for m in cores),
        )
        boxes = {m.id: box for m, box in zip(cores, nows)}
        return {
            "serverTime": int(time.time()),
            "environments": environment_state(machines, snapshot, alerts, boxes),
            "monitoring": {"error": snapshot["error"], "alerts": alerts["error"]},
        }

    @app.get(PREFIX + "/map")
    async def fleet_map(actor: Actor = Depends(current)):
        """Все машины и все их контейнеры одним ответом — карта главного экрана (Р-148)."""
        allow(actor, "read")
        return await state.fleet_map.snapshot(list(state.machines))

    @app.get(PREFIX + "/map/history")
    async def fleet_map_history(
        machine: str = Query(max_length=16),
        container: str | None = Query(default=None, max_length=128),
        minutes: int = Query(default=30, ge=5, le=360),
        actor: Actor = Depends(current),
    ):
        allow(actor, "read")
        try:
            return await state.fleet_map.history(state.machines.get(machine), container, minutes)
        except ValueError:
            raise Problem(400, OPERATION_INVALID, "Имя контейнера — латиница, цифры, точка, дефис и подчёркивание") from None

    # ── Обращения всей системы (R215) ────────────────────────────────────────────────────────────
    SUPPORT_FILTERS = ("status", "topic", "q", "assignee", "priority", "overdue", "sort", "before", "limit")
    PRIORITY_RANK = {"urgent": 0, "high": 1, "normal": 2, "low": 3}

    def support_cores(machine: str | None, env: str | None = None) -> list[Machine]:
        cores = state.with_core()
        if machine:
            found = state.machines.get(machine)
            if env and environment(found) != env:
                raise Problem(409, ENVIRONMENT_MISMATCH, f"Машина {machine} — не в среде «{ENV_TITLES[env]}»")
            if found not in cores:
                raise Problem(409, MACHINE_NO_CORE, f"У машины {machine} нет ядра с учётными данными пульта")
            return [found]
        return [m for m in cores if env is None or environment(m) == env]

    def tag(machine: Machine, item: dict[str, Any]) -> dict[str, Any]:
        return {**item, "machine": machine.id, "machineTitle": machine.title or machine.id, "product": machine.product or None}

    def ticket_id(id: str) -> str:
        if len(id) != 36 or any(c not in "0123456789abcdef-" for c in id):
            raise Problem(400, NOT_FOUND, "Номер обращения — UUID")
        return id

    @app.get(PREFIX + "/support")
    async def support_inbox(
        request: Request,
        machine: str | None = Query(default=None, max_length=16),
        env: Env | None = None,
        actor: Actor = Depends(current),
    ):
        """Ящик всей системы (или среды `env`): ядро каждой машины спрашивается с теми же фильтрами, ответы склеиваются."""
        allow(actor, "read")
        params = {k: v for k, v in request.query_params.items() if k in SUPPORT_FILTERS}
        try:
            limit = max(1, min(int(params.get("limit") or 50), 200))
        except ValueError:
            raise Problem(400, OPERATION_INVALID, "limit — число") from None
        if "limit" in params:
            params["limit"] = str(limit)
        cores = support_cores(machine, env)
        boxes = await asyncio.gather(*(safe(state.core(m.id).get("/api/v1/admin/support", params)) for m in cores))
        tickets: list[dict[str, Any]] = []
        errors = []
        # «Ещё» есть, если хоть одно ядро отдало полную страницу: склейка могла уместиться в `limit`, а у
        # этого ядра остались старые обращения.
        full = False
        for m, box in zip(cores, boxes):
            if box["error"]:
                errors.append({"machine": m.id, **box["error"]})
            else:
                items = box["data"] or []
                full = full or len(items) >= limit
                tickets.extend(tag(m, item) for item in items)
        sort = params.get("sort", "NEW")
        if sort == "OLD":
            tickets.sort(key=lambda t: (t.get("createdAt") or 0, t["id"]))
        elif sort == "PRIORITY":
            tickets.sort(key=lambda t: (PRIORITY_RANK.get(t.get("priority"), 2), t.get("createdAt") or 0, t["id"]))
        else:
            tickets.sort(key=lambda t: (-(t.get("createdAt") or 0), t["id"]))
        members = env_members(env)
        pool = list(state.machines) if members is None else members
        skipped = [m.id for m in pool if m.core and not m.core.kind] if not machine else []
        return {"tickets": tickets[:limit], "more": full or len(tickets) > limit, "errors": errors, "skipped": skipped}

    COUNT_KEYS = ("fresh", "open", "waiting", "done", "archived", "breached", "unassigned")

    @app.get(PREFIX + "/support/counts")
    async def support_counts(env: Env | None = None, actor: Actor = Depends(current)):
        allow(actor, "read")
        cores = support_cores(None, env)
        boxes = await asyncio.gather(*(safe(state.core(m.id).get("/api/v1/admin/support/counts")) for m in cores))
        total = dict.fromkeys(COUNT_KEYS, 0)
        machines: dict[str, Any] = {}
        for m, box in zip(cores, boxes):
            machines[m.id] = box
            for key in COUNT_KEYS:
                total[key] += int((box["data"] or {}).get(key) or 0)
        return {"total": total, "machines": machines}

    @app.get(PREFIX + "/support/stats")
    async def support_stats(days: int = Query(default=30, ge=1, le=365), env: Env | None = None, actor: Actor = Depends(current)):
        allow(actor, "read")
        cores = support_cores(None, env)
        boxes = await asyncio.gather(*(safe(state.core(m.id).get("/api/v1/admin/support/stats", {"days": days})) for m in cores))
        return {"days": days, "machines": {m.id: box for m, box in zip(cores, boxes)}}

    @app.get(PREFIX + "/support/{machine}/{id}")
    async def support_ticket(machine: str, id: str, actor: Actor = Depends(current)):
        allow(actor, "read")
        m = support_cores(machine)[0]
        data = await state.core(m.id).get(f"/api/v1/admin/support/{ticket_id(id)}")
        return {"ticket": tag(m, data["ticket"]), "notes": data.get("notes", [])}

    def as_actor(actor: Actor) -> dict[str, str]:
        return {"X-Cord-Admin-Actor": "agent" if actor.kind == AGENT else "owner"}

    @app.put(PREFIX + "/support/{machine}/{id}/status")
    async def support_status(machine: str, id: str, body: SupportStatus, actor: Actor = Depends(acting)):
        allow(actor, "support")
        m = support_cores(machine)[0]
        call = state.core(m.id).put(f"/api/v1/admin/support/{ticket_id(id)}/status", body.model_dump(), headers=as_actor(actor))
        return await lever(actor, m.id, "support.status", call, target=f"{m.id}:{id}", args=body.model_dump())

    @app.put(PREFIX + "/support/{machine}/{id}")
    async def support_update(machine: str, id: str, body: SupportUpdate, actor: Actor = Depends(acting)):
        allow(actor, "support")
        m = support_cores(machine)[0]
        payload = body.model_dump(exclude_none=True)
        if not payload:
            raise Problem(400, OPERATION_INVALID, "Нечего менять")
        call = state.core(m.id).put(f"/api/v1/admin/support/{ticket_id(id)}", payload, headers=as_actor(actor))
        return await lever(actor, m.id, "support.update", call, target=f"{m.id}:{id}", args=payload)

    @app.post(PREFIX + "/support/{machine}/{id}/notes")
    async def support_note(machine: str, id: str, body: SupportNote, actor: Actor = Depends(acting)):
        allow(actor, "support")
        m = support_cores(machine)[0]
        call = state.core(m.id).post(f"/api/v1/admin/support/{ticket_id(id)}/notes", body.model_dump(), headers=as_actor(actor))
        # Текст заметки в журнал пульта не идёт: в ответе человеку бывает его контакт.
        return await lever(actor, m.id, "support.note", call, target=f"{m.id}:{id}", args={"kind": body.kind})

    # ── Узлы ─────────────────────────────────────────────────────────────────────────────────────
    def read_registry(machine: Machine) -> tuple[dict[str, Any] | None, str | None]:
        if not machine.registry:
            return None, "Реестр этой машины пульт напрямую не читает — только через задачу status по SSH"
        try:
            return json.loads(Path(machine.registry).read_text(encoding="utf-8")), None
        except FileNotFoundError:
            return None, f"Файла реестра {machine.registry} нет"
        except (OSError, ValueError) as error:
            return None, f"Реестр не прочитан: {error.__class__.__name__}"

    @app.get(PREFIX + "/nodes/{machine}")
    async def nodes(machine: str, actor: Actor = Depends(current)):
        allow(actor, "read")
        m = state.machines.get(machine)
        registry, error = read_registry(m)
        levels = await safe(state.core(machine).get("/api/v1/nodes")) if m.core and m.core.kind else {"data": None, "error": None}
        return {"registry": registry, "registryError": error, "levels": levels}

    NODE_ACTIONS = {"drain": "node.drain", "undrain": "node.undrain", "check": "node.check", "deploy": "node.deploy", "update": "node.update", "remove": "node.remove", "logs": "node.logs"}

    @app.post(PREFIX + "/nodes/{machine}/add")
    async def node_add(machine: str, body: NodeAdd, actor: Actor = Depends(acting)):
        allow(actor, "nodes")
        m = state.machines.get(machine)
        fields = catalog.node_add_args(body.form)
        registry, _ = read_registry(m)
        if registry and any(n.get("id") == fields["id"] for n in registry.get("nodes", [])):
            raise Problem(409, OPERATION_INVALID, f"Узел {fields['id']} уже есть в реестре {machine}")
        steps = catalog.plan("node.add", m, body.form)
        result: dict[str, Any] = {
            "fields": fields,
            "dns": catalog.node_add_dns(fields),
            "plan": [catalog.shell_words(step) for step in steps],
            "installDir": m.install_dir,
            "job": None,
        }
        if not body.dryRun:
            assert state.jobs
            job = state.jobs.start("node.add", m, body.form, actor.kind, False)
            record(actor, "job.start", "ok", target=machine, args={"kind": "node.add", "node": fields["id"]}, job_id=job.id)
            result["job"] = job.view()
        return result

    @app.post(PREFIX + "/nodes/{machine}/{node}/{action}")
    async def node_action(machine: str, node: str, action: str, request: Request, actor: Actor = Depends(acting)):
        kind = NODE_ACTIONS.get(action)
        if not kind:
            raise Problem(404, NOT_FOUND, f"Действия «{action}» у узла нет")
        operation = catalog.operation(kind)
        allow(actor, operation.group)
        raw = await request.body()
        body = json.loads(raw) if raw else {}
        if not isinstance(body, dict):
            raise Problem(400, OPERATION_INVALID, "Тело запроса — объект")
        args = {**(body.get("args") or {}), "node": node}
        dry_run = bool(body.get("dryRun", True))
        return start_job(actor, kind, machine, args, dry_run)

    # ── Задачи ───────────────────────────────────────────────────────────────────────────────────
    def start_job(actor: Actor, kind: str, machine_id: str, args: dict[str, Any], dry_run: bool) -> dict[str, Any]:
        assert state.jobs
        machine = state.machines.get(machine_id)
        try:
            job = state.jobs.start(kind, machine, args, actor.kind, dry_run)
        except Problem as error:
            record(actor, "job.start", "refused", target=machine_id, args={"kind": kind, **args}, detail=error.detail)
            raise
        record(actor, "job.start", "ok", target=machine_id, args={"kind": kind, "dryRun": dry_run, **args}, job_id=job.id)
        return job.view()

    @app.post(PREFIX + "/jobs")
    async def create_job(body: JobRequest, request: Request, actor: Actor = Depends(current)):
        allow(actor, catalog.operation(body.kind).group)
        same_environment(actor, request, state.machines.get(body.machine))
        return start_job(actor, body.kind, body.machine, body.args, body.dryRun)

    @app.get(PREFIX + "/jobs")
    async def list_jobs(
        machine: str | None = Query(default=None, max_length=16),
        kind: str | None = Query(default=None, max_length=40),
        env: Env | None = None,
        limit: int = Query(default=50, ge=1, le=500),
        actor: Actor = Depends(current),
    ):
        allow(actor, "read")
        members = env_members(env)
        machines = None if members is None else [m.id for m in members]
        return [j.view() for j in state.store.jobs(machine=machine, machines=machines, kind=kind, limit=limit)]

    @app.get(PREFIX + "/jobs/{id}")
    async def job(id: str, after: int = Query(default=0, ge=0), actor: Actor = Depends(current)):
        allow(actor, "read")
        found = state.store.job(id)
        if not found:
            raise Problem(404, NOT_FOUND, "Такой задачи нет")
        return {"job": found.view(), "lines": state.store.lines(id, after)}

    @app.post(PREFIX + "/jobs/{id}/cancel", status_code=204)
    async def cancel_job(id: str, request: Request, actor: Actor = Depends(current)):
        assert state.jobs
        found = state.store.job(id)
        if found and any(m.id == found.machine for m in state.machines):
            same_environment(actor, request, state.machines.get(found.machine))
        job = state.jobs.cancel(id)
        record(actor, "job.cancel", "ok", target=job.machine, job_id=id)
        return Response(status_code=204)

    # ── Метрики и журнал ─────────────────────────────────────────────────────────────────────────
    @app.get(PREFIX + "/metrics/machines")
    async def metrics_machines(actor: Actor = Depends(current)):
        allow(actor, "read")
        return await state.metrics.machines(list(state.machines))

    @app.get(PREFIX + "/metrics/alerts")
    async def metrics_alerts(actor: Actor = Depends(current)):
        allow(actor, "read")
        return await state.metrics.alerts()

    @app.get(PREFIX + "/audit")
    async def audit(
        since: int | None = Query(default=None, alias="from"),
        until: int | None = Query(default=None, alias="to"),
        actor_filter: str | None = Query(default=None, alias="actor", max_length=10),
        action: str | None = Query(default=None, max_length=40),
        outcome: str | None = Query(default=None, max_length=10),
        cursor: int | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=1000),
        actor: Actor = Depends(current),
    ):
        allow(actor, "read")
        return state.store.audit_query(since=since, until=until, actor=actor_filter, action=action, outcome=outcome, cursor=cursor, limit=limit)

    @app.get(PREFIX + "/audit/export")
    async def audit_export(
        since: int | None = Query(default=None, alias="from"),
        until: int | None = Query(default=None, alias="to"),
        actor: Actor = Depends(current),
    ):
        allow(actor, "read")
        rows = state.store.audit_query(since=since, until=until, limit=1000)
        record(actor, "audit.export", "ok", detail=f"{len(rows)} строк")
        body = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in reversed(rows))
        return PlainTextResponse(body, media_type="application/x-ndjson", headers={"Content-Disposition": "attachment; filename=fleet-audit.jsonl"})

    return app


def main() -> None:  # pragma: no cover — запуск контейнера
    import uvicorn

    host, _, port = os.environ.get("FLEET_LISTEN", "127.0.0.1:18200").rpartition(":")
    uvicorn.run(create_app(), host=host or "127.0.0.1", port=int(port), log_level="warning", access_log=False)


if __name__ == "__main__":  # pragma: no cover
    main()
