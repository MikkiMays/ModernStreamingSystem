import { nalLayout, RbspReader } from './h26x';

/**
 * H.264: приёмник WebRTC читает из слайса `first_mb_in_slice`, `slice_type` и номер PPS до расшифровки и без них
 * выбрасывает пакет. Открываются ровно покрывающие их байты: у кодировщика Intel `slice_type` = 7 занимает семь бит, и
 * «заголовок и ещё один байт» оставили бы номер PPS в шифре.
 */
export const h264 = nalLayout({
  type: (header) => header & 0x1f,
  isVcl: (type) => type === 1 || type === 5,
  isKey: (type) => type === 5,
  isParameterSet: (type) => type === 7 || type === 8,
  delimiter: 9,
  delimiterBytes: 2,
  head(slice) {
    const bits = new RbspReader(slice, 1);
    if (bits.ue() === null || bits.ue() === null) return null;
    const pps = bits.ue();
    return pps === null ? null : { covered: bits.covered, pps };
  },
});
