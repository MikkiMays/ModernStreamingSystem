// @vitest-environment node
import process from 'node:process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acceptCard,
  buildKey,
  type Bytes,
  compare,
  freshGeneration,
  pairKey,
  sealBox,
  uuidToBytes,
} from '..';
import { sequence } from '../test-kit';
import { createIdentity } from './identity';
import { Lane } from './lane';
import { Meeting, ROOM } from './testing/meeting';

/**
 * Замер скорости, а не проверка: порогов нет, числа — в журнал шага. Часы здесь — настоящие, поэтому в обычный прогон
 * он не входит: `E2EE_SHELL_SPEED=1 npx vitest run src/e2ee/csk1/shell/speed.test.ts`.
 */
const jobs: number[] = [];

/** Мерить каждое задание каждой очереди: от начала до конца, вместе с ожиданием WebCrypto. */
function measure(): void {
  jobs.length = 0;
  const push = Reflect.get(Lane.prototype, 'push') as Lane['push'];
  vi.spyOn(Lane.prototype, 'push').mockImplementation(function (this: Lane, urgency, job) {
    push.call(this, urgency, async (at) => {
      const began = performance.now();
      try {
        await job(at);
      } finally {
        jobs.push(performance.now() - began);
      }
    });
  });
}
const sorted = () => jobs.toSorted((a, b) => a - b);
const quantile = (share: number) => sorted()[Math.floor(share * (jobs.length - 1))]!;
const summary = (took: number) => ({
  jobs: jobs.length,
  tookMs: Math.round(took),
  perJobMs: Number((took / jobs.length).toFixed(3)),
  medianMs: Number(quantile(0.5).toFixed(3)),
  p95Ms: Number(quantile(0.95).toFixed(3)),
  maxMs: Number(quantile(1).toFixed(1)),
});

describe.runIf(process.env.E2EE_SHELL_SPEED)('скорость', { timeout: 600_000 }, () => {
  afterEach(() => void vi.restoreAllMocks());

  it('встреча из 64 строк: все входят за 200 мс', async () => {
    measure();
    const meeting = new Meeting({ frameMs: null });
    const began = performance.now();
    for (let i = 0; i < 64; i++) {
      meeting.join();
      if (i % 8 === 7) await meeting.clock.advance(25);
    }
    await meeting.run(8000);
    const took = performance.now() - began;
    console.info('64 rows start', { ...summary(took), perRowMs: Math.round(took / 64) });
    expect(await meeting.deaf()).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('240 сообщений key за минуту от одной строки при 64 участниках', async () => {
    const meeting = new Meeting({ frameMs: null });
    for (let i = 0; i < 63; i++) meeting.join();
    const member = '99999999-0000-4000-8000-000000000000';
    const link = { k: Uint8Array.from(sequence(16, 0x40)), gen: 0 };
    const loud = await createIdentity({ room: ROOM, member, name: 'Loud', avatar: null, link });
    meeting.core.enter(member);
    meeting.core.transport(member).connect();
    meeting.core.post(member, { kind: 'card', data: loud.card.bytes });
    await meeting.run(8000);

    const [receiver, ...others] = meeting.inside();
    const accept = (it: { member: string; transport: { posted: { data: Uint8Array }[] } }) =>
      acceptCard(it.transport.posted[0]!.data as Bytes, loud.room, uuidToBytes(it.member)!);
    const mine = (await accept(receiver!))!;
    const rest = (await Promise.all(others.map(accept))).map((card) => card!.hid);
    const list = [mine.hid, ...rest].sort(compare);
    const pair = await pairKey(loud.ek.privateKey, mine.ekKey);
    const packets = [];
    for (let g = 1; g <= 240; g++) {
      const generation = await freshGeneration(loud.room, loud.card.helloId, g, sequence(32, g));
      const body = await buildKey({ g, run: g, list }, loud.card, loud.ik.privateKey);
      const box = await sealBox(pair, body, mine, generation, crypto.getRandomValues(new Uint8Array(12)));
      packets.push({ type: 'packet', kind: 'key', from: member, data: body.bytes, box } as const);
    }
    // Остальные молчат: меряется одна очередь.
    for (const { session } of others) session.stop();
    receiver!.inputs.length = 0;
    measure();
    for (const packet of packets) {
      receiver!.transport.inject(packet);
      await meeting.clock.advance(250);
    }
    const busy = jobs.reduce((sum, ms) => sum + ms, 0);
    console.info('240 key a minute', { ...summary(busy), share: `${((busy / 60_000) * 100).toFixed(2)}%` });
    expect(receiver!.inputs.filter((input) => input === 'key opened').length).toBeGreaterThan(200);
    expect(meeting.faults()).toEqual([]);
  });
});
