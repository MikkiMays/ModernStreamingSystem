---
name: cord-deploy
description: Use when Cord code changes must reach a running server (the dev stand callcord.ru on Hetzner; the product cord.online on cord-ru in Moscow, shipped from Hetzner with ship.sh; the console, monitoring and standby on Hetzner; or another server), when "fixed but still broken" after a deploy, when the SFU config must be refreshed, or when a Windows client release has to appear on /download.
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
| `scripts/configure.mjs`, `livekit-config.mjs`, `edge-config.mjs`, `turn-guard.mjs` | на `cord-ru`: `node scripts/configure.mjs --refresh` + `docker compose restart livekit` (и `edge`), затем `node scripts/sfu-sockets.mjs --wait=30` |
| `compose.yaml` | служба с изменённой конфигурацией: `docker compose up -d --no-deps <служба>` (на той машине, где она живёт) |
| `services/fleet/**`, `infra/monitoring/**` | Hetzner (пульт, мониторинг): `backlog/bin/deploy.sh fleet`, `docker compose restart victoriametrics vmalert grafana` |
| `docs/**`, `backlog/**`, `mobile/**` | на сервере ничего |

«Починил, а не работает» — чаще всего выкатили не ту службу (правило в `core`, а пересобран `gateway`).

## Две среды

| Среда | Где | Выкатка | Встречи |
| --- | --- | --- | --- |
| **dev** — стенд `callcord.ru` | Hetzner, `/opt/ModernStreamingSystem` (`CORD_ENV=dev`) | `backlog/bin/deploy.sh <службы>` там | `active-meetings.sh --env dev` |
| **prod** — продукт `cord.online` | `cord-ru` (Москва), `/opt/ModernStreamingSystem` | `backlog/bin/ship.sh <службы>` **с Hetzner** | `active-meetings.sh --env prod` (и без флага) |

Устройство — `docs/architecture/core-ru-2026-12.md` (§8 — стенд). Сначала стенд, потом продукт.

## Стенд callcord.ru — Hetzner

```bash
cd /opt/ModernStreamingSystem          # только отсюда: в worktree нет .env
git status -sb && git pull --ff-only
backlog/bin/deploy.sh core gateway     # встречи стенда, сборка с меткой cord.build, подъём, здоровье
infra/stand/door.sh open 120           # дверь стенда закрыта паролем; e2e — на срок, закроет таймер
cd /opt/.worktrees/<имя>/web && ANALYTICS_PROBE_KEY=$(sed -n 's/^ANALYTICS_PROBE_KEY=//p' /opt/ModernStreamingSystem/.env) \
  PLAYWRIGHT_BASE_URL=https://callcord.ru npx playwright test e2e/<спек>.ts
/opt/ModernStreamingSystem/infra/stand/door.sh close
```

- Голый `docker compose up -d` на Hetzner поднимает стенд, пульт и мониторинг — ключей продукта там нет, тома стенда
  свои (`compose.stand.yaml`). Проверка: `node scripts/stand.mjs check --product-env=/opt/cord-standby/ru/config/env`.
- Пределы стенда для e2e — 200 новых встреч в час с адреса; бот на стенде выключен; метрики — задания `dev-*`.

## Продукт cord.online — `cord-ru` (Москва, `strict`)

С 20.12.2026 продукт — `cord-ru` (ssh-алиас; `/opt/ModernStreamingSystem` там), имена `cord.online`,
`rtc-msk.cord.online`, `turn-msk.cord.online`. Образы собираются на Hetzner и едут на ядро готовыми:

```bash
cd /opt/ModernStreamingSystem && git pull --ff-only     # коммит прошёл CI и стенд
backlog/bin/ship.sh --dry-run core gateway              # холостой прогон: на ядре ничего не меняется
backlog/bin/ship.sh core gateway                        # встречи продукта → сборка здесь → код и образы → подъём там
backlog/bin/ship.sh --drain core                        # дождаться конца встреч (дренаж на ядре)
```

`ship.sh`: встречи продукта первыми; сборка здесь (`deploy.sh --build-only`, метка `cord.build` = HEAD); код ядра —
`git bundle` и перемотка; метка отката `cord-rollback-<UTC>-<служба>:latest` на ядре до загрузки; образы по одному ssh
на образ, не больше четырёх сразу; сверка идентификаторов; на ядре `deploy.sh --prebuilt` (поднимает только образы с
меткой его HEAD). В конце — команды отката.

- **`deploy.sh` на `cord-ru` руками не запускать** — соберёт образы рядом с живым SFU; его зовёт `ship.sh` с `--prebuilt`.
- Ручной путь (запасной) — `docs/RELEASE.md` §5.
- Идут встречи — подождать или `--drain`; срочное — окно техработ (`backlog/bin/maintenance.sh` на `cord-ru`).
- Конфигурация SFU — на `cord-ru`: `node scripts/configure.mjs --refresh`, затем
  `backlog/bin/active-meetings.sh && docker compose restart livekit`. После любого перезапуска SFU —
  `node scripts/sfu-sockets.mjs --wait=30`: нужен PASS — медиа слушается только на адресе узла (это адрес самой машины,
  Р-182). SKIP — не успех: `no-sfu` дольше 30 с — SFU не поднялся, `docker compose logs livekit`. Копию
  `infra/generated` держать вне репозитория: в ней ключи.
- Правка `.env` меняет хэш настроек всех служб с `env_file: .env` (и `postgres`, `redis`): поднимать по службам с
  `--no-deps`, не `docker compose up -d <служба>` с зависимостями.

После: `curl -s https://cord.online/ | grep -o 'name="cord-build" content="[^"]*"'` = HEAD,
`curl -fsS https://cord.online/api/v1/ping`, `ssh cord-ru "cd /opt/ModernStreamingSystem && node scripts/smoke.mjs"`,
e2e тронутого: `cd web && PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test e2e/<спек>.ts` — встречи
настоящие, не больше 10 новых встреч в час с адреса (полный набор — на стенде). Откат — команды из конца `ship.sh`.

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
