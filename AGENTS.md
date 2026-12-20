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

- **`cord-ru`** (Москва, ssh-алиас) — среда **prod**, продукт `cord.online`; каталог установки — `/opt/ModernStreamingSystem`
  на нём. Образы туда приходят готовыми: `backlog/bin/ship.sh <службы>` с Hetzner; руками `deploy.sh` там не запускать
  (он собирает на месте).
- **Hetzner** (Германия, рабочее место агентов) — среда **dev**: стенд разработки, НТ и ПСИ `callcord.ru` (свои секреты,
  чистая база, дверь `infra/stand/door.sh`), а ещё пульт, мониторинг продукта, выход, холодный резерв и сборка образов.
  `/opt/ModernStreamingSystem` здесь — установка стенда и пульта (`CORD_ENV=dev`): `docker compose up -d` поднимает стенд,
  а не продукт. Встречи: `active-meetings.sh --env dev` — стенд, `--env prod` (и без флага) — продукт.

Жёсткие правила:

1. Никогда: `docker compose down -v`, force-push, `reset --hard` чужой работы, правка применённой миграции Flyway.
2. Выкатка — только без идущих встреч (`backlog/bin/active-meetings.sh`); `CORD_DEPLOY_FORCE=1` — только когда людей
   на продукте нет.
3. Контракты (`contracts/openapi.json`, `web/src/api/generated.ts`) — только `backlog/bin/gen-contracts.sh`, руками не
   правятся.
4. Документы, коммиты и журналы — по-русски, в стиле соседних.
5. То, что может сделать только владелец (DNS, ключи и сертификаты, токены, оплата, команды root на хосте), — в
   `backlog/OWNER-ACTIONS.md`; остальная работа его не ждёт.
