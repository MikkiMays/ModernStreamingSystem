import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, publicApi, request, RoomApi } from './client';
import { maintenance, noteCapabilities, noteRefused } from '../core/maintenance';
import { declareCaps, settleCaps } from '../core/client-kind';
import { profileSecret } from '../core/identity';
import { sha256 } from '../core/proof-solve';
import { i18next } from '../i18n';

/*
  Отказ сервера — словами для человека.

  FastAPI на неверный ввод отвечает 422 со списком ошибок проверки в `detail`, и интерфейс
  показывал «[object Object]»: например, на поиск в каталоге длиннее 120 знаков — а таких полей
  поиска теперь пять, по одному на сцену.
*/

afterEach(() => vi.unstubAllGlobals());

function answer(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(body === undefined ? '' : JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ),
  );
}

async function refusal() {
  const error = await request('/anything').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

it('список ошибок проверки FastAPI (422) — одной фразой, а не «[object Object]»', async () => {
  answer(422, {
    detail: [
      {
        type: 'string_too_long',
        loc: ['query', 'query'],
        msg: 'String should have at most 120 characters',
        input: 'x'.repeat(121),
        ctx: { max_length: 120 },
      },
    ],
  });
  const error = await refusal();
  expect(error.message).toBe('Проверьте введённое и попробуйте ещё раз');
  expect(error.status).toBe(422);
  expect(error.code).toBe('REQUEST_FAILED');
});

it('любой другой не строковый `detail` — та же фраза', async () => {
  answer(400, { detail: { reason: 'x' } });
  expect((await refusal()).message).toBe('Проверьте введённое и попробуйте ещё раз');
  answer(400, { detail: 42 });
  expect((await refusal()).message).toBe('Проверьте введённое и попробуйте ещё раз');
});

it('отказ словами сервера остаётся его словами, а без слов — «Не удалось выполнить запрос»', async () => {
  answer(400, { code: 'WATCH_INVALID', detail: 'Эта площадка выключена на этом сервере' });
  const error = await refusal();
  expect(error.message).toBe('Эта площадка выключена на этом сервере');
  expect(error.code).toBe('WATCH_INVALID');
  answer(502, undefined);
  expect((await refusal()).message).toBe('Не удалось выполнить запрос');
  answer(500, { detail: null });
  expect((await refusal()).message).toBe('Не удалось выполнить запрос');
});

it('на другом языке отказ говорит переводом по коду, а без перевода — словами сервера (E14)', async () => {
  await i18next.changeLanguage('en');
  try {
    i18next.addResourceBundle('en', 'translation', { errors: { ROOM_FULL: 'The meeting is full' } }, true);
    answer(409, { code: 'ROOM_FULL', detail: 'Во встрече уже 20 участников' });
    const error = await refusal();
    expect(error.message).toBe('The meeting is full');
    expect(error.code).toBe('ROOM_FULL');
    // Код, которого в каталоге языка ещё нет (сервер новее клиента), — словами сервера. WATCH_INVALID с E14-B
    // переведён, поэтому здесь — код, которого нет нигде.
    answer(400, { code: 'NOT_IN_CATALOG_YET', detail: 'Эта площадка выключена на этом сервере' });
    expect((await refusal()).message).toBe('Эта площадка выключена на этом сервере');
  } finally {
    await i18next.changeLanguage('ru');
  }
});

/*
  Профиль устройства во входах (T52).

  Ядро держит одну активную встречу на профиль и узнаёт его по `X-Cord-Profile` — во всех дверях во
  встречу. «Выйти оттуда и войти сюда» — тот же запрос с `X-Cord-Leave`. Остальные запросы профиль
  не несут: ему незачем ходить туда, где он ничего не решает.
*/

const sent = () => {
  const call = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.at(-1)!;
  return { path: call[0], headers: call[1].headers as Record<string, string> };
};

it('каждый вход во встречу несёт профиль, повтор после отказа — ещё и встречу, которую покидают', async () => {
  const profile = profileSecret();
  const admission = { roomId: 'room-2', credential: 'member.secret' } as never;
  const room = { commandId: 'c', title: 'Т', name: 'И', approvalRequired: false };
  const entries: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ['/api/v1/rooms', () => publicApi.create(room), () => publicApi.create(room, 'room-1')],
    [
      '/api/v1/rooms/room-2/join',
      () => publicApi.join('room-2', { commandId: 'c', invite: 'i', name: 'И' }),
      () => publicApi.join('room-2', { commandId: 'c', invite: 'i', name: 'И' }, 'room-1'),
    ],
    [
      '/api/v1/rooms/join-by-code',
      () => publicApi.joinCode({ commandId: 'c', code: '123456789', name: 'И' }),
      () => publicApi.joinCode({ commandId: 'c', code: '123456789', name: 'И' }, 'room-1'),
    ],
    [
      '/api/v1/rooms/room-2/rejoin',
      () => new RoomApi(admission).rejoin('И', 'c'),
      () => new RoomApi(admission).rejoin('И', 'c', 'room-1'),
    ],
  ];
  for (const [path, plain, leaving] of entries) {
    answer(200, {});
    await plain();
    expect(sent().path).toBe(path);
    expect(sent().headers['X-Cord-Profile']).toBe(profile);
    expect(sent().headers['X-Cord-Leave']).toBeUndefined();
    await leaving();
    expect(sent().headers['X-Cord-Profile']).toBe(profile);
    expect(sent().headers['X-Cord-Leave']).toBe('room-1');
  }
  // Снимок, команды и прочее профиль не несут.
  await new RoomApi(admission).snapshot();
  expect(sent().headers['X-Cord-Profile']).toBeUndefined();
});

it('уход из встречи — с keepalive (переживёт закрытие вкладки и Mini App), прочие команды — без', async () => {
  const room = new RoomApi({ roomId: 'room-2', credential: 'member.secret' } as never);
  const init = () => (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.at(-1)![1];
  answer(200, {});
  await room.command({ commandId: 'c1', type: 'leave' });
  expect(init().keepalive).toBe(true);
  // Тело — десятки байт: предел keepalive (64 КиБ на страницу) уходу не грозит.
  expect(new Blob([String(init().body)]).size).toBeLessThan(1024);
  await room.command({ commandId: 'c2', type: 'message.send', text: 'привет' });
  expect(init().keepalive).toBeUndefined();
});

it('подробности отказа ядра (RFC 7807) доходят до интерфейса значениями', async () => {
  answer(409, {
    code: 'ALREADY_IN_MEETING',
    detail: 'Вы уже во встрече «Вечер»',
    roomId: 'room-1',
    title: 'Вечер',
  });
  const error = await refusal();
  expect(error.code).toBe('ALREADY_IN_MEETING');
  expect(error.problem).toMatchObject({ roomId: 'room-1', title: 'Вечер' });
});

/*
  Невидимая проверка «не бот» (E11-B): создание встречи и вход по коду берут задачу у сервера и
  прикладывают ответ заголовком `X-Cord-Proof`. Устаревший ответ — один повтор со свежей задачей.
*/
it('создание и вход по коду несут ответ на задачу «не бот», устаревший — повторяются один раз', async () => {
  let issued = 0;
  let refuse = 1;
  const posts: Record<string, string>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init: RequestInit) => {
      if (path.startsWith('/api/v1/proof')) {
        const salt = `соль${++issued}?expires=1&for=code&k=x`;
        const body = {
          algorithm: 'SHA-256',
          challenge: sha256(salt + 42),
          maxnumber: 100,
          salt,
          signature: 's',
        };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      }
      posts.push(init.headers as Record<string, string>);
      if (refuse-- > 0)
        return Promise.resolve(
          new Response(JSON.stringify({ code: 'PROOF_INVALID', detail: 'Не удалось проверить браузер' }), {
            status: 403,
          }),
        );
      return Promise.resolve(new Response('{}', { status: 200 }));
    }),
  );
  await publicApi.joinCode({ commandId: 'c', code: '123456789', name: 'И' });
  expect(posts).toHaveLength(2);
  const answers = posts.map(
    (headers) =>
      JSON.parse(
        new TextDecoder().decode(
          Uint8Array.from(atob(headers['X-Cord-Proof'] ?? ''), (c) => c.charCodeAt(0)),
        ),
      ) as { number: number; salt: string },
  );
  expect(answers.map((a) => a.number)).toEqual([42, 42]);
  expect(answers[0]!.salt).not.toBe(answers[1]!.salt);
  expect(posts[1]!['X-Cord-Profile']).toBe(profileSecret());

  // Выключенная проверка (204) — вход без заголовка.
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, init: RequestInit) =>
      Promise.resolve(
        path.startsWith('/api/v1/proof')
          ? new Response(null, { status: 204 })
          : new Response(JSON.stringify({ sent: init.headers }), { status: 200 }),
      ),
    ),
  );
  const answer = (await publicApi.create({
    commandId: 'c',
    title: 'Т',
    name: 'И',
    approvalRequired: false,
  })) as unknown as {
    sent: Record<string, string>;
  };
  expect(answer.sent['X-Cord-Proof']).toBeUndefined();
});

/*
  Отказ самого `fetch` — тоже словами. Срок браузера (`AbortSignal.timeout`) отвечал «signal timed
  out», и эта строка стояла в предвходе вместо «Сервер не ответил вовремя» (наблюдение 25.10 на
  стенде под нагрузкой). Тип ошибки прежний: `TimeoutError` узнают по имени.
*/
function failing(error: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(error)),
  );
}

it('срок браузера — «Сервер не ответил вовремя», а не «signal timed out»', async () => {
  failing(new DOMException('signal timed out', 'TimeoutError'));
  const error = await request('/rooms', { method: 'POST' }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DOMException);
  expect((error as DOMException).name).toBe('TimeoutError');
  expect((error as DOMException).message).toBe(i18next.t(($) => $.failure.timeout));
  expect((error as DOMException).message).not.toMatch(/signal/);
});

it('обрыв сети — «Нет связи с сервером», а не «Failed to fetch»', async () => {
  failing(new TypeError('Failed to fetch'));
  const error = await request('/rooms').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TypeError);
  expect((error as TypeError).message).toBe(i18next.t(($) => $.failure.offline));
});

it('отмена самим приложением — как есть: её никто не показывает', async () => {
  const aborted = new DOMException('The operation was aborted.', 'AbortError');
  failing(aborted);
  await expect(request('/rooms')).rejects.toBe(aborted);
});

/*
  Технические работы (R194): отказ двери и возможности сервера открывают страницу работ. Дренаж
  выкатки — другой код и другое обещание: идущие встречи живут, страницы нет.
*/
describe('технические работы', () => {
  afterEach(() => noteCapabilities({}));

  it('отказ двери `503 MAINTENANCE_WINDOW` открывает страницу работ', async () => {
    answer(503, { code: 'MAINTENANCE_WINDOW', detail: 'Идут технические работы', retryAfter: 120 });
    expect((await refusal()).code).toBe('MAINTENANCE_WINDOW');
    expect(maintenance.get()).not.toBeNull();
  });

  it('дренаж выкатки `503 MAINTENANCE` и занятое ядро страницу не открывают', async () => {
    answer(503, { code: 'MAINTENANCE', detail: 'Сервер обновляется', retryAfter: 120 });
    await refusal();
    answer(503, { code: 'SERVER_BUSY', detail: 'Сервер занят' });
    await refusal();
    expect(maintenance.get()).toBeNull();
  });

  it('шлюз без ядра (502) — не повод ни открыть страницу, ни закрыть её', async () => {
    answer(502, undefined);
    await publicApi.capabilities().catch(() => {});
    expect(maintenance.get()).toBeNull();
    noteRefused();
    answer(502, undefined);
    await publicApi.capabilities().catch(() => {});
    expect(maintenance.get()).not.toBeNull();
  });

  it('возможности сервера сами сообщают об окне и о его конце', async () => {
    const notice = { phase: 'active', startsAt: 1, endsAt: Date.now() + 1000, expiresAt: Date.now() + 2000 };
    answer(200, { admissionOpen: false, maintenance: true, maintenanceWindow: notice });
    await publicApi.capabilities();
    expect(maintenance.get()?.endsAt).toBe(notice.endsAt);
    answer(200, { admissionOpen: true, maintenance: false });
    await publicApi.capabilities();
    expect(maintenance.get()).toBeNull();
  });
});

/*
  Умение вести шифрованную встречу (Р-192) страница узнаёт проверкой, а запросы её не ждут: загрузка страницы ею не
  задерживается. Первый вход может уйти раньше ответа — и ядро откажет клиенту, который на деле всё умеет.
*/
describe('умения клиента', () => {
  const sent: { path: string; headers: Record<string, string>; body: unknown }[] = [];
  /** Ядро, которое пускает только с умением; задач «не бот» — по одной на вход. */
  function core({ code = 'E2EE_CLIENT_REQUIRED', status = 409, proofs = false } = {}) {
    let issued = 0;
    const spent = new Set<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        if (path.startsWith('/api/v1/proof')) {
          if (!proofs) return new Response(null, { status: 204 });
          const salt = `соль${++issued}?expires=1`;
          const challenge = sha256(salt + 1);
          const task = { algorithm: 'SHA-256', challenge, maxnumber: 10, salt, signature: 's' };
          return new Response(JSON.stringify(task));
        }
        sent.push({ path, headers, body: init.body });
        const proof = headers['X-Cord-Proof'];
        const stale = proofs && (!proof || spent.has(proof));
        if (proof) spent.add(proof);
        if (stale) return new Response(JSON.stringify({ code: 'PROOF_INVALID' }), { status: 403 });
        return headers['X-Cord-Caps'] === 'e2ee1'
          ? new Response(JSON.stringify({ roomId: 'r' }))
          : new Response(JSON.stringify({ code, detail: 'Обновите страницу' }), { status });
      }),
    );
  }
  const join = () => publicApi.join('r', { commandId: 'c', invite: 'i', name: 'И' });
  const caps = () => sent.map(({ headers }) => headers['X-Cord-Caps']);
  const refused = { status: 409, code: 'E2EE_CLIENT_REQUIRED' };
  /** Проверка, конец которой назначает тест. */
  function checking(): { done(words: string | null): void; fail(): void } {
    let [done, fail] = [() => {}, () => {}];
    settleCaps(
      new Promise<void>((resolve, reject) => ([done, fail] = [resolve, () => reject(new Error('x'))])),
    );
    return { done: (words) => (declareCaps(words), done()), fail: () => fail() };
  }
  const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
  afterEach(() => {
    sent.length = 0;
    declareCaps(null);
    settleCaps(null);
  });

  it('никто не объявлял — заголовка нет ни в одном запросе, отказ отдан как есть', async () => {
    core();
    await expect(join()).rejects.toMatchObject(refused);
    await request('/capabilities').catch(() => {});
    expect(caps()).toEqual([undefined, undefined]);
    expect(Object.keys(sent[1]!.headers)).toEqual(['X-Cord-Client']);
  });

  it('объявлены — заголовок во всех запросах; сняты — его снова нет', async () => {
    core();
    declareCaps('e2ee1');
    await join();
    await request('/capabilities');
    await new RoomApi({ roomId: 'r', credential: 'p' } as never).token();
    declareCaps(null);
    await request('/capabilities').catch(() => {});
    expect(caps()).toEqual(['e2ee1', 'e2ee1', 'e2ee1', undefined]);
  });

  it('идущая проверка запрос не задерживает', async () => {
    core({ code: 'OTHER', status: 400 });
    checking();
    const answer = join().catch((error: unknown) => error);
    expect(sent).toHaveLength(1);
    expect(await answer).toMatchObject({ code: 'OTHER' });
    expect(sent).toHaveLength(1);
  });

  it('запрос обогнал проверку, а она удалась — тот же запрос повторён один раз, с заголовком', async () => {
    core();
    const check = checking();
    const answer = join();
    await soon();
    expect(sent).toHaveLength(1);
    check.done('e2ee1');
    expect(await answer).toEqual({ roomId: 'r' });
    expect(caps()).toEqual([undefined, 'e2ee1']);
    expect(sent[1]).toMatchObject({ path: sent[0]!.path, body: sent[0]!.body });
  });

  it('проверка удалась, пока шёл ответ, — повтор тот же', async () => {
    core();
    const check = checking();
    const answer = join();
    check.done('e2ee1');
    expect(await answer).toEqual({ roomId: 'r' });
    expect(sent).toHaveLength(2);
  });

  it('умения нет или проверка сорвалась — отказ как есть, без повтора', async () => {
    for (const end of ['done', 'fail'] as const) {
      sent.length = 0;
      core();
      const check = checking();
      const answer = join().catch((error: unknown) => error);
      await soon();
      if (end === 'done') check.done(null);
      else check.fail();
      expect(await answer).toMatchObject({ ...refused, message: 'Обновите страницу' });
      expect(sent).toHaveLength(1);
    }
  });

  it('первая проверка не успела, вторая удалась — отказ, пришедший между ними, ждёт вторую и повторён', async () => {
    core();
    checking().done(null);
    const answer = join();
    // Вторая начата, когда запрос без заголовка уже в пути.
    const second = checking();
    await soon();
    expect(sent).toHaveLength(1);
    second.done('e2ee1');
    expect(await answer).toEqual({ roomId: 'r' });
    expect(caps()).toEqual([undefined, 'e2ee1']);
  });

  it('вторая проверка началась, пока отказ ждал первую, — ждёт и её; третьей — уже нет', async () => {
    for (const words of ['e2ee1', null]) {
      sent.length = 0;
      declareCaps(null);
      core();
      const first = checking();
      const answer = join().catch((error: unknown) => error);
      await soon();
      const second = checking();
      first.done(null);
      await soon();
      expect(sent).toHaveLength(1);
      if (words === null) checking();
      second.done(words);
      if (words) expect(await answer).toEqual({ roomId: 'r' });
      else expect(await answer).toMatchObject(refused);
      expect(caps()).toEqual(words ? [undefined, words] : [undefined]);
    }
  });

  it('отказали запросу с заголовком — повторять нечего', async () => {
    core();
    checking().done('e2ee2');
    await expect(join()).rejects.toMatchObject(refused);
    expect(caps()).toEqual(['e2ee2']);
  });

  it('повтор один: отказали снова — отказ', async () => {
    core();
    const check = checking();
    const answer = join().catch((error: unknown) => error);
    check.done('e2ee2');
    expect(await answer).toMatchObject(refused);
    expect(caps()).toEqual([undefined, 'e2ee2']);
  });

  it('вход с задачей «не бот»: ответ на неё истрачен отказом — вход доходит со свежим', async () => {
    core({ proofs: true });
    const check = checking();
    const answer = publicApi.joinCode({ commandId: 'c', code: '123456789', name: 'И' });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    check.done('e2ee1');
    expect(await answer).toEqual({ roomId: 'r' });
    expect(caps()).toEqual([undefined, 'e2ee1', 'e2ee1']);
  });
});
