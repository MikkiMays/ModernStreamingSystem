import type { Admission } from '../api/types';

/*
  Договор встречи со связкой шифрования: что интерфейс читает и больше ничего. Из `e2ee/` здесь нет ни значения, ни
  типа — открытой встрече шифрование не стоит ни байта, а интерфейс не зависит от того, как устроены ключи.
*/

/** Что интерфейс знает о шифровании встречи (`design/e2ee-ui.md` §2). `null` в хранилище — встреча открытая. */
export interface EncryptionState {
  phase: 'starting' | 'running' | 'rejoining' | 'failed' | 'ended';
  failure: 'unsupported' | 'locked' | 'card-rejected' | null;
  hasLink: boolean;
  telegram: boolean;
  view: EncryptionView | null;
  peer(id: string): { name: string; linked: boolean } | null;
  elders: ReadonlySet<string>;
  approve(id: string): void;
  rejoin(): void;
}
/** Поля `View` модуля состояния, которые читает интерфейс: та же форма, свой тип — продукт не зависит от `e2ee/`. */
export interface EncryptionView {
  phase: 'idle' | 'running' | 'ended' | 'failed';
  publish: boolean;
  send: { built: number; active: number; run: number } | null;
  hold: boolean;
  rcp: string[];
  ask: string[];
  tiles: { member: string; tile: 'ok' | 'waiting' | 'no-key' | 'reconnect' }[];
  overall: 'ok' | 'waiting' | 'no-key';
  warnings: {
    sender: string;
    hid: string;
    name: string | null;
    reason: 'departed' | 'unknown' | 'outside';
  }[];
  warningsMore: number;
  overflow: boolean;
}

/** Шифрованная ли встреча — по снимку пропуска. */
export function encrypted(admission: Pick<Admission, 'snapshot'>): boolean {
  return typeof admission.snapshot.e2ee === 'number';
}
