import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleUser, House, ShoppingBag, Users, type LucideIcon } from 'lucide-react';

/** Разделы хаба (шаг 5): вкладки равны, первая — «Главная». */
export type HubTab = 'home' | 'friends' | 'shop' | 'profile';

/** Значок каждого раздела — тот же в панели и в сцене раздела («Магазин»). */
export const TAB_ICONS: Record<HubTab, LucideIcon> = {
  home: House,
  friends: Users,
  shop: ShoppingBag,
  profile: CircleUser,
};

const TABS = Object.keys(TAB_ICONS) as HubTab[];

/**
 * Панель вкладок хаба — плавающая «пилюля» со стеклом над жестовой полосой (`hub.css`), как у нынешних Mini App.
 * Вкладки — кнопки навигации (`aria-current="page"` у открытой), значок 24 и подпись; плашка под открытой едет к
 * новой. Заголовка у вкладки нет — её называет панель.
 */
export function TabBar({ tab, onTab }: { tab: HubTab; onTab: (tab: HubTab) => void }) {
  const { t } = useTranslation();
  return (
    <nav
      className="tg-tabbar"
      aria-label={t(($) => $.telegram.hub.nav)}
      style={{ '--tab': TABS.indexOf(tab) } as CSSProperties}
    >
      {TABS.map((id) => {
        const Icon = TAB_ICONS[id];
        return (
          <button
            key={id}
            type="button"
            className="tg-tabbar__tab"
            aria-current={id === tab ? 'page' : undefined}
            onClick={() => onTab(id)}
          >
            <Icon size={24} aria-hidden="true" />
            <span className="tg-tabbar__label">{t(($) => $.telegram.hub.tabs[id])}</span>
          </button>
        );
      })}
    </nav>
  );
}
