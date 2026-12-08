import unittest
from types import SimpleNamespace

from cord_services.metrics import render


class Task:
    def __init__(self, done: bool):
        self._done = done

    def done(self) -> bool:
        return self._done


class Store:
    """Запись прежнего бота: на продукте `bot_status` так и лежит в таблице `state`."""

    def state(self, key: str):
        return "polling" if key == "bot_status" else None


class MetricsTests(unittest.TestCase):
    def test_counts_live_music_without_any_labels(self):
        state = SimpleNamespace(
            music=SimpleNamespace(
                tasks={"room-a": Task(False), "room-b": Task(True), "room-c": Task(False)}
            ),
            store=Store(),
        )
        text = render(state)
        self.assertIn("cord_services_up 1\n", text)
        self.assertIn("cord_music_sessions_active 2\n", text)
        # Ни встречи, ни пользователя в метриках нет: только числа.
        self.assertNotIn("room-a", text)
        self.assertNotIn("{", text)

    def test_the_old_bot_is_not_reported_even_by_its_leftover_state(self):
        # Бот Telegram — служба `cord-telegram` со своей `cord_telegram_polling`; здесь его рядов нет,
        # и прежняя отметка `bot_status` в базе не выдаёт себя за живой опрос.
        text = render(SimpleNamespace(store=Store()))
        self.assertNotIn("cord_telegram", text)

    def test_a_service_without_music_still_answers(self):
        text = render(SimpleNamespace())
        self.assertIn("cord_services_up 1\n", text)
        self.assertIn("cord_music_sessions_active 0\n", text)


if __name__ == "__main__":
    unittest.main()
