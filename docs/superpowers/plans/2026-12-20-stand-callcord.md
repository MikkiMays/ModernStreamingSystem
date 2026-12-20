# Стенд `callcord.ru` на Hetzner и среды «прод / дев» — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** на Hetzner работает стенд разработки, НТ и ПСИ `callcord.ru` (полный стек, свои секреты, чистая база) рядом с
пультом и мониторингом продукта; выкатка, вопрос «идут ли встречи», мониторинг, пульт и аварийный подъём явно различают
среды `prod` (продукт `cord.online` на `cord-ru`) и `dev` (стенд здесь).

**Architecture:** установка Hetzner (`/opt/ModernStreamingSystem`) становится стендом: её `.env` получает новые секреты и
имена `callcord.ru`, ключ `CORD_ENV=dev` и наложение `compose.stand.yaml`, которое переводит тома базы, вложений и данных
служб на свои имена (`cord-stand-*`). Устаревшая копия продукта остаётся нетронутой в прежних томах
`modern-streaming_*`; ключей продукта в `.env` Hetzner больше нет — поэтому `docker compose up -d` здесь поднимает стенд,
а не второе ядро продукта. Метрики стенда — свои задания `dev-*` с меткой `env="dev"`; правила vmalert и источник
Grafana продукта отсекают `env="dev"` параметром запроса `extra_filters`. Продукт обслуживается из Hetzner скриптом
`ship.sh` (готовые образы по ssh), а при смерти `cord-ru` — `promote.sh`, который останавливает стенд и собирает
`.env` продукта из копии резерва.

**Tech Stack:** Docker Compose 5.8 (наложение файлов, `name:` томов), bash, Node 24 (`node --test`), Python 3.12
(пульт, pytest), VictoriaMetrics/vmalert 1.154 (`extra_filters[]`), Grafana 13 (`customQueryParameters`).

**Spec:** задание главной сессии 20.12.2026 (слова владельца: «callcord.ru будет как ДЕВ стенд… разделить ПРОД и ДЕВ»),
устройство после переезда — `docs/architecture/core-ru-2026-12.md`, пакет Б — `docs/superpowers/plans/2026-12-20-core-to-ru.md`,
журнал решений — `/opt/cord-ops/ledgers/2026-12-20-core-ru/progress.md`.

## Global Constraints

- Никогда: `docker compose down -v`, force-push, правка применённой миграции, сужение лестницы кодеков.
- Секреты (`.env`, `.local/`, пароли) не печатаются ни скриптами, ни в журнале; адресов машин в документах репозитория нет
  (в `infra/dns/zones.json` — можно).
- Данные людей на стенд не попадают; устаревшая копия продукта в томах `modern-streaming_{database,uploads,services-data}`
  не удаляется (удаление — только словом владельца).
- На `cord-ru` — только чтение и холостой прогон `ship.sh` при пустом `active-meetings.sh` продукта; в продукт уходит
  только образ, равный работающему (сверка `docker image inspect`).
- Перед каждым изменением установки Hetzner — копия `.env`, `infra/generated`, `.local` в `/root/before-stand-20261220/`.
- После применения работают: пульт `admin.cord.online`, туннель ядра, выход Telegram, клиент YouTube, таймер резерва
  (Gatus «внутри»/«выходы» = 1, `up{machine="main"}` = 1 по всем заданиям ядра, `promote.sh --check`).
- Комментарии, документы и коммиты — по-русски; автор коммитов `Claude <noreply@anthropic.com>`; не пушить, не сливать.

## Решения (цена ошибки)

- **Р1. Стенд — сама установка Hetzner, а не вторая рядом.** Все службы в сети хоста с жёсткими портами (8080, 5432, 6379,
  443…): две установки на одной машине не уживутся без переписывания портов. Пульт и мониторинг остаются службами той же
  установки, шлюз и edge общие (`admin.cord.online` + `callcord.ru`). Цена: выкатка шлюза стенда перезапускает и шлюз
  пульта (секунды).
- **Р2. Своя база — свои тома через наложение `compose.stand.yaml`** (`cord-stand-database`, `-uploads`,
  `-services-data`). Тома продукта с копией на 20.12 14:53 остаются как есть: Docker не переименовывает тома, а удалять
  копию без слова владельца нельзя. `certificates` общий (сертификаты пульта и стенда), `fleet-data`, `metrics`,
  `grafana`, `alerts` — пульта. Цена: копия занимает место (≈ 76 МБ), пока владелец не скажет.
- **Р3. Секреты стенда — новые все ключевые:** `SESSION_SECRET`, `INTERNAL_SECRET`, `DATABASE_PASSWORD`, `REDIS_PASSWORD`,
  `LIVEKIT_API_KEY`/`_SECRET`, `LIVEKIT_METRICS_PASSWORD`, `ANALYTICS_PROBE_KEY`, `FLEET_KEY`, `ADMIN_PASSWORD`. Пароль
  метрик SFU продукта — отдельным `PRODUCT_LIVEKIT_METRICS_PASSWORD` (только чтение метрик). Цена: прежние сессии
  устройств Hetzner недействительны — на стенде их и не должно быть.
- **Р4. Дверь стенда — `ACCESS_PASSWORD`, по умолчанию закрыта; e2e открывают её на срок** (`infra/stand/door.sh open
  120`, закрытие — таймером systemd). e2e (`connect`, `meeting`) рассчитаны на сервер без пароля, а открытый навсегда стенд
  — бесплатный сервер встреч для посторонних. `ADMISSION_OPEN=true`. Пределы для e2e — настройками: `ABUSE_IP_ROOMS_CREATED=200
  per hour`, `ABUSE_IP_OPEN_ROOMS=40`, `ABUSE_PROFILE_ROOMS_CREATED=60 per hour`. Цена: открытие и закрытие — перезапуск ядра
  стенда (≈ минута).
- **Р5. Бот стенда выключен:** `.local/telegram-online.env` на Hetzner нет; `SUPPORT_TELEGRAM_CHAT_ID` из `.env` стенда
  убран.
- **Р6. Реестр медиаузлов стенда пуст** (неявный узел `main` из `LIVEKIT_URL`): прежний реестр Hetzner вёл клиентов на
  `wss://cord.online` и к мёртвому `msk`; он уходит в копию `/root/before-stand-20261220/`. `CSP_NODES` пуст.
- **Р7. Выбор среды в `active-meetings.sh` — `--env prod|dev` (или `CORD_TARGET`).** Среда установки — `CORD_ENV` в `.env`
  (нет — `prod`). Без выбора на машине с `.local/product-ssh` вопрос идёт продукту (как сейчас: продукт никогда не получит
  ложное «встреч нет») и сказано, как спросить стенд. `deploy.sh` всегда спрашивает про ту установку, которую выкатывает
  (`--env <своя>`). Несовместимый выбор (стенд на машине продукта, продукт без `product-ssh`) — «не знаю», выход 2.
- **Р8. Метрики стенда:** задания `dev-core dev-livekit dev-gateway dev-tusd dev-services dev-telegram dev-insight
  dev-probe dev-postgres dev-redis`, метки `{machine: %{HUB_MACHINE}, kind: local, env: dev}`. Каждая группа правил
  `cord.yml` — `params: {extra_filters: ['{env!="dev"}']}`; источник Grafana по умолчанию — `customQueryParameters`
  с тем же фильтром. Машина, мониторинг и контейнеры Hetzner (`node`, `cadvisor`, `gatus`…) — без `env`: их оповещения
  нужны (на машине пульт, выход и резерв). Gatus стенда не проверяет. Цена: на графиках продукта стенда нет; дашборды
  стенда — следующая задача.
- **Р9. Аварийный подъём на машине стенда:** RTC/TURN — `rtc-de`/`turn-de.cord.online` (имена есть в зоне продукта,
  сертификаты edge возьмёт сам), не `rtc.callcord.ru`: имена продукта — в зоне продукта, CSP и каталог не смешивают
  домены. `.env` продукта — из копии резерва (`config/env`) с ключами машины Hetzner; тома — прежние
  `modern-streaming_*` (копия 20.12 заменяется свежим дампом — тем же, чем подъём был всегда); стенд останавливается, его
  `.env` и тома сохраняются. Реестр узлов после подъёма пуст (неявный узел).
- **Р10. DNS:** зона `callcord.ru` в `zones.json` — апекс, `rtc`, `turn` (TTL 60, новое поле `hostsTtl`), почта закрыта,
  CAA. `www` и `admin.callcord.ru` не нужны (пульт один — `admin.cord.online`, переключатель сред внутри); их записи —
  «лишние» в `dns.mjs plan`, удаление — владелец (классификатор не пускает удаление DNS).

## Review Focus

1. Агент на Hetzner зовёт голый `active-meetings.sh` перед выкаткой продукта — ответ продукта, не стенда (Task 3: случай
   «без --env при product-ssh — продукт»).
2. `deploy.sh core` на Hetzner при идущих встречах продукта и пустом стенде — выкатывает стенд, не ждёт продукт
   (Task 3: deploy зовёт `--env dev`).
3. Стенд упал (ядро, база, бот без токена) — ни одного оповещения продукта (Task 6: тест vmalert с рядами `env="dev"`).
4. `ship.sh` при разошедшихся коде или метке образа — отказ до `up` на ядре (Task 5: тесты `--prebuilt` и `ship.sh`).
5. `promote.sh --go` на машине стенда — продукт получает ключи продукта, а не стенда, и тома продукта, а не стенда
   (Task 7: тест сборки `.env` и отсутствия `COMPOSE_FILE`).

---

### Task 1: роль «пульт + стенд» — тома стенда и `.env` стенда

**Files:**
- Create: `compose.stand.yaml`, `infra/stand/compose-test.sh`, `scripts/stand.mjs`, `scripts/stand.test.mjs`
- Modify: `.github/workflows/verify.yml` (шаг «Validate the monitoring profile» — `bash infra/stand/compose-test.sh`,
  список `node --test` — `scripts/stand.test.mjs`)

**Interfaces:**
- Produces: `.env` стенда — `CORD_ENV=dev`, `COMPOSE_FILE=compose.yaml:compose.stand.yaml`; файл `.local/stand/access-password`
  (0600). `scripts/stand.mjs` экспортирует:
  - `STAND_SECRETS: string[]` — десять ключей Р3;
  - `standEnv(text: string, opts: {productEnv?: string}, rand?: (key) => string) -> string` — `.env` стенда из текущего;
  - `checkStand(text: string, productText: string|null) -> {name: string, ok: boolean}[]`;
  - `productEnvForHub(productText: string, standText: string) -> string` — `.env` продукта на машине стенда (Task 7).
  CLI: `node scripts/stand.mjs env [--product-env=<файл>]` (пишет `.env` 0600 и `.local/stand/access-password`, печатает
  только имена изменённых ключей), `check [--product-env=<файл>]` (строки `OK|FAIL <проверка>`, выход 1 при FAIL),
  `product-env --from=<файл> --out=<файл>`.

- [ ] **Step 1: тест `compose-test.sh`** (как `roles-test.sh`: копия `compose.yaml` и `compose.stand.yaml` во временный
  каталог, `.env` из заглушек): с `COMPOSE_FILE=compose.yaml:compose.stand.yaml` у `docker compose config --format json`
  `volumes.database.name == "cord-stand-database"`, `uploads` → `cord-stand-uploads`, `services-data` →
  `cord-stand-services-data`, у `certificates`, `fleet-data`, `metrics` имя прежнее (`modern-streaming_<том>`); без
  наложения — все тома `modern-streaming_<том>`; набор служб с наложением равен набору без него.
- [ ] **Step 2: тест `stand.test.mjs`:** `standEnv` меняет все `STAND_SECRETS` (ни одно значение не равно прежнему), не
  трогает `ADMIN_HOST`, `GRAFANA_PASSWORD`, `MONITORING_CORE_ADDR`, `CINEMA_PROXY_YOUTUBE`, `PG_SHARED_BUFFERS`; ставит
  `CORD_ENV=dev`, `COMPOSE_FILE`, `ADMISSION_OPEN=true`, `ACCESS_PASSWORD` (не пусто), три `ABUSE_*` из Р4, пустой
  `CSP_NODES`; убирает `SUPPORT_TELEGRAM_CHAT_ID`; `PRODUCT_LIVEKIT_METRICS_PASSWORD` — из `opts.productEnv`, без него — прежний
  `LIVEKIT_METRICS_PASSWORD`; на `.env` с `APP_HOST=cord.online` — исключение. `checkStand`: свежий `standEnv` при копии
  продукта — все `ok`; совпавший с продуктом `INTERNAL_SECRET`, `APP_HOST=cord.online`, нет `COMPOSE_FILE` — `ok:false` с
  именем проверки.
- [ ] **Step 3:** оба теста — FAIL.
- [ ] **Step 4:** `compose.stand.yaml` (только верхний `volumes:` с `name:`) и `scripts/stand.mjs` (секреты — генераторами
  `configure.mjs`: `randomBytes(32).hex`, ключ LiveKit `API` + 9 байт hex, пробный ключ — base64url).
- [ ] **Step 5:** тесты — PASS; `docker compose -f compose.yaml -f compose.stand.yaml config --quiet` с заглушками.
- [ ] **Step 6:** коммит «Стенд на машине пульта: свои тома базы и файлов, свой .env (секреты, пределы, дверь)».

### Task 2: дверь стенда

**Files:** Create: `infra/stand/door.sh`, `infra/stand/door-test.sh`; Modify: `.github/workflows/verify.yml`.

**Interfaces:**
- Consumes: `.local/stand/access-password`, `CORD_ENV=dev` (Task 1).
- Produces: `infra/stand/door.sh open [минуты=120, 1–720] | close | status`. `open`: `ACCESS_PASSWORD=` в `.env`,
  пересоздание ядра (`docker compose up -d --no-deps core`, ожидание здоровья до 10 мин), `systemd-run
  --unit=cord-stand-door-close --on-active=<N>m … door.sh close`, `.local/stand/door-open-until`; повторное `open` при открытой
  двери — только новый срок, без перезапуска. `close`: пароль из файла в `.env`, пересоздание ядра, таймер снят. `status`:
  «закрыта» | «открыта до HH:MM UTC». Не стенд (`CORD_ENV` ≠ `dev`) — выход 2 без единого вызова docker.

- [ ] **Step 1: тест** (ловушки `docker`, `systemd-run`, `systemctl`): не стенд → 2, docker не зван; `open 90` → в `.env`
  `ACCESS_PASSWORD=` пусто, docker `compose up -d --no-deps core`, systemd-run с `--on-active=90m`; повторный `open` → docker не
  зван; `close` → `ACCESS_PASSWORD` равен файлу, `systemctl stop cord-stand-door-close.timer`; `open 0`, `open 721`, `open x` →
  2; `status` после `close` — «закрыта»; пароль ни разу не в выводе.
- [ ] **Step 2:** FAIL → **Step 3:** реализация → **Step 4:** PASS.
- [ ] **Step 5:** коммит «Стенд: дверь закрыта паролем, e2e открывают её на срок».

### Task 3: среда в `active-meetings.sh` и `deploy.sh`

**Files:** Modify: `backlog/bin/active-meetings.sh`, `backlog/bin/active-meetings-test.sh`, `backlog/bin/deploy.sh`,
`services/fleet/fleet/catalog.py` (+ его тест в `services/fleet/tests/test_catalog.py`).

**Interfaces:**
- Produces: `active-meetings.sh [--env prod|dev] [--node <id>] [прочее — как было]`; `CORD_TARGET=prod|dev` — если флага
  нет. Таблица (локальная среда = `CORD_ENV` из `.env`, по умолчанию `prod`):
  выбор = локальной → локальный вопрос; выбор `prod`, локальная `dev`, есть `product-ssh` → ssh с `--env prod`; выбор
  `prod` без `product-ssh` при локальной `dev` → 2; выбор `dev` при локальной `prod` → 2; без выбора: есть `product-ssh` →
  продукт (в stderr — «стенд здесь: --env dev»), нет → локальный. Неизвестное значение `--env` → 2.
  `deploy.sh` зовёт `active-meetings.sh --env <CORD_ENV установки>`. Пульт: операция «Идущие встречи» и выкатка машины
  передают `--env dev` машинам среды `dev`, `--env prod` — остальным.

- [ ] **Step 1: случаи теста:** `CORD_ENV=dev` + `product-ssh` + `--env dev` → docker зван из установки, ssh нет;
  `--env prod` → ssh с `active-meetings.sh --env prod`; без выбора → ssh и «--env dev» в выводе; `CORD_TARGET=dev` без
  флага → локально; `--env dev` на установке без `CORD_ENV` → 2, ни docker, ни ssh; `--env prod` при `CORD_ENV=dev` без
  `product-ssh` → 2; `--env qa` → 2; `--node de --env dev` → локальный SQL с узлом; прежние случаи — как были. Тест пульта:
  `_active_meetings` машины роли `dev+admin` даёт `["backlog/bin/active-meetings.sh", "--env", "dev"]`.
- [ ] **Step 2:** FAIL → **Step 3:** реализация (разбор аргументов циклом; `--env` вынимается, остальное — как есть) →
  **Step 4:** PASS (оба теста, тесты пульта).
- [ ] **Step 5:** коммит «active-meetings: явная среда (--env prod|dev); deploy спрашивает про ту установку, что выкатывает».

### Task 4: `deploy.sh --build-only | --prebuilt` и метка `cord.build`

**Files:** Modify: `compose.yaml` (`build.labels: {cord.build: '${CORD_BUILD:-}'}` у `gateway core services sniffer insight
telegram fleet probe`), `backlog/bin/deploy.sh`; Create: `backlog/bin/deploy-test.sh`; Modify: `verify.yml`.

**Interfaces:**
- Produces: `deploy.sh [--drain] [--build-only|--prebuilt] <службы>`; `--build-only` с `--prebuilt` или с `--drain` →
  выход 2. `--build-only`: сборка с `CORD_BUILD=<HEAD>`, без вопроса о встречах и подъёма. `--prebuilt`: без сборки; у
  каждого `modern-streaming-<служба>:latest` метка `cord.build` = `git rev-parse --short HEAD`, иначе выход 1 до любого
  `up`; дальше — прежние встречи, блокировка, подъём, здоровье, сверка бандла.

- [ ] **Step 1: тест** (ловушки `docker`, `git`, `flock`, `active-meetings.sh` в копии установки): `--prebuilt core` с
  меткой ≠ HEAD → 1 и нет `compose up`; = HEAD → `compose up -d --no-deps core`, нет `compose build`; `--build-only core` →
  один `compose build core`, нет `up`, active-meetings не зван; `--build-only --prebuilt` → 2; обычный `deploy.sh core` на
  установке `CORD_ENV=dev` зовёт `active-meetings.sh --env dev`.
- [ ] **Step 2:** FAIL → **Step 3:** реализация → **Step 4:** PASS; `docker compose config --quiet`.
- [ ] **Step 5:** коммит «Выкатка: сборка без подъёма и подъём готовых образов с проверкой метки коммита».

### Task 5: `ship.sh` — выкатка продукта с машины сборки

**Files:** Create: `backlog/bin/ship.sh`, `backlog/bin/ship-test.sh`; Modify: `verify.yml`.

**Interfaces:**
- Consumes: `deploy.sh --build-only/--prebuilt` (Task 4), `active-meetings.sh --env prod` (Task 3), `.local/product-ssh`.
- Produces: `backlog/bin/ship.sh [--drain] [--dry-run] [--no-build] <службы>` — службы только из `gateway core services
  sniffer insight telegram probe`. Порядок: встречи продукта (`--env prod`; идут и нет `--drain`/`CORD_DEPLOY_FORCE=1` — 1;
  «не знаю» — 1) → сборка (`deploy.sh --build-only`, кроме `--no-build`) → код: HEAD ядра ≠ здешнего — `git bundle create`
  → `ssh … git fetch <bundle> && git merge --ff-only FETCH_HEAD`, затем HEAD равны → образы: ID здесь и там равны — «уже
  там»; иначе на ядре метка отката `cord-rollback-<UTC>-<служба>:latest`, затем `docker save | zstd -T0 | ssh … 'zstd -dc |
  docker load'`, не больше 4 одновременно → сверка ID → `ssh … backlog/bin/deploy.sh [--drain] --prebuilt <службы>`.
  `--dry-run`: ничего не меняет на ядре, кроме загрузки образов, ID которых там уже равен здешнему (загрузка такого образа —
  без изменений: проверка канала); печатает шаги, которые сделал бы.

- [ ] **Step 1: тест** (ловушки `ssh`, `docker`, `git`, `zstd`, `deploy.sh`): нет `product-ssh` → 2; служба `fleet` → 2;
  встречи продукта идут → 1, ssh только вопрос; `--dry-run` при равных ID → в журнале ssh есть `docker load`, нет
  `docker tag`, нет `deploy.sh`, нет `git fetch`; `--dry-run` при разных ID → нет `docker load`; обычный прогон при разных
  ID → `docker tag modern-streaming-core:latest cord-rollback-…-core:latest` раньше `docker load`, затем
  `deploy.sh --prebuilt core`; ID после загрузки разошлись → 1, `deploy.sh` не зван; пять служб — не больше четырёх загрузок
  одновременно (ловушка считает одновременные).
- [ ] **Step 2:** FAIL → **Step 3:** реализация → **Step 4:** PASS; `bash -n`.
- [ ] **Step 5:** коммит «ship.sh: продукт получает готовые образы с машины сборки — параллельно, с меткой отката и сверкой».

### Task 6: мониторинг — стенд своими заданиями, продукт без стенда

**Files:** Modify: `infra/monitoring/scrape.hub.yml`, `infra/monitoring/rules/cord.yml`,
`infra/monitoring/grafana/provisioning/datasources/*.yml`, `scripts/scrape-roles.test.mjs`; Create:
`infra/monitoring/tests/cord-stand.test.yml`; Modify: `verify.yml` (третий файл vmalert-tool).

**Interfaces:**
- Produces: задания Р8 в `scrape.hub.yml` (порты и пути — как у одноимённых без `dev-` в `scrape.yml`; `dev-livekit` —
  127.0.0.1:6789, пароль `%{LIVEKIT_METRICS_PASSWORD}` — стенда); у каждой группы правил `params.extra_filters`.

- [ ] **Step 1: тесты.** `scrape-roles.test.mjs`: у каждого `dev-<job>` в `scrape.hub.yml` есть `<job>` в `scrape.yml` с тем
  же портом, цель `127.0.0.1`, метки `env: dev` и `kind: local`; в `scrape.yml` нет `dev-`; в `cord.yml` у каждой группы
  строка `extra_filters: ['{env!="dev"}']`. `cord-stand.test.yml`: ряды `up{job="core",env="dev"}=0`,
  `up{job="dev-core",env="dev"}=0`, `pg_up{env="dev"}=0`, `cord_telegram_polling{env="dev"}=0` 30 минут — ни одного
  оповещения (`exp_alerts: []` для `CoreDown`, `PostgresDown`, `TelegramNotPolling`); `pg_up{machine="main",kind="remote"}=0`
  — горит `PostgresDown`.
- [ ] **Step 2:** FAIL → **Step 3:** правки (источник Grafana: `customQueryParameters:
  'extra_filters%5B%5D=%7Benv%21%3D%22dev%22%7D'`) → **Step 4:** PASS; `-dryRun` VictoriaMetrics и vmalert как в CI.
- [ ] **Step 5:** коммит «Мониторинг: стенд — задания dev-* с env=dev; правила и Grafana продукта стенд не видят».

### Task 7: аварийный подъём продукта на машине стенда

**Files:** Modify: `infra/standby/promote.sh`, `infra/standby/standby-test.sh`.

**Interfaces:**
- Consumes: `productEnvForHub` (Task 1) через `node scripts/stand.mjs product-env`.
- Produces: на установке с `CORD_ENV=dev` `--check` печатает: стенд остановится (тома `cord-stand-*` и `.env` стенда
  сохраняются в `.local/stand/`), тома продукта (копия 20.12) заменит дамп, имена `cord.online` / `rtc-de` / `turn-de`.
  `--go` до шага 1: `.env` → `.local/stand/env.<UTC>`, стоп стенда, `.env` = `productEnvForHub(config/env, .env стенда)`
  (ключи машины: `PUBLIC_IP ADMIN_HOST GRAFANA_PASSWORD PG_SHARED_BUFFERS PG_EFFECTIVE_CACHE_SIZE SFU_MEMORY SFU_GOMEMLIMIT
  CINEMA_PROXY_YOUTUBE`; `COMPOSE_PROFILES=admin,monitoring`; убраны `MONITORING_* HUB_MACHINE FLEET_NODES_DIR COMPOSE_FILE
  CORD_ENV PRODUCT_LIVEKIT_METRICS_PASSWORD ACCESS_PASSWORD ABUSE_*`), `.local/product-ssh` убран; том сертификатов
  дополняется, а не стирается; `configure.mjs … --rtc=rtc-de.cord.online --turn=turn-de.cord.online --admin=<ADMIN_HOST>`.

- [ ] **Step 1: тест:** установка-стенд с `config/env` продукта в копии: `--check` не меняет ни одного файла (хеши) и
  называет стенд и `rtc-de`; `--go` → `.env` без `COMPOSE_FILE`, `CORD_ENV`, `MONITORING_`, с `INTERNAL_SECRET` продукта,
  `PUBLIC_IP` стенда; `.local/stand/env.*` есть; `.local/product-ssh` нет; `node scripts/configure.mjs` зван с
  `--rtc=rtc-de.cord.online`; прежние случаи — как были.
- [ ] **Step 2:** FAIL → **Step 3:** реализация → **Step 4:** PASS.
- [ ] **Step 5:** коммит «Резерв: подъём продукта на машине стенда — стенд в сторону, ключи продукта из копии».

### Task 8: пульт — среды машин и встреч

**Files:** Modify: `services/fleet/fleet/machines.py`, `fleet_map.py`, `metrics.py`, `app.py`; Test:
`services/fleet/tests/test_after_move.py`.

**Interfaces:**
- Produces: поле машины `"env": "prod"|"dev"` в `FLEET_MACHINES` (нет — по роли: `dev+admin` → `dev`, иначе `prod`);
  `Machine.env`; `environment(m)` возвращает `"dev"|"product"` по нему (прежние имена API); `view()` — ключ
  `environment`. `source_of`: при `env="dev"` имя задания без `dev-`. `/api/fleet/live` — ещё `totalsByEnvironment:
  {product: {...}, dev: {...}}` (каждая — `live_totals` только своих машин). Новый `GET /api/fleet/environments` — список
  сред: `{id, title, machines: [id…], core: id|null}`.

- [ ] **Step 1: тесты:** `env` в JSON перекрывает роль; неверное значение — `ValueError`; `source_of({"job":"dev-core","env":"dev"})
  == "core"`, `{"job":"dev-livekit","env":"dev"}` → `"sfu"`, `{"job":"dev-core"}` без env → `None`; `/live` — у среды `dev`
  встречи только машины `de`; `/environments` — две среды, ядро продукта `main`, стенда `de`.
- [ ] **Step 2:** FAIL → **Step 3:** реализация → **Step 4:** все тесты пульта PASS (образ `--target test`).
- [ ] **Step 5:** коммит «Пульт: среда машины явно, встречи и метрики стенда — среде dev».

### Task 9: DNS-зона `callcord.ru`

**Files:** Modify: `infra/dns/zones.json`, `scripts/dns.mjs` (`hostsTtl`), `scripts/dns.test.mjs`.

- [ ] **Step 1: тест:** `expand("callcord.ru", …)` из файла — A апекса и `rtc`, `turn` с TTL 60, нет `www` и `admin`, MX `.`,
  SPF, DMARC, три CAA; тест «файл зон» — две зоны.
- [ ] **Step 2:** FAIL → **Step 3:** правки → **Step 4:** PASS; `dns.mjs plan` (только чтение, если токен есть) или сверка
  с записями Cloudflare плагином — лишние только `www`, `admin`.
- [ ] **Step 5:** коммит «DNS как код: зона стенда callcord.ru».

### Task 10: применение на Hetzner

- [ ] **Step 1:** копия `.env`, `infra/generated`, `.local` → `/root/before-stand-20261220/` (0700).
- [ ] **Step 2:** установка на коммит ветки (`git checkout --detach <HEAD ветки>`), `node scripts/stand.mjs env
  --product-env=/opt/cord-standby/ru/config/env`; `infra/generated/nodes` → копия, каталог пуст; `node scripts/configure.mjs
  --refresh --mode=strict --app=callcord.ru --rtc=rtc.callcord.ru --turn=turn.callcord.ru --ip=<Hetzner> --admin=admin.cord.online`;
  `node scripts/stand.mjs check --product-env=…` — все OK.
- [ ] **Step 3:** `.local/fleet.env`: машина `de` — `env: dev`, ядро `http://127.0.0.1:8080`, `FLEET_CORE_DE=key:<FLEET_KEY стенда>`.
- [ ] **Step 4:** `docker compose up -d` (стенд, пульт, мониторинг); здоровье; сертификаты трёх имён; `docker compose
  restart edge livekit`.
- [ ] **Step 5:** проверки: `curl https://callcord.ru/api/v1/ping`, `cord-build`, `node scripts/smoke.mjs`, `door.sh open`,
  e2e `connect download meeting` против `https://callcord.ru`, `door.sh close`; продукт: Gatus «внутри»/«выходы» = 1,
  `up{machine="main"}` = 1, оповещений от стенда нет, `promote.sh --check`, `ship.sh --dry-run gateway insight` при пустом
  `active-meetings.sh --env prod`.

### Task 11: документы и правила

**Files:** Modify: `docs/architecture/core-ru-2026-12.md` (раздел «Стенд»), `docs/RELEASE.md`, `AGENTS.md`,
`backlog/CONTEXT.md`, `.claude/skills/cord-deploy/SKILL.md`, `backlog/OWNER-ACTIONS.md` (лишние записи DNS); Create:
`backlog/journal/2026-12-20-stand-callcord.md`; вне репозитория — `/opt/CLAUDE.md` (правило 0).

- [ ] **Step 1:** `grep -n "никогда .docker compose up -d. без списка" /opt/CLAUDE.md docs AGENTS.md backlog/CONTEXT.md` — после
  правки нет; во всех — `ship.sh`, `--env`, `door.sh`.
- [ ] **Step 2:** коммит «Документы: стенд callcord.ru, среды prod/dev, ship.sh, подъём продукта на машине стенда».
