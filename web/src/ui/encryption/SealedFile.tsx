import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChatBody } from '../../core/chat-view';
import type { Meeting } from '../../core/meeting';
import { fileRules } from '../../core/meeting-encryption';
import { formatBytes } from '../chat';
import { FileRow } from '../ChatFiles';
import { IconButton } from '../kit';
import { useStoreValue } from '../primitives';

/**
 * Файл в переписке шифрованной встречи. Имя видно целиком: чем файл кончается, решает, открывать ли его. Опасный при
 * запрете сервера не скачивается: сам сервер о нём не знает.
 */
export function SealedFile({
  meeting,
  id,
  body: { name, size, executable },
  door,
}: {
  meeting: Pick<Meeting, 'saves' | 'save'>;
  /** Строка переписки. */
  id: string;
  body: Extract<ChatBody, { state: 'file' }>;
  /** Человек за дверью: ядро файла ему не отдаст. */
  door: boolean;
}) {
  const { t } = useTranslation();
  const save = useStoreValue(meeting.saves, (saves) => saves.get(id));
  const blocked = useStoreValue(fileRules, (rules) => rules?.executable === 'block') && executable;
  const trouble = () => {
    if (blocked) return t(($) => $.errors.FILE_TYPE_BLOCKED);
    if (save?.state === 'damaged') return t(($) => $.encryption.chat.file.damaged);
    if (save?.state === 'gone') return t(($) => $.encryption.chat.file.gone);
    return save?.state === 'failed' ? save.why : null;
  };
  const words = trouble();
  const progress = save?.state === 'saving' ? save.progress : null;
  return (
    <FileRow
      name={<bdi>{name}</bdi>}
      executable={executable && !blocked}
      note={
        progress !== null ? (
          // Счёт процентов вслух заглушил бы разговор.
          <small className="sealed-file__progress" aria-live="off">
            <span>
              {t(($) => $.encryption.chat.file.saving)} {Math.round(progress * 100)}%
            </span>
            <progress value={progress} max={1} aria-label={t(($) => $.encryption.chat.file.progress)} />
          </small>
        ) : words !== null ? (
          <small className="sealed-file__trouble" role={blocked ? undefined : 'alert'}>
            {words}
          </small>
        ) : (
          <small>
            {formatBytes(t, size)} · {t(($) => $.sidebar.temporary)}
          </small>
        )
      }
    >
      {!door && !blocked && (
        <IconButton
          label={t(($) => $.sidebar.download, { name })}
          // Нажавший с клавиатуры остаётся на кнопке, даже если скачивать уже нечего.
          aria-disabled={save?.state === 'gone' || undefined}
          onClick={save?.state === 'gone' ? undefined : () => void meeting.save(id)}
        >
          <Download size={20} />
        </IconButton>
      )}
    </FileRow>
  );
}
