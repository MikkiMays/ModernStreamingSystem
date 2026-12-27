import { singleNal } from '../media/sdp';

export interface Case {
  name: string;
  codec: RTCRtpCodec;
  layers?: string;
}
/** Кодеки, которые браузер и отправляет, и принимает; чего нет — именами в `absent`. */
export function listCases(
  capabilities: { video: RTCRtpCodec[]; audio: RTCRtpCodec[] },
  layered: boolean,
): { video: Case[]; audio: Case[]; absent: string[]; singleNal: RTCRtpCodec | null } {
  const absent: string[] = [];
  const find = (list: RTCRtpCodec[], mime: string, fmtp: RegExp[] = []) =>
    list.find(
      ({ mimeType, sdpFmtpLine = '' }) =>
        mimeType.toLowerCase() === mime && fmtp.every((one) => one.test(sdpFmtpLine)),
    );
  const pick = (name: string, codec: RTCRtpCodec | undefined, layers?: string): Case[] => {
    if (codec) return [layers && layered ? { name, codec, layers } : { name, codec }];
    absent.push(name);
    return [];
  };
  const { video, audio } = capabilities;
  const baseline = /profile-level-id=42/i;
  const sliced = /packetization-mode=1/;
  const vp9 = find(video, 'video/vp9', [/^(?!.*profile-id=[1-9])/]);
  return {
    video: [
      ...pick('vp8', find(video, 'video/vp8')),
      ...pick('vp9', vp9, 'L1T3'),
      ...(layered ? pick('vp9-svc', vp9, 'L3T3_KEY') : []),
      ...pick('av1', find(video, 'video/av1'), 'L1T3'),
      ...pick('h264', find(video, 'video/h264', [sliced, baseline]) ?? find(video, 'video/h264', [sliced])),
      ...pick('h265', find(video, 'video/h265')),
    ],
    audio: [...pick('opus', find(audio, 'audio/opus')), ...pick('red', find(audio, 'audio/red'))],
    absent,
    singleNal: video.find(({ mimeType, sdpFmtpLine }) => singleNal(mimeType, sdpFmtpLine)) ?? null,
  };
}

const parameter = (fmtp: string | undefined, name: string) =>
  new RegExp(`(?:^|;)\\s*${name}=(\\w+)`, 'i').exec(fmtp ?? '')?.[1] ?? '0';
/** Какие из параметров делают кодек другим; не назван — `0` у обоих. */
const DEFINING: Record<string, string> = { 'video/h264': 'packetization-mode', 'video/vp9': 'profile-id' };
/**
 * Тот ли кодек в работе, который назван; `null` — неизвестно. `used` — слова движка, `seen` — кодек самих кадров, каким его
 * видел воркер. Нужны оба: избыточный звук (RED) движок называет тем, что у него внутри.
 */
export function sameCodec(
  wanted: RTCRtpCodec,
  used: Partial<RTCRtpCodec> | undefined,
  seen: string | null = null,
): boolean | null {
  if (!used?.mimeType) return null;
  const [mime, said] = [wanted.mimeType, used.mimeType].map((one) => one.toLowerCase()) as [string, string];
  if (seen && seen !== mime.split('/')[1]) return false;
  if (mime === 'audio/red' && said === 'audio/opus') return seen ? true : null;
  if (said !== mime) return false;
  const name = DEFINING[mime];
  return !name || parameter(wanted.sdpFmtpLine, name) === parameter(used.sdpFmtpLine, name);
}
