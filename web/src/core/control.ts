import { ApiError, type RoomApi } from '../api/client';
import type { Ack, Command, RoomEvent, Snapshot } from '../api/types';
import { errorText } from '../i18n';
import type { E2eePacket, SendOptions } from './e2ee-wire';
import { Store } from './store';

type Packet =
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'event'; event: RoomEvent }
  | { type: 'authenticated'; liveAfter?: number }
  | { type: 'pong'; requestId?: string }
  | { type: 'ack'; ack: Ack }
  | { type: 'preview'; participantId: string; image: string }
  | { type: 'e2ee'; kind?: unknown; from?: unknown; data?: unknown; box?: unknown }
  /** `commandId` и `status` — у отказа команде; прежнее ядро их не шлёт. */
  | { type: 'error'; message: string; code: string; commandId?: string; status?: number };

/** Сколько ждать pong после знака сети, прежде чем счесть открытый сокет мёртвым. */
export const PROBE_MS = 3000;
/**
 * Возвращение после обрыва, `SLOW` и всего прочего, мс; последняя ступень повторяется. Первая — сразу: соединение,
 * которое жило, возвращается без паузы.
 */
export const RETRY_MS = [0, 500, 1000, 2000, 3000];
/**
 * Возвращение после отказа по правилу (код {@link REFUSED}), мс; последняя ступень повторяется. Нулевой ступени нет:
 * ядро закрыло сокет намеренно, и вернуться в ту же секунду значило бы получить тот же отказ — и отнимать место у
 * соседей по адресу и у других вкладок того же участника.
 */
export const REFUSED_RETRY_MS = [2000, 5000, 15000, 30000];
/** Столько соединение живёт после входа, чтобы считаться состоявшимся, — если к тому же принесло пакет. */
export const SETTLED_MS = 5000;
/**
 * Столько соединение живёт после входа, чтобы забылись прежние отказы. Одного входа мало: лишним у участника ядро
 * считает самый старый сокет, давно вошедший, и прощение по входу вернуло бы его тут же.
 */
export const REFUSED_SETTLED_MS = 60000;
/** Молчание соединения, которое уже приносило пакеты: дольше этого, да ещё с вопросом без ответа, — оно мёртвое. */
export const SILENCE_MS = 15000;
/**
 * Молчание до первого пакета после входа. Первым идёт снимок встречи, и по медленному каналу он едет десятки секунд:
 * pong стоит в очереди за ним, и прежние пятнадцать секунд рвали вход, который вот-вот удался бы, — и он начинался
 * с начала. На всей дороге от ядра этот срок — самый короткий, он и решает, удастся ли вход; шифрованной встрече первым
 * приходит больше, и включать её с прежним сроком нельзя. Не укорачивать.
 */
export const FIRST_SYNC_MS = 45000;
/**
 * Самый длинный кадр команды, знаков: входящий кадр ядро принимает до 8192, остальное — запас. Меряется вся строка
 * кадра, а не команда в ней.
 */
export const FRAME_MAX = 8000;
/**
 * Код закрытия, которым ядро отказывает по правилу: предел адреса, лишний сокет участника, отозванный пропуск. Считается
 * только пришедший на сокет, которого страница ещё не оставила.
 */
const REFUSED = 1008;
/** Сколько команда ждёт ответа сокета; дальше её везёт запрос — если ей вообще есть дорога мимо сокета. */
const ANSWER_MS = 2500;
/**
 * Ошибки сокета, после которых соединяться снова незачем: пропуск отозван (`FORBIDDEN`), история ушла
 * (`HISTORY_EXPIRED`), во встречу беседы Telegram человек больше не сидит (`TELEGRAM_ONLY`, шаг 3.1 — ядро и закроет
 * сокет следом). Канал закрывается насовсем и говорит встрече код: что сказать человеку, решает она.
 *
 * Только у отказа самому сокету. С номером команды те же коды говорят об этой команде и ни о чём больше (Р-198):
 * запретить могут одно действие — например, карту, которой в руке уже нет.
 */
const REVOKED = ['FORBIDDEN', 'HISTORY_EXPIRED', 'TELEGRAM_ONLY'];

export class ControlChannel {
  /** Кадр превью чужого показа (R07): ставит встреча, иначе кадры просто пропускаются. */
  onPreview?: (participantId: string, image: string) => void;
  /**
   * Ядро впустило, а первого пакета нет дольше {@link SILENCE_MS}: снимок ещё едет по медленному каналу. Сокет ждёт
   * дальше, а встреча тем временем читает снимок сама. Один раз на соединение.
   */
  onSlowSync?: () => void;
  /** Сообщение шифрования от участника (Р-192): мимо номеров событий, как превью; содержимого канал не читает. */
  onE2ee: ((packet: E2eePacket) => void) | null = null;
  /** Сокет принёс снимок вместо событий: часть их могла пройти мимо. Зовётся сразу после самого снимка. */
  onGap: (() => void) | null = null;
  readonly state = new Store<'connecting' | 'connected' | 'recovering' | 'closed'>('connecting');
  readonly ping = new Store<number | null>(null);
  private pingRequest?: { id: string; at: number };
  private liveAfter = Infinity;
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private handshake?: ReturnType<typeof setTimeout>;
  private disposed = false;
  /** Попыток подряд после обрывов ({@link RETRY_MS}); обнуляет только состоявшееся соединение. */
  private attempt = 0;
  /** Отказов по правилу ({@link REFUSED_RETRY_MS}) с тех пор, как соединение в последний раз прожило минуту. */
  private refusals = 0;
  /** Когда пришёл последний пакет — любой: это и есть признак жизни соединения. */
  private lastHeard = Date.now();
  /** Когда ушёл последний ping: скрытая страница спрашивает реже. */
  private lastAsked = 0;
  /** Сколько раз страница просыпалась, пока ждёт ответа на этот ping. */
  private woken = 0;
  private sequence = -1;
  private pending = new Map<string, { ack(ack: Ack): void; refuse(error: ApiError): void }>();
  constructor(
    private api: RoomApi,
    private onSnapshot: (snapshot: Snapshot) => void,
    private onEvent: (event: RoomEvent, live: boolean) => void,
    private onRevoked: (code: string) => void,
    /** Разброс ступеней возвращения; в тестах — свой. */
    private random: () => number = Math.random,
  ) {}
  start() {
    window.addEventListener('online', this.network);
    this.connect();
  }
  /** До какого момента открытый сокет обязан ответить на pong после знака сети, иначе он мёртв. */
  private probeDeadline = 0;
  /** Кончить нынешнее соединение; если оно уже кончено — ничего. */
  private over?: (code?: number) => void;
  private network = () => {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.probe();
      return;
    }
    if (this.socket?.readyState !== WebSocket.CONNECTING) {
      // Ядро уже закрывает сокет, а `close` ещё не пришёл: соединение кончается здесь, иначе его вопрос без ответа
      // достался бы новому.
      this.over?.();
      clearTimeout(this.timer);
      this.connect();
    }
  };
  /**
   * Сеть сменилась, а сокет «открыт»: открытый — не значит живой.
   *
   * После смены адреса (VPN включили или выключили) TCP-соединение под сокетом мертво, но
   * браузер узнаёт об этом только по своему таймауту, а мы — по молчанию через пятнадцать
   * секунд. Поэтому по знаку сети уходит немедленный ping, и на pong даётся три секунды
   * (`PROBE_MS`): нет ответа — страница оставляет сокет тут же, не дожидаясь, пока браузер его закроет,
   * и возвращается обычной лестницей — после состоявшегося соединения без паузы.
   */
  private probe() {
    if (this.probeDeadline) return;
    this.probeDeadline = Date.now() + PROBE_MS;
    this.pingRequest = undefined;
    this.measurePing();
  }
  private connect = () => {
    if (this.disposed) return;
    const socket = new WebSocket(
      `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/v1/events`,
    );
    this.socket = socket;
    /** Когда ядро впустило это соединение; `0` — ещё не впустило. */
    let entered = 0;
    /** Первые пакеты дошли: снимок, событие или pong — дальше молчание короткое ({@link SILENCE_MS}). */
    let synced = false;
    /** О медленном входе встреча уже знает ({@link onSlowSync}). */
    let slow = false;
    /**
     * Соединение кончилось: плашка, снимок — запросами, новая попытка по лестнице. Дальше этот сокет странице не указ:
     * ни пакет, ни закрытие с любым кодом от него ничего не меняют. Его вопрос и срок пробы кончаются вместе с ним —
     * новое соединение начинает с чистого листа.
     */
    const over = (this.over = (code?: number) => {
      if (this.disposed || this.socket !== socket) return;
      this.socket = undefined;
      clearInterval(this.heartbeat);
      clearTimeout(this.handshake);
      this.ping.set(null);
      this.pingRequest = undefined;
      this.probeDeadline = 0;
      this.state.set('recovering');
      this.timer = setTimeout(this.connect, this.pause(code, entered ? Date.now() - entered : 0, synced));
    });
    /**
     * Соединение кончает сама страница: сокет мёртв, пропустил событие, прислал непонятное, сорвался. Какой бы ни была
     * причина, другая сторона может молчать, и `close` браузер отдаст лишь по своему сроку ожидания, — поэтому сокет
     * оставлен сразу, а закрыть его браузер успеет без нас (Р-186). Иначе сокет закрывает только {@link dispose}.
     */
    const abandon = () => {
      over();
      socket.close();
    };
    clearTimeout(this.handshake);
    this.handshake = setTimeout(abandon, 5000);
    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          type: 'auth',
          roomId: this.api.admission.roomId,
          credential: this.api.credential,
          after: this.sequence,
        }),
      );
      this.lastHeard = Date.now();
    };
    socket.onmessage = (message) => {
      if (this.socket !== socket || this.disposed) return;
      try {
        const packet = JSON.parse(String(message.data)) as Packet;
        this.lastHeard = Date.now();
        if (packet.type === 'snapshot' || packet.type === 'event' || packet.type === 'pong') synced = true;
        switch (packet.type) {
          case 'authenticated':
            this.liveAfter = packet.liveAfter ?? Infinity;
            clearTimeout(this.handshake);
            entered = Date.now();
            this.state.set('connected');
            clearInterval(this.heartbeat);
            this.heartbeat = setInterval(() => {
              const now = Date.now();
              // Приговор — только вопросу без ответа, и не раньше второй побудки: минута, которую проспали таймеры
              // скрытой вкладки, — не молчание сокета, а то, что пришло за неё, страница могла ещё не прочитать.
              const unanswered = !!this.pingRequest && ++this.woken > 1;
              const silent = now - this.lastHeard > (synced ? SILENCE_MS : FIRST_SYNC_MS);
              if (unanswered && (silent || (this.probeDeadline && now > this.probeDeadline))) {
                abandon();
                return;
              }
              if (!synced && !slow && now - entered > SILENCE_MS) {
                slow = true;
                this.onSlowSync?.();
              }
              if (!document.hidden || now - this.lastAsked > 5000) this.measurePing();
            }, 2000);
            this.measurePing();
            break;
          case 'pong':
            this.probeDeadline = 0;
            if (this.pingRequest && this.pingRequest.id === packet.requestId) {
              this.ping.set(Math.round(performance.now() - this.pingRequest.at));
            }
            this.pingRequest = undefined;
            break;
          case 'snapshot':
            this.sequence = packet.snapshot.sequence;
            this.onSnapshot(packet.snapshot);
            this.onGap?.();
            break;
          case 'event':
            if (packet.event.version !== 1) {
              this.sequence = -1;
              abandon();
              break;
            }
            if (packet.event.sequence <= this.sequence) break;
            if (packet.event.sequence !== this.sequence + 1) {
              this.sequence = -1;
              abandon();
              break;
            }
            this.sequence = packet.event.sequence;
            this.onEvent(packet.event, packet.event.sequence > this.liveAfter);
            break;
          case 'ack':
            this.pending.get(packet.ack.commandId)?.ack(packet.ack);
            break;
          case 'preview':
            // Кадр превью показа: не событие комнаты (без номера, без снимка) — просто картинка.
            this.onPreview?.(packet.participantId, packet.image);
            break;
          case 'e2ee': {
            // Не по форме — пропуск, а не обрыв: из-за чужого пакета встреча канала не теряет.
            const { kind, from, data, box = null } = packet;
            if (typeof kind !== 'string' || typeof from !== 'string' || typeof data !== 'string') break;
            if (box === null || typeof box === 'string') this.onE2ee?.({ kind, from, data, box });
            break;
          }
          case 'error':
            if (packet.commandId) {
              // Ядро назвало команду, которой отказало: запасной запрос через 2,5 с получил бы тот же отказ — и ещё раз
              // потратил бы предел частоты. Кончилась ли с нею встреча, скажет снимок: его перечитает тот, чья команда.
              const words = errorText(packet.code, packet.message);
              this.pending
                .get(packet.commandId)
                ?.refuse(new ApiError(packet.status ?? 400, packet.code, words));
            } else if (REVOKED.includes(packet.code)) {
              this.dispose();
              this.onRevoked(packet.code);
            }
            break;
        }
      } catch {
        this.sequence = -1;
        abandon();
      }
    };
    socket.onclose = (event) => over(event.code);
    socket.onerror = abandon;
  };
  /**
   * Сколько ждать до новой попытки (Р-186). Состоялось ли соединение, решается здесь, при закрытии: впускает ядро и
   * тот сокет, который тут же закроет, — счёт, обнулённый на входе, возвращал бы его без пауз и без конца. Лестниц
   * две, у каждой свой счёт; забывает о прошлом прожитый срок, а не код закрытия.
   *
   * @param code код закрытия; нет его — сокет оставила сама страница, и это обычный обрыв
   * @param lived сколько соединение прожило после входа, мс
   */
  private pause(code: number | undefined, lived: number, synced: boolean): number {
    if (synced && lived >= SETTLED_MS) this.attempt = 0;
    if (lived >= REFUSED_SETTLED_MS) this.refusals = 0;
    const [ladder, step] =
      code === REFUSED ? [REFUSED_RETRY_MS, this.refusals++] : [RETRY_MS, this.attempt++];
    // Разброс — чтобы встреча, у которой сокеты закрылись разом, разом и не возвращалась.
    return Math.round(ladder[Math.min(step, ladder.length - 1)]! * (0.8 + 0.4 * this.random()));
  }
  private measurePing() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (this.pingRequest) {
      if (performance.now() - this.pingRequest.at > 5000) this.ping.set(null);
      return;
    }
    this.lastAsked = Date.now();
    this.woken = 0;
    this.pingRequest = { id: crypto.randomUUID(), at: performance.now() };
    this.socket.send(JSON.stringify({ type: 'ping', requestId: this.pingRequest.id }));
  }
  /**
   * Команда ядру: сокетом, пока он отвечает, иначе запросом. Ответ на неё — «принята», и дорога ей безразлична.
   *
   * `socketOnly` — команде, на которую ответят через сокет же (Р-198): мимо него она не уходит, а сокета нет или он
   * промолчал — сбой связи.
   */
  async command(command: Command, { socketOnly = false }: SendOptions = {}): Promise<Ack> {
    const around = (): Promise<Ack> =>
      socketOnly ? Promise.reject(new Error('no answer from the socket')) : this.api.command(command);
    if (this.socket?.readyState !== WebSocket.OPEN || this.state.get() !== 'connected') return around();
    // Кадр длиннее предела ядро не принимает и закрывает сокет: команда дошла бы только повтором, а встреча на миг
    // потеряла бы канал (Р-186).
    const frame = JSON.stringify({ type: 'command', command });
    if (frame.length > FRAME_MAX) return around();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(command.commandId);
        around().then(resolve, reject);
      }, ANSWER_MS);
      const settled = () => {
        clearTimeout(timer);
        this.pending.delete(command.commandId);
      };
      this.pending.set(command.commandId, {
        ack(ack) {
          settled();
          resolve(ack);
        },
        refuse(error) {
          settled();
          reject(error);
        },
      });
      this.socket!.send(frame);
    });
  }
  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    clearTimeout(this.handshake);
    window.removeEventListener('online', this.network);
    this.socket?.close();
    this.state.set('closed');
  }
}
