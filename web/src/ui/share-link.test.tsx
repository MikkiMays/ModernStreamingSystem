// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
 * каждом из них; у встречи без запомненного секрета ссылка прежняя, знак в знак. Через сервер Cord секрет не идёт, а
 * другой программе на своём устройстве — буферу, камере, Telegram — человек отдаёт ссылку целиком (Р-196).
 */
const K = 'TGluay1zZWNyZXQtay0xNg';
const SECRET = '10000000-0000-4000-8000-000000000000';
const PLAIN = '20000000-0000-4000-8000-000000000000';
/** В этих двух уже были. Созданная — всегда незнакомая: секрет её ссылки помнит только страница (Р-196). */
const ENTERED = { secret: SECRET, plain: PLAIN };
const BORN = {
  secret: '30000000-0000-4000-8000-000000000000',
  plain: '40000000-0000-4000-8000-000000000000',
};
const core = (roomId: string) => `${location.origin}/join/${roomId}#invite=${'a'.repeat(43)}`;
/** Приглашение, каким его назвало бы ядро, задумавшее увести секрет на похожий сервер. */
const FOREIGN = `https://cord-online.test/join/10000000-0000-4000-8000-000000000000#invite=${'a'.repeat(43)}`;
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
  noteLinkSecret(BORN.secret, { k: K, kg: null });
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
  render(<Prejoin destination={null} kind="open" onBack={vi.fn()} onJoin={onJoin} />);
  fireEvent.click(screen.getByRole('button', { name: 'Начать встречу' }));
  await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
  // Во встречу уходит адрес ядра: его пишут в хранилища и отдают дальше.
  expect(onJoin.mock.calls[0]![0]).toMatchObject({ inviteUrl: invite });
  return writeText.mock.calls.flat();
};

describe.each([
  ['окно «Пригласить»', dialog, 3, ENTERED],
  ['подсказка о фоне', background, 1, ENTERED],
  ['тост новой встречи', notice, 1, ENTERED],
  ['буфер при создании', creation, 1, BORN],
])('ссылка на встречу: %s', (_, place, times, { secret, plain }) => {
  it('без запомненного секрета — прежняя, знак в знак', async () => {
    expect(await place(plain, core(plain))).toEqual(Array(times).fill(core(plain)));
  });

  it('с запомненным — с секретом', async () => {
    expect(await place(secret, core(secret))).toEqual(Array(times).fill(`${core(secret)}&k=${K}`));
  });

  it('ядро назвало приглашением чужой адрес — его здесь нет: вместо него свой вход по коду с секретом', async () => {
    expect(await place(secret, FOREIGN)).toEqual(Array(times).fill(`${code}#k=${K}`));
  });

  it('приглашения нет, а секрет есть — вход по коду с ним же (Р-196); подсказка о фоне — адрес страницы', async () => {
    const link = place === background ? location.href : `${code}#k=${K}`;
    expect(await place(secret, null)).toEqual(Array(times).fill(link));
  });

  it('нет ни приглашения, ни секрета — как прежде: вход по коду или адрес страницы', async () => {
    const link = place === background ? location.href : code;
    expect(await place(plain, null)).toEqual(Array(times).fill(link));
  });
});

/** Адрес окна «Поделиться в Telegram». */
const telegram = () => document.querySelector<HTMLAnchorElement>('a[href^="https://t.me/"]');
/** Открытое окно по порядку: что в нём за чем. */
const parts = () => {
  const seen = (node: Element): string | null => {
    if (node.matches('.invite-qr')) return 'QR';
    if (node.matches('input')) return 'ссылка';
    if (node.matches('.invite-code')) return 'код';
    if (node.matches('a, p, .modal-heading ~ button')) return node.textContent!.trim();
    return null;
  };
  return [...screen.getByRole('dialog').querySelectorAll('*')].map(seen).filter((part) => part !== null);
};
const DESCRIPTION = 'Отправьте приглашение или предложите отсканировать QR. Вход без регистрации.';
const FOOTNOTE = 'Действует 24 часа или до завершения встречи.Права организатора остаются только у вас.';
const [COPY, SHARE, RENEW] = [
  'Скопировать приглашение',
  'Отправить в Telegram',
  'Отозвать ссылку и создать новую',
];

describe('открытая встреча: окно «Пригласить» прежнее', () => {
  it('код первым, под ним QR и ссылка; о секретах и впускании — ни слова', () => {
    render(<Invite meeting={meetingOf(PLAIN, core(PLAIN))} open onOpenChange={() => {}} />);
    expect(parts()).toEqual([DESCRIPTION, 'код', 'QR', 'ссылка', COPY, SHARE, RENEW, FOOTNOTE]);
    expect(screen.getByText('По коду организатор подтверждает вход.')).toBeInTheDocument();
    expect(new URL(telegram()!.href).searchParams.get('url')).toBe(core(PLAIN));
  });

  it('каким бы ни был адрес приглашения, здесь его не разбирают: секрета нет, и дописывать нечего', () => {
    render(<Invite meeting={meetingOf(PLAIN, FOREIGN)} open onOpenChange={() => {}} />);
    expect(screen.getByRole('textbox')).toHaveValue(FOREIGN);
  });

  it('приглашения нет — ссылкой служит вход по коду', () => {
    render(<Invite meeting={meetingOf(PLAIN, null)} open onOpenChange={() => {}} />);
    expect(screen.getByRole('textbox')).toHaveValue(code);
    expect(new URL(telegram()!.href).searchParams.get('url')).toBe(code);
  });
});

describe('шифрованная встреча: окно «Пригласить» (Р-196)', () => {
  const NOTE = 'В ссылке есть секрет проверки: вошедших по ней устройства участников узнают сами';
  const BY_CODE = 'Вошедших по коду участникам придётся впускать вручную';
  const NONE =
    'На этом устройстве нет ссылки с проверкой. Попросите её у того, кто вошёл по ссылке, — или зовите по коду';
  const FULL = `${core(SECRET)}&k=${K}`;
  /** `code` — номер встречи; `null` — у неё его нет. */
  type Shown = { owner?: boolean; code?: string | null };
  const show = (
    roomId: string,
    invite: string | null,
    { owner = true, code: number = '449853989' }: Shown = {},
  ) => {
    const base = meetingOf(roomId, invite);
    const meeting = {
      ...base,
      admission: { ...base.admission, credential: 'pass', snapshot: { code: '449853989', e2ee: 1 } },
      command: vi.fn(async (_type: string) => {}),
    } as unknown as Meeting;
    meeting.snapshot.update((now) => ({
      ...now,
      code: number as string,
      participants: [{ ...now.participants[0]!, owner }],
    }));
    render(<Invite meeting={meeting} open onOpenChange={() => {}} />);
    return meeting;
  };

  it('секрет есть: сначала сноска и всё о ссылке, код — последним и с честной подсказкой', () => {
    show(SECRET, core(SECRET));
    expect(parts()).toEqual([DESCRIPTION, NOTE, 'QR', 'ссылка', COPY, SHARE, RENEW, 'код', FOOTNOTE]);
    expect(screen.getByText('449-853-989').parentElement).toHaveTextContent(BY_CODE);
    expect(screen.queryByText('По коду организатор подтверждает вход.')).toBeNull();
  });

  it('поле, QR-код и буфер — ссылка с секретом', async () => {
    const qr = vi.spyOn(QRCode, 'toString') as unknown as ReturnType<typeof vi.fn>;
    show(SECRET, core(SECRET));
    expect(screen.getByRole('textbox')).toHaveValue(FULL);
    expect(qr.mock.calls.map(([text]) => text as string)).toEqual([FULL]);
    qr.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: COPY }));
    await settled();
    expect(writeText.mock.calls).toEqual([[FULL]]);
  });

  it('окну Telegram ссылка отдаётся целиком: секрет закодирован внутри неё, а не в адресе самого окна', () => {
    show(SECRET, core(SECRET));
    const share = new URL(telegram()!.href);
    expect(share.searchParams.get('url')).toBe(FULL);
    expect(telegram()!.href).toContain(encodeURIComponent(`&k=${K}`));
    expect([share.origin, share.pathname, share.hash]).toEqual(['https://t.me', '/share/url', '']);
    expect([...share.searchParams.keys()]).toEqual(['url', 'text']);
    expect(share.searchParams.get('text')).not.toContain(K);
  });

  it.each([
    ['организатор: своё приглашение отозвать он может', true, core(PLAIN), [RENEW]],
    ['организатор, отзывать нечего', true, null, []],
    ['гость', false, null, []],
  ])('секрета нет (%s): ни QR, ни ссылки — слова и код', (_, owner, invite, rest) => {
    show(PLAIN, invite, { owner });
    expect(parts()).toEqual([NONE, ...rest, 'код']);
    expect(screen.getByText('449-853-989').parentElement).toHaveTextContent(BY_CODE);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
    expect(telegram()).toBeNull();
    const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent!.trim())).toEqual([
      'Закрыть',
      ...rest,
    ]);
    expect(document.body.innerHTML).not.toContain(core(PLAIN));
  });

  it('организатор без секрета отозвал приглашение: новой ссылки здесь не видно — о прежней сказано словами', async () => {
    const meeting = show(PLAIN, core(PLAIN));
    const done = 'Прежняя ссылка больше не действует';
    expect(screen.queryByText(done)).toBeNull();
    vi.mocked(meeting.command).mockRejectedValueOnce(new Error('нет связи'));
    fireEvent.click(screen.getByRole('button', { name: RENEW }));
    await settled();
    expect(screen.queryByText(done)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: RENEW }));
    await settled();
    expect(vi.mocked(meeting.command).mock.calls.slice(1)).toEqual([['invite.revoke'], ['invite.create']]);
    expect(screen.getByRole('status')).toHaveTextContent(done);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('вошёл по ссылке, а приглашения у него нет: его ссылка — код и секрет, и делиться ею можно так же', async () => {
    const qr = vi.spyOn(QRCode, 'toString') as unknown as ReturnType<typeof vi.fn>;
    show(SECRET, null, { owner: false });
    // Отзывать ему нечего. О сроке и правах организатора — тоже ни слова: они о приглашении, а код живёт до конца встречи.
    expect(parts()).toEqual([DESCRIPTION, NOTE, 'QR', 'ссылка', COPY, SHARE, 'код']);
    expect(screen.getByRole('textbox')).toHaveValue(`${code}#k=${K}`);
    expect(qr.mock.calls.map(([text]) => text as string)).toEqual([`${code}#k=${K}`]);
    qr.mockRestore();
    expect(new URL(telegram()!.href).searchParams.get('url')).toBe(`${code}#k=${K}`);
    fireEvent.click(screen.getByRole('button', { name: COPY }));
    await settled();
    expect(writeText.mock.calls).toEqual([[`${code}#k=${K}`]]);
  });

  it('приглашение ядро назвало чужим адресом: его нет нигде, вместо него — свой вход по коду', async () => {
    const qr = vi.spyOn(QRCode, 'toString') as unknown as ReturnType<typeof vi.fn>;
    show(SECRET, FOREIGN);
    // Срок и права — о приглашении, а показано не оно.
    expect(parts()).toEqual([DESCRIPTION, NOTE, 'QR', 'ссылка', COPY, SHARE, RENEW, 'код']);
    expect(screen.getByRole('textbox')).toHaveValue(`${code}#k=${K}`);
    expect(qr.mock.calls.map(([text]) => text as string)).toEqual([`${code}#k=${K}`]);
    qr.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: COPY }));
    await settled();
    expect(writeText.mock.calls).toEqual([[`${code}#k=${K}`]]);
    expect(document.body.innerHTML).not.toContain('cord-online.test');
  });

  it.each([
    ['организатор', true, ['Создайте приглашение для этой комнаты.', RENEW]],
    ['гость', false, ['Попросите организатора поделиться приглашением.']],
  ])('адрес чужой, а кода у встречи нет (%s) — как без ссылки', (_, owner, seen) => {
    show(SECRET, FOREIGN, { owner, code: null });
    expect(parts()).toEqual(seen);
    expect(document.body.innerHTML).not.toContain('cord-online.test');
  });

  it('секрет есть, а у встречи нет ни приглашения, ни кода — показать нечего, и сказано, кого просить', () => {
    show(SECRET, null, { owner: false, code: null });
    expect(parts()).toEqual(['Попросите организатора поделиться приглашением.']);
    expect(telegram()).toBeNull();
  });

  it('организатор без приглашения: ссылка с кодом, а создал — снова приглашение', async () => {
    const meeting = show(SECRET, null);
    expect(parts()).toEqual([
      ...[DESCRIPTION, NOTE, 'QR', 'ссылка', COPY, SHARE],
      ...['Создать приглашение', 'код'],
    ]);
    expect(screen.getByRole('textbox')).toHaveValue(`${code}#k=${K}`);
    fireEvent.click(screen.getByRole('button', { name: 'Создать приглашение' }));
    await settled();
    expect(vi.mocked(meeting.command).mock.calls).toEqual([['invite.create']]);
    act(() => meeting.invite.set(core(SECRET)));
    expect(screen.getByRole('textbox')).toHaveValue(FULL);
  });

  it('«Отозвать ссылку…» меняет приглашение, а секрет — прежний; серверу о нём ни слова', async () => {
    const meeting = show(SECRET, core(SECRET));
    fireEvent.click(screen.getByRole('button', { name: RENEW }));
    await settled();
    expect(vi.mocked(meeting.command).mock.calls).toEqual([['invite.revoke'], ['invite.create']]);
    const renewed = core(SECRET).replace(/a+$/, 'b'.repeat(43));
    act(() => meeting.invite.set(renewed));
    expect(screen.getByRole('textbox')).toHaveValue(`${renewed}&k=${K}`);
  });
});
