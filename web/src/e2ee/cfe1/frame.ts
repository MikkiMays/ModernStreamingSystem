import { concat, type Bytes } from './bytes';
import { layouts, type Codec } from './codecs/index';
import { joinNals } from './codecs/h26x';
import { complete, decodePsets, encodePsets, PsetsMemory, type NalCodec } from './codecs/psets';
import { buildRed, parseRed, RED_BLOCK_MAX, type RedBlock } from './codecs/red';
import {
  CODEC,
  isVideo,
  readTrailer,
  seal,
  tagBytesOf,
  TRAILER,
  unseal,
  type Kind,
  type Pair,
  type ReceiveKey,
  type ReceiveKeys,
  type SendKey,
  type Untaken,
} from './core';
import type { Layout } from './layout';
import { OrderMemory } from './order';
import { isSfuFrame } from './sfu-frames';

/**
 * Кадр целиком: раскладка кодека и ядро. WebRTC здесь нет — на входе и выходе байты.
 *
 * Кадр, который не разобран или не прошёл проверку, не возвращается ни целиком, ни частью. Вызовы одного шифратора и
 * одного расшифровщика выстраивает в очередь вызывающий; разные с общими ключами вызываются одновременно.
 */

export type { Codec };

const WAIT_MS = { audio: 500, video: 1000 };
const KEY_FRAME_INTERVAL_MS = 1000;
/** Сколько последних кадров звука помнит отправитель RED. */
const RED_MEMORY = 16;

const isNal = (codec: Codec): codec is NalCodec => codec === 'h264' || codec === 'h265';
const now = () => performance.now();
/** На сколько байт шифр удлиняет закрытую часть: метка и хвост. */
const tailOf = (kind: Kind) => tagBytesOf(kind) + TRAILER;

function counters<Name extends string>(...names: Name[]): Record<Name, number> {
  return Object.fromEntries(names.map((name) => [name, 0])) as Record<Name, number>;
}

/**
 * Что вызывающий знает о кадре. `stream` — источник кадра (SSRC): слой симулкаста. `arrived` — когда кадр пришёл в
 * преобразование, по тем же часам, что `now`: от него считается ожидание ключа отправки. Нет — «сейчас».
 */
export interface FrameMeta {
  rtpTimestamp?: number;
  stream?: number;
  arrived?: number;
}

type SealCounter =
  | 'sealed'
  | 'empty'
  | 'malformed'
  | 'key-unsendable'
  | 'exhausted'
  | 'stale'
  | 'key-expired'
  | 'failed'
  | 'red-miss';

/** Кадр, готовый под шифр: `before` — то, что на проводе стоит перед раскладкой. */
interface Prepared {
  layout: Layout;
  plain: Uint8Array;
  before: Uint8Array;
}

/** Шифратор одной дорожки отправителя — всех её слоёв симулкаста. */
export class FrameSealer {
  private readonly key: SendKey;
  private readonly kind: Kind;
  private readonly waitMs: number;
  private readonly now: () => number;
  /** Метка RTP → единица этого кадра. Повтор в RED — та же единица, а не новое шифрование. */
  private readonly sent = new Map<number, Bytes>();
  private readonly psets = new Map<number | undefined, PsetsMemory>();
  /** Видео отброшено в ожидании ключа — первого или следующего за пределом перехода. */
  private starved = false;
  /** Ключевой кадр не ушёл: не разобран или не зашифрован. */
  private unsendable = false;
  private askedAt = Number.NEGATIVE_INFINITY;
  readonly counters: Readonly<Record<SealCounter, number>>;
  private readonly count: Record<SealCounter, number>;

  constructor(key: SendKey, kind: Kind, options: { waitMs?: number; now?: () => number } = {}) {
    this.key = key;
    this.kind = kind;
    this.waitMs = options.waitMs ?? (isVideo(kind) ? WAIT_MS.video : WAIT_MS.audio);
    this.now = options.now ?? now;
    this.count = counters(
      'sealed',
      'empty',
      'malformed',
      'key-unsendable',
      'exhausted',
      'stale',
      'key-expired',
      'failed',
      'red-miss',
    );
    this.counters = this.count;
  }

  /** `null` — наружу не идёт ничего. */
  async seal(codec: Codec, frame: Uint8Array, meta: FrameMeta = {}): Promise<Bytes | null> {
    // Пустые пакеты — заполнение самого RTP: движки проводят их через преобразование.
    if (frame.length === 0) {
      this.count.empty++;
      return new Uint8Array(0);
    }
    const deadline = (meta.arrived ?? this.now()) + this.waitMs;
    const wire =
      codec === 'red'
        ? await this.sealRed(frame, meta.rtpTimestamp, deadline)
        : await this.sealUnit(codec, frame, meta.stream, deadline);
    if (wire) this.count.sealed++;
    return wire;
  }

  /**
   * Пора просить у кодировщика ключевой кадр: видео отброшено в ожидании ключа, а ключ с тех пор включён (§4 п. 3), или
   * ключевой кадр не ушёл (§4 п. 4). `true` — один раз на повод и не чаще раза в секунду.
   */
  keyFrameWanted(): boolean {
    const keyed = this.key.usable;
    if (!this.unsendable && !(this.starved && keyed)) return false;
    const at = this.now();
    if (at - this.askedAt < KEY_FRAME_INTERVAL_MS) return false;
    this.askedAt = at;
    this.unsendable = false;
    // Без годного ключа новый ключевой кадр тоже не уйдёт: об отброшенном просят, когда ключ включён.
    if (keyed) this.starved = false;
    return true;
  }

  private async sealUnit(
    codec: Exclude<Codec, 'red'>,
    frame: Uint8Array,
    stream: number | undefined,
    deadline: number,
  ): Promise<Bytes | null> {
    const prepared = this.prepare(codec, frame, stream);
    if (!prepared) return this.refuse('malformed', layouts[codec].key(frame));
    const taken = await this.key.take(deadline);
    if (typeof taken === 'string') {
      if (taken !== 'exhausted' && isVideo(this.kind)) this.starved = true;
      return this.refuse(taken, false);
    }
    const { layout, plain, before } = prepared;
    const { keys, counter } = taken;
    let unit: Bytes;
    try {
      unit = await seal(keys, counter, this.kind, CODEC[codec], layout.aad, plain);
    } catch {
      // Пара истрачена: пропуск в счётчике безвреден, а повтор раскрыл бы содержимое.
      return this.refuse('failed', layout.key);
    }
    const wire = layout.join(unit);
    return before.length > 0 ? concat([before, wire]) : wire;
  }

  /** Единица наружу не идёт. `key` — это был ключевой кадр, и кодировщика пора просить о новом (§4 п. 4). */
  private refuse(reason: 'malformed' | 'failed' | Untaken, key: boolean): null {
    this.count[reason]++;
    if (key) {
      this.count['key-unsendable']++;
      this.unsendable = true;
    }
    return null;
  }

  /** `null` — кадр не разобран, в том числе ключевой H.26x, наборов которому не хватает (§5.3). */
  private prepare(
    codec: Exclude<Codec, 'red'>,
    frame: Uint8Array,
    stream: number | undefined,
  ): Prepared | null {
    const tail = tailOf(this.kind);
    if (!isNal(codec)) {
      const layout = layouts[codec].plain(frame, tail);
      return layout && { layout, plain: layout.body, before: new Uint8Array(0) };
    }
    let memory = this.psets.get(stream);
    if (!memory) this.psets.set(stream, (memory = new PsetsMemory()));
    const layout = layouts[codec].plain(frame, tail);
    if (!layout) {
      memory.keep(layouts[codec].own(frame));
      return null;
    }
    const sets = memory.next(codec, layout.key, layout.own, layout.slicePps);
    const psets = sets && encodePsets(sets);
    if (!psets) return null;
    // Открытые копии — ровно наборы psets, и тогда, когда в самом кадре их не было: без открытого SPS сервер не считает
    // кадр ключевым, а сборщик роняет ключевой кадр, чьих наборов не знает.
    const before = joinNals(layout.delimiter ? [layout.delimiter, ...sets] : sets);
    return { layout, plain: concat([psets, layout.body]), before };
  }

  /**
   * RED: свежий здесь только основной блок. Избыточный — сохранённая единица того же кадра; нет её — нет и блока в
   * пакете. Зашифровать его заново значило бы выпустить один кадр звука двумя единицами с разными счётчиками, и окно
   * повтора пропустило бы обе.
   */
  private async sealRed(
    packet: Uint8Array,
    timestamp: number | undefined,
    deadline: number,
  ): Promise<Bytes | null> {
    const blocks = parseRed(packet);
    if (!blocks) {
      this.count.malformed++;
      return null;
    }
    const primary = blocks.pop()!;
    const unit = await this.sealUnit('opus', primary.data, undefined, deadline);
    if (!unit) return null;
    const out: RedBlock[] = [];
    for (const block of blocks) {
      const saved = timestamp === undefined ? undefined : this.sent.get((timestamp - block.offset) >>> 0);
      if (saved && saved.length <= RED_BLOCK_MAX) out.push({ ...block, data: saved });
      else this.count['red-miss']++;
    }
    if (timestamp !== undefined) this.remember(timestamp >>> 0, unit);
    return buildRed([...out, { ...primary, data: unit }]);
  }

  private remember(timestamp: number, unit: Bytes) {
    this.sent.delete(timestamp);
    this.sent.set(timestamp, unit);
    if (this.sent.size > RED_MEMORY) this.sent.delete(this.sent.keys().next().value!);
  }
}

/** Единица → раскладка и хвост; `null` — не разобрана. Один разбор на расшифровщик и на {@link kidOf}. */
function readUnit(codec: Exclude<Codec, 'red'>, kind: Kind, unit: Uint8Array) {
  const layout = layouts[codec].sealed(unit, tailOf(kind));
  return layout && { layout, ...readTrailer(layout.body) };
}

/**
 * Номер ключа, по которому кадр станет искать ключ расшифровщик; у RED — номер основного блока. `null` — единицы здесь
 * нет: кадр пустой, самого сервера или не разобран. Метка не сверена: номер годится, чтобы решить, ждать ли, и ни для
 * чего больше.
 */
export function kidOf(codec: Codec, kind: Kind, frame: Uint8Array): number | null {
  if (frame.length === 0 || isSfuFrame(codec, frame)) return null;
  if (codec !== 'red') return readUnit(codec, kind, frame)?.kid ?? null;
  const primary = parseRed(frame)?.at(-1);
  return primary ? (readUnit('opus', kind, primary.data)?.kid ?? null) : null;
}

export type Failure =
  'no-key' | 'auth' | 'replay-seen' | 'replay-old' | 'malformed' | 'await-key' | 'order' | 'late';

export type Opened =
  | { ok: true; data: Uint8Array; via: 'cfe1' | 'sfu' | 'empty' }
  | { ok: false; reason: Failure; kid?: number };

type OpenCounter = Failure | 'ok' | 'sfu' | 'empty' | 'red-kept' | 'red-cut' | 'order-floor' | 'no-timestamp';

type Unit = { ok: true; data: Bytes } | { ok: false; reason: Failure; kid?: number };

/** Расшифровщик одной привязки приёмника к дорожке. Новая подписка или новое соединение — новый расшифровщик. */
export class FrameOpener {
  private readonly keys: ReceiveKeys;
  private readonly kind: Kind;
  private readonly enforce: boolean;
  private readonly order: OrderMemory;
  /**
   * Видео ждёт ключевой кадр (§6.6): после заглушки сервера, после ключевой единицы, отброшенной по порядку, и после
   * потерянной до расшифровщика. Дельты поверх них декодер показал бы мусором.
   */
  private awaiting = false;
  /**
   * `replay-seen` — норма: сервер шлёт повторы старых пакетов как пробу канала. Тревога — только `replay-old`. `order` —
   * нарушения правил 1–2, в обоих режимах и у избыточных блоков RED тоже; отброшенные нижней границей — `order-floor`.
   */
  readonly counters: Readonly<Record<OpenCounter, number>>;
  private readonly count: Record<OpenCounter, number>;

  constructor(keys: ReceiveKeys, kind: Kind, options: { order?: 'count' | 'enforce' } = {}) {
    this.keys = keys;
    this.kind = kind;
    this.enforce = options.order === 'enforce';
    this.order = new OrderMemory(keys.highest(kind));
    this.count = counters(
      'no-key',
      'auth',
      'replay-seen',
      'replay-old',
      'malformed',
      'await-key',
      'order',
      'late',
      'ok',
      'sfu',
      'empty',
      'red-kept',
      'red-cut',
      'order-floor',
      'no-timestamp',
    );
    this.counters = this.count;
  }

  /**
   * Единица этой дорожки отброшена, не дойдя до `open`: в очереди вышел её срок или не хватило места (§6.8). Видео с
   * этого места ждёт ключевой кадр. Звать в порядке очереди — после исхода единиц, стоявших в ней раньше.
   */
  missed(): void {
    this.awaitKey();
  }

  private awaitKey() {
    if (isVideo(this.kind)) this.awaiting = true;
  }

  async open(codec: Codec, frame: Uint8Array, meta: FrameMeta = {}): Promise<Opened> {
    if (frame.length === 0) {
      this.count.empty++;
      return { ok: true, data: frame, via: 'empty' };
    }
    if (isSfuFrame(codec, frame)) {
      this.count.sfu++;
      this.awaitKey();
      return { ok: true, data: frame, via: 'sfu' };
    }
    const unit =
      codec === 'red'
        ? await this.openRed(frame, meta.rtpTimestamp)
        : await this.openUnit(codec, frame, meta.rtpTimestamp);
    if (unit.ok) {
      this.count.ok++;
      return { ok: true, data: unit.data, via: 'cfe1' };
    }
    // Порядок посчитан там, где вынесен вердикт: в режиме `count` единица с нарушением отдаётся.
    if (unit.reason !== 'order') this.count[unit.reason]++;
    return unit;
  }

  /** §6.1, шаги 3–6. */
  private async openUnit(
    codec: Exclude<Codec, 'red'>,
    frame: Uint8Array,
    timestamp: number | undefined,
  ): Promise<Unit> {
    const unit = readUnit(codec, this.kind, frame);
    if (!unit) return { ok: false, reason: 'malformed' };
    const { layout, counter, kid } = unit;
    const live = this.keys.live(kid);
    if (live.length === 0) {
      this.keys.missing(kid);
      return { ok: false, reason: 'no-key', kid };
    }
    let reason: Failure = 'auth';
    for (const key of live) {
      const state = key.window.check(counter);
      if (state !== 'fresh') {
        if (state === 'seen') reason = 'replay-seen';
        else if (reason === 'auth') reason = 'replay-old';
        continue;
      }
      const plain = await unseal(key.keys, counter, this.kind, CODEC[codec], layout.aad, layout.body);
      if (!plain) {
        this.keys.failed(key);
        continue;
      }
      this.keys.verified(key);
      return this.deliver(codec, layout, plain, key, counter, timestamp);
    }
    return { ok: false, reason, kid };
  }

  /** §6.1, шаг 7. Без единого `await`: повторная сверка ключа и окна и отметка обязаны идти одним куском. */
  private deliver(
    codec: Exclude<Codec, 'red'>,
    layout: Layout,
    plain: Uint8Array,
    key: ReceiveKey,
    counter: number,
    timestamp: number | undefined,
  ): Unit {
    const { generation, kid } = key.keys;
    const refuse = (reason: Failure): Unit => ({ ok: false, reason, kid });
    const data = assemble(codec, layout, plain);
    if (!data) return refuse('malformed');
    if (this.awaiting && !layout.key) return refuse('await-key');

    const video = isVideo(this.kind);
    const pair: Pair = { generation, counter };
    if (timestamp === undefined) this.count['no-timestamp']++;
    const verdict = this.order.judge(pair, timestamp, layout.key, video);
    if (verdict === 'late') return refuse('late');
    if (verdict === 'floor') {
      this.count['order-floor']++;
      return refuse('order');
    }
    if (verdict === 'order') {
      this.count.order++;
      if (this.enforce) {
        if (layout.key) this.awaitKey();
        return refuse('order');
      }
    }

    const taken = this.keys.delivered(key, this.kind, counter);
    if (taken !== 'ok') return refuse(taken);
    this.order.delivered(pair, timestamp, layout.key, video);
    this.awaiting = false; // ждущему сюда проходит только ключевой
    return { ok: true, data };
  }

  /**
   * RED (§6.5): судьбу пакета решает основной блок. Избыточный остаётся, только если его кадр ещё не отдавался, и после
   * этого считается отданным; любой другой вырезан — NetEq разберёт пакет и без него.
   */
  private async openRed(packet: Uint8Array, timestamp: number | undefined): Promise<Unit> {
    const blocks = parseRed(packet);
    if (!blocks) return { ok: false, reason: 'malformed' };
    const primary = blocks.pop()!;
    const main = await this.openUnit('opus', primary.data, timestamp);
    if (!main.ok) return main;
    const out: RedBlock[] = [];
    for (const block of blocks) {
      const stamp = timestamp === undefined ? undefined : (timestamp - block.offset) >>> 0;
      const opened = await this.openUnit('opus', block.data, stamp);
      this.count[opened.ok ? 'red-kept' : 'red-cut']++;
      if (opened.ok) out.push({ ...block, data: opened.data });
    }
    return { ok: true, data: buildRed([...out, { ...primary, data: main.data }]) };
  }
}

/**
 * Собрать кадр для декодера. У H.26x наборы параметров — только из зашифрованной `psets`: то, что стояло на проводе до
 * слайса, раскладка приёмнику даже не отдаёт (§6.6). `null` — `psets` не разбирается или ключевому кадру её не хватает.
 */
function assemble(codec: Exclude<Codec, 'red'>, layout: Layout, plain: Uint8Array): Bytes | null {
  if (!isNal(codec)) return layout.join(plain);
  const parsed = decodePsets(codec, plain);
  if (!parsed || (layout.key && !complete(codec, parsed.sets))) return null;
  return concat([joinNals(parsed.sets), layout.join(parsed.rest)]);
}
