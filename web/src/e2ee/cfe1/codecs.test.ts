// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { concat, hex, unhex } from './bytes';
import { av1, leb128, parseObus } from './codecs/av1';
import { layouts } from './codecs/index';
import { opus } from './codecs/opus';
import { buildRed, parseRed } from './codecs/red';
import { vp8 } from './codecs/vp8';
import { vp9 } from './codecs/vp9';
import { garbage, obu, property, redPacket, Rng, TAIL, travel } from './testing';

const random = new Rng(1);
const VP8_KEY = '1002009d012a80026801';
const SEQ = unhex('000000024cffff9b5f'); // содержание не важно: заголовок последовательности открыт целиком

describe('Opus', () => {
  it('открытого нет, ключевых кадров не бывает', () => {
    const frame = random.bytes(80);
    const { sent, wire, out } = travel(opus, frame, 13);
    expect([sent.aad.length, sent.key]).toEqual([0, false]);
    expect(wire.length).toBe(80 + 13);
    expect(hex(out)).toBe(hex(frame));
  });
});

describe('VP8', () => {
  it('ключевой — десять открытых байт, дельта — один; тип — из самого кадра', () => {
    const key = concat([unhex(VP8_KEY), random.bytes(50)]);
    const delta = concat([unhex('31'), random.bytes(50)]);
    const first = travel(vp8, key);
    expect(hex(first.sent.aad)).toBe(VP8_KEY);
    expect(hex(first.wire.subarray(0, 10))).toBe(VP8_KEY);
    expect([first.sent.key, hex(first.out)]).toEqual([true, hex(key)]);
    const second = travel(vp8, delta);
    expect(hex(second.sent.aad)).toBe('31');
    expect([second.sent.key, hex(second.out)]).toEqual([false, hex(delta)]);
  });

  it('ключевой короче десяти байт не разобран, но остаётся ключевым', () => {
    const short = unhex(VP8_KEY).subarray(0, 9);
    expect(vp8.plain(short, TAIL)).toBeNull();
    expect(vp8.key(short)).toBe(true);
  });
});

describe('VP9', () => {
  it('открыт ровно один байт; кадр в один байт переживает путь', () => {
    const frame = concat([unhex('82'), random.bytes(50)]);
    const { sent, wire, out } = travel(vp9, frame);
    expect(hex(sent.aad)).toBe('82');
    expect([wire[0], wire.length]).toEqual([0x82, frame.length + TAIL]);
    expect(hex(out)).toBe(hex(frame));
    expect(hex(travel(vp9, unhex('88')).out)).toBe('88');
  });

  it('ключевой — frame_type 0 без show_existing_frame; у профиля 3 биты сдвинуты на один', () => {
    const isKey = (byte: string) => vp9.plain(unhex(byte + '00'), TAIL)!.key;
    // метка 10 ‖ профиль: младший, старший бит ‖ [запас у профиля 3] ‖ show_existing_frame ‖ frame_type ‖ …
    expect(['82', 'a2', '92'].map(isKey), 'профили 0, 1, 2: ключевой').toEqual([true, true, true]);
    expect(['86', 'a6', '96'].map(isKey), 'профили 0, 1, 2: дельта').toEqual([false, false, false]);
    expect(['88', 'a8', '98'].map(isKey), 'профили 0, 1, 2: show_existing_frame').toEqual([
      false,
      false,
      false,
    ]);
    expect(isKey('b1'), 'профиль 3: ключевой').toBe(true);
    expect(isKey('b3'), 'профиль 3: дельта').toBe(false);
    expect(isKey('b4'), 'профиль 3: show_existing_frame').toBe(false);
  });
});

describe('AV1', () => {
  const types = (frame: Uint8Array) => parseObus(frame)!.map((one) => one.type);

  it('OBU 2, 8 и 15 убраны, у каждого оставшегося канонический размер, хвост внутри последнего', () => {
    const last = concat([unhex('10'), random.bytes(900)]);
    const frame = concat([
      obu(2, unhex('')),
      obu(1, SEQ),
      obu(8, random.bytes(4)),
      obu(15, random.bytes(9)),
      obu(6, last, { size: false }),
    ]);
    const { sent, wire, out } = travel(av1, frame);
    expect(types(wire)).toEqual([1, 6]);
    const [seq, picture] = parseObus(wire)!;
    expect(hex(seq!.payload)).toBe(hex(SEQ));
    expect([picture!.payload.length, picture!.payload[0]]).toEqual([901 + TAIL, 0x10]);
    expect(hex(out)).toBe(hex(concat([obu(1, SEQ), obu(6, last)])));
    // Открытое: заголовок с поднятым битом размера ‖ длина исходной нагрузки ‖ открытые байты.
    expect(hex(sent.aad)).toBe('0a' + '00000009' + hex(SEQ) + '32' + '00000385' + '10');
  });

  it('открыто: заголовок последовательности целиком, первый байт у типов 3 и 6, у остальных — ничего', () => {
    const ext = { ext: 0x28 };
    const frame = concat([
      obu(1, unhex('0a0b'), ext),
      obu(5, unhex('c0c1'), ext),
      obu(3, unhex('d0d1'), ext),
      obu(4, unhex('e0e1'), ext),
      obu(6, unhex('f0f1'), ext),
    ]);
    const { sent, out } = travel(av1, frame);
    expect(hex(sent.aad)).toBe(
      '0e28000000020a0b' + '2e2800000002' + '1e2800000002d0' + '262800000002' + '362800000002f0',
    );
    expect(hex(sent.body)).toBe('c0c1' + 'd1' + 'e0e1' + 'f1');
    expect(hex(out)).toBe(hex(frame));
  });

  it('ключевой — есть заголовок последовательности', () => {
    const picture = obu(6, unhex('1000'));
    expect(av1.plain(concat([obu(2, unhex('')), obu(1, SEQ), picture]), TAIL)!.key).toBe(true);
    expect(av1.plain(concat([obu(2, unhex('')), picture]), TAIL)!.key).toBe(false);
  });

  it('LEB128 на границах: размер растёт вместе с хвостом', () => {
    expect([0, 127, 128, 16383, 16384].map((n) => hex(leb128(n)))).toEqual([
      '00',
      '7f',
      '8001',
      'ff7f',
      '808001',
    ]);
    for (const size of [0, 1, 2, 105, 106, 107, 127, 128, 129, 16361, 16362, 16363, 16384]) {
      const frame = obu(6, random.bytes(size));
      expect(hex(travel(av1, frame).out), String(size)).toBe(hex(frame));
    }
  });

  it('сдвиг границы между OBU меняет открытое, хотя закрытые байты те же', () => {
    const { wire, sent } = travel(av1, concat([obu(4, random.bytes(50)), obu(4, random.bytes(50))]));
    const [first, second] = parseObus(wire)!;
    const all = concat([first!.payload, second!.payload]);
    const moved = av1.sealed(concat([obu(4, all.subarray(0, 40)), obu(4, all.subarray(40))]), TAIL)!;
    expect(hex(moved.body)).toBe(hex(av1.sealed(wire, TAIL)!.body));
    expect(hex(moved.aad)).not.toBe(hex(sent.aad));
  });

  it('OBU 2, 8, 15, вставленные по дороге, отбрасываются до разбора', () => {
    const { wire, sent } = travel(av1, concat([obu(1, SEQ), obu(6, random.bytes(30))]));
    const stuffed = concat([obu(2, unhex('')), wire, obu(15, random.bytes(40)), obu(8, unhex('01'))]);
    const got = av1.sealed(stuffed, TAIL)!;
    expect(hex(got.aad)).toBe(hex(sent.aad));
    expect(hex(got.body)).toBe(hex(av1.sealed(wire, TAIL)!.body));
  });

  it('открытая нагрузка заголовков последовательности — не больше 1024 байт в сумме по кадру', () => {
    const picture = obu(6, random.bytes(30));
    const open = (...sizes: number[]) => concat([...sizes.map((n) => obu(1, random.bytes(n))), picture]);
    for (const sizes of [[1024], [1000, 24], [0, 1024, 0]]) {
      const frame = open(...sizes);
      expect(hex(travel(av1, frame).out), sizes.join()).toBe(hex(frame));
    }
    for (const sizes of [[1025], [1000, 25], [700, 0, 325]]) {
      expect(av1.plain(open(...sizes), TAIL), sizes.join()).toBeNull();
      const wire = concat([open(...sizes), obu(4, random.bytes(TAIL))]);
      expect(av1.sealed(wire, TAIL), sizes.join()).toBeNull();
    }
    // Заголовок последним: в его размер на проводе входят метка и хвост, а в открытую часть — нет.
    const last = obu(1, random.bytes(1024));
    expect(hex(travel(av1, last).out)).toBe(hex(last));
    expect(av1.sealed(obu(1, random.bytes(1025 + TAIL)), TAIL)).toBeNull();
  });

  it('заголовок последовательности без размера не разобран; у OBU других типов нагрузка — до конца кадра', () => {
    const rest = random.bytes(40);
    for (const frame of [
      obu(1, SEQ, { size: false }),
      concat([obu(2, unhex('')), obu(1, rest, { size: false })]),
    ]) {
      expect(av1.plain(frame, TAIL)).toBeNull();
      expect(av1.sealed(frame, TAIL)).toBeNull();
      expect(av1.key(frame), 'ключевой не ушёл — о новом просят').toBe(true);
    }
    for (const type of [3, 4, 5, 6])
      expect(hex(travel(av1, obu(type, rest, { size: false })).out)).toBe(hex(obu(type, rest)));
  });

  it('в кадре не больше 256 OBU, считая выбрасываемые', () => {
    const tiles = (count: number) => concat(Array.from({ length: count }, () => obu(4, random.bytes(1))));
    const full = tiles(256);
    expect(hex(travel(av1, full).out)).toBe(hex(full));
    const wire = concat([tiles(255), obu(4, random.bytes(TAIL))]);
    expect(av1.sealed(wire, TAIL)).not.toBeNull();
    for (const type of [2, 4, 8, 15]) {
      expect(av1.plain(concat([obu(type, unhex('')), full]), TAIL), String(type)).toBeNull();
      expect(av1.sealed(concat([obu(type, unhex('')), wire]), TAIL), String(type)).toBeNull();
    }
    expect(av1.key(concat([obu(1, SEQ), full])), 'ключевой не ушёл — о новом просят').toBe(true);
  });

  it('лишние OBU разбор останавливают, а не удлиняют', () => {
    // Счёт обращений, а не время: дальше предела кадр не читается вовсе.
    let reads = 0;
    const counted = (unit: string) =>
      new Proxy(unhex(unit.repeat(5000)), {
        get(target, name) {
          if (typeof name === 'string' && /^\d+$/.test(name)) reads++;
          const value: unknown = Reflect.get(target, name, target);
          return typeof value === 'function' ? (value.bind(target) as unknown) : value;
        },
      });
    for (const unit of ['2200', '1200', '0a00', '260000'])
      for (const parse of [av1.plain, av1.sealed]) {
        reads = 0;
        expect(parse(counted(unit), TAIL), unit).toBeNull();
        expect(reads, unit).toBeLessThan(1000);
      }
  });

  it('запрещённый бит — у любого OBU, в том числе выбрасываемого; осталось пусто — не разобран', () => {
    const picture = obu(6, random.bytes(TAIL + 9));
    const forbidden = (frame: Uint8Array) => concat([new Uint8Array([frame[0]! | 0x80]), frame.subarray(1)]);
    for (const frame of [
      concat([obu(4, unhex('01')), forbidden(picture)]),
      concat([forbidden(obu(2, unhex(''))), picture]),
      concat([obu(2, unhex('')), obu(8, unhex('01')), obu(15, random.bytes(40))]),
    ]) {
      expect(av1.plain(frame, TAIL), hex(frame)).toBeNull();
      expect(av1.sealed(frame, TAIL), hex(frame)).toBeNull();
    }
  });

  it('пустая нагрузка типов 3 и 6 не открывает ничего; размер на приёме — LEB128 до 8 байт', () => {
    for (const type of [3, 6]) {
      const frame = concat([obu(type, unhex('')), obu(4, random.bytes(9))]);
      const { sent, out } = travel(av1, frame);
      expect(hex(sent.aad).startsWith(hex(new Uint8Array([(type << 3) | 2])) + '00000000' + '22')).toBe(true);
      expect(hex(out)).toBe(hex(frame));
      expect(hex(travel(av1, obu(type, unhex(''))).out), 'и последним').toBe(hex(obu(type, unhex(''))));
    }
    // Приёмный движок вправе переписать размер длиннее; декодеру — кратчайший.
    const payload = random.bytes(30);
    const { wire, sent } = travel(av1, obu(6, payload));
    const unit = parseObus(wire)![0]!.payload;
    const long = (bytes: number) =>
      concat([
        unhex('32'),
        new Uint8Array(bytes).map((_, i) => (i === 0 ? unit.length : 0) | (i < bytes - 1 ? 0x80 : 0)),
        unit,
      ]);
    for (const bytes of [2, 8]) {
      const got = av1.sealed(long(bytes), TAIL)!;
      expect(hex(got.aad)).toBe(hex(sent.aad));
      expect(hex(got.join(sent.body))).toBe(hex(obu(6, payload)));
    }
    expect(av1.sealed(long(9), TAIL)).toBeNull();
  });

  it('мусор вместо OBU — не разобран', () => {
    for (const bad of ['', '80', '8000', '34', '32', '32ff01', '3205aabb', '32ffffffffffffffffff01', '1200'])
      expect(av1.plain(unhex(bad), TAIL), bad).toBeNull();
    expect(av1.sealed(obu(6, new Uint8Array(TAIL - 1)), TAIL), 'короче хвоста').toBeNull();
    expect(av1.sealed(obu(6, new Uint8Array(TAIL)), TAIL)).not.toBeNull();
  });
});

describe('RED', () => {
  const block = (offset: number, data: Uint8Array) => ({ payloadType: 111, offset, data });

  it('разбор и сборка по RFC 2198: 14 бит сдвига и 10 бит длины', () => {
    const packet = buildRed([
      block(16383, random.bytes(5)),
      block(960, random.bytes(1023)),
      block(0, random.bytes(70)),
    ]);
    const blocks = parseRed(packet)!;
    expect(blocks.map((one) => [one.payloadType, one.offset, one.data.length])).toEqual([
      [111, 16383, 5],
      [111, 960, 1023],
      [111, 0, 70],
    ]);
    expect(hex(buildRed(blocks))).toBe(hex(packet));
    expect(hex(buildRed([block(960, unhex('01')), block(0, unhex('aabb'))]))).toBe(
      'ef0f0001' + '6f' + '01' + 'aabb',
    );
    expect(hex(redPacket([unhex('aabb')]))).toBe('6faabb');
  });

  it('оборванный заголовок и длина больше пакета — не разобран', () => {
    for (const bad of ['', 'ef0f', 'ef0f0001', 'ef0f00056f0102', 'ffffffff'])
      expect(parseRed(unhex(bad)), bad).toBeNull();
  });
});

describe('разборщики на мусоре', () => {
  property('не бросают исключений, не зацикливаются; разобранное собирается обратно', (seeded) => {
    const samples = {
      opus: seeded.bytes(40),
      vp8: concat([unhex(VP8_KEY), seeded.bytes(40)]),
      vp9: concat([unhex('82'), seeded.bytes(40)]),
      av1: concat([obu(2, unhex('')), obu(1, SEQ), obu(3, seeded.bytes(9)), obu(4, seeded.bytes(30))]),
    } as const;
    for (const [name, sample] of Object.entries(samples)) {
      const codec = layouts[name as keyof typeof samples];
      for (const input of garbage(seeded, sample)) {
        codec.key(input);
        const plain = codec.plain(input, TAIL);
        if (plain && input.length < 1000) travel(codec, input);
        codec.sealed(input, TAIL);
      }
    }
    for (const input of garbage(seeded, redPacket([seeded.bytes(9), seeded.bytes(20)]))) {
      const blocks = parseRed(input);
      if (blocks) expect(hex(buildRed(blocks)).length).toBeLessThanOrEqual(2 * input.length);
    }
  });
});
