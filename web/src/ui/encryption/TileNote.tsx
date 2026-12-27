import { DoorClosed, EyeOff, KeyRound, RefreshCw, ShieldQuestionMark, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Translate } from '../../i18n';
import { useEncryption, type Sealed } from './use-encryption';
import { tileNote, unverified, type TileNoteKind } from './view';
import '../video-paused.css';

const NOTES: Record<TileNoteKind, { Icon: LucideIcon; warning?: true }> = {
  asks: { Icon: DoorClosed },
  quiet: { Icon: KeyRound },
  nokey: { Icon: KeyRound, warning: true },
  reconnect: { Icon: RefreshCw },
  hidden: { Icon: EyeOff, warning: true },
};

/** Причина полностью: подсказкой плашки и строкой меню — там, где коротких слов мало. */
const reasonOf = (t: Translate, kind: TileNoteKind): string | null => {
  if (kind === 'quiet') return t(($) => $.encryption.tile.quietHint);
  if (kind === 'nokey') return t(($) => $.encryption.tile.nokeyHint);
  if (kind === 'hidden') return t(($) => $.encryption.hidden.text);
  return null;
};

/** Плашка о ключах участника — того же семейства, что «картинка на паузе». */
export function KeyNote({ kind }: { kind: TileNoteKind }) {
  const { t } = useTranslation();
  const { Icon, warning } = NOTES[kind];
  const text = t(($) => $.encryption.tile[kind]);
  return (
    <span
      className="video-paused encryption-note"
      data-tone={warning ? 'warning' : undefined}
      title={reasonOf(t, kind) ?? text}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

/**
 * Плашка плитки: о ключах — вместо `children` («картинка на паузе»), двух сразу не бывает. `silent` — участник
 * переподключается, и об этом уже сказано там же.
 */
export function TileNote({
  meeting,
  id,
  silent,
  children,
}: {
  meeting: Sealed;
  id: string;
  silent: boolean;
  children?: ReactNode;
}) {
  const encryption = useEncryption(meeting);
  const kind = encryption && !silent ? tileNote(encryption.state, encryption.moments.elapsed, id) : null;
  return kind ? <KeyNote kind={kind} /> : children;
}

/** Та же причина строкой в меню плитки: подсказку плашки пальцем не прочесть. */
export function TileReason({ meeting, id }: { meeting: Sealed; id: string }) {
  const { t } = useTranslation();
  const encryption = useEncryption(meeting);
  const kind = encryption && tileNote(encryption.state, encryption.moments.elapsed, id);
  const reason = kind && reasonOf(t, kind);
  return reason ? <p className="participant-menu__reason">{reason}</p> : null;
}

/** «Без проверки» после имени — исключение среди проверенных: где не проверен никто, об этом говорит шапка. */
export function UnverifiedSign({ meeting, id }: { meeting: Sealed; id: string }) {
  const { t } = useTranslation();
  const encryption = useEncryption(meeting);
  if (!encryption || !unverified(encryption.state, id)) return null;
  const label = t(($) => $.encryption.trust.uncheckedLabel);
  return (
    <span className="unverified-sign" role="img" aria-label={label} title={label}>
      <ShieldQuestionMark size={16} />
    </span>
  );
}
