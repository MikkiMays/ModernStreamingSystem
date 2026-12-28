import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * Название встречи в списке, а у шифрованной — и замок сразу за ним (Р-196). Длинное название обрезается раньше замка.
 * Говорит он только о самой встрече: проверен ли кто-то в ней, до входа не знает никто. Открытая — без замка и места под
 * него.
 */
export function MeetingName({
  name,
  encrypted,
  className,
}: {
  name: string;
  /** Устройство помнит её шифрованной (`useRemembered`). */
  encrypted: boolean;
  className: string;
}) {
  const { t } = useTranslation();
  const text = <span className={className}>{name}</span>;
  if (!encrypted) return text;
  const words = t(($) => $.prejoin.encryption.meeting);
  return (
    <span className="home-locked">
      {text}
      <span className="home-locked__mark" title={words}>
        <Lock aria-hidden="true" />
        <span className="home-room__hidden">{words}</span>
      </span>
    </span>
  );
}
