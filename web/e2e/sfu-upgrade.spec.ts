import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chromium, expect, firefox, test, webkit, type Browser, type Page } from '@playwright/test';

/*
  Подъём SFU (LiveKit 1.14.1, Р-165) — то, что 1.14 проверяет строже, на одной встрече стенда:
  - DTLS 1.3 и ML-KEM у SFU: гости из Firefox и WebKit (движок Safari, со своим User-Agent) входят, получают кадры
    камеры ведущего (Chromium) и публикуют свои камеры — `AddTrack` по их лестницам кодеков и слоёв;
  - источник против вида дорожки (#5335): показ вкладки со звуком — `SCREEN_SHARE` видео и `SCREEN_SHARE_AUDIO` звук;
    музыка — дорожка службы (Go SDK, DTLS 1.2) звуком `MICROPHONE`.
  Что опубликовано — спрашивается у самого SFU (Twirp `ListParticipants` ключом установки из `SFU_ENV`, адрес —
  `SFU_TWIRP`, по умолчанию `http://127.0.0.1:7880`), кадры и звук — у гостей. Файл музыки — `MUSIC_FILE` (без него
  музыка не проверяется). Одна встреча на прогон; дверь стенда открыта:

    SFU_ENV=/opt/ModernStreamingSystem/.env MUSIC_FILE=/путь/tone.flac \
      PLAYWRIGHT_BASE_URL=https://callcord.ru npx playwright test e2e/sfu-upgrade.spec.ts
*/
test.skip(
  !process.env.PLAYWRIGHT_BASE_URL || !process.env.SFU_ENV,
  'живая проверка SFU: PLAYWRIGHT_BASE_URL и SFU_ENV',
);

const TAB_TITLE = 'Звук вкладки Cord';
const BASE = process.env.PLAYWRIGHT_BASE_URL!;
const STATE = '.local/e2e/returning.json';

type Track = {
  type?: string;
  source?: string;
  mime_type?: string;
  mimeType?: string;
  layers?: { quality?: string; width?: number; height?: number }[];
  codecs?: { mime_type?: string; mimeType?: string }[];
};
type Participant = { identity: string; name: string; tracks?: Track[] };

function twirp(method: string, payload: object, room?: string) {
  const env = Object.fromEntries(
    readFileSync(process.env.SFU_ENV!, 'utf8')
      .split('\n')
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    iss: env.LIVEKIT_API_KEY,
    nbf: now - 5,
    exp: now + 60,
    video: { roomList: true, roomAdmin: true, ...(room ? { room } : {}) },
  })}`;
  const jwt = `${body}.${createHmac('sha256', env.LIVEKIT_API_SECRET!).update(body).digest('base64url')}`;
  return fetch(`${process.env.SFU_TWIRP ?? 'http://127.0.0.1:7880'}/twirp/livekit.RoomService/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` },
    body: JSON.stringify(payload),
  }).then((answer) => answer.json());
}

/** Участники той комнаты SFU, где есть ведущий `host`. */
async function participants(host: string): Promise<Participant[]> {
  const { rooms = [] } = (await twirp('ListRooms', {})) as { rooms?: { name: string }[] };
  for (const room of rooms) {
    const { participants: list = [] } = (await twirp('ListParticipants', { room: room.name }, room.name)) as {
      participants?: Participant[];
    };
    if (list.some((p) => p.name === host)) return list;
  }
  return [];
}

const sources = (p?: Participant) =>
  (p?.tracks ?? []).map(
    (t) => `${t.type ?? 'AUDIO'}:${t.source ?? 'UNKNOWN'}:${t.mime_type ?? t.mimeType ?? ''}`,
  );

async function join(browser: Browser, invitation: string, name: string, camera: boolean) {
  // `userAgent: undefined` — иначе раннер подставит Chrome проекта, и Cord с LiveKit сочтут гостя Chrome. Firefox
  // разрешения `camera` не знает: ему поддельные устройства дают настройки при запуске.
  const context = await browser.newContext({
    userAgent: undefined,
    ...(camera ? { permissions: ['camera', 'microphone'] } : {}),
    baseURL: BASE,
    locale: 'ru-RU',
    storageState: STATE,
    viewport: { width: 1280, height: 860 },
  });
  const page = await context.newPage();
  await page.goto(invitation);
  await page.getByLabel('Ваше имя').fill(name);
  await page.getByRole('button', { name: 'Войти во встречу' }).click();
  await expect(page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 45000 });
  return page;
}

const cameraWidth = (page: Page, who = 'Майс') =>
  page.locator(`video[aria-label="Камера: ${who}"]`).evaluate((v: HTMLVideoElement) => v.videoWidth);

test('SFU 1.14: Firefox и WebKit в звонке, показ вкладки со звуком и музыка — с верными источниками', async () => {
  test.setTimeout(300000);
  const launched: Browser[] = [];
  try {
    // Все браузеры — до встречи: стенд пускает 10 новых встреч в час. `channel` и `args` проекта (Chromium) Firefox и
    // WebKit не годятся — явно пустые.
    const fox = await firefox.launch({
      channel: undefined,
      args: [],
      firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true },
    });
    launched.push(fox);
    const kit = await webkit.launch({ channel: undefined, args: [] });
    launched.push(kit);
    const host = await chromium.launch({
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        `--auto-select-tab-capture-source-by-title=${TAB_TITLE}`,
      ],
    });
    launched.push(host);
    const hostContext = await host.newContext({
      baseURL: BASE,
      locale: 'ru-RU',
      storageState: STATE,
      permissions: ['camera', 'microphone'],
      viewport: { width: 1440, height: 960 },
    });
    const a = await hostContext.newPage();
    await a.goto('/');
    await a.getByRole('button', { name: /Новая встреча/ }).click();
    await a.getByLabel('Ваше имя').fill('Майс');
    await a.getByRole('button', { name: 'Начать встречу' }).click();
    await expect(a.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 45000 });
    await a.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
    const invitation = await a.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
    await a.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await a.getByRole('button', { name: 'Включить камеру', exact: true }).click();
    await a.getByRole('button', { name: 'Включить микрофон', exact: true }).click();

    const guests = {
      firefox: await join(fox, invitation, 'Лиса', false),
      webkit: await join(kit, invitation, 'Сафари', true),
    };
    for (const [engine, page] of Object.entries(guests))
      await expect
        .poll(() => cameraWidth(page), { timeout: 45000, message: `${engine}: кадры камеры` })
        .toBeGreaterThan(0);
    // Камеры гостей — `AddTrack` из Firefox и Safari (слои и кодеки по их лестницам) — до ведущего доходят.
    const names = { firefox: 'Лиса', webkit: 'Сафари' } as const;
    for (const [engine, page] of Object.entries(guests)) {
      await page.getByRole('button', { name: 'Включить камеру', exact: true }).click();
      await expect
        .poll(() => cameraWidth(a, names[engine as keyof typeof names]), {
          timeout: 45000,
          message: `камера ${engine} у ведущего`,
        })
        .toBeGreaterThan(0);
    }

    // Вкладка со звуком: getDisplayMedia ведущего выберет её по заголовку и отдаст видео и звук вкладки.
    const tab = await hostContext.newPage();
    await tab.setContent(`<title>${TAB_TITLE}</title><body style="background:#246">tone</body>`);
    await tab.evaluate(() => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      osc.frequency.value = 440;
      osc.connect(ctx.destination);
      osc.start();
      (window as unknown as { keep: unknown }).keep = osc;
    });
    await a.bringToFront();
    await a.getByRole('button', { name: 'Показать экран', exact: true }).click();
    await expect(a.getByRole('status').filter({ hasText: 'Вы показываете экран' })).toBeVisible({
      timeout: 30000,
    });

    const music = process.env.MUSIC_FILE;
    if (music) {
      await a.getByRole('button', { name: 'Интеграции', exact: true }).click();
      await a.getByRole('button', { name: /^Музыка YouTube/ }).click({ timeout: 15000 });
      const add = a.getByRole('button', { name: 'Добавить во встречу' });
      const files = a.getByRole('tab', { name: 'Свои файлы' });
      await add.or(files).first().waitFor({ timeout: 60000 });
      if (await add.isVisible()) await add.click();
      await files.click({ timeout: 60000 });
      await a.locator('input[type="file"]').setInputFiles(music);
      await expect(a.locator('.music-mini[data-playing]')).toBeVisible({ timeout: 180000 });
    }

    let list: Participant[] = [];
    await expect
      .poll(
        async () => {
          list = await participants('Майс');
          const kinds = (name: string) =>
            sources(list.find((p) => p.name === name))
              .map((s) => s.split(':').slice(0, 2).join(':'))
              .sort();
          return {
            host: kinds('Майс'),
            firefox: kinds('Лиса'),
            webkit: kinds('Сафари'),
            music: music ? kinds('Музыка') : [],
          };
        },
        { timeout: 60000 },
      )
      .toEqual({
        host: ['AUDIO:MICROPHONE', 'AUDIO:SCREEN_SHARE_AUDIO', 'VIDEO:CAMERA', 'VIDEO:SCREEN_SHARE'],
        firefox: ['VIDEO:CAMERA'],
        webkit: ['VIDEO:CAMERA'],
        music: music ? ['AUDIO:MICROPHONE'] : [],
      });
    // Слои, которые SFU принял у каждой видеодорожки (`AddTrack` с повтором качества 1.14 отклоняет), и кодеки.
    console.log(
      JSON.stringify(
        list.map((p) => ({
          name: p.name,
          tracks: (p.tracks ?? []).map((t) => ({
            kind: `${t.type ?? 'AUDIO'}:${t.source ?? 'UNKNOWN'}`,
            codecs: (t.codecs ?? []).map((c) => c.mime_type ?? c.mimeType),
            layers: (t.layers ?? []).map((l) => `${l.quality ?? 'LOW'} ${l.width}x${l.height}`),
          })),
        })),
      ),
    );
    // Звук до гостей доходит (сколько элементов <audio> на дорожку — дело плеера, здесь — что он есть), кадры идут.
    for (const [engine, page] of Object.entries(guests)) {
      await expect
        .poll(() => page.locator('audio').count(), { message: `${engine}: звук` })
        .toBeGreaterThan(0);
      console.log(
        engine,
        'audio',
        await page.locator('audio').count(),
        'camera width',
        await cameraWidth(page),
      );
    }

    await a.getByRole('button', { name: 'Настройки и действия' }).click();
    await a.getByRole('menuitem', { name: 'Завершить для всех' }).click();
    await expect(a.getByRole('heading', { name: 'Встреча завершена' })).toBeVisible();
  } finally {
    for (const browser of launched) await browser.close();
  }
});
