// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { concat, hex, unhex } from './bytes';
import {
  complete,
  decodePsets,
  encodePsets,
  ppsIds,
  PsetsMemory,
  selfSufficient,
  spsId,
  type ParameterSet,
} from './codecs/psets';
import {
  garbage,
  h264Pps,
  h264Sps,
  h265Pps,
  h265Sps,
  h265Vps,
  nalOf,
  nalsOf,
  property,
  samples,
  ue,
} from './testing';

const texts = (sets: readonly ParameterSet[] | null | undefined) => sets?.map(hex) ?? null;
const SPS = h264Sps(0);
const PPS = h264Pps(0, 0);

describe('psets: запись и разбор', () => {
  it('туда-обратно: байты и порядок те же, остаток — всё после наборов', () => {
    const sets = [SPS, h264Sps(1), PPS];
    const encoded = encodePsets(sets)!;
    expect(hex(encoded.subarray(0, 3))).toBe('03' + SPS.length.toString(16).padStart(4, '0'));
    const parsed = decodePsets('h264', concat([encoded, unhex('aabbcc')]))!;
    expect(texts(parsed.sets)).toEqual(texts(sets));
    expect(hex(parsed.rest)).toBe('aabbcc');
    const h265 = [h265Vps(), h265Sps(), h265Pps(0)];
    expect(texts(decodePsets('h265', encodePsets(h265)!)!.sets)).toEqual(texts(h265));
  });

  it('наборов нет — один байт 00', () => {
    expect(hex(encodePsets([])!)).toBe('00');
    const parsed = decodePsets('h264', unhex('00aabb'))!;
    expect([parsed.sets, hex(parsed.rest)]).toEqual([[], 'aabb']);
  });

  it('пределы: 16 наборов и 4096 байт вместе со счётом и длинами', () => {
    const many = (count: number) => Array.from({ length: count }, () => PPS);
    expect(decodePsets('h264', encodePsets(many(16))!)!.sets).toHaveLength(16);
    expect(encodePsets(many(17))).toBeNull();
    const size = new Uint8Array([0, PPS.length]);
    const seventeen = concat([unhex('11'), ...many(17).flatMap((pps) => [size, pps])]);
    expect(decodePsets('h264', seventeen)).toBeNull();
    // Один набор: байт счёта, два байта длины и тело — вместе ровно 4096 и 4097.
    const big = (length: number) => concat([unhex('67'), new Uint8Array(length - 1).fill(7)]);
    const edge = encodePsets([big(4093)])!;
    expect(edge.length).toBe(4096);
    expect(decodePsets('h264', edge)!.sets[0]!.length).toBe(4093);
    expect(encodePsets([big(4094)])).toBeNull();
    expect(decodePsets('h264', concat([unhex('010ffe'), big(4094)]))).toBeNull();
    expect(encodePsets([unhex('')]), 'набор нулевой длины').toBeNull();
    expect(decodePsets('h264', unhex('010000'))).toBeNull();
  });

  it('обрыв на каждом байте — null, а не исключение', () => {
    const encoded = encodePsets([SPS, PPS])!;
    for (let i = 0; i < encoded.length; i++)
      expect(decodePsets('h264', encoded.subarray(0, i)), String(i)).toBeNull();
    expect(decodePsets('h264', encoded)!.rest.length).toBe(0);
  });

  it('в списке только наборы своего кодека', () => {
    const list = (nal: string) => concat([unhex('01'), new Uint8Array([0, nal.length / 2]), unhex(nal)]);
    for (const nal of ['0605ff80', '0910', '6588', '6d00', '40010c01', '420101', '440180'])
      expect(decodePsets('h264', list(nal)), `H.264: ${nal}`).toBeNull();
    for (const nal of ['67', '68', '27', '28']) expect(decodePsets('h264', list(nal))).not.toBeNull();
    for (const nal of ['6742c01f', '68ce3c80', '4e010500', '460150', '260180'])
      expect(decodePsets('h265', list(nal)), `H.265: ${nal}`).toBeNull();
    for (const nal of ['4001', '4201', '4401']) expect(decodePsets('h265', list(nal))).not.toBeNull();
  });

  property('на мусоре — null или верный разбор', (random) => {
    const inputs = garbage(random, encodePsets([SPS, PPS])!);
    // Правдоподобное начало: случайные байты почти всегда спотыкаются о первый же тип NAL.
    for (let i = 0; i < 400; i++)
      inputs.push(concat([new Uint8Array([1 + random.int(3), 0, random.int(6), 0x67]), random.nasty(30)]));
    for (const codec of ['h264', 'h265'] as const)
      for (const input of inputs) {
        const parsed = decodePsets(codec, input);
        if (parsed) expect(hex(concat([encodePsets(parsed.sets)!, parsed.rest]))).toBe(hex(input));
      }
  });

  it('полные наборы: SPS и PPS, у H.265 ещё VPS', () => {
    expect(complete('h264', [SPS, PPS])).toBe(true);
    expect(complete('h264', [PPS, SPS])).toBe(true);
    for (const sets of [[], [SPS], [PPS], [PPS, PPS]]) expect(complete('h264', sets)).toBe(false);
    const [vps, sps, pps] = [h265Vps(), h265Sps(), h265Pps(0)];
    expect(complete('h265', [vps, sps, pps])).toBe(true);
    for (const sets of [[], [sps, pps], [vps, pps], [vps, sps]]) expect(complete('h265', sets)).toBe(false);
  });
});

describe('номера в наборах', () => {
  it('на наборах каждого образца — те же, что прочёл ffmpeg', () => {
    let checked = 0;
    for (const { name, codec, frames } of samples)
      for (const [i, frame] of frames.entries()) {
        const all = nalsOf(frame.data);
        const types = codec === 'h264' ? [7, 8] : [32, 33, 34];
        const type = (nal: Uint8Array) => (codec === 'h264' ? nal[0]! & 31 : (nal[0]! >> 1) & 63);
        const sets = all.filter((nal) => types.includes(type(nal)));
        expect(sets.map(type), `${name} ${i}`).toEqual(frame.sets.map((set) => set.type));
        for (const [k, set] of sets.entries()) {
          const expected = frame.sets[k]!;
          if (expected.type === 7) expect(spsId(set), `${name} ${i}`).toBe(expected.sps);
          if (expected.type === 8) expect(ppsIds('h264', set), `${name} ${i}`).toEqual({ pps: expected.pps, sps: expected.sps }); // prettier-ignore
          if (expected.type === 34)
            expect(ppsIds('h265', set), `${name} ${i}`).toEqual({ pps: expected.pps });
          checked++;
        }
      }
    expect(checked).toBeGreaterThan(150);
  });

  it('границы номеров', () => {
    for (const [pps, sps] of [
      [0, 0],
      [1, 31],
      [255, 0],
      [255, 31],
    ] as const)
      // prettier-ignore
      expect(ppsIds('h264', h264Pps(pps, sps))).toEqual({ pps, sps });
    for (const id of [0, 1, 31]) expect(spsId(h264Sps(id))).toBe(id);
    for (const id of [0, 63]) expect(ppsIds('h265', h265Pps(id))).toEqual({ pps: id });
    expect(ppsIds('h264', h264Pps(256, 0))).toBeNull();
    expect(ppsIds('h264', h264Pps(0, 32))).toBeNull();
    expect(ppsIds('h265', h265Pps(64))).toBeNull();
    expect(spsId(h264Sps(32))).toBeNull();
  });

  it('набор из одного заголовка и оборванный посреди ue — null', () => {
    expect(ppsIds('h264', unhex('68'))).toBeNull();
    expect(ppsIds('h265', unhex('4401'))).toBeNull();
    expect(ppsIds('h265', unhex('44'))).toBeNull();
    expect(spsId(unhex('67'))).toBeNull();
    expect(spsId(unhex('6742c0'))).toBeNull();
    expect(spsId(unhex('6742c01f'))).toBeNull();
    expect(ppsIds('h264', unhex('6801')), 'семь нулей и единица — ue не дочитан').toBeNull();
    expect(ppsIds('h264', unhex('6880')), 'номер PPS есть, номера SPS нет').toBeNull();
    expect(ppsIds('h264', unhex('68c0')), 'а здесь есть оба').toEqual({ pps: 0, sps: 0 });
    expect(ppsIds('h264', unhex('6840')), 'номер PPS есть, номер SPS оборван').toBeNull();
    expect(spsId(unhex('6742c01f04'))).toBeNull();
  });

  it('байты эмуляции снимаются до чтения', () => {
    // Профиль и признаки нулевые: в потоке `00 00 03 01`, и без снятия эмуляции номер прочёлся бы не с того места.
    const sps = nalOf('67', '0'.repeat(16) + '00000001' + ue(7) + '1111');
    expect(hex(sps)).toMatch(/^6700000301/);
    expect(spsId(sps)).toBe(7);
  });

  property('на мусоре — null или число в пределах', (random) => {
    for (const input of garbage(random, h264Pps(200, 30))) {
      for (const codec of ['h264', 'h265'] as const) {
        const ids = ppsIds(codec, input);
        if (!ids) continue;
        expect(ids.pps).toBeLessThanOrEqual(codec === 'h264' ? 255 : 63);
        if (codec === 'h264') expect(ids.sps).toBeLessThanOrEqual(31);
      }
      expect(spsId(input) ?? 0).toBeLessThanOrEqual(31);
    }
  });
});

describe('самодостаточность ключевого кадра', () => {
  it('H.264: PPS с номером из слайса и SPS, который он называет', () => {
    expect(selfSufficient('h264', [h264Sps(3), h264Pps(9, 3)], 9)).toBe(true);
    expect(selfSufficient('h264', [h264Sps(3), h264Pps(9, 3)], 8), 'слайс называет другой PPS').toBe(false);
    expect(selfSufficient('h264', [h264Sps(3), h264Pps(9, 4)], 9), 'PPS называет другой SPS').toBe(false);
    expect(selfSufficient('h264', [h264Pps(9, 3)], 9)).toBe(false);
    expect(selfSufficient('h264', [h264Sps(3)], 9)).toBe(false);
    expect(selfSufficient('h264', [], 0)).toBe(false);
  });

  it('H.264: PPS с одним номером несколько — берётся последний читаемый', () => {
    const sps = h264Sps(3);
    expect(selfSufficient('h264', [sps, h264Pps(1, 4), h264Pps(1, 3)], 1)).toBe(true);
    expect(selfSufficient('h264', [sps, h264Pps(1, 3), h264Pps(1, 4)], 1)).toBe(false);
    expect(selfSufficient('h264', [sps, h264Pps(1, 3), unhex('68')], 1), 'оборванного как бы нет').toBe(true);
    expect(selfSufficient('h264', [unhex('6742'), h264Pps(1, 3)], 1), 'и оборванного SPS тоже').toBe(false);
  });

  it('H.265: PPS с номером из слайса и любые SPS и VPS', () => {
    const [vps, sps, pps] = [h265Vps(), h265Sps(), h265Pps(5, 14)];
    expect(selfSufficient('h265', [vps, sps, pps], 5)).toBe(true);
    expect(selfSufficient('h265', [vps, sps, pps], 6)).toBe(false);
    expect(selfSufficient('h265', [sps, pps], 5)).toBe(false);
    expect(selfSufficient('h265', [vps, pps], 5)).toBe(false);
  });
});

describe('память наборов одного потока', () => {
  const full = (id: number) => [h264Sps(id), h264Pps(id, id)];

  it('ключевой с наборами отдаёт свои, ключевой без наборов — те же из памяти', () => {
    const memory = new PsetsMemory();
    expect(texts(memory.next('h264', true, full(0), 0))).toEqual(texts(full(0)));
    expect(memory.next('h264', false, [], 0)).toEqual([]);
    expect(texts(memory.next('h264', true, [], 0))).toEqual(texts(full(0)));
  });

  it('память заменяется целиком: после ключевого с новыми номерами прежних наборов в ней нет', () => {
    const memory = new PsetsMemory();
    memory.next('h264', true, full(0), 0);
    expect(texts(memory.next('h264', true, full(1), 1))).toEqual(texts(full(1)));
    expect(texts(memory.next('h264', true, [], 1))).toEqual(texts(full(1)));
    expect(memory.next('h264', true, [], 0), 'слайс называет PPS из прежней памяти').toBeNull();
  });

  it('PPS в памяти называет SPS с другим номером — null', () => {
    const memory = new PsetsMemory();
    expect(memory.next('h264', true, [h264Sps(1), h264Pps(0, 0)], 0)).toBeNull();
    expect(memory.next('h264', true, [], 0)).toBeNull();
  });

  it('ключевой с одним PPS — null, следующий с полными наборами проходит', () => {
    const memory = new PsetsMemory();
    memory.next('h264', true, full(0), 0);
    expect(memory.next('h264', true, [h264Pps(0, 0)], 0)).toBeNull();
    expect(memory.next('h264', true, [], 0), 'в памяти — один PPS').toBeNull();
    expect(texts(memory.next('h264', true, full(0), 0))).toEqual(texts(full(0)));
  });

  it('дельта с PPS несёт его и заменяет память: следующий ключевой без наборов — null', () => {
    const memory = new PsetsMemory();
    memory.next('h264', true, full(0), 0);
    expect(texts(memory.next('h264', false, [h264Pps(2, 0)], 2))).toEqual([hex(h264Pps(2, 0))]);
    expect(memory.next('h264', true, [], 0)).toBeNull();
    expect(memory.next('h264', true, [], 2)).toBeNull();
  });

  it('дельта с полными наборами заменяет память целиком', () => {
    const memory = new PsetsMemory();
    memory.next('h264', true, full(0), 0);
    memory.next('h264', false, full(4), 4);
    expect(texts(memory.next('h264', true, [], 4))).toEqual(texts(full(4)));
  });

  it('пустая память — ключевой без наборов не уходит, дельта без наборов уходит', () => {
    expect(new PsetsMemory().next('h264', true, [], 0)).toBeNull();
    expect(new PsetsMemory().next('h264', false, [], 0)).toEqual([]);
  });

  it('два PPS с одним номером — сверяется последний', () => {
    const good = [h264Sps(3), h264Pps(1, 4), h264Pps(1, 3)];
    expect(texts(new PsetsMemory().next('h264', true, good, 1))).toEqual(texts(good));
    expect(new PsetsMemory().next('h264', true, [good[0]!, good[2]!, good[1]!], 1)).toBeNull();
  });

  it('больше пределов psets — null и у ключевого, и у дельты', () => {
    const many = [h264Sps(0), ...Array.from({ length: 16 }, () => h264Pps(0, 0))];
    expect(new PsetsMemory().next('h264', true, many, 0)).toBeNull();
    expect(new PsetsMemory().next('h264', false, many, 0)).toBeNull();
    expect(new PsetsMemory().next('h264', true, many.slice(0, 16), 0)).toHaveLength(16);
  });

  it('H.265: без VPS — null; номера SPS и VPS не сверяются', () => {
    expect(new PsetsMemory().next('h265', true, [h265Sps(), h265Pps(0)], 0)).toBeNull();
    const sets = [h265Vps('ac01'), h265Sps('0f01'), h265Pps(3, 14)];
    expect(texts(new PsetsMemory().next('h265', true, sets, 3))).toEqual(texts(sets));
  });

  it('память не держит окно в чужом буфере', () => {
    const memory = new PsetsMemory();
    const frame = concat(full(0));
    const [sps, pps] = [frame.subarray(0, full(0)[0]!.length), frame.subarray(full(0)[0]!.length)];
    memory.next('h264', true, [sps, pps], 0);
    frame.fill(0xff);
    expect(texts(memory.next('h264', true, [], 0))).toEqual(texts(full(0)));
  });
});
