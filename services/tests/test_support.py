import asyncio
import tempfile
import unittest
import uuid
from pathlib import Path

from fastapi import HTTPException

from cord_services.store import Store
from cord_services.support import SupportRelay, keyboard


class FakeCore:
    def __init__(self, outbox):
        self.outbox = list(outbox)
        self.calls = []

    async def request(self, method, path, data=None, credential=None, headers=None):
        self.calls.append((method, path))
        if path == "/internal/support/outbox":
            return list(self.outbox)
        if path.endswith("/sent"):
            ticket = path.split("/")[-2]
            self.outbox = [t for t in self.outbox if t["id"] != ticket]
            return None
        raise AssertionError(path)


def ticket(number):
    return {"id": f"{number}-id", "chat": "-100123", "text": f"Обращение {number}"}


class SupportRelayTest(unittest.TestCase):
    def test_each_ticket_reaches_the_owner_once(self):
        core = FakeCore([ticket(1), ticket(2)])
        sent = []

        async def send(method, data):
            sent.append((method, data))

        relay = SupportRelay(send, core)
        self.assertEqual(asyncio.run(relay.deliver()), 2)
        self.assertEqual(asyncio.run(relay.deliver()), 0)
        self.assertEqual([m for m, _ in sent], ["sendMessage", "sendMessage"])
        self.assertEqual(sent[0][1]["chat_id"], "-100123")
        self.assertEqual(sent[0][1]["text"], "Обращение 1")
        # Без разметки: написанное человеком не становится ссылкой или жирным.
        self.assertNotIn("parse_mode", sent[0][1])
        self.assertIn(("POST", "/internal/support/1-id/sent"), core.calls)

    def test_a_refused_message_stays_in_the_queue(self):
        core = FakeCore([ticket(1), ticket(2)])

        async def send(method, data):
            if data["text"].endswith("2"):
                raise HTTPException(503, "Telegram отклонил запрос")

        relay = SupportRelay(send, core)
        with self.assertLogs("cord_services.support", "WARNING"):
            self.assertEqual(asyncio.run(relay.deliver()), 1)
        # Первое донесено и отмечено, второе осталось ждать своей отсрочки.
        self.assertEqual([t["id"] for t in core.outbox], ["2-id"])


class Clock:
    """Часы теста: время идёт только по команде, без настоящего ожидания."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class OneRefusalDoesNotStopTheQueue(unittest.TestCase):
    """05.12.2026: очередь шла по порядку и вставала на первом отказе — доставлено 0 из 6."""

    def relay(self, tickets, refuse):
        core = FakeCore(tickets)
        sent = []

        async def send(method, data):
            sent.append(data["reply_markup"]["inline_keyboard"][0][0]["callback_data"].split(":")[1])
            if refuse(data):
                raise HTTPException(503, "Telegram отклонил запрос")

        clock = Clock()
        return core, sent, clock, SupportRelay(send, core, clock=clock)

    def test_the_others_go_when_one_is_refused(self):
        core, sent, _, relay = self.relay(
            [ticket(1), ticket(2), ticket(3)], lambda data: data["text"].endswith("2")
        )
        with self.assertLogs("cord_services.support", "WARNING") as logs:
            self.assertEqual(asyncio.run(relay.deliver()), 2)
        self.assertEqual(sent, ["1-id", "2-id", "3-id"])
        self.assertIn(("POST", "/internal/support/1-id/sent"), core.calls)
        self.assertIn(("POST", "/internal/support/3-id/sent"), core.calls)
        self.assertNotIn(("POST", "/internal/support/2-id/sent"), core.calls)
        self.assertEqual([t["id"] for t in core.outbox], ["2-id"])
        # Одно предупреждение на круг, без текста отказа и без текста обращения.
        self.assertEqual(len(logs.output), 1)
        self.assertNotIn("отклонил", logs.output[0])
        self.assertNotIn("Обращение 2", logs.output[0])

    def test_a_transport_error_counts_as_a_refusal_of_that_ticket(self):
        core = FakeCore([ticket(1), ticket(2)])

        async def send(method, data):
            if data["text"].endswith("1"):
                raise OSError("connection reset")

        with self.assertLogs("cord_services.support", "WARNING"):
            self.assertEqual(asyncio.run(SupportRelay(send, core).deliver()), 1)
        self.assertEqual([t["id"] for t in core.outbox], ["1-id"])

    def test_a_refused_ticket_waits_5_10_20_minutes_and_never_more_than_60(self):
        _, sent, clock, relay = self.relay([ticket(1)], lambda data: True)
        start = clock.now
        attempts = []
        # Шаг — минута, три с половиной часа: попытки только по истечении своей отсрочки.
        with self.assertLogs("cord_services.support", "WARNING") as logs:
            for minute in range(0, 211):
                clock.now = start + 60 * minute
                before = len(sent)
                asyncio.run(relay.deliver())
                if len(sent) > before:
                    attempts.append(minute)
        gaps = [b - a for a, b in zip(attempts, attempts[1:])]
        self.assertEqual(gaps[:4], [5, 10, 20, 40])
        self.assertEqual(set(gaps[4:]), {60})
        # Предупреждение — только на кругах с попыткой, а не на каждом из 211.
        self.assertEqual(len(logs.output), len(attempts))

    def test_the_backoff_counter_stops_growing_at_the_cap(self):
        _, _, clock, relay = self.relay([ticket(1)], lambda data: True)
        with self.assertLogs("cord_services.support", "WARNING"):
            for _ in range(1000):
                asyncio.run(relay.deliver())
                clock.now += 3600
        failures, retry_at = relay.backoff["1-id"]
        self.assertLessEqual(failures, 5)
        self.assertEqual(retry_at - (clock.now - 3600), 3600)

    def test_success_clears_the_backoff(self):
        refusing = {"on": True}
        core, sent, clock, relay = self.relay([ticket(1)], lambda data: refusing["on"])
        with self.assertLogs("cord_services.support", "WARNING"):
            asyncio.run(relay.deliver())
        clock.now += 300
        refusing["on"] = False
        self.assertEqual(asyncio.run(relay.deliver()), 1)
        self.assertEqual(relay.backoff, {})

    def test_the_backoff_memory_forgets_tickets_that_left_the_queue(self):
        core, _, clock, relay = self.relay([ticket(1), ticket(2)], lambda data: True)
        with self.assertLogs("cord_services.support", "WARNING"):
            asyncio.run(relay.deliver())
        self.assertEqual(set(relay.backoff), {"1-id", "2-id"})
        # Обращение ушло из очереди иначе (отметили на «Активности») — память о нём не нужна.
        core.outbox = [ticket(2)]
        asyncio.run(relay.deliver())
        self.assertEqual(set(relay.backoff), {"2-id"})

    def test_waiting_alone_is_silent_and_counted_when_a_new_refusal_comes(self):
        core, _, clock, relay = self.relay([ticket(1)], lambda data: True)
        with self.assertLogs("cord_services.support", "WARNING"):
            asyncio.run(relay.deliver())
        clock.now += 60
        with self.assertNoLogs("cord_services.support", "WARNING"):
            self.assertEqual(asyncio.run(relay.deliver()), 0)
        # Новое обращение не принято, первое ещё ждёт — одно предупреждение с обоими числами.
        core.outbox = [ticket(1), ticket(2)]
        with self.assertLogs("cord_services.support", "WARNING") as logs:
            self.assertEqual(asyncio.run(relay.deliver()), 0)
        self.assertEqual(len(logs.output), 1)
        self.assertIn("не донесены: 2 (из них ждут отсрочки: 1)", logs.output[0])

    def test_a_permanent_refusal_warns_once_in_ten_passes_within_its_backoff(self):
        _, _, clock, relay = self.relay([ticket(1)], lambda data: True)
        with self.assertLogs("cord_services.support", "WARNING") as logs:
            for _ in range(10):
                asyncio.run(relay.deliver())
                clock.now += 20
        self.assertEqual(len(logs.output), 1)

    def test_no_warning_when_everything_went(self):
        _, _, _, relay = self.relay([ticket(1)], lambda data: False)
        with self.assertNoLogs("cord_services.support", "WARNING"):
            self.assertEqual(asyncio.run(relay.deliver()), 1)


class CoreFailures(unittest.TestCase):
    def test_an_unreachable_queue_is_raised_as_before(self):
        class DownCore:
            async def request(self, method, path, data=None, credential=None, headers=None):
                raise HTTPException(503, "Сервер встречи временно недоступен")

        async def send(method, data):
            raise AssertionError("nothing to send")

        with self.assertRaises(HTTPException):
            asyncio.run(SupportRelay(send, DownCore()).deliver())

    def test_a_failed_mark_still_reports_the_refusals_of_its_pass(self):
        class MarkFails(FakeCore):
            async def request(self, method, path, data=None, credential=None, headers=None):
                if path.endswith("/sent"):
                    raise HTTPException(503, "Сервер встречи временно недоступен")
                return await super().request(method, path, data, credential, headers)

        async def send(method, data):
            if data["text"].endswith("1"):
                raise HTTPException(503, "Telegram отклонил запрос")

        relay = SupportRelay(send, MarkFails([ticket(1), ticket(2)]))
        with self.assertLogs("cord_services.support", "WARNING") as logs:
            with self.assertRaises(HTTPException):
                asyncio.run(relay.deliver())
        self.assertEqual(len(logs.output), 1)
        self.assertIn("не донесены: 1 (из них ждут отсрочки: 0)", logs.output[0])

    def test_a_sent_but_unmarked_ticket_is_not_sent_twice(self):
        class MarkFails(FakeCore):
            fail = True

            async def request(self, method, path, data=None, credential=None, headers=None):
                if path.endswith("/sent") and self.fail:
                    raise HTTPException(503, "Сервер встречи временно недоступен")
                return await super().request(method, path, data, credential, headers)

        core = MarkFails([ticket(1), ticket(2)])
        sent = []

        async def send(method, data):
            sent.append(data["text"])

        relay = SupportRelay(send, core)
        # Отметка не прошла — круг прерван наружу, как раньше; второе не трогается.
        with self.assertRaises(HTTPException):
            asyncio.run(relay.deliver())
        self.assertEqual(sent, ["Обращение 1"])
        # Следующий круг: первое только отмечается, в Telegram второй раз не уходит.
        core.fail = False
        self.assertEqual(asyncio.run(relay.deliver()), 2)
        self.assertEqual(sent, ["Обращение 1", "Обращение 2"])
        self.assertEqual(core.outbox, [])


class Buttons(unittest.TestCase):
    def test_every_ticket_comes_with_status_buttons(self):
        core = FakeCore([ticket(1)])
        sent = []

        async def send(method, data):
            sent.append(data)

        asyncio.run(SupportRelay(send, core).deliver())
        buttons = sent[0]["reply_markup"]["inline_keyboard"][0]
        self.assertEqual([b["text"] for b in buttons], ["В работу", "Решено"])
        self.assertEqual([b["callback_data"] for b in buttons], ["support:1-id:open", "support:1-id:done"])

    def test_callback_data_fits_telegram_for_a_real_ticket(self):
        ticket_id = str(uuid.uuid4())
        for row in keyboard(ticket_id, "new")["inline_keyboard"]:
            for button in row:
                self.assertLessEqual(len(button["callback_data"].encode()), 64)
        # Выбранный статус отмечен, другой остаётся кнопкой.
        done = keyboard(ticket_id, "done")["inline_keyboard"][0]
        self.assertEqual([b["text"] for b in done], ["В работу", "✓ Решено"])


class StatusCore:
    """Ядро теста для кнопок: меняет статус, только если чат — чат поддержки."""

    def __init__(self):
        self.calls = []

    async def request(self, method, path, data=None, credential=None, headers=None):
        self.calls.append((method, path, data))
        if data["chat"] != "-100123":
            raise HTTPException(403, "Доступ закрыт или отозван")
        ticket = path.split("/")[-2]
        return {"id": ticket, "number": ticket[:8].upper(), "status": data["status"]}


class Callbacks(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from cord_services.telegram import Telegram

        self.tmp = tempfile.TemporaryDirectory()
        self.bot = Telegram.__new__(Telegram)
        self.bot.store = Store(Path(self.tmp.name))
        self.bot.core = StatusCore()
        self.api = []

        async def api(method, data=None):
            self.api.append((method, data))
            return True

        self.bot.api = api
        self.ticket = str(uuid.uuid4())

    async def asyncTearDown(self):
        self.bot.store.db.close()
        self.tmp.cleanup()

    def press(self, update_id, action, chat=-100123):
        return {
            "update_id": update_id,
            "callback_query": {
                "id": f"q{update_id}",
                "from": {"id": 7, "first_name": "Владелец"},
                "data": f"support:{self.ticket}:{action}",
                "message": {"message_id": 55, "chat": {"id": chat, "type": "private"}},
            },
        }

    async def test_the_owner_moves_a_ticket_from_telegram(self):
        await self.bot.handle(self.press(1, "open"))
        self.assertEqual(
            self.bot.core.calls,
            [("PUT", f"/internal/support/{self.ticket}/status", {"status": "OPEN", "chat": "-100123"})],
        )
        methods = [m for m, _ in self.api]
        self.assertEqual(methods, ["editMessageReplyMarkup", "answerCallbackQuery"])
        edited = self.api[0][1]
        self.assertEqual((edited["chat_id"], edited["message_id"]), (-100123, 55))
        self.assertEqual(edited["reply_markup"], keyboard(self.ticket, "open"))
        self.assertIn(self.ticket[:8].upper(), self.api[1][1]["text"])
        self.assertIn("в работе", self.api[1][1]["text"])
        # Повтор того же апдейта (бот перезапустился до отметки) ничего не делает второй раз.
        await self.bot.handle(self.press(1, "open"))
        self.assertEqual(len(self.bot.core.calls), 1)

    async def test_a_button_pressed_elsewhere_changes_nothing(self):
        await self.bot.handle(self.press(2, "done", chat=-100999))
        self.assertEqual([m for m, _ in self.api], ["answerCallbackQuery"])
        self.assertIn("чате поддержки", self.api[0][1]["text"])

    async def test_foreign_callback_data_is_only_acknowledged(self):
        update = self.press(3, "open")
        update["callback_query"]["data"] = "support:../../admin:open"
        await self.bot.handle(update)
        self.assertEqual(self.bot.core.calls, [])
        self.assertEqual([m for m, _ in self.api], ["answerCallbackQuery"])


if __name__ == "__main__":
    unittest.main()
