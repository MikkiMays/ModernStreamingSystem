"""Пульт после переезда на машину ядра продукта (06.12.2026): флот из двух машин — `main` (ядро продукта и пульт,
`127.0.0.1`) и `msk` (медиаузел по ssh). Каждая проверка — дефект, найденный при переносе."""

import asyncio
import json
import unittest

import httpx

from fleet import catalog
from fleet.fleet_map import FleetMap, environment_state
from fleet.machines import parse
from fleet.metrics import GROUP, LIVE, Metrics, machine_label
from fleet.settings import Settings, from_env

from .test_api import PASSWORD, READ, SECRET, build, login
from fleet.auth import hash_password

MACHINES = parse(
    json.dumps(
        [
            {"id": "main", "role": "product-core", "host": "127.0.0.1", "installDir": "/opt/ModernStreamingSystem", "core": {"url": "http://127.0.0.1:8080"}, "nodeId": "main", "product": "cord.online", "metrics": {"machine": "main"}},
            {"id": "msk", "role": "media-node", "host": "198.51.100.20", "ssh": "root@198.51.100.20", "sshKey": "/keys/k", "installDir": "/opt/cord/node", "nodeId": "msk", "metrics": {"machine": "msk"}},
        ]
    ),
    {"main": "key:product-key"},
)
MAIN, MSK = MACHINES

# Цели этой машины в `infra/monitoring/scrape.yml`: до переезда помечены `machine: a` (прежняя машина пульта).
STALE_LOCAL = {"job": "node", "machine": "a", "kind": "local"}
LOCAL = {"job": "node", "machine": "main", "kind": "local"}
MSK_NODE = {"job": "nodes", "machine": "msk", "kind": "node", "role": "media"}
# Цели магистрали (R195, `scrape-nodes/msk.json`): метки `node` и `role`, без `machine` и `kind`.
BACKBONE_NODE = {"job": "nodes", "node": "msk", "role": "node"}


def vector(*rows):
    return {"status": "success", "data": {"resultType": "vector", "result": [{"metric": m, "value": [1, str(v)]} for m, v in rows]}}


class FakeVictoria:
    def __init__(self, local):
        q = lambda name: LIVE[name][1].format(g=GROUP)  # noqa: E731
        self.answers = {
            q("up"): vector((local, 1), ({**local, "job": "cadvisor"}, 0), (MSK_NODE, 1), (BACKBONE_NODE, 1)),
            q("cores"): vector((local, 16), (MSK_NODE, 2), (BACKBONE_NODE, 2)),
            q("memTotalBytes"): vector((local, 64e9), (MSK_NODE, 4e9), (BACKBONE_NODE, 4e9)),
            q("memAvailableBytes"): vector((local, 48e9), (MSK_NODE, 3e9), (BACKBONE_NODE, 3e9)),
            q("diskTotalBytes"): vector((local, 400e9), (MSK_NODE, 40e9)),
            q("diskFreeBytes"): vector((local, 300e9), (MSK_NODE, 12e9)),
            q("cpu"): vector((BACKBONE_NODE, 0.9), (local, 0.1), (MSK_NODE, 0.03)),
            q("netOutMbps"): vector((local, 20), (MSK_NODE, 1)),
        }

    def handler(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=self.answers.get(request.url.params.get("query", ""), vector()))


def snapshot(local):
    metrics = Metrics("http://vm", "", client=httpx.AsyncClient(transport=httpx.MockTransport(FakeVictoria(local).handler)))
    return asyncio.run(metrics.live(list(MACHINES)))


class MainMetricsTest(unittest.TestCase):
    """Жалоба 1: «метрики с немецкого сервера не идут» — у `main` пусто, хотя node-exporter этой машины отвечает."""

    def check(self, local):
        data = snapshot(local)
        main, msk = data["machines"]["main"], data["machines"]["msk"]
        self.assertTrue(main["sources"]["node"])
        self.assertEqual(main["hardware"]["cores"], 16)
        self.assertEqual(main["load"]["cpu"], 0.1)
        self.assertEqual(main["load"]["memUsed"], 0.25)
        self.assertEqual(main["load"]["diskUsed"], 0.25)
        self.assertEqual(main["load"]["netOutMbps"], 20)
        # Ряды магистрали msk (без `machine`) — не ряды машины пульта.
        self.assertEqual(msk["hardware"]["cores"], 2)
        self.assertEqual(msk["load"]["cpu"], 0.03)

    def test_local_targets_belong_to_the_panel_machine_whatever_their_machine_label(self):
        self.check(STALE_LOCAL)

    def test_local_targets_labelled_main(self):
        self.check(LOCAL)

    def test_a_tunnel_target_without_machine_label_is_nobodys(self):
        self.assertNotEqual(machine_label(BACKBONE_NODE), "@local")
        self.assertEqual(machine_label(STALE_LOCAL), "@local")

    def test_no_machine_named_a_in_texts(self):
        data = asyncio.run(Metrics("", "").live(list(MACHINES)))
        self.assertNotIn(" A ", data["error"] + " ")
        history = asyncio.run(Metrics("", "").history(list(MACHINES)))
        self.assertNotIn(" A ", history["error"] + " ")
        map_history = asyncio.run(FleetMap(Metrics("", "")).history(MAIN, None, 30))
        self.assertNotIn(" A ", map_history["error"] + " ")


class CoreInMoscowTest(unittest.TestCase):
    """Ядро в Москве (20.12.2026): пульт и мониторинг на другой машине, ядро — за одним SSH-туннелем на адресе петли
    `127.0.0.12` (`infra/hub/core-tunnel.sh`), его цели — `kind="remote"`, `machine="main"` (`scrape.hub.yml`)."""

    HUB = parse(
        json.dumps(
            [
                {"id": "main", "role": "product-core", "host": "203.0.113.7", "ssh": "root@203.0.113.7", "sshKey": "/keys/k", "installDir": "/opt/ModernStreamingSystem", "core": {"url": "http://127.0.0.12:8080"}, "nodeId": "main", "product": "cord.online", "metrics": {"machine": "main"}},
                {"id": "de", "role": "dev+admin", "host": "127.0.0.1", "installDir": "/opt/ModernStreamingSystem", "metrics": {"machine": "de"}},
            ]
        ),
        {"main": "key:product-key"},
    )

    def test_core_url_must_be_loopback_by_address(self):
        ok = parse('[{"id":"main","role":"product-core","core":{"url":"http://127.0.0.12:8080"}}]', {})
        self.assertEqual(ok[0].core.url, "http://127.0.0.12:8080")
        for good in ("http://localhost:8080", "http://127.0.0.1:19112/"):
            parse(f'[{{"id":"main","role":"product-core","core":{{"url":"{good}"}}}}]', {})
        # Прежняя проверка по началу строки пропускала чужое имя, начинающееся с «127.0.0.1».
        for bad in ("http://127.0.0.1.example.org:8080", "http://localhost.example.org:8080", "http://10.0.0.5:8080", "https://cord.online", "http://127.0.0.1@evil.example:8080"):
            with self.assertRaises(ValueError, msg=bad):
                parse(f'[{{"id":"main","role":"product-core","core":{{"url":"{bad}"}}}}]', {})

    def test_remote_core_rows_belong_to_the_core_machine_and_local_rows_to_the_panel(self):
        remote = {"job": "node", "machine": "main", "kind": "remote"}
        own = {"job": "node", "machine": "de", "kind": "local"}
        core = {"job": "core", "machine": "main", "kind": "remote"}
        q = lambda name: LIVE[name][1].format(g=GROUP)  # noqa: E731
        answers = {
            q("up"): vector((remote, 1), (own, 1), (core, 1), ({**core, "job": "livekit"}, 1)),
            q("cores"): vector((remote, 8), (own, 16)),
            q("memTotalBytes"): vector((remote, 16e9), (own, 32e9)),
            q("memAvailableBytes"): vector((remote, 4e9), (own, 24e9)),
            q("cpu"): vector((remote, 0.5), (own, 0.05)),
            q("uname"): vector(({**remote, "release": "6.8.0", "nodename": "cord-ru", "exported_machine": "x86_64"}, 1)),
            q("integrations"): vector(({**core, "exported_kind": "music"}, 2)),
        }
        handler = lambda request: httpx.Response(200, json=answers.get(request.url.params.get("query", ""), vector()))  # noqa: E731
        metrics = Metrics("http://vm", "", client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        data = asyncio.run(metrics.live(list(self.HUB)))
        main, de = data["machines"]["main"], data["machines"]["de"]
        self.assertEqual(main["hardware"]["cores"], 8)
        self.assertEqual(main["hardware"]["arch"], "x86_64")
        self.assertEqual(main["load"]["cpu"], 0.5)
        self.assertEqual(main["load"]["memUsed"], 0.75)
        self.assertEqual(main["core"]["integrations"], {"music": 2})
        self.assertTrue(main["sources"]["core"])
        self.assertTrue(main["sources"]["sfu"])
        self.assertEqual(de["hardware"]["cores"], 16)
        self.assertEqual(de["load"]["cpu"], 0.05)
        self.assertIsNone(de["sources"]["core"])
        self.assertIsNone(de["core"])


def live_of(**sources):
    return {"machines": {m.id: {"sources": sources.get(m.id, {"node": None})} for m in MACHINES}, "error": None}


class OnlineTest(unittest.TestCase):
    """«Машины на связи»: машина, чьё ядро отвечает или чей агент хоть чего-то отвечает, — не мёртвая."""

    def test_answering_core_counts_as_online_even_without_node_agent(self):
        got = environment_state(list(MACHINES), live_of(main={"node": False}, msk={"node": True}), {"alerts": [], "error": None}, {"main": {"data": {}, "error": None}})
        self.assertEqual((got["product"]["machines"], got["product"]["online"]), (2, 2))
        # Предупреждение о молчащих метриках при этом остаётся.
        self.assertEqual([p["kind"] for p in got["product"]["problems"]], ["metrics"])

    def test_any_answering_source_counts(self):
        got = environment_state(list(MACHINES), live_of(main={"node": None}, msk={"node": False, "sfu": True}), {"alerts": [], "error": None}, {"main": {"data": None, "error": {"code": "X"}}})
        self.assertEqual(got["product"]["online"], 1)

    def test_alert_without_machine_belongs_to_the_panel_machine(self):
        alert = {"name": "ProbeLoss", "severity": "page", "node": None, "state": "firing", "activeAt": "2026-12-06T16:00:00Z", "summary": "Потери"}
        got = environment_state(list(MACHINES), live_of(main={"node": True}, msk={"node": True}), {"alerts": [alert], "error": None}, {})
        self.assertEqual(got["product"]["level"], "bad")
        self.assertEqual(got["product"]["problems"][0]["machine"], "main")


class StatusTest(unittest.TestCase):
    """Операция `status` на медиаузле: в `/opt/cord/node` нет git — первый шаг падал, остальные не шли."""

    def test_media_node_status_has_no_git(self):
        steps = catalog.plan("status", MSK, {})
        self.assertFalse(any(step[0] == "git" for step in steps))
        self.assertIn(["docker", "compose", "ps", "--format", "json"], steps)

    def test_product_core_status_still_names_the_commit(self):
        self.assertEqual(catalog.plan("status", MAIN, {})[0], ["git", "rev-parse", "--short", "HEAD"])


class GrafanaTest(unittest.TestCase):
    """Ссылка «Grafana» — только когда Grafana пульта отвечает."""

    def settings(self, url=""):
        return Settings(password_hash=hash_password(PASSWORD), totp_secret=SECRET, insecure_dev=True, grafana_url=url)

    def test_without_grafana_url_there_is_no_grafana(self):
        client, _, _ = build(settings=self.settings())
        login(client)
        self.assertIs(client.get("/api/fleet/auth/me", headers=READ).json()["grafana"], False)

    def test_grafana_is_shown_only_when_its_health_answers(self):
        for status, expected in ((200, True), (502, False)):
            seen = []

            def handler(request, status=status):
                seen.append(str(request.url))
                return httpx.Response(status, json={"database": "ok"})

            metrics = Metrics("", "", client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
            client, _, _ = build(settings=self.settings("http://127.0.0.1:3000/grafana"), metrics=metrics)
            login(client)
            self.assertIs(client.get("/api/fleet/auth/me", headers=READ).json()["grafana"], expected)
            self.assertEqual(seen, ["http://127.0.0.1:3000/grafana/api/health"])

    def test_grafana_url_from_env(self):
        self.assertEqual(from_env({"FLEET_GRAFANA_URL": "http://127.0.0.1:3000/grafana/"}).grafana_url, "http://127.0.0.1:3000/grafana")
