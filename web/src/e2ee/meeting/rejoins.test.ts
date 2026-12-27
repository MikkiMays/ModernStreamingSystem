import { describe, expect, it } from 'vitest';
import { REJOIN_EVERY_MS, REJOIN_MAX } from '../csk1/state';
import { mayRejoin, noteRejoin, rejoinsOf } from './rejoins';

/** Память живёт со страницей, и забыть её нечем: у каждого теста своя встреча. */
let rooms = 0;
const room = () => `room-${rooms++}`;

describe('возвраты новой строкой за посещение', () => {
  it('не возвращались — счёт пуст, вернуться можно', () => {
    const id = room();
    expect(rejoinsOf(id)).toEqual({ count: 0, lastAt: null });
    expect(mayRejoin(id, 0)).toBe(true);
  });

  it('каждый возврат — в счёт, и помнится миг последнего', () => {
    const id = room();
    noteRejoin(id, 1000);
    noteRejoin(id, 50_000);
    expect(rejoinsOf(id)).toEqual({ count: 2, lastAt: 50_000 });
  });

  it('чаще положенного — нельзя, ровно через срок — можно', () => {
    const id = room();
    noteRejoin(id, 1000);
    expect(mayRejoin(id, 1000 + REJOIN_EVERY_MS - 1)).toBe(false);
    expect(mayRejoin(id, 1000 + REJOIN_EVERY_MS)).toBe(true);
  });

  it('предел за посещение исчерпан — нельзя, сколько ни жди', () => {
    const id = room();
    for (let n = 0; n < REJOIN_MAX; n++) {
      expect(mayRejoin(id, n * REJOIN_EVERY_MS)).toBe(true);
      noteRejoin(id, n * REJOIN_EVERY_MS);
    }
    expect(mayRejoin(id, 1e9)).toBe(false);
  });

  it('по воле человека — не в счёт, но пауза после него та же: она бережёт остальных', () => {
    const id = room();
    for (let n = 0; n <= REJOIN_MAX; n++) noteRejoin(id, n * 1000, { byPerson: true });
    const last = REJOIN_MAX * 1000;
    expect(rejoinsOf(id)).toEqual({ count: 0, lastAt: last });
    expect(mayRejoin(id, last + REJOIN_EVERY_MS - 1)).toBe(false);
    expect(mayRejoin(id, last + REJOIN_EVERY_MS)).toBe(true);
  });

  it('у другой встречи — свой счёт', () => {
    const [first, second] = [room(), room()];
    noteRejoin(first, 1000);
    expect(rejoinsOf(second)).toEqual({ count: 0, lastAt: null });
    expect(mayRejoin(second, 1000)).toBe(true);
  });
});
