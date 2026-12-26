// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { concat, hex, unhex } from './bytes';
import { layouts } from './codecs/index';
import { buildRed, parseRed, RED_BLOCK_MAX } from './codecs/red';
import { deriveFrameKeys, KIND } from './core';
import type { FrameOpener } from './frame';
import { H264_BLACK, isSfuFrame, OPUS_SILENCE, VP8_BLACK } from './sfu-frames';
import { duo, outcome, redPacket, Rng, trailerOf } from './testing';

const random = new Rng(3);
const frames = Array.from({ length: 24 }, (_, i) => random.bytes(80 + i));
/** Пакет `i` потока: основной кадр и до двух предыдущих. */
const packetAt = (i: number, redundant = 2) => redPacket(frames.slice(Math.max(0, i - redundant), i + 1));
const at = (i: number) => ({ rtpTimestamp: 5000 + i * 960 });
const unitsOf = (packet: Uint8Array) => parseRed(packet)!.map((block) => hex(block.data));
const dataOf = (opened: Awaited<ReturnType<FrameOpener['open']>>) =>
  opened.ok ? hex(opened.data) : opened.reason;

describe('RED у отправителя', () => {
  it('первый пакет: блок зашифрован, длины заголовков пересчитаны, туда-обратно', async () => {
    const { sealer, opener } = await duo(KIND.microphone);
    const wire = (await sealer.seal('red', packetAt(0), at(0)))!;
    expect(parseRed(wire)!.map((block) => block.data.length)).toEqual([80 + 13]);
    expect(dataOf(await opener.open('red', wire, at(0)))).toBe(hex(packetAt(0)));
  });

  it('избыточный блок — сохранённая единица того же кадра, байт в байт; на него счётчик не тратится', async () => {
    const { sealer } = await duo(KIND.microphone);
    const sent: string[] = [];
    for (let i = 0; i < frames.length; i++) {
      const wire = (await sealer.seal('red', packetAt(i), at(i)))!;
      const units = unitsOf(wire);
      expect(units).toHaveLength(Math.min(i, 2) + 1);
      expect(units.slice(0, -1)).toEqual(sent.slice(-2));
      expect(trailerOf(unhex(units.at(-1)!))).toEqual([1, i]);
      sent.push(units.at(-1)!);
    }
    expect(sealer.counters).toMatchObject({ sealed: frames.length, 'red-miss': 0 });
  });

  it('промах памяти: избыточного блока в пакете нет, а основные идут подряд без пропуска счётчика', async () => {
    const { sealer, opener } = await duo(KIND.microphone);
    const first = (await sealer.seal('red', packetAt(5), at(5)))!;
    expect(unitsOf(first)).toHaveLength(1);
    expect(sealer.counters['red-miss']).toBe(2);
    const second = (await sealer.seal('red', packetAt(6), at(6)))!;
    expect(unitsOf(second)).toHaveLength(2);
    expect(sealer.counters['red-miss']).toBe(3);
    expect([first, second].map((wire) => trailerOf(wire))).toEqual([[1, 0], [1, 1]]); // prettier-ignore
    expect(dataOf(await opener.open('red', second, at(6)))).toBe(hex(packetAt(6, 1)));
  });

  it('помнит 16 последних кадров', async () => {
    const { sealer } = await duo(KIND.microphone);
    for (let i = 0; i < 17; i++) await sealer.seal('red', redPacket([frames[i]!]), at(i));
    const old = (offset: number, i: number) => ({ payloadType: 111, offset: offset * 960, data: frames[i]! });
    const packet = buildRed([old(17, 0), old(16, 1), old(0, 17)]);
    expect(unitsOf((await sealer.seal('red', packet, at(17)))!)).toHaveLength(2);
    expect(sealer.counters['red-miss']).toBe(1);
  });

  it('метка RTP переходит через 2³² — память находит кадр', async () => {
    const { sealer } = await duo(KIND.microphone);
    const a = (await sealer.seal('red', redPacket([frames[0]!]), { rtpTimestamp: 0xffffff00 }))!;
    const b = (await sealer.seal('red', redPacket([frames[0]!, frames[1]!]), { rtpTimestamp: 0x000002c0 }))!;
    expect(unitsOf(b)[0]).toBe(unitsOf(a)[0]);
    expect(sealer.counters['red-miss']).toBe(0);
  });

  it('единица длиннее 1023 байт избыточной не становится, ровно 1023 — становится', async () => {
    const { sealer } = await duo(KIND.screenAudio);
    const [big, edge, next] = [
      random.bytes(RED_BLOCK_MAX - 12),
      random.bytes(RED_BLOCK_MAX - 13),
      frames[0]!,
    ];
    await sealer.seal('red', redPacket([big]), at(0));
    await sealer.seal('red', redPacket([edge]), at(1));
    const wire = (await sealer.seal('red', redPacket([big, edge, next]), at(2)))!;
    expect(parseRed(wire)!.map((block) => block.data.length)).toEqual([1023, next.length + 13]);
    expect(sealer.counters['red-miss']).toBe(1);
  });

  it('без метки времени пакета память не работает: избыточных блоков нет', async () => {
    const { sealer } = await duo(KIND.microphone);
    await sealer.seal('red', redPacket([frames[0]!]));
    expect(unitsOf((await sealer.seal('red', redPacket([frames[0]!, frames[1]!], 0)))!)).toHaveLength(1);
    expect(sealer.counters['red-miss']).toBe(1);
  });

  it('не RED — наружу ничего', async () => {
    const { sealer } = await duo(KIND.microphone);
    expect(await sealer.seal('red', unhex('ef0f'), at(0))).toBeNull();
    expect(sealer.counters).toMatchObject({ malformed: 1, 'key-unsendable': 0, sealed: 0 });
    expect(sealer.keyFrameWanted()).toBe(false);
  });

  it('смена поколения между пакетами: избыточный — прежним ключом, основной — новым; оба читаются', async () => {
    const { sealer, opener, key, receive } = await duo(KIND.microphone, {
      generation: 255,
      order: 'enforce',
    });
    await opener.open('red', (await sealer.seal('red', packetAt(0), at(0)))!, at(0));
    const lost = (await sealer.seal('red', packetAt(1), at(1)))!;
    const next = await deriveFrameKeys(random.bytes(32), 256);
    receive.add(next);
    key.activate(next);
    const wire = (await sealer.seal('red', packetAt(2, 1), at(2)))!;
    expect(parseRed(wire)!.map((block) => trailerOf(block.data))).toEqual([[255, 1], [0, 0]]); // prettier-ignore
    expect(dataOf(await opener.open('red', wire, at(2)))).toBe(hex(packetAt(2, 1)));
    expect(outcome(await opener.open('red', lost, at(1))), 'его кадр уже отдан избыточным').toBe(
      'replay-seen',
    );
    expect(opener.counters.order).toBe(0);
  });
});

describe('RED у приёмника', () => {
  const stream = async (count: number, redundant = 2) => {
    const pair = await duo(KIND.microphone);
    const wires: Uint8Array[] = [];
    for (let i = 0; i < count; i++)
      wires.push((await pair.sealer.seal('red', packetAt(i, redundant), at(i)))!);
    return { ...pair, wires };
  };

  it('без потерь избыточные блоки уже отданных кадров вырезаны', async () => {
    const { opener, wires } = await stream(4);
    for (const [i, wire] of wires.entries())
      expect(dataOf(await opener.open('red', wire, at(i)))).toBe(hex(packetAt(i, 0)));
    expect(opener.counters).toMatchObject({ ok: 4, 'red-kept': 0, 'red-cut': 5, order: 0, 'replay-seen': 0 });
  });

  it('блок потерянного кадра остаётся и считается отданным: опоздавший основной — replay-seen', async () => {
    const { opener, wires } = await stream(3);
    await opener.open('red', wires[0]!, at(0));
    expect(dataOf(await opener.open('red', wires[2]!, at(2)))).toBe(hex(redPacket([frames[1]!, frames[2]!])));
    expect(opener.counters).toMatchObject({ 'red-kept': 1, 'red-cut': 1 });
    expect(outcome(await opener.open('red', wires[1]!, at(1)))).toBe('replay-seen');
  });

  it('испорченный избыточный вырезан, пакет жив; испорченный основной — отказ всему пакету', async () => {
    const { opener, wires, receive } = await stream(3);
    const cut = wires[1]!.slice();
    cut[10]! ^= 1; // внутри избыточного блока
    expect(dataOf(await opener.open('red', cut, at(1)))).toBe(hex(packetAt(1, 0)));
    expect(opener.counters).toMatchObject({ 'red-cut': 1, auth: 0 });
    expect(receive.live(1)[0]!.failures).toBe(1);
    const bad = wires[2]!.slice();
    bad[bad.length - 8]! ^= 1;
    expect(outcome(await opener.open('red', bad, at(2)))).toBe('auth');
    expect(opener.counters.auth).toBe(1);
    expect(receive.live(1)[0]!.window.check(0), 'избыточные отвергнутого пакета не тронуты').toBe('fresh');
  });

  it('сервер разрезал RED на Opus: каждый блок открывается как Opus, дважды — нет', async () => {
    const { opener, wires } = await stream(3, 1);
    // Второй пакет потерян: его кадр сервер достаёт из избыточного блока третьего.
    const blocks = [parseRed(wires[0]!)![0]!, parseRed(wires[2]!)![0]!, parseRed(wires[2]!)![1]!];
    for (const [i, { data }] of blocks.entries())
      expect(dataOf(await opener.open('opus', data, at(i)))).toBe(hex(frames[i]!));
    expect(await opener.open('opus', blocks[1]!.data, at(1))).toEqual({
      ok: false,
      reason: 'replay-seen',
      kid: 1,
    });
  });

  it('блок короче хвоста и пустой блок: избыточный вырезан, основной — malformed', async () => {
    const { opener, wires } = await stream(1);
    const unit = parseRed(wires[0]!)![0]!.data;
    const block = (data: Uint8Array, offset = 0) => ({ payloadType: 111, offset, data });
    for (const junk of [unhex(''), random.bytes(12)])
      expect(outcome(await opener.open('red', buildRed([block(unit, 960), block(junk)]), at(1)))).toBe(
        'malformed',
      );
    const packet = buildRed([block(unhex(''), 1920), block(random.bytes(12), 960), block(unit)]);
    expect(dataOf(await opener.open('red', packet, at(0)))).toBe(hex(packetAt(0)));
  });

  it('подменённый сдвиг избыточного блока: count считает, enforce вырезает', async () => {
    const { opener, wires } = await stream(3, 1);
    // Сдвиг 960 → 3000: кадр второго пакета выдан за более ранний, чем первый.
    const shifted = wires[2]!.slice();
    shifted[1] = 3000 >> 6;
    shifted[2] = ((3000 & 0x3f) << 2) | (shifted[2]! & 3);
    await opener.open('red', wires[0]!, at(0));
    await opener.open('red', shifted, at(2));
    expect(opener.counters).toMatchObject({ order: 1, 'red-kept': 1 });

    const strict = await duo(KIND.microphone, { order: 'enforce' });
    await strict.opener.open('red', wires[0]!, at(0));
    expect(dataOf(await strict.opener.open('red', shifted, at(2)))).toBe(hex(packetAt(2, 0)));
    expect(strict.opener.counters).toMatchObject({ ok: 2, order: 1, 'red-kept': 0, 'red-cut': 1 });
    expect(
      outcome(await strict.opener.open('red', wires[1]!, at(1))),
      'вырезанный по порядку не отмечен',
    ).toBe('cfe1');
  });
});

describe('кадры-заглушки медиасервера', () => {
  it('проходят открытыми только при точном совпадении, в том числе единственным блоком RED', async () => {
    expect([OPUS_SILENCE.length, VP8_BLACK.length]).toEqual([80, 31]);
    const { opener } = await duo(KIND.microphone);
    const via = async (codec: Parameters<typeof isSfuFrame>[0], frame: Uint8Array) =>
      outcome(await opener.open(codec, frame));
    expect(await via('opus', OPUS_SILENCE)).toBe('sfu');
    expect(await via('red', concat([unhex('6f'), OPUS_SILENCE]))).toBe('sfu');
    expect(opener.counters.sfu).toBe(2);
    for (let i = 0; i < 80; i++) {
      const almost = OPUS_SILENCE.slice();
      almost[i]! ^= 1;
      expect(await via('opus', almost)).not.toBe('sfu');
      expect(await via('red', concat([unhex('6f'), almost]))).not.toBe('sfu');
    }
    expect(await via('opus', OPUS_SILENCE.subarray(0, 79))).not.toBe('sfu');
    expect(await via('opus', concat([OPUS_SILENCE, unhex('00')]))).not.toBe('sfu');
    expect(await via('red', redPacket([OPUS_SILENCE, OPUS_SILENCE])), 'два блока').not.toBe('sfu');
    expect(await via('red', OPUS_SILENCE)).not.toBe('sfu');
    expect(await via('red', concat([unhex('ef'), OPUS_SILENCE])), 'заголовок избыточного блока').not.toBe(
      'sfu',
    );
  });

  it('чёрный кадр — только под своим кодеком', async () => {
    const { opener } = await duo(KIND.camera);
    expect(outcome(await opener.open('vp8', VP8_BLACK))).toBe('sfu');
    expect(outcome(await opener.open('h264', H264_BLACK))).toBe('sfu');
    for (const [codec, frame] of [
      ['vp9', VP8_BLACK],
      ['h265', H264_BLACK],
      ['h264', VP8_BLACK],
    ] as const)
      // prettier-ignore
      expect(outcome(await opener.open(codec, frame)), codec).not.toBe('sfu');
  });
});

describe('Opus', () => {
  it('шифруется целиком: метка 8 байт и хвост 5', async () => {
    const { sealer, opener } = await duo(KIND.microphone);
    for (const size of [1, 3, 160, 1275]) {
      const frame = random.bytes(size);
      const wire = (await sealer.seal('opus', frame))!;
      expect(wire.length).toBe(size + 13);
      expect(hex(layouts.opus.sealed(wire, 13)!.aad)).toBe('');
      expect(dataOf(await opener.open('opus', wire))).toBe(hex(frame));
    }
  });
});
