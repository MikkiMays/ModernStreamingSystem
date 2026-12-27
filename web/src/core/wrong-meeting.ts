import { RoomApi } from '../api/client';
import type { Admission } from '../api/types';
import { t } from '../i18n';
import { modeRefusal, type Expectation, type ModeRefusal } from './meeting-mode';

/** Выйти этим пропуском: во встречу, куда он ведёт, человек не войдёт. */
export const giveBack = (admission: Admission): void =>
  void new RoomApi(admission).command({ commandId: crypto.randomUUID(), type: 'leave' }).catch(() => {});

/** Отказ сверки ({@link modeRefusal}) — словами для человека. */
export function refusalWords(refusal: ModeRefusal): string {
  const text = t(($) => $.meeting.entry.downgrade[refusal === 'created' ? 'remembered' : refusal]);
  const title = t(($) => $.meeting.entry.downgrade.title);
  return t(($) => $.meeting.entry.downgrade.notice, { title, text });
}

/**
 * Не та встреча: место отдано, и вот слова; `null` — входить можно. Звать до `new Meeting` — страницам, у которых отказ
 * уже умеет показать свой экран.
 */
export function wrongMeeting(admission: Admission, expect: Expectation): string | null {
  const refusal = modeRefusal(admission, expect);
  if (!refusal) return null;
  giveBack(admission);
  return refusalWords(refusal);
}
