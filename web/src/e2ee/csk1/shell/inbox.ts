import {
  beatAuthentic,
  type Bytes,
  bytesToUuid,
  type Card,
  equal,
  type KeyMessage,
  openBox,
  parseBeat,
  parseKey,
  parseNeed,
  type ReceivedGeneration,
  type SignedKey,
  verifyKey,
} from '..';
import {
  type Box,
  DERIVE_MAX,
  HELD_TOTAL_MAX,
  type Input,
  type Machine,
  type Member,
  type Ms,
} from '../state';
import type { Budget } from './budget';
import type { Cards } from './cards';
import { ownBytes, type PacketKind } from './entrance';
import { toHex } from './hex';
import type { Identity } from './identity';
import type { Vault } from './vault';

/** Пределы размеров в байтах двоичного сообщения (`csk1-wire.md` §11). */
export const KEY_BYTES_MAX = 2048;
export const BOX_BYTES_MAX = 256;
const BYTES_MAX: Record<PacketKind, number> = {
  ...{ key: KEY_BYTES_MAX, need: 2048, beat: 128 },
  ...{ ask: 4096, hist: 16_384 },
};
/** Больше этого придержанное занимать не вправе; держат это число сообщений и размер каждого. */
export const HELD_BYTES_MAX = 4 * 1024 * 1024;

export type Prepared = {
  input: Input;
  /** Проверенное тело: действия `secret.*` того же `feed` — о нём. */
  key?: SignedKey;
  /** Секрет из открытого пакета. Не сохранил модуль — затирает тот, кто подавал. */
  candidate?: ReceivedGeneration;
} | null;

interface Held {
  from: Member;
  data: Bytes;
  box: Bytes | null;
}
/** О ключах прежних сообщений чата: модуля состояния не касается и читается в `exchange.ts`. */
type AboutChat = Extract<PacketKind, 'ask' | 'hist'>;
/** Принятое на пороге и ждущее очереди: свои копии байтов. */
export interface Arrived extends Held {
  kind: Exclude<PacketKind, AboutChat>;
}
/** То же о ключах чата. */
export interface ArrivedAboutChat {
  kind: AboutChat;
  from: Member;
  data: Bytes;
}
export const isAboutChat = (packet: Arrived | ArrivedAboutChat): packet is ArrivedAboutChat =>
  packet.kind === 'ask' || packet.kind === 'hist';

/**
 * Входящие сообщения: байты от ядра → факт для модуля состояния (§5.1, §8.2, §9.1, §10.5).
 *
 * Вход `key` — утверждение «подпись закреплённой карточки, строка и встреча проверены». Проверяет это только этот файл,
 * и ничего непроверенного дальше не идёт: `null` — не подавать. Мусор — не ошибка, а тишина и счётчик.
 *
 * Своё эхо, размер и частота сверены в миг прихода (`admit`): отказанное в очередь не встаёт. Остальное — в свой черёд
 * (`prepare`).
 */
export class Inbox {
  private readonly waiting = new Map<number, Held>();
  private lastId = 0;
  private readonly me: Member;

  constructor(
    private readonly identity: Identity,
    private readonly machine: Machine,
    private readonly cards: Cards,
    private readonly vault: Vault,
    private readonly budget: Budget,
    private readonly count: (metric: string) => void,
    /** Номер последнего сообщения чата из верной отметки строки. */
    private readonly claimed: (from: Member, chatSeq: number) => void = () => {},
  ) {
    this.me = bytesToUuid(identity.member);
  }

  /**
   * Пришло, `at` — миг прихода. Ядро не пересылает строке её же сообщений; размер сверяется раньше ведра, а ведро —
   * раньше байтов. Принятое — своя копия: что станет с буфером транспорта дальше, неважно.
   */
  admit(
    packet: { kind: PacketKind; from: Member; data: Uint8Array; box: Uint8Array | null },
    at: Ms,
  ): Arrived | ArrivedAboutChat | null {
    const { kind, from, data } = packet;
    // Пакет есть только у `key`.
    const box = kind === 'key' ? packet.box : null;
    if (from === this.me) return this.refuse('from_self');
    if (data.length > BYTES_MAX[kind] || (box?.length ?? 0) > BOX_BYTES_MAX) return this.refuse('too_big');
    if (!this.budget.take(from, kind, at)) return this.refuse('flood');
    const own = { data: ownBytes(data), box: box && ownBytes(box) };
    if (!own.data || (box && !own.box)) return this.refuse('event_bad');
    return { kind, from, data: own.data, box: own.box };
  }

  /** Очередь дошла: байты → факт или `null` — не подавать. */
  prepare(arrived: Arrived, at: Ms): Promise<Prepared> | Prepared {
    const { kind, from, data, box } = arrived;
    switch (kind) {
      case 'key':
        return this.read({ from, data, box }, at);
      case 'need':
        return this.readNeed(from, data, at);
      case 'beat':
        return this.readBeat(from, data, at);
    }
  }

  /** Придержанное сообщение по номеру; `null`, если номер незнаком. Порог оно прошло, когда пришло. */
  async released(id: number, at: Ms): Promise<Prepared> {
    const held = this.waiting.get(id);
    this.waiting.delete(id);
    return held ? this.read(held, at) : null;
  }

  private readNeed(from: Member, data: Bytes, at: Ms): Prepared {
    const need = parseNeed(data, this.identity.room);
    if (!need) return this.refuse('need_bad');
    if (bytesToUuid(need.member) !== from) return this.refuse('need_from');
    const ask = need.asks.find(({ sender }) => equal(sender, this.identity.member));
    if (!ask) return null;
    const vias = need.vias.map(({ voucher, g }) => ({ member: bytesToUuid(voucher), g }));
    return { input: { type: 'need', at, from, haveList: ask.haveList, haveKey: ask.haveKey, vias } };
  }

  private async readBeat(from: Member, data: Bytes, at: Ms): Promise<Prepared> {
    const beat = parseBeat(data, this.identity.room);
    if (!beat) return this.refuse('beat_bad');
    if (bytesToUuid(beat.member) !== from) return this.refuse('beat_from');
    const known = this.vault.get(from, beat.g);
    if (known) {
      if (!(await beatAuthentic(beat, known.beat))) return this.refuse('beat_bad');
      // Модулю верная отметка ничего нового не говорит, а чату — сколько сообщений у автора всего.
      this.claimed(from, beat.chatSeq);
      return null;
    }
    // Проверить нечем, и модуль это знает: `ahead` — повод спросить ключ, а не факт.
    return beat.g > this.vault.highest(from) ? { input: { type: 'ahead', at, from, g: beat.g } } : null;
  }

  forgetHeld(ids: readonly number[]): void {
    for (const id of ids) this.waiting.delete(id);
  }

  forgetAll(): void {
    this.waiting.clear();
  }

  /** Сколько сообщений ждёт карточку. */
  get held(): number {
    return this.waiting.size;
  }

  private async read(held: Held, at: Ms): Promise<Prepared> {
    const { from, data, box } = held;
    const message = await parseKey(data, this.identity.room);
    if (!message) return this.refuse('key_bad');
    if (bytesToUuid(message.member) !== from) return this.refuse('key_from');
    const pinned = this.machine.pinned(from);
    if (!pinned) return this.hold(held, at);
    const card = this.cards.get(from);
    if (!card || toHex(card.helloId) !== pinned.helloId)
      throw new Error('csk1 shell: the pinned card is not the one of the state module');
    // До проверки подписи: за работу платит тот, кого назвало ядро, верно тело или нет.
    const steps = this.steps(from, message, box);
    if (steps > 0 && !this.budget.derive(from, steps, at)) return this.refuse('derive_flood');
    return this.verified(from, message, card, box, at);
  }

  /**
   * На сколько поколений вперёд модуль велел бы вывести по этому телу: пакета нет, эта карточка в списке, основа того
   * же отрезка есть и не дальше `DERIVE_MAX` (`types.ts`, `secret.derive`). `0` — выводить не придётся.
   */
  private steps(from: Member, { g, run, list }: KeyMessage, box: Bytes | null): number {
    if (box || g <= this.vault.highest(from) || !this.lists(list)) return 0;
    const base = this.vault.base(from, g, run);
    return base && g - base <= DERIVE_MAX ? g - base : 0;
  }

  private lists(list: readonly Bytes[]): boolean {
    return list.some((hid) => equal(hid, this.identity.card.hid));
  }

  private async verified(
    from: Member,
    message: KeyMessage,
    card: Card,
    box: Bytes | null,
    at: Ms,
  ): Promise<Prepared> {
    const key = await verifyKey(message, card);
    if (!key) return this.refuse('key_sig');
    const mine = this.lists(key.list);
    // Пакет открывают, только если тело называет эту карточку (§8.2, 5в): иначе секрет выдан не ей.
    const candidate =
      mine && box ? await openBox(await this.cards.pair(from), key, this.identity.card, box) : undefined;
    const found: Box = candidate ? 'opened' : candidate === null ? 'failed' : 'absent';
    const input: Input = {
      type: 'key',
      at,
      from,
      helloId: toHex(key.signer),
      g: key.g,
      run: key.run,
      list: key.list.map(toHex),
      // По нему модуль отличает повторную выдачу от другого тела того же поколения.
      hash: toHex(key.bodyHash),
      box: found,
    };
    return { input, key, ...(candidate && { candidate }) };
  }

  private hold(held: Held, at: Ms): Prepared {
    // Сколько держать, решает модуль; это — страховка: отказ без входа, потому что придержать обещанного нечем.
    if (this.waiting.size >= HELD_TOTAL_MAX) return this.refuse('held_cap');
    const id = ++this.lastId;
    this.waiting.set(id, held);
    return { input: { type: 'held', at, from: held.from, id } };
  }

  private refuse(metric: string): null {
    this.count(metric);
    return null;
  }
}
