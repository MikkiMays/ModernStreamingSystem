import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Проверка сокетов медиа SFU внутри `smoke.mjs` (Р-182): ядро и шлюз подставные, `ss` — тоже. Сами исходы проверки —
// `sfu-sockets.test.mjs`; здесь — что smoke её зовёт, последней, и верно понимает ответ.
const NODE_IP = '192.0.2.10';
const TCP = 'LISTEN 0 4096 *:7881 *:*\n';
const UDP = `UNCONN 0 0 ${NODE_IP}:7882 0.0.0.0:*\n`;
const BRIDGE = 'UNCONN 0 0 172.17.0.1:7882 0.0.0.0:*\n';
const ANSWERS = {
  '/actuator/health': [200, '{"status":"UP"}'],
  '/api/v1/capabilities': [200, '{"maxParticipants":30}'],
  '/api/v1/services/catalog': [200, '{"services":[{"id":"music"}]}'],
  '/': [200, '<!doctype html><title>Cord</title>'],
  '/rtc': [401, ''],
  '/uploads/11111111-1111-1111-1111-111111111111': [401, ''],
  '/api/v1/t/proof': [204, ''],
  '/internal/facts': [404, ''],
};

/** Ядро и шлюз на одном порту: строка PROXY перед запросом шлюза снимается, на каждый путь — готовый ответ. */
async function core(seen) {
  const server = createServer((socket) => {
    let text = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      text += chunk;
      if (!text.includes('\r\n\r\n')) return;
      const path = text.replace(/^PROXY [^\r]*\r\n/, '').split(' ')[1].split('?')[0];
      seen(path);
      const [status, body] = ANSWERS[path] ?? [500, ''];
      socket.end(`HTTP/1.1 ${status} Test\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/** Один запуск smoke. `startsAfter` — столько первых вопросов к `ss` SFU ещё не слушает; `ss: false` — команды нет. */
async function smoke({ udp = UDP, tcp = TCP, ss = true, config = true, startsAfter = 0, env = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cord-smoke-'));
  const calls = join(directory, 'calls');
  const paths = [];
  const late = [];
  const server = await core((path) => {
    paths.push(path);
    if (existsSync(calls)) late.push(path);
  });
  try {
    const { port } = server.address();
    await mkdir(join(directory, 'bin'));
    await mkdir(join(directory, 'infra/generated'), { recursive: true });
    await writeFile(join(directory, '.env'), `APP_HOST=app.example.test\nRTC_HOST=rtc.example.test\nGATEWAY_PORT=${port}\n`);
    if (config)
      await writeFile(join(directory, 'infra/generated/livekit.json'),
        JSON.stringify({ rtc: { node_ip: NODE_IP, udp_port: '7882-7885', tcp_port: 7881 } }));
    if (ss)
      await writeFile(join(directory, 'bin/ss'), `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(calls)}, '.');
if (readFileSync(${JSON.stringify(calls)}, 'utf8').length > ${startsAfter})
  process.stdout.write(${JSON.stringify({ '-lun': udp, '-ltn': tcp })}[process.argv[3]]);
`, { mode: 0o755 });
    const script = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
    const child = spawn(process.execPath, [script], {
      cwd: directory, env: { PATH: join(directory, 'bin'), SMOKE_CORE_PORT: String(port), ...env },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    const status = await new Promise((resolve) => child.on('close', resolve));
    return { status, output, asked: existsSync(calls), paths, late };
  } finally {
    server.close();
    await rm(directory, { recursive: true });
  }
}

const REST = /^PASS: database\/Redis health/m;

test('smoke сверяет сокеты SFU сам, без настройки, — и после всех остальных проверок', async () => {
  const run = await smoke();
  assert.equal(run.status, 0, run.output);
  assert.equal(run.asked, true, 'ss не спрошена');
  assert.match(run.output, REST);
  assert.match(run.output, /^PASS: SFU слушает медиа только на адресе узла 192\.0\.2\.10:7882/m);
  assert.deepEqual(new Set(run.paths), new Set(Object.keys(ANSWERS)), 'остальные проверки прошли все');
  assert.deepEqual(run.late, [], 'после вопроса о сокетах запросов уже нет');
});

test('smoke: порт медиа и на мосту Docker — провал, но остальные проверки уже прошли и названы', async () => {
  const run = await smoke({ udp: UDP + BRIDGE });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /^FAIL: .*172\.17\.0\.1/m);
  assert.match(run.output, REST);
  assert.ok(run.output.search(REST) < run.output.indexOf('FAIL:'), run.output);
});

test('smoke: SFU ждут 10 с — поднялся за это время — PASS, не поднялся — провал со следующим шагом', async () => {
  const [rises, absent] = await Promise.all([smoke({ startsAfter: 4 }), smoke({ udp: '', tcp: '' })]);
  assert.equal(rises.status, 0, rises.output);
  assert.match(rises.output, /^PASS: SFU слушает/m);
  assert.equal(absent.status, 1, absent.output);
  assert.match(absent.output, /^FAIL: .*7881.*docker compose logs livekit/m);
  assert.match(absent.output, REST);
});

test('smoke: нет команды ss или конфигурации — видимый SKIP, а не провал', async () => {
  for (const [options, line] of [[{ ss: false }, /^SKIP \(no-ss\): /m], [{ config: false }, /^SKIP \(no-config\): /m]]) {
    const run = await smoke(options);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, line);
    assert.match(run.output, REST);
  }
});

test('smoke: SMOKE_SFU_SOCKETS=0 выключает проверку, и об этом сказано', async () => {
  const run = await smoke({ udp: UDP + BRIDGE, env: { SMOKE_SFU_SOCKETS: '0' } });
  assert.equal(run.status, 0, run.output);
  assert.equal(run.asked, false, 'ss спрошена');
  assert.match(run.output, /^SKIP: .*SMOKE_SFU_SOCKETS=0/m);
});
