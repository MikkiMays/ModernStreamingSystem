// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claim, type End, type Keeper } from './guard';
import { reports } from './reports';
import { advance, fakeClock } from './testing';
import { fakeRtc } from './testing-rtc';

type Loose = Record<string, unknown>;

/** Соединение, которое отдаёт один отчёт, и концы, у которых есть свой. */
function stand(rows: Loose[] | null, sections: { mid?: string | null; send?: string; receive?: string }[]) {
  const alone = vi.fn((name: string) => name);
  const end = (name: string, track?: string) => ({
    name,
    track: track === undefined ? null : { id: track },
    getStats: () => {
      alone(name);
      return Promise.resolve(
        new Map([
          ['own', { type: 'outbound-rtp', name }],
          ['codec', { type: 'codec' }],
        ]),
      );
    },
  });
  const transceivers = sections.map(({ mid = null, send, receive }, i) => ({
    mid,
    sender: end(`s${i}`, send),
    receiver: end(`r${i}`, receive),
  }));
  const whole = vi.fn(() =>
    rows ? Promise.resolve(new Map(rows.map((row, i) => [`${i}`, row]))) : Promise.reject(new Error('x')),
  );
  const pc = { getStats: whole, getTransceivers: () => transceivers } as unknown as RTCPeerConnection;
  const ask = async (role: 'send' | 'receive', ...indexes: number[]) => {
    const wanted = indexes.map((i) => ({
      end: transceivers[i]![role === 'send' ? 'sender' : 'receiver'] as unknown as End,
      role,
    }));
    const found = await reports(pc, wanted);
    return wanted.map((one) => found.get(one)?.rows ?? null);
  };
  return { pc, transceivers, ask, alone, whole };
}
const OWN = (name: string) => [{ type: 'outbound-rtp', name }];
const inbound = (extra: Loose) => ({ type: 'inbound-rtp', ...extra });
const outbound = (extra: Loose) => ({ type: 'outbound-rtp', ...extra });

describe('один отчёт на соединение', () => {
  it('концы узнаются по секции; слои одного отправителя — вместе', async () => {
    const rows = [
      outbound({ mid: '0', rid: 'q' }),
      outbound({ mid: '0', rid: 'f' }),
      outbound({ mid: '1' }),
      inbound({ mid: '1' }),
      { type: 'codec', mid: '0' },
    ];
    const { ask, alone, whole } = stand(rows, [{ mid: '0' }, { mid: '1' }, { mid: '2' }]);
    expect(await ask('send', 0, 1, 2)).toEqual([[rows[0], rows[1]], [rows[2]], []]);
    expect(await ask('receive', 0, 1)).toEqual([[], [rows[3]]]);
    expect(whole).toHaveBeenCalledTimes(2);
    expect(alone).not.toHaveBeenCalled();
  });

  it('строка без секции — по дорожке: у приёмника своей, у отправителя — через источник', async () => {
    const received = [inbound({ trackIdentifier: 'a', mid: '0' }), inbound({ trackIdentifier: 'b' })];
    const receivers = stand(received, [
      { mid: '0', receive: 'a' },
      { mid: '1', receive: 'b' },
    ]);
    expect(await receivers.ask('receive', 0, 1)).toEqual([[received[0]], [received[1]]]);
    expect(receivers.alone).not.toHaveBeenCalled();

    const sent = [outbound({ mediaSourceId: '2' }), outbound({ mediaSourceId: '3' })];
    const sources = ['a', 'b'].map((trackIdentifier) => ({ type: 'media-source', trackIdentifier }));
    const senders = stand(
      [...sent, ...sources],
      [
        { mid: '0', send: 'a' },
        { mid: '1', send: 'b' },
      ],
    );
    expect(await senders.ask('send', 0, 1)).toEqual([[sent[0]], [sent[1]]]);
    expect(senders.alone).not.toHaveBeenCalled();
  });

  it.each<[string, Loose[], Parameters<typeof stand>[1]]>([
    ['строка не названа ничем', [outbound({})], [{ mid: '0', send: 'a' }]],
    [
      'одна дорожка у двух отправителей',
      [outbound({ mediaSourceId: '1' }), { type: 'media-source', trackIdentifier: 'a' }],
      [
        { mid: '0', send: 'a' },
        { mid: '1', send: 'a' },
      ],
    ],
    ['секции ещё нет, а строки уже есть', [outbound({ mid: '0' })], [{ send: 'a' }]],
    [
      'дорожку уже сняли',
      [outbound({ mediaSourceId: '1' }), { type: 'media-source', trackIdentifier: 'a' }],
      [{ mid: '0' }],
    ],
  ])('%s — конец спрошен сам', async (_, rows, sections) => {
    const { ask, alone } = stand(rows, sections);
    expect(await ask('send', 0)).toEqual([OWN('s0')]);
    expect(alone).toHaveBeenCalledTimes(1);
  });

  it('потоков нет ни у кого — спрашивать конец не о чем, даже если секции у него ещё нет', async () => {
    const { ask, alone } = stand([{ type: 'codec' }], [{}, { mid: '0' }]);
    expect(await ask('send', 0, 1)).toEqual([[], []]);
    expect(alone).not.toHaveBeenCalled();
  });

  it('соединение не ответило — спрошены сами концы; не ответил и конец — о нём ничего не известно', async () => {
    const { ask, transceivers } = stand(null, [{ mid: '0' }, { mid: '1' }]);
    transceivers[1]!.sender.getStats = () => Promise.reject(new Error('x'));
    expect(await ask('send', 0, 1)).toEqual([OWN('s0'), null]);
  });

  describe('ответа нет', () => {
    beforeEach(() => void fakeClock());
    afterEach(() => void vi.useRealTimers());
    const never = () => new Promise<never>(() => {});
    /** Чем кончился вопрос и когда. */
    const asking = (one: ReturnType<typeof stand>, ...indexes: number[]) => {
      const state: { rows?: unknown; at?: number } = {};
      const from = performance.now();
      void one
        .ask('send', ...indexes)
        .then((rows) => Object.assign(state, { rows, at: performance.now() - from }));
      return state;
    };

    it('соединение молчит — срок, и концы отдельно не спрошены', async () => {
      const one = stand([], [{ mid: '0' }]);
      one.whole.mockImplementation(never);
      const state = asking(one, 0);
      await advance(1999);
      expect(state).toEqual({});
      await advance(5000);
      expect(state).toEqual({ rows: [null], at: 2000 });
      expect(one.alone).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('молчит один конец — у остальных ответ есть', async () => {
      const one = stand(null, [{ mid: '0' }, { mid: '1' }]);
      one.transceivers[0]!.sender.getStats = never;
      const state = asking(one, 0, 1);
      await advance(2000);
      expect(state).toEqual({ rows: [null, OWN('s1')], at: 2000 });
    });

    it('соединение закрыли — ждать нечего; ответ в срок таймеров не оставляет', async () => {
      const web = fakeRtc();
      claim({ claimed() {}, given() {}, pause: () => null } as unknown as Keeper);
      const pc = web.connect();
      expect((await reports(pc, [])).size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      pc.getStats = never;
      const end = { getStats: vi.fn(never) } as unknown as End;
      const found = reports(pc, [{ end, role: 'send' }]);
      pc.close();
      expect((await found).size).toBe(0);
      expect(end.getStats).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
