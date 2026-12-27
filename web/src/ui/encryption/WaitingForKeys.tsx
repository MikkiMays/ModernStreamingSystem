import { Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEncryption, type Sealed } from './use-encryption';
import { awaiting, unheard } from './view';

/** Сцена — или, пока меня не впустили, экран ожидания вместо неё: видеть и слышать там всё равно нечего. */
export function WaitingForKeys({ meeting, children }: { meeting: Sealed; children: ReactNode }) {
  const encryption = useEncryption(meeting);
  return encryption && awaiting(encryption.state) ? (
    <WaitingScreen unheard={unheard(encryption.state)} />
  ) : (
    children
  );
}

/** Тот же экран, что у двери ведущего, с другими словами: впустить может любой участник. */
export function WaitingScreen({ unheard }: { unheard: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="ended-stage media-stage">
      <span className="waiting-orbit">
        <Users size={32} aria-hidden="true" />
      </span>
      <h2>{t(($) => $.encryption.waiting.title)}</h2>
      <p>{t(($) => $.encryption.waiting.text)}</p>
      {unheard && <p>{t(($) => $.encryption.waiting.unheard)}</p>}
    </div>
  );
}
