import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { chatOffered, fileRules } from '../../core/meeting-encryption';
import { useStore } from '../primitives';

/**
 * Новая встреча будет шифрованной — на её экране, среди того, что о ней решают (Р-210). Это не выбор: его сделали на
 * главной. Чего такая встреча лишается и кто в неё не войдёт — сказано здесь, пока можно вернуться.
 */
export function SealedNote() {
  const { t } = useTranslation();
  const chat = useStore(chatOffered);
  const files = useStore(fileRules)?.offered;
  const meant = chat ? (files ? 'onWithFiles' : 'onWithChat') : 'on';
  return (
    <div className="prejoin-sealed">
      <Lock aria-hidden="true" />
      <p className="prejoin-sealed__title">{t(($) => $.prejoin.encryption.meeting)}</p>
      <p className="prejoin-sealed__line">{t(($) => $.prejoin.encryption[meant])}</p>
    </div>
  );
}
