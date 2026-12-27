// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { singleNal, withoutSingleNal } from './sdp';

/**
 * Образцы: описания Chromium 153, Firefox 155 и LiveKit 1.14.1 сняты со своих соединений, Safari 13.1 и Firefox 79 (с
 * H.264) — общедоступные. Адреса, учётные строки и отпечатки заменены. В файлах строки кончаются LF, у движков — CRLF.
 */
const DIR = join(import.meta.dirname, 'samples');
const sample = (name: string) => readFileSync(join(DIR, `${name}.sdp`), 'utf8').replace(/\r?\n/g, '\r\n');
/** Каких строк не стало; остальные обязаны быть теми же и в том же порядке. */
function removed(before: string, after: string) {
  const [old, now] = [before, after].map((text) => text.split('\r\n')) as [string[], string[]];
  const gone: string[] = [];
  let at = 0;
  for (const line of old) {
    if (line === now[at]) at++;
    else if (line.startsWith('m=video')) at++;
    else gone.push(line);
  }
  expect(at).toBe(now.length);
  return gone;
}
const videoOf = (sdp: string) => /^m=video .*$/m.exec(sdp)![0].trimEnd();

describe('H.264 без нарезки на пакеты уходит из чужого описания', () => {
  it.each([
    [
      'chromium-offer',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 108 109 116 117 45 46 98 99 100 101 118 119 120',
      ['104', '107', '114', '115', '39', '40'],
    ],
    ['firefox-79-offer', 'm=video 9 UDP/TLS/RTP/SAVPF 120 121 126', ['97']],
    ['livekit-answer', 'm=video 9 UDP/TLS/RTP/SAVPF 96 98 35 108 45 46 109 36 99 97', ['114', '115']],
  ])('%s: ушли только его строки', (name, video, payloads) => {
    const before = sample(name);
    const after = withoutSingleNal(before);
    expect(videoOf(after)).toBe(video);
    const gone = removed(before, after);
    expect(
      [...new Set(gone.map((line) => /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) /.exec(line)![1]))].sort(),
    ).toEqual([...payloads].sort());
    for (const payload of payloads) expect(after).not.toMatch(new RegExp(`:${payload} `));
    expect(withoutSingleNal(after)).toBe(after);
  });

  it.each(['firefox-offer', 'safari-offer'])('%s: убирать нечего — описание то же', (name) => {
    expect(withoutSingleNal(sample(name))).toBe(sample(name));
  });

  it('образцы — все', () => {
    expect(readdirSync(DIR).sort()).toEqual(
      [
        'chromium-answer',
        'chromium-offer',
        'firefox-79-offer',
        'firefox-offer',
        'livekit-answer',
        'safari-offer',
      ].map((name) => `${name}.sdp`),
    );
    expect(videoOf(withoutSingleNal(sample('chromium-answer')))).not.toMatch(/ (104|114|39) /);
  });
});

it('лестница кодеков цела: AV1, H.265, VP9 и H.264 с нарезкой — все и в своём порядке', () => {
  const ladder = [
    ['45', 'AV1', 'level-idx=5;profile=0;tier=0'],
    ['49', 'H265', 'level-id=93;profile-id=1;tier-flag=0;tx-mode=SRST'],
    ['98', 'VP9', 'profile-id=0'],
    ['102', 'H264', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'],
    ['108', 'H264', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f'],
  ];
  const sdp = (rows: string[][]) =>
    [
      'v=0',
      `m=video 9 UDP/TLS/RTP/SAVPF ${rows.flatMap(([payload]) => [payload, `${+payload! + 1}`]).join(' ')}`,
      ...rows.flatMap(([payload, name, fmtp]) => [
        `a=rtpmap:${payload} ${name}/90000`,
        `a=rtcp-fb:${payload} nack pli`,
        `a=fmtp:${payload} ${fmtp}`,
        `a=rtpmap:${+payload! + 1} rtx/90000`,
        `a=fmtp:${+payload! + 1} apt=${payload}`,
      ]),
      'a=mid:0',
      '',
    ].join('\r\n');
  expect(withoutSingleNal(sdp(ladder))).toBe(sdp(ladder.slice(0, 4)));
});

describe('правило', () => {
  const ONE = 'a=fmtp:96 packetization-mode=1;profile-level-id=42e01f';
  const ZERO = 'a=fmtp:97 profile-level-id=42e01f;packetization-mode=0';
  const section = (payloads: string, ...lines: string[]) =>
    [`m=video 9 UDP/TLS/RTP/SAVPF ${payloads}`, ...lines, 'a=mid:0', ''].join('\r\n');
  const H264 = ['a=rtpmap:96 H264/90000', ONE, 'a=rtpmap:97 H264/90000', ZERO];

  it.each([
    ['режима в описании нет вовсе — значит, нулевой', 'a=fmtp:97 profile-level-id=42e01f'],
    ['строки параметров нет', 'a=other'],
    ['чередование', 'a=fmtp:97 packetization-mode=2'],
    ['похоже, но не режим 1', 'a=fmtp:97 packetization-mode=10; x-packetization-mode=1'],
    ['назван дважды и по-разному', 'a=fmtp:97 packetization-mode=1;packetization-mode=0'],
  ])('%s', (_, fmtp) => {
    const sdp = section('96 97', 'a=rtpmap:96 H264/90000', ONE, 'a=rtpmap:97 h264/90000', fmtp);
    expect(videoOf(withoutSingleNal(sdp))).toBe('m=video 9 UDP/TLS/RTP/SAVPF 96');
  });

  it.each([
    ['пробелы между параметрами', 'a=fmtp:97 profile-level-id=42e01f; packetization-mode=1'],
    ['режим последним', 'a=fmtp:97 a=b;packetization-mode=1'],
  ])('режим 1 узнаётся: %s', (_, fmtp) => {
    const sdp = section('96 97', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 H264/90000', fmtp);
    expect(withoutSingleNal(sdp)).toBe(sdp);
  });

  it('повторы уходят вместе с тем, что они повторяют; чужие — нет', () => {
    const rtx = (payload: number, apt: number) => [
      `a=rtpmap:${payload} rtx/90000`,
      `a=fmtp:${payload} apt=${apt}`,
    ];
    const sdp = section('96 98 97 99 9', ...H264, ...rtx(98, 96), ...rtx(99, 97), ...rtx(9, 971));
    const after = withoutSingleNal(sdp);
    expect(after).toBe(section('96 98 9', 'a=rtpmap:96 H264/90000', ONE, ...rtx(98, 96), ...rtx(9, 971)));
  });

  it.each(['rtx/90000', 'red/90000', 'ulpfec/90000', 'flexfec-03/90000', 'FlexFEC/90000'])(
    'кроме него в секции только %s — это не кодек, и секция остаётся как была',
    (name) => {
      const sdp = section('97 98', 'a=rtpmap:97 H264/90000', ZERO, `a=rtpmap:98 ${name}`);
      expect(withoutSingleNal(sdp)).toBe(sdp);
    },
  );
  it('кроме него в секции номер без имени — тоже не кодек', () => {
    const sdp = section('97 98', 'a=rtpmap:97 H264/90000', ZERO);
    expect(withoutSingleNal(sdp)).toBe(sdp);
  });

  it('у каждой секции свой счёт номеров, а звука правило не касается', () => {
    const only = section('97', 'a=rtpmap:97 H264/90000', ZERO);
    const both = section('97 96', ...H264);
    const sound =
      'm=audio 9 UDP/TLS/RTP/SAVPF 96 97\r\na=rtpmap:96 opus/48000/2\r\na=rtpmap:97 H264/90000\r\n';
    expect(withoutSingleNal(`v=0\r\n${only}${sound}${both}${sound}`)).toBe(
      `v=0\r\n${only}${sound}${section('96', 'a=rtpmap:96 H264/90000', ONE)}${sound}`,
    );
  });

  it('концы строк — чьи были: LF, вперемешку, без последнего', () => {
    const sdp =
      'v=0\nm=video 9 X 96 97\r\na=rtpmap:96 VP8/90000\na=rtpmap:97 H264/90000\r\na=rtcp-fb:97 nack\na=z';
    expect(withoutSingleNal(sdp)).toBe('v=0\nm=video 9 X 96\r\na=rtpmap:96 VP8/90000\na=z');
  });

  it.each<[string, string]>([
    ['пусто', ''],
    ['не описание', 'hello'],
    ['секция без номеров', 'm=video 9 X\r\na=rtpmap:97 H264/90000\r\n'],
    ['номер в секции — не число', section('96 97 x', ...H264)],
    ['номер в секции дважды', section('96 97 97', ...H264)],
    ['один номер назван двумя кодеками', section('96 97', ...H264, 'a=rtpmap:97 VP8/90000')],
    ['один номер назван дважды', section('96 97', 'a=rtpmap:97 VP8/90000', ...H264)],
    ['имя кодека не разобрать', section('96 97', 'a=rtpmap:97', ...H264)],
    ['параметры не разобрать', section('96 97', 'a=fmtp:x', ...H264)],
    ['слой ссылается на номера сам', section('96 97', ...H264, 'a=rid:q send pt=97')],
  ])('чего не понять, то не трогаем: %s', (_, sdp) => {
    expect(withoutSingleNal(sdp)).toBe(sdp);
  });

  it('параметры одного номера в двух строках — одни и те же параметры', () => {
    const sdp = section(
      '96 97',
      'a=rtpmap:96 VP8/90000',
      'a=rtpmap:97 H264/90000',
      'a=fmtp:97 packetization-mode=1',
      'a=fmtp:97 profile-level-id=42e01f',
    );
    expect(withoutSingleNal(sdp)).toBe(sdp);
  });
  it('повторы узнаются по имени: ссылка на номер у другого кодека его не уносит', () => {
    const own = ['a=rtpmap:98 x-own/90000', 'a=fmtp:98 apt=97'];
    expect(withoutSingleNal(section('96 97 98', ...H264, ...own))).toBe(
      section('96 98', 'a=rtpmap:96 H264/90000', ONE, ...own),
    );
  });
  it('строка секции кончается так же, как кончалась', () => {
    const sdp = section('96 97', ...H264).replaceAll('\r\n', '\n');
    expect(withoutSingleNal(sdp)).toMatch(/^m=video 9 UDP\/TLS\/RTP\/SAVPF 96\na=/);
  });

  it('номер, которого в секции нет, ничего в ней не решает', () => {
    const sdp = section('96', ...H264);
    expect(withoutSingleNal(sdp)).toBe(sdp);
  });
});

describe('кодек в работе', () => {
  it.each([
    ['video/H264', 'packetization-mode=1;profile-level-id=42e01f', false],
    ['video/H264', 'packetization-mode=0;profile-level-id=42e01f', true],
    ['video/h264', undefined, true],
    ['video/VP8', undefined, false],
    ['video/H265', 'level-id=93', false],
    [undefined, undefined, false],
  ])('%s %s — %s', (mimeType, fmtp, expected) => {
    expect(singleNal(mimeType, fmtp)).toBe(expected);
  });
});
