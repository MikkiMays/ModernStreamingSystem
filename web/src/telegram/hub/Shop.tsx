import { useTranslation } from 'react-i18next';
import { Empty } from './parts';
import { TAB_ICONS } from './TabBar';

/**
 * «Магазин» хаба (шаг 5) — пока сцена «Скоро»: значок в тихом круге, имя раздела и одна строка, по центру, как пустые
 * состояния прочих вкладок. Своя сцена в облике хаба, а не экран Mini App (`Screen` — целая страница со знаком Cord и
 * своей загрузкой, Ruling 20). Кнопок нет — делать здесь пока нечего; значка «скоро» на вкладке тоже нет.
 */
export function Shop() {
  const { t } = useTranslation();
  return (
    <Empty
      icon={TAB_ICONS.shop}
      title={t(($) => $.telegram.hub.shop.title)}
      body={t(($) => $.telegram.hub.shop.body)}
    />
  );
}
