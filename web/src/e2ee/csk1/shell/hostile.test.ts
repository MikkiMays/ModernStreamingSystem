// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { uuidToBytes } from '..';
import { LIST_MAX, type Member } from '../state';
import { patch, random, sequence } from '../test-kit';
import type { PostCommand, TransportEvent } from './ports';
import { Meeting, type Participant } from './testing/meeting';

/**
 * Чужое и испорченное: что бы ни отдало ядро, сеанс жив, а модуль слышит только проверенное. Каждое правило — с двух
 * сторон: что именно не принято и что честные по-прежнему слышат друг друга.
 */
type Packet = Extract<TransportEvent, { type: 'packet' }>;
type Trio = [Participant, Participant, Participant];
const seconds = (count: number) => count * 1000;
const isKey = (event: TransportEvent): event is Packet => event.type === 'packet' && event.kind === 'key';

async function trio(): Promise<{ meeting: Meeting; people: Trio }> {
  const meeting = new Meeting();
  const people = [meeting.join(), meeting.join(), meeting.join()] as Trio;
  await meeting.run(seconds(6));
  expect(await meeting.deaf()).toEqual([]);
  return { meeting, people };
}
/** Последняя команда вида от строки. */
const lastOf = (meeting: Meeting, from: Participant, kind: PostCommand['kind']) =>
  meeting.core.accepted.filter((it) => it.from === from.member && it.command.kind === kind).at(-1)!.command;
/** Повод сменить поколение каждому: вошёл и вышел ещё один. */
async function stir(meeting: Meeting): Promise<void> {
  const passing = meeting.join();
  await meeting.run(seconds(4));
  meeting.leave(passing);
  await meeting.run(seconds(4));
}
/** Настоящая карточка той же встречи от строки, которой в ней нет. */
async function strayCard(member: Member): Promise<Uint8Array> {
  const twin = new Meeting({ seed: 9 });
  const stray = twin.join({ member, name: 'Other' });
  await twin.run(seconds(1));
  return stray.transport.posted[0]!.data;
}
const rowOf = (name: string): Member => `${name}-0000-4000-8000-000000000000`;
const metric = ({ session }: Participant, name: string) => session.metrics()[name] ?? 0;

describe('рука сервера [О2]', () => {
  it('сообщение key придержано навсегда — получатель узнаёт о поколении и просит ключ сам', async () => {
    const { meeting, people } = await trio();
    const [sender, receiver] = people;
    let held = 0;
    meeting.core.hand = (to, event) => {
      const caught = to === receiver.member && isKey(event) && event.from === sender.member && held < 3;
      if (caught) held++;
      return caught ? [] : [event];
    };
    await stir(meeting);
    await meeting.run(seconds(30));
    expect(held).toBe(3);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('каждое событие дважды — ничего не меняется', async () => {
    const { meeting, people } = await trio();
    meeting.core.hand = (_, event) => [event, event];
    await stir(meeting);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('прежнее сообщение key и прежний пакет после нового — прежние кадры сверх срока не открываются', async () => {
    const { meeting, people } = await trio();
    const [sender, receiver] = people;
    const { active } = sender.session.view().send!;
    const command = lastOf(meeting, sender, 'key');
    const [wire, second] = [await sender.media.seal(), await sender.media.seal()];
    expect(await receiver.media.open(sender.member, wire!)).toBe(true);
    await stir(meeting);
    await stir(meeting);
    expect(sender.session.view().send!.active).toBeGreaterThan(active);
    const box = command.boxes!.get(receiver.member)!;
    for (let i = 0; i < 20; i++) {
      receiver.transport.inject({
        type: 'packet',
        kind: 'key',
        from: sender.member,
        data: command.data,
        box,
      });
      await meeting.run(200);
      const { silentAt, dropAt } = receiver.times.get(`${sender.member} ${active}`)!;
      expect(Math.min(silentAt ?? Infinity, dropAt ?? Infinity)).toBeLessThan(meeting.clock.now);
      expect(await receiver.media.open(sender.member, second!)).toBe(false);
    }
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('пакет другого получателя вместо своего — честный факт failed, потом ключ приходит по просьбе', async () => {
    const { meeting, people } = await trio();
    const [sender, receiver, other] = people;
    let swapped = 0;
    meeting.core.hand = (to, event) => {
      if (to !== receiver.member || !isKey(event) || event.from !== sender.member || swapped >= 2)
        return [event];
      swapped++;
      return [{ ...event, box: lastOf(meeting, sender, 'key').boxes!.get(other.member) ?? null }];
    };
    receiver.inputs.length = 0;
    await stir(meeting);
    await meeting.run(seconds(20));
    expect(receiver.inputs).toContain('key failed');
    expect(metric(receiver, 'box_fail')).toBeGreaterThan(0);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('пакет приложен тому, кого в списке нет, — absent: он не открывается', async () => {
    const { meeting, people } = await trio();
    const [sender] = people;
    const older = lastOf(meeting, sender, 'key');
    const late = meeting.join();
    await meeting.run(seconds(6));
    expect(older.boxes!.has(late.member)).toBe(false);
    const box = lastOf(meeting, sender, 'key').boxes!.get(late.member)!;
    late.inputs.length = 0;
    late.transport.inject({ type: 'packet', kind: 'key', from: sender.member, data: older.data, box });
    await meeting.clock.settle();
    expect(late.inputs).toEqual(['key absent']);
    expect(await meeting.deaf()).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('отправителем названа другая строка или своя — вход не подан', async () => {
    const { meeting, people } = await trio();
    const [sender, receiver, other] = people;
    receiver.inputs.length = 0;
    for (const kind of ['key', 'need', 'beat'] as const) {
      await meeting.run(seconds(17));
      const sent = meeting.core.accepted
        .filter((it) => it.from === sender.member && it.command.kind === kind)
        .at(-1);
      if (!sent) continue;
      const packet = { type: 'packet', kind, data: sent.command.data, box: null } as const;
      const [before, self] = [metric(receiver, `${kind}_from`), metric(receiver, 'from_self')];
      receiver.transport.inject({ ...packet, from: other.member });
      receiver.transport.inject({ ...packet, from: receiver.member });
      await meeting.clock.settle();
      expect(metric(receiver, `${kind}_from`)).toBe(before + 1);
      expect(metric(receiver, 'from_self')).toBe(self + 1);
    }
    expect(receiver.inputs.filter((input) => input.startsWith('key'))).toEqual([]);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('карточка, отданная за другую строку, — событием и в ответе на чтение — не принята', async () => {
    const { meeting, people } = await trio();
    const [first, second] = people;
    const [row, owner] = ['9', '8'].map((digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`) as [
      Member,
      Member,
    ];
    const card = await strayCard(owner);
    first.transport.inject({ type: 'card', member: row, card });
    await meeting.clock.settle();
    expect(metric(first, 'card_bad')).toBe(1);
    // Карточка строки, уже закреплённой за другой, не доходит и до проверки подписи.
    first.transport.inject({ type: 'card', member: row, card: lastOf(meeting, second, 'card').data });
    await meeting.clock.settle();
    expect(metric(first, 'card_conflict')).toBe(1);
    meeting.core.answerCards = (members) => members.map((member) => ({ member, card }));
    meeting.core.enter(row);
    await meeting.run(seconds(5));
    expect(metric(first, 'card_bad')).toBeGreaterThan(1);
    expect(first.session.peer(row)).toBeNull();
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('другая карточка закреплённой строки — конфликт: закреплена прежняя', async () => {
    const { meeting, people } = await trio();
    const [first, second] = people;
    const card = await strayCard(second.member);
    first.transport.inject({ type: 'card', member: second.member, card });
    await meeting.run(seconds(1));
    expect(metric(first, 'card_conflict')).toBe(1);
    expect(first.session.peer(second.member)!.name).toBe(second.name);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });
});

describe('пропуск', () => {
  it('после пропуска сеанс сам берёт новый список строк и работает по нему', async () => {
    const { meeting, people } = await trio();
    const [leaver, victim, other] = people;
    meeting.core.hand = (to, event) => (to === victim.member && event.type === 'snapshot' ? [] : [event]);
    meeting.leave(leaver);
    await meeting.run(seconds(1));
    const recipients = () => victim.session.view().rcp;
    expect(recipients()).toEqual([leaver.member, other.member]);
    meeting.core.hand = (_, event) => [event];
    victim.transport.inject({ type: 'gap' });
    await meeting.run(seconds(3));
    expect(recipients()).toEqual([other.member]);
    expect(await meeting.deaf([victim, other])).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });
});

describe('просьбы', () => {
  it('после пропуска просят заново: список, взятый раньше него, последним не остаётся', async () => {
    const { meeting, people } = await trio();
    const [leaver, victim, other] = people;
    let old: TransportEvent | null = null;
    const read = victim.transport.readSnapshot.bind(victim.transport);
    vi.spyOn(victim.transport, 'readSnapshot').mockImplementation(() => {
      if (old) return read();
      old = meeting.core.snapshot();
    });
    victim.transport.inject({ type: 'gap' });
    await meeting.run(100);
    meeting.core.hand = (to, event) => (to === victim.member ? [] : [event]);
    meeting.leave(leaver);
    await meeting.run(100);
    meeting.core.hand = (_, event) => [event];
    victim.transport.inject({ type: 'gap' });
    await meeting.run(100);
    victim.transport.inject(old!);
    await meeting.run(seconds(5));
    expect(victim.session.view().rcp).toEqual([other.member]);
    expect(await meeting.hears(leaver, victim)).toBe(false);
    expect(await meeting.deaf([victim, other])).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('кого не назвало одно сообщение, тех называет следующее: сеанс идёт дальше', async () => {
    const meeting = new Meeting({ frameMs: null });
    const guest = meeting.join({ linked: false });
    const friend = meeting.join({ member: rowOf('ffffffff') });
    await meeting.run(seconds(6));
    guest.session.approve(friend.member);
    await meeting.run(100);
    const inside = Array.from({ length: 2 * LIST_MAX }, (_, i) => rowOf(`aaaaa${100 + i}`));
    const rows = [guest.member, friend.member, ...inside].map((member) => ({ member, inside: true }));
    meeting.core.hand = (to, event) =>
      to === guest.member && event.type === 'snapshot' ? [{ ...event, rows }] : [event];
    const timer = guest.env.timer.bind(guest.env);
    guest.env.timer = (at, fire) => timer(at + 300, fire);
    meeting.core.enter(rowOf('00000077'));
    await meeting.run(300);
    guest.transport.inject({ type: 'gap' });
    await meeting.run(seconds(60));
    expect([guest.ends, meeting.faults()]).toEqual([[], []]);
    expect(guest.transport.posted.filter(({ kind }) => kind === 'need').length).toBeGreaterThan(1);
  });
});

describe('имена и виды — слово ядра', () => {
  /** Имена строк, которых не бывает. */
  const NAMES = ['not a row', '', '__proto__', 'ABCDEF00-0000-4000-8000-000000000000'];
  const cases = NAMES.flatMap((name, i) =>
    (['gap', 'reconnect'] as const).map((then) => [i, then, name] as const),
  );

  it.each(cases)('строка снимка с негодным именем (%i) до модуля не доходит: %s', async (_, then, name) => {
    const meeting = new Meeting({ frameMs: null });
    const guest = meeting.join({ linked: false });
    const people = [guest, meeting.join(), meeting.join(), meeting.join()];
    await meeting.run(seconds(6));
    const rows = (): TransportEvent => ({
      ...{ type: 'snapshot', seq: 100 + meeting.clock.now, telegram: false },
      rows: [...people.map(({ member }) => member), name].map((member) => ({ member, inside: true })),
    });
    meeting.core.hand = (to, event) =>
      to === guest.member && event.type === 'snapshot' ? [rows()] : [event];
    guest.transport.inject(rows());
    await meeting.run(500);
    if (then === 'gap') guest.transport.inject({ type: 'gap' });
    else {
      guest.transport.drop();
      await meeting.run(1000);
      guest.transport.connect();
    }
    await meeting.run(seconds(45));
    expect(guest.ends).toEqual([]);
    expect(metric(guest, 'row_bad')).toBeGreaterThan(0);
    for (const command of guest.transport.posted) expect(command.to ?? []).not.toContain(name);
    expect(meeting.faults()).toEqual([]);
    for (const { member } of people.slice(1)) guest.session.approve(member);
    for (const { session } of people.slice(1)) session.approve(guest.member);
    await meeting.run(seconds(12));
    expect(await meeting.deaf(people)).toEqual([]);
  });

  it('пакет незнакомого вида и поля не того типа ничего не меняют, а честные слышат друг друга', async () => {
    const { meeting, people } = await trio();
    const [first, second] = people;
    const inbox = Reflect.get(Reflect.get(first.session, 'live') as object, 'inbox') as Record<
      string,
      unknown
    >;
    const names = new Set<string>();
    for (let at: object = inbox; at !== Object.prototype; at = Object.getPrototypeOf(at) as object)
      for (const name of Object.getOwnPropertyNames(at)) names.add(name);
    const before = [first.inputs.length, inbox.held];
    const packet = { type: 'packet', from: second.member, data: sequence(10), box: null };
    const odd: unknown[] = [
      ...[...names, 'toString', '__proto__', 'unknown']
        .filter((name) => !['key', 'need', 'beat'].includes(name))
        .map((kind) => ({ ...packet, kind })),
      ...[undefined, 'text'].map((data) => ({ ...packet, kind: 'key', data })),
      ...[null, 5].map((from) => ({ ...packet, kind: 'key', from })),
      ...[null, 'text'].map((card) => ({ type: 'card', member: second.member, card })),
      ...[{ type: 'snapshot', seq: '7', rows: null, telegram: false }, { type: 'unknown' }, null],
    ];
    for (const event of odd) first.transport.inject(event as TransportEvent);
    await meeting.clock.settle();
    expect([first.inputs.length, inbox.held]).toEqual(before);
    expect(metric(first, 'event_bad') + metric(first, 'row_bad')).toBe(odd.length);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('карточка, которой не спрашивали, в ответе на чтение не берётся; спрошенные приняты', async () => {
    const meeting = new Meeting();
    const people = [meeting.join(), meeting.join()] as const;
    const stray = await strayCard('99999999-0000-4000-8000-000000000000');
    // Карточку новой строки событием не покажут: её придётся читать.
    meeting.core.hand = (_, event) => (event.type === 'card' ? [] : [event]);
    meeting.core.answerCards = (members) => [
      { member: '99999999-0000-4000-8000-000000000000', card: stray },
      { member: 'not a row', card: stray },
      ...members.flatMap((member) => {
        const card = meeting.core.rows.get(member)?.card;
        return card ? [{ member, card }] : [];
      }),
    ];
    await meeting.run(seconds(12));
    for (const person of people) {
      expect(metric(person, 'card_unasked')).toBeGreaterThan(0);
      expect(metric(person, 'row_bad')).toBeGreaterThan(0);
      expect(person.session.peer('99999999-0000-4000-8000-000000000000')).toBeNull();
    }
    expect(await meeting.deaf()).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('впустить строку с негодным именем нельзя: вход не подан', async () => {
    const { meeting, people } = await trio();
    const [first] = people;
    first.inputs.length = 0;
    first.session.approve('not a row');
    await meeting.clock.settle();
    expect(first.inputs).toEqual([]);
    expect(metric(first, 'row_bad')).toBe(1);
  });
});

describe('случайный поток', () => {
  it(
    'двадцать тысяч событий: ни исключения, ни отказа, честные слышат друг друга',
    { timeout: 120_000 },
    async () => {
      const meeting = new Meeting({ seed: 3, frameMs: 1000 });
      const elsewhere = new Meeting({ seed: 4, frameMs: null });
      const people = Array.from({ length: 4 }, () => meeting.join());
      for (let i = 0; i < 3; i++) elsewhere.join();
      await meeting.run(seconds(6));
      await elsewhere.run(seconds(6));
      // Чужая встреча — с другим номером в каждом сообщении.
      const foreign = elsewhere.core.accepted.map(({ from, command }) => ({
        from,
        command: { ...command, data: patch(command.data, 5, sequence(16, 0x90)) },
      }));
      const { int, bytes, pick } = random(20_261_227);
      const rows = [
        ...people.map(({ member }) => member),
        'not a row',
        '77777777-0000-4000-8000-000000000000',
      ];
      const honest = [...meeting.core.accepted];

      const spoiled = (data: Uint8Array): Uint8Array => {
        const other = pick(honest).command.data;
        switch (int(0, 5)) {
          case 0:
            return data.slice(0, int(0, data.length));
          case 1:
            return patch(data, int(0, data.length - 1), bytes(1));
          case 2:
            return Uint8Array.from([...data, ...bytes(int(1, 40))]);
          case 3:
            return Uint8Array.from([
              ...data.slice(0, int(0, data.length)),
              ...other.slice(int(0, other.length)),
            ]);
          case 4:
            return data;
          default:
            return bytes(int(0, 3000));
        }
      };
      /** Тело с честным началом и огромным списком. */
      const long = (from: Member) =>
        patch(bytes(int(100, 2048)), 0, [
          ...[0x63, 0x73, 0x6b, 0x31, 0x10, ...sequence(16, 0x10)],
          ...(uuidToBytes(from) ?? bytes(16)),
          ...[0, 0, 0, int(1, 9), 0, 0, 0, 1, int(60, 255)],
        ]);
      const event = (): TransportEvent => {
        const roll = int(0, 99);
        if (roll < 2) return { type: 'gap' };
        if (roll < 4) return { type: 'socket', connected: true };
        if (roll < 8) return { type: 'snapshot', seq: pick([0, -1, Number.NaN]), rows: [], telegram: false };
        const { from, command } = pick(int(0, 9) ? honest : foreign);
        const named = int(0, 3) ? from : pick(rows);
        if (command.kind === 'card') return { type: 'card', member: named, card: spoiled(command.data) };
        const boxes = [...(command.boxes?.values() ?? [])];
        return {
          type: 'packet',
          kind: int(0, 9) ? command.kind : pick(['key', 'need', 'beat'] as const),
          from: named,
          data: int(0, 19) ? spoiled(command.data) : long(named),
          box: pick([null, bytes(int(0, 300)), boxes.length ? spoiled(pick(boxes)) : null]),
        };
      };
      for (let i = 0; i < 20_000; i++) {
        pick(people).transport.inject(event());
        if (i % 25 === 24) await meeting.run(100);
      }
      expect(meeting.faults()).toEqual([]);
      for (const person of people) {
        expect(person.ends).toEqual([]);
        const refused = [
          'flood',
          'too_big',
          'from_self',
          'key_bad',
          'key_from',
          'key_sig',
          'need_bad',
          'card_bad',
        ];
        for (const name of refused) expect([name, metric(person, name) > 0]).toEqual([name, true]);
      }
      await meeting.run(seconds(60));
      expect(await meeting.deaf(people)).toEqual([]);
      expect(meeting.faults()).toEqual([]);
    },
  );
});
