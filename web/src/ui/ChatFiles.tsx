import { File, Pause, Play, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Uploader } from '../core/uploader';
import { ExecutableNote } from './abuse/Notices';
import { IconButton } from './kit';
import { useStore } from './primitives';

/** Файл в ленте чата — на вид один в открытой и в шифрованной встрече. `children` — что с ним можно сделать. */
export function FileRow({
  name,
  title,
  executable,
  note,
  children,
}: {
  name: ReactNode;
  title?: string;
  executable: boolean;
  note: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="file-row">
      <span className="file-icon">
        <File size={20} />
      </span>
      <div>
        <strong title={title}>{name}</strong>
        {note}
        <ExecutableNote file={{ executable }} />
      </div>
      {children}
    </div>
  );
}

/** Полоса загрузки над полем. `sending` и `unsent` бывают только в шифрованной встрече: там о загруженном ещё надо сказать. */
export function UploadStrip({
  uploader,
  writable,
}: {
  uploader: Pick<Uploader, 'state' | 'pause' | 'resume' | 'cancel'>;
  writable: boolean;
}) {
  const { t } = useTranslation();
  const { name, progress, status, error } = useStore(uploader.state);
  if (status === 'idle') return null;
  const words = () => {
    switch (status) {
      case 'paused':
        return t(($) => $.sidebar.paused);
      case 'sending':
        return t(($) => $.encryption.chat.file.sending);
      case 'unsent':
        return t(($) => $.encryption.chat.file.unsent);
      case 'done':
        return t(($) => $.sidebar.done);
      case 'error':
        return t(($) => $.sidebar.failed);
      default:
        return Math.round(progress * 100) + '%';
    }
  };
  return (
    <div className="upload-progress">
      <strong>{name}</strong>
      <progress value={progress} max={1} aria-label={t(($) => $.sidebar.progress)} />
      <div>
        <span>{words()}</span>
        {status === 'uploading' ? (
          <IconButton size="sm" label={t(($) => $.sidebar.pause)} onClick={() => void uploader.pause()}>
            <Pause size={16} />
          </IconButton>
        ) : (
          ['paused', 'error', 'unsent'].includes(status) && (
            <IconButton
              size="sm"
              label={
                status === 'unsent' ? t(($) => $.encryption.chat.file.again) : t(($) => $.sidebar.resume)
              }
              disabled={!writable}
              onClick={() => uploader.resume()}
            >
              <Play size={16} />
            </IconButton>
          )
        )}
        <IconButton
          size="sm"
          label={status === 'done' ? t(($) => $.sidebar.hide) : t(($) => $.sidebar.cancel)}
          onClick={() => void uploader.cancel()}
        >
          <X size={16} />
        </IconButton>
      </div>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
