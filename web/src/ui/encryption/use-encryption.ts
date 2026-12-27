import { useEffect } from 'react';
import type { EncryptionState } from '../../core/meeting-encryption';
import type { Store } from '../../core/store';
import { useStore } from '../primitives';
import { deskOf, type Desk, type Moments } from './desk';

/** Хранилище сеанса ключей встречи — всё, что компонентам шифрования нужно от `Meeting`. */
export type Sealed = { encryption: Store<EncryptionState | null> };

/** Сеанс ключей глазами компонента; `null` — встреча открытая, рисовать нечего. */
export function useEncryption(
  meeting: Sealed,
): { state: EncryptionState; moments: Moments; desk: Desk } | null {
  const state = useStore(meeting.encryption);
  const desk = deskOf(meeting.encryption);
  const moments = useStore(desk.moments);
  useEffect(() => desk.start(), [desk]);
  return state && { state, moments, desk };
}
