import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { retryCatalog } from './core/cinema/reach';
import { noteScreen } from './core/insight';
import { useTranslation } from 'react-i18next';
import type { Admission } from './api/types';
import { ApiError, RoomApi } from './api/client';
import { failureText, FriendlyError } from './core/failure';
import {
  allowEncryption,
  encrypted,
  encryptMeeting,
  entryFailure,
  expectEncryption,
} from './core/meeting-encryption';
import {
  dropLinkSecret,
  modeRefusal,
  noteLinkSecret,
  rememberMode,
  towards,
  UNKNOWN,
  type Expectation,
  type MeetingKind,
  type ModeRefusal,
} from './core/meeting-mode';
import { nameFor } from './core/participant-name';
import { giveBack } from './core/wrong-meeting';
import { expectationOf } from './core/invitation';
import { serversFull } from './core/servers-full';
import type { Meeting, TelegramMeeting } from './core/meeting';
import { Home, openInvite, type Destination, type Theme } from './ui/Home';
import { Prejoin } from './ui/Prejoin';
import type { DeafenedState, DeviceChoice } from './media/session';
import { getRecent, rememberMeeting, removeRecent, recentMeetings } from './core/recent';
import { forgetRecent } from './core/recent-meetings';
import {
  accountApi,
  accountEntryOf,
  markAccountEntry,
  onSignedOutElsewhere,
  takeLoginReturn,
  enablePreview,
  type EnterTarget,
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
import { EntryRefusal } from './ui/encryption/EntryRefusal';
import { applyTheme, isBase, readTheme, saveTheme, themeBase, withBase } from './core/theme';
import { AppBoundary } from './ui/AppBoundary';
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
    return openInvite(location.href);
  } catch {
    return null;
  }
}
type EntryChoices = DeviceChoice & { micOn: boolean; cameraOn: boolean };
/** Дорога во встречу. */
interface Road {
  /** Чего она ждала от сервера — сказано раньше, чем он ответил. */
  expect: Expectation;
  /** Откуда пришли (экран входа); нет — перезагрузка, соседняя вкладка, возврат: как вошли раньше. */
  from?: Destination | null;
  /** Взял ли человек секрет ссылки, о котором его спросили (Р-199); не спрашивали — поля нет. */
  withLink?: boolean;
}
/**
 * Назад во встречу, в которой эта страница была. Место беседы (`place`) могли тем временем привязать к другой встрече, и
 * вернуться в неё — обычное дело; но из шифрованной возвращают только в неё же.
 */
const backTo = (admission: Admission, target: EnterTarget | null): Expectation =>
  target && 'place' in target && !encrypted(admission)
    ? UNKNOWN
    : towards(admission.roomId, encrypted(admission));
/** Экрану входа — если страница знает о встрече больше, чем скажет сама цель: видела её шифрованной. */
const known = (expect: Expectation) => (expect.encrypted ? { expect } : {});
/**
 * Тот же человек — новой строкой (Р-194): ключей прежней у страницы нет или они больше не годятся. Имя — то же, что
 * подписывает устройство; приглашение — прежнее: возврат его не называет.
 */
const newRow = async (admission: Admission): Promise<Admission> => {
  expectEncryption();
  const next = await new RoomApi(admission).rejoin(nameFor(admission), crypto.randomUUID());
  return { ...next, inviteUrl: admission.inviteUrl };
};
function Workspace() {
  const { t, i18n } = useTranslation();
  const [destination, setDestination] = useState<Destination | null>(initialDestination);
  /** Какую встречу начинают, когда идти некуда (`destination` пуст): выбрано на главной (Р-210). */
  const [creating, setCreating] = useState<MeetingKind>('open');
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
  /** Во встречу не вошли: сервер открыл не ту или назвал открытой ту, что ждут шифрованной. На месте главной — об этом. */
  const [refused, setRefused] = useState<ModeRefusal | null>(null);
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
  // Умение шифровать объявляет только основное приложение (Р-194): у страницы гостя и Mini App связки со встречей нет.
  useEffect(allowEncryption, []);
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
  /** Шифрованный вход, ещё не показанный: встреча поднимает шифрование или возвращается новой строкой. */
  const opening = useRef<{ meeting?: Meeting } | null>(null);
  /** Человек уходит, не дождавшись: выйти и из встречи, которую экран ещё не показал. */
  const dropOpening = () => {
    const unshown = opening.current?.meeting;
    opening.current = null;
    if (!unshown) return;
    void unshown.leave();
    unshown.dispose();
  };
  const showRoom = (roomId: string) => {
    setPage('room');
    // Pushing gives Back a meaning inside the app: one step out of the meeting. Opening
    // /room/<id> directly is already that entry, so re-pushing it would make Back a no-op.
    const path = `/room/${roomId}`;
    if (location.pathname === path) history.replaceState(null, '', path);
    else history.pushState(null, '', path);
  };
  /**
   * Войти во встречу. Пришли (`from`) из аккаунта Telegram — пропуск аккаунта, в «Недавние» устройства он не пишется, а
   * прежняя строка этой встречи оттуда уходит (решение 19, Ruling 7); с устройства — отметка аккаунта у встречи снимается.
   */
  const enter = async (
    admission: Admission,
    choices: EntryChoices & { microphoneTrack?: MediaStreamTrack; deafened?: DeafenedState },
    { expect, from, withLink }: Road,
  ) => {
    // Сервер открыл не ту встречу — или ту, но назвал открытой, а её ждут шифрованной. До всего, что её запоминает.
    const refusal = modeRefusal(admission, expect);
    const secret = from && 'secret' in from ? from.secret : undefined;
    // Ссылка с кодом встречу не называла — назвал пропуск: секрет — её, и помнит его страница, даже если входить нельзя.
    if (refusal !== 'room' && secret) noteLinkSecret(admission.roomId, secret);
    if (withLink === false) dropLinkSecret(admission.roomId);
    if (refusal) {
      choices.microphoneTrack?.stop();
      giveBack(admission);
      home();
      setError('');
      return setRefused(refusal);
    }
    if (from?.kind === 'account') {
      markAccountEntry(admission.roomId, from.target);
      forgetRecent(admission.roomId);
    } else if (from && from.kind !== 'recent') unmarkAccountEntry(admission.roomId);
    rememberMeeting(admission);
    sessionStorage.removeItem(`cord:ended:${admission.roomId}`);
    const { Meeting } = await import('./core/meeting');
    dropOpening();
    const next = new Meeting(admission, choices, accountContext(admission.roomId));
    // Завершённой встрече ключи ни к чему: её открывают, чтобы показать конец.
    if (encrypted(admission) && !admission.snapshot.closedAt) {
      rememberMode(admission.roomId, admission.snapshot.e2ee!, {
        typed: from?.kind === 'code' && !from.expect ? from.code : undefined,
        told: admission.snapshot.code,
        link: withLink ? secret : undefined,
      });
      const attempt = (opening.current = { meeting: next });
      setMeeting(null);
      showRoom(admission.roomId);
      await encryptMeeting(next, { rejoin: (left) => void renew(left, choices) });
      // Пока шифрование поднималось, человек ушёл или встреча вернулась новой строкой.
      if (opening.current !== attempt) return;
      opening.current = null;
    }
    setMeeting(next);
    showRoom(admission.roomId);
  };
  /**
   * Вернуться в шифрованную встречу новой строкой: просит связка, сама или по нажатию человека. Прежняя разобрана целиком
   * раньше, чем спрошена новая, — двух живых встреч на странице не бывает. Микрофон, камера и звук — как были.
   */
  const renew = async (left: Meeting, chosen: EntryChoices) => {
    const { admission, context } = left;
    const { status, microphone, camera } = left.media.state.get();
    // Связи ещё не было — выбор человека на входе встреча исполнить не успела.
    const live = status === 'connected' || status === 'recovering';
    const [mic, cameraOn] = live ? [microphone, camera] : [chosen.micOn, chosen.cameraOn];
    // Звук встречи выключен — выключен и микрофон; включится он вместе со звуком, если был включён или выбран.
    const silence = left.media.deafness();
    const deafened = silence ? { micAfter: silence.micAfter || mic } : undefined;
    const { devices } = left.media.preferences.get();
    const inviteUrl = left.invite.get();
    const expect = towards(admission.roomId, true);
    left.dispose();
    const attempt = (opening.current = {});
    setMeeting(null);
    try {
      const next = context ? await context.rejoin() : await newRow({ ...admission, inviteUrl });
      if (opening.current !== attempt) return giveBack(next);
      await enter(next, { ...devices, micOn: mic && !deafened, cameraOn, deafened }, { expect });
    } catch (e) {
      if (opening.current !== attempt) return;
      home();
      setError(failureText(entryFailure(e), 'join'));
    }
  };
  /** «Вернуться во встречу» после конца встречи беседы, открытой из аккаунта, — снова через службу. */
  const comeback = async (ended: Meeting) => {
    const rejoin = ended.context?.rejoin;
    if (!rejoin) return;
    const target = accountEntryOf(ended.admission.roomId);
    const title = ended.snapshot.get().title;
    const expect = backTo(ended.admission, target);
    const from: Destination | undefined = target
      ? { kind: 'account', target, title, ...known(expect) }
      : undefined;
    ended.dispose();
    setMeeting(null);
    try {
      const admission = await rejoin();
      await enter(admission, { micOn: false, cameraOn: false }, { expect, from });
    } catch (e) {
      home();
      // Встреча завершилась, и открыть её снова — занять место заново (Р-167): ждёт предвход, он пробует сам.
      if (from && serversFull(e)) openDestination(from);
      else setError(failureText(entryFailure(e), 'join'));
    }
  };
  const home = () => {
    meeting?.dispose();
    dropOpening();
    queryClient.clear();
    setMeeting(null);
    setRefused(null);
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
  /** Новая встреча. Вид называет тот, кто зовёт: плита главной — свой, «Создать» из оболочки Windows — обычную. */
  const create = (kind: MeetingKind) => {
    setDestination(null);
    setCreating(kind);
    setPage('prejoin');
  };
  const openDestination = (next: Destination) => {
    // Код в записи вкладки назвал сервер. Устройство само знает, куда он ведёт, — годится запись только той встречи; не
    // знает, а встречу записи помнит под другим кодом, — не годится и она.
    const expect = expectationOf(next);
    const cached = recentMeetings().find((r) =>
      next.kind === 'code'
        ? (expect.room !== null || r.snapshot.code === next.code) && modeRefusal(r, expect) !== 'room'
        : next.kind === 'invite' && r.roomId === next.roomId,
    );
    // Дальше ведёт прежняя запись, а секрет ссылки едет с ней: экран входа о нём ещё спросит.
    const secret = 'secret' in next ? next.secret : undefined;
    setDestination(cached ? { kind: 'recent', admission: cached, ...(secret && { secret }) } : next);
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
          create('open');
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
    let expect = towards(id);
    try {
      const admission = getRecent(id);
      if (!admission) throw new FriendlyError(t(($) => $.app.noSession));
      title = admission.snapshot.title;
      // До нового снимка: он — уже ответ сервера, а ждут того, что знает страница.
      expect = backTo(admission, target);
      admission.snapshot = await new RoomApi(admission).snapshot();
      const self = admission.snapshot.participants.find((p) => p.id === admission.participantId);
      if (admission.snapshot.closedAt || (restoring && self && !sessionStorage.getItem(`cord:ended:${id}`))) {
        const renewed = encrypted(admission) && !admission.snapshot.closedAt && self;
        await enter(
          renewed ? await newRow(admission) : admission,
          { micOn: false, cameraOn: false },
          { expect },
        );
      } else {
        setDestination(
          target
            ? { kind: 'account', target, title: admission.snapshot.title, resumed: true, ...known(expect) }
            : { kind: 'recent', admission, ...known(expect) },
        );
        setPage('prejoin');
      }
      return true;
    } catch (e) {
      // Пропуск встречи из аккаунта отслужил (`403 TELEGRAM_ONLY`: встреча беседы или привязанная к беседе встреча
      // полки; вышел, связь пропала дольше окна) — через службу.
      if (target && title !== null && e instanceof ApiError && e.status === 403) {
        removeRecent(id);
        setDestination({ kind: 'account', target, title, resumed: true, ...known(expect) });
        setPage('prejoin');
        return true;
      }
      if (!quiet) setError(failureText(entryFailure(e), 'recent'));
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
        const shown = meeting ?? opening.current?.meeting;
        if (page !== 'room' || shown?.admission.roomId !== roomId) void recent(roomId, true);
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
      {page === 'home' && refused && <EntryRefusal kind={refused} onHome={() => setRefused(null)} />}
      {page === 'home' && !refused && (
        <Home
          theme={theme}
          setTheme={chooseTheme}
          section={section}
          onSectionClosed={() => setSection(undefined)}
          onCreate={create}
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
          // Новый вид — новый экран: под тем, что уже открыт, он не меняется (Р-210).
          key={`${visit} ${creating}`}
          {...(destination ? { destination } : { destination, kind: creating })}
          onBack={home}
          onJoin={(admission, { withLink, ...choices }) =>
            enter(admission, choices, { expect: expectationOf(destination), from: destination, withLink })
          }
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
            onAgain={
              encrypted(meeting.admission) && !meeting.context
                ? () => void renew(meeting, { micOn: false, cameraOn: false })
                : undefined
            }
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

/** Граница — вокруг всего, и вокруг страниц со своей дверью: упавшая страница не остаётся пустой (Р-213). */
export default function App() {
  return (
    <AppBoundary>
      <Pages />
    </AppBoundary>
  );
}
function Pages() {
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
