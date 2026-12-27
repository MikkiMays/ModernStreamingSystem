// @vitest-environment node
import { expect, it } from 'vitest';
import { listCases, sameCodec } from './cases';

const codec = (mimeType: string, sdpFmtpLine?: string) => ({ mimeType, clockRate: 90_000, sdpFmtpLine });
const h264 = (mode: number, profile: string) =>
  codec('video/H264', `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profile}`);
const chromium = {
  video: [
    codec('video/VP8'),
    codec('video/rtx'),
    h264(1, '4d001f'),
    h264(1, '42e01f'),
    h264(0, '42e01f'),
    codec('video/AV1', 'level-idx=5;profile=0;tier=0'),
    codec('video/VP9', 'profile-id=2'),
    codec('video/VP9', 'profile-id=0'),
  ],
  audio: [codec('audio/opus', 'minptime=10;useinbandfec=1'), codec('audio/red'), codec('audio/PCMU')],
};
const names = (list: { name: string }[]) => list.map(({ name }) => name);

it('каждый кодек — своим видом, а чего нет — названо', () => {
  const { video, audio, absent } = listCases(chromium, true);
  expect(names(video)).toEqual(['vp8', 'vp9', 'vp9-svc', 'av1', 'h264']);
  expect(names(audio)).toEqual(['opus', 'red']);
  expect(absent).toEqual(['h265']);
  expect(video.map(({ layers }) => layers)).toEqual([undefined, 'L1T3', 'L3T3_KEY', 'L1T3', undefined]);
});
it('H.264 — базовый профиль и свой способ пакетов; VP9 — восьмибитный', () => {
  const by = Object.fromEntries(
    listCases(chromium, true).video.map((one) => [one.name, one.codec.sdpFmtpLine]),
  );
  expect(by.h264).toMatch(/packetization-mode=1;profile-level-id=42e01f/);
  expect(by.vp9).toBe('profile-id=0');
  const { video } = listCases({ video: [h264(1, '640c1f')], audio: [] }, true);
  expect(video[0]!.codec.sdpFmtpLine).toMatch(/640c1f/);
});
it('движок без слоёв: ни `scalabilityMode`, ни второго VP9', () => {
  const { video } = listCases(chromium, false);
  expect(names(video)).not.toContain('vp9-svc');
  expect(video.every(({ layers }) => layers === undefined)).toBe(true);
});
it('нет ничего — всё названо отсутствующим', () => {
  const { video, audio, absent } = listCases({ video: [], audio: [] }, true);
  expect([...video, ...audio]).toEqual([]);
  expect(absent).toEqual(['vp8', 'vp9', 'vp9-svc', 'av1', 'h264', 'h265', 'opus', 'red']);
});

it('H.264 без нарезки на пакеты — отдельно: петли с ним нет', () => {
  expect(listCases(chromium, true).singleNal?.sdpFmtpLine).toMatch(/packetization-mode=0/);
  const silent = codec('video/H264', 'profile-level-id=42e01f');
  expect(listCases({ video: [h264(1, '42e01f'), silent], audio: [] }, true).singleNal).toBe(silent);
  expect(listCases({ video: [codec('video/VP8'), h264(1, '42e01f')], audio: [] }, true).singleNal).toBeNull();
});

it.each<[string, ReturnType<typeof codec>, Partial<ReturnType<typeof codec>>, boolean]>([
  ['имя — без оглядки на регистр', codec('video/VP8'), codec('video/vp8'), true],
  ['другое имя', codec('video/AV1'), codec('video/VP8'), false],
  ['простой звук — не избыточный', codec('audio/opus'), codec('audio/red', '111/111'), false],
  ['профиль VP9 другой', codec('video/VP9', 'profile-id=0'), codec('video/VP9', 'profile-id=2'), false],
  ['профиль VP9 не назван — нулевой', codec('video/VP9', 'profile-id=0'), codec('video/VP9'), true],
  ['H.264 без нарезки — не тот', h264(1, '42e01f'), h264(0, '42e01f'), false],
  ['уровень и прочее — не о кодеке', h264(1, '42e01f'), h264(1, '42e034'), true],
])('тот ли кодек: %s', (_, wanted, used, expected) => {
  expect(sameCodec(wanted, used)).toBe(expected);
});
it('избыточный звук движок называет тем, что внутри: говорят сами кадры', () => {
  const [red, opus] = [codec('audio/red', '111/111'), codec('audio/opus')];
  expect(sameCodec(red, opus, 'red')).toBe(true);
  expect(sameCodec(red, red, 'red')).toBe(true);
  expect(sameCodec(red, opus, 'opus')).toBe(false);
  expect(sameCodec(opus, opus, 'red')).toBe(false);
  // Кадров никто не видел — неизвестно.
  expect(sameCodec(red, opus, null)).toBeNull();
  expect(sameCodec(red, codec('audio/PCMU'), 'red')).toBe(false);
});
it('кодек не назван движком — неизвестно', () => {
  expect(sameCodec(codec('video/VP8'), undefined)).toBeNull();
});
