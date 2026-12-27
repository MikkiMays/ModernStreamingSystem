import { RoomApi } from '../api/client';
import type { Admission } from '../api/types';
import { t } from '../i18n';
import { FriendlyError } from './failure';
import { modeRefusal, type Expectation, type ModeRefusal } from './meeting-mode';

/** Выйти этим пропуском: во встречу, куда он ведёт, человек не войдёт. */
export const giveBack = (admission: Admission): void =>
  void new RoomApi(admission).command({ commandId: crypto.randomUUID(), type: 'leave' }).catch(() => {});

/** Почему сверка ({@link modeRefusal}) не пустила — словами для человека. */
export const refusalReason = (refusal: ModeRefusal): string =>
  t(($) => $.meeting.entry.downgrade[refusal === 'created' ? 'remembered' : refusal]);

/** Отказ для экрана, который отказывать уже умеет: `title` — его заголовок вместо общего, `message` — почему. */
export class WrongMeeting extends FriendlyError {
  readonly title = t(($) => $.meeting.entry.downgrade.title);
}

/**
 * Не та встреча: место отдано, и вот что сказать; `null` — входить можно. Звать до `new Meeting` — гостю и Mini App; у
 * основного приложения для этого своя страница (`ui/encryption/EntryRefusal.tsx`).
 */
export function wrongMeeting(admission: Admission, expect: Expectation): WrongMeeting | null {
  const refusal = modeRefusal(admission, expect);
  if (!refusal) return null;
  giveBack(admission);
  return new WrongMeeting(refusalReason(refusal));
}
