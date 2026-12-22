import { Zap } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MenuSwitchItem } from '../kit';

/**
 * «Автоподключение» в меню встречи и беседы — да или нет переключателем (X4, R70): состояние видно по нему, значок
 * постоянный. Щелчок меню не закрывает — видно, что переключилось; закрывают Esc или щелчок мимо. «?» у подписи
 * (R173) — что автоподключение входит с включённым микрофоном.
 *
 * Автовход живёт в `localStorage`, не в состоянии React: без своей копии переключатель в открытом меню не
 * перерисовался бы после щелчка.
 */
export function AutoJoinSwitch({
  initial,
  onChange,
}: {
  initial: () => boolean;
  onChange: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const [automatic, setAutomatic] = useState(initial);
  return (
    <MenuSwitchItem
      icon={<Zap size={16} />}
      hint={t(($) => $.favorites.autojoinHint)}
      checked={automatic}
      onCheckedChange={(checked) => {
        setAutomatic(checked);
        onChange(checked);
      }}
    >
      {t(($) => $.favorites.room.autojoin)}
    </MenuSwitchItem>
  );
}
