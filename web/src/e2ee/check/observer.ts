import { hex } from '../cfe1/bytes';
import { layouts, type Codec } from '../cfe1/codecs/index';
import type { NalCodec } from '../cfe1/codecs/psets';
import type { PipeOptions } from '../media/messages';
import { codecOf, type EncodedFrame } from '../media/pipes';
import { describeFrame, FOREIGN_SETS, withoutSets, withSets, type FrameShape } from './nals';

/** Что сделать с кадрами H.264 и H.265: `strip` — до шифрования, `replace` — после него. */
export interface ObserverMode {
  codec: NalCodec | null;
  /** Снимать наборы параметров с каждого второго ключевого кадра. */
  strip: boolean;
  /** Ставить на проводе чужие наборы вместо открытых. */
  replace: boolean;
}
/** Замеченное у одного конца. Кадры здесь — рисунок страницы, а не человек; ключей нет. */
export interface PipeNote extends PipeOptions {
  codec: Codec | null;
  /** Ключевых кадров до шифрования (отправитель) или после расшифровки (приёмник) и сколько из них без своих наборов. */
  keys: number;
  bareKeys: number;
  /** Первый ключевой кадр отправителя: первые 64 байта, а у H.26x — ещё NAL и наборы. */
  first: ({ head: string } & { [Name in keyof FrameShape]: FrameShape[Name] | null }) | null;
  /** Приёмник H.26x: типы наборов, которые принесла закрытая часть первого ключевого кадра и первой дельты. */
  psets: { key: number[] | null; delta: number[] | null };
  /** Приёмник H.26x: сколько кадров с чужими наборами ушло бы декодеру. */
  foreign: number;
  /** Отправитель H.26x: ключевых кадров на проводе, сколько из них несут последние наборы кодировщика, сколько подменено. */
  wire: { keys: number; matched: number; replaced: number };
}
interface Watched extends PipeNote {
  /** Наборы последнего кадра кодировщика, в котором они были. */
  memory: string;
  /** Очередь снятия: каждый второй ключевой кадр. */
  turn: number;
}

const isNal = (codec: Codec | null): codec is NalCodec => codec === 'h264' || codec === 'h265';
const HEAD = 64;
const FOREIGN = { h264: FOREIGN_SETS.h264.map(hex), h265: FOREIGN_SETS.h265.map(hex) };

/** Глаза и руки воркера проверки — три точки `startWorker`, которых у боевого нет. */
export class FrameObserver {
  private readonly pipes = new Map<number, Watched>();
  private mode: ObserverMode = { codec: null, strip: false, replace: false };

  setMode(mode: ObserverMode): void {
    this.mode = mode;
  }

  notes(): PipeNote[] {
    return [...this.pipes.values()].map(({ memory: _, turn: __, ...note }) => structuredClone(note));
  }

  private pipe({ id, role, media }: PipeOptions): Watched {
    let one = this.pipes.get(id);
    if (!one)
      this.pipes.set(
        id,
        (one = {
          id,
          role,
          media,
          codec: null,
          keys: 0,
          bareKeys: 0,
          first: null,
          psets: { key: null, delta: null },
          foreign: 0,
          wire: { keys: 0, matched: 0, replaced: 0 },
          memory: '',
          turn: 0,
        }),
      );
    return one;
  }

  /** Кадр отправителя до шифрования или приёмника после расшифровки. */
  readonly tap = (options: PipeOptions, frame: EncodedFrame): void => {
    const one = this.pipe(options);
    const codec = codecOf(frame, options.media);
    one.codec = codec;
    if (options.media === 'audio' || !codec || codec === 'red') return;
    const data = new Uint8Array(frame.data);
    const key = layouts[codec].key(data);
    if (key) one.keys++;
    const shape = isNal(codec) ? describeFrame(codec, data) : null;
    const bare = shape?.sets.length === 0;
    if (key && bare) one.bareKeys++;
    if (options.role === 'send') {
      if (shape && !bare) one.memory = shape.sets.join();
      if (key)
        one.first ??= {
          head: hex(data.subarray(0, HEAD)),
          ...(shape ?? { types: null, sliceType: null, sets: null }),
        };
    } else if (shape) {
      const types = shape.types.slice(0, shape.sets.length);
      if (isNal(codec) && shape.sets.some((set) => FOREIGN[codec].includes(set))) one.foreign++;
      one.psets[key ? 'key' : 'delta'] ??= types;
    }
  };

  readonly strip = (options: PipeOptions, data: Uint8Array): Uint8Array => {
    const { codec, strip } = this.mode;
    if (!strip || !codec || options.media === 'audio' || !layouts[codec].key(data)) return data;
    return this.pipe(options).turn++ % 2 ? withoutSets(codec, data) : data;
  };

  /** Кадр на проводе. */
  readonly tamper = (options: PipeOptions, data: Uint8Array): Uint8Array => {
    const { codec, replace } = this.mode;
    if (!codec || options.media === 'audio' || !layouts[codec].key(data)) return data;
    const { wire, memory } = this.pipe(options);
    wire.keys++;
    if (layouts[codec].own(data).map(hex).join() === memory) wire.matched++;
    if (!replace) return data;
    const next = withSets(codec, data, FOREIGN_SETS[codec]);
    if (next !== data) wire.replaced++;
    return next;
  };
}
