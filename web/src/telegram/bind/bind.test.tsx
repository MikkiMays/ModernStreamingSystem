import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import type { TelegramLinkStatus } from '../../core/telegram-link';
import type { TelegramPlace, TelegramTopics } from '../api';
import { CHOSEN_EVERY_MS, CHOSEN_WAIT_MS, PickChat } from './Pick';
import { PlaceSheet } from './PlaceSheet';
import { longCode, maskCode } from './Redeem';

/*
  Части привязки Mini App (шаг 4б, задача 7) по отдельности: маска короткого кода и разбор QR, лист «Встреча беседы»
  создателю встречи, который не админ беседы (данные — по его праву, П-Ruling 5), и ожидание выбранной беседы.
  Поток целиком — `TelegramApp.test.tsx`.
*/
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('код привязки', () => {
  it('маска: буквы и цифры, не больше восьми, дефис после четвёртого; регистр — как ввели', () => {
    expect(maskCode('k7m4')).toBe('k7m4');
    expect(maskCode('k7m4q')).toBe('k7m4-q');
    expect(maskCode('K7M4-qx9p')).toBe('K7M4-qx9p');
    expect(maskCode(' k7 m4 / qx 9p ')).toBe('k7m4-qx9p');
    expect(maskCode('k7m4qx9pzzzz')).toBe('k7m4-qx9p');
    expect(maskCode('кириллица')).toBe('');
  });

  it('длинный код — из ссылки Mini App в QR (`startapp=k…`); чужое — null', () => {
    const long = 'kAbcdefghij_klmnop-qrst';
    expect(longCode(`https://t.me/cord_online_bot?startapp=${long}&mode=fullscreen`)).toBe(long);
    expect(longCode(`https://t.me/cord_online_bot?startapp=${long}x`)).toBeNull();
    expect(longCode('https://t.me/cord_online_bot?startapp=pAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
    expect(longCode('https://example.com/')).toBeNull();
    expect(longCode('K7M4-QX9P')).toBeNull();
  });
});

const place: TelegramPlace = { id: 'pB', chatTitle: 'Игры', topicName: 'ДОТА', topic: true };
const status: TelegramLinkStatus = {
  place,
  bound: { by: { name: 'Аня', username: null }, at: '2026-12-13T12:01:00Z', method: 'qr' },
  host: 'on',
  code: null,
};

function sheet(
  role: 'admin' | 'member',
  link = { status: vi.fn(async () => status), unbind: vi.fn(async () => {}) },
) {
  const api = {
    placeMeeting: vi.fn(async () => {
      throw new ApiError(403, 'TG_NOT_ADMIN', 'Это может только администратор беседы', {
        code: 'TG_NOT_ADMIN',
      });
    }),
    unbind: vi.fn(async () => {}),
    restoreDoor: vi.fn(async () => {}),
    topics: vi.fn(async () => ({ general: { place: 'pG', meeting: true }, topics: [] }) as TelegramTopics),
    newTopic: vi.fn(),
  };
  const onUnbound = vi.fn();
  render(
    <PlaceSheet
      open
      onOpenChange={() => {}}
      api={api}
      link={link}
      role={role}
      place={place}
      now={() => Date.parse('2026-12-13T12:00:00Z')}
      onUnbound={onUnbound}
      onCreateIn={vi.fn(async () => {})}
    />,
  );
  return { api, link, onUnbound };
}

describe('лист «Встреча беседы»: создатель встречи, не админ беседы', () => {
  it('данные — по праву создателя (пропуском комнаты): кто и когда и «Отвязать»; действий админа нет', async () => {
    const { api, link } = sheet('member');
    const dialog = await screen.findByRole('dialog', { name: 'Встреча беседы' });
    expect(await within(dialog).findByText('Привязано: Аня, 13 декабря')).toBeVisible();
    expect(api.placeMeeting).not.toHaveBeenCalled();
    expect(link.status).toHaveBeenCalledOnce();
    expect(within(dialog).getByRole('button', { name: 'Отвязать' })).toBeVisible();
    for (const name of ['Темы', 'Вернуть кнопку в беседу', 'Сменить встречу'])
      expect(within(dialog).queryByRole('button', { name })).toBeNull();
    // Ruling 7: «Больше не входить организатором из Telegram» внутри Telegram не предлагается.
    expect(within(dialog).queryByRole('button', { name: /организатором/ })).toBeNull();
  });

  it('«Отвязать» после подтверждения — пропуском комнаты (место привязки), затем onUnbound', async () => {
    const { api, link, onUnbound } = sheet('member');
    const dialog = await screen.findByRole('dialog', { name: 'Встреча беседы' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Отвязать' }));
    expect(within(dialog).getByRole('heading', { name: 'Отвязать встречу от темы «ДОТА»?' })).toBeVisible();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Отвязать' })));
    expect(link.unbind).toHaveBeenCalledWith('pB');
    expect(api.unbind).not.toHaveBeenCalled();
    expect(onUnbound).toHaveBeenCalledOnce();
  });

  it('админ, которого разжаловали (TG_NOT_ADMIN), — по праву создателя', async () => {
    const { api, link } = sheet('admin');
    const dialog = await screen.findByRole('dialog', { name: 'Встреча беседы' });
    expect(await within(dialog).findByText('Привязано: Аня, 13 декабря')).toBeVisible();
    expect(api.placeMeeting).toHaveBeenCalledOnce();
    expect(link.status).toHaveBeenCalledOnce();
    expect(within(dialog).queryByRole('button', { name: 'Сменить встречу' })).toBeNull();
  });

  it('не админ и не создатель (403 по пропуску) — отказ словами и «Повторить», действий нет', async () => {
    const link = {
      status: vi.fn(async (): Promise<TelegramLinkStatus> => {
        throw new ApiError(403, 'NOT_OWNER', 'Это может только создатель встречи', { code: 'NOT_OWNER' });
      }),
      unbind: vi.fn(async () => {}),
    };
    sheet('member', link);
    const dialog = await screen.findByRole('dialog', { name: 'Встреча беседы' });
    // Отказ — словами места (`failureText`), без кода и пути.
    expect(await within(dialog).findByRole('alert')).not.toBeEmptyDOMElement();
    expect(within(dialog).queryByRole('button', { name: 'Отвязать' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Повторить' })).toBeVisible();
  });
});

describe('выбор беседы: ожидание бота', () => {
  function pick(chosen: () => Promise<unknown>) {
    const api = {
      chooseChat: vi.fn(async () => ({ button: 'btn-1', request: 7 })),
      chosen: vi.fn(chosen),
      topics: vi.fn(),
      newTopic: vi.fn(),
    };
    const shell = { requestChat: vi.fn(async () => true), haptic: vi.fn() };
    const onOpen = vi.fn(async () => ({
      user: { name: 'И', language: 'ru' },
      place,
      role: 'admin' as const,
      meeting: null,
    }));
    const onBind = vi.fn(async () => {});
    render(
      <PickChat
        api={api as never}
        shell={shell}
        title="Планёрка"
        onOpen={onOpen}
        onBind={onBind}
        onClose={() => {}}
      />,
    );
    return { api, shell, onOpen, onBind };
  }

  it('опрос раз в 2 с: бот увидел беседу не форум — место и сразу привязка к нему', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const answers = [
      { state: 'waiting' },
      { state: 'waiting' },
      { state: 'ready', place: 'pC', forum: false },
    ];
    const { api, onOpen, onBind } = pick(async () => answers.shift());
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Выбрать беседу' })));
    expect(screen.getByRole('heading', { name: 'Ждём беседу…' })).toBeVisible();
    expect(api.chosen).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(CHOSEN_EVERY_MS - 1)));
    expect(api.chosen).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(api.chosen).toHaveBeenCalledTimes(2);
    await act(async () => void (await vi.advanceTimersByTimeAsync(CHOSEN_EVERY_MS)));
    expect(api.chosen).toHaveBeenCalledTimes(3);
    expect(onOpen).toHaveBeenCalledWith('pC');
    expect(onBind).toHaveBeenCalledWith('pC');
  });

  it('две минуты бот не видит беседы — «Cord не увидел беседу» и «Выбрать беседу» снова; сбой опроса — молча', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let calls = 0;
    const { api } = pick(async () => {
      calls += 1;
      if (calls === 2) throw new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен');
      return { state: 'waiting' };
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Выбрать беседу' })));
    await act(async () => void (await vi.advanceTimersByTimeAsync(CHOSEN_WAIT_MS + CHOSEN_EVERY_MS)));
    expect(screen.getByRole('heading', { name: 'Cord не увидел беседу' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    const asked = api.chosen.mock.calls.length;
    expect(asked).toBeGreaterThanOrEqual(CHOSEN_WAIT_MS / CHOSEN_EVERY_MS);
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
    expect(api.chosen).toHaveBeenCalledTimes(asked);
    expect(screen.getByRole('button', { name: 'Выбрать беседу' })).toBeVisible();
  });

  it('ушли с экрана — опрос останавливается', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { api } = pick(async () => ({ state: 'waiting' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Выбрать беседу' })));
    cleanup();
    const asked = api.chosen.mock.calls.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
    expect(api.chosen).toHaveBeenCalledTimes(asked);
  });
});
