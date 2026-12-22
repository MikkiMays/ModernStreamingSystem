import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import type { TelegramApi, TelegramHub } from '../api';
import type { TelegramShell } from '../sdk';
import { Hub } from './Hub';
import css from './hub.css?raw';

/*
  Хаб Mini App (шаг 5, задача 7): каркас — панель вкладок «Главная», «Друзья», «Магазин», «Профиль» и первый запрос
  хаба с опросом раз в 15 с (`useHub`, Ruling 12). «Главная» и «Друзья» — задача 8 (`Home.test.tsx`,
  `Friends.test.tsx`); «Магазин» и «Профиль» — задача 9 (`Profile.test.tsx`).
*/
const place = (id: string, topicName: string, extra: Record<string, unknown> = {}) => ({
  id,
  chatTitle: 'Игры по вечерам',
  topicName,
  topic: true,
  picture: null,
  emoji: null,
  color: '#6FB9F0',
  meeting: true,
  openedAt: '2026-12-12T18:03:11Z',
  ...extra,
});
const hub = (...places: ReturnType<typeof place>[]): TelegramHub => ({ live: [], places, friends: [] });

function shell(): TelegramShell & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    initData: 'auth_date=1&hash=x',
    platform: 'ios',
    language: 'ru',
    theme: () => 'dark',
    onTheme: () => () => {},
    look: () => 'cord',
    onLook: () => () => {},
    setLook: (look) => calls.push('look:' + look),
    back: (handler) => calls.push(handler ? 'back:show' : 'back:hide'),
    haptic: (kind) => calls.push('haptic:' + kind),
    confirmClosing: (on) => calls.push('closing:' + on),
    openExternal: (url) => calls.push('open:' + url),
    openTelegram: (url) => calls.push('tg:' + url),
    scanQr: async () => null,
    requestChat: async () => false,
    close: () => calls.push('close'),
  };
}

const me = {
  name: 'Иван Петров',
  username: 'ivan',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-51971',
  invisible: false,
};

function mount(
  answers: (() => Promise<TelegramHub>)[],
  tg = shell(),
  catalog: () => Promise<unknown> = async () => null,
) {
  const ask = vi.fn(() => (answers.length > 1 ? answers.shift()! : answers[0]!)());
  const api = { hub: ask, me: async () => me, catalog: vi.fn(catalog) } as unknown as TelegramApi;
  const onOpenPlace = vi.fn();
  const onFailed = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <Hub api={api} shell={tg} onOpenPlace={onOpenPlace} onFailed={onFailed} onErased={vi.fn()} />
    </QueryClientProvider>,
  );
  return { ask, onOpenPlace, onFailed, tg, view };
}

beforeEach(() => {
  document.getElementById('cord-boot')?.remove();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/*
  Волна оформления (22.12.2026): движение хаба. Сами кривые — `motion.css` (`motion.test.ts`); здесь — что разметка
  даёт им за что зацепиться: сторона, с которой въезжает вкладка, плашка выбранной вкладки и отклик её значка.
*/
describe('хаб: движение вкладок', () => {
  const view = () => document.querySelector<HTMLElement>('.tg-hub__view')!;
  const tab = (name: string) =>
    within(screen.getByRole('navigation', { name: 'Разделы Cord' })).getByRole('button', { name });

  it('хаб открывается одним движением (стороны нет); вкладка правее въезжает справа, левее — слева', async () => {
    mount([async () => hub(place('pA', 'DOTA'))]);
    await screen.findByRole('navigation', { name: 'Разделы Cord' });
    expect(view()).not.toHaveAttribute('data-from');
    fireEvent.click(tab('Магазин'));
    expect(view()).toHaveAttribute('data-from', 'right');
    fireEvent.click(tab('Друзья'));
    expect(view()).toHaveAttribute('data-from', 'left');
    fireEvent.click(tab('Профиль'));
    expect(view()).toHaveAttribute('data-from', 'right');
    fireEvent.click(tab('Главная'));
    expect(view()).toHaveAttribute('data-from', 'left');
  });

  it('плашка едет к выбранной вкладке (--tab), значок отвечает только после выбора человеком', async () => {
    mount([async () => hub(place('pA', 'DOTA'))]);
    const nav = await screen.findByRole('navigation', { name: 'Разделы Cord' });
    expect(nav.style.getPropertyValue('--tab')).toBe('0');
    // Первый показ — без отклика: значок «Главной» не прыгает сам по себе.
    expect(nav.querySelector('[data-pop]')).toBeNull();
    const glow = nav.querySelector('.tg-tabbar__glow')!;
    expect(glow).toHaveAttribute('aria-hidden', 'true');
    expect(glow.querySelector('span')).not.toHaveAttribute('data-moved');
    fireEvent.click(tab('Магазин'));
    expect(nav.style.getPropertyValue('--tab')).toBe('2');
    expect(tab('Магазин')).toHaveAttribute('data-pop', 'shop');
    expect(nav.querySelectorAll('[data-pop]')).toHaveLength(1);
    expect(nav.querySelector('.tg-tabbar__glow > span')).toHaveAttribute('data-moved');
  });
});

describe('хаб: панель вкладок', () => {
  it('четыре вкладки в панели «Разделы Cord», активная — «Главная» с aria-current="page"', async () => {
    mount([async () => hub(place('pA', 'DOTA'))]);
    const nav = await screen.findByRole('navigation', { name: 'Разделы Cord' });
    const tabs = within(nav).getAllByRole('button');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Главная', 'Друзья', 'Магазин', 'Профиль']);
    expect(within(nav).getByRole('button', { name: 'Главная' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Друзья', 'Магазин', 'Профиль'])
      expect(within(nav).getByRole('button', { name })).not.toHaveAttribute('aria-current');
    // Вкладку называет панель: заголовка страницы у вкладки нет.
    expect(screen.queryByRole('heading', { name: 'Главная' })).toBeNull();
  });

  it('смена вкладки — haptic("select") и другое содержимое; нажатие на активную — ничего', async () => {
    const { tg } = mount([async () => hub(place('pA', 'DOTA'))]);
    const nav = await screen.findByRole('navigation', { name: 'Разделы Cord' });
    const main = screen.getByRole('main');
    expect(within(main).getByRole('button', { name: /DOTA/ })).toBeVisible();
    fireEvent.click(within(nav).getByRole('button', { name: 'Главная' }));
    expect(tg.calls).not.toContain('haptic:select');
    fireEvent.click(within(nav).getByRole('button', { name: 'Друзья' }));
    expect(tg.calls).toEqual(['haptic:select']);
    expect(within(nav).getByRole('button', { name: 'Друзья' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Главная' })).not.toHaveAttribute('aria-current');
    expect(within(screen.getByRole('main')).queryByRole('button', { name: /DOTA/ })).toBeNull();
    // «Друзья» (задача 8): друзей в этом ответе нет — пустое состояние вкладки.
    expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Друзей пока нет' })).toBeVisible();
    fireEvent.click(within(nav).getByRole('button', { name: 'Магазин' }));
    expect(tg.calls).toEqual(['haptic:select', 'haptic:select']);
    // «Магазин» (задача 9) — плакат «скоро».
    expect(
      within(screen.getByRole('main')).getByRole('heading', { name: 'Магазин скоро откроется' }),
    ).toBeVisible();
    fireEvent.click(within(nav).getByRole('button', { name: 'Профиль' }));
    expect(tg.calls).toEqual(['haptic:select', 'haptic:select', 'haptic:select']);
    // «Профиль» (задача 9): человек и его номер Cord из `app/me`.
    expect(
      await within(screen.getByRole('main')).findByRole('heading', { name: 'Иван Петров' }),
    ).toBeVisible();
    expect(within(screen.getByRole('main')).getByRole('button', { name: /#CORD-51971/ })).toBeVisible();
  });

  it('место на «Главной» — onOpenPlace с его номером и лёгкий отклик', async () => {
    const { onOpenPlace, tg } = mount([async () => hub(place('pA', 'DOTA'), place('pB', 'Север'))]);
    fireEvent.click(await screen.findByRole('button', { name: /Север/ }));
    expect(onOpenPlace).toHaveBeenCalledWith('pB');
    expect(tg.calls).toContain('haptic:tap');
  });

  it('пока первый ответ хаба не пришёл — загрузка, панели нет', async () => {
    let answer: (value: TelegramHub) => void = () => {};
    mount([() => new Promise<TelegramHub>((resolve) => (answer = resolve))]);
    expect(screen.queryByRole('navigation')).toBeNull();
    act(() => answer(hub()));
    expect(await screen.findByRole('navigation', { name: 'Разделы Cord' })).toBeVisible();
  });
});

/*
  Review Focus 5: панель вкладок не ложится на жестовую полосу, список не уходит под панель, первый ряд — не под
  кнопками Telegram. Геометрию на кадрах меряет задача 10; здесь — что отступы взяты из зон (`--cord-inset-*`,
  `telegram.css`), а не числами.
*/
describe('хаб: отступы — из безопасных зон', () => {
  const rules = new Map<string, Record<string, string>>();
  for (const [, selector, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declared: Record<string, string> = {};
    for (const line of body!.split(';')) {
      const colon = line.indexOf(':');
      if (colon > 0)
        declared[line.slice(0, colon).trim()] = line
          .slice(colon + 1)
          .replace(/\s+/g, ' ')
          .trim();
    }
    rules.set(selector!.trim(), { ...rules.get(selector!.trim()), ...declared });
  }
  const rule = (selector: string) => {
    const found = rules.get(selector);
    expect(found, selector).toBeDefined();
    return found!;
  };

  it('панель плавает над нижней зоной: bottom — --cord-inset-bottom и зазор', () => {
    const bar = rule('.tg-tabbar');
    expect(bar.position).toBe('fixed');
    expect(bar.bottom).toBe('calc(var(--cord-inset-bottom, 0px) + var(--space-3))');
    expect(bar.height).toBe('var(--space-16)');
  });

  it('колонка: верх — под кнопками Telegram (--cord-inset-top), низ — панель, зона и запас', () => {
    const page = rule('.tg-hub__page');
    expect(page['padding-top']).toBe('calc(var(--cord-inset-top, 0px) + var(--space-3))');
    expect(page['padding-bottom']).toBe(
      'calc(var(--space-16) + var(--cord-inset-bottom, 0px) + var(--space-3) + var(--space-10))',
    );
    expect(page['padding-left']).toContain('var(--cord-inset-left, 0px)');
    expect(page['padding-right']).toContain('var(--cord-inset-right, 0px)');
  });

  it('знак Cord — в ряду кнопок Telegram и только в полном экране', () => {
    expect(rule('.tg-hub__mark').display).toBe('none');
    const shown = rule(":root[data-telegram-fullscreen='true'] .tg-hub__mark");
    expect(shown.display).toBe('grid');
    expect(shown.top).toBe('calc(var(--cord-inset-top, 0px) - var(--tg-content-top, 0px))');
    expect(shown.height).toBe('var(--tg-content-top, 0px)');
  });

  it('тосты хаба — над панелью вкладок, а не на ней', () => {
    expect(rule(".ui-toast__viewport[data-place='hub']").bottom).toBe(
      'calc(var(--cord-inset-bottom, 0px) + var(--space-3) + var(--space-16) + var(--space-2))',
    );
  });
});

/*
  Review Focus 4: хаб открыт часами, ядро перезапускается, сеть моргнула. Неудавшийся опрос не стирает список и не
  показывает экран отказа; отказ — только у первого запроса (нечего показать) и у конца сессии, которую уже не
  продлить (`TG_SESSION` после неудачной новой сессии по `initData`).
*/
describe('хаб: опрос раз в 15 с', () => {
  it('опрос идёт раз в 15 с и обновляет список', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ask } = mount([async () => hub(place('pA', 'DOTA')), async () => hub(place('pA', 'Север'))]);
    expect(await screen.findByRole('button', { name: /DOTA/ })).toBeVisible();
    expect(ask).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('button', { name: /Север/ })).toBeVisible();
  });

  it('опрос упал — список прежний, экрана отказа нет', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const failures = [
      new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен'),
      new TypeError('Failed to fetch'),
    ];
    const { ask, onFailed } = mount([
      async () => hub(place('pA', 'DOTA')),
      async () => Promise.reject(failures[0]!),
      async () => Promise.reject(failures[1]!),
      async () => hub(place('pA', 'DOTA')),
    ]);
    expect(await screen.findByRole('button', { name: /DOTA/ })).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(ask).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: /DOTA/ })).toBeVisible();
    expect(screen.getByRole('navigation', { name: 'Разделы Cord' })).toBeVisible();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('конец сессии посреди опроса (TG_SESSION) — в onFailed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const over = new ApiError(401, 'TG_SESSION', 'Сеанс закончился');
    const { onFailed } = mount([async () => hub(place('pA', 'DOTA')), async () => Promise.reject(over)]);
    await screen.findByRole('button', { name: /DOTA/ });
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
    expect(onFailed.mock.calls[0]![0]).toBe(over);
  });

  it('отказ первого запроса — в onFailed, вместе с повтором', async () => {
    const off = new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен');
    const { onFailed } = mount([async () => Promise.reject(off)]);
    await waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
    expect(onFailed.mock.calls[0]![0]).toBe(off);
    expect(typeof onFailed.mock.calls[0]![1]).toBe('function');
  });
});

/*
  Конец сессии — экраном всего Mini App, как у двери (`TelegramApp`): служба подменена на уровне `fetch`, сессия
  хаба кончилась посреди опроса, а `initData` старше часа — новая сессия не выйдет.
*/
describe('хаб в Mini App: сеанс закончился', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const replies: Record<string, (() => Response)[]> = {};
  const fetchMock = vi.fn(async (url: string) => {
    const next = replies[String(url)]?.shift();
    return next ? next() : json({});
  });
  beforeEach(() => {
    for (const key of Object.keys(replies)) delete replies[key];
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('TG_SESSION и устаревший initData — экран «Сеанс закончился» без «кнопкой в беседе»; «Закрыть» закрывает Mini App', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    replies['/api/v1/telegram/app/session'] = [
      () =>
        json({
          session: 'hub-token',
          user: { name: 'Иван', language: 'ru' },
          place: null,
          role: null,
          meeting: null,
          hub: true,
        }),
      () => json({ code: 'TG_INIT_DATA', detail: 'Telegram не подтвердил вход' }, 401),
    ];
    replies['/api/v1/telegram/app/hub'] = [
      () => json(hub(place('pA', 'DOTA'))),
      () => json({ code: 'TG_SESSION', detail: 'Сеанс Cord в Telegram закончился' }, 401),
    ];
    const { TelegramApp } = await import('../TelegramApp');
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByRole('button', { name: /DOTA/ })).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(await screen.findByRole('heading', { name: 'Сеанс закончился' })).toBeVisible();
    expect(screen.getByText('Cord был открыт слишком долго. Закройте его и откройте снова.')).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Разделы Cord' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
  });
});

/*
  Шаг 4б (задача 7): пустая «Главная» зовёт добавить бота в беседу — ссылкой `startgroup` внутри Telegram
  (`openTelegram`, не внешний браузер). Имя бота — из каталога службы (П-Ruling 28: по `username`); каталог не ответил
  — кнопки нет.
*/
describe('хаб: «Добавить Cord в беседу»', () => {
  const empty: TelegramHub = { live: [], places: [], friends: [] };

  it('каталог назвал бота — кнопка открывает startgroup внутри Telegram', async () => {
    const { tg } = mount([async () => empty], shell(), async () => ({
      username: 'cord_online_bot',
      ready: false,
    }));
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить Cord в беседу' }));
    expect(tg.calls).toContain(
      'tg:https://t.me/cord_online_bot?startgroup=cord&admin=pin_messages+manage_topics+manage_chat',
    );
    expect(tg.calls.some((call) => call.startsWith('open:'))).toBe(false);
  });

  it('каталог не ответил (службы нет, отказ) — кнопки нет', async () => {
    mount([async () => empty]);
    expect(await screen.findByRole('heading', { name: 'Здесь появятся ваши беседы' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Добавить Cord в беседу' })).toBeNull();
    cleanup();
    mount([async () => empty], shell(), async () => {
      throw new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен');
    });
    expect(await screen.findByRole('heading', { name: 'Здесь появятся ваши беседы' })).toBeVisible();
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Добавить Cord в беседу' })).toBeNull();
  });
});
