import type { CodecLayout } from '../layout';
import { av1 } from './av1';
import { h264 } from './h264';
import { h265 } from './h265';
import { opus } from './opus';
import { vp8 } from './vp8';
import { vp9 } from './vp9';

export type Codec = 'opus' | 'red' | 'vp8' | 'vp9' | 'h264' | 'h265' | 'av1';

/** RED здесь нет: он не раскладка, а пачка единиц Opus (`frame.ts`). */
export const layouts = { opus, vp8, vp9, h264, h265, av1 } satisfies Record<
  Exclude<Codec, 'red'>,
  CodecLayout
>;
