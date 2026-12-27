// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { OwnGeneration, ReceivedGeneration } from '..';
import type { Effect } from '../state';
import { sequence } from '../test-kit';
import { MediaLink } from './media';
import { FakeMedia } from './testing';
import { Vault } from './vault';

const ROW = '22222222-0000-4000-8000-000000000000';

const generation = <O extends 'own' | 'received'>(origin: O, g: number) => {
  const secrets = Object.fromEntries(
    ['gs', 'cc', 'bk', 'media', 'preview', 'beat', 'chat'].map((name, i) => [name, sequence(32, g + 16 * i)]),
  );
  const rest = { origin, room: sequence(16), sender: sequence(32), g, run: 1 };
  return { ...rest, ...secrets } as unknown as O extends 'own' ? OwnGeneration : ReceivedGeneration;
};
const mediaKey = (g: number) => sequence(32, g + 48);

function linked() {
  const [vault, media, metrics] = [new Vault(), new FakeMedia(), [] as string[]];
  const link = new MediaLink(media, vault, (name) => metrics.push(name));
  return { vault, media, metrics, link };
}
const use = (g: number, keyFrame = false) => ({ type: 'send.use', g, keyFrame }) as const;
const set = (g: number, silentAt: number | null = null, dropAt: number | null = null) =>
  ({ type: 'receive.set', from: ROW, g, silentAt, dropAt }) as const;

describe('ключ отправки [О3][О5]', () => {
  it('порту уходит ключ медиа своего поколения — один раз', () => {
    const { vault, media, link } = linked();
    vault.putOwn(generation('own', 1));
    link.apply(use(1));
    expect(media.keys.get('send 1')).toEqual(mediaKey(1));
    expect(() => link.apply(use(1))).toThrow('already given');
    expect(media.of('setSendKey')).toEqual([[1]]);
    expect(media.of('requestKeyFrame')).toEqual([]);
  });

  it('ключевой кадр просят после ключа и только когда велено', () => {
    const { vault, media, link } = linked();
    vault.putOwn(generation('own', 1));
    link.apply(use(1, true));
    expect(media.calls).toEqual([['setSendKey', 1], ['requestKeyFrame']]);
  });

  it.each(['old', 'reused'] as const)('ответ %s — исключение: это ошибка, а не случай', (answer) => {
    const { vault, media, link } = linked();
    vault.putOwn(generation('own', 1));
    media.answerSendKey(answer);
    expect(() => link.apply(use(1, true))).toThrow(answer);
    expect(media.of('requestKeyFrame')).toEqual([]);
  });

  it('ответ off — не сбой: прежние затёрты, это поколение порту больше не отдаётся, следующее — отдаётся', () => {
    const { vault, media, metrics, link } = linked();
    const [first, second] = [generation('own', 1), generation('own', 2)];
    vault.putOwn(first);
    vault.putOwn(second);
    link.apply(use(1));
    media.answerSendKey('off');
    link.apply(use(2, true));
    expect(metrics).toEqual(['send_key_off']);
    expect(first.media).toEqual(new Uint8Array(32));
    expect(media.of('requestKeyFrame')).toHaveLength(1);
    expect(() => link.apply(use(2))).toThrow('already given');
    vault.putOwn(generation('own', 3));
    link.apply(use(3));
    expect(media.keys.get('send 3')).toEqual(mediaKey(3));
    expect(metrics).toEqual(['send_key_off']);
  });

  it('переход на пятое затирает четвёртое, а построенное позже остаётся', () => {
    const { vault, media, link } = linked();
    const built = [4, 5, 6].map((g) => generation('own', g));
    for (const it of built) vault.putOwn(it);
    link.apply(use(4));
    link.apply(use(5));
    expect([4, 5, 6].map((g) => vault.own(g) !== null)).toEqual([false, true, true]);
    expect(built[0]!.gs).toEqual(new Uint8Array(32));
    // Порт взял свою копию в миг вызова: затирание хранилища его ключа не касается.
    expect(media.keys.get('send 4')).toEqual(mediaKey(4));
  });

  it('нет своего секрета — исключение, порту не ушло ничего', () => {
    const { media, link } = linked();
    expect(() => link.apply(use(1))).toThrow('no own generation');
    expect(media.calls).toEqual([]);
  });

  it('пределы и запрет публикации уходят как есть, без счёта и повторов', () => {
    const { media, link } = linked();
    link.apply({ type: 'publish', allowed: true });
    link.apply({ type: 'send.expire', upTo: 3, at: 500 });
    link.apply({ type: 'send.expire', upTo: 3, at: 500 });
    link.apply({ type: 'publish', allowed: false });
    expect(media.calls).toEqual([
      ['setPublish', true],
      ['expireSendKeys', 3, 500],
      ['expireSendKeys', 3, 500],
      ['setPublish', false],
    ]);
  });
});

describe('ключи приёма [О3]', () => {
  it('ключ отдаётся один раз, сроки — каждый раз', () => {
    const { vault, media, link } = linked();
    vault.put(ROW, generation('received', 2));
    link.apply(set(2));
    link.apply(set(2, 100, 200));
    expect(media.calls).toEqual([
      ['addReceiveKey', ROW, 2],
      ['setReceiveKeyTimes', ROW, 2, { silentAt: null, dropAt: null }],
      ['setReceiveKeyTimes', ROW, 2, { silentAt: 100, dropAt: 200 }],
    ]);
    vault.wipe();
    expect(media.keys.get(`${ROW} 2`)).toEqual(mediaKey(2));
  });

  it('после снятия и после ухода строки тот же номер — снова новый ключ', () => {
    const { vault, media, link } = linked();
    const again = () => {
      vault.drop(ROW, 2);
      vault.put(ROW, generation('received', 2));
      link.apply(set(2));
    };
    again();
    link.apply({ type: 'receive.remove', from: ROW, g: 2 });
    again();
    link.forget(ROW);
    again();
    expect(media.of('addReceiveKey')).toHaveLength(3);
    expect(media.of('removeReceiveKey')).toEqual([[ROW, 2]]);
    expect(media.of('forget')).toEqual([[ROW]]);
  });

  it('секрет сброшен, а ключ велено поставить — исключение, порту не ушло ничего', () => {
    const { vault, media, link } = linked();
    vault.put(ROW, generation('received', 2));
    vault.drop(ROW, 2);
    expect(() => link.apply(set(2))).toThrow('no received generation');
    expect(media.calls).toEqual([]);
  });

  it('порт ключа не принял — он не считается отданным', () => {
    const { vault, media, link } = linked();
    vault.put(ROW, generation('received', 2));
    media.breakDown('addReceiveKey');
    expect(() => link.apply(set(2))).toThrow('broken');
    expect(() => link.apply(set(2))).toThrow('broken');
    expect(media.of('addReceiveKey')).toHaveLength(2);
  });
});

describe('порядок и события', () => {
  it('порядок вызовов порта равен порядку действий', () => {
    const { vault, media, link } = linked();
    vault.putOwn(generation('own', 1));
    vault.put(ROW, generation('received', 7));
    const effects = [
      { type: 'send.expire', upTo: 0, at: 5 },
      use(1, true),
      { type: 'publish', allowed: true },
      set(7, 1, 2),
      { type: 'receive.remove', from: ROW, g: 7 },
    ] satisfies Extract<Effect, { type: string }>[];
    for (const effect of effects) link.apply(effect);
    expect(media.calls.map(([name]) => name)).toEqual([
      ...['expireSendKeys', 'setSendKey', 'requestKeyFrame', 'setPublish'],
      ...['addReceiveKey', 'setReceiveKeyTimes', 'removeReceiveKey'],
    ]);
  });

  it('события порта — входы с теми же числами; first-open — с мигом кадра, а не доставки', () => {
    const { metrics, link } = linked();
    expect(link.event({ type: 'started' })).toEqual({ kind: 'started' });
    expect(link.event({ type: 'counter', generation: 4 })).toEqual({ kind: 'counter', g: 4 });
    expect(link.event({ type: 'no-key', member: ROW, kid: 9 })).toEqual({
      kind: 'no-key',
      from: ROW,
      kid: 9,
    });
    expect(link.event({ type: 'first-open', member: ROW, generation: 3, at: 77 })).toEqual({
      kind: 'first-open',
      from: ROW,
      g: 3,
      openedAt: 77,
    });
    expect(link.event({ type: 'exhausted', member: ROW, generation: 3 })).toEqual({
      kind: 'exhausted',
      from: ROW,
      g: 3,
    });
    expect(metrics).toEqual([]);
  });

  it('key-refused — только счётчик: в договоре модуля такого события нет', () => {
    const { metrics, link } = linked();
    expect(link.event({ type: 'key-refused', member: ROW, generation: 3 })).toBeNull();
    expect(metrics).toEqual(['key_refused']);
  });
});
