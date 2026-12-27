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
  const shown = new Shown(store, ME, { hasLink: true, approve, rejoin });
  const seen: EncryptionState[] = [];
  store.subscribe(() => seen.push(store.get()!));
  let current = view(1);
  const peers = new Map<string, { name: string; avatar: Uint8Array; linked: boolean }>();
  const session = { view: () => current, peer: (id: string) => peers.get(id) ?? null };
  /** Сеанс сказал: вид изменился. */
  const says = (g: number, phase?: View['phase']) => {
    current = view(g, phase);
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
