import { concat, own as copy, type Bytes } from '../bytes';
import { RbspReader } from './h26x';

/**
 * Наборы параметров H.264 и H.265 в зашифрованной части кадра (§5.3).
 *
 * Открытые наборы на проводе нужны медиасерверу и сборщику кадра, и каждый по дороге вправе их переписать. Поэтому
 * декодер получает только эту копию. Геометрию, профиль и VUI здесь не разбирает никто: отправитель читает номера,
 * приёмник — лишь тип набора.
 */

/** Набор параметров целиком: с заголовком NAL и байтами эмуляции, без стартового кода и без нулей в конце. */
export type ParameterSet = Uint8Array;
export type NalCodec = 'h264' | 'h265';

export const PSETS_MAX_COUNT = 16;
export const PSETS_MAX_BYTES = 4096;

const H264_SPS = 7;
const H264_PPS = 8;
const H265_VPS = 32;
const H265_SPS = 33;
const H265_PPS = 34;
/** Типы, которые обязаны быть в «полных наборах»; других в `psets` не бывает. */
const TYPES = { h264: [H264_SPS, H264_PPS], h265: [H265_VPS, H265_SPS, H265_PPS] } as const;

const typeOf = (codec: NalCodec, nal: ParameterSet): number =>
  codec === 'h264' ? nal[0]! & 0x1f : (nal[0]! >> 1) & 0x3f;

/** `u8(n) ‖ n × ( u16(len) ‖ NAL )`; `null` — не помещается в пределы. */
export function encodePsets(sets: readonly ParameterSet[]): Bytes | null {
  if (sets.length > PSETS_MAX_COUNT || sets.some((set) => set.length === 0)) return null;
  if (sets.reduce((sum, set) => sum + 2 + set.length, 1) > PSETS_MAX_BYTES) return null;
  return concat([
    new Uint8Array([sets.length]),
    ...sets.flatMap((set) => [new Uint8Array([set.length >> 8, set.length & 255]), set]),
  ]);
}

/** Разбор начала расшифрованного. `null` — обрыв, наборов больше 16, пустой набор, больше 4096 байт, чужой тип NAL. */
export function decodePsets(
  codec: NalCodec,
  plain: Uint8Array,
): { sets: ParameterSet[]; rest: Uint8Array } | null {
  const count = plain[0];
  if (count === undefined || count > PSETS_MAX_COUNT) return null;
  const sets: ParameterSet[] = [];
  let at = 1;
  for (let i = 0; i < count; i++) {
    if (at + 2 > plain.length) return null;
    const end = at + 2 + ((plain[at]! << 8) | plain[at + 1]!);
    if (end === at + 2 || end > plain.length || end > PSETS_MAX_BYTES) return null;
    const set = plain.subarray(at + 2, end);
    if (!(TYPES[codec] as readonly number[]).includes(typeOf(codec, set))) return null;
    sets.push(set);
    at = end;
  }
  return { sets, rest: plain.subarray(at) };
}

/** «Полные наборы»: есть SPS и PPS, у H.265 ещё и VPS. */
export function complete(codec: NalCodec, sets: readonly ParameterSet[]): boolean {
  return TYPES[codec].every((type) => sets.some((set) => typeOf(codec, set) === type));
}

const within = (id: number | null, max: number) => (id !== null && id <= max ? id : null);

/** Номера из PPS. `null` — набор оборван или номер вне пределов. У H.265 номер SPS не читается: сверять его не с чем. */
export function ppsIds(codec: NalCodec, pps: ParameterSet): { pps: number; sps?: number } | null {
  const bits = new RbspReader(pps, codec === 'h264' ? 1 : 2);
  const id = within(bits.ue(), codec === 'h264' ? 255 : 63);
  if (id === null) return null;
  if (codec === 'h265') return { pps: id };
  const sps = within(bits.ue(), 31);
  return sps === null ? null : { pps: id, sps };
}

/** Номер SPS H.264: после профиля, признаков и уровня. `null` — набор оборван или номер вне пределов. */
export function spsId(sps: ParameterSet): number | null {
  const bits = new RbspReader(sps, 1);
  return bits.skip(24) ? within(bits.ue(), 31) : null;
}

/**
 * Самодостаточны ли наборы для ключевого кадра, чей первый слайс называет PPS с номером `slicePps`. Firefox меняет
 * номера наборов на каждом ключевом кадре: память от прежнего кадра назвала бы не тот PPS, и декодер кадр не открыл бы.
 */
export function selfSufficient(codec: NalCodec, sets: readonly ParameterSet[], slicePps: number): boolean {
  const ppsType = codec === 'h264' ? H264_PPS : H265_PPS;
  // Наборов с одним номером несколько — действует последний: декодер заменяет прежний.
  const named = sets
    .filter((set) => typeOf(codec, set) === ppsType)
    .map((set) => ppsIds(codec, set))
    .findLast((ids) => ids?.pps === slicePps);
  if (!named) return false;
  if (codec === 'h265') return complete(codec, sets);
  return sets.some((set) => typeOf(codec, set) === H264_SPS && spsId(set) === named.sps);
}

/**
 * Память наборов одного закодированного потока: `own` последнего кадра, в котором наборы были, — и того, который сам
 * наружу не ушёл: кодировщик вправе отдать наборы отдельным кадром, без слайса.
 *
 * Заменяется целиком — не дописывается и не сливается по номерам: движки переиспользуют номера для другой геометрии.
 */
export class PsetsMemory {
  private last: ParameterSet[] = [];

  /** Запомнить наборы кадра; кадр без наборов память не меняет. */
  keep(own: readonly ParameterSet[]): void {
    // Копии: `own` — окна в буфере кадра, а его движок заберёт обратно.
    if (own.length > 0) this.last = own.map(copy);
  }

  /**
   * Обновить память наборами кадра и вернуть наборы для `psets` этой единицы — они же открытые копии на проводе.
   * `null` — кадр не разобран: память ключевого кадра не самодостаточна или наборы не помещаются в пределы.
   */
  next(codec: NalCodec, key: boolean, own: readonly ParameterSet[], slicePps: number): ParameterSet[] | null {
    this.keep(own);
    const sets = key ? this.last : own;
    if (key && !selfSufficient(codec, sets, slicePps)) return null;
    return encodePsets(sets) ? [...sets] : null;
  }
}
