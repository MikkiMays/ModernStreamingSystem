import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Admission } from './api/types';
import { announceMeeting, requestHandover, setChannelFactory, type Channel } from './core/active-meeting';
import { rememberMeeting } from './core/recent';

/*
  Встреча возвращается во вкладку, которая её уступила (Р-186). Копия вкладки забрала встречу, первая показала итог — и
  запомнила конец. Человек зовёт встречу обратно: с главной («Вернуться») или из окна «Вы уже во встрече…» («Перейти
  туда»). Соседняя вкладка её отдала и отпустила место, поэтому войти надо сразу и тем же участником: экран входа здесь
  значит, что во встрече не остался никто. Простая перезагрузка — другое дело: встречу никто не отдавал.
*/
const ROOM = '00000000-0000-4000-8000-000000000001';
const stubs = vi.hoisted(() => ({
  snapshot: vi.fn(),
  resume: null as null | ((admission: unknown) => void),
  elsewhere: null as null | ((meeting: { roomId: string }) => Promise<boolean>),
  entered: [] as { participantId: string }[],
}));
vi.mock('./api/client', async (original) => ({
  ...(await original<typeof import('./api/client')>()),
  publicApi: { capabilities: vi.fn(async () => ({})) },
  RoomApi: class {
    snapshot = stubs.snapshot;
  },
}));
vi.mock('./core/session', async (original) => {
  const { Store } = await import('./core/store');
  return {
    ...(await original<typeof import('./core/session')>()),
    session: new Store({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false }),
    greetHostConnection: () => {},
  };
});
vi.mock('./ui/Home', async (original) => ({
  ...(await original<typeof import('./ui/Home')>()),
  Home: (props: { onResume: (admission: unknown) => void; onJoin: (destination: unknown) => void }) => {
    stubs.resume = props.onResume;
    return (
      <button onClick={() => props.onJoin({ kind: 'code', code: '987654321' })}>
        другая встреча по коду
      </button>
    );
  },
}));
vi.mock('./ui/Prejoin', () => ({
  Prejoin: (props: { onElsewhere: NonNullable<typeof stubs.elsewhere> }) => {
    stubs.elsewhere = props.onElsewhere;
    return <div>экран входа</div>;
  },
}));
vi.mock('./core/meeting', async () => {
  const { Store } = await import('./core/store');
  return {
    Meeting: class {
      ended = new Store<string | null>(null);
      snapshot = new Store({});
      dispose = vi.fn();
      constructor(readonly admission: { participantId: string }) {
        stubs.entered.push(admission);
      }
    },
  };
});
vi.mock('./ui/MeetingView', () => ({ MeetingView: () => <div>встреча идёт</div> }));
vi.mock('./ui/useMeetingBeacon', () => ({ useMeetingBeacon: () => {} }));
vi.mock('./ui/support/HelpHost', () => ({ HelpHost: () => null }));

const { default: App } = await import('./App');

/** Каналы «вкладок» одного процесса: как `BroadcastChannel`, без доставки самому себе. */
function bus(): () => Channel {
  const all = new Set<(event: MessageEvent) => void>();
  return () => {
    const mine = new Set<(event: MessageEvent) => void>();
    const drop = (listener: (event: MessageEvent) => void) => {
      mine.delete(listener);
      all.delete(listener);
    };
    return {
      postMessage: (data) => {
        for (const listener of [...all]) if (!mine.has(listener)) listener({ data } as MessageEvent);
      },
      addEventListener: (_, listener) => {
        mine.add(listener);
        all.add(listener);
      },
      removeEventListener: (_, listener) => drop(listener),
      close: () => mine.forEach(drop),
    };
  };
}

const admission = {
  roomId: ROOM,
  credential: 'me.secret',
  participantId: 'me',
  inviteUrl: null,
  recoverySeconds: 20,
  snapshot: {
    id: ROOM,
    title: 'Планёрка',
    code: '123456789',
    closedAt: null,
    participants: [{ id: 'me', status: 'CONNECTED', owner: false }],
  },
} as unknown as Admission;
const info = { roomId: ROOM, title: 'Планёрка', code: '123456789' };
const released = vi.fn();

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  stubs.entered.length = 0;
  stubs.snapshot.mockReset().mockResolvedValue(admission.snapshot);
  released.mockReset();
  setChannelFactory(bus());
  // Копия ведёт встречу; эта вкладка её уступила и помнит свой конец.
  announceMeeting(info, { admission: () => admission, onHandedOver: released }, 'копия');
  rememberMeeting(admission);
  sessionStorage.setItem(`cord:ended:${ROOM}`, 'me');
});
afterEach(cleanup);

it('«Вернуться» на главной: встречу отдали — вкладка входит тем же участником, без экрана входа', async () => {
  render(<App />);
  await screen.findByText('другая встреча по коду');
  await act(async () => stubs.resume!(await requestHandover({ ...info, tab: 'копия' })));
  expect(await screen.findByText('встреча идёт')).toBeInTheDocument();
  expect(stubs.entered.map((entry) => entry.participantId)).toEqual(['me']);
  expect(released).toHaveBeenCalledOnce();
});

it('«Перейти туда» из окна «Вы уже во встрече…» — то же', async () => {
  render(<App />);
  fireEvent.click(await screen.findByText('другая встреча по коду'));
  await screen.findByText('экран входа');
  await act(async () => expect(await stubs.elsewhere!({ roomId: ROOM })).toBe(true));
  expect(await screen.findByText('встреча идёт')).toBeInTheDocument();
  expect(stubs.entered.map((entry) => entry.participantId)).toEqual(['me']);
  expect(released).toHaveBeenCalledOnce();
});

it('перезагрузка уступившей вкладки: экран входа, встречу у копии никто не забирает', async () => {
  history.replaceState(null, '', `/room/${ROOM}`);
  render(<App />);
  expect(await screen.findByText('экран входа')).toBeInTheDocument();
  expect(stubs.entered).toEqual([]);
  expect(released).not.toHaveBeenCalled();
});
