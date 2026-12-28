// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as csk1 from '..';
import type { Bytes, Card, Generation, OwnGeneration } from '..';
import { createMachine, DERIVE_MAX, HELD_TOTAL_MAX, type Member } from '../state';
import { flip, random, sequence } from '../test-kit';
import { Budget } from './budget';
import { Cards } from './cards';
import { toHex } from './hex';
import { createIdentity, type Identity } from './identity';
import { type Arrived, BOX_BYTES_MAX, HELD_BYTES_MAX, Inbox, KEY_BYTES_MAX, type Prepared } from './inbox';
import { Vault } from './vault';

vi.mock('..', { spy: true });

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const [ANNA, BORIS, VERA] = ['1', '2', '3'].map(
  (digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`,
) as [Member, Member, Member];
const row = (member: Member, room = ROOM): Promise<Identity> =>
  createIdentity({ room, member, name: member.slice(0, 1), avatar: null, link: null });

/** Приход и подготовка подряд — как у очереди, в которой больше никого нет. */
class Ready extends Inbox {
  async key(from: Member, data: Uint8Array, box: Uint8Array | null, at: number): Promise<Prepared> {
    const packet = this.admit({ kind: 'key', from, data, box }, at) as Arrived | null;
    return packet && this.prepare(packet, at);
  }
  need(from: Member, data: Uint8Array, at: number): Prepared {
    const packet = this.admit({ kind: 'need', from, data, box: null }, at) as Arrived | null;
    return packet && (this.prepare(packet, at) as Prepared);
  }
  async beat(from: Member, data: Uint8Array, at: number): Promise<Prepared> {
    const packet = this.admit({ kind: 'beat', from, data, box: null }, at) as Arrived | null;
    return packet && this.prepare(packet, at);
  }
}

/** Приёмная Анны: настоящий модуль состояния, закрепить карточку — и у него, и у оболочки. */
async function reception(budget = new Budget()) {
  const me = await row(ANNA);
  const machine = createMachine({
    me: ANNA,
    hid: toHex(me.card.hid),
    helloId: toHex(me.card.helloId),
    hasLink: false,
    rejoins: { count: 0, lastAt: null },
  });
  const metrics: string[] = [];
  const count = (name: string) => void metrics.push(name);
  const cards = new Cards(me, machine, count);
  const vault = new Vault();
  const claims: [Member, number][] = [];
  const claimed = (from: Member, seq: number) => void claims.push([from, seq]);
  const inbox = new Ready(me, machine, cards, vault, budget, count, claimed);
  const pin = async (member: Member, card: Card) => {
    const admitted = await cards.admit(member, card.bytes);
    for (const effect of machine.feed({ type: 'card', at: 0, card: admitted!.fact }))
      if (effect.type === 'card.pin') cards.pin(member, admitted!.card);
  };
  return { me, machine, metrics, claims, cards, vault, inbox, pin };
}

/** Отправитель: своё поколение и сообщение `key` получателям, как их строит другой экземпляр оболочки. */
async function says(
  from: Identity,
  to: Card[],
  { g = 1, listed = to, generation }: { g?: number; listed?: Card[]; generation?: OwnGeneration } = {},
): Promise<{ data: Bytes; boxes: Bytes[]; generation: OwnGeneration; body: csk1.SignedKey }> {
  const own =
    generation ?? (await csk1.freshGeneration(from.room, from.card.helloId, g, sequence(32, g + 7)));
  const list = listed.map(({ hid }) => hid).sort(csk1.compare);
  const body = await csk1.buildKey({ g: own.g, run: own.run, list }, from.card, from.ik.privateKey);
  const boxes = to.map(async (card, i) =>
    csk1.sealBox(await csk1.pairKey(from.ek.privateKey, card.ekKey), body, card, own, sequence(12, i)),
  );
  return { data: body.bytes, boxes: await Promise.all(boxes), generation: own, body };
}

const inputOf = (prepared: Prepared) => prepared!.input;

beforeEach(() => void vi.clearAllMocks());

describe('входящее сообщение key [О2]', () => {
  it('честное, с пакетом: проверенный факт и секрет, равный секрету отправителя', async () => {
    const { inbox, me, metrics, pin } = await reception();
    const boris = await row(BORIS);
    await pin(BORIS, boris.card);
    const { data, boxes, generation, body } = await says(boris, [me.card]);
    const prepared = await inbox.key(BORIS, data, boxes[0]!, 25);
    expect(prepared!.input).toEqual({
      type: 'key',
      at: 25,
      from: BORIS,
      helloId: toHex(boris.card.helloId),
      g: 1,
      run: 1,
      list: [toHex(me.card.hid)],
      hash: toHex(body.bodyHash),
      box: 'opened',
    });
    const secrets = ({ gs, cc, bk, media, preview, beat, chat }: Generation) =>
      [gs, cc, bk, media, preview, beat, chat].map(toHex);
    expect(secrets(prepared!.candidate!)).toEqual(secrets(generation));
    expect(prepared!.key!.bytes).toEqual(data);
    expect(metrics).toEqual([]);
  });

  it('пакет другого получателя на своём месте, испорченный или не той длины — failed, секрета нет', async () => {
    const { inbox, me, metrics, pin } = await reception();
    const [boris, vera] = [await row(BORIS), await row(VERA)];
    await pin(BORIS, boris.card);
    const { data, boxes } = await says(boris, [me.card, vera.card]);
    for (const box of [boxes[1]!, flip(boxes[0]!, 200), boxes[0]!.slice(0, 40), new Uint8Array(0)]) {
      const prepared = await inbox.key(BORIS, data, box, 0);
      expect(prepared!.input).toMatchObject({ type: 'key', box: 'failed' });
      expect(prepared!.candidate).toBeUndefined();
    }
    expect(metrics).toEqual([]);
  });

  it('в списке есть, пакета нет — absent', async () => {
    const { inbox, me, pin } = await reception();
    const boris = await row(BORIS);
    await pin(BORIS, boris.card);
    const { data } = await says(boris, [me.card]);
    expect(inputOf(await inbox.key(BORIS, data, null, 0))).toMatchObject({ type: 'key', box: 'absent' });
  });

  it('своей записи в списке нет — absent, и приложенный пакет не открывается вовсе', async () => {
    const { inbox, me, pin } = await reception();
    const [boris, vera] = [await row(BORIS), await row(VERA)];
    await pin(BORIS, boris.card);
    const { boxes } = await says(boris, [me.card]);
    const { data } = await says(boris, [vera.card]);
    expect(inputOf(await inbox.key(BORIS, data, boxes[0]!, 0))).toMatchObject({ type: 'key', box: 'absent' });
    expect(csk1.openBox).not.toHaveBeenCalled();
  });

  it('подпись не закреплённой карточки — и другой карточки той же строки — не подаётся ничего', async () => {
    const { inbox, me, metrics, pin } = await reception();
    const [boris, other] = [await row(BORIS), await row(BORIS)];
    await pin(BORIS, boris.card);
    const forged = await says(other, [me.card]);
    expect(await inbox.key(BORIS, forged.data, forged.boxes[0]!, 0)).toBeNull();
    const honest = await says(boris, [me.card]);
    const spoiled = flip(honest.data, honest.data.length * 8 - 1);
    expect(await inbox.key(BORIS, spoiled, honest.boxes[0]!, 0)).toBeNull();
    expect(metrics).toEqual(['key_sig', 'key_sig']);
    expect(csk1.openBox).not.toHaveBeenCalled();
  });

  it('тело называет не ту строку, что ядро, — key_from; тело другой встречи — key_bad', async () => {
    const { inbox, me, metrics, pin } = await reception();
    const [boris, vera] = [await row(BORIS), await row(VERA)];
    await pin(BORIS, boris.card);
    await pin(VERA, vera.card);
    const { data, boxes } = await says(boris, [me.card]);
    expect(await inbox.key(VERA, data, boxes[0]!, 0)).toBeNull();
    const elsewhere = await row(BORIS, ROOM.replace('1011', '2011'));
    const foreign = await says(elsewhere, []);
    expect(await inbox.key(BORIS, foreign.data, null, 0)).toBeNull();
    expect(metrics).toEqual(['key_from', 'key_bad']);
  });

  it('два тела одного поколения с разными списками — разный hash, те же байты повторно — тот же', async () => {
    const { inbox, me, pin } = await reception();
    const [boris, vera] = [await row(BORIS), await row(VERA)];
    await pin(BORIS, boris.card);
    const first = await says(boris, [me.card]);
    const second = await says(boris, [me.card, vera.card]);
    const hash = async (data: Bytes) =>
      (inputOf(await inbox.key(BORIS, data, null, 0)) as { hash: string }).hash;
    const hashes = [await hash(first.data), await hash(second.data), await hash(first.data)];
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes[2]).toBe(hashes[0]);
  });
});

describe('сообщение, ждущее карточку', () => {
  it('без закреплённой карточки — held; после закрепления — то же, что дало бы свежее', async () => {
    const { inbox, me, metrics, pin } = await reception();
    const boris = await row(BORIS);
    const { data, boxes } = await says(boris, [me.card]);
    const [first, second] = [
      await inbox.key(BORIS, data, boxes[0]!, 3),
      await inbox.key(BORIS, data, null, 4),
    ];
    expect(first).toEqual({ input: { type: 'held', at: 3, from: BORIS, id: 1 } });
    expect(second).toEqual({ input: { type: 'held', at: 4, from: BORIS, id: 2 } });
    expect(csk1.verifyKey).not.toHaveBeenCalled();
    await pin(BORIS, boris.card);
    const released = await inbox.released(1, 9);
    const fresh = await inbox.key(BORIS, data, boxes[0]!, 9);
    expect(released!.input).toEqual(fresh!.input);
    expect(released!.input).toMatchObject({ type: 'key', box: 'opened', at: 9 });
    expect(released!.candidate).toEqual(fresh!.candidate);
    // Отдано один раз.
    expect(await inbox.released(1, 9)).toBeNull();
    expect(metrics).toEqual([]);
  });

  it('у модуля закреплена одна карточка, у оболочки другая или никакой — исключение, а не отказ', async () => {
    const { inbox, me, cards, pin } = await reception();
    const [boris, other] = [await row(BORIS), await row(BORIS)];
    const { data } = await says(other, [me.card]);
    await pin(BORIS, boris.card);
    // Подпись сошлась бы: сообщение — той карточки, что у оболочки.
    cards.pin(BORIS, other.card);
    await expect(inbox.key(BORIS, data, null, 0)).rejects.toThrow('not the one of the state module');
    cards.unpin(BORIS);
    await expect(inbox.key(BORIS, data, null, 0)).rejects.toThrow('not the one of the state module');
    expect(csk1.verifyKey).not.toHaveBeenCalled();
  });

  it('карточку успели открепить — сообщение снова ждёт, под новым номером', async () => {
    const { inbox, me } = await reception();
    const { data } = await says(await row(BORIS), [me.card]);
    await inbox.key(BORIS, data, null, 0);
    expect(await inbox.released(1, 5)).toEqual({ input: { type: 'held', at: 5, from: BORIS, id: 2 } });
  });

  it('забытое не отдаётся, незнакомый номер — null', async () => {
    const { inbox, me } = await reception();
    const { data } = await says(await row(BORIS), [me.card]);
    await inbox.key(BORIS, data, null, 0);
    await inbox.key(BORIS, data, null, 0);
    inbox.forgetHeld([1, 77]);
    expect(await inbox.released(1, 0)).toBeNull();
    expect(await inbox.released(77, 0)).toBeNull();
    expect(inbox.held).toBe(1);
    inbox.forgetAll();
    expect(inbox.held).toBe(0);
  });

  it('больше предела модуля не держится: сообщение отброшено, входа held нет', async () => {
    const { inbox, me, metrics } = await reception(new Budget({ key: { burst: 1e6, perMinute: 1e6 } }));
    const { data } = await says(await row(BORIS), [me.card]);
    for (let i = 0; i < HELD_TOTAL_MAX; i++) await inbox.key(BORIS, data, null, 0);
    expect(metrics).toEqual([]);
    expect(await inbox.key(BORIS, data, null, 0)).toBeNull();
    expect(metrics).toEqual(['held_cap']);
    expect(inbox.held).toBe(HELD_TOTAL_MAX);
  });

  it('отдельного счёта байтов нет: число сообщений и размер каждого и так держат память', () => {
    expect(HELD_TOTAL_MAX * (KEY_BYTES_MAX + BOX_BYTES_MAX)).toBeLessThanOrEqual(HELD_BYTES_MAX);
  });
});

describe('до разбора', () => {
  it('больше предела размера — too_big, ни разбора, ни траты ведра', async () => {
    const { inbox, metrics } = await reception(new Budget({ all: { burst: 1, perMinute: 1 } }));
    const box = sequence(60);
    expect(await inbox.key(BORIS, new Uint8Array(2049), box, 0)).toBeNull();
    expect(await inbox.key(BORIS, new Uint8Array(200), new Uint8Array(257), 0)).toBeNull();
    expect(inbox.need(BORIS, new Uint8Array(2049), 0)).toBeNull();
    expect(await inbox.beat(BORIS, new Uint8Array(129), 0)).toBeNull();
    expect(metrics).toEqual(['too_big', 'too_big', 'too_big', 'too_big']);
    for (const parse of [csk1.parseKey, csk1.parseNeed, csk1.parseBeat]) expect(parse).not.toHaveBeenCalled();
    // Ведро цело: предельный размер разбирается.
    await inbox.key(BORIS, new Uint8Array(2048), new Uint8Array(256), 0);
    expect(csk1.parseKey).toHaveBeenCalledTimes(1);
  });

  it('просьба и ответ о ключах чата — своим пределом размера; дальше порога они идут мимо приёмной', async () => {
    const { inbox, metrics } = await reception();
    const packet = { from: BORIS, box: sequence(60) };
    expect(inbox.admit({ ...packet, kind: 'ask', data: new Uint8Array(4097) }, 0)).toBeNull();
    expect(inbox.admit({ ...packet, kind: 'hist', data: new Uint8Array(16_385) }, 0)).toBeNull();
    expect(metrics).toEqual(['too_big', 'too_big']);
    for (const [kind, size] of [
      ['ask', 4096],
      ['hist', 16_384],
    ] as const) {
      const data = new Uint8Array(size);
      const arrived = inbox.admit({ ...packet, kind, data }, 0)!;
      expect(arrived).toEqual({ kind, from: BORIS, data, box: null });
      expect(arrived.data).not.toBe(data);
    }
  });

  it('названное своей строкой — from_self раньше всего остального', async () => {
    const { inbox, metrics } = await reception();
    expect(await inbox.key(ANNA, new Uint8Array(5000), null, 0)).toBeNull();
    expect(inbox.need(ANNA, new Uint8Array(5000), 0)).toBeNull();
    expect(await inbox.beat(ANNA, new Uint8Array(5000), 0)).toBeNull();
    expect(metrics).toEqual(['from_self', 'from_self', 'from_self']);
    for (const parse of [csk1.parseKey, csk1.parseNeed, csk1.parseBeat]) expect(parse).not.toHaveBeenCalled();
  });

  it('сверх частоты — flood до разбора; через минуту снова принимается', async () => {
    const { inbox, metrics } = await reception();
    const send = (at: number) => inbox.key(BORIS, sequence(200), null, at);
    for (let i = 0; i < 60; i++) await send(0);
    expect(csk1.parseKey).toHaveBeenCalledTimes(60);
    expect(await send(0)).toBeNull();
    expect(csk1.parseKey).toHaveBeenCalledTimes(60);
    expect(metrics.filter((name) => name === 'flood')).toHaveLength(1);
    await send(60_000);
    expect(csk1.parseKey).toHaveBeenCalledTimes(61);
    for (let i = 0; i < 31; i++) inbox.need(BORIS, sequence(200), 0);
    for (let i = 0; i < 11; i++) await inbox.beat(BORIS, sequence(61), 0);
    expect(csk1.parseNeed).toHaveBeenCalledTimes(30);
    expect(csk1.parseBeat).toHaveBeenCalledTimes(10);
    expect(metrics.filter((name) => name === 'flood')).toHaveLength(3);
  });

  it('выпущенное из ожидания второй раз ведра не тратит: оно своё уже заплатило', async () => {
    const { inbox, me, pin } = await reception(new Budget({ key: { burst: 1, perMinute: 1 } }));
    const boris = await row(BORIS);
    const { data } = await says(boris, [me.card]);
    await inbox.key(BORIS, data, null, 0);
    await pin(BORIS, boris.card);
    expect(inputOf(await inbox.released(1, 0))).toMatchObject({ type: 'key' });
  });
});

describe('приход', () => {
  it('отказано на пороге: размер, своё эхо и частота — до очереди, и подготовки такому нет', async () => {
    const { inbox, metrics } = await reception(new Budget({ key: { burst: 2, perMinute: 60 } }));
    const packet = { kind: 'key', from: BORIS, data: sequence(200), box: null } as const;
    expect(inbox.admit({ ...packet, from: ANNA }, 0)).toBeNull();
    expect(inbox.admit({ ...packet, data: new Uint8Array(2049) }, 0)).toBeNull();
    for (let i = 0; i < 2; i++) expect(inbox.admit(packet, 0)).toEqual(packet);
    expect(inbox.admit(packet, 0)).toBeNull();
    // Ведро считает миги прихода: через секунду — ещё одно.
    expect(inbox.admit(packet, 1000)).toEqual(packet);
    expect(metrics).toEqual(['from_self', 'too_big', 'flood']);
    expect(csk1.parseKey).not.toHaveBeenCalled();
  });

  it('пришедшее — своя копия: что бы ни стало с буфером потом, проверено будет то, что пришло', async () => {
    const { inbox, me, metrics, pin } = await reception();
    const boris = await row(BORIS);
    await pin(BORIS, boris.card);
    const { data, boxes } = await says(boris, [me.card]);
    const [buffer, box] = [data.slice(), boxes[0]!.slice()];
    const packet = inbox.admit({ kind: 'key', from: BORIS, data: buffer, box }, 0) as Arrived;
    buffer.fill(0);
    box.fill(0);
    expect(inputOf(await inbox.prepare(packet, 0))).toMatchObject({ type: 'key', box: 'opened' });
    expect(metrics).toEqual([]);
  });
});

describe('байты, которых не прочесть', () => {
  it('сообщение и пакет, чей буфер уже отдан, — event_bad, а не исключение', async () => {
    const { inbox, metrics } = await reception();
    const gone = sequence(100);
    structuredClone(gone.buffer, { transfer: [gone.buffer] });
    const packet = { kind: 'key', from: BORIS, data: sequence(100), box: null } as const;
    expect(inbox.admit({ ...packet, data: gone }, 0)).toBeNull();
    expect(inbox.admit({ ...packet, box: gone }, 0)).toBeNull();
    expect(metrics).toEqual(['event_bad', 'event_bad']);
  });
});

describe('работа по слову одной строки ограничена', () => {
  /** Секрет Бориса поколения `kept` у Анны есть; тело поколения `g` без пакета. */
  async function keeping(kept = 1) {
    const all = await reception();
    const [boris, vera] = [await row(BORIS), await row(VERA)];
    await all.pin(BORIS, boris.card);
    if (kept) {
      const { boxes, body } = await says(boris, [all.me.card], { g: kept });
      const pair = await csk1.pairKey(all.me.ek.privateKey, boris.card.ekKey);
      all.vault.put(BORIS, (await csk1.openBox(pair, body, all.me.card, boxes[0]!))!);
    }
    const ask = async (g: number, { run = 1, to = all.me.card, box = null as Bytes | null, at = 0 } = {}) => {
      const body = await csk1.buildKey({ g, run, list: [to.hid] }, boris.card, boris.ik.privateKey);
      return all.inbox.key(BORIS, body.bytes, box, at);
    };
    vi.mocked(csk1.verifyKey).mockClear();
    return { ...all, vera, ask };
  }

  it('за вывод вперёд платят числом поколений; кончился запас — ни проверки подписи, ни входа', async () => {
    const { ask, metrics } = await keeping();
    for (let i = 0; i < 2; i++) expect(await ask(1 + DERIVE_MAX)).not.toBeNull();
    expect(csk1.verifyKey).toHaveBeenCalledTimes(2);
    expect(await ask(2)).toBeNull();
    expect(csk1.verifyKey).toHaveBeenCalledTimes(2);
    expect(metrics).toEqual(['derive_flood']);
  });

  it('запас пополняется: за минуту — весь', async () => {
    const { ask, metrics } = await keeping();
    for (let i = 0; i < 2; i++) await ask(1 + DERIVE_MAX);
    expect(await ask(1 + DERIVE_MAX, { at: 29_000 })).toBeNull();
    expect(await ask(1 + DERIVE_MAX, { at: 30_000 })).not.toBeNull();
    expect(await ask(2, { at: 30_000 })).toBeNull();
    for (let i = 0; i < 2; i++) expect(await ask(1 + DERIVE_MAX, { at: 90_000 })).not.toBeNull();
    expect(metrics).toEqual(['derive_flood', 'derive_flood']);
  });

  it('не выводят — не платят: пакет, чужой список, прежнее, слишком далёкое, другой отрезок', async () => {
    const { ask, vera, metrics } = await keeping(5);
    const free = [
      () => ask(5 + DERIVE_MAX, { run: 5, box: sequence(60) }),
      () => ask(5 + DERIVE_MAX, { run: 5, to: vera.card }),
      () => ask(5, { run: 5 }),
      () => ask(6 + DERIVE_MAX, { run: 5 }),
      () => ask(5 + DERIVE_MAX, { run: 6 }),
    ];
    for (const one of free) for (let i = 0; i < 4; i++) expect(await one()).not.toBeNull();
    expect(metrics).toEqual([]);
    // Запас цел: два полных вывода по-прежнему проходят.
    for (let i = 0; i < 2; i++) expect(await ask(5 + DERIVE_MAX, { run: 5 })).not.toBeNull();
  });

  it('секретов строки нет — выводить не из чего, и платить не за что', async () => {
    const { ask, metrics } = await keeping(0);
    for (let i = 0; i < 5; i++) expect(await ask(1 + DERIVE_MAX)).not.toBeNull();
    expect(metrics).toEqual([]);
  });
});

describe('входящее need', () => {
  const bytes = (member: Member) => csk1.uuidToBytes(member)!;
  const need = (from: Member, asked: Member[], room = ROOM) =>
    csk1.buildNeed(
      csk1.uuidToBytes(room)!,
      bytes(from),
      asked.map((member, i) => ({ sender: bytes(member), haveList: 4 + i, haveKey: 2 + i })),
      [{ voucher: bytes(VERA), g: 6 }],
    ).bytes;

  it('подаётся запись о себе и подсказки', async () => {
    const { inbox, metrics } = await reception();
    expect(inbox.need(BORIS, need(BORIS, [ANNA, VERA]), 7)).toEqual({
      input: {
        type: 'need',
        at: 7,
        from: BORIS,
        haveList: 4,
        haveKey: 2,
        vias: [{ member: VERA, g: 6 }],
      },
    });
    expect(metrics).toEqual([]);
  });

  it('просьба не ко мне — тишина; чужая строка в теле — need_from; другая встреча — need_bad', async () => {
    const { inbox, metrics } = await reception();
    expect(inbox.need(BORIS, need(BORIS, [VERA]), 0)).toBeNull();
    expect(metrics).toEqual([]);
    expect(inbox.need(BORIS, need(VERA, [ANNA]), 0)).toBeNull();
    expect(inbox.need(BORIS, need(BORIS, [ANNA], ROOM.replace('1011', '2011')), 0)).toBeNull();
    expect(metrics).toEqual(['need_from', 'need_bad']);
  });
});

describe('входящий beat', () => {
  async function heard() {
    const all = await reception();
    const boris = await row(BORIS);
    const { generation, boxes, body } = await says(boris, [all.me.card], { g: 3 });
    const pair = await csk1.pairKey(all.me.ek.privateKey, boris.card.ekKey);
    all.vault.put(BORIS, (await csk1.openBox(pair, body, all.me.card, boxes[0]!))!);
    const beat = async (g: number, key = generation.beat, from = BORIS, room = ROOM) =>
      (await csk1.buildBeat(csk1.uuidToBytes(room)!, csk1.uuidToBytes(from)!, g, 7, key)).bytes;
    return { ...all, beat };
  }

  it('поколение знакомое: верная метка — тишина, неверная — beat_bad', async () => {
    const { inbox, metrics, beat } = await heard();
    expect(await inbox.beat(BORIS, await beat(3), 0)).toBeNull();
    expect(metrics).toEqual([]);
    expect(await inbox.beat(BORIS, await beat(3, sequence(32, 99)), 0)).toBeNull();
    expect(metrics).toEqual(['beat_bad']);
  });

  it('поколение больше наибольшего известного — ahead, меньше — тишина', async () => {
    const { inbox, metrics, beat } = await heard();
    expect(await inbox.beat(BORIS, await beat(4), 11)).toEqual({
      input: { type: 'ahead', at: 11, from: BORIS, g: 4 },
    });
    expect(await inbox.beat(BORIS, await beat(2), 11)).toBeNull();
    expect(metrics).toEqual([]);
  });

  it('номер последнего сообщения чата — только из отметки, чья метка сошлась', async () => {
    const { inbox, claims, beat } = await heard();
    await inbox.beat(BORIS, await beat(3), 0);
    await inbox.beat(BORIS, await beat(3, sequence(32, 99)), 0);
    await inbox.beat(BORIS, await beat(4), 0);
    await inbox.beat(BORIS, await beat(2), 0);
    expect(claims).toEqual([[BORIS, 7]]);
  });

  it('чужая строка в теле — beat_from; другая встреча — тоже не подаётся', async () => {
    const { inbox, metrics, beat } = await heard();
    expect(await inbox.beat(BORIS, await beat(9, undefined, VERA), 0)).toBeNull();
    const other = ROOM.replace('1011', '2011');
    expect(await inbox.beat(BORIS, await beat(9, undefined, BORIS, other), 0)).toBeNull();
    expect(metrics).toEqual(['beat_from', 'beat_bad']);
  });
});

describe('случайные байты', () => {
  it('любой длины и в любом виде — не факт и не исключение', async () => {
    const plenty = { burst: 1e9, perMinute: 1e9 };
    const { inbox, me, pin } = await reception(
      new Budget({ key: plenty, need: plenty, beat: plenty, all: plenty }),
    );
    const boris = await row(BORIS);
    await pin(BORIS, boris.card);
    const honest = (await says(boris, [me.card])).data;
    let ahead = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const { int, bytes, pick } = random(seed);
      // Половина — с честным началом: до глубины разбора случайные байты сами не доходят.
      const data = bytes(int(0, 300));
      if (int(0, 1)) data.set(honest.slice(0, Math.min(data.length, pick([21, 37, 46]))));
      const box = pick([null, bytes(int(0, 200))]);
      expect(await inbox.key(BORIS, data, box, seed), `key, seed ${seed}`).toBeNull();
      if (data.length > 4) data[4] = 0x20;
      expect(inbox.need(BORIS, data, seed), `need, seed ${seed}`).toBeNull();
      const short = data.slice(0, int(0, 128));
      if (short.length > 4) short[4] = 0x30;
      // Отметку без знакомого поколения проверить нечем, и модуль это знает: `ahead` — не утверждение.
      const beat = await inbox.beat(BORIS, short, seed);
      expect(beat && beat.input.type, `beat, seed ${seed}`).toBe(beat && 'ahead');
      ahead += beat ? 1 : 0;
    }
    expect(ahead).toBeLessThan(20);
  });
});
