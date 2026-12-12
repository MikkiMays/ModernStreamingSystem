import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, RU, config, createWatch, decide, probePath, ruRatio, ruSignal, serve } from "./entry-watch.mjs";

// ── decide: вердикт входа ────────────────────────────────────────────────────────────────────────────

/** Прогон выборок с шагом 20 с: вердикт в конце, действия по порядку, причина последнего шага. */
function run(state, samples, startMs) {
  let current = state;
  let reason = "";
  const actions = [];
  samples.forEach((sample, i) => {
    const out = decide(current, sample, startMs + i * 20_000);
    current = out.state;
    reason = out.reason;
    if (out.action) actions.push(out.action);
  });
  return { state: current, actions, reason };
}

const fresh = (target = "primary") => ({ target, fails: 0, oks: 0, flips: [], hold: null });
const bad = { msk: false, direct: true }, good = { msk: true, direct: true };

test("пределы сторожа — значения проекта", () => {
  assert.deepEqual(LIMITS, { intervalMs: 20000, probeTimeoutMs: 8000, minBytes: 32768, failsToFallback: 3,
    oksToPrimary: 15, dwellMs: 600000, maxFlipsPerDay: 6 });
  assert.deepEqual(RU, { everyMs: 1_800_000, probes: 10, controlFloor: 0.9 });
});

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
test("оба пути молчат — не отказ входа: счёт отказов не растёт, но и успехом не считается", () => {
  const down = { msk: false, direct: false };
  assert.deepEqual(run(fresh(), [bad, down, down, bad], 0).actions, []);
  assert.deepEqual(run(fresh(), [bad, down, down, bad, bad], 0).actions, ["to-fallback"]);
  assert.deepEqual(run({ ...fresh("fallback"), flips: [0] }, [...Array(10).fill(good), down, ...Array(10).fill(good)], 600_000).actions, []);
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

test("decide — чистая функция: входное состояние не меняется, смены старше суток забываются", () => {
  const input = Object.freeze({ ...fresh("primary"), fails: 2, flips: Object.freeze([0, 3_600_000]) });
  const out = decide(input, bad, 25 * 3_600_000);
  assert.equal(out.action, "to-fallback");
  assert.deepEqual(input.flips, [0, 3_600_000]);
  assert.deepEqual(out.state.flips, [25 * 3_600_000]);                          // две старые смены вне суток
  assert.deepEqual(out.state, { target: "fallback", fails: 0, oks: 0, flips: [25 * 3_600_000], hold: null });
});

test("после снятия фиксатора вердикт возвращается по обычным правилам", () => {
  const held = run({ ...fresh(), hold: "fallback" }, Array(30).fill(good), 0);   // 10 минут под фиксатором
  assert.deepEqual(held.actions, ["to-fallback"]);
  const released = run({ ...held.state, hold: null }, [good], 30 * 20_000);
  assert.deepEqual(released.actions, ["to-primary"]);                           // 15 успехов и пауза уже набраны
});

// ── probePath: настоящий запрос по адресу с именем продукта ──────────────────────────────────────────

/** Удостоверяющий центр теста и три сертификата: свой для `cord.test`, чужого центра, свой на чужое имя. */
function pki() {
  const dir = mkdtempSync(join(tmpdir(), "entry-watch-pki-"));
  const ssl = (...args) => {
    const out = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
    if (out.status !== 0) throw new Error(`openssl ${args[0]}: ${out.stderr}`);
  };
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  const ca = (name) => ssl("req", "-x509", ...key, "-keyout", `${name}.key`, "-out", `${name}.crt`, "-days", "2",
    "-subj", `/CN=${name}`, "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  const leaf = (name, issuer, dns) => {
    ssl("req", "-new", ...key, "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${dns}`);
    writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${dns}\nextendedKeyUsage=serverAuth\n`);
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`, "-CAcreateserial",
      "-out", `${name}.crt`, "-days", "2", "-extfile", `${name}.ext`);
  };
  try {
    ca("ca"); ca("other-ca");
    leaf("good", "ca", "cord.test"); leaf("stranger", "other-ca", "cord.test"); leaf("wrong-name", "ca", "evil.test");
    const pair = (name) => ({ key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.crt`)) });
    return { ca: readFileSync(join(dir, "ca.crt")), good: pair("good"), stranger: pair("stranger"), wrongName: pair("wrong-name") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PKI = pki();
const INDEX = `<!doctype html><html><head><link rel="icon" href="/favicon.svg">
<link rel="stylesheet" crossorigin href="/assets/index-Test.css">
<script type="module" crossorigin src="/assets/main-Test.js"></script>
<link rel="modulepreload" crossorigin href="/assets/react-Test.js"></head><body></body></html>`;

/** Сайт продукта в миниатюре: главная (≈ 300 байт) и её файл сборки заданного размера; `stall` — 16 КБ и тишина. */
async function site(creds, { asset = 40 * 1024, stall = false, index = INDEX, indexStatus = 200 } = {}) {
  const seen = [];
  const server = https.createServer(creds, (req, res) => {
    seen.push({ url: req.url, host: req.headers.host, sni: req.socket.servername, socket: req.socket });
    if (req.headers.host !== "cord.test" || req.socket.servername !== "cord.test") return res.writeHead(421).end();
    if (req.url === "/") return res.writeHead(indexStatus, { "content-type": "text/html" }).end(index);
    if (req.url === "/assets/main-Test.js") {
      res.writeHead(200, { "content-type": "text/javascript", "content-length": stall ? 40 * 1024 : asset });
      if (stall) return res.write(Buffer.alloc(16 * 1024, 0x61));               // и больше ни байта
      return res.end(Buffer.alloc(asset, 0x61));
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    seen,
    close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); },
  };
}

const target = (port, extra = {}) => ({ ip: "127.0.0.1", host: "cord.test", port, ca: PKI.ca, timeoutMs: 2000,
  minBytes: LIMITS.minBytes, ...extra });

test("probePath: главная и её файл сборки 40 КБ — путь жив; SNI и Host — имя продукта", async () => {
  const s = await site(PKI.good);
  try {
    const out = await probePath(target(s.port));
    assert.equal(out.ok, true, out.error);
    assert.ok(out.bytes >= LIMITS.minBytes, `байт: ${out.bytes}`);
    assert.equal(typeof out.ms, "number");
    assert.deepEqual(s.seen.map((r) => r.url), ["/", "/assets/main-Test.js"]);  // первый `/assets/*.js`, не css
    assert.equal(new Set(s.seen.map((r) => r.socket)).size, 1, "главная и файл сборки — по одному соединению");
    assert.ok(s.seen.every((r) => r.host === "cord.test" && r.sni === "cord.test"));
  } finally { await s.close(); }
});

test("probePath: файл сборки 10 КБ — меньше 32 КБ, путь не засчитан", async () => {
  const s = await site(PKI.good, { asset: 10 * 1024 });
  try {
    const out = await probePath(target(s.port));
    assert.equal(out.ok, false);
    assert.ok(out.bytes < LIMITS.minBytes);
    assert.match(out.error, /32768/);
  } finally { await s.close(); }
});

test("probePath: 16 КБ и тишина — отказ не позже срока + 1 с", async () => {
  const s = await site(PKI.good, { stall: true });
  try {
    const started = Date.now();
    const out = await probePath(target(s.port, { timeoutMs: 1500 }));
    const took = Date.now() - started;
    assert.equal(out.ok, false);
    assert.ok(took < 1500 + 1000, `ждали ${took} мс`);
    assert.ok(out.bytes >= 16 * 1024 && out.bytes < LIMITS.minBytes, `байт: ${out.bytes}`);
  } finally { await s.close(); }
});

test("probePath: чужой сертификат — отказ (и чужой центр, и чужое имя)", async () => {
  for (const creds of [PKI.stranger, PKI.wrongName]) {
    const s = await site(creds);
    try {
      const out = await probePath(target(s.port));
      assert.equal(out.ok, false);
      assert.equal(s.seen.length, 0, "запрос ушёл через непроверенный TLS");
    } finally { await s.close(); }
  }
});

test("probePath: без своего центра (системные корни) самоподписанный не проходит", async () => {
  const s = await site(PKI.good);
  try {
    assert.equal((await probePath(target(s.port, { ca: undefined }))).ok, false);
  } finally { await s.close(); }
});

test("probePath: главная без файла сборки, ответ не 200, закрытый порт — отказ с причиной", async () => {
  const s = await site(PKI.good, { index: "<html>нет сборки</html>" });
  try {
    const out = await probePath(target(s.port));
    assert.equal(out.ok, false); assert.match(out.error, /assets/);
  } finally { await s.close(); }
  const broken = await site(PKI.good, { indexStatus: 502 });
  try {
    const out = await probePath(target(broken.port));
    assert.equal(out.ok, false); assert.match(out.error, /502/);
  } finally { await broken.close(); }
  const closed = await site(PKI.good);
  const port = closed.port;
  await closed.close();
  const out = await probePath(target(port));
  assert.equal(out.ok, false); assert.ok(out.error);
});

// ── Российский сигнал: служба независимых точек ─────────────────────────────────────────────────────

test("ruRatio: считаются ответившие точки, отказ самой точки не считается", () => {
  const m = { results: [
    { result: { status: "finished", statusCode: 200 } }, { result: { status: "finished", statusCode: 307 } },
    { result: { status: "finished", statusCode: 503 } },
    { result: { status: "failed", rawOutput: "Request timed out during the TLS handshake." } },
    { result: { status: "failed", rawOutput: "Private IP ranges are not allowed." } },
  ] };
  assert.deepEqual(ruRatio(m), { ok: 2, total: 4 });
});

test("ruRatio: точка ушла из сети или сбой самой службы — не в счёт; отказ DNS у точки — в счёт", () => {
  const m = { results: [
    { result: { status: "offline", rawOutput: "" } },
    { result: { status: "failed", failureSource: "internal", rawOutput: "Internal error." } },
    { result: { status: "failed", failureSource: "resolver", rawOutput: "The measurement timed out during DNS resolution." } },
    { result: { status: "finished", statusCode: 200 } },
  ] };
  assert.deepEqual(ruRatio(m), { ok: 1, total: 2 });
  assert.deepEqual(ruRatio({}), { ok: 0, total: 0 });
  assert.deepEqual(ruRatio(null), { ok: 0, total: 0 });
});

// Образцы ответов — как у Globalping 12.12.2026 (sandbox/*.json замера ворот): 202 {id, probesCount}, затем
// GET /v1/measurements/{id} со `status` и `results[].result`.
const reply = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function fakeService(ratios, { count = 10, pending = 0, log = [] } = {}) {
  const measurements = new Map();
  return async (url, init = {}) => {
    log.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if ((init.method ?? "GET") === "POST") {
      const body = JSON.parse(init.body);
      const id = `M${measurements.size + 1}x${body.target.replace(/\W/g, "")}`;
      const ok = Math.round(ratios[body.target] * count);
      const results = Array.from({ length: count }, (_, i) => ({
        probe: { country: "RU", tags: ["eyeball-network"] },
        result: i < ok ? { status: "finished", statusCode: 200, rawOutput: "HTTP/1.1 200" }
          : { status: "failed", failureSource: "target", rawOutput: "Request timed out during the TLS handshake." },
      }));
      measurements.set(id, { polls: 0, body: { id, type: "http", status: "finished", target: body.target, probesCount: count, results } });
      return reply(202, { id, probesCount: count }, { "x-ratelimit-remaining": "230" });
    }
    const m = measurements.get(String(url).split("/").pop());
    if (!m) return reply(404, { error: { type: "not_found", message: "Couldn't find the requested measurement." } });
    m.polls += 1;
    return reply(200, m.polls <= pending ? { ...m.body, status: "in-progress" } : m.body);
  };
}
const fakeError = (status) => async () =>
  reply(status, { error: { type: status === 429 ? "rate_limit_exceeded" : "api_error", message: "nope" } },
    status === 429 ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1200" } : {});
const fakeGarbage = (text) => async () => new Response(text, { status: 202, headers: { "content-type": "text/html" } });
const fakeTimeout = () => async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
};
const fakeFewProbes = (count) => fakeService({ "entry.test": 1, "control.test": 1 }, { count });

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

test("ruSignal: заказ — домашние сети России, 10 точек, HTTPS и путь; контроль — те же точки", async () => {
  const log = [];
  await ruSignal({ url: "https://entry.test/api/v1/blob", controlUrl: "https://control.test:8443/ubuntu/ls-lR.gz?x=1",
    probes: 10, request: fakeService({ "entry.test": 1, "control.test": 1 }, { log }) });
  const posts = log.filter((r) => r.method === "POST");
  assert.equal(posts.length, 2);
  assert.ok(log.every((r) => r.url.startsWith("https://api.globalping.io/v1/measurements")));
  assert.deepEqual(posts[0].body, {
    type: "http", target: "entry.test",
    locations: [{ country: "RU", tags: ["eyeball-network"], limit: 10 }],
    measurementOptions: { protocol: "HTTPS", request: { method: "GET", path: "/api/v1/blob" } },
  });
  assert.deepEqual(posts[1].body, {
    type: "http", target: "control.test",
    locations: "M1xentrytest",                                                  // те же точки, что у входа
    measurementOptions: { protocol: "HTTPS", port: 8443, request: { method: "GET", path: "/ubuntu/ls-lR.gz", query: "x=1" } },
  });
});

test("ruSignal: ждёт конца замера, а зависшую службу бросает по сроку", { timeout: 10_000 }, async () => {
  const waited = await ruSignal({ url: "https://entry.test/", controlUrl: "https://control.test/", probes: 10, pollMs: 5,
    request: fakeService({ "entry.test": 0.9, "control.test": 1 }, { pending: 3 }) });
  assert.deepEqual(waited, { ratio: 0.9, control: 1, void: false });
  const started = Date.now();
  const hung = await ruSignal({ url: "https://entry.test/", controlUrl: "https://control.test/", probes: 10, timeoutMs: 300,
    request: () => new Promise(() => {}) });
  assert.deepEqual(hung, { ratio: null, control: null, void: true });
  assert.ok(Date.now() - started < 1500);
  const thrown = await ruSignal({ url: "https://entry.test/", controlUrl: "https://control.test/", probes: 10,
    request: () => { throw new Error("сеть"); } });
  assert.equal(thrown.void, true);
});

// ── Служба: окружение, метрики, здоровье, фиксатор, состояние ──────────────────────────────────────

const ENV = { ENTRY_HOST: "cord.test", ENTRY_IP: "192.0.2.10", DIRECT_IP: "192.0.2.20", ENTRY_RU: "on",
  ENTRY_RU_URL: "https://msk.cord.test/api/v1/blob", ENTRY_RU_CONTROL_URL: "https://control.test/ls-lR.gz" };

test("окружение: только ENTRY_*/DIRECT_IP, адреса IPv4, российский сигнал по умолчанию выключен", () => {
  assert.deepEqual(config(ENV), { host: "cord.test", entryIp: "192.0.2.10", directIp: "192.0.2.20", ru: true,
    ruUrl: "https://msk.cord.test/api/v1/blob", ruControlUrl: "https://control.test/ls-lR.gz" });
  const { ENTRY_RU, ENTRY_RU_URL, ENTRY_RU_CONTROL_URL, ...plain } = ENV;
  assert.deepEqual(config(plain), { host: "cord.test", entryIp: "192.0.2.10", directIp: "192.0.2.20", ru: false });
  for (const broken of [{ ...ENV, ENTRY_HOST: "" }, { ...ENV, ENTRY_IP: "msk" }, { ...ENV, DIRECT_IP: undefined },
    { ...ENV, ENTRY_RU: "yes" }, { ...ENV, ENTRY_RU_URL: "" }, { ...ENV, ENTRY_RU_CONTROL_URL: "http://control.test/" },
    { ...ENV, ENTRY_HOST: "cord.test/evil" }])
    assert.throws(() => config(broken));
});

function stand({ env = ENV, results, request = fakeService({ "msk.cord.test": 0.9, "control.test": 1 }) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "entry-watch-state-"));
  const clock = { t: 1_800_000_000_000 };
  const calls = [];
  const paths = { "192.0.2.10": { ok: true, ms: 120, bytes: 40000 }, "192.0.2.20": { ok: true, ms: 40, bytes: 40000 }, ...results };
  let service = request;
  const options = () => ({
    env, stateDir: dir, now: () => clock.t, log: () => {},
    probe: async (args) => { calls.push(args); return paths[args.ip]; },
    request: (...args) => service(...args),
  });
  return { dir, clock, calls, paths, options, use: (next) => { service = next; },
    cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const metric = (text, name) => {
  const line = text.split("\n").find((l) => l.startsWith(`${name} `));
  return line === undefined ? undefined : Number(line.slice(name.length + 1));
};

test("служба: замер обоих путей с именем продукта, метрики и здоровье путей", async () => {
  const s = stand({ results: { "192.0.2.10": { ok: false, ms: 8000, bytes: 16384, error: "нет 32768 байт за 8000 мс" } } });
  try {
    const watch = createWatch(s.options());
    assert.equal(watch.health("msk").status, 503);                              // ещё не мерили
    assert.equal(metric(watch.metrics(), 'cord_entry_up{path="msk"}'), undefined);
    await watch.tick();
    assert.deepEqual(s.calls.map(({ ip, host, timeoutMs, minBytes }) => ({ ip, host, timeoutMs, minBytes })), [
      { ip: "192.0.2.10", host: "cord.test", timeoutMs: 8000, minBytes: 32768 },
      { ip: "192.0.2.20", host: "cord.test", timeoutMs: 8000, minBytes: 32768 },
    ]);
    const text = watch.metrics();
    assert.equal(metric(text, 'cord_entry_up{path="msk"}'), 0);
    assert.equal(metric(text, 'cord_entry_up{path="direct"}'), 1);
    assert.equal(metric(text, 'cord_entry_probe_seconds{path="msk"}'), 8);
    assert.equal(metric(text, 'cord_entry_probe_seconds{path="direct"}'), 0.04);
    assert.equal(metric(text, 'cord_entry_target{target="primary"}'), 1);
    assert.equal(metric(text, 'cord_entry_target{target="fallback"}'), 0);
    assert.equal(metric(text, "cord_entry_flips_total"), 0);
    assert.match(text, /# TYPE cord_entry_flips_total counter/);
    assert.equal(watch.health("msk").status, 503);
    assert.match(watch.health("msk").body, /32768/);
    assert.equal(watch.health("direct").status, 200);
    s.clock.t += 5 * LIMITS.intervalMs;                                         // сторож завис — здоровье не врёт
    assert.equal(watch.health("direct").status, 503);
  } finally { s.cleanup(); }
});

test("служба: три отказа входа — вердикт «вход мёртв» метрикой, DNS не трогается; фиксатор и перезапуск", async () => {
  const s = stand({ results: { "192.0.2.10": { ok: false, ms: 8000, bytes: 0, error: "timeout" } } });
  try {
    let watch = createWatch(s.options());
    for (let i = 0; i < 3; i++) { await watch.tick(); s.clock.t += LIMITS.intervalMs; }
    let text = watch.metrics();
    assert.equal(metric(text, 'cord_entry_target{target="fallback"}'), 1);
    assert.equal(metric(text, "cord_entry_flips_total"), 1);
    const saved = JSON.parse(readFileSync(join(s.dir, "state.json"), "utf8"));
    assert.equal(saved.target, "fallback");

    s.paths["192.0.2.10"] = { ok: true, ms: 100, bytes: 40000 };
    watch = createWatch(s.options());                                           // перезапуск: вердикт из /state
    assert.equal(metric(watch.metrics(), 'cord_entry_target{target="fallback"}'), 1);
    writeFileSync(join(s.dir, "hold"), "fallback\n");
    for (let i = 0; i < 40; i++) { await watch.tick(); s.clock.t += LIMITS.intervalMs; }
    assert.equal(metric(watch.metrics(), 'cord_entry_target{target="fallback"}'), 1);   // фиксатор держит
    unlinkSync(join(s.dir, "hold"));
    await watch.tick();
    text = watch.metrics();
    assert.equal(metric(text, 'cord_entry_target{target="primary"}'), 1);       // снят — отбой
    writeFileSync(join(s.dir, "hold"), "мусор");
    await watch.tick();                                                         // непонятный фиксатор не роняет
    assert.equal(metric(watch.metrics(), 'cord_entry_target{target="primary"}'), 1);
  } finally { s.cleanup(); }
});

test("служба: недействительный замер не трогает долю и её время, считает ошибку и не роняет сторожа", async () => {
  const s = stand();
  try {
    const watch = createWatch(s.options());
    await watch.ruTick();
    const first = watch.metrics();
    assert.equal(metric(first, "cord_entry_ru_ok_ratio"), 0.9);
    assert.equal(metric(first, "cord_entry_ru_control_ratio"), 1);
    assert.equal(metric(first, "cord_entry_ru_checked_timestamp_seconds"), s.clock.t / 1000);
    assert.equal(metric(first, "cord_entry_ru_errors_total"), 0);
    const checked = s.clock.t / 1000;

    for (const [i, request] of [fakeError(429), fakeGarbage("<html>"), () => { throw new Error("сеть"); }].entries()) {
      s.clock.t += RU.everyMs;
      s.use(request);
      await watch.ruTick();
      const text = watch.metrics();
      assert.equal(metric(text, "cord_entry_ru_ok_ratio"), 0.9);
      assert.equal(metric(text, "cord_entry_ru_checked_timestamp_seconds"), checked);
      assert.equal(metric(text, "cord_entry_ru_errors_total"), i + 1);
    }
    s.clock.t += RU.everyMs;
    s.use(fakeService({ "msk.cord.test": 0.2, "control.test": 0.5 }));
    await watch.ruTick();                                                       // контроль просел: доля прежняя,
    const low = watch.metrics();                                                // а контроль — как измерен
    assert.equal(metric(low, "cord_entry_ru_ok_ratio"), 0.9);
    assert.equal(metric(low, "cord_entry_ru_control_ratio"), 0.5);
    assert.equal(metric(low, "cord_entry_ru_errors_total"), 4);

    const restarted = createWatch(s.options());                                 // прошлое значение переживает перезапуск
    assert.equal(metric(restarted.metrics(), "cord_entry_ru_ok_ratio"), 0.9);
    assert.equal(metric(restarted.metrics(), "cord_entry_ru_checked_timestamp_seconds"), checked);
    assert.equal(restarted.ruDueInMs(), RU.everyMs);                            // и не тратит предел службы заново
  } finally { s.cleanup(); }
});

test("служба: российский сигнал выключен — службу точек не зовёт, рядов сигнала нет", async () => {
  const { ENTRY_RU, ENTRY_RU_URL, ENTRY_RU_CONTROL_URL, ...plain } = ENV;
  let called = 0;
  const s = stand({ env: plain, request: async () => { called += 1; return reply(500, {}); } });
  try {
    const watch = createWatch(s.options());
    await watch.ruTick();
    await watch.tick();
    assert.equal(called, 0);
    assert.doesNotMatch(watch.metrics(), /cord_entry_ru_/);
  } finally { s.cleanup(); }
});

test("служба: состояние не пишется (каталог чужой) — сторож живёт дальше", async () => {
  const s = stand();
  try {
    const watch = createWatch({ ...s.options(), stateDir: join(s.dir, "нет-такого") });
    await watch.tick();
    await watch.ruTick();
    assert.equal(metric(watch.metrics(), 'cord_entry_up{path="msk"}'), 1);
  } finally { s.cleanup(); }
});

test("HTTP: /metrics, /health/msk, /health/direct на 127.0.0.1, остальное — 404", async () => {
  const s = stand({ results: { "192.0.2.20": { ok: false, ms: 3, bytes: 0, error: "ECONNREFUSED" } } });
  const watch = createWatch(s.options());
  await watch.tick();
  const server = await serve(watch, { port: 0 });
  try {
    const { address, port } = server.address();
    assert.equal(address, "127.0.0.1");
    const get = (path) => fetch(`http://127.0.0.1:${port}${path}`);
    const metrics = await get("/metrics");
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get("content-type"), /^text\/plain; version=0\.0\.4/);
    assert.match(await metrics.text(), /cord_entry_up\{path="msk"\} 1/);
    assert.equal((await get("/health/msk")).status, 200);
    assert.equal((await get("/health/direct")).status, 503);
    assert.equal((await get("/health/other")).status, 404);
    assert.equal((await get("/")).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    s.cleanup();
  }
});
