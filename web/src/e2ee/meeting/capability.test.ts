import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({ kind: 'web', layer: 'chromium' }));
vi.mock('../../core/client-kind', () => ({ clientKind: () => client.kind }));
vi.mock('../../media/layer-class', () => ({ layerClassOf: () => client.layer }));

/**
 * Умение проверяется запуском, поэтому и подставное здесь — браузер, а не модули: движок WebRTC, блокировки, воркер.
 * Криптография настоящая; «сломанной» её делает подмена одной операции.
 */
const real = globalThis.crypto;

/** Воркер, который отвечает так, как велит тест. Адрес и вид запуска — у последнего. */
class FakeWorker extends EventTarget {
  static behaviour: 'ready' | 'silent' | 'error' | 'stranger' | 'throws' = 'ready';
  static made: FakeWorker[] = [];
  /** Через сколько он отзовётся: файл воркера едет по сети. */
  static delay = 0;
  terminated = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: Event) => void) | null = null;
  constructor(
    readonly url: URL,
    readonly options: WorkerOptions,
  ) {
    super();
    if (FakeWorker.behaviour === 'throws') throw new DOMException('blocked', 'SecurityError');
    FakeWorker.made.push(this);
    setTimeout(() => {
      if (this.terminated) return;
      if (FakeWorker.behaviour === 'ready')
        this.onmessage?.({ data: { t: 'ready', now: 1 } } as MessageEvent);
      if (FakeWorker.behaviour === 'stranger') this.onmessage?.({ data: 'hello' } as MessageEvent);
      if (FakeWorker.behaviour === 'error') this.onerror?.(new Event('error'));
    }, FakeWorker.delay);
  }
  terminate() {
    this.terminated++;
  }
}

/** Блокировки браузера: занятые имена и то, что с ними делали. */
const locks = {
  held: new Set<string>(),
  asked: [] as string[],
  async request(name: string, options: LockOptions, run: (lock: Lock | null) => unknown) {
    locks.asked.push(name);
    if (options.ifAvailable && locks.held.has(name)) return run(null);
    locks.held.add(name);
    try {
      return await run({ name, mode: 'exclusive' });
    } finally {
      locks.held.delete(name);
    }
  },
};

/** Каждая операция WebCrypto, которую вызвали: имя и то в параметрах, от чего зависит, умеет ли её движок. */
let operations: Set<string>;
function watchedCrypto(broken?: (operation: string) => boolean): Crypto {
  const named = (value: unknown) =>
    typeof value === 'string' ? value : ((value as { name?: string } | null)?.name ?? '');
  const subtle = new Proxy(real.subtle, {
    get(target, method: string) {
      const run = Reflect.get(target, method) as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => {
        const algorithm = method === 'importKey' ? args[2] : args[0];
        const detail =
          { deriveBits: args[2], deriveKey: named(args[2]), importKey: args[0], exportKey: '' }[method] ??
          (algorithm as { tagLength?: number }).tagLength;
        const operation = [method, named(algorithm), detail].filter(Boolean).join(' ');
        operations.add(operation);
        if (broken?.(operation))
          return Promise.reject(new DOMException('not supported', 'NotSupportedError'));
        return run.apply(target, args);
      };
    },
  });
  return { subtle, getRandomValues: real.getRandomValues.bind(real), randomUUID: real.randomUUID.bind(real) };
}

class Side {
  transform = null;
}
const AGENTS = {
  chromium: (version: number) => `Mozilla/5.0 (Windows NT 10.0) Chrome/${version}.0.0.0`,
  firefox: (version: number) => `Mozilla/5.0 (Windows NT 10.0; rv:${version}.0) Firefox/${version}.0`,
};
/** Классификатор здесь подставной, а имя браузера и версию сверяют с ним самим: `core/class-checked.test.ts`. */
const browser = (layer: keyof typeof AGENTS, version: number) => {
  client.layer = layer;
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(AGENTS[layer](version));
};
/** Новая загрузка страницы. */
async function page() {
  vi.resetModules();
  return import('./capability');
}
const why = async () => {
  const answer = await (await page()).probe();
  return answer.ok ? 'ok' : answer.why;
};

beforeEach(() => {
  localStorage.clear();
  client.kind = 'web';
  operations = new Set();
  FakeWorker.behaviour = 'ready';
  FakeWorker.made = [];
  FakeWorker.delay = 0;
  locks.held.clear();
  locks.asked = [];
  browser('chromium', 143);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('crypto', watchedCrypto());
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      close() {}
    },
  );
  vi.stubGlobal('RTCRtpSender', Side);
  vi.stubGlobal('RTCRtpReceiver', Side);
  Object.defineProperty(Side.prototype, 'transform', { configurable: true, value: null });
  vi.stubGlobal('RTCRtpScriptTransform', class {});
  vi.stubGlobal('Worker', FakeWorker);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
});

describe('может ли страница вести шифрованную встречу', () => {
  it('всё есть — может; взятое у браузера возвращено', async () => {
    expect(await why()).toBe('ok');
    expect(FakeWorker.made).toHaveLength(1);
    const [worker] = FakeWorker.made;
    expect(worker!.url.href).toMatch(/\/e2ee\/media\/worker\.ts(\?|$)/);
    expect(worker!.options).toEqual({ type: 'module' });
    expect(worker!.terminated).toBe(1);
    expect(locks.asked).toHaveLength(1);
    expect(locks.held.size).toBe(0);
  });

  it.each(['desktop', 'android', 'telegram'])(
    'клиент %s — своим шагом; здесь ничего не запускается',
    async (kind) => {
      client.kind = kind;
      expect(await why()).toBe('kind');
      expect(operations.size + locks.asked.length + FakeWorker.made.length).toBe(0);
    },
  );

  describe('класс браузера: вживую проверены не все (Р-197)', () => {
    /** Всё, что проверка могла бы начать. */
    const begun = () => operations.size + locks.asked.length + FakeWorker.made.length;
    const fetched = vi.fn();
    beforeEach(() => {
      fetched.mockClear();
      vi.stubGlobal('fetch', fetched);
    });

    it.each([
      ['chromium', 125],
      ['firefox', 151],
    ] as const)('%s %i — проверен: дальше судит запуск', async (layer, version) => {
      browser(layer, version);
      expect(await why()).toBe('ok');
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
      expect(await why()).toBe('locks');
    });

    it.each(['safari', 'mobile', 'windows', 'telegram'])(
      '%s — ещё нет: ни воркера, ни запроса, ни одной операции, и ответ — на жизнь страницы',
      async (layer) => {
        client.layer = layer;
        const { probe } = await page();
        expect(await probe()).toEqual({ ok: false, why: 'class' });
        expect([begun(), fetched.mock.calls.length]).toEqual([0, 0]);
        client.layer = 'chromium';
        expect(await probe()).toEqual({ ok: false, why: 'class' });
        expect(begun()).toBe(0);
      },
    );

    it.each([
      ['chromium', 124],
      ['firefox', 150],
    ] as const)(
      '%s %i — стар (Р-211): ничего не запускается; с флагом разработчика дальше судит запуск',
      async (layer, version) => {
        browser(layer, version);
        expect(await why()).toBe('class');
        expect([begun(), fetched.mock.calls.length]).toEqual([0, 0]);
        localStorage.setItem('cord:dev:e2ee', '1');
        expect(await why()).toBe('ok');
        vi.stubGlobal('RTCRtpScriptTransform', undefined);
        expect(await why()).toBe('frames');
      },
    );

    it.each([
      ['chromium', 124, 'cannot', undefined],
      ['chromium', 125, 'ok', 'e2ee1 e2ee2'],
      ['firefox', 150, 'cannot', undefined],
      ['firefox', 151, 'ok', 'e2ee1 e2ee2'],
    ] as const)(
      '%s %i: серверу об умении — %s, %s; ошибкой это не считается',
      async (layer, version, able, said) => {
        browser(layer, version);
        vi.resetModules();
        // Заново у каждой строки: объявленное живёт, пока жива страница, а подставной модуль сброс переживает.
        vi.doMock('../../core/client-kind', async (original) => ({
          ...(await original<typeof import('../../core/client-kind')>()),
          clientKind: () => client.kind,
        }));
        const door = await import('../../core/meeting-encryption');
        const { capsSettling, clientHeaders, CAPS_HEADER } = await import('../../core/client-kind');
        const { recentErrors } = await import('../../core/support');
        door.allowEncryption();
        door.serverEncryption('optin');
        await capsSettling();
        expect([door.capability(), clientHeaders()[CAPS_HEADER], recentErrors()]).toEqual([able, said, []]);
      },
    );

    it('флаг разработчика не спрашивает о классе — и ни о чём больше не молчит', async () => {
      localStorage.setItem('cord:dev:e2ee', '1');
      client.layer = 'mobile';
      expect(await why()).toBe('ok');
      expect(FakeWorker.made).toHaveLength(1);
      vi.stubGlobal('RTCRtpScriptTransform', undefined);
      expect(await why()).toBe('frames');
      client.kind = 'telegram';
      expect(await why()).toBe('kind');
    });

    it('приложение и Telegram узнаются раньше класса', async () => {
      [client.kind, client.layer] = ['desktop', 'windows'];
      expect(await why()).toBe('kind');
    });
  });

  it('незащищённый адрес или нет WebCrypto — нечем считать', async () => {
    vi.stubGlobal('isSecureContext', false);
    expect(await why()).toBe('crypto');
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    expect(await why()).toBe('crypto');
  });

  it('не хватает любой одной операции — отказ', async () => {
    expect(await why()).toBe('ok');
    const all = [...operations];
    for (const missing of all) {
      vi.stubGlobal(
        'crypto',
        watchedCrypto((operation) => operation === missing),
      );
      expect(await why(), missing).toBe('crypto');
    }
  });

  it('операция есть, а считает неверно — отказ', async () => {
    const wrong = watchedCrypto();
    const { subtle } = wrong;
    const lying = new Proxy(subtle, {
      get: (target, method: string) =>
        method === 'decrypt'
          ? async (...args: Parameters<SubtleCrypto['decrypt']>) =>
              new Uint8Array(await target.decrypt(...args)).map((byte) => byte ^ 1).buffer
          : (Reflect.get(target, method) as unknown),
    });
    vi.stubGlobal('crypto', { ...wrong, subtle: lying });
    expect(await why()).toBe('crypto');
  });

  it('нет преобразования кадров', async () => {
    vi.stubGlobal('RTCRtpScriptTransform', undefined);
    expect(await why()).toBe('frames');
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(await why()).toBe('frames');
  });

  it('нет блокировок или браузер в них отказал', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    expect(await why()).toBe('locks');
    const denied = { request: () => Promise.reject(new DOMException('denied', 'SecurityError')) };
    Object.defineProperty(navigator, 'locks', { configurable: true, value: denied });
    expect(await why()).toBe('locks');
  });

  it('блокировку проверки держит соседняя вкладка — значит, блокировки работают', async () => {
    expect(await why()).toBe('ok');
    for (const name of locks.asked) locks.held.add(name);
    expect(await why()).toBe('ok');
  });

  it.each(['error', 'throws', 'stranger'] as const)('воркер не поднялся (%s)', async (behaviour) => {
    FakeWorker.behaviour = behaviour;
    expect(await why()).toBe('worker');
    for (const worker of FakeWorker.made) expect(worker.terminated).toBe(1);
  });

  /** Часы — у теста, криптография — настоящим временем: `vi.waitFor` двигал бы подставное. */
  const inHand = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const workers = async (count: number) => {
    while (FakeWorker.made.length < count) await new Promise((resolve) => setImmediate(resolve));
  };

  it('файл воркера едет долго, четырнадцать секунд, — может', async () => {
    FakeWorker.delay = 14_000;
    const { probe } = await page();
    inHand();
    const answer = probe();
    await workers(1);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(await answer).toEqual({ ok: true });
  });

  it('воркер молчит — `slow` на пятнадцатой секунде, и он снят; следующий вызов проверяет заново', async () => {
    FakeWorker.behaviour = 'silent';
    const { probe } = await page();
    inHand();
    const answer = probe();
    await workers(1);
    let answered = false;
    void answer.then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(14_900);
    expect(answered).toBe(false);
    // Пока проверка идёт, она одна на всех.
    expect(probe()).toBe(answer);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({ ok: false, why: 'slow' });
    expect(FakeWorker.made[0]!.terminated).toBe(1);

    FakeWorker.behaviour = 'ready';
    const again = probe();
    await workers(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await again).toEqual({ ok: true });
    expect(await probe()).toEqual({ ok: true });
    expect(FakeWorker.made).toHaveLength(2);
  });

  it('воркер не поднялся — виновата могла быть сеть: следующий вызов пробует снова', async () => {
    FakeWorker.behaviour = 'error';
    const { probe } = await page();
    expect(await probe()).toEqual({ ok: false, why: 'worker' });
    expect(await probe()).toEqual({ ok: false, why: 'worker' });
    FakeWorker.behaviour = 'ready';
    expect(await probe()).toEqual({ ok: true });
    expect(FakeWorker.made).toHaveLength(3);
  });

  it('чего нет у браузера, то не появится: такой отказ запомнен', async () => {
    const lacks: [string, () => void][] = [
      ['kind', () => (client.kind = 'desktop')],
      ['crypto', () => vi.stubGlobal('isSecureContext', false)],
      ['frames', () => vi.stubGlobal('RTCRtpScriptTransform', undefined)],
      ['locks', () => Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })],
    ];
    for (const [lack, spoil] of lacks) {
      const { probe } = await page();
      spoil();
      expect(await probe()).toEqual({ ok: false, why: lack });
      // Вернули как было: ответ прежний, и ничего больше не запускалось.
      client.kind = 'web';
      vi.stubGlobal('isSecureContext', true);
      vi.stubGlobal('RTCRtpScriptTransform', class {});
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
      expect(await probe()).toEqual({ ok: false, why: lack });
    }
    expect(FakeWorker.made).toHaveLength(0);
  });

  it('зависла и криптография — тоже `slow`, и дальше ничего не запускается', async () => {
    const { subtle, ...rest } = watchedCrypto();
    const stuck = new Proxy(subtle, {
      get: (target, method: string) =>
        method === 'digest' ? () => new Promise(() => {}) : (Reflect.get(target, method) as unknown),
    });
    vi.stubGlobal('crypto', { ...rest, subtle: stuck });
    const { probe } = await page();
    inHand();
    const answer = probe();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await answer).toEqual({ ok: false, why: 'slow' });
    expect(FakeWorker.made).toHaveLength(0);
  });

  it('«может» — один ответ на жизнь страницы', async () => {
    const { probe } = await page();
    const [first, second] = [probe(), probe()];
    expect(second).toBe(first);
    await first;
    FakeWorker.behaviour = 'error';
    expect(await probe()).toEqual({ ok: true });
    expect(FakeWorker.made).toHaveLength(1);
  });
});

/**
 * Список операций — из кода модулей, а не по памяти: проверка, отставшая от них, впустила бы браузер, который на первом
 * же ключе откажет.
 */
describe('проверка не отстаёт от модулей', () => {
  it('проверены все операции WebCrypto, которые модули ключей и кадров называют', async () => {
    const root = join(import.meta.dirname, '..');
    const sources = ['csk1', 'csk1/shell', 'csk1/state', 'cfe1', 'media'].flatMap((folder) =>
      readdirSync(join(root, folder))
        .filter((name) => /^(?!vectors|testing|test-kit).*(?<!\.test)\.ts$/.test(name))
        .map((name) => readFileSync(join(root, folder, name), 'utf8')),
    );
    const named = sources.flatMap((text) =>
      [...text.matchAll(/\bsubtle\.(\w+)\(/g)].map(([, name]) => name!),
    );
    expect(await why()).toBe('ok');
    const probed = new Set([...operations].map((operation) => operation.split(' ')[0]));
    expect([...probed].sort()).toEqual([...new Set(named)].sort());
  });

  it('и сами операции — те, от параметров которых зависит движок', async () => {
    expect(await why()).toBe('ok');
    expect([...operations].sort()).toEqual([
      'decrypt AES-GCM 128',
      'decrypt AES-GCM 64',
      'deriveBits ECDH 256',
      'deriveBits HKDF 256',
      'deriveBits HKDF 96',
      'deriveKey HKDF AES-GCM',
      'digest SHA-256',
      'encrypt AES-GCM 128',
      'encrypt AES-GCM 64',
      'exportKey raw',
      'generateKey ECDH',
      'generateKey ECDSA',
      'importKey AES-GCM raw',
      'importKey ECDH raw',
      'importKey ECDSA raw',
      'importKey HKDF raw',
      'importKey HMAC raw',
      'sign ECDSA',
      'sign HMAC',
      'verify ECDSA',
      'verify HMAC',
    ]);
  });
});
