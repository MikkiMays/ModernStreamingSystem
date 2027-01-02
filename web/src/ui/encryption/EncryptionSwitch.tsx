import { useTranslation } from 'react-i18next';
import { chatOffered } from '../../core/meeting-encryption';
import { Switch } from '../kit';
import { useStore } from '../primitives';

/**
 * «Сквозное шифрование» у новой встречи. Чего встреча при этом лишается и кто в неё не войдёт — сказано сразу, пока
 * выбор можно изменить; браузеру, который не умеет, предложено то, что поможет, — коротко: на телефоне это видит всякий, а
 * подпись стоит прямо над словами.
 */
export function EncryptionSwitch({
  on,
  cannot,
  onChange,
}: {
  on: boolean;
  cannot: boolean;
  onChange: (on: boolean) => void;
}) {
  const { t } = useTranslation();
  const chat = useStore(chatOffered);
  return (
    <Switch
      className="prejoin-switch"
      checked={on}
      disabled={cannot}
      onCheckedChange={onChange}
      label={t(($) => $.prejoin.encryption.label)}
      description={
        cannot
          ? t(($) => $.prejoin.encryption.unavailable)
          : on
            ? chat
              ? t(($) => $.prejoin.encryption.onWithChat)
              : t(($) => $.prejoin.encryption.on)
            : undefined
      }
    />
  );
}
