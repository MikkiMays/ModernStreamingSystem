// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Member } from '../state';
import { sequence } from '../test-kit';
import { CARD_BYTES_MAX, Entrance, isRow } from './entrance';
import { createIdentity } from './identity';
import type { MediaEvent, TransportEvent } from './ports';

const [ANNA, BORIS] = ['1', '2'].map((digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`) as [
  Member,
  Member,
];
/** Не имена строк: не тот вид, не тот регистр, не строка. */
const NAMES: readonly unknown[] = [
  ...['', 'row', '__proto__', 'constructor', `${ANNA} `, `{${ANNA}}`, ANNA.replaceAll('-', '')],
  ...[ANNA.replace('4000', '400A'), undefined, null, 7, {}, [ANNA]],
];

function entrance() {
  const metrics: string[] = [];
  return { metrics, entrance: new Entrance((name) => metrics.push(name)) };
}
/** Чего тип не допускает, а адаптер мог бы передать. */
const loose = (event: unknown) => event as TransportEvent & MediaEvent;

describe('имена строк проверяются на входе', () => {
  it('имя строки — только канонический UUID', () => {
    for (const name of [ANNA, BORIS, 'abcdef01-2345-6789-abcd-ef0123456789']) expect(isRow(name)).toBe(true);
    for (const name of NAMES) expect(isRow(name)).toBe(false);
  });

  it('снимок: негодная строка отброшена и посчитана, остальные поданы как были', () => {
    const { entrance: gate, metrics } = entrance();
    const good = [
      { member: ANNA, inside: true },
      { member: BORIS, inside: false },
    ];
    const bad = [...NAMES.map((member) => ({ member, inside: true })), null, 'row', { member: ANNA }];
    const event = loose({ type: 'snapshot', seq: 4, rows: [good[0], ...bad, good[1]], telegram: true });
    expect(gate.transport(event)).toEqual({ type: 'snapshot', seq: 4, rows: good, telegram: true });
    expect(metrics).toEqual(bad.map(() => 'row_bad'));
  });

  it('карточка и пакет, названные негодным именем, дальше не идут', () => {
    const { entrance: gate, metrics } = entrance();
    for (const name of NAMES) {
      expect(gate.transport(loose({ type: 'card', member: name, card: sequence(300) }))).toBeNull();
      const packet = { type: 'packet', kind: 'key', from: name, data: sequence(100), box: null };
      expect(gate.transport(loose(packet))).toBeNull();
    }
    expect(metrics).toEqual(NAMES.flatMap(() => ['row_bad', 'row_bad']));
  });

  it('ответ на чтение карточек: взято только спрошенное и годное', () => {
    const { entrance: gate, metrics } = entrance();
    const card = sequence(300);
    const answer = [
      { member: ANNA, card },
      { member: BORIS, card },
      ...NAMES.map((member) => ({ member, card })),
      null,
      { member: ANNA, card: 'text' },
    ];
    expect(gate.cards(answer, [ANNA])).toEqual([{ member: ANNA, card }]);
    expect(metrics).toEqual([
      ...['card_unasked'],
      ...NAMES.map(() => 'row_bad'),
      ...['row_bad', 'event_bad'],
    ]);
  });

  it('события слоя медиа — тоже', () => {
    const { entrance: gate, metrics } = entrance();
    for (const name of NAMES) {
      const row = { member: name, generation: 1 };
      expect(gate.media(loose({ type: 'exhausted', ...row }))).toBeNull();
      expect(gate.media(loose({ type: 'first-open', ...row, at: 1 }))).toBeNull();
      expect(gate.media(loose({ type: 'key-refused', ...row }))).toBeNull();
      expect(gate.media(loose({ type: 'no-key', member: name, kid: 1 }))).toBeNull();
    }
    expect(new Set(metrics)).toEqual(new Set(['row_bad']));
  });
});

describe('вид события проверяется на входе', () => {
  it('годные события проходят, лишних полей не несут', () => {
    const { entrance: gate, metrics } = entrance();
    const [data, box] = [sequence(80), sequence(60)];
    const events: TransportEvent[] = [
      { type: 'gap' },
      { type: 'socket', connected: false },
      { type: 'card', member: ANNA, card: data },
      { type: 'snapshot', seq: 0, rows: [], telegram: false },
      ...(['key', 'need', 'beat', 'ask', 'hist'] as const).flatMap((kind): TransportEvent[] => [
        { type: 'packet', kind, from: BORIS, data, box: null },
        { type: 'packet', kind, from: BORIS, data, box },
      ]),
    ];
    for (const event of events) expect(gate.transport(loose({ ...event, extra: 1 }))).toEqual(event);
    const media: MediaEvent[] = [
      { type: 'started' },
      { type: 'counter', generation: 2 },
      { type: 'no-key', member: ANNA, kid: 255 },
      { type: 'first-open', member: ANNA, generation: 3, at: 5.5 },
      { type: 'exhausted', member: ANNA, generation: 3 },
      { type: 'key-refused', member: ANNA, generation: 3 },
    ];
    for (const event of media) expect(gate.media(event)).toEqual(event);
    expect(metrics).toEqual([]);
  });

  it('незнакомый вид события и пакета, не те поля — отброшены и посчитаны', () => {
    const { entrance: gate, metrics } = entrance();
    const packet = { type: 'packet', kind: 'key', from: BORIS, data: sequence(9), box: null };
    const snapshot = { type: 'snapshot', seq: 1, rows: [], telegram: false };
    const odd: unknown[] = [
      ...[undefined, null, 7, 'gap', {}, [], { type: 'unknown' }, { type: 'toString' }],
      ...[{ type: 'socket' }, { type: 'socket', connected: 1 }],
      ...['', 'card', 'profile', 'hold', 'toString', '__proto__', undefined, 5].map((kind) => ({
        ...packet,
        kind,
      })),
      ...[undefined, 'text', [1, 2], new ArrayBuffer(3), { length: 3 }].map((data) => ({ ...packet, data })),
      ...[undefined, 'text', [1, 2]].map((box) => ({ ...packet, box })),
      ...[undefined, 'text', null].map((card) => ({ type: 'card', member: ANNA, card })),
      ...[undefined, null, 'rows', { length: 1 }].map((rows) => ({ ...snapshot, rows })),
      ...[undefined, '7', Number.NaN, 0.5].map((seq) => ({ ...snapshot, seq })),
      { ...snapshot, telegram: undefined },
    ];
    for (const event of odd) expect(gate.transport(loose(event)), JSON.stringify(event)).toBeNull();
    expect(metrics).toEqual(odd.map(() => 'event_bad'));
    metrics.length = 0;
    const media: unknown[] = [
      ...[undefined, { type: 'unknown' }, { type: 'counter' }, { type: 'counter', generation: -1 }],
      ...[
        { type: 'exhausted', member: ANNA },
        { type: 'no-key', member: ANNA, kid: 256 },
      ],
      { type: 'first-open', member: ANNA, generation: 1, at: Number.NaN },
    ];
    for (const event of media) expect(gate.media(loose(event)), JSON.stringify(event)).toBeNull();
    expect(metrics).toEqual(media.map(() => 'event_bad'));
  });

  it('байты карточки — своя копия, из события и из ответа на чтение', () => {
    const { entrance: gate, metrics } = entrance();
    const [event, answered] = [sequence(300), sequence(300, 7)];
    const passed = gate.transport({ type: 'card', member: ANNA, card: event }) as { card: Uint8Array };
    const [taken] = gate.cards([{ member: ANNA, card: answered }], [ANNA])!;
    for (const bytes of [event, answered]) structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    expect(passed.card).toEqual(sequence(300));
    expect(taken!.card).toEqual(sequence(300, 7));
    expect(metrics).toEqual([]);
  });

  it('байты карточки, которых не прочесть, — event_bad, а не исключение; прочие в ответе взяты', () => {
    const { entrance: gate, metrics } = entrance();
    const gone = sequence(300);
    structuredClone(gone.buffer, { transfer: [gone.buffer] });
    const good = { member: BORIS, card: sequence(300) };
    for (const card of [
      gone,
      new Uint8Array(CARD_BYTES_MAX + 1),
      new DataView(new ArrayBuffer(300)),
      'text',
    ]) {
      expect(gate.transport(loose({ type: 'card', member: ANNA, card }))).toBeNull();
      expect(gate.cards([{ member: ANNA, card }, good], [ANNA, BORIS])).toEqual([good]);
    }
    expect(metrics).toEqual(Array(8).fill('event_bad'));
  });

  it('самая длинная карточка проходит: предел — тот же, что у приёмки', async () => {
    const link = { k: sequence(16, 1), gen: 0 };
    const name = 'я'.repeat(60);
    const { card } = await createIdentity({ room: BORIS, member: ANNA, name, avatar: sequence(32), link });
    expect(card.bytes).toHaveLength(CARD_BYTES_MAX);
    const { entrance: gate } = entrance();
    expect(gate.transport({ type: 'card', member: ANNA, card: card.bytes })).not.toBeNull();
  });

  it('ответ на чтение: null — не удалось; не список — тоже, и посчитано', () => {
    const { entrance: gate, metrics } = entrance();
    expect(gate.cards(null, [ANNA])).toBeNull();
    expect(metrics).toEqual([]);
    for (const answer of [undefined, 'cards', { length: 0 }]) expect(gate.cards(answer, [ANNA])).toBeNull();
    expect(metrics).toEqual(['event_bad', 'event_bad', 'event_bad']);
  });

  it('ответ ядра на команду: незнакомый — ответа нет', () => {
    const { entrance: gate, metrics } = entrance();
    for (const result of ['ok', 'rate', 'rejected', 'lost']) expect(gate.result(result)).toBe(result);
    expect(metrics).toEqual([]);
    for (const result of [undefined, 'OK', 1]) expect(gate.result(result)).toBe('lost');
    expect(metrics).toEqual(['event_bad', 'event_bad', 'event_bad']);
  });
});
