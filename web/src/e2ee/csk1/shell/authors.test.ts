// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as csk1 from '..';
import type { Machine, Member, View } from '../state';
import { flip, sequence, toHex } from '../test-kit';
import { Authors, AUTHORS_MAX } from './authors';
import { Cards } from './cards';
import { createIdentity } from './identity';

vi.mock('..', { spy: true });

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const OTHER_ROOM = '20111213-1415-1617-1819-1a1b1c1d1e1f';
const name = (n: number): Member => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const [ANNA, BORIS, VERA] = [name(1), name(2), name(3)];
const link = (from = 0x40) => ({ k: sequence(16, from), gen: 0 });
const row = (member: Member, options: Partial<Parameters<typeof createIdentity>[0]> = {}) =>
  createIdentity({ room: ROOM, member, name: `Row ${member[7]}`, avatar: null, link: link(), ...options });

/** Анна и её память об авторах; `view` — кто внутри и кто её получатель. */
async function shelf() {
  const me = await row(ANNA);
  const metrics: string[] = [];
  const [told, gone]: [Member[], Member[]] = [[], []];
  const count = (metric: string) => void metrics.push(metric);
  const machine = new Proxy({} as Machine, {
    get: (_, called) => () => expect.fail(`модуль состояния спросили: ${String(called)}`),
  });
  const cards = new Cards(me, machine, count);
  const view = { rcp: [] as Member[], tiles: [] as View['tiles'] };
  const authors = new Authors(
    me,
    cards,
    () => view,
    { admitted: (member) => void told.push(member), left: (member) => void gone.push(member) },
    count,
  );
  /** Внутри — все названные, кроме себя; впущены — `rcp`. */
  const around = (inside: Member[], rcp: Member[] = []) => {
    view.tiles = inside.map((member) => ({ member, tile: 'ok' as never }));
    view.rcp = rcp;
  };
  return { me, metrics, told, gone, cards, authors, around };
}

beforeEach(() => void vi.clearAllMocks());

describe('карточки авторов', () => {
  it('закреплённая — оттуда же, где её держит сеанс; своя — тоже автор', async () => {
    const { me, cards, authors } = await shelf();
    const boris = await row(BORIS);
    expect(authors.card(BORIS)).toBeNull();
    cards.pin(BORIS, boris.card);
    expect(authors.card(BORIS)).toBe(boris.card);
    expect(authors.card(ANNA)).toBe(me.card);
    expect(authors.named(me.card)).toMatchObject({ name: 'Row 1', linked: true });
  });

  it('автор ушёл, карточка откреплена — помнится', async () => {
    const { cards, authors } = await shelf();
    const { card } = await row(BORIS);
    cards.pin(BORIS, (await cards.read(BORIS, card.bytes))!);
    for (const member of [BORIS, VERA]) {
      authors.leaving(member);
      cards.unpin(member);
    }
    expect(authors.named(authors.card(BORIS)!)).toEqual({
      ...{ hello: toHex(card.helloId), name: 'Row 2', linked: true },
    });
    expect(authors.card(VERA)).toBeNull();
  });

  it('карточка от ядра проверена как всякая, а модуль о ней не знает', async () => {
    const { metrics, authors } = await shelf();
    const [boris, vera] = [await row(BORIS), await row(VERA, { link: null })];
    expect(await authors.admit(BORIS, boris.card.bytes)).toBe(true);
    expect(await authors.admit(VERA, vera.card.bytes)).toBe(true);
    expect([BORIS, VERA].map((it) => authors.named(authors.card(it)!).linked)).toEqual([true, false]);
    expect(authors.card(BORIS)!.bytes).toEqual(boris.card.bytes);
    expect(metrics).toEqual([]);
  });

  it('испорченная, чужой строки или другой встречи — не карточка', async () => {
    const { metrics, authors } = await shelf();
    const boris = await row(BORIS);
    const stranger = await row(BORIS, { room: OTHER_ROOM });
    expect(await authors.admit(BORIS, flip(boris.card.bytes, 1400))).toBe(false);
    expect(await authors.admit(VERA, boris.card.bytes)).toBe(false);
    expect(await authors.admit(BORIS, stranger.card.bytes)).toBe(false);
    expect(await authors.admit(BORIS, new Uint8Array(0))).toBe(false);
    expect([authors.card(BORIS), authors.card(VERA)]).toEqual([null, null]);
    expect(metrics).toEqual(['card_bad', 'card_bad', 'card_bad', 'card_bad']);
  });

  it('под другой карточкой ушедшего не покажут — даже когда его прежняя забыта и ключей от него не было', async () => {
    const { metrics, cards, authors } = await shelf();
    const [boris, twin] = [await row(BORIS), await row(BORIS)];
    cards.pin(BORIS, boris.card);
    authors.leaving(BORIS);
    cards.unpin(BORIS);
    // Прошла толпа: карточек ушедших помнится не больше предела, а `helloId` — каждой.
    for (let n = 10; n < 10 + AUTHORS_MAX; n++) {
      cards.pin(name(n), twin.card);
      authors.leaving(name(n));
      cards.unpin(name(n));
    }
    expect(authors.card(BORIS)).toBeNull();
    expect(await authors.admit(BORIS, twin.card.bytes)).toBe(false);
    expect(authors.card(BORIS)).toBeNull();
    expect(metrics).toEqual(['card_conflict']);
    expect(await authors.admit(BORIS, boris.card.bytes)).toBe(true);
  });

  it('и под другой, чем та, чьё сообщение здесь открывали, — тоже', async () => {
    const { metrics, authors } = await shelf();
    const [boris, twin] = [await row(BORIS), await row(BORIS)];
    authors.vouch(BORIS, boris.card);
    expect(await authors.admit(BORIS, twin.card.bytes)).toBe(false);
    expect(metrics).toEqual(['card_conflict']);
  });

  it('строку узнали под одной карточкой — другой у неё не будет, от кого бы та ни пришла', async () => {
    const { metrics, authors } = await shelf();
    const [boris, twin, vera] = [await row(BORIS), await row(BORIS), await row(VERA)];
    // Из истории — и потом от самого участника.
    await authors.admit(BORIS, boris.card.bytes);
    expect([authors.recognise(BORIS, twin.card), authors.recognise(BORIS, boris.card)]).toEqual([
      false,
      true,
    ]);
    // И наоборот.
    expect(authors.recognise(VERA, vera.card)).toBe(true);
    const other = await row(VERA);
    expect(await authors.admit(VERA, other.card.bytes)).toBe(false);
    expect(metrics).toEqual(['card_conflict', 'card_conflict']);
  });

  it('известную карточку другая не сменит, и подписи её никто не проверяет', async () => {
    const { authors } = await shelf();
    const [boris, twin] = [await row(BORIS), await row(BORIS)];
    await authors.admit(BORIS, boris.card.bytes);
    vi.mocked(csk1.acceptCard).mockClear();
    expect(await authors.admit(BORIS, twin.card.bytes)).toBe(true);
    expect(csk1.acceptCard).not.toHaveBeenCalled();
    expect(authors.card(BORIS)!.bytes).toEqual(boris.card.bytes);
  });

  it('помнится не больше предела: забывается та, что дольше всех не нужна', async () => {
    const { authors } = await shelf();
    const { card } = await row(BORIS);
    vi.mocked(csk1.acceptCard).mockImplementation(async () => card);
    for (let n = 10; n < 10 + AUTHORS_MAX; n++) await authors.admit(name(n), card.bytes);
    expect(authors.card(name(10))).not.toBeNull();
    await authors.admit(name(9999), card.bytes);
    vi.mocked(csk1.acceptCard).mockReset();
    expect(authors.card(name(10))).not.toBeNull();
    expect(authors.card(name(11))).toBeNull();
    expect(authors.card(name(9999))).not.toBeNull();
  });
});

describe('кого впустили', () => {
  it('впущен — кто хоть раз был моим получателем: и после ухода', async () => {
    const { authors, around, told } = await shelf();
    around([BORIS, VERA], [BORIS]);
    authors.noticed();
    expect([ANNA, BORIS, VERA].map((it) => authors.admitted(it))).toEqual([true, true, false]);
    expect([ANNA, BORIS, VERA].map((it) => authors.barred(it))).toEqual([false, false, true]);
    around([]);
    authors.noticed();
    expect([BORIS, VERA].map((it) => authors.accepted(it))).toEqual([true, false]);
    // Ушёл не впущенным — таким и останется.
    expect(authors.admitted(VERA)).toBe(false);
    expect(told).toEqual([BORIS]);
    // Вернулся — сказано снова: его опять есть о чём спросить.
    around([BORIS], [BORIS]);
    for (let i = 0; i < 2; i++) authors.noticed();
    expect(told).toEqual([BORIS, BORIS]);
  });

  it('о вышедшем сказано один раз; раньше меня пришёл тот, кого я застал', async () => {
    const { authors, around, gone } = await shelf();
    authors.noticed();
    around([BORIS], [BORIS]);
    for (let i = 0; i < 2; i++) authors.noticed();
    around([VERA], [VERA]);
    for (let i = 0; i < 2; i++) authors.noticed();
    expect(gone).toEqual([BORIS]);
    expect([BORIS, VERA].map((it) => authors.wasHere(it))).toEqual([true, false]);
    around([]);
    authors.noticed();
    expect(gone).toEqual([BORIS, VERA]);
  });

  it('за прежнего автора ручается ключ из ответа; за того, кто внутри и не впущен, — нет', async () => {
    const { authors, around } = await shelf();
    const { card } = await row(BORIS);
    authors.vouch(BORIS, card);
    expect([authors.admitted(BORIS), authors.accepted(BORIS)]).toEqual([true, false]);
    around([BORIS]);
    expect(authors.admitted(BORIS)).toBe(false);
    around([BORIS], [BORIS]);
    authors.noticed();
    expect(authors.admitted(BORIS)).toBe(true);
  });

  it('миг приёма — первый; приём, который уже случился, раньше любого мига после него', async () => {
    const { authors, around } = await shelf();
    const before = authors.moment();
    around([BORIS], [BORIS]);
    const after = authors.moment();
    const accepted = authors.acceptedAt(BORIS);
    expect(before).toBeLessThan(accepted);
    expect(accepted).toBeLessThan(after);
    around([]);
    authors.noticed();
    around([BORIS, VERA], [BORIS, VERA]);
    authors.noticed();
    expect(authors.acceptedAt(BORIS)).toBe(accepted);
    expect(authors.acceptedAt(VERA)).toBeGreaterThan(after);
    expect(authors.acceptedAt(name(9))).toBe(0);
  });
});

describe('номера из отметок', () => {
  it('наибольший из названных; о незнакомом — ноль; уход автора его не стирает', async () => {
    const { authors } = await shelf();
    expect(authors.claimed(BORIS)).toBe(0);
    for (const seq of [3, 7, 5]) authors.claim(BORIS, seq);
    expect(authors.claimed(BORIS)).toBe(7);
    authors.leaving(BORIS);
    expect(authors.claimed(BORIS)).toBe(7);
  });

  it('помнится не больше предела', async () => {
    const { authors } = await shelf();
    for (let n = 1; n <= AUTHORS_MAX + 1; n++) authors.claim(name(n), n);
    expect(authors.claimed(name(1))).toBe(0);
    expect(authors.claimed(name(2))).toBe(2);
  });
});

it('конец сеанса: карточек, номеров и впущенных нет', async () => {
  const { authors, around } = await shelf();
  around([BORIS], [BORIS]);
  authors.noticed();
  await authors.admit(BORIS, (await row(BORIS)).card.bytes);
  authors.claim(BORIS, 4);
  authors.clear();
  expect(authors.card(BORIS)).toBeNull();
  expect(authors.claimed(BORIS)).toBe(0);
  expect(authors.accepted(BORIS)).toBe(false);
});
