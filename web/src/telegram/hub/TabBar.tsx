import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleUser, House, ShoppingBag, Users, type LucideIcon } from 'lucide-react';

/** Разделы хаба (шаг 5): вкладки равны, первая — «Главная». */
export type HubTab = 'home' | 'friends' | 'shop' | 'profile';

/** Значок каждого раздела в панели. */
export const TAB_ICONS: Record<HubTab, LucideIcon> = {
  home: House,
  friends: Users,
  shop: ShoppingBag,
  profile: CircleUser,
};

/** Вкладки слева направо: по их порядку хаб знает, с какой стороны въезжает новая. */
export const TABS = Object.keys(TAB_ICONS) as HubTab[];

/**
 * Панель вкладок хаба — плавающая «пилюля» над жестовой полосой (`hub.css`), как у нынешних Mini App. Вкладки — кнопки
 * навигации (`aria-current="page"` у открытой), значок 24 и подпись. Заголовка у вкладки нет — её называет панель.
 *
 * Движение (`motion.css`): плашка под открытой вкладкой едет к новой и на ходу растягивается — её внутренний слой
 * пересоздаётся на каждую смену (`moves`), и анимация растяжения идёт заново; значок вкладки, которую выбрали нажатием,
 * отвечает своим коротким движением (`data-pop`). При открытии хаба ни плашка, ни значок не играют: выбора ещё не было.
 */
export function TabBar({ tab, onTab }: { tab: HubTab; onTab: (tab: HubTab) => void }) {
  const { t } = useTranslation();
  const [moves, setMoves] = useState(0);
  return (
    <nav
      className="tg-tabbar"
      aria-label={t(($) => $.telegram.hub.nav)}
      style={{ '--tab': TABS.indexOf(tab) } as CSSProperties}
    >
      <span className="tg-tabbar__glow" aria-hidden="true">
        <span key={moves} data-moved={moves > 0 || undefined} />
      </span>
      {TABS.map((id) => {
        const Icon = TAB_ICONS[id];
        return (
          <button
            key={id}
            type="button"
            className="tg-tabbar__tab"
            aria-current={id === tab ? 'page' : undefined}
            data-pop={id === tab && moves > 0 ? id : undefined}
            onClick={() => {
              if (id !== tab) setMoves((count) => count + 1);
              onTab(id);
            }}
          >
            <Icon size={24} aria-hidden="true" />
            <span className="tg-tabbar__label">{t(($) => $.telegram.hub.tabs[id])}</span>
          </button>
        );
      })}
    </nav>
  );
}
