import type { Admission } from '../api/types';
import { t } from '../i18n';
import { FriendlyError } from './failure';
import { markAccountEntry, markAccountPass, readTarget } from './account-entries';
import type { EnterTarget } from './telegram-account';

/**
 * Какая встреча идёт в соседней вкладке этого браузера (T52, П13).
 *
 * У зрителя активна одна встреча. Решает это ядро — по профилю устройства, при входе (пакет WP1,
 * `409 ALREADY_IN_MEETING`), — а браузеру здесь нужно другое: показать на главной, что встреча
 * уже идёт («вы здесь») и вернуться в неё одним нажатием. Вкладки одного браузера делят профиль,
 * поэтому знают друг о друге через `BroadcastChannel` того же источника — без сервера и без опроса.
 *
 * Разговор такой. Вкладка со встречей объявляет её (`here`) и отвечает на вопрос «кто во встрече»
 * (`who`); уходя — прощается (`gone`). Вкладка, которая хочет вернуться во встречу, просит её
 * передать (`handover`): вкладка со встречей отдаёт свой допуск (`handed`), закрывает у себя
 * разговор **без выхода** из встречи, и встреча продолжается там, где попросили, — тем же
 * участником, как после перезагрузки страницы. Переносить разговор, а не «переключать фокус»,
 * приходится потому, что браузер не даёт одной вкладке вывести вперёд другую.
 *
 * Вкладка, которая упала, не прощается. Поэтому список не копится, а переспрашивается: при
 * каждом `refresh()` прежние записи живут, только если их вкладка ответила снова.
 *
 * Уход в bfcache — не конец встречи (E12): телефонный браузер прячет страницу туда при переходе
 * назад или при нехватке памяти и возвращает её как была. Такая вкладка прощается (`gone`), но не
 * закрывает канал насовсем, а по `pageshow` объявляется снова; окончательно — только без `persisted`.
 */
export interface ActiveMeeting {
  tab: string;
  roomId: string;
  title: string;
  code: string;
}

type Message =
  | { type: 'who'; from: string }
  | { type: 'here'; meeting: ActiveMeeting }
  | { type: 'gone'; tab: string }
  | { type: 'handover'; from: string; to: string; roomId: string }
  /**
   * `account` — с какой целью вкладка вошла во встречу из аккаунта Telegram (шаг 6): встреча переезжает вместе с ней,
   * иначе здесь её пропуск лёг бы в «Недавние» устройства, а встреча беседы потеряла бы дорогу назад через службу.
   * `accountPass` — пропуск аккаунта, хотя цель входа там уже стёрта («Выйти»): в «Недавние» его не писать и здесь.
   */
  | {
      type: 'handed';
      to: string;
      roomId: string;
      admission: Admission;
      account?: EnterTarget;
      accountPass?: boolean;
    };

export interface Channel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  close(): void;
}

const NAME = 'cord:active-meeting';
/** Столько ждём ответа соседей, прежде чем забыть молчащих. */
export const ANSWER_MS = 400;
/** Столько ждём, пока вкладка со встречей отдаст её. */
export const HANDOVER_MS = 3000;

let makeChannel: () => Channel | null = () =>
  typeof BroadcastChannel === 'function' ? new BroadcastChannel(NAME) : null;
/** Для тестов: свой канал вместо `BroadcastChannel`. */
export function setChannelFactory(factory: () => Channel | null) {
  makeChannel = factory;
}

/** Эта вкладка. Новое имя на каждую загрузку страницы. */
export const thisTab =
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

const isMessage = (data: unknown): data is Message =>
  !!data && typeof data === 'object' && typeof (data as { type?: unknown }).type === 'string';

/**
 * Объявить встречу этой вкладки. `admission` спрашивается в момент передачи — у живой встречи он
 * свой на каждый переподключённый вход; `onHandedOver` закрывает разговор здесь, не выходя из него.
 */
export function announceMeeting(
  info: Omit<ActiveMeeting, 'tab'>,
  handover: {
    admission: () => Admission;
    /** Цель входа из аккаунта Telegram (шаг 6); нет или `null` — вошли не из аккаунта или уже вышли из него. */
    account?: () => EnterTarget | null;
    /** Пропуск встречи — аккаунта (шаг 6), есть ли ещё цель входа или нет. */
    accountPass?: () => boolean;
    onHandedOver: () => void;
  },
  /** Имя вкладки — своё только в тестах, где «соседняя вкладка» живёт в том же процессе. */
  tab = thisTab,
) {
  let channel = makeChannel();
  let current: ActiveMeeting = { ...info, tab };
  let stopped = false;
  let parked = false;
  const say = (message: Message) => channel?.postMessage(message);
  const listener = (event: MessageEvent) => {
    const message = event.data;
    if (stopped || !isMessage(message)) return;
    if (message.type === 'who' && message.from !== tab) say({ type: 'here', meeting: current });
    if (message.type === 'handover' && message.to === tab && message.roomId === current.roomId) {
      const account = handover.account?.() ?? null;
      const accountPass = handover.accountPass?.() === true;
      say({
        type: 'handed',
        to: message.from,
        roomId: current.roomId,
        admission: handover.admission(),
        ...(account ? { account } : {}),
        ...(accountPass ? { accountPass } : {}),
      });
      stop();
      handover.onHandedOver();
    }
  };
  const close = () => {
    say({ type: 'gone', tab });
    channel?.removeEventListener('message', listener);
    channel?.close();
    channel = null;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (!parked) close();
    window.removeEventListener('pagehide', hide);
    window.removeEventListener('pageshow', show);
  };
  const hide = (event: Event) => {
    if (stopped || parked) return;
    if (!(event as PageTransitionEvent).persisted) {
      stop();
      return;
    }
    parked = true;
    close();
  };
  const show = (event: Event) => {
    if (stopped || !parked || !(event as PageTransitionEvent).persisted) return;
    parked = false;
    channel = makeChannel();
    channel?.addEventListener('message', listener);
    say({ type: 'here', meeting: current });
  };
  channel?.addEventListener('message', listener);
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', show);
  say({ type: 'here', meeting: current });
  return {
    update(next: Omit<ActiveMeeting, 'tab'>) {
      if (stopped) return;
      current = { ...next, tab };
      // Из bfcache объявится по `pageshow` — уже с новым названием.
      if (!parked) say({ type: 'here', meeting: current });
    },
    stop,
  };
}

/**
 * Следить за встречами соседних вкладок. Слушатель получает весь список при каждом изменении;
 * `refresh()` переспрашивает и забывает тех, кто не ответил за {@link ANSWER_MS}.
 */
export function watchActiveMeetings(listener: (meetings: ActiveMeeting[]) => void) {
  const channel = makeChannel();
  const known = new Map<string, ActiveMeeting>();
  let confirmed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const publish = () => listener([...known.values()]);
  const onMessage = (event: MessageEvent) => {
    const message = event.data;
    if (closed || !isMessage(message)) return;
    if (message.type === 'here' && message.meeting.tab !== thisTab) {
      known.set(message.meeting.tab, message.meeting);
      confirmed.add(message.meeting.tab);
      publish();
    }
    if (message.type === 'gone' && known.delete(message.tab)) publish();
  };
  const refresh = () => {
    if (closed || !channel) return;
    confirmed = new Set();
    channel.postMessage({ type: 'who', from: thisTab } satisfies Message);
    clearTimeout(timer);
    timer = setTimeout(() => {
      let changed = false;
      for (const tab of known.keys()) if (!confirmed.has(tab)) changed = known.delete(tab) || changed;
      if (changed) publish();
    }, ANSWER_MS);
  };
  channel?.addEventListener('message', onMessage);
  refresh();
  return {
    refresh,
    close() {
      closed = true;
      clearTimeout(timer);
      channel?.removeEventListener('message', onMessage);
      channel?.close();
    },
  };
}

/**
 * Вкладка этого браузера, где идёт встреча `roomId`, — или `null`, если за {@link ANSWER_MS} никто не
 * ответил. Нужна окну «Вы уже во встрече…» (WP1): ядро назвало встречу, и «Перейти туда» сначала
 * ищет её здесь, в соседней вкладке.
 */
export function findActiveMeeting(roomId: string, waitMs = ANSWER_MS): Promise<ActiveMeeting | null> {
  return new Promise((resolve) => {
    let done = false;
    let watcher: ReturnType<typeof watchActiveMeetings> | undefined;
    const finish = (found: ActiveMeeting | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher?.close();
      resolve(found);
    };
    const timer = setTimeout(() => finish(null), waitMs);
    watcher = watchActiveMeetings((list) => {
      const found = list.find((meeting) => meeting.roomId === roomId);
      if (found) finish(found);
    });
    // Соседи могли ответить ещё до того, как наблюдатель вернулся, — тогда закрыть его здесь.
    if (done) watcher.close();
  });
}

/**
 * Попросить вкладку со встречей отдать её сюда. Ответ — допуск, с которым можно войти; встречу, открытую там из
 * аккаунта Telegram, эта вкладка тоже помнит открытой из аккаунта (`core/account-entries.ts`).
 */
export function requestHandover(meeting: ActiveMeeting, waitMs = HANDOVER_MS): Promise<Admission> {
  const channel = makeChannel();
  if (!channel) return Promise.reject(new FriendlyError(t(($) => $.meeting.handover.unsupported)));
  return new Promise<Admission>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      channel.removeEventListener('message', onMessage);
      channel.close();
    };
    const onMessage = (event: MessageEvent) => {
      const message = event.data;
      if (!isMessage(message) || message.type !== 'handed') return;
      if (message.to !== thisTab || message.roomId !== meeting.roomId) return;
      finish();
      // Встреча снова в этой вкладке: отметка о прежнем конце (`Meeting.end`) — её же копия забрала встречу или человек
      // вышел раньше — остановила бы возвращение на экране входа, а соседняя вкладка место уже отпустила (Р-186).
      sessionStorage.removeItem(`cord:ended:${message.roomId}`);
      const account = readTarget(message.account);
      if (account) markAccountEntry(message.roomId, account);
      else if (message.accountPass === true) markAccountPass(message.roomId);
      resolve(message.admission);
    };
    const timer = setTimeout(() => {
      finish();
      reject(new FriendlyError(t(($) => $.meeting.handover.noAnswer)));
    }, waitMs);
    channel.addEventListener('message', onMessage);
    channel.postMessage({
      type: 'handover',
      from: thisTab,
      to: meeting.tab,
      roomId: meeting.roomId,
    } satisfies Message);
  });
}
