// @vitest-environment node
import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Bytes, concat, label, u32, u8, uuidToBytes } from './bytes';
import {
  buildFileNote,
  contentSize,
  FILE_CHUNK_BYTES,
  FILE_MAX_BYTES,
  FILE_TAG_BYTES,
  type FileNote,
  openFile,
  readFileNote,
  sealedSize,
  sealFileChunk,
} from './file';
import { flip, hex, patch, property, ROOM, sequence, toHex } from './test-kit';

const ID = '0f1e2d3c-4b5a-4697-8877-665544332211';
const OTHER_ID = '0f1e2d3c-4b5a-4697-8877-665544332212';
const KEY = sequence(32, 0x40);
const WHOLE = FILE_CHUNK_BYTES + FILE_TAG_BYTES;
const MOST = 104_832_000;

/** Кусок файла, запечатанный второй раз — средствами Node и по раскладке из описания. */
function chunk(
  index: number,
  last: boolean,
  plain: Uint8Array,
  { key = KEY, room = ROOM, id = ID } = {},
): Bytes {
  const nonce = concat(new Uint8Array(7), u32(index), u8(last ? 1 : 0));
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(concat(label('csk1 file'), room, uuidToBytes(id)!));
  return new Uint8Array(Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]));
}
/** Содержимое — куски: от нулевого, последний помечен. */
function chunksOf(content: Uint8Array): Bytes[] {
  const count = Math.ceil(content.length / FILE_CHUNK_BYTES);
  return Array.from({ length: count }, (_, i) =>
    chunk(i, i === count - 1, content.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES)),
  );
}
const padded = (file: Uint8Array, content = contentSize(file.length)!) => {
  const all = new Uint8Array(content);
  all.set(file);
  return all;
};

/** Открыть и собрать; `null` — повреждён. Куски сети — какие угодно. */
async function opened(
  sealed: Bytes,
  size: number,
  { key = KEY, room = ROOM, id = ID, piece = 100_000 } = {},
): Promise<Uint8Array | null> {
  const given: Uint8Array[] = [];
  async function* pieces() {
    for (let at = 0; at < sealed.length; at += piece) yield sealed.slice(at, at + piece);
  }
  const whole = await openFile({ id, key, size }, room, pieces(), (plain) => void given.push(plain.slice()));
  return whole ? new Uint8Array(Buffer.concat(given)) : null;
}
const same = (a: Uint8Array | null, b: Uint8Array) => a !== null && Buffer.from(a).equals(Buffer.from(b));

describe('размер на сервере', () => {
  it('ступени: с 1 КиБ, каждая на двадцатую крупнее, в целых числах', () => {
    const steps = [1024];
    while (steps.length < 12) steps.push(contentSize(steps.at(-1)! + 1)!);
    expect(steps).toEqual([1024, 1076, 1130, 1187, 1247, 1310, 1376, 1445, 1518, 1594, 1674, 1758]);
    for (const step of steps) expect(contentSize(step)).toBe(step);
    expect([0, 1, 1023].map((size) => contentSize(size))).toEqual([1024, 1024, 1024]);
  });

  it('ступень за пределом заменяет сам предел, а файл за ним не идёт', () => {
    expect(sealedSize(MOST)).toBe(FILE_MAX_BYTES);
    expect(FILE_MAX_BYTES - MOST).toBe(25_600);
    expect([contentSize(MOST - 1_000_000), contentSize(MOST), contentSize(MOST + 1)]).toEqual([
      MOST,
      MOST,
      null,
    ]);
  });

  it('предел сервера ниже — берётся он; выше своего не берут', () => {
    const fits = (limit: number) => contentSize(contentSize(0, limit) === null ? 0 : limit - 2000, limit);
    for (const limit of [5_000_000, WHOLE * 3, WHOLE * 3 + 16, WHOLE * 3 + 17]) {
      const content = fits(limit)!;
      expect(sealedSize(content)).toBeLessThanOrEqual(limit);
      expect(sealedSize(content + 1)).toBeGreaterThan(limit);
    }
    expect(contentSize(MOST + 1, 2 * FILE_MAX_BYTES)).toBeNull();
    expect([0, 16].map((limit) => contentSize(0, limit))).toEqual([null, null]);
    expect(contentSize(0, 17)).toBe(1);
  });

  it('прибавка — не больше двадцатой и мелочи на округление', () =>
    property(200, (random) => {
      const size = random.int(1024, MOST);
      const content = contentSize(size)!;
      expect(content).toBeGreaterThanOrEqual(size);
      expect(content).toBeLessThanOrEqual(Math.ceil(size * 1.05) + 1);
    }));
});

describe('запечатать и открыть', () => {
  it.each([0, 1, 1023, 1024, 65_535, 65_536, 65_537, 131_072, 200_001])('файл в %i байт', async (size) => {
    const file = sequence(size, 7);
    const content = padded(file);
    const sealed = concat(...chunksOf(content));
    expect(sealed.length).toBe(sealedSize(content.length));
    const own: Bytes[] = [];
    const count = Math.ceil(content.length / FILE_CHUNK_BYTES);
    for (let i = 0; i < count; i++) {
      const plain = content.slice(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES);
      own.push(await sealFileChunk(KEY, { room: ROOM, id: ID }, i, i === count - 1, plain));
    }
    expect(same(concat(...own), sealed)).toBe(true);
    for (const piece of [sealed.length, WHOLE, WHOLE - 1, 4099])
      expect(same(await opened(sealed, size, { piece }), file)).toBe(true);
  });

  it('последний кусок бывает и полным — и лишнего пустого за ним нет', async () => {
    const content = sequence(2 * FILE_CHUNK_BYTES);
    const sealed = concat(...chunksOf(content));
    expect(sealed.length).toBe(2 * WHOLE);
    expect(same(await opened(sealed, content.length), content)).toBe(true);
  });

  it('ступени получатель не знает: содержимое любой длины, лишь бы вмещало файл', async () => {
    const file = sequence(5000);
    for (const content of [5000, 5001, 70_000]) {
      const sealed = concat(...chunksOf(padded(file, content)));
      expect(same(await opened(sealed, 5000), file)).toBe(true);
    }
  });

  it('байты за размером отрезаны, а не разобраны: нули там или нет', async () => {
    const content = sequence(70_000, 1);
    expect(same(await opened(concat(...chunksOf(content)), 69_000), content.subarray(0, 69_000))).toBe(true);
    expect(same(await opened(concat(...chunksOf(content)), 3), content.subarray(0, 3))).toBe(true);
  });
});

describe('повреждён', () => {
  const size = 3 * FILE_CHUNK_BYTES - 5000;
  const content = padded(sequence(size, 3), 3 * FILE_CHUNK_BYTES - 100);
  const [a, b, c] = chunksOf(content) as [Bytes, Bytes, Bytes];
  const part = (i: number) => content.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES);

  it('верный — открывается: остальное здесь отличается от него одним нарушением', async () => {
    expect(same(await opened(concat(a, b, c), size), content.subarray(0, size))).toBe(true);
  });

  it.each<[string, () => Bytes]>([
    ['куски переставлены', () => concat(b, a, c)],
    ['кусок выброшен', () => concat(a, c)],
    ['первый выброшен', () => concat(b, c)],
    ['кусок повторён', () => concat(a, a, c)],
    ['кусок послан дважды', () => concat(a, b, b, c)],
    ['хвост обрезан по границе куска', () => concat(a, b)],
    ['остался один кусок', () => a],
    ['обрезано внутри последнего', () => concat(a, b, c).slice(0, -1)],
    ['обрезано внутри среднего', () => concat(a, b).slice(0, -1000)],
    ['лишний байт в конце', () => concat(a, b, c, u8(0))],
    ['лишний кусок в конце', () => concat(a, b, c, c)],
    [
      'лишняя пустая метка в конце',
      () => concat(a, b, chunk(2, false, part(2)), chunk(3, true, new Uint8Array(0))),
    ],
    ['последний не помечен последним', () => concat(a, b, chunk(2, false, part(2)))],
    ['последним помечен и средний', () => concat(a, chunk(1, true, part(1)), c)],
    ['последним помечен и первый', () => concat(chunk(0, true, part(0)), b, c)],
    ['кусок под чужим номером', () => concat(a, chunk(2, false, part(1)), c)],
    ['средний кусок неполон', () => concat(a, chunk(1, false, part(1).subarray(0, 1000)), c)],
    ['ничего', () => new Uint8Array(0)],
    ['одна метка', () => chunk(0, true, new Uint8Array(0))],
    ['меньше метки', () => c.slice(0, 15)],
    ['кусок другого файла', () => concat(a, chunk(1, false, part(1), { id: OTHER_ID }), c)],
    ['кусок другой встречи', () => concat(a, chunk(1, false, part(1), { room: sequence(16, 9) }), c)],
    ['кусок под другим ключом', () => concat(a, chunk(1, false, part(1), { key: sequence(32, 9) }), c)],
  ])('%s', async (_, make) => {
    for (const piece of [1_000_000, WHOLE, 40_000]) expect(await opened(make(), 1, { piece })).toBeNull();
  });

  it('содержимого меньше, чем назвало сообщение', async () => {
    expect(await opened(concat(a, b, c), content.length)).not.toBeNull();
    expect(await opened(concat(a, b, c), content.length + 1)).toBeNull();
  });

  it('другой ключ, номер файла или встреча', async () => {
    for (const wrong of [{ key: flip(KEY, 255) }, { id: OTHER_ID }, { room: flip(ROOM) }])
      expect(await opened(concat(a, b, c), size, wrong)).toBeNull();
  });

  it('перемена любого байта — целиком на малом файле и в случайном месте большого', async () => {
    const small = concat(...chunksOf(padded(sequence(10), 40)));
    for (let at = 0; at < small.length; at++) expect(await opened(flip(small, at * 8 + 3), 10)).toBeNull();
    const large = concat(a, b, c);
    await property(20, async (random) =>
      expect(await opened(flip(large, random.int(0, large.length * 8 - 1)), size)).toBeNull(),
    );
  });

  it('длиннее предела не дочитывают, как бы верно оно ни было запечатано', async () => {
    const plain = new Uint8Array(FILE_CHUNK_BYTES);
    const fits = Math.floor(FILE_MAX_BYTES / WHOLE);
    let asked = 0;
    async function* endless() {
      for (;;) yield chunk(asked++, false, plain);
    }
    expect(await openFile({ id: ID, key: KEY, size: 1 }, ROOM, endless(), () => {})).toBe(false);
    expect(asked).toBe(fits + 1);
  }, 60_000);

  it('оборвалась сеть — это не «повреждён», а её ошибка', async () => {
    async function* broken() {
      yield a;
      throw new TypeError('network');
    }
    await expect(openFile({ id: ID, key: KEY, size: 1 }, ROOM, broken(), () => {})).rejects.toThrow(
      'network',
    );
  });
});

it('неверное запечатать нельзя: такого получатель не примет', async () => {
  const place = { room: ROOM, id: ID };
  const full = new Uint8Array(FILE_CHUNK_BYTES);
  for (const wrong of [
    () => sealFileChunk(KEY, place, 0, false, full.slice(1)),
    () => sealFileChunk(KEY, place, 0, true, new Uint8Array(0)),
    () => sealFileChunk(KEY, place, 0, true, new Uint8Array(FILE_CHUNK_BYTES + 1)),
    () => sealFileChunk(KEY.slice(1), place, 0, true, full),
    () => sealFileChunk(KEY, { room: ROOM.slice(1), id: ID }, 0, true, full),
    () => sealFileChunk(KEY, { room: ROOM, id: ID.toUpperCase() }, 0, true, full),
  ])
    await expect(wrong()).rejects.toThrow(RangeError);
});

describe('сообщение о файле', () => {
  const note: FileNote = { id: ID, key: KEY, size: 1_234_567, name: 'отчёт за май.pdf' };
  const utf8 = (text: string) => new TextEncoder().encode(text);
  const body = (size: Bytes, name: Uint8Array, version = 1) =>
    concat(u8(version), uuidToBytes(ID)!, KEY, size, new Uint8Array(name));
  const u64 = (size: number) => concat(u32(0), u32(size));

  it('раскладка — как описана, и читается обратно', () => {
    const payload = buildFileNote(note);
    expect(toHex(payload)).toBe(toHex(body(u64(note.size), utf8(note.name))));
    expect(readFileNote(payload)).toEqual(note);
  });

  it('незнакомый первый байт — не поломка, а новая версия', () => {
    for (const version of [0, 2, 255]) expect(readFileNote(body(u64(1), utf8('a'), version))).toBe('newer');
    expect(readFileNote(u8(2))).toBe('newer');
  });

  it.each<[string, Bytes]>([
    ['пусто', new Uint8Array(0)],
    ['один первый байт', u8(1)],
    ['оборвано на размере', body(u64(1), new Uint8Array(0)).slice(0, -1)],
    ['имени нет', body(u64(1), new Uint8Array(0))],
    ['имя длиннее 1024 байт', body(u64(1), new Uint8Array(1025).fill(0x61))],
    ['имя — не UTF-8', body(u64(1), Uint8Array.of(0x61, 0xff))],
    ['имя оборвано посреди знака', body(u64(1), utf8('я').slice(0, 1))],
    ['размер больше, чем помещается в файл', body(u64(MOST + 1), utf8('a'))],
    ['размер в старших байтах', body(concat(u32(1), u32(1)), utf8('a'))],
    ['размер — 2^64 − 1', body(hex('ffffffffffffffff'), utf8('a'))],
  ])('не разобрать: %s', (_, payload) => expect(readFileNote(payload)).toBeNull());

  it('на краях: пустой файл, самый большой, имя в байт и в 1024', () => {
    for (const [size, name] of [
      [0, 'a'],
      [MOST, 'я'.repeat(512)],
    ] as const) {
      const edge = { ...note, size, name };
      expect(readFileNote(buildFileNote(edge))).toEqual(edge);
    }
  });

  it('имя отдаётся как есть, с меткой порядка байтов и скрытыми знаками: чистит его тот, кто показывает', () => {
    const name = '\ufeffсчёт\u202efdp.exe';
    expect(readFileNote(buildFileNote({ ...note, name }))).toMatchObject({ name });
  });

  it('негодное не собирается', () => {
    for (const wrong of [
      { name: '' },
      { name: 'я'.repeat(513) },
      { name: 'half \ud83d' },
      { size: MOST + 1 },
      { size: -1 },
      { size: 1.5 },
      { key: KEY.slice(1) },
      { id: ID.toUpperCase() },
      { id: `${ID} ` },
    ])
      expect(() => buildFileNote({ ...note, ...wrong })).toThrow(RangeError);
  });

  it('ни ключа, ни имени в словах ошибки', () => {
    for (const wrong of [{ name: 'secret name \ud83d' }, { id: 'secret' }, { key: sequence(31) }])
      try {
        buildFileNote({ ...note, ...wrong });
        expect.unreachable();
      } catch (error) {
        expect(String(error)).not.toMatch(/secret|404142/);
      }
  });

  it('прочитанное — своя память: чужая правка байтов его не меняет', () => {
    const payload = buildFileNote(note);
    const read = readFileNote(payload);
    payload.set(patch(payload, 0, new Uint8Array(payload.length).fill(0xff)));
    expect(read).toEqual(note);
  });
});
