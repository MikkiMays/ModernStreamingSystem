import { vi } from 'vitest';
import { concat, unhex, type Bytes } from '../cfe1/bytes';
import { annexB, h264Pps, h264Sps } from '../cfe1/testing';
import type { EncodedFrame } from './pipes';

/** Общее для тестов медиа-слоя. В сборку не попадает: импортируют его только тесты. */

export interface TestFrame extends EncodedFrame {
  id: number;
}
let ids = 0;

/** Кадр движка: своя копия байт и свой номер — по нему видно порядок. */
export function frame(
  mimeType: string | undefined,
  data: Uint8Array,
  meta: { ssrc?: number; stamp?: number; payloadType?: number } = {},
): TestFrame {
  return {
    id: ids++,
    data: data.slice().buffer as ArrayBuffer,
    getMetadata: () => ({
      mimeType,
      payloadType: meta.payloadType,
      synchronizationSource: meta.ssrc ?? 1,
      rtpTimestamp: meta.stamp ?? 0,
    }),
  };
}
export const bytesOf = (one: EncodedFrame) => new Uint8Array(one.data);

/** Содержимое, которое узнаётся: заполнено одним байтом. */
export const filling = (fill: number, length = 40): Bytes => new Uint8Array(length).fill(fill);
export const vp9Key = (fill = 1, length = 40) => concat([unhex('82'), filling(fill, length)]);
export const vp9Delta = (fill = 1, length = 40) => concat([unhex('86'), filling(fill, length)]);
/** Ключевой кадр H.264: с наборами параметров или без них. */
export const h264Key = (sets: boolean, fill = 7) =>
  annexB(...(sets ? [h264Sps(0), h264Pps(0, 0)] : []), concat([unhex('6588843a'), filling(fill)]));

/** Поддельные `setTimeout` и `performance.now`: идут вместе и только по команде. Шифр — настоящий. */
export const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Дать договориться всему, что уже начато: WebCrypto отвечает из других потоков, часы при этом стоят. */
export async function idle(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await crypto.subtle.digest('SHA-256', new Uint8Array(1));
    await turn();
  }
}
/** Дождаться условия, не двигая часов. */
export async function until(condition: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 20_000; i++) {
    if (condition()) return;
    await turn();
  }
  throw new Error(`timed out waiting for ${what}`);
}
