import type { EncryptionState, EncryptionView } from '../../core/meeting-encryption';
import type { Moments } from './desk';

type Peer = { name: string; linked: boolean };

/** Сеанс ключей глазами интерфейса — для тестов и витрины: здоровая встреча со ссылкой, правится по полю. */
export function encryptionState({
  view,
  peers = {},
  ...state
}: Partial<Omit<EncryptionState, 'view' | 'peer'>> & {
  view?: Partial<EncryptionView> | null;
  peers?: Record<string, Peer>;
} = {}): EncryptionState {
  return {
    phase: 'running',
    failure: null,
    hasLink: true,
    telegram: false,
    elders: new Set(),
    approve: () => {},
    rejoin: () => {},
    ...state,
    view: view === null ? null : encryptionView(view),
    peer: (id) => peers[id] ?? null,
  };
}

export function encryptionView(view: Partial<EncryptionView> = {}): EncryptionView {
  return {
    phase: 'running',
    publish: true,
    send: { built: 1, active: 1, run: 0 },
    hold: false,
    rcp: [],
    ask: [],
    tiles: [],
    overall: 'ok',
    warnings: [],
    warningsMore: 0,
    overflow: false,
    ...view,
  };
}

/** Плитки по строкам: `{ anna: 'ok' }`. */
export const tilesOf = (tiles: Record<string, EncryptionView['tiles'][number]['tile']>) =>
  Object.entries(tiles).map(([member, tile]) => ({ member, tile }));

/** Ничего не нажато и ничего ещё не отстояло срок. */
export const quietMoments = (moments: Partial<Moments> = {}): Moments => ({
  elapsed: new Set(),
  admitting: new Set(),
  failed: new Set(),
  denied: new Set(),
  said: [],
  ...moments,
});
