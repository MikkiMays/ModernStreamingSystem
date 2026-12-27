import type { EncryptionState } from '../../core/meeting-encryption';
import { signal } from '../../core/sounds';
import { Store } from '../../core/store';
import { ADMIT_MS, askers, asks, inside, waits } from './view';

/** Объявление диктору о двери: просится или вошёл по нажатию здесь. */
type Said = { kind: 'asks' | 'admitted'; id: string };

/** То, чего в состоянии сеанса нет: сколько что длится и что человек уже нажал. */
export interface Moments {
  /** Условия из `waits`, отстоявшие свой срок. */
  elapsed: ReadonlySet<string>;
  /** Нажали «Впустить», ответа ещё нет. */
  admitting: ReadonlySet<string>;
  /** «Не получилось впустить». */
  failed: ReadonlySet<string>;
  /** «Не впускать»: вопроса о них больше нет. */
  denied: ReadonlySet<string>;
  /** Что сказать диктору о двери: каждый просящийся, пока просится, и последние вошедшие. */
  said: readonly Said[];
}

/**
 * Память страницы, по строке участника: строки не повторяются, а возврат новой строкой заводит новую встречу — решение
 * «не впускать» и уже прозвучавший стук его переживают.
 */
const refused = new Set<string>();
const knocked = new Set<string>();

const without = (set: ReadonlySet<string>, id: string) => new Set([...set].filter((other) => other !== id));

export class Desk {
  readonly moments: Store<Moments>;
  /** Открыта ли панель «Шифрование»: её открывает и знак, и «Подробнее» на сцене. */
  readonly panel = new Store(false);
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private watchers = 0;
  private stop = () => {};

  constructor(private readonly source: Store<EncryptionState | null>) {
    this.moments = new Store<Moments>({
      elapsed: new Set(),
      admitting: new Set(),
      failed: new Set(),
      denied: new Set(refused),
      said: [],
    });
  }

  /** Пока хоть кто-то смотрит — считаем сроки; ушёл последний — ни подписки, ни таймеров. */
  start(): () => void {
    if (++this.watchers === 1) {
      this.stop = this.source.subscribe(this.sync);
      this.sync();
    }
    return () => {
      if (--this.watchers) return;
      this.stop();
      for (const key of [...this.timers.keys()]) this.drop(key);
      if (this.moments.get().admitting.size) this.change(() => ({ admitting: new Set() }));
    };
  }

  admit(id: string) {
    const state = this.source.get();
    if (!state || !asks(state, id) || this.moments.get().admitting.has(id)) return;
    this.change(({ admitting, failed }) => ({
      admitting: new Set([...admitting, id]),
      failed: without(failed, id),
    }));
    this.after(`admit:${id}`, ADMIT_MS, () =>
      this.change(({ admitting, failed }) => ({
        admitting: without(admitting, id),
        failed: new Set([...failed, id]),
      })),
    );
    state.approve(id);
  }

  refuse(id: string) {
    refused.add(id);
    this.change(({ denied }) => ({ denied: new Set([...denied, id]) }));
  }

  private readonly sync = () => {
    const state = this.source.get();
    this.settle(state);
    this.answer(state);
    this.knock(state);
  };

  private settle(state: EncryptionState | null) {
    const { elapsed } = this.moments.get();
    const lasting = state ? waits(state, elapsed) : new Map<string, number>();
    for (const [key, ms] of lasting) {
      if (elapsed.has(key)) continue;
      const done = () => this.change((now) => ({ elapsed: new Set([...now.elapsed, key]) }));
      if (!ms) {
        this.drop(key);
        done();
      } else if (!this.timers.has(key)) this.after(key, ms, done);
    }
    for (const key of [...this.timers.keys()])
      if (!key.startsWith('admit:') && !lasting.has(key)) this.drop(key);
    if ([...elapsed].some((key) => !lasting.has(key)))
      this.change((now) => ({ elapsed: new Set([...now.elapsed].filter((key) => lasting.has(key))) }));
  }

  /** Гость перестал проситься: впустили — здесь или на другом устройстве — либо он ушёл. */
  private answer(state: EncryptionState | null) {
    const gone = (id: string) => !state || !asks(state, id);
    const { admitting, failed, said } = this.moments.get();
    const answered = [...admitting].filter(gone);
    for (const id of answered) this.drop(`admit:${id}`);
    for (const id of answered) this.change((now) => ({ admitting: without(now.admitting, id) }));
    for (const id of [...failed].filter(gone)) this.change((now) => ({ failed: without(now.failed, id) }));
    if (said.some(({ kind, id }) => kind === 'asks' && gone(id)))
      this.change((now) => ({ said: now.said.filter(({ kind, id }) => kind !== 'asks' || !gone(id)) }));
    this.say(
      'admitted',
      answered.filter((id) => state && inside(state, id)),
    );
  }

  private knock(state: EncryptionState | null) {
    const fresh = state ? askers(state, refused).filter((id) => !knocked.has(id)) : [];
    if (!fresh.length) return;
    for (const id of fresh) knocked.add(id);
    this.say('asks', fresh);
    signal('knock');
  }

  /** Прежнее «во встрече» уже прозвучало и уходит, просящиеся остаются: их строки диктор второй раз не читает. */
  private say(kind: Said['kind'], ids: string[]) {
    if (!ids.length) return;
    this.change((now) => ({
      said: [...now.said.filter((line) => line.kind === 'asks'), ...ids.map((id) => ({ kind, id }))],
    }));
  }

  private change(patch: (now: Moments) => Partial<Moments>) {
    this.moments.update((now) => ({ ...now, ...patch(now) }));
  }

  private after(key: string, ms: number, run: () => void) {
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        run();
      }, ms),
    );
  }

  private drop(key: string) {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }
}

const desks = new WeakMap<Store<EncryptionState | null>, Desk>();

/** Один стол на встречу: знак, плитки, дверь и панель видят одни и те же сроки и одни и те же нажатия. */
export function deskOf(source: Store<EncryptionState | null>): Desk {
  const known = desks.get(source);
  if (known) return known;
  const desk = new Desk(source);
  desks.set(source, desk);
  return desk;
}
