import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import type { TelegramPass, TelegramPasses, TelegramPlace } from '../api';
import { InviteGuest } from './InviteGuest';
import { PlaceSheet } from './PlaceSheet';

/*
  Лист «Пригласить гостя» (шаг 4б, волна 2): открытие только читает список (Ruling 23: предел суток не тратится), пропуск
  выдаёт «Создать ссылку» — билет с только что выданной ссылкой (`…/g#<пропуск>`), «Поделиться» (если браузер умеет) и
  «Скопировать ссылку», остаток на сутки «из 10» и список пропусков с «Отозвать» вторым шагом. Служба — подмена
  `TelegramApi` (ответы — `internal/api/passes.go`).
*/
const NOW = Date.parse('2026-12-13T12:00:00Z');
const URL_ = 'https://cord.online/g#AbCdEfGhIjKlMnOpQrStUv';
const waiting = (id: string, extra: Partial<TelegramPass> = {}): TelegramPass => ({
  id,
  state: 'waiting',
  entered: false,
  guest: null,
  inviter: 'Иван',
  mine: true,
  expiresAt: '2026-12-14T12:00:00Z',
  ...extra,
});
const used = (id: string, guest: string, extra: Partial<TelegramPass> = {}): TelegramPass => ({
  ...waiting(id),
  state: 'used',
  entered: true,
  guest,
  ...extra,
});
/** Забран, а гость не входил: имени служба не знает. */
const claimed = (id: string): TelegramPass => ({ ...waiting(id), state: 'used' });
const list = (passes: TelegramPass[], mine = 7, meeting = 40): TelegramPasses => ({
  passes,
  left: { mine, meeting },
});

/** Свойства `navigator`, которых у jsdom нет (`clipboard`, `share`), — на время случая. */
const added: string[] = [];
function give(name: 'clipboard' | 'share', value: unknown) {
  Object.defineProperty(navigator, name, { value, configurable: true });
  added.push(name);
}
afterEach(() => {
  cleanup();
  for (const name of added.splice(0)) Reflect.deleteProperty(navigator, name);
  vi.restoreAllMocks();
});

function show(
  answers: TelegramPasses[],
  {
    issue = vi.fn(async () => ({ id: 'pass-new-000001', url: URL_, expiresAt: '2026-12-14T12:00:00Z' })),
    revoke = vi.fn(async () => {}),
    role = 'member' as 'member' | 'admin',
  } = {},
) {
  const api = {
    issuePass: issue,
    passes: vi.fn(async () => answers.shift() ?? list([])),
    revokePass: revoke,
  };
  render(<InviteGuest open onOpenChange={() => {}} api={api} title="ДОТА" role={role} now={() => NOW} />);
  return api;
}
const sheet = () => screen.findByRole('dialog', { name: 'Пригласить гостя' });
/** «Создать ссылку» — выдать пропуск и дождаться билета. */
async function create(dialog: HTMLElement) {
  await act(async () =>
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Создать ссылку' })),
  );
  await within(dialog).findByText(URL_);
}

describe('лист «Пригласить гостя»', () => {
  it('открытие только читает список: пропуск не выдан, есть «Создать ссылку»', async () => {
    const api = show([list([waiting('pass-wait-00001')], 7)]);
    const dialog = await sheet();
    expect(await within(dialog).findByRole('button', { name: 'Создать ссылку' })).toBeVisible();
    expect(within(dialog).getByText('осталось 7 из 10')).toBeVisible();
    expect(within(dialog).getAllByText(/^ждёт гостя, до /).length).toBe(1);
    expect(api.issuePass).not.toHaveBeenCalled();
    expect(api.passes).toHaveBeenCalledOnce();
    expect(dialog.querySelector('.ticket')).toBeNull();
  });

  it('открыли и закрыли лист трижды — ни одного пропуска; отозвать можно без выдачи', async () => {
    const revoke = vi.fn(async () => {});
    const api = {
      issuePass: vi.fn(async () => ({ id: 'pass-new-000001', url: URL_, expiresAt: '2026-12-14T12:00:00Z' })),
      passes: vi.fn(async () => list([waiting('pass-wait-00001')], 7)),
      revokePass: revoke,
    };
    const view = (open: boolean) => (
      <InviteGuest open={open} onOpenChange={() => {}} api={api} title="ДОТА" role="member" now={() => NOW} />
    );
    const { rerender } = render(view(true));
    for (let round = 0; round < 2; round++) {
      await within(await sheet()).findByRole('button', { name: 'Создать ссылку' });
      rerender(view(false));
      rerender(view(true));
    }
    const dialog = await sheet();
    fireEvent.click(
      await within(dialog).findByRole('button', { name: /^Отозвать неиспользованный пропуск до / }),
    );
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Отозвать' })));
    expect(revoke).toHaveBeenCalledWith('pass-wait-00001');
    expect(api.issuePass).not.toHaveBeenCalled();
    expect(api.passes).toHaveBeenCalledTimes(3);
  });

  it('«Создать ссылку» показывает билет и ссылку с #; осталось «из 10»', async () => {
    const api = show([list([]), list([waiting('pass-new-000001')], 6)]);
    const dialog = await sheet();
    await create(dialog);
    expect(api.issuePass).toHaveBeenCalledOnce();
    const card = dialog.querySelector('.ticket')!;
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent('Пропуск во встречу');
    expect(card).toHaveTextContent('«ДОТА»');
    expect(card).toHaveTextContent(URL_);
    expect(within(dialog).getByText('Ссылка на одного: первый вошедший забирает пропуск.')).toBeVisible();
    expect(within(dialog).getByText('осталось 6 из 10')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Скопировать ссылку' })).toBeVisible();
  });

  it('«Скопировать ссылку» — ссылка в буфере, билет «отрывается», «Ссылка скопирована»', async () => {
    const writeText = vi.fn(async () => {});
    give('clipboard', { writeText });
    show([list([]), list([waiting('pass-new-000001')], 6)]);
    const dialog = await sheet();
    await create(dialog);
    await act(async () =>
      fireEvent.click(within(dialog).getByRole('button', { name: 'Скопировать ссылку' })),
    );
    expect(writeText).toHaveBeenCalledWith(URL_);
    expect(dialog.querySelector('.ticket')).toHaveAttribute('data-torn');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Ссылка скопирована');
  });

  it('«Поделиться» — только если браузер умеет: navigator.share со ссылкой', async () => {
    show([list([]), list([waiting('pass-new-000001')], 6)]);
    let dialog = await sheet();
    await create(dialog);
    expect(within(dialog).queryByRole('button', { name: 'Поделиться' })).toBeNull();
    cleanup();
    const share = vi.fn(async () => {});
    give('share', share);
    show([list([]), list([waiting('pass-new-000001')], 6)]);
    dialog = await sheet();
    await create(dialog);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Поделиться' })));
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: URL_ }));
    expect(dialog.querySelector('.ticket')).toHaveAttribute('data-torn');
  });

  it('предел — текст с остатком 0, пропуск не выдаётся', async () => {
    const api = show([list([waiting('pass-old-000001')], 0, 40)]);
    const dialog = await sheet();
    expect(await within(dialog).findByText('осталось 0 из 10')).toBeVisible();
    expect(within(dialog).getByText('Пропуски на эти сутки кончились — новые появятся позже.')).toBeVisible();
    expect(api.issuePass).not.toHaveBeenCalled();
    expect(dialog.querySelector('.ticket')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Создать ссылку' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Ещё пропуск' })).toBeNull();
  });

  it('предел встречи меньше своего — остаток по нему', async () => {
    show([list([], 7, 0)]);
    const dialog = await sheet();
    expect(await within(dialog).findByText('осталось 0 из 10')).toBeVisible();
  });

  it('выдача упёрлась в предел (429) — тот же текст, список заново', async () => {
    const issue = vi.fn(async () => {
      throw new ApiError(429, 'TG_RATE_LIMIT', 'Слишком часто', { code: 'TG_RATE_LIMIT' });
    });
    const api = show([list([], 1), list([], 0)], { issue });
    const dialog = await sheet();
    await act(async () =>
      fireEvent.click(await within(dialog).findByRole('button', { name: 'Создать ссылку' })),
    );
    expect(await within(dialog).findByText('осталось 0 из 10')).toBeVisible();
    expect(within(dialog).getByText('Пропуски на эти сутки кончились — новые появятся позже.')).toBeVisible();
    expect(api.passes).toHaveBeenCalledTimes(2);
  });

  it('список: вошедший — «Ольга, во встрече», забранный без входа — без имени, ждущий — «ждёт гостя, до …»', async () => {
    show([
      list([used('pass-used-00001', 'Ольга'), claimed('pass-took-00001'), waiting('pass-wait-00001')], 0),
    ]);
    const dialog = await sheet();
    expect(await within(dialog).findByText('Ольга, во встрече')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Отозвать пропуск: Ольга' })).toBeVisible();
    expect(within(dialog).getByText('пропуск забран, входа ещё не было')).toBeVisible();
    expect(within(dialog).getAllByText(/во встрече/)).toHaveLength(1);
    expect(within(dialog).getAllByText(/^ждёт гостя, до /).length).toBeGreaterThan(0);
    // Забранный без входа — вопрос без имени: имени служба не знает.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отозвать забранный пропуск' }));
    expect(within(dialog).getByRole('heading', { name: 'Отозвать забранный пропуск?' })).toBeVisible();
    expect(within(dialog).getByText('Ссылка перестанет открывать встречу.')).toBeVisible();
  });

  it('«Отозвать» после подтверждения с именем гостя убирает строку; «Отменить» — ничего не делает', async () => {
    const revoke = vi.fn(async () => {});
    show([list([used('pass-used-00001', 'Ольга')], 0)], { revoke });
    const dialog = await sheet();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Отозвать пропуск: Ольга' }));
    expect(within(dialog).getByRole('heading', { name: 'Отозвать пропуск: Ольга?' })).toBeVisible();
    expect(
      within(dialog).getByText('Ольга выйдет из встречи и больше не войдёт по этой ссылке.'),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отозвать пропуск: Ольга' }));
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Отозвать' })));
    expect(revoke).toHaveBeenCalledWith('pass-used-00001');
    expect(within(dialog).queryByText('Ольга, во встрече')).toBeNull();
    expect(within(dialog).getByRole('status')).toHaveTextContent('Пропуск отозван');
  });

  it('отзыв не вышел (служба не ответила) — строка остаётся, отказ словами', async () => {
    const revoke = vi.fn(async () => {
      throw new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен', { code: 'TG_OFF' });
    });
    show([list([used('pass-used-00001', 'Ольга')], 0)], { revoke });
    const dialog = await sheet();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Отозвать пропуск: Ольга' }));
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Отозвать' })));
    expect(within(dialog).getByRole('alert')).not.toBeEmptyDOMElement();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(within(dialog).getByText('Ольга, во встрече')).toBeVisible();
  });

  it('админ беседы видит чужие пропуски — с тем, кто приглашает', async () => {
    show([list([used('pass-used-00002', 'Лев', { mine: false, inviter: 'Аня' })], 0)], { role: 'admin' });
    const dialog = await sheet();
    expect(await within(dialog).findByText('Пропуски встречи')).toBeVisible();
    expect(within(dialog).getByText('приглашает Аня')).toBeVisible();
  });

  it('снова открыли лист — неиспользованная ссылка та же, новый пропуск не тратится', async () => {
    const issue = vi.fn(async () => ({
      id: 'pass-new-000001',
      url: URL_,
      expiresAt: '2026-12-14T12:00:00Z',
    }));
    const api = {
      issuePass: issue,
      passes: vi.fn(async () => list([waiting('pass-new-000001')], 6)),
      revokePass: vi.fn(async () => {}),
    };
    const view = (open: boolean) => (
      <InviteGuest open={open} onOpenChange={() => {}} api={api} title="ДОТА" role="member" now={() => NOW} />
    );
    api.passes.mockResolvedValueOnce(list([], 7));
    const { rerender } = render(view(true));
    await create(await sheet());
    rerender(view(false));
    rerender(view(true));
    expect(await within(await sheet()).findByText(URL_)).toBeVisible();
    expect(issue).toHaveBeenCalledOnce();
    // «Ещё пропуск» — второму гостю.
    await act(async () =>
      fireEvent.click(within(await sheet()).getByRole('button', { name: 'Ещё пропуск' })),
    );
    expect(issue).toHaveBeenCalledTimes(2);
  });
});

const place: TelegramPlace = { id: 'pB', chatTitle: 'Игры', topicName: 'ДОТА', topic: true };

describe('«Пригласить гостя» в листе «Встреча беседы»', () => {
  it('первой кнопкой листа — открывает приглашение', async () => {
    const onInvite = vi.fn();
    render(
      <PlaceSheet
        open
        onOpenChange={() => {}}
        api={{
          placeMeeting: vi.fn(async () => ({
            roomId: 'r',
            title: 'ДОТА',
            method: 'code' as const,
            boundAt: '2026-12-13T11:00:00Z',
            boundBy: null,
            door: 'pinned' as const,
            canPin: true,
            canTopics: false,
            forum: false,
          })),
          unbind: vi.fn(),
          restoreDoor: vi.fn(),
          topics: vi.fn(),
          newTopic: vi.fn(),
        }}
        link={{ status: vi.fn(), unbind: vi.fn() }}
        role="admin"
        place={place}
        now={() => NOW}
        onUnbound={vi.fn()}
        onCreateIn={vi.fn(async () => {})}
        onInvite={onInvite}
      />,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Встреча беседы' });
    const invite = await within(dialog).findByRole('button', { name: 'Пригласить гостя' });
    const buttons = within(dialog.querySelector('.tg-sheet__actions')!).getAllByRole('button');
    expect(buttons[0]).toBe(invite);
    fireEvent.click(invite);
    expect(onInvite).toHaveBeenCalledOnce();
  });
});
