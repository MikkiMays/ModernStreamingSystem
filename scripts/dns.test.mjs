import { test } from "node:test";
import assert from "node:assert/strict";
import { diff, expand, key, load, nodeNames, payload } from "./dns.mjs";

test("узел — три имени, и только с допустимым id", () => {
  assert.deepEqual(nodeNames("msk", "cord.online"), ["msk.cord.online", "rtc-msk.cord.online", "turn-msk.cord.online"]);
  for (const bad of ["MSK", "1a", "a", "msk.evil", "rtc_msk", ""]) assert.throws(() => nodeNames(bad, "cord.online"));
});

test("зона разворачивается в записи: апекс, www, узлы, почта закрыта, CAA", () => {
  const records = expand("cord.example", {
    apex: ["192.0.2.1"],
    apexTtl: 60,
    www: true,
    nodes: { fra: "192.0.2.1", msk: "192.0.2.2" },
    hosts: { admin: "192.0.2.9" },
    mail: "none",
    caa: ["letsencrypt.org"],
  });
  const keys = records.map(key);
  assert.deepEqual(keys, [
    "A cord.example 192.0.2.1",
    "A www.cord.example 192.0.2.1",
    "A fra.cord.example 192.0.2.1",
    "A rtc-fra.cord.example 192.0.2.1",
    "A turn-fra.cord.example 192.0.2.1",
    "A msk.cord.example 192.0.2.2",
    "A rtc-msk.cord.example 192.0.2.2",
    "A turn-msk.cord.example 192.0.2.2",
    "A admin.cord.example 192.0.2.9",
    "MX cord.example .",
    "TXT cord.example v=spf1 -all",
    "TXT _dmarc.cord.example v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s",
    'CAA cord.example 0 issue "letsencrypt.org"',
    'CAA cord.example 0 issuewild ";"',
  ]);
  // Серое облако у всех (Р-109), TTL апекса — короткий: им переключают ядро при отказе.
  assert.ok(records.every((record) => record.proxied === false));
  assert.equal(records[0].ttl, 60);
  assert.equal(records[2].ttl, 1);
});

test("не адрес IPv4, чужая метка и повтор записи — ошибка, а не запись в зону", () => {
  assert.throws(() => expand("cord.example", { apex: ["2001:db8::1"] }), /IPv4/);
  assert.throws(() => expand("cord.example", { hosts: { "a.b": "192.0.2.1" } }), /метка/);
  assert.throws(() => expand("cord.example", { apex: ["192.0.2.1", "192.0.2.1"] }), /повторяется/);
  assert.throws(() => expand("cord.example", { mail: "google" }), /mail/);
});

test("сверка: создать недостающее, поправить ttl, назвать лишнее; TXT сравнивается без кавычек", () => {
  const desired = expand("cord.example", { apex: ["192.0.2.1"], apexTtl: 60, mail: "none" });
  const actual = [
    { id: "1", type: "A", name: "cord.example", content: "192.0.2.1", ttl: 1, proxied: false },
    { id: "2", type: "TXT", name: "cord.example", content: '"v=spf1 -all"', ttl: 1, proxied: false },
    { id: "3", type: "TXT", name: "_dmarc.cord.example", content: '"cord.example"', ttl: 1, proxied: false },
    { id: "4", type: "MX", name: "cord.example", content: "cord.example", priority: 0, ttl: 1, proxied: false },
  ];
  const { create, update, extra } = diff(desired, actual);
  assert.deepEqual(create.map(key), [
    "MX cord.example .",
    "TXT _dmarc.cord.example v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s",
  ]);
  assert.deepEqual(update.map((record) => [record.id, record.ttl]), [["1", 60]]);
  assert.deepEqual(extra.map((record) => record.id), ["3", "4"]);
  assert.deepEqual(diff(desired, desired.map((record, n) => ({ id: String(n), ...record }))), {
    create: [],
    update: [],
    extra: [],
  });
});

test("тело запроса: CAA — полями, TXT — в кавычках, MX — с приоритетом", () => {
  assert.deepEqual(payload({ type: "CAA", name: "c.example", content: '0 issuewild ";"', ttl: 1 }).data, {
    flags: 0,
    tag: "issuewild",
    value: ";",
  });
  assert.equal(payload({ type: "TXT", name: "c.example", content: "v=spf1 -all", ttl: 1 }).content, '"v=spf1 -all"');
  assert.equal(payload({ type: "MX", name: "c.example", content: ".", priority: 0, ttl: 1 }).priority, 0);
  assert.equal(payload({ type: "A", name: "c.example", content: "192.0.2.1", ttl: 60, proxied: false }).proxied, false);
});

test("TTL имён hosts — полем hostsTtl зоны (имена стенда переключают при отказе, как апекс)", () => {
  const records = expand("stand.example", { apex: ["192.0.2.1"], apexTtl: 60, hosts: { rtc: "192.0.2.1" }, hostsTtl: 60 });
  assert.deepEqual(records.map((r) => [r.name, r.ttl]), [["stand.example", 60], ["rtc.stand.example", 60]]);
  assert.equal(expand("stand.example", { hosts: { rtc: "192.0.2.1" } })[0].ttl, 1);
});

test("зона стенда callcord.ru: апекс, rtc и turn на машине пульта (TTL 60), с admin, без www, почта закрыта", async () => {
  const zone = (await load())["callcord.ru"];
  assert.ok(zone, "в infra/dns/zones.json нет зоны callcord.ru");
  assert.deepEqual(
    zone.filter((r) => r.type === "A").map((r) => [r.name, r.content, r.ttl]),
    [
      ["callcord.ru", "94.130.65.206", 60],
      ["admin.callcord.ru", "168.113.197.166", 60],
      ["rtc.callcord.ru", "94.130.65.206", 60],
      ["turn.callcord.ru", "94.130.65.206", 60],
    ],
  );
  const keys = zone.map(key);
  for (const want of ["MX callcord.ru .", "TXT callcord.ru v=spf1 -all", 'CAA callcord.ru 0 issue "letsencrypt.org"',
    'CAA callcord.ru 0 issue "sectigo.com"', 'CAA callcord.ru 0 issuewild ";"'])
    assert.ok(keys.includes(want), want);
});

test("файл зон в репозитории разворачивается: продукт на cord.online, пульт и стенд на callcord.ru", async () => {
  const zones = await load();
  // Прежний стенд выведен 08.12.2026; с 20.12.2026 стенд разработки — callcord.ru на машине пульта.
  assert.deepEqual(Object.keys(zones), ["cord.online", "callcord.ru"]);
  const names = (zone) => zones[zone].filter((record) => record.type === "A").map((record) => record.name);
  assert.ok(names("cord.online").includes("rtc-msk.cord.online"));
  // С 22.12.2026 пульт — под именем стенда: всё на Hetzner — callcord.ru, cord.online целиком в Москве.
  assert.ok(names("callcord.ru").includes("admin.callcord.ru"));
  assert.ok(!names("cord.online").includes("admin.cord.online"));
  // С 20.12.2026 имена msk — у московского сервера (ядро в Москве); прежний адрес msk — чужая машина, его нет нигде.
  const a = (name) => zones["cord.online"].filter((r) => r.type === "A" && r.name === name).map((r) => r.content);
  for (const name of ["msk.cord.online", "rtc-msk.cord.online", "turn-msk.cord.online"])
    assert.deepEqual(a(name), ["168.113.197.166"], name);
  assert.doesNotMatch(JSON.stringify(zones), /157\.22\.241\.114/);
});
