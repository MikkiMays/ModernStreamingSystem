import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Умение шифровать (Р-194): когда страница его проверяет, что объявляет и как отвечает на «почему не впустили». Каждый
 * тест — новая загрузка страницы: ответ на жизнь страницы один.
 */
type Verdict = { ok: true } | { ok: false; why: string };
const OK: Verdict = { ok: true };
const no = (why: string): Verdict => ({ ok: false, why });

/** Чем ответит следующая проверка; `'lost'` — сам файл проверки не доехал. Кончились — проверка молчит. */
let answers: (Verdict | 'lost')[];
let probes: number;
/** Проверки, конец которым назначает тест. */
let waiting: ((verdict: Verdict) => void)[];
/** Сколько раз страница просила файл проверки. */
let loads: number;

async function page() {
  vi.resetModules();
  vi.doMock('../e2ee/meeting/capability', () => {
    loads++;
    return {
      probe: () => {
        probes++;
        const next = answers.shift();
        if (next === 'lost')
          return Promise.reject(new TypeError('Failed to fetch dynamically imported module'));
        return next ? Promise.resolve(next) : new Promise<Verdict>((done) => waiting.push(done));
      },
    };
  });
  const support = await import('./support');
  return {
    ...(await import('./meeting-encryption')),
    ...(await import('./client-kind')),
    ...(await import('../api/client')),
    noted: () => support.recentErrors().map((line) => line.slice(9)),
  };
}
type Page = Awaited<ReturnType<typeof page>>;
const settle = () => vi.advanceTimersByTimeAsync(0);
const online = async () => {
  window.dispatchEvent(new Event('online'));
  await settle();
};
const caps = ({ clientHeaders, CAPS_HEADER }: Page) => clientHeaders()[CAPS_HEADER];

beforeEach(() => {
  vi.useFakeTimers();
  [answers, waiting, probes, loads] = [[], [], 0, 0];
});
afterEach(() => {
  vi.doUnmock('../e2ee/meeting/capability');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('когда страница проверяет умение', () => {
  it.each([['off'], [undefined], ['whatever']])(
    'сервер сказал %s — ни проверки, ни заголовка, ни ожидания',
    async (mode) => {
      const one = await page();
      one.allowEncryption();
      one.serverEncryption(mode);
      await online();
      await vi.advanceTimersByTimeAsync(60_000);
      expect([loads, probes, caps(one), one.capsSettling()]).toEqual([0, 0, undefined, null]);
      expect([one.encryptionOffered.get(), one.capability()]).toEqual(['off', 'off']);
    },
  );

  it('страница не разрешила — не проверяет никто, что бы сервер ни предлагал', async () => {
    const one = await page();
    one.serverEncryption('optin');
    await settle();
    expect(one.encryptionOffered.get()).toBe('optin');
    expect([loads, one.capability(), one.capsSettling()]).toEqual([0, 'off', null]);
  });

  it.each([
    ['разрешила раньше ответа сервера', 'optin', ['allow', 'server']],
    ['разрешила позже', 'default', ['server', 'allow']],
  ] as const)('%s — одна проверка, и умение объявлено', async (_, mode, order) => {
    const one = await page();
    for (const step of order) {
      if (step === 'allow') one.allowEncryption();
      else one.serverEncryption(mode);
    }
    expect(one.capability()).toBe('checking');
    expect(one.capsSettling()).not.toBeNull();
    // Пока проверка идёт, заголовка нет: объявляют только проверенное.
    await settle();
    expect(caps(one)).toBeUndefined();
    waiting[0]!(OK);
    await settle();
    expect([one.capability(), caps(one), one.encryptionOffered.get()]).toEqual(['ok', 'e2ee1 e2ee2', mode]);
    // Ответ сервера приходит снова и снова: проверка уже была.
    one.serverEncryption(mode);
    one.allowEncryption();
    await online();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toBe(1);
    expect(one.noted()).toEqual([]);
  });

  it('встретилась шифрованная встреча, а сервер о себе ещё не сказал — проверка сразу', async () => {
    for (const order of [
      ['allow', 'expect'],
      ['expect', 'allow'],
    ]) {
      answers = [OK];
      const one = await page();
      for (const step of order) {
        if (step === 'allow') one.allowEncryption();
        else one.expectEncryption();
      }
      expect(one.capability()).toBe('checking');
      await settle();
      expect(caps(one)).toBe('e2ee1 e2ee2');
    }
  });

  /** Флаг выключает создание: начатые шифрованными встречи идут до конца, и в них возвращаются. */
  it.each([[['server', 'expect']], [['expect', 'server']]])(
    'сервер новых шифрованных встреч не предлагает, а человек пришёл в идущую — проверка нужна: %s',
    async (order) => {
      answers = [OK];
      const one = await page();
      one.allowEncryption();
      for (const step of order) {
        if (step === 'server') one.serverEncryption('off');
        else one.expectEncryption();
      }
      await settle();
      expect([probes, one.capability(), caps(one)]).toEqual([1, 'ok', 'e2ee1 e2ee2']);
      expect(one.encryptionOffered.get()).toBe('off');
    },
  );
});

describe('чем кончилась проверка', () => {
  it.each(['crypto', 'frames', 'locks'])('%s — не умеет, и проверять больше незачем', async (why) => {
    answers = [no(why)];
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('optin');
    await settle();
    expect([one.capability(), caps(one)]).toEqual(['cannot', undefined]);
    one.expectEncryption();
    await online();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toBe(1);
    expect(one.noted()).toEqual([`E2EE_PROBE ${why}`]);
  });

  it.each([
    ['приложение, у которого умение — своим шагом', 'kind'],
    ['браузер, на котором встречи ещё не проверяли вживую', 'class'],
  ])('%s, ошибкой не считается', async (_, why) => {
    answers = [no(why)];
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('optin');
    await settle();
    expect([one.capability(), one.noted()]).toEqual(['cannot', []]);
  });

  it.each([
    ['slow', no('slow')],
    ['worker', no('worker')],
    ['import', 'lost'],
  ] as const)(
    '%s — могла помешать сеть: через 5 с вторая проверка, и её «да» объявляет умение',
    async (why, first) => {
      answers = [first, OK];
      const one = await page();
      one.allowEncryption();
      one.serverEncryption('optin');
      await settle();
      const before = one.capsSettling();
      expect([one.capability(), caps(one), one.noted()]).toEqual([
        'unsure',
        undefined,
        [`E2EE_PROBE ${why}`],
      ]);
      await vi.advanceTimersByTimeAsync(4999);
      expect(probes).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes).toBe(2);
      // Новая проверка — снова та, которую ждёт повтор запроса.
      expect(one.capsSettling()).not.toBe(before);
      expect([one.capability(), caps(one)]).toEqual(['ok', 'e2ee1 e2ee2']);
    },
  );

  it('сама — один раз; дальше — по слову сети и по отказу во входе, и не больше одной сразу', async () => {
    answers = [no('slow'), no('slow')];
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('optin');
    await settle();
    await vi.advanceTimersByTimeAsync(600_000);
    expect([probes, one.capability()]).toEqual([2, 'unsure']);

    await online();
    expect([probes, one.capability()]).toEqual([3, 'checking']);
    await online();
    one.expectEncryption();
    await settle();
    expect(probes).toBe(3);
    waiting[0]!(no('worker'));
    await settle();
    await vi.advanceTimersByTimeAsync(600_000);
    expect([probes, one.capability()]).toEqual([3, 'unsure']);

    one.expectEncryption();
    expect(one.capability()).toBe('checking');
    await settle();
    waiting[1]!(OK);
    await settle();
    expect([probes, one.capability(), caps(one)]).toEqual([4, 'ok', 'e2ee1 e2ee2']);
    await online();
    expect(probes).toBe(4);
  });
});

describe('умение — хранилищем, на которое подписываются', () => {
  /** Всё, что увидел подписчик, пока шла проверка; рядом — что в тот же миг отвечала функция. */
  async function watched() {
    const one = await page();
    const seen: string[] = [];
    one.encryptionAbility.subscribe(() => {
      seen.push(one.encryptionAbility.get());
      expect(one.capability()).toBe(one.encryptionAbility.get());
    });
    expect([one.encryptionAbility.get(), one.capability()]).toEqual(['off', 'off']);
    one.allowEncryption();
    one.serverEncryption('optin');
    return { one, seen };
  }

  it.each([
    ['умеет', 'ok', OK],
    ['не умеет', 'cannot', no('locks')],
  ])('%s: checking → %s', async (_, end, verdict) => {
    const { seen } = await watched();
    expect(seen).toEqual(['checking']);
    await settle();
    waiting[0]!(verdict);
    await settle();
    expect(seen).toEqual(['checking', end]);
  });

  it('помешала сеть, и проверка идёт снова: unsure → checking', async () => {
    answers = [no('slow')];
    const { seen } = await watched();
    await settle();
    expect(seen).toEqual(['checking', 'unsure']);
    await online();
    expect(seen).toEqual(['checking', 'unsure', 'checking']);
  });
});

describe('последний ответ сервера — на устройстве: главной, чтобы решить до нового', () => {
  const KEY = 'cord:e2ee:offer';
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each([
    ['off', 'off'],
    ['optin', 'optin'],
    ['default', 'default'],
    [undefined, 'off'],
    ['whatever', 'off'],
  ])('сервер сказал %s — запомнено «%s»', async (mode, kept) => {
    const one = await page();
    expect(one.rememberedOffer()).toBeNull();
    one.serverEncryption(mode);
    expect([localStorage.getItem(KEY), one.rememberedOffer()]).toEqual([kept, kept]);
  });

  it('помнится самый новый ответ', async () => {
    const one = await page();
    one.serverEncryption('optin');
    one.serverEncryption('off');
    expect(one.rememberedOffer()).toBe('off');
  });

  it('запомненное живым ответом не становится: ни предложения, ни проверки умения из него нет', async () => {
    localStorage.setItem(KEY, 'optin');
    const one = await page();
    one.allowEncryption();
    await settle();
    expect(one.rememberedOffer()).toBe('optin');
    expect([one.encryptionOffered.get(), one.capability(), loads]).toEqual(['off', 'off', 0]);
  });

  it.each(['', 'yes', 'toString', '{"mode":"optin"}'])(
    'чужая запись «%s» — как будто не отвечал',
    async (kept) => {
      localStorage.setItem(KEY, kept);
      expect((await page()).rememberedOffer()).toBeNull();
    },
  );

  it('хранилище закрыто — ответ не запомнен, и без ошибки', async () => {
    const one = await page();
    const closed = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(closed);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(closed);
    expect(() => one.serverEncryption('optin')).not.toThrow();
    expect([one.encryptionOffered.get(), one.rememberedOffer()]).toEqual(['optin', null]);
  });
});

describe('чего странице не хватает наверняка — видно сразу, без запроса и запуска', () => {
  const CHROME =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36';
  const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:155.0) Gecko/20100101 Firefox/155.0';
  const SAFARI =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';
  const ANDROID =
    'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36';
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());
  const lacking = async (userAgent: string) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    return (await page()).surelyLacking();
  };

  it.each([
    ['Chrome на компьютере', CHROME, null],
    ['Firefox на компьютере', FIREFOX, null],
    ['старый Chrome (Р-211)', CHROME.replace('143', '109'), 'class'],
    ['старый Firefox', FIREFOX.replaceAll('155', '142'), 'class'],
    ['Safari', SAFARI, 'class'],
    ['телефон', ANDROID, 'class'],
    ['приложение на телефоне', `${ANDROID} CordApp/1`, 'kind'],
  ])('%s', async (_, userAgent, why) => {
    expect(await lacking(userAgent)).toBe(why);
    expect([loads, probes]).toEqual([0, 0]);
  });

  it('флаг разработчика не спрашивает только о классе', async () => {
    localStorage.setItem('cord:dev:e2ee', '1');
    expect([await lacking(ANDROID), await lacking(`${ANDROID} CordApp/1`)]).toEqual([null, 'kind']);
  });

  it('хранилище закрыто — флага нет, и без ошибки', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    expect([await lacking(CHROME), await lacking(SAFARI)]).toEqual([null, 'class']);
  });
});

describe('вход обогнал проверку — настоящим запросом', () => {
  const sent: (string | undefined)[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (path.startsWith('/api/v1/proof')) return new Response(null, { status: 204 });
      const words = (init.headers as Record<string, string>)['X-Cord-Caps'];
      sent.push(words);
      return words
        ? new Response(JSON.stringify({ roomId: 'r' }))
        : new Response(JSON.stringify({ code: 'E2EE_CLIENT_REQUIRED' }), { status: 409 });
    });
  });
  const join = (one: Page) => one.publicApi.join('r', { commandId: 'c', invite: 'i', name: 'И' });
  const refused = { status: 409, code: 'E2EE_CLIENT_REQUIRED' };

  it('проверка тем временем удалась — запрос повторён один раз, с заголовком, и исполнен', async () => {
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('optin');
    const answer = join(one);
    await settle();
    expect(sent).toEqual([undefined]);
    waiting[0]!(OK);
    await settle();
    expect(await answer).toEqual({ roomId: 'r' });
    expect(sent).toEqual([undefined, 'e2ee1 e2ee2']);
  });

  it('сервер новых шифрованных встреч не предлагает — в идущую по ссылке с секретом впускают с первого нажатия', async () => {
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('off');
    one.expectEncryption();
    const answer = join(one);
    await settle();
    waiting[0]!(OK);
    await settle();
    expect(await answer).toEqual({ roomId: 'r' });
    expect(sent).toEqual([undefined, 'e2ee1 e2ee2']);
  });

  it('проверка отказала — отказ как есть, без повтора', async () => {
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('optin');
    const answer = join(one).catch((error: unknown) => error);
    await settle();
    waiting[0]!(no('locks'));
    await settle();
    expect(await answer).toMatchObject(refused);
    expect(sent).toEqual([undefined]);
  });

  it('не успела первая — запрос дождался второй', async () => {
    answers = [no('slow')];
    const one = await page();
    one.allowEncryption();
    one.serverEncryption('optin');
    await settle();
    await online();
    const answer = join(one);
    await settle();
    waiting[0]!(OK);
    await settle();
    expect(await answer).toEqual({ roomId: 'r' });
    expect(sent).toEqual([undefined, 'e2ee1 e2ee2']);
  });
});

describe('ядро не впустило: нужно умение шифровать', () => {
  const AGAIN = 'Не удалось начать шифрование: оно не успело подготовиться. Попробуйте ещё раз';
  const NEVER =
    'Эта встреча зашифрована. Войти в такие встречи пока можно только с компьютера, из свежей версии Chrome, Яндекс Браузера, Edge или Firefox';
  const refusal = async () => {
    const { ApiError } = await import('../api/client');
    return new ApiError(409, 'E2EE_CLIENT_REQUIRED', 'Слова каталога ошибок', { detail: 'x' });
  };
  const said = async (one: Page) => {
    const { failureText } = await import('./failure');
    return failureText(one.entryFailure(await refusal()), 'join');
  };

  it.each<[string, (one: Page) => Promise<void> | void, string, number]>([
    [
      'сервер новых таких встреч не предлагает — браузер не виноват',
      (one) => one.serverEncryption('off'),
      AGAIN,
      1,
    ],
    [
      'cannot',
      async (one) => {
        answers = [no('locks')];
        one.serverEncryption('optin');
        await settle();
      },
      NEVER,
      1,
    ],
    [
      'checking',
      async (one) => {
        one.serverEncryption('optin');
        await settle();
      },
      AGAIN,
      1,
    ],
    [
      'unsure — и проверка начата заново',
      async (one) => {
        answers = [no('slow')];
        one.serverEncryption('optin');
        await settle();
      },
      AGAIN,
      2,
    ],
    [
      'ok — умение объявлено уже после отказанного запроса',
      async (one) => {
        answers = [OK];
        one.serverEncryption('optin');
        await settle();
      },
      AGAIN,
      1,
    ],
    ['сервер о себе ещё не сказал — проверка начата', () => {}, AGAIN, 1],
  ])('%s', async (_, prepare, words, checks) => {
    const one = await page();
    one.allowEncryption();
    await prepare(one);
    expect(await said(one)).toBe(words);
    await settle();
    expect(probes).toBe(checks);
  });

  it('код и ответ ядра остаются при отказе: по ним его считают и узнают; прочие отказы — как пришли', async () => {
    const one = await page();
    one.allowEncryption();
    expect(one.entryFailure(await refusal())).toMatchObject({
      ...{ status: 409, code: 'E2EE_CLIENT_REQUIRED', problem: { detail: 'x' } },
    });
    await settle();
    expect(probes).toBe(1);
    const other = await page();
    other.allowEncryption();
    for (const error of [new Error('x'), Object.assign(new Error('y'), { code: 'FORBIDDEN' }), null, 'z'])
      expect(other.entryFailure(error)).toBe(error);
    await settle();
    expect(probes).toBe(1);
  });
});
