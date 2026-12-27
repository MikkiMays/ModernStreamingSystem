import { Suspense, useCallback, useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { retryCatalog } from './core/cinema/reach';
import { noteScreen } from './core/insight';
import { useTranslation } from 'react-i18next';
import type { Admission } from './api/types';
import { ApiError, RoomApi } from './api/client';
import { failureText, FriendlyError } from './core/failure';
import { serversFull } from './core/servers-full';
import type { Meeting, TelegramMeeting } from './core/meeting';
import { Home, parseInvite, type Destination, type Theme } from './ui/Home';
import { Prejoin } from './ui/Prejoin';
import type { DeviceChoice } from './media/session';
import { getRecent, rememberMeeting, removeRecent, recentMeetings } from './core/recent';
import { forgetRecent } from './core/recent-meetings';
import {
  accountApi,
  accountEntryOf,
  markAccountEntry,
  onSignedOutElsewhere,
  takeLoginReturn,
  enablePreview,
  type LoginReturn,
  unmarkAccountEntry,
} from './core/telegram-account';
import { onDeviceSignIn } from './core/telegram-device';
import { signOutLocally } from './ui/useTelegramAccount';
import { isDesktop, notifyDesktop, onDesktopCommand } from './core/desktop';
import { desktopPageState } from './core/desktop-state';
import { favoriteApi } from './core/favorites';
import { FavoriteSettings } from './ui/FavoriteSettings';
import type { Favorite } from './core/favorites';
import { readPreferences, savePreferences } from './core/preferences';
import { Connect } from './ui/Connect';
import { Download } from './ui/Download';
import { adopt, greetHostConnection, session } from './core/session';
import { useStore } from './ui/primitives';
import { BootGate } from './ui/loader/BootGate';
import { HelpHost } from './ui/support/HelpHost';
import { useMeetingBeacon } from './ui/useMeetingBeacon';
import { findActiveMeeting, requestHandover } from './core/active-meeting';
import { watchTitlebar } from './core/titlebar';
import { MaintenancePage, useMaintenance } from './ui/MaintenancePage';
import { applyTheme, isBase, readTheme, saveTheme, themeBase, withBase } from './core/theme';
import { lazyPart } from './ui/lazy-part';

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30000, retry: 1, refetchOnWindowFocus: false } },
});
// Кинозал сам не повторяет ни отказ недоступной площадки, ни вышедший срок: второе ожидание удвоило
// бы «Спрашиваем площадку…», а у отказа есть кнопка «Повторить» (R112).
queryClient.setQueryDefaults(['cinema'], { retry: retryCatalog });
const MeetingView = lazyPart(() =>
  import('./ui/MeetingView').then((module) => ({ default: module.MeetingView })),
);
// Витрина набора примитивов (E16): без сервера, сессии и кэша — как `/download`.
const Showcase = lazyPart(() => import('./ui/kit/Showcase').then((module) => ({ default: module.Showcase })));
// «Помощь» (E13): тоже вне приложения — её открывают и тогда, когда Cord не подключается.
const SupportPage = lazyPart(() =>
  import('./ui/support/SupportPage').then((module) => ({ default: module.SupportPage })),
);
// Самопроверка шифрования: два соединения на одной странице, без сервера и входа. Во встречах этого кода нет.
const E2eeCheck = lazyPart(() =>
  import('./ui/e2ee-check/E2eeCheck').then((module) => ({ default: module.E2eeCheck })),
);
// «Активность» владельца сервера (E10-B) — отдельным чанком: гостям встречи он не нужен.
const Activity = lazyPart(() =>
  import('./ui/activity/Activity').then((module) => ({ default: module.Activity })),
);
// Страница гостя по пропуску из беседы Telegram (шаг 4б, волна 2) — своим чанком: без сессии сервера и профиля.
const GuestPage = lazyPart(() =>
  import('./guest/GuestPage').then((module) => ({ default: module.GuestPage })),
);
const DevicePage = lazyPart(() =>
  import('./ui/account/DevicePage').then((module) => ({ default: module.DevicePage })),
);
function initialDestination() {
  try {
    return parseInvite(location.href);
  } catch {
    return null;
  }
}
function Workspace() {
  const { t, i18n } = useTranslation();
  const [destination, setDestination] = useState<Destination | null>(initialDestination);
  const [page, setPage] = useState<'home' | 'prejoin' | 'room'>(() =>
    initialDestination() ? 'prejoin' : 'home',
  );
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  /*
    Итог входа через Telegram (`?tg=`, шаг 6) — адрес чистится сразу, а фразу говорит главная (тостом, когда
    сказать есть что: `AccountGreeting`). Итог живёт отдельно от строки ошибки: «Подключиться» (`Connect`) стирает
    ошибку, а итог входа должен дожить до главной (правило 20, п. 5). Удачный вход из настроек (`open=accounts`)
    открывает «Настройки → Аккаунты» (В-3 сверки).
  */
  const [login, setLogin] = useState<LoginReturn & { quiet?: boolean }>(takeLoginReturn);
  // Приложение вошло по коду (шаг 6.1, окно «Вход через Telegram»): главная спрашивает о переносе полки так же, как
  // после возврата `?tg=ok` на сайте, а «Вы вошли как …» уже сказало само окно (`quiet`).
  useEffect(() => onDeviceSignIn(() => setLogin({ result: 'ok', open: null, quiet: true })), []);
  const [error, setError] = useState('');
  const [favoriteSettings, setFavoriteSettings] = useState<Favorite | null>(null);
  // «Перейти туда» (T52) ведёт на экран входа в другую встречу: он собирается заново, а не
  // донашивает имя команды и состояние прежнего.
  const [visit, setVisit] = useState(0);
  const [section, setSection] = useState<string | undefined>(() => login.open ?? undefined);
  const connection = useStore(session);
  /*
    Работы кончились (R194). Страница уходит сама, а дальше — то же, что было, если оно ещё что-то
    значит. Кончившаяся встреча — на главную. Вход из избранного, недавних или аккаунта — тоже: там бывает
    автовход с включённым микрофоном, а человек мог уйти от компьютера час назад. Ссылка и код с
    предвхода ничего сами не включают и остаются.
  */
  const closed = useMaintenance(() => {
    setError('');
    if (
      (page === 'room' && meeting?.ended.get()) ||
      (page === 'prejoin' && ['favorite', 'recent', 'account'].includes(destination?.kind ?? ''))
    )
      home();
    else void queryClient.invalidateQueries();
  });
  useEffect(greetHostConnection, []);
  // Кнопки окна клиента Windows поверх страницы (R34): зона `--titlebar-*`, если `env()` её не дал.
  useEffect(() => (isDesktop() ? watchTitlebar() : undefined), []);
  const [theme, setTheme] = useState<Theme>(() => readTheme());
  // Запоминается только выбор человека: тема по умолчанию сезонная, и записанная сама она осталась бы навсегда.
  const chooseTheme = useCallback((next: Theme) => {
    setTheme(next);
    saveTheme(next);
  }, []);
  useEffect(() => applyTheme(theme), [theme]);
  // The picture belongs to the page — it is saved per server, beside the name — so the shell
  // can only show what the page tells it. Without this the profile block in the sidebar kept
  // its placeholder no matter what was chosen here.
  const [avatar, setAvatar] = useState(() => readPreferences().avatar);
  useEffect(() => {
    const refresh = () => setAvatar(readPreferences().avatar);
    window.addEventListener('cord:preferences', refresh);
    return () => window.removeEventListener('cord:preferences', refresh);
  }, []);
  /**
   * Встреча, открытая из аккаунта Telegram целью `place` (шаг 6, Ruling 7 сверки), — встреча беседы: вернуться в неё
   * (после обрыва, перезагрузки, конца) можно только через службу, пропуск ядро без ручательства не примет
   * (`403 TELEGRAM_ONLY`). Листов Mini App («Встреча беседы», гостевые пропуски) у неё на сайте нет. Встреча полки
   * (`room`) возвращается своим пропуском — без контекста.
   */
  const accountContext = (roomId: string): TelegramMeeting | null => {
    const target = accountEntryOf(roomId);
    if (!target || !('place' in target)) return null;
    return {
      mode: 'telegram',
      rejoin: (leave) => accountApi.enter({ place: target.place }, '', crypto.randomUUID(), leave),
    };
  };
  /**
   * Войти во встречу. `from` — откуда пришли (экран входа): из аккаунта Telegram — пропуск аккаунта, в «Недавние»
   * устройства он не пишется, а прежняя строка этой встречи оттуда уходит (решение 19, Ruling 7); с устройства —
   * отметка аккаунта у встречи снимается. Без `from` (перезагрузка, соседняя вкладка) — как вошли раньше.
   */
  const enter = async (
    admission: Admission,
    choices: DeviceChoice & { micOn: boolean; cameraOn: boolean; microphoneTrack?: MediaStreamTrack },
    from?: Destination | null,
  ) => {
    if (from?.kind === 'account') {
      markAccountEntry(admission.roomId, from.target);
      forgetRecent(admission.roomId);
    } else if (from && from.kind !== 'recent') unmarkAccountEntry(admission.roomId);
    rememberMeeting(admission);
    sessionStorage.removeItem(`cord:ended:${admission.roomId}`);
    const { Meeting } = await import('./core/meeting');
    setMeeting(new Meeting(admission, choices, accountContext(admission.roomId)));
    setPage('room');
    // Pushing gives Back a meaning inside the app: one step out of the meeting. Opening
    // /room/<id> directly is already that entry, so re-pushing it would make Back a no-op.
    const path = `/room/${admission.roomId}`;
    if (location.pathname === path) history.replaceState(null, '', path);
    else history.pushState(null, '', path);
  };
  /** «Вернуться во встречу» после конца встречи беседы, открытой из аккаунта, — снова через службу. */
  const comeback = async (ended: Meeting) => {
    const rejoin = ended.context?.rejoin;
    if (!rejoin) return;
    const target = accountEntryOf(ended.admission.roomId);
    const title = ended.snapshot.get().title;
    ended.dispose();
    setMeeting(null);
    try {
      const admission = await rejoin();
      await enter(
        admission,
        { micOn: false, cameraOn: false },
        target ? { kind: 'account', target, title } : undefined,
      );
    } catch (e) {
      home();
      // Встреча завершилась, и открыть её снова — занять место заново (Р-167): ждёт предвход, он пробует сам.
      if (target && serversFull(e)) openDestination({ kind: 'account', target, title });
      else setError(failureText(e, 'join'));
    }
  };
  const home = () => {
    meeting?.dispose();
    queryClient.clear();
    setMeeting(null);
    setPage('home');
    // A settings section asked for during the meeting has been dealt with there. Carrying it
    // out of the room made leaving open the settings instead of the home page.
    setSection(undefined);
    history.replaceState(null, '', '/');
  };
  // Соседние вкладки видят встречу этой (T52); забрали её себе — здесь разговор закрывается без
  // выхода из встречи, и главная говорит, где он продолжается.
  useMeetingBeacon(page === 'room' ? meeting : null, () => {
    home();
    setError(t(($) => $.app.elsewhere));
  });
  const openDestination = (next: Destination) => {
    const cached = recentMeetings().find((r) =>
      next.kind === 'code'
        ? r.snapshot.code === next.code
        : next.kind === 'invite' && r.roomId === next.roomId,
    );
    setDestination(cached ? { kind: 'recent', admission: cached } : next);
    setPage('prejoin');
  };
  // Аналитика (R239): какой экран видит человек — главная, предвход или встреча.
  useEffect(() => noteScreen(page === 'room' ? 'meeting' : page), [page]);
  useEffect(() => {
    document.documentElement.dataset.desktop = String(isDesktop());
    // Язык интерфейса — в том же сообщении (R103): на нём оболочка пишет меню трея.
    const language = i18n.resolvedLanguage;
    notifyDesktop(
      'state',
      desktopPageState({
        page,
        meeting,
        name: localStorage.getItem('cord:name') ?? '',
        theme: themeBase(theme),
        avatar,
        language,
      }),
    );
    return onDesktopCommand((command) => {
      if (command.type === 'favorites.changed') {
        void queryClient.invalidateQueries({ queryKey: ['favorites'] });
        return;
      }
      if (command.type === 'preferences.changed') {
        // Общие настройки ({shared}, R146) кладёт `core/shared-preferences.ts`; здесь — прежние флаги.
        const patch = {
          ...(typeof command.showPing === 'boolean' ? { showPing: command.showPing } : {}),
          ...(typeof command.notificationSounds === 'boolean'
            ? { notificationSounds: command.notificationSounds }
            : {}),
        };
        if (!Object.keys(patch).length) return;
        if (meeting) meeting.media.saveSettings(patch);
        else savePreferences(patch);
        return;
      }
      if (command.type === 'favorite.settings') {
        void favoriteApi
          .list()
          .then((favorites) => {
            const favorite = favorites.find((f) => f.roomId === command.roomId);
            if (favorite) setFavoriteSettings(favorite);
          })
          .catch((e) => setError(failureText(e, 'favorites')));
        return;
      }
      if (command.type === 'profile.changed' && typeof command.name === 'string') {
        if (meeting) meeting.media.saveSettings({ name: command.name });
        else savePreferences({ name: command.name });
        notifyDesktop(
          'state',
          desktopPageState({ page, meeting, name: command.name, theme: themeBase(theme), avatar, language }),
        );
        return;
      }
      if (command.type === 'settings.open') {
        // Показ входа через Telegram проверяющему в приложении (шаг 6.1, ступень testers): адреса с `?tg-preview=1`
        // у оболочки нет — его заменяет ссылка `cord://settings/tgpreview`.
        if (command.tab === 'tgpreview') {
          enablePreview();
          setSection('accounts');
          return;
        }
        setSection(typeof command.tab === 'string' ? command.tab : 'profile');
        return;
      }
      if (command.type === 'session.token') {
        if (typeof command.token === 'string' && typeof command.expiresAt === 'number')
          adopt({
            token: command.token,
            expiresAt: command.expiresAt,
            name: command.serverName ?? '',
            passwordRequired: true,
          });
        return;
      }
      if (command.type === 'theme.changed') {
        const base = command.theme;
        if (isBase(base)) setTheme((current) => withBase(current, base));
        return;
      }
      if (command.type === 'network.changed') {
        window.dispatchEvent(new Event('online'));
        return;
      }
      if (command.type === 'deeplink') {
        // `cord://room/<код>` — как ввод кода на главной. Приглашение без токена открыть нечем.
        if (typeof command.code === 'string' && /^\d{9}$/.test(command.code))
          openDestination({ kind: 'code', code: command.code });
        return;
      }
      const navigate = async () => {
        if (command.type === 'close-request') {
          try {
            await meeting?.leave();
          } finally {
            meeting?.dispose();
            notifyDesktop('close-ready');
          }
          return;
        }
        if (command.type !== 'navigate') return;
        if (command.page === 'favorite' && (!command.roomId || !/^[0-9a-f-]{36}$/.test(command.roomId)))
          return;
        if (meeting) void meeting.leave();
        home();
        if (command.page === 'create') {
          setDestination(null);
          setPage('prejoin');
        }
        if (command.page === 'favorite') {
          const favorite = (await favoriteApi.list()).find((f) => f.roomId === command.roomId);
          if (!favorite) throw new FriendlyError(t(($) => $.app.notFavorite));
          setDestination({ kind: 'favorite', favorite });
          setPage('prejoin');
        }
      };
      void navigate().catch((e) => setError(failureText(e, 'favorites')));
    });
  }, [page, meeting, theme, avatar, i18n.resolvedLanguage]);
  /**
   * Открыть недавнюю встречу; `false` — открыть не вышло (ошибка уже показана). Встреча, открытая во вкладке из
   * аккаунта Telegram, — назад не пропуском, а через службу: экран входа с той же целью (Ruling 7). Любой целью, не
   * только `place` (M3 итоговой проверки волны А): встречу полки (`room`) могли привязать к беседе, и её пропуск
   * ядро без ручательства уже не примет (`403 TELEGRAM_ONLY`), а служба войдёт дверью беседы.
   */
  const recent = async (id: string, restoring = false, quiet = false) => {
    const target = accountEntryOf(id);
    let title: string | null = null;
    try {
      const admission = getRecent(id);
      if (!admission) throw new FriendlyError(t(($) => $.app.noSession));
      title = admission.snapshot.title;
      admission.snapshot = await new RoomApi(admission).snapshot();
      const self = admission.snapshot.participants.find((p) => p.id === admission.participantId);
      if (admission.snapshot.closedAt || (restoring && self && !sessionStorage.getItem(`cord:ended:${id}`))) {
        await enter(admission, { micOn: false, cameraOn: false });
      } else {
        setDestination(
          target
            ? { kind: 'account', target, title: admission.snapshot.title, resumed: true }
            : { kind: 'recent', admission },
        );
        setPage('prejoin');
      }
      return true;
    } catch (e) {
      // Пропуск встречи из аккаунта отслужил (`403 TELEGRAM_ONLY`: встреча беседы или привязанная к беседе встреча
      // полки; вышел, связь пропала дольше окна) — через службу.
      if (target && title !== null && e instanceof ApiError && e.status === 403) {
        removeRecent(id);
        setDestination({ kind: 'account', target, title, resumed: true });
        setPage('prejoin');
        return true;
      }
      if (!quiet) setError(failureText(e, 'recent'));
      if (e instanceof Error && 'status' in e && [403, 404, 410].includes(Number(e.status))) removeRecent(id);
      return false;
    }
  };
  /**
   * «Перейти туда» из окна «Вы уже во встрече…» (T52): ядро назвало встречу, где этот профиль уже
   * есть. Дороги туда, по порядку:
   *
   * 1. Соседняя вкладка этого браузера (`core/active-meeting.ts`): встреча переносится сюда тем же
   *    участником, как «Вернуться» на главной, — та вкладка отпускает разговор без выхода.
   * 2. Прежний вход этой вкладки (недавние, `sessionStorage`) — через экран входа и повторный вход
   *    (`restoring` не ставится): та же сессия в двух местах сразу означала бы один участник SFU на
   *    двоих, а повторный вход заменяет прежнюю сессию честно.
   * 3. Избранное — тем же повторным входом.
   *
   * Нет ни одной — в этом браузере встреча не открыта, и экран входа скажет об этом сам (`false`).
   */
  const goElsewhere = async ({ roomId }: { roomId: string }) => {
    const tab = await findActiveMeeting(roomId);
    if (tab) {
      const admission = await requestHandover(tab);
      rememberMeeting(admission);
      if (await recent(admission.roomId, true, true)) {
        setVisit((value) => value + 1);
        return true;
      }
    }
    if (getRecent(roomId) && (await recent(roomId, false, true))) {
      setVisit((value) => value + 1);
      return true;
    }
    const favorite = (await favoriteApi.list()).find((f) => f.roomId === roomId);
    if (!favorite) return false;
    setVisit((value) => value + 1);
    setDestination({ kind: 'favorite', favorite });
    setPage('prejoin');
    return true;
  };
  useEffect(() => {
    const match = /^\/room\/([0-9a-f-]{36})$/.exec(location.pathname);
    if (match?.[1]) void recent(match[1], true);
  }, []);
  // «Выйти» (или конец сессии) в соседней вкладке — и здесь ничего от аккаунта: допуски его встреч, кэш (Ruling 7).
  useEffect(() => onSignedOutElsewhere(() => signOutLocally(queryClient)), []);
  // The address bar is part of the state here. Previously it was rewritten but never read
  // back, so Back moved the URL while the view stayed put and the two disagreed. Leaving on
  // Back matches what the exit button in the meeting already does.
  useEffect(() => {
    const reconcile = () => {
      const roomId = /^\/room\/([0-9a-f-]{36})$/.exec(location.pathname)?.[1];
      if (roomId) {
        if (page !== 'room' || meeting?.admission.roomId !== roomId) void recent(roomId, true);
        return;
      }
      if (page === 'room') {
        if (meeting) void meeting.leave();
        home();
      }
    };
    window.addEventListener('popstate', reconcile);
    return () => window.removeEventListener('popstate', reconcile);
  });
  /*
    Идут работы (R194): страница вместо всего остального, чтобы за ней ничего не работало, — предвход
    с камерой уходит вместе с главной. Встреча — исключение: её хозяин `Meeting`, он гасит микрофон и
    камеру сам, а экран конца встречи и уведомления оболочки живут в `MeetingView`, поэтому страница
    ложится поверх него.
  */
  if (closed && page !== 'room') return <MaintenancePage state={closed} />;
  // Nothing about meetings before the server has answered. A meeting already open is the one
  // exception: a session that lapses mid-conversation must never take the conversation away.
  if (!connection && page !== 'room') return <Connect onConnected={() => setError('')} />;
  return (
    <>
      {favoriteSettings && (
        <FavoriteSettings
          key={favoriteSettings.roomId}
          room={favoriteSettings}
          initiallyOpen
          removing={false}
          remove={async () => {
            await favoriteApi.remove(favoriteSettings.roomId);
            await queryClient.invalidateQueries({ queryKey: ['favorites'] });
          }}
          onClose={() => setFavoriteSettings(null)}
        />
      )}
      {page === 'home' && (
        <Home
          theme={theme}
          setTheme={chooseTheme}
          section={section}
          onSectionClosed={() => setSection(undefined)}
          onCreate={() => {
            setDestination(null);
            setPage('prejoin');
          }}
          onJoin={openDestination}
          onResume={(admission) => {
            // Встреча из соседней вкладки (T52): та вкладка её отпустила, этот же участник
            // продолжает здесь — как после перезагрузки страницы.
            rememberMeeting(admission);
            void recent(admission.roomId, true);
          }}
          login={login.result}
          loginQuiet={login.quiet}
          onLoginShown={() => setLogin({ result: null, open: null })}
        />
      )}
      {page === 'prejoin' && (
        <Prejoin
          key={visit}
          destination={destination}
          onBack={home}
          onJoin={(admission, choices) => enter(admission, choices, destination)}
          onElsewhere={goElsewhere}
        />
      )}{' '}
      {page === 'room' && meeting && (
        <Suspense
          fallback={
            <div role="status" className="loading-room">
              {t(($) => $.app.opening)}
            </div>
          }
        >
          <MeetingView
            key={meeting.admission.participantId}
            meeting={meeting}
            onHome={home}
            onReturn={meeting.context ? () => void comeback(meeting) : undefined}
            theme={theme}
            setTheme={chooseTheme}
            section={section}
            onSectionClosed={() => setSection(undefined)}
          />
        </Suspense>
      )}{' '}
      {/* Встреча беседы из аккаунта: служба сажает снова («Вернуться во встречу»). */}
      {page === 'room' && !meeting && (
        <div role="status" className="loading-room">
          {t(($) => $.app.opening)}
        </div>
      )}
      {error && (
        <div className="global-error" role="alert">
          <span>{error}</span>
          <button onClick={() => setError('')} aria-label={t(($) => $.app.closeNotice)}>
            ×
          </button>
        </div>
      )}
      {closed && <MaintenancePage state={closed} />}
    </>
  );
}
/**
 * Getting the client is not part of using one. `/download` therefore stands outside the
 * application entirely: no server session, no room, no query cache — somebody who was handed
 * the address should be able to fetch Cord before they have a password or an invitation.
 */
function useSavedTheme() {
  // Тему здесь не выбирают (T41: она в настройках), но выбранную в приложении — показывают.
  useEffect(() => {
    applyTheme(readTheme());
  }, []);
}
function Downloads() {
  useSavedTheme();
  return <Download />;
}
function Support() {
  useSavedTheme();
  return <SupportPage />;
}
function EncryptionCheck() {
  useSavedTheme();
  return <E2eeCheck />;
}

export default function App() {
  // `BootGate` стоит рядом с экраном, а не над ним: статичная загрузка гаснет после кадра
  // самого экрана, а не после кадра пустой обёртки, пока ленивый чанк ещё едет.
  if (location.pathname === '/download')
    return (
      <>
        <Downloads />
        <BootGate />
      </>
    );
  if (location.pathname === '/support')
    return (
      <Suspense fallback={null}>
        <Support />
        <BootGate />
      </Suspense>
    );
  if (location.pathname === '/e2ee-check')
    return (
      <Suspense fallback={null}>
        <EncryptionCheck />
        <BootGate />
      </Suspense>
    );
  // Страница владельца сервера (E10-B): своя дверь — пароль владельца, без сессии встречи и кэша.
  if (location.pathname === '/activity')
    return (
      <Suspense fallback={null}>
        <Activity />
        <BootGate />
      </Suspense>
    );
  // Подтверждение входа приложения Cord по коду (шаг 6.1): своя дверь, без рабочего места и сессии ядра.
  if (location.pathname === '/device')
    return (
      <Suspense fallback={null}>
        <DevicePage />
      </Suspense>
    );
  // Гость по пропуску (`/g#<пропуск>`): пропуск — во фрагменте адреса, страница — своя дверь, без рабочего места.
  if (location.pathname === '/g')
    return (
      <Suspense fallback={null}>
        <GuestPage />
      </Suspense>
    );
  if (location.pathname === '/kit')
    return (
      <Suspense fallback={null}>
        <Showcase />
        <BootGate />
      </Suspense>
    );
  return (
    <QueryClientProvider client={queryClient}>
      <Workspace />
      {/* Одно окно «Помощь» на всё приложение — вне дерева открывшего его окна (S5, R49). */}
      <HelpHost />
      <BootGate />
    </QueryClientProvider>
  );
}
