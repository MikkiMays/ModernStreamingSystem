import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { chatOffered } from '../../core/meeting-encryption';
import { useStore } from '../primitives';

/**
 * Вместо чата зашифрованной встречи, созданной без него: сообщения увидел бы сервер, поэтому писать здесь нечем. Даёт ли
 * сервер чат новым встречам — от этого зависит, обещать его «когда-нибудь» или сказать, где он уже есть.
 */
export function ChatOff() {
  const { t } = useTranslation();
  const offered = useStore(chatOffered);
  return (
    <div className="chat-empty encryption-chat-off">
      <Lock size={24} aria-hidden="true" />
      <strong>
        {offered ? t(($) => $.encryption.off.chat.none.title) : t(($) => $.encryption.off.chat.title)}
      </strong>
      <p>{offered ? t(($) => $.encryption.off.chat.none.text) : t(($) => $.encryption.off.chat.text)}</p>
    </div>
  );
}
