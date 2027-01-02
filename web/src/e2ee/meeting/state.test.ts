import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import type { SnapshotRow, View } from '../csk1/state';
import { Shown } from './state';

const ME = 'me';
const view = (g: number, phase: View['phase'] = 'running'): View => ({
  phase,
  publish: phase === 'running',
  send: { built: g, active: g, run: g },
  hold: false,
  readers: null,
  rcp: ['ann'],
  ask: [],
  tiles: [{ member: 'ann', tile: 'ok' }],
  overall: 'ok',
  warnings: [],
  warningsMore: 0,
  overflow: false,
});
const rows = (...members: string[]): SnapshotRow[] =>
  // `-` перед именем — строка в снимке есть, но не внутри: ждёт у двери.
  members.map((name) => ({ member: name.replace(/^-/, ''), inside: !name.startsWith('-') }));

/** Хранилище встречи, сеанс под рукой теста и то, сколько раз интерфейс увидел новое. */
function stand() {
  const store = new Store<EncryptionState | null>(null);
  const [approve, rejoin] = [vi.fn(), vi.fn()];
  const clock = {
    now: () => Date.now(),
    timer: (at: number, fire: () => void) => {
      const timer = setTimeout(fire, at - Date.now());
      return () => clearTimeout(timer);
    },
  };
  const shown = new Shown(store, ME, { hasLink: true, approve, rejoin }, clock);
  const seen: EncryptionState[] = [];
  store.subscribe(() => seen.push(store.get()!));
  let current = view(1);
  const peers = new Map<string, { name: string; avatar: Uint8Array; linked: boolean }>();
  const session = { view: () => current, peer: (id: string) => peers.get(id) ?? null };
  /** Сеанс сказал: вид изменился. */
  const says = (g: number, phase?: View['phase'], patch: Partial<View> = {}) => {
    current = { ...view(g, phase), ...patch };
    shown.changed();
  };
  return { store, shown, seen, session, says, peers, approve, rejoin, now: () => store.get()! };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('что интерфейс знает о шифровании', () => {
  it('сразу — «поднимается», и вида ещё нет', () => {
    const { now, approve, rejoin } = stand();
    expect(now()).toMatchObject({ phase: 'starting', failure: null, hasLink: true, telegram: false });
    expect(now().view).toBeNull();
    expect(now().elders.size).toBe(0);
    expect(now().peer('ann')).toBeNull();
    now().approve('ann');
    now().rejoin();
    expect([approve.mock.calls, rejoin.mock.calls]).toEqual([[['ann']], [[]]]);
  });

  it('пачка перемен за один оборот — одно обновление, с последним видом', async () => {
    const { shown, seen, session, says } = stand();
    shown.session = session;
    for (const g of [2, 3, 4]) {
      says(g);
      // Сеанс говорит из своей очереди: между словами успевают микрозадачи, а оборот тот же.
      await Promise.resolve();
    }
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((state) => state.view?.send?.active)).toEqual([4]);
    says(5);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((state) => state.view?.send?.active)).toEqual([4, 5]);
  });

  it('смена хода видна сразу и забирает с собой накопленное', async () => {
    const { shown, seen, session, says, now } = stand();
    shown.session = session;
    says(2);
    shown.phase('failed', 'locked');
    expect(now()).toMatchObject({ phase: 'failed', failure: 'locked' });
    expect(now().view?.send?.active).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
  });

  it('имя и доверие — из закреплённой карточки, а до неё — ничего; картинку сюда не несём', () => {
    const { shown, session, peers, now } = stand();
    shown.session = session;
    expect(now().peer('ann')).toBeNull();
    peers.set('ann', { name: 'Анна', avatar: new Uint8Array(32), linked: true });
    expect(now().peer('ann')).toStrictEqual({ name: 'Анна', linked: true });
  });

  it('старшие — кто был внутри, когда внутри впервые оказался я; дальше не меняются', async () => {
    const { shown, now } = stand();
    const after = async (...members: string[]) => {
      shown.heard(rows(...members), false);
      await vi.advanceTimersByTimeAsync(0);
      return [...now().elders].sort();
    };
    expect(await after('ann', 'boris')).toEqual([]);
    expect(await after('ann', 'boris', '-me')).toEqual([]);
    expect(await after('ann', '-vera', 'me')).toEqual(['ann', 'me']);
    const { elders } = now();
    expect(await after('ann', 'vera', 'me', 'gleb')).toEqual(['ann', 'me']);
    expect(await after('me')).toEqual(['ann', 'me']);
    expect(now().elders).toBe(elders);
  });

  it('снимок, который ничего здесь не меняет, интерфейс не будит; встреча беседы — видна', async () => {
    const { shown, seen, now } = stand();
    shown.heard(rows('ann', 'me'), false);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
    shown.heard(rows('ann', 'me', 'vera'), false);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
    shown.heard(rows('ann', 'me'), true);
    await vi.advanceTimersByTimeAsync(0);
    expect(now().telegram).toBe(true);
  });

  describe('ключ ещё и для вышедшего: спокойно — только пока само устройство видело его уход меньше минуты назад', () => {
    type Reason = View['warnings'][number]['reason'];
    const card = (name: string) => ({ name, avatar: new Uint8Array(32), linked: true });
    /** Анна, Глеб и я во встрече, карточки пришли; Анна шифрует ещё и для Глеба. */
    const begin = async (members = ['ann', 'gleb', 'me']) => {
      const all = stand();
      all.shown.session = all.session;
      for (const [id, name] of Object.entries({ ann: 'Анна', gleb: 'Глеб', twin: 'Глеб' }))
        if (members.includes(id)) all.peers.set(id, card(name));
      all.shown.heard(rows(...members), false);
      await vi.advanceTimersByTimeAsync(0);
      const warns = async (name: string | null = 'Глеб', reason: Reason = 'departed') => {
        all.says(2, 'running', { warnings: [{ sender: 'ann', hid: 'h1', name, reason }] });
        await vi.advanceTimersByTimeAsync(0);
      };
      const recent = () => all.now().view!.warnings.map((warning) => warning.recent ?? false);
      return { ...all, warns, recent };
    };

    it('минута от ухода, а не от предупреждения: до её конца — «только что», ровно с ней — нет', async () => {
      const { shown, peers, warns, recent, seen } = await begin();
      shown.heard(rows('ann', 'me'), false);
      // Карточку ушедшего модуль забывает; имя на ней устройство запомнило раньше.
      peers.delete('gleb');
      await vi.advanceTimersByTimeAsync(20_000);
      await warns();
      expect(recent()).toEqual([true]);
      await vi.advanceTimersByTimeAsync(39_999);
      expect(recent()).toEqual([true]);
      const { length } = seen;
      await vi.advanceTimersByTimeAsync(1);
      // Модуль молчал: о конце минуты интерфейс узнал сам.
      expect(recent()).toEqual([false]);
      expect(seen).toHaveLength(length + 1);
      await warns();
      expect(recent()).toEqual([false]);
    });

    it.each([
      ['назвал ушедшим того, чьего ухода устройство не видело', 'Борис', 'departed'],
      ['получатель без карточки', null, 'unknown'],
      ['получатель вне встречи по снимку', 'Глеб', 'outside'],
      ['имени нет', null, 'departed'],
    ] as const)('%s — «только что» нет сразу', async (_, name, reason) => {
      const { shown, warns, recent } = await begin();
      shown.heard(rows('ann', 'me'), false);
      await warns(name, reason);
      expect(recent()).toEqual([false]);
    });

    it('сервер прячет и показывает строку снова и снова — минута идёт от первого ухода', async () => {
      const { shown, warns, recent } = await begin();
      for (let turn = 0; turn < 4; turn++) {
        shown.heard(rows('ann', 'me'), false);
        await vi.advanceTimersByTimeAsync(10_000);
        shown.heard(rows('ann', 'gleb', 'me'), false);
        await vi.advanceTimersByTimeAsync(5000);
      }
      shown.heard(rows('ann', 'me'), false);
      await warns();
      expect(recent()).toEqual([false]);
    });

    it('мигнул в снимке меньше чем на секунду — это не уход: минута идёт от настоящего', async () => {
      const { shown, warns, recent } = await begin();
      shown.heard(rows('ann', 'me'), false);
      await vi.advanceTimersByTimeAsync(999);
      shown.heard(rows('ann', 'gleb', 'me'), false);
      await vi.advanceTimersByTimeAsync(60_000);
      shown.heard(rows('ann', 'me'), false);
      await vi.advanceTimersByTimeAsync(5000);
      await warns();
      expect(recent()).toEqual([true]);
    });

    it('двое ушли под одним именем — судим по тому, кто ушёл раньше', async () => {
      const { shown, warns, recent } = await begin(['ann', 'gleb', 'twin', 'me']);
      shown.heard(rows('ann', 'twin', 'me'), false);
      await vi.advanceTimersByTimeAsync(50_000);
      shown.heard(rows('ann', 'me'), false);
      await warns();
      expect(recent()).toEqual([true]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(recent()).toEqual([false]);
    });

    it('кто-то ушёл, не назвавшись, — о нём могут и говорить: судим и по нему', async () => {
      const { shown, warns, recent, peers } = await begin(['ann', 'gleb', 'ghost', 'me']);
      shown.heard(rows('ann', 'gleb', 'me'), false);
      await vi.advanceTimersByTimeAsync(61_000);
      shown.heard(rows('ann', 'me'), false);
      peers.delete('gleb');
      await warns();
      expect(recent()).toEqual([false]);
    });

    it('строк больше, чем устройство помнит, — «только что» не говорится ни о ком', async () => {
      const crowd = Array.from({ length: 5000 }, (_, at) => `x${at}`);
      const { shown, warns, recent } = await begin(['gleb', 'ann', 'me', ...crowd]);
      shown.heard(rows('ann', 'me'), false);
      await warns();
      expect(recent()).toEqual([false]);
    });

    it('встреча кончилась посреди минуты — будить интерфейс больше нечему', async () => {
      const { shown, warns, seen } = await begin();
      shown.heard(rows('ann', 'me'), false);
      await warns();
      shown.close();
      const { length } = seen;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(seen).toHaveLength(length);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it.each(['ended', 'failed'] as const)(
    'модуль остановился (%s), а чем это кончится, ещё не сказано — «идёт» с таким видом не показано',
    async (over) => {
      const { shown, seen, session, says, now } = stand();
      shown.session = session;
      shown.phase('running');
      says(2, over);
      await vi.advanceTimersByTimeAsync(0);
      expect(now()).toMatchObject({ phase: over, view: { phase: over } });
      shown.phase('rejoining');
      expect(seen.map((state) => state.phase)).toEqual(['running', over, 'rejoining']);
    },
  );

  it('кончилось: накопленное показано, дальше — тишина; ход конца не затирает отказа и возврата', async () => {
    for (const phase of ['running', 'failed', 'rejoining'] as const) {
      const { shown, seen, session, says, now } = stand();
      shown.session = session;
      shown.phase(phase);
      says(7);
      shown.close();
      expect(now().view?.send?.active).toBe(7);
      expect(now().phase).toBe(phase === 'running' ? 'ended' : phase);
      const count = seen.length;
      says(8);
      shown.heard(rows('me'), true);
      shown.phase('running');
      shown.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(seen).toHaveLength(count);
    }
  });
});
