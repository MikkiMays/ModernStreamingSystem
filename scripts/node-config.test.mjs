import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sfuMemoryEnv } from './livekit-config.mjs';

const script = fileURLToPath(new URL('./node-config.mjs', import.meta.url));
const readEnv = async (file) =>
  Object.fromEntries((await readFile(file, 'utf8')).trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));

const ENV = `DEPLOY_MODE=strict
APP_HOST=app.example.test
RTC_HOST=rtc.example.test
TURN_HOST=turn.example.test
PUBLIC_IP=192.0.2.1
PUBLIC_URL=https://app.example.test
LIVEKIT_URL=wss://app.example.test
LIVEKIT_INTERNAL_URL=http://127.0.0.1:7880
LIVEKIT_API_KEY=APIkey000000000000
LIVEKIT_API_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
INTERNAL_SECRET=fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210
LIVEKIT_METRICS_PASSWORD=metricspw
COMPOSE_PROFILES=monitoring
`;

test('a media node gets its own files, the registry, the control backbone and no secret in the output', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    const first = run('--node=hel', '--ip=203.0.113.7', '--app=hel.example.test', '--rtc=rtc-hel.example.test', '--turn=turn-hel.example.test', '--title-ru=Хельсинки', '--title-en=Helsinki', '--country=fi', '--sfu-memory-mb=2048', '--uplink-mbps=500', '--cores=2', '--ssh=root@203.0.113.7', '--ssh-key=/root/.ssh/k');
    assert.equal(first.status, 0, first.stderr);
    assert.ok(!first.stdout.includes('0123456789abcdef'), 'secret leaked to stdout');

    const registry = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'));
    assert.equal(registry.format, 'cord.nodes/1');
    const [control, hel] = registry.nodes;
    assert.equal(control.id, 'fra');
    assert.equal(control.control, true);
    assert.equal(control.rtcUrl, 'wss://app.example.test');
    assert.equal(control.stun, 'stun:turn.example.test:3478');
    // Ёмкость и флаг (R200): узел управления — из .env и машины, медиаузел — из флагов.
    assert.equal(control.country, 'DE');
    assert.equal(control.uplinkMbps, 1000);
    assert.ok(control.cores >= 1);
    assert.equal(control.loadUrl, 'http://127.0.0.1:9100/metrics');
    // Память SFU (Р-135): у узла управления — его собственный /metrics LiveKit, предел контейнера 1 ГиБ.
    assert.equal(control.sfuMetricsUrl, 'http://127.0.0.1:6789/metrics');
    assert.equal(control.sfuMemoryMb, 1024);
    // Предела числа встреч нет ни у одного узла (R228).
    assert.equal(control.maxRooms, undefined);
    assert.equal(hel.country, 'FI');
    assert.equal(hel.uplinkMbps, 500);
    assert.equal(hel.cores, 2);
    assert.equal(hel.loadUrl, 'http://127.0.0.1:21002/metrics');
    assert.equal(hel.sfuMetricsUrl, 'http://127.0.0.1:21001/metrics');
    assert.equal(hel.sfuMemoryMb, 2048);
    assert.deepEqual(hel.title, { ru: 'Хельсинки', en: 'Helsinki' });
    assert.equal(hel.index, 1);
    assert.equal(hel.rtcUrl, 'wss://rtc-hel.example.test');
    assert.equal(hel.probeUrl, 'https://hel.example.test');
    assert.equal(hel.stun, 'stun:turn-hel.example.test:3478');
    assert.equal(hel.internalUrl, 'http://127.0.0.1:21000');
    assert.equal(hel.maxRooms, undefined);
    assert.equal(hel.enabled, true);
    assert.equal(hel.ssh, 'root@203.0.113.7');

    const dir = join(directory, 'infra/generated/nodes/hel');
    const env = Object.fromEntries((await readFile(join(dir, 'node.env'), 'utf8')).trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    assert.equal(env.NODE_ID, 'hel');
    assert.equal(env.CONTROL_IP, '192.0.2.1');
    assert.equal(env.APP_HOST, 'hel.example.test');
    assert.equal(env.PUBLIC_URL, 'https://app.example.test');
    assert.equal(env.CORE_AUTH_UPSTREAM, '127.0.0.1:18080');
    assert.equal(env.LIVEKIT_API_SECRET, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    assert.equal((await stat(join(dir, 'node.env'))).mode & 0o777, 0o600);
    // Предел памяти SFU доходит до контейнера узла (05.12.2026): `compose.node.yaml` читает его из `.env` узла.
    assert.equal(env.SFU_MEMORY, '2048m');
    assert.equal(env.SFU_GOMEMLIMIT, '1843MiB');

    const livekit = JSON.parse(await readFile(join(dir, 'livekit.json'), 'utf8'));
    assert.equal(livekit.rtc.node_ip, '203.0.113.7');
    assert.equal(livekit.redis, undefined, 'a media node has no Redis');
    assert.equal(livekit.turn.domain, 'turn-hel.example.test');
    assert.equal(livekit.turn.external_tls, true);
    assert.deepEqual(livekit.webhook.urls, ['http://127.0.0.1:18090/internal/livekit']);
    assert.equal(livekit.prometheus.password, 'metricspw');
    // Порты медиа SFU — по ядрам узла (`--cores=2`, как у msk): два UDP-мультиплексора.
    assert.equal(livekit.rtc.udp_port, '7882-7883');
    assert.match(first.stdout, /ufw allow 7882:7883\/udp/);
    assert.ok(livekit.turn.deny_peer_cidrs || livekit.turn.allow_peer_cidrs, 'relay guard present');

    const edge = JSON.parse(await readFile(join(dir, 'edge.json'), 'utf8'));
    assert.deepEqual(edge.apps.tls.certificates.automate.sort(), ['hel.example.test', 'rtc-hel.example.test', 'turn-hel.example.test']);
    const backbone = JSON.parse(await readFile(join(dir, 'backbone.json'), 'utf8'));
    assert.equal(backbone.apps.layer4.servers['core-fra'].routes[0].handle[0].upstreams[0].dial[0], '192.0.2.1:7443');

    for (const file of ['ca.crt', 'node.crt', 'node.key']) await stat(join(dir, 'pki', file));
    assert.equal((await stat(join(dir, 'pki/node.key'))).mode & 0o777, 0o600);
    const san = spawnSync('openssl', ['x509', '-in', join(dir, 'pki/node.crt'), '-noout', '-ext', 'subjectAltName,extendedKeyUsage'], { encoding: 'utf8' }).stdout;
    assert.match(san, /DNS:hel\.cord, DNS:\*\.hel\.cord/);
    assert.match(san, /TLS Web Server Authentication, TLS Web Client Authentication/);
    const verify = spawnSync('openssl', ['verify', '-CAfile', join(dir, 'pki/ca.crt'), join(dir, 'pki/node.crt')], { encoding: 'utf8' });
    assert.equal(verify.status, 0, verify.stderr);

    const controlBackbone = JSON.parse(await readFile(join(directory, 'infra/generated/backbone.json'), 'utf8'));
    assert.equal(controlBackbone.apps.layer4.servers['livekit-hel'].listen[0], '127.0.0.1:21000');
    const targets = JSON.parse(await readFile(join(directory, 'infra/generated/scrape-nodes/hel.json'), 'utf8'));
    assert.deepEqual(targets.find((t) => t.labels.role === 'livekit'), { targets: ['127.0.0.1:21001'], labels: { node: 'hel', role: 'livekit' } });
    await stat(join(directory, 'infra/generated/backbone-pki/node.key'));
    await stat(join(directory, '.local/backbone/ca.key'));
    assert.ok(!(await readFile(join(directory, '.env'), 'utf8')).includes('CSP_NODES'), '.env untouched without --write-env');

    // Второй узел получает следующий номер и свои порты; первый не трогается.
    const second = run('--node=msk', '--ip=198.51.100.9', '--mode=ip');
    assert.equal(second.status, 0, second.stderr);
    const again = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'));
    assert.equal(again.nodes.length, 3);
    const msk = again.nodes.find((n) => n.id === 'msk');
    assert.equal(msk.index, 2);
    assert.equal(msk.rtcUrl, 'wss://198.51.100.9');
    assert.equal(msk.stun, 'stun:198.51.100.9:3478');
    assert.equal(msk.country, undefined, 'no country until the operator names one');
    assert.equal(msk.uplinkMbps, 1000, 'default uplink');
    assert.equal(msk.loadUrl, 'http://127.0.0.1:22002/metrics');
    assert.equal(msk.sfuMemoryMb, 1024, 'default SFU memory limit');
    const mskEnv = await readEnv(join(directory, 'infra/generated/nodes/msk/node.env'));
    assert.equal(mskEnv.SFU_MEMORY, '1024m');
    assert.equal(mskEnv.SFU_GOMEMLIMIT, '921MiB');
    // Новый предел флагом при перевыпуске — и в реестре, и в настройках узла.
    const grown = run('--node=hel', '--refresh', '--sfu-memory-mb=4096');
    assert.equal(grown.status, 0, grown.stderr);
    const helEnv = await readEnv(join(dir, 'node.env'));
    assert.equal(helEnv.SFU_MEMORY, '4096m');
    assert.equal(helEnv.SFU_GOMEMLIMIT, '3686MiB');
    assert.equal(again.nodes.find((n) => n.id === 'hel').internalUrl, 'http://127.0.0.1:21000');
    await stat(join(directory, 'infra/generated/nodes/msk/tls/turn.crt'));
    const mskLivekit = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/msk/livekit.json'), 'utf8'));
    assert.equal(mskLivekit.turn.tls_port, undefined, 'ip mode has no TURN/TLS');

    // Дренаж — флаг в реестре, остальное воспроизводится как было.
    const drain = run('--node=hel', '--refresh', '--enabled=false');
    assert.equal(drain.status, 0, drain.stderr);
    const drained = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'));
    assert.equal(drained.nodes.find((n) => n.id === 'hel').enabled, false);
    assert.equal(drained.nodes.find((n) => n.id === 'hel').rtcUrl, 'wss://rtc-hel.example.test');
    assert.equal(drained.nodes.find((n) => n.id === 'hel').country, 'FI', 'refresh keeps the country');
    assert.equal(drained.nodes.find((n) => n.id === 'hel').uplinkMbps, 500);

    // Сертификат узла при перевыпуске без --renew не меняется.
    const before = await readFile(join(dir, 'pki/node.crt'), 'utf8');
    assert.equal(run('--node=hel', '--refresh').status, 0);
    assert.equal(await readFile(join(dir, 'pki/node.crt'), 'utf8'), before);

    // --write-env дописывает ровно три ключа и профиль.
    const written = run('--write-env');
    assert.equal(written.status, 0, written.stderr);
    const envText = await readFile(join(directory, '.env'), 'utf8');
    assert.match(envText, /^NODE_ID=fra$/m);
    assert.match(envText, /^CSP_NODES=https:\/\/hel\.example\.test wss:\/\/rtc-hel\.example\.test https:\/\/rtc-hel\.example\.test https:\/\/198\.51\.100\.9 wss:\/\/198\.51\.100\.9 https:\/\/198\.51\.100\.9$/m);
    assert.match(envText, /^COMPOSE_PROFILES=monitoring,nodes$/m);
    assert.match(envText, /^LIVEKIT_API_SECRET=0123456789abcdef/m);

    // Ошибки называются словами.
    assert.match(run('--node=Hel', '--ip=1.2.3.4', '--mode=ip').stderr, /Node id/);
    assert.match(run('--node=fra', '--ip=1.2.3.4', '--mode=ip').stderr, /control node/);
    assert.match(run('--node=new', '--ip=1.2.3.4').stderr, /--mode=ip/);
    assert.match(run('--node=hel', '--refresh', '--country=Finland').stderr, /ISO 3166/);
    assert.match(run('--node=hel', '--refresh', '--uplink-mbps=fast').stderr, /positive integer/);
    // Предел числа встреч убран (R228, Р-135): флаг — ошибка словами, а не тихий пропуск.
    assert.match(run('--node=hel', '--refresh', '--max-rooms=4').stderr, /--max-rooms is gone/);
    assert.match(run('--control-max-rooms=12').stderr, /--control-max-rooms is gone/);
    // Страна узла управления — флагом без --node.
    assert.equal(run('--country=nl').status, 0);
    assert.equal(JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8')).nodes[0].country, 'NL');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// `--sfu-memory-mb` менял только оценку в реестре, а контейнер оставался с 1 ГБ (OOM 29.10.2026; 05.12.2026).
test('the SFU memory limit becomes the container limit and a Go limit at 90 %', () => {
  assert.deepEqual(sfuMemoryEnv(4096), { SFU_MEMORY: '4096m', SFU_GOMEMLIMIT: '3686MiB' });
  assert.deepEqual(sfuMemoryEnv(1024), { SFU_MEMORY: '1024m', SFU_GOMEMLIMIT: '921MiB' });
  // Предел не задан — ни одной строки: действуют значения по умолчанию `compose.node.yaml`.
  assert.deepEqual(sfuMemoryEnv(undefined), {});
  assert.deepEqual(sfuMemoryEnv(null), {});
});

test('a node on a machine with someone else\'s site passes that site\'s TLS through by SNI and remembers it on --refresh', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    const edgeRoutes = async () =>
      JSON.parse(await readFile(join(directory, 'infra/generated/nodes/msk/edge.json'), 'utf8')).apps.layer4.servers.main.routes;
    const first = run('--node=msk', '--ip=203.0.113.9', '--app=msk.example.test', '--rtc=rtc-msk.example.test', '--turn=turn-msk.example.test',
      '--legacy-hosts=site.example.test,www.site.example.test', '--legacy-tls-port=8443');
    assert.equal(first.status, 0, first.stderr);
    const passthrough = (await edgeRoutes()).at(-1);
    assert.deepEqual(passthrough.match, [{ tls: { sni: ['site.example.test', 'www.site.example.test'] } }]);
    // Без вскрытия TLS: один прокси на локальный порт сайта.
    assert.deepEqual(passthrough.handle, [{ handler: 'proxy', upstreams: [{ dial: ['127.0.0.1:8443'] }] }]);
    const registry = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'));
    assert.deepEqual(registry.nodes.find((n) => n.id === 'msk').legacyHosts, ['site.example.test', 'www.site.example.test']);

    const again = run('--node=msk', '--refresh');
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual((await edgeRoutes()).at(-1).match, passthrough.match);

    const dropped = run('--node=msk', '--refresh', '--legacy-hosts=');
    assert.equal(dropped.status, 0, dropped.stderr);
    assert.ok((await edgeRoutes()).every((r) => r.handle.length === 2), 'no passthrough left');
    const after = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'));
    assert.equal(after.nodes.find((n) => n.id === 'msk').legacyHosts, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an old registry loses maxRooms on any run, and without a metrics password there is no SFU metrics address', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    // Заодно установка со своим портом крюков (05.12.2026): магистраль A отдаёт узлам именно его.
    await writeFile(join(directory, '.env'), ENV.replace(/^LIVEKIT_METRICS_PASSWORD=.*\n/m, '') + 'HOOKS_PORT=18090\n', { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    assert.equal(run('--node=hel', '--ip=203.0.113.7', '--mode=ip').status, 0);
    const file = join(directory, 'infra/generated/nodes/registry.json');
    const before = JSON.parse(await readFile(file, 'utf8'));
    // Так реестр выглядел на продукте до R228: maxRooms 12 / 4.
    before.nodes[0].maxRooms = 12;
    before.nodes[1].maxRooms = 4;
    await writeFile(file, JSON.stringify(before, null, 2));
    const refreshed = run('--node=hel', '--refresh');
    assert.equal(refreshed.status, 0, refreshed.stderr);
    const after = JSON.parse(await readFile(file, 'utf8'));
    for (const node of after.nodes) {
      assert.equal(node.maxRooms, undefined, node.id);
      assert.equal(node.sfuMetricsUrl, undefined, `${node.id}: SFU metrics are closed without a password`);
    }
    assert.ok(refreshed.stdout.includes('SFU 1024 MiB'));
    const backbone = JSON.parse(await readFile(join(directory, 'infra/generated/backbone.json'), 'utf8'));
    const hooks = backbone.apps.layer4.servers.backbone.routes.find((r) => r.match[0].tls.sni[0] === 'hooks.fra.cord');
    assert.deepEqual(hooks.handle[1].upstreams[0].dial, ['127.0.0.1:18090']);
    const livekit = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/hel/livekit.json'), 'utf8'));
    // Тридцать людей ядра (R228) и четыре места ботам.
    assert.equal(livekit.room.max_participants, 34);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Неверный `HOOKS_PORT` проверяется до записи файлов (05.12.2026): иначе файлы нового узла оставались без
// записи в реестре — магистраль A строится последней.
test('a bad HOOKS_PORT stops the run before any file is written', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    await writeFile(join(directory, '.env'), ENV + 'HOOKS_PORT=port\n', { mode: 0o600 });
    const fresh = run('--node=hel', '--ip=203.0.113.7', '--mode=ip');
    assert.notEqual(fresh.status, 0);
    assert.match(fresh.stderr, /HOOKS_PORT/);
    await assert.rejects(access(join(directory, 'infra')), 'nothing written');
    await assert.rejects(access(join(directory, '.local')), 'no CA issued');

    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    assert.equal(run('--node=hel', '--ip=203.0.113.7', '--mode=ip').status, 0);
    const file = join(directory, 'infra/generated/nodes/registry.json');
    const before = await readFile(file, 'utf8');
    await writeFile(join(directory, '.env'), ENV + 'HOOKS_PORT="18090\n', { mode: 0o600 });
    const broken = run('--node=msk', '--ip=198.51.100.9', '--mode=ip');
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /HOOKS_PORT/);
    assert.equal(await readFile(file, 'utf8'), before, 'registry untouched');
    await assert.rejects(access(join(directory, 'infra/generated/nodes/msk')), 'no files of the new node');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a quoted HOOKS_PORT with a Windows line end reaches the control backbone', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV + 'HOOKS_PORT="18090"\r\n', { mode: 0o600 });
    const done = spawnSync(process.execPath, [script, '--node=hel', '--ip=203.0.113.7', '--mode=ip'], { cwd: directory, encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
    const backbone = JSON.parse(await readFile(join(directory, 'infra/generated/backbone.json'), 'utf8'));
    const hooks = backbone.apps.layer4.servers.backbone.routes.find((r) => r.match[0].tls.sni[0] === 'hooks.fra.cord');
    assert.deepEqual(hooks.handle[1].upstreams[0].dial, ['127.0.0.1:18090']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('порты медиа SFU узла — по его ядрам; --sfu-udp-ports переопределяет, помнится и снимается пустым', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    const udp = async () =>
      JSON.parse(await readFile(join(directory, 'infra/generated/nodes/msk/livekit.json'), 'utf8')).rtc.udp_port;
    const entry = async () =>
      JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8')).nodes.find((n) => n.id === 'msk');
    // Ядра неизвестны — прежний один порт числом.
    const first = run('--node=msk', '--ip=203.0.113.9', '--mode=ip');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(await udp(), 7882);
    assert.match(first.stdout, /ufw allow 7882\/udp/);
    assert.equal(run('--node=msk', '--refresh', '--cores=2').status, 0);
    assert.equal(await udp(), '7882-7883');
    assert.equal(run('--node=msk', '--refresh', '--cores=64').status, 0);
    assert.equal(await udp(), '7882-7897');

    // Явное число: 1 — прежнее поведение; запоминается в реестре и переживает --refresh.
    const pinned = run('--node=msk', '--refresh', '--sfu-udp-ports=1');
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(await udp(), 7882);
    assert.equal((await entry()).sfuUdpPorts, 1);
    assert.equal(run('--node=msk', '--refresh').status, 0);
    assert.equal(await udp(), 7882);
    // Пустое значение снимает закрепление — снова по ядрам.
    assert.equal(run('--node=msk', '--refresh', '--sfu-udp-ports=').status, 0);
    assert.equal((await entry()).sfuUdpPorts, undefined);
    assert.equal(await udp(), '7882-7897');

    const bad = run('--node=msk', '--refresh', '--sfu-udp-ports=17');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--sfu-udp-ports/);
    assert.equal(await udp(), '7882-7897');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Р-182: сокеты медиа SFU узла — на его собственном адресе и нигде больше; список — тот же, что у узла управления.
test('SFU узла слушает медиа на одном IPv4 — адресе узла; адрес не IPv4 — отказ до записи файлов', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    const rtc = async () => JSON.parse(await readFile(join(directory, 'infra/generated/nodes/hel/livekit.json'), 'utf8')).rtc;
    const refused = run('--node=hel', '--ip=2001:db8::7', '--mode=ip');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /--ip must be an IPv4 address/);
    await assert.rejects(access(join(directory, 'infra')), 'nothing written');
    await assert.rejects(access(join(directory, '.local')), 'no CA issued');

    const first = run('--node=hel', '--ip=203.0.113.7', '--app=hel.example.test', '--rtc=rtc-hel.example.test', '--turn=turn-hel.example.test');
    assert.equal(first.status, 0, first.stderr);
    // Адрес узла, а не узла управления (`PUBLIC_IP` из `.env`), и ровно один ключ — без `excludes` и `interfaces`.
    assert.deepEqual((await rtc()).ips, { includes: ['203.0.113.7/32', '2000::/3'] });
    assert.equal('interfaces' in (await rtc()), false);

    const moved = run('--node=hel', '--refresh', '--ip=203.0.113.8');
    assert.equal(moved.status, 0, moved.stderr);
    assert.deepEqual((await rtc()).ips, { includes: ['203.0.113.8/32', '2000::/3'] });
    const bad = run('--node=hel', '--refresh', '--ip=2001:db8::7');
    assert.notEqual(bad.status, 0);
    assert.equal((await rtc()).node_ip, '203.0.113.8', 'the previous files stay');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('--ip узла: петля и 0.0.0.0 — отказ до записи файлов, адрес своей сети — нет', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, '--node=hel', ...args], { cwd: directory, encoding: 'utf8' });
    const rtc = async () => JSON.parse(await readFile(join(directory, 'infra/generated/nodes/hel/livekit.json'), 'utf8')).rtc;
    for (const ip of ['127.0.0.1', '127.255.255.254', '0.0.0.0']) {
      const refused = run(`--ip=${ip}`, '--mode=ip');
      assert.notEqual(refused.status, 0, ip);
      assert.match(refused.stderr, /--ip must not be [\d.]+\b.*no participant could reach it/);
      await assert.rejects(access(join(directory, 'infra')), `${ip}: nothing written`);
      await assert.rejects(access(join(directory, '.local')), `${ip}: no CA issued`);
    }
    const first = run('--ip=10.0.0.5', '--mode=ip');
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual((await rtc()).ips.includes, ['10.0.0.5/32', '2000::/3']);
    assert.match(run('--refresh', '--ip=127.0.0.1').stderr, /--ip must not be 127\.0\.0\.1/);
    assert.equal((await rtc()).node_ip, '10.0.0.5', 'the previous files stay');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// «Удалить узел» пульта (`node-config.mjs --node=<id> --remove`) ничего не удалял: флага не было, и запуск молча
// перевыпускал файлы узла (найдено при переносе пульта, 06.12.2026).
test('--remove takes the node out of the registry, the backbone and the metrics targets; the control node stays', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    assert.equal(run('--node=hel', '--ip=203.0.113.7', '--mode=ip').status, 0);
    assert.equal(run('--node=msk', '--ip=203.0.113.8', '--mode=ip').status, 0);
    const targets = join(directory, 'infra/generated/scrape-nodes/hel.json');
    await access(targets);

    const removed = run('--node=hel', '--remove');
    assert.equal(removed.status, 0, removed.stderr);
    const registry = JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'));
    assert.deepEqual(registry.nodes.map((n) => n.id), ['fra', 'msk']);
    await assert.rejects(access(targets));
    const backbone = await readFile(join(directory, 'infra/generated/backbone.json'), 'utf8');
    assert.ok(!backbone.includes('hel.'), 'the backbone still routes to the removed node');
    assert.ok(backbone.includes('msk.'));
    assert.match(removed.stdout, /removed hel/);

    const again = run('--node=hel', '--remove');
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /hel is not in/);
    const control = run('--node=fra', '--remove');
    assert.notEqual(control.status, 0);
    assert.match(control.stderr, /control node/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Российский вход (docs/architecture/russian-entry-msk.md §5–6): edge узла пропускает TLS имени продукта по SNI, не
// вскрывая, на порт входа ядра с PROXY v2. Помнится в реестре и переживает --refresh; пустое значение снимает вход.
test('a node passes the product name through to the core entry port with PROXY v2 and remembers it on --refresh', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    await writeFile(join(directory, '.env'), ENV, { mode: 0o600 });
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    const edge = async () => JSON.parse(await readFile(join(directory, 'infra/generated/nodes/msk/edge.json'), 'utf8'));
    const entry = async () =>
      JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8')).nodes.find((n) => n.id === 'msk');
    const route = {
      match: [{ tls: { sni: ['cord.example.test'] } }],
      handle: [{ handler: 'proxy', proxy_protocol: 'v2', upstreams: [{ dial: ['192.0.2.9:8444'] }] }],
    };
    const first = run('--node=msk', '--ip=203.0.113.9', '--app=msk.example.test', '--rtc=rtc-msk.example.test', '--turn=turn-msk.example.test',
      '--legacy-hosts=site.example.test', '--entry-hosts=cord.example.test', '--entry-upstream=192.0.2.9:8444');
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual((await entry()).entryHosts, ['cord.example.test']);
    assert.equal((await entry()).entryUpstream, '192.0.2.9:8444');
    // После своих имён и перед чужим сайтом; сертификата на имя продукта у узла нет.
    assert.deepEqual((await edge()).apps.layer4.servers.main.routes.at(-2), route);
    assert.deepEqual((await edge()).apps.tls.certificates.automate.sort(), ['msk.example.test', 'rtc-msk.example.test', 'turn-msk.example.test']);

    const again = run('--node=msk', '--refresh');
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual((await edge()).apps.layer4.servers.main.routes.at(-2), route);
    assert.equal((await entry()).entryUpstream, '192.0.2.9:8444');

    // Негодное значение — отказ словами, реестр и файлы узла прежние.
    const before = await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8');
    const bad = run('--node=msk', '--refresh', '--entry-upstream=core.example.test:8444');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--entry-upstream/);
    assert.equal(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8'), before, 'registry untouched');
    assert.deepEqual((await edge()).apps.layer4.servers.main.routes.at(-2), route);

    const dropped = run('--node=msk', '--refresh', '--entry-hosts=');
    assert.equal(dropped.status, 0, dropped.stderr);
    assert.equal((await entry()).entryHosts, undefined);
    assert.equal((await entry()).entryUpstream, undefined);
    const routes = (await edge()).apps.layer4.servers.main.routes;
    assert.ok(routes.every((r) => !r.match[0].tls.sni.includes('cord.example.test')), 'no entry route left');
    assert.deepEqual(routes.at(-1).match, [{ tls: { sni: ['site.example.test'] } }], 'the site passthrough stays');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Замер узла управления — по прямому имени (docs/architecture/russian-entry-msk.md §5): россиян гео отправляет на имя
// продукта через вход `msk`, и оборот «до ядра» по `PUBLIC_URL` включал бы крюк через Москву — встречи европейцев
// уезжали бы на `msk`. Поэтому в `strict` клиент меряет путь по `https://<RTC_HOST>` — его шлюз отвечает на
// `/api/v1/ping` сам; в `simple` и `ip` (`RTC_HOST` = `APP_HOST`) отдельного имени нет — по-прежнему `PUBLIC_URL`.
test('controlProbeUrlIsTheDirectName: the control node is measured by its direct name, not by the product name', async () => {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'cord-node-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
    const control = async () =>
      JSON.parse(await readFile(join(directory, 'infra/generated/nodes/registry.json'), 'utf8')).nodes.find((n) => n.control);
    const meet = ENV.replace(/^APP_HOST=.*$/m, 'APP_HOST=meet.example.test')
      .replace(/^PUBLIC_URL=.*$/m, 'PUBLIC_URL=https://meet.example.test')
      .replace(/^LIVEKIT_URL=.*$/m, 'LIVEKIT_URL=wss://meet.example.test');

    await writeFile(join(directory, '.env'), meet.replace(/^RTC_HOST=.*$/m, 'RTC_HOST=rtc.example.test'), { mode: 0o600 });
    const strict = run();
    assert.equal(strict.status, 0, strict.stderr);
    assert.equal((await control()).probeUrl, 'https://rtc.example.test');
    // Сигналинг узла управления не меняется: замер — отдельно от подключения SDK.
    assert.equal((await control()).rtcUrl, 'wss://meet.example.test');
    // Медиаузел меряется, как прежде, по своему имени.
    const hel = run('--node=hel', '--ip=203.0.113.7', '--app=hel.example.test', '--rtc=rtc-hel.example.test', '--turn=turn-hel.example.test');
    assert.equal(hel.status, 0, hel.stderr);
    assert.equal((await control()).probeUrl, 'https://rtc.example.test');

    // `simple`: имя одно — замер по адресу продукта; поле пересчитывается при каждом запуске, а не помнится.
    await writeFile(join(directory, '.env'), meet.replace(/^RTC_HOST=.*$/m, 'RTC_HOST=meet.example.test').replace(/^DEPLOY_MODE=.*$/m, 'DEPLOY_MODE=simple'), { mode: 0o600 });
    const simple = run('--node=hel', '--refresh');
    assert.equal(simple.status, 0, simple.stderr);
    assert.equal((await control()).probeUrl, 'https://meet.example.test');

    // `.env` без `RTC_HOST` — тоже адрес продукта.
    await writeFile(join(directory, '.env'), meet.replace(/^RTC_HOST=.*\n/m, ''), { mode: 0o600 });
    const old = run();
    assert.equal(old.status, 0, old.stderr);
    assert.equal((await control()).probeUrl, 'https://meet.example.test');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
