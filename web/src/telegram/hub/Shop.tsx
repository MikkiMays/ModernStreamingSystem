import { useTranslation } from 'react-i18next';
import { Poster } from '../art/Mascot';

/**
 * «Магазин» хаба (шаг 5) — пока «скоро»: плакат с маскотом, который показывает на будущую витрину, заголовок и одна
 * строка. Своя сцена в облике хаба, а не экран Mini App (`Screen` — целая страница со знаком Cord и своей загрузкой,
 * Ruling 20). Кнопок нет — делать здесь пока нечего; значка «скоро» на вкладке тоже нет.
 */
export function Shop() {
  const { t } = useTranslation();
  return (
    <Poster
      pose="present"
      tall
      title={t(($) => $.telegram.hub.shop.title)}
      caption={t(($) => $.telegram.hub.shop.body)}
    />
  );
}
