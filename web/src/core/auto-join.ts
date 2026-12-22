import { chatAutoJoin } from './chat-shelf';
import { autoJoinEnabled } from './favorites';
import type { Destination } from './invitation';

/**
 * Входить ли туда сразу, без экрана входа. Переключатель — у встречи, а не у пути к ней: вошедший через Telegram
 * открывает ту же встречу избранного аккаунтом (`kind: 'account'`), и автоподключение обязано сработать и там.
 */
export function autoJoins(destination: Destination | null | undefined): boolean {
  if (destination?.kind === 'favorite') return autoJoinEnabled(destination.favorite.roomId);
  if (destination?.kind !== 'account' || destination.resumed) return false;
  return 'place' in destination.target
    ? chatAutoJoin(destination.target.place)
    : autoJoinEnabled(destination.target.room);
}
