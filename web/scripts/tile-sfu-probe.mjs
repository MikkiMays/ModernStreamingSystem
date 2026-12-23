// Какой слой и сколько Мбит/с приходит на настоящую сцену от лабораторного SFU, и за сколько доезжает закреплённый.
//
//   npx vite --port 5197 --strictPort &   node scripts/tile-sfu-probe.mjs [--n 9] [--density 2] [--form h264-720]
//   … --n 2 --map 180,200,220,360,400,440 — какой слой SFU даёт на названный размер
//   … --video файл.mjpeg — живая картинка вместо полос Chromium
//
// Свой контейнер LiveKit на 127.0.0.1 (снимается в конце), n−2 издателя `lk load-test` (H.264, три слоя) и один
// настоящий Chrome со слоями Cord (`profiles.ts` → `cameraHelpers`). Встреч на стенде и продукте не трогает.
import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLivekit } from '../../scripts/livekit-config.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((v, i, all) => (v.startsWith('--') ? [[v.slice(2), all[i + 1]]] : [])),
);
const n = Number(args.n ?? 9);
const density = Number(args.density ?? 2);
const [codec, level] = (args.form ?? 'h264-720').split('-');
const lane = Number(args.lane ?? 1);
const base = args.base ?? 'http://127.0.0.1:5197';
const port = 17900 + lane * 10;
const name = `tile-lab-${lane}`;
const key = 'lab';
const secret = crypto.randomBytes(24).toString('hex');
const url = `ws://127.0.0.1:${port}`;
const product = createLivekit({ ip: '127.0.0.1', turn: 'x', key, secret, maxParticipants: 30 });
const config = path.join(mkdtempSync(path.join(tmpdir(), 'tile-lab-')), 'livekit.json');
writeFileSync(
  config,
  JSON.stringify({
    port,
    bind_addresses: ['127.0.0.1'],
    keys: { [key]: secret },
    rtc: {
      ...product.rtc,
      tcp_port: port + 1,
      udp_port: port + 2,
      node_ip: '127.0.0.1',
      enable_loopback_candidate: true,
    },
  }),
);
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(sub) {
  const now = Math.floor(Date.now() / 1000);
  const video = { roomJoin: true, room: 'r', canPublish: true, canSubscribe: true };
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: key, sub, nbf: now - 5, exp: now + 600, video })}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
execFileSync('docker', [
  ...['run', '-d', '--rm', '--name', name, '--network', 'host', '--cpus', '3', '-v', `${config}:/c.json:ro`],
  ...['livekit/livekit-server:v1.14.1', '--config', '/c.json'],
]);
let load;
let browser;
try {
  await wait(1500);
  const fillers = n - 2;
  if (fillers > 0)
    load = spawn(
      'lk',
      [
        'load-test',
        '--url',
        url,
        '--api-key',
        key,
        '--api-secret',
        secret,
        '--room',
        'r',
        '--video-codec',
        'h264',
      ].concat(['--video-publishers', String(fillers), '--num-per-second', '10', '--duration', '90s']),
      { stdio: 'ignore' },
    );
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'].concat(
      args.video ? [`--use-file-for-fake-video-capture=${args.video}`] : [],
    ),
  });
  const context = await browser.newContext({ permissions: ['camera'] });
  const publisher = await context.newPage();
  await publisher.goto(`${base}/scripts/tile-harness/publisher.html`);
  await publisher.evaluate(
    ([u, t, c, l]) => window.publish(u, t, c, Number(l)),
    [url, token('chrome'), codec, level],
  );
  if (args.map) {
    const watcher = await context.newPage();
    await watcher.goto(`${base}/scripts/tile-harness/publisher.html`);
    await watcher.evaluate(([u, t]) => window.watch(u, t), [url, token('watcher')]);
    await wait(6000);
    const line = [];
    for (const height of args.map.split(',').map(Number)) {
      await watcher.evaluate((h) => window.ask(h), height);
      await wait(4000);
      const a = await watcher.evaluate(() => window.got());
      await wait(3000);
      const b = await watcher.evaluate(() => window.got());
      line.push(`${height}→${b.height}p ${(((b.bytes - a.bytes) * 8) / (b.at - a.at) / 1000).toFixed(2)}`);
    }
    console.log(`${codec} ${level}: ${line.join(' · ')} (Мбит/с)`);
    // Дальше — только сцена: зритель без сцены держал бы верхний слой разбуженным.
    await watcher.close();
  }
  if (args.map) process.exitCode = 0;
  else {
    const viewer = await browser.newPage({
      viewport: { width: 1440, height: 790 },
      deviceScaleFactor: density,
    });
    await viewer.goto(
      `${base}/scripts/tile-harness/index.html?n=1&sfu=${encodeURIComponent(url)}&token=${token('viewer')}`,
    );
    const read = () =>
      viewer.evaluate(async () => {
        const out = { at: performance.now(), tiles: {} };
        for (const person of window.room.remoteParticipants.values())
          for (const { track } of person.videoTrackPublications.values()) {
            if (!track) continue;
            const report = await track.receiver.getStats();
            for (const s of report.values())
              if (s.type === 'inbound-rtp')
                out.tiles[person.identity] = {
                  bytes: s.bytesReceived,
                  height: s.frameHeight,
                  fps: s.framesPerSecond,
                };
          }
        return out;
      });
    const layers = () => publisher.evaluate(() => window.layers());
    const report = async (label) => {
      const a = await read();
      await wait(5000);
      const b = await read();
      const rate = (id) => ((b.tiles[id].bytes - (a.tiles[id]?.bytes ?? 0)) * 8) / (b.at - a.at) / 1000;
      const ids = Object.keys(b.tiles);
      const tally = {};
      for (const id of ids) tally[b.tiles[id].height] = (tally[b.tiles[id].height] ?? 0) + 1;
      const mine = b.tiles.chrome;
      console.log(
        `${label}: слои ${JSON.stringify(tally)}, всего ${ids.reduce((s, id) => s + rate(id), 0).toFixed(1)} Мбит/с; ` +
          `chrome ${mine.height}p ${mine.fps} к/с ${rate('chrome').toFixed(2)} Мбит/с; отдаёт ${JSON.stringify(await layers())}`,
      );
    };
    /** Сколько мс от действия до кадра нужной высоты у `chrome`. */
    const until = (action, height) =>
      viewer.evaluate(
        async ([what, want]) => {
          const { track } = [
            ...window.room.remoteParticipants.get('chrome').videoTrackPublications.values(),
          ][0];
          const video = track.attachedElements[0];
          const from = performance.now();
          if (what === 'pin') window.meeting.pinCamera('chrome');
          else window.meeting.unpinCamera();
          while (performance.now() - from < 15000) {
            if (video.videoHeight >= want) return Math.round(performance.now() - from);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return null;
        },
        [action, height],
      );
    await viewer.waitForFunction((want) => window.room?.remoteParticipants.size >= want, n - 1, {
      timeout: 30000,
    });
    // Dynacast гасит ненужные слои через 5 с после последнего запроса.
    await wait(12000);
    await report(`${n} человек, сетка, ×${density}, ${codec} ${level}`);
    for (const round of [1, 2]) {
      console.log(`закрепили (${round}): ${level}p через ${await until('pin', Number(level))} мс`);
      if (round === 1) {
        await wait(3000);
        await report('закреплён chrome');
      }
      await viewer.evaluate(() => window.meeting.unpinCamera());
      await wait(8000);
    }
  }
} finally {
  load?.kill('SIGINT');
  await browser?.close();
  execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
}
