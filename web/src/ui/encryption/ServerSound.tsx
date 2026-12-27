import { useTranslation } from 'react-i18next';
import { HintIcon } from '../kit';

/** Чей это звук: музыку зашифрованной встречи играет сервер, и сквозным шифрованием она не закрыта. */
export function ServerSound() {
  const { t } = useTranslation();
  return (
    <p className="server-sound">
      {t(($) => $.encryption.music.server)}
      <HintIcon focusable text={t(($) => $.encryption.music.serverHint)} />
    </p>
  );
}
