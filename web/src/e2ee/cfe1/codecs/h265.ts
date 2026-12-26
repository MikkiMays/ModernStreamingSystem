import { nalLayout, RbspReader } from './h26x';

const isIrap = (type: number) => type >= 16 && type <= 23;
const nalType = (header: number) => (header >> 1) & 0x3f;

/**
 * H.265: заголовок NAL — два байта. Открываются `first_slice_segment_in_pic_flag` (сборщик узнаёт по нему начало
 * кадра), у IRAP ещё `no_output_of_prior_pics_flag`, и номер PPS.
 */
export const h265 = nalLayout({
  type: nalType,
  isVcl: (type) => type < 32,
  isKey: isIrap,
  isParameterSet: (type) => type >= 32 && type <= 34,
  delimiter: 35,
  delimiterBytes: 3,
  head(slice) {
    const bits = new RbspReader(slice, 2);
    if (!bits.skip(isIrap(nalType(slice[0]!)) ? 2 : 1)) return null;
    const pps = bits.ue();
    return pps === null ? null : { covered: bits.covered, pps };
  },
});
