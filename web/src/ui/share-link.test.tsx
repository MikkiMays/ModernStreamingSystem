// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import QRCode from 'qrcode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publicApi } from '../api/client';
import { beginInviteCopy } from '../core/invite-copy';
import type { Meeting } from '../core/meeting';
import { rememberMode, noteLinkSecret } from '../core/meeting-mode';
import { Store } from '../core/store';
import { ADVICE_DELAY_MS, BackgroundNote } from './BackgroundNote';
import { Invite } from './Invite';
import { InviteCopiedNotice } from './InviteCopiedNotice';
import { ToastProvider } from './kit';
import { Prejoin } from './Prejoin';

vi.mock('../api/client', async (load) => ({
  ...(await load<typeof import('../api/client')>()),
  prepareHuman: vi.fn(),
  publicApi: { create: vi.fn(), join: vi.fn(), joinCode: vi.fn() },
}));
vi.mock('../media/session', () => ({}));

/**
 * Ссылка на встречу показывается в четырёх местах (Р-192). Секрет шифрованной встречи дописывает к ней страница — в
 * каждом из них; у встречи без запомненного секрета ссылка прежняя, знак в знак. Чужому сайту секрет не отдаётся нигде.
 */
const K = 'TGluay1zZWNyZXQtay0xNg';
const SECRET = '10000000-0000-4000-8000-000000000000';
const PLAIN = '20000000-0000-4000-8000-000000000000';
const core = (roomId: string) => `https://cord.test/join/${roomId}#invite=${'a'.repeat(43)}`;
const code = `${location.origin}/join/449853989`;

const writeText = vi.fn(async (_text: string) => {});
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  // Встреча `SECRET` шифрована и помнит свою ссылку, `PLAIN` — шифрована, но вошли в неё по коду.
  noteLinkSecret(SECRET, { k: K, kg: null });
  rememberMode(SECRET, 1);
  rememberMode(PLAIN, 1);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const meetingOf = (roomId: string, invite: string | null) =>
  ({
    admission: { participantId: 'self', roomId, inviteUrl: invite, snapshot: { code: '449853989' } },
    invite: new Store<string | null>(invite),
    ended: new Store<string | null>(null),
    snapshot: new Store({ title: 'Созвон', code: '449853989', participants: [{ id: 'self', owner: true }] }),
    media: {
      state: new Store({ status: 'connected', error: null }),
      micGap: new Store(null),
      platform: { os: 'ios', mobile: true, standalone: true, app: false, telegram: false },
    },
  }) as unknown as Meeting;
const settled = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

type Place = (roomId: string, invite: string | null) => Promise<string[]>;

/** Окно «Пригласить»: поле, QR-код и «Скопировать». */
const dialog: Place = async (roomId, invite) => {
  const qr = vi.spyOn(QRCode, 'toString') as unknown as ReturnType<typeof vi.fn>;
  render(<Invite meeting={meetingOf(roomId, invite)} open onOpenChange={() => {}} />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Ссылка приглашения' }).value;
  fireEvent.click(screen.getByRole('button', { name: 'Скопировать приглашение' }));
  await settled();
  const drawn = qr.mock.calls.map(([text]) => text as string);
  qr.mockRestore();
  return [field, ...drawn, ...writeText.mock.calls.flat()];
};
/** Подсказка о фоне на телефоне. */
const background: Place = async (roomId, invite) => {
  render(<BackgroundNote meeting={meetingOf(roomId, invite)} />);
  act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
  fireEvent.click(screen.getByRole('button', { name: 'Скопировать ссылку' }));
  await settled();
  return writeText.mock.calls.flat();
};
/** Тост новой встречи, когда буфер не дался. */
const notice: Place = async (roomId, invite) => {
  writeText.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
  beginInviteCopy()(null);
  render(
    <ToastProvider>
      <InviteCopiedNotice meeting={meetingOf(roomId, invite)} />
    </ToastProvider>,
  );
  await settled();
  writeText.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Скопировать' }));
  await settled();
  return writeText.mock.calls.flat();
};
/** «Начать встречу» кладёт ссылку в буфер сразу. */
const creation: Place = async (roomId, invite) => {
  vi.stubGlobal(
    'MediaStream',
    class {
      getTracks = () => [];
      getAudioTracks = () => [];
    },
  );
  localStorage.setItem('cord:name', 'Ника');
  const admission = { roomId, participantId: 'self', inviteUrl: invite, snapshot: { code: '449853989' } };
  vi.mocked(publicApi.create).mockResolvedValue(admission as never);
  const onJoin = vi.fn();
  render(<Prejoin destination={null} onBack={vi.fn()} onJoin={onJoin} />);
  fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
  await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
  // Во встречу уходит адрес ядра: его пишут в хранилища и отдают дальше.
  expect(onJoin.mock.calls[0]![0]).toMatchObject({ inviteUrl: invite });
  return writeText.mock.calls.flat();
};

describe.each([
  ['окно «Пригласить»', dialog, 3],
  ['подсказка о фоне', background, 1],
  ['тост новой встречи', notice, 1],
  ['буфер при создании', creation, 1],
])('ссылка на встречу: %s', (_, place, times) => {
  it('без запомненного секрета — прежняя, знак в знак', async () => {
    expect(await place(PLAIN, core(PLAIN))).toEqual(Array(times).fill(core(PLAIN)));
  });

  it('с запомненным — с секретом', async () => {
    expect(await place(SECRET, core(SECRET))).toEqual(Array(times).fill(`${core(SECRET)}&k=${K}`));
  });

  it('приглашения нет — как прежде: вход по коду или адрес страницы', async () => {
    const link = place === background ? location.href : code;
    expect(await place(SECRET, null)).toEqual(Array(times).fill(link));
  });
});

it('«Поделиться в Telegram» несёт ссылку чужому сайту — без секрета', () => {
  render(<Invite meeting={meetingOf(SECRET, core(SECRET))} open onOpenChange={() => {}} />);
  const share = new URL(document.querySelector<HTMLAnchorElement>('a[href^="https://t.me/"]')!.href);
  expect(share.searchParams.get('url')).toBe(core(SECRET));
  expect(share.href).not.toContain(K);
});
