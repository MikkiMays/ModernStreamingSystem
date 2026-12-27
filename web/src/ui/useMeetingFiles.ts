import { useQuery } from '@tanstack/react-query';
import { ApiError } from '../api/client';
import type { Meeting } from '../core/meeting';
import { encrypted } from '../core/meeting-encryption';
import { useStore } from './primitives';

/**
 * Встречу закрыли, а файлов в ней не было: ядро убирает такую комнату сразу (`Lifecycle`), и список вложений
 * отвечает 404. Это «вложений нет», а не сбой: красная строка под перепиской и опрос каждые 5 секунд ни к чему.
 */
export const roomGone = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Вложения встречи — список для чата и для экрана конца, один на обоих.
 *
 * `door` — человек за дверью (Р-171): вышел, выпал или исключён, и файлов ядро ему не отдаёт. Его ответ «пусто» был
 * бы неправдой про встречу, где файлы есть, поэтому список больше не спрашивается, а уже показанные строки
 * остаются. Завершённую встречу ядро читать даёт — сидевшим при завершении; кому именно, решает оно само.
 */
export function useMeetingFiles(meeting: Meeting, poll = false) {
  const snapshot = useStore(meeting.snapshot);
  const ended = useStore(meeting.ended);
  const kept = useStore(meeting.messagesKept);
  const door = !!ended && (!snapshot.closedAt || kept);
  const files = useQuery({
    queryKey: ['files', snapshot.id, meeting.admission.participantId],
    queryFn: meeting.api.files,
    // В зашифрованной встрече вложений нет: ядро их пока не принимает.
    enabled: !door && !encrypted(meeting.admission),
    refetchInterval: (query) => (poll && !roomGone(query.state.error) ? 5000 : false),
    retry: (count, error) => !roomGone(error) && count < 3,
  });
  return { files, door };
}
