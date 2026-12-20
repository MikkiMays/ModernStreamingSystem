import { mkdirSync, writeFileSync } from 'node:fs';
import { devices, expect, test, type Browser, type Page } from '@playwright/test';

/*
  Слои камеры через настоящий SFU (медиа-волна 2, Р-163): издатель на Chromium публикует камеру слоями, зритель
  получает слой по размеру плитки. Три браузера: издатель (1366×900), зритель с крупной плиткой (1920×1080, двое на
  сцене) и зритель с маленьким окном (480×360). Числа — из `getStats` всех соединений страницы: у издателя —
  `outbound-rtp` по rid, у зрителей — `inbound-rtp` камеры издателя.

  Против стенда: `PLAYWRIGHT_BASE_URL=https://callcord.ru npx playwright test e2e/camera-layers.spec.ts`, дверь
  стенда открыта (`infra/stand/door.sh open`). Итог — `../.local/camera-layers-<LAYERS_LABEL>.json`. Без флага
  сервера (`CAMERA_LAYERS` без `chromium`) или со старым SFU слой у издателя один — сценарий это записывает и
  проверяет только то, что звонок идёт; с `LAYERS_EXPECT=1` — что слоёв больше одного и маленькое окно получает
  кадр мельче крупного.
*/

// Три браузера и настоящий SFU — только против выкаченной установки, не против пустого dev-сервера.
test.skip(!process.env.PLAYWRIGHT_BASE_URL, 'живой замер: PLAYWRIGHT_BASE_URL=https://callcord.ru');

/** Перехват `RTCPeerConnection` до загрузки страницы: LiveKit соединения наружу не отдаёт. */
async function collectPeers(
  browser: Browser,
  viewport: { width: number; height: number },
  cores?: number,
  phone = false,
) {
  // `LAYERS_DEVICE=phone`: издатель — телефон на Android (класс `mobile`, лестница телефона: H.264 в железе → VP9 в
  // железе → VP8). Камера-заглушка Chromium всё равно отдаёт альбомный кадр — портрет проверяет модульный тест.
  const context = await browser.newContext({
    ...(phone ? devices['Pixel 7'] : { viewport }),
    permissions: ['camera', 'microphone'],
  });
  // Сколько ядер видит политика кодеков: на машине стенда без видеокарты при восьми ядрах камера — программный VP9
  // K-SVC, при четырёх — программный H.264 simulcast (`LAYERS_CORES=4`).
  if (cores)
    await context.addInitScript((value) => {
      Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => value });
    }, cores);
  // `LAYERS_CODECS=h264,vp8` (только у издателя, вместе с `LAYERS_CORES`): он «умеет отдавать» лишь эти кодеки — так камера идёт
  // H.264 программно слоями, а не VP9 K-SVC (программные слои — от восьми ядер, Р-163).
  const codecs = process.env.LAYERS_CODECS?.split(',');
  if (codecs && cores)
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

interface Outbound {
  rid: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  active: boolean | null;
  kbps: number;
  /** Повторы (NACK) и заголовки RTP — кбит/с за тот же отрезок: без них «полоса слоя» лжёт (ревью волны 2, L3). */
  retransmitKbps: number;
  headerKbps: number;
  /** Что распределитель полосы дал слою, кбит/с. */
  targetKbps: number | null;
  codec: string | null;
  mode: string | null;
  encoder: string | null;
  limitation: string | null;
}
interface Inbound {
  width: number | null;
  height: number | null;
  fps: number | null;
  kbps: number;
  codec: string | null;
  freezes: number | null;
}

/** Два замера через секунду — битрейт из разности байтов. */
async function videoStats(page: Page) {
  const read = () =>
    page.evaluate(async () => {
      const out: Record<string, unknown>[] = [];
      for (const pc of (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs ?? []) {
        if (pc.connectionState === 'closed') continue;
        const report = await pc.getStats();
        const codecs = new Map<string, string>();
        report.forEach((r) => {
          if (r.type === 'codec') codecs.set(r.id, (r as { mimeType: string }).mimeType);
        });
        report.forEach((r) => {
          if (
            (r.type === 'outbound-rtp' || r.type === 'inbound-rtp') &&
            (r as { kind?: string }).kind === 'video'
          )
            out.push({
              ...(r as object),
              codec: codecs.get((r as { codecId?: string }).codecId ?? '') ?? null,
            });
        });
      }
      return out;
    });
  const first = await read();
  await page.waitForTimeout(2000);
  const second = await read();
  const before = new Map(first.map((r) => [r.id as string, r]));
  const kbps = (r: Record<string, unknown>, key: string) => {
    const was = before.get(r.id as string);
    if (!was) return 0;
    return Math.round(
      ((Number(r[key]) - Number(was[key])) * 8) / (Number(r.timestamp) - Number(was.timestamp)),
    );
  };
  const outbound: Outbound[] = second
    .filter((r) => r.type === 'outbound-rtp')
    .map((r) => ({
      rid: (r.rid as string) ?? null,
      width: (r.frameWidth as number) ?? null,
      height: (r.frameHeight as number) ?? null,
      fps: (r.framesPerSecond as number) ?? null,
      active: (r.active as boolean) ?? null,
      kbps: kbps(r, 'bytesSent'),
      retransmitKbps: kbps(r, 'retransmittedBytesSent'),
      headerKbps: kbps(r, 'headerBytesSent'),
      targetKbps: typeof r.targetBitrate === 'number' ? Math.round(r.targetBitrate / 1000) : null,
      codec: (r.codec as string) ?? null,
      mode: (r.scalabilityMode as string) ?? null,
      encoder: (r.encoderImplementation as string) ?? null,
      limitation: (r.qualityLimitationReason as string) ?? null,
    }));
  const inbound: Inbound[] = second
    .filter((r) => r.type === 'inbound-rtp' && Number(r.framesDecoded ?? 0) > 0)
    .map((r) => ({
      width: (r.frameWidth as number) ?? null,
      height: (r.frameHeight as number) ?? null,
      fps: (r.framesPerSecond as number) ?? null,
      kbps: kbps(r, 'bytesReceived'),
      codec: (r.codec as string) ?? null,
      freezes: (r.freezeCount as number) ?? null,
    }));
  // Параметры слоёв отправителя — то, что Cord попросил у кодировщика: потолки битрейта и частоты по rid.
  const params = await page.evaluate(() =>
    ((window as unknown as { __pcs: RTCPeerConnection[] }).__pcs ?? [])
      .filter((pc) => pc.connectionState !== 'closed')
      .flatMap((pc) => pc.getSenders())
      .filter((sender) => sender.track?.kind === 'video')
      .flatMap((sender) =>
        (sender.getParameters().encodings ?? []).map((e) => ({
          rid: e.rid ?? null,
          active: e.active ?? null,
          maxBitrate: e.maxBitrate ?? null,
          maxFramerate: e.maxFramerate ?? null,
          scale: e.scaleResolutionDownBy ?? null,
        })),
      ),
  );
  return { outbound, inbound, params };
}

/** Размер плитки камеры издателя у зрителя — то, что `adaptiveStream` сообщает SFU (в пикселях CSS). */
const tileOf = (page: Page, name: string) =>
  page
    .getByRole('img', { name: `Камера: ${name}` })
    .or(page.locator(`video[aria-label="Камера: ${name}"]`))
    .first()
    .evaluate((v: HTMLVideoElement) => ({
      css: [Math.round(v.clientWidth), Math.round(v.clientHeight)],
      video: [v.videoWidth, v.videoHeight],
      dpr: window.devicePixelRatio,
    }));

test('камера издателя слоями; зритель получает слой по размеру плитки', async ({ browser }) => {
  test.setTimeout(180000);
  const label = process.env.LAYERS_LABEL ?? 'run';
  const cores = process.env.LAYERS_CORES ? Number(process.env.LAYERS_CORES) : undefined;
  const phone = process.env.LAYERS_DEVICE === 'phone';
  const host = await collectPeers(browser, { width: 1366, height: 900 }, cores, phone);
  const big = await collectPeers(browser, { width: 1920, height: 1080 });
  const small = await collectPeers(browser, { width: 480, height: 360 });
  const logs: string[] = [];
  host.page.on('console', (message) => {
    const text = message.text();
    if (text.startsWith('[cord] codec')) logs.push(text);
  });
  try {
    // Встречу заводит компьютер: у издателя-телефона приглашение спрятано иначе. Издатель зовётся «Слои».
    const creator = phone ? big : host;
    await creator.page.goto('/');
    await creator.page.getByRole('button', { name: /Новая встреча/ }).click();
    await creator.page.getByLabel('Ваше имя').fill(phone ? 'Зритель 1' : 'Слои');
    await creator.page.getByRole('button', { name: 'Начать встречу' }).click();
    await expect(creator.page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25000 });
    const serverVersion = await creator.page.evaluate(() => {
      for (const s of document.querySelectorAll('meta[name="cord-build"]')) return s.getAttribute('content');
      return null;
    });
    await creator.page.getByRole('button', { name: 'Пригласить участников' }).click();
    const invite = await creator.page.getByLabel('Ссылка приглашения').inputValue();
    await creator.page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    const joiners = phone
      ? [
          { side: host, name: 'Слои' },
          { side: small, name: 'Зритель 2' },
        ]
      : [
          { side: big, name: 'Зритель 1' },
          { side: small, name: 'Зритель 2' },
        ];
    for (const { side, name } of joiners) {
      await side.page.goto(invite);
      await side.page.getByLabel('Ваше имя').fill(name);
      await side.page.getByRole('button', { name: 'Войти во встречу' }).click();
      await expect(side.page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25000 });
    }
    // Камера издателя на ПК — 720p30: три слоя (180/360/720), если они есть. Телефон — умолчание 480p30: два.
    if (!phone) {
      await host.page.getByRole('button', { name: 'Настройки и действия' }).click();
      await host.page.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
      await host.page
        .getByRole('navigation', { name: 'Разделы настроек' })
        .getByRole('button', { name: 'Видео', exact: true })
        .click();
      await host.page
        .getByRole('radiogroup', { name: 'Камера: качество', exact: true })
        .getByRole('radio', { name: '720p', exact: true })
        .click();
      await host.page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    }
    await host.page.getByRole('button', { name: 'Включить камеру', exact: true }).click();
    for (const viewer of [big, small])
      await expect
        .poll(
          () =>
            viewer.page
              .locator('video.camera-video')
              .first()
              .evaluate((v: HTMLVideoElement) => v.videoWidth),
          {
            timeout: 30000,
          },
        )
        .toBeGreaterThan(0);
    // Полоса разгоняется, dynacast и adaptiveStream договариваются о слоях — даём время.
    await host.page.waitForTimeout(15000);
    const result = {
      label,
      cores: cores ?? null,
      codecs: process.env.LAYERS_CODECS ?? null,
      device: phone ? 'phone' : 'desktop',
      at: new Date().toISOString(),
      build: serverVersion,
      decision: logs,
      host: await videoStats(host.page),
      big: { tile: await tileOf(big.page, 'Слои'), ...(await videoStats(big.page)) },
      small: { tile: await tileOf(small.page, 'Слои'), ...(await videoStats(small.page)) },
    };
    mkdirSync('../.local', { recursive: true });
    writeFileSync(`../.local/camera-layers-${label}.json`, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    expect(result.big.inbound.length).toBeGreaterThan(0);
    expect(result.small.inbound.length).toBeGreaterThan(0);
    if (process.env.LAYERS_EXPECT === '1') {
      const sent = result.host.outbound.filter((o) => o.kbps > 0);
      expect(sent.length, 'издатель шлёт больше одного слоя').toBeGreaterThan(1);
      // Подпорки — на той же частоте, что верхний слой (Р-163): у камеры по rid потолки частоты равны.
      const rates = new Set(result.host.params.filter((p) => p.rid).map((p) => p.maxFramerate));
      expect([...rates], 'частота подпорок — как у верхнего слоя').toHaveLength(1);
      const height = (r: { inbound: Inbound[] }) => Math.max(...r.inbound.map((i) => i.height ?? 0));
      expect(height(result.small), 'маленькое окно получает кадр мельче крупного').toBeLessThan(
        height(result.big),
      );
    }
  } finally {
    for (const side of [host, big, small]) await side.context.close();
  }
});
