import { beforeEach, describe, expect, it } from 'vitest';
import type { Message, MessagePage } from '../../api/types';
import { History } from './chat-history';
import { ChatList, LIST_MAX } from './chat-list';

/** Сообщение `n`: и время, и номер растут вместе с ним. */
const name = (n: number) => `m${String(n).padStart(5, '0')}`;
const message = (n: number) =>
  ({
    id: name(n),
    participantId: 'anna',
    name: '?',
    text: `e1:${n}`,
    createdAt: n,
    expiresAt: 1e12,
  }) as Message;
const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Ядро хранит сказанное и отдаёт страницами; когда дойдёт каждая и дойдёт ли — решает тест. */
class Core {
  readonly stored: number[] = [];
  /** Что просили: указатель — номер последней строки прежней страницы. */
  readonly asked: (number | null)[] = [];
  /** Страницы в пути — когда их не отпускают сами. `late` — ядро прочло её не сразу, а перед самым ответом. */
  readonly way: { arrive(late?: boolean): void; fail(): void }[] = [];
  held = false;
  /** Строк на странице: у длинных сообщений их меньше. */
  size = 50;
  /** Просящий для ядра не внутри: страница пуста. */
  away = false;
  clock = 0;
  readonly list = new ChatList();
  readonly history = new History({
    list: this.list,
    now: () => 0,
    serverNow: () => this.clock,
    read: (before) => this.read(before),
    found: () => {},
    changed: () => {},
  });

  read(before?: string): Promise<MessagePage> {
    const until = before === undefined ? Infinity : +before;
    this.asked.push(before === undefined ? null : until);
    const answer = () => {
      const older = this.away ? [] : this.stored.filter((n) => n < until);
      const page = older.slice(-this.size).reverse();
      return { messages: page.map(message), older: older.length > page.length ? String(page.at(-1)!) : null };
    };
    const soon = answer();
    if (!this.held) return Promise.resolve(soon);
    return new Promise((resolve, reject) =>
      this.way.push({
        arrive: (late = false) => resolve(late ? answer() : soon),
        fail: () => reject(new Error('offline')),
      }),
    );
  }

  /** Сказано; `lost` — событие сюда не дошло. */
  say(numbers: number[], { lost = false } = {}): void {
    for (const n of numbers) {
      this.stored.push(n);
      this.clock = n;
      if (!lost) this.list.add(message(n), { live: true, now: 0, stretch: this.history.present });
    }
  }

  /** Связь вернулась, и события могли пройти мимо. */
  back(): Promise<void> {
    this.history.cut();
    return this.history.refresh();
  }

  get shown(): number[] {
    return this.list.items.map(({ at }) => at);
  }
}

let core: Core;
beforeEach(() => void (core = new Core()));

describe('откуда читать дальше', () => {
  it('страница легла внутрь пришедшего при человеке — следующая начинается с её конца', async () => {
    core.stored.push(...run(1, 80));
    core.say(run(81, 185));
    await core.history.refresh();
    const presses: number[] = [];
    while (core.history.more && presses.length < 9) {
      await core.history.earlier();
      presses.push(core.shown.length);
    }
    expect(core.asked).toEqual([null, 136, 86, 36]);
    expect(presses).toEqual([105, 150, 185]);
  });

  it('строки, на которой остановились, больше нет: срок её вышел — место осталось', async () => {
    core.stored.push(...run(1, 200));
    core.say(run(201, 300));
    await core.history.refresh();
    core.list.remove(core.list.get(name(251))!);
    await core.history.earlier();
    await core.history.earlier();
    // И перечитанная последняя страница его не отодвигает.
    await core.history.refresh();
    await core.history.earlier();
    expect(core.asked).toEqual([null, 251, 201, null, 151]);
  });

  it('строку, на которой остановились, вытеснила тысяча новых — место осталось', async () => {
    core.stored.push(...run(1, 200));
    core.say(run(201, 300));
    await core.history.refresh();
    core.say(run(301, 300 + LIST_MAX));
    expect(core.list.get(name(251))).toBeNull();
    await core.history.refresh();
    await core.history.earlier();
    await core.history.earlier();
    expect(core.asked).toEqual([null, null, 251, 201]);
    expect(core.shown).toEqual(run(301, 300 + LIST_MAX));
  });

  it('прочитано до начала — так и остаётся, хотя первых строк в списке уже нет', async () => {
    core.say(run(1, 60));
    await core.history.refresh();
    await core.history.earlier();
    expect(core.history.more).toBe(false);
    core.say(run(61, 60 + LIST_MAX));
    await core.history.refresh();
    expect(core.history.more).toBe(false);
  });

  it('куски сошлись: дальше — от того места, что глубже, чьё бы оно ни было', async () => {
    // Прежний прочитан глубже страницы, которая до него дошла.
    core.stored.push(...run(1, 300));
    core.say(run(301, 340));
    await core.history.refresh();
    await core.history.earlier();
    core.say(run(341, 390), { lost: true });
    await core.back();
    core.say(run(391, 400));
    await core.history.earlier();
    expect(core.asked).toEqual([null, 291, null, 341, 241]);

    // А здесь глубже страница: прежний читали страницей из длинных сообщений.
    core = new Core();
    core.stored.push(...run(1, 200));
    core.say(run(201, 300));
    core.size = 10;
    await core.history.refresh();
    core.size = 50;
    core.say(run(301, 310), { lost: true });
    await core.back();
    await core.history.earlier();
    await core.history.earlier();
    expect(core.asked).toEqual([null, null, 261, 211]);
  });

  it('встреча началась с пустого чата — раньше ничего нет, сколько бы потом ни сказали', async () => {
    core.clock = 5;
    await core.history.refresh();
    core.say(run(6, 75));
    await core.history.refresh();
    core.say(run(76, 77), { lost: true });
    await core.back();
    expect([core.asked, core.history.more]).toEqual([[null, null, null], false]);
  });

  it('пустая страница того, кого ядро ещё не считает внутри, начала не доказывает', async () => {
    core.say(run(1, 120), { lost: true });
    core.away = true;
    await core.history.refresh();
    core.away = false;
    await core.history.refresh();
    await core.history.earlier();
    await core.history.earlier();
    expect([core.shown.length, core.history.more]).toEqual([120, false]);
  });
});

describe('связь пропала, пока последняя страница ехала', () => {
  it.each([
    ['строк ещё нет, страница — до обрыва', false, false],
    ['строк ещё нет, страница — после него', false, true],
    ['строки есть, страница — до обрыва', true, false],
    ['строки есть, страница — после него', true, true],
  ])('она ничья, и её читают заново: %s', async (_, known, late) => {
    core.stored.push(...run(1, known ? 20 : 21));
    if (known) {
      await core.history.refresh();
      core.say([21]);
    }
    core.held = true;
    void core.history.refresh();
    core.say(run(22, 90), { lost: true });
    void core.back();
    core.say(run(91, 92));
    core.held = false;
    core.way[0]!.arrive(late);
    await turn();
    while (core.history.more) await core.history.earlier();
    expect(core.shown).toEqual(run(1, 92));
    expect(core.list.stretches().size).toBe(1);
  });

  it('и временем последнего чтения она не становится: чего в ней нет, то ещё могло прийти', async () => {
    core.held = true;
    void core.history.refresh();
    void core.back();
    core.way[0]!.arrive();
    await turn();
    expect([core.asked, core.history.readAt]).toEqual([[null, null], -Infinity]);
    core.way[1]!.arrive();
    await turn();
    expect([core.asked, core.history.readAt]).toEqual([[null, null], 0]);
  });

  it('прочитанное по указателю годится: оно смежно с тем, от чего читали', async () => {
    core.stored.push(...run(1, 120));
    await core.history.refresh();
    core.held = true;
    void core.history.earlier();
    await turn();
    core.say(run(121, 122), { lost: true });
    void core.back();
    core.held = false;
    core.way[0]!.arrive();
    await turn();
    expect(core.asked).toEqual([null, 71, null]);
    expect(core.shown).toEqual(run(21, 122));
  });

  it('и следующая страница той же цепочки: дочитано до прежнего само', async () => {
    core.stored.push(...run(1, 20));
    await core.history.refresh();
    core.say(run(21, 120), { lost: true });
    core.held = true;
    void core.back();
    core.way[0]!.arrive();
    await turn();
    core.say(run(121, 122), { lost: true });
    void core.back();
    core.held = false;
    core.way[1]!.arrive();
    await turn();
    expect(core.asked).toEqual([null, null, 71, 21, null]);
    expect([core.shown, core.history.more]).toEqual([run(1, 122), false]);
  });
});

/** mulberry32: одно зерно — одна и та же переписка. */
const dice = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('случайная переписка', () => {
  /** Обрывы, потери, медленные и неудачные чтения — в любом порядке. */
  const live = async (seed: number) => {
    const random = dice(seed);
    const upTo = (n: number) => Math.floor(random() * n);
    let said = upTo(200);
    const more = (n: number) => run(said + 1, (said += n));
    core.stored.push(...run(1, said));
    core.held = true;
    void core.history.refresh();
    const land = async () => {
      const [page] = core.way.splice(0, 1);
      if (random() < 0.25) page?.fail();
      else page?.arrive(random() < 0.5);
      await turn();
    };
    for (let step = 0; step < 30; step++) {
      const what = upTo(6);
      core.size = [3, 20, 50, 50][upTo(4)]!;
      if (what <= 1) core.say(more(1 + upTo(70)));
      if (what === 2) {
        core.say(more(upTo(90)), { lost: true });
        void core.back();
      }
      if (what === 3) void core.history.earlier();
      if (what >= 4) await land();
    }
    while (core.way.length) await land();
    [core.held, core.size] = [false, 50];
    // Последнее слово ядра — и дальше, пока есть что читать.
    await core.back();
    for (let presses = 0; core.history.more && presses < 40; presses++) await core.history.earlier();
  };

  it('«раньше» доводит до начала: всё, что хранит ядро, — здесь, и между строками ничего не пропущено', async () => {
    for (const seed of run(1, 48)) {
      core = new Core();
      await live(seed);
      const where = `зерно ${seed}`;
      expect(core.history.more, where).toBe(false);
      expect(core.shown, where).toEqual(core.stored.slice(-LIST_MAX));
      expect(core.list.stretches().size, where).toBe(1);
    }
  });
});
