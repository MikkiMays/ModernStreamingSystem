import { existsSync, writeFileSync } from 'node:fs';
import { expect, test, type Browser } from '@playwright/test';

/*
  Узкий канал зрителя и возврат видео (медиа-волна 2; livekit/livekit#5009 «видео не возвращается после паузы»).
  Издатель и зритель — внутри netns `cordvoice` (`e2e/media/netns.sh`); снаружи `pause-shaper.sh` ждёт метку
  «база снята» и на 25 с режет канал к netns до 120 кбит/с, потом снимает. Здесь — посекундная лента кадров зрителя;
  итог — `$PAUSE_DIR/timeline-$PAUSE_LABEL.json`. Запуск (root, стенд, дверь открыта):

    sudo e2e/media/netns.sh up
    D=$(mktemp -d); (bash e2e/media/pause-shaper.sh $D $PWD/e2e/media/netns.sh &)
    ip netns exec cordvoice env STAND_IP=<адрес стенда> PAUSE_DIR=$D PAUSE_LABEL=run \
      PLAYWRIGHT_BASE_URL=https://callcord.ru npx playwright test -c playwright.netns.config.ts e2e/media/pause-resume.spec.ts
    sudo e2e/media/netns.sh down

  Замер 20.12.2026 (камера 480p30, VP9 программно): 1.13.6 одним слоем — 15 с без кадров под ограничением и 8 с
  после него; 1.13.11 одним слоем — те же 15 с, после — 1 с; 1.13.11 слоями — ни секунды без кадров (240p, 10 кадров).
*/
test.skip(!process.env.PAUSE_DIR, 'живой замер в netns: PAUSE_DIR=…, см. шапку');
const DIR = process.env.PAUSE_DIR!;
async function side(browser: Browser, codecs?: string[]) {
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    permissions: ['camera', 'microphone'],
  });
  // `PAUSE_CODECS=h264,vp8`: издатель «умеет отдавать» только эти кодеки — на машине без видеокарты так камера идёт
  // H.264 программно слоями, а не VP9 K-SVC (ревью волны 2, M3).
  if (codecs)
    await context.addInitScript((allowed) => {
      const native = RTCRtpSender.getCapabilities.bind(RTCRtpSender);
      RTCRtpSender.getCapabilities = (kind: string) => {
        const caps = native(kind);
        if (!caps || kind !== 'video') return caps;
        return {
          ...caps,
          codecs: caps.codecs.filter((codec) => {
            const name = codec.mimeType.split('/')[1]!.toLowerCase();
            return allowed.includes(name) || ['rtx', 'red', 'ulpfec', 'flexfec-03'].includes(name);
          }),
        };
      };
    }, codecs);
  await context.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    if (!Native) return;
    const pcs: RTCPeerConnection[] = [];
    (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs = pcs;
    const Patched = function (this: unknown, ...args: ConstructorParameters<typeof RTCPeerConnection>) {
      const pc = new Native(...args);
      pcs.push(pc);
      return pc;
    } as unknown as typeof RTCPeerConnection;
    Patched.prototype = Native.prototype;
    Object.setPrototypeOf(Patched, Native);
    window.RTCPeerConnection = Patched;
  });
  return { context, page: await context.newPage() };
}
test('видео возвращается после паузы SFU', async ({ browser }) => {
  test.setTimeout(240000);
  const host = await side(browser, process.env.PAUSE_CODECS?.split(','));
  const viewer = await side(browser);
  try {
    await host.page.goto('/');
    await host.page.getByRole('button', { name: /Новая встреча/ }).click();
    await host.page.getByLabel('Ваше имя').fill('Издатель');
    await host.page.getByRole('button', { name: 'Начать встречу' }).click();
    await expect(host.page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 30000 });
    await host.page.getByRole('button', { name: 'Пригласить участников' }).click();
    const invite = await host.page.getByLabel('Ссылка приглашения').inputValue();
    await host.page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await viewer.page.goto(invite);
    await viewer.page.getByLabel('Ваше имя').fill('Зритель');
    await viewer.page.getByRole('button', { name: 'Войти во встречу' }).click();
    await expect(viewer.page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 30000 });
    await host.page.getByRole('button', { name: 'Включить камеру', exact: true }).click();
    await expect
      .poll(
        () =>
          viewer.page
            .locator('video.camera-video')
            .first()
            .evaluate((v: HTMLVideoElement) => v.videoWidth),
        { timeout: 30000 },
      )
      .toBeGreaterThan(0);
    const read = () =>
      viewer.page.evaluate(async () => {
        let frames = 0,
          height = 0,
          bytes = 0;
        for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs) {
          if (pc.connectionState === 'closed') continue;
          (await pc.getStats()).forEach((r) => {
            const s = r as Record<string, number | string>;
            if (s.type === 'inbound-rtp' && s.kind === 'video') {
              frames += Number(s.framesDecoded ?? 0);
              height = Math.max(height, Number(s.frameHeight ?? 0));
              bytes += Number(s.bytesReceived ?? 0);
            }
          });
        }
        return { frames, height, bytes };
      });
    const timeline: unknown[] = [];
    const t0 = Date.now();
    let prev = await read();
    for (let i = 0; i < 100; i++) {
      await viewer.page.waitForTimeout(1000);
      const now = await read();
      const t = Math.round((Date.now() - t0) / 1000);
      if (t === 15) writeFileSync(`${DIR}/ready`, String(Date.now()));
      timeline.push({
        t,
        wall: Date.now(),
        fps: now.frames - prev.frames,
        kbps: Math.round(((now.bytes - prev.bytes) * 8) / 1000),
        height: now.height,
        shaped: existsSync(`${DIR}/shape-start`) && !existsSync(`${DIR}/shape-end`),
      });
      prev = now;
    }
    writeFileSync(
      `${DIR}/timeline-${process.env.PAUSE_LABEL ?? 'run'}.json`,
      JSON.stringify(timeline, null, 1),
    );
  } finally {
    await host.context.close();
    await viewer.context.close();
  }
});
