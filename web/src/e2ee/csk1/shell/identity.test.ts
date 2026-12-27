// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { acceptCard, cardProves, linkProofKey, uuidToBytes } from '..';
import { sequence } from '../test-kit';
import { createIdentity } from './identity';

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const ME = '11111111-1111-4111-8111-111111111111';
const options = { room: ROOM, member: ME, name: 'Anna', avatar: null, link: null };
const link = (gen = 0) => ({ k: sequence(16, 0x40), gen });

describe('личность строки [О2]', () => {
  it('своя карточка проходит ту же приёмку, что чужая; без ссылки доказательства в ней нет', async () => {
    const identity = await createIdentity(options);
    expect(identity.room).toEqual(uuidToBytes(ROOM));
    expect(identity.member).toEqual(uuidToBytes(ME));
    const card = await acceptCard(identity.card.bytes, identity.room, identity.member);
    expect(card).toMatchObject({ name: 'Anna', gen: 0, proof: null, avatar: new Uint8Array(32) });
    expect(card!.helloId).toEqual(identity.card.helloId);
    expect(identity).toMatchObject({ linkProofKey: null, linkGen: 0 });
  });

  it('со ссылкой карточка доказывает её тому, кто знает секрет, — своего поколения', async () => {
    const identity = await createIdentity({ ...options, link: link(3), avatar: sequence(32, 1) });
    const known = await linkProofKey(link().k, identity.room, 3);
    expect(identity.linkProofKey).toEqual(known);
    expect(identity.linkGen).toBe(3);
    expect(identity.card.gen).toBe(3);
    expect(identity.card.avatar).toEqual(sequence(32, 1));
    expect(await cardProves(identity.card, known, 3)).toBe(true);
  });

  it('секрет ссылки из опций затёрт [О3]', async () => {
    const secret = link();
    const identity = await createIdentity({ ...options, link: secret });
    expect(secret.k).toEqual(new Uint8Array(16));
    expect(identity.linkProofKey!.some((byte) => byte !== 0)).toBe(true);
  });

  it('секрет ссылки затёрт и тогда, когда карточки не вышло [О3]', async () => {
    const secret = link();
    await expect(createIdentity({ ...options, name: '\u200b', link: secret })).rejects.toThrow(RangeError);
    expect(secret.k).toEqual(new Uint8Array(16));
  });

  it('затёртый секрет ссылки — ошибка вызывающего: доказательство из нулей посчитал бы всякий', async () => {
    const wiped = { k: new Uint8Array(16), gen: 0 };
    await expect(createIdentity({ ...options, link: wiped })).rejects.toThrow('link secret is wiped');
  });

  it('личные ключи неизвлекаемы и у каждой строки свои', async () => {
    const [first, second] = [await createIdentity(options), await createIdentity(options)];
    expect(first.ik.privateKey.extractable).toBe(false);
    expect(first.ek.privateKey.extractable).toBe(false);
    expect(first.card.ik).not.toEqual(second.card.ik);
    expect(first.card.helloId).not.toEqual(second.card.helloId);
  });

  it('имя в карточке — вычищенное; пустое — исключение: запасное подставляет вызывающий', async () => {
    const identity = await createIdentity({ ...options, name: ' An\u200bna ' });
    expect(identity.card.name).toBe('Anna');
    await expect(createIdentity({ ...options, name: '  ' })).rejects.toThrow(RangeError);
  });

  it.each([
    ['встречи', { ...options, room: 'room' }],
    ['строки', { ...options, member: ME.replace('8111', '811') }],
  ])('номер %s не UUID — исключение', async (_, broken) => {
    await expect(createIdentity(broken)).rejects.toThrow(RangeError);
  });
});
