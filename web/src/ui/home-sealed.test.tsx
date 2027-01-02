import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publicApi } from '../api/client';
import { encryptionAbility, encryptionOffered } from '../core/meeting-encryption';
import { HomeEntry } from './HomeEntry';

/*
  Плита «Шифрованная встреча» (Р-210). Стоять ли ей на главной, решено до первого кадра — по странице и по прошлому
  ответу сервера — и до ухода с неё не пересматривается: меняется только состояние плиты. Иначе она появлялась бы под
  пальцем, который уже нажимает «Присоединиться».
*/
const KEY = 'cord:e2ee:offer';
const LINE = 'Слышат и видят только участники';
const CLOSED = 'Сейчас недоступно';
const CANNOT = 'Пока только на компьютере, в свежей версии Chrome, Яндекс Браузера, Edge или Firefox';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36';
const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';

const clients: QueryClient[] = [];
/** Сервер ещё молчит; ответит — когда скажет тест, и дальше отвечает так же. */
let settle: (outcome: object) => void;
/** Ответ дошёл до экрана: ждём самого запроса, а не часов. */
const told = (outcome: object) =>
  act(async () => {
    const heard = new Promise<void>((done) =>
      clients
        .at(-1)!
        .getQueryCache()
        .subscribe((event) => {
          if (event.type === 'updated' && ['success', 'error'].includes(event.action.type)) done();
        }),
    );
    settle(outcome);
    await heard;
    // Экран узнаёт об ответе из очереди самого react-query; встать в неё следом — значит дождаться и его.
    await new Promise<void>((done) => notifyManager.schedule(done));
  });
const answer = (server: { e2ee?: string; admissionOpen?: boolean; maintenance?: boolean }) =>
  told({ admissionOpen: true, name: 'Cord', ...server });
const refuse = () => told(new TypeError('Failed to fetch'));

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROME);
  const outcome = new Promise<object>((resolve) => (settle = resolve));
  vi.spyOn(publicApi, 'capabilities').mockImplementation(async () => {
    const said = await outcome;
    if (said instanceof Error) throw said;
    return said as never;
  });
  encryptionOffered.set('off');
  encryptionAbility.set('off');
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
  encryptionOffered.set('off');
  encryptionAbility.set('off');
});

/** Главная открыта; `kept` — чем сервер ответил на этом устройстве в прошлый раз. */
function open(kept?: string) {
  if (kept) localStorage.setItem(KEY, kept);
  const onCreate = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  clients.push(client);
  const view = render(
    <QueryClientProvider client={client}>
      <HomeEntry onCreate={onCreate} onJoin={vi.fn()} />
    </QueryClientProvider>,
  );
  const hero = view.container.querySelector('.home-entry__hero')!;
  const first = [...hero.children];
  return {
    ...view,
    onCreate,
    /** Видна ли плита — так же, как её видит диктор. */
    sealed: () => view.queryByRole('button', { name: 'Шифрованная встреча' }),
    /** Место под плиту: узел в разметке, виден он или ждёт. */
    room: () => hero.querySelector('.home-entry__sealed'),
    plate: () => view.getByRole('button', { name: 'Новая встреча' }),
    /** Всё, что стояло в первом кадре, стоит там же, и ничего не прибавилось. */
    still: () => expect([...hero.children]).toEqual(first),
  };
}

describe('место плиты решено до первого кадра', () => {
  it.each(['optin', 'default'])('сервер в прошлый раз предлагал (%s) — плита стоит сразу', async (kept) => {
    const home = open(kept);
    expect(home.sealed()).toBeEnabled();
    expect(home.sealed()).toHaveAccessibleDescription(LINE);
    expect(home.sealed()).toHaveAttribute('type', 'button');
    expect(home.sealed()).toHaveAttribute('data-tour', 'sealed');
    // По порядку чтения — сразу за «Новой встречей», перед входом по коду.
    expect(home.plate().compareDocumentPosition(home.sealed()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const join = home.getByRole('form', { name: 'Войти по коду' });
    expect(home.sealed()!.compareDocumentPosition(join)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await answer({ e2ee: kept });
    expect(home.sealed()).toBeEnabled();
    expect(home.sealed()).toHaveAccessibleDescription(LINE);
    home.still();
  });

  it('в прошлый раз не предлагал — ни плиты, ни места, что бы он ни ответил теперь; со следующего открытия — есть', async () => {
    const home = open('off');
    expect(home.room()).toBeNull();
    await answer({ e2ee: 'optin' });
    expect(home.room()).toBeNull();
    home.still();
    cleanup();
    expect(open().sealed()).toBeEnabled();
  });

  it.each([
    ['Safari', SAFARI],
    ['старый Chrome (Р-211)', CHROME.replace('143', '109')],
  ])('%s: странице такие встречи заведомо не по силам — ни плиты, ни места', async (_, userAgent) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    const home = open('optin');
    expect(home.room()).toBeNull();
    await answer({ e2ee: 'default' });
    expect(home.room()).toBeNull();
    home.still();
  });

  describe('сервер здесь ещё не отвечал — место оставлено, а плиты не видно', () => {
    it('ни диктору, ни нажатию; предложил — она проступает на том же месте', async () => {
      const home = open();
      const room = home.room();
      expect(room).toBeInTheDocument();
      expect(room).toHaveAttribute('data-place', 'held');
      expect(home.sealed()).toBeNull();
      expect(room).toBeDisabled();
      // Знакомству показывать нечего: шага о ней не будет.
      expect(room).not.toHaveAttribute('data-tour');
      fireEvent.click(room!);
      expect(home.onCreate).not.toHaveBeenCalled();
      await answer({ e2ee: 'optin' });
      expect(room).toHaveAttribute('data-tour', 'sealed');
      expect(home.sealed()).toBe(room);
      expect(room).toHaveAttribute('data-place', 'arrived');
      expect(room).toBeEnabled();
      home.still();
    });

    it('не предлагает — место остаётся пустым, пока главную не откроют снова', async () => {
      const home = open();
      await answer({});
      expect([home.sealed(), home.room() !== null]).toEqual([null, true]);
      home.still();
      cleanup();
      expect(open().room()).toBeNull();
    });

    it('не ответил — место остаётся пустым', async () => {
      const home = open();
      await refuse();
      expect([home.sealed(), home.room() !== null]).toEqual([null, true]);
      home.still();
    });
  });
});

describe('меняется только состояние плиты', () => {
  const now = (home: ReturnType<typeof open>) => [
    (home.sealed() as HTMLButtonElement).disabled ? 'выключена' : 'нажимается',
    document.getElementById(home.sealed()!.getAttribute('aria-describedby')!)!.textContent,
  ];

  it('сервер передумал — выключена и говорит об этом', async () => {
    const home = open('optin');
    await answer({ e2ee: 'off' });
    expect(now(home)).toEqual(['выключена', CLOSED]);
    fireEvent.click(home.sealed()!);
    expect(home.onCreate).not.toHaveBeenCalled();
    home.still();
  });

  it('проступила, а следующий ответ — «не предлагаю»: со своего места она не уходит', async () => {
    const home = open();
    await answer({ e2ee: 'optin' });
    act(() => encryptionOffered.set('off'));
    expect(now(home)).toEqual(['выключена', CLOSED]);
    home.still();
  });

  it('сервер недоступен — о плите ничего нового: она как была, как и «Новая встреча»', async () => {
    const home = open('optin');
    await refuse();
    expect(now(home)).toEqual(['нажимается', LINE]);
    expect(home.plate()).toBeEnabled();
  });

  it.each([
    ['checking', 'нажимается', LINE],
    ['unsure', 'нажимается', LINE],
    ['ok', 'нажимается', LINE],
    ['cannot', 'выключена', CANNOT],
  ] as const)('проверка браузера: %s — %s', async (able, state, line) => {
    const home = open('optin');
    await answer({ e2ee: 'optin' });
    act(() => encryptionAbility.set(able));
    expect(now(home)).toEqual([state, line]);
    home.still();
  });

  it('не умеет браузер, и сервер не предлагает — сказано о том, что не пройдёт само', async () => {
    const home = open('optin');
    act(() => encryptionAbility.set('cannot'));
    await answer({ e2ee: 'off' });
    expect(now(home)).toEqual(['выключена', CANNOT]);
  });

  it.each([{ admissionOpen: false }, { admissionOpen: false, maintenance: true }])(
    'встречи сейчас не создаются (%o) — выключены обе плиты',
    async (closed) => {
      const home = open('optin');
      await answer({ e2ee: 'optin', ...closed });
      expect(now(home)).toEqual(['выключена', CLOSED]);
      expect(home.plate()).toBeDisabled();
      home.still();
    },
  );

  it('место под самую длинную строку занято заранее: плита от смены слов не растёт', () => {
    const home = open('optin');
    expect(home.room()!.querySelector('[data-longest]')).toHaveAttribute('data-longest', CANNOT);
  });
});

it('вид встречи выбирает плита: «Новая встреча» — обычная, «Шифрованная встреча» — шифрованная', async () => {
  const home = open('optin');
  fireEvent.click(home.plate());
  fireEvent.click(home.sealed()!);
  await answer({ e2ee: 'default' });
  fireEvent.click(home.plate());
  fireEvent.click(home.sealed()!);
  expect(home.onCreate.mock.calls).toEqual([['open'], ['sealed'], ['open'], ['sealed']]);
});
