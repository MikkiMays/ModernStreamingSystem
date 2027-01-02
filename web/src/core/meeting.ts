import { ConnectionQuality } from 'livekit-client';
import type { Admission, Command, Message, RoomEvent, Snapshot } from '../api/types';
import { ApiError, RoomApi } from '../api/client';
import { MediaSession, type DeafenedState, type DeviceChoice } from '../media/session';
import { decodableCodecs, decodesOption, parseDecodes } from '../media/decode-caps';
import { currentPlatform } from '../media/platform';
import { ControlChannel } from './control';
import type { Attached, ChatView, ChatWait, FileSave, SealedChat, Unsent } from './chat-view';
import type { Wire, WireSignal } from './e2ee-wire';
import { Store } from './store';
import { type Cargo, Uploader } from './uploader';
import { rememberMeeting } from './recent';
import { maintenance, noteMeetingEnded, wakeMaintenanceWatch } from './maintenance';
import { NotificationSounds, type Cue } from './sounds';
import { RoomCues } from './room-cues';
import { readPreferences } from './preferences';
import { namesOf } from './peer-names';
import { volumeKey } from './volumes';
import type { CinemaAt } from './cinema/types';
import type { WatchProvider } from './watch';
import { allowed } from './permissions';
import { knownProvider } from './cinema/link';
import {
  awayAfter,
  newFilm,
  stageOccupant,
  stageView,
  type StageKind,
  type StageOccupant,
} from './stage-view';
import { presentations, presentationToOpen } from './presentation';
import type { LatencyStats } from './board/latency';
import {
  DesktopNotifier,
  readWindowState,
  watchWindowState,
  type NotifyContext,
  type WindowState,
} from './desktop-notify';
import { t } from '../i18n';
import { meetingEnded, meetingStarted } from './live-meetings';
import { markJoinConnected, noteFeature, noteLeave, sessionId } from './insight';
import { IntegrationViews, activeIntegrations } from './insight-views';
import { MusicFeed } from './music-feed';
import { encrypted, type EncryptionState, type MeetingKeys } from './meeting-encryption';
import { MusicApi } from './services';
import { failureText, FriendlyError } from './failure';
import { fileName } from './file-name';
import type { TelegramRole } from '../telegram/api';

/** Участник на связи (или входит, или переподключается) — для ядра он во встрече. */
const LIVE: readonly string[] = ['JOINING', 'CONNECTED', 'RECOVERING'];

/** Сколько помнится замер часов: за десять минут даже неподведённые часы уходят на десятки мс. */
const CLOCK_MEMORY = 10 * 60_000;
/** Столько замеров держится: хватает на любой разумный поток событий комнаты за это время. */
const CLOCK_SAMPLES = 32;
/** Скачок своих часов (сон, синхронизация времени), после которого прежние замеры неверны. */
const CLOCK_JUMP = 1000;

/** Первый повтор `camera.hold`, на который ядро не ответило; дальше пауза вдвое, до {@link CAMERA_HOLD_RETRY_MAX_MS}. */
export const CAMERA_HOLD_RETRY_MS = 5_000;
const CAMERA_HOLD_RETRY_MAX_MS = 60_000;
/** Снимок разошёлся с принятой ядром пометкой — через столько посмотреть ещё раз и, если так и есть, сказать снова. */
export const CAMERA_HOLD_RESYNC_MS = 5_000;

/**
 * Встреча беседы Telegram (Mini App, шаг 3): человек вошёл личностью через службу Telegram, профиля устройства
 * у него нет. Поэтому встреча не пишет «недавние» (они — по профилю и возвращали бы через `RoomApi.rejoin` с
 * ним), не шлёт картинку из настроек устройства (фото из Telegram — шаг 5), а экран встречи прячет избранное и
 * приглашения по коду и ссылке: у встречи беседы их нет (ядро отвечает `TELEGRAM_ONLY` или как на неверный код).
 */
export interface TelegramMeeting {
  mode: 'telegram';
  /**
   * Вернуться тем же человеком (после обрыва, конца встречи): новый пропуск от службы (`app/enter`), а не
   * `RoomApi.rejoin` с профилем. `leave` — встреча, из которой ядро выведет («Выйти оттуда и войти сюда»).
   */
  rejoin: (leave?: string) => Promise<Admission>;
  /**
   * Шаг 4б: место беседы, через которое вошли, — для листа «Встреча беседы» в шапке. `role` — роль человека в беседе
   * (админу лист даёт привязку, темы и отвязку; создателю встречи, не админу, — только кто привязал и «Отвязать»),
   * `open` — открыть лист (его рисует Mini App поверх встречи). Нет — встреча открыта не местом беседы.
   *
   * Контекст встреча хранит целиком ({@link Meeting.context}, П-Ruling 6): шапка и список людей читают его оттуда, а
   * булево {@link Meeting.telegram} остаётся для прежних проверок.
   */
  place?: { role: TelegramRole; open(): void };
  /**
   * Шаг 4б, волна 2: человек — гость по пропуску (страница `/g`), а не участник беседы. Вход и возвращение — дверью
   * гостя службы (`rejoin` несёт тот же пропуск, имя и ключ устройства); ни листа «Встреча беседы», ни «Пригласить
   * гостя» у него нет.
   */
  guest?: boolean;
  /**
   * Шаг 4б, волна 2: «Пригласить гостя» — лист выдачи гостевых пропусков (его рисует Mini App поверх встречи). Есть
   * у встречи, открытой местом беседы; кнопка — в списке людей и в листе «Встреча беседы».
   */
  guests?: { open(): void };
}

/** Такой отказ снимку — конец встречи для этого человека: пропуск не действует, комнаты нет или срок истории вышел. */
const endsMeeting = (error: unknown): error is ApiError =>
  error instanceof ApiError && [403, 404, 410].includes(error.status);

export class Meeting {
  /** Когда встреча открыта на этой странице — для длительности участия в аналитике (R239). */
  private readonly openedAt = performance.now();
  readonly api: RoomApi;
  readonly snapshot: Store<Snapshot>;
  readonly viewing = new Store<{ screenId: string; participantId: string } | null>(null);
  readonly pinnedCamera = new Store<string | null>(null);
  /**
   * Какую площадку этот человек сейчас разглядывает в кинотеатре, или `null`.
   *
   * Своё у каждого, а не общее для комнаты: выбирать, что поставить, ходят по каталогу — и
   * водить по чужому каталогу всех сразу значит отобрать экран у тех, кто просто смотрит кино.
   * Комната узнаёт об этом только в момент «включить», и это обычная команда.
   */
  readonly cinema = new Store<WatchProvider | null>(null);
  /**
   * На какой странице открыть сцену площадки: ссылка, вставленная где угодно в кинозале, ведёт
   * сразу на ролик, канал, плейлист или сериал (`CinemaAt`), а не на витрину. Каждое открытие по
   * ссылке — новый объект, даже для той же страницы: сцена кладёт страницу в стопку по смене, а
   * вставить ту же ссылку ещё раз — тоже просьба её открыть.
   */
  readonly cinemaAt = new Store<CinemaAt | null>(null);
  /**
   * От какой интеграции этот человек ушёл к участникам (R121), или `null` — смотрит то, что на сцене.
   *
   * Своё у каждого, как каталог: интеграция идёт для всех, а кто-то хочет посмотреть на людей — камеры
   * блоками, чужие показы экрана. Комната об этом не знает. Уход привязан к интеграции: кончилась она или
   * её сменила другая — уход забыт (`core/stage-view.ts`), и новая открывается у всех.
   */
  readonly stageAway = new Store<StageKind | null>(null);
  /** Что занимало сцену при прошлой проверке ухода — чтобы отличить новую интеграцию от той же. */
  private stageBefore: StageOccupant | null = null;
  /**
   * Файл, который открыть на доске (R154): «Открыть на доске» у вложения `.cord-board` в чате кладёт его
   * сюда, а доска забирает, когда она на сцене, — и спрашивает, заменить доску или добавить.
   */
  readonly boardImport = new Store<File | null>(null);
  /** Задержка доски у этого участника, p50/p95 (R159), — для «Диагностики»; без доски — `null`. */
  readonly boardLatency = new Store<LatencyStats | null>(null);
  /**
   * Недописанное сообщение чата.
   *
   * Живёт у встречи, а не у панели: панель закрывается и сама — кинозал, открытый своим
   * нажатием, убирает её со сцены, — а вместе с панелью пропадала бы и разметка с набранным
   * текстом. Здесь текст ждёт, пока чат откроют снова, и уходит вместе со встречей.
   */
  readonly draft = new Store('');
  /**
   * Открыта ли панель чата (её открывает экран встречи) и видит ли человек окно. По ним считаются
   * непрочитанные (R87) и решается, слать ли уведомление Windows (R59): смотрящему в открытый чат
   * не о чем напоминать.
   */
  readonly chatOpen = new Store(false);
  readonly windowState = new Store<WindowState>(readWindowState());
  /** Чужие сообщения, пришедшие, пока чат был закрыт или окно не в фокусе: красный кружок на «Чате». */
  readonly unread = new Store(0);
  readonly notifier = new DesktopNotifier(t);
  private viewChange: Promise<unknown> = Promise.resolve();
  private viewRevision = 0;
  private played = new Set<string>();
  private sounds = new NotificationSounds();
  /** Кто приходит и уходит — по разнице снимков, только люди (`core/room-cues.ts`, T38). */
  private cues: RoomCues;
  readonly ended = new Store<string | null>(null);
  /**
   * Переписка в снимке — прочитанная до моего конца и оставленная страницей, а не присланная ядром (Р-171): вышедшему
   * ядро отдаёт встречу из-за двери, без переписки. По этому экран конца говорит, что именно он показывает.
   */
  readonly messagesKept = new Store(false);
  /** Встречи больше нет — завершена или убрана: возвращаться некуда, и звать обратно экран конца не должен. */
  readonly over: Store<boolean>;
  /**
   * Кончилась, потому что шифрование не началось: разговора не было, и благодарить за него не за что. `again` — новый
   * вход может помочь, и экран конца его предлагает (Р-196); `final` — не поможет.
   */
  readonly unstarted = new Store<'again' | 'final' | null>(null);
  readonly invite: Store<string | null>;
  readonly fileRevision = new Store(0);
  readonly media: MediaSession;
  /**
   * Музыка встречи — состояние службы долгим опросом (`music-feed.ts`): одно на встречу, для плеера с
   * устройства (`media.applyMusic`) и для экрана (`ui/music/useMusic.ts`).
   */
  readonly music: MusicFeed;
  /**
   * Что интерфейс знает о шифровании встречи; `null` — встреча открытая. Пишет сюда только связка шифрования, экран —
   * лишь читает.
   */
  readonly encryption = new Store<EncryptionState | null>(null);
  /** Ключи шифрованной встречи: ставит связка; в открытой их нет. */
  keys: MeetingKeys | null = null;
  /** Чат шифрованной встречи (Р-204); `null` — его нет: встреча открытая или шифруется без чата. Пишет сюда связка. */
  readonly chat = new Store<ChatView | null>(null);
  /** Чего ждёт моё сообщение шифрованной встречи — дольше обычной отправки; `null` — не ждёт. */
  readonly waiting = new Store<ChatWait | null>(null);
  /**
   * Почему моё сообщение шифрованной встречи не ушло, словами под полем; пусто — говорить не о чем. Как и {@link draft},
   * живёт у встречи: панель закрывается, а сообщение может оказаться принятым и без неё.
   */
  readonly unsent = new Store<Unsent>('');
  /** Вложения шифрованной встречи над полем ввода — там же и потому же, что {@link draft}. */
  readonly attached = new Store<readonly Attached[]>([]);
  /** Скачивания файлов шифрованной встречи — по строкам переписки. */
  readonly saves = new Store<ReadonlyMap<string, FileSave>>(new Map());
  /** Кто запечатывает и открывает: ставит связка. */
  sealed: SealedChat | null = null;
  /** Бот музыки во встрече, и я сам на связи: только тогда музыка звучит у этого слушателя. */
  private musicPresent = false;
  /** Встреча кончилась: ленте больше нечего сообщать медиа ({@link stopMusic}). */
  private musicStopped = false;
  readonly control: ControlChannel;
  readonly uploader: Uploader;
  private refreshing = false;
  private refreshAgain = false;
  /** Идущий запрос снимка (со всеми повторами) — его ждёт команда, которой он и так привезёт своё. */
  private inflight: Promise<void> | null = null;
  /** Номер события, которое идущий запрос снимка привезёт наверняка: известное к его началу. */
  private covered = -1;
  /** Самый новый номер события комнаты, о котором известно: из ответов на команды и из сокета. */
  private known = -1;
  /** Событие шифрования, следующее за снимком: в снимке от него ничего не меняется, и чату оно порядка не рвёт. */
  private passed = -1;
  /** Сколько запросов снимка начато и который по счёту удался последним — для {@link Wire.reread}. */
  private reads = 0;
  private lastRead = 0;
  private wireListeners = new Set<(signal: WireSignal) => void>();
  /**
   * Канал встречи для связки шифрования (Р-192). Встреча о ней не знает: отдаёт сигналы и команды, а пока никто не
   * подписан, не делает ничего.
   */
  readonly wire: Wire = {
    // Мимо `Meeting.command`: ни аналитики, ни перечитывания снимка, ни «недавних» — это не действие человека.
    send: async (command, options) => {
      this.requireOpen();
      return this.control.command(command, options);
    },
    cards: async (members) => {
      this.requireOpen();
      const { cards } = await this.api.e2eeCards(members);
      return cards.map(({ participantId, card }) => ({ member: participantId, card }));
    },
    messages: async (before) => {
      this.requireOpen();
      return this.api.messages(before);
    },
    files: {
      reserve: async (size, commandId) => {
        this.requireOpen();
        return this.api.reserveSealed(size, commandId);
      },
      list: async () => {
        this.requireOpen();
        return this.api.files();
      },
      cancel: (id) => this.api.cancel(id),
      content: (id, stop) => this.api.content(id, stop),
      failed: (error) =>
        failureText(
          error,
          'files',
          t(($) => $.encryption.chat.file.failed),
        ),
    },
    reread: async () => {
      // Счётом запросов, а не часами: их шаг бывает груб, и запрос, начатый чуть раньше просьбы, сошёл бы за новый.
      const asked = this.reads;
      await this.refresh();
      return this.open() && this.lastRead > asked ? this.snapshot.get() : null;
    },
    subscribe: (listener) => {
      this.wireListeners.add(listener);
      this.tell(listener, { type: 'socket', connected: this.control.state.get() === 'connected' });
      this.tell(listener, { type: 'snapshot', snapshot: this.snapshot.get() });
      return () => void this.wireListeners.delete(listener);
    },
  };
  private started = false;
  private disposed = false;
  /** Какими именами медиа уже знает людей; `null` — ещё не знакомили. */
  private introduced: string | null = null;
  /** Итог звонка уже ушёл: он один на вход, что бы ни закончило звонок первым. */
  private reported = false;
  /**
   * Встречу забрало другое окно того же участника (Р-186): копия вкладки или вход тем же пропуском. Эта страница её
   * уступила, а не вышла: команда `leave` завершила бы участника — и вывела бы из встречи живую вкладку. Поэтому
   * выход отсюда больше не уходит ни сам, ни кнопкой «Назад» с итогового экрана.
   */
  private surrendered = false;
  /** Медиа кончено, и последний снимок уже в пути: слова конца сказаны, другие их не сменят. */
  private ending = false;
  private initialDevicesApplied = false;
  private syncTimer?: ReturnType<typeof setInterval>;
  /**
   * Снимок устарел: последний запрос упал не концом встречи (сеть, 5xx, таймаут), и свежего с тех
   * пор не было. Таймер синхронизации перечитывает его и при медиа и сокете на связи (05.12.2026).
   */
  private stale = false;
  /** Сколько неудач подряд у устаревшего снимка — по ним пауза: 1, 2, 4, затем 8 тиков (2–16 с). */
  private staleFailures = 0;
  /** Сколько тиков таймера ещё ждать до следующего повтора устаревшего снимка. */
  private staleWait = 0;
  /** Сколько человек провёл за интеграциями — событиями аналитики (`insight-views.ts`). */
  private views?: IntegrationViews;
  private viewTimer?: ReturnType<typeof setInterval>;
  private viewTicks = 0;
  private subscriptions: (() => void)[] = [];
  /** Встреча беседы из Mini App Telegram ({@link TelegramMeeting}). */
  readonly telegram: boolean;
  constructor(
    readonly admission: Admission,
    private choices: DeviceChoice & {
      micOn?: boolean;
      cameraOn?: boolean;
      /** Микрофон, захваченный на предвходе: встреча берёт его, а не захватывает второй раз (R160). */
      microphoneTrack?: MediaStreamTrack;
      /** Возврат новой строкой (Р-194): звук встречи был выключен и остаётся выключенным. */
      deafened?: DeafenedState;
    } = {},
    readonly context: TelegramMeeting | null = null,
  ) {
    this.telegram = context?.mode === 'telegram';
    meetingStarted();
    this.api = new RoomApi(admission);
    this.snapshot = new Store(this.withoutChat(admission.snapshot));
    this.over = new Store(!!admission.snapshot.closedAt);
    this.cues = new RoomCues(admission.participantId);
    this.invite = new Store(admission.inviteUrl);
    this.media = new MediaSession(this.api, (reason, kind) => {
      this.surrendered = kind === 'duplicate';
      this.ending = true;
      void this.resolveEnd(reason, true);
    });
    if (choices.microphoneTrack) this.media.adoptMicrophone(choices.microphoneTrack);
    if (choices.deafened) this.media.keepDeafened(choices.deafened);
    this.music = new MusicFeed(new MusicApi(admission));
    // Каждый ответ ленты — плееру: и смена расписания, и новый адрес файла с пропуском, и молчание ленты.
    this.subscriptions.push(
      this.music.state.subscribe(this.syncMusic),
      this.music.alive.subscribe(this.syncMusic),
      this.music.failed.subscribe(this.syncMusic),
    );
    // Плеер проснулся вместе с машиной: лента спрашивает службу сейчас, а не ждёт висящий запрос.
    this.media.refreshMusicFeed = () => this.music.kick();
    // Сводка приёма раз в 10 с — в метры ядра; отказ ядра (предел, обновление) ничего не меняет.
    this.media.onRxQuality = (summary) => void this.api.quality(summary).catch(() => {});
    this.control = new ControlChannel(this.api, this.accept, this.event, this.resolveRevocation);
    this.control.onPreview = (participantId, image) => this.media.acceptPreview(participantId, image);
    // Снимок сокета ещё едет — встреча один раз просит его запросом: вдруг запрос обгонит (Р-186).
    this.control.onSlowSync = () => void this.refresh();
    this.control.onE2ee = (packet) => this.signal({ type: 'packet', packet });
    this.control.onGap = () => this.signal({ type: 'gap' });
    this.subscriptions.push(
      this.control.state.subscribe(() =>
        this.signal({ type: 'socket', connected: this.control.state.get() === 'connected' }),
      ),
      this.snapshot.subscribe(() => this.signal({ type: 'snapshot', snapshot: this.snapshot.get() })),
      this.encryption.subscribe(() => {
        if (this.introduced !== null && this.open()) this.introduce(this.snapshot.get(), true);
      }),
    );
    this.uploader = new Uploader(
      this.api,
      () => this.fileRevision.update((n) => n + 1),
      encrypted(admission) ? this.pack : undefined,
    );
    if (sessionStorage.getItem(`cord:ended:${admission.roomId}`) === admission.participantId)
      this.ended.set(t(($) => $.meeting.end.session));
  }
  start() {
    // Шифрование могло кончить встречу ещё до запуска: слова уже в пути, а запускать нечего.
    if (this.started || this.disposed || this.ending) return;
    this.started = true;
    this.sounds.start();
    this.control.start();
    // Everyone already here is not an arrival. The roster starts as what the room looks like
    // at this moment, and the only cue for opening it is the one about you.
    this.cues.seed(this.snapshot.get().participants);
    this.cue('self-join');
    this.accept(this.snapshot.get());
    // The picture belongs to this device, so each room has to be told about it once. A room
    // that rejects it is not worth interrupting the join for: бюджет картинки здесь и в ядре
    // один и тот же, поэтому отказ означает испорченную запись, а не обычную картинку —
    // прерывать ради неё вход не стоит, а менять её всё равно идут в настройки.
    // Встреча беседы — без картинки устройства: человек там — человек Telegram (его фото — шаг 5).
    const avatar = this.telegram ? '' : readPreferences().avatar;
    if (avatar) void this.command('profile.avatar', avatar).catch(() => {});
    // Admission must also work when an intermediary stalls the events socket.
    // 05.12.2026: и снимок, упавший не концом встречи, повторяется, даже когда медиа и сокет на связи, —
    // иначе пропущенный переезд на другой узел, права и состав ждали бы следующего события, сколько бы
    // его ни было. Повтор — с паузой 2, 4, 8, затем 16 с: ядро, которому плохо, не долбят каждые 2 с.
    this.syncTimer = setInterval(() => {
      if (this.media.state.get().status !== 'connected' || this.control.state.get() !== 'connected')
        void this.refresh();
      else if (this.stale && --this.staleWait <= 0) void this.refresh();
    }, 2000);
    // Просмотр интеграций — аналитике (R239): замер раз в пять секунд, событие — раз в полминуты и при уходе.
    this.views = new IntegrationViews(this.admission.roomId);
    this.viewTimer = setInterval(this.observeViews, 5_000);
    this.subscriptions.push(maintenance.subscribe(this.closeForMaintenance));
    window.addEventListener('online', this.refreshOnReturn);
    window.addEventListener('pagehide', this.report);
    document.addEventListener('visibilitychange', this.refreshOnReturn);
    this.subscriptions.push(
      watchWindowState((state) => this.windowState.set(state)),
      this.windowState.subscribe(this.attend),
      this.chatOpen.subscribe(this.attend),
      // «Звук встречи» (R156): остальные видят наушники — ядро узнаёт о каждом переключении.
      this.media.deafened.subscribe(this.tellDeafened),
      // Причина остановки своей камеры (К4): зрители видят её на плитке вместо застывшего кадра без слов.
      this.media.cameraHold.subscribe(() => this.tellCameraHold()),
      // Показ, который мы смотрим, снят с публикации — просмотр закрывается сразу, не по снимку (R81).
      this.media.screenGone.subscribe(() => {
        const gone = this.media.screenGone.get();
        if (!gone || gone.seq === this.screenGoneSeen) return;
        this.screenGoneSeen = gone.seq;
        if (this.viewing.get()?.participantId === gone.identity) this.stopViewing();
      }),
      // Свой показ: опубликован — встаёт крупно (R183), снят — сцена закрывается, не дожидаясь снимка.
      this.media.state.subscribe(this.settleOwnScreen),
      // Сцена освободилась (ушёл от интеграции к участникам) — показ, который ждал, открывается (R183).
      this.stageAway.subscribe(this.settlePresentation),
      this.media.state.subscribe(() => {
        const state = this.media.state.get();
        void this.uploader.congestion(
          state.quality === ConnectionQuality.Poor ||
            state.quality === ConnectionQuality.Lost ||
            state.status === 'recovering',
        );
        if (state.status === 'connected' && !this.initialDevicesApplied) {
          this.initialDevicesApplied = true;
          // Аналитика (R239): вход закончен — от нажатия «Войти» до связи с медиаузлом.
          markJoinConnected(this.snapshot.get().mediaNode ?? undefined);
          // Вход — всегда со звуком встречи (R161): выключенный в прошлый раз сюда не переносится.
          // Тот же участник после перезагрузки страницы или из соседней вкладки у ядра ещё «в
          // наушниках» — сказать ему, что уже нет, иначе остальные видели бы наушники зря.
          const self = this.snapshot.get().participants.find((p) => p.id === this.admission.participantId);
          if (!!self?.deafened !== this.media.deafened.get()) this.tellDeafened();
          // Без сигнала: человек включил микрофон ещё на предпросмотре, а услышал только что
          // собственный вход — два звука подряд об одном и том же событии.
          if (this.choices.micOn) void this.media.toggle('microphone', this.choices.microphone, false);
          // Телефон: микрофон захватывается и выключенным — иначе разговор в фоне не держит ничто
          // (W5, E12). На ПК `holdMicrophone` ничего не делает.
          else void this.media.holdMicrophone(this.choices.microphone);
          if (this.choices.cameraOn) void this.media.toggle('camera', this.choices.camera);
        }
      }),
    );
  }
  /** Встреча для этой страницы ещё идёт: не разобрана и не кончилась. */
  private open() {
    return !this.disposed && !this.ended.get();
  }
  private requireOpen() {
    if (!this.open()) throw new Error('meeting is over');
  }
  private signal(signal: WireSignal) {
    for (const listener of [...this.wireListeners]) this.tell(listener, signal);
  }
  private tell(listener: (signal: WireSignal) => void, signal: WireSignal) {
    if (!this.open()) return;
    try {
      listener(signal);
    } catch (error) {
      // Только вид ошибки: её текст — чужой, и содержимому сообщений в журнале страницы не место.
      console.warn('[cord] e2ee listener failed:', error instanceof Error ? error.name : typeof error);
    }
  }
  private refreshOnReturn = () => {
    if (!document.hidden) void this.refresh();
  };
  /** Есть ли в снимке я сам: нет — ядро считает, что я вышел или выпал, и показывает встречу из-за двери. */
  private present(snapshot: Snapshot) {
    return snapshot.participants.some((person) => person.id === this.admission.participantId);
  }
  /** Снимок значит для меня конец: встреча завершена или меня в ней уже нет. */
  private endsForMe(snapshot: Snapshot) {
    return !!snapshot.closedAt || !this.present(snapshot);
  }
  /** A cue is played only if the room is still ours and this device asked to hear them. */
  private cue(kind: Cue, eventId?: string) {
    if (this.disposed || !this.media.preferences.get().notificationSounds) return;
    this.sounds.play(kind, eventId);
  }
  /**
   * Turns two snapshots into the three things worth hearing: someone arrived, someone left,
   * someone is asking to be let in. The room has no event for any of them — `room.changed`
   * only says the room is different — so the difference has to be read here.
   *
   * Your own arrival and departure are announced where they happen, not from this list, so
   * that leaving is heard once even when the snapshot confirming it never comes.
   *
   * Меня в снимке нет — это вид встречи из-за двери (Р-171): список людей пуст не потому, что все ушли, а потому,
   * что вышел я. Раньше ядро отдавало вышедшему остальных, и сигнал был один; теперь по такому снимку прозвучал бы
   * уход каждого сразу. Состав по нему не меняется, а свой конец озвучивает `end`.
   */
  private listen(snapshot: Snapshot) {
    if (!this.present(snapshot)) return;
    const cues = this.cues.next(snapshot.participants);
    // A room that has just closed empties in one step. That is one ending, not ten departures.
    if (!this.started || this.ended.get() || snapshot.closedAt) return;
    for (const cue of cues) this.cue(cue);
    // Сторожевая запись: почему прозвучал каждый звук — чтобы «звуки сами по себе» разбирались
    // по журналу клиента, а не по памяти.
    if (!cues.length) return;
    const records = this.cues.journal.slice(-cues.length);
    console.info('[cord] звуки комнаты', records);
    // Те же события — уведомлением Windows, если человек на Cord не смотрит (R59).
    const name = ({ participants }: Snapshot, id: string) =>
      participants.find((p) => p.id === id)?.name ?? '';
    const joined = records.filter((record) => record.cue === 'join');
    // В зашифрованной встрече имя вошедшего приносит карточка, и как раз пока входы склеиваются: спрашиваем в конце.
    const names = () => {
      const named = namesOf(this).room(snapshot);
      return joined.map((record) => name(named, record.participantId));
    };
    if (joined.length) this.notifier.notify({ kind: 'join', names }, () => this.notifyContext());
    const knock = records.filter((record) => record.cue === 'knock').at(-1);
    if (knock)
      this.notifier.notify(
        {
          kind: 'knock',
          name: name(snapshot, knock.participantId),
          told: encrypted(this.admission),
          participantId: knock.participantId,
          waiting: snapshot.participants.filter((p) => p.status === 'WAITING').length,
        },
        this.notifyContext(snapshot),
      );
  }
  /**
   * Медиа узнаёт людей: зовут их по карточкам, а громкость помнится по слову сервера, как и записана. Снимок встречи
   * карточка не трогает — по нему ходит и связка, — поэтому о ней медиа узнаёт отсюда, и только когда имя сменилось.
   */
  private introduce(snapshot: Snapshot, onlyRenamed = false) {
    const named = namesOf(this).room(snapshot).participants;
    const names = JSON.stringify(named.map(({ id, name }) => [id, name]));
    if (onlyRenamed && names === this.introduced) return;
    this.introduced = names;
    const people = snapshot.participants.map((person, at) => ({
      ...{ id: person.id, key: volumeKey(person) },
      name: named[at]!.name,
    }));
    this.media.rememberPeople(this.admission.roomId, people);
  }
  /** Что знает уведомление о встрече и о человеке — в момент отправки. */
  private notifyContext(snapshot = this.snapshot.get()): NotifyContext {
    const self = this.admission.participantId;
    return {
      ...this.windowState.get(),
      roomId: this.admission.roomId,
      title: snapshot.title,
      chatOpen: this.chatOpen.get(),
      selfName: snapshot.participants.find((p) => p.id === self)?.name ?? '',
      canApprove: allowed(snapshot, self, 'participant.approve'),
    };
  }
  /**
   * Чужое сообщение: звук, непрочитанное и уведомление Windows. Сообщение шифрованной встречи называет связка, когда оно
   * открылось, и без текста: уведомление остаётся в журнале системы.
   */
  arrived(
    id: string,
    { name, text, unverified }: Pick<Message, 'name'> & { text: string | null; unverified?: boolean },
  ) {
    this.cue('message', id);
    const { focused, visible } = this.windowState.get();
    if (!(this.chatOpen.get() && focused && visible)) this.unread.update((n) => n + 1);
    this.notifier.notify({ kind: 'message', name, text, unverified }, this.notifyContext());
  }
  /** Человек смотрит в открытый чат — всё прочитано. Значка на иконке панели задач нет (R138). */
  private attend = () => {
    const { focused, visible } = this.windowState.get();
    if (this.chatOpen.get() && focused && visible) this.unread.set(0);
  };
  /**
   * Нажатие в уведомлении Windows (`notification.action {id, tag}`): «Впустить» и «Отклонить» —
   * тому, кто просился последним; ответ — какую панель открыть. Чужая встреча (`tag` другой
   * комнаты, оставшийся в центре уведомлений) — `null`.
   */
  handleNotificationAction(id: string, tag: string): 'chat' | 'people' | null {
    const prefix = `room:${this.admission.roomId}:`;
    if (!tag.startsWith(prefix) || this.ended.get()) return null;
    const kind = tag.slice(prefix.length);
    if (kind === 'knock') {
      const target = this.notifier.lastKnock;
      if (target && (id === 'admit' || id === 'deny'))
        void this.command(
          id === 'admit' ? 'participant.approve' : 'participant.remove',
          undefined,
          target,
        ).catch((error) => this.media.report(error));
      return 'people';
    }
    return kind === 'message' ? 'chat' : null;
  }
  private screenGoneSeen = 0;
  /** Просмотр чужого показа кончился — по снимку ядра или по дорожке SFU (R81), что раньше. */
  private stopViewing() {
    if (!this.viewing.get()) return;
    this.viewRevision++;
    this.viewing.set(null);
    this.media.watchScreen(null);
  }
  /**
   * Снимок — на экран. Если он значит для меня конец (меня в нём нет или встреча завершена) и переписки в нём нет,
   * на странице остаётся то, что я уже прочитал: с ядра после выхода ничего не читается, а стирать полученное
   * незачем. Сидевшему при завершении ядро переписку присылает — берётся она. Срок хранения действует и здесь.
   */
  private show(told: Snapshot) {
    const snapshot = this.withoutChat(told);
    if (snapshot !== told && told.messages.length) this.signal({ type: 'history', messages: told.messages });
    const read = this.snapshot.get().messages.filter((message) => message.expiresAt > Date.now());
    const kept = this.endsForMe(snapshot) && !snapshot.messages.length && read.length > 0;
    this.messagesKept.set(kept);
    this.over.set(!!snapshot.closedAt);
    this.snapshot.set(kept ? { ...snapshot, messages: read } : snapshot);
  }
  /** В снимке шифрованной встречи сообщений не бывает: конверт видит только связка, а открытое — слова самого сервера. */
  private withoutChat(snapshot: Snapshot): Snapshot {
    return encrypted(this.admission) ? { ...snapshot, messages: [] } : snapshot;
  }
  /**
   * Снимок не дали: комнаты нет (404) или срок её истории вышел (410) — встреча кончилась, как и для «Недавних»
   * главной. Отказ пропуску (403) её концом не считается: исключённый и выпавший могут войти снова.
   */
  private noteGone(error: unknown) {
    if (error instanceof ApiError && [404, 410].includes(error.status)) this.over.set(true);
  }
  private accept = (snapshot: Snapshot, roundTrip?: number) => {
    if (this.disposed) return;
    // Ядро ответило снимком (запросом или сокетом) — устаревшего больше нет, пауза повторов с начала.
    this.stale = false;
    this.staleFailures = 0;
    this.tellTime(snapshot.serverTime, roundTrip);
    if (snapshot.sequence < this.snapshot.get().sequence) return;
    const previousMoves = this.snapshot.get().mediaMoves ?? 0;
    this.listen(snapshot);
    this.show(snapshot);
    // Встречу переселили на другой узел (R195): счётчик переездов вырос — переходим туда сразу. Смена
    // одного лишь имени узла (ярлык `main` ↔ `fra`) никого не переподключает.
    if ((snapshot.mediaMoves ?? 0) > previousMoves) void this.media.relocate();
    this.settleStage();
    // Музыкальный бот публикует свой трек как обычный микрофон — иначе комната не услышала
    // бы стерео. Значит, отличить музыку от речи по самой дорожке нельзя, и единственный,
    // кто знает состав служебных участников, — ядро. Медиа узнаёт это отсюда, чтобы дать
    // музыке право отстать на секунду, а разговору — нет.
    this.media.setServiceParticipants(
      snapshot.participants.filter((person) => person.service).map((person) => person.id),
      // Боты музыки — отдельно: пока музыка с устройства, молчит любой из них (и вошедший под новым номером).
      snapshot.participants.filter((person) => person.service === 'music').map((person) => person.id),
    );
    // Кого сторож чужих камер не трогает: кто переподключается и чья камера стоит по слову самого издателя
    // (`cameraHold`, К4) — переподписка там ничего не вернёт, только мигнёт плиткой.
    this.media.setRecoveringPeople(
      snapshot.participants
        .filter((person) => person.status === 'RECOVERING' || !!person.cameraHold)
        .map((person) => person.id),
    );
    // Своё поколение могло смениться (переподключение): действующую пометку о камере ядру нужно сказать заново.
    this.tellCameraHold();
    // Зрители своей камеры и показа — люди на связи, кроме себя; у кого `decodes` нет, тот ещё не
    // сообщил (его прикроет запасной кодек).
    this.media.setViewerDecodes(
      snapshot.participants
        .filter(
          (person) =>
            person.id !== this.admission.participantId && !person.service && LIVE.includes(person.status),
        )
        .map((person) => parseDecodes(person.decodes)),
    );
    // Громкость принадлежит встрече, а не сессии: вернувшегося и заново добавленную музыку
    // слышно так же, как их попросили звучать в прошлый раз. См. `core/volumes.ts`.
    this.introduce(snapshot);
    const viewing = this.viewing.get();
    if (viewing && !snapshot.participants.some((p) => p.screenId === viewing.screenId && p.screen))
      this.stopViewing();
    if (!snapshot.participants.some((p) => p.id === this.pinnedCamera.get())) this.pinnedCamera.set(null);
    if (snapshot.closedAt) {
      this.end(t(($) => $.meeting.end.closed));
      return;
    }
    if (this.ended.get()) return;
    const self = snapshot.participants.find((p) => p.id === this.admission.participantId);
    if (!self) {
      this.end(t(($) => $.meeting.end.left));
      return;
    }
    this.reportDecodes(self);
    this.setMusicPresent(
      LIVE.includes(self.status) &&
        snapshot.participants.some((person) => person.service === 'music' && LIVE.includes(person.status)),
    );
    if (self.status !== 'WAITING') this.settlePresentation();
    if (LIVE.includes(self.status) && this.media.state.get().status === 'idle') void this.media.start();
  };
  /** Набор кодеков уже ушёл (или ушёл бы) в этот вход — один раз на вход. */
  private decodesReported = false;
  /**
   * Что декодирует этот браузер — чтобы издатели не брали кодек, которого он не покажет (R152). Один
   * раз, когда вход допущен к медиа (ожидающему у двери ядро команду не примет), и только если ядро
   * набора ещё не знает. Старое ядро команды не знает — отказ ничего не меняет: прикроет запасной кодек.
   */
  private reportDecodes(self: Snapshot['participants'][number]) {
    if (this.decodesReported || self.decodes || !LIVE.includes(self.status)) return;
    this.decodesReported = true;
    void decodableCodecs(currentPlatform().mobile)
      .then((codecs) =>
        codecs.length
          ? this.command('media.decode', undefined, undefined, { option: decodesOption(codecs) })
          : null,
      )
      .catch(() => {});
  }
  /**
   * Встреча беседы Telegram, а ядро отвечает `403 TELEGRAM_ONLY` (шаг 3.1, SEC-001): человек больше не сидит во
   * встрече — телефон спал или связь пропала дольше окна восстановления, и ядро не даёт ему ни снимка, ни ленты. Это
   * конец его входа, а не «встреча из Telegram» (он и так в Telegram): «Вход во встречу закончился», и «Вернуться во
   * встречу» снова сажает его через службу. У обычной встречи — как прежде.
   */
  private lapsed(code: string | undefined): boolean {
    return this.telegram && code === 'TELEGRAM_ONLY';
  }
  private resolveRevocation = (code: string) => {
    void this.resolveEnd(
      this.lapsed(code) ? t(($) => $.meeting.end.sessionTelegram) : t(($) => $.meeting.end.revoked),
    );
  };
  private async resolveEnd(reason: string, leave = false) {
    if (this.disposed || this.ended.get()) return;
    // The SFU disconnect can arrive before the control channel's final room event.
    // Read the authoritative room once even though media has already stopped.
    try {
      const snapshot = await this.api.snapshot();
      if (this.disposed) return;
      if (snapshot.sequence >= this.snapshot.get().sequence) this.show(snapshot);
    } catch (error) {
      this.noteGone(error);
      /* A revoked credential cannot read history; keep the supplied reason. */
      if (error instanceof ApiError && this.lapsed(error.code))
        reason = t(($) => $.meeting.end.sessionTelegram);
    }
    this.end(reason);
    if (this.surrendered) {
      // Сокет того же участника рядом с живой вкладкой не нужен: у ядра на участника их считаное число, и лишний
      // вытеснял бы её собственный. Итоговый экран неподвижен: снимок прочитан только что.
      this.control.dispose();
      return;
    }
    if (leave && !this.disposed)
      void this.api.command({ commandId: crypto.randomUUID(), type: 'leave' }).catch(() => {});
  }
  /**
   * Шифрования в этой встрече не будет или больше нет (Р-194): она кончается для этого человека словами и выходом —
   * открытой не продолжается. Говорит об этом связка; повтор и слово после конца ничего не меняют.
   */
  encryptionFailed(kind: 'start' | 'load' | 'lost' | 'unsupported') {
    if (kind === 'lost') return this.endUnencrypted(t(($) => $.media.end.encryptionLost));
    const words = {
      start: t(($) => $.meeting.entry.failed),
      load: t(($) => $.meeting.entry.notLoaded),
      unsupported: t(($) => $.meeting.entry.unsupported),
    };
    this.endUnencrypted(words[kind], { unstarted: kind === 'start' ? 'again' : 'final' });
  }
  /** Ключи этой строки держит другое окно того же браузера: эта страница встречу уступает, а не выходит. */
  encryptionElsewhere() {
    this.endUnencrypted(
      t(($) => $.media.end.duplicate),
      { surrendered: true },
    );
  }
  private endUnencrypted(
    reason: string,
    {
      surrendered = false,
      unstarted = null,
    }: { surrendered?: boolean; unstarted?: 'again' | 'final' | null } = {},
  ) {
    if (this.disposed || this.ended.get() || this.ending) return;
    this.ending = true;
    this.surrendered = surrendered;
    this.unstarted.set(unstarted);
    // Раньше последнего снимка: дорога до сервера бывает долгой, а медиа без ключей жить незачем.
    this.media.dispose();
    void this.resolveEnd(reason, true);
  }
  private event = (event: RoomEvent, live: boolean) => {
    // Окно технических работ приближается или отменено (R194): данные — в возможностях сервера.
    if (event.type === 'maintenance.warning') wakeMaintenanceWatch();
    // Сообщение шифрованной встречи (см. `withoutChat`): здесь учтён его номер, а само оно — дело связки.
    const unheard = event.type === 'message.created' && encrypted(this.admission);
    if (live && !this.ended.get() && !unheard) {
      if (event.type === 'screen.started') this.cue('screen', event.eventId);
      // Своё сообщение слышно как нажатие «отправить»; звучать оно должно только у других.
      // Панель чата открыта не всегда, а сообщение — это обращение к комнате: без звука его
      // замечали только те, кто в этот момент смотрел в правую колонку.
      if (
        event.type === 'message.created' &&
        event.payload.message &&
        event.payload.message.participantId !== this.admission.participantId
      )
        this.arrived(event.eventId, event.payload.message);
      // The room hears a screen start; only the person sharing hears that somebody came to
      // watch it. Everyone else getting that cue would be telling them about a stranger
      // arriving at a stream they are not running.
      if (
        event.type === 'screen.first_viewer' &&
        event.payload.participantId === this.admission.participantId
      )
        this.cue('viewer', event.eventId);
    }
    if (event.type === 'files.changed') this.fileRevision.update((n) => n + 1);
    this.known = Math.max(this.known, event.sequence);
    // Карточек и записей о картинке в снимке нет — перечитывать его из-за них незачем. Карточка отдаётся и тогда, когда
    // снимок её номер уже учёл: самой её в нём всё равно нет.
    if (unheard || event.type === 'e2ee.card' || event.type === 'e2ee.profile') {
      if (this.follows(event)) this.passed = event.sequence;
      const { participantId: member, data, message } = event.payload;
      if (event.type === 'e2ee.card' && member && typeof data === 'string')
        this.signal({ type: 'card', member, data });
      if (unheard && message) this.signal({ type: 'message', message, live });
      return;
    }
    /*
      Событие уже в снимке — или его привезёт запрос, ушедший после него (своя команда спросила снимок,
      как только пришёл ответ, а событие сокет прислал следом): второй запрос снимка за ним — лишний
      круг до сервера, и ход ждал его (R178).
    */
    if (event.sequence <= this.snapshot.get().sequence) return;
    if (this.refreshing && event.sequence <= this.covered) return;
    if (this.append(event)) return;
    void this.refresh();
  };
  /**
   * Сообщение чата дописывается в снимок из самого события: оно несёт его целиком, и больше сообщение в
   * комнате ничего не меняет. Раньше каждое сообщение заставляло каждого участника заново качать всю комнату —
   * людей, картинки и до тысячи сообщений (22.12.2026).
   *
   * Только следующее по порядку и только когда снимок никто не везёт: пропуск в номерах или идущий запрос
   * значит, что здесь известно не всё, — тогда снимок перечитывается, как и на любое другое событие. Прежнее ядро
   * шлёт следом за сообщением `room.changed` — и снимок перечитается по нему.
   */
  private append(event: RoomEvent): boolean {
    const message = event.type === 'message.created' ? event.payload.message : null;
    const snapshot = this.snapshot.get();
    if (!message || !this.follows(event)) return false;
    this.snapshot.set({
      ...snapshot,
      sequence: event.sequence,
      messages: snapshot.messages.some((known) => known.id === message.id)
        ? snapshot.messages
        : [...snapshot.messages, message],
    });
    return true;
  }
  /** Снимок свеж, никто его не везёт, и между ним и событием ничего не пропущено. */
  private follows({ sequence }: RoomEvent): boolean {
    const last = Math.max(this.snapshot.get().sequence, this.passed);
    return !this.refreshing && !this.stale && sequence === last + 1;
  }
  /**
   * Перечитать снимок комнаты. Запрос уже идёт — новый встаёт за ним, а вызвавший ждёт оба: после
   * `await refresh()` снимок не старше момента вызова.
   */
  refresh(): Promise<void> {
    if (this.disposed || this.ended.get()) return Promise.resolve();
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.inflight ?? Promise.resolve();
    }
    this.refreshing = true;
    this.inflight = this.fetchSnapshot();
    return this.inflight;
  }
  private async fetchSnapshot() {
    try {
      do {
        this.refreshAgain = false;
        this.covered = this.known;
        try {
          // Время ответа — по монотонным часам: скачок обычных посреди запроса дал бы ответ длиной
          // в час или отрицательный.
          const asked = performance.now();
          const read = ++this.reads;
          const snapshot = await this.api.snapshot();
          this.lastRead = read;
          this.accept(snapshot, performance.now() - asked);
        } catch (error) {
          this.noteGone(error);
          if (endsMeeting(error))
            this.end(this.lapsed(error.code) ? t(($) => $.meeting.end.sessionTelegram) : error.message);
          else {
            // Не конец встречи — снимок устарел, его повторит таймер синхронизации (05.12.2026).
            this.stale = true;
            this.staleWait = 2 ** Math.min(3, this.staleFailures++);
          }
        }
      } while (this.refreshAgain && !this.disposed && !this.ended.get());
    } finally {
      this.refreshing = false;
      this.inflight = null;
    }
  }
  /**
   * Который час на сервере.
   *
   * Совместный просмотр держится на общей точке отсчёта: позиция ролика верна в момент по
   * часам **сервера**, а часы участников расходятся на минуты. Поправка берётся из каждого
   * снимка — он и так приходит на любое изменение комнаты, и своей записи для этого не нужно.
   *
   * ПОЧЕМУ ПОЛОВИНА ВРЕМЕНИ ОТВЕТА. `serverTime` был верен, когда сервер отвечал, — то есть
   * примерно на середине запроса, а не в момент его получения. Без этой поправки чужие часы
   * оказываются позади своих ровно на задержку сети, и двое с разной связью расходятся на
   * разницу своих задержек: у кого-то полсекунды, и это уже слышно. Поправка меряется только
   * там, где время запроса известно; снимок, пришедший каналом событий, часы не двигает — про
   * его дорогу мы не знаем ничего.
   *
   * ПОЧЕМУ БЫСТРЕЙШИЙ ИЗ НЕДАВНИХ, А НЕ ПОСЛЕДНИЙ. Половина времени ответа верна, только если
   * дорога туда и обратно одинакова. А снимок спрашивают как раз в момент нажатия — когда плееры
   * тянут кусочки видео, и ответ стоит в очереди за ними: у застрявшего ответа почти вся задержка
   * на обратном пути, и поправка ошибается на её половину (полторы секунды в очереди — три
   * четверти секунды у этого зрителя). Ошибка замера не больше половины его же времени ответа,
   * поэтому из замеров последних {@link CLOCK_MEMORY} верен самый быстрый.
   *
   * ЧАСЫ УСТРОЙСТВА ПРЫГАЮТ. Сон ноутбука и синхронизация времени двигают `Date.now()` скачком,
   * и прежние замеры становятся неверны ровно на этот скачок. Монотонные часы (`performance.now()`)
   * его не делают — по их расхождению с обычными скачок и виден: больше {@link CLOCK_JUMP} — старые
   * замеры забываются, и верен следующий ответ, каким бы медленным он ни был.
   */
  private clockOffset = 0;
  private clockMeasured = false;
  private clockSamples: { offset: number; roundTrip: number; at: number; base: number }[] = [];
  private tellTime(serverTime: number, roundTrip?: number) {
    const now = Date.now();
    if (roundTrip === undefined) {
      if (!this.clockMeasured) this.clockOffset = serverTime - now;
      return;
    }
    const base = now - performance.now();
    const trip = Math.min(roundTrip, 2000);
    this.clockSamples = [
      ...this.clockSamples.filter(
        (sample) => Math.abs(sample.base - base) < CLOCK_JUMP && now - sample.at < CLOCK_MEMORY,
      ),
      { offset: serverTime + trip / 2 - now, roundTrip: trip, at: now, base },
    ].slice(-CLOCK_SAMPLES);
    // Равный по скорости — свежий: он ближе к тому, как часы идут сейчас.
    const best = this.clockSamples.reduce((found, sample) =>
      sample.roundTrip <= found.roundTrip ? sample : found,
    );
    this.clockMeasured = true;
    this.clockOffset = best.offset;
  }
  serverNow(): number {
    return Date.now() + this.clockOffset;
  }
  /** Сказать в чат: в открытой встрече — командой, в шифрованной — конвертом, и мимо него текст не уходит ничем. */
  async say(text: string): Promise<void> {
    if (!this.sealed) return void (await this.command('message.send', text));
    await this.sealed.say(text);
    noteFeature('chat');
  }
  /** Файл шифрованной встречи везут только запечатанным: некому запечатать — не везут никак, и имени его ядро не увидит. */
  private readonly pack = (file: File): Cargo => {
    if (this.sealed) return this.sealed.pack(file);
    const refuse = (): never => {
      throw new FriendlyError(t(($) => $.encryption.chat.files));
    };
    return { name: fileName(file.name), reserve: async () => refuse(), load: refuse };
  };
  /** Поместится ли файл во встречу запечатанным. */
  fits(size: number): boolean {
    return !!this.sealed?.fits(size);
  }
  /** Скачать файл из переписки шифрованной встречи. */
  async save(row: string): Promise<void> {
    await this.sealed?.save(row);
  }
  /** Прочитать прежнюю страницу шифрованного чата; переписка открытой встречи и так вся здесь. */
  async earlier(): Promise<void> {
    await this.sealed?.earlier();
  }
  /** Не ждать смены ключей: отправка кончается, а текст остаётся в поле. */
  unsay(): void {
    this.sealed?.unsay();
  }
  async command(
    type: Command['type'],
    text?: string,
    targetId?: string,
    /**
     * Уточнения к команде: что открыть и с какого места у просмотра, какое место и сколько
     * фишек у игры. Конверт один на все типы — заводить второй ради каждой новой интеграции
     * значило бы переписывать канал команд на каждую из них.
     */
    extra?: Pick<
      Command,
      'provider' | 'kind' | 'contentId' | 'positionMs' | 'option' | 'seat' | 'chips' | 'card' | 'under'
    >,
  ) {
    // Открытый текст шифрованной встречи ядро отвергнет, но прочтёт: до него он не доходит, кто бы ни говорил.
    if (type === 'message.send' && encrypted(this.admission))
      throw new ApiError(
        409,
        'E2EE_CONTENT',
        t(($) => $.errors.E2EE_CONTENT),
      );
    // Согласие человека — ключам, и раньше команды: ключ уходит только строке, которая внутри, и отказ ядра его не отменяет.
    if (type === 'participant.approve' && targetId) this.keys?.approve(targetId);
    const ack = await this.control
      .command({ commandId: crypto.randomUUID(), type, text, targetId, ...extra })
      .catch((error: unknown) => {
        // Отказать могли и одному этому действию (Р-198): кончилась ли встреча, скажет снимок — и только он.
        if (endsMeeting(error)) void this.refresh();
        throw error;
      });
    // Аналитика (R239): чем пользуются — группой команды; служебные (`leave`, `camera.hold` — её шлёт сторож камеры,
    // а не человек) и поток штрихов не считаются.
    if (type !== 'leave' && type !== 'gartic.draw' && type !== 'camera.hold')
      noteFeature(type === 'message.send' ? 'chat' : type.split('.')[0]!);
    if (type === 'invite.create' && ack.value) this.invite.set(ack.value);
    if (type === 'invite.revoke') this.invite.set(null);
    // Своя команда — в снимке с номером не меньше ответа. Он уже здесь или едет запросом, который
    // её привезёт, — второй запрос не нужен (R178): ход ждал два снимка подряд.
    const done = typeof ack.sequence === 'number' ? ack.sequence : Infinity;
    if (done !== Infinity) this.known = Math.max(this.known, done);
    if (this.snapshot.get().sequence < done) {
      if (this.refreshing && this.covered >= done && this.inflight) await this.inflight;
      else await this.refresh();
    }
    if (!this.disposed && type !== 'gartic.draw') this.remember();
    return ack;
  }
  /**
   * Показ на сцену крупно (R183): чужой — подпиской на его дорожку и `view.open` ядру, свой — своей
   * дорожкой, без сети. Свой раньше не открывался вовсе («смотреть свой экран через сеть незачем»), а Meet
   * показывает показывающему его же экран — и через сеть его здесь никто не ведёт: подписки на себя нет,
   * ядру о своём просмотре не говорим.
   */
  openStream(participantId: string) {
    const self = this.admission.participantId;
    const own = participantId === self;
    const person = this.snapshot.get().participants.find((p) => p.id === participantId);
    if (!person?.screen || !person.screenId) return;
    // Свой — только когда дорожка есть: без неё на сцене было бы «Подключаемся к стриму…» к самому себе.
    if (own && !this.media.state.get().screen) return;
    const screenId = person.screenId;
    const previous = this.viewing.get();
    const revision = ++this.viewRevision;
    // Выбор сделан — ждавшие показы сами уже не откроются (они остаются плитками и чипами).
    this.noteReadyScreens();
    this.viewing.set({ screenId, participantId });
    this.pinnedCamera.set(null);
    // Показ крупно — это вид участников (R121): закрыли его — сетка, а не интеграция.
    this.stageAway.set(this.stageOccupant()?.kind ?? null);
    // Подписчики ухода (`settlePresentation`) могли открыть другой показ — тогда этот вызов уже не главный.
    if (revision !== this.viewRevision) return;
    if (own) {
      this.media.watchScreen(null);
      if (previous && previous.participantId !== self) this.tellViewClosed(previous.screenId);
      return;
    }
    this.media.watchScreen(participantId);
    this.viewChange = this.viewChange
      .catch(() => {})
      .then(async () => {
        if (revision !== this.viewRevision || this.disposed) return;
        await this.command('view.open', undefined, screenId);
      })
      .catch((error) => {
        if (revision === this.viewRevision) {
          this.returnToConversation();
          this.media.report(error);
        }
      });
  }
  returnToConversation() {
    this.closeViewing();
    this.pinnedCamera.set(null);
  }
  /** Закрыть показ, открытый крупно, — и сказать ядру, что чужой показ смотреть перестали. */
  private closeViewing() {
    const old = this.viewing.get();
    this.viewRevision++;
    this.viewing.set(null);
    this.media.watchScreen(null);
    if (old && old.participantId !== this.admission.participantId) this.tellViewClosed(old.screenId);
  }
  private tellViewClosed(screenId: string) {
    this.viewChange = this.viewChange
      .catch(() => {})
      .then(() => (this.disposed ? undefined : this.command('view.close', undefined, screenId)))
      .catch(() => {});
  }
  /** Какие показы уже открывались сами (R183): каждый — один раз, закрытый сам не возвращается. */
  private seenScreens = new Set<string>();
  /**
   * Человек сам выбрал, что смотреть (открыл показ, закрепил камеру): готовые показы считаются замеченными и
   * сами уже не встанут крупно поверх его выбора. Иначе уход от интеграции, который делает этот выбор,
   * тут же открыл бы ждавший показ (ревью R183).
   */
  private noteReadyScreens() {
    const list = presentations(
      this.snapshot.get().participants,
      this.admission.participantId,
      this.media.state.get().screen,
    );
    for (const show of list) if (show.ready) this.seenScreens.add(show.screenId);
  }
  /**
   * Открыть крупно новый показ, если он есть, а сцена у этого зрителя свободна для него (`core/presentation.ts`).
   * Зовётся на каждый снимок, на свою публикацию показа и на уход от интеграции к участникам.
   */
  private settlePresentation = () => {
    if (this.disposed || this.ended.get()) return;
    const self = this.admission.participantId;
    const snapshot = this.snapshot.get();
    if (snapshot.participants.find((p) => p.id === self)?.status === 'WAITING') return;
    const list = presentations(snapshot.participants, self, this.media.state.get().screen);
    const view = stageView(this.stageOccupant(), this.stageAway.get(), !!this.viewing.get());
    const { open, seen } = presentationToOpen(list, this.seenScreens, view);
    for (const id of seen) this.seenScreens.add(id);
    if (open && this.viewing.get()?.screenId !== open.screenId) this.openStream(open.participantId);
  };
  private ownScreenGone?: ReturnType<typeof setTimeout>;
  /**
   * Свой показ: опубликован — может встать крупно; снят — своя сцена показа закрывается сразу, а не по
   * снимку ядра. Пауза 400 мс — как у чужого показа (R81): переопубликация того же показа (качество,
   * кодек) — не конец.
   */
  private settleOwnScreen = () => {
    const live = this.media.state.get().screen;
    if (live) {
      clearTimeout(this.ownScreenGone);
      this.ownScreenGone = undefined;
      this.settlePresentation();
      return;
    }
    if (this.viewing.get()?.participantId !== this.admission.participantId || this.ownScreenGone) return;
    this.ownScreenGone = setTimeout(() => {
      this.ownScreenGone = undefined;
      if (
        this.viewing.get()?.participantId === this.admission.participantId &&
        !this.media.state.get().screen
      )
        this.stopViewing();
    }, 400);
  };
  /** Что сейчас занимает сцену: интеграция комнаты или свой открытый каталог кинозала. */
  stageOccupant(): StageOccupant | null {
    const catalog = this.cinema.get();
    return stageOccupant(this.snapshot.get(), !!catalog && knownProvider(catalog));
  }
  /**
   * Уйти из интеграции к участникам (R121) — у себя: интеграция идёт для всех, фильм звучит дальше.
   * Сцена свободна — уходить не от чего.
   */
  leaveStage() {
    const occupant = this.stageOccupant();
    if (occupant) this.stageAway.set(occupant.kind);
  }
  /** Вернуться в интеграцию (чёлка, «Открыть на сцене»): чужой экран закрывается, закрепление остаётся. */
  returnToStage() {
    this.stageAway.set(null);
    if (this.viewing.get()) this.closeViewing();
  }
  /** Сцена сменилась — уход помнится, только пока на ней та же интеграция (`awayAfter`). */
  private settleStage() {
    const after = this.stageOccupant();
    this.stageAway.set(awayAfter(this.stageAway.get(), this.stageBefore, after));
    // Новый фильм открывается у всех (R150, Р-42): и у того, кто смотрел чужой показ, — кроме того,
    // кто сам сейчас показывает экран (он на сцене, его показ смотрят другие). Чужой показ остаётся
    // доступен чёлкой и плиткой.
    if (newFilm(this.stageBefore, after) && this.viewing.get() && !this.media.state.get().screen)
      this.closeViewing();
    this.stageBefore = after;
  }
  screenPlaying(screenId: string) {
    const viewing = this.viewing.get();
    if (this.played.has(screenId) || viewing?.screenId !== screenId) return;
    // Свой показ ядру не «играет»: «первый зритель» — это другой человек (R183).
    if (viewing.participantId === this.admission.participantId) return;
    this.played.add(screenId);
    this.viewChange = this.viewChange
      .catch(() => {})
      .then(async () => {
        if (this.disposed || this.viewing.get()?.screenId !== screenId) return;
        await this.command('view.playing', undefined, screenId);
      })
      .catch(() => this.played.delete(screenId));
  }
  /**
   * Закрепить камеру — свою или чужую (R83): у себя, крупной плиткой над лентой остальных, как в
   * Discord. Комната об этом не знает. Чужой экран, открытый во всю сцену, закрывается: сцена одна.
   */
  pinCamera(participantId: string) {
    this.returnToConversation();
    this.noteReadyScreens();
    this.pinnedCamera.set(participantId);
    // Закрепить при занятой сцене — значит смотреть людей: закреплённый крупно бывает только в их виде (R121).
    this.stageAway.set(this.stageOccupant()?.kind ?? null);
  }
  /** Открепить — вернуть сетку (или «Говорящего»), не трогая ничего другого. */
  unpinCamera() {
    this.pinnedCamera.set(null);
  }
  /**
   * Открыть или закрыть каталог кинотеатра. Чужую демонстрацию он закрывает: сцена одна, и
   * «я листаю каталог поверх чужого экрана» — это не два дела сразу, а потерянный экран.
   */
  openCinema(provider: WatchProvider | null, at?: CinemaAt) {
    if (provider) this.returnToConversation();
    // Страница — раньше площадки: сцена, которую откроет смена площадки, должна увидеть её сразу.
    this.cinemaAt.set(provider && at ? at : null);
    this.cinema.set(provider);
    // Каталог открывают, чтобы его видеть: ушедший к участникам возвращается в кинозал (R121).
    if (provider) this.stageAway.set(null);
    this.settleStage();
    // Закрыл свой каталог — сцена свободна: ждавший показ встаёт крупно сразу, а не со следующим снимком (R183).
    if (!provider) this.settlePresentation();
  }
  /** Бот музыки во встрече и я на связи — лента идёт; иначе молчит, а плеер с устройства гаснет. */
  private setMusicPresent(present: boolean) {
    const changed = present !== this.musicPresent;
    // Сперва — своё: остановка ленты сбрасывает её неудачи (`failed`), и подписчик уже должен знать, что
    // музыки у меня нет, — иначе плееру на миг ушло бы прежнее состояние как живое.
    this.musicPresent = present;
    this.music.setPresent(present);
    if (changed) this.syncMusic();
  }
  /**
   * Состояние музыки — медиа. Музыки у меня нет (бот ушёл, я не на связи) — `undefined`: плеер гаснет сразу,
   * последнее состояние ленты ему уже не указ. Лента не отвечает — плеер узнаёт с первой неудачи (`failed`), а
   * не через 15 с (`alive`): у плеера свой срок тишины, и два подряд дали бы полминуты музыки вслепую.
   */
  private syncMusic = () => {
    if (this.disposed || this.ended.get() || this.musicStopped) return;
    this.media.applyMusic(
      this.musicPresent ? this.music.state.get() : undefined,
      this.music.alive.get() && !this.music.failed.get(),
    );
  };
  /**
   * Конец встречи и разборка: лента молчит. Плеер гасит `media.dispose()` следом — первым делом и бота не
   * трогая; `applyMusic(undefined)` здесь вернул бы боту громкость и подписку за миг до отключения комнаты.
   * Остановка ленты сбрасывает её неудачи — плееру это уже не передаётся.
   */
  private stopMusic() {
    this.musicStopped = true;
    this.music.dispose();
  }
  /**
   * Что о своей камере ядро **приняло** и в каком поколении участника: то же второй раз не шлётся. Пишется только
   * после ответа ядра — потерянная команда иначе считалась бы сказанной, и пометка у зрителей висела бы навсегда.
   */
  private cameraHoldTold: { hold: 'link' | 'device' | null; generation: number } = {
    hold: null,
    generation: 0,
  };
  /**
   * Ядро хоть раз приняло `camera.hold`. Только тогда снимок без пометки — повод сказать снова: старое ядро поля не
   * знает, и сверка со снимком дала бы повтор на каждом снимке.
   */
  private cameraHoldKnown = false;
  /** Команда в пути: следующая — только после ответа на неё, иначе опоздавшая прежняя легла бы поверх новой. */
  private cameraHoldSending = false;
  /** Отложенный повтор: после отказа (`retry`, пауза растёт) или после расхождения со снимком (`resync`). */
  private cameraHoldTimer?: { kind: 'retry' | 'resync'; id: ReturnType<typeof setTimeout> };
  private cameraHoldBackoff = 0;
  /** Сколько раз подряд снимок расходился с принятой пометкой: пауза перед новой сверкой растёт вдвое. */
  private cameraHoldDrifts = 0;
  /**
   * Сказать ядру, почему своя камера не отдаёт кадры (`MediaSession.cameraHold`, К4), — на каждую смену и после
   * каждого снимка. Пометка у ядра живёт в одном поколении участника: после переподключения действующая говорится
   * заново, снятая — нет (ядро её и так уже не показывает).
   *
   * Надёжность (ревью волны 20.12.2026): команды идут по одной — пока прежняя в пути (сокет ждёт 2,5 с и повторяет
   * запросом), новая ждёт, а после ответа уходит последнее слово; отказ — повтор с растущей паузой; ядро приняло, а
   * снимок того же поколения показывает другое — через паузу сказать снова. Ядро без команды её отвергнет —
   * причины у зрителей просто не будет, а повторы пойдут не чаще раза в минуту и только пока камера стоит.
   *
   * Встреча для меня кончилась — говорить некому и не о чем. Снимок с концом приходит раньше самого конца
   * (`accept`), и меня в нём нет: поколение выглядело сменившимся, а команда уходила в закрытую дверь и повторялась.
   */
  private tellCameraHold = (resync = false) => {
    if (this.disposed || this.ended.get() || this.cameraHoldSending) return;
    if (this.endsForMe(this.snapshot.get())) return;
    const timer = this.cameraHoldTimer;
    // Ждём повтора после отказа — раньше срока не шлём ничего.
    if (timer?.kind === 'retry' && !resync) return;
    const hold = this.media.cameraHold.get();
    const self = this.snapshot.get().participants.find((p) => p.id === this.admission.participantId);
    const generation = self?.generation ?? 0;
    const told = this.cameraHoldTold;
    const changed = hold !== told.hold || (hold !== null && generation !== told.generation);
    // Ядро сказанное приняло, а снимок того же поколения показывает другое: ответ лёг не в том порядке или пропал.
    const drifted =
      !changed &&
      this.cameraHoldKnown &&
      self?.status === 'CONNECTED' &&
      generation === told.generation &&
      (self.cameraHold ?? null) !== hold;
    if (!changed && !drifted) {
      if (timer) clearTimeout(timer.id);
      this.cameraHoldTimer = undefined;
      this.cameraHoldDrifts = 0;
      return;
    }
    if (!changed && !resync) {
      // Снимок мог просто отстать: посмотреть ещё раз через паузу; расходится снова и снова — реже.
      if (!timer)
        this.scheduleCameraHold(
          'resync',
          Math.min(CAMERA_HOLD_RETRY_MAX_MS, CAMERA_HOLD_RESYNC_MS * 2 ** this.cameraHoldDrifts),
        );
      return;
    }
    if (!changed) this.cameraHoldDrifts++;
    if (timer) clearTimeout(timer.id);
    this.cameraHoldTimer = undefined;
    this.cameraHoldSending = true;
    this.command('camera.hold', hold ?? '')
      .then(
        () => {
          this.cameraHoldTold = { hold, generation };
          this.cameraHoldKnown = true;
          this.cameraHoldBackoff = 0;
        },
        () => {
          this.cameraHoldBackoff = Math.min(
            CAMERA_HOLD_RETRY_MAX_MS,
            this.cameraHoldBackoff ? this.cameraHoldBackoff * 2 : CAMERA_HOLD_RETRY_MS,
          );
          this.scheduleCameraHold('retry', this.cameraHoldBackoff);
        },
      )
      .finally(() => {
        this.cameraHoldSending = false;
        // Пока команда шла, слово могло смениться: сказать последнее.
        if (!this.cameraHoldTimer) this.tellCameraHold();
      });
  };
  private scheduleCameraHold(kind: 'retry' | 'resync', ms: number) {
    if (this.disposed) return;
    const id = setTimeout(() => {
      this.cameraHoldTimer = undefined;
      this.tellCameraHold(true);
    }, ms);
    this.cameraHoldTimer = { kind, id };
  }
  private tellDeafened = () => {
    if (this.disposed) return;
    void this.command('self.deafen', String(this.media.deafened.get())).catch(() => {
      /* Ядро без R156 команды не знает — наушники просто не видны остальным. */
    });
  };
  /**
   * В «недавние» этого устройства — свежий снимок и приглашение. Встреча беседы туда не пишется: недавние — по
   * профилю устройства, а вернуться в неё можно только через службу Telegram ({@link TelegramMeeting}).
   */
  private remember() {
    if (this.telegram) return;
    rememberMeeting({ ...this.admission, snapshot: this.snapshot.get(), inviteUrl: this.invite.get() });
  }
  async leave() {
    this.remember();
    this.end(
      t(($) => $.meeting.end.left),
      true,
    );
    if (!this.surrendered)
      await this.api.command({ commandId: crypto.randomUUID(), type: 'leave' }).catch(() => {});
    // Closing the application with a meeting open should sound like leaving first and closing
    // second. The host waits for this call to return before it takes the window down.
    await this.sounds.settled();
  }
  /**
   * Окно уже идёт, а снимок с концом встречи ещё в пути (R194): страница работ откроется поверх
   * встречи, и живых микрофона и камеры за ней остаться не должно.
   */
  private closeForMaintenance = () => {
    if (this.disposed || this.ended.get() || !maintenance.get()) return;
    this.end(t(($) => $.meeting.end.maintenance));
    noteMeetingEnded();
  };
  /** `own` — человек вышел сам; любой другой конец — повод спросить, не технические ли это работы. */
  private end(reason: string, own = false) {
    if (this.disposed || (this.ended.get() && !this.snapshot.get().closedAt)) return;
    const first = !this.ended.get();
    const snapshot = this.snapshot.get();
    const byMaintenance = snapshot.endReason === 'maintenance';
    if (first)
      noteLeave(
        own ? 'user' : snapshot.closedAt || byMaintenance ? 'ended' : 'removed',
        (performance.now() - this.openedAt) / 1000,
      );
    this.stopViews();
    if (byMaintenance) reason = t(($) => $.meeting.end.maintenance);
    else if (snapshot.closedAt) reason = t(($) => $.meeting.end.closed);
    sessionStorage.setItem(`cord:ended:${this.admission.roomId}`, this.admission.participantId);
    this.cinemaAt.set(null);
    this.cinema.set(null);
    this.cue('self-leave');
    this.sounds.dispose();
    this.notifier.dispose();
    this.report();
    this.stopMusic();
    this.media.dispose();
    this.ended.set(reason);
    clearInterval(this.syncTimer);
    void this.uploader.pause();
    // Каждый повтор закрытого снимка и старая запись о конце не должны снова открывать страницу работ (ревью R194): доверие на
    // десять минут — только свежему, первому концу этой встречи.
    const recent = !!snapshot.closedAt && Date.now() - new Date(snapshot.closedAt).getTime() < 600_000;
    // Снимок с причиной мог не успеть: несохранённая комната уходит быстро, и тогда ответят возможности.
    if (byMaintenance && first && recent) noteMeetingEnded();
    else if (!own) wakeMaintenanceWatch();
  }
  private observeViews = () => {
    if (!this.views || this.ended.get()) return;
    const connected = this.media.state.get().status === 'connected';
    this.views.tick(
      connected ? activeIntegrations(this.snapshot.get()) : [],
      document.visibilityState === 'visible',
      performance.now(),
    );
    this.viewTicks += 1;
    if (this.viewTicks % 6 === 0) this.views.flush();
  };
  private stopViews() {
    clearInterval(this.viewTimer);
    this.viewTimer = undefined;
    this.views?.flush();
    this.views = undefined;
  }
  /**
   * Итог звонка — владельцу сервера, один раз: при конце встречи, уходе со страницы или закрытии вкладки
   * (`pagehide`). Короткий заход итога не даёт (`CallQuality.summary`).
   */
  private report = () => {
    if (this.reported) return;
    const summary = this.media.callReport();
    if (!summary) return;
    this.reported = true;
    // Сессия аналитики — чтобы служба нашла платформу этого входа (М1); нет её — итог уходит без поля.
    const sid = sessionId();
    void this.api.clientReport(sid ? { ...summary, sid } : summary).catch(() => {});
  };
  dispose() {
    this.report();
    if (!this.disposed) meetingEnded();
    this.disposed = true;
    this.sealed?.dispose();
    clearInterval(this.syncTimer);
    if (this.cameraHoldTimer) clearTimeout(this.cameraHoldTimer.id);
    this.stopViews();
    clearTimeout(this.ownScreenGone);
    window.removeEventListener('online', this.refreshOnReturn);
    window.removeEventListener('pagehide', this.report);
    document.removeEventListener('visibilitychange', this.refreshOnReturn);
    this.control.dispose();
    this.sounds.dispose();
    this.notifier.dispose();
    this.stopMusic();
    this.media.dispose();
    this.subscriptions.forEach((fn) => fn());
    void this.uploader.pause();
  }
}
