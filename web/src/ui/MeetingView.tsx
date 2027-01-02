import { Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Headphones,
  PhoneOff,
  RotateCcw,
  Users,
  Video,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChatView } from '../core/chat-view';
import type { Meeting } from '../core/meeting';
import { currentPlatform } from '../media/platform';
import type { MediaState } from '../media/session';
import { useMediaQuery, useStore, useStoreValue } from './primitives';
import { Stage, AudioLayer } from './Stage';
import { StageOverlay } from './StageOverlay';
import { StageNotch } from './StageNotch';
import { useStageHotkey } from './useStageHotkey';
import { CallDock } from './CallDock';
import { loadSealedChat, Sidebar, type Panel } from './Sidebar';
import { EndMeeting } from './EndMeeting';
import { Invite } from './Invite';
import { MeetingSettings } from './MeetingSettings';
import { Settings } from './Settings';
import type { Theme } from './Home';
import { KeyNotices, KeysOutage } from './encryption/KeyNotices';
import { useUnkeyed } from './encryption/use-encryption';
import { WaitingForKeys } from './encryption/WaitingForKeys';
import { MeetingHeader } from './MeetingHeader';
import { PresenceAsk, usePresence } from './abuse/Presence';
import { Button, IconButton, ResizeHandle, ToastProvider, usePanelWidth } from './kit';
import { InviteCopiedNotice } from './InviteCopiedNotice';
import { NodeNotices } from './NodeNotices';
import { humans } from '../core/people';
import {
  hotkeyFromMouse,
  isMouseHotkey,
  isTyping,
  matchesHotkey,
  matchesMouseHotkey,
  releasesHotkey,
} from '../core/hotkeys';
import { MicHotkey } from '../core/mic-hotkey';
import { hasFeature, notifyDesktop, onDesktopCommand, onNotificationAction } from '../core/desktop';
import { desktopSettingsAvailable, toggleDesktopOverlay } from '../core/desktop-settings';
import { stageFullscreen, useFullscreen } from '../core/fullscreen';
import { stageView } from '../core/stage-view';
import { encrypted, withChat } from '../core/meeting-encryption';
import { Store } from '../core/store';
import { allowed, type RoomAction } from '../core/permissions';
import { COMPACT } from './breakpoints';
import { useYieldToCinema } from './cinema/useYieldToCinema';
import { HelpButton } from './support/HelpButton';
import { closeHelp, openHelp, provideCallReport, provideCameraLog } from './support/help';
import { BackgroundNote } from './BackgroundNote';
import { useCallInBackground } from './useCallInBackground';
import { useDesktopOverlay } from './useDesktopOverlay';
import { useTrayChat } from './useTrayChat';
import { useMeetingFiles } from './useMeetingFiles';
import { MODAL_SELECTOR, modalOpen } from './modal';
import { lazyPart } from './lazy-part';

const Diagnostics = lazyPart(() => import('./Diagnostics'));
/**
 * Тихая строка над сценой, одна за раз: встреча держится на живом пути без сигнала (`holdNotice`) или
 * восстанавливается сокет событий. Тот же элемент, что прежняя строка `control-banner`: нейтральная поверхность,
 * без значка, предупреждающего цвета и отсчёта — звук и видео идут, тревожиться не о чем.
 *
 * ЗАЧЕМ (задача 7, 06.12.2026). Во время удержания статус — «на связи», а переключения микрофона, камеры и показа
 * ждут очереди сигнала: человек говорит, его не слышат, и ничто на экране этого не объясняет. Если при этом
 * восстанавливается и сокет событий, строка удержания говорит за обоих (`signalHeldAll`).
 *
 * ПОДСКАЗКА О ПУТИ (К2, 20.12.2026). Связь идёт по TCP — напрямую или внутри VPN, — и на этом пути видна беда
 * (`media/ordered-path.ts`): видео подвисает, а человек думает на Cord или на собеседника. Та же тихая строка
 * говорит, что происходит и что можно сделать; младше удержания и восстановления сокета, появляется ненадолго,
 * закрывается кнопкой — и когда всё хорошо, её нет. В Telegram совет другой: VPN там нужен самому Telegram.
 */
export function ControlNotice({
  media,
  control,
  pathHint = false,
  telegram = false,
  unkeyed = false,
  onDismissPathHint,
}: {
  media: Pick<MediaState, 'status' | 'signalHeld' | 'holdNotice'>;
  control: string;
  /** Путь упорядоченный, и ему плохо (`MediaSession.pathHint`). */
  pathHint?: boolean;
  /** Встреча открыта в Telegram Mini App. */
  telegram?: boolean;
  /** Кого-то может быть не слышно из-за ключей шифрования: новые без сервера не придут, и звука не обещаем. */
  unkeyed?: boolean;
  onDismissPathHint?: () => void;
}) {
  const { t } = useTranslation();
  if (media.status !== 'connected') return null;
  if (unkeyed && control === 'recovering') return <KeysOutage />;
  if (media.holdNotice)
    return (
      <div className="control-banner control-banner--hold media-stage" role="status" data-hold-notice="">
        {control === 'recovering'
          ? t(($) => $.meeting.view.signalHeldAll)
          : t(($) => $.meeting.view.signalHeld)}
      </div>
    );
  if (control === 'recovering')
    return (
      <div className="control-banner media-stage" role="status">
        {t(($) => $.meeting.view.controlRecovering)}
      </div>
    );
  if (!pathHint) return null;
  return (
    <div className="control-banner control-banner--path media-stage" role="status" data-path-hint="">
      <span>{telegram ? t(($) => $.meeting.view.pathHintTelegram) : t(($) => $.meeting.view.pathHint)}</span>
      {onDismissPathHint && (
        <button type="button" className="control-banner__dismiss" onClick={onDismissPathHint}>
          {t(($) => $.meeting.view.pathHintDismiss)}
        </button>
      )}
    </div>
  );
}
/**
 * «Включить звук встречи» и «Включить видео» на сцене, а когда звук и видео идут, — подсказка о фоне на том же
 * месте: кнопка важнее подсказки.
 *
 * Звук ждёт касания, если отказ получил хоть кто-то: элементы SDK, свой контекст встречи или элемент музыки с
 * устройства (`needsGesture`: Safari с «Stop Media with Sound» отвергает `play()` только ему, а SDK звучит).
 * Нажатие будит всех: `unlockAudio` снимает и отказ плеера (`music.retry()`) — в самом жесте.
 */
export function MediaUnlock({
  meeting,
  sdkBlocked,
  onUnlocked,
}: {
  meeting: Meeting;
  /** Элементы SDK не играют звук без жеста (`AudioLayer`). */
  sdkBlocked: boolean;
  /** Звук разбужен нажатием. */
  onUnlocked: () => void;
}) {
  const { t } = useTranslation();
  const ended = useStore(meeting.ended);
  /** Свой `AudioContext` уснул (фон, обычный звонок, перезагрузка без касания) — нужна та же кнопка. */
  const asleep = useStore(meeting.media.audio.blocked);
  /** Плеер музыки с устройства: браузер отверг его `play()` без жеста. Из состояния — только флаг: оно идёт тактами. */
  const musicBlocked = useStoreValue(meeting.media.music.state, (player) => player.needsGesture);
  /** Браузер не играет видео без жеста — кадры идут, а на плитках аватары. */
  const videoBlocked = useStore(meeting.media.videoBlocked);
  const audioBlocked = sdkBlocked || asleep || musicBlocked;
  return (
    <>
      {audioBlocked && !ended && (
        <Button
          variant="primary"
          size="lg"
          className="audio-unlock"
          icon={<Headphones />}
          onClick={() =>
            void Promise.all([meeting.media.unlockAudio(), meeting.media.unlockVideo()]).then(onUnlocked)
          }
        >
          {t(($) => $.meeting.view.unlockAudio)}
        </Button>
      )}
      {videoBlocked && !audioBlocked && !ended && (
        <Button
          variant="primary"
          size="lg"
          className="audio-unlock"
          icon={<Video />}
          onClick={() => void meeting.media.unlockVideo()}
        >
          {t(($) => $.meeting.view.unlockVideo)}
        </Button>
      )}
      {!(audioBlocked || videoBlocked) && <BackgroundNote meeting={meeting} />}
    </>
  );
}
/**
 * Что человеку осталось читать (Р-171): `served` — историю завершённой встречи отдаёт ядро, `kept` — прочитанное до
 * выхода осталось на этой странице, `none` — показать нечего.
 */
type EndedHistory = 'served' | 'kept' | 'none';
/**
 * Встреча кончилась у этого человека: вышел сам, закрыли, вывели, обрыв дольше окна восстановления. В вебе —
 * «На главную» (оттуда «Недавние» возвращают тем же участником). У встречи беседы Telegram главной нет, а
 * вернуться можно только через службу (`onReturn`, шаг 3): «Вернуться во встречу» и «Закрыть».
 */
export function MeetingEnded({
  reason,
  history,
  over,
  sealed = false,
  unstarted = false,
  onHome,
  onHistory,
  onReturn,
  onAgain,
}: {
  reason: string;
  /** Что откроет «Открыть историю»; нечего — кнопки нет. */
  history: EndedHistory;
  /** Встречи больше нет — о возвращении не говорить. */
  over: boolean;
  /** Встреча зашифрована: переписку хранит только эта страница, а файлов нет — ни срока, ни возвращения к ним не обещают. */
  sealed?: boolean;
  onHome: () => void;
  onHistory: () => void;
  onReturn?: () => void;
  /** Разговора не было: шифрование не началось. Благодарить не за что. */
  unstarted?: boolean;
  /** Войти ещё раз — предлагается первым. */
  onAgain?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="ended-stage media-stage">
      <span className="ended-icon">
        <PhoneOff size={32} />
      </span>
      <h2>{reason}</h2>
      {!unstarted && (
        <p>
          {t(($) => $.meeting.view.thanks)}
          <br />
          {history === 'served'
            ? t(($) => $.meeting.view.retention)
            : history === 'kept'
              ? over || sealed
                ? t(($) => $.meeting.view.keptOver)
                : t(($) => $.meeting.view.kept)
              : !over && !sealed && t(($) => $.meeting.view.comeBack)}
        </p>
      )}
      {onReturn ? (
        <>
          <Button variant="primary" size="lg" icon={<RotateCcw />} onClick={onReturn}>
            {t(($) => $.meeting.view.return)}
          </Button>
          <Button variant="secondary" size="lg" icon={<X />} onClick={onHome}>
            {t(($) => $.common.close)}
          </Button>
        </>
      ) : (
        <>
          {onAgain && (
            <Button variant="primary" size="lg" icon={<RotateCcw />} onClick={onAgain}>
              {t(($) => $.meeting.entry.again)}
            </Button>
          )}
          <Button variant={onAgain ? 'secondary' : 'primary'} size="lg" icon={<ArrowLeft />} onClick={onHome}>
            {t(($) => $.meeting.view.home)}
          </Button>
        </>
      )}
      {history !== 'none' && (
        <Button variant="quiet" onClick={onHistory}>
          {t(($) => $.meeting.view.history)}
        </Button>
      )}
    </div>
  );
}
/** Открытой встрече начинать нечего, и переписка у неё в снимке. */
const STARTED = new Store<null>(null);
const NO_CHAT = new Store<ChatView | null>(null);
/**
 * Экран конца этой встречи: обещает ровно то, что откроет чат. Считаются сообщения и файлы, чей срок не вышел, — тем же
 * правилом, что и лента чата (`Sidebar`). Переписка зашифрованной встречи — в `meeting.chat`, и в счёт идёт прочитанное.
 */
export function EndedStage({
  meeting,
  onAgain,
  ...screen
}: { meeting: Meeting } & Omit<
  Parameters<typeof MeetingEnded>[0],
  'history' | 'over' | 'sealed' | 'unstarted'
>) {
  const snapshot = useStore(meeting.snapshot);
  const over = useStore(meeting.over);
  const sealed = encrypted(meeting.admission);
  const unstarted = useStore(sealed ? meeting.unstarted : STARTED);
  const read = useStoreValue(
    withChat(meeting.admission) ? meeting.chat : NO_CHAT,
    (chat) => !!chat?.rows.some((row) => row.kind === 'message' && ['text', 'file'].includes(row.body.state)),
  );
  const { files, door } = useMeetingFiles(meeting);
  const alive = (item: { expiresAt: number }) => item.expiresAt > Date.now();
  const readable =
    snapshot.messages.some(alive) || !!files.data?.some((file) => file.completedAt && alive(file));
  return (
    <MeetingEnded
      {...screen}
      history={read ? 'kept' : !readable ? 'none' : door ? 'kept' : 'served'}
      over={over}
      sealed={sealed}
      unstarted={unstarted !== null}
      onAgain={unstarted === 'again' ? onAgain : undefined}
    />
  );
}

/**
 * «Выйти» из встречи. Веб уходит на главную сразу: страница живёт, и запрос ухода доходит сам. Mini App Telegram
 * (`onLeave`) закрывает WebView вместе с запросами страницы — ему отдаётся сам уход, и окно закроется после него.
 */
export function leaveThen(
  meeting: Pick<Meeting, 'leave'>,
  onHome: () => void,
  onLeave?: (left: Promise<void>) => void,
) {
  const left = meeting.leave();
  if (onLeave) onLeave(left);
  else onHome();
}

/** Окна поверх встречи — одно за раз (S5). */
type Layer = 'invite' | 'settings' | 'diagnostics' | 'meetingSettings' | 'close';
export function MeetingView({
  meeting,
  onHome,
  theme,
  setTheme,
  section,
  onSectionClosed,
  onBackTarget,
  onReturn,
  onAgain,
  onLeave,
}: {
  meeting: Meeting;
  onHome: () => void;
  theme: Theme;
  /** Выбор темы в настройках; без него выбора нет — в Mini App тему ведёт Telegram. */
  setTheme?: (theme: Theme) => void;
  /**
   * A settings section the host asked for. The profile block in the application's sidebar
   * opens these settings during a meeting too: they are the same settings, and a press that
   * did nothing while the conversation was open only looked like a broken button.
   */
  section?: string;
  onSectionClosed?: () => void;
  /**
   * Что закрыть кнопкой «Назад» оболочки (Mini App Telegram, E09): открытая панель — или `null`,
   * тогда кнопка не нужна. Сама встреча этой кнопкой не закрывается: выход — своей кнопкой.
   */
  onBackTarget?: (close: (() => void) | null) => void;
  /**
   * Вернуться во встречу после её конца (Mini App Telegram, шаг 3): вход через службу Telegram. Есть — экран
   * конца предлагает «Вернуться во встречу» и «Закрыть» вместо «На главную».
   */
  onReturn?: () => void;
  /**
   * Войти в шифрованную встречу новой строкой, если её шифрование не началось: экран конца предлагает «Войти заново».
   */
  onAgain?: () => void;
  /**
   * «Выйти» в Mini App Telegram: оболочка получает уход и закрывает окно после него (`leaveThen`). Нет — после
   * «Выйти» сразу `onHome`.
   */
  onLeave?: (left: Promise<void>) => void;
}) {
  const { t } = useTranslation();
  const snapshot = useStore(meeting.snapshot);
  /*
    На весь экран разворачивается документ, а не страница встречи.

    Меню, диалоги и настройки Base UI рисует в портале — в самом конце `<body>`, то есть вне
    `.meeting-page`. Браузер в полноэкранном режиме показывает только развёрнутый элемент и то,
    что внутри него: пока разворачивалась страница встречи, «Настройки и действия», меню камеры,
    интеграции и диагностика открывались невидимыми — с фокусом, но без картинки. Документ
    целиком содержит и порталы; состояние кнопок при этом по-прежнему одно на всех, его держит
    общий `useFullscreen`.
  */
  const root = useRef<HTMLElement>(document.documentElement);
  const { full: fullscreen, targetFull, toggle: toggleMeetingFullscreen } = useFullscreen(root);
  // На сцене фильм — кнопка пульта разворачивает плеер (R144, Р-41), а не всю встречу: у обеих
  // кнопок одна цель. Свернуть — тем же, что развернули. Плеер — только пока он на виду: ушедший к
  // участникам или открывший показ (R121, R187) разворачивает встречу, иначе во весь экран встал бы
  // спрятанный плеер — чёрный экран вместо показа.
  const toggleFullscreen = () => {
    const shown =
      stageView(meeting.stageOccupant(), meeting.stageAway.get(), !!meeting.viewing.get()) === 'integration';
    const stage = shown ? stageFullscreen() : null;
    if (stage && (!fullscreen || !targetFull)) stage();
    else toggleMeetingFullscreen();
  };
  const [controlsVisible, setControlsVisible] = useState(true);
  const [controlsCollapsed, setControlsCollapsed] = useState(false);
  const lastActivity = useRef(Date.now());
  const collapseToggle = useRef<HTMLButtonElement>(null);
  const wakeControls = () => {
    lastActivity.current = Date.now();
    if (!controlsCollapsed) setControlsVisible(true);
  };
  useEffect(() => {
    setControlsVisible(true);
    setControlsCollapsed(false);
    lastActivity.current = Date.now();
  }, [fullscreen]);
  useEffect(() => {
    if (!fullscreen || controlsCollapsed) return;
    const timer = setInterval(() => {
      const held = [
        ...document.querySelectorAll<HTMLElement>(
          `[role="menu"], ${MODAL_SELECTOR}, .call-footer :focus-visible, .media-stage :focus-visible`,
        ),
      ].some((element) => element.checkVisibility() && !element.closest('[aria-hidden="true"]'));
      setControlsVisible(held || Date.now() - lastActivity.current < 3000);
    }, 200);
    return () => clearInterval(timer);
  }, [fullscreen, controlsCollapsed]);
  const media = useStore(meeting.media.state);
  const pathHint = useStore(meeting.media.pathHint);
  const tracks = useStore(meeting.media.tracks);
  /** Телефон: часть кнопок не прячется, а переезжает в меню, и это решает разметка. */
  const compact = useMediaQuery(COMPACT);
  const control = useStore(meeting.control.state);
  const unkeyed = useUnkeyed(meeting);
  const ended = useStore(meeting.ended);
  // «Вы ещё здесь?» (A2): браузер сам говорит ядру, что за ним кто-то есть, пока встреча идёт.
  const presence = usePresence(meeting, !ended);
  // Оболочке — не только «во встрече», но и микрофон, камера и показ: по ним кнопки на миниатюре,
  // значок поверх иконки («микрофон выключен»), пункт трея и запрет сна (T53).
  useEffect(() => {
    notifyDesktop('call-state', {
      inCall: !ended,
      mic: !ended && media.microphone,
      camera: !ended && media.camera,
      screen: !ended && media.screen,
    });
  }, [ended, media.microphone, media.camera, media.screen]);
  const [panel, setPanel] = useState<Panel | null>(null);
  /*
    Каталог и фильм, открытые самим человеком, не остаются под панелью интеграций, из которой их
    и открыли: на экране уже 960 px она лежит поверх сцены. Чат и люди при этом не закрываются
    никогда, а чужой фильм и смена ширины панель не трогают — подробности в самом правиле.
  */
  useYieldToCinema(meeting, setPanel);
  // G — из интеграции к участникам и обратно (R121).
  useStageHotkey(meeting);
  useTrayChat(setPanel);
  useEffect(() => {
    onBackTarget?.(panel ? () => setPanel(null) : null);
  }, [panel, onBackTarget]);
  // Открытый чат — прочитанный чат (R87), и уведомлять о его сообщениях незачем (R59).
  useEffect(() => {
    meeting.chatOpen.set(panel === 'chat');
  }, [meeting, panel]);
  // Чат шифрованной встречи — сразу, а не по первому нажатию: встреча длинная, и выкатка за это время убрала бы его файл.
  useEffect(() => {
    if (withChat(meeting.admission)) void loadSealedChat().catch(() => {});
  }, [meeting]);
  // Нажатие в уведомлении Windows: «Впустить» и «Отклонить» решает встреча, здесь — какую панель открыть.
  useEffect(
    () =>
      onNotificationAction(({ id, tag }) => {
        const open = meeting.handleNotificationAction(id, tag);
        if (open) setPanel(open);
      }),
    [meeting],
  );
  /*
    Окно поверх встречи — одно за раз (S5, R49): приглашение, настройки, диагностика и настройки
    встречи. Открыть другое — значит заменить, а не положить сверху; помощь (`HelpHost`) тоже уходит.
    Стопкой окно ложилось под чужой слой или ловило «нажатие снаружи» и закрывалось.
  */
  const [layer, setLayer] = useState<Layer | null>(null);
  const show = useCallback((next: Layer) => {
    closeHelp();
    setLayer(next);
  }, []);
  const hide = (which: Layer) => setLayer((current) => (current === which ? null : current));
  const toggle = (which: Layer) => (open: boolean) => (open ? show(which) : hide(which));
  // Поддержка из диагностики: диагностика закрывается, поддержка открывается — и умеет вернуть её.
  // «Сообщить о проблеме» (R79) — сразу с выбором того, что не так, и отчётом этого звонка.
  const helpFromDiagnostics = (report = false) => {
    setLayer(null);
    openHelp({ faq: 'network', onDiagnostics: () => show('diagnostics'), report });
  };
  // Встреча ушла с экрана — её помощь (с «Открыть диагностику» этой встречи) тоже.
  useEffect(() => closeHelp, []);
  // Итог этого звонка — для «Сообщить о проблеме», откуда бы поддержку ни открыли, пока встреча на экране.
  useEffect(() => provideCallReport(() => meeting.media.callReport()), [meeting]);
  // Журнал камеры (R189, И7) — туда же: что сторож заметил и чем кончилось, без текста и имён.
  useEffect(
    () => provideCameraLog(() => [...meeting.media.cameraLog.lines(), ...meeting.media.micLog.lines()]),
    [meeting],
  );
  useEffect(() => {
    if (section) show('settings');
  }, [section, show]);
  const preferences = useStore(meeting.media.preferences);
  const volumes = useStore(meeting.media.volumes);
  const deafened = useStore(meeting.media.deafened);
  /* Ширина правой панели — тем же механизмом, что и левая на главной (T46, П11): ручка с курсором
     `col-resize`, ширина помнится на устройстве. */
  const panelWidth = usePanelWidth('meeting-panel', { min: 320, max: 480, default: 360 });
  /** Элементы SDK не играют звук без жеста (`AudioLayer`) — кнопка «Включить звук встречи» (`MediaUnlock`). */
  const [audioBlocked, setAudioBlocked] = useState(false);
  const audioNeedsGesture = useCallback(() => setAudioBlocked(true), []);
  const audioUnlocked = useCallback(() => setAudioBlocked(false), []);
  const leaveMeeting = () => leaveThen(meeting, onHome, onLeave);
  useCallInBackground(meeting, leaveMeeting);
  useEffect(() => {
    meeting.start();
    return () => meeting.dispose();
  }, [meeting]);
  useEffect(() => {
    const live = () => !meeting.ended.get() && meeting.media.state.get().status === 'connected';
    const toggle = () => {
      if (live()) void meeting.media.toggle('microphone');
    };
    /*
      «Нажми и говори» (E01-B3) — только с Raw Input оболочки (флаг `ptt`): без фазы «отпустил»
      микрофон остался бы включённым. Raw Input видит и нажатия в окне Cord, не отбирая их у
      страницы, — `MicHotkey` сводит пару «страница + оболочка» в одно нажатие.
    */
    const native = hasFeature('ptt');
    const mode = native ? preferences.micHotkeyMode : 'toggle';
    const mic = new MicHotkey(mode, {
      toggle,
      set: (on) => {
        if (live()) void meeting.media.setMicrophone(on);
      },
    });
    const micKey = preferences.micHotkey;
    const deafenKey = preferences.deafenHotkey;
    // «Звук встречи» (R156): то же, что кнопка с наушниками в пульте.
    const deafen = () => {
      if (!meeting.ended.get()) void meeting.media.setDeafened(!meeting.media.deafened.get());
    };
    // Та же сверка, что у микрофона (R199): в окне Cord одно нажатие приходит и от страницы, и от
    // оболочки, а удержание — автоповтором; переключение должно сработать ровно один раз.
    const deafenPress = new MicHotkey('toggle', { toggle: deafen, set: () => {} });
    let held = false;
    let deafenHeld = false;
    const keyboard = (event: KeyboardEvent) => {
      if (event.repeat || isTyping(event.target) || modalOpen()) return;
      if (matchesHotkey(event, deafenKey)) {
        event.preventDefault();
        deafenHeld = true;
        deafenPress.press('page', 'down');
      } else if (matchesHotkey(event, micKey)) {
        event.preventDefault();
        held = true;
        mic.press('page', 'down');
      } else if (!native && matchesHotkey(event, preferences.overlayHotkey) && desktopSettingsAvailable()) {
        // Сочетание оверлея без Ctrl/Alt в системе не регистрируется — в окне встречи оно всё равно
        // работает. С Raw Input оболочка ловит его и в окне Cord сама: второй раз переключать нельзя.
        event.preventDefault();
        void toggleDesktopOverlay();
      }
    };
    const release = (event: KeyboardEvent) => {
      if (deafenHeld && releasesHotkey(event, deafenKey)) {
        deafenHeld = false;
        deafenPress.press('page', 'up');
      }
      if (!held || !releasesHotkey(event, micKey)) return;
      held = false;
      mic.press('page', 'up');
    };
    // Кнопка мыши в сочетании (Mouse3–Mouse5) — в окне встречи так же, как клавиша.
    const mouseDown = (event: MouseEvent) => {
      if (!matchesMouseHotkey(event, micKey) || modalOpen()) return;
      event.preventDefault();
      held = true;
      mic.press('page', 'down');
    };
    const mouseUp = (event: MouseEvent) => {
      if (!held || hotkeyFromMouse(event)?.code !== micKey?.code) return;
      held = false;
      mic.press('page', 'up');
    };
    notifyDesktop('hotkey.configure', {
      hotkey: ended ? null : micKey,
      overlay: ended ? null : preferences.overlayHotkey,
      lock: ended ? null : preferences.overlayLockHotkey,
      deafen: ended ? null : deafenKey,
      mode,
    });
    window.addEventListener('keydown', keyboard);
    window.addEventListener('keyup', release);
    const mouse = !!micKey && isMouseHotkey(micKey);
    if (mouse) {
      window.addEventListener('mousedown', mouseDown);
      window.addEventListener('mouseup', mouseUp);
    }
    const unsubscribe = onDesktopCommand((command) => {
      if (command.type === 'microphone.toggle') {
        // Без фазы — не сочетание, а целое нажатие (старый протокол оболочки): «нажал» и сразу «отпустил».
        mic.press('shell', command.phase ?? 'down');
        if (!command.phase) mic.press('shell', 'up');
      }
      if (command.type === 'microphone.hold' && command.phase) mic.press('shell', command.phase);
      // Сочетание оболочки — с фазой и через сверку; без фазы — пункт трея или мини-окна, это одно нажатие.
      if (command.type === 'deafen.toggle') {
        if (command.phase) deafenPress.press('shell', command.phase);
        else deafen();
      }
      // Кнопки на миниатюре в панели задач (T53): микрофон, камера, завершить.
      if (command.type === 'thumbar') {
        if (command.action === 'mic') toggle();
        if (
          command.action === 'camera' &&
          !meeting.ended.get() &&
          meeting.media.state.get().status === 'connected'
        )
          void meeting.media.toggle('camera');
        if (command.action === 'leave') void meeting.leave();
      }
    });
    return () => {
      window.removeEventListener('keydown', keyboard);
      window.removeEventListener('keyup', release);
      if (mouse) {
        window.removeEventListener('mousedown', mouseDown);
        window.removeEventListener('mouseup', mouseUp);
      }
      unsubscribe();
      notifyDesktop('hotkey.configure', { hotkey: null, overlay: null, lock: null, deafen: null });
    };
  }, [
    meeting,
    preferences.micHotkey,
    preferences.deafenHotkey,
    preferences.micHotkeyMode,
    preferences.overlayHotkey,
    preferences.overlayLockHotkey,
    ended,
  ]);
  // Окна оболочки поверх других программ (R63, R93, R104): виджет говорящих в игре и мини-окно звонка.
  useDesktopOverlay(meeting, !!ended, {
    setPanel,
    openSettings: () => show('settings'),
    leave: leaveMeeting,
  });
  const self = snapshot.participants.find((p) => p.id === meeting.admission.participantId);
  // Действия ведущего — по ответу ядра (`you.can`), а не по флажку `owner` в списке людей.
  const may = (action: RoomAction) => allowed(snapshot, meeting.admission.participantId, action);
  const togglePanel = (value: Panel) => setPanel((p) => (p === value ? null : value));
  /** Люди без ботов и интеграций — для счётчиков (T35). */
  const people = humans(snapshot.participants);
  const closeForAll = () => void meeting.command('close').catch((e) => meeting.media.report(e));
  return (
    <ToastProvider place="meeting">
      <div
        className={`meeting-page ${targetFull ? 'meeting-fullscreen' : ''} ${controlsVisible ? '' : 'controls-hidden'}`}
        data-full={targetFull ? 'true' : undefined}
        // Устойчивый признак «медиа подключено» для e2e и оболочек вместо текста «В эфире» (T25).
        data-media-status={ended ? 'ended' : media.status}
        onPointerMove={wakeControls}
        onPointerDown={wakeControls}
        onFocusCapture={wakeControls}
        style={{ '--panel-width': `${panelWidth.width}px` } as CSSProperties}
      >
        <MeetingHeader
          meeting={meeting}
          canEdit={may('room.settings')}
          onInvite={() => show('invite')}
          onSettings={() => show('meetingSettings')}
          onPeople={() => setPanel('people')}
          onDiagnostics={() => show('diagnostics')}
        />
        <div className={`meeting-body ${panel ? 'panel-open' : ''}`}>
          <main className="stage-wrap" aria-label={t(($) => $.meeting.view.stage)}>
            {!ended &&
              may('participant.approve') &&
              snapshot.participants.some((p) => p.status === 'WAITING') && (
                <button className="admission-banner" onClick={() => setPanel('people')}>
                  <Users size={16} />{' '}
                  {t(($) => $.meeting.view.requests, {
                    n: snapshot.participants.filter((p) => p.status === 'WAITING').length,
                  })}
                </button>
              )}
            {!ended && media.status === 'recovering' && (
              <div className="recovery-banner media-stage" role="status">
                <Wifi size={20} />
                <div>
                  <strong>{t(($) => $.meeting.view.recoveryTitle)}</strong>
                  <span>{t(($) => $.meeting.view.recoveryText)}</span>
                </div>
                <b>{t(($) => $.meeting.view.seconds, { n: media.remaining })}</b>
              </div>
            )}
            {/* Сигнал есть, медиа нет ни разу (R149): что видно и что помогает — без отсчёта, попытки идут
              сами. Порты и ретрансляторы — в «Диагностике» и журнале, не здесь (R180). */}
            {!ended && media.blocked && (
              <div className="recovery-banner media-stage" data-reason="blocked" role="alert">
                <WifiOff size={20} />
                <div>
                  <strong>{t(($) => $.meeting.view.blockedTitle)}</strong>
                  <span>{t(($) => $.meeting.view.blockedText)}</span>
                  <span>
                    {media.blocked.tls
                      ? t(($) => $.meeting.view.blockedTls)
                      : t(($) => $.meeting.view.blockedOwner)}
                  </span>
                </div>
                <button type="button" className="recovery-banner__more" onClick={() => show('diagnostics')}>
                  {t(($) => $.meeting.view.blockedDetails)}
                </button>
              </div>
            )}
            {!ended && <PresenceAsk snapshot={snapshot} presence={presence} />}
            {!ended && (
              <ControlNotice
                media={media}
                control={control}
                pathHint={pathHint}
                telegram={currentPlatform().telegram}
                unkeyed={unkeyed}
                onDismissPathHint={() => meeting.media.dismissPathHint()}
              />
            )}
            {!ended && (
              <KeyNotices
                meeting={meeting}
                silent={media.status === 'recovering' || !!media.blocked || control === 'recovering'}
                onPeople={() => setPanel('people')}
              />
            )}
            {ended ? (
              <EndedStage
                meeting={meeting}
                reason={ended}
                onHome={onHome}
                onHistory={() => setPanel('chat')}
                onReturn={onReturn}
                onAgain={onAgain}
              />
            ) : self?.status === 'WAITING' ? (
              <div className="ended-stage media-stage">
                <span className="waiting-orbit">
                  <Users size={32} />
                </span>
                <h2>{t(($) => $.meeting.view.waitingTitle)}</h2>
                <p>
                  {t(($) => $.meeting.view.waitingSettle)}
                  <br />
                  {t(($) => $.meeting.view.waitingMedia)}
                </p>
              </div>
            ) : (
              <WaitingForKeys meeting={meeting}>
                {/* Интеграция, от которой зритель ушёл к участникам, — чёлкой сверху по центру (R121). */}
                <StageNotch meeting={meeting} />
                {/* Активные интеграции — чипами поверх сцены справа сверху (R30). Со сцены панель
                  открывают, а не переключают: нажатие при открытой панели закрывало бы её. */}
                <StageOverlay meeting={meeting} onOpenServices={() => setPanel('services')} />
                {/* Показ крупно открепляют на нём самом, как и закреплённую камеру (R83, R183). */}
                <Stage
                  meeting={meeting}
                  fullscreen={{ full: targetFull, toggle: toggleMeetingFullscreen }}
                  onInvite={meeting.context?.guest ? undefined : () => show('invite')}
                />
              </WaitingForKeys>
            )}
            <MediaUnlock meeting={meeting} sdkBlocked={audioBlocked} onUnlocked={audioUnlocked} />
            {media.error && !ended && (
              <div className="media-error media-stage" role="alert">
                <span>{media.error}</span>
                {/* Не вышли в эфир — помощь с диагностикой этой встречи, не уходя из неё (T36). */}
                <HelpButton tone="stage" onDiagnostics={() => show('diagnostics')} />
                <IconButton
                  tone="stage"
                  label={t(($) => $.meeting.view.dismissError)}
                  onClick={() => meeting.media.clearError()}
                >
                  <X size={20} />
                </IconButton>
              </div>
            )}
            {fullscreen && (
              <button
                ref={collapseToggle}
                className="controls-toggle media-stage"
                aria-label={
                  controlsVisible
                    ? t(($) => $.meeting.view.collapseControls)
                    : t(($) => $.meeting.view.expandControls)
                }
                aria-expanded={controlsVisible}
                aria-controls="meeting-controls"
                onClick={() => {
                  const collapse = controlsVisible;
                  setControlsCollapsed(collapse);
                  setControlsVisible(!collapse);
                  lastActivity.current = Date.now();
                  collapseToggle.current?.focus({ preventScroll: true });
                }}
              >
                {controlsVisible ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
                {!controlsVisible && <span>{t(($) => $.meeting.view.controls)}</span>}
              </button>
            )}
            <CallDock
              meeting={meeting}
              compact={compact}
              ended={!!ended}
              panel={panel}
              togglePanel={togglePanel}
              people={people.length}
              fullscreen={fullscreen}
              toggleFullscreen={toggleFullscreen}
              onLeave={leaveMeeting}
              onSettings={() => show('settings')}
              onDiagnostics={() => show('diagnostics')}
              onMeetingSettings={may('room.settings') ? () => show('meetingSettings') : undefined}
              onCloseForAll={
                may('room.close')
                  ? // Пункт стоит рядом с «Настройками встречи»: промах закрыл бы разговор всем. Один — спрашивать не о ком.
                    () => (people.length > 1 ? show('close') : closeForAll())
                  : undefined
              }
            />
          </main>
          {panel && (
            <>
              <ResizeHandle
                className="panel-resizer"
                edge="end"
                label={t(($) => $.meeting.view.panelWidth)}
                value={panelWidth.width}
                min={panelWidth.min}
                max={panelWidth.max}
                onChange={panelWidth.setWidth}
                onReset={panelWidth.reset}
              />
              <Sidebar
                meeting={meeting}
                panel={panel}
                setPanel={setPanel}
                onClose={() => setPanel(null)}
                onInvite={() => show('invite')}
              />
            </>
          )}
        </div>

        <AudioLayer
          tracks={tracks}
          onBlocked={audioNeedsGesture}
          volumes={volumes}
          deafened={deafened}
          master={preferences.outputVolume / 100}
        />
        <Invite meeting={meeting} open={layer === 'invite'} onOpenChange={toggle('invite')} />
        {may('room.settings') && (
          <MeetingSettings
            meeting={meeting}
            open={layer === 'meetingSettings'}
            onOpenChange={toggle('meetingSettings')}
          />
        )}
        <EndMeeting open={layer === 'close'} onOpenChange={toggle('close')} onEnd={closeForAll} />
        <Settings
          meeting={meeting}
          open={layer === 'settings'}
          section={section}
          theme={theme}
          setTheme={setTheme}
          onOpenChange={(open) => {
            toggle('settings')(open);
            if (!open) onSectionClosed?.();
          }}
        />
        {layer === 'diagnostics' && (
          <Suspense fallback={null}>
            <Diagnostics
              meeting={meeting}
              onClose={() => hide('diagnostics')}
              onHelp={() => helpFromDiagnostics()}
              onReport={() => helpFromDiagnostics(true)}
            />
          </Suspense>
        )}
        <InviteCopiedNotice meeting={meeting} />
        <NodeNotices meeting={meeting} />
      </div>
    </ToastProvider>
  );
}
