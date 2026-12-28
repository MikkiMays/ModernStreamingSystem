// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Budget } from './budget';
import { Meeting, type Participant } from './testing/meeting';

/** Встречи с настоящими ключами на часах теста: каждый `feed` каждого сеанса сверен с договором модуля. */
const seconds = (count: number) => count * 1000;

async function gathered(count: number, meeting = new Meeting()): Promise<[Meeting, Participant[]]> {
  const people = Array.from({ length: count }, () => meeting.join());
  await meeting.run(seconds(6));
  expect(await meeting.deaf()).toEqual([]);
  return [meeting, people];
}

describe('встреча: вход', () => {
  it('трое со ссылкой входят по очереди: каждый слышит каждого, имена — из карточек', async () => {
    const meeting = new Meeting();
    const people: Participant[] = [];
    for (const name of ['Anna', 'Boris', 'Vera']) {
      people.push(meeting.join({ name }));
      await meeting.run(seconds(3));
    }
    await meeting.run(seconds(3));
    expect(await Promise.all(people.map(({ start }) => start))).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    expect(await meeting.deaf(people)).toEqual([]);
    for (const { session, member } of people)
      expect(
        people.filter((other) => other.member !== member).map((other) => session.peer(other.member)),
      ).toEqual(
        people
          .filter((other) => other.member !== member)
          .map(({ name }) => ({ name, avatar: new Uint8Array(32), linked: true })),
      );
    expect(meeting.faults()).toEqual([]);
  });

  it('гость без ссылки: до «Впустить» его не слышит никто, после — нажавший сразу, остальные следом', async () => {
    const [meeting, [first, second]] = (await gathered(2)) as [Meeting, [Participant, Participant]];
    const guest = meeting.join({ linked: false });
    await meeting.run(seconds(12));
    for (const member of [first, second]) {
      expect(await meeting.hears(member, guest)).toBe(false);
      expect(await meeting.hears(guest, member)).toBe(false);
      expect(member.session.view().ask).toEqual([guest.member]);
      expect(member.session.peer(guest.member)).toMatchObject({ linked: false });
    }
    first.session.approve(guest.member);
    await meeting.run(seconds(2));
    expect(await meeting.hears(guest, first)).toBe(true);
    guest.session.approve(first.member);
    await meeting.run(seconds(12));
    expect(await meeting.deaf()).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('вторая оболочка той же строки в том же браузере — locked, и ни одной команды', async () => {
    const meeting = new Meeting();
    const locks = new Set<string>();
    const first = meeting.join({ locks });
    await meeting.run(seconds(2));
    const [posted, transport] = [first.transport.posted.length, first.transport];
    const second = meeting.join({ locks, member: first.member });
    expect(await second.start).toEqual({ ok: false, reason: 'locked' });
    await meeting.run(seconds(5));
    expect(second.transport.posted).toEqual([]);
    expect(transport.posted).toHaveLength(posted);
  });

  it('перезагрузка страницы: прежней строке — card-rejected, новая строка входит и слышит всех', async () => {
    const [meeting, [first, second, third]] = (await gathered(3)) as [
      Meeting,
      [Participant, Participant, Participant],
    ];
    const locks = new Set<string>();
    third.session.stop();
    const again = meeting.join({ member: third.member, locks });
    await meeting.run(seconds(1));
    expect(await again.start).toEqual({ ok: false, reason: 'card-rejected' });
    expect(again.transport.posted.map(({ kind }) => kind)).toEqual(['card']);
    expect(locks.size).toBe(0);
    const before = first.session.view().send!.active;
    meeting.core.remove(third.member);
    const fresh = meeting.join();
    await meeting.run(seconds(10));
    expect(await meeting.deaf([first, second, fresh])).toEqual([]);
    expect(first.session.view().rcp.sort()).toEqual([second.member, fresh.member].sort());
    expect(first.session.view().send!.active).toBeGreaterThan(before);
    expect(meeting.faults()).toEqual([]);
  });
});

describe('встреча: уход', () => {
  it('ушедший новых кадров не открывает, а прежний ключ у оставшихся снят в названный модулем срок', async () => {
    const [meeting, [leaver, sender, receiver]] = (await gathered(3)) as [
      Meeting,
      [Participant, Participant, Participant],
    ];
    const old = sender.session.view().send!.active;
    const wires = await Promise.all(Array.from({ length: 40 }, () => sender.media.seal()));
    // Ушедшему об уходе не сказали: его сеанс жив и держит всё, что ему выдали.
    meeting.core.remove(leaver.member, false);
    const since = meeting.clock.now;
    let lastOpened = since;
    for (const wire of wires) {
      if (await receiver.media.open(sender.member, wire!)) lastOpened = meeting.clock.now;
      await meeting.run(250);
    }
    expect(sender.session.view().send!.active).toBeGreaterThan(old);
    expect(leaver.ends).toEqual([]);
    expect(await meeting.hears(leaver, sender)).toBe(false);
    expect(await meeting.hears(receiver, sender)).toBe(true);
    const { silentAt, dropAt } = receiver.times.get(`${sender.member} ${old}`)!;
    const limit = Math.min(silentAt ?? Infinity, dropAt ?? Infinity);
    expect(limit).toBeLessThan(meeting.clock.now);
    expect(lastOpened).toBeGreaterThan(since);
    expect(lastOpened).toBeLessThan(limit);
    // Своим прежним ключом отправитель после ухода не шифрует и сам.
    expect(sender.session.metrics().secrets_own).toBe(1);
    expect(meeting.faults()).toEqual([]);
  });

  it('исключённому сказали, что его нет: сеанс кончен, секретов в нём нет', async () => {
    const [meeting, [removed, ...rest]] = (await gathered(3)) as [Meeting, [Participant, ...Participant[]]];
    meeting.core.remove(removed.member);
    await meeting.run(seconds(8));
    expect(removed.ends).toEqual(['ended']);
    expect(removed.session.metrics()).toMatchObject({ secrets_own: 0, secrets_peers: 0 });
    expect(await meeting.deaf(rest)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });
});

describe('встреча: обрыв и перезапуск', () => {
  it('сокет получателя оборван, пока поколение сменилось: вернулся — попросил и слышит', async () => {
    const [meeting, [leaver, sender, receiver]] = (await gathered(3)) as [
      Meeting,
      [Participant, Participant, Participant],
    ];
    receiver.transport.drop();
    await meeting.run(200);
    meeting.leave(leaver);
    await meeting.run(seconds(5));
    expect(await meeting.hears(receiver, sender)).toBe(false);
    const needs = () => receiver.transport.posted.filter(({ kind }) => kind === 'need').length;
    const before = needs();
    receiver.transport.connect();
    await meeting.run(seconds(8));
    expect(needs()).toBeGreaterThan(before);
    expect(await meeting.deaf([sender, receiver])).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('воркер отправителя перезапущен: ключ следующего поколения свежий, прежний второй раз не отдан', async () => {
    const [meeting, people] = await gathered(3);
    const sender = people[0]!;
    const { active } = sender.session.view().send!;
    sender.media.crash();
    await meeting.run(500);
    expect(await sender.media.seal()).toBeNull();
    sender.media.revive();
    await meeting.run(seconds(5));
    const { send } = sender.session.view();
    expect(send!.active).toBeGreaterThan(active);
    expect(send!.run).toBeGreaterThan(active);
    expect(sender.media.sent).toEqual([...new Set(sender.media.sent)]);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });

  it('счётчик кадров дошёл до смены — свежее поколение, и слышат все', async () => {
    const [meeting, people] = await gathered(2);
    const { active } = people[0]!.session.view().send!;
    people[0]!.media.counterFull();
    await meeting.run(seconds(5));
    expect(people[0]!.session.view().send!.active).toBeGreaterThan(active);
    expect(await meeting.deaf(people)).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });
});

describe('встреча: отказ в выводе', () => {
  it('отказано в выводе — ключ приходит по просьбе: это задержка, а не потеря', async () => {
    const [meeting, people] = await gathered(3);
    const derive = vi.spyOn(Budget.prototype, 'derive').mockReturnValue(false);
    const late = meeting.join();
    await meeting.run(seconds(3));
    expect(derive).toHaveBeenCalled();
    for (const { session } of people) expect(session.metrics().derive_flood).toBeGreaterThan(0);
    derive.mockRestore();
    await meeting.run(seconds(30));
    expect(await meeting.deaf([...people, late])).toEqual([]);
    expect(meeting.faults()).toEqual([]);
  });
});

describe('встреча: толпа', () => {
  /**
   * Входы, уходы, замены «один вышел — другой вошёл» и обрывы в случайные мгновения со случайными людьми; каждого вида
   * поровну. Цена встречи — смены, умноженные на квадрат людей, поэтому размер и долгота проверены порознь: большая
   * встреча коротка, но смены в ней теснее, а долгая — мала.
   */
  it.each([
    { rows: 34, first: 32, joins: 32, changes: 6, ms: seconds(8), seed: 7 },
    { rows: 24, first: 8, joins: 16, changes: 24, ms: seconds(70), seed: 7 },
  ])(
    '$rows строк, $changes уходов, замен и обрывов за $ms мс — слышат все',
    { timeout: 120_000 },
    async ({ rows, first, joins, changes, ms, seed }) => {
      const meeting = new Meeting({ seed, frameMs: 5000, latencyMs: 100 });
      const { clock } = meeting;
      const after = (wait: number, act: () => void) => void clock.timer(clock.now + Math.ceil(wait), act);
      const join = () => void meeting.join();
      for (let i = 0; i < joins; i++) after(meeting.below(i < first ? 1000 : 0.6 * ms), join);
      let drops = 0;
      for (let i = 0; i < changes; i++)
        after(2000 + meeting.below(ms - 2000), () => {
          const inside = meeting.inside();
          const chosen = inside[meeting.below(inside.length)]!;
          if (i % 3 < 2) {
            meeting.leave(chosen);
            if (i % 3) join();
            return;
          }
          drops++;
          chosen.transport.drop();
          after(200 + meeting.below(6000), () => {
            if (!chosen.ends.length) chosen.transport.connect();
          });
        });
      await meeting.run(ms);
      await meeting.run(seconds(20));
      expect(meeting.participants).toHaveLength(rows);
      expect(drops).toBe(changes / 3);
      const inside = meeting.inside();
      const gone = meeting.participants.filter(({ ends }) => ends.length);
      expect(gone).toHaveLength((2 * changes) / 3);
      expect(inside).toHaveLength(rows - gone.length);
      expect(await meeting.deaf(inside)).toEqual([]);
      expect(meeting.faults()).toEqual([]);
      for (const { session } of gone)
        expect(session.metrics()).toMatchObject({ secrets_own: 0, secrets_peers: 0 });
    },
  );
});

describe('модель сама себе не верит', () => {
  it('сторож договора видит нарушение', async () => {
    const [meeting, [first]] = (await gathered(2)) as [Meeting, [Participant]];
    expect(first.inputs.length).toBeGreaterThan(5);
    expect(first.violations).toEqual([]);
    const input = { type: 'gap', at: meeting.clock.now } as const;
    first.watch({ input, effects: [{ type: 'post.again', id: 99 }], view: first.session.view() });
    expect(first.violations).toEqual([expect.stringContaining('O3')]);
    expect(meeting.faults()).toHaveLength(1);
  });
});
