import { be32, concat, hex, unhex, type Bytes } from './bytes';
import { leb128, parseObus } from './codecs/av1';
import { layouts, type Codec } from './codecs/index';
import { joinNals } from './codecs/h26x';
import { encodePsets, PsetsMemory, type NalCodec, type ParameterSet } from './codecs/psets';
import { buildRed, parseRed } from './codecs/red';
import {
  aadFor,
  CODEC,
  deriveFrameKeys,
  KIND,
  nonceFor,
  seal,
  tagBytesOf,
  type FrameKeys,
  type Kind,
} from './core';
import type { Layout } from './layout';
import { H264_BLACK, OPUS_SILENCE, VP8_BLACK } from './sfu-frames';
import {
  annexB,
  filled,
  forge,
  h264Pps,
  h264Sps,
  MATERIAL,
  nalOf,
  nalsOf,
  obu,
  redPacket,
  sample,
  ue,
} from './testing';

/**
 * Эталонные векторы CFE1: список случаев и сборка (§8 спецификации). Единственный источник — этот файл; `vectors/*.json`
 * создаются из него командой `CFE1_WRITE_VECTORS=1 npx vitest run src/e2ee/cfe1/vectors.test.ts`. Всё детерминировано:
 * другая реализация обязана получить те же байты. В сборку не попадает: импортирует его только тест.
 *
 * Счётчик здесь задан вручную, поэтому кадр собирается низкоуровневой `seal`, а не `FrameSealer`: тест сверяет, что оба
 * пути дают одно и то же.
 */

interface Earlier {
  input: string;
  counter: number;
  stream?: number;
  rtpTimestamp?: number;
  /** Кадр наружу не ушёл, и счётчик на него не истрачен, но память наборов он наполнил. */
  unsent?: true;
}

/** Кадр отправителя. `before` — кадры, бывшие раньше: они наполняют память наборов H.26x и память RED. */
export interface FrameVector extends Omit<Earlier, 'unsent'> {
  name: string;
  codec: Codec;
  kind: Kind;
  material: string;
  generation: number;
  tagBytes: number;
  before?: Earlier[];
  nonce?: string;
  aad?: string;
  /** H.26x: начало закрытой части — наборы параметров, которые получит декодер. */
  psets?: string;
  /** RED: единицы пакета по порядку блоков. */
  units?: { counter: number; nonce: string; aad: string; plain: string }[];
  /** На проводе. `null` — кадр не разобран, наружу не идёт ничего. */
  output: string | null;
  reason?: 'malformed';
  /** Что приёмник отдаёт декодеру. */
  opened?: string;
}

/** Кадр, который приёмник обязан отвергнуть. `codec` и `kind` — как их назвал сервер. */
export interface RefusalVector {
  name: string;
  codec: Codec;
  kind: Kind;
  tagBytes: number;
  keys: { material: string; generation: number }[];
  wire: string;
  reason: string;
}

/** Кадр, который медиасервер вставляет сам и который проходит открытым (§6.4). */
export interface StubVector {
  name: string;
  codec: Codec;
  frame: string;
}

/** Последовательность действий с одним шифратором или расшифровщиком. */
export interface BehaviourVector {
  name: string;
  codec?: Codec;
  kind: Kind;
  /** Режим порядка кадров, в котором вектор верен (§6.7). */
  order: 'count' | 'enforce';
  steps: Step[];
  /** События ключей приёма по порядку. */
  events: string[];
}
type Step =
  /** `result` — ключ не поставлен, и почему. */
  | { do: 'install'; generation: number; material: string; result?: 'oldest' | 'retired' }
  | { do: 'remove'; generation: number }
  | { do: 'silence'; generation: number; silent: boolean }
  | { do: 'open'; wire: string; rtpTimestamp?: number; outcome: string; opened?: string }
  | { do: 'activate'; generation: number; material: string; result: 'active' | 'stale-key' }
  | { do: 'take'; generation: number; counter: number }
  /** Перевести часы, общие для пределов и сроков, мс; начинаются с нуля. */
  | { do: 'clock'; at: number }
  /** `at: null` — миг, который не число: предел действует сразу. */
  | { do: 'limit'; upTo: number; at: number | null }
  /** Единица просит пару и ждёт. */
  | { do: 'queue' }
  /** Ждавшая дольше всех получила пару. */
  | { do: 'served'; generation: number; counter: number }
  /** Единица, чей срок уже вышел, просит пару и не получает: `key-expired`. */
  | { do: 'expired' };

/** Второй материал — там, где отправитель сменил поколение. */
const NEXT_MATERIAL = MATERIAL.toReversed();
const fill = (length: number, seed = 1) => Uint8Array.from({ length }, (_, i) => (i * 37 + seed * 11) & 255);

/** Кадры OpenH264 из Edge 159 — снимок страницы-петли ревью формата: ключевой 320×180 и дельта за ним. */
const OPENH264_KEY = unhex(
  '000000016742c0158c68141979e6e021a020f08846a00000000168ce3c800000000165b8000408e231400041563800198e000209d27fe1ff8238a01f344000100000b0c60247a9f9fff8091d8911ed41153cf3ff876930c600199abeaefffffffe04639086bfdfe957e9a3c9c9c9c9c9c9c9c9c9c9c9c9ff87fe08e280008027880007802c40001026000100b88ef27f1e7f7fe0c57bc37d695b1c13cc9b6b8efb35cdf99080006800abc0f314b0f1925f85d4035b5309b08551bc3754de3aac6c038f73b13f7facecf8cb9f5bfebb86c95ee1dd7d6df00ed9f7c1071c1d7fd115bb48635d801c23ba2e9829ae8fcbb2a50968357b39b1d77dd68f6bc7e33bffffd72a637cf37e2a81943f03c6496a9f7bf660130cba8058e87b75374dbc68348e4f8f186b75d9f07856c071a8c6bd3d35fdb7f4ed5953276e7e06bf53b00fc43f636009bbeb3efd3d837f923c5722677b373918e371f93f655f2053f5d6edef8011165fa442619eebaebaebaebaebaebaffcc3fe0b3808a6826d9e1161902009c1ce81d21cbf038223e5f3aead6ba5a5aeba5a5a5a5a5a5a5a5a5a5a5a5ae9ebaebae9ebaebaebaebaebaebaeba7aebaffff8860ba004201b2e109960fd83d993180708488f8abe203a2d6651da6bffe380760b7001dd158d51147dcb401a1123783b7e04d8b07d74f5d75d75d75d75d75d3d75d714f5fad4ceb514f56565fe969ebaebaebaebaebaeba7aebaff0fea1c17400a99b422662ee83f8b5056d74eb1f967558c70fc43f82dc007665e257451f7f900d0a706ddcd7cbd3d3d75d75d75d75d75d74f5d75df4b4b5d3d75d75d75d75d75d74f5d75d75d75d75d75d75d75d75d75d3d75fffc7e0b781e10fec400026190817581d040f2c3a081e5e0c4296510a5b5fff1e160aa10094840a9f81d040f2fc18852f5d75d75d75d75d75d75d7ffff160bb81c1050af610910c04781e31a5f1274eb8f6b36580c7d6bffffb08e7ae96969696969696969696969697f00ffd823cf92ceabfb55f1fff82be2838800068000405d0d0a070408641c10219edb7b5ff00ff40aa1000477121091941c080a6783a08ce75e56b6b6b6b6b6b6b6b6b6b6b6b6be3c03fd02a8401298e15ae0e400ccf10099dadae',
);
const OPENH264_DELTA = unhex(
  '0000000161e0007e408ef827aaaaaaaab30ea8091eb7e7ffe0123bc485f4822a79efff876939bff8e140b78c7a64463ffd3585dc6f1c81bbdbf1a513e27c4f89f13e27c4f89f13e27c4f89feaf2757bb826855ba053bb5dc8d8a281227f9845646693be3611bcc91e90f48f669b6f71fff16feceb9d73ae75ceb9d73ae75ceb9d73afd5feac7d58c5e2fd885c42e21711e77cfe7f3f9fcfe7f3f9fcfe7f3f885c42e2173de7f3f9fcfe77cfe7f3f9fcfe7f3f9fcfe7f3f9fcfe7f3df0ec1261334de00f6b4c59499dd573f704902bf06eac380c8837cef9df3f9fcfe7f3f9fcfe7f3f9fcfe7f3f9fcf79bed0ff60abacac4ac4cc4cc61ae3dc2d412c62e545c9df3be2c9d677cfe7f3f9fcfe7f3f9fcfe7f3f9fcfe7f3fc3b0a5555407b5a60ca4980f6b4c529262aaaaa1334340a4cf61c5fff669379349b8f23bfdb6f0ec1640e03220c380c88355550bbc0dd0e57b3be77cfe7f3f9fcfe7f3f9fcfe7f3f9fcfe7f3f88f3ae23cef9df3f9fcfe7f3f9fcfe7f3f9fcfe7f3f9fcfe7f3f9df3be77cfe7f3f9fcfe7f3f9fcfe7f3f9fcfe7fe32aaaaaaaaabaaf082b9d3b0985fe14aaaaaaaaaaf555fe77cef9df3f9fcfe7f3f9fcfe7f3f9fcffc295555555555555555fe10577fe8241442d085f827aaaaaaaacb3f9df3be7f3f9fcfe7f3f9fcfe7f3f9fc5bd2e31fd885a108909c',
);

/** Настоящие кадры libx264 и libx265 — из образцов (`codecs/h26x-fixtures.json`). */
const x264 = sample('h264-main-320x180').frames.map((frame) => frame.data);
const x264Id5 = sample('h264-high-642x362-id5').frames.map((frame) => frame.data);
const x264Once = sample('h264-sets-once').frames.map((frame) => frame.data);
const x264Aud = sample('h264-aud').frames.map((frame) => frame.data);
const x265 = sample('h265-sets-every-frame').frames.map((frame) => frame.data);
/** Ключевой кадр x264 разобран на части: SPS, PPS и слайс. */
const [SPS, PPS, IDR] = nalsOf(x264[10]!) as [Bytes, Bytes, Bytes];
const X264_KEY = x264[10]!;
const X264_KEY_BARE = x264Once[10]!;
const X264_DELTA_WITH_PPS = annexB(PPS, ...nalsOf(x264[2]!));
const ID5_KEY = x264Id5[10]!;
const ID5_KEY_BARE = annexB(nalsOf(ID5_KEY).at(-1)!);
const [, SPS_265, PPS_265, IDR_265] = nalsOf(x265[10]!) as [Bytes, Bytes, Bytes, Bytes];
const TRAIL_265 = nalsOf(x265[1]!).at(-1)!;
const DELTA_264 = nalsOf(x264[1]!).at(-1)!;
/** Тот же слайс, названный CRA (тип 21): заголовок у всех IRAP устроен одинаково, а дальше — шифр. */
const CRA_265 = concat([unhex('2a'), IDR_265.subarray(1)]);
const SEQUENCE = unhex('000000024cffff9b5f');

interface Case {
  name: string;
  codec: Codec;
  counter: number;
  input: Uint8Array;
  kind?: Kind;
  generation?: number;
  stream?: number;
  rtpTimestamp?: number;
  before?: {
    input: Uint8Array;
    counter: number;
    stream?: number;
    rtpTimestamp?: number;
    unsent?: true;
  }[];
}
/** Кадр, ушедший до этого: у одного потока `stream` не называется. */
const sent = (counter: number, input: Uint8Array, stream?: number) => ({ input, counter, stream });

/**
 * Слайсы, чей `head` кончается нулями. Номер PPS кончается нулевыми битами, если на единицу больше него — степень
 * двойки; у двух нулевых байт он больше разрешённых стандартом, но формату это безразлично: поле лишь читается до конца.
 *
 * Счётчик подобран: единица начинается с байтов, которые вместе с концом `head` дали бы стартовый код. Начало гаммы у
 * счётчиков 57 и 165 — `00 b8` и `00 79` (следующий байт входа делает из второго `01`), у 68 и 109 — `01`. Кто нулей в
 * конце `head` не считает, байта эмуляции здесь не поставит.
 */
const zeroTail = (header: string, bits: string, next: number) =>
  annexB(concat([nalOf(header, bits + next.toString(2).padStart(8, '0')), fill(24, 12)]));
const H264_TAIL = {
  one: zeroTail('41', ue(0) + ue(5) + ue(255) + '0', 0xb9),
  two: zeroTail('41', ue(0) + ue(5) + ue(2 ** 15 - 1) + '000', 0x5a),
};
const H265_TAIL = {
  one: zeroTail('0201', '1' + ue(63) + '00', 0x78),
  two: zeroTail('0201', '1' + ue(2 ** 14 - 1) + '00', 0x5a),
};
/** Кадры AV1 из множества OBU: по байту нагрузки в каждом. */
const manyObus = (count: number) => concat(Array.from({ length: count }, (_, i) => obu(4, fill(1, i))));
/** Кадр, перед которым стоят `count` стартовых кодов с пустыми NAL: на проводе и в выходе от них ничего не остаётся. */
const flooded = (count: number, frame: Uint8Array) => concat([filled(unhex('000001'), 3 * count), frame]);
const PICTURE = obu(6, concat([unhex('10'), fill(24)]));

const CASES: Record<string, Case[]> = {
  opus: [
    {
      name: 'opus',
      codec: 'opus',
      kind: KIND.microphone,
      counter: 0,
      input: concat([unhex('78'), fill(20)]),
    },
    {
      name: 'opus-g256-kid-00',
      codec: 'opus',
      kind: KIND.screenAudio,
      generation: 256,
      counter: 0x01020304,
      input: concat([unhex('fc'), fill(20)]),
    },
    {
      name: 'opus-last-counter',
      codec: 'opus',
      kind: KIND.microphone,
      generation: 0xfffffffe,
      counter: 0xffffffff,
      input: fill(3, 5),
    },
  ],
  red: [
    {
      name: 'red-first',
      codec: 'red',
      kind: KIND.microphone,
      counter: 7,
      rtpTimestamp: 960,
      input: redPacket([fill(10, 1)]),
    },
    {
      name: 'red-repeat-from-memory',
      codec: 'red',
      kind: KIND.microphone,
      counter: 9,
      rtpTimestamp: 2880,
      before: [
        { input: redPacket([fill(10, 1)]), counter: 7, rtpTimestamp: 960 },
        { input: redPacket([fill(10, 1), fill(12, 2)]), counter: 8, rtpTimestamp: 1920 },
      ],
      input: redPacket([fill(10, 1), fill(12, 2), fill(11, 3)]),
    },
    {
      name: 'red-memory-miss',
      codec: 'red',
      kind: KIND.microphone,
      counter: 7,
      rtpTimestamp: 1920,
      input: redPacket([fill(10, 1), fill(12, 2)]),
    },
  ],
  vp8: [
    { name: 'vp8-key', codec: 'vp8', counter: 1, input: concat([unhex('1002009d012a80026801'), fill(24)]) },
    { name: 'vp8-delta', codec: 'vp8', counter: 2, input: concat([unhex('31'), fill(24)]) },
    { name: 'vp8-key-shorter-than-10', codec: 'vp8', counter: 3, input: unhex('1002009d012a800268') },
  ],
  vp9: [
    {
      name: 'vp9',
      codec: 'vp9',
      kind: KIND.screen,
      generation: 0xfffefd,
      counter: 3,
      input: concat([unhex('82'), fill(24)]),
    },
    { name: 'vp9-show-existing-frame', codec: 'vp9', counter: 4, input: unhex('88') },
    // Профиль 3: перед `show_existing_frame` стоит запасной бит. Что кадр ключевой, видно по вектору поведения.
    { name: 'vp9-profile-3-key', codec: 'vp9', counter: 5, input: concat([unhex('b1'), fill(24)]) },
  ],
  h264: [
    { name: 'h264-key-own-sets', codec: 'h264', counter: 4, input: OPENH264_KEY },
    {
      name: 'h264-key-sets-from-memory',
      codec: 'h264',
      counter: 10,
      before: [sent(0, X264_KEY)],
      input: X264_KEY_BARE,
    },
    {
      name: 'h264-key-new-ids-replace-memory',
      codec: 'h264',
      counter: 11,
      before: [sent(0, X264_KEY)],
      input: ID5_KEY,
    },
    {
      name: 'h264-key-slice-pps-not-in-memory',
      codec: 'h264',
      counter: 12,
      before: [sent(0, ID5_KEY)],
      input: X264_KEY_BARE,
    },
    {
      name: 'h264-key-own-pps-only',
      codec: 'h264',
      counter: 13,
      before: [sent(0, X264_KEY)],
      input: annexB(PPS, IDR),
    },
    { name: 'h264-delta', codec: 'h264', counter: 5, input: OPENH264_DELTA },
    {
      name: 'h264-delta-with-pps',
      codec: 'h264',
      counter: 14,
      before: [sent(0, X264_KEY)],
      input: X264_DELTA_WITH_PPS,
    },
    {
      name: 'h264-key-after-delta-with-pps',
      codec: 'h264',
      counter: 15,
      before: [sent(0, X264_KEY), sent(14, X264_DELTA_WITH_PPS)],
      input: X264_KEY_BARE,
    },
    { name: 'h264-key-empty-memory', codec: 'h264', counter: 0, input: X264_KEY_BARE },
    {
      name: 'h264-two-streams-first',
      codec: 'h264',
      counter: 2,
      stream: 1,
      before: [sent(0, X264_KEY, 1), sent(1, ID5_KEY, 2)],
      input: X264_KEY_BARE,
    },
    {
      name: 'h264-two-streams-second',
      codec: 'h264',
      counter: 3,
      stream: 2,
      before: [sent(0, X264_KEY, 1), sent(1, ID5_KEY, 2), sent(2, X264_KEY_BARE, 1)],
      input: ID5_KEY_BARE,
    },
    {
      name: 'h264-pps-255-sps-31',
      codec: 'h264',
      counter: 16,
      input: annexB(h264Sps(31), h264Pps(255, 31), concat([nalOf('65', ue(0) + ue(2) + ue(255)), fill(24)])),
    },
    {
      name: 'h264-slice-type-7',
      codec: 'h264',
      counter: 17,
      input: annexB(h264Sps(0), h264Pps(0, 0), concat([unhex('658884'), fill(24)])),
    },
    {
      name: 'h264-delta-3byte-startcodes-two-slices-counter-0',
      codec: 'h264',
      counter: 0,
      input: concat([x264[2]!, x264[4]!].flatMap((frame) => [unhex('000001'), ...nalsOf(frame)])),
    },
    { name: 'h264-key-sei-before-slice', codec: 'h264', counter: 18, input: x264[0]! },
    { name: 'h264-key-delimiter-first', codec: 'h264', counter: 19, input: x264Aud[10]! },
    {
      name: 'h264-key-delimiter-too-long',
      codec: 'h264',
      counter: 20,
      input: annexB(concat([unhex('0910'), fill(20, 13)]), SPS, PPS, IDR),
    },
    { name: 'h264-head-ends-with-one-zero', codec: 'h264', counter: 57, input: H264_TAIL.one },
    { name: 'h264-head-ends-with-two-zeros', codec: 'h264', counter: 68, input: H264_TAIL.two },
    { name: 'h264-sets-only', codec: 'h264', counter: 21, input: annexB(SPS, PPS) },
    {
      name: 'h264-key-after-sets-only',
      codec: 'h264',
      counter: 21,
      before: [{ input: annexB(SPS, PPS), counter: 0, unsent: true }],
      input: X264_KEY_BARE,
    },
    {
      name: 'h264-key-empty-nal-before-slice',
      codec: 'h264',
      counter: 22,
      input: concat([annexB(SPS, PPS), unhex('000001'), annexB(IDR)]),
    },
    // Пустые NAL стоят до слайса: предел — на число кодов, а не на то, что за ними.
    { name: 'h264-4096-start-codes', codec: 'h264', counter: 24, input: flooded(4095, annexB(DELTA_264)) },
    { name: 'h264-4097-start-codes', codec: 'h264', counter: 25, input: flooded(4096, annexB(DELTA_264)) },
    {
      name: 'h264-bytes-before-start-code',
      codec: 'h264',
      counter: 23,
      input: concat([unhex('01'), X264_KEY]),
    },
  ],
  h265: [
    { name: 'h265-idr-own-sets', codec: 'h265', counter: 5, input: x265[10]! },
    {
      name: 'h265-idr-memory-without-vps',
      codec: 'h265',
      counter: 6,
      before: [sent(0, annexB(SPS_265, PPS_265, TRAIL_265))],
      input: annexB(IDR_265),
    },
    { name: 'h265-cra', codec: 'h265', counter: 7, before: [sent(0, x265[10]!)], input: annexB(CRA_265) },
    { name: 'h265-trail', codec: 'h265', kind: KIND.screen, counter: 256, input: annexB(TRAIL_265) },
    {
      name: 'h265-idr-delimiter-too-long',
      codec: 'h265',
      counter: 8,
      input: concat([annexB(concat([unhex('460150'), fill(20, 13)])), x265[10]!]),
    },
    {
      name: 'h265-idr-empty-nal-before-slice',
      codec: 'h265',
      counter: 9,
      input: concat([
        unhex('000001'),
        annexB(...nalsOf(x265[10]!).slice(0, 3)),
        unhex('000001'),
        annexB(IDR_265),
      ]),
    },
    { name: 'h265-4096-start-codes', codec: 'h265', counter: 10, input: flooded(4095, annexB(TRAIL_265)) },
    { name: 'h265-4097-start-codes', codec: 'h265', counter: 11, input: flooded(4096, annexB(TRAIL_265)) },
    { name: 'h265-head-ends-with-one-zero', codec: 'h265', counter: 165, input: H265_TAIL.one },
    { name: 'h265-head-ends-with-two-zeros', codec: 'h265', counter: 109, input: H265_TAIL.two },
  ],
  av1: [
    {
      name: 'av1-key-dropped-obu-2-unsized-obu',
      codec: 'av1',
      counter: 6,
      input: concat([
        obu(2, unhex('')),
        obu(1, SEQUENCE),
        obu(6, concat([unhex('10'), fill(24)]), { size: false }),
      ]),
    },
    {
      name: 'av1-extension-leb128-127-to-128',
      codec: 'av1',
      kind: KIND.screen,
      counter: 8,
      input: obu(6, concat([unhex('30'), fill(106)]), { ext: 0x28 }),
    },
    {
      name: 'av1-header-and-tiles',
      codec: 'av1',
      counter: 9,
      input: concat([
        obu(3, concat([unhex('30'), fill(6)]), { ext: 0 }),
        obu(4, fill(20, 3), { ext: 0 }),
        obu(4, fill(5, 4), { ext: 0 }),
      ]),
    },
    {
      name: 'av1-sequence-header-1024',
      codec: 'av1',
      counter: 10,
      input: concat([obu(1, fill(1024, 5)), PICTURE]),
    },
    { name: 'av1-256-obus', codec: 'av1', counter: 11, input: manyObus(256) },
    {
      name: 'av1-sequence-header-without-size',
      codec: 'av1',
      counter: 12,
      input: concat([obu(2, unhex('')), obu(1, concat([SEQUENCE, PICTURE]), { size: false })]),
    },
    {
      // Предел — на сумму по кадру: каждый из двух заголовков в него укладывается.
      name: 'av1-sequence-headers-1025',
      codec: 'av1',
      counter: 12,
      input: concat([obu(1, fill(1000, 5)), obu(1, fill(25, 6)), PICTURE]),
    },
    {
      // Выбрасываемый OBU считается: без него их было бы 256.
      name: 'av1-257-obus',
      codec: 'av1',
      counter: 12,
      input: concat([obu(2, unhex('')), manyObus(256)]),
    },
    {
      name: 'av1-forbidden-bit',
      codec: 'av1',
      counter: 12,
      input: concat([obu(1, SEQUENCE), unhex('b2'), PICTURE.subarray(1)]),
    },
    { name: 'av1-only-dropped-obu', codec: 'av1', counter: 12, input: obu(2, unhex('')) },
  ],
};

const isNal = (codec: Codec): codec is NalCodec => codec === 'h264' || codec === 'h265';

/** Кадр, разложенный под шифр: на проводе `before` стоит перед тем, что соберёт раскладка. */
interface Split {
  layout: Layout;
  plain: Uint8Array;
  before: Uint8Array;
  sets: ParameterSet[];
}

/** Разложить кадр видео или Opus с учётом памяти наборов. `null` — не разобран. */
function split(codec: Exclude<Codec, 'red'>, input: Uint8Array, memory: PsetsMemory): Split | null {
  if (!isNal(codec)) {
    const layout = layouts[codec].plain(input, 0);
    return layout && { layout, plain: layout.body, before: unhex(''), sets: [] };
  }
  const layout = layouts[codec].plain(input, 0);
  if (!layout) {
    memory.keep(layouts[codec].own(input));
    return null;
  }
  const sets = memory.next(codec, layout.key, layout.own, layout.slicePps);
  if (!sets) return null;
  const before = joinNals(layout.delimiter ? [layout.delimiter, ...sets] : sets);
  return { layout, plain: concat([encodePsets(sets)!, layout.body]), before, sets };
}

async function frameVector(one: Case): Promise<FrameVector> {
  const { name, codec, counter, input, stream, rtpTimestamp } = one;
  const kind = one.kind ?? KIND.camera;
  const generation = one.generation ?? 1;
  const tagBytes = tagBytesOf(kind);
  const keys = await deriveFrameKeys(MATERIAL, generation);
  const vector: FrameVector = {
    name,
    codec,
    kind,
    material: hex(MATERIAL),
    generation,
    counter,
    tagBytes,
    stream,
    rtpTimestamp,
    before: one.before?.map((frame) => ({ ...frame, input: hex(frame.input) })),
    input: hex(input),
    output: null,
  };
  if (codec === 'red') return redVector(vector, one, keys);

  const memories = new Map<number | undefined, PsetsMemory>();
  const memory = (id: number | undefined) => memories.get(id) ?? memories.set(id, new PsetsMemory()).get(id)!;
  for (const earlier of one.before ?? []) split(codec, earlier.input, memory(earlier.stream));
  const parts = split(codec, input, memory(stream));
  if (!parts) return { ...vector, reason: 'malformed' };
  const { layout, plain, before, sets } = parts;
  const unit = await seal(keys, counter, kind, CODEC[codec], layout.aad, plain);
  const opened = concat([joinNals(sets), layoutOut(codec, layout, input)]);
  return {
    ...vector,
    nonce: hex(nonceFor(keys.salt, counter)),
    aad: hex(aadFor(kind, CODEC[codec], generation, counter, layout.aad)),
    ...(isNal(codec) ? { psets: hex(encodePsets(sets)!) } : {}),
    output: hex(concat([before, layout.join(unit)])),
    opened: hex(opened),
  };
}

/** Кадр, как его получит декодер, без наборов H.26x: собран из входа, а не расшифровкой. */
function layoutOut(codec: Exclude<Codec, 'red'>, layout: Layout, input: Uint8Array): Uint8Array {
  // У H.26x `join` раскладки отправителя экранирует единицу; исходный слайс экранировать не нужно.
  if (isNal(codec)) return concat([joinNals([layout.aad]), layout.body]);
  return codec === 'av1' ? layout.join(layout.body) : input;
}

async function redVector(vector: FrameVector, one: Case, keys: FrameKeys): Promise<FrameVector> {
  const { kind, generation } = vector;
  const frames = [...(one.before ?? []), one];
  /** Последний блок пакета — свежий кадр; прежние пакеты случая известны, и блок памяти — единица такого кадра. */
  const primaryOf = (packet: Uint8Array) => parseRed(packet)!.at(-1)!;
  const memory = new Map<number, { counter: number; plain: Uint8Array; unit: Bytes }>();
  for (const { input, counter, rtpTimestamp } of frames) {
    const plain = primaryOf(input).data;
    const unit = await seal(keys, counter, kind, CODEC.opus, unhex(''), plain);
    memory.set(rtpTimestamp!, { counter, plain, unit });
  }
  const kept = parseRed(one.input)!.flatMap((block) => {
    const saved = memory.get(one.rtpTimestamp! - block.offset);
    return saved ? [{ block, saved }] : [];
  });
  return {
    ...vector,
    units: kept.map(({ saved: { counter, plain } }) => ({
      counter,
      nonce: hex(nonceFor(keys.salt, counter)),
      aad: hex(aadFor(kind, CODEC.opus, generation, counter, unhex(''))),
      plain: hex(plain),
    })),
    output: hex(buildRed(kept.map(({ block, saved }) => ({ ...block, data: saved.unit })))),
    opened: hex(buildRed(kept.map(({ block, saved }) => ({ ...block, data: saved.plain })))),
  };
}

/** Готовый положительный вектор по имени: отказ и поведение проверяются на его байтах. */
type Lookup = (name: string) => FrameVector & { output: string };

/** Сдвинуть границу между OBU `at` и следующим на байт: склейка нагрузок и метка — прежние. */
function moveObuBoundary(wire: Uint8Array, at: number): Bytes {
  const obus = parseObus(wire)!;
  const joined = concat([obus[at]!.payload, obus[at + 1]!.payload]);
  const cut = obus[at]!.payload.length - 1;
  const payloads = obus.map((one, i) =>
    i === at ? joined.subarray(0, cut) : i === at + 1 ? joined.subarray(cut) : one.payload,
  );
  return concat(obus.flatMap(({ header }, i) => [header, leb128(payloads[i]!.length), payloads[i]!]));
}

/**
 * Кадр AV1, какого отправитель не выпустит: два заголовка последовательности, открытая нагрузка — 1025 байт. Собран
 * руками и зашифрован настоящим ключом: отказ в нём — именно о пределе.
 */
async function longSequence(keys: FrameKeys, counter: number): Promise<Bytes> {
  const [first, second, picture] = [fill(1000, 5), fill(25, 6), fill(30, 7)];
  const open = concat([
    ...[unhex('0a'), be32(1000), first],
    ...[unhex('0a'), be32(25), second],
    ...[unhex('32'), be32(30), picture.subarray(0, 1)],
  ]);
  const unit = await seal(keys, counter, KIND.camera, CODEC.av1, open, picture.subarray(1));
  return concat([obu(1, first), obu(1, second), obu(6, concat([picture.subarray(0, 1), unit]))]);
}

const flip = (wire: Uint8Array, at: number) => wire.map((byte, i) => (i === at ? byte ^ 1 : byte));

async function refusals(find: Lookup): Promise<RefusalVector[]> {
  const keys = await deriveFrameKeys(MATERIAL, 1);
  const made = (name: string) => unhex(find(name).output);
  const refuse = (
    name: string,
    codec: Codec,
    reason: string,
    wire: Uint8Array,
    options: { kind?: Kind; generation?: number } = {},
  ): RefusalVector => {
    const { kind = KIND.camera, generation = 1 } = options;
    return {
      name,
      codec,
      kind,
      tagBytes: tagBytesOf(kind),
      keys: [{ material: hex(MATERIAL), generation }],
      wire: hex(wire),
      reason,
    };
  };
  const psets = (counter: number, codec: NalCodec, frame: Uint8Array, start: Uint8Array) =>
    forge(keys, counter, codec, frame, start);
  const x264Delta = x264[1]!;
  const vp8 = made('vp8-key');
  // Хвост со счётчиком 0 отправитель экранирует: `… 00 00 03 01 80`. Без байта эмуляции остаётся стартовый код.
  const escaped = made('h264-delta-3byte-startcodes-two-slices-counter-0');
  /** Отказы звука: метка у него короче, и проверить её обязаны целиком. */
  const audio = (track: string, name: string, kind: Kind, foreign: Kind, generation: number) => {
    const wire = made(name);
    const tag = wire.length - 5 - tagBytesOf(kind);
    const one = (title: string, bad: Uint8Array, as = kind) =>
      refuse(`refuse-${track}-${title}`, 'opus', 'auth', bad, { kind: as, generation });
    return [
      one('foreign-kind', wire, foreign),
      one('counter-changed', flip(wire, wire.length - 2)),
      one('tag-first-byte-changed', flip(wire, tag)),
      one('tag-last-byte-changed', flip(wire, tag + tagBytesOf(kind) - 1)),
    ];
  };
  return [
    refuse('refuse-foreign-kind', 'vp8', 'auth', vp8, { kind: KIND.screen }),
    // У дельты VP8 и кадра VP9 открыт один первый байт: разница только в номере кодека.
    refuse('refuse-foreign-codec', 'vp9', 'auth', made('vp8-delta')),
    // Тот же материал и тот же номер ключа — младший байт поколения; само поколение другое.
    refuse('refuse-foreign-generation', 'vp8', 'auth', vp8, { generation: 257 }),
    refuse('refuse-counter-changed', 'vp8', 'auth', flip(vp8, vp8.length - 2)),
    refuse('refuse-open-byte-changed', 'vp8', 'auth', flip(vp8, 6)),
    refuse('refuse-obu-boundary-moved', 'av1', 'auth', moveObuBoundary(made('av1-header-and-tiles'), 1)),
    refuse('refuse-h264-key-n0', 'h264', 'malformed', await psets(30, 'h264', X264_KEY, unhex('00'))),
    refuse('refuse-h265-key-n0', 'h265', 'malformed', await psets(31, 'h265', x265[10]!, unhex('00'))),
    refuse(
      'refuse-h264-key-psets-without-sps',
      'h264',
      'malformed',
      await psets(32, 'h264', X264_KEY, encodePsets([PPS])!),
    ),
    refuse(
      'refuse-h265-key-psets-without-vps',
      'h265',
      'malformed',
      await psets(33, 'h265', x265[10]!, encodePsets([SPS_265, PPS_265])!),
    ),
    // Дельте наборы не обязательны: отказ здесь — именно о типе NAL и об обрыве.
    refuse(
      'refuse-psets-foreign-nal',
      'h264',
      'malformed',
      await psets(34, 'h264', x264Delta, encodePsets([SEI])!),
    ),
    refuse(
      'refuse-psets-truncated',
      'h264',
      'malformed',
      await psets(35, 'h264', x264Delta, unhex('01ffff67')),
    ),
    // Последний байт открытого кадра совпал с номером работающего ключа.
    refuse(
      'refuse-plain-frame',
      'vp8',
      'auth',
      concat([unhex('1002009d012a80026801'), fill(40), unhex('0000000501')]),
    ),
    refuse('refuse-plain-frame-h264', 'h264', 'malformed', X264_KEY),
    refuse('refuse-shorter-than-trailer', 'vp8', 'malformed', concat([unhex('31'), fill(20)])),
    ...audio('microphone', 'opus', KIND.microphone, KIND.screenAudio, 1),
    ...audio('screen-audio', 'opus-g256-kid-00', KIND.screenAudio, KIND.microphone, 256),
    refuse(
      'refuse-h264-start-code-inside-unit',
      'h264',
      'malformed',
      concat([escaped.subarray(0, -3), escaped.subarray(-2)]),
    ),
    // Сами кадры честные; лишнее здесь — то, что приёмник всё равно выбросил бы: пустые NAL и один OBU.
    refuse('refuse-h264-4097-start-codes', 'h264', 'malformed', flooded(4096, made('h264-4096-start-codes'))),
    refuse('refuse-h265-4097-start-codes', 'h265', 'malformed', flooded(4096, made('h265-4096-start-codes'))),
    refuse('refuse-av1-257-obus', 'av1', 'malformed', concat([obu(2, unhex('')), made('av1-256-obus')])),
    refuse('refuse-av1-sequence-headers-1025', 'av1', 'malformed', await longSequence(keys, 36)),
  ];
}

const SEI = unhex('0605ffaabb80');

async function behaviours(find: Lookup): Promise<BehaviourVector[]> {
  const install = (generation: number, material = MATERIAL, result?: 'oldest' | 'retired'): Step => ({
    do: 'install',
    generation,
    material: hex(material),
    result,
  });
  const accept = (wire: Uint8Array | string, opened: Uint8Array | string, rtpTimestamp?: number): Step => ({
    do: 'open',
    wire: typeof wire === 'string' ? wire : hex(wire),
    rtpTimestamp,
    outcome: 'cfe1',
    opened: typeof opened === 'string' ? opened : hex(opened),
  });
  const refuse = (wire: Uint8Array | string, reason: string, rtpTimestamp?: number): Step => ({
    do: 'open',
    wire: typeof wire === 'string' ? wire : hex(wire),
    rtpTimestamp,
    outcome: reason,
  });
  const activate = (generation: number, result: 'active' | 'stale-key', material = MATERIAL): Step => ({
    do: 'activate',
    generation,
    material: hex(material),
    result,
  });
  const take = (generation: number, counter: number): Step => ({ do: 'take', generation, counter });
  const served = (generation: number, counter: number): Step => ({ do: 'served', generation, counter });
  const stub = (frame: Uint8Array): Step => ({
    do: 'open',
    wire: hex(frame),
    outcome: 'sfu',
    opened: hex(frame),
  });
  /** Слайс кадра на проводе — с того NAL, который не набор, не разделитель и не SEI. */
  const sliceOf = (wire: string) => annexB(nalsOf(unhex(wire)).at(-1)!);
  /** Единица вне списка случаев: Opus, VP8 или VP9 с заданным материалом. */
  const unit = async (
    codec: 'opus' | 'vp8' | 'vp9',
    generation: number,
    counter: number,
    input: Uint8Array,
    material = MATERIAL,
  ) => {
    const kind = codec === 'opus' ? KIND.microphone : KIND.camera;
    const layout = layouts[codec].plain(input, 0)!;
    const keys = await deriveFrameKeys(material, generation);
    return layout.join(await seal(keys, counter, kind, CODEC[codec], layout.aad, layout.body));
  };

  const key = find('h264-key-delimiter-first');
  const delta = find('h264-delta');
  const vp8 = find('vp8-key');
  const audio = [fill(20, 6), fill(20, 7), fill(20, 8)];
  const [old, older, newer] = [
    await unit('opus', 2, 0, audio[0]!),
    await unit('opus', 2, 1, audio[1]!),
    await unit('opus', 3, 0, audio[2]!, NEXT_MATERIAL),
  ];
  const picture = (first: string, seed: number) => concat([unhex(first), fill(24, seed)]);
  const [vp8Late, vp8Key] = [picture('31', 9), picture('1002009d012a80026801', 10)];
  const [voice, next] = [fill(20, 14), fill(20, 15)];
  const [voiceUnit, nextUnit] = [await unit('opus', 1, 0, voice), await unit('opus', 1, 1, next)];
  const red = (...data: Uint8Array[]) => redPacket(data);
  const [vp9Key, vp9Delta] = [picture('b1', 16), picture('b3', 17)];
  const vp8At = async (counter: number, frame: Uint8Array) => unit('vp8', 1, counter, frame);
  const opusAt = async (generation: number, counter: number) =>
    accept(await unit('opus', generation, counter, voice), voice);
  const materials = [MATERIAL, NEXT_MATERIAL, fill(32, 18), fill(32, 19)] as const;

  return [
    {
      name: 'open-sets-replaced',
      codec: 'h264',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        accept(concat([annexB(...nalsOf(ID5_KEY).slice(0, 2)), sliceOf(key.output)]), key.opened!),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'open-sps-added-to-delta',
      codec: 'h264',
      kind: KIND.camera,
      order: 'enforce',
      steps: [install(1), accept(concat([annexB(SPS), unhex(delta.output)]), delta.opened!)],
      events: ['first-open 1'],
    },
    {
      name: 'sei-before-slice',
      codec: 'h264',
      kind: KIND.camera,
      order: 'enforce',
      steps: [install(1), accept(concat([annexB(SEI), unhex(delta.output)]), delta.opened!)],
      events: ['first-open 1'],
    },
    {
      name: 'send-key-activated-again',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        activate(5, 'active'),
        take(5, 0),
        take(5, 1),
        activate(5, 'stale-key'),
        take(5, 2),
        activate(4, 'stale-key', NEXT_MATERIAL),
        take(5, 3),
        activate(6, 'active', NEXT_MATERIAL),
        take(6, 0),
        activate(5, 'stale-key'),
        take(6, 1),
      ],
      events: [],
    },
    {
      name: 'no-key-then-installed',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [refuse(vp8.output, 'no-key'), install(1), accept(vp8.output, vp8.opened!)],
      events: ['no-key 1', 'first-open 1'],
    },
    {
      name: 'silenced-then-returned',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        { do: 'silence', generation: 1, silent: true },
        refuse(vp8.output, 'no-key'),
        { do: 'silence', generation: 1, silent: false },
        accept(vp8.output, vp8.opened!),
      ],
      events: ['no-key 1', 'first-open 1'],
    },
    {
      name: 'older-generation-with-later-timestamp',
      codec: 'opus',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        install(2),
        install(3, NEXT_MATERIAL),
        accept(old, audio[0]!, 960),
        accept(newer, audio[2]!, 1920),
        refuse(older, 'order', 2880),
      ],
      events: ['first-open 2', 'first-open 3'],
    },
    {
      name: 'late-delta',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        accept(await unit('vp8', 1, 1, vp8Key), vp8Key, 6000),
        refuse(await unit('vp8', 1, 0, vp8Late), 'late', 3000),
      ],
      events: ['first-open 1'],
    },
    {
      // Те же единицы, что в `older-generation-with-later-timestamp`: пока порядок только считается, она отдаётся.
      name: 'older-generation-with-later-timestamp-counted',
      codec: 'opus',
      kind: KIND.microphone,
      order: 'count',
      steps: [
        install(2),
        install(3, NEXT_MATERIAL),
        accept(old, audio[0]!, 960),
        accept(newer, audio[2]!, 1920),
        accept(older, audio[1]!, 2880),
      ],
      events: ['first-open 2', 'first-open 3'],
    },
    // Заглушки: сам кадр проходит, отличающийся одним байтом — нет. Ключ под номером из последнего байта поставлен,
    // чтобы отказ был о содержании, а не о ключе.
    {
      name: 'stub-opus',
      codec: 'opus',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [install(256), stub(OPUS_SILENCE), refuse(flip(OPUS_SILENCE, 0), 'auth')],
      events: [],
    },
    {
      name: 'stub-red',
      codec: 'red',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [install(256), stub(red(OPUS_SILENCE)), refuse(flip(red(OPUS_SILENCE), 1), 'auth')],
      events: [],
    },
    {
      name: 'stub-vp8',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [install(128), stub(VP8_BLACK), refuse(flip(VP8_BLACK, 6), 'auth')],
      events: [],
    },
    {
      name: 'stub-h264',
      codec: 'h264',
      kind: KIND.camera,
      order: 'enforce',
      steps: [install(1), stub(H264_BLACK), refuse(flip(H264_BLACK, 6), 'malformed')],
      events: [],
    },
    {
      name: 'delta-after-stub-awaits-key',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        accept(await vp8At(0, vp8Key), vp8Key, 3000),
        stub(VP8_BLACK),
        refuse(await vp8At(1, vp8Late), 'await-key', 6000),
        accept(await vp8At(2, vp8Key), vp8Key, 9000),
        accept(await vp8At(3, vp8Late), vp8Late, 12_000),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'red-redundant-kept-and-marked',
      codec: 'red',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        install(1),
        accept(red(voiceUnit, nextUnit), red(voice, next), 960),
        refuse(red(voiceUnit), 'replay-seen', 0),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'red-redundant-already-delivered-cut',
      codec: 'red',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        install(1),
        accept(red(voiceUnit), red(voice), 0),
        accept(red(voiceUnit, nextUnit), red(next), 960),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'red-primary-refused-marks-nothing',
      codec: 'red',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        install(1),
        refuse(red(voiceUnit, flip(nextUnit, 0)), 'auth', 960),
        accept(red(voiceUnit), red(voice), 0),
        accept(red(nextUnit), red(next), 960),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'replay-seen-and-old',
      codec: 'opus',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        install(1),
        accept(voiceUnit, voice, 0),
        refuse(voiceUnit, 'replay-seen', 0),
        accept(await unit('opus', 1, 4096, next), next, 4096 * 960),
        refuse(voiceUnit, 'replay-old', 0),
        accept(nextUnit, next, 960),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'late-key',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        accept(await vp8At(1, vp8Key), vp8Key, 6000),
        refuse(await vp8At(0, vp8Key), 'late', 3000),
        accept(await vp8At(2, vp8Late), vp8Late, 9000),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'key-going-back-then-delta',
      codec: 'vp8',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        accept(await vp8At(1, vp8Key), vp8Key, 6000),
        refuse(await vp8At(0, vp8Key), 'order', 9000),
        refuse(await vp8At(2, vp8Late), 'await-key', 12_000),
        accept(await vp8At(3, vp8Key), vp8Key, 15_000),
        accept(await vp8At(4, vp8Late), vp8Late, 18_000),
      ],
      events: ['first-open 1'],
    },
    {
      // Запасной бит профиля 3 сдвигает поля. Ключевой узнан: дельта, посланная до него, — опоздавшая. Дельта узнана:
      // после ключевого, отброшенного за порядок, она ждёт, а не проходит как ключевая.
      name: 'vp9-profile-3-key-starts-order',
      codec: 'vp9',
      kind: KIND.camera,
      order: 'enforce',
      steps: [
        install(1),
        accept(await unit('vp9', 1, 2, vp9Key), vp9Key, 6000),
        refuse(await unit('vp9', 1, 0, vp9Delta), 'late', 3000),
        refuse(await unit('vp9', 1, 1, vp9Key), 'order', 9000),
        refuse(await unit('vp9', 1, 3, vp9Delta), 'await-key', 12_000),
        accept(await unit('vp9', 1, 4, vp9Key), vp9Key, 15_000),
        accept(await unit('vp9', 1, 5, vp9Delta), vp9Delta, 18_000),
      ],
      events: ['first-open 1'],
    },
    {
      name: 'removed-and-installed-again',
      codec: 'opus',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        install(1),
        await opusAt(1, 7),
        { do: 'remove', generation: 1 },
        refuse(await unit('opus', 1, 7, voice), 'no-key'),
        install(1),
        refuse(await unit('opus', 1, 7, voice), 'replay-old'),
        await opusAt(1, 8),
      ],
      events: ['first-open 1', 'no-key 1', 'first-open 1'],
    },
    {
      name: 'fifth-key-under-one-number',
      codec: 'opus',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        ...[257, 513, 769, 1025].map((generation) => install(generation)),
        install(1, MATERIAL, 'oldest'),
        refuse(await unit('opus', 1, 0, voice), 'auth'),
        await opusAt(257, 0),
        install(1281),
        refuse(await unit('opus', 257, 1, voice), 'auth'),
        await opusAt(1281, 0),
      ],
      events: ['first-open 257', 'first-open 1281'],
    },
    {
      name: 'send-key-same-material-other-generation',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        activate(5, 'active'),
        take(5, 0),
        activate(6, 'stale-key'),
        take(5, 1),
        activate(6, 'active', NEXT_MATERIAL),
        take(6, 0),
        activate(7, 'stale-key'),
        take(6, 1),
      ],
      events: [],
    },
    {
      name: 'transition-limit',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        activate(5, 'active', materials[0]),
        take(5, 0),
        { do: 'limit', upTo: 5, at: 1000 },
        { do: 'limit', upTo: 7, at: 3000 },
        { do: 'clock', at: 999 },
        take(5, 1),
        { do: 'clock', at: 1000 },
        { do: 'queue' },
        { do: 'expired' },
        activate(6, 'active', materials[1]),
        served(6, 0),
        { do: 'clock', at: 2999 },
        take(6, 1),
        { do: 'clock', at: 3000 },
        { do: 'queue' },
        activate(7, 'active', materials[2]),
        { do: 'expired' },
        activate(8, 'active', materials[3]),
        served(8, 0),
        take(8, 1),
      ],
      events: [],
    },
    {
      name: 'transition-limit-instant-not-a-number',
      kind: KIND.microphone,
      order: 'enforce',
      steps: [
        activate(5, 'active', materials[0]),
        take(5, 0),
        { do: 'clock', at: 1000 },
        { do: 'limit', upTo: 5, at: null },
        { do: 'queue' },
        { do: 'expired' },
        activate(6, 'active', materials[1]),
        served(6, 0),
        take(6, 1),
      ],
      events: [],
    },
  ];
}

/** Кадры-заглушки медиасервера. Сверяются с его исходником при каждом его обновлении. */
const STUBS: StubVector[] = [
  { name: 'opus-silence', codec: 'opus', frame: hex(OPUS_SILENCE) },
  { name: 'red-opus-silence', codec: 'red', frame: hex(redPacket([OPUS_SILENCE])) },
  { name: 'vp8-black-8x8', codec: 'vp8', frame: hex(VP8_BLACK) },
  { name: 'h264-black-2x2', codec: 'h264', frame: hex(H264_BLACK) },
];

/** Ключ, соль и nonce из §2 спецификации — числами: сверяет их независимый расчёт в тесте. */
const KEYS = [
  {
    name: 'key-00-to-1f',
    material: hex(MATERIAL),
    frameKey: '3b712f449595db49a368430261051b248284fa526f88dc36d46b69747b365987',
    frameSalt: 'ce05f62ca677544e3214e964',
    nonceForCounter1: 'ce05f62ca677544e3214e965',
  },
];

/** Файлы векторов: имя без расширения → записи. */
export async function buildVectors(): Promise<Record<string, unknown[]>> {
  const positive: Record<string, FrameVector[]> = {};
  for (const [name, cases] of Object.entries(CASES)) {
    positive[name] = [];
    for (const one of cases) positive[name].push(await frameVector(one));
  }
  const all = Object.values(positive).flat();
  const find: Lookup = (name) => {
    const found = all.find((one) => one.name === name);
    if (!found || found.output === null) throw new Error(`no positive vector ${name}`);
    return { ...found, output: found.output };
  };
  return {
    keys: KEYS,
    ...positive,
    stubs: STUBS,
    refuse: await refusals(find),
    behaviour: await behaviours(find),
  };
}
