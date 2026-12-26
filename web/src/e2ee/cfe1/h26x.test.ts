// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { concat, hex, unhex } from './bytes';
import { h264 } from './codecs/h264';
import { h265 } from './codecs/h265';
import { escapeRbsp, unescapeRbsp } from './codecs/h26x';
import {
  annexB,
  filled,
  garbage,
  h264Pps,
  h264Sps,
  h265Pps,
  h265Sps,
  h265Vps,
  nalOf,
  nalsOf,
  property,
  Rng,
  samples,
  TAIL,
  travel,
  ue,
  watched,
} from './testing';

const random = new Rng(2);
const layouts = { h264, h265 };
const SPS = h264Sps(0);
const PPS = h264Pps(0, 0);
const SEI = unhex('0605ffaabb80');

/** Запрещённых троек внутри NAL нет: ни пакетизатор, ни сборщик не увидят ложного стартового кода. */
function noFalseStartCodes(nal: Uint8Array) {
  const bad = nal.findIndex((byte, i) => byte === 0 && nal[i + 1] === 0 && (nal[i + 2] ?? 9) < 3);
  expect(bad, hex(nal.subarray(Math.max(0, bad - 4), bad + 6))).toBe(-1);
}

describe('экранирование', () => {
  property('в выходе нет 00 00 0x, обратный ход точен, последний байт — 80', (seeded) => {
    const inputs = [
      ...['', '00', '0000', '000000', '00000000000000', '000001', '000003', '00000300000300', '01', '03'].map(
        unhex,
      ),
      ...Array.from({ length: 2000 }, () => seeded.nasty(seeded.int(40))),
      ...Array.from({ length: 20 }, () => seeded.bytes(5000)),
    ];
    for (const data of inputs)
      for (const zeros of [0, 1, 2]) {
        const escaped = escapeRbsp(data, zeros);
        noFalseStartCodes(concat([new Uint8Array(zeros), escaped]));
        expect(escaped.at(-1)).toBe(0x80);
        expect(hex(unescapeRbsp(escaped, zeros)!)).toBe(hex(data));
      }
  });

  it('обратный ход отвергает то, чего экранирование дать не могло', () => {
    expect(unescapeRbsp(unhex(''), 0)).toBeNull();
    expect(unescapeRbsp(unhex('0102'), 0), 'нет завершающего 80').toBeNull();
    expect(unescapeRbsp(unhex('00000180'), 0), 'стартовый код внутри').toBeNull();
    expect(unescapeRbsp(unhex('0180'), 2), 'байт меньше 03 после двух нулей в открытой части').toBeNull();
    expect(hex(unescapeRbsp(unhex('030180'), 2)!)).toBe('01');
  });
});

describe('H.264: открытая часть слайса', () => {
  const open = (slice: Uint8Array) => {
    const layout = h264.plain(annexB(slice), TAIL)!;
    return [hex(layout.aad), layout.slicePps];
  };

  it('ровно байты, покрывающие first_mb_in_slice, slice_type и pic_parameter_set_id', () => {
    // slice_type 7 занимает семь бит: с first_mb = 0 номер PPS попадает уже во второй байт (кодировщик Intel QSV).
    expect(open(unhex('6588' + '84' + 'aabbcc'))).toEqual(['658884', 0]);
    expect(open(unhex('65b8' + 'aabbcc')), 'slice_type 2 — всё в одном байте').toEqual(['65b8', 0]);
    expect(open(nalOf('41', ue(0) + ue(5) + ue(255) + '1010101011110000'))[1]).toBe(255);
  });

  it('длинный first_mb_in_slice и байт эмуляции внутри покрытия', () => {
    const long = concat([nalOf('41', ue(8159) + ue(5) + ue(0)), unhex('a1b2c3')]);
    expect(open(long)).toEqual([hex(long.subarray(0, 5)), 0]);
    // 22 нуля подряд: в потоке стоит 00 00 03 …, байт эмуляции входит в открытые, но не в биты.
    const emulated = nalOf('41', ue(2 ** 22 - 1) + ue(0) + ue(3) + '1111000011110000');
    expect(hex(emulated)).toMatch(/^41000003/);
    const [head, pps] = open(emulated);
    expect(pps).toBe(3);
    expect(hex(emulated).startsWith(String(head))).toBe(true);
    expect(String(head)).toMatch(/^41000003/);
  });

  it('стык: открытая часть кончается нулями, шифртекст начинается с 00–03', () => {
    const slice = nalOf('41', ue(2 ** 23 - 1) + ue(0) + ue(2 ** 15 - 1) + '0' + '10101010');
    const layout = h264.plain(annexB(slice), TAIL)!;
    expect(hex(layout.aad)).toMatch(/010000$/);
    for (const first of [0, 1, 2, 3, 4]) {
      const unit = concat([new Uint8Array([first, 0, 0, 1]), new Uint8Array(TAIL).fill(0xee)]);
      const wire = layout.join(unit);
      noFalseStartCodes(wire.subarray(4));
      expect(hex(h264.sealed(wire, TAIL)!.body)).toBe(hex(unit));
    }
  });

  it('кадр без слайса, слайс без полей и мусор — не разобраны; ключевой остаётся ключевым', () => {
    for (const frame of [annexB(SPS, PPS), annexB('6500'), annexB('65'), unhex('07070707'), unhex('000001')])
      expect(h264.plain(frame, TAIL), hex(frame)).toBeNull();
    expect(h264.key(annexB(SPS, PPS, '6500'))).toBe(true);
    expect(h264.key(annexB('4100'))).toBe(false);
    expect(h264.key(annexB(SPS, PPS))).toBe(false);
  });
});

describe('границы первого слайса', () => {
  it('поле, не дочитанное до конца NAL, из следующего NAL не дочитывается', () => {
    // Иначе в открытую часть попали бы байты второго слайса, а на провод — стартовый код внутри NAL.
    const second = unhex('658884aabbccddeeff');
    for (const first of ['65', '6500', '6508', '650000'])
      expect(h264.plain(annexB(first, second), TAIL), first).toBeNull();
    expect(h265.plain(annexB('2601', '2601afaabbcc'), TAIL)).toBeNull();
    expect(h264.plain(concat([unhex('00000165'), unhex('000001'), second]), TAIL)).toBeNull();
    expect(hex(h264.plain(annexB('65b8', second), TAIL)!.aad), 'полям хватило одного байта').toBe('65b8');
  });
});

describe('H.264: кадр', () => {
  const slice = concat([unhex('658884'), random.bytes(300)]);

  it('на проводе из раскладки — один NAL слайса, второй слайс и его стартовый код внутри шифра', () => {
    const second = unhex('6540aabbccdd');
    const frame = concat([
      unhex('000001'),
      SPS,
      unhex('00000001'),
      PPS,
      unhex('000001'),
      slice,
      unhex('000001'),
      second,
    ]);
    const { sent, wire, out } = travel(h264, frame);
    expect(hex(sent.body)).toBe(hex(concat([slice.subarray(3), unhex('000001'), second])));
    expect(hex(wire.subarray(0, 7))).toBe('00000001658884');
    expect(wire.at(-1)).toBe(0x80);
    noFalseStartCodes(wire.subarray(4));
    expect(hex(out)).toBe(hex(concat([annexB(slice), unhex('000001'), second])));
  });

  it('own — наборы параметров в порядке кадра: без разделителя, SEI и прочих NAL, без нулей в конце', () => {
    const frame = concat([
      annexB('0910', SEI, SPS),
      unhex('0000'),
      annexB('6d0102', PPS, '6fff', h264Pps(1, 0), '0c00ff'),
      annexB(slice),
    ]);
    const layout = h264.plain(frame, TAIL)!;
    expect(layout.own.map(hex)).toEqual([hex(SPS), hex(PPS), hex(h264Pps(1, 0))]);
    expect(hex(layout.delimiter!)).toBe('0910');
  });

  it('разделитель — только если кадр с него начинался', () => {
    expect(h264.plain(annexB(SPS, '0910', slice), TAIL)!.delimiter).toBeNull();
    expect(h264.plain(annexB(SPS, slice), TAIL)!.delimiter).toBeNull();
    expect(hex(h264.plain(annexB('09f0', slice), TAIL)!.delimiter!)).toBe('09f0');
  });

  it('наборы после первого слайса — часть шифра, а не own', () => {
    const layout = h264.plain(annexB(slice, SPS), TAIL)!;
    expect(layout.own).toEqual([]);
    expect(hex(layout.body)).toContain(hex(SPS));
  });

  it('ключевой — первый слайс типа 5', () => {
    expect(h264.plain(annexB('658884aa'), TAIL)!.key).toBe(true);
    expect(h264.plain(annexB('418884aa'), TAIL)!.key).toBe(false);
    expect(h264.plain(annexB('258884aa'), TAIL)!.key, 'nal_ref_idc не важен').toBe(true);
    expect(h264.plain(annexB('418884aa', '658884aa'), TAIL)!.key, 'второй слайс не решает').toBe(false);
  });

  property('случайные и вырожденные слайсы: туда-обратно, ложных стартовых кодов нет', (seeded) => {
    for (let i = 0; i < 400; i++) {
      const rest = i % 3 ? seeded.nasty(1 + seeded.int(300)) : seeded.bytes(1 + seeded.int(300));
      const frame = annexB(concat([unhex(i % 2 ? '658884' : '419a84'), rest, unhex('80')]));
      const { wire, out } = travel(h264, frame);
      noFalseStartCodes(wire.subarray(4));
      expect(hex(out)).toBe(hex(frame));
    }
  });
});

describe('H.265', () => {
  const [vps, sps, pps] = [h265Vps(), h265Sps(), h265Pps(0)];
  const open = (slice: Uint8Array) => {
    const layout = h265.plain(annexB(slice), TAIL)!;
    return [layout.aad.length, layout.slicePps, layout.key];
  };

  it('IRAP открывает на бит больше (no_output_of_prior_pics_flag), остальные — нет', () => {
    const rest = 'aabbccdd';
    expect(open(unhex('2601' + 'a0' + rest)), 'IDR: 1 ‖ 0 ‖ ue(0)').toEqual([3, 0, true]);
    // ue(7) — семь бит: у TRAIL 1 + 7 = 8 бит, один байт; у IDR 1 + 1 + 7 = 9 бит, два.
    expect(open(concat([nalOf('0201', '1' + ue(7)), unhex(rest)]))).toEqual([3, 7, false]);
    expect(open(concat([nalOf('2601', '10' + ue(7)), unhex(rest)]))).toEqual([4, 7, true]);
    expect(open(concat([nalOf('2601', '10' + ue(63)), unhex(rest)]))).toEqual([4, 63, true]);
  });

  it('ключевой — типы 16–23, и только они', () => {
    const keys = Array.from({ length: 32 }, (_, type) => type).filter(
      (type) => h265.plain(annexB(concat([new Uint8Array([type << 1, 1]), unhex('affafafa')])), TAIL)!.key,
    );
    expect(keys).toEqual([16, 17, 18, 19, 20, 21, 22, 23]);
  });

  it('own — VPS, SPS и PPS; разделитель — тип 35', () => {
    const layout = h265.plain(annexB('460150', vps, sps, '4e01050011', pps, '2601afcc'), TAIL)!;
    expect(layout.own.map(hex)).toEqual([vps, sps, pps].map(hex));
    expect(hex(layout.delimiter!)).toBe('460150');
    expect(h265.plain(annexB(vps, '460150', '2601afcc'), TAIL)!.delimiter).toBeNull();
  });

  it('оборванный слайс и кадр без слайса — не разобраны', () => {
    for (const frame of [annexB(vps, sps, pps), annexB('2601'), annexB('26'), annexB('260180')])
      expect(h265.plain(frame, TAIL), hex(frame)).toBeNull();
    expect(h265.key(annexB(vps, sps, pps, '2601'))).toBe(true);
  });

  property('случайные слайсы IRAP и TRAIL — туда-обратно', (seeded) => {
    for (let i = 0; i < 300; i++) {
      const rest = i % 3 ? seeded.nasty(1 + seeded.int(300)) : seeded.bytes(1 + seeded.int(300));
      const frame = annexB(concat([unhex(i % 2 ? '2601af' : '0201d0'), rest, unhex('80')]));
      const { wire, out } = travel(h265, frame);
      noFalseStartCodes(wire.subarray(4));
      expect(hex(out)).toBe(hex(frame));
    }
  });
});

describe('Annex B: строгий разбор у обеих сторон', () => {
  const CODECS = [
    { name: 'h264', codec: h264, set: SPS, slice: unhex('658884aabbcc') },
    { name: 'h265', codec: h265, set: h265Vps(), slice: unhex('2601afaabbcc') },
  ] as const;
  /** Слайс, каким он стоит на проводе. */
  const wireOf = (codec: typeof h264, slice: Uint8Array) => travel(codec, annexB(slice)).wire;

  for (const { name, codec, set, slice } of CODECS) {
    it(`${name}: до первого стартового кода — только нули`, () => {
      const wire = wireOf(codec, slice);
      for (const zeros of ['', '00', '0000000000']) {
        expect(codec.plain(concat([unhex(zeros), annexB(slice)]), TAIL), zeros).not.toBeNull();
        expect(codec.sealed(concat([unhex(zeros), wire]), TAIL), zeros).not.toBeNull();
      }
      for (const junk of ['01', 'ff', '0001', '0100', '00000300', '80000000']) {
        expect(codec.plain(concat([unhex(junk), annexB(set, slice)]), TAIL), junk).toBeNull();
        expect(codec.sealed(concat([unhex(junk), wire]), TAIL), junk).toBeNull();
      }
    });

    it(`${name}: пустой NAL пропускается, где бы ни стоял до слайса`, () => {
      const honest = codec.plain(annexB(set, slice), TAIL)!;
      const wire = wireOf(codec, slice);
      const start = [unhex('000001'), unhex('00000001'), unhex('0000000001')];
      for (const empty of [...start, concat(start)]) {
        const frame = codec.plain(concat([empty, annexB(set), empty, annexB(slice)]), TAIL)!;
        expect([hex(frame.aad), hex(frame.body), frame.key]).toEqual([
          hex(honest.aad),
          hex(honest.body),
          true,
        ]);
        expect(frame.own.map(hex)).toEqual([hex(set)]);
        const got = codec.sealed(concat([empty, wire]), TAIL)!;
        expect(hex(got.body)).toBe(hex(codec.sealed(wire, TAIL)!.body));
        expect(codec.key(concat([empty, annexB(slice)]))).toBe(true);
      }
      expect(codec.plain(concat([...start, unhex('0000')]), TAIL), 'только пустые').toBeNull();
    });
  }

  it('пустой NAL впереди разделителю не мешает', () => {
    const empty = unhex('000001');
    expect(hex(h264.plain(concat([empty, annexB('0910', '658884aa')]), TAIL)!.delimiter!)).toBe('0910');
    expect(hex(h265.plain(concat([empty, annexB('460150', '2601afaa')]), TAIL)!.delimiter!)).toBe('460150');
  });

  it('разделитель длиннее 2 байт у H.264 и 3 у H.265 на провод не идёт, а кадр уходит', () => {
    for (const [codec, slice, good, long] of [
      [h264, '658884aa', ['09', '0910'], ['091001', '0910' + 'ab'.repeat(50)]],
      [h265, '2601afaa', ['4601', '460150'], ['46015001', '460150' + 'ab'.repeat(50)]],
    ] as const) {
      for (const text of good) expect(hex(codec.plain(annexB(text, slice), TAIL)!.delimiter!)).toBe(text);
      for (const text of long) {
        const layout = codec.plain(annexB(text, slice), TAIL)!;
        expect(layout.delimiter, text).toBeNull();
        expect(layout.own).toEqual([]);
        expect(hex(layout.body)).toBe('aa');
      }
    }
    expect(hex(h264.plain(concat([unhex('000000010910' + '0000'), annexB('658884aa')]), TAIL)!.delimiter!), 'нули в конце — не его').toBe('0910'); // prettier-ignore
  });
});

describe('стартовых кодов в кадре — не больше 4096', () => {
  const EMPTY = unhex('000001');
  for (const { name, codec, set, slice, other } of [
    { name: 'h264', codec: h264, set: SPS, slice: unhex('658884aabbcc'), other: '06' },
    { name: 'h265', codec: h265, set: h265Vps(), slice: unhex('2601afaabbcc'), other: '4e' },
  ] as const) {
    const honest = annexB(slice);
    const { wire } = travel(codec, honest);
    /** `count` стартовых кодов: последний — слайса или единицы, до него — пустые NAL или NAL в один байт. */
    const frames = (last: Uint8Array, count: number) => [
      concat([filled(EMPTY, 3 * (count - 1)), last]),
      concat([filled(unhex('000001' + other), 4 * (count - 1)), last]),
      concat([annexB(set), filled(EMPTY, 3 * (count - 2)), last]),
    ];

    it(`${name}: 4096 — разобран, 4097 — нет; считаются и те, за которыми пустой NAL`, () => {
      for (const frame of frames(honest, 4096)) {
        const layout = codec.plain(frame, TAIL)!;
        expect([hex(layout.body), layout.key]).toEqual(['aabbcc', true]);
      }
      const body = hex(codec.sealed(wire, TAIL)!.body);
      for (const frame of frames(wire, 4096)) expect(hex(codec.sealed(frame, TAIL)!.body)).toBe(body);
      for (const frame of frames(honest, 4097)) expect(codec.plain(frame, TAIL)).toBeNull();
      for (const frame of frames(wire, 4097)) expect(codec.sealed(frame, TAIL)).toBeNull();
    });

    it(`${name}: считаются по всему кадру — и те, что после первого слайса`, () => {
      const after = (count: number) => concat([honest, filled(EMPTY, 3 * (count - 1))]);
      expect(codec.plain(after(4096), TAIL)!.body).toHaveLength(3 + 3 * 4095);
      // Отказ — о счёте: до слайса дело не дошло, и буфера под его содержимое никто не завёл.
      for (const act of ['plain', 'sealed'] as const) {
        const { frame, work } = watched(after(4097));
        expect(codec[act](frame, TAIL), act).toBeNull();
        expect(work.views, act).toBe(0);
      }
    });

    it(`${name}: счёт останавливает разбор: работа с длиной кадра не растёт`, () => {
      for (const unit of [
        '000001',
        '000001' + other,
        '000001' + hex(set.subarray(0, 1)),
        '00000001',
        '0000010141',
      ])
        for (const act of ['plain', 'sealed', 'key', 'own'] as const) {
          const spent = [2 ** 16, 2 ** 20].map((length) => {
            const { frame, work } = watched(filled(unhex(unit), length));
            const got = act === 'plain' || act === 'sealed' ? codec[act](frame, TAIL) : codec[act](frame);
            expect(got, act).toEqual(act === 'key' ? false : act === 'own' ? [] : null);
            return work;
          });
          expect(spent[1], `${act}: ${unit}`).toEqual(spent[0]);
          // Окно — самое большее одно, на слайс: на каждый NAL его никто не открывал.
          expect(spent[1]!.views, `${act}: ${unit}`).toBeLessThanOrEqual(1);
        }
    });

    it(`${name}: и на кадр в пределах приёмник открывает одно окно: до слайса ему ничего не нужно`, () => {
      const { frame, work } = watched(concat([filled(unhex('000001' + other), 4 * 4095), wire]));
      expect(codec.sealed(frame, TAIL)).not.toBeNull();
      expect(work.views).toBe(1);
    });

    it(`${name}: ключевой ли кадр сверх предела — видно по тому, что до предела прочли`, () => {
      const many = filled(EMPTY, 3 * 5000);
      expect(codec.key(concat([annexB(slice), many]))).toBe(true);
      expect(codec.key(concat([many, annexB(slice)]))).toBe(false);
      expect(
        codec.own(concat([annexB(set, slice), many])),
        'не разобран — и наборов из него не берут',
      ).toEqual([]);
    });
  }
});

describe('настоящие потоки', () => {
  for (const { name, codec, frames } of samples)
    it(`${name}: каждый кадр разобран, признаки и номера — как у ffmpeg`, () => {
      expect(frames).toHaveLength(30);
      expect(frames.filter((frame) => frame.key)).toHaveLength(3);
      for (const [i, frame] of frames.entries()) {
        const { sent, wire, out } = travel(layouts[codec], frame.data);
        const all = nalsOf(frame.data);
        const type = (nal: Uint8Array) => (codec === 'h264' ? nal[0]! & 31 : (nal[0]! >> 1) & 63);
        const isSet = (nal: Uint8Array) => (codec === 'h264' ? [7, 8] : [32, 33, 34]).includes(type(nal));
        expect([sent.key, sent.slicePps], `кадр ${i}`).toEqual([frame.key, frame.slicePps]);
        expect(sent.own.map(hex), `кадр ${i}`).toEqual(all.filter(isSet).map(hex));
        expect(sent.delimiter !== null, `кадр ${i}`).toBe(name === 'h264-aud');
        noFalseStartCodes(wire.subarray(4));
        const first = all.findIndex((nal) =>
          codec === 'h264' ? [1, 5].includes(type(nal)) : type(nal) < 32,
        );
        expect(hex(out).startsWith(hex(annexB(all[first]!))), `кадр ${i}`).toBe(true);
      }
    });
});

describe('разбор H.26x на мусоре', () => {
  property('не бросает исключений и не зацикливается; разобранное собирается обратно', (seeded) => {
    const good = {
      h264: annexB(SPS, PPS, '658884aabbcc'),
      h265: annexB(h265Vps(), h265Sps(), h265Pps(0), '2601afaabb'),
    };
    for (const codec of ['h264', 'h265'] as const)
      for (const input of garbage(seeded, good[codec])) {
        layouts[codec].key(input);
        layouts[codec].sealed(input, TAIL);
        if (input.length > 1000) layouts[codec].plain(input, TAIL);
        else if (layouts[codec].plain(input, TAIL)) travel(layouts[codec], input);
      }
  });
});
