import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type WebSocket as Watched,
} from '@playwright/test';

/*
  Продукт через российский вход без смены DNS (`docs/architecture/russian-entry-msk.md` §5, §10.2–10.3).

  Имя продукта на 443 браузер этого прогона ищет по адресу входа `CORD_ENTRY_IP` (`playwright.config.ts`,
  `--host-resolver-rules`), остальные имена — по DNS, сертификат — настоящий. Значит, через вход идёт всё, что ходит
  по имени продукта: страница, API, сокет событий, сигналинг SFU ядра (`wss://<имя>/rtc`), загрузки tusd. Медиа —
  нет и не должно: SFU ядра отдаёт свой адрес, ретранслятор — имя `turn-de`, они идут на ядро прямо (§5). Сценарий
  «медиа» доказывает, что у вошедших через вход идут кадры и звук, а путь медиа только называет.

  Сценарии идут по порядку на одной странице и одной встрече: у адреса 10 новых встреч в час.

    cd web && PLAYWRIGHT_BASE_URL=https://cord.online CORD_ENTRY_IP=157.22.241.114 CORD_ENTRY_STRICT=1 \
      npx playwright test e2e/entry.spec.ts

  Без `CORD_ENTRY_IP` — пропуск. Вход ещё не отдаёт имя продукта (до выкатки) — пропуск с причиной. С
  `CORD_ENTRY_STRICT=1` оба случая — провал: после выкатки молчаливый пропуск спрятал бы сломанный вход. Контроль — тот же
  прогон с адресом самого ядра вместо входа (`CORD_ENTRY_IP=94.130.65.206`): прямой путь, те же проверки.
*/

const ENTRY = process.env.CORD_ENTRY_IP ?? '';
const BASE = process.env.PLAYWRIGHT_BASE_URL ?? '';
const STRICT = process.env.CORD_ENTRY_STRICT === '1';
const NAME = BASE ? new URL(BASE).hostname : '';
/** Простой сокета событий (шаг 1.4 задачи 6). */
const IDLE_MS = 3 * 60_000;
/** Вложение чата: 2 МиБ — четыре куска tus по 512 КиБ (`core/uploader.ts`). */
const FILE_BYTES = 2 * 1024 * 1024;
const FILE_NAME = 'entry-2mib.bin';

// Со `STRICT` пропуска нет: без адреса или имени проверять нечего — это провал в `beforeAll`, а не «skipped».
test.skip(
  !STRICT && (!ENTRY || !BASE),
  'нужны PLAYWRIGHT_BASE_URL и CORD_ENTRY_IP — адрес входа, через который идёт имя продукта',
);
test.describe.configure({ mode: 'serial' });

/** Адрес без строки запроса: в ней бывают пропуски (`access_token` сигналинга, приглашение). */
const where = (url: string) => {
  const parsed = new URL(url);
  return `${parsed.host}${parsed.pathname}`;
};
const isProduct = (url: string) => {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && parsed.hostname === NAME;
};

/**
 * Отвечает ли по адресу входа ядро Cord под именем продукта с настоящим сертификатом: `null` — да, иначе причина.
 * Сам Node, не браузер: правило браузера тут не участвует, адрес и SNI заданы явно.
 */
function entryAnswers(address: string, name: string): Promise<string | null> {
  return new Promise((resolve) => {
    const asked = httpsRequest(
      {
        host: address,
        port: 443,
        servername: name,
        path: '/api/v1/ping',
        headers: { host: name },
        agent: false,
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) return resolve(`/api/v1/ping ответил ${response.statusCode}`);
          try {
            resolve(typeof JSON.parse(body).serverTime === 'number' ? null : 'ответил не ядро Cord');
          } catch {
            resolve('ответил не ядро Cord');
          }
        });
      },
    );
    asked.setTimeout(8000, () => asked.destroy(new Error('нет ответа за 8 с')));
    asked.on('error', (error) => resolve(error.message));
    asked.end();
  });
}

interface Seen {
  url: string;
  method: string;
  status: number;
  address: string | null;
  /** `Upload-Offset` ответа tus: сколько байт tusd подтвердил. */
  offset: number | null;
  at: number;
}
interface Frame {
  at: number;
  sent: boolean;
  packet: { type?: string; requestId?: string; credential?: string; roomId?: string } & Record<
    string,
    unknown
  >;
}
interface Socket {
  ws: Watched;
  frames: Frame[];
}

let context: BrowserContext | undefined;
let page: Page;
/** Гость встречи — второй браузер через тот же вход: медиа нужен получатель. */
let guestContext: BrowserContext | undefined;
let inMeeting = false;
const seen: Seen[] = [];
const failed: { url: string; error: string; at: number }[] = [];
const pending: Promise<void>[] = [];
const sockets: Socket[] = [];
/** Когда сеть страницы последний раз что-то сделала: ответ или срыв. */
let lastActivity = 0;
/** Вход сокета событий приложения — из его же первого пакета; в отчёт и в ошибки не попадает. */
let auth: { roomId: string; credential: string } | undefined;

/** Ответы, у которых адрес ещё читается, — дождаться, прежде чем проверять. */
async function settled() {
  while (pending.length) await Promise.all(pending.splice(0));
}

/**
 * Тишина в сети 2 с. Не `networkidle`: замер узлов (`media/node-probe.ts`) не читает тело `/api/v1/ping`, и такие
 * запросы для Chromium не кончаются никогда.
 */
async function quiet() {
  await expect
    .poll(() => Date.now() - lastActivity, {
      message: 'сеть страницы не затихла',
      timeout: 20000,
      intervals: [500],
    })
    .toBeGreaterThan(2000);
  await settled();
}

/** Каждый ответ имени продукта с `since` пришёл с адреса входа на 443 и ни один — не ошибкой. */
async function allThroughEntry(since: number) {
  await settled();
  const product = seen.filter((s) => s.at >= since && isProduct(s.url));
  expect(product.length, 'ни одного ответа имени продукта').toBeGreaterThan(0);
  expect(
    product
      .filter((s) => s.address !== `${ENTRY}:443`)
      .map((s) => `${where(s.url)} ← ${s.address ?? 'адрес неизвестен'}`),
    `ответы имени продукта мимо входа ${ENTRY}:443`,
  ).toEqual([]);
  expect(
    product.filter((s) => s.status >= 400).map((s) => `${s.status} ${where(s.url)}`),
    'ответы имени продукта с ошибкой',
  ).toEqual([]);
  return product.length;
}

const events = () => sockets.filter((s) => s.ws.url() === `wss://${NAME}/api/v1/events`);
const signaling = () => sockets.filter((s) => s.ws.url().startsWith(`wss://${NAME}/rtc`));

/** Браузер через вход: каждый его ответ и срыв — в общий журнал. */
async function watched(browser: Browser) {
  const created = await browser.newContext({
    permissions: ['camera', 'microphone'],
    viewport: { width: 1440, height: 900 },
    // Ответ из service worker не знает адреса сервера: страница ходит в сеть сама, каждый запрос виден с адресом.
    serviceWorkers: 'block',
  });
  // Узел встречи — `main` (`core/node-choice.ts`, MANUAL_NODE_KEY): сигналинг его SFU идёт по имени продукта.
  await created.addInitScript((name) => {
    if (location.hostname === name) localStorage.setItem('cord:node:manual', 'main');
  }, NAME);
  created.on('response', (response) => {
    const at = (lastActivity = Date.now());
    pending.push(
      response
        .serverAddr()
        .catch(() => null)
        .then((address) => {
          const offset = response.headers()['upload-offset'];
          seen.push({
            url: response.url(),
            method: response.request().method(),
            status: response.status(),
            address: address ? `${address.ipAddress}:${address.port}` : null,
            offset: offset === undefined ? null : Number(offset),
            at,
          });
        }),
    );
  });
  created.on('requestfailed', (request) => {
    const at = (lastActivity = Date.now());
    const error = request.failure()?.errorText ?? '?';
    // Отправка аналитики идёт с `keepalive` (`core/insight.ts`): Chromium отдаёт её браузеру и снимает со страницы —
    // ERR_ABORTED уже после ответа 204. Тела у такого ответа нет, обрывать нечего; всё прочее — срыв.
    pending.push(
      request
        .response()
        .catch(() => null)
        .then((response) => {
          if (response?.status() !== 204) failed.push({ url: request.url(), error, at });
        }),
    );
  });
  return created;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(60_000);
  if (!ENTRY || !BASE)
    throw new Error(
      'CORD_ENTRY_STRICT=1 без PLAYWRIGHT_BASE_URL или CORD_ENTRY_IP: проверять нечего — задайте оба',
    );
  const refused = await entryAnswers(ENTRY, NAME);
  if (refused) {
    const why = `${ENTRY}:443 не отдаёт ${NAME}: ${refused} — вход не выкачен или сломан`;
    if (STRICT) throw new Error(why);
    console.log(`[entry] пропуск: ${why}`);
    test.skip(true, why);
  }
  context = await watched(browser);
  page = await context.newPage();
  // Сокеты — только ведущего: счёт сокетов событий в простое — его.
  page.on('websocket', (ws) => {
    const socket: Socket = { ws, frames: [] };
    sockets.push(socket);
    const note = (sent: boolean) => (frame: { payload: string | Buffer }) => {
      if (typeof frame.payload !== 'string') return;
      try {
        const packet = JSON.parse(frame.payload) as Frame['packet'];
        if (sent && packet.type === 'auth' && !auth && packet.roomId && packet.credential)
          auth = { roomId: packet.roomId, credential: packet.credential };
        // Пропуск не хранится в журнале кадров: журнал печатается в ошибках.
        const { credential: _, ...shown } = packet;
        socket.frames.push({ at: Date.now(), sent, packet: shown });
      } catch {
        /* Не JSON — сигналинг LiveKit идёт двоичным protobuf, его кадры здесь не разбираются. */
      }
    };
    ws.on('framesent', note(true));
    ws.on('framereceived', note(false));
  });
});

test.afterAll(async () => {
  test.setTimeout(60_000);
  if (context && inMeeting)
    try {
      await page.evaluate(() => (window as unknown as { __silent?: { ws: WebSocket } }).__silent?.ws.close());
      await page.getByRole('button', { name: 'Настройки и действия' }).click();
      await page.getByRole('menuitem', { name: 'Завершить для всех' }).click();
      await expect(page.getByRole('heading', { name: 'Встреча завершена' })).toBeVisible({ timeout: 15000 });
    } catch (error) {
      console.log(`[entry] встречу завершить не вышло — она закроется сама: ${String(error).split('\n')[0]}`);
    }
  await guestContext?.close();
  await context?.close();
});

test('страница через вход: главная, сборка, ни одной ошибки, каждый ответ — с адреса входа', async () => {
  test.setTimeout(60_000);
  const since = Date.now();
  const document = await page.goto('/');
  expect(document?.status()).toBe(200);
  expect(await document?.serverAddr()).toEqual({ ipAddress: ENTRY, port: 443 });
  await expect(page.getByRole('main').getByRole('textbox', { name: 'Код встречи или ссылка' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Новая встреча/ })).toBeVisible({ timeout: 25000 });
  const build = (await page.locator('meta[name="cord-build"]').getAttribute('content'))?.trim();
  expect(build, 'meta cord-build пуст: страница не из выкаченной сборки').toBeTruthy();
  // Главная дозагружает части и замеряет узлы — дождаться тишины, потом считать.
  await quiet();
  expect(
    seen.filter((s) => s.at >= since && s.status >= 400).map((s) => `${s.status} ${where(s.url)}`),
    'ответы с ошибкой',
  ).toEqual([]);
  expect(
    failed.filter((f) => f.at >= since).map((f) => `${where(f.url)}: ${f.error}`),
    'сорванные запросы',
  ).toEqual([]);
  const count = await allThroughEntry(since);
  console.log(`[entry] страница: сборка ${build}, ${count} ответов имени продукта — все с ${ENTRY}:443`);
});

test('API и сокет через вход: capabilities, встреча на main, ping сокета событий, сигналинг SFU', async () => {
  test.setTimeout(90_000);
  const since = Date.now();
  const capabilities = await page.evaluate(async () => {
    const response = await fetch('/api/v1/capabilities', { cache: 'no-store' });
    return {
      status: response.status,
      nodes: ((await response.json()) as { nodes?: { id: string }[] }).nodes,
    };
  });
  expect(capabilities.status).toBe(200);
  expect(capabilities.nodes?.map((n) => n.id)).toContain('main');

  await page.getByRole('button', { name: /Новая встреча/ }).click();
  await page.getByLabel('Ваше имя').fill('Вход');
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/rooms',
    { timeout: 30000 },
  );
  await page.getByRole('button', { name: 'Начать встречу' }).click();
  const room = await created;
  expect(room.status(), 'создание встречи').toBeLessThan(300);
  inMeeting = true;
  const admission = (await room.json()) as { snapshot?: { mediaNode?: string }; nodeFallback?: unknown };
  expect(admission.nodeFallback, 'ядро заменило узел').toBeUndefined();
  expect(admission.snapshot?.mediaNode).toBe('main');
  await expect(page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 30000 });

  // Сокет событий приложения: вошёл и ответил на ping тем же requestId.
  await expect.poll(() => events().length, { timeout: 10000 }).toBeGreaterThan(0);
  const answered = () =>
    events().some((s) => {
      const asked = new Set(
        s.frames.filter((f) => f.sent && f.packet.type === 'ping').map((f) => f.packet.requestId),
      );
      return s.frames.some((f) => !f.sent && f.packet.type === 'pong' && asked.has(f.packet.requestId));
    });
  await expect.poll(answered, { message: 'pong на ping сокета событий', timeout: 15000 }).toBe(true);
  expect(events().some((s) => s.frames.some((f) => !f.sent && f.packet.type === 'authenticated'))).toBe(true);
  expect(auth, 'пакет входа сокета событий').toBeDefined();

  // Сигналинг SFU узла `main` — по имени продукта, то есть через вход; соединение живо.
  expect(
    signaling().map((s) => where(s.ws.url())),
    'сигналинг SFU по имени продукта',
  ).not.toEqual([]);
  expect(
    signaling().some((s) => !s.ws.isClosed()),
    'открытый сокет сигналинга',
  ).toBe(true);

  const count = await allThroughEntry(since);
  console.log(
    `[entry] API и сокет: встреча на main, pong получен, сигналинг ${signaling()
      .map((s) => where(s.ws.url()))
      .join(', ')}; ${count} ответов имени продукта — все с ${ENTRY}:443`,
  );
});

test('загрузка через вход: 2 МиБ вложением чата — целиком, туда и обратно', async () => {
  test.setTimeout(120_000);
  const since = Date.now();
  const bytes = randomBytes(FILE_BYTES);
  const sha = createHash('sha256').update(bytes).digest('hex');
  await page.getByRole('button', { name: 'Чат', exact: true }).click();
  await page.locator('.chat-panel input[type="file"]').setInputFiles({
    name: FILE_NAME,
    mimeType: 'application/octet-stream',
    buffer: bytes,
  });
  await expect(page.getByRole('list', { name: 'Вложения к сообщению' })).toContainText(FILE_NAME);
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  const download = page.getByRole('button', { name: `Скачать ${FILE_NAME}` });
  await expect(download).toBeVisible({ timeout: 90000 });

  // tusd принял всё: куски PATCH подтверждены, последнее смещение — весь файл.
  await settled();
  const tus = seen.filter(
    (s) => s.at >= since && isProduct(s.url) && new URL(s.url).pathname.startsWith('/uploads/'),
  );
  const patches = tus.filter((s) => s.method === 'PATCH');
  expect(patches.length, 'куски tus (PATCH /uploads/…)').toBeGreaterThanOrEqual(FILE_BYTES / (512 * 1024));
  expect(Math.max(...patches.map((s) => s.offset ?? 0)), 'подтверждённое смещение tus').toBe(FILE_BYTES);
  // Обратно — кнопкой «Скачать»: байты те же.
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), download.click()]);
  const back = await readFile((await file.path())!);
  expect(back.length).toBe(FILE_BYTES);
  expect(createHash('sha256').update(back).digest('hex'), 'скачанное совпадает с отправленным').toBe(sha);

  const count = await allThroughEntry(since);
  console.log(
    `[entry] загрузка: ${FILE_BYTES} байт, ${patches.length} кусков tus, смещение ${FILE_BYTES}, обратно — тот же sha256; ${count} ответов имени продукта — все с ${ENTRY}:443`,
  );
});

test('простой через вход: сокет событий через 3 минуты без действий жив и получает событие', async () => {
  test.setTimeout(IDLE_MS + 120_000);
  expect(auth).toBeDefined();
  // Приложение пингует свой сокет каждые 2 с — он в простое не бывает. Тихий сокет того же участника входит и
  // молчит все три минуты: так видно, не рвёт ли простаивающее соединение вход (layer4 `msk`, порт входа ядра).
  const before = events().length;
  await page.evaluate(
    ({ url, roomId, credential }) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url);
        const log = {
          frames: [] as { at: number; data: string }[],
          closed: null as null | { code: number; at: number },
        };
        (window as unknown as { __silent: unknown }).__silent = { ws, log };
        const timer = setTimeout(() => reject(new Error('тихий сокет не вошёл за 10 с')), 10000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', roomId, credential, after: -1 }));
        ws.onmessage = (message) => {
          log.frames.push({ at: Date.now(), data: String(message.data) });
          if ((JSON.parse(String(message.data)) as { type?: string }).type === 'authenticated') {
            clearTimeout(timer);
            resolve();
          }
        };
        ws.onclose = (event) => {
          log.closed = { code: event.code, at: Date.now() };
          clearTimeout(timer);
          reject(new Error(`тихий сокет закрыт при входе: ${event.code}`));
        };
      }),
    { url: `wss://${NAME}/api/v1/events`, ...auth! },
  );
  const app = events().find(
    (s) => !s.ws.isClosed() && s.frames.some((f) => !f.sent && f.packet.type === 'authenticated'),
  );
  expect(app, 'открытый сокет событий приложения').toBeDefined();

  const idleFrom = Date.now();
  await page.waitForTimeout(IDLE_MS);
  const woke = Date.now();
  const marker = `после простоя ${woke}`;
  const silentDuringIdle = await page.evaluate(
    (from) =>
      (window as unknown as { __silent: { log: { frames: { at: number }[] } } }).__silent.log.frames.filter(
        (f) => f.at >= from,
      ).length,
    idleFrom,
  );

  // Событие после простоя: сообщение в чат.
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(marker);
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(page.getByText(marker, { exact: true })).toBeVisible({ timeout: 15000 });

  const carries = (packet: unknown) => JSON.stringify(packet).includes(marker);
  await expect
    .poll(
      () =>
        app!.frames.some((f) => !f.sent && f.at >= woke && f.packet.type === 'event' && carries(f.packet)),
      {
        message: 'событие в сокете приложения',
        timeout: 15000,
      },
    )
    .toBe(true);
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ from, text }) => {
            const { ws, log } = (
              window as unknown as {
                __silent: { ws: WebSocket; log: { frames: { at: number; data: string }[]; closed: unknown } };
              }
            ).__silent;
            const got = log.frames.some((f) => {
              if (f.at < from) return false;
              const packet = JSON.parse(f.data) as { type?: string };
              return packet.type === 'event' && JSON.stringify(packet).includes(text);
            });
            return { open: ws.readyState === WebSocket.OPEN && !log.closed, got };
          },
          { from: woke, text: marker },
        ),
      { message: 'тихий сокет жив и получил событие', timeout: 15000 },
    )
    .toEqual({ open: true, got: true });
  // Сокет приложения тот же — без обрыва и переподключения за весь простой; единственный новый — тихий.
  expect(app!.ws.isClosed()).toBe(false);
  expect(events().length, 'новые сокеты событий за простой').toBe(before + 1);
  await expect(page.locator('[data-media-status="connected"]')).toBeVisible();

  const count = await allThroughEntry(idleFrom);
  console.log(
    `[entry] простой ${IDLE_MS / 1000} с: сокет приложения без переподключения, тихий сокет отправил 0 кадров и принял ${silentDuringIdle} за простой, событие дошло обоим; ${count} ответов имени продукта — все с ${ENTRY}:443`,
  );
});

/** Значение строки «подпись — значение» в «Диагностике» (как в `turn-tls.spec.ts`). */
const metric = (scope: Locator, label: string) =>
  scope
    .locator('.diagnostics-metric')
    .filter({ has: scope.page().locator('dt', { hasText: new RegExp(`^${label}$`) }) })
    .locator('dd')
    .first();

test('медиа у вошедших через вход: гость по приглашению видит камеру и слышит ведущего', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const since = Date.now();
  // Последним: провал медиа гостя не должен заслонять загрузку и простой. Приглашение — не новая встреча: предел 10
  // в час не тратится.
  await page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
  const invitation = await page.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
  expect(new URL(invitation).hostname).toBe(NAME);
  guestContext = await watched(browser);
  const guest = await guestContext.newPage();
  await guest.goto(invitation);
  await guest.getByLabel('Ваше имя').fill('Гость');
  await guest.getByRole('button', { name: 'Войти во встречу' }).click();
  await expect(guest.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 30000 });

  await page.getByRole('button', { name: 'Включить камеру', exact: true }).click();
  await page.getByRole('button', { name: 'Включить микрофон', exact: true }).click();
  // Кадры идут, а не один застывший: счётчик показанных растёт.
  const camera = guest.locator('video[aria-label="Камера: Вход"]');
  await expect
    .poll(() => camera.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30000 })
    .toBeGreaterThan(0);
  const frames = () => camera.evaluate((v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames);
  const shown = await frames();
  await expect.poll(frames, { timeout: 20000 }).toBeGreaterThan(shown + 30);
  await expect.poll(() => guest.locator('audio').count(), { timeout: 15000 }).toBeGreaterThan(0);

  // Путь медиа — свой, мимо входа (адрес SFU ядра или `turn-de`); здесь он только называется.
  await guest.getByRole('button', { name: 'Настройки и действия' }).click();
  await guest.getByRole('menuitem', { name: /^Диагностика/ }).click();
  const dialog = guest.getByRole('dialog', { name: 'Диагностика' });
  await expect(metric(dialog, 'Путь медиа')).not.toHaveText(/^$|Путь не определён/, { timeout: 15000 });
  const path = (await metric(dialog, 'Путь медиа').innerText()).trim();
  await guest.keyboard.press('Escape');

  const count = await allThroughEntry(since);
  console.log(
    `[entry] медиа: гость видит камеру ведущего (кадры растут) и получает звук; путь медиа у гостя — «${path}»; ${count} ответов имени продукта у обоих — все с ${ENTRY}:443`,
  );
});
