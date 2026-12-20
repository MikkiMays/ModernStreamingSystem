"""Пульт и две среды (20.12.2026): продукт `cord.online` на `cord-ru` и стенд `callcord.ru` на машине пульта.

Данные переключателя «Прод / Дев»: среда машины задаётся явно (или выводится из роли, как раньше), ряды метрик стенда
(`dev-*`, `env="dev"`) — его машине, встречи и сводки — по средам без сложения, список сред с их ядрами; ящик обращений и
задачи — с фильтром среды; рычаг с заголовком `X-Fleet-Environment` другой среды отклоняется (пульт открыт на «Дев», а
машина — продукта); оповещение без машины — продукта, даже когда пульт живёт на машине стенда."""

import asyncio
import json
import re
import unittest

import httpx

from fleet.fleet_map import environment, environment_state
from fleet.machines import parse
from fleet.metrics import LOCAL, Metrics, machine_label, source_of

from .test_api import HEADERS, READ, build, login
from .test_live import FakeVictoria
from .test_support import MEET_TICKET, SupportCore


def one(**item):
    base = {"id": "de", "role": "dev+admin", "host": "127.0.0.1", "installDir": "/opt/ModernStreamingSystem"}
    return parse(json.dumps([{**base, **item}]), {})[0]


class EnvironmentOfMachineTest(unittest.TestCase):
    def test_env_field_overrides_role(self):
        self.assertEqual(one(role="product-core", env="dev").env, "dev")
        self.assertEqual(environment(one(role="product-core", env="dev")), "dev")
        self.assertEqual(one(env="prod").env, "prod")
        self.assertEqual(environment(one(env="prod")), "product")

    def test_without_env_field_the_role_decides_as_before(self):
        self.assertEqual(one().env, "dev")
        self.assertEqual(one(role="product-core").env, "prod")
        self.assertEqual(one(role="media-node").env, "prod")

    def test_unknown_env_is_refused(self):
        with self.assertRaises(ValueError):
            one(env="qa")

    def test_view_names_the_environment(self):
        self.assertEqual(one().view()["environment"], "dev")
        self.assertEqual(one(role="product-core").view()["environment"], "product")


class StandSeriesTest(unittest.TestCase):
    def test_stand_jobs_are_sources_of_the_local_machine(self):
        for job, source in (("dev-core", "core"), ("dev-livekit", "sfu"), ("dev-gateway", "gateway")):
            labels = {"job": job, "env": "dev", "kind": "local", "machine": "de"}
            self.assertEqual(source_of(labels), source, job)
            self.assertEqual(machine_label(labels), LOCAL, job)

    def test_dev_prefix_without_env_is_not_a_source(self):
        self.assertIsNone(source_of({"job": "dev-core", "kind": "local"}))
        self.assertEqual(source_of({"job": "core", "kind": "local"}), "core")


def vector(*rows):
    return {"status": "success", "data": {"resultType": "vector", "result": [{"metric": m, "value": [1, str(v)]} for m, v in rows]}}


class ProjectingVictoria:
    """Как настоящая VictoriaMetrics: `max by (…) (up)` оставляет у ряда только названные метки."""

    def __init__(self, series):
        self.series = series

    def handler(self, request: httpx.Request) -> httpx.Response:
        match = re.fullmatch(r"max by \(([^)]*)\) \(up\)", request.url.params.get("query", ""))
        if not match:
            return httpx.Response(200, json=vector())
        keep = [name.strip() for name in match.group(1).split(",")]
        return httpx.Response(200, json=vector(*(({k: v for k, v in labels.items() if k in keep}, value) for labels, value in self.series)))


class StandLiveTest(unittest.TestCase):
    def test_stand_core_is_a_source_of_its_machine_after_grouping(self):
        # Живой снимок группирует ряды; метка среды должна пережить группировку, иначе `dev-core` — ничей источник.
        fake = ProjectingVictoria([({"job": "dev-core", "env": "dev", "kind": "local", "machine": "de", "instance": "127.0.0.1:8080"}, 1)])
        metrics = Metrics("http://vm", "", client=httpx.AsyncClient(transport=httpx.MockTransport(fake.handler)))
        machine = one(metrics={"machine": "de"})
        snapshot = asyncio.run(metrics.live([machine]))
        self.assertIs(snapshot["machines"]["de"]["sources"]["core"], True)


class EnvironmentsApiTest(unittest.TestCase):
    def test_live_totals_per_environment_are_not_summed(self):
        client, state, _ = build()
        state.metrics = Metrics("http://vm", "", client=httpx.AsyncClient(transport=httpx.MockTransport(FakeVictoria().handler)))
        login(client)
        data = client.get("/api/fleet/live", headers=READ).json()
        by_env = data["totalsByEnvironment"]
        self.assertEqual(set(by_env), {"product", "dev"})
        # Встреча на машине «a» (стенд с пультом) — встреча стенда; у продукта — ноль, а не сумма.
        self.assertEqual(by_env["dev"]["meetings"], 1)
        self.assertEqual(by_env["product"]["meetings"], 0)
        self.assertEqual(by_env["dev"]["busiest"], {"machine": "a", "cpu": 0.5})

    def test_environments_list_machines_and_cores(self):
        client, _, _ = build()
        login(client)
        response = client.get("/api/fleet/environments", headers=READ)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()["environments"],
            [
                {"id": "product", "title": "Прод", "machines": ["meet"], "core": "meet"},
                {"id": "dev", "title": "Дев", "machines": ["a"], "core": "a"},
            ],
        )
        anonymous, _, _ = build()
        self.assertEqual(anonymous.get("/api/fleet/environments", headers=READ).status_code, 401)


class EnvironmentFilterTest(unittest.TestCase):
    def test_support_and_jobs_filter_by_environment(self):
        core = SupportCore()
        client, state, _ = build(core=core)
        login(client)
        inbox = client.get("/api/fleet/support", params={"env": "dev"}, headers=READ).json()
        self.assertEqual([t["machine"] for t in inbox["tickets"]], ["a"])
        # Ядро продукта при выбранном стенде не спрашивается вовсе.
        self.assertEqual({s[0] for s in core.seen}, {"a"})
        counts = client.get("/api/fleet/support/counts", params={"env": "dev"}, headers=READ).json()
        self.assertEqual(set(counts["machines"]), {"a"})
        self.assertEqual(counts["total"]["fresh"], 1)
        stats = client.get("/api/fleet/support/stats", params={"env": "product"}, headers=READ).json()
        self.assertEqual(set(stats["machines"]), {"meet"})
        both = client.get("/api/fleet/support/counts", headers=READ).json()
        self.assertEqual(set(both["machines"]), {"a", "meet"})
        # Машина и среда спорят — отказ, а не пустой ящик.
        clash = client.get("/api/fleet/support", params={"env": "dev", "machine": "meet"}, headers=READ)
        self.assertEqual(clash.status_code, 409)
        self.assertEqual(client.get("/api/fleet/support", params={"env": "qa"}, headers=READ).status_code, 422)

        for machine in ("a", "meet"):
            created = client.post("/api/fleet/jobs", json={"kind": "status", "machine": machine, "dryRun": True}, headers=HEADERS)
            self.assertEqual(created.status_code, 200, created.text)
            asyncio.run(state.jobs.wait(created.json()["id"]))
        dev = client.get("/api/fleet/jobs", params={"env": "dev"}, headers=READ).json()
        self.assertEqual([j["machine"] for j in dev], ["a"])
        product = client.get("/api/fleet/jobs", params={"env": "product", "kind": "status"}, headers=READ).json()
        self.assertEqual([j["machine"] for j in product], ["meet"])
        self.assertEqual(len(client.get("/api/fleet/jobs", headers=READ).json()), 2)
        self.assertEqual(client.get("/api/fleet/jobs", params={"env": "qa"}, headers=READ).status_code, 422)


class EnvironmentGuardTest(unittest.TestCase):
    """Пульт называет среду, в которой его открыли; машина другой среды — отказ до ядра и до задачи."""

    def test_environment_mismatch_refuses_jobs_and_levers(self):
        core = SupportCore()
        client, state, _ = build(core=core)
        login(client)
        dev = {**HEADERS, "X-Fleet-Environment": "dev"}
        product = {**HEADERS, "X-Fleet-Environment": "product"}
        job = {"kind": "status", "machine": "meet", "dryRun": True}

        refused = client.post("/api/fleet/jobs", json=job, headers=dev)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["code"], "ENVIRONMENT_MISMATCH")
        self.assertIn("Прод", refused.json()["detail"])
        self.assertEqual(state.store.jobs(), [])
        row = state.store.audit_query(action="environment")[0]
        self.assertEqual((row["outcome"], row["target"]), ("refused", "meet"))

        calls = len(core.calls)
        for method, path, body in (
            ("post", "/api/fleet/core/meet/drain", {"on": True}),
            ("post", "/api/fleet/core/meet/maintenance/now", {"graceSeconds": 60}),
            ("delete", "/api/fleet/core/meet/maintenance", None),
            ("post", "/api/fleet/nodes/meet/msk/check", {"dryRun": True}),
            ("put", f"/api/fleet/support/meet/{MEET_TICKET}/status", {"status": "OPEN"}),
        ):
            response = client.request(method.upper(), path, json=body, headers=dev)
            self.assertEqual(response.status_code, 409, f"{method} {path}: {response.text}")
        self.assertEqual(len(core.calls), calls, "ядро продукта не должно было получить ни одного рычага")

        # Своя среда и старый пульт без заголовка — как прежде.
        self.assertEqual(client.post("/api/fleet/core/a/drain", json={"on": True}, headers=dev).status_code, 200)
        self.assertEqual(client.post("/api/fleet/core/meet/drain", json={"on": True}, headers=product).status_code, 200)
        started = client.post("/api/fleet/jobs", json=job, headers=HEADERS)
        self.assertEqual(started.status_code, 200, started.text)
        # Отмена задачи чужой среды — тоже отказ.
        cancel = client.post(f"/api/fleet/jobs/{started.json()['id']}/cancel", headers=dev)
        self.assertEqual(cancel.status_code, 409)
        bad = client.post("/api/fleet/core/a/drain", json={"on": True}, headers={**HEADERS, "X-Fleet-Environment": "qa"})
        self.assertEqual(bad.status_code, 400)


class AlertEnvironmentTest(unittest.TestCase):
    """С 20.12 пульт живёт на машине стенда (`de`, `env: dev`), а правила vmalert спрашивают только продукт."""

    MACHINES = parse(
        json.dumps(
            [
                {"id": "main", "role": "product-core", "env": "prod", "host": "198.51.100.30", "ssh": "root@198.51.100.30", "installDir": "/opt/ModernStreamingSystem", "core": {"url": "http://127.0.0.12:8080"}, "nodeId": "main", "product": "cord.online", "metrics": {"machine": "main"}},
                {"id": "de", "role": "dev+admin", "env": "dev", "host": "127.0.0.1", "installDir": "/opt/ModernStreamingSystem", "core": {"url": "http://127.0.0.1:8080"}, "metrics": {"machine": "de"}},
            ]
        ),
        {},
    )

    def state(self, *alerts):
        live = {"machines": {m.id: {"sources": {"node": True}} for m in self.MACHINES}, "error": None}
        return environment_state(list(self.MACHINES), live, {"alerts": list(alerts), "error": None}, {})

    def test_alert_without_machine_is_product_when_panel_is_the_stand(self):
        alert = {"name": "SiteUnreachable", "severity": "page", "node": None, "state": "firing", "activeAt": "2026-12-20T16:00:00Z", "summary": "cord.online не открывается"}
        got = self.state(alert)
        self.assertEqual(got["product"]["level"], "bad")
        self.assertEqual(got["dev"]["level"], "ok")
        # Машина подписи — не машина стенда: оповещение о продукте.
        self.assertIsNone(got["product"]["problems"][0]["machine"])

    def test_alert_of_the_stand_machine_stays_with_the_stand(self):
        alert = {"name": "DiskFull", "severity": "warning", "node": "de", "state": "firing", "activeAt": None, "summary": "Диск de"}
        got = self.state(alert)
        self.assertEqual((got["product"]["level"], got["dev"]["level"]), ("ok", "warn"))


if __name__ == "__main__":
    unittest.main()
