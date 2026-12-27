import { hex, unhex } from '../cfe1/bytes';
import { joinNals, RbspReader } from '../cfe1/codecs/h26x';
import { layouts } from '../cfe1/codecs/index';
import type { NalCodec } from '../cfe1/codecs/psets';

/** Кадры H.264 и H.265 на странице самопроверки: посмотреть, что кодировщик в них кладёт, и поменять открытые наборы. */

const typeOf = (codec: NalCodec, nal: Uint8Array) =>
  codec === 'h264' ? nal[0]! & 0x1f : (nal[0]! >> 1) & 0x3f;
const isSet = (codec: NalCodec, nal: Uint8Array) => {
  const type = typeOf(codec, nal);
  return codec === 'h264' ? type === 7 || type === 8 : type >= 32 && type <= 34;
};
const isSlice = (codec: NalCodec, nal: Uint8Array) => {
  const type = typeOf(codec, nal);
  return codec === 'h264' ? type === 1 || type === 5 : type < 32;
};

/** Непустые NAL кадра Annex B без стартовых кодов; у всех, кроме последнего, — без нулей в конце. */
function split(frame: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 2 < frame.length; i++)
    if (frame[i] === 0 && frame[i + 1] === 0 && frame[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  return starts
    .map((start, i) => {
      const next = starts[i + 1];
      if (next === undefined) return frame.subarray(start);
      let end = next - 3;
      while (end > start && frame[end - 1] === 0) end--;
      return frame.subarray(start, end);
    })
    .filter((nal) => nal.length > 0);
}

/** `slice_type` первого слайса. У H.265 — если PPS не добавил бит в заголовок; движки их не добавляют. */
function sliceType(codec: NalCodec, slice: Uint8Array): number | null {
  const type = typeOf(codec, slice);
  const bits = new RbspReader(slice, codec === 'h264' ? 1 : 2);
  // H.264: номер макроблока; H.265: признак первого слайса, у IRAP ещё один, затем номер PPS.
  if (codec === 'h265' && !bits.skip(type >= 16 && type <= 23 ? 2 : 1)) return null;
  return bits.ue() === null ? null : bits.ue();
}

export interface FrameShape {
  types: number[];
  sliceType: number | null;
  sets: string[];
}
export function describeFrame(codec: NalCodec, frame: Uint8Array): FrameShape {
  const nals = split(frame);
  const slice = nals.find((nal) => isSlice(codec, nal));
  return {
    types: nals.map((nal) => typeOf(codec, nal)),
    sliceType: slice ? sliceType(codec, slice) : null,
    sets: layouts[codec].own(frame).map(hex),
  };
}

/** Тот же кадр без наборов параметров; их нет — тот же массив. */
export function withoutSets(codec: NalCodec, frame: Uint8Array): Uint8Array {
  const nals = split(frame);
  return nals.some((nal) => isSet(codec, nal)) ? joinNals(nals.filter((nal) => !isSet(codec, nal))) : frame;
}
/** Наборы кадра, заменённые на данные; своих нет — тот же массив. */
export function withSets(codec: NalCodec, frame: Uint8Array, sets: readonly Uint8Array[]): Uint8Array {
  const bare = withoutSets(codec, frame);
  if (bare === frame) return frame;
  const nals = split(bare);
  const at = nals.findIndex((nal) => isSlice(codec, nal));
  return joinNals([...nals.slice(0, at), ...sets, ...nals.slice(at)]);
}

/** Наборы картинки 320×180 — не той, что в петле: номера те же, размер другой. */
export const FOREIGN_SETS: Record<NalCodec, readonly Uint8Array[]> = {
  h264: ['6742c015a61105067e7c0440000003004000000f03c58b8460', '68c8420194b2'].map(unhex),
  h265: [
    '40010c01ffff01600000030090000003000003003c968090',
    '42010101600000030090000003000003003ca00a080b9f7965a924caf0168080000003008000000f04',
    '4401c172b46240',
  ].map(unhex),
};
