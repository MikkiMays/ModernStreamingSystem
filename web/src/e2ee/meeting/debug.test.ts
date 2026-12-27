import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptionDebug, type EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { exposeDebug } from './debug';

/** Служебные сведения: только под флагом, только номера строк, слова и числа, и только пока встреча идёт. */
const [ME, ANN] = ['00000001-0000-4000-8000-000000000000', '00000002-0000-4000-8000-000000000000'];
const HID = 'f'.repeat(64);

function stand() {
  const [approve, rejoin] = [vi.fn(), vi.fn()];
  const store = new Store<EncryptionState | null>({
    ...{ phase: 'running', failure: null, hasLink: true, telegram: false, elders: new Set([ME, ANN]) },
    ...{ approve, rejoin, peer: () => ({ name: 'Анна Петровна', linked: true }) },
    view: {
      ...{ phase: 'running', publish: true, send: { built: 3, active: 2, run: 1 }, hold: false },
      ...{ rcp: [ANN], ask: [], tiles: [{ member: ANN, tile: 'ok' }], overall: 'ok' },
      warnings: [{ sender: ANN, hid: HID, name: 'Анна Петровна', reason: 'departed' }],
      ...{ warningsMore: 2, overflow: false },
    },
  });
  const metrics = { session: { heals: 1 }, transport: { posted: 4 }, media: { failed: 0, generation: 3 } };
  const parts = {
    session: { metrics: () => metrics.session },
    transport: { stats: () => metrics.transport },
    media: { stats: async () => metrics.media },
  };
  return { store, approve, rejoin, expose: () => exposeDebug(store, parts) };
}
beforeEach(() => localStorage.setItem('cord:dev:e2ee', '1'));
afterEach(() => {
  localStorage.clear();
  delete (window as { __cordE2ee?: unknown }).__cordE2ee;
});

describe('служебные сведения о шифровании', () => {
  it('без флага — ничего', () => {
    localStorage.clear();
    stand().expose();
    expect('__cordE2ee' in window).toBe(false);
    expect(encryptionDebug()).toBeNull();
  });

  it('под флагом — вид встречи номерами строк: ни имён, ни отпечатков, ни функций', () => {
    stand().expose();
    expect(encryptionDebug()!.state()).toStrictEqual({
      ...{ phase: 'running', failure: null, hasLink: true, telegram: false, elders: [ME, ANN] },
      view: {
        ...{ phase: 'running', publish: true, send: { built: 3, active: 2, run: 1 }, hold: false },
        ...{ rcp: [ANN], ask: [], tiles: [{ member: ANN, tile: 'ok' }], overall: 'ok' },
        ...{ warnings: [{ sender: ANN, reason: 'departed' }], warningsMore: 2, overflow: false },
      },
    });
  });

  it('счётчики трёх частей — одним плоским списком чисел', async () => {
    stand().expose();
    expect(await encryptionDebug()!.metrics()).toEqual({
      ...{ 'session.heals': 1, 'transport.posted': 4, 'media.failed': 0, 'media.generation': 3 },
    });
  });

  it('«Впустить» и «Войти заново» — те же действия, что у интерфейса', () => {
    const { expose, approve, rejoin } = stand();
    expose();
    encryptionDebug()!.approve(ANN);
    encryptionDebug()!.rejoin();
    expect([approve.mock.calls, rejoin.mock.calls]).toEqual([[[ANN]], [[]]]);
  });

  it('только для чтения: ни подменить, ни дописать', () => {
    stand().expose();
    const mine = encryptionDebug()!;
    expect(() => Object.assign(window, { __cordE2ee: {} })).toThrow(TypeError);
    expect(() => Object.assign(mine, { state: () => null })).toThrow(TypeError);
    expect(encryptionDebug()).toBe(mine);
  });

  it('снято после встречи; новая строка своего не теряет, если прежняя разобрана позже', () => {
    const first = stand().expose();
    first();
    expect('__cordE2ee' in window).toBe(false);
    const old = stand().expose();
    const next = stand().expose();
    const shown = encryptionDebug();
    old();
    expect(encryptionDebug()).toBe(shown);
    next();
    expect(encryptionDebug()).toBeNull();
  });
});
