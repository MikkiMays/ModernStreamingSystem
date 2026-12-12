# Российский вход через `msk` — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** люди в России открывают сайт, API и сокеты Cord через `msk`, когда их провайдер замораживает соединения с
зарубежным хостером; ядро видит их настоящий адрес; остальные ходят напрямую, как сейчас; при отказе `msk` россияне
за 2–4 минуты возвращаются на прямой путь.

**Architecture:** сначала ворота — доказать замером, что сам `msk` из домашних сетей России открывается. Затем edge
`msk` пропускает TLS имени продукта по SNI, не вскрывая, с PROXY v2 на отдельный порт ядра (8444), открытый только
адресу `msk`; на ядре этот порт — сервер `http` в `edge.json` с обёртками слушателя `proxy_protocol` и `layer4`.
Людей на вход направляет гео-маршрутизация Cloudflare Load Balancing (страна `RU` → `msk`), она же снимает `msk` при
отказе; сторож на ядре только наблюдает и получает российский сигнал.

**Tech Stack:** Node 24.11.1 (`scripts/*.mjs`, `node:test`); Caddy 2.11.3 + caddy-l4 0.1.1 (образ
`livekit/caddyl4:v2.11.3`, по digest); Caddy 2.11.4 (шлюз); Cloudflare Load Balancing (серое облако); Gatus 5.37,
VictoriaMetrics/vmalert 1.154; Playwright (версия `web/`). Версии и их поддержка — spec §13.

**Spec:** `docs/architecture/russian-entry-msk.md`, редакция 2. Решения контролёра Р1–Р7 —
`/opt/cord-ops/ledgers/2026-12-12-msk-entry/rulings.md`. Песочница и её прогон —
`/opt/cord-ops/ledgers/2026-12-12-msk-entry/sandbox/` (`run-2026-12-12.txt`). Строки кода — по `main` 96fcac0b.

**Порядок:** задача 1 — ворота; при «стоп» задачи 2–8 не начинаются. Задачи 9 и 10 — условные: каждая исполняется
только по своему признаку. **Вне объёма** (spec §12): список входов в клиенте Windows, раздача ретранслятора только
при закрытом UDP, HTTP/2 на входе, доля успешных загрузок из клиентской аналитики, кинозал мимо входа.

## Global Constraints

- Документы, коммиты, журналы — по-русски, в стиле соседних. Автор коммитов — `Claude <noreply@anthropic.com>`, в
  конце сообщения — `Co-Authored-By` модели-исполнителя. GitHub заблокирован: worktree — от локального `main`, push
  нет, CI нет — полные прогоны здесь.
- Никогда: `docker compose down -v`, голый `docker compose up -d`, force-push, `reset --hard` чужой работы.
- Выкатка — только задачи 1 (шаг 3), 7, 8 и условные 9–10, только из `/opt/ModernStreamingSystem`, только без идущих
  встреч (`backlog/bin/active-meetings.sh`, для узла — `--node msk`). Остальные задачи к продукту и `msk` не ходят,
  кроме чтения.
- DNS и балансировщик меняют только задачи 8 и 10 и только по слову владельца. Секреты (`.env`, `.local/`, токены) не
  попадают в репозиторий, журналы и вывод команд.
- Кодеки и лестница `docs/codecs.md` не трогаются. Ядро (Java) и веб-приложение (кроме e2e и `playwright.config.ts`)
  не меняются; контракты не меняются.
- Образы — только публичные, закреплённые по digest; тяжёлых сборок на этой машине нет.
- Обработчик layer4 `proxy_protocol` **не использовать** (spec §6.2): PROXY снимается только обёрткой слушателя.
- Значения, закреплённые проектом (менять только вместе со spec): порт входа ядра **8444/tcp**; объект замера —
  **262144** случайных байта по пути `/api/v1/blob`; сторож: интервал **20 с**, срок запроса **8 с**, не меньше
  **32768 байт**, **3** отказа, **15** успехов, пауза **600 с**, не больше **6** смен за 24 ч, порт
  **127.0.0.1:9403**; российский сигнал: раз в **30 мин**, **10** точек по входу и **10** по контролю, алерт при доле
  ниже **0,6** и контроле не ниже **0,9**; балансировщик: TTL **30**, монитор **60 с / 5 с / 2 отказа**; правило ворот:
  «идём» — `msk` ≥ **80 %** и не хуже «зелёной» сети больше чем на **10 п.п.**, «стоп» — в пределах **10 п.п.** от
  Selectel или ниже **60 %**.
- На `msk` стоит чужой сайт владельца (порт 80, `127.0.0.1:8443`, контейнеры `kalkutta-menu`, `karta-tiles`) — не
  трогать без его слова.
- Не более двух субагентов сразу. Задачи 2–6 (генераторы, сторож, e2e) — Opus; условная 9 (медиа) — Fable; 1, 7, 8,
  10 — главная сессия. Документация библиотек — Context7 (Caddy, Gatus, coturn) и документация Cloudflare до
  написания конфигурации.

## Review Focus

1. **Заголовок PROXY и `ClientHello` пришли одним сегментом** (так у настоящего браузера: `ClientHello` ≈ 1,5 КБ) →
   соединение через вход обслуживается каждый раз — задача 2, случаи E1 (20 запросов TLS подряд) и E10.
2. **PROXY не дошёл, не принят или вход настроен без него — в том числе с адреса самого входа** → порт закрыт, а не
   «все россияне с адреса `msk`» — задача 2, случаи E3–E5, E12, E13.
3. **`msk` замер на 28–49 с и ожил; `msk` дёргается; лежит ядро, а не `msk`** → вердикт сторожа не меняется в первом
   и третьем случае и не флапает во втором, алерты не сыплются — задача 4, тесты
   `stallShorterThanThreeProbesDoesNotFlip`, `flappingIsHeldByDwellAndDailyLimit`, `bothPathsDownLeavesVerdictAlone`.
4. **Служба независимых точек недоступна, отвечает мусором, исчерпала предел или контроль тоже просел** → ни падения
   сторожа, ни ложного алерта «Россия не открывает вход» — задача 4, тесты `ruSignalSurvivesApiErrors`,
   `ruSignalIsVoidWhenControlFails`.
5. **Гео ошиблось или у человека закрыт UDP** → замер «до ядра» идёт по прямому имени, а не через Москву — задача 3,
   `controlProbeUrlIsTheDirectName` и случай стенда шлюза.

---

### Task 1: Ворота «идём / не идём» — до любого кода входа (Р1)

**Files:**
- Modify: `infra/Caddyfile.node` (рядом с `handle /api/v1/ping`), `compose.node.yaml` (том шлюза),
  `backlog/bin/node.sh` (`deploy`: файл объекта), `infra/caddy-node-test.sh` (случаи узла)
- Create: `backlog/journal/2026-12-12-russian-entry.md`
- Modify: `backlog/OWNER-ACTIONS.md` (пункты spec §12, буквы после последней занятой)

**Interfaces:**
- Produces: `GET https://<узел>/api/v1/blob` — 200, ровно 262144 байта, `Content-Type: application/octet-stream`,
  `Cache-Control: no-store`, `Access-Control-Allow-Origin: *`; отдаёт сам шлюз-лайт из файла `probe/blob.bin` рядом с
  compose узла (том `./probe:/srv/probe:ro`); `node.sh deploy` создаёт файл из `/dev/urandom`, если его нет.
- Produces: в журнале — таблица ворот и вердикт «идём / стоп / между», на который ссылаются задачи 2–8.

Объект — единственный код до ворот: без него `msk` мерить нечем, кроме пинга, который spec называет слепым.

- [ ] **Step 1: Тест объекта** в `infra/caddy-node-test.sh` (шлюз узла): `GET /api/v1/blob` — 200, длина 262144,
  три заголовка выше; `HEAD` — 200 с той же длиной; `POST` — не 200; `/api/v1/blob/../x` и `/api/v1/blob/x` файла не
  отдают; `/api/v1/ping` и `/rtc` — как прежде. Run: `CADDY_TEST_ONLY=node bash infra/caddy-node-test.sh`. Expected: FAIL.
- [ ] **Step 2: Реализовать** `handle /api/v1/blob` (точное совпадение пути, `file_server` одного файла), том и
  создание файла в `node.sh deploy` (права 644). Тест проходит. Commit — «Узел: объект для замера пути `/api/v1/blob`».
- [ ] **Step 3: Выкатить на `msk`** — `backlog/bin/active-meetings.sh --node msk`, `backlog/bin/node.sh msk deploy`.
  Проверка с ядра: `curl -s -o /dev/null -w '%{http_code} %{size_download}' https://msk.cord.online/api/v1/blob` —
  `200 262144`; `backlog/bin/node.sh msk check` — как прежде. Откат — прежний `Caddyfile` узла и `deploy`.
- [ ] **Step 4: Замер независимыми точками** (Globalping; имя продукта уходит во внешнюю службу — разрешено
  утверждённым планом переезда, шаг 1, и решением Р1). Измерения `http`, HTTPS GET, страна `RU`, метка
  `eyeball-network`, по 40 точек, **три раза в разное время суток** (утро, день, вечер по Москве):

  | Цель | Адрес |
  | --- | --- |
  | `msk` | `msk.cord.online/api/v1/blob` |
  | ядро | `cord.online/` |
  | Selectel | `speedtest.selectel.ru/100MB` |
  | Yandex Cloud | `storage.yandexcloud.net/yandexcloud-yc/install.sh` (9,9 КБ, проверено 12.12) |
  | VK Cloud | `hb.ru-msk.vkcloud-storage.ru/` (ответ 307 — считается рукопожатие и любой ответ) |
  | контроль | `mirror.yandex.ru/ubuntu/ls-lR.gz` |

  В журнал — по каждой цели и каждому замеру: ответило / всего, причины отказов, список сетей, где `msk` ответил, а
  ядро нет, и наоборот. Контроль ниже 90 % — замер недействителен, повторить.
- [ ] **Step 5: Руками владельца** (пункт в `OWNER-ACTIONS.md` и сообщение ему): без VPN, дома и с мобильного, открыть
  `https://msk.cord.online/api/v1/blob` (файл 256 КБ скачался или завис) и `https://cord.online` (приложение открылось
  целиком или нет); если есть двое людей без VPN — то же у них. Ответы — в журнал дословно. Ручная проверка старше
  замера зондом.
- [ ] **Step 6: Точка отсчёта** — агрегаты `insight.an_sessions` за 14 дней (`country`, `vpn`, `net`: сессии и люди);
  `backlog/bin/node.sh msk check`; `steal`, память, `nf_conntrack_count` на `msk`.
- [ ] **Step 7: Вердикт** по правилу Global Constraints, одной строкой в журнале:
  - **идём** — задачи 2–8;
  - **стоп** — код входа не пишется; в `OWNER-ACTIONS.md` — вопрос о площадке входа в сети, которая в замере оказалась
    «зелёной» (какой именно, с числами); план возобновляется с задачи 1 на новой площадке;
  - **между** — решает шаг 5; если владелец не ответил — ждать его, задачи 2–6 (код без выкатки) можно начать.
- [ ] **Step 8: Пункты владельцу и commit** — шесть пунктов spec §12 в `OWNER-ACTIONS.md`; `git add` журнала и файла
  владельца; сообщение — «Журнал: ворота российского входа — замер, вердикт, вопросы владельцу».

### Task 2: Генератор входа — порт входа ядра, маршрут узла, HTTP-01, стенд (Р3, Р6)

**Files:**
- Modify: `scripts/edge-config.mjs` (`createEdge`, строки 203–269), `scripts/edge-config.test.mjs`
- Modify: `scripts/node-config.mjs` (блок «Медиаузел», рядом с `legacy-hosts`), `scripts/node-config.test.mjs`
- Create: `infra/entry-test.sh`

**Interfaces:**
- Produces: `export const ENTRY_PORT = 8444`. Новые аргументы `createEdge(args)`: `"entry-from"` — адреса входов IPv4
  через запятую (сторона ядра); `"entry-port"` — порт входа, по умолчанию 8444; `"entry-hosts"` — имена, которые узел
  пропускает сквозным проходом; `"entry-upstream"` — `IPv4:порт` ядра. Пустая строка значит «нет». `configure.mjs`
  сохраняет аргументы в `topology.json` сам (как `legacy-hosts`).
- Produces: поля реестра узла `entryHosts: string[]`, `entryUpstream: string`; флаги
  `node-config.mjs --entry-hosts=… --entry-upstream=…` (пустое значение убирает оба).
- Produces: в режимах `strict` и `simple` политика выпуска сертификатов всегда с `challenges.http.disabled: true`
  (раньше — только при `legacy-hosts`). Следствие: издатель в политике один — как уже сейчас на `msk`.

- [ ] **Step 1: Тесты генератора** в `scripts/edge-config.test.mjs` (имена `hosts` — из файла):

```js
test("вход ядра: PROXY только от адресов входа, без заголовка закрыто и для них, ведёт только имя приложения", () => {
  const config = createEdge({ ...hosts, "entry-from": "198.51.100.7" });
  const entry = config.apps.http.servers.entry;
  assert.deepEqual(entry.listen, [":8444"]);
  assert.deepEqual(entry.listener_wrappers[0], {
    wrapper: "proxy_protocol", timeout: "5s", allow: ["198.51.100.7/32"], fallback_policy: "REJECT",
  });
  const app = config.apps.layer4.servers.main.routes.find((r) => r.match[0].tls.sni[0] === hosts.app);
  // Р3: после обёртки PROXY адрес соединения равен адресу входа, только когда заголовка не было, — такое закрываем первым.
  assert.deepEqual(entry.listener_wrappers[1], { wrapper: "layer4", routes: [
    { match: [{ remote_ip: { ranges: ["198.51.100.7/32"] } }], handle: [{ handler: "close" }] },
    app,
  ] });
  assert.equal(entry.listener_wrappers.length, 2);
  assert.deepEqual(entry.automatic_https, { disable: true });
  assert.deepEqual(entry.routes, [{ handle: [{ handler: "static_response", status_code: 421, close: true }] }]);
  // Обработчика layer4 `proxy_protocol` нет нигде (spec §6.2).
  assert.equal(JSON.stringify(config).includes('"handler":"proxy_protocol"'), false);
  assert.equal(createEdge(hosts).apps.http, undefined);
  const two = createEdge({ ...hosts, "entry-from": "198.51.100.7,198.51.100.8", "entry-port": "9444" }).apps.http.servers.entry;
  assert.deepEqual(two.listen, [":9444"]);
  assert.deepEqual(two.listener_wrappers[0].allow, ["198.51.100.7/32", "198.51.100.8/32"]);
  assert.deepEqual(two.listener_wrappers[1].routes[0].match[0].remote_ip.ranges, ["198.51.100.7/32", "198.51.100.8/32"]);
});

test("вход ядра: негодные адреса и порты — отказ", () => {
  for (const options of [
    { "entry-from": "msk.example.test" }, { "entry-from": "::1" },
    { "entry-from": "198.51.100.7,198.51.100.7" }, { "entry-port": "8444" },
    { "entry-from": "198.51.100.7", "entry-port": "8091" }, { "entry-from": "198.51.100.7", "entry-port": "443" },
    { "entry-from": "198.51.100.7", "entry-port": "8444;sh" },
  ]) assert.throws(() => createEdge({ ...hosts, ...options }), JSON.stringify(options));
  assert.throws(() => createEdge({ mode: "ip", ip: "192.0.2.1", "entry-from": "198.51.100.7" }), /SNI/);
});

test("вход узла: имя продукта уходит на порт входа ядра без вскрытия TLS, с PROXY v2", () => {
  const config = createEdge({ ...hosts, "entry-hosts": "cord.example.test", "entry-upstream": "192.0.2.9:8444",
    "legacy-hosts": "jarvis.example.test" });
  const routes = config.apps.layer4.servers.main.routes;
  assert.deepEqual(routes.at(-2), {
    match: [{ tls: { sni: ["cord.example.test"] } }],
    handle: [{ handler: "proxy", proxy_protocol: "v2", upstreams: [{ dial: ["192.0.2.9:8444"] }] }],
  });
  // Сертификата на имя продукта у входа нет: он остаётся на ядре.
  assert.deepEqual(config.apps.tls.certificates.automate, Object.values(hosts));
  for (const options of [
    { "entry-hosts": "cord.example.test" }, { "entry-upstream": "192.0.2.9:8444" },
    { "entry-hosts": hosts.app, "entry-upstream": "192.0.2.9:8444" },
    { "entry-hosts": "jarvis.example.test", "entry-upstream": "192.0.2.9:8444", "legacy-hosts": "jarvis.example.test" },
    { "entry-hosts": "cord.example.test", "entry-upstream": "core.example.test:8444" },
    { "entry-hosts": "*.example.test", "entry-upstream": "192.0.2.9:8444" },
  ]) assert.throws(() => createEdge({ ...hosts, ...options }), JSON.stringify(options));
});

test("HTTP-01 выключен всегда: сертификат проверяется только по TLS-ALPN на 443 (Р6)", () => {
  for (const args of [hosts, { domain: "meet.example.test", ip: "192.0.2.1" }, { ...hosts, "entry-from": "198.51.100.7" }])
    assert.equal(createEdge(args).apps.tls.automation.policies[0].issuers[0].challenges.http.disabled, true, JSON.stringify(args));
  assert.equal(createEdge({ mode: "ip", ip: "192.0.2.1" }).apps.tls.automation, undefined);
});
```

  В `scripts/node-config.test.mjs` (в стиле соседних): `--entry-hosts=cord.example.test
  --entry-upstream=192.0.2.9:8444` пишет в реестр `entryHosts`/`entryUpstream` и маршрут в `nodes/<id>/edge.json`;
  `--refresh` без флагов их сохраняет; `--entry-hosts=` убирает оба поля и маршрут.

- [ ] **Step 2: Прогнать — тесты падают.** Run: `node --test scripts/edge-config.test.mjs scripts/node-config.test.mjs`.
  Expected: FAIL (`apps.http` undefined; маршрута нет; `automation` undefined без `legacy-hosts`).
- [ ] **Step 3: Реализовать в `createEdge`.** Сторона ядра — `apps.http.servers.entry` ровно такой формы:

```json
{ "listen": [":8444"],
  "listener_wrappers": [
    { "wrapper": "proxy_protocol", "timeout": "5s", "allow": ["<адрес входа>/32"], "fallback_policy": "REJECT" },
    { "wrapper": "layer4", "routes": [
      { "match": [ { "remote_ip": { "ranges": ["<адрес входа>/32"] } } ], "handle": [ { "handler": "close" } ] },
      { "…": "маршрут имени приложения, тот же объект, что на 443" } ] } ],
  "automatic_https": { "disable": true },
  "routes": [ { "handle": [ { "handler": "static_response", "status_code": 421, "close": true } ] } ] }
```

  Сторона узла — маршрут сквозного прохода с `proxy_protocol: "v2"` после маршрутов своих имён и перед `legacy`.
  Проверки аргументов — как у `legacyHosts`: порт непривилегированный, не из `RESERVED` и не порт служб; имена входа не
  пересекаются со своими и `legacy`; режим `ip` — отказ с упоминанием SNI. В `node-config.mjs` — флаги и поля реестра
  по образцу `legacy-hosts`.
- [ ] **Step 4: Тесты проходят.** Run: та же команда. Expected: PASS; прежние тесты файла не изменились (тест
  «cohost…» по-прежнему видит `http.disabled`).
- [ ] **Step 5: Стенд `infra/entry-test.sh`** по образцу `infra/caddy-node-test.sh` (контейнер edge `--network none`,
  клиент на Python во втором контейнере того же сетевого пространства, наружу ничего не открыто, настоящий `.env` не
  читается). Обе конфигурации порождает `createEdge` (ядро: `entry-from` = адрес «входа» `127.0.0.3`; узел:
  `entry-hosts`, `entry-upstream=127.0.0.1:8444`, исходящий адрес `127.0.0.3` — подстановкой `local_address` в
  порождённый файл); сертификаты — внутренним издателем (подстановкой `issuers: [{module: "internal"}]`); шлюз —
  заглушка `http` с той же обёрткой PROXY, что в `infra/Caddyfile`, отвечает `remote=<адрес>`. Рабочий образец —
  `sandbox/closed-for-entry-address.*`. Случаи (выход 0 — все сошлись):
  - E1: 20 запросов TLS подряд через вход с адреса `127.0.0.2` — все 200 и `remote=127.0.0.2`;
  - E2: адрес в ответе не равен адресу входа `127.0.0.3`;
  - E3: с чужого адреса на порт входа с поддельным PROXY v1 и v2 — соединение закрыто, ответа нет;
  - E4: с чужого адреса без PROXY, не TLS — 421;
  - E5: с чужого адреса без PROXY, TLS — обслужен под своим адресом (не подменённым);
  - E6: в контейнере слушаются только 443, 8444 и порт заглушки; 80 не слушается;
  - E7: SNI чужого имени на 443 «узла» — рукопожатие рвётся;
  - E8: WebSocket через вход — 101, эхо кадра, после 90 с простоя кадр проходит;
  - E9: рукопожатие с ALPN `acme-tls/1` через вход кончается так же, как напрямую на 443 «ядра»;
  - E10: заголовок PROXY отдельно, `ClientHello` через 1 с — 200;
  - E11 (регрессия находки): конфигурация `sandbox/broken-l4-handler.json` на том же образе — запрос TLS **падает**;
    случай печатает «дефект caddy-l4 на месте» и стенд не валит, а когда запрос начнёт проходить — «дефект исправлен
    в образе, схему можно упростить»;
  - E12 (Р3): с адреса входа `127.0.0.3` **без** PROXY — не TLS и настоящий TLS (тот же проход по SNI, но без
    `proxy_protocol`) — соединение закрыто, шлюз запроса не видел;
  - E13: PROXY от входа называет адресом клиента адрес самого входа — закрыто.
- [ ] **Step 6: Прогнать стенд.** Run: `bash infra/entry-test.sh`. Expected: `E1…E13` — «ок», выход 0.
- [ ] **Step 7: Commit** — «Вход: порт входа ядра и сквозной проход узла в генераторе edge, HTTP-01 выключен, стенд».

### Task 3: Прямое имя для замера узла управления

**Files:**
- Modify: `infra/Caddyfile:355-359` (блок `@rtc`), `infra/caddy-node-test.sh` (случаи шлюза управления)
- Modify: `scripts/node-config.mjs` (запись узла управления, `probeUrl`), `scripts/node-config.test.mjs`

**Interfaces:**
- Produces: в режиме `strict` `probeUrl` узла управления — `https://<RTC_HOST>`; шлюз на имени `RTC_HOST` отвечает на
  `GET /api/v1/ping` тем же телом и заголовками, что `infra/Caddyfile.node` (`{"serverTime":…,"node":"<NODE_ID>"}`,
  `Access-Control-Allow-Origin: *`, `Cache-Control: no-store`). В `simple`/`ip` (`RTC_HOST` = `APP_HOST`) — без изменений.

- [ ] **Step 1: Тесты.** В `node-config.test.mjs` — `controlProbeUrlIsTheDirectName`: при `.env` с
  `RTC_HOST=rtc.example.test`, `PUBLIC_URL=https://meet.example.test` запись `control: true` реестра имеет
  `probeUrl === "https://rtc.example.test"`; при `RTC_HOST` = `APP_HOST` — `probeUrl === PUBLIC_URL`. В
  `caddy-node-test.sh` (шлюз управления): `GET /api/v1/ping` с `Host: <RTC_HOST>` — 200, JSON с полем `node`,
  `Access-Control-Allow-Origin: *`; `GET /` на том же имени — по-прежнему 404; `/rtc` на нём — как прежде.
- [ ] **Step 2: Тесты падают.** Run: `node --test scripts/node-config.test.mjs && CADDY_TEST_ONLY=control bash
  infra/caddy-node-test.sh`. Expected: FAIL (`probeUrl` = имя продукта; пинг 404).
- [ ] **Step 3: Реализовать:** `handle /api/v1/ping` внутри `handle @rtc` перед `import signaling`; в
  `node-config.mjs` — `probeUrl: env.RTC_HOST && env.RTC_HOST !== env.APP_HOST ? "https://" + env.RTC_HOST : env.PUBLIC_URL`.
- [ ] **Step 4: Тесты проходят;** `bash infra/csp-check.sh` — зелёный (CSP имя `RTC_HOST` уже разрешает).
- [ ] **Step 5: Commit** — «Замер узла управления — по прямому имени, а не по имени продукта».

### Task 4: Сторож-наблюдатель и российский сигнал (Р2, Р5)

**Files:**
- Create: `scripts/entry-watch.mjs`, `scripts/entry-watch.test.mjs`
- Modify: `compose.yaml` (служба `entry-watch`, профиль `entry`)

**Interfaces:**
- Produces (`scripts/entry-watch.mjs`), DNS сторож **не пишет**:
  `export const LIMITS = { intervalMs: 20000, probeTimeoutMs: 8000, minBytes: 32768, failsToFallback: 3,
  oksToPrimary: 15, dwellMs: 600000, maxFlipsPerDay: 6 };`
  `export function decide(state, sample, nowMs, limits = LIMITS): { state, action: null | "to-fallback" |
  "to-primary", reason: string }`, где `state = { target: "primary"|"fallback", fails, oks, flips: number[], hold:
  null|"primary"|"fallback" }`, `sample = { msk: boolean, direct: boolean }`. `target` — вердикт: `primary` — «вход
  годен», `fallback` — «вход мёртв». Пауза `dwellMs` и предел суток сдерживают только возврат к `primary`.
  `export async function probePath({ ip, host, timeoutMs, minBytes }): Promise<{ ok, ms, bytes, error? }>` — TLS на
  `ip:443` с SNI и `Host` = `host`, с проверкой сертификата; `GET /`, из ответа первый `/assets/*.js`, `GET` его; `ok` —
  оба 200 и байт не меньше `minBytes`.
  `export function ruRatio(measurement): { ok: number, total: number }` — разбор ответа службы независимых точек: точка
  засчитана, если её результат `finished` и код ответа < 400; точки с отказом самой точки («Private IP…») не считаются.
  `export async function ruSignal({ url, controlUrl, probes, request }): Promise<{ ratio: number|null, control:
  number|null, void: boolean }>` — два измерения (вход и контроль), `void: true`, если контроль ниже 0,9, служба
  ответила ошибкой или пределом, либо точек вернулось меньше половины заказанных.
  HTTP на `127.0.0.1:9403`: `/metrics` (`cord_entry_up{path="msk|direct"}`, `cord_entry_probe_seconds{path}`,
  `cord_entry_target{target}`, `cord_entry_flips_total`, `cord_entry_ru_ok_ratio`, `cord_entry_ru_control_ratio`,
  `cord_entry_ru_checked_timestamp_seconds`, `cord_entry_ru_errors_total`), `/health/msk`, `/health/direct`.
- Окружение — **только** файл `.local/entry.env` (общий `.env` службе не даётся): `ENTRY_HOST`, `ENTRY_IP`,
  `DIRECT_IP`, `ENTRY_RU=on|off`, `ENTRY_RU_URL`, `ENTRY_RU_CONTROL_URL`. Состояние — `/state/state.json`, фиксатор
  вердикта — `/state/hold`. Токена Cloudflare в этой задаче нет.

- [ ] **Step 1: Тесты `decide`** (вспомогательная `run(state, samples, startMs)` прогоняет выборки с шагом 20 с и
  возвращает `{ state, actions, reason }`):

```js
const fresh = (target = "primary") => ({ target, fails: 0, oks: 0, flips: [], hold: null });
const bad = { msk: false, direct: true }, good = { msk: true, direct: true };

test("stallShorterThanThreeProbesDoesNotFlip", () => {
  const { state, actions } = run(fresh(), [bad, bad, good, bad, bad, good], 0);
  assert.deepEqual(actions, []); assert.equal(state.target, "primary");
});
test("threeFailuresWithDirectAliveFlipToFallback", () => {
  assert.deepEqual(run(fresh(), [bad, bad, bad], 0).actions, ["to-fallback"]);
});
test("bothPathsDownLeavesVerdictAlone", () => {
  assert.deepEqual(run(fresh(), Array(30).fill({ msk: false, direct: false }), 0).actions, []);
});
test("returnsToPrimaryAfterFifteenGoodProbesAndDwell", () => {
  const s = { ...fresh("fallback"), flips: [0] };
  assert.deepEqual(run(s, Array(15).fill(good), 20_000).actions, []);           // 5 минут здоровья, но пауза 10 минут
  assert.deepEqual(run(s, Array(15).fill(good), 600_000).actions, ["to-primary"]);
  assert.deepEqual(run(s, [...Array(14).fill(good), bad, ...Array(14).fill(good)], 600_000).actions, []);
});
test("flappingIsHeldByDwellAndDailyLimit", () => {
  const six = [1, 2, 3, 4, 5, 6].map((h) => h * 3_600_000);
  const out = run({ ...fresh("fallback"), flips: six }, Array(40).fill(good), 7 * 3_600_000);
  assert.deepEqual(out.actions, []); assert.match(out.reason, /6/);
  assert.deepEqual(run({ ...fresh("fallback"), flips: [0] }, Array(40).fill(good), 25 * 3_600_000).actions, ["to-primary"]);
  // Уход в «вход мёртв» предел суток и пауза не задерживают.
  assert.deepEqual(run({ ...fresh("primary"), flips: six }, [bad, bad, bad], 6 * 3_600_000 + 60_000).actions, ["to-fallback"]);
});
test("holdPinsTheTarget", () => {
  assert.deepEqual(run({ ...fresh(), hold: "fallback" }, [good], 0).actions, ["to-fallback"]);
  assert.deepEqual(run({ ...fresh("fallback"), hold: "fallback", flips: [0] }, Array(40).fill(good), 900_000).actions, []);
  assert.deepEqual(run({ ...fresh(), hold: "primary" }, Array(10).fill(bad), 0).actions, []);
});
```

  `probePath` — против локального TLS-сервера теста (самоподписанный, `ca` передан): ответ 40 КБ — `ok`; 10 КБ —
  `ok: false`; сервер отдал 16 КБ и замолчал — `ok: false` не позже `timeoutMs` + 1 с; чужой сертификат — `ok: false`.
  Российский сигнал (служба подменена функцией `request`; образцы ответов — `sandbox/*.json`):

```js
test("ruRatio: считаются ответившие точки, отказ самой точки не считается", () => {
  const m = { results: [
    { result: { status: "finished", statusCode: 200 } }, { result: { status: "finished", statusCode: 307 } },
    { result: { status: "finished", statusCode: 503 } },
    { result: { status: "failed", rawOutput: "Request timed out during the TLS handshake." } },
    { result: { status: "failed", rawOutput: "Private IP ranges are not allowed." } },
  ] };
  assert.deepEqual(ruRatio(m), { ok: 2, total: 4 });
});
test("ruSignalIsVoidWhenControlFails", async () => {
  const out = await ruSignal({ url: "https://entry.test/", controlUrl: "https://control.test/", probes: 10,
    request: fakeService({ "entry.test": 0.2, "control.test": 0.5 }) });
  assert.equal(out.void, true);                                                 // контроль просел — замеру не верим
});
test("ruSignalSurvivesApiErrors", async () => {
  for (const request of [fakeError(429), fakeError(500), fakeGarbage("<html>"), fakeTimeout(), fakeFewProbes(3)])
    assert.deepEqual(await ruSignal({ url: "https://entry.test/", controlUrl: "https://control.test/", probes: 10, request }),
      { ratio: null, control: null, void: true });
});
test("ruSignal: низкая доля при здоровом контроле — действительный замер", async () => {
  const out = await ruSignal({ url: "https://entry.test/", controlUrl: "https://control.test/", probes: 10,
    request: fakeService({ "entry.test": 0.3, "control.test": 1 }) });
  assert.deepEqual(out, { ratio: 0.3, control: 1, void: false });
});
```

  Недействительный замер метрику доли не трогает (остаётся прошлое значение и его время) и увеличивает
  `cord_entry_ru_errors_total`; сторож от него не падает.
- [ ] **Step 2: Тесты падают.** Run: `node --test scripts/entry-watch.test.mjs`. Expected: FAIL (модуля нет).
- [ ] **Step 3: Реализовать.** Пределы службы независимых точек сверить по её документации до написания запроса
  (20 точек за полчаса — заведомо в бесплатном пределе на 12.12; число — проверить). Служба `entry-watch`: образ
  `node:24.11.1-alpine` по digest, сеть хоста, `read_only`, `cap_drop: [ALL]`, `mem_limit: 96m`, тома
  `./scripts:/app/scripts:ro`, `./.local/entry:/state`; `env_file: [.local/entry.env]` — и только он.
- [ ] **Step 4: Тесты проходят;** `docker compose --profile entry config -q` — без ошибок (с пустым пробным
  `.local/entry.env` в worktree, в коммит он не идёт).
- [ ] **Step 5: Commit** — «Сторож входа: замер двух путей, вердикт, российский сигнал; DNS не пишет».

### Task 5: Мониторинг — Gatus, метрики, алерты

**Files:**
- Modify: `infra/monitoring/gatus.yml`, `infra/monitoring/scrape.yml`, `infra/monitoring/rules/cord.yml`,
  `docs/observability.md` (метрики `cord_entry_*`, алерты)

**Interfaces:**
- Consumes: `127.0.0.1:9403` и имена метрик задачи 4.

- [ ] **Step 1: Gatus** — две точки группы «снаружи», интервал 1 мин, условие `[STATUS] == 200`: «Вход msk»
  (`/health/msk`), «Прямой путь» (`/health/direct`); комментарий: Gatus не умеет идти на адрес с чужим именем, поэтому
  спрашивает сторожа, а тот делает настоящий запрос.
- [ ] **Step 2: Сбор** — цель `127.0.0.1:9403` с меткой `job: entry-watch` в `scrape.yml`.
- [ ] **Step 3: Алерты** (в стиле соседних, с отбоем): `EntryDown` — `cord_entry_up{path="msk"} == 0`, `for: 2m`,
  `page`; `EntryVerdictDead` — `cord_entry_target{target="fallback"} == 1`, `for: 1m`, `warn`; `EntryUnstable` —
  `increase(cord_entry_flips_total[24h]) >= 6`, `warn`; `EntryRuLow` — `cord_entry_ru_ok_ratio < 0.6 and
  cord_entry_ru_control_ratio >= 0.9`, `for: 1h`, `warn`, «Из домашних сетей России вход открывается плохо: проверить
  руками, имя не переводится само»; `EntryRuStale` — `time() - cord_entry_ru_checked_timestamp_seconds > 7200`, `warn`;
  `EntryWatchSilent` — `absent(cord_entry_up)`, `for: 5m`, `warn`. В `inhibit` Alertmanager: `HostStalled` машины `msk`
  гасит `EntryDown` так же, как гасит отказы входа.
- [ ] **Step 4: Проверка файлов.** Run: `docker run --rm -v "$PWD/infra/monitoring/rules":/rules:ro
  victoriametrics/vmalert:v1.154.0 -dryRun -rule='/rules/*.yml'` — выход 0; Gatus с новым файлом стартует в
  контейнере без сети (5 с, в журнале нет ошибок разбора).
- [ ] **Step 5: Commit** — «Мониторинг входа: Gatus, метрики сторожа, алерты».

### Task 6: e2e через вход без смены DNS

**Files:**
- Modify: `web/playwright.config.ts:7-14` (рядом с `CORD_STAND_DEV`)
- Create: `web/e2e/entry.spec.ts`

**Interfaces:**
- Produces: переменная `CORD_ENTRY_IP` — добавляет Chromium `--host-resolver-rules=MAP <имя из
  PLAYWRIGHT_BASE_URL>:443 <адрес>` **без** `--ignore-certificate-errors` (сертификат обязан быть настоящим).
  Запуск: `cd web && PLAYWRIGHT_BASE_URL=https://cord.online CORD_ENTRY_IP=<адрес msk> npx playwright test e2e/entry.spec.ts`.

- [ ] **Step 1: Сценарии `entry.spec.ts`** (без `CORD_ENTRY_IP` — `test.skip`; одна новая встреча за прогон: предел —
  10 встреч в час с адреса):
  1. «страница через вход»: главная открылась, `meta[name=cord-build]` непустой, ни одного ответа ≥ 400 и ни одного
     сорванного запроса; удалённый адрес каждого запроса к имени продукта (`response.serverAddr()`) — `CORD_ENTRY_IP`;
  2. «API и сокет»: `/api/v1/capabilities` — 200; создана встреча с узлом `main` (`localStorage['cord:node:manual']`),
     сокет событий открыт и получил ответ на ping, участник дошёл до «во встрече» (сигналинг `wss://cord.online/rtc`
     прошёл через вход);
  3. «загрузка»: файл 2 МБ через вложение чата загружен целиком (tusd через вход);
  4. «простой»: сокет событий через 3 минуты без действий жив и получает событие.
- [ ] **Step 2: Локальная проверка без входа.** Run: `cd web && npx tsc -b && npx playwright test e2e/entry.spec.ts`.
  Expected: типы сходятся, сценарии «skipped».
- [ ] **Step 3: Commit** — «e2e: продукт через адрес входа без смены DNS». Живой прогон — задача 7.

### Task 7: Выкатка входа — без маршрутизации

Главная сессия, из `/opt/ModernStreamingSystem`, по скиллу `cord-deploy`. Только при вердикте «идём» задачи 1. Перед
каждым шагом — `backlog/bin/active-meetings.sh` (для `msk` — `--node msk`); после каждого — запись в журнал. Перед
слиянием ветки — `superpowers:requesting-code-review` и `claude-security` по изменённым файлам; полный прогон:
`node --test scripts/*.test.mjs`, `bash infra/entry-test.sh`, `bash infra/caddy-node-test.sh`, `bash infra/csp-check.sh`.

**Files:**
- Modify: `docs/RELEASE.md` (§6: порт входа, правило `ufw`, порядок перевыпуска, стенд входа при обновлении образа
  edge; метки отката шлюза `cord-rollback-*`, снятые до шага 1, после перегенерации реестра годятся только после
  возврата `probeUrl` — шаг 1, откат), `backlog/CONTEXT.md`, `backlog/DECISIONS.md` (решения spec следующими
  номерами Р-), `docs/architecture/migration-2026-12.md` (§4 — что сделано и что отложено, со ссылкой),
  `docs/architecture/dedicated-servers.md` (строка 5 рисков), `scripts/smoke.mjs` и `infra/caddy-node-test.sh`
  (комментарий «без заголовка PROXY шлюз соединение не примет» — исправить по spec §2)

- [ ] **Step 1: Шлюз** (задача 3). Метка отката шлюза до сборки (`TAG=cord-rollback-…`, `docs/RELEASE.md`);
  `backlog/bin/deploy.sh gateway`. Проверка — **до** перегенерации реестра:
  `curl -fsS https://rtc-de.cord.online/api/v1/ping` — JSON с `node` (прежний шлюз здесь отвечает 404; не 200 —
  реестр не трогать); `node scripts/smoke.mjs`. Затем `node scripts/node-config.mjs` без `--node` (переписывает
  запись узла управления; ядро перечитает реестр за 10 с); `curl -s https://cord.online/api/v1/nodes` — у `main`
  `probeUrl` с прямым именем. Порядок важен: сначала шлюз, иначе замер TCP до ядра получит 404.
  Откат — в обратном порядке, **сначала реестр, потом образ**: прежний шлюз на `rtc-de…/api/v1/ping` отвечает 404, и
  с прямым `probeUrl` замер TCP до ядра у людей с закрытым UDP пропадает, выбор узла уходит на `msk`.
  (1) `probeUrl` узла управления — снова имя продукта: `jq '(.nodes[] | select(.control == true) | .probeUrl) =
  "https://cord.online"' infra/generated/nodes/registry.json > infra/generated/nodes/registry.json.new && mv
  infra/generated/nodes/registry.json.new infra/generated/nodes/registry.json` (каталог смонтирован в ядро целиком,
  `mv` в нём атомарен; ядро перечитает за 10 с); `curl -s https://cord.online/api/v1/nodes` — у `main` `probeUrl` =
  `https://cord.online`. (2) Прежний образ: `docker tag $TAG-gateway:latest modern-streaming-gateway:latest &&
  docker compose up -d --no-deps gateway`. `node scripts/node-config.mjs` до возврата нового шлюза не запускать:
  он снова впишет прямое имя.
- [ ] **Step 2: Порт входа ядра.** Перезапуск edge с негодным файлом — это 443 для всех, включая TURN/TLS: новый файл
  проверяется до перезапуска, прежний лежит рядом.
  (1) Копия нынешнего файла — до генерации: `cp -p infra/generated/edge.json /root/cord-archive/edge.json.before-entry`.
  (2) `ufw allow from <адрес msk> to any port 8444 proto tcp comment 'cord entry msk'`;
  `node scripts/configure.mjs --refresh --entry-from=<адрес msk>`.
  (3) Сверка с копией — отличий ровно два: `apps.http` (сервер `entry`) и `apps.tls.automation` (Р6, HTTP-01
  выключен; так на топологии продукта и вышло в итоговом ревью ветки):
  `diff <(jq -S 'del(.apps.http, .apps.tls.automation)' /root/cord-archive/edge.json.before-entry) <(jq -S
  'del(.apps.http, .apps.tls.automation)' infra/generated/edge.json)` — пусто;
  `jq -c .apps.http.servers.entry.listen infra/generated/edge.json` — `[":8444"]`.
  (4) Новый файл — образом edge, без сети: `docker run --rm --network none -v
  "$PWD/infra/generated/edge.json:/etc/edge.json:ro" -v "$PWD/infra/generated/tls:/etc/tls:ro" "$(docker inspect -f
  '{{.Config.Image}}' modern-streaming-edge-1)" validate --config /etc/edge.json` — `Valid configuration`. Лишнее
  отличие или отказ проверки — стоп: `cp /root/cord-archive/edge.json.before-entry infra/generated/edge.json`,
  правило `ufw` удалить, edge не трогать.
  (5) Только теперь `docker compose restart edge` (обрыв всех соединений 443 на 1–2 с — поэтому без встреч; файл
  смонтирован по одному, но `configure.mjs` и `cp` пишут в тот же файл, и `restart` его видит). Проверка: `ss -ltn` —
  443 и 8444, 80 нет; `curl -fsS https://cord.online/api/v1/ping`; сертификаты всех четырёх имён на месте
  (`openssl s_client` по каждому); с `msk` `nc -zv <ядро> 8444` — открыт, а
  `curl -sk --resolve cord.online:8444:<ядро> https://cord.online:8444/api/v1/ping` с `msk` — **соединение закрыто**
  (адрес входа без PROXY, Р3); с третьей машины порт закрыт; `node scripts/smoke.mjs`.
  Откат: edge не поднялся или проверки не сошлись — вернуть копию (`cp /root/cord-archive/edge.json.before-entry
  infra/generated/edge.json`) и `docker compose restart edge`: это ровно сегодняшний файл; правило `ufw` удалить.
  Откат генератором (`configure.mjs --refresh --entry-from=`) снимает сервер `entry`, но блок Р6
  (`apps.tls.automation`) оставляет — так новый генератор пишет при любом `--refresh`, и это безвредно: сертификаты
  всех четырёх имён лежат под тем же издателем и учёткой Let's Encrypt, ключ хранилища у политики Р6 тот же —
  перевыпуска нет, продление — TLS-ALPN-01 на 443.
  **Быстрый выключатель входа** — без перезапусков, встреч не задевает: `ufw delete allow from <адрес msk> to any
  port 8444 proto tcp` — новые соединения через вход закрыты сразу. Откат шага 3 (`node.sh msk deploy`) пересоздаёт
  SFU `msk` и при встречах на узле недоступен — сначала выключатель.
- [ ] **Step 3: Маршрут на `msk`.** `node scripts/node-config.mjs --node=msk --refresh --entry-hosts=cord.online
  --entry-upstream=<адрес ядра>:8444`; `backlog/bin/node.sh msk deploy`. Проверка с ядра:
  `curl -fsS --resolve cord.online:443:<адрес msk> https://cord.online/api/v1/ping` — 200; главный файл сборки тем же
  способом — 200 и полный размер, 20 раз подряд — 20 из 20 (Review Focus 1); `openssl s_client -alpn acme-tls/1
  -servername cord.online -connect <адрес msk>:443` кончается так же, как на адрес ядра. Откат — `--entry-hosts=` и
  `deploy`.
- [ ] **Step 4: e2e через вход и настоящий адрес.** `cd web && PLAYWRIGHT_BASE_URL=https://cord.online
  CORD_ENTRY_IP=<адрес msk> CORD_ENTRY_STRICT=1 npx playwright test e2e/entry.spec.ts e2e/connect.spec.ts`. Затем последняя строка
  `insight.an_sessions` этого прогона: `asn` и `country` — этой машины (Германия), **не** `msk` (Россия). Expected:
  зелёные; адрес настоящий. Не сошлось — стоп, вход снять (шаги 3 и 2 в обратном порядке).
  Руками: тот же `e2e/entry.spec.ts` с другой машины (не ядра) — в журнале шлюза или «Активности» пульта у нашей
  встречи записан настоящий адрес этой машины, а не адрес `msk`.
- [ ] **Step 5: Сторож и мониторинг.** Порядок строгий: файл окружения — до профиля, сторож — до мониторинга.
  (1) `install -d -m 700 -o 10001 -g 10001 .local/entry`; `.local/entry.env` (600): `ENTRY_HOST`, `ENTRY_IP`,
  `DIRECT_IP`, `ENTRY_RU=off`, `ENTRY_RU_URL=https://msk.cord.online/api/v1/blob`,
  `ENTRY_RU_CONTROL_URL=https://mirror.yandex.ru/ubuntu/ls-lR.gz`. `ENTRY_RU=off` — до раунда 3 ворот задачи 1
  (13.12 05:35 UTC): предел Globalping общий с `ru-gate-probe.py`.
  (2) Только теперь профиль `entry` в `COMPOSE_PROFILES` (`.env`). Правка `.env` меняет хеш всех служб с
  `env_file: .env` — дальше только с `--no-deps`, иначе подъём пересоздаст ядро и базы.
  (3) `docker compose up -d --no-deps entry-watch`;
  `curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:9403/health/msk` и то же для `/health/direct` — 200.
  (4) Только после 200 — мониторинг: `docker compose up -d --no-deps --force-recreate victoriametrics vmalert
  alertmanager gatus`. `--force-recreate` обязателен: `gatus.yml` и `scrape.yml` смонтированы по одному файлу, а
  `git pull` кладёт новый файл — `restart` и простой `up -d` оставят прежнее содержимое (у Gatus хеш compose не
  меняется, `up -d` не сделает ничего; та же ловушка — `backlog/bin/node.sh`, `--force-recreate`). Alertmanager — ради
  inhibit `HostStalled{machine="msk"}` → `EntryDown` (файл переписан шагом 2), vmalert — ради группы `cord-entry`;
  дашборды Grafana перечитывает сама за минуту. Проверка: `curl -s 127.0.0.1:8428/api/v1/query --data-urlencode
  'query=up{job="entry-watch"} or gatus_results_endpoint_success{group="вход"}' | jq -r '.data.result[] |
  "\(.metric.job) \(.metric.name // "") \(.value[1])"'` — три строки с 1 (сбор сторожа и обе проверки группы `вход`);
  `curl -s 127.0.0.1:8880/api/v1/rules | jq -r '.data.groups[].name' | grep -x cord-entry`; `curl -s
  127.0.0.1:9093/api/v2/status | jq -r .config.original | grep -c 'machine="msk"'` — 1 (конфигурацию Alertmanager
  целиком не выводить: в ней бот оповещений); `echo fallback > .local/entry/hold` — пришёл `EntryVerdictDead`,
  убрать файл — пришёл отбой.
  (5) После раунда 3 ворот — `ENTRY_RU=on` в `.local/entry.env` и `docker compose up -d --no-deps --force-recreate
  entry-watch`; через 35 минут `cord_entry_ru_ok_ratio` и `cord_entry_ru_control_ratio` появились и близки к числам
  ворот.
  Откат шага: сначала `docker compose --profile entry rm -sf entry-watch`, потом `entry` из `COMPOSE_PROFILES`;
  `.local/entry.env` и `.local/entry/` не удалять (профиль без файла compose не роняет, но сторож без файла падает по
  кругу). Правила и проверки входа уже в `main` и ждут сторожа: без него `EntryWatchSilent` (warn) горит, а обе
  проверки группы `вход` красные, пока ветка в `main`; срочных нет — `SiteUnreachable` только у групп `снаружи` и
  `внутри`.
- [ ] **Step 6: Нагрузка через вход** (окно без встреч на `msk`): с ядра скачать установщик клиента Windows через вход
  (`curl --resolve …/download/<файл> -o /dev/null -w '%{speed_download}'`), три раза; в это время `docker stats` на
  `msk` и `steal`. Записать Мбит/с и ЦП edge. Expected для ворот задачи 8: ≥ 50 Мбит/с.
- [ ] **Step 7: Сутки наблюдения** — доступность пути `msk` по `cord_entry_up` ≥ 99,5 %, российский сигнал не ниже
  уровня ворот, ложных смен вердикта нет.
- [ ] **Step 8: Документы и коммит** — файлы из списка задачи; журнал: что выкачено, чем проверено, числа шагов 4, 6,
  7. Сообщение — «Российский вход: порт входа, маршрут msk, сторож-наблюдатель». **Людям вход пока ничего не даёт** —
  это записывается в журнал и владельцу прямо: без задачи 8 на `msk` никто не попадает.

### Task 8: Гео-маршрутизация Cloudflare Load Balancing — по оплате и слову владельца (Р2)

**Files:**
- Create: `infra/dns/balancer.json`
- Modify: `scripts/dns.mjs` (`expandBalancer`, команда `balancer`), `scripts/dns.test.mjs`
- Modify: `backlog/journal/2026-12-12-russian-entry.md`, `backlog/OWNER-ACTIONS.md`, `docs/RELEASE.md` (откат гео)

**Interfaces:**
- Produces: `infra/dns/balancer.json` — `{ hostname, ttl: 30, monitor: { type: "https", method: "GET", path:
  "/api/v1/ping", port: 443, host: "<имя продукта>", expected_codes: "200", interval: 60, timeout: 5, retries: 2 },
  pools: { msk: ["msk"], core: ["de"] }, country_pools: { RU: ["msk", "core"] }, default_pools: ["core"],
  fallback_pool: "core", location_strategy: { mode: "resolver_ip", prefer_ecs: "geo" } }` — узлы названы по
  `zones.json`, адресов в файле нет.
- Produces: `export function expandBalancer(balancer, zone): { monitor, pools, loadBalancer }` — тела запросов API
  Cloudflare с подставленными адресами, серое облако (`proxied: false`), `steering_policy: "geo"`;
  `node scripts/dns.mjs balancer [--hostname=<пробное имя>]` печатает их, в сеть не ходит.

- [ ] **Step 1: Ворота** (spec §10.2), с числами из журнала: вердикт «идём»; задача 7, шаги 4, 6, 7 — зелёные; на
  `msk` `curl -sI -H 'Host: cord.online' http://<адрес msk>/` — 308 на `https://cord.online/`; владелец включил Load
  Balancing и назвал цену; **слово владельца на включение гео записано дословно**. Не пройдено — задача не
  исполняется, владельцу — что именно не сошлось.
- [ ] **Step 2: Тест `expandBalancer`** в `dns.test.mjs`: из примера выше и зоны с узлами `msk`, `de` получаются два
  пула по одному адресу с заголовком `Host` монитора, балансировщик с `country_pools.RU` = [пул `msk`, пул `core`],
  `default_pools` = [пул `core`], `proxied: false`, `ttl: 30`, `location_strategy` как в файле; узел, которого нет в
  зоне, пул без адресов, `ttl` вне 30–60, страна не из двух заглавных букв — отказ. Реализовать, тест проходит, commit —
  «DNS как код: описание гео-балансировщика входа».
- [ ] **Step 3: Проба на пробном имени** — три свойства, не проверенных по документации (spec §4.2). Монитор и пулы
  создаются настоящие; балансировщик — на `lb-test.<зона>` (плагин Cloudflare по разрешению владельца или владелец в
  панели по выводу `dns.mjs balancer --hostname=lb-test.<зона>`); рядом — A-запись `lb-test` на адрес ядра.
  - (а) оба пула «здоровы» — значит, монитор ставит SNI из `Host` и проверка проходит через вход;
  - (б) `dig +short lb-test.<зона>` с самого `msk` через его резолвер и `@77.88.8.8` — адрес `msk`; `@1.1.1.1` и
    `@8.8.8.8` с ядра — адрес ядра; `dig +subnet=<российская подсеть>/24 @8.8.8.8` — адрес `msk` (ECS); значит, выбор по стране доступен
    на нашем тарифе и балансировщик перекрывает A-запись того же имени;
  - (в) отказ: у пула `msk` временно поставить порт монитора 8445 — через ≤ 3 минуты `@77.88.8.8` отвечает адресом
    ядра; вернуть — снова `msk`. Время записать.
  Любое из трёх не сошлось — стоп: записать, что именно, владельцу — выбор между тарифом выше и вариантом А (задача 10).
  Пробное имя и его A-запись после пробы удалить.
- [ ] **Step 4: Включение.** Окно без встреч. Балансировщик на имени продукта (те же монитор и пулы); A-запись апекса
  на ядро остаётся под ним. Проверка: `dig` как в шаге 3(б) по имени продукта; `https://cord.online` открывается с
  ядра; e2e `connect.spec.ts` против имени; `node scripts/dns.mjs plan` — без расхождений; в `.local/entry.env`
  `ENTRY_RU_URL=https://cord.online/` (сигнал теперь меряет настоящий российский путь: гео → `msk` → вход),
  пересоздать `entry-watch`.
  `EntryDown` → `severity: page` вместе с включением гео (`infra/monitoring/rules/cord.yml`, перезапустить `vmalert`).
- [ ] **Step 5: Люди.** Владелец и, если есть, двое пользователей из России без VPN — дома и с мобильного: главная,
  вход во встречу на `msk`, вход во встречу с узлом `main`, кинозал 5 минут; какой адрес у них отдаёт `cord.online`
  (страница диагностики или `nslookup`). Ответы — в журнал. Сам вход этого проверить не может (spec §10.3).
- [ ] **Step 6: 48 часов.** По `insight`: сессии из России без VPN (было — задача 1, шаг 6); успех входа ≥ 98 %;
  переподключения ≤ 0,3 на чел.-час; **отказы медиа (`ice_failed`) у сессий из России во встречах узла `main`** —
  признак задачи 9. Ошибки гео по сессиям не видны: ядро не знает, каким путём пришёл человек, — о них судить по
  ответам шага 5 и жалобам. По метрикам: ЦП, `steal`, трафик и `nf_conntrack_count` `msk`, российский сигнал, здоровье пулов.
- [ ] **Step 7: Откат** (в любой момент): выключить балансировщик или убрать `RU` из `country_pools` — имя отвечает
  A-записью на ядро за 30–60 с. Точки невозврата нет.
- [ ] **Step 8: Commit и журнал** — «Имя продукта: Россия — через вход `msk`, остальные — напрямую», итог 48 часов,
  пометки в `migration-2026-12.md` §4 и в строке 5 рисков `dedicated-servers.md`; еженедельная проверка признака
  задачи 9 — строкой в `backlog/CONTEXT.md`.

---

## Условные задачи — исполняются только по своему признаку

### Task 9 (условная): Ретранслятор медиа на `msk`, только UDP (Р4)

**Признак:** по запросу шага 6 задачи 8 или еженедельной проверке — отказы медиа (`ice_failed`) у двух и более людей
из России во встречах узла `main` за неделю, либо первая жалоба. Без признака задача не начинается. Перед началом —
свой подробный план скиллом `superpowers:writing-plans`; здесь — решения, которые он обязан сохранить.

**Files (ожидаемые):** `scripts/relay-config.mjs` и тест; `scripts/livekit-config.mjs` (`turnServers`),
`scripts/configure.mjs`, `scripts/node-config.mjs` и тесты; `compose.node.yaml` (служба `relay`, профиль `relay`);
`backlog/bin/node.sh` (`ufw`, `relay.conf`); `scripts/relay-check.mjs` на функциях `scripts/turn-relay-check.mjs`.

**Решения:**
- coturn по digest, версия — свежая стабильная на день исполнения (на 12.12 — 4.19.2), ключи сверить по Context7.
- **Только UDP**, порт 3479; TLS-имени, маршрута edge и записи DNS нет — они появятся вместе с раздачей «только тем,
  у кого закрыт UDP» (план веба).
- Пересылка только на адрес SFU ядра: `denied-peer-ip` на всё, `allowed-peer-ip` — адрес ядра; `no-tcp-relay`
  (иначе учёткой TURN открывается соединение с адреса `msk` на порт входа ядра); `no-tls`, `no-dtls`, `no-cli`.
- Учётки — общий секрет TURN: LiveKit 1.13.6 `rtc.turn_servers[].secret` и `ttl: 43200`, coturn `use-auth-secret`;
  `RELAY_SECRET` — в `.env` ядра и в `relay.conf` узла (0600).
- **Диапазон пересылки — не меньше 4 портов на участника, которому ретранслятор раздаётся.** Пока раздаётся всем —
  на предел одновременных участников SFU ядра: 49160–50159 (1000 портов, 250 участников); `total-quota` равен размеру
  диапазона, `user-quota=12`; `ufw` на `msk`: 3479/udp всем, диапазон — только с адреса ядра. Алерт, когда занято
  больше 60 % диапазона.
- Служба — `cpu_shares` ниже SFU, предел памяти, `cap_drop: [ALL]`.
- Живая проверка `relay-check.mjs`: без учётки — 401; с учёткой — выделение из диапазона; запрос STUN Binding через
  ретранслятор на `<ядро>:3478` возвращается; пересылка на любой другой адрес и на адрес самого `msk` — 403;
  TCP-выделение — отказ; учётка с истёкшим сроком — 401. Вектор учётки для теста: секрет `relay-secret-for-test`, имя
  `1797120000:PA_test` → пароль `8BVal8opTaBdnV7Lc2NeTYTINXg=`.
- После выкатки — доля путей `relay-*` у нероссиян не выросла; `turn_servers` в ответе `join` есть; звонок по скиллу
  `cord-live-call` — как прежде.

### Task 10 (условная): Вариант А — апекс на `msk` для всех

**Признак:** осознанный выбор владельца, записанный дословно, **и** оба условия spec §4.3 выполнены: SFU на `msk` снят
или ограничен; кинозал и музыка нероссиян идут мимо входа (отдельный план). Либо проба задачи 8 показала, что гео на
нашем тарифе недоступно, и владелец выбрал А, приняв его цену. Без этого задача не исполняется.

**Что строится** (свой план скиллом `superpowers:writing-plans`):
- `scripts/dns.mjs`: поле зоны `apexFallback`, `apexTarget(zone, actual): "primary"|"fallback"|"other"`, `diff` не
  считает апекс на запасном адресе расхождением, `setApex(token, zoneName, ips, ttl)`.
- Сторож: режим `act` — действия `decide()` исполняются записью A-записи апекса (TTL 60); при старте `target` берётся
  из DNS; токен Cloudflare «Zone → DNS → Edit» только в `.local/entry.env`. Первый перевод делает сам сторож тем же
  кодом, что возвраты.
- Ворота — те же, что у задачи 8, плюс учебный отказ через `/state/hold` с записью времени.
- Откат — `hold=fallback`, затем прежний `zones.json`.

---

## Самопроверка плана (редакция 2, 12.12.2026)

- **Покрытие spec:** §3 — задача 1; §4 — 8 (и условная 10); §5 — 2, 3, 7; §6 — 2, 7 (шаги 2, 4); §7 — условная 9 и
  признак в задаче 8, шаг 6; §8 — 4, 5, 8 (шаг 3в); §9 — 7 (шаг 6), 8 (шаг 6); §10 — 2, 6, 7, 8; §11 — без задач
  (границы); §12 — задача 1 (шаг 8); §13 — стенд входа при обновлении образа (задача 7, `RELEASE.md`).
- **Решения контролёра:** Р1 — задача 1; Р2 — задачи 4, 8, условная 10; Р3 — задача 2 (маршрут `close`, E12, E13) и
  задача 7, шаг 2; Р4 — условная 9; Р5 — задача 4 (сигнал, свой файл окружения), задача 5 (`EntryRuLow`); Р6 — задача
  2; Р7 — spec §13 и `sandbox/run-2026-12-12.txt`.
- **Имена:** `ENTRY_PORT`, `entry-from`/`entry-port`/`entry-hosts`/`entry-upstream`, `decide`, `probePath`, `ruRatio`,
  `ruSignal`, `expandBalancer`, `CORD_ENTRY_IP`, `.local/entry.env` — одинаковы во всех задачах.
- **Чего план не знает и где это решается:** открывается ли `msk` из России — задача 1; три свойства Cloudflare Load
  Balancing и его цена — задача 8, шаги 1 и 3; канал `msk` — задача 7, шаг 6; пределы службы независимых точек —
  задача 4, шаг 3; нужен ли ретранслятор — задача 8, шаг 6.
