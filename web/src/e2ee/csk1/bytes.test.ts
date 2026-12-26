// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  ascending,
  bytesToUuid,
  compare,
  concat,
  equal,
  fromBase64Url,
  label,
  Reader,
  toBase64Url,
  u16,
  u32,
  u8,
  uuidToBytes,
} from './bytes';
import { hex, property, sequence, toHex } from './test-kit';

describe('числа', () => {
  it('пишутся старшим байтом вперёд', () => {
    expect(toHex(u8(0xab))).toBe('ab');
    expect(toHex(u16(0x0102))).toBe('0102');
    expect(toHex(u32(0x01020304))).toBe('01020304');
    expect(toHex(u32(0xfffefdfc))).toBe('fffefdfc');
  });

  it('границы: крайние значения пишутся', () => {
    expect(toHex(concat(u8(0), u8(0xff)))).toBe('00ff');
    expect(toHex(concat(u16(0), u16(0xffff)))).toBe('0000ffff');
    expect(toHex(concat(u32(0), u32(0xffffffff)))).toBe('00000000ffffffff');
  });

  it.each([
    ['u8', u8, 0x100],
    ['u16', u16, 0x10000],
    ['u32', u32, 0x100000000],
  ] as const)('%s вне пределов, дробное и не число — RangeError', (_, write, over) => {
    for (const wrong of [-1, over, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => write(wrong)).toThrow(RangeError);
  });
});

describe('склейка и метка', () => {
  it('concat склеивает по порядку и отдаёт новый буфер', () => {
    const part = sequence(2, 1);
    const joined = concat(part, new Uint8Array(0), sequence(1, 9));
    expect(toHex(joined)).toBe('010209');
    joined[0] = 0xff;
    expect(toHex(part)).toBe('0102');
    expect(concat()).toHaveLength(0);
  });

  it('label — ASCII и нулевой байт в конце (§1)', () => {
    expect(toHex(label('csk1 ctx'))).toBe('63736b312063747800');
  });

  it('label: не ASCII, управляющий знак внутри и пустая — RangeError', () => {
    for (const wrong of ['csk1 ключ', 'csk1\u0000ctx', 'csk1 \u007f', 'é', '']) {
      expect(() => label(wrong)).toThrow(RangeError);
    }
  });
});

describe('сравнение', () => {
  it('equal: равные, разные в любом байте, разной длины', () => {
    const a = sequence(32);
    expect(equal(a, sequence(32))).toBe(true);
    for (let at = 0; at < 32; at++) {
      const b = sequence(32);
      b[at] = b[at]! ^ 1;
      expect(equal(a, b)).toBe(false);
    }
    expect(equal(a, sequence(31))).toBe(false);
    expect(equal(sequence(31), a)).toBe(false);
    expect(equal(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });

  it('compare — как байты без знака; начало меньше целого', () => {
    expect(compare(hex('7f'), hex('80'))).toBeLessThan(0);
    expect(compare(hex('ff00'), hex('00ff'))).toBeGreaterThan(0);
    expect(compare(hex('0102'), hex('0102'))).toBe(0);
    expect(compare(hex('01'), hex('0100'))).toBeLessThan(0);
    expect(compare(hex('0100'), hex('01'))).toBeGreaterThan(0);
  });
});

describe('порядок списка', () => {
  it('ascending: строго по возрастанию — без повторов; пустой и из одной записи — в порядке', () => {
    expect(ascending([])).toBe(true);
    expect(ascending([hex('80')])).toBe(true);
    expect(ascending([hex('01'), hex('7f'), hex('80')])).toBe(true);
    expect(ascending([hex('01'), hex('80'), hex('7f')])).toBe(false);
    expect(ascending([hex('01'), hex('01')])).toBe(false);
    expect(ascending([hex('01'), hex('02'), hex('02')])).toBe(false);
  });
});

describe('base64url', () => {
  it('без дополнения; знаки `-` и `_`; образцы RFC 4648 §10', () => {
    const samples: [string, string][] = [
      ['', ''],
      ['66', 'Zg'],
      ['666f', 'Zm8'],
      ['666f6f', 'Zm9v'],
      ['666f6f62', 'Zm9vYg'],
      ['666f6f6261', 'Zm9vYmE'],
      ['666f6f626172', 'Zm9vYmFy'],
      ['fbefbeff', '----_w'],
    ];
    for (const [bytes, text] of samples) {
      expect(toBase64Url(hex(bytes))).toBe(text);
      expect(toHex(fromBase64Url(text)!)).toBe(bytes);
    }
  });

  it('чужие знаки, дополнение, пробелы — null', () => {
    for (const wrong of ['Zg==', 'Zm8=', 'Zm9v+A', 'Zm9v/A', 'Zm 9v', 'Zm9v\n', 'Zm9я', 'Zm9v.']) {
      expect(fromBase64Url(wrong)).toBeNull();
    }
  });

  it('из JSON пришла не строка — null, а не исключение', () => {
    for (const wrong of [5, null, undefined, {}, ['Zg'], true] as unknown as string[])
      expect(fromBase64Url(wrong)).toBeNull();
  });

  it('длина 4k + 1 — null', () => {
    for (const wrong of ['A', 'Zm9vY', 'Zm9vYmFyA']) expect(fromBase64Url(wrong)).toBeNull();
  });

  it('ненулевые хвостовые биты — null: у одних байтов один вид', () => {
    expect(toHex(fromBase64Url('Zg')!)).toBe('66');
    for (const wrong of ['Zh', 'Zv', 'Zm9', 'Zm-']) expect(fromBase64Url(wrong)).toBeNull();
  });

  it('туда и обратно на случайных байтах', () =>
    property(50, (random) => {
      const bytes = random.bytes(random.int(0, 100));
      const text = toBase64Url(bytes);
      expect(text).toBe(Buffer.from(bytes).toString('base64url'));
      expect(toHex(fromBase64Url(text)!)).toBe(toHex(bytes));
    }));
});

describe('номер UUID', () => {
  const uuid = '01234567-89ab-cdef-0123-456789abcdef';

  it('16 байт и обратно', () => {
    expect(toHex(uuidToBytes(uuid)!)).toBe('0123456789abcdef0123456789abcdef');
    expect(bytesToUuid(hex('0123456789abcdef0123456789abcdef'))).toBe(uuid);
  });

  it('не канонический вид — null', () => {
    for (const wrong of [
      uuid.toUpperCase(),
      uuid.replaceAll('-', ''),
      `{${uuid}}`,
      `${uuid}0`,
      uuid.slice(1),
      `${uuid}\n`,
      uuid.replace('f', 'g'),
      '',
    ])
      expect(uuidToBytes(wrong)).toBeNull();
  });

  it('порядок байтов — порядок записи (RFC 9562), а не раскладка GUID', () => {
    expect(toHex(uuidToBytes('00112233-4455-6677-8899-aabbccddeeff')!)).toBe(
      '00112233445566778899aabbccddeeff',
    );
  });

  it('из JSON пришла не строка — null, а не исключение', () => {
    for (const wrong of [5, null, undefined, {}, [uuid], true] as unknown as string[])
      expect(uuidToBytes(wrong)).toBeNull();
  });

  it('обратно — только из 16 байт', () => {
    expect(() => bytesToUuid(sequence(15))).toThrow(RangeError);
    expect(() => bytesToUuid(sequence(17))).toThrow(RangeError);
  });
});

describe('Reader', () => {
  it('читает подряд; done — только когда прочитано всё', () => {
    const reader = new Reader(hex('01 0203 04050607 aabb cc'));
    expect(reader.u8()).toBe(1);
    expect(reader.u16()).toBe(0x0203);
    expect(reader.u32()).toBe(0x04050607);
    expect(toHex(reader.take(2)!)).toBe('aabb');
    expect(reader.done).toBe(false);
    expect(toHex(reader.rest())).toBe('cc');
    expect(reader.done).toBe(true);
    expect(toHex(reader.rest())).toBe('');
    expect(reader.done).toBe(true);
  });

  it('старший бит u32 не делает число отрицательным', () => {
    expect(new Reader(hex('ffffffff')).u32()).toBe(0xffffffff);
  });

  it('чтение за границей — null; дальше null всё, и done не наступает', () => {
    const reader = new Reader(hex('0102'));
    expect(reader.u32()).toBeNull();
    expect(reader.u8()).toBeNull();
    expect(reader.u16()).toBeNull();
    expect(reader.take(0)).toBeNull();
    expect(reader.rest()).toHaveLength(0);
    expect(reader.done).toBe(false);
  });

  it('take: отрицательная и дробная длина — null', () => {
    expect(new Reader(sequence(4)).take(-1)).toBeNull();
    expect(new Reader(sequence(4)).take(0.5)).toBeNull();
  });

  it('пустой вход: done сразу, а чтение портит', () => {
    const reader = new Reader(new Uint8Array(0));
    expect(reader.done).toBe(true);
    expect(reader.u8()).toBeNull();
    expect(reader.done).toBe(false);
  });

  it('take и rest — копии: правка исходного буфера их не меняет', () => {
    const source = sequence(4);
    const reader = new Reader(source);
    const head = reader.take(2)!;
    const tail = reader.rest();
    source.fill(0xff);
    expect(toHex(head)).toBe('0001');
    expect(toHex(tail)).toBe('0203');
  });
});
