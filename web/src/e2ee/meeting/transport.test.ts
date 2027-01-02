import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import type { Ack, Command, Snapshot } from '../../api/types';
import type { E2eePacket, SendOptions, WireSignal } from '../../core/e2ee-wire';
import { toBase64Url } from '../csk1';
import type { PostCommand, TransportEvent } from '../csk1/shell';
import { createTransport, type KeysWire, type WireTransport } from './transport';

type Bytes = Uint8Array<ArrayBuffer>;
const bytes = (...values: number[]): Bytes => Uint8Array.from(values);
const text = (...values: number[]) => toBase64Url(bytes(...values));
const row = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const [ANNA, BORIS, VERA] = [row(1), row(2), row(3)] as const;

type Person = Pick<Snapshot['participants'][number], 'id' | 'status' | 'service'>;
const person = (
  id: string,
  status: Person['status'] = 'CONNECTED',
  service: string | null = null,
): Person => ({
  ...{ id, status, service },
});
const snapshot = (sequence: number, ...participants: Person[]) =>
  ({ sequence, participants }) as unknown as Snapshot;

/** Канал встречи под рукой теста: команды и чтения ждут его слова. */
class FakeWire implements KeysWire {
  connected = true;
  latest: Snapshot | null = snapshot(1, person(ANNA));
  readonly sent: { command: Command; options?: SendOptions; ok(): void; fail(error: unknown): void }[] = [];
  readonly asked: { members: readonly string[]; answer(cards: unknown): void; fail(): void }[] = [];
  readonly reads: ((snapshot: Snapshot | null) => void)[] = [];
  readonly listeners = new Set<(signal: WireSignal) => void>();

  send(command: Command, options?: SendOptions): Promise<Ack> {
    return new Promise((resolve, reject) => {
      const ack = { commandId: command.commandId, ok: true, sequence: 1, value: null };
      this.sent.push({ command, options, ok: () => resolve(ack), fail: reject });
    });
  }
  cards(members: readonly string[]): Promise<{ member: string; card: string }[]> {
    return new Promise((resolve, reject) => {
      const answer = (cards: unknown) => resolve(cards as { member: string; card: string }[]);
      this.asked.push({ members, answer, fail: () => reject(new Error('offline')) });
    });
  }
  reread(): Promise<Snapshot | null> {
    return new Promise((resolve) => this.reads.push(resolve));
  }
  subscribe(listener: (signal: WireSignal) => void): () => void {
    this.listeners.add(listener);
    listener({ type: 'socket', connected: this.connected });
    if (this.latest) listener({ type: 'snapshot', snapshot: this.latest });
    return () => void this.listeners.delete(listener);
  }
  tell(signal: WireSignal): void {
    for (const listener of [...this.listeners]) listener(signal);
  }
  socket(connected: boolean): void {
    this.tell({ type: 'socket', connected });
  }
  packet(packet: Partial<E2eePacket>): void {
    this.tell({ type: 'packet', packet: { kind: 'beat', from: BORIS, data: '', box: null, ...packet } });
  }
}

let wire: FakeWire;
let transport: WireTransport;
let events: TransportEvent[];
/** Дать обещаниям дойти. */
const soon = () => vi.advanceTimersByTimeAsync(0);
const answered = async (promise: Promise<unknown>) => {
  let value: unknown = 'pending';
  void promise.then((got) => (value = got));
  await soon();
  return value;
};
const key = (over: Partial<PostCommand> = {}): PostCommand => ({ kind: 'key', data: bytes(1, 2), ...over });
const refusal = (status: number, code = 'X') => new ApiError(status, code, 'слова отказа');

beforeEach(() => {
  vi.useFakeTimers();
  wire = new FakeWire();
  transport = createTransport(wire);
  events = [];
  transport.subscribe((event) => events.push(event));
  events.length = 0;
});
afterEach(() => {
  transport.close();
  vi.useRealTimers();
});

describe('команда ядру', () => {
  it('уходит командой встречи: вид — в option, байты — base64url, поля — только своего вида', () => {
    const box = bytes(0xfb, 0xff);
    void transport.post(key({ boxes: new Map([[BORIS, box]]), only: true, to: [VERA] }));
    void transport.post({ kind: 'need', data: bytes(3), to: [BORIS, VERA], only: true, boxes: new Map() });
    void transport.post({ kind: 'beat', data: bytes(4) });
    void transport.post({ kind: 'card', data: bytes(5) });
    void transport.post({ kind: 'ask', data: bytes(6), to: [BORIS] });
    void transport.post({ kind: 'hist', data: bytes(7), to: [VERA] });
    const [first, ...rest] = wire.sent.map(({ command: { commandId, ...command } }) => {
      expect(commandId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      return command;
    });
    expect(first).toStrictEqual({
      ...{ type: 'e2ee.post', option: 'key', data: 'AQI' },
      ...{ boxes: { [BORIS]: '-_8' }, only: true },
    });
    expect(rest).toStrictEqual([
      { type: 'e2ee.post', option: 'need', data: 'Aw', to: [BORIS, VERA] },
      { type: 'e2ee.post', option: 'beat', data: 'BA' },
      { type: 'e2ee.post', option: 'card', data: 'BQ' },
      { type: 'e2ee.post', option: 'ask', data: 'Bg', to: [BORIS] },
      { type: 'e2ee.post', option: 'hist', data: 'Bw', to: [VERA] },
    ]);
    expect(new Set(wire.sent.map(({ command }) => command.commandId)).size).toBe(6);
  });

  it('байты взяты до возврата: вызывающий вправе стереть их сразу', () => {
    const [data, box] = [bytes(7, 7), bytes(8, 8)];
    void transport.post(key({ data, boxes: new Map([[BORIS, box]]) }));
    data.fill(0);
    box.fill(0);
    expect(wire.sent[0]!.command).toMatchObject({ data: text(7, 7), boxes: { [BORIS]: text(8, 8) } });
  });

  /*
    Дорога — по тому, откуда придёт ответ (Р-198): на `key` и карточку отвечает само ядро, тем же запросом; на `need` и
    `ask` — участник, и только сокетом. Ответ на `ask` ждут другие: он идёт как `key`.
  */
  it.each(['key', 'card', 'hist'] as const)(
    '%s без сокета уходит: ответ вернётся тем же запросом',
    async (kind) => {
      wire.socket(false);
      const answer = transport.post({ kind, data: bytes(1) });
      expect(wire.sent).toHaveLength(1);
      expect(wire.sent[0]!.options?.socketOnly ?? false).toBe(false);
      wire.sent[0]!.ok();
      expect(await answer).toBe('ok');
    },
  );

  it.each(['need', 'beat', 'ask'] as const)(
    '%s без сокета — `lost` сразу и не уходит ни сейчас, ни когда он войдёт',
    async (kind) => {
      wire.socket(false);
      expect(await answered(transport.post({ kind, data: bytes(1) }))).toBe('lost');
      wire.socket(true);
      await soon();
      expect(wire.sent).toHaveLength(0);
      void transport.post({ kind, data: bytes(1) });
      expect(wire.sent).toHaveLength(1);
    },
  );

  it('при живом сокете мимо него вправе уйти всё, кроме `need` и `ask`', () => {
    const kinds = ['key', 'card', 'beat', 'hist', 'need', 'ask'] as const;
    for (const kind of kinds) void transport.post({ kind, data: bytes(1), to: [BORIS] });
    const around = kinds.filter((_, i) => !wire.sent[i]!.options?.socketOnly);
    expect(around).toEqual(['key', 'card', 'beat', 'hist']);
  });

  it('самый длинный ответ `hist` — 128 записей — помещается в команду', async () => {
    const answer = transport.post({ kind: 'hist', data: new Uint8Array(16_384), to: [BORIS] });
    expect(wire.sent).toHaveLength(1);
    wire.sent[0]!.ok();
    expect(await answer).toBe('ok');
  });

  it('сокет оборвался, пока команда в пути, — ответ тот, что придёт: повтор ушёл бы второй раз', async () => {
    const answer = transport.post(key());
    wire.socket(false);
    expect(await answered(answer)).toBe('pending');
    wire.sent[0]!.ok();
    expect(await answer).toBe('ok');
  });

  it.each([
    ['429', refusal(429, 'RATE_LIMITED'), 'rate'],
    ['предел частоты без статуса', refusal(400, 'RATE_LIMITED'), 'rate'],
    ['400', refusal(400, 'INVALID_COMMAND'), 'rejected'],
    ['409', refusal(409), 'rejected'],
    ['413', refusal(413), 'rejected'],
    ['401', refusal(401), 'lost'],
    ['503', refusal(503), 'lost'],
    ['обрыв', new TypeError('offline'), 'lost'],
    ['срок', new DOMException('late', 'TimeoutError'), 'lost'],
    ['не ошибка вовсе', undefined, 'lost'],
  ])('отказ ядра или связи: %s', async (_, error, result) => {
    const answer = transport.post(key());
    wire.sent[0]!.fail(error);
    expect(await answer).toBe(result);
    expect(wire.reads).toHaveLength(0);
  });

  it.each([
    ['у строки уже есть другая', refusal(409, 'E2EE_CARD_TAKEN'), 'rejected'],
    ['400', refusal(400, 'INVALID_COMMAND'), 'lost'],
    ['другой 409', refusal(409, 'CONFLICT'), 'lost'],
    ['413', refusal(413), 'lost'],
    ['429', refusal(429), 'rate'],
  ])('своя карточка: `rejected` — только когда место занято другой (%s)', async (_, error, result) => {
    const answer = transport.post({ kind: 'card', data: bytes(1) });
    wire.sent[0]!.fail(error);
    expect(await answer).toBe(result);
  });

  it('карточка, которую повтор не спасёт, посчитана отдельно от обрыва связи', async () => {
    const errors = [
      refusal(400),
      refusal(409, 'CONFLICT'),
      refusal(413),
      refusal(503),
      new TypeError('offline'),
    ];
    for (const error of [...errors, refusal(410), refusal(409, 'E2EE_CARD_TAKEN')]) {
      const answer = transport.post({ kind: 'card', data: bytes(1) });
      wire.sent.at(-1)!.fail(error);
      await answer;
    }
    // У других видов на то же есть `rejected`.
    const key400 = transport.post(key());
    wire.sent.at(-1)!.fail(refusal(400));
    await key400;
    expect(transport.stats()).toEqual({
      ...{ post_card_hopeless: 3, post_card_lost: 6, post_card_rejected: 1, post_key_rejected: 1 },
    });
  });

  it.each([403, 404, 410])(
    '%d — `lost`, и встреча перечитывает снимок: конец объявит она',
    async (status) => {
      const answers = [transport.post(key()), transport.post(key())];
      for (const { fail } of wire.sent) fail(refusal(status));
      expect(await Promise.all(answers)).toEqual(['lost', 'lost']);
      // Оба отказа — об одном: пока снимок читается, второй раз его не просят.
      expect(wire.reads).toHaveLength(1);
      wire.reads[0]!(null);
      await soon();
      const later = transport.post(key());
      wire.sent[2]!.fail(refusal(status));
      expect(await later).toBe('lost');
      expect(wire.reads).toHaveLength(2);
      // Сеанс снимка не просил — и события о нём нет.
      expect(events).toEqual([]);
    },
  );

  it('слишком длинная не уходит: `rejected` и счётчик', async () => {
    const boxes = new Map(Array.from({ length: 80 }, (_, n) => [row(n), new Uint8Array(400)]));
    expect(await transport.post(key({ boxes }))).toBe('rejected');
    expect(wire.sent).toHaveLength(0);
    expect(transport.stats()).toMatchObject({ post_key_oversize: 1 });
  });

  it('канал бросил вместо обещания — всё равно ответ, а не исключение', async () => {
    wire.send = () => {
      throw new Error('broken');
    };
    await expect(transport.post(key())).resolves.toBe('lost');
  });
});

describe('чтение карточек', () => {
  it('никого не назвали — пусто и без запроса', async () => {
    await expect(transport.readCards([])).resolves.toEqual([]);
    expect(wire.asked).toHaveLength(0);
  });

  it('по 64 строки, один запрос за другим', async () => {
    const members = Array.from({ length: 130 }, (_, n) => row(n));
    const answer = transport.readCards(members);
    for (const [at, size] of [64, 64, 2].entries()) {
      await soon();
      expect(wire.asked.map((it) => it.members.length)).toEqual([64, 64, 2].slice(0, at + 1));
      expect(wire.asked[at]!.members).toHaveLength(size);
      wire.asked[at]!.answer(wire.asked[at]!.members.map((member) => ({ member, card: text(at) })));
    }
    const cards = (await answer)!;
    expect(cards.map(({ member }) => member)).toEqual(members);
    expect(cards[129]).toEqual({ member: row(129), card: bytes(2) });
  });

  it('любой запрос не удался — `null`, и дальше не спрашивают', async () => {
    const answer = transport.readCards(Array.from({ length: 130 }, (_, n) => row(n)));
    wire.asked[0]!.answer([]);
    await soon();
    wire.asked[1]!.fail();
    expect(await answer).toBeNull();
    expect(wire.asked).toHaveLength(2);
  });

  it('карточка враждебной строки чтения не ломает: у неё пусто, у остальных — их карточки', async () => {
    const members = Array.from({ length: 6 }, (_, n) => row(n));
    const answer = transport.readCards(members);
    const broken = ['A', 'A===', 'не base64', 42, null];
    wire.asked[0]!.answer([
      ...broken.map((card, n) => ({ member: row(n), card })),
      { member: row(5), card: text(9, 9) },
    ]);
    expect(await answer).toEqual([
      ...broken.map((_, n) => ({ member: row(n), card: bytes() })),
      { member: row(5), card: bytes(9, 9) },
    ]);
    expect(transport.stats()).toMatchObject({ card_bad: 5 });
  });

  it('строка, которую не спрашивали, и запись не по форме отброшены', async () => {
    const answer = transport.readCards([ANNA]);
    wire.asked[0]!.answer([{ member: BORIS, card: text(1) }, null, { member: ANNA, card: text(2) }]);
    expect(await answer).toEqual([{ member: ANNA, card: bytes(2) }]);
    expect(transport.stats()).toMatchObject({ card_unasked: 2 });
  });

  it('ответ — не список: чтение не удалось', async () => {
    const answer = transport.readCards([ANNA]);
    wire.asked[0]!.answer({});
    expect(await answer).toBeNull();
  });
});

describe('снимок по просьбе', () => {
  const seqs = () => events.map((event) => (event.type === 'snapshot' ? event.seq : event.type));

  it('ответ приходит и тогда, когда номер прежний', async () => {
    transport.readSnapshot();
    expect(events).toEqual([]);
    wire.reads[0]!(snapshot(1, person(ANNA)));
    await soon();
    expect(seqs()).toEqual([1]);
  });

  it('просьба во время чтения — ещё одно, начатое после неё; несколько просьб — одно на всех', async () => {
    transport.readSnapshot();
    transport.readSnapshot();
    transport.readSnapshot();
    expect(wire.reads).toHaveLength(1);
    wire.reads[0]!(snapshot(2));
    await soon();
    expect(wire.reads).toHaveLength(2);
    wire.reads[1]!(snapshot(3));
    await soon();
    // Прочитанное раньше просьбы отдано тоже: при медленной связи иначе не доходило бы ничего.
    expect(seqs()).toEqual([2, 3]);
    expect(wire.reads).toHaveLength(2);
  });

  it('не удалось — повтор через 1, 2, 4 и дальше 5 с; новая просьба повтора не торопит', async () => {
    transport.readSnapshot();
    for (const [failed, pause] of [1000, 2000, 4000, 5000, 5000].entries()) {
      expect(wire.reads).toHaveLength(failed + 1);
      wire.reads[failed]!(null);
      await soon();
      transport.readSnapshot();
      await vi.advanceTimersByTimeAsync(pause - 1);
      expect(wire.reads).toHaveLength(failed + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(wire.reads).toHaveLength(6);
    wire.reads[5]!(snapshot(7));
    await soon();
    expect(seqs()).toEqual([7]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wire.reads).toHaveLength(6);
    // Удалось — счёт пауз сначала.
    transport.readSnapshot();
    wire.reads[6]!(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(wire.reads).toHaveLength(8);
  });

  it('сокет оборван — ожидание снято: ни повтора, ни ответа; без сокета просьба пуста', async () => {
    transport.readSnapshot();
    wire.reads[0]!(null);
    await soon();
    wire.socket(false);
    transport.readSnapshot();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wire.reads).toHaveLength(1);
    expect(seqs()).toEqual(['socket']);
  });

  it('сокет оборван и вошёл снова, пока чтение шло: прежний ответ не в счёт, новой просьбе — новое чтение', async () => {
    transport.readSnapshot();
    wire.socket(false);
    wire.socket(true);
    transport.readSnapshot();
    wire.reads[0]!(snapshot(2));
    await soon();
    expect(seqs()).toEqual(['socket', 'socket']);
    expect(wire.reads).toHaveLength(2);
    wire.reads[1]!(null);
    // Паузы — с первой: прежнее соединение не в счёт.
    await vi.advanceTimersByTimeAsync(1000);
    expect(wire.reads).toHaveLength(3);
    wire.reads[2]!(snapshot(3));
    await soon();
    expect(seqs()).toEqual(['socket', 'socket', 3]);
  });

  it('чтение отклонено, а не `null`, — то же, что не удалось', async () => {
    const reread = vi.spyOn(wire, 'reread').mockRejectedValueOnce(new Error('x'));
    transport.readSnapshot();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reread).toHaveBeenCalledTimes(2);
  });
});

describe('события', () => {
  it('подписка — сразу сокет и последний снимок', () => {
    wire.tell({ type: 'snapshot', snapshot: snapshot(4, person(BORIS)) });
    const greeting: TransportEvent[] = [];
    transport.subscribe((event) => greeting.push(event));
    expect(greeting).toEqual([
      { type: 'socket', connected: true },
      { type: 'snapshot', seq: 4, rows: [{ member: BORIS, inside: true }], telegram: false },
    ]);
  });

  it('снимка ещё не было — только сокет', () => {
    wire = new FakeWire();
    [wire.latest, wire.connected] = [null, false];
    const greeting: TransportEvent[] = [];
    createTransport(wire).subscribe((event) => greeting.push(event));
    expect(greeting).toEqual([{ type: 'socket', connected: false }]);
  });

  it('снимок: все строки; внутри — люди, которые входят, на связи или переподключаются', () => {
    const statuses = ['WAITING', 'JOINING', 'CONNECTED', 'RECOVERING', 'LEFT', 'EXPIRED', 'REMOVED'] as const;
    const people = statuses.map((status, n) => person(row(n), status));
    wire.tell({ type: 'snapshot', snapshot: snapshot(5, ...people, person(row(9), 'CONNECTED', 'music')) });
    const [event] = events as [Extract<TransportEvent, { type: 'snapshot' }>];
    expect(event.rows.map(({ inside }) => inside)).toEqual([
      ...[false, true, true, true, false, false, false],
      false,
    ]);
    expect(event.rows.map(({ member }) => member)).toEqual([...people.map(({ id }) => id), row(9)]);
  });

  it('сокет, пропуск, карточка и пакеты всех видов — в порядке канала', () => {
    wire.socket(false);
    wire.tell({ type: 'gap' });
    wire.tell({ type: 'card', member: BORIS, data: text(1) });
    wire.packet({ kind: 'key', data: text(2), box: text(3) });
    wire.packet({ kind: 'need', from: VERA, data: text(4) });
    wire.packet({ kind: 'beat', data: text(5) });
    wire.packet({ kind: 'ask', data: text(6) });
    wire.packet({ kind: 'hist', from: VERA, data: text(7) });
    expect(events).toEqual([
      { type: 'socket', connected: false },
      { type: 'gap' },
      { type: 'card', member: BORIS, card: bytes(1) },
      { type: 'packet', kind: 'key', from: BORIS, data: bytes(2), box: bytes(3) },
      { type: 'packet', kind: 'need', from: VERA, data: bytes(4), box: null },
      { type: 'packet', kind: 'beat', from: BORIS, data: bytes(5), box: null },
      { type: 'packet', kind: 'ask', from: BORIS, data: bytes(6), box: null },
      { type: 'packet', kind: 'hist', from: VERA, data: bytes(7), box: null },
    ]);
  });

  it('чужой вид и то, что не раскодировать, отброшены со счётчиком; карточка — пустой', () => {
    for (const kind of ['card', 'profile', 'constructor', '']) wire.packet({ kind, data: text(1) });
    wire.packet({ data: 'A' });
    wire.packet({ kind: 'key', data: text(1), box: '*' });
    expect(events).toEqual([]);
    wire.tell({ type: 'card', member: BORIS, data: '*' });
    expect(events).toEqual([{ type: 'card', member: BORIS, card: bytes() }]);
    expect(transport.stats()).toEqual({ packet_kind: 4, packet_bad: 2, card_bad: 1 });
  });

  it('слушатель, который бросил, остальных не останавливает — и при подписке тоже', () => {
    const broken = vi.fn(() => {
      throw new Error('x');
    });
    expect(() => transport.subscribe(broken)).not.toThrow();
    const later: TransportEvent[] = [];
    transport.subscribe((event) => later.push(event));
    later.length = 0;
    expect(() => wire.tell({ type: 'gap' })).not.toThrow();
    expect(broken).toHaveBeenCalledTimes(3);
    expect([events, later]).toEqual([[{ type: 'gap' }], [{ type: 'gap' }]]);
    expect(transport.stats()).toMatchObject({ listener_error: 3 });
  });

  it('буферы — новые на каждое событие; отписавшемуся — ничего', () => {
    const stop = transport.subscribe(() => events.push({ type: 'gap' }));
    stop();
    events.length = 0;
    wire.packet({ data: text(6) });
    wire.packet({ data: text(6) });
    const [first, second] = events as Extract<TransportEvent, { type: 'packet' }>[];
    expect(events).toHaveLength(2);
    first!.data.fill(0);
    expect(second!.data).toEqual(bytes(6));
  });
});

describe('счёт и конец', () => {
  it('счёт — по виду и исходу: ни строк участников, ни содержимого, ни слов отказа', async () => {
    const answers = [
      transport.post(key()),
      transport.post(key()),
      transport.post({ kind: 'beat', data: bytes(1) }),
    ];
    wire.sent[0]!.ok();
    wire.sent[1]!.fail(refusal(429));
    wire.sent[2]!.fail(new TypeError('offline'));
    await Promise.all(answers);
    transport.readSnapshot();
    wire.reads[0]!(null);
    await soon();
    const stats = transport.stats();
    expect(stats).toEqual({ post_key_ok: 1, post_key_rate: 1, post_beat_lost: 1, snapshot_failed: 1 });
    // Отдана копия: чужая правка счёта не меняет.
    (stats as Record<string, number>).post_key_ok = 100;
    expect(transport.stats().post_key_ok).toBe(1);
  });

  it('close: подписка снята, ждущим — ответ сразу, дальше — `lost`, `null` и ничего', async () => {
    const [posted, cards] = [transport.post(key()), transport.readCards([ANNA])];
    transport.readSnapshot();
    wire.reads[0]!(null);
    await soon();
    transport.close();
    expect(wire.listeners.size).toBe(0);
    expect(await Promise.all([posted, cards])).toEqual(['lost', null]);
    wire.sent[0]!.ok();
    expect(await transport.post(key())).toBe('lost');
    expect(await transport.readCards([ANNA])).toBeNull();
    expect(await transport.readCards([])).toBeNull();
    transport.readSnapshot();
    const late = vi.fn();
    transport.subscribe(late)();
    await vi.advanceTimersByTimeAsync(20_000);
    expect([wire.sent.length, wire.asked.length, wire.reads.length]).toEqual([1, 1, 1]);
    expect(late).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(() => transport.close()).not.toThrow();
  });

  it('close посреди чтения снимка: ответ уже никому', async () => {
    transport.readSnapshot();
    transport.close();
    wire.reads[0]!(snapshot(9));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(events).toEqual([]);
    expect(wire.reads).toHaveLength(1);
  });
});
