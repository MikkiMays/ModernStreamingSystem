# Пульт: переключатель сред «Прод / Дев» — план исполнения

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** один переключатель среды на весь пульт `admin.cord.online` — «Прод · cord.online» и «Дев · callcord.ru»;
каждый экран показывает выбранную среду, дев нельзя спутать с продом, опасные операции на проде требуют набрать имя
среды, а служба `fleet` отказывает в рычаге, если пульт думает, что работает с другой средой.

**Architecture:** среда — одно глобальное хранилище в `web/src/admin/environment.ts` (`Store<Environment>`, ключ
`cord:admin:environment`, по умолчанию `product`); каркас (`AdminApp.tsx`) кладёт её в `Console`, экраны берут
`console.environment` вместо своих выборов, ядро среды — `console.machine`. Изменяющие запросы несут заголовок
`X-Fleet-Environment`; `fleet` сверяет его со средой машины (409 `ENVIRONMENT_MISMATCH`). Чтение, которое склеивает
ядра (обращения, задачи), получает фильтр `env`. Дев — фиолетовый знак пульта, метка выбранного раздела, кромка шапки
и значок вкладки; прод выглядит как сегодня и подписан словом.

**Tech Stack:** React 19 + TypeScript, react-query, Vitest + Testing Library; FastAPI, `unittest` (служба `fleet`).

**Spec:** слова владельца 20.12 («callcord.ru будет как ДЕВ стенд… разделить ПРОД и ДЕВ, как переключатель где-нибудь»),
`docs/architecture/core-ru-2026-12.md` §8.3, `backlog/journal/2026-12-20-stand-callcord.md` («Не сделано»).

## Global Constraints

- Среды API — `product` и `dev` (`machine.environment`, `/environments`, `totalsByEnvironment`); подписи — «Прод» и
  «Дев», сайты — `cord.online` и `callcord.ru`.
- Выбор помнится локально (`localStorage`), по умолчанию — Прод; приватное окно — без памяти, без ошибки.
- Облик пульта — его токены (`admin-tokens.css`) и `kit`: без капслока, «→» в кнопках, декоративных градиентов и
  одинаковых карточек. Красное в пульте — только беда (Р-147), поэтому цвет дева — не красный, не янтарный, не зелёный.
- Без заголовка `X-Fleet-Environment` служба ведёт себя как прежде (ключ агента, старые вкладки).
- Ничего не выкатывать, не пушить; коммиты маленькие, по-русски.

## Review Focus

- Вкладка открыта на «Дев», в другой вкладке выбрали «Прод»: выкатка из первой уходит с заголовком `dev` и на машину
  `main` получает 409 — тест службы `test_environment_mismatch_refuses_jobs_and_levers`.
- Оповещение без машины при пульте на машине стенда (`de`, `env: dev`) относится к проду, а не к стенду — тест
  `test_alert_without_machine_is_product_when_panel_is_the_stand`.
- Выбор «Дев» на пульте без стенда — на экране и в заголовке рычага продукт, выбор человека не стёрт; у среды без
  ядра с учётными данными экраны ядра говорят «в этой среде нет ядра» — тесты `одна среда — переключателя нет…`
  (`shell.test.tsx`) и `без сессии — форма входа…` (`admin.test.tsx`).
- Счётчик обращений в навигации считает выбранную среду: ключ кэша `['support-counts', env]` один на все экраны —
  `polling.test.ts`.
- Подтверждение выкатки на проде: главная кнопка недоступна, пока не набрано `cord.online`; на деве — без ввода.

---

### Задача 1: служба — фильтр `env`, сверка заголовка среды, оповещения без машины

**Files:** `services/fleet/fleet/app.py`, `store.py`, `fleet_map.py`, `errors.py`; тест `tests/test_stand.py`.

**Interfaces — Produces:** `GET /support|/support/counts|/support/stats|/jobs?env=product|dev`; заголовок
`X-Fleet-Environment: product|dev` на `POST/PUT/DELETE` рычагов ядра, задач, узлов и отмены задачи → 409
`ENVIRONMENT_MISMATCH`; `Store.jobs(machines: list[str] | None = None, …)`.

- [ ] Тесты (падают): `test_support_and_jobs_filter_by_environment` (ящик, счётчики, статистика и задачи `env=dev` —
  только машина `a`; `env=qa` — 422); `test_environment_mismatch_refuses_jobs_and_levers` (задача, окно работ, узел,
  обращение и отмена задачи на `meet` с заголовком `dev` — 409 и строка журнала `refused`; с `product` и без
  заголовка — как прежде); `test_alert_without_machine_is_product_when_panel_is_the_stand`.
- [ ] Реализация: `envs(env)` → машины среды; `same_environment(request, machine)` в `lever`, `start_job`, `node_add`,
  `cancel_job`; в `environment_state` оповещение без машины — среде продукта (правила vmalert — только о продукте,
  `extra_filters env!="dev"`), машина подписи — машина пульта, если она в продукте.
- [ ] `python -m unittest discover -s tests -t .` — всё зелёное; коммит.

### Задача 2: веб — среда одна на весь пульт

**Files:** `web/src/admin/environment.ts`, `api.ts`, `AdminApp.tsx`, `polling.ts`, `parts.tsx`, `i18n/admin/ru.ts`,
`admin.css`, `admin-tokens.css`; тесты `shell.test.tsx`, `environment.test.ts`.

**Interfaces — Produces:** `adminEnvironment: Store<Environment>`, `setAdminEnvironment(env)`,
`environmentOfMachine(m)`, `ENV_SITE`; `Console.environment`, `Console.environments`, `Console.machine` (ядро среды);
`<EnvironmentSwitch>` в рельсе (телефон — строка под шапкой), `<EnvironmentTag>` в шапке;
`data-env` на `.admin-page`; `fleet.post/put/delete` добавляют `X-Fleet-Environment`.

- [ ] Тесты (падают): переключатель виден с двумя средами, по умолчанию «Прод», выбор пишет `cord:admin:environment`,
  переживает перерисовку, у страницы `data-env="dev"`, в заголовке вкладки «Дев»; изменяющий запрос несёт заголовок;
  с одной средой переключателя нет.
- [ ] Реализация; рельс: под знаком — два поля «Прод / cord.online» и «Дев / callcord.ru» с точкой состояния среды
  (`/state`), дев — фиолетовый (`--env-dev`), знак и значок вкладки — фиолетовые; коммит.

### Задача 3: экраны по выбранной среде

**Files:** `screens/Overview.tsx`, `Live.tsx`, `Support.tsx`, `Jobs.tsx`, `Deploys.tsx`, `Nodes.tsx`, `Maintenance.tsx`,
`Meetings.tsx`, `Audit.tsx`, `Security.tsx`, `Analytics.tsx`, `Charts.tsx`, `nodes.ts`, `Confirm` в `parts.tsx`;
тесты `screens.test.tsx`, `shell.test.tsx`.

- [ ] Тесты (падают): «Флот — live» на деве — только машина стенда и сводка `totalsByEnvironment.dev`; «Обращения» и
  «Задачи» спрашивают с `env`; «Выкатки» на проде — главная кнопка недоступна, пока не набрано `cord.online`, на деве —
  доступна; «Графики» на деве — подпись, что Grafana — только продукт.
- [ ] Реализация: обзор (карта, приборы, обращения — среды), live, обращения, задачи, выкатки, узлы, работы, встречи,
  журнал ядра (журнал пульта — общий, подписан), безопасность, аналитика, графики; `Confirm` получает `environment` и
  `guard` (на проде вживую — ввод сайта); кнопка Grafana на деве — «Grafana продукта» с подсказкой про `dev-*`; коммит.

### Задача 4: проверка и снимки

- [ ] Фикстуры (`scripts/admin-fixtures.mjs`): `environment` у машин, `totalsByEnvironment`, `/environments`, фильтр
  `env`; `shots.mjs` — `CORD_SHOTS_ADMIN_ENV=dev`.
- [ ] Снимки до (старый интерфейс, те же фикстуры) и после в обеих средах: 390/1280/1440/1920, светлая и тёмная;
  переполнение 0; посмотреть глазами.
- [ ] `npx vitest run src/admin`, `npm test`, `npx tsc -b`, `npm run format:check`, `npm run build`; тесты `fleet`;
  журнал (`backlog/journal/2026-12-20-stand-callcord.md` — «Не сделано»), коммит.
