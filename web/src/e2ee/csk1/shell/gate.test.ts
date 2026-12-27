// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Gate } from './gate';
import type { PostResult } from './ports';
import { FakeEnv, FakeMedia, FakeTransport } from './testing';

const ANNA = '11111111-0000-4000-8000-000000000000';
const OVER = 'the session is over';

function gated() {
  const ports = { transport: new FakeTransport(), media: new FakeMedia(), env: new FakeEnv() };
  const gate = new Gate(ports, (answer) => answer as PostResult);
  return { ...ports, gate };
}

describe('порты живого сеанса', () => {
  it('пока сеанс жив, вызов доходит до порта как есть, и ответ — его', async () => {
    const { gate, media, transport, env } = gated();
    media.answerSendKey('off');
    expect(gate.media.setSendKey(3, new Uint8Array(32).fill(1))).toBe('off');
    gate.media.setReceiveKeyTimes(ANNA, 2, { silentAt: 5, dropAt: 9 });
    expect(media.calls).toEqual([
      ['setSendKey', 3],
      ['setReceiveKeyTimes', ANNA, 2, { silentAt: 5, dropAt: 9 }],
    ]);
    expect(gate.env.random(12)).toHaveLength(12);
    expect(gate.env.now()).toBe(env.now());
    const answer = gate.transport.post({ kind: 'beat', data: new Uint8Array(1) });
    transport.posted[0]!.answer('rate');
    expect(await answer).toBe('rate');
  });

  it('кончился внутри вызова — вызвавший дальше не идёт; взятое возвращено, случайное затёрто', () => {
    const { gate, media, env, transport } = gated();
    const ending = <T>(result: T) => (gate.close(), result);
    const [cancel, unsubscribe, drawn] = [vi.fn(), vi.fn(), new Uint8Array(32).fill(7)];
    vi.spyOn(media, 'setPublish').mockImplementationOnce(() => ending(undefined));
    expect(() => gate.media.setPublish(true)).toThrow(OVER);

    for (const [port, name, result, call] of [
      ['env', 'random', drawn, (it: Gate) => it.env.random(32)],
      ['env', 'timer', cancel, (it: Gate) => it.env.timer(1, () => {})],
      ['transport', 'subscribe', unsubscribe, (it: Gate) => it.transport.subscribe(() => {})],
    ] as const) {
      const it = new Gate({ transport, media, env }, () => 'ok');
      const target = { env, transport }[port] as unknown as Record<string, () => unknown>;
      vi.spyOn(target, name).mockImplementationOnce(() => (it.close(), result));
      expect(() => call(it)).toThrow(OVER);
    }
    expect([cancel, unsubscribe].map(({ mock }) => mock.calls.length)).toEqual([1, 1]);
    expect(drawn).toEqual(new Uint8Array(32));
  });

  it('вернуть взятое не вышло — всё равно «сеанс кончен», а не чужое исключение', () => {
    const { gate, env } = gated();
    vi.spyOn(env, 'timer').mockImplementationOnce(() => {
      gate.close();
      return () => {
        throw new Error('foreign');
      };
    });
    expect(() => gate.env.timer(1, () => {})).toThrow(OVER);
  });

  it('после конца порты не зовутся: часы стоят, ответ на команду — lost, остальное — исключение', async () => {
    const { gate, env, media, transport } = gated();
    const last = gate.env.now();
    gate.close();
    await env.advance(500);
    const spies = [
      vi.spyOn(env, 'now'),
      vi.spyOn(env, 'random'),
      vi.spyOn(env, 'timer'),
      vi.spyOn(env, 'lock'),
    ];
    expect(gate.env.now()).toBe(last);
    expect(await gate.transport.post({ kind: 'beat', data: new Uint8Array(1) })).toBe('lost');
    for (const call of [
      () => gate.env.random(1),
      () => gate.env.timer(1, () => {}),
      () => gate.env.lock('x'),
      () => gate.media.forget(ANNA),
      () => gate.media.subscribe(() => {}),
      () => gate.transport.readSnapshot(),
      () => gate.transport.readCards([ANNA]),
      () => gate.transport.subscribe(() => {}),
    ])
      expect(call).toThrow(OVER);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect([media.calls, transport.posted, transport.snapshotReads]).toEqual([[], [], 0]);
  });

  it.each([
    ['отклонил обещание', () => Promise.reject(new Error('network'))],
    [
      'бросил сразу',
      () => {
        throw new Error('network');
      },
    ],
  ])('порт %s — ответа на команду не будет, а чтение карточек отклонено', async (_, refuse) => {
    const { gate, transport } = gated();
    vi.spyOn(transport, 'post').mockImplementation(refuse);
    vi.spyOn(transport, 'readCards').mockImplementation(refuse);
    expect(await gate.transport.post({ kind: 'beat', data: new Uint8Array(1) })).toBe('lost');
    const read = gate.transport.readCards([ANNA]);
    await expect(read).rejects.toThrow('network');
  });
});
