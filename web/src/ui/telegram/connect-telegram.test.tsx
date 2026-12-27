import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../../api/client';
import type { Participant, Snapshot } from '../../api/types';
import type { Meeting } from '../../core/meeting';
import { favoriteApi, type Favorite } from '../../core/favorites';
import { markAccountEntry, unmarkAccountEntry } from '../../core/account-entries';
import { MusicFeed } from '../../core/music-feed';
import { readPreferences, type Preferences } from '../../core/preferences';
import { MusicApi } from '../../core/services';
import { Store } from '../../core/store';
import type { TelegramLinkApi, TelegramLinkCode, TelegramLinkStatus } from '../../core/telegram-link';
import { Services } from '../Services';
import { Sidebar } from '../Sidebar';
import { ConnectTelegram } from './ConnectTelegram';

/*
  Панель «Подключить Telegram» (шаг 4б, задача 6): создатель встречи Cord сам решает отдать её беседе. Сначала —
  что будет (встреча станет встречей беседы и сменит название), и только по «Получить код» служба выдаёт код; дальше —
  QR и короткий код, обратный отсчёт и опрос, пока панель на экране; привязали — место беседы, кто и когда, «Это я» и
  «Отвязать», оба вторым шагом. Ушли с живым кодом — код отменён.
*/

vi.mock('qrcode', () => ({
  default: { toString: vi.fn(async (text: string) => `<svg data-text="${text}"></svg>`) },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const T0 = Date.parse('2026-12-13T12:00:00Z');
const LINK = 'https://t.me/cord_online_bot?startapp=kAAAAAAAAAAAAAAAAAAAAAA&mode=fullscreen';
const START = 'https://t.me/cord_online_bot?startgroup=kAAAAAAAAAAAAAAAAAAAAAA&admin=pin_messages';
const code = (expiresAt = '2026-12-13T12:10:00Z'): TelegramLinkCode => ({
  code: 'K7M4-QX9P',
  link: LINK,
  startgroup: START,
  expiresAt,
  interval: 3,
});
const unbound: TelegramLinkStatus = { place: null, bound: null, host: 'unavailable', code: null };
const pending = (expiresAt = '2026-12-13T12:10:00Z'): TelegramLinkStatus => ({
  ...unbound,
  code: { expiresAt },
});
const place = { id: 'pB', chatTitle: 'Игры', topicName: 'ДОТА', topic: true, picture: null, emoji: null };
const boundTo = (host: TelegramLinkStatus['host'] = 'off'): TelegramLinkStatus => ({
  place,
  bound: { by: { name: 'Иван', username: 'ivan' }, at: '2026-12-13T12:01:00Z', method: 'code' },
  host,
  code: null,
});

/** Служба понарошку: опрос отвечает по очереди `answers`, последний — дальше всегда. */
function fakeApi(...answers: (TelegramLinkStatus | Error)[]) {
  const queue = answers.length ? [...answers] : [unbound];
  const api = {
    catalog: vi.fn(async () => ({ username: 'cord_online_bot', ready: true })),
    status: vi.fn(async () => {
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next instanceof Error) throw next;
      return next;
    }),
    issue: vi.fn(async () => code()),
    cancel: vi.fn(async () => {}),
    unbind: vi.fn(async () => {}),
    host: vi.fn(async () => {}),
    unhost: vi.fn(async () => {}),
  };
  return api;
}
type Fake = ReturnType<typeof fakeApi>;

function show(api: Fake, props: { bound?: boolean; telegramSession?: boolean; now?: () => number } = {}) {
  const onGone = vi.fn();
  const view = render(
    <ConnectTelegram
      api={api as unknown as TelegramLinkApi}
      bound={props.bound ?? false}
      telegramSession={props.telegramSession}
      now={props.now ?? (() => T0)}
      onGone={onGone}
    />,
  );
  return { ...view, onGone };
}

/** Поддельные часы: таймеры и «сейчас» панели идут вместе. */
function clock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let now = T0;
  return {
    now: () => now,
    async pass(ms: number) {
      await act(async () => {
        now += ms;
        await vi.advanceTimersByTimeAsync(ms);
      });
    },
  };
}
const settle = () => act(async () => {});
/** Найти кнопку (дождавшись её), затем нажать — внутри act обновления до конца его области не видны. */
async function press(name: string | RegExp) {
  const button = await screen.findByRole('button', { name });
  await act(async () => fireEvent.click(button));
}

describe('панель «Подключить Telegram»', () => {
  it('без согласия код не запрашивается: сначала — что будет, и название встречи сменится', async () => {
    const api = fakeApi();
    show(api);
    expect(await screen.findByText('Встреча станет встречей беседы')).toBeInTheDocument();
    // Волна 4б-2: гостевые пропуски есть — текст плана снова говорит о них (до неё — без них, решение контролёра 13).
    expect(
      screen.getByText(
        'Код перестанет пускать посторонних; участники беседы войдут сами, гостям — пропуски.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Название встречи станет названием беседы.')).toBeInTheDocument();
    expect(api.issue).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    expect(api.issue).toHaveBeenCalledOnce();
  });

  it('код и QR показаны: QR ведёт на ссылку Mini App, рядом — шаги и «Добавить Cord в беседу»', async () => {
    const api = fakeApi();
    show(api);
    await press('Получить код');
    expect(screen.getByText('K7M4-QX9P')).toBeInTheDocument();
    const qr = await screen.findByRole('img', { name: 'QR-код привязки' });
    expect(qr).toHaveAttribute('width', '168');
    expect(decodeURIComponent(qr.getAttribute('src')!)).toContain(`data-text="${LINK}"`);
    expect(screen.getByRole('timer')).toHaveTextContent('Ещё 10:00');
    const steps = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent)).toEqual([
      'Откройте беседу в Telegram',
      '«Открыть Cord» → «Привязать существующую»',
      'Отсканируйте QR или введите код',
    ]);
    expect(screen.getByText('Ждём подтверждения…')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Добавить Cord в беседу' })).toHaveAttribute('href', START);
    expect(screen.getByRole('button', { name: 'Обновить код' })).toBeInTheDocument();
  });

  it('«Скопировать» кладёт короткий код в буфер', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    show(fakeApi());
    await press('Получить код');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Скопировать' })));
    expect(writeText).toHaveBeenCalledWith('K7M4-QX9P');
    expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument();
  });

  it('срок вышел — «Код устарел» и «Обновить код»: новый код, опрос — заново', async () => {
    const time = clock();
    const api = fakeApi(unbound, pending());
    show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(9 * 60_000 + 59_000);
    expect(screen.getByRole('timer')).toHaveTextContent('Ещё 0:01');
    await time.pass(1_000);
    expect(screen.getByText('Код устарел')).toBeInTheDocument();
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.queryByText('Ждём подтверждения…')).toBeNull();
    // Устаревший код больше не опрашивается.
    const polls = api.status.mock.calls.length;
    await time.pass(30_000);
    expect(api.status.mock.calls.length).toBe(polls);
    api.issue.mockResolvedValueOnce(code('2026-12-13T12:20:30Z'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Обновить код' })));
    expect(api.issue).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('timer')).toHaveTextContent('Ещё 10:00');
  });

  it('опрос раз в interval: привязали в Telegram — «Привязано», место и кто привязал', async () => {
    const time = clock();
    const api = fakeApi(unbound, pending(), pending(), boundTo());
    show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    expect(api.status).toHaveBeenCalledTimes(1);
    await time.pass(2_900);
    expect(api.status).toHaveBeenCalledTimes(1);
    await time.pass(100);
    expect(api.status).toHaveBeenCalledTimes(2);
    await time.pass(6_000);
    expect(api.status).toHaveBeenCalledTimes(4);
    expect(screen.getByText('Привязано')).toBeInTheDocument();
    expect(screen.getByText('ДОТА')).toBeInTheDocument();
    expect(screen.getByText('Игры')).toBeInTheDocument();
    // Привязанный код использован: уйти с панели — не отмена.
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it('код сменили в другом окне — этот больше не действует: «Код устарел»', async () => {
    const time = clock();
    const api = fakeApi(unbound, pending('2026-12-13T12:12:00Z'));
    show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(3_000);
    expect(screen.getByText('Код устарел')).toBeInTheDocument();
  });

  it('429 на опросе — молча ждёт Retry-After, ошибки не видно', async () => {
    const time = clock();
    const limited = new ApiError(429, 'TG_RATE_LIMIT', 'Слишком часто', { code: 'TG_RATE_LIMIT' }, 20);
    const api = fakeApi(unbound, limited, pending());
    show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(3_000);
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    await time.pass(19_000);
    expect(api.status).toHaveBeenCalledTimes(2);
    await time.pass(1_000);
    expect(api.status).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Ждём подтверждения…')).toBeInTheDocument();
  });

  it('403 на опросе (окно сменили «Это я», права нет) — панель закрывается без ошибки', async () => {
    const time = clock();
    const replaced = new ApiError(403, 'SESSION_REPLACED', 'Вы уже вошли', { code: 'SESSION_REPLACED' });
    const api = fakeApi(unbound, replaced);
    const { onGone } = show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(3_000);
    expect(onGone).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('уход с живым кодом — cancel(); без кода — ничего', async () => {
    const api = fakeApi(unbound, pending());
    const first = show(api);
    await press('Получить код');
    first.unmount();
    // Отмена — после сверки, что живой код встречи — этот (решение контролёра 13).
    await settle();
    expect(api.cancel).toHaveBeenCalledOnce();
    const again = fakeApi();
    const second = show(again);
    await screen.findByRole('button', { name: 'Получить код' });
    second.unmount();
    expect(again.cancel).not.toHaveBeenCalled();
  });

  it('уход с устаревшим кодом — без cancel(): отменять нечего', async () => {
    const time = clock();
    const api = fakeApi();
    const view = show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(10 * 60_000);
    view.unmount();
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it('привязанная встреча — название места, беседа, кто и когда привязал', async () => {
    show(fakeApi(boundTo()), { bound: true });
    expect(await screen.findByText('ДОТА')).toBeInTheDocument();
    expect(screen.getByText('Игры')).toBeInTheDocument();
    // Без рода: «Привязал» о любом имени было бы мужским (решение контролёра 13).
    expect(screen.getByText('Привязано: Иван (@ivan), 13 декабря')).toBeInTheDocument();
    // «Привязано» — только когда привязали на глазах.
    expect(screen.queryByText('Привязано')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Получить код' })).toBeNull();
  });

  it('привязавший удалил данные — только когда; «Это я» нет', async () => {
    const status = boundTo('unavailable');
    show(fakeApi({ ...status, bound: { ...status.bound!, by: null } }), { bound: true });
    expect(await screen.findByText('Привязано 13 декабря')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Это я/ })).toBeNull();
  });

  it('«Это я» спрашивает подтверждение с именем привязавшего, «Да, это я» зовёт host()', async () => {
    const api = fakeApi(boundTo('off'), boundTo('on'));
    show(api, { bound: true });
    // Перед тире — неразрывный пробел: тире не переносится в начало строки.
    await press('Это я\u00a0— входить организатором из Telegram');
    const dialog = screen.getByRole('dialog', { name: 'Иван\u00a0— это вы?' });
    expect(dialog).toHaveTextContent(
      'Иван будет входить из Telegram организатором этой встречи. После такого входа это окно выйдет из встречи.',
    );
    // Про избранное — только когда известно, в избранном ли встреча (`room`): здесь панель без него.
    expect(dialog).not.toHaveTextContent('избранн');
    expect(api.host).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Да, это я' })));
    expect(api.host).toHaveBeenCalledOnce();
    expect(await screen.findByText('Иван входит из Telegram организатором')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Больше не входить организатором из Telegram' })).toBeVisible();
  });

  /*
    Решение контролёра 13: «вернуться сюда можно из избранного» — только если встреча в избранном; иначе вопрос
    предлагает сохранить её туда тут же.
  */
  it.each([
    [true, 'Вернуться сюда можно из избранного.'],
    [false, 'Чтобы вернуться сюда, сохраните комнату в избранное.'],
  ])('«Это я»: в избранном — %s → «%s»', async (saved, line) => {
    const favorite = {
      roomId: 'room',
      title: 'Планёрка',
      code: '333444555',
      savedAt: 1,
      closed: false,
      canJoin: true,
      pinned: false,
    } as Favorite;
    vi.spyOn(favoriteApi, 'list').mockResolvedValue(saved ? [favorite] : []);
    const save = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ConnectTelegram
          api={fakeApi(boundTo('off')) as unknown as TelegramLinkApi}
          bound
          room={{ roomId: 'room', credential: 'token' }}
          now={() => T0}
          onGone={() => {}}
        />
      </QueryClientProvider>,
    );
    await press('Это я\u00a0— входить организатором из Telegram');
    const dialog = screen.getByRole('dialog', { name: 'Иван\u00a0— это вы?' });
    expect(await within(dialog).findByText(line)).toBeVisible();
    const star = within(dialog).queryByRole('button', { name: 'Сохранить комнату в избранное' });
    expect(!!star).toBe(!saved);
    if (star) {
      await act(async () => fireEvent.click(star));
      expect(save).toHaveBeenCalledWith({ roomId: 'room', credential: 'token' });
    }
  });

  /*
    I1 итоговой проверки волны Б: пропуск встречи, открытой из аккаунта, в избранное устройства не кладётся никогда —
    и здесь. Создатель обычной встречи вошёл в неё из аккаунта на чужом компьютере: сохранить её «сюда» вопрос не
    предлагает (запись пережила бы «Выйти»). С устройства — как прежде (тест выше).
  */
  it('«Это я» во встрече, открытой из аккаунта: сохранить её в избранное устройства вопрос не предлагает', async () => {
    vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
    const save = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined as never);
    markAccountEntry('room', { room: 'room' });
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <ConnectTelegram
            api={fakeApi(boundTo('off')) as unknown as TelegramLinkApi}
            bound
            room={{ roomId: 'room', credential: 'ACCOUNT-PASS' }}
            now={() => T0}
            onGone={() => {}}
          />
        </QueryClientProvider>,
      );
      await press('Это я\u00a0— входить организатором из Telegram');
      const dialog = screen.getByRole('dialog', { name: 'Иван\u00a0— это вы?' });
      await waitFor(() => expect(favoriteApi.list).toHaveBeenCalled());
      await act(async () => {});
      expect(within(dialog).queryByRole('button', { name: 'Сохранить комнату в избранное' })).toBeNull();
      expect(dialog).not.toHaveTextContent('Чтобы вернуться сюда, сохраните комнату в избранное.');
      expect(within(dialog).getByRole('button', { name: 'Да, это я' })).toBeVisible();
      expect(save).not.toHaveBeenCalled();
    } finally {
      unmarkAccountEntry('room');
    }
  });

  it('«Больше не входить организатором из Telegram» зовёт unhost(); отказ ядра — словами', async () => {
    const api = fakeApi(boundTo('on'));
    api.unhost.mockRejectedValueOnce(
      new ApiError(
        409,
        'HOST_UNAVAILABLE',
        'Вход организатором из Telegram есть только у встречи Cord, привязанной к беседе',
        {
          code: 'HOST_UNAVAILABLE',
        },
      ),
    );
    show(api, { bound: true });
    await press('Больше не входить организатором из Telegram');
    expect(api.unhost).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Вход организатором из Telegram есть только у встречи Cord, привязанной к беседе',
    );
  });

  it('в Telegram (Mini App) «Больше не входить…» не предлагается: окно закрыло бы само себя', async () => {
    show(fakeApi(boundTo('on')), { bound: true, telegramSession: true });
    expect(await screen.findByText('Иван входит из Telegram организатором')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Больше не входить организатором из Telegram' })).toBeNull();
    expect(screen.getByText('Отключить это можно в Cord вне Telegram')).toBeInTheDocument();
  });

  it('«Отвязать» спрашивает с названием, зовёт unbind(место) и возвращает к согласию', async () => {
    const api = fakeApi(boundTo(), unbound);
    show(api, { bound: true });
    await press('Отвязать');
    const dialog = screen.getByRole('dialog', { name: 'Отвязать встречу от темы «ДОТА»?' });
    expect(dialog).toHaveTextContent(
      'Участники беседы больше не войдут из Telegram. Встреча останется в Cord; пропуски гостей погаснут.',
    );
    expect(api.unbind).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Отвязать' })));
    expect(api.unbind).toHaveBeenCalledWith('pB');
    expect(await screen.findByText('Отвязано')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Получить код' })).toBeInTheDocument();
  });

  it('беседа целиком — «от беседы»', async () => {
    show(fakeApi({ ...boundTo(), place: { ...place, topicName: null, topic: false } }), { bound: true });
    await press('Отвязать');
    expect(screen.getByRole('dialog', { name: 'Отвязать встречу от беседы «Игры»?' })).toBeInTheDocument();
  });

  it('ядро объявило привязку (titleLocked) — панель перечитывает состояние сразу, не дожидаясь опроса', async () => {
    const api = fakeApi(unbound, boundTo());
    const view = show(api);
    await screen.findByRole('button', { name: 'Получить код' });
    view.rerender(
      <ConnectTelegram api={api as unknown as TelegramLinkApi} bound now={() => T0} onGone={() => {}} />,
    );
    expect(await screen.findByText('ДОТА')).toBeInTheDocument();
  });

  it('служба не ответила — словами и «Повторить»', async () => {
    const api = fakeApi(
      new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен. Попробуйте позже'),
      unbound,
    );
    show(api);
    expect(await screen.findByRole('alert')).toHaveTextContent('Cord в Telegram сейчас недоступен');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Повторить' })));
    expect(await screen.findByRole('button', { name: 'Получить код' })).toBeInTheDocument();
  });

  /* ---------- решение контролёра 13: правки панели после проверки задачи 6 ---------- */

  it('429 при открытии панели — молча ждёт Retry-After и спрашивает снова, без «Повторить»', async () => {
    const time = clock();
    const limited = new ApiError(429, 'TG_RATE_LIMIT', 'Слишком часто', { code: 'TG_RATE_LIMIT' }, 20);
    const api = fakeApi(limited, unbound);
    show(api, { now: time.now });
    await settle();
    expect(api.status).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Загружаем…');
    await time.pass(19_000);
    expect(api.status).toHaveBeenCalledOnce();
    await time.pass(1_000);
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Получить код' })).toBeInTheDocument();
  });

  it('после размонтирования запросов статуса нет: опрос и ожидание Retry-After гаснут вместе с панелью', async () => {
    const time = clock();
    const api = fakeApi(unbound, pending());
    const view = show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(3_000);
    expect(api.status).toHaveBeenCalledTimes(2);
    view.unmount();
    // Уход с живым кодом — одна сверка «мой ли это код» перед отменой, и больше ничего.
    await settle();
    expect(api.status).toHaveBeenCalledTimes(3);
    expect(api.cancel).toHaveBeenCalledOnce();
    await time.pass(60_000);
    expect(api.status).toHaveBeenCalledTimes(3);
    // Панель, ждущая Retry-After при открытии, тоже молчит после ухода.
    const limited = new ApiError(429, 'TG_RATE_LIMIT', 'Слишком часто', { code: 'TG_RATE_LIMIT' }, 5);
    const waiting = fakeApi(limited, unbound);
    const second = show(waiting, { now: time.now });
    await settle();
    second.unmount();
    await time.pass(30_000);
    expect(waiting.status).toHaveBeenCalledOnce();
  });

  it('скрытая страница — опрос стоит; вернулась на экран — спрашивает сразу', async () => {
    const time = clock();
    const api = fakeApi(unbound, pending());
    show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await time.pass(30_000);
    expect(api.status).toHaveBeenCalledOnce();
    visibility.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(api.status).toHaveBeenCalledTimes(2);
  });

  it('отмена адресная: код сменили в другом окне — уход с панели не отменяет чужой код', async () => {
    const api = fakeApi(unbound, pending('2026-12-13T12:12:00Z'));
    const view = show(api);
    await press('Получить код');
    view.unmount();
    await settle();
    // Живой код встречи — другой (выдан в другом окне): отменять его не наше дело.
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it('срок кода сверяется точно: другой код с тем же сроком до секунды — уже не этот', async () => {
    const time = clock();
    const api = fakeApi(unbound, pending('2026-12-13T12:10:00.400Z'));
    show(api, { now: time.now });
    await settle();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Получить код' })));
    await time.pass(3_000);
    expect(screen.getByText('Код устарел')).toBeInTheDocument();
  });

  it('код, выданный, пока панель закрывали, отменяется', async () => {
    const api = fakeApi(unbound, pending());
    let answer: (code: TelegramLinkCode) => void = () => {};
    api.issue.mockImplementationOnce(() => new Promise<TelegramLinkCode>((resolve) => (answer = resolve)));
    const view = show(api);
    await press('Получить код');
    view.unmount();
    await act(async () => answer(code()));
    await settle();
    expect(api.cancel).toHaveBeenCalledOnce();
  });

  it('у встречи уже есть место (привязали в другом окне) — «Получить код» показывает привязку', async () => {
    const api = fakeApi(unbound, boundTo());
    api.issue.mockRejectedValueOnce(
      new ApiError(409, 'TG_ALREADY_BOUND', 'У этой беседы уже есть встреча', { code: 'TG_ALREADY_BOUND' }),
    );
    show(api);
    await press('Получить код');
    expect(await screen.findByText('ДОТА')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/* ---------- карточка на витрине ---------- */

function meetingWith(can: string[], extra: Record<string, unknown> = {}) {
  const snapshot = new Store({
    participants: [{ id: 'self', owner: can.includes('telegram.link'), status: 'CONNECTED' }],
    integrationsAllowed: true,
    you: { can },
    watch: null,
    poker: null,
    durak: null,
    chess: null,
    gartic: null,
    board: null,
    ...extra,
  });
  return {
    admission: { roomId: 'room', participantId: 'self', credential: 'token', snapshot: {} },
    encryption: new Store(null),
    music: new MusicFeed(
      new MusicApi({ roomId: 'room', participantId: 'self', credential: 'token' } as Meeting['admission']),
    ),
    snapshot,
    ended: new Store<string | null>(null),
    media: {
      preferences: new Store<Preferences>(readPreferences()),
      saveSettings: vi.fn(),
      volumes: new Store({}),
      setVolume: vi.fn(),
      musicPlayoutMs: () => 0,
    },
    refresh: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    serverNow: () => T0,
  } as unknown as Meeting;
}

/** Служба Telegram по адресам; прочие службы (музыка) молчат. */
function serve(catalog: object | null) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/v1/telegram/catalog')
      return catalog
        ? new Response(JSON.stringify(catalog), { headers: { 'Content-Type': 'application/json' } })
        : new Response('404 page not found', { status: 404 });
    if (url === '/api/v1/telegram/rooms/room')
      return new Response(JSON.stringify(unbound), { headers: { 'Content-Type': 'application/json' } });
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function mount(meeting: Meeting) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Services meeting={meeting} />
    </QueryClientProvider>,
  );
}

const telegramCalls = (fetchMock: ReturnType<typeof serve>) =>
  fetchMock.mock.calls.map(([url]) => url).filter((url) => url.startsWith('/api/v1/telegram/'));

describe('карточка Telegram на витрине', () => {
  it('не создателю — кто подключает, а не «Скоро»; служба не спрашивается', async () => {
    const fetchMock = serve({ username: 'cord_online_bot', ready: true });
    mount(meetingWith([]));
    const card = screen.getByText('Telegram').closest('li')!;
    expect(card).toHaveTextContent('Подключает создатель встречи');
    expect(within(card).queryByText('Скоро')).toBeNull();
    expect(within(card).queryByRole('button')).toBeNull();
    await settle();
    expect(telegramCalls(fetchMock)).toEqual([]);
  });

  it('создателю при готовой службе — кнопка; открывает панель с согласием', async () => {
    const fetchMock = serve({ username: 'cord_online_bot', ready: true });
    mount(meetingWith(['telegram.link']));
    const card = await screen.findByRole('button', { name: /^Telegram/ });
    expect(card).toHaveTextContent('Привязать встречу к беседе');
    expect(within(screen.getByRole('list', { name: 'Связь с беседой' })).queryByText('Скоро')).toBeNull();
    fireEvent.click(card);
    expect(await screen.findByText('Встреча станет встречей беседы')).toBeInTheDocument();
    expect(telegramCalls(fetchMock)).toEqual(['/api/v1/telegram/catalog', '/api/v1/telegram/rooms/room']);
    // «Интеграции» — назад к витрине.
    fireEvent.click(screen.getByRole('button', { name: 'Интеграции' }));
    expect(await screen.findByRole('button', { name: /^Telegram/ })).toBeInTheDocument();
  });

  it('служба не готова (привязка выключена) — не кнопка; а привязанную встречу создатель всё равно откроет', async () => {
    serve({ username: 'cord_online_bot', ready: false });
    mount(meetingWith(['telegram.link']));
    await settle();
    expect(screen.queryByRole('button', { name: /^Telegram/ })).toBeNull();
    cleanup();
    serve({ username: 'cord_online_bot', ready: false });
    mount(meetingWith(['telegram.link'], { titleLocked: true }));
    const card = await screen.findByRole('button', { name: /^Telegram/ });
    expect(card).toHaveTextContent('Встреча привязана к беседе');
  });

  it('службы нет (404 без кода) — «недоступно», а у привязанной — что она привязана; «Скоро» нигде', async () => {
    serve(null);
    mount(meetingWith(['telegram.link']));
    await settle();
    await waitFor(() =>
      expect(screen.getByText('Telegram').closest('li')).toHaveTextContent(
        'Сейчас недоступно на этом сервере',
      ),
    );
    expect(screen.queryByRole('button', { name: /^Telegram/ })).toBeNull();
    cleanup();
    serve(null);
    mount(meetingWith(['telegram.link'], { titleLocked: true }));
    await settle();
    await waitFor(() =>
      expect(screen.getByText('Telegram').closest('li')).toHaveTextContent(
        'Встреча привязана к беседе Telegram',
      ),
    );
    expect(screen.getByText('Telegram').closest('li')).not.toHaveTextContent('Скоро');
    expect(screen.queryByRole('button', { name: /^Telegram/ })).toBeNull();
  });

  /* Решение контролёра 13: участник привязанной встречи видит не «Скоро», а то, что есть. */
  it('не создателю у привязанной встречи — «Встреча привязана к беседе Telegram», без «Скоро» и без нажатия', async () => {
    const fetchMock = serve({ username: 'cord_online_bot', ready: true });
    mount(meetingWith([], { titleLocked: true }));
    const card = screen.getByText('Telegram').closest('li')!;
    expect(card).toHaveTextContent('Встреча привязана к беседе Telegram');
    expect(within(card).queryByText('Скоро')).toBeNull();
    expect(within(card).queryByRole('button')).toBeNull();
    await settle();
    expect(telegramCalls(fetchMock)).toEqual([]);
  });
});

/* ---------- привязанная встреча в обычном вебе: список людей ---------- */

const person = (id: string, name: string, extra: Partial<Participant> = {}): Participant => ({
  id,
  name,
  avatar: '',
  status: 'CONNECTED',
  owner: false,
  generation: 0,
  recoveryDeadline: null,
  screen: false,
  service: null,
  ...extra,
});

function sidebarMeeting(titleLocked: boolean) {
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token', snapshot: {} },
    encryption: new Store(null),
    telegram: false,
    snapshot: new Store({
      id: 'room',
      participants: [person('me', 'Майя', { owner: true }), person('ann', 'Аня')],
      messages: [],
      integrationsAllowed: true,
      watch: null,
      poker: null,
      durak: null,
      you: { can: [] },
      ...(titleLocked ? { titleLocked } : {}),
    } as unknown as Snapshot),
    fileRevision: new Store(0),
    ended: new Store(null),
    messagesKept: new Store(false),
    over: new Store(false),
    draft: new Store(''),
    viewing: new Store(null),
    stageAway: new Store(null),
    pinnedCamera: new Store(null),
    cinema: new Store(null),
    cinemaAt: new Store(null),
    uploader: { state: new Store({ name: '', progress: 0, status: 'idle' }) },
    api: { files: vi.fn(async () => []) },
    media: {
      tracks: new Store([]),
      speaking: new Store<string[]>([]),
      screenPreviews: new Store({}),
      videoPaused: new Store({}),
      volumes: new Store({}),
      preferences: new Store({ layout: 'grid' }),
      levels: { watch: () => () => {}, tier: () => 0 },
      setVolume: vi.fn(),
      toggleParticipantMute: vi.fn(),
    },
    command: vi.fn(() => Promise.resolve()),
    refresh: vi.fn(),
  } as unknown as Meeting;
}

describe('привязанная встреча в обычном вебе', () => {
  it.each([false, true])('titleLocked=%s — «Пригласить» в списке людей есть', (titleLocked) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Sidebar
          meeting={sidebarMeeting(titleLocked)}
          panel="people"
          setPanel={vi.fn()}
          onClose={vi.fn()}
          onInvite={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'Пригласить в комнату' })).toBeVisible();
  });
});
