import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Meeting } from '../../core/meeting';
import { shownName } from '../../core/participant-name';
import { useCopyMessage } from '../ChatMessage';
import { Composer } from '../Composer';
import { Button } from '../kit';
import { useStore, useStoreValue } from '../primitives';
import { ChatLog } from './ChatLog';
import { Phrase } from './names';
import { outgoingOf } from './outgoing';
import { awaiting, sends, unadmitted, unheard } from './view';
import './sealed-chat.css';

/** Файл среди перетащенного или вставленного. Текст рядом с картинкой важнее её: так копирует документ. */
const withFile = (data: DataTransfer) => data.files.length > 0 && !data.getData('text/plain').trim();

/**
 * Чат шифрованной встречи (Р-204). Для человека он тот же, что в открытой: те же пузыри, поле и клавиши; другое — откуда
 * строки и куда уходит текст. Приходит отдельной частью: открытой встрече он не нужен.
 *
 * Текст сообщения — только на экране: ни в подсказках, ни в данных разметки, ни в журнале его быть не должно.
 */
export default function SealedChat({ meeting }: { meeting: Meeting }) {
  const { t } = useTranslation();
  const outgoing = outgoingOf(meeting);
  const sending = useStore(outgoing.sending);
  const error = useStore(outgoing.error);
  const ended = useStoreValue(meeting.ended, Boolean);
  const ready = useStoreValue(meeting.chat, (chat) => chat !== null);
  const me = meeting.admission.participantId;
  const inside = useStoreValue(meeting.snapshot, ({ participants }) => {
    const self = participants.find(({ id }) => id === me);
    return !!self && self.status !== 'WAITING';
  });
  // Пока не впустили, писать некому: сообщение только ждало бы (`csk1/shell/chat.ts`).
  const outside = useStoreValue(meeting.encryption, (state) => !!state && awaiting(state));
  const writable = !ended && inside && ready && !outside;
  const { copy, copied } = useCopyMessage(outgoing.tell);
  const [refused, setRefused] = useState(false);
  const [sent, setSent] = useState(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const send = async () => {
    if (writable && (await outgoing.send())) setSent((count) => count + 1);
  };
  return (
    <div
      className="chat-panel"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files.length) setRefused(true);
      }}
    >
      <ChatLog meeting={meeting} sent={sent} ended={ended} onCopy={copy} />
      {refused && (
        <p className="composer-refusal" role="alert">
          {t(($) => $.encryption.chat.files)}
        </p>
      )}
      <Composer
        draft={meeting.draft}
        writable={writable}
        ended={ended}
        sending={sending}
        field={field}
        autoComplete="off"
        onSend={() => void send()}
        onEdit={() => setRefused(false)}
        onPaste={(e) => {
          if (!withFile(e.clipboardData)) return;
          e.preventDefault();
          setRefused(true);
        }}
      />
      <Waiting
        meeting={meeting}
        outside={outside && !ended}
        onStop={() => {
          outgoing.stop();
          field.current?.focus();
        }}
      />
      {copied && (
        <p className="chat-feedback" role="status">
          {copied}
        </p>
      )}
      {error && (
        <p role="alert" className="form-error panel-error">
          {typeof error === 'string' ? (
            error
          ) : (
            <Unadmitted meeting={meeting} about="unsent" otherwise={t(($) => $.failure.places.chat)} />
          )}
        </p>
      )}
    </div>
  );
}

/** Кого впустить, чтобы сообщение было кому прочитать: одного — по имени. Впускать некого — `otherwise`. */
function Unadmitted({
  meeting,
  about,
  otherwise,
}: {
  meeting: Meeting;
  about: 'waiting' | 'unsent';
  otherwise: string;
}) {
  const { t } = useTranslation();
  const count = useStoreValue(meeting.encryption, (state) => (state ? unadmitted(state).length : 0));
  const name = useStoreValue(meeting.encryption, (state) => (state && unadmitted(state)[0]) || '');
  if (!count) return otherwise;
  const waiting = about === 'waiting';
  if (count > 1)
    return waiting
      ? t(($) => $.encryption.chat.waiting.admitSome)
      : t(($) => $.encryption.chat.unadmitted.some);
  return (
    <Phrase
      text={(slots) =>
        waiting
          ? t(($) => $.encryption.chat.waiting.admit, slots)
          : t(($) => $.encryption.chat.unadmitted.one, slots)
      }
      parts={{ name: { name: shownName(name) ?? t(($) => $.encryption.name.empty) } }}
    />
  );
}

/**
 * Чего ждём: сообщение — ключей, и его можно отменить, а я сам — пока впустят. Область диктора стоит всегда, иначе первое её
 * слово пропало бы; о допуске он уже слышал от шапки.
 */
function Waiting({ meeting, outside, onStop }: { meeting: Meeting; outside: boolean; onStop: () => void }) {
  const { t } = useTranslation();
  const waiting = useStore(meeting.waiting);
  const changing = useStoreValue(meeting.encryption, (state) => !!state && sends(state) && !unheard(state));
  return (
    <div className="chat-waiting" data-shown={waiting || outside || undefined}>
      {outside && <span>{t(($) => $.encryption.waiting.title)}</span>}
      <span role="status">
        {waiting && (
          <Unadmitted
            meeting={meeting}
            about="waiting"
            otherwise={
              changing ? t(($) => $.encryption.chat.waiting.left) : t(($) => $.encryption.chat.waiting.keys)
            }
          />
        )}
      </span>
      {waiting && (
        <Button size="sm" variant="quiet" onClick={onStop}>
          {t(($) => $.encryption.chat.waiting.cancel)}
        </Button>
      )}
    </div>
  );
}
