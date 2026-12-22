"""Запуск издателя музыки: отмена во время входа в комнату не оставляет процесс-сироту.

Сценарий (проверка задачи 4б, 07.12.2026): комната переехала, служба ждёт `ready` нового издателя (до 20 с), в это
время музыку выключают — задача комнаты отменяется. `CancelledError` — не `Exception`, и раньше процесс оставался жить:
публиковал тишину в комнату нового узла и висел на stdin, пока не кончится комната SFU или служба.
"""

import asyncio
import os
import stat
import tempfile
import unittest
from unittest import mock

from cord_services import publisher


class PublisherStartTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.dir = tempfile.TemporaryDirectory()
        # Издатель-заглушка: читает команду подключения и молчит, пока не придёт следующая строка (`quit`).
        self.binary = os.path.join(self.dir.name, "publisher")
        with open(self.binary, "w") as script:
            script.write("#!/bin/sh\nread connect\nread quit\nexit 0\n")
        os.chmod(self.binary, stat.S_IRWXU)
        self.processes = []
        real = asyncio.create_subprocess_exec

        async def spawn(*args, **kwargs):
            # Через `sh`, а не сам файл: в CI `/tmp` службы смонтирован без права запуска (`noexec`).
            process = await real("/bin/sh", *args, **kwargs)
            self.processes.append(process)
            return process

        self.patches = [
            mock.patch.object(publisher, "BINARY", self.binary),
            mock.patch.object(publisher.asyncio, "create_subprocess_exec", spawn),
        ]
        for patch in self.patches:
            patch.start()

    async def asyncTearDown(self):
        for patch in self.patches:
            patch.stop()
        for process in self.processes:
            if process.returncode is None:
                process.kill()
                await process.wait()
        self.dir.cleanup()

    async def test_a_cancelled_start_leaves_no_process_behind(self):
        task = asyncio.create_task(publisher.Publisher.start("ws://127.0.0.1:7880", "token", "Музыка"))
        async with asyncio.timeout(5):
            while not self.processes:
                await asyncio.sleep(0.01)
        await asyncio.sleep(0.2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(len(self.processes), 1)
        self.assertIsNotNone(self.processes[0].returncode, "процесс издателя пережил отмену запуска")

    async def test_a_start_that_never_gets_ready_still_closes_the_process(self):
        with mock.patch.object(publisher.Publisher, "event", mock.AsyncMock(return_value=None)):
            with self.assertRaises(ConnectionError):
                await publisher.Publisher.start("ws://127.0.0.1:7880", "token", "Музыка")
        self.assertIsNotNone(self.processes[0].returncode)


if __name__ == "__main__":
    unittest.main()
