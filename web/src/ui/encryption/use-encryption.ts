import { useEffect } from 'react';
import type { Admission, Snapshot } from '../../api/types';
import { encrypted, type EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { useStore } from '../primitives';
import { deskOf, type Desk, type Moments } from './desk';
import { amid, unkeyed } from './view';

/** Всё, что компонентам шифрования нужно от `Meeting`: хранилище сеанса ключей и снимок — кто переподключается. */
export type Sealed = {
  encryption: Store<EncryptionState | null>;
  snapshot?: Store<Pick<Snapshot, 'participants'>>;
};

const ALONE = new Store<Pick<Snapshot, 'participants'>>({ participants: [] });

/** Сеанс ключей глазами компонента; `null` — встреча открытая, рисовать нечего. */
export function useEncryption(
  meeting: Sealed,
): { state: EncryptionState; moments: Moments; desk: Desk } | null {
  const said = useStore(meeting.encryption);
  // Открытой встрече снимок здесь не нужен — и перерисовывать её из-за него незачем.
  const { participants } = useStore((said && meeting.snapshot) || ALONE);
  const desk = deskOf(meeting.encryption);
  const moments = useStore(desk.moments);
  useEffect(() => desk.start(), [desk]);
  if (!said) return null;
  const away = participants.filter(({ status }) => status === 'RECOVERING').map(({ id }) => id);
  return { state: amid(said, new Set(away)), moments, desk };
}

/** Может ли кого-то быть не слышно из-за ключей; в открытой встрече — нет. */
export function useUnkeyed(meeting: Sealed & { admission: Pick<Admission, 'snapshot'> }): boolean {
  const said = useStore(meeting.encryption);
  return encrypted(meeting.admission) && unkeyed(said);
}
