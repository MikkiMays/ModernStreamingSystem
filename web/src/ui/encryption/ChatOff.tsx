import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Вместо чата зашифрованной встречи: его сообщения и файлы увидел бы сервер, поэтому писать здесь пока нечем. */
export function ChatOff() {
  const { t } = useTranslation();
  return (
    <div className="chat-empty encryption-chat-off">
      <Lock size={24} aria-hidden="true" />
      <strong>{t(($) => $.encryption.off.chat.title)}</strong>
      <p>{t(($) => $.encryption.off.chat.text)}</p>
    </div>
  );
}
