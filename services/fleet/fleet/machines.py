"""Машины флота (§6.1): кто есть, какую роль играет, где у неё установка и как к ней ходить.

Источник — `FLEET_MACHINES`: JSON прямо в переменной или путь к файлу. Учётные данные ядра машины — не в
JSON, а в `FLEET_CORE_<ID>` (`password:…` для стенда, `key:…` для продукта — Р-115), чтобы список машин
можно было показывать и хранить, не раскрывая секретов.

    [{"id": "main", "role": "product-core", "host": "127.0.0.1", "installDir": "/opt/ModernStreamingSystem",
      "core": {"url": "http://127.0.0.1:8080"}, "nodeId": "main", "product": "cord.online",
      "registry": "/nodes/registry.json"},
     {"id": "msk", "role": "media-node", "host": "203.0.113.20", "ssh": "root@203.0.113.20",
      "sshKey": "/keys/cord_core", "installDir": "/opt/cord/node", "nodeId": "msk"}]

С 06.12.2026 пульт живёт на машине ядра продукта: её ядро — прямо на 127.0.0.1:8080 (`key:` — тот же `FLEET_KEY`,
что в `.env` продукта), без туннеля. С переезда ядра в Москву (20.12.2026) ядро — за SSH-туннелем машины пульта на
другом адресе петли (`http://127.0.0.12:8080`, `infra/hub/core-tunnel.sh`). Адрес ядра — только петля: по разбору
адреса, а не по началу строки (`http://127.0.0.1.example.org` прежде проходил). Настоящие адреса машин — только в
`.local/fleet.env`, не в репозитории.
"""

from __future__ import annotations

import ipaddress
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .errors import MACHINE_UNKNOWN, Problem

ID = re.compile(r"^[a-z][a-z0-9-]{0,15}$")
ROLES = ("dev+admin", "product-core", "media-node")
# Среды (20.12.2026: продукт `cord.online` на `cord-ru`, стенд `callcord.ru` на машине пульта). Поле `env` машины —
# явная среда; без него — по роли, как прежде: `dev+admin` — стенд, остальное — продукт.
ENVS = ("prod", "dev")


def _loopback_http(url: str) -> bool:
    """`http://` на адрес петли (`127.0.0.0/8`, `::1`) или `localhost` — по разбору адреса, с портом или без."""
    try:
        parts = urlsplit(url)
        _ = parts.port  # неверный порт — ValueError
    except ValueError:
        return False
    host = parts.hostname or ""
    if parts.scheme != "http" or parts.username is not None or parts.password is not None:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


@dataclass(frozen=True)
class Core:
    url: str
    credential: str = ""  # `password:<…>` или `key:<…>`; пусто — ядро только показывается как адрес

    @property
    def kind(self) -> str:
        return self.credential.split(":", 1)[0] if ":" in self.credential else ""

    @property
    def secret(self) -> str:
        return self.credential.split(":", 1)[1] if ":" in self.credential else ""


@dataclass(frozen=True)
class Machine:
    id: str
    role: str
    host: str
    install_dir: str
    ssh: str = ""
    ssh_key: str = ""
    node_id: str = ""
    product: str = ""
    core: Core | None = None
    registry: str = ""  # путь к registry.json этой машины, если он читается с A напрямую
    title: str = ""
    metrics: dict[str, str] = field(default_factory=dict)  # метки рядов VictoriaMetrics: {"job": "node"} или {"machine": "fra"}
    # Метки по видам источников («Флот — live», Р-125), если соглашение `kind_selector` не подходит:
    # {"containers": {"job": "cadvisor"}, "core": {"job": "core"}, "sfu": {"job": "livekit"}}.
    metrics_kinds: dict[str, dict[str, str]] = field(default_factory=dict)
    # Явная среда (`"env": "prod"|"dev"` в `FLEET_MACHINES`); пусто — по роли.
    env_name: str = ""

    @property
    def env(self) -> str:
        """Среда машины (`prod`|`dev`) — и для скриптов установки (`active-meetings.sh --env`): явная или по роли."""
        return self.env_name or ("dev" if self.role == "dev+admin" else "prod")

    @property
    def local(self) -> bool:
        return self.host in ("127.0.0.1", "localhost") or not self.ssh

    def view(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title or self.id,
            "role": self.role,
            "host": self.host,
            "installDir": self.install_dir,
            "ssh": bool(self.ssh),
            "nodeId": self.node_id or None,
            "product": self.product or None,
            "core": {"url": self.core.url, "credential": self.core.kind or None} if self.core else None,
            # Имена сред API пульта — `product` и `dev` (Р-149, `fleet_map.environment`).
            "environment": "dev" if self.env == "dev" else "product",
        }


def parse(source: str, credentials: dict[str, str]) -> list[Machine]:
    if not source:
        return []
    text = source
    if not source.lstrip().startswith("["):
        path = Path(source)
        if not path.exists():
            return []
        text = path.read_text(encoding="utf-8")
    raw = json.loads(text)
    if not isinstance(raw, list):
        raise ValueError("FLEET_MACHINES: ожидается список машин")
    machines: list[Machine] = []
    for item in raw:
        id = str(item.get("id", ""))
        if not ID.match(id):
            raise ValueError(f"FLEET_MACHINES: имя машины {id!r} — строчные латинские буквы, цифры и дефис")
        if any(m.id == id for m in machines):
            raise ValueError(f"FLEET_MACHINES: машина {id} дважды")
        role = item.get("role", "")
        if role not in ROLES:
            raise ValueError(f"FLEET_MACHINES: роль {role!r} у {id}; ожидается одна из {', '.join(ROLES)}")
        env_name = str(item.get("env", "") or "")
        if env_name and env_name not in ENVS:
            raise ValueError(f"FLEET_MACHINES: среда {env_name!r} у {id}; ожидается одна из {', '.join(ENVS)}")
        core_raw = item.get("core")
        core = None
        if core_raw:
            url = str(core_raw.get("url", "")).rstrip("/")
            if not _loopback_http(url):
                raise ValueError(f"FLEET_MACHINES: ядро {id} — только локальный адрес (туннель или магистраль), не {url}")
            core = Core(url, credentials.get(id.replace("-", "_"), ""))
        machines.append(
            Machine(
                id=id,
                role=role,
                host=str(item.get("host", "")),
                install_dir=str(item.get("installDir", "")),
                ssh=str(item.get("ssh", "")),
                ssh_key=str(item.get("sshKey", "")),
                node_id=str(item.get("nodeId", "")),
                product=str(item.get("product", "")),
                core=core,
                registry=str(item.get("registry", "")),
                title=str(item.get("title", "")),
                metrics={str(k): str(v) for k, v in (item.get("metrics") or {}).items()},
                metrics_kinds={
                    str(kind): {str(k): str(v) for k, v in (labels or {}).items()}
                    for kind, labels in (item.get("metricsKinds") or {}).items()
                },
                env_name=env_name,
            )
        )
    return machines


class Machines:
    def __init__(self, machines: list[Machine]) -> None:
        self._by_id = {m.id: m for m in machines}

    def __iter__(self):
        return iter(self._by_id.values())

    def __len__(self) -> int:
        return len(self._by_id)

    def get(self, id: str) -> Machine:
        machine = self._by_id.get(id)
        if not machine:
            raise Problem(404, MACHINE_UNKNOWN, f"Машины {id} нет в списке пульта")
        return machine

    def views(self) -> list[dict[str, Any]]:
        return [m.view() for m in self._by_id.values()]
