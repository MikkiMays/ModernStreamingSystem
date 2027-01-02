import { Paperclip } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { executable, fileName } from '../../core/file-name';
import type { Meeting } from '../../core/meeting';
import { fileRules } from '../../core/meeting-encryption';
import { shownName } from '../../core/participant-name';
import { MAX_PENDING, oversize, pastedImage, sift } from '../chat';
import { ChatAttachments } from '../ChatAttachments';
import { UploadStrip } from '../ChatFiles';
import { useCopyMessage } from '../ChatMessage';
import { Composer } from '../Composer';
import { Button, IconButton } from '../kit';
import { useStore, useStoreValue } from '../primitives';
import { useMeetingFiles } from '../useMeetingFiles';
import { ChatLog } from './ChatLog';
import { Phrase } from './names';
import { outgoingOf } from './outgoing';
import { awaiting, unadmitted } from './view';
import './sealed-chat.css';

/** Файл среди перетащенного или вставленного. Текст рядом с картинкой важнее её: так копирует документ. */
const withFile = (data: DataTransfer) => data.files.length > 0 && !data.getData('text/plain').trim();

/**
 * Чат шифрованной встречи (Р-204). Для человека он тот же, что в открытой: те же пузыри, поле и клавиши; другое — откуда
 * строки и куда уходит текст. Приходит отдельной частью: открытой встрече он не нужен.
 *
 * Текст сообщения — только на экране: ни в подсказках, ни в данных разметки, ни в журнале его быть не должно. Имя файла —
 * ещё и в названиях его кнопок: без него не понять, какой из файлов скачать.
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
  const rules = useStore(fileRules);
  const offered = !!rules?.offered;
  const { door } = useMeetingFiles(meeting);
  const attached = useStore(meeting.attached).filter((one) => !one.leaving);
  const fileInput = useRef<HTMLInputElement>(null);
  /** Почему выбранный файл не взят. */
  const [refusal, setRefusal] = useState('');
  const [sent, setSent] = useState(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const send = async () => {
    if (writable && (await outgoing.send())) setSent((count) => count + 1);
  };
  const attach = (files: ArrayLike<File> | null) => {
    if (!files?.length) return;
    if (!offered) return setRefusal(t(($) => $.encryption.chat.files));
    if (!writable) return;
    const { accepted, problem } = sift(files, (file) => {
      if (rules.executable === 'block' && executable(fileName(file.name)))
        return t(($) => $.errors.FILE_TYPE_BLOCKED);
      // Запечатанный файл чуть больше: впритык к пределу он может и не поместиться.
      return meeting.fits(file.size) ? null : oversize(t, file, Math.min(rules.max, file.size - 1));
    });
    setRefusal(problem);
    if (accepted.length) meeting.attached.update((now) => [...now, ...accepted].slice(0, MAX_PENDING));
  };
  return (
    <div
      className="chat-panel"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        attach(e.dataTransfer.files);
      }}
    >
      <ChatLog meeting={meeting} sent={sent} ended={ended} files={offered} door={door} onCopy={copy} />
      <UploadStrip uploader={meeting.uploader} writable={writable} />
      {refusal && (
        <p className="composer-refusal" role="alert">
          {refusal}
        </p>
      )}
      <ChatAttachments
        files={attached}
        onRemove={(id) => meeting.attached.update((now) => now.filter((one) => one.id !== id))}
      />
      <Composer
        draft={meeting.draft}
        writable={writable}
        ended={ended}
        sending={sending}
        laden={attached.length > 0}
        field={field}
        autoComplete="off"
        onSend={() => void send()}
        onEdit={() => setRefusal('')}
        onPaste={(e) => {
          const image = offered ? pastedImage(e.clipboardData) : null;
          if (!image && (offered || !withFile(e.clipboardData))) return;
          e.preventDefault();
          attach(image ? [image] : e.clipboardData.files);
        }}
      >
        {offered && (
          <>
            <input
              type="file"
              ref={fileInput}
              hidden
              multiple
              aria-label={t(($) => $.sidebar.attach)}
              onChange={(e) => {
                attach(e.target.files);
                e.target.value = '';
              }}
            />
            <IconButton
              label={t(($) => $.sidebar.attach)}
              className="composer__attach"
              disabled={!writable}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={20} />
            </IconButton>
          </>
        )}
      </Composer>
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
  return (
    <div className="chat-waiting" data-shown={!!waiting || outside || undefined}>
      {outside && <span>{t(($) => $.encryption.waiting.title)}</span>}
      <span role="status">
        {waiting && (
          <Unadmitted
            meeting={meeting}
            about="waiting"
            otherwise={t(($) => $.encryption.chat.waiting[waiting])}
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
