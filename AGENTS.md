# Cord — вход для агентов

Cord — закрытый продукт для видеовстреч. Две репы лежат рядом в `$CORD_ROOT` (на `cord-ru` и на Hetzner — `/opt`):

- `ModernStreamingSystem` — ядро `server/` (Java, Spring), веб `web/` (React, TypeScript), службы `services/`
  (Python, Go), контракты `contracts/`, инфраструктура `infra/`, `compose.yaml`, приложение Android `mobile/`,
  документы `docs/`, бэклог `backlog/`.
- `ModernStreamingSystem.Windows` — клиент Windows на Electron (`desktop/`).

С чего начать: `backlog/README.md` (текущая волна, протокол задачи, решения), карта системы — `backlog/CONTEXT.md`.
Выпуск и выкатка — `docs/RELEASE.md`. Работа — в своём worktree от свежего `origin/main`. Перед пушем — `git fetch`;
чужие коммиты не терять.

Машины (с 20.12.2026, `docs/architecture/core-ru-2026-12.md`):

- **`cord-ru`** (Москва, ssh-алиас) — продукт `cord.online`; каталог установки продукта — `/opt/ModernStreamingSystem`
  на нём. Образы туда приходят готовыми, `backlog/bin/deploy.sh` там не запускается (он собирает на месте).
- **Hetzner** (Германия, рабочее место агентов) — пульт, мониторинг, выход, холодный резерв и сборка образов.
  `/opt/ModernStreamingSystem` здесь — установка пульта и резерва: ядро, база и SFU в ней остановлены. **Здесь никогда
  `docker compose up -d` без списка служб** — поднимется второе ядро на остановленной копии базы. Стенда нет.

Жёсткие правила:

1. Никогда: `docker compose down -v`, force-push, `reset --hard` чужой работы, правка применённой миграции Flyway.
2. Выкатка — только без идущих встреч (`backlog/bin/active-meetings.sh`); `CORD_DEPLOY_FORCE=1` — только когда людей
   на продукте нет.
3. Контракты (`contracts/openapi.json`, `web/src/api/generated.ts`) — только `backlog/bin/gen-contracts.sh`, руками не
   правятся.
4. Документы, коммиты и журналы — по-русски, в стиле соседних.
5. То, что может сделать только владелец (DNS, ключи и сертификаты, токены, оплата, команды root на хосте), — в
   `backlog/OWNER-ACTIONS.md`; остальная работа его не ждёт.
