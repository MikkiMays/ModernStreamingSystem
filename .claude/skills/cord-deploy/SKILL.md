---
name: cord-deploy
description: Use when Cord code changes must reach a running server (the product cord.online on cord-ru in Moscow, whose images are built on the Hetzner machine; the console, monitoring and standby on Hetzner; or another server), when "fixed but still broken" after a deploy, when the SFU config must be refreshed, or when a Windows client release has to appear on /download.
---

# Выкатка Cord

Полный порядок — `docs/RELEASE.md` (версии, проверки, продукт, другие серверы, переход в `strict`, клиент Windows,
APK, учёт, ловушки). Здесь — только быстрая памятка.

## Какая служба что везёт

| Изменено | Служба |
| --- | --- |
| `web/**`, `infra/Dockerfile.web`, `infra/Caddyfile` | `gateway` (веб собирается **внутрь** него) |
| `server/**`, `pom.xml`, `infra/Dockerfile.server`, `contracts/errors.json` | `core` (проверки, права, комнаты, миграции Flyway; реестр ошибок лежит в jar — счётчик ошибок клиента, R180) |
| `services/**` (кинозал, музыка), кроме `services/telegram/**` | `services` и, если `services/sniffer/**`, `sniffer` |
| `services/telegram/**` | `telegram` (бот @cord_online_bot: опрос, оформление, проверяющие, пересылка поддержки) — пересборка `services` бота не обновит |
| `scripts/configure.mjs`, `edge-config.mjs`, `turn-guard.mjs` | на `cord-ru`: `node scripts/configure.mjs --refresh` + `docker compose restart livekit` (и `edge`) |
| `compose.yaml` | служба с изменённой конфигурацией: `docker compose up -d --no-deps <служба>` (на той машине, где она живёт) |
| `services/fleet/**`, `infra/monitoring/**` | Hetzner (пульт, мониторинг): `backlog/bin/deploy.sh fleet`, `docker compose up -d --no-deps --force-recreate vmalert` |
| `docs/**`, `backlog/**`, `mobile/**` | на сервере ничего |

«Починил, а не работает» — чаще всего выкатили не ту службу (правило в `core`, а пересобран `gateway`).

## Продукт cord.online — `cord-ru` (Москва, `strict`)

С 20.12.2026 продукт — `cord-ru` (ssh-алиас; `/opt/ModernStreamingSystem` там), имена `cord.online`,
`rtc-msk.cord.online`, `turn-msk.cord.online`. Hetzner — пульт, мониторинг, резерв и **сборка образов**: там встреч
нет. Устройство — `docs/architecture/core-ru-2026-12.md`. Пока нет `ship.sh` (пакет Б), выкатка — руками:

```bash
# Hetzner: только сборка
cd /opt/ModernStreamingSystem          # только отсюда: в worktree нет .env
git status -sb && git pull --ff-only && H=$(git rev-parse --short HEAD)
CORD_BUILD=$H docker compose build core gateway       # в фоне, если core/services
backlog/bin/active-meetings.sh                         # спрашивает cord-ru по ssh; 0 — пусто, 2 — не знаю
# cord-ru: тот же коммит, метки отката, образы
ssh cord-ru "cd /opt/ModernStreamingSystem && git pull --ff-only && git rev-parse --short HEAD"   # = $H
TAG=cord-rollback-$(date -u +%Y%m%d-%H%M%S)
for s in core gateway; do ssh cord-ru "docker tag modern-streaming-$s:latest $TAG-$s:latest"; done
for s in core gateway; do docker save modern-streaming-$s:latest | ssh cord-ru docker load & done; wait
# подъём: ядро первым, остальные — после (healthy)
ssh cord-ru "cd /opt/ModernStreamingSystem && backlog/bin/active-meetings.sh && docker compose up -d --no-deps core"
ssh cord-ru "cd /opt/ModernStreamingSystem && docker compose ps core"      # ждать (healthy)
ssh cord-ru "cd /opt/ModernStreamingSystem && docker compose up -d --no-deps gateway"
```

- **`deploy.sh` на `cord-ru` не запускать** — соберёт образы рядом с живым SFU. На Hetzner `deploy.sh` — только
  для служб пульта (`fleet`): `deploy.sh core` поднял бы там второе ядро.
- **На Hetzner никогда голый `docker compose up -d`** — ядро, база и SFU той установки остановлены (холодный резерв),
  поднялось бы второе ядро. Службы пульта — по именам.
- Образы большие (`services`) — `docker save … | zstd -T0 | ssh cord-ru 'zstd -dc | docker load'`; канал в Москву режет
  одиночные потоки — несколько образов параллельно. Идентификаторы образов на обеих машинах сверить.
- Идут встречи — подождать; срочное — окно техработ (`backlog/bin/maintenance.sh` на `cord-ru`).
- Конфигурация SFU — на `cord-ru`: `node scripts/configure.mjs --refresh`, затем
  `backlog/bin/active-meetings.sh && docker compose restart livekit`.
- Правка `.env` меняет хэш настроек всех служб с `env_file: .env` (и `postgres`, `redis`): поднимать по службам с
  `--no-deps`, не `docker compose up -d <служба>` с зависимостями.

После: `curl -s https://cord.online/ | grep -o 'name="cord-build" content="[^"]*"'` = `$H`,
`curl -fsS https://cord.online/api/v1/ping`, `ssh cord-ru "cd /opt/ModernStreamingSystem && node scripts/smoke.mjs"`,
e2e тронутого: `cd web && PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test e2e/<спек>.ts` — встречи
настоящие, не больше 10 новых встреч в час с адреса. Откат — на `cord-ru`:
`docker tag $TAG-<служба>:latest modern-streaming-<служба>:latest` и `docker compose up -d --no-deps <служба>`.

## Другие серверы

Медиаузлов, кроме `main` на самом `cord-ru`, сейчас нет (прежний `msk` выведен 20.12.2026); будущие —
`backlog/bin/node.sh <узел> deploy` без встреч на узле. Прочие установки выкатывает тот, у кого есть к ним ssh:
`backlog/bin/active-meetings.sh`, `./update.sh --check`, `sudo ./update.sh` (встреч он не проверяет). Переход в
`strict` — `docs/RELEASE.md` → «Переход в strict».

## Клиент Windows (Electron)

1. Репа Windows: номер в `desktop/package.json` (`npm version X.Y.Z --no-git-tag-version`) и
   `docs/releases/desktop-X.Y.Z.md` — одним коммитом с правкой `desktop/`; пуш в `main` → `desktop.yml` выпускает
   `desktop-vX.Y.Z`. Без нового номера — зелёный прогон и ничего нового.
2. Зеркало: на Hetzner `backlog/bin/publish-windows.sh --desktop X.Y.Z` из `/opt/ModernStreamingSystem`, затем
   `rsync -a --delete .local/windows-releases/ cord-ru:/opt/ModernStreamingSystem/.local/windows-releases/` — раздаёт
   шлюз `cord-ru`. Без зеркала новую версию не видят ни `/download`, ни клиенты.
3. cordcam: `git merge --no-ff origin/main` в `deploy/cordcam` (worktree `--detach` от `origin/deploy/cordcam`),
   `git push origin HEAD:deploy/cordcam` → предварительный релиз `cordcam-desktop-vX.Y.Z`; его зеркало — на
   сервере cordcam.
