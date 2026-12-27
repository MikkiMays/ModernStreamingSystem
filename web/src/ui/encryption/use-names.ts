import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Snapshot } from '../../api/types';
import { encrypted, type EncryptionState } from '../../core/meeting-encryption';
import { AS_IS, namesIn, renamer, selfIn, type NamedMeeting, type Names } from '../../core/peer-names';
import { Store } from '../../core/store';
import { useStore } from '../primitives';

/** Открытой встрече ждать имён неоткуда. */
const OPEN = new Store<EncryptionState | null>(null);

/**
 * Снимок встречи (`room`), из которого экран берёт имена, и замена для того, что приехало мимо снимка (`rename`): итоги
 * игр, очередь музыки. В открытой встрече это сам снимок. Кто рисует имя с пометкой, берёт `told(person)` и отдаёт его
 * `PeerName`.
 */
export function useNames(meeting: NamedMeeting): { room: Snapshot; rename: Names['rename'] } {
  const { t } = useTranslation();
  const snapshot = useStore(meeting.snapshot);
  const { admission } = meeting;
  const sealed = encrypted(admission);
  // Имя, под которым вошли, за встречу не меняется, а лежит оно в хранилище устройства.
  const self = useMemo(() => (sealed ? selfIn(admission) : null), [sealed, admission]);
  const state = useStore(sealed ? meeting.encryption : OPEN);
  const unknown = t(($) => $.encryption.name.empty);
  // Вид ключей меняется чаще имён. Пока имена те же, те же и предметы: иначе стол начинал бы ход заново.
  const known = self && JSON.stringify(namesIn(snapshot.participants, self, state));
  return useMemo(() => {
    const names = known === null ? AS_IS : renamer(JSON.parse(known) as ReturnType<typeof namesIn>, unknown);
    return { room: names.room(snapshot), rename: names.rename };
  }, [snapshot, known, unknown]);
}
