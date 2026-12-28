import { useSyncExternalStore } from 'react';
import { rememberedRooms } from '../../core/meeting-mode';

function subscribe(changed: () => void) {
  window.addEventListener('storage', changed);
  return () => window.removeEventListener('storage', changed);
}

/**
 * Встречи, которые это устройство помнит шифрованными, — для списков главной. Из встречи возвращаются на новую главную, и
 * читает она заново; а в соседней вкладке войти могли и при открытой.
 */
export function useRemembered(): ReadonlySet<string> {
  const rooms = useSyncExternalStore(subscribe, () => rememberedRooms().join());
  return new Set(rooms.split(','));
}
