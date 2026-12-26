import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLivekit } from './livekit-config.mjs';
import { firstPort, holders, verdict } from './sfu-sockets.mjs';

// Снято `ss -H -lun` и `ss -H -ltn` (iproute2 5.15) на машине с SFU; адреса заменены документационными, лишние строки
// убраны. Со списком адресов (Р-182) порт медиа — на адресе узла и на глобальном IPv6.
const UDP_ONE = `UNCONN 0      0                  192.0.2.10:7882  0.0.0.0:*
UNCONN 0      0                  192.0.2.10:7883  0.0.0.0:*
UNCONN 0      0               127.0.0.53%lo:53    0.0.0.0:*
UNCONN 0      0                     0.0.0.0:35074 0.0.0.0:*
UNCONN 0      0                           *:38268       *:*
UNCONN 0      0               [2001:db8::2]:7882     [::]:*
UNCONN 0      0               [2001:db8::2]:7883     [::]:*
UNCONN 0      0                           *:3478        *:*
`;
// Без списка: публичный адрес и каждый мост Docker.
const UDP_EVERY = `UNCONN 0      0                  10.231.0.1:7882  0.0.0.0:*
UNCONN 0      0                  10.231.0.1:7883  0.0.0.0:*
UNCONN 0      0                  172.18.0.1:7882  0.0.0.0:*
UNCONN 0      0                  172.18.0.1:7883  0.0.0.0:*
UNCONN 0      0                  172.17.0.1:7882  0.0.0.0:*
UNCONN 0      0                  172.17.0.1:7883  0.0.0.0:*
UNCONN 0      0                  192.0.2.10:7882  0.0.0.0:*
UNCONN 0      0                  192.0.2.10:7883  0.0.0.0:*
UNCONN 0      0               127.0.0.53%lo:53    0.0.0.0:*
UNCONN 0      0                           *:3478        *:*
`;
const TCP_SFU = `LISTEN 0      128            127.0.0.12:17881 0.0.0.0:*
LISTEN 0      4096        127.0.0.53%lo:53    0.0.0.0:*
LISTEN 0      128                  [::]:22       [::]:*
LISTEN 0      100    [::ffff:127.0.0.1]:8080        *:*
LISTEN 0      4096                    *:7881        *:*
LISTEN 0      4096                    *:7880        *:*
`;
// Та же машина без SFU: порт 17881 туннеля — не 7881.
const TCP_NONE = TCP_SFU.replace(/^.*\*:788[01] .*\n/gm, '');
const UDP_NONE = UDP_ONE.replace(/^.*:788[23] .*\n/gm, '');

const check = (udp, tcp = TCP_SFU) => verdict({ nodeIp: '192.0.2.10', port: 7882, tcpPort: 7881, udp, tcp });

test('адреса, на которых занят порт: IPv4 и IPv6 отдельно, чужие порты и столбец собеседника не в счёт', () => {
  assert.deepEqual(holders(UDP_ONE, 7882), { v4: ['192.0.2.10'], v6: ['2001:db8::2'] });
  assert.deepEqual(holders(UDP_EVERY, 7882), { v4: ['10.231.0.1', '172.17.0.1', '172.18.0.1', '192.0.2.10'], v6: [] });
  assert.deepEqual(holders(UDP_ONE, 788), { v4: [], v6: [] });
  assert.deepEqual(holders(TCP_SFU, 7881), { v4: ['*'], v6: [] });
  assert.deepEqual(holders(TCP_SFU, 8080), { v4: ['127.0.0.1'], v6: [] }, 'IPv4, записанный как IPv6');
  assert.deepEqual(holders('UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*\nUNCONN 0 0 [fe80::1]%eth0:53 [::]:*\n', 53),
    { v4: ['127.0.0.53'], v6: ['fe80::1'] }, 'имя интерфейса — не часть адреса');
  assert.deepEqual(holders('', 7882), { v4: [], v6: [] });
});

test('первый порт медиа — из числа и из диапазона', () => {
  assert.equal(firstPort(7882), 7882);
  assert.equal(firstPort('7882-7897'), 7882);
  assert.equal(firstPort('7882'), 7882);
  for (const bad of [undefined, null, '', 'many', 0, 70000, '7882-', {}]) assert.equal(firstPort(bad), null, String(bad));
});

test('сокет медиа только на адресе узла — PASS; IPv6 назван, но исхода не решает', () => {
  const one = check(UDP_ONE);
  assert.equal(one.status, 'pass', one.line);
  assert.match(one.line, /^PASS: .*192\.0\.2\.10:7882.*2001:db8::2/);
  const without = check(UDP_ONE.replace(/^.*2001:db8.*\n/gm, ''));
  assert.equal(without.status, 'pass', without.line);
});

test('сокеты и на мостах Docker — FAIL, лишние адреса названы, свой среди них не назван лишним', () => {
  const every = check(UDP_EVERY);
  assert.equal(every.status, 'fail');
  // Порт может держать и другая программа — строка не утверждает, что это SFU.
  assert.match(every.line, /^FAIL: на порту медиа 7882 слушают и другие адреса: 10\.231\.0\.1, 172\.17\.0\.1, 172\.18\.0\.1 /);
  // Своего сокета нет вовсе, есть только мост; сокет «на всех адресах» — тоже не адрес узла.
  assert.equal(check(UDP_EVERY.replace(/^.*192\.0\.2\.10.*\n/gm, '')).status, 'fail');
  assert.equal(check('UNCONN 0 0 0.0.0.0:7882 0.0.0.0:*\n').status, 'fail');
  assert.equal(check('UNCONN 0 0 *:7882 *:*\n').status, 'fail');
});

test('SFU работает, а сокета на адресе узла нет — FAIL, даже если есть IPv6; названы обе причины', () => {
  for (const udp of [UDP_NONE, UDP_ONE.replace(/^.*192\.0\.2\.10.*\n/gm, '')]) {
    const none = check(udp);
    assert.equal(none.status, 'fail');
    assert.match(none.line, /^FAIL: у SFU нет сокета медиа на собственном адресе 192\.0\.2\.10:7882/);
    assert.match(none.line, /NAT «один к одному»/);
    assert.match(none.line, /появился после запуска SFU.*перезапустить/);
  }
});

test('SFU на машине не работает — «не знаю» со своей отметкой и следующим шагом, даже если порт медиа держит кто-то ещё', () => {
  for (const udp of [UDP_NONE, UDP_ONE]) {
    const absent = check(udp, TCP_NONE);
    assert.equal(absent.status, 'skip', absent.line);
    assert.equal(absent.cause, 'no-sfu');
    assert.match(absent.line, /^SKIP \(no-sfu\): .*7881.*docker compose logs livekit/);
  }
});

/**
 * Запуск командой, как после выкатки: подставной `ss` отдаёт снятый вывод, `PATH` — только он. `startsAfter` — столько
 * первых вопросов к `ss` SFU ещё не слушает ничего.
 */
async function command({ udp = UDP_ONE, tcp = TCP_SFU, config, ss = true, code = 0, startsAfter = 0, args = [] }) {
  const directory = await mkdtemp(join(tmpdir(), 'cord-sockets-'));
  try {
    await mkdir(join(directory, 'bin'));
    await mkdir(join(directory, 'infra/generated'), { recursive: true });
    if (ss)
      await writeFile(join(directory, 'bin/ss'), `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(join(directory, 'calls'))}, '.');
const early = readFileSync(${JSON.stringify(join(directory, 'calls'))}, 'utf8').length <= ${startsAfter};
const out = (early ? ${JSON.stringify({ '-H -lun': UDP_NONE, '-H -ltn': TCP_NONE })}
  : ${JSON.stringify({ '-H -lun': udp, '-H -ltn': tcp })})[process.argv.slice(2).join(' ')];
if (out === undefined || ${code}) { console.error('ss: сбой'); process.exit(${code || 1}); }
process.stdout.write(out);
`, { mode: 0o755 });
    if (config !== undefined) await writeFile(join(directory, 'infra/generated/livekit.json'), config, { mode: 0o600 });
    const script = fileURLToPath(new URL('./sfu-sockets.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8', env: { PATH: join(directory, 'bin') } });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    await rm(directory, { recursive: true });
  }
}

const SECRET = 'c0rd-test-secret-that-must-never-be-printed';
const CONFIG = JSON.stringify(createLivekit({
  ip: '192.0.2.10', udpPorts: 16, turn: 'turn.example.test', key: 'APItestkey', secret: SECRET, metricsPassword: SECRET,
  redis: { address: '127.0.0.1:6379', password: SECRET }, maxParticipants: 30, webhookUrl: 'http://127.0.0.1:8090/internal/livekit',
}), null, 2);

test('команда: одна строка и код выхода — 0 PASS, 1 FAIL, 2 «не знаю»; из конфигурации с ключами — только адрес и порт', async () => {
  const cases = [
    [{ config: CONFIG }, 0, /^PASS: /],
    [{ config: CONFIG, udp: UDP_EVERY }, 1, /^FAIL: .*172\.18\.0\.1/],
    [{ config: CONFIG, udp: UDP_NONE }, 1, /^FAIL: у SFU нет сокета/],
    [{ config: CONFIG, udp: UDP_NONE, tcp: TCP_NONE }, 2, /^SKIP \(no-sfu\): /],
    // `ss` нет (не Linux) или она упала — сокеты не прочитать.
    [{ config: CONFIG, ss: false }, 2, /^SKIP \(no-ss\): .*\bss\b/],
    [{ config: CONFIG, code: 3 }, 2, /^SKIP \(no-ss\): .*\bss\b.*3/],
    // Конфигурации нет: SFU работает — сверить не с чем; не работает — это важнее, и сказано это.
    [{}, 2, /^SKIP \(no-config\): .*infra\/generated\/livekit\.json.*ENOENT/],
    [{ udp: UDP_NONE, tcp: TCP_NONE }, 2, /^SKIP \(no-sfu\): /],
    // Испорченный файл: Node в тексте ошибки разбора цитирует его начало, а там может быть ключ.
    [{ config: `${SECRET}` }, 2, /^SKIP \(no-config\): .*infra\/generated\/livekit\.json/],
    [{ config: `{"keys":{"k":"${SECRET}"},"rtc":{}}` }, 2, /^SKIP \(no-config\): .*rtc\.node_ip/],
    [{ config: 'null' }, 2, /^SKIP \(no-config\): .*rtc\.node_ip/],
  ];
  for (const [options, status, line] of cases) {
    const run = await command(options);
    assert.match(run.output, line);
    assert.equal(run.status, status, run.output);
    assert.match(run.output, /^[^\n]+\n$/, 'ровно одна строка');
    for (const secret of [SECRET, SECRET.slice(0, 8), 'APItestkey', 'turn.example.test'])
      assert.equal(run.output.includes(secret), false, `в выводе «${secret}»`);
  }
});

test('SFU открыл сокеты между двумя вопросами к ss — «не знаю», а не ложный FAIL: TCP спрошен раньше UDP', async () => {
  const run = await command({ config: CONFIG, startsAfter: 1 });
  assert.match(run.output, /^SKIP \(no-sfu\): /);
  assert.equal(run.status, 2);
});

test('порт TCP — из конфигурации: по нему и видно, работает ли SFU', async () => {
  const rtc = JSON.parse(CONFIG);
  const config = JSON.stringify({ ...rtc, rtc: { ...rtc.rtc, tcp_port: 7991 } });
  const moved = TCP_SFU.replace('*:7881', '*:7991');
  assert.equal((await command({ config, tcp: moved })).status, 0);
  assert.match((await command({ config, tcp: moved, udp: UDP_NONE })).output, /^FAIL: у SFU нет сокета/);
  assert.match((await command({ config })).output, /^SKIP \(no-sfu\): .*7991/, 'на 7881 — не этот SFU');
});

test('--wait: ждёт SFU, пока тот поднимается, но не дольше названного; остальных причин не ждёт', async () => {
  const rises = await command({ config: CONFIG, startsAfter: 4, args: ['--wait=20'] });
  assert.match(rises.output, /^PASS: [^\n]+\n$/);
  const late = await command({ config: CONFIG, startsAfter: 4 });
  assert.match(late.output, /^SKIP \(no-sfu\): /, 'без --wait — один вопрос');
  const never = await command({ config: CONFIG, tcp: TCP_NONE, udp: UDP_NONE, args: ['--wait=1'] });
  assert.equal(never.status, 2, never.output);
  const started = Date.now();
  assert.equal((await command({ config: CONFIG, ss: false, args: ['--wait=20'] })).status, 2);
  assert.ok(Date.now() - started < 10_000, 'без ss ждать нечего');
});
