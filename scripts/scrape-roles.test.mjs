// Цели метрик двух ролей машин (ядро в Москве, 20.12.2026): `infra/monitoring/scrape.yml` — ядро на этой же машине,
// `infra/monitoring/scrape.hub.yml` — машина пульта, ядро за туннелем (`infra/hub/core-tunnel.sh`, `127.0.0.12`).
// Дашборды и правила держатся на именах заданий (`job="core"`…) и на `machine="main"`, поэтому у пульта те же задания,
// у целей ядра — тот же порт на адресе `%{CORE_ADDR}` и метка `kind: remote`, у своих — `machine: %{HUB_MACHINE}`.
// Разбор без зависимостей — по строкам `- job_name:` и `targets:` (файлы пишутся в одном стиле, см. их шапки).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (name) => readFile(new URL(`../infra/monitoring/${name}`, import.meta.url), "utf8");

// Задание → список целей и строк меток (по порядку групп).
function jobs(text) {
  const out = new Map();
  let current = null;
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    const job = line.match(/^\s*-\s+job_name:\s*([\w-]+)/);
    if (job) {
      current = { targets: [], labels: [] };
      out.set(job[1], current);
    }
    if (!current) continue;
    for (const m of line.matchAll(/targets:\s*\[([^\]]*)\]/g))
      current.targets.push(...m[1].split(",").map((t) => t.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean));
    // Значение метки может само быть `%{…}`: одна вложенная пара скобок.
    for (const m of line.matchAll(/labels:\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) current.labels.push(m[1].trim());
  }
  return out;
}

const port = (target) => target.split(":").pop();

// Задания, чьи цели — службы машины ядра.
const CORE_JOBS = ["core", "livekit", "gateway", "tusd", "services", "telegram", "insight", "probe", "cadvisor", "node", "postgres", "redis"];
// Порты SFU на адресе туннеля — со сдвигом +10000 (`infra/hub/core-tunnel.sh`): SFU держит их на 0.0.0.0, и на машине
// пульта со своим SFU тот же номер на 127.0.0.12 занят, а свободный ответил бы чужим SFU.
const SHIFT = { livekit: 10000 };
// Задания самой машины пульта.
const HUB_JOBS = ["node", "cadvisor", "gatus", "victoriametrics", "vmalert", "alertmanager"];

test("у пульта те же задания, что у установки «всё на одной машине»: дашборды и правила не теряют рядов", async () => {
  const one = jobs(await read("scrape.yml"));
  const hub = jobs(await read("scrape.hub.yml"));
  for (const name of one.keys()) assert.ok(hub.has(name), `в scrape.hub.yml нет задания ${name}`);
});

test("сторожа входа msk больше нет ни в одной роли", async () => {
  for (const file of ["scrape.yml", "scrape.hub.yml"]) {
    const text = await read(file);
    assert.ok(!jobs(text).has("entry-watch"), `${file}: задание entry-watch`);
    assert.doesNotMatch(text, /entry-watch|9403/, `${file}: упоминание сторожа входа`);
  }
});

test("цели ядра у пульта — тот же порт на адресе туннеля, метки machine: main и kind: remote", async () => {
  const one = jobs(await read("scrape.yml"));
  const hub = jobs(await read("scrape.hub.yml"));
  for (const name of CORE_JOBS) {
    const local = one.get(name);
    assert.ok(local, `в scrape.yml нет задания ${name}`);
    const remote = hub.get(name).targets.filter((t) => t.startsWith("%{CORE_ADDR}:"));
    assert.equal(remote.length, 1, `${name}: цель %{CORE_ADDR}:<порт>`);
    const want = Number(port(local.targets[0])) + (SHIFT[name] ?? 0);
    assert.equal(Number(port(remote[0])), want, `${name}: порт как в scrape.yml${SHIFT[name] ? " со сдвигом" : ""}`);
    const index = hub.get(name).targets.indexOf(remote[0]);
    assert.match(hub.get(name).labels[index], /^machine: main, kind: remote$/, `${name}: метки цели ядра`);
  }
});

test("свои цели пульта — на 127.0.0.1 с меткой своей машины, а не main", async () => {
  const text = await read("scrape.hub.yml");
  const hub = jobs(text);
  for (const name of HUB_JOBS) {
    const own = hub.get(name).targets.filter((t) => t.startsWith("127.0.0.1:"));
    assert.equal(own.length, 1, `${name}: своя цель на 127.0.0.1`);
    const index = hub.get(name).targets.indexOf(own[0]);
    assert.match(hub.get(name).labels[index], /^machine: '%\{HUB_MACHINE\}', kind: local$/, `${name}: метки своей цели`);
  }
  // Цель с меткой «main, local» приписала бы пульту ряды ядра (и наоборот) — «Флот — live» и дашборды.
  assert.doesNotMatch(text, /machine: main, kind: local/);
  // Каждая цель пульта — либо ядро за туннелем, либо своя на петле; медиаузлы — только через file_sd.
  for (const [name, { targets }] of hub)
    for (const t of targets) assert.match(t, /^(%\{CORE_ADDR\}|127\.0\.0\.1):\d+$/, `${name}: цель ${t}`);
});

test("SFU ядра у пульта — с паролем метрик продукта, а не своей установки (у стенда свои секреты)", async () => {
  const hub = await read("scrape.hub.yml");
  const at = hub.indexOf("- job_name: livekit\n");
  const job = hub.slice(at, hub.indexOf("- job_name:", at + 1));
  assert.match(job, /password: '%\{PRODUCT_LIVEKIT_METRICS_PASSWORD\}'/);
});

test("медиаузлы и SFU флота — как в scrape.yml (file_sd, свои пароли)", async () => {
  const pick = (text, name) => {
    const at = text.indexOf(`- job_name: ${name}\n`);
    assert.ok(at >= 0, `нет задания ${name}`);
    const rest = text.slice(at + 1);
    const end = rest.search(/\n\s*(#|- job_name:)/);
    return (end < 0 ? rest : rest.slice(0, end)).trim();
  };
  const one = await read("scrape.yml");
  const hub = await read("scrape.hub.yml");
  for (const name of ["nodes", "nodes-sfu"]) assert.equal(pick(hub, name), pick(one, name), name);
});

// М4 (замирания камеры, 20.12.2026): метка цели `kind` вытесняла класс дорожки сводок приёма (`cord_rx_*`:
// `conversation|media|video`) в `exported_kind`, и панели «по классу» показывали одну строку `local`. Метку цели не
// трогаем (на ней стоит пульт) — класс возвращается в `kind` только у рядов `cord_rx_*`.
test("у задания core в обеих ролях класс дорожки cord_rx возвращён в метку kind", async () => {
  for (const file of ["scrape.yml", "scrape.hub.yml"]) {
    const text = await read(file);
    const at = text.indexOf("- job_name: core\n");
    assert.ok(at >= 0, `${file}: нет задания core`);
    const job = text.slice(at, text.indexOf("- job_name:", at + 1));
    assert.match(job, /metric_relabel_configs:/, `${file}: у core нет metric_relabel_configs`);
    assert.match(
      job,
      /source_labels: \[__name__, exported_kind\], regex: 'cord_rx_\.\+;\(\.\+\)', target_label: kind, replacement: '\$1'/,
      `${file}: класс дорожки не переносится в kind`,
    );
    assert.match(
      job,
      /source_labels: \[__name__\], regex: 'cord_rx_\.\+', target_label: exported_kind, replacement: ''/,
      `${file}: exported_kind у cord_rx не снят`,
    );
    // Правило точечное: остальным рядам ядра (`cord_integrations_active`…) пульт читает `exported_kind`.
    assert.doesNotMatch(job, /honor_labels/, `${file}: honor_labels сломал бы запросы пульта`);
  }
});

// Стенд `callcord.ru` на машине пульта (20.12.2026): своё ядро, SFU, службы и база — свои задания `dev-<задание>` с
// меткой `env: dev`. Правила и Grafana продукта держатся на именах `job="core"`… и на рядах без среды: ряды стенда в
// них попадать не должны, иначе падение стенда будило бы владельца как падение продукта.
const STAND_JOBS = ["core", "livekit", "gateway", "tusd", "services", "telegram", "insight", "probe", "postgres", "redis"];
const block = (text, name) => {
  const at = text.indexOf(`- job_name: ${name}\n`);
  assert.ok(at >= 0, `нет задания ${name}`);
  const rest = text.slice(at + 1);
  const end = rest.search(/\n\s*(#|- job_name:)/);
  return end < 0 ? rest : rest.slice(0, end);
};

test("стенд на машине пульта — задания dev-* на петле, метка env: dev, порт и путь как у продукта", async () => {
  const oneText = await read("scrape.yml");
  const hubText = await read("scrape.hub.yml");
  const one = jobs(oneText);
  const hub = jobs(hubText);
  for (const name of STAND_JOBS) {
    const stand = hub.get(`dev-${name}`);
    assert.ok(stand, `в scrape.hub.yml нет задания dev-${name}`);
    assert.deepEqual(stand.targets, [`127.0.0.1:${port(one.get(name).targets[0])}`], `dev-${name}: цель`);
    assert.match(stand.labels[0], /^machine: '%\{HUB_MACHINE\}', kind: local, env: dev$/, `dev-${name}: метки`);
    const path = block(oneText, name).match(/metrics_path: (\S+)/)?.[1];
    assert.equal(block(hubText, `dev-${name}`).match(/metrics_path: (\S+)/)?.[1], path, `dev-${name}: путь метрик`);
  }
  const extra = [...hub.keys()].filter((n) => n.startsWith("dev-") && !STAND_JOBS.includes(n.slice(4)));
  assert.deepEqual(extra, []);
  assert.ok(![...one.keys()].some((n) => n.startsWith("dev-")), "в scrape.yml заданий стенда нет");
  // Каждая цель с env: dev — только в заданиях dev-*.
  for (const [name, { labels }] of hub)
    if (!name.startsWith("dev-")) for (const l of labels) assert.doesNotMatch(l, /env: dev/, `${name}: env: dev`);
});

test("SFU стенда — паролем метрик своей установки", async () => {
  assert.match(block(await read("scrape.hub.yml"), "dev-livekit"), /password: '%\{LIVEKIT_METRICS_PASSWORD\}'/);
});

test("правила продукта стенд не видят: у каждой группы — фильтр env!=\"dev\"", async () => {
  const rules = await read("rules/cord.yml");
  const groups = rules.split(/\n(?=  - name: )/).slice(1);
  assert.ok(groups.length >= 4);
  for (const g of groups)
    assert.match(g, /\n    params:\n      extra_filters: \['\{env!="dev"\}'\]\n/, `группа ${g.match(/name: (\S+)/)[1]}`);
});

test("Grafana продукта не видит стенда: источник по умолчанию с тем же фильтром", async () => {
  const ds = await read("grafana/provisioning/datasources/victoriametrics.yml");
  assert.match(ds, /customQueryParameters: 'extra_filters%5B%5D=%7Benv%21%3D%22dev%22%7D'/);
  assert.equal(decodeURIComponent("extra_filters%5B%5D=%7Benv%21%3D%22dev%22%7D"), 'extra_filters[]={env!="dev"}');
});
