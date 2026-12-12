#!/usr/bin/env node
/**
 * Сторож российского входа — наблюдатель (docs/architecture/russian-entry-msk.md §8, решения Р2 и Р5).
 *
 * ЗАЧЕМ. Россиян на ядро ведёт вход `msk`: TLS с именем продукта сквозь edge узла на порт входа ядра. Монитор
 * Cloudflare проверяет пулы малым пингом из своей сети — заморозку больших ответов (обрыв после ≈ 16 КБ) и
 * блокировку самого `msk` российскими провайдерами он не видит. Сторож видит первое настоящим запросом, второе —
 * российским сигналом; и то и другое — метрикой и алертом. **DNS сторож не пишет** и токена DNS не имеет: имя
 * переводит монитор Cloudflare, а решение по сигналу — за человеком (зонд — не браузер).
 *
 * ЧТО ДЕЛАЕТ.
 * - Раз в 20 с — оба пути одним и тем же запросом: TLS на `ENTRY_IP:443` (вход `msk`) и на `DIRECT_IP:443` (ядро),
 *   SNI и `Host` — `ENTRY_HOST`, сертификат проверяется. `GET /`, из главной первый `/assets/*.js`, `GET` его по
 *   тому же соединению; путь жив, если оба ответа 200 и за 8 с пришло не меньше 32 КБ (главная плюс начало файла
 *   сборки — больше не читаем, вход и так узкий).
 * - `decide()` — чистая функция вердикта: три отказа входа подряд при живом прямом пути → «вход мёртв»
 *   (`fallback`); 15 успехов подряд, 10 минут после прошлой смены и не больше шести смен за сутки → «вход годен»
 *   (`primary`). Оба пути молчат — дело не во входе, вердикт не трогается. Фиксатор `/state/hold`
 *   (`primary`|`fallback`) закрепляет вердикт руками — учебный отказ и отбой.
 * - Раз в 30 мин, если `ENTRY_RU=on`, — российский сигнал: Globalping, 10 точек из домашних сетей России по
 *   `ENTRY_RU_URL`, затем те же точки по контролю `ENTRY_RU_CONTROL_URL`. Доля ответивших — метрикой; замер
 *   недействителен, если контроль ниже 0,9, служба ответила ошибкой или пределом либо точек меньше половины —
 *   тогда доля и её время остаются прежними, растёт счётчик ошибок. Предел службы без ключа — 250 проверок в час
 *   и 50 точек на замер (api.globalping.io/v1/spec.yaml, 12.12.2026); у нас 20 за полчаса. Время последней
 *   попытки хранится в состоянии — перезапуски предел не тратят.
 * - `127.0.0.1:9403`: `/metrics` (`cord_entry_*`), `/health/msk` и `/health/direct` — 200, если последний замер
 *   пути успешен и свеж; их спрашивает Gatus, который сам не умеет идти на адрес с чужим именем.
 *
 * ОКРУЖЕНИЕ — только `.local/entry.env`: `ENTRY_HOST`, `ENTRY_IP`, `DIRECT_IP`, `ENTRY_RU=on|off`, `ENTRY_RU_URL`,
 * `ENTRY_RU_CONTROL_URL`. Общий `.env` с секретами продукта службе не даётся. Состояние — `/state/state.json`
 * (каталог `.local/entry/`, владелец — uid 10001, под которым идёт служба); не пишется — сторож живёт дальше.
 *
 *   node scripts/entry-watch.mjs           — служба (так её запускает `entry-watch` в compose, профиль `entry`)
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const LIMITS = { intervalMs: 20000, probeTimeoutMs: 8000, minBytes: 32768, failsToFallback: 3,
  oksToPrimary: 15, dwellMs: 600000, maxFlipsPerDay: 6 };

/** Российский сигнал: раз в 30 минут, 10 точек на замер, контроль ниже 0,9 — замеру не верим. */
export const RU = { everyMs: 1_800_000, probes: 10, controlFloor: 0.9 };

const DAY_MS = 86_400_000;
const LISTEN = { host: "127.0.0.1", port: 9403 };
const API = "https://api.globalping.io/v1/measurements";
const AGENT = "entry-watch/1";

// ── Вердикт ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Один шаг вердикта. `state = { target, fails, oks, flips, hold }`, `sample = { msk, direct }`. Возвращает новое
 * состояние (входное не меняется), действие (`to-fallback`, `to-primary` или null) и причину словами.
 * Пауза `dwellMs` и предел суток сдерживают только возврат к «вход годен»: уход в «вход мёртв» не ждёт.
 */
export function decide(state, sample, nowMs, limits = LIMITS) {
  const flips = (state.flips ?? []).filter((at) => nowMs - at < DAY_MS);
  const hold = state.hold === "primary" || state.hold === "fallback" ? state.hold : null;
  const target = state.target === "fallback" ? "fallback" : "primary";
  let fails = state.fails ?? 0;
  let oks = state.oks ?? 0;
  if (sample.msk) {
    oks += 1;
    fails = 0;
  } else {
    oks = 0;
    if (sample.direct) fails += 1;                                              // оба молчат — входу не в укор
  }
  const stay = (reason) => ({ state: { target, fails, oks, flips, hold }, action: null, reason });
  const flip = (next, reason) =>
    ({ state: { target: next, fails: 0, oks: 0, flips: [...flips, nowMs], hold }, action: `to-${next}`, reason });

  if (hold) {
    return hold === target ? stay(`вердикт закреплён фиксатором: ${hold}`) : flip(hold, `фиксатор: ${hold}`);
  }
  if (!sample.msk && !sample.direct) return stay("оба пути молчат — дело не во входе, вердикт прежний");
  if (target === "primary") {
    if (fails >= limits.failsToFallback) {
      return flip("fallback", `вход не ответил ${fails} раза подряд при живом прямом пути`);
    }
    return stay(sample.msk ? "вход жив" : `отказ входа ${fails} из ${limits.failsToFallback}`);
  }
  if (oks < limits.oksToPrimary) return stay(`вход жив ${oks} из ${limits.oksToPrimary} замеров подряд`);
  const since = flips.length ? nowMs - flips[flips.length - 1] : Infinity;
  if (since < limits.dwellMs) {
    return stay(`пауза после смены: ещё ${Math.ceil((limits.dwellMs - since) / 1000)} с из ${limits.dwellMs / 1000}`);
  }
  if (flips.length >= limits.maxFlipsPerDay) {
    return stay(`за сутки уже ${flips.length} смен вердикта — предел ${limits.maxFlipsPerDay}, «вход годен» ждёт`);
  }
  return flip("primary", `вход жив ${oks} замеров подряд, пауза после смены прошла`);
}

// ── Замер пути ────────────────────────────────────────────────────────────────────────────────────────

const ASSET = /["'](\/assets\/[^"'?#\s]+\.js)["']/;
const INDEX_CAP = 1 << 20;

/**
 * Настоящий запрос по пути: TLS на `ip:port` (443) с SNI и `Host` = `host`, сертификат проверяется (`ca` — только
 * для теста, иначе — корни Node). `GET /`, из главной — первый `/assets/*.js`, `GET` его по тому же соединению.
 * `ok` — оба ответа 200 и за `timeoutMs` пришло не меньше `minBytes` байт тела (главная плюс начало файла сборки:
 * заморозка после ≈ 16 КБ — свойство соединения). Дальше `minBytes` файл не читается.
 */
export async function probePath({ ip, host, timeoutMs, minBytes, port = 443, ca }) {
  const started = performance.now();
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  let bytes = 0;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`нет ${minBytes} байт за ${timeoutMs} мс`)), timeoutMs);
  });
  expired.catch(() => {});

  /** GET по пути. `enough` — сколько байт тела (вместе с прежними) хватит; без него тело читается целиком. */
  const get = (path, enough) => {
    const answer = new Promise((resolve, reject) => {
      const req = https.request(
        { host: ip, port, path, method: "GET", servername: host, ca, agent,
          headers: { host, "user-agent": AGENT, accept: "*/*" } },
        (res) => {
          if (res.statusCode !== 200) {
            resolve({ status: res.statusCode });
            res.resume();
            return;
          }
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            bytes += chunk.length;
            if (enough === undefined) {
              if (size > INDEX_CAP) {
                reject(new Error(`${path}: больше ${INDEX_CAP} байт`));
                req.destroy();
              } else chunks.push(chunk);
            } else if (bytes >= enough) {
              resolve({ status: 200 });
              req.destroy();
            }
          });
          res.on("end", () => resolve({ status: 200, body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end();
    });
    answer.catch(() => {});
    return Promise.race([answer, expired]);
  };
  const done = (ok, error) => ({ ok, ms: Math.round(performance.now() - started), bytes, ...(error ? { error } : {}) });

  try {
    const page = await get("/");
    if (page.status !== 200) return done(false, `главная: ответ ${page.status}`);
    const asset = ASSET.exec(page.body)?.[1];
    if (!asset) return done(false, "в главной нет /assets/*.js");
    const script = await get(asset, minBytes);
    if (script.status !== 200) return done(false, `${asset}: ответ ${script.status}`);
    if (bytes < minBytes) return done(false, `${bytes} байт из ${minBytes}: ответы кончились раньше`);
    return done(true);
  } catch (error) {
    return done(false, error.message);
  } finally {
    clearTimeout(timer);
    agent.destroy();
  }
}

// ── Российский сигнал ─────────────────────────────────────────────────────────────────────────────────

/** Отказ самой точки, а не пути до цели: точка ушла из сети, сбой службы, «Private IP…» (резолвер точки). */
const probeOwnFailure = (result) =>
  result.status !== "finished" && result.status !== "failed"
  || result.failureSource === "internal"
  || /^Private IP/i.test(String(result.rawOutput ?? "").trim());

/**
 * Доля ответивших точек в ответе Globalping: точка засчитана, если её проверка `finished` и код ответа < 400;
 * отказ самой точки не считается вовсе. Отказ DNS у точки (`failureSource: resolver`) считается: российский
 * провайдер режет и подменой ответа резолвера.
 */
export function ruRatio(measurement) {
  let ok = 0;
  let total = 0;
  for (const item of measurement?.results ?? []) {
    const result = item?.result ?? {};
    if (probeOwnFailure(result)) continue;
    total += 1;
    const code = result.statusCode;
    if (result.status === "finished" && Number.isInteger(code) && code >= 100 && code < 400) ok += 1;
  }
  return { ok, total };
}

/** Заказ HTTP-замера Globalping по адресу `https://…`: имя — целью, порт, путь и запрос — опциями. */
function order(address, locations) {
  const url = new URL(address);
  if (url.protocol !== "https:") throw new Error(`${address}: нужен https://`);
  const request = { method: "GET", path: url.pathname || "/" };
  if (url.search.length > 1) request.query = url.search.slice(1);
  const options = { protocol: "HTTPS", request };
  if (url.port) options.port = Number(url.port);
  return { type: "http", target: url.hostname, locations, measurementOptions: options };
}

/**
 * Два замера Globalping из домашних сетей России: вход (`url`, `probes` точек) и контроль (`controlUrl`, те же
 * точки — `locations` = id первого замера). `request` — `fetch` или его подмена. Недействительно (`void`), если
 * контроль ниже 0,9, служба ответила ошибкой, пределом или мусором, не уложилась в `timeoutMs`, либо точек
 * вернулось меньше половины заказанных (тогда и доля — null). Не бросает.
 */
export async function ruSignal({ url, controlUrl, probes, request = fetch, timeoutMs = 150_000, pollMs = 500,
  log = () => {} }) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const halted = new Promise((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(new Error(`служба точек не уложилась в ${timeoutMs} мс`)),
      { once: true });
  });
  halted.catch(() => {});
  const within = (work) => Promise.race([Promise.resolve().then(work), halted]);

  const call = async (address, init) => {
    const headers = { accept: "application/json", "user-agent": AGENT,
      ...(init.body ? { "content-type": "application/json" } : {}) };
    const res = await within(() => request(address, { ...init, headers, signal: stop.signal }));
    const text = await within(() => res.text());
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: res.status, body, headers: res.headers };
  };
  const refusal = (what, answer) => {
    const limit = ["x-ratelimit-remaining", "x-ratelimit-reset"]
      .map((name) => [name, answer.headers?.get?.(name)]).filter(([, value]) => value != null)
      .map(([name, value]) => `${name}=${value}`).join(", ");
    const type = typeof answer.body?.error?.type === "string" ? ` ${answer.body.error.type.slice(0, 60)}` : "";
    return new Error(`${what}: ответ ${answer.status}${type}${answer.body === undefined ? " (не JSON)" : ""}` +
      (limit ? ` (${limit})` : ""));
  };
  const measure = async (address, locations) => {
    const created = await call(API, { method: "POST", body: JSON.stringify(order(address, locations)) });
    const id = created.body?.id;
    if (created.status !== 202 || typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) {
      throw refusal("заказ замера", created);
    }
    for (;;) {
      const answer = await call(`${API}/${id}`, { method: "GET" });
      if (answer.status !== 200 || typeof answer.body?.status !== "string") throw refusal(`замер ${id}`, answer);
      if (answer.body.status !== "in-progress") return { id, measurement: answer.body };
      await within(() => new Promise((resolve) => setTimeout(resolve, pollMs)));    // не чаще 2 раз в секунду
    }
  };

  try {
    const entry = await measure(url, [{ country: "RU", tags: ["eyeball-network"], limit: probes }]);
    const control = await measure(controlUrl, entry.id);
    const share = ({ ok, total }) => (total > 0 && total * 2 >= probes ? ok / total : null);
    const e = ruRatio(entry.measurement);
    const c = ruRatio(control.measurement);
    const ratio = share(e);
    const controlRatio = share(c);
    const invalid = ratio === null || controlRatio === null || controlRatio < RU.controlFloor;
    log(`вход ${e.ok}/${e.total}, контроль ${c.ok}/${c.total} (замеры ${entry.id}, ${control.id})` +
      (invalid ? " — недействителен" : ""));
    return { ratio, control: controlRatio, void: invalid };
  } catch (error) {
    log(`недействителен: ${error.message}`);
    return { ratio: null, control: null, void: true };
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

// ── Служба ────────────────────────────────────────────────────────────────────────────────────────────

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

/** Настройки из окружения службы (`.local/entry.env`). Читаются только `ENTRY_*` и `DIRECT_IP`. */
export function config(env) {
  const value = (name) => String(env?.[name] ?? "").trim();
  const need = (name) => {
    const text = value(name);
    if (!text) throw new Error(`${name} не задан (.local/entry.env)`);
    return text;
  };
  const ip = (name) => {
    const text = need(name);
    if (!isIPv4(text)) throw new Error(`${name}=${text} — не адрес IPv4`);
    return text;
  };
  const address = (name) => {
    const text = need(name);
    let url;
    try {
      url = new URL(text);
    } catch {
      throw new Error(`${name}=${text} — не адрес`);
    }
    if (url.protocol !== "https:" || !HOSTNAME.test(url.hostname)) throw new Error(`${name}: нужен https:// с именем`);
    return text;
  };
  const host = need("ENTRY_HOST");
  if (!HOSTNAME.test(host)) throw new Error(`ENTRY_HOST=${host} — не имя`);
  const mode = value("ENTRY_RU") || "off";
  if (mode !== "on" && mode !== "off") throw new Error(`ENTRY_RU=${mode}: только on или off`);
  const out = { host, entryIp: ip("ENTRY_IP"), directIp: ip("DIRECT_IP"), ru: mode === "on" };
  if (out.ru) Object.assign(out, { ruUrl: address("ENTRY_RU_URL"), ruControlUrl: address("ENTRY_RU_CONTROL_URL") });
  return out;
}

const BLANK_RU = { ratio: null, control: null, checkedAt: null, attemptAt: null };

/** Состояние из `/state/state.json`; нет или испорчено — «вход годен» с нуля. */
function load(file, log) {
  const blank = { verdict: { target: "primary", fails: 0, oks: 0, flips: [], hold: null }, ru: { ...BLANK_RU } };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") log(`состояние не прочитано (${error.code ?? error.message}) — с нуля, «вход годен»`);
    return blank;
  }
  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  const time = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const share = (v) => (typeof v === "number" && v >= 0 && v <= 1 ? v : null);
  return {
    verdict: {
      target: raw?.target === "fallback" ? "fallback" : "primary",
      fails: count(raw?.fails),
      oks: count(raw?.oks),
      flips: Array.isArray(raw?.flips) ? raw.flips.filter((at) => time(at) !== null).slice(-50) : [],
      hold: null,
    },
    ru: { ratio: share(raw?.ru?.ratio), control: share(raw?.ru?.control), checkedAt: time(raw?.ru?.checkedAt),
      attemptAt: time(raw?.ru?.attemptAt) },
  };
}

const seconds = (ms) => Math.round(ms) / 1000;

/**
 * Сторож: замер путей (`tick`), российский сигнал (`ruTick`), метрики и здоровье. `probe`, `request`, `now` —
 * подменяются в тестах; `start()` запускает оба цикла и возвращает их остановку.
 */
export function createWatch({ env, stateDir = "/state", probe = probePath, request = fetch, now = Date.now,
  log = console.log, limits = LIMITS }) {
  const settings = config(env);
  const files = { state: join(stateDir, "state.json"), hold: join(stateDir, "hold") };
  const saved = load(files.state, log);
  let verdict = saved.verdict;
  let ru = saved.ru;
  let flipsTotal = 0;
  let ruErrors = 0;
  let ruBusy = false;
  let holdText = "";
  let saveFailed = false;
  const last = { msk: null, direct: null };

  const readHold = () => {
    let text = "";
    try {
      text = readFileSync(files.hold, "utf8").trim().toLowerCase();
    } catch (error) {
      if (error.code !== "ENOENT") text = `(не прочитан: ${error.code ?? error.message})`;
    }
    const hold = text === "primary" || text === "fallback" ? text : null;
    if (text !== holdText) {
      log(!text ? "фиксатор снят" : hold ? `фиксатор: ${hold}` : `фиксатор не понят — нужен primary или fallback: ${text.slice(0, 40)}`);
      holdText = text;
    }
    return hold;
  };

  const save = () => {
    const temporary = `${files.state}.new`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ ...verdict, ru })}\n`, { mode: 0o600 });
      renameSync(temporary, files.state);
      if (saveFailed) log("состояние снова пишется");
      saveFailed = false;
    } catch (error) {
      if (!saveFailed) {
        log(`состояние не пишется в ${stateDir} (${error.code ?? error.message}) — каталог должен принадлежать uid 10001; ` +
          "вердикт живёт в памяти до перезапуска");
      }
      saveFailed = true;
    }
  };

  const note = (path, result, at) => {
    const before = last[path];
    last[path] = { ...result, at };
    if (!before || before.ok !== result.ok) {
      log(`${path}: ${result.ok ? `жив — ${result.bytes} байт за ${result.ms} мс` : `отказ — ${result.error ?? "?"}`}`);
    }
  };
  const fresh = (path) => last[path] && now() - last[path].at <= 3 * limits.intervalMs;

  async function tick() {
    const at = now();
    const ask = (ip) =>
      Promise.resolve()
        .then(() => probe({ ip, host: settings.host, timeoutMs: limits.probeTimeoutMs, minBytes: limits.minBytes }))
        .catch((error) => ({ ok: false, ms: limits.probeTimeoutMs, bytes: 0, error: error.message }));
    const [msk, direct] = await Promise.all([ask(settings.entryIp), ask(settings.directIp)]);
    note("msk", msk, at);
    note("direct", direct, at);
    const out = decide({ ...verdict, hold: readHold() }, { msk: Boolean(msk.ok), direct: Boolean(direct.ok) }, at, limits);
    verdict = out.state;
    if (out.action) {
      flipsTotal += 1;
      log(`вердикт: ${out.action === "to-fallback" ? "вход мёртв" : "вход годен"} — ${out.reason}`);
    }
    save();
    return out;
  }

  async function ruTick() {
    if (!settings.ru || ruBusy) return null;
    ruBusy = true;
    ru = { ...ru, attemptAt: now() };
    save();                                                                     // попытка учтена до замера
    try {
      const out = await ruSignal({ url: settings.ruUrl, controlUrl: settings.ruControlUrl, probes: RU.probes, request,
        log: (message) => log(`российский сигнал: ${message}`) });
      if (out.control !== null) ru = { ...ru, control: out.control };           // контроль — как измерен
      if (out.void) ruErrors += 1;
      else ru = { ...ru, ratio: out.ratio, checkedAt: now() };
      return out;
    } catch (error) {
      ruErrors += 1;
      log(`российский сигнал: сбой сторожа — ${error.message}`);
      return { ratio: null, control: null, void: true };
    } finally {
      ruBusy = false;
      save();
    }
  }

  const ruDueInMs = () => (settings.ru ? Math.max(0, (ru.attemptAt ?? -Infinity) + RU.everyMs - now()) : Infinity);

  function metrics() {
    const lines = [];
    const family = (name, type, help, rows) => {
      if (rows.length) lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...rows);
    };
    const paths = ["msk", "direct"].filter(fresh);
    family("cord_entry_up", "gauge", "Последний замер пути: 1 — оба ответа 200 и 32 КБ за 8 с (msk — через вход).",
      paths.map((path) => `cord_entry_up{path="${path}"} ${last[path].ok ? 1 : 0}`));
    family("cord_entry_probe_seconds", "gauge", "Сколько шёл последний замер пути.",
      paths.map((path) => `cord_entry_probe_seconds{path="${path}"} ${seconds(last[path].ms)}`));
    family("cord_entry_target", "gauge", "Вердикт сторожа: primary — вход годен, fallback — вход мёртв. DNS он не пишет.",
      ["primary", "fallback"].map((target) => `cord_entry_target{target="${target}"} ${verdict.target === target ? 1 : 0}`));
    family("cord_entry_flips_total", "counter", "Смены вердикта с запуска сторожа.", [`cord_entry_flips_total ${flipsTotal}`]);
    if (settings.ru) {
      family("cord_entry_ru_ok_ratio", "gauge", "Доля точек из домашних сетей России, открывших вход (последний действительный замер).",
        ru.ratio === null ? [] : [`cord_entry_ru_ok_ratio ${ru.ratio}`]);
      family("cord_entry_ru_control_ratio", "gauge", "Доля тех же точек, открывших контроль (последний замер контроля).",
        ru.control === null ? [] : [`cord_entry_ru_control_ratio ${ru.control}`]);
      family("cord_entry_ru_checked_timestamp_seconds", "gauge", "Когда был последний действительный российский замер.",
        ru.checkedAt === null ? [] : [`cord_entry_ru_checked_timestamp_seconds ${seconds(ru.checkedAt)}`]);
      family("cord_entry_ru_errors_total", "counter", "Недействительные российские замеры: ошибка или предел службы, мало точек, контроль ниже 0,9.",
        [`cord_entry_ru_errors_total ${ruErrors}`]);
    }
    return `${lines.join("\n")}\n`;
  }

  function health(path) {
    const result = last[path];
    if (!result) return { status: 503, body: "ещё не мерили\n" };
    if (!fresh(path)) return { status: 503, body: `замер устарел: ${Math.round((now() - result.at) / 1000)} с назад\n` };
    if (result.ok) return { status: 200, body: `жив: ${result.bytes} байт за ${result.ms} мс\n` };
    return { status: 503, body: `отказ: ${result.error ?? "?"} (${result.bytes} байт за ${result.ms} мс)\n` };
  }

  function start() {
    let stopped = false;
    const timers = new Set();
    const later = (work, ms) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        work();
      }, ms);
      timers.add(timer);
    };
    const paths = async () => {
      const began = now();
      try {
        await tick();
      } catch (error) {
        log(`замер путей: сбой сторожа — ${error.message}`);
      }
      if (!stopped) later(paths, Math.max(0, limits.intervalMs - (now() - began)));
    };
    const signal = async () => {
      await ruTick();
      if (!stopped) later(signal, ruDueInMs());
    };
    paths();
    if (settings.ru) later(signal, ruDueInMs());
    return () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }

  return { tick, ruTick, ruDueInMs, metrics, health, start, settings };
}

/** HTTP сторожа: `/metrics`, `/health/msk`, `/health/direct` — только на 127.0.0.1. */
export function serve(watch, { host = LISTEN.host, port = LISTEN.port } = {}) {
  const server = http.createServer((req, res) => {
    let path;
    try {
      path = new URL(req.url, "http://localhost").pathname;
    } catch {
      return res.writeHead(400).end();
    }
    if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405, { allow: "GET, HEAD" }).end();
    if (path === "/metrics") {
      return res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }).end(watch.metrics());
    }
    const health = /^\/health\/(msk|direct)$/.exec(path);
    if (health) {
      const { status, body } = watch.health(health[1]);
      return res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(body);
    }
    return res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function main() {
  const log = (message) => console.log(message);
  let watch;
  try {
    watch = createWatch({ env: process.env, log });
  } catch (error) {
    console.error(`сторож входа: ${error.message}`);
    process.exit(2);
  }
  const server = await serve(watch);
  const stop = watch.start();
  const { host, entryIp, directIp, ru } = watch.settings;
  log(`сторож входа: ${host} через ${entryIp} и напрямую ${directIp}, российский сигнал ${ru ? "вкл." : "выкл."}; ` +
    `слушает ${LISTEN.host}:${LISTEN.port}; DNS не пишет`);
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      stop();
      server.close();
      process.exit(0);
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
