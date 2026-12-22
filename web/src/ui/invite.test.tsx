import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import { Invite } from './Invite';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/*
  QR-код приглашения — рисунком (SVG), а не PNG в 256 px: на телефоне с плотностью 2–3 растр
  растягивался и мылился (аудит чёткости E15-B на 360), а камера читает код по резким краям.
*/
it('QR-код приглашения — векторный рисунок со ссылкой встречи', async () => {
  const meeting = {
    admission: { participantId: 'self', roomId: 'room' },
    invite: new Store<string | null>(null),
    snapshot: new Store({ code: '449853989', participants: [{ id: 'self', owner: true }] }),
  } as unknown as Meeting;
  render(<Invite meeting={meeting} open onOpenChange={() => {}} />);
  const qr = await screen.findByRole('img', { name: 'QR-код приглашения во встречу' });
  const src = qr.getAttribute('src')!;
  expect(src.startsWith('data:image/svg+xml')).toBe(true);
  const svg = decodeURIComponent(src.slice(src.indexOf(',') + 1));
  expect(svg).toContain('<svg');
  expect(svg).toContain('shape-rendering="crispEdges"');
});

/** Встреча беседы: кода и ссылки нет — Cord публикует в беседе карточку того, чем заняты сейчас. */
function chatMeeting(snapshot: object) {
  return {
    telegram: false,
    admission: { participantId: 'self', roomId: 'room', credential: 'pass' },
    invite: new Store<string | null>(null),
    snapshot: new Store({ title: 'DOTA', titleLocked: true, participants: [], ...snapshot }),
  } as unknown as Meeting;
}

it('встреча беседы: приглашение публикуется в беседе видом интеграции', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  render(<Invite meeting={chatMeeting({ chess: {} })} open onOpenChange={() => {}} />);
  expect(screen.queryByText('Код встречи')).toBeNull();
  expect(screen.getByRole('img', { name: 'Карточка приглашения' }).getAttribute('src')).toBe(
    '/invites/chess-ru.webp',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Позвать в беседу' }));
  const done = await screen.findByRole('button', { name: 'Приглашение в беседе' });
  expect((done as HTMLButtonElement).disabled).toBe(true);
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('/api/v1/telegram/rooms/room/invite');
  expect(init.method).toBe('POST');
  expect(init.body).toBe('{"kind":"chess"}');
});

it('встреча беседы: отказ сказан, позвать можно ещё раз', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ code: 'TG_RATE_LIMIT', detail: 'Слишком часто' }), { status: 429 }),
    ),
  );
  render(<Invite meeting={chatMeeting({})} open onOpenChange={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Позвать в беседу' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Слишком часто');
  expect((screen.getByRole('button', { name: 'Позвать в беседу' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
});
