import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Destination } from '../../core/invitation';
import { rememberedMode, secretFor } from '../../core/meeting-mode';

/**
 * Под названием встречи на предвходе: её здесь ждут шифрованной — в ссылке был секрет или устройство в ней уже бывало.
 * Вход по коду и встреча беседы ничего не говорят: до входа режим неизвестен.
 */
export function EntryLabel({ destination }: { destination: Destination | null }) {
  const { t } = useTranslation();
  if (!expected(destination)) return null;
  return (
    <p className="prejoin-encrypted">
      <Lock aria-hidden="true" />
      {t(($) => $.prejoin.encryption.meeting)}
    </p>
  );
}

function expected(destination: Destination | null): boolean {
  if (destination && 'secret' in destination && destination.secret) return true;
  const room = roomOf(destination);
  return !!room && (rememberedMode(room) !== null || secretFor(room) !== null);
}

function roomOf(destination: Destination | null): string | null {
  switch (destination?.kind) {
    case 'invite':
      return destination.roomId;
    case 'favorite':
      return destination.favorite.roomId;
    case 'recent':
      return destination.admission.roomId;
    case 'account':
      return 'room' in destination.target ? destination.target.room : null;
    default:
      return null;
  }
}
