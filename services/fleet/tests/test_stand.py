"""Пульт и две среды (20.12.2026): продукт `cord.online` на `cord-ru` и стенд `callcord.ru` на машине пульта.

Переключатель «Прод / Дев» в интерфейсе — следующая задача; здесь — данные для него: среда машины задаётся явно (или
выводится из роли, как раньше), ряды метрик стенда (`dev-*`, `env="dev"`) — его машине, встречи и сводки — по средам
без сложения, список сред с их ядрами."""

import asyncio
import json
import re
import unittest

import httpx

from fleet.fleet_map import environment
from fleet.machines import parse
from fleet.metrics import LOCAL, Metrics, machine_label, source_of

from .test_api import READ, build, login
from .test_live import FakeVictoria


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


if __name__ == "__main__":
    unittest.main()
