import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import {
  History,
  House,
  Menu as MenuIcon,
  MessagesSquare,
  PanelLeft,
  Settings2,
  ShieldCheck,
  Star,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { Admission } from '../../api/types';
import type { Destination } from '../../core/invitation';
import type { MeetingKind } from '../../core/meeting-mode';
import type { AccountPlace } from '../../core/telegram-account';
import { placeTitle } from '../../telegram/Place';
import { HOME_NAV_DOCKED } from '../breakpoints';
import { HomeEntry } from '../HomeEntry';
import { MeetingHistory, useMeetingHistory } from './MeetingHistory';
import { ThemeScene } from './ThemeScene';
import { WinterTrees } from './WinterDecor';
import { InstallHint } from '../InstallHint';
import { IconButton, ResizeHandle, usePanelCollapsed, usePanelWidth } from '../kit';
import { Logo } from '../brand/Logo';
import { isDesktop } from '../../core/desktop';
import { DownloadLink, useMediaQuery, useStore } from '../primitives';
import { onboarding } from '../../core/onboarding';
import { ActiveMeetingNotice, useActiveMeetings } from './ActiveMeetingNotice';
import { FavoritesNav } from './FavoritesNav';
import { HelpButton } from '../support/HelpButton';
import { Ping } from '../Ping';
import { AccountRow } from '../account/AccountRow';
import { ChatsList } from '../account/ChatsList';
import { FriendsNow } from '../account/FriendsNow';
import { LiveNow } from '../account/LiveNow';
import { LoginHint } from '../account/LoginHint';
import { useAccountHome, useTelegramAccount } from '../useTelegramAccount';
import './home.css';

/** Раздел главной лежит в записи истории браузера: «Назад» телефона возвращает из «Истории» на главную, а выход
    с предвхода — обратно в неё. Выход из встречи ставит чистую запись (`App`), то есть главную. */
type HomeView = 'home' | 'history';
const viewHere = (): HomeView =>
  (history.state as { home?: unknown } | null)?.home === 'history' ? 'history' : 'home';

/**
 * Главная в браузере (E02): слева боковая панель — марка, избранное с группами, настройки, — справа
 * вход во встречу. Ширину панели тянут ручкой, и она помнится на устройстве (T46, `home-sidebar`).
 * На узком экране панель уезжает под бургер: бургер и марка стоят на одной оси (T01).
 *
 * Панель сворачивается значком в её шапке, как в ChatGPT и Claude (R130): свёрнутая — узкая полоса
 * со значками (та же кнопка, «Избранное», настройки, поддержка, «Скачать»); выбор помнит устройство.
 *
 * Прошлые встречи — разделом «История» (Р-169): в панели под маркой, на узком экране ещё и часами в шапке.
 *
 * Клиент Windows показывает избранное своей панелью, поэтому там эта главная не рисуется
 * (`DesktopHome`).
 *
 * Вход через Telegram (шаг 6, выбор владельца В1): строка аккаунта — первой в подвале панели, над «Настройками»;
 * одноразовая подсказка — под входом. На сайте без входа и в приложениях их нет (`useTelegramAccount`).
 * Тосты главной (`ToastProvider`) — у `Home`: им пользуются и окно настроек, и итог входа.
 *
 * Вошедший (задача 11, выбор владельца П2; ответ `web/home`, опрос раз в 15 с): на сцене под входом — «Сейчас идут» и
 * «Друзья во встречах», в панели — «Беседы» над «Избранным», а «Избранное» — общий список устройства и аккаунта.
 * На узком экране (панель — под бургером) «Беседы» ещё и на сцене, после «Сейчас идут». Встречи бесед — экраном входа
 * с целью `place`. Подвал — без «Без аккаунта». Не вошёл — главная прежняя до точки.
 */
export function HomeShell({
  onCreate,
  onJoin,
  onSettings,
  onResume,
  hintLater,
}: {
  onCreate: (kind: MeetingKind) => void;
  onJoin: (destination: Destination) => void;
  onSettings: (section?: string) => void;
  /** Вернуться во встречу из соседней вкладки (T52). */
  onResume: (admission: Admission) => void;
  /** Подсказку о входе в этот раз не показывать — см. `LoginHint`. */
  hintLater: boolean;
}) {
  const { t } = useTranslation();
  const docked = useMediaQuery(HOME_NAV_DOCKED);
  // Минимум — по шапке «Избранное · 1 из 10 · + Группа» в одну строку и имени встречи, которое читается (R205).
  const width = usePanelWidth('home-sidebar', { min: 280, max: 400, default: 300 });
  const { collapsed: folded, setCollapsed } = usePanelCollapsed('home-sidebar');
  /** Свёрнута — только у панели сбоку; выдвижная под бургером всегда целиком. */
  const collapsed = docked && folded;
  const [drawer, setDrawer] = useState(false);
  const foot = useRef<HTMLDivElement>(null);
  const active = useActiveMeetings();
  const here = new Set(active.map((meeting) => meeting.roomId));
  const join = (destination: Destination) => {
    setDrawer(false);
    onJoin(destination);
  };
  const { status } = useTelegramAccount();
  // Главная вошедшего: ответ `web/home` (неудачный опрос оставляет прежний); не вошёл — `null`, и главная прежняя.
  const answer = useAccountHome().data;
  const account = status === 'in' && answer ? answer : null;
  const enterPlace = (place: AccountPlace) =>
    join({ kind: 'account', target: { place: place.id }, title: placeTitle(t, place).name });
  const [view, setView] = useState<HomeView>(viewHere);
  useEffect(() => {
    const back = () => setView(viewHere());
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  const show = (next: HomeView) => {
    setDrawer(false);
    if (next === view) return;
    if (next === 'history') window.history.pushState({ home: 'history' }, '');
    else window.history.replaceState(null, '');
    setView(next);
  };
  // «Пройти знакомство» заново из настроек: оно показывает вход, значит и главная — на нём.
  const toured = useStore(onboarding).tour;
  const [knew, setKnew] = useState(toured);
  if (knew !== toured) {
    setKnew(toured);
    if (!toured) setView('home');
  }
  const { live } = useMeetingHistory();
  const historyName = live ? t(($) => $.home.history.activeNow) : t(($) => $.home.history.title);
  const toggle = (
    <IconButton
      label={collapsed ? t(($) => $.home.shell.expand) : t(($) => $.home.shell.collapse)}
      aria-expanded={!collapsed}
      className="home-nav__toggle"
      onClick={() => setCollapsed(!collapsed)}
    >
      <PanelLeft size={20} />
    </IconButton>
  );
  const nav = (inDrawer: boolean) => (
    <>
      <div className="home-nav__head">
        {!collapsed && <Logo />}
        {!inDrawer && toggle}
        {inDrawer && (
          <BaseDialog.Close
            render={
              <IconButton label={t(($) => $.home.shell.closeMenu)}>
                <X size={20} />
              </IconButton>
            }
          />
        )}
      </div>
      <nav className="home-nav__views" aria-label={t(($) => $.home.shell.menu)}>
        <button
          type="button"
          className="home-nav__link"
          aria-current={view === 'home' ? 'page' : undefined}
          title={collapsed ? t(($) => $.home.shell.home) : undefined}
          onClick={() => show('home')}
        >
          <House size={20} aria-hidden="true" />
          <span className="home-nav__text">{t(($) => $.home.shell.home)}</span>
        </button>
        <button
          type="button"
          className="home-nav__link"
          aria-current={view === 'history' ? 'page' : undefined}
          aria-label={historyName}
          title={collapsed ? historyName : undefined}
          data-live={live || undefined}
          onClick={() => show('history')}
        >
          <History size={20} aria-hidden="true" />
          <span className="home-nav__text">{t(($) => $.home.history.title)}</span>
        </button>
      </nav>
      <div className="home-nav__scroll">
        {collapsed ? (
          // Свёрнутой панели нечем показать комнаты — «Беседы» и «Избранное» разворачивают её обратно.
          <>
            {account && (
              <button
                type="button"
                className="home-nav__link"
                title={t(($) => $.account.home.chats.title)}
                onClick={() => setCollapsed(false)}
              >
                <MessagesSquare size={20} aria-hidden="true" />
                <span className="home-nav__text">{t(($) => $.account.home.chats.title)}</span>
              </button>
            )}
            <button
              type="button"
              className="home-nav__link"
              title={t(($) => $.favorites.nav.title)}
              onClick={() => setCollapsed(false)}
            >
              <Star size={20} aria-hidden="true" />
              <span className="home-nav__text">{t(($) => $.favorites.nav.title)}</span>
            </button>
          </>
        ) : (
          <>
            {account && <ChatsList home={account} onEnter={enterPlace} />}
            <FavoritesNav onJoin={join} here={here} account={account} />
          </>
        )}
      </div>
      <div className="home-nav__foot" ref={foot}>
        <AccountRow
          collapsed={collapsed}
          onSettings={onSettings}
          onLeave={() => setDrawer(false)}
          foot={foot}
        />
        <button
          type="button"
          className="home-nav__link"
          data-tour="settings"
          title={collapsed ? t(($) => $.home.shell.settings) : undefined}
          onClick={() => {
            setDrawer(false);
            onSettings();
          }}
        >
          <Settings2 size={20} aria-hidden="true" />
          <span className="home-nav__text">{t(($) => $.home.shell.settings)}</span>
        </button>
        {/* «Помощь» — рядом с настройками, как «?» в шапке Discord (T36); выдвижную панель, как и
            «Настройки», сначала закрывает — помощь не ложится поверх неё (S5). */}
        <HelpButton look="nav" tour="help" onOpen={() => setDrawer(false)} />
        <DownloadLink className="home-nav__link" />
      </div>
    </>
  );
  return (
    <div
      className="home-shell"
      data-nav={collapsed ? 'collapsed' : undefined}
      style={{ '--home-nav-width': `${width.width}px` } as CSSProperties}
    >
      {docked ? (
        <>
          <aside className="home-nav" aria-label={t(($) => $.home.shell.sidebar)}>
            {nav(false)}
          </aside>
          {!collapsed && (
            <ResizeHandle
              className="home-nav__handle"
              edge="start"
              label={t(($) => $.home.shell.width)}
              value={width.width}
              min={width.min}
              max={width.max}
              onChange={width.setWidth}
              onReset={width.reset}
            />
          )}
        </>
      ) : (
        <>
          <header className="home-bar">
            <IconButton
              label={t(($) => $.home.shell.openMenu)}
              aria-expanded={drawer}
              data-tour="menu"
              onClick={() => setDrawer(true)}
            >
              <MenuIcon size={20} />
            </IconButton>
            <Logo />
            <IconButton
              label={historyName}
              className="home-bar__history"
              aria-current={view === 'history' ? 'page' : undefined}
              data-live={live || undefined}
              onClick={() => show('history')}
            >
              <History size={20} />
            </IconButton>
            <HelpButton className="home-bar__help" />
          </header>
          <BaseDialog.Root open={drawer} onOpenChange={setDrawer}>
            <BaseDialog.Portal>
              <BaseDialog.Backdrop className="home-drawer__backdrop" />
              <BaseDialog.Popup className="home-nav home-drawer" aria-label={t(($) => $.home.shell.menu)}>
                {nav(true)}
              </BaseDialog.Popup>
            </BaseDialog.Portal>
          </BaseDialog.Root>
        </>
      )}
      <ThemeScene />
      <div className="home-stage">
        {/* Клиент Windows: окно тащат за верхнюю полосу главной, как за шапку встречи (R130). */}
        {isDesktop() && <div className="home-stage__drag" aria-hidden="true" />}
        <main className="home-stage__main" data-view={view}>
          {active[0] && <ActiveMeetingNotice meeting={active[0]} onResume={onResume} />}
          {view === 'history' ? (
            <MeetingHistory
              onCreate={onCreate}
              onJoin={join}
              onBack={docked ? undefined : () => show('home')}
            />
          ) : (
            <>
              <HomeEntry onCreate={onCreate} onJoin={join} />
              {/* Вошедший (П2): кто сейчас в беседах — под входом; пусто — разделов нет. */}
              {account && <LiveNow home={account} onEnter={enterPlace} />}
              {/* Узкий экран: панель под бургером — «Беседы» ещё и на сцене (Ruling 33.4); широкий — только в панели (П2). */}
              {account && !docked && <ChatsList home={account} onEnter={enterPlace} stage />}
              {account && <FriendsNow home={account} onEnter={enterPlace} />}
              <LoginHint later={hintLater} />
            </>
          )}
        </main>
        <WinterTrees />
        <footer className="home-stage__foot">
          <span className="home-privacy">
            {/* «Без аккаунта» вошедшему через Telegram — неправда: ему — только «Встречи не записываются». */}
            <ShieldCheck size={12} aria-hidden="true" />{' '}
            {status === 'out' ? t(($) => $.home.shell.privacy) : t(($) => $.home.shell.privacySignedIn)}
          </span>
          {/* PING — тихим текстом в подвале, а не плашкой поверх марки (R20). */}
          <Ping />
          {/* Номера версии здесь нет (T58): он только в «О программе», куда эта ссылка и ведёт. */}
          <button type="button" className="home-about" onClick={() => onSettings('about')}>
            {t(($) => $.home.shell.about)}
          </button>
        </footer>
      </div>
      <InstallHint />
    </div>
  );
}
