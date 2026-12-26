import { concat, equal, unhex } from './bytes';
import type { Codec } from './codecs/index';
import { joinNals } from './codecs/h26x';

/**
 * Кадры, которые livekit-server 1.14.1 вставляет сам (`pkg/sfu/downtrack.go`): тишина Opus — до секунды при выключении
 * микрофона, чёрный кадр — 0,2 с при закрытии видеодорожки (только VP8 и H.264). О шифровании он не знает, поэтому они
 * приходят открытыми.
 *
 * Узнаются ТОЛЬКО побайтным совпадением: правило «похоже на тишину» пропустило бы в декодер чужое содержимое. Точное
 * совпадение безопасно — содержание этих кадров постоянно и известно заранее.
 */

/** `OpusSilenceFrame`: три байта и нули до 80. */
export const OPUS_SILENCE = concat([unhex('f8fffe'), new Uint8Array(77)]);
/** `VP8KeyFrame8x8`. */
export const VP8_BLACK = unhex('1002009d012a080008000047088585888584880202000c0d6000feffab5080');
/** `H264KeyFrame2x2`: приходит одним пакетом STAP-A, сборщик отдаёт Annex B со стартовыми кодами по 4 байта. */
export const H264_BLACK = joinNals([
  unhex('6742c01f0fd91f888884000003000400000300c83c60c920'),
  unhex('6887cb83cb20'),
  unhex('6588840af2628000a7be'),
]);

const EXACT: Partial<Record<Codec, Uint8Array>> = {
  opus: OPUS_SILENCE,
  vp8: VP8_BLACK,
  h264: H264_BLACK,
};

/** Кадр самого сервера — байт в байт. У RED — единственный блок, и в нём та же тишина. */
export function isSfuFrame(codec: Codec, frame: Uint8Array): boolean {
  if (codec === 'red')
    return frame.length > 0 && (frame[0]! & 0x80) === 0 && equal(frame.subarray(1), OPUS_SILENCE);
  const known = EXACT[codec];
  return known !== undefined && equal(known, frame);
}
