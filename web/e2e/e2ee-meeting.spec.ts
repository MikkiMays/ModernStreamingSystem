import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { EncryptionDebug } from '../src/core/meeting-encryption';
import { chromiumArgs } from './browsers';
import { endMeeting } from './end-meeting';

/**
 * Шифрованная встреча (Р-194) настоящими браузерами через настоящий SFU: ссылка, код, перезагрузка, возврат новой
 * строкой, уход — и отказ идти в открытую встречу по ссылке шифрованной.
 *
 * Идёт там, где сервер такие встречи предлагает (`capabilities.e2ee`), то есть на стенде; иначе сценарий себя
 * пропускает. Встречу создаёт плита «Шифрованная встреча» на главной. Что происходит, сценарий читает со знака, экрана
 * ожидания и вопроса у двери, а чего на экране нет — через `window.__cordE2ee`, его открывает флаг разработчика: там
 * номера строк и числа, ни имён, ни ключей. Кто кого видит и слышит, решают `getStats()` соединений: картинка на плитке
 * бывает и прежней.
 */

interface Kept {
  __cordE2ee?: EncryptionDebug;
  __connections: RTCPeerConnection[];
  /** Все, о ком это устройство хоть раз спрашивало человека. */
  __asked: string[];
  __samePage?: boolean;
  __named?: boolean;
  /** Мгновения этой страницы: нажал «войти», нажал «впустить», первый открытый кадр видео и первый звук. */
  __at: Partial<Record<'enter' | 'admit' | 'video' | 'sound', number>>;
}

/** Даёт ли сервер новым шифрованным встречам чат. */
let withChat = false;
/** И принимает ли он в этом чате файлы. */
let withFiles = false;
test.beforeEach(async ({ request }) => {
  const { e2ee, e2eeChat, e2eeFiles } = (await (await request.get('/api/v1/capabilities')).json()) as {
    e2ee?: string;
    e2eeChat?: boolean;
    e2eeFiles?: boolean;
  };
  test.skip(!e2ee || e2ee === 'off', 'сервер шифрованных встреч не предлагает');
  withChat = e2eeChat === true;
  withFiles = e2eeFiles === true;
});

/** Человек: своя страница, свой журнал сети. */
async function person(browser: Browser, name: string, developer = true) {
  // Разрешения Firefox получает настройками профиля, а такие слова ему незнакомы.
  const permissions = browser.browserType().name() === 'chromium' ? ['camera', 'microphone'] : [];
  const context = await browser.newContext({ permissions, viewport: { width: 1280, height: 900 } });
  await context.addInitScript((flag) => {
    if (flag) localStorage.setItem('cord:dev:e2ee', '1');
    // Поддельный тон микрофона шумоподавление режет как шум, а слышать его здесь и нужно. Остальная обработка — как у
    // всех: без неё Chromium отдаёт дорожку в два канала, и приёмник придерживает её начало, как музыку (R182).
    const audio = { suppression: 'off', suppressionChosen: true };
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ audio }));
    const kept = window as unknown as Kept;
    kept.__connections = [];
    kept.__asked = [];
    kept.__at = {};
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args: ConstructorParameters<typeof RTCPeerConnection>) {
      const connection = new Native(...args);
      kept.__connections.push(connection);
      return connection;
    } as unknown as typeof RTCPeerConnection;
    window.RTCPeerConnection.prototype = Native.prototype;
    // Вопрос мог и мелькнуть: был ли он хоть раз, решает запись, а не взгляд в конце.
    setInterval(() => {
      for (const row of kept.__cordE2ee?.state()?.view?.ask ?? [])
        if (!kept.__asked.includes(row)) kept.__asked.push(row);
    }, 50);
    document.addEventListener(
      'click',
      ({ target }) => {
        const said = (target as Element | null)?.closest?.('button')?.textContent ?? '';
        if (said.includes('Войти во встречу')) kept.__at.enter = Date.now();
        if (said === 'Впустить') kept.__at.admit = Date.now();
      },
      true,
    );
    let busy = false;
    setInterval(() => {
      if (busy || (kept.__at.video && kept.__at.sound)) return;
      busy = true;
      void Promise.all(kept.__connections.map((connection) => connection.getStats()))
        .then((reports) => {
          for (const one of reports.flatMap((report) => [...report.values()])) {
            if (one.type !== 'inbound-rtp') continue;
            if (one.framesDecoded > 0) kept.__at.video ??= Date.now();
            if (one.kind === 'audio' && one.jitterBufferEmittedCount > 0) kept.__at.sound ??= Date.now();
          }
        })
        .finally(() => (busy = false));
    }, 50);
  }, developer);
  const page = await context.newPage();
  return { name, context, page, sent: outgoing(page), scripts: scripts(page) };
}
type Person = Awaited<ReturnType<typeof person>>;

/** Всё, что страница отдаёт сети: адреса, заголовки и тела запросов, кадры сокетов. */
function outgoing(page: Page): string[] {
  const sent: string[] = [];
  page.on('request', (request) =>
    sent.push(
      `${request.method()} ${request.url()}\n${JSON.stringify(request.headers())}\n${request.postDataBuffer()?.toString('latin1') ?? ''}`,
    ),
  );
  page.on('websocket', (socket) => {
    sent.push(socket.url());
    socket.on('framesent', ({ payload }) =>
      sent.push(typeof payload === 'string' ? payload : payload.toString('latin1')),
    );
  });
  return sent;
}

/**
 * Какие из сценариев, полученных страницей, — файлы связки: узнаются по имени блокировки сеанса ключей, оно одно и в
 * исходнике, и в сборке. Из ответов берутся только адреса, а тело каждого в конце ещё раз читает сама страница.
 *
 * `response.text()` здесь не годится. Firefox не отдаёт им сжатое (у нас zstd, но и gzip, и br), пришедшее через
 * service worker: `NS_ERROR_INVALID_CONTENT_ENCODING`; а так приходят все поздние части сборки, и связка с ними.
 * Chromium о теле, оборванном перезагрузкой, может не ответить вовсе. Адрес же читается, чем бы ни кончился первый
 * ответ — обрывом или переадресацией. И читает его страница, а не `page.request`: на dev-сервер
 * (`scripts/stand-dev.mjs`) Chromium ведёт правило, которого тот не знает, — вместо исходника он получил бы от стенда
 * главную страницу.
 *
 * Непрочитанное — не ответ: такие адреса названы отдельно, и проверка с ними не проходит.
 */
function scripts(page: Page) {
  const urls = new Set<string>();
  page.on('response', (response) => {
    if (/\.(js|ts|tsx|mjs)(\?|$)/.test(response.url())) urls.add(response.url());
  });
  return () =>
    page.evaluate(
      async (addresses) => {
        const glue: string[] = [];
        const unread: string[] = [];
        const read = async (url: string) => {
          const response = await fetch(url);
          const type = response.headers.get('content-type') ?? '';
          if (!response.ok || !type.includes('javascript')) throw new Error(`${response.status} ${type}`);
          if ((await response.text()).includes('cord-e2ee-pub:')) glue.push(url);
        };
        const refuse = (url: string) => (error: unknown) => unread.push(`${url}: ${error}`);
        // Дважды: смена сети на машине (поднялся контейнер) обрывает у Chromium всё, что шло в этот миг.
        const twice = (url: string) => read(url).catch(() => read(url));
        await Promise.all(addresses.map((url) => twice(url).catch(refuse(url))));
        return { read: addresses.length - unread.length, glue, unread };
      },
      [...urls],
    );
}

/** Проверка мягкая: неудача у одного не прячет ни остальных людей, ни остальные проверки. */
async function glueIs(loaded: boolean, { name, scripts }: Person) {
  const { read, glue, unread } = await scripts();
  expect.soft(unread, `${name}: сценарии, которые не прочитаны`).toEqual([]);
  expect.soft(read, `${name}: прочитано сценариев`).toBeGreaterThan(10);
  if (loaded) expect.soft(glue, `${name}: файлы связки`).not.toEqual([]);
  else expect.soft(glue, `${name}: файлы связки`).toEqual([]);
}

const connected = (page: Page) =>
  expect(page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25_000 });

async function turnOn(page: Page) {
  await page.getByRole('button', { name: 'Включить камеру', exact: true }).click();
  await page.getByRole('button', { name: 'Включить микрофон', exact: true }).click();
}

async function create({ page, name }: Person, encrypted: boolean) {
  await page.goto('/');
  const plate = encrypted ? 'Шифрованная встреча' : 'Новая встреча';
  await page.getByRole('button', { name: plate, exact: true }).click();
  await page.getByLabel('Ваше имя').fill(name);
  await page.getByRole('button', { name: 'Начать встречу' }).click();
  await connected(page);
}

async function enter({ page, name }: Person) {
  await page.getByLabel('Ваше имя').fill(name);
  // Человек проводит на экране входа секунды, и к нажатию страница догрузилась. Без них замер входа мерил бы её загрузку.
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: 'Войти во встречу' }).click();
}

/** Ссылка приглашения — та, что видит и копирует человек. */
async function invitation(page: Page) {
  await page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
  const link = await page.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
  return link;
}

const state = (page: Page) => page.evaluate(() => (window as unknown as Kept).__cordE2ee?.state() ?? null);
const view = async (page: Page) => (await state(page))?.view ?? null;
const asked = (page: Page) => page.evaluate(() => (window as unknown as Kept).__asked);
/** Слова знака в шапке; у открытой встречи знака нет. */
const mark = (page: Page) => page.locator('.encryption-mark__label');
/** Вопрос у двери: кнопка слушает нажатие, когда карточка отстояла на месте, — ждёт этого сам щелчок. */
const door = (page: Page, name: string) =>
  page.getByRole('group', { name: new RegExp(`^Гость назвался „\\s*${name}\\s*“$`) });
const admit = (page: Page, name: string) =>
  door(page, name)
    .getByRole('button', { name: `Впустить ${name}` })
    .click();
/**
 * Что прошло через слой с начала встречи: `sealed` — кадры, которые устройство зашифровало, `opened` — открытые своим
 * ключом (открыть незашифрованный нельзя), `foreign` — зашифрованные, но без ключа. Звук и картинка — порознь: в сумме
 * одно спрятало бы другое, прошедшее мимо слоя. `broken` — всё, что не похоже на зашифрованный кадр или подделано. Из
 * кадров без ключа `overtaken` отпущены сразу, `expired` простояли в очереди весь срок.
 */
const wire = (page: Page) =>
  page.evaluate(async () => {
    const told = (await (window as unknown as Kept).__cordE2ee?.metrics()) ?? {};
    const count = (...names: string[]) => names.reduce((sum, name) => sum + (told[`media.${name}`] ?? 0), 0);
    const each = (...names: string[]) => ({
      sound: count(...names.map((name) => `audio.${name}`)),
      picture: count(...names.map((name) => `video.${name}`)),
    });
    return {
      sealed: each('send.sealed'),
      opened: each('receive.opened'),
      foreign: each('receive.noKey', 'receive.unknownKey'),
      broken: count('receive.malformed', 'receive.auth'),
      overtaken: count('receive.overtaken'),
      expired: count('receive.expired'),
    };
  });
type Each = Record<'sound' | 'picture', number>;
const some = ({ sound, picture }: Each) => ({ sound: sound > 0, picture: picture > 0 });
/** Через слой прошли и звук, и картинка — в обе стороны. */
const throughLayer = async ({ page, name }: Person) => {
  const { sealed, opened, broken } = await wire(page);
  const both = { sound: true, picture: true };
  expect({ sealed: some(sealed), opened: some(opened), broken }, name).toEqual({
    sealed: both,
    opened: both,
    broken: 0,
  });
};
/** Замеры — в отчёт прогона: сами по себе они ничего не решают. */
async function measured(road: string, { page }: Person, from: Person, since: 'enter' | 'admit') {
  await expect.poll(() => page.evaluate(() => !!(window as unknown as Kept).__at.video)).toBe(true);
  const { overtaken, expired } = await wire(page);
  const [here, there] = await Promise.all(
    [page, from.page].map((one) => one.evaluate(() => (window as unknown as Kept).__at)),
  );
  const start = there![since]!;
  const { video, sound } = here!;
  const description = `${road}: картинка ${video! - start} мс, звук ${sound ? sound - start : '—'} мс; обогнано ${overtaken}, по сроку ${expired}`;
  test.info().annotations.push({ type: 'замер', description });
}
const sending = async (page: Page) => (await view(page))?.send?.active ?? 0;

/**
 * Что доходит до человека за полторы секунды: `sees` — чьи камеры декодируются, `hears` — сколько голосов звучит: их
 * кадры дошли до декодера, и на выходе не тишина. Тишину Chromium узнаёт по самой дорожке: `totalAudioEnergy` у него
 * здесь всегда ноль — Cord играет звук через WebAudio, а у элемента громкость нулевая. Firefox — наоборот: без
 * устройства вывода AudioContext у него стоит, зато энергию декодированного он считает;
 * `opened` — сколько дорожек открывается вообще, `closed` — сколько идёт пакетами, но не открывается.
 */
const reaches = (page: Page) =>
  page.evaluate(async () => {
    type Track = { packets: number; media: number; energy: number; kind: string };
    const sample = async () => {
      const tracks = new Map<string, Track>();
      for (const connection of (window as unknown as Kept).__connections) {
        if (connection.connectionState === 'closed') continue;
        for (const one of (await connection.getStats()).values()) {
          if (one.type !== 'inbound-rtp') continue;
          // У звука — вышедшее из буфера, а не `totalSamplesReceived`: заглушку на месте кадра тот считает тоже.
          const media = one.kind === 'video' ? one.framesDecoded : one.jitterBufferEmittedCount;
          tracks.set(one.trackIdentifier, {
            packets: one.packetsReceived,
            media: media ?? 0,
            energy: one.totalAudioEnergy ?? 0,
            kind: one.kind,
          });
        }
      }
      return tracks;
    };
    const context = new AudioContext();
    const levels = new Map<string, () => number>();
    for (const connection of (window as unknown as Kept).__connections)
      for (const { track } of connection.connectionState === 'closed' ? [] : connection.getReceivers()) {
        if (track.kind !== 'audio' || track.readyState !== 'live') continue;
        const analyser = context.createAnalyser();
        context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
        const wave = new Float32Array(analyser.fftSize);
        let peak = 0;
        levels.set(track.id, () => {
          analyser.getFloatTimeDomainData(wave);
          return (peak = Math.max(peak, ...wave.map(Math.abs)));
        });
      }
    const before = await sample();
    for (let passed = 0; passed < 1500; passed += 30) {
      for (const level of levels.values()) level();
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    const after = await sample();
    await context.close();
    const grown = (id: string, of: 'packets' | 'media' | 'energy') =>
      (after.get(id)?.[of] ?? 0) - (before.get(id)?.[of] ?? 0) > 0;
    const loud = (id: string) => (levels.get(id)?.() ?? 0) > 0.001 || grown(id, 'energy');
    const open = [...after.keys()].filter((id) => grown(id, 'media'));
    const sees = [...document.querySelectorAll<HTMLVideoElement>('video[aria-label^="Камера: "]')]
      .filter((video) => {
        const track = (video.srcObject as MediaStream | null)?.getVideoTracks()[0];
        return !!track && open.includes(track.id);
      })
      .map((video) => video.getAttribute('aria-label')!.replace('Камера: ', ''));
    return {
      opened: open.length,
      sees: [...new Set(sees)].sort(),
      hears: open.filter((id) => after.get(id)!.kind === 'audio' && loud(id)).length,
      closed: [...after.keys()].filter((id) => grown(id, 'packets') && !grown(id, 'media')).length,
    };
  });
const reached = (page: Page, message: string) =>
  expect.poll(() => reaches(page), { message, timeout: 30_000, intervals: [500] });

test('шифрованная встреча: ссылка, код, перезагрузка, возврат новой строкой, уход', async ({ browser }) => {
  test.setTimeout(300_000);
  const [anna, boris, vera] = [
    await person(browser, 'Анна'),
    await person(browser, 'Борис'),
    await person(browser, 'Вера'),
  ];
  const everyone = [anna, boris, vera];
  try {
    const { link, secret, code } = await test.step('1. ссылка на экране несёт секрет', async () => {
      await create(anna, true);
      await turnOn(anna.page);
      await expect.poll(async () => (await state(anna.page))?.phase).toBe('running');
      expect((await state(anna.page))!.hasLink).toBe(true);
      const link = await invitation(anna.page);
      const secret = /[#&]k=([A-Za-z0-9_-]{22})(?:&|$)/.exec(link)?.[1];
      // Самой ссылки в сообщении об ошибке быть не должно: журнал прогона видят не только участники.
      expect(!!secret, 'в ссылке приглашения есть секрет').toBe(true);
      const code = await anna.page.getByRole('button', { name: 'Код встречи', exact: true }).innerText();
      return { link, secret: secret!, code: code.trim() };
    });

    const first = await test.step('2. вошёл по полной ссылке: видят и слышат друг друга', async () => {
      await boris.page.goto(link);
      await enter(boris);
      await connected(boris.page);
      await turnOn(boris.page);
      await reached(anna.page, 'Анна принимает Бориса').toMatchObject({ sees: ['Борис'], hears: 1 });
      await reached(boris.page, 'Борис принимает Анну').toMatchObject({ sees: ['Анна'], hears: 1 });
      await measured('по ссылке, от «войти»', boris, boris, 'enter');
      for (const one of [anna, boris]) {
        await expect(mark(one.page)).toHaveText('Зашифровано');
        expect((await view(one.page))?.overall).toBe('ok');
        expect(await asked(one.page)).toEqual([]);
        await throughLayer(one);
      }
      await anna.page.getByRole('button', { name: 'Чат', exact: true }).click();
      const field = anna.page.getByRole('textbox', { name: 'Сообщение', exact: true });
      if (withChat) await expect(field).toBeEnabled();
      else {
        await expect(anna.page.getByText('Чат в зашифрованной встрече пока выключен')).toBeVisible();
        await expect(field).toHaveCount(0);
      }
      await anna.page.getByRole('button', { name: 'Чат', exact: true }).click();
      const [row] = (await view(anna.page))!.rcp;
      return row!;
    });

    const guest = await test.step('3. вошла по коду: без согласия кадров не открывает', async () => {
      await vera.page.goto('/');
      await vera.page.getByLabel('Код встречи или ссылка').fill(code.replaceAll('-', ''));
      await vera.page.getByRole('button', { name: 'Присоединиться', exact: true }).click();
      await enter(vera);
      await connected(vera.page);
      for (const { page } of [anna, boris])
        await expect.poll(async () => (await view(page))?.ask.length, { timeout: 20_000 }).toBe(1);
      const [row] = (await view(anna.page))!.ask;
      expect((await view(boris.page))!.ask).toEqual([row]);
      await expect(vera.page.getByRole('heading', { name: 'Ждём, пока вас впустят' })).toBeVisible();
      await expect(mark(vera.page)).toHaveText('Ждём, пока вас впустят');
      for (const { page } of [anna, boris]) {
        await expect(door(page, vera.name)).toBeVisible();
        // Её ещё не впустили — и у остальных знак прежний.
        await expect(mark(page)).toHaveText('Зашифровано');
      }
      // Пакеты идут — и ни одна дорожка не открыта.
      await expect
        .poll(
          async () => {
            const { opened, closed } = await reaches(vera.page);
            return { opened, arrives: closed > 0 };
          },
          { message: 'к Вере идут закрытые дорожки', timeout: 30_000 },
        )
        .toEqual({ opened: 0, arrives: true });
      // Без ключа посчитаны, лишь отстояв свой срок, — и звук, и картинка.
      await expect
        .poll(async () => some((await wire(vera.page)).foreign), { message: 'всё пришедшее зашифровано' })
        .toEqual({ sound: true, picture: true });
      expect(await wire(vera.page), 'и ключа к нему нет').toMatchObject({
        ...{ opened: { sound: 0, picture: 0 }, broken: 0 },
      });

      await admit(anna.page, vera.name);
      await expect.poll(async () => (await view(anna.page))?.rcp).toContain(row);
      await reached(vera.page, 'после согласия Вера принимает Анну').toMatchObject({
        sees: expect.arrayContaining(['Анна']),
      });
      // Видит ровно тех, чьё устройство её впустило: поручительства Анны устройство Бориса слушается само.
      await expect
        .poll(
          async () => {
            const admitted: string[] = [];
            for (const { name, page } of [anna, boris])
              if ((await view(page))?.rcp.includes(row!)) admitted.push(name);
            const { sees, hears } = await reaches(vera.page);
            return { same: `${sees}` === `${admitted}`, voices: hears === admitted.length };
          },
          { timeout: 30_000 },
        )
        .toEqual({ same: true, voices: true });
      await measured('по коду, от «войти»', vera, vera, 'enter');
      await measured('по коду, от «Впустить»', vera, anna, 'admit');
      expect((await wire(vera.page)).broken).toBe(0);
      await expect(mark(vera.page)).toHaveText('Зашифровано, без проверки');
      await expect(vera.page.getByRole('heading', { name: 'Ждём, пока вас впустят' })).toHaveCount(0);
      for (const { page } of [anna, boris]) {
        await expect(mark(page)).toHaveText('Не все проверены');
        // Борис не нажимал ничего: вопрос у него снят словом Анны.
        await expect(door(page, vera.name)).toHaveCount(0);
      }
      return row!;
    });

    await test.step('4. перезагрузил страницу: вернулся сам, новой строкой и без вопросов', async () => {
      const before = await sending(anna.page);
      await boris.page.reload();
      await connected(boris.page);
      await expect
        .poll(
          async () => (await view(anna.page))?.rcp.filter((row) => row !== guest && row !== first).length,
          {
            message: 'Анна выдала ключ новой строке Бориса',
            timeout: 30_000,
          },
        )
        .toBe(1);
      await expect.poll(async () => (await view(anna.page))?.rcp).not.toContain(first);
      // Перезагрузка возвращает с выключенными: включает человек.
      await turnOn(boris.page);
      await reached(boris.page, 'Борис снова принимает Анну').toMatchObject({
        sees: expect.arrayContaining(['Анна']),
      });
      await reached(anna.page, 'Анна снова принимает Бориса').toMatchObject({
        sees: expect.arrayContaining(['Борис']),
      });
      expect(await sending(anna.page), 'поколение отправки Анны выросло').toBeGreaterThan(before);
      expect(await asked(anna.page), 'о Борисе Анну не спрашивали').toEqual([guest]);
      await expect(mark(boris.page)).toHaveText('Не все проверены');
    });

    await test.step('4б. вернулась новой строкой на той же странице', async () => {
      const { page } = vera;
      await page.evaluate(() => {
        const kept = window as unknown as Kept;
        kept.__samePage = true;
        setInterval(() => {
          if (/перезагрузите страницу/i.test(document.body.innerText)) kept.__named = true;
        }, 50);
        kept.__cordE2ee!.rejoin();
      });
      await expect
        .poll(async () => (await view(anna.page))?.ask.filter((row) => row !== guest).length, {
          timeout: 30_000,
        })
        .toBe(1);
      for (const one of [anna, boris])
        await expect.poll(async () => (await view(one.page))?.rcp).not.toContain(guest);
      await connected(page);
      // Согласие прежней строке новой не наследуется: спросили снова.
      await expect(page.getByRole('heading', { name: 'Ждём, пока вас впустят' })).toBeVisible();
      await admit(anna.page, vera.name);
      await reached(page, 'Вера снова принимает Анну').toMatchObject({
        sees: expect.arrayContaining(['Анна']),
      });
      expect((await reaches(page)).hears).toBeGreaterThan(0);
      const { __samePage: same, __named: told } = await page.evaluate(() => {
        const { __samePage, __named } = window as unknown as Kept;
        return { __samePage, __named };
      });
      expect(same, 'страница та же').toBe(true);
      expect(told, 'перезагрузить страницу не просили').toBeUndefined();
    });

    await test.step('5. ушла: оставшиеся сменили ключ', async () => {
      const before = [await sending(boris.page), await sending(vera.page)];
      await anna.page.getByRole('button', { name: 'Выйти из встречи' }).click();
      for (const [index, { page }] of [boris, vera].entries())
        await expect
          .poll(() => sending(page), { message: 'поколение отправки выросло', timeout: 30_000 })
          .toBeGreaterThan(before[index]!);
      await expect.poll(() => anna.page.evaluate(() => '__cordE2ee' in window)).toBe(false);
    });

    await test.step('секрета ссылки в сети не было ни у кого', () => {
      for (const { name, sent } of everyone) {
        expect.soft(sent.length, name).toBeGreaterThan(10);
        expect
          .soft(sent.filter((said) => said.includes(secret)).length, `${name}: секрет в запросах`)
          .toBe(0);
      }
    });
    await test.step('связка загружена у каждого', async () => {
      for (const one of everyone) await glueIs(true, one);
    });
  } finally {
    await leave(everyone.map(({ context }) => context));
  }
});

/** Лента чата; панель открывается, если закрыта. */
async function chat(page: Page) {
  const log = page.getByRole('log');
  if (!(await log.isVisible())) await page.getByRole('button', { name: /^Чат(,|$)/ }).click();
  await expect(log).toBeVisible();
  return log;
}
const said = async (page: Page, text: string) =>
  (await chat(page)).locator('.message').filter({ hasText: text });
/** Сказанное видно каждому — по одному разу. */
async function everyoneReads(people: Person[], text: string, timeout = 30_000) {
  for (const { page, name } of people)
    await expect(await said(page, text), `${name} читает`).toHaveCount(1, { timeout });
}
async function write({ page }: Person, text: string) {
  await chat(page);
  const field = page.getByRole('textbox', { name: 'Сообщение', exact: true });
  await field.fill(text);
  await field.press('Enter');
}
/**
 * Слово нигде, кроме экрана. Ищется и само, и как base64: конверт едет им, и текст, по ошибке не зашифрованный, был бы
 * виден только так. Слово — латиницей, чтобы в любой кодировке выглядеть одинаково.
 */
function traces(places: string[], word: string): number {
  const inside = [0, 1, 2].map((shift) => {
    const whole = Buffer.from(`${'\0'.repeat(shift)}${word}`)
      .toString('base64')
      .replace(/=+$/, '');
    // Крайние знаки зависят от соседей.
    return whole.slice(shift ? shift + 1 : 0, -1);
  });
  return places.filter((place) => {
    const plain = place.replaceAll('-', '+').replaceAll('_', '/');
    return place.includes(word) || inside.some((code) => plain.includes(code));
  }).length;
}

test('чат шифрованной встречи: двое, вошедшая по ссылке, вошедший по коду, уход и перезагрузка', async ({
  browser,
}) => {
  test.skip(!withChat, 'сервер чата шифрованным встречам не даёт');
  test.setTimeout(240_000);
  const [anna, boris, vera, gleb] = [
    await person(browser, 'Анна'),
    await person(browser, 'Борис'),
    await person(browser, 'Вера'),
    await person(browser, 'Глеб'),
  ];
  const everyone = [anna, boris, vera, gleb];
  /** Пришедшее и журнал каждой страницы; ушедшее пишет `outgoing`. */
  const heard = new Map(everyone.map(({ name }) => [name, [] as string[]]));
  for (const { page, name } of everyone) {
    const told = heard.get(name)!;
    page.on('console', (line) => told.push(`${line.text()} ${JSON.stringify(line.location())}`));
    page.on('pageerror', (error) => told.push(`${error}`));
    page.on('websocket', (socket) =>
      socket.on('framereceived', ({ payload }) =>
        told.push(typeof payload === 'string' ? payload : payload.toString('latin1')),
      ),
    );
  }
  // Разные в каждом прогоне и различимые между собой: по ним и ищется след.
  const run = Math.random().toString(36).slice(2, 8);
  const words = {
    ...{ hello: `firstkedr${run}`, answer: `secondkedr${run}`, late: `thirdkedr${run}` },
    ...{ door: `fourthkedr${run}`, reply: `fifthkedr${run}` },
    ...{ guest: `sixthkedr${run}`, after: `seventhkedr${run}` },
    ...{ returned: `eleventhkedr${run}`, again: `twelfthkedr${run}` },
    ...{
      long: `eighthkedr${run}`,
      longer: `ninthkedr${run}`,
      fresh: `tenthkedr${run}`,
      mine: `lastkedr${run}`,
    },
  };
  const phrase = (word: keyof typeof words) => `Слово ${words[word]} для всех`;
  const [hello, answer, late] = [phrase('hello'), phrase('answer'), phrase('late')];
  const [door, reply, guest, after] = [phrase('door'), phrase('reply'), phrase('guest'), phrase('after')];
  const [returned, again] = [phrase('returned'), phrase('again')];
  const unread = /Не удалось прочитать|Расшифровываем|не дошло/;
  try {
    const { link, code } = await test.step('1. двое пишут друг другу', async () => {
      await create(anna, true);
      const link = await invitation(anna.page);
      const code = (
        await anna.page.getByRole('button', { name: 'Код встречи', exact: true }).innerText()
      ).trim();
      await expect(
        (await chat(anna.page)).getByText(/^Сообщения( и файлы)? видят только участники$/),
      ).toBeVisible();
      await boris.page.goto(link);
      await enter(boris);
      await connected(boris.page);
      await expect.poll(async () => (await view(anna.page))?.rcp.length, { timeout: 30_000 }).toBe(1);
      await write(anna, hello);
      // Панель у Бориса закрыта — о сообщении говорит кружок на кнопке.
      await expect(boris.page.getByRole('button', { name: 'Чат, 1 непрочитанное' })).toBeVisible();
      await everyoneReads([anna, boris], hello);
      await write(boris, answer);
      await everyoneReads([anna, boris], answer);
      await expect(boris.page.getByRole('textbox', { name: 'Сообщение', exact: true })).toHaveValue('');
      await expect(boris.page.locator('.message.own')).toHaveText([new RegExp(answer)]);
      await expect((await said(anna.page, answer)).getByText('Борис')).toBeVisible();
      return { link, code };
    });

    await test.step('2. вошла по ссылке позже: сказанное до неё читает', async () => {
      await vera.page.goto(link);
      await enter(vera);
      await connected(vera.page);
      await everyoneReads([vera], hello);
      await everyoneReads([vera], answer);
      await write(vera, late);
      await everyoneReads([anna, boris, vera], late);
    });

    await test.step('3. вошёл по коду: сколько сказано — видно, что сказано — нет', async () => {
      await gleb.page.goto('/');
      await gleb.page.getByLabel('Код встречи или ссылка').fill(code.replaceAll('-', ''));
      await gleb.page.getByRole('button', { name: 'Присоединиться', exact: true }).click();
      await enter(gleb);
      await connected(gleb.page);
      const log = await chat(gleb.page);
      // Пока не впустили, писать некому: сообщение только ждало бы.
      await expect(gleb.page.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeDisabled();
      await expect(gleb.page.locator('.chat-waiting')).toHaveText('Ждём, пока вас впустят');
      // Он ждёт за дверью, а внутри говорят: его устройство этого не прочтёт никогда, и для него это — до входа.
      await write(anna, door);
      await write(boris, reply);
      for (const text of [door, reply]) await everyoneReads([anna, boris, vera], text);
      await admit(anna.page, gleb.name);
      const before = log.getByText('До вашего входа здесь было 5 сообщений.');
      await expect(before).toBeVisible({ timeout: 30_000 });
      await expect(log.getByText(unread)).toHaveCount(0);
      // Впустили — поле открылось, и сказанное в тот же миг читают все.
      await write(gleb, guest);
      await everyoneReads(everyone, guest);
      await expect(log.locator('.message')).toHaveCount(1);
      await expect(before).toBeVisible();
      // Кто вошёл по коду, в чате помечен, как и в списке людей.
      await expect((await said(anna.page, guest)).getByRole('img', { name: /без проверки/i })).toBeVisible();
      await expect((await said(anna.page, late)).getByRole('img')).toHaveCount(0);
    });

    await test.step('4. ушла, и сразу сообщение: дошло до оставшихся', async () => {
      await chat(anna.page);
      await anna.page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(after);
      await vera.page.getByRole('button', { name: 'Выйти из встречи' }).click();
      const pressed = Date.now();
      await anna.page.getByRole('textbox', { name: 'Сообщение', exact: true }).press('Enter');
      await everyoneReads([anna, boris, gleb], after, 45_000);
      test.info().annotations.push({
        type: 'замер',
        description: `сообщение сразу после ухода: у всех через ${Date.now() - pressed} мс`,
      });
    });

    await test.step('5. перезагрузили страницу и сразу написали: прочли все, разговор на месте, и своё — справа', async () => {
      const whole = [hello, answer, late, door, reply, guest, after];
      for (const [one, own, first] of [
        [boris, [answer, reply], returned],
        [anna, [hello, door, after], again],
      ] as const) {
        await one.page.reload();
        // Не дожидаясь ничего: едва поле приняло слова. О вошедшем по коду эта страница ещё не знает, а он прочтёт (Р-212).
        await write(one, first);
        const pressed = Date.now();
        await everyoneReads([gleb, one === anna ? boris : anna, one], first);
        test.info().annotations.push({
          type: 'замер',
          description: `${one.name}: сообщение сразу после перезагрузки: у всех через ${Date.now() - pressed} мс`,
        });
        whole.push(first);
        await connected(one.page);
        for (const text of whole) await everyoneReads([one], text);
        const log = await chat(one.page);
        await expect(log.locator('.message.own .message-body')).toHaveText(
          [...own, first].map((text) => new RegExp(text)),
        );
        await expect(log.getByText(unread)).toHaveCount(0);
      }
      // С тех пор, как вошедшего по коду впустили, прошло больше, чем ждут ключа: число то же, пропавших нет.
      const log = await chat(gleb.page);
      await expect(log.getByText('До вашего входа здесь было 5 сообщений.')).toBeVisible();
      await expect(log.getByText(unread)).toHaveCount(0);
      await expect(log.locator('.message')).toHaveCount(4);
    });

    await test.step('6. место в ленте: внизу — за новым, выше — там же, своё сообщение — снова внизу', async () => {
      const log = await chat(anna.page);
      const shown = (word: string) => log.locator('.message').filter({ hasText: word });
      const toEnd = (why: string) =>
        expect
          .poll(() => log.evaluate((it) => it.scrollHeight - it.clientHeight - it.scrollTop), why)
          .toBeLessThan(2);
      /** Верх сообщения от верхнего края ленты. */
      const placeOf = (word: string) =>
        shown(word).evaluate(
          (row) => row.getBoundingClientRect().top - row.closest('[role=log]')!.getBoundingClientRect().top,
        );
      const heightOf = (word: string) => shown(word).evaluate((row) => row.getBoundingClientRect().height);
      // Сообщений мало, но каждое выше ленты: ядро берёт от участника двадцать в минуту.
      const tall = ' Это сообщение длиннее, чем помещается в ленте за один раз.'.repeat(30);
      for (const word of [words.long, words.longer]) {
        await write(boris, word + tall);
        await expect(shown(word)).toHaveCount(1, { timeout: 30_000 });
        await toEnd('внизу человек видит новое');
      }

      // Анна читает второе длинное: над лентой и под ней есть ещё.
      const hidden = 40;
      await log.evaluate((it, by) => void (it.scrollTop += by), (await placeOf(words.longer)) + hidden);
      await expect.poll(() => placeOf(words.longer)).toBeCloseTo(-hidden, 0);
      const before = await placeOf(words.longer);
      const moved = async () => Math.abs((await placeOf(words.longer)) - before);
      await write(boris, words.fresh);
      await expect(shown(words.fresh)).toHaveCount(1, { timeout: 30_000 });
      await expect.poll(moved, 'пришло новое').toBeLessThanOrEqual(2);
      // Панель сузили — всё над этим местом стало выше, а читают по-прежнему его.
      const above = await heightOf(words.long);
      await anna.page.getByRole('separator', { name: 'Ширина боковой панели' }).press('Home');
      await expect.poll(() => heightOf(words.long)).toBeGreaterThan(above + 40);
      await expect.poll(moved, 'строки выше выросли').toBeLessThanOrEqual(2);

      await write(anna, words.mine);
      await expect(shown(words.mine)).toHaveCount(1, { timeout: 30_000 });
      await toEnd('своё сообщение человек видит');
    });

    await test.step('7. слов нет ни в запросах, ни в кадрах, ни в журнале, ни в хранилище', async () => {
      for (const { name, page, sent } of everyone) {
        const stored = await page.evaluate(() =>
          JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
        );
        const places = [...sent, ...heard.get(name)!, stored];
        expect.soft(places.length, name).toBeGreaterThan(10);
        for (const word of Object.values(words))
          expect.soft(traces(places, word), `${name}: ${word}`).toBe(0);
      }
      // Искать поиск умеет: то же слово в конверте без шифра он бы нашёл.
      const bare = ['', 'a', 'ab'].map((lead) => Buffer.from(`${lead}${hello}`).toString('base64url'));
      expect(traces(bare, words.hello)).toBe(3);
    });
  } finally {
    await leave(everyone.map(({ context }) => context));
  }
});

/** Прикрепить и отправить — тем же путём, что в открытой встрече. */
async function sendFile({ page }: Person, name: string, buffer: Buffer) {
  await chat(page);
  await page.locator('.chat-panel input[type="file"]').setInputFiles({ name, mimeType: 'text/html', buffer });
  await expect(page.getByRole('list', { name: 'Вложения к сообщению' })).toContainText(name);
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
}
const fileRow = (page: Page, name: string) => page.locator('.message .file-row').filter({ hasText: name });
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** Скачать и сравнить с посланным. */
async function takes({ page, name: who }: Person, name: string, bytes: Buffer) {
  await chat(page);
  await expect(fileRow(page, name), `${who} видит файл`).toHaveCount(1, { timeout: 60_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60_000 }),
    page.getByRole('button', { name: `Скачать ${name}` }).click(),
  ]);
  expect(download.suggestedFilename(), who).toBe(name);
  expect(digest(readFileSync(await download.path())), `${who}: содержимое`).toBe(digest(bytes));
}

test('файлы в чате шифрованной встречи: двое, вошедшая по ссылке, вошедший по коду', async ({ browser }) => {
  test.skip(!withFiles, 'сервер файлов шифрованным встречам не даёт');
  test.setTimeout(240_000);
  const [anna, boris, vera, gleb] = [
    await person(browser, 'Анна'),
    await person(browser, 'Борис'),
    await person(browser, 'Вера'),
    await person(browser, 'Глеб'),
  ];
  const everyone = [anna, boris, vera, gleb];
  const journal = everyone.map(({ page }) => {
    const told: string[] = [];
    page.on('console', (line) => told.push(line.text()));
    page.on('pageerror', (error) => told.push(`${error}`));
    return told;
  });
  const run = Math.random().toString(36).slice(2, 8);
  const inside = `insidekedr${run}`;
  /** Со словом в начале: по нему и ищется след содержимого. */
  const content = (size: number) => Buffer.concat([Buffer.from(inside), randomBytes(size)]);
  const first = { name: `firstfile${run}.pdf`, bytes: content(1_500_000) };
  const second = { name: `secondfile${run}.txt`, bytes: content(100) };
  try {
    await create(anna, true);
    const link = await invitation(anna.page);
    const code = (
      await anna.page.getByRole('button', { name: 'Код встречи', exact: true }).innerText()
    ).trim();
    await boris.page.goto(link);
    await enter(boris);
    await connected(boris.page);
    await expect.poll(async () => (await view(anna.page))?.rcp.length, { timeout: 30_000 }).toBe(1);

    await test.step('1. файл, а следом подпись: собеседник скачивает то, что послано', async () => {
      await chat(anna.page);
      await anna.page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Смотрите файл');
      await sendFile(anna, first.name, first.bytes);
      await takes(boris, first.name, first.bytes);
      await everyoneReads([anna, boris], 'Смотрите файл');
      await takes(anna, first.name, first.bytes);
      await expect(anna.page.locator('.upload-progress')).toContainText('Загружено');
    });

    await test.step('2. вошла по ссылке позже — скачивает и прежний', async () => {
      await vera.page.goto(link);
      await enter(vera);
      await connected(vera.page);
      await takes(vera, first.name, first.bytes);
    });

    await test.step('3. вошёл по коду — прежнего не видит, новый скачивает', async () => {
      await gleb.page.goto('/');
      await gleb.page.getByLabel('Код встречи или ссылка').fill(code.replaceAll('-', ''));
      await gleb.page.getByRole('button', { name: 'Присоединиться', exact: true }).click();
      await enter(gleb);
      await connected(gleb.page);
      await admit(anna.page, gleb.name);
      await expect((await chat(gleb.page)).getByText('До вашего входа здесь было 2 сообщения.')).toBeVisible({
        timeout: 30_000,
      });
      await sendFile(boris, second.name, second.bytes);
      for (const one of everyone) await takes(one, second.name, second.bytes);
      await expect(fileRow(gleb.page, first.name)).toHaveCount(0);
    });

    await test.step('4. пришло не то, что послали, — сказано, и не сохранено ничего', async () => {
      await boris.page.route(/\/attachments\/[^/]+\/content$/, async (route) => {
        const response = await route.fetch();
        const body = await response.body();
        body[body.length >> 1]! ^= 1;
        await route.fulfill({ response, body });
      });
      let saved = 0;
      boris.page.on('download', () => saved++);
      await boris.page.getByRole('button', { name: `Скачать ${first.name}` }).click();
      await expect(fileRow(boris.page, first.name).getByRole('alert')).toContainText('Файл повреждён');
      await boris.page.waitForTimeout(1000);
      expect(saved).toBe(0);
    });

    await test.step('5. ни имени, ни содержимого — ни в запросах, ни в журнале, ни в хранилище', async () => {
      for (const [index, { name, page, sent }] of everyone.entries()) {
        const stored = await page.evaluate(() =>
          JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
        );
        const places = [...sent, ...journal[index]!, stored];
        for (const word of [`firstfile${run}`, `secondfile${run}`, inside])
          expect.soft(traces(places, word), `${name}: ${word}`).toBe(0);
      }
      // Байты загрузки в просмотренном есть: иначе искать было бы не в чем.
      expect(anna.sent.filter((line) => /^PATCH .*\/uploads\//.test(line)).length).toBeGreaterThan(2);
    });
  } finally {
    await anna.page
      .getByRole('button', { name: 'Настройки и действия' })
      .click({ timeout: 5000 })
      .catch(() => {});
    await endMeeting(anna.page).catch(() => {});
    await leave(everyone.map(({ context }) => context));
  }
});

test('шифрованная встреча: Chromium и Firefox вместе', async ({ browser, browserName, playwright }) => {
  test.skip(browserName !== 'firefox', 'второй движок запускает сам сценарий');
  test.setTimeout(120_000);
  const second = await playwright.chromium.launch({ channel: 'chromium', args: chromiumArgs });
  const [anna, boris] = [await person(second, 'Анна'), await person(browser, 'Борис')];
  try {
    await create(anna, true);
    await turnOn(anna.page);
    await boris.page.goto(await invitation(anna.page));
    await enter(boris);
    await connected(boris.page);
    await turnOn(boris.page);
    await reached(boris.page, 'Firefox принимает Chromium').toMatchObject({ sees: ['Анна'], hears: 1 });
    await reached(anna.page, 'Chromium принимает Firefox').toMatchObject({ sees: ['Борис'], hears: 1 });
    for (const one of [anna, boris]) {
      await expect(mark(one.page)).toHaveText('Зашифровано');
      await throughLayer(one);
    }
    await measured('Firefox по ссылке к Chromium, от «войти»', boris, boris, 'enter');
  } finally {
    await leave([anna, boris].map(({ context }) => context));
    await second.close();
  }
});

test('открытая встреча: ссылка с секретом внутрь не ведёт, а связка шифрования ей не нужна', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const [host, tricked, guest] = [
    await person(browser, 'Анна', false),
    await person(browser, 'Обманутый', false),
    await person(browser, 'Борис', false),
  ];
  try {
    await test.step('умение названо в запросе создания', async () => {
      // Проверка умения кончается вместе со своим воркером; с этого места страница о себе говорит.
      const checked = host.page
        .waitForEvent('worker', { predicate: (worker) => worker.url().includes('worker') })
        .then((worker) => worker.waitForEvent('close'));
      await host.page.goto('/');
      await checked;
      const creation = host.page.waitForRequest(
        (request) => request.method() === 'POST' && /\/api\/v1\/rooms$/.test(request.url()),
      );
      await create(host, false);
      expect((await creation).headers()['x-cord-caps']).toBe('e2ee1 e2ee2');
      expect((await creation).postDataJSON()).toHaveProperty('e2ee', false);
    });
    await turnOn(host.page);
    const link = await invitation(host.page);

    await test.step('6. ссылка с секретом, а встреча открытая: отказ словами', async () => {
      await tricked.page.goto(`${link}${link.includes('#') ? '&' : '#'}k=${'A'.repeat(22)}`);
      await enter(tricked);
      await expect(tricked.page.getByRole('alert')).toContainText('Не входите в эту встречу', {
        timeout: 25_000,
      });
      await expect(tricked.page.getByRole('alert')).toContainText('Ссылка ведёт в зашифрованную встречу');
      await expect(tricked.page.locator('[data-media-status]')).toHaveCount(0);
      expect(tricked.sent.filter((said) => said.includes('/rtc')).length, 'к SFU не соединялись').toBe(0);
      // Строку ядро заводит самим допуском, и на время дороги выхода ведущий её видит; остаться она не должна.
      await expect(host.page.locator('.person-tile')).toHaveCount(1);
      await expect(host.page.getByText(tricked.name)).toHaveCount(0);
    });

    await test.step('7. открытая встреча — как раньше, и файлов связки у неё нет', async () => {
      await guest.page.goto(link);
      await enter(guest);
      await connected(guest.page);
      await reached(guest.page, 'Борис принимает Анну').toMatchObject({ sees: ['Анна'], hears: 1 });
      await measured('открытая встреча, от «войти»', guest, guest, 'enter');
      for (const one of [host, guest]) {
        const { page } = one;
        await glueIs(false, one);
        // Чат шифрованной встречи — отдельная часть: открытая за ней не ходит и с открытой панелью.
        await page.getByRole('button', { name: 'Чат', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Прикрепить файл' })).toBeVisible();
        expect(one.sent.filter((said) => said.includes('SealedChat')).length, one.name).toBe(0);
        expect(await page.evaluate(() => '__cordE2ee' in window)).toBe(false);
        await expect(page.locator('.encryption-mark')).toHaveCount(0);
      }
    });
  } finally {
    await leave([host, tricked, guest].map(({ context }) => context));
  }
});

async function leave(contexts: BrowserContext[]) {
  for (const context of contexts) await context.close();
}
