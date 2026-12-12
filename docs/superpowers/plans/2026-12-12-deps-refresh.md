# Освежение зависимостей, базовых образов и проверок выходов — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** в образах, которые собирает Cord, и в его lock-файлах не остаётся находок `osv-scanner` с выпущенным
исправлением (кроме записанных исключений с причиной), а Gatus замечает настоящую поломку выходов к YouTube (s2), ivi и
Яндекс Музыке (squid на msk).

**Architecture:** версии поднимаются точечно, по службам. Каждая задача правит свой манифест или Dockerfile. До правки
скан показывает находку, после правки её нет. Затем идут проверки службы, и задача коммитится отдельно. Выкатка — по
одной службе, без встреч, с одним набором меток отката на весь поток. «Готово» определяет `osv-fixable.py` (задача 0):
он читает вывод того же `osv-scanner`, которым делали аудит 12.12.2026.

**Tech Stack:** Spring Boot 4.1 (Maven в контейнере), Rust 1.99.1 (cargo в контейнере), Python 3.12 + `uv`,
Go 1.26.12, npm (Node 24.11.1), Caddy 2.11, Gatus 5.37, osv-scanner 2.7.1, govulncheck.

**Spec:** `/opt/cord-ops/ledgers/2026-12-12-telegram-audit/brief-plan-deps.md`; раздел «Освежение зависимостей и
мониторинга» в `…/triage.md` того же каталога; сканы аудита — `…/osv.json`, `…/deployed/img-*.json`,
`…/deployed/*-requirements.txt`, `…/go-static.txt`.

## Global Constraints

- Поток начинается после шага 3.1 (`docs/superpowers/plans/2026-12-12-telegram-step3-1-hardening.md`): шаг слит в
  локальный `main` и выкачен. Worktree — `/opt/.worktrees/deps-refresh`, ветка `chore/deps-refresh` от **локального**
  `main`: GitHub закрыт, `origin` отстал. Пушей нет, слияние делает главная сессия.
- Документы, комментарии и коммиты — по-русски, в стиле соседних. Автор — `Claude <noreply@anthropic.com>`, в конце
  сообщения — `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Вне объёма, не трогать: `services/telegram/**` (его образ Go освежает шаг 3.1; после его слияния Ruling 5/7 вернул
  в поток `x/sys` и рабочую базу службы — задача 3, выкатка — задача 8), `livekit/livekit-server` и лестницу
  кодеков (`docs/codecs.md`), `mobile/**`, репу Windows, сторонние образы compose (postgres, redis, edge
  `livekit/caddyl4`, стек мониторинга).
- Секреты: значения `.env` не печатать. В команды они попадают так: `export X="$(sed -n 's/^X=//p' .env)"`, затем
  `docker run -e X`. `docker compose config` — только с `--quiet`, иначе он печатает пароли из `environment`.
- Тяжёлое (`docker build`, `mvn verify`, `tsc -b`, `vite build`, `cargo test`) — только когда
  `backlog/bin/active-meetings.sh` вернул 0, по одному процессу, в фоне. Ждать по PID или по итоговому файлу, но не
  через `pgrep -f` по тексту своей же команды.
- Проверочные образы — под своим тегом `cord-<служба>-test:deps`, никогда `modern-streaming-*`. На продукт образ
  попадает только через `backlog/bin/deploy.sh`.
- Digest базы: `docker buildx imagetools inspect <тег> | sed -n 's/^Digest: *//p'`. Перед правкой Dockerfile снять его
  заново. Если тег к исполнению пересобран, взять новый digest того же тега и указать его в коммите.
- Сканы — тем же `/opt/cord-ops/bin/osv-scanner` (2.7.1). Результаты кладутся в
  `/opt/cord-ops/ledgers/2026-12-12-deps-refresh/{before,after}/`, не в репозиторий. Журнал исполнения —
  `$WT/.superpowers/sdd/2026-12-12-deps-refresh/progress.md`.
- Задачу 3 (издатель музыки — медиа) исполняет и проверяет Fable (`/opt/CLAUDE.md`). Одновременно — не больше двух
  субагентов.

## Решения

- **Р1.** Ядро: меняется только родитель, 4.1.1 → 4.1.3. Явные `jackson-databind` и `jackson-datatype-jsr310` 2.22.3
  остаются: находок в них нет. `jackson-core` 2.x приходит из BOM (2.21.8). Почему: так меньше всего изменений, а смесь
  2.21/2.22 работает на продукте с 09.11. Цена ошибки: выравнивание Jackson 2 откладывается на отдельную правку.
- **Р2.** Сборочные ступени `maven:3.9.11-eclipse-temurin-25` (`407c4423…`), `node:24.11.1-alpine3.22` (`2867d550…`) и
  `rust:1.99.1-slim-bookworm` (`f2c004e3…`) не меняются: у этих тегов уже последний digest, а версии Node и Rust
  закреплены проектом. В рабочий образ из этих ступеней попадает только результат сборки. Исключение — Go: его
  стандартная библиотека вшита в бинарь, поэтому `golang` поднимается.
- **Р3.** Издатель музыки: LiveKit Go SDK 2.18.1 → 2.20.1, а не один `pion/dtls`. Почему:
  - исправленный dtls (≥ 3.1.13) перешёл на `pion/transport/v5`, а webrtc 4.2.15 из SDK 2.18.1 осталась на v4;
  - в SDK 2.20.1 LiveKit уже свела проверенную связку: dtls 3.1.15 и webrtc 4.2.26;
  - всё API, которым пользуется издатель (`NewLocalTrack`, `LocalTrack.Codec`, `ConnectToRoomWithToken`, `WithCodecs`,
    `WithAutoSubscribe`, `WithConnectTimeout`, `WithRTCPHandler`, `TrackPublicationOptions{Stereo, DisableDTX}`), в
    2.20.1 то же самое — сверено по исходнику с proxy.golang.org;
  - режим одного PeerConnection, как и раньше, включается только опцией; «failover» работает только для хостов
    LiveKit Cloud.

  Цена ошибки: музыка во встречах (стерео, RED) и зонд. Её ловят тест задачи 3, метрики `cord_probe_*` и
  прослушивание; откат — метка образа.
- **Р4.** `cel-go` поднимается через `buf.build/go/protovalidate` 1.3.0: эта версия сама требует `cel-go` 0.30.0, а
  1.2.0 собрана под 0.28.
- **Р5.** `cryptography` 46.0.5 → 51.0.1: часть находок закрыта только в 49.0.0 и 50.0.0 (PKCS#7). Служба берёт из
  пакета лишь `Fernet`, `MultiFernet` и `InvalidToken` (`keys.py`, `yandex.py`, `accounts.py`). Цена ошибки: не
  откроется хранилище аккаунтов; это ловит `tests/test_keys.py`.
- **Р6.** Транзитивные Python-пакеты, на которые указал osv, получают нижние границы прямо в `requirements.txt`
  (отдельным блоком с комментарием). Lock пересобирается `uv pip compile` с `--upgrade-package` только для них, так что
  остальные версии не двигаются. `fleet/requirements.lock` переходит с pip-compile на тот же `uv`; версии в нём
  остаются прежними.
- **Р7.** `pip` убирается из рабочих Python-образов (`pip uninstall -y pip` и колесо
  `ensurepip/_bundled/pip-*.whl`) в том же `RUN`, где ставятся зависимости. В работе он не нужен, а его 12 находок
  (закрыты только в 26.2) иначе возвращались бы с каждой новой базой. Цена ошибки: внутри контейнера нельзя
  `pip install`.
- **Р8.** В рабочих ступенях на Debian и Alpine перед установкой своего выполняется
  `DEBIAN_FRONTEND=noninteractive apt-get upgrade -y` или `apk upgrade --no-cache`. Свежий digest даёт пакеты на день
  сборки базы, а исправления выходят чаще. Цена ошибки: сборка становится менее воспроизводимой (`ffmpeg` и так ставится
  без версии).
- **Р9.** Python-образы остаются на bookworm. Переезд на trixie (там закрыты находки Debian 12, для которых в bookworm
  исправления нет) меняет `ffmpeg` 5.1 → 7.1 — это решение о кинозале и музыке, а не освежение. Находки Debian 12 без
  исправления остаются, но мерило их и не считает.
- **Р10.** Веб:
  - `npm audit fix` без `--force`;
  - точные пины `vite` и `vitest` поднимаются руками до патча с исправлением;
  - транзитивные точные пины чинятся `overrides` с ключом-версией, только патчами (`lodash-es@4.17.21`,
    `nanoid@3.3.3`, `js-yaml@4.3.1`);
  - исключения: `katex` 0.16.47 (исправлен только в 0.18 — мажорный шаг для `mermaid ^0.16`, тяжесть 2.1) и `nanoid`
    4.0.2 внутри `@excalidraw/mermaid-to-excalidraw` (исправлен только в 5.x).
- **Р11.** Шлюз — на официальном образе `caddy:2.11.9-alpine` (Alpine 3.24.4). Go-модули внутри официального бинаря,
  которые закроет только следующий выпуск Caddy, записываются исключением с источником `/usr/bin/caddy`. Собирать свой
  Caddy через `xcaddy` или нет — вопрос владельцу. Тот же образ получает шлюз-лайт узла (`compose.node.yaml`).
- **Р12.** Gatus проверяет выходы настоящим запросом через тот же прокси, что у служб. `client.proxy-url` в 5.37.0
  есть (`client/config.go:51`). Compose передаёт Gatus только три `CINEMA_PROXY_*`. Если значения нет, подставляется
  заведомо несуществующий адрес `http://proxy-not-set.invalid:1`: пустой `proxy-url` означал бы прямой путь, и
  проверка была бы зелёной в обход прокси.

  Gatus записывает срок сертификата любого HTTPS-ответа (`config/endpoint/endpoint.go:556`). Поэтому
  `CertificateExpiresSoon` и панель «Дней до конца сертификата» сужаются до группы `снаружи`, иначе чужой сертификат
  YouTube или Яндекса будил бы владельца.
- **Р13.** Один набор меток отката на весь поток: он ставится один раз до первой выкатки, сразу для всех восьми образов
  (с `telegram`: его образ меняет задача 3 по Ruling 5/7).
  Суточная уборка (`infra/tidy.sh`, `tidy_rollbacks`) хранит только последний набор, и набор на каждую службу стирал бы
  откаты предыдущих.
- **Р14.** Проверочные образы собираются здесь, до слияния: CI недоступен, иначе на продукт поехал бы непроверенный
  образ. Правило то же — без встреч и по одному. Потом `deploy.sh` берёт слои из кэша.
- **Р15.** Номер выпуска (`web/package.json` 1.4.0) не поднимается — так же, как в шагах Telegram 1–3. Выпуск назначает
  главная сессия.

## Версии-цели (сверено 12.12.2026 по реестрам)

| Служба | Что | Сейчас | Цель | Источник |
| --- | --- | --- | --- | --- |
| core | Spring Boot | 4.1.1 (Tomcat 11.0.24, Jackson 3.1.5 / 2.21.5) | 4.1.3 → Tomcat 11.0.27, Jackson 3.1.8, BOM Jackson 2 2.21.8, Spring 7.0.11, Netty 4.2.20 | Maven Central: `maven-metadata.xml`, `spring-boot-dependencies-4.1.3.pom` |
| core | рабочий образ | `eclipse-temurin:25.0.5_8-jre-alpine@56f27305…` | `eclipse-temurin:25.0.5.1_2-jre-alpine@sha256:69c2a26e9894016e274c880fa542956d005b3755f84db765145185e87405bd89` (Alpine 3.24) | Docker Hub |
| insight | Cargo.lock | serde_json 1.0.154, url 2.5.8, sqlx 0.9.0, libsqlite3-sys 0.37.0 | 1.0.157, 2.5.9, 0.9.1 (все `sqlx-*`), 0.40.0 (`sqlx-sqlite` 0.9.1 допускает `<0.41`) | crates.io |
| insight | рабочий образ | `gcr.io/distroless/cc-debian12:nonroot@9dac0a79…` | новый digest того же тега — снять при исполнении (gcr.io не сверялся) | — |
| publisher | Go-модули | server-sdk-go 2.18.1, dtls 3.1.4, x/net 0.55.0, x/crypto 0.52.0, compress 1.18.6, cel-go 0.28.1, grpc 1.81.1, otel 1.44.0 | server-sdk-go 2.20.1 (→ dtls 3.1.15, webrtc 4.2.26, protocol 1.54.1 → grpc 1.84.0, otel 1.47.0), protovalidate 1.3.0 (→ cel-go 0.30.0), compress 1.20.5, x/net 0.65.0, x/crypto 0.61.0 (→ x/text 0.45.0, x/sys 0.51.0) | proxy.golang.org |
| publisher | сборочный образ | `golang:1.26-bookworm@9fdc884a…` (go1.26.8) | `golang:1.26-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff` (= 1.26.12, как у службы Telegram после 3.1) | Docker Hub |
| services | Python | cryptography 46.0.5, aiohttp 3.14.3, urllib3 2.7.0, certifi 2026.7.22, multidict 6.7.1 | 51.0.1; 3.14.5 (+ yarl 1.25.1); 2.8.0; 2026.11.20; ≥ 6.9.1 (ожидается 7.2.1: aiohttp 3.14.5 допускает `<8`) | PyPI |
| sniffer | Python | certifi 2026.7.22 | 2026.11.20 | PyPI |
| fleet | Python | lock уже чист (certifi 2026.10.23, anyio 4.16.0, idna 3.20) | нижние границы, версии те же | PyPI |
| services, sniffer, fleet | база | `python:3.12-slim-bookworm@782412e8…` (pip 25.0.1) | `python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64` (= 3.12.16), без pip | Docker Hub |
| gateway | Caddy | `caddy:2.11.4-alpine@5f5c8640…` (Alpine 3.23.5) | `caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0` (Alpine 3.24.4; v2.11.9 — последний выпуск) | Docker Hub, proxy.golang.org |
| шлюз узла msk | Caddy | `caddy:2.11.3-alpine@86deaf5e…` | тот же образ, что у gateway | Docker Hub |
| web | npm | vite 8.3.1, vitest 5.0.0, dompurify 3.4.17, undici 7.29.1, cross-spawn 7.0.6 и др. | vite 8.3.3, vitest 5.0.3, остальное — `npm audit fix` и `overrides` (Р10) | исправления по данным OSV; реестр npm не сверен — `npm view` в задаче 5 |
| monitoring | Gatus | 5.37.0, проверка «прокси ответил 400» | 5.37.0, настоящие запросы через три выхода | исходник v5.37.0 с proxy.golang.org |

## Общие обозначения

```bash
WT=/opt/.worktrees/deps-refresh
L=/opt/cord-ops/ledgers/2026-12-12-deps-refresh
OSV=/opt/cord-ops/bin/osv-scanner
FIX="python3 -I /opt/cord-ops/bin/osv-fixable.py"
GO='golang:1.26-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff'
MVN=maven:3.9.11-eclipse-temurin-25
```

## Review Focus

1. **Музыка во встрече после смены LiveKit Go SDK** (стерео, RED, без провалов, узлы main и msk): должна звучать как
   прежде. Пины — тест `TestOutboundTracksStayStereo` (задача 3), `cord_probe_loss_ratio` = 0 и прослушивание
   (задача 8).
2. **Яндекс Музыка после aiohttp 3.14.5, yarl 1.25 и multidict 7**: запросы и скачивание по-прежнему идут через
   `CINEMA_PROXY_YANDEX`; напрямую Яндекс отвечает 451. Пины — `tests/test_yandex_exit.py` в новом образе (задача 4),
   запрос из контейнера и Gatus (задачи 7–8).
3. **Кинозал YouTube после urllib3 2.8.0**: yt-dlp ходит через `requests`/`urllib3` и прокси туннеля. Пины —
   `tests/test_cinema_net.py` и `tests/test_cinema_reach.py` в новом образе (задача 4), `e2e/watch.spec.ts` против
   продукта (задача 8).
4. **Ложно-зелёная проверка выхода**: нет переменной, неверный пароль или мёртвая машина выхода — проверка должна
   краснеть. Пин — прогон Gatus с неверным паролем и без переменной (задача 7, шаги 1 и 5).
5. **Шлюз на Caddy 2.11.9**: `/rtc` пускается только по пропуску ядра, `/api/v1/telegram/*` идёт к службе, работают
   рамка `/tg`, CSP и сжатие. Пины — `infra/caddy-node-test.sh` и `infra/csp-check.sh` на новом образе (задача 6).

---

### Task 0: Мерило «исправимых находок» и снимок «до»

**Files:**
- Create: `/opt/cord-ops/bin/osv-fixable.py`, `/opt/cord-ops/bin/test_osv_fixable.py` — вне репозитория, без коммита.
- Create: `$L/before/`, `$L/after/`, `$L/allow.txt` — шапка с форматом, записей нет.

**Interfaces:**
- Produces: `python3 -I /opt/cord-ops/bin/osv-fixable.py <osv.json> [--allow <файл>]`.
  - Вывод — по строке на находку с исправлением: `<source>\t<ecosystem>\t<name>@<version>\t<id>\t<fixed,…>`.
  - Выход: 0 — таких находок нет; 1 — есть; 2 — вход не JSON osv.
  - Находка «с исправлением», если у уязвимости есть запись `affected`, где:
    - `package.ecosystem` точно совпадает с экосистемой пакета (`Debian:12`, `Alpine:v3.24`, `PyPI`, `Go`, `Maven`,
      `npm`, `crates.io`);
    - имя совпадает без учёта регистра (для PyPI `_` и `.` равны `-`);
    - в диапазонах, кроме `GIT`, есть событие `fixed`.
  - Строка `--allow`: `<окончание source> <name>@<version|*> <id|*>  # причина`. Строки с `#` и пустые пропускаются.

- [ ] **Step 1: Тесты** (unittest, модуль грузится из своего каталога):
  - `test_debian12_fixed_only_in_debian13_is_not_fixable` — `fixed` есть только в записи `Debian:13` → выход 0,
    вывод пуст;
  - `test_pypi_with_fixed_event_is_fixable` — `cryptography@46.0.5`, `fixed: 46.0.7` → одна строка с
    `PyPI\tcryptography@46.0.5`, выход 1;
  - `test_allowed_entry_is_skipped` — allow `/usr/bin/caddy golang.org/x/net@* *` для находки из `/usr/bin/caddy` →
    выход 0;
  - `test_same_package_from_other_source_is_reported` — тот же `golang.org/x/net` из
    `/usr/local/bin/cord-publisher` при том же allow → выход 1;
  - `test_not_osv_json_exits_2`.
- [ ] **Step 2:** `python3 -I /opt/cord-ops/bin/test_osv_fixable.py -v` → FAIL (модуля нет).
- [ ] **Step 3:** написать `osv-fixable.py` (только стандартная библиотека).
- [ ] **Step 4:** тот же запуск → `OK` (5 tests).
- [ ] **Step 5: Снимок «до».**
  1. Скопировать `osv.json` и `deployed/img-*.json` аудита в `$L/before/`.
  2. Для каждого файла выполнить `$FIX $L/before/<файл> > $L/before/<файл>.fixable.txt`; ожидаемо у каждого выход 1
     (у `img-insight.json` — по tzdata и ca-certificates Debian 12). Если где-то вышел 0 — проверить по сырому JSON,
     что там действительно нет `fixed` в записи своей экосистемы.
  3. Записать в `progress.md` число строк по файлам — это и есть воспроизведение.

### Task 1: Ядро — Spring Boot 4.1.3 и образ JRE

**Files:**
- Modify: `pom.xml:3` (версия родителя).
- Modify: `infra/Dockerfile.server:12-13` (рабочая ступень).

**Interfaces:**
- Consumes: `FIX` (задача 0).
- Produces: контракты (`contracts/openapi.json`, `web/src/api/generated.ts`) не меняются.

- [ ] **Step 1: Находки до правки:**
  ```bash
  cd $WT
  docker run --rm -v cord-m2:/root/.m2 -v "$WT":/w -w /w $MVN mvn -B -pl server dependency:list \
    -DincludeGroupIds=org.apache.tomcat.embed,tools.jackson.core,com.fasterxml.jackson.core \
    | grep -E 'tomcat-embed-core|jackson-(core|databind):'
  $OSV scan source -L server/pom.xml --format json --output-file $L/before/core-pom.json; $FIX $L/before/core-pom.json
  ```
  Ожидание: `tomcat-embed-core:jar:11.0.24`, `tools.jackson.core:jackson-databind:jar:3.1.5`,
  `com.fasterxml.jackson.core:jackson-core:jar:2.21.5`; `$FIX` — выход 1 (Tomcat, Jackson).
- [ ] **Step 2: Правка.**
  - `pom.xml`: версия родителя `4.1.1` → `4.1.3`.
  - `infra/Dockerfile.server`: `FROM eclipse-temurin:25.0.5.1_2-jre-alpine@sha256:69c2…bd89`, а следующей строкой —
    `RUN apk upgrade --no-cache && addgroup -g 10001 stream && adduser -D -u 10001 -G stream stream` с комментарием в
    одну строку (Р8).
- [ ] **Step 3:** повторить Step 1 с выводом в `$L/after/core-pom.json`. Ожидание: `11.0.27`, `3.1.8`,
  `jackson-core:jar:2.21.8`, `jackson-databind:jar:2.22.3`; `$FIX` — выход 0.
- [ ] **Step 4: Как в CI.** Длится около 35 минут, только без встреч, в фоне:
  ```bash
  docker run --rm --network host -v /var/run/docker.sock:/var/run/docker.sock -e TESTCONTAINERS_RYUK_DISABLED=true \
    -v cord-m2:/root/.m2 -v "$WT":/w -w /w $MVN mvn -B -pl server fmt:check verify > $L/core-verify.log 2>&1
  echo $? > $L/core-verify.rc
  ```
  Ожидание: в `core-verify.rc` — `0`; в журнале `BUILD SUCCESS` и `Failures: 0, Errors: 0`.
- [ ] **Step 5: Контракты и образ** (без встреч):
  1. `cd $WT/web && npm ci` — если ещё не делали.
  2. `cd $WT && CORD_GEN_IMAGE=cord-core-test:deps backlog/bin/gen-contracts.sh`.
  3. `git diff --stat -- contracts/openapi.json web/src/api/generated.ts` → пусто.
  4. `$OSV scan image cord-core-test:deps --format json --output-file $L/after/img-core.json;
     $FIX $L/after/img-core.json` → выход 0.
  5. `docker run --rm --entrypoint java cord-core-test:deps -version 2>&1 | head -1` → `25.0.5.1`.
- [ ] **Step 6: Commit:** «Ядро: Spring Boot 4.1.3 — Tomcat 11.0.27, Jackson 3.1.8 и 2.21.8; JRE 25.0.5.1 на Alpine
  3.24 с обновлёнными пакетами».

### Task 2: Аналитика — serde_json, url, sqlx и libsqlite3-sys

**Files:**
- Modify: `rust/Cargo.lock`.
- Modify: `infra/Dockerfile.insight:25` (digest distroless).
- Test: `rust/insight/src/event.rs` — модуль `tests`.

**Interfaces:**
- Consumes: `event::parse(body: &[u8]) -> Result<Batch, BatchError>` — без изменений.

- [ ] **Step 1: Тест-пин** `a_deeply_nested_body_is_refused_not_a_crash`. Тело: `{"sid":"<32×s>","events":` + `[` ×
  100 000 + `]` × 100 000 + `}`. Проверка: `assert!(matches!(parse(body.as_bytes()), Err(BatchError::NotJson)))`. Тест
  закрепляет поведение на чужом JSON (`/api/v1/t`) и может проходить и на 1.0.154: предел вложенности serde_json по
  умолчанию — 128. Находку воспроизводит скан.
- [ ] **Step 2: Находки до правки:**
  `$OSV scan source -L rust/Cargo.lock --format json --output-file $L/before/rust.json; $FIX $L/before/rust.json` →
  выход 1 (serde_json 1.0.154, url 2.5.8, libsqlite3-sys 0.37.0). У chrono и chrono-tz советы «unmaintained» без
  исправления — мерило их не считает.
- [ ] **Step 3: Подъём** (cargo в контейнере, без встреч):
  ```bash
  cd $WT
  rust/cargo.sh update -p serde_json -p url -p sqlx -p sqlx-core -p sqlx-macros -p sqlx-macros-core -p sqlx-mysql \
    -p sqlx-postgres -p sqlx-sqlite
  rust/cargo.sh update -p libsqlite3-sys --precise 0.40.0
  ```
  Новый digest `gcr.io/distroless/cc-debian12:nonroot` — в `infra/Dockerfile.insight:25`.
- [ ] **Step 4: Проверка:**
  - В `Cargo.lock`: `serde_json 1.0.157`, `url 2.5.9`, все `sqlx*` — `0.9.1`, `libsqlite3-sys 0.40.0`.
  - Вывод `rust/cargo.sh tree -i libsqlite3-sys -e normal` не содержит `cord-insight`: SQLite в службу не собирается.
  - Сначала `rust/cargo.sh fmt --all --check`, затем `rust/cargo.sh clippy --all-targets --locked -- -D warnings` —
    оба без замечаний.
  - `services/telegram/test-db.sh sh -c 'DATABASE_URL=$TELEGRAM_TEST_DATABASE_URL rust/cargo.sh test --locked'` →
    везде `test result: ok`, `0 failed`, включая новый тест.
  - `$OSV scan source -L rust/Cargo.lock … $L/after/rust.json; $FIX $L/after/rust.json` → выход 0.
- [ ] **Step 5: Commit:** «Аналитика: serde_json 1.0.157, url 2.5.9, sqlx 0.9.1 и libsqlite3-sys 0.40 — находки
  аудита; тест на глубоко вложенный JSON клиента; свежий distroless».

### Task 3: Издатель музыки и зонд — Go-модули и образ Go (исполнитель — Fable)

**Files:**
- Modify: `services/publisher/go.mod`, `services/publisher/go.sum`.
- Test: `services/publisher/main_test.go` (+ импорт `github.com/pion/webrtc/v4`).
- Modify: `services/Dockerfile:4` и `.github/workflows/verify.yml:202,214` — только если шаг 3.1 оставил там digest
  `9fdc884a…`. Проверка: `grep -n 'golang:' services/Dockerfile services/telegram/Dockerfile
  .github/workflows/verify.yml`. Во всех трёх файлах должен стоять тот же digest, что у `services/telegram/Dockerfile`.

**Interfaces:**
- Consumes: `outbound(copies int) (webrtc.TrackLocal, sink, error)` (`main.go`), `redCapability` (`red.go`).
- Produces: бинарь `cord-publisher` с прежними флагами и протоколом stdin/stdout.

- [ ] **Step 1: Тест-пин** `TestOutboundTracksStayStereo` — для `copies` из `{0, 2}`:
  ```go
  track, _, err := outbound(copies) // err == nil
  c, ok := track.(interface{ Codec() webrtc.RTPCodecCapability }) // ok == true
  // copies 0: c.Codec().MimeType == webrtc.MimeTypeOpus, ClockRate == 48000, Channels == 2
  // copies 2: MimeType == "audio/red", ClockRate == 48000, Channels == 2, SDPFmtpLine == "111/111"
  ```
  Запуск:
  `docker run --rm -v "$WT/services/publisher":/src -w /src -v cord-go-mod:/go/pkg/mod -e GOFLAGS=-mod=mod $GO sh -c
  "gofmt -l . && go vet ./... && go test ./..."` → PASS уже на SDK 2.18.1. Тест закрепляет стерео при смене SDK.
- [ ] **Step 2: Находки до правки:**
  `$OSV scan source -L services/publisher/go.mod --format json --output-file $L/before/publisher.json;
  $FIX $L/before/publisher.json` → выход 1 (dtls, grpc, x/net, x/crypto, x/text, otel, cel-go, compress).
- [ ] **Step 3: Подъём:**
  ```bash
  docker run --rm -v "$WT/services/publisher":/src -w /src -v cord-go-mod:/go/pkg/mod $GO sh -c '
    go get github.com/livekit/server-sdk-go/v2@v2.20.1 buf.build/go/protovalidate@v1.3.0 \
      github.com/klauspost/compress@v1.20.5 golang.org/x/net@v0.65.0 golang.org/x/crypto@v0.61.0 && go mod tidy'
  ```
- [ ] **Step 4: Проверка.**
  - `go list -m github.com/pion/dtls/v3 github.com/pion/webrtc/v4 github.com/google/cel-go google.golang.org/grpc
    go.opentelemetry.io/otel` (в том же контейнере) → `v3.1.15`, `v4.2.26`, `v0.30.0`, ≥ `v1.84.0`, ≥ `v1.47.0`.
  - В `go.mod` директива `go 1.26.8`.
  - Команда из Step 1 → PASS: все прежние тесты (Ogg, RED, расписание, зонд) и новый.
  - `$OSV … $L/after/publisher.json; $FIX …` → выход 0. Если что-то осталось, сделать `go get <модуль>@<последний патч
    исправленной линии>` и записать в `progress.md`.
  - Бинарь: `docker run … $GO sh -c 'CGO_ENABLED=0 go build -trimpath -o /src/.vulncheck-bin .'`, затем
    `/opt/cord-ops/bin/govulncheck -mode=binary $WT/services/publisher/.vulncheck-bin` → «No vulnerabilities found»;
    файл удалить.
- [ ] **Step 5: Commit:** «Издатель музыки: LiveKit Go SDK 2.20.1 (pion dtls 3.1.15, webrtc 4.2.26), protovalidate
  1.3.0, x/net 0.65, x/crypto 0.61, compress 1.20.5; Go 1.26.12».

### Task 4: Службы Python — services, sniffer, fleet

**Files:**
- Modify: `services/requirements.txt`, `services/requirements.lock`.
- Modify: `services/sniffer/requirements.txt`, `services/sniffer/requirements.lock`.
- Modify: `services/fleet/requirements.txt`, `services/fleet/requirements.lock`.
- Modify: `services/Dockerfile:11-13,20-21`, `services/sniffer/Dockerfile:4,13-20`, `services/fleet/Dockerfile:3-4,9`.

**Interfaces:**
- Consumes: образ издателя из задачи 3 (тот же `services/Dockerfile`).
- Produces: те же точки входа контейнеров. В рабочих образах нет `pip`.

- [ ] **Step 1: Находки до правки:**
  `$OSV scan source -L requirements.txt:services/requirements.lock -L requirements.txt:services/sniffer/requirements.lock
  -L requirements.txt:services/fleet/requirements.lock --format json --output-file $L/before/py-locks.json;
  $FIX $L/before/py-locks.json` → выход 1. В services — cryptography, aiohttp, urllib3, certifi, multidict; в sniffer —
  certifi; в fleet — ничего. Находки pip и Debian уже есть в снимке задачи 0 (`img-services`, `img-sniffer`,
  `img-fleet`).
- [ ] **Step 2: `requirements.txt`.**
  - services: `cryptography==51.0.1`, а в конце — блок с комментарием «Нижние границы транзитивных зависимостей —
    аудит 12.12.2026 (osv)»: `aiohttp>=3.14.4`, `urllib3>=2.8.0`, `certifi>=2026.10.18`, `multidict>=6.9.1`,
    `requests>=2.33.0`, `anyio>=4.14.2`, `idna>=3.15`.
  - sniffer и fleet: такой же блок с `anyio>=4.14.2`, `certifi>=2026.10.18`, `idna>=3.15`.
- [ ] **Step 3: Lock'и** (`uv` на машине, сеть к PyPI; порядок важен — sniffer ограничен lock'ом services):
  ```bash
  cd $WT/services && uv pip compile requirements.txt --generate-hashes --no-annotate -o requirements.lock \
    --python-version 3.12 --upgrade-package cryptography --upgrade-package aiohttp --upgrade-package urllib3 \
    --upgrade-package certifi --upgrade-package multidict
  cd sniffer && uv pip compile requirements.txt -c <(grep -E '^[a-z]' ../requirements.lock | sed 's/ \\$//') \
    --generate-hashes --no-annotate -o requirements.lock --python-version 3.12 --upgrade-package certifi
  cd ../fleet && uv pip compile requirements.txt --generate-hashes --no-annotate -o requirements.lock --python-version 3.12
  ```
  Ожидание `git diff` по версиям (хэши не в счёт):
  - services: cryptography 51.0.1, aiohttp 3.14.5, yarl 1.25.1, multidict ≥ 6.9.1 (вероятно 7.2.1), urllib3 2.8.0,
    certifi 2026.11.20 — больше ничего;
  - sniffer: только certifi 2026.11.20;
  - fleet: версии прежние, меняется шапка генератора.
- [ ] **Step 4: Dockerfile** (Р7, Р8):
  - в трёх `FROM python:3.12-slim-bookworm@sha256:44cf…8c64`;
  - в `apt-get` после `update` добавить `&& DEBIAN_FRONTEND=noninteractive apt-get upgrade -y`;
  - в том `RUN`, где идёт `pip install --require-hashes`, — в конце `&& pip uninstall -y pip && rm -f
    /usr/local/lib/python3.12/ensurepip/_bundled/pip-*.whl`; в sniffer — после `test -x /opt/chrome-headless-shell`;
  - по комментарию в одну строку.
- [ ] **Step 5: Образы** (без встреч, по одному):
  ```bash
  docker build -f services/Dockerfile -t cord-services-test:deps .
  docker build -f services/sniffer/Dockerfile --target test -t cord-sniffer-test:deps .
  docker build -f services/sniffer/Dockerfile --target sniffer -t cord-sniffer-run:deps .
  docker build -f services/fleet/Dockerfile --target test -t cord-fleet-test:deps .
  docker build -f services/fleet/Dockerfile --target fleet -t cord-fleet-run:deps .
  ```
- [ ] **Step 6: Тесты** (как в RELEASE §3 и CI) → везде `OK`. В выводе services среди прошедших должны быть
  `test_yandex_exit`, `test_cinema_net`, `test_cinema_reach`, `test_keys`.
  ```bash
  docker run --rm --network none --entrypoint python -v "$WT/services/tests:/tests:ro" -e PYTHONPATH=/app:/tests \
    cord-services-test:deps -m unittest discover -s /tests
  docker run --rm --network none --read-only --tmpfs /tmp --shm-size 1g --memory 1536m --pids-limit 256 \
    --cap-drop ALL --security-opt no-new-privileges:true cord-sniffer-test:deps
  docker run --rm --network none --read-only --tmpfs /tmp cord-fleet-test:deps
  ```
- [ ] **Step 7: Что стоит по факту.**
  - `docker run --rm --network none --entrypoint python cord-services-test:deps -c "import importlib.metadata as m;
    print([m.version(n) for n in ('cryptography','aiohttp','urllib3','certifi','multidict')])"` → `['51.0.1',
    '3.14.5', '2.8.0', '2026.11.20', '<≥6.9.1>']`.
  - `… -c "import pip"` → `ModuleNotFoundError` (так же в `cord-sniffer-run:deps` и `cord-fleet-run:deps`).
  - `docker run --rm --entrypoint ffmpeg cord-services-test:deps -hide_banner -version | head -1` → `ffmpeg version
    5.1.…`.
- [ ] **Step 8: Сканы после правки.**
  - `$OSV scan source` с теми же `-L` → `$L/after/py-locks.json` → `$FIX` выход 0.
  - Тот же скан по самим `requirements.txt` (`-L services/requirements.txt -L services/sniffer/requirements.txt -L
    services/fleet/requirements.txt`) должен быть чист. Если резолвер osv вопреки границам берёт старые версии —
    записать, это не блокирует: решают lock и образ.
  - `$OSV scan image` для `cord-services-test:deps`, `cord-sniffer-run:deps`, `cord-fleet-run:deps` → `$FIX` выход 0
    у каждого. Издатель внутри services-образа уже из задачи 3; Debian 12 без исправления в bookworm не считается.
- [ ] **Step 9: Commit:** «Службы Python: cryptography 51.0.1, aiohttp 3.14.5, urllib3 2.8.0, certifi 2026.11.20,
  multidict — нижние границы в requirements; Python 3.12.16 bookworm с обновлёнными пакетами, без pip в рабочих
  образах».

### Task 5: Веб — `npm audit fix` без мажорных обновлений

**Files:**
- Modify: `web/package.json` (`vite`, `vitest`, раздел `overrides`).
- Modify: `web/package-lock.json`.

**Interfaces:**
- Produces: `overrides`:
  `{"lodash-es@4.17.21": "4.17.23", "nanoid@3.3.3": "3.3.18", "js-yaml@4.3.1": "4.3.2"}`. Ключ-версия меняет только
  уязвимый экземпляр, `nanoid` 4.0.2 у mermaid-to-excalidraw он не трогает.

- [ ] **Step 1: Находки до правки:**
  `$OSV scan source -L web/package-lock.json --format json --output-file $L/before/web.json; $FIX $L/before/web.json` →
  выход 1: `@vitest/mocker`, brace-expansion, cross-spawn, dompurify, js-yaml, katex, lodash-es, nanoid 3.3.3 и 4.0.2,
  source-map-js, undici, vite.
- [ ] **Step 2: Версии есть в реестре:**
  `npm view vite@8.3.3 version`, `npm view vitest@5.0.3 version`, `npm view lodash-es@4.17.23 version`,
  `npm view nanoid@3.3.18 version`, `npm view js-yaml@4.3.2 version` → каждая команда печатает свою версию. Нет
  какой-то — взять ближайший патч той же линии, который OSV считает исправленным, и записать в `progress.md`.
- [ ] **Step 3: Подъём** (`cd $WT/web`):
  1. `npm audit fix` — без `--force`.
  2. `npm install -D --save-exact vite@8.3.3 vitest@5.0.3`.
  3. Вписать `overrides` из Interfaces и выполнить `npm install`.
- [ ] **Step 4: Гигиена lock'а** (ловушка 1.3.5).
  - `git diff package-lock.json | grep -E '^-\s+"node_modules/'` — удалены только записи, заменённые новыми версиями.
  - Записей `node_modules/@tailwindcss/oxide-wasm32-wasi/node_modules/@emnapi/` столько же, сколько было (≥ 2).
  - `docker run --rm -v "$PWD/package.json:/w/package.json:ro" -v "$PWD/package-lock.json:/w/package-lock.json:ro"
    -w /w node:24.11.1-alpine3.22 npm ci --dry-run --ignore-scripts --no-audit --no-fund` → выход 0.
- [ ] **Step 5: Проверки** (без встреч, по одной):
  - `npx vitest run` → все файлы `passed`;
  - `npx tsc -b` → выход 0;
  - `npx vite build` → `built in …`;
  - `npx prettier --check package.json` → чисто.
- [ ] **Step 6: Исключения и скан после правки.**
  1. В `$L/allow.txt` вписать `web/package-lock.json katex@0.16.47 *  # исправление только в 0.18 — мажор для mermaid
     ^0.16; тяжесть 2.1`.
  2. Туда же — `web/package-lock.json nanoid@4.0.2 *  # у @excalidraw/mermaid-to-excalidraw; исправление только в
     nanoid 5`.
  3. Скан → `$L/after/web.json`; `$FIX --allow $L/allow.txt $L/after/web.json` → выход 0.
- [ ] **Step 7: Commit:** «Веб: npm audit fix без мажорных обновлений, vite 8.3.3 и vitest 5.0.3, overrides для
  lodash-es, nanoid 3 и js-yaml; katex и nanoid 4 ждут mermaid и excalidraw».

### Task 6: Шлюз — Caddy 2.11.9 на Alpine 3.24

**Files:**
- Modify: `infra/Dockerfile.web:11` (+ строка `RUN apk upgrade --no-cache`).
- Modify: `compose.node.yaml:32` (тот же образ).
- Modify: `infra/caddy-node-test.sh:22,31` (образ по умолчанию `caddy:2.11.9-alpine`).
- Modify: `infra/csp-check.sh:11` (пример в комментарии).

**Interfaces:**
- Consumes: веб из задачи 5 (он собирается внутрь образа).

- [ ] **Step 1: Находки до правки:** `$L/before/img-gateway.json.fixable.txt` из задачи 0. Там Caddy 2.11.4 (GHSA,
  исправлена в 2.11.5), Alpine 3.23 (musl, zlib, c-ares, brotli) и Go-модули бинаря Caddy.
- [ ] **Step 2: Правка** файлов из списка: `caddy:2.11.9-alpine@sha256:003a…36f0`.
- [ ] **Step 3: `caddy validate`:**
  ```bash
  docker run --rm --network none -e APP_HOST=cord.test -e RTC_HOST=rtc.cord.test -e PUBLIC_URL=https://cord.test \
    -e ADMIN_HOST=admin.cord.test -e INTERNAL_SECRET=validate-secret-validate-secret -e NODE_ID=main -e CSP_NODES= \
    -v "$WT/infra/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.9-alpine@sha256:003a…36f0 \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  ```
  Ожидание: `Valid configuration`.
- [ ] **Step 4: Образ** (без встреч; внутри `vite build`):
  `docker build -f infra/Dockerfile.web -t cord-gateway-test:deps --build-arg CORD_BUILD=deps .`
- [ ] **Step 5: Поведение шлюзов:**
  - `GATEWAY_IMAGE=cord-gateway-test:deps bash infra/csp-check.sh` → выход 0;
  - `GATEWAY_IMAGE=caddy:2.11.9-alpine@sha256:003a…36f0 CONTROL_GATEWAY_IMAGE=cord-gateway-test:deps bash
    infra/caddy-node-test.sh` → выход 0, все случаи сошлись. Покрыты оба шлюза: `/rtc` по пропуску, 503 с
    `X-Cord-Core`, молчащее ядро, WebSocket 101, `/api/v1/telegram/*`, 64 КиБ, сжатие.
- [ ] **Step 6: Скан образа:** `$OSV scan image cord-gateway-test:deps --format json --output-file
  $L/after/img-gateway.json; $FIX $L/after/img-gateway.json`.
  - Каждая оставшаяся строка обязана иметь источник `/usr/bin/caddy`. Перенести их в `$L/allow.txt`
    (`/usr/bin/caddy <модуль>@<версия> <id>  # официальный бинарь Caddy 2.11.9; исправит следующий выпуск`).
  - Любой другой источник — провал задачи.
  - Повторный `$FIX --allow $L/allow.txt …` → выход 0.
- [ ] **Step 7: Commit:** «Шлюз: Caddy 2.11.9 на Alpine 3.24 с обновлёнными пакетами — и у шлюза-лайт узла».

### Task 7: Мониторинг — настоящие проверки выходов в Gatus

**Files:**
- Modify: `infra/monitoring/gatus.yml:68-77` (проверка YouTube заменяется, добавляются две).
- Modify: `compose.yaml:556-569` (`environment` у `gatus`).
- Modify: `infra/monitoring/rules/cord.yml:86`.
- Modify: `infra/monitoring/grafana/dashboards.mjs:300` и пересобранный
  `infra/monitoring/grafana/dashboards/cord-uptime.json`.

**Interfaces:**
- Produces (gatus.yml), группа `выходы`. У каждой проверки `client: {proxy-url: ${…}, timeout: 15s}`:

| name | url | interval | proxy-url | conditions |
| --- | --- | --- | --- | --- |
| `Выход к YouTube` | `https://www.youtube.com/generate_204` | 1m | `${CINEMA_PROXY_YOUTUBE}` | `[STATUS] == 204` |
| `Выход к ivi (msk)` | `https://api.ivi.ru/mobileapi/geocheck/whoami/v6/?app_version=870` | 5m | `${CINEMA_PROXY_IVI}` | `[STATUS] == 200`, `[BODY].result.country_code == RU` |
| `Выход к Яндекс Музыке (msk)` | `https://api.music.yandex.net/search?text=cord&type=artist&page=0` | 5m | `${CINEMA_PROXY_YANDEX}` | `[STATUS] == 200` |

- compose `gatus.environment`: `CINEMA_PROXY_YOUTUBE: ${CINEMA_PROXY_YOUTUBE:-http://proxy-not-set.invalid:1}` и так же
  для `CINEMA_PROXY_IVI` и `CINEMA_PROXY_YANDEX` (Р12). Комментарий: только эти три значения из `.env`, без значения
  проверка краснеет.
- Правило: `min by (name) (gatus_results_certificate_expiration_seconds{group="снаружи"}) < 14 * 86400`. Панель — тот
  же селектор `{group="снаружи"}`. Метки `key`, `group`, `name`, `type` взяты из `metrics/metrics.go` Gatus 5.37.0.

- [ ] **Step 1: Воспроизвести дефект.** Нынешняя проверка зелёная и с неверным паролем: она шлёт запрос самому прокси и
  принимает 400, 403 и 407.
  1. `cd /opt/ModernStreamingSystem`; `sed 's/^  port: 8084$/  port: 18084/' infra/monitoring/gatus.yml >
     $L/gatus-old.yml`.
  2. `docker run -d --name cord-gatus-try --network host -e GATUS_CONFIG_PATH=/c.yml -e PUBLIC_URL=https://cord.online
     -v $L/gatus-old.yml:/c.yml:ro twinproduction/gatus:v5.37.0@sha256:094eb186e55235db367e90e9d56140e5897b7044c41de23cde4cc18e6da1242e`.
  3. Через 30 с: `curl -s 127.0.0.1:18084/api/v1/endpoints/statuses | python3 -I -c 'import json,sys; [print(e["group"],
     e["name"], e["results"][-1]["success"] if e["results"] else None) for e in json.load(sys.stdin)]'`.
  4. `docker rm -f cord-gatus-try`.

  Ожидание: `внутри Выход к YouTube True`, хотя прокси эта проверка не проходит. Вывод — в `$L/gatus-before.txt`.
- [ ] **Step 2: Правка** файлов из списка; затем `node infra/monitoring/grafana/dashboards.mjs`.
- [ ] **Step 3: Статика** (`cd $WT`):
  - `docker compose --profile monitoring config --quiet` → выход 0;
  - `docker run --rm -v "$WT/infra/monitoring/rules:/r:ro"
    victoriametrics/vmalert:v1.154.0@sha256:f11d77f9ff68dfd63c871d0e59ae7b479f9c3fd0e8a685fef690fb88b794d938
    -rule='/r/*.yml' -dryRun` → выход 0;
  - `git diff --stat infra/monitoring/grafana/dashboards` → изменился только `cord-uptime.json`.
- [ ] **Step 4: Живьём — новая конфигурация с настоящими выходами** (из `/opt/ModernStreamingSystem`, где лежит
  `.env`):
  1. `export CINEMA_PROXY_YOUTUBE="$(sed -n 's/^CINEMA_PROXY_YOUTUBE=//p' .env)"` и так же `CINEMA_PROXY_IVI`,
     `CINEMA_PROXY_YANDEX`.
  2. Конфиг — `$WT/infra/monitoring/gatus.yml` с портом 18084 (как в Step 1) → `$L/gatus-new.yml`. Контейнер `docker
     run` из Step 1 плюс `-e CINEMA_PROXY_YOUTUBE -e CINEMA_PROXY_IVI -e CINEMA_PROXY_YANDEX`.

  Ожидание: три строки `выходы … True`, остальные как прежде.
  - Если ivi ответил 403 на `User-Agent` Gatus, добавить проверке заголовок `User-Agent`, который шлёт служба
    (`cord_services/cinema/providers/ivi.py`).
  - Если Яндекс отвечает не 200 без входа, поставить условие на тот код, что виден через squid, но не 451, и записать
    это.
- [ ] **Step 5: Живьём — пороги.**
  - Тот же прогон с `-e CINEMA_PROXY_YOUTUBE=http://cord:wrong@127.0.0.1:3128` → `Выход к YouTube False`.
  - Без `-e CINEMA_PROXY_IVI` и с `CINEMA_PROXY_IVI=http://proxy-not-set.invalid:1`, как подставит compose →
    `Выход к ivi (msk) False`.
  - Вывод — в `$L/gatus-after.txt`; контейнер удалить.
- [ ] **Step 6: Commit:** «Мониторинг: выходы к YouTube, ivi и Яндексу проверяются настоящим запросом через свои
  прокси; без значения — красная, а не зелёная напрямую; срок сертификата — только у своих имён».

### Task 8: Слияние, выкатка, живые проверки, журнал (контроллер)

Порядок и проверки сверены с итоговым ревью ветки — «Чек-лист задачи 8 — по службам» в
`$WT/.superpowers/sdd/2026-12-12-deps-refresh/final-review.md`. Служба Telegram — в потоке: задача 3 сменила её рабочую
базу на `static-debian13:nonroot` и подняла `golang.org/x/sys` до 0.51.0 (Ruling 5/7), так что её образ выкатывается
здесь же.

- [ ] **Подготовка.**
  - Финальное ревью ветки целиком (`superpowers:requesting-code-review`). Слияние в локальный `main` — главная сессия.
  - В `/opt/ModernStreamingSystem` `git status -sb` показывает `main` без своих правок; `git log -1` — нужный
    коммит.
  - Метки отката ставятся **один раз** на весь поток (Р13), сразу для **восьми** образов — с `telegram`; `$TAG` и ID
    образов записать в `progress.md`:
    ```bash
    TAG=cord-rollback-$(date +%Y%m%d-%H%M%S)
    for s in core gateway services probe sniffer insight fleet telegram; do docker tag modern-streaming-$s:latest $TAG-$s:latest; done
    ```
    `infra/tidy.sh` (`tidy_rollbacks`) хранит один набор — последний по времени. Новый набор вытеснит
    `cord-rollback-20261212-124459-*` шага 3.1 — единственный, где сейчас есть `telegram`; без `telegram` в новом наборе
    служба осталась бы без отката, а отдельная метка для неё позже стёрла бы откаты остальных семи.
  - Имена переменных контейнера службы Telegram до выкатки — только имена, без значений:
    ```bash
    docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(docker compose ps -q telegram)" |
      cut -d= -f1 | sort >$L/telegram-env-before.txt
    ```
  - Срок: проверочные образы собраны 12.12 с 13:00 до 17:35 UTC, суточная уборка (`infra/tidy.sh`, 05:14 UTC) снимет
    кэш их сборки 14.12. Выкатка — до 14.12 05:14 UTC. Кэш жив — только **после** меток отката (сборка перевешивает
    `modern-streaming-insight:latest`) и при `active-meetings.sh` = 0: `docker compose build insight` проходит за
    секунды, слои — `CACHED`. Пошла настоящая сборка — прервать и стоп: пересобрать `cord-*-test:deps` и повторить
    проверки в образе (слой `apt-get upgrade`/`apk upgrade` другого дня — другие пакеты).
- [ ] **Порядок выкатки.** Перед каждым шагом `backlog/bin/active-meetings.sh` должен вернуть 0 (из
  `/opt/ModernStreamingSystem`; из рабочей копии без `.env` он сам спрашивает установку продукта). Каждая служба —
  своя команда; следующая начинается только после зелёных проверок предыдущей. Встреч e2e — не больше 10 в час:
  `watch.spec.ts` — 3, `connect.spec.ts` и `download.spec.ts` — посчитать до запуска.

| # | Команда | Проверки после |
| --- | --- | --- |
| 1 | `docker compose up -d --no-deps --force-recreate gatus vmalert` — сразу после слияния: файлы смонтированы из каталога установки, и любой перезапуск старого контейнера Gatus прочёл бы новый `gatus.yml` без переменных (`restart` их не даёт) | см. «Gatus и vmalert» ниже |
| 2 | `backlog/bin/deploy.sh insight` | `insight: healthy`; `docker compose logs --since 10m insight` без `ERROR`; отчёты пульта открываются; `POST /api/v1/t` обычной пачкой → 204 |
| 3 | `backlog/bin/deploy.sh core` (в фоне, до 20 мин) | `curl -fsS https://cord.online/api/v1/ping`, `…/api/v1/load`; `node scripts/smoke.mjs` → `PASS`; последняя версия Flyway та же; `docker run --rm --entrypoint sh modern-streaming-core:latest -c 'unzip -l /app/server.jar' \| grep -oE '(tomcat-embed-core\|jackson-(core\|databind))-[0-9.]+\.jar'` → 11.0.27, 3.1.8, 2.21.8, 2.22.3; `docker run --rm --entrypoint java modern-streaming-core:latest -version 2>&1 \| grep 'openjdk version'` — строка есть; Gatus «Ядро», «API», «Telegram» — `True` (служба Telegram пережила перезапуск ядра) |
| 4 | `backlog/bin/deploy.sh telegram` — после ядра: служба ждёт здорового ядра (`depends_on`) | см. «Служба Telegram» ниже |
| 5 | `backlog/bin/deploy.sh services probe` — после проверки certifi (ниже) | см. «Музыка и кинозал» ниже |
| 6 | `backlog/bin/deploy.sh sniffer` | `sniffer: running`; журнал без ошибок; метка `/run/cord-sniffer` на месте (`docker compose exec -T sniffer ls /run/cord-sniffer`); одна страница «По ссылке», которую не понимает yt-dlp, — поток найден (Chromium на обновлённых библиотеках Debian) |
| 7 | `backlog/bin/deploy.sh fleet` | `fleet: healthy`; страница флота пульта открывается; одна проверка узла из пульта (клиент SSH обновлён `apt-get upgrade`) |
| 8 | `backlog/bin/deploy.sh gateway` | см. «Шлюз» ниже |
| 9 | шлюз узла msk: только если `backlog/bin/active-meetings.sh --node msk` = 0, а если через msk уже включён российский вход — при `active-meetings.sh` = 0 целиком (edge узла несёт и вход) — `backlog/bin/node.sh msk deploy` (пересоздаёт все контейнеры узла, и SFU, и edge) | `backlog/bin/node.sh msk check` — зелёный; музыка во встрече на msk — на слух. Образ узел тянет сам с Docker Hub: не скачался — команда встанет до пересоздания, узел останется на прежних контейнерах (новый `Caddyfile.node` совместим с 2.11.3) |

- [ ] **Gatus и vmalert** (после шага 1).
  - В течение 6 минут: `curl -s 127.0.0.1:8084/api/v1/endpoints/statuses | python3 -I $L/task7-gatus-status.py` — все
    девять проверок `True`, три выхода (YouTube, ivi, Яндекс Музыка) — `True`.
  - `docker compose logs gatus | grep -c 'ignoring custom proxy'` → `0` (адрес прокси без схемы или с неверным `%`
    Gatus пропускает и идёт напрямую); `docker compose logs gatus | grep -cE '//[^/ ]*@'` → `0` — адресов с учётной
    записью в журнале нет. Печатать только счёт, не строки.
  - vmalert: `curl -s 127.0.0.1:8880/api/v1/rules | grep -oE '"name":"(SiteUnreachable|ExitDown|CertificateExpiresSoon)"' | sort -u`
    — три имени; в Grafana «Аптайм» панель сертификатов показывает только «Главная» и «API».
  - Красный выход при живых службах — не откат, а разбор условия (форма тела ivi и Яндекса на продукте не проверялась,
    Ruling 10); `ExitDown` — `warn`, владельца не будит. Без зелёного прогона выходов дальше не идти.
- [ ] **Служба Telegram** (после шага 4).
  - `telegram: healthy`; Gatus «Telegram» — `True`; `docker compose logs --since 10m telegram` без ошибок TLS
    (`x509`, `certificate`) и базы — новая база несёт свои корневые сертификаты и tzdata, с ними служба ходит в Bot API.
  - Mini App без Telegram:
    `curl -s -X POST -H 'Authorization: tma junk' -w ' %{http_code}\n' https://cord.online/api/v1/telegram/app/session`
    → `401`, в теле `TG_INIT_DATA` (не `503 TG_OFF`: токен бота и база у службы на месте).
  - Имена переменных — те же: та же команда, что в «Подготовке», в `$L/telegram-env-after.txt`;
    `diff $L/telegram-env-before.txt $L/telegram-env-after.txt` — пусто.
  - Бинарь — `go1.26.12` и `golang.org/x/sys v0.51.0` (сборка без оболочки — файл достаётся из образа):
    ```bash
    c=$(docker create modern-streaming-telegram:latest)
    docker cp -q "$c:/cord-telegram" $L/after/cord-telegram; docker rm "$c" >/dev/null
    docker run --rm --network none -v $L/after/cord-telegram:/b:ro $GO go version -m /b | grep -E '^/b:|x/sys'
    ```
  - Владелец: `/start` у `@cord_online_bot` — ответ пришёл (длинный опрос Bot API жив на новых корнях); Mini App
    (`/tg`) открывается в Telegram, `app/session` — 200, вход во встречу беседы проходит.
- [ ] **Музыка и кинозал** (шаг 5).
  - До выкатки — корни certifi 2026.11.20 (из него ушли 8 корней; зелёный Gatus этого не доказывает: у него свой
    набор корней Go). Рукопожатие TLS с `certifi.where()` из проверочного образа по хостам площадок — это запросы к
    площадкам, не к продукту:
    ```bash
    docker run --rm -v $L/certifi-check.py:/c.py:ro --entrypoint python cord-services-test:deps -I /c.py \
      www.youtube.com redirector.googlevideo.com rutube.ru vk.com vkvideo.ru www.ivi.ru api.ivi.ru \
      api.music.yandex.net storage.mds.yandex.net
    ```
    Скрипт — в `$L` (`ssl.create_default_context(cafile=certifi.where())`, рукопожатие по каждому хосту). Выход 1
    (отказ проверки сертификата) — стоп. «Нет соединения» — не довод: хост закрыт с этого адреса, служба
    ходит к нему через свой прокси. Замер 12.12.2026 на `cord-services-test:deps`: все `ok`, кроме `vkvideo.ru`
    (таймаут соединения).
  - Зонд: `curl -s 127.0.0.1:9402/metrics | grep -E '^cord_probe_(loss_ratio|last_success_timestamp_seconds)'` →
    потери 0, последний успех не старше 2 минут (два прогона).
  - YouTube: из `$WT/web` выполнить `PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test e2e/watch.spec.ts`
    (это 3 встречи из 10 в час). Первые два сценария — passed. «the player speaks the original language and can be
    subtitled» — известный провал через s2 (одна озвучка, меню не показывается), не регресс.
  - Яндекс:
    ```bash
    docker compose exec -T services python -c "import os, httpx; print(httpx.get('https://api.music.yandex.net/search',
      params={'text': 'cord', 'type': 'artist', 'page': 0}, proxy=os.environ['CINEMA_PROXY_YANDEX'], timeout=15).status_code)"
    ```
    Ожидание: `200`; `docker compose logs --since 30m services | grep -c ' 451'` → `0`.
  - Журнал SFU: +7–8 строк WARN «error reading data channel» в минуту от зонда — ожидаемо.
  - Владелец: трек YouTube и трек Яндекса во встрече на `main` и на узле `msk` — стерео, 2 минуты без провалов.
    Кинозал ivi открывает каталог.
- [ ] **Шлюз** (шаг 8). В одном образе три связанные вещи: Caddy 2.11.9, `Caddyfile` с `timeouts` (директива есть
  только с 2.11.8 — откат только меткой образа, не правкой файла) и новый бандл веба.
  - `deploy.sh` сверил `cord-build` = HEAD; `node scripts/smoke.mjs` → `PASS`;
    `curl -sI https://cord.online/tg | grep -i content-security-policy` содержит `frame-ancestors https://web.telegram.org`;
    из `$WT/web`: `PLAYWRIGHT_BASE_URL=https://cord.online npx playwright test e2e/connect.spec.ts e2e/download.spec.ts`
    → passed.
  - Простой записи (Ruling 9; предел Caddy — минута, паузы с запасом > 90 с): трек музыки на паузе — продолжает с того
    же места; очередь из двух треков — запасная дека доигрывает второй целиком; кинозал в Safari/iOS — пауза и
    продолжение; установщик Windows — пауза загрузки в браузере и продолжение; молчащий сокет событий жив; вложение
    ≈ 100 МБ скачивается целиком (`GET /api/v1/attachments/{id}/content` — через ядро, tusd GET не отдаёт).
  - Доска: вставить `graph TD; A-->B` — диаграмма появилась, в консоли нет ошибок и нарушений CSP (единственный путь,
    где работают dompurify, lodash-es и nanoid 4).
  - Один раз записать длину адреса сигналинга (`/rtc/v1?…`) из Chrome, Safari и клиента Windows — ожидается 3–5 КБ при
    пределе заголовков 16 КиБ.
  - Через 30 минут: в журнале шлюза посчитать `deadline exceeded` и ответы 431 — от обычных людей их быть не должно.
  - Загрузка музыки и вложения с телефона — проходит (новый минутный простой тела запроса).
- [ ] **Сканы того, что запущено** — восемь образов, с `telegram`:
  ```bash
  for s in core gateway services probe sniffer insight fleet telegram; do
    $OSV scan image modern-streaming-$s:latest --format json --output-file $L/after/run-$s.json
    $FIX --allow $L/allow.txt $L/after/run-$s.json
  done
  ```
  Ожидание: выход 0 у каждого. Образ шлюза узла msk — отдельной строкой в журнал (14 находок Alpine, отложено).
  Затем снять проверочные образы `cord-*-test:deps`: уборка их не знает.
- [ ] **Откат** — любой провал проверки. Остановить поток и откатить ровно ту службу:
  ```bash
  for s in <службы шага>; do docker tag $TAG-$s:latest modern-streaming-$s:latest; done   # services всегда вместе с probe
  backlog/bin/active-meetings.sh && docker compose up -d --no-deps <службы шага>
  ```
  - Служба Telegram — метка `$TAG-telegram`; данных и миграций у неё в потоке нет.
  - Gatus: `git revert` обоих коммитов задачи 7 (3b1eacd0, 4fa98afc) → слияние →
    `docker compose up -d --no-deps --force-recreate gatus vmalert`.
  - Узел msk: `git revert` строки `compose.node.yaml` → `node.sh msk deploy`, когда узел пуст.
  - Затем код: `git revert` коммитов службы в worktree → слияние → обычная выкатка, чтобы образы снова совпадали с HEAD.
  - Миграций в потоке нет.
- [ ] **Журнал** `backlog/journal/<дата>-deps-refresh.md` — в стиле `2026-11-09-release-1.3.5.md`, без SHA и
  секретов:
  - зачем;
  - таблица «было → стало» по службам, с `telegram`;
  - число находок до и после (из `$L`);
  - исключения из `allow.txt` с причинами;
  - время выкатки по службам и `$TAG`;
  - живые проверки;
  - новое для людей: 431 на заголовки больше 16 КиБ, минутный простой тела загрузки (tus продолжит сам, музыку —
    отправить заново);
  - граница мерила: «0 исправимых» — среди того, что видит osv-scanner (не Chromium плеера страниц, не JRE temurin,
    не deno);
  - что осталось владельцу (ниже).

  Commit: «Журнал: освежение зависимостей и проверок выходов».

## Вне объёма и вопросы владельцу

- **SFU.** `livekit-server` v1.13.6 собран с `livekit/dtls` 3.1.5-warp.1. Советы GO-2026-7068 и 7069 (`introduced=0`,
  исправлены в 3.1.14) вероятно касаются и его. Есть v1.13.11 и v1.14.0. Подъём — отдельное решение, со сверкой
  лестницы кодеков.
- **Caddy.** Своя сборка `xcaddy` на Go 1.26.12 с поднятыми модулями — или ждём следующий выпуск Caddy (Р11). В edge
  (`livekit/caddyl4:v2.11.3`) вероятно та же находка Caddy, что исправлена в 2.11.5.
- **Python на trixie** (Р9) — `ffmpeg` 7.1 для кинозала и музыки.
- **Maven 3.9.16 / 3.10** для сборочной ступени ядра (Р2).
- **Сторонние образы compose:** postgres 18.3, redis 8.6.6, gatus 5.38.0 (есть), grafana, victoriametrics,
  alertmanager, tusd, экспортеры, `alpine:3.23.3` у `volume-init`. Прокси YouTube на s2 — `ubuntu/squid:6.10-24.10_edge`
  без digest, Ubuntu 24.10 уже без поддержки.
- **Прочее:** находки `mobile/package-lock.json` (Android); SEC-011 — своя роль Postgres у службы Telegram (разбор
  отнёс её к «освежению инфраструктуры», в бриф этого плана она не входит); `staticcheck` U1000 в
  `services/publisher/probe.go:234`.
