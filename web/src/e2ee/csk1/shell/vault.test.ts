// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { OwnGeneration, ReceivedGeneration } from '..';
import { createMachine, type Input, type Member, PINNED_MAX, SECRETS_MAX } from '../state';
import { secretsOf, sequence } from '../test-kit';
import { PEER_SECRETS_MAX, PEERS_SECRETS_MAX, Vault, wipeGeneration } from './vault';

const generation = <O extends 'own' | 'received'>(origin: O, g: number, run = g) => {
  const secrets = Object.fromEntries(
    ['gs', 'cc', 'bk', 'media', 'preview', 'beat', 'chat'].map((name, i) => [name, sequence(32, g + 16 * i)]),
  );
  return {
    origin,
    room: sequence(16),
    sender: sequence(32),
    g,
    run,
    ...secrets,
  } as unknown as O extends 'own' ? OwnGeneration : ReceivedGeneration;
};
const own = (g: number, run?: number) => generation('own', g, run);
const received = (g: number, run?: number) => generation('received', g, run);
const wiped = (it: OwnGeneration | ReceivedGeneration) =>
  secretsOf(it).every((bytes) => bytes.every((byte) => byte === 0));
const intact = (it: OwnGeneration | ReceivedGeneration) =>
  secretsOf(it).every((bytes) => bytes.some((byte) => byte !== 0));

describe('хранилище секретов [О3]', () => {
  it('стираются все семь секретов поколения, а чьё оно — остаётся', () => {
    const it = own(5);
    expect(secretsOf(it)).toHaveLength(7);
    wipeGeneration(it);
    expect(wiped(it)).toBe(true);
    expect(it).toMatchObject({ g: 5, run: 5, room: sequence(16), sender: sequence(32) });
  });

  it('сброшенное чужое поколение затёрто на месте и больше не отдаётся', () => {
    const vault = new Vault();
    const [first, second] = [received(1), received(2)];
    vault.put('row', first);
    vault.put('row', second);
    expect(vault.get('row', 1)).toBe(first);
    expect(vault.highest('row')).toBe(2);
    vault.drop('row', 2);
    expect(wiped(second)).toBe(true);
    expect(vault.get('row', 2)).toBeNull();
    expect(vault.highest('row')).toBe(1);
    expect(intact(first)).toBe(true);
    vault.drop('row', 1);
    expect(vault.highest('row')).toBe(0);
    vault.drop('row', 1);
    vault.drop('other', 1);
    expect(vault.counts()).toEqual({ own: 0, peers: 0 });
  });

  it('о каждом принятом поколении сказано, пока оно цело; об отказанном — нет', () => {
    const seen: [Member | null, number, boolean][] = [];
    const vault = new Vault((from, it) => seen.push([from, it.g, intact(it as OwnGeneration)]));
    vault.putOwn(own(1));
    vault.put('row', received(4));
    for (let g = 5; g < 4 + PEER_SECRETS_MAX; g++) vault.put('row', received(g));
    const known = seen.length;
    expect(() => vault.put('row', received(1000))).toThrow();
    expect(() => vault.put('row', received(4))).toThrow();
    vault.wipe();
    expect(() => vault.putOwn(own(2))).toThrow();
    expect(seen).toHaveLength(known);
    expect(seen.slice(0, 2)).toEqual([
      [null, 1, true],
      ['row', 4, true],
    ]);
    expect(seen.every(([, , whole]) => whole)).toBe(true);
  });

  it('шифратор на пятом: свои до четвёртого затёрты, пятое и построенное позже — целы', () => {
    const vault = new Vault();
    const built = [1, 2, 3, 4, 5, 6].map((g) => own(g));
    for (const it of built) vault.putOwn(it);
    vault.retireOwnBelow(5);
    expect(built.map(wiped)).toEqual([true, true, true, true, false, false]);
    expect([4, 5, 6].map((g) => vault.own(g))).toEqual([null, built[4], built[5]]);
    expect(vault.counts()).toEqual({ own: 2, peers: 0 });
  });

  it('шифратор на последнем построенном: оно остаётся — из него выводят следующее', () => {
    const vault = new Vault();
    const built = [4, 5].map((g) => own(g));
    for (const it of built) vault.putOwn(it);
    vault.retireOwnBelow(5);
    expect(vault.own(4)).toBeNull();
    expect(vault.own(5)).toBe(built[1]);
    expect(intact(built[1]!)).toBe(true);
  });

  it('последнее построенное не стирается никогда, что бы ни назвал вызывающий', () => {
    const vault = new Vault();
    const last = own(5);
    vault.putOwn(last);
    vault.retireOwnBelow(9);
    expect(vault.own(5)).toBe(last);
    expect(intact(last)).toBe(true);
  });

  it('второе поколение с тем же номером — исключение, и лежащее прежде цело', () => {
    const vault = new Vault();
    const [mine, his] = [own(1), received(1)];
    vault.putOwn(mine);
    vault.put('row', his);
    expect(() => vault.putOwn(own(1))).toThrow('already');
    expect(() => vault.put('row', received(1))).toThrow('already');
    expect(vault.own(1)).toBe(mine);
    expect(vault.get('row', 1)).toBe(his);
    vault.put('other', received(1));
  });

  it('конец: всё затёрто, хранилище закрыто, и положенное после — затёрто тоже', () => {
    const vault = new Vault();
    const all = [own(1), own(2), received(1), received(7)] as const;
    vault.putOwn(all[0]);
    vault.putOwn(all[1]);
    vault.put('row', all[2]);
    vault.put('other', all[3]);
    expect(vault.counts()).toEqual({ own: 2, peers: 2 });
    vault.wipe();
    expect(all.map(wiped)).toEqual([true, true, true, true]);
    expect(vault.counts()).toEqual({ own: 0, peers: 0 });
    expect([vault.own(2), vault.get('row', 1)]).toEqual([null, null]);

    // Вывод ключа мог идти, когда сеанс кончился: его ответ приходит в закрытое хранилище.
    const [late, his] = [own(3), received(3)];
    expect(() => vault.putOwn(late)).toThrow('closed');
    expect(() => vault.put('row', his)).toThrow('closed');
    expect([late, his].map(wiped)).toEqual([true, true]);
    expect(vault.counts()).toEqual({ own: 0, peers: 0 });
  });

  it('страховка от ошибки модуля: сверх предела — исключение, а лишнее поколение затёрто', () => {
    const vault = new Vault();
    for (let g = 1; g <= PEER_SECRETS_MAX; g++) vault.put('row', received(g));
    const extra = received(PEER_SECRETS_MAX + 1);
    expect(() => vault.put('row', extra)).toThrow('too many');
    expect(wiped(extra)).toBe(true);

    let row = 0;
    for (let count = PEER_SECRETS_MAX; count < PEERS_SECRETS_MAX; count++)
      vault.put(`row ${row++ >> 3}`, received((row & 7) + 1));
    expect(vault.counts().peers).toBe(PEERS_SECRETS_MAX);
    const last = received(1);
    expect(() => vault.put('one more', last)).toThrow('too many');
    expect(wiped(last)).toBe(true);
  });

  /**
   * Предел обязан быть выше того, что модуль держит по праву: иначе страховка сама стала бы способом остановить сеанс
   * чужими сообщениями [О5].
   */
  it('пределы страховки выше того, что модуль держит в самом худшем случае', () => {
    const [me, hid] = ['me', 'hid'];
    const machine = createMachine({
      me,
      hid,
      helloId: 'hello',
      hasLink: true,
      rejoins: { count: 0, lastAt: null },
    });
    let secrets = 0;
    let most = 0;
    const feed = (input: Input) => {
      for (const { type } of machine.feed(input)) {
        if (type === 'secret.keep') most = Math.max(most, ++secrets);
        if (type === 'secret.drop') secrets--;
      }
    };
    const rows = Array.from({ length: PINNED_MAX }, (_, i) => `row-${String(i).padStart(3, '0')}`);
    for (const member of rows) {
      const card = { member, helloId: `hello ${member}`, hid: `hid ${member}`, linked: false, name: member };
      feed({ type: 'card', at: 0, card });
    }
    for (let g = 1; g <= SECRETS_MAX; g++) {
      for (const from of rows) {
        const body = { from, helloId: `hello ${from}`, g, run: g, list: [hid], hash: `${from} ${g}` };
        feed({ type: 'key', at: g, ...body, box: 'opened' });
      }
    }
    expect(most).toBe(PINNED_MAX * SECRETS_MAX);
    // Новый секрет модуль кладёт раньше, чем снимает лишний: на миг их на один больше.
    expect(PEERS_SECRETS_MAX).toBeGreaterThan(most);
    expect(PEER_SECRETS_MAX).toBeGreaterThan(SECRETS_MAX);
  });
});
