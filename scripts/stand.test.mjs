import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STAND_SECRETS, checkStand, parseEnv, productEnvForHub, standEnv } from './stand.mjs';

/**
 * Стенд `callcord.ru` на машине пульта (Hetzner, 20.12.2026): `.env` стенда — из прежнего `.env` установки, где до
 * переезда лежали ключи продукта. Ни один ключ, которым выпускаются токены, сессии или входы продукта, на стенде
 * оставаться не должен; ключи машины (пульт, мониторинг, прокси, память) — остаются.
 */

// Прежний `.env` Hetzner: ключи продукта (значения — заглушки) и ключи машины.
const HUB = `DEPLOY_MODE=strict
APP_HOST=de.cord.online
RTC_HOST=rtc-de.cord.online
TURN_HOST=turn-de.cord.online
PUBLIC_IP=192.0.2.10
PUBLIC_URL=https://de.cord.online
LIVEKIT_URL=wss://de.cord.online
SESSION_SECRET=prod-session
INTERNAL_SECRET=prod-internal
DATABASE_PASSWORD=prod-db
REDIS_PASSWORD=prod-redis
LIVEKIT_API_KEY=APIprod
LIVEKIT_API_SECRET=prod-media
LIVEKIT_METRICS_PASSWORD=prod-metrics
ANALYTICS_PROBE_KEY=prod-probe
FLEET_KEY=prod-fleet
ADMIN_PASSWORD=prod-admin
ADMISSION_OPEN=true
ADMIN_HOST=admin.cord.online
GRAFANA_PASSWORD=grafana-of-hub
COMPOSE_PROFILES=admin,monitoring
MONITORING_CORE_ADDR=127.0.0.12
MONITORING_SCRAPE=scrape.hub.yml
HUB_MACHINE=de
FLEET_NODES_DIR=/opt/cord-standby/ru/config/generated/nodes
CINEMA_PROXY_YOUTUBE=http://cord:yt@127.0.0.1:3128
PG_SHARED_BUFFERS=1GB
PG_EFFECTIVE_CACHE_SIZE=4GB
SFU_MEMORY=8192m
SFU_GOMEMLIMIT=7372MiB
CSP_NODES=https://msk.cord.online wss://rtc-msk.cord.online
SUPPORT_TELEGRAM_CHAT_ID=12345
# комментарий владельца
NODE_ID=main
`;

// `.env` продукта из копии резерва (`/opt/cord-standby/ru/config/env`): ядро в Москве.
const PRODUCT = HUB.replace(/^APP_HOST=.*$/m, 'APP_HOST=cord.online')
  .replace(/^PUBLIC_IP=.*$/m, 'PUBLIC_IP=198.51.100.7')
  .replace(/^RTC_HOST=.*$/m, 'RTC_HOST=rtc-msk.cord.online')
  .replace(/^LIVEKIT_METRICS_PASSWORD=.*$/m, 'LIVEKIT_METRICS_PASSWORD=prod-metrics-ru')
  .replace(/^COMPOSE_PROFILES=.*$/m, 'COMPOSE_PROFILES=exporters')
  .replace(/^PG_SHARED_BUFFERS=.*$/m, 'PG_SHARED_BUFFERS=512MB')
  .replace(/^(MONITORING_\w+|HUB_MACHINE|FLEET_NODES_DIR|ADMIN_HOST|GRAFANA_PASSWORD)=.*\n/gm, '')
  .concat('CINEMA_PROXY_SOUNDCLOUD=http://cord:exit@127.0.0.1:3129\n');

let counter = 0;
const rand = (key) => `new-${key.toLowerCase()}-${++counter}`;

test('секреты стенда — новые все: ни одного ключа продукта не остаётся', () => {
  const stand = parseEnv(standEnv(HUB, { productEnv: PRODUCT }, rand));
  const before = parseEnv(HUB);
  assert.equal(STAND_SECRETS.length, 10);
  for (const key of STAND_SECRETS) {
    assert.ok(stand.get(key), `${key} пуст`);
    assert.notEqual(stand.get(key), before.get(key), `${key} остался прежним`);
  }
});

test('ключи машины, пульта и мониторинга — остаются как были', () => {
  const stand = parseEnv(standEnv(HUB, {}, rand));
  for (const key of ['ADMIN_HOST', 'GRAFANA_PASSWORD', 'MONITORING_CORE_ADDR', 'MONITORING_SCRAPE', 'HUB_MACHINE',
    'FLEET_NODES_DIR', 'CINEMA_PROXY_YOUTUBE', 'PG_SHARED_BUFFERS', 'SFU_MEMORY', 'COMPOSE_PROFILES', 'NODE_ID'])
    assert.equal(stand.get(key), parseEnv(HUB).get(key), key);
  assert.match(standEnv(HUB, {}, rand), /^# комментарий владельца$/m);
});

test('стенд: среда, тома, дверь закрыта, пределы для e2e, без узлов и без чата поддержки', () => {
  const stand = parseEnv(standEnv(HUB, {}, rand));
  assert.equal(stand.get('CORD_ENV'), 'dev');
  assert.equal(stand.get('COMPOSE_FILE'), 'compose.yaml:compose.stand.yaml');
  assert.equal(stand.get('ADMISSION_OPEN'), 'true');
  assert.ok(stand.get('ACCESS_PASSWORD'), 'дверь стенда по умолчанию закрыта паролем');
  assert.equal(stand.get('ABUSE_IP_ROOMS_CREATED'), '200 per hour');
  assert.equal(stand.get('ABUSE_IP_OPEN_ROOMS'), '40');
  assert.equal(stand.get('ABUSE_PROFILE_ROOMS_CREATED'), '60 per hour');
  assert.equal(stand.get('CSP_NODES'), '');
  assert.equal(stand.has('SUPPORT_TELEGRAM_CHAT_ID'), false);
});

test('пароль метрик SFU продукта — из копии продукта, без неё — прежний пароль установки', () => {
  assert.equal(parseEnv(standEnv(HUB, { productEnv: PRODUCT }, rand)).get('PRODUCT_LIVEKIT_METRICS_PASSWORD'), 'prod-metrics-ru');
  assert.equal(parseEnv(standEnv(HUB, {}, rand)).get('PRODUCT_LIVEKIT_METRICS_PASSWORD'), 'prod-metrics');
});

test('продукт стендом не становится, а стенд второй раз секреты не вращает', () => {
  assert.throws(() => standEnv(PRODUCT, {}, rand), /cord\.online/);
  const once = standEnv(HUB, {}, rand);
  assert.throws(() => standEnv(once, {}, rand), /уже стенд/);
});

test('проверка стенда: свежий стенд чист; ключ продукта, имя продукта и общие тома — провал с именем', () => {
  const stand = standEnv(HUB, { productEnv: PRODUCT }, rand);
  const all = checkStand(stand, PRODUCT);
  assert.deepEqual(all.filter((c) => !c.ok), []);
  const leaked = stand.replace(/^INTERNAL_SECRET=.*$/m, 'INTERNAL_SECRET=prod-internal');
  assert.deepEqual(checkStand(leaked, PRODUCT).filter((c) => !c.ok).map((c) => c.name), ['ключ INTERNAL_SECRET — не продукта']);
  const named = stand.replace(/^APP_HOST=.*$/m, 'APP_HOST=cord.online');
  assert.ok(checkStand(named, PRODUCT).some((c) => !c.ok && /имя/.test(c.name)));
  const shared = stand.replace(/^COMPOSE_FILE=.*\n/m, '');
  assert.ok(checkStand(shared, PRODUCT).some((c) => !c.ok && /тома/.test(c.name)));
  assert.ok(checkStand(stand, null).some((c) => !c.ok && /копи/.test(c.name)), 'без копии продукта ключи не сверены');
});

test('.env продукта для машины стенда: ключи продукта, адрес и пульт машины, без стенда и мониторинга чужого ядра', () => {
  const stand = standEnv(HUB, { productEnv: PRODUCT }, rand);
  const out = parseEnv(productEnvForHub(PRODUCT, stand));
  for (const key of STAND_SECRETS) assert.equal(out.get(key), parseEnv(PRODUCT).get(key), key);
  assert.equal(out.get('APP_HOST'), 'cord.online');
  assert.equal(out.get('PUBLIC_IP'), '192.0.2.10');
  assert.equal(out.get('ADMIN_HOST'), 'admin.cord.online');
  assert.equal(out.get('GRAFANA_PASSWORD'), 'grafana-of-hub');
  assert.equal(out.get('PG_SHARED_BUFFERS'), '1GB');
  assert.equal(out.get('SFU_MEMORY'), '8192m');
  assert.equal(out.get('COMPOSE_PROFILES'), 'admin,monitoring');
  assert.equal(out.get('CINEMA_PROXY_SOUNDCLOUD'), 'http://cord:exit@127.0.0.1:3129');
  for (const key of ['COMPOSE_FILE', 'CORD_ENV', 'MONITORING_CORE_ADDR', 'MONITORING_SCRAPE', 'HUB_MACHINE',
    'FLEET_NODES_DIR', 'PRODUCT_LIVEKIT_METRICS_PASSWORD', 'ABUSE_IP_ROOMS_CREATED'])
    assert.equal(out.has(key), false, key);
  assert.throws(() => productEnvForHub(HUB, stand), /cord\.online/);
});

test('командная строка: env пишет .env 0600 и пароль двери, значений не печатает; check зовёт провалы', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cord-stand-'));
  const script = fileURLToPath(new URL('./stand.mjs', import.meta.url));
  try {
    await writeFile(join(dir, '.env'), HUB, { mode: 0o600 });
    await writeFile(join(dir, 'product.env'), PRODUCT);
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
    const env = run('env', '--product-env=product.env');
    assert.equal(env.status, 0, env.stderr);
    const text = await readFile(join(dir, '.env'), 'utf8');
    for (const key of [...STAND_SECRETS, 'ACCESS_PASSWORD', 'PRODUCT_LIVEKIT_METRICS_PASSWORD'])
      assert.ok(!env.stdout.includes(parseEnv(text).get(key)), `значение ${key} в выводе`);
    assert.match(env.stdout, /SESSION_SECRET/);
    assert.equal((await stat(join(dir, '.env'))).mode & 0o777, 0o600);
    const door = join(dir, '.local/stand/access-password');
    assert.equal((await stat(door)).mode & 0o777, 0o600);
    assert.equal((await readFile(door, 'utf8')).trim(), parseEnv(text).get('ACCESS_PASSWORD'));
    const check = run('check', '--product-env=product.env');
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /^OK /m);
    await mkdir(join(dir, '.local'), { recursive: true });
    await writeFile(join(dir, '.local/telegram-online.env'), 'TELEGRAM_BOT_TOKEN=x\n');
    const bot = run('check', '--product-env=product.env');
    assert.equal(bot.status, 1);
    assert.match(bot.stdout, /^FAIL бот/m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
