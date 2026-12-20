# Контекст Cord — общая справка для всех промптов

Снимок на 12.11.2026 (волна 1.4), сверен с кодом и с машинами. Это **кэш**: окружение (код, манифесты, `docs/`)
главнее. Если написанное здесь разошлось с кодом — верь коду и поправь этот файл.

## Что это

**Cord** — продукт для видеовстреч с интеграциями (кинозал, музыка, игры, доска, Telegram-бот). Учётных записей нет:
человек — это профиль устройства. Продукт закрытый: в том, что видит человек, нет ссылок на исходники. Репозитории на
GitHub **публичные** — только ради CI (приватным дают медленные машины и ограниченные минуты); поэтому в репозиторий не
попадают секреты и подробности ещё не закрытых слабых мест.

Два репозитория рядом в `$CORD_ROOT` (на машине разработки — `/opt`):

| Репозиторий | Что внутри | Стек |
| --- | --- | --- |
| `ModernStreamingSystem` | ядро `server/`, веб `web/`, службы `services/`, новые службы на Rust `rust/` (аналитика `insight`, агент машин `cord-agent`), контракты `contracts/`, инфраструктура `infra/`, Android `mobile/`, `docs/`, `backlog/` | Java 25 / Spring Boot 4.1, React 19 / TS / Vite 8 / Base UI / Tailwind 4, Python (FastAPI) + Go-издатель звука, Rust, LiveKit SFU 1.13.6, PostgreSQL 18, Redis 8, tusd, Caddy |
| `ModernStreamingSystem.Windows` | клиент Windows: `desktop/` — Electron, установщик NSIS; `src/Cord.*` — прежний WinUI, только наследие | TypeScript / Electron |

Точные версии — только из манифестов (`pom.xml`, `web/package.json`, `services/requirements.lock`, `rust/Cargo.toml`).

## Домены и машины (20.12.2026)

| Имя | Что это |
| --- | --- |
| **`cord.online`** | продукт — единственный адрес для людей; RTC и TURN — `rtc-msk`, `turn-msk.cord.online`; пульт — `admin.cord.online`. Имена узлов: `<id>.cord.online`, `rtc-<id>`, `turn-<id>` |
| `de`, `rtc-de`, `turn-de.cord.online` | имена холодного резерва на Hetzner (`infra/standby/promote.sh`) |
| `callcord.ru`, `rtc.callcord.ru`, `turn.callcord.ru` | стенд разработки, НТ и ПСИ на Hetzner (среда dev, с 20.12.2026): свои секреты, чистая база, дверь закрыта паролем — e2e открывают её `infra/stand/door.sh open` |
| `cordcam.ru`, `nikg.tech` | прежние имена — выведены; в код, настройки и текущие документы не возвращать |

DNS — файлом `infra/dns/zones.json` (`node scripts/dns.mjs plan|apply`); зоны у Cloudflare, все записи — серое облако.
Апекс в файле ещё не выровнен с переездом: до правки `apply` не запускать.

| Машина | Где | Роль |
| --- | --- | --- |
| **`cord-ru`** (ssh-алиас) | Москва, выделенный: i7-9700K 8 ядер, 16 ГБ, NVMe без RAID, 1 Гбит/с | **продукт** с 20.12.2026: ядро, база, шлюз, службы, бот, единственный медиаузел `main` («Москва»), экспортёры; установка — `/opt/ModernStreamingSystem`. Пульта и мониторинга на ней нет |
| Hetzner | Германия, выделенный | **стенд `callcord.ru`** (среда dev), пульт, мониторинг (ядро продукта — через SSH-туннель на `127.0.0.12`, стенд — задания `dev-*` с `env="dev"`), выход к Telegram и SoundCloud (`infra/exit-proxy/`), холодный резерв (`/opt/cord-standby/ru`, копия каждые 15 мин), сборка образов и `ship.sh`, рабочее место агентов. `/opt/ModernStreamingSystem` здесь — установка стенда и пульта (`CORD_ENV=dev`, тома `cord-stand-*`): ключей продукта в ней нет, `docker compose up -d` поднимает стенд |
| s1 (meet) | Франкфурт | выход к YouTube (`infra/youtube-proxy/`) с 20.12.2026; Cord снят 07.12.2026 (архив — `/root/cord-archive/s1-20261207/`); на машине чужие проекты — не трогать |
| s2 (A) | Франкфурт | недоступна с 15.12.2026; выход к YouTube перенесён на s1 |
| прежний `msk` | Москва | недоступен с 14.12.2026, выведен; имена `msk`, `rtc-msk`, `turn-msk` отданы `cord-ru` |
| B | Хельсинки | недоступна с 07.12.2026; узел `hel` убран из реестра и DNS |

Устройство после переезда — `docs/architecture/core-ru-2026-12.md`. Прежние машины meet и A замирали целиком на
секунды и минуты (`soft lockup` — провайдер, не код); нынешние — выделенные серверы, но любую «странность» всё равно
сначала сверять с `journalctl -k | grep 'soft lockup'`.

Выкатка: стенд — `backlog/bin/deploy.sh <службы>` на Hetzner; продукт — `backlog/bin/ship.sh <службы>` на Hetzner
(сборка здесь, готовые образы на `cord-ru`, подъём там без встреч). Порядок — `docs/RELEASE.md` §5.0 и §5.

## Куда смотреть в этой волне

- Состояние и задачи — `backlog/release-1.4/STATUS.md`, `TASKS.md`.
- Проекты: `docs/architecture/analytics-v2.md` (аналитика заново), `control-plane.md` (управление без SSH),
  `admin-console-v2.md` (пульт), `core-scale.md` (оптимизация ядра, ответ про Rust), `servers-2026-11.md` (серверы),
  `cord-architecture.cord-board` (схема для доски).

## Обязательное чтение (по мере надобности эпика)

- Репозиторий: `README.md`, `docs/architecture.md`, `docs/frontend.md`, `docs/INTEGRATIONS.md`,
  `docs/resilience.md`, `docs/capacity.md`, `docs/deployment.md`, `docs/INSTALL.md`, `docs/verification.md`,
  `docs/superpowers/specs/*` и `plans/*` (прошлые проектирования).
- Windows: `README.md`, `docs/architecture.md`, `docs/installer.md`, `docs/updating.md`.
- **Заметки о Cord**: `backlog/knowledge/memory/` (индекс — `knowledge/README.md`). Там грабли,
  на которых уже теряли часы; эпики называют свои. Справочные скиллы по частям системы —
  `backlog/knowledge/codex-skills/` (написаны для Codex; E00 переносит нужное в скиллы Claude).
- Скилл проверки вживую для Claude: `ModernStreamingSystem/web/.claude/skills/verify/SKILL.md`.

## Как проверять

- Веб: из `web/` — `npm test`, `npx tsc -b`, `npm run format:check`, `npm run build`.
  `tsc` не заменяет prettier, prettier не заменяет `tsc`.
- Ядро: JDK на хосте **нет**. `docker run --rm -v cord-m2:/root/.m2 -v
  "$CORD_ROOT/ModernStreamingSystem":/w -w /w maven:3.9.11-eclipse-temurin-25 mvn -B -pl server
  fmt:check verify` (CI требует `fmt:check`; формат — `com.spotify.fmt:fmt-maven-plugin:format`).
  Непонятная ошибка компиляции у `Contracts` — добавить `-Dmaven.compiler.fork=true`.
- Службы: тесты в контейнере; локально с `--network none`, а CI ходит в сеть — тест, который
  зовёт настоящий адрес, локально зелёный по ошибке.
- Контракты: `npm run generate:api` против ядра со springdoc (на проде springdoc выключен —
  поднять собранный образ ядра отдельным контейнером с H2 и включённым springdoc).
  Новый тип команды — в `Contracts.COMMAND_TYPES` (один список).
- Живая проверка: Playwright из `web/` против продукта
  (`PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test ...`) — встречи настоящие, не больше
  10 новых в час с адреса; без переменной конфиг поднимает пустой dev-сервер и «всё падает». Скрипты старого сервера из `web/.local/`
  (`stack.sh`, `poker-shots.mjs`, `durak-six.mjs`, `recorded/`) **не переехали** — каталог в
  `.gitignore`; нужное воссоздавать в git (`web/scripts/`). Ядро отвечает 403 на чужой `Origin` —
  dev-сервер против выкаченной установки только с подменой Origin (скилл `verify`). Скиллы проекта —
  `ModernStreamingSystem/.claude/skills/` (`cord-deploy`, `cord-verify-ui`, `cord-live-call`,
  `cord-server-tests`).
- Windows на Linux собирается частично: `Cord.Core` и тесты — да, XAML — нет; всё остальное
  проверяет Windows-CI.
- Скриншоты вёрстки: 320/390/768/1024/1280/1440/1920 (+2560×1440 для столов), обе темы,
  `scrollWidth - clientWidth` на переполнение. Скрипт — `web/scripts/shots.mjs` (скилл `cord-verify-ui`).
- Машина медленная (steal до 60 %): `tsc -b` ~10 мин, `vite build` ~14 мин, `verify` ядра ~35 мин. Во
  время работы — точечные тесты (`vitest run <файл>`, `-Dtest=…`), полный прогон — перед пушем и в CI.

## Как выкатывать

Разрешение владельца постоянное и полное (`DECISIONS.md` → «Решено владельцем»):
в конце каждой порции изменений кода — `main` обеих реп локально и на GitHub, выкатка на прод,
релиз Windows, если менялся его код, и проверка здоровья. Порядок по шагам — `docs/RELEASE.md`.

- Сначала стенд: `backlog/bin/deploy.sh <службы>` в `/opt/ModernStreamingSystem` Hetzner, затем `infra/stand/door.sh
  open`, e2e против `https://callcord.ru`, `door.sh close` (`docs/RELEASE.md` §5.0).
- Продукт — на `cord-ru`, сборка — на Hetzner (сборка рядом с живым SFU душит звонки): `backlog/bin/ship.sh <службы>`
  (`--dry-run` — холостой прогон, `--drain` — дождаться конца встреч): встречи продукта, сборка здесь с меткой
  `cord.build`, код ядра пакетом git, метки отката, образы по одному ssh на образ, сверка, `deploy.sh --prebuilt` на
  ядре. Руками `deploy.sh` на `cord-ru` не запускать. Подробно — `docs/RELEASE.md` §5.
- Веб собирается **внутрь `gateway`**; проверки и правила — `core`; кинозал и музыка — `services`, бот Telegram —
  `telegram`.
- Встречи: `backlog/bin/active-meetings.sh --env prod` на Hetzner спрашивает продукт по ssh (`.local/product-ssh`; без
  флага — тоже продукт), `--env dev` — стенд; не ответил или среда не та — выход 2, «не знаю».
- Windows: пуш в `main` репы Windows с новым номером в `desktop/package.json` — CI выпускает `desktop-vX.Y.Z`;
  затем зеркало: `backlog/bin/publish-windows.sh --desktop X.Y.Z` на Hetzner и `rsync` каталога
  `.local/windows-releases/` на `cord-ru` (`docs/RELEASE.md` → «Зеркало»).
- После выкатки: `docker compose ps` на `cord-ru`, коммит в `<meta name="cord-build">` страницы (в интерфейсе его нет),
  `smoke.mjs`, e2e тронутого против прода (полный набор — на стенде).
- CI и релизы — `gh` на Hetzner; токен в файлы и команды не вписывать.

## Жёсткие границы

- Никогда: `docker compose down -v`, force-push, `reset --hard` чужой работы, переписывание
  применённой миграции Flyway, удаление пользовательских данных, ослабление стены sniffer
  (`infra/sniffer-firewall.sh`) или CSP. Недоверенное (sniffer кинозала) — только в своей
  подсети за стеной.
- На машине — только Cord: чужие контейнеры, сервисы и каталоги не трогать.
- Новое поле в `RoomState` — `@JsonInclude(NON_NULL)`; `RoomState` уже читается с
  `ignoreUnknown`, иначе откат образа ядра ломает комнаты.
- Правила игр — в ядре (`game/`), браузер получает готовое; снимок собирается на участника
  (`snapshotFor`), чужие карты в браузер не попадают никогда.
- Кинозал: DRM, капчи, платный доступ и вход не обходим; пиратские каталоги не интегрируем;
  чужие плееры рамкой не встраиваем.
- Модерация мягкая: исключение — конец встречи, а не бан.
- Учётных записей нет и не будет в этом бэклоге (решение владельца 18.10.2026).
- Cord — продукт: ни одной ссылки на GitHub/исходники/«поставь себе» в том, что видит
  человек (интерфейс, `/download`, установщик, бот, описания).

## Грабли интерфейса

- Base UI кладёт меню и диалоги в портал в `body`: полноэкранный режим — только на документе,
  слой меню — на `Positioner` (`.menu-layer`), а не на попапе.
- Переопределения CSS по весу (`.poker.poker`) и `animation: none` поверх чужих правил уже
  ломали столы — правь исходное правило.
- Глобальное правило полей с 19.10.2026 (E03) — `:where(…)` без `range`: классы его перебивают. Модальный
  `Dialog` Base UI ставить не ниже слоя 39 — иначе он под собственной подложкой (`knowledge/memory/cord-ui-traps`).
- Прозрачная растянутая кнопка ловит нажатия; абсолютно позиционированное поверх мест — тоже.
- e2e ждут текст «В эфире» (13 спеков) — меняя бейдж, переведи ожидание на устойчивый признак.
- Плееру кинозала нужен `hover()` перед нажатием: пульт прячется через 2,8 с.
