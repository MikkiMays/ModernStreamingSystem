import { ApiError } from '../../api/client';
import type { Ack, Command } from '../../api/types';
import type { ChatWait, KeysLate, Unsent } from '../../core/chat-view';
import { FriendlyError } from '../../core/failure';
import type { Store } from '../../core/store';
import { t } from '../../i18n';
import type { Env, Sealed, SessionChat } from '../csk1/shell';
import type { Ms } from '../csk1/state';
import type { Field } from './chat-past';

/** Виды тела; незнакомые покажет новая страница. */
export const TEXT = 1;
export const FILE = 2;
/** Длиннее открытая встреча не принимает; длины текста в конверте ядро не видит, и предел держит страница. */
const TEXT_MAX = 4000;
/** Дольше обычной отправки: человеку пора знать, чего он ждёт. */
const WAIT_SHOWN_MS: Ms = 1500;
/** Дольше сообщение смены ключей не ждёт. */
const WAIT_MAX_MS: Ms = 30_000;

export interface SenderHost {
  chat: Pick<SessionChat, 'seal' | 'settle'>;
  env: Pick<Env, 'now' | 'timer'>;
  send(command: Command): Promise<Ack>;
  waiting: Store<ChatWait | null>;
  /** Поле ввода и слова под ним. */
  draft: Store<string>;
  unsent: Store<Unsent>;
}

/** Посланный текст, об исходе которого ядро не сказало: по конвертам узнаётся, что он принят. */
export interface Sent {
  text: string;
  envelopes: readonly string[];
  /** Человек стёр его из поля: тот же текст потом — другое сообщение. */
  dropped: boolean;
}

/** Сообщение и его попытки: конверт у каждой свой, а команда — одна, и принят будет только один из них. */
export interface Letter {
  readonly kind: number;
  readonly payload: Uint8Array;
  readonly commandId: string;
  /** Конверты и номера под ними: у прежней строки номера были другие, и здесь это нули. */
  readonly sent: Map<string, number>;
  /** Последний номер: следующей попытке — тот же, пока под следующим ничего не принято. */
  seq: number;
  /** Пришло от ядра — значит, принято, что бы ни стало с ответом. */
  landed: boolean;
  land: () => void;
  /** Принято, когда ответа уже не ждали. */
  readonly late: () => void;
}

/** Сообщение из поля ввода. */
interface Said extends Letter {
  text: string;
  dropped: boolean;
}

/**
 * Отправка в чат шифрованной встречи (Р-204), по одному. Конверт запечатывается заново к каждой попытке: за время, что
 * прежняя шла, кто-то мог уйти. Поэтому повтор узнаёт только ядро — по номеру команды.
 */
export class Sender {
  private turn: Promise<unknown> = Promise.resolve();
  /** Послано, а приняло ли ядро, неизвестно: набранное в поле и файл — каждому своё. */
  private unsure: Said | null;
  private readonly doubts = new Set<Letter>();
  /** Отправляемое сейчас — и набранное, что отправляли последним: слова под полем — о нём. */
  private sending: Letter | null = null;
  private latest: Said | null;
  /** Наибольший номер, который, может быть, уже у ядра: другому сообщению он не достанется. */
  private doubtful = 0;
  /** Прервать ожидание ключей. */
  private stop: ((why: Error) => void) | null = null;
  private closed = false;
  private readonly started: Promise<void>;
  /** Сеанс ключей поднялся. */
  start!: () => void;
  private readonly unsubscribe: () => void;

  /** `sent` — посланное прежней строкой: номер и команда у новой свои, а принятым оно может оказаться и теперь. */
  constructor(
    private readonly host: SenderHost,
    sent: Sent | null = null,
  ) {
    this.unsure = this.latest = sent && this.said(sent.text, sent);
    if (this.unsure) this.doubts.add(this.unsure);
    this.started = new Promise((resolve) => (this.start = resolve));
    this.unsubscribe = host.draft.subscribe(() => {
      if (host.draft.get().trim()) return;
      for (const one of [this.unsure, this.sending]) if (one && isSaid(one)) one.dropped = true;
    });
  }

  say(text: string): Promise<void> {
    return this.inTurn(() => this.field(text.trim()));
  }

  /** Сообщение не из поля ввода: поля и слов под ним оно не трогает. */
  letter(kind: number, payload: Uint8Array, late: () => void, sent: readonly string[] = []): Letter {
    const letter: Letter = {
      ...{ kind, payload, late, commandId: crypto.randomUUID(), seq: 0, landed: false, land: () => {} },
      sent: new Map(sent.map((envelope) => [envelope, 0])),
    };
    if (sent.length) this.doubts.add(letter);
    return letter;
  }

  /** Отправить его — в общей очереди и по общим правилам. Повтор — с тем же предметом. */
  post(letter: Letter, stop: AbortSignal): Promise<void> {
    return this.inTurn(() => this.deliver(letter, stop));
  }

  /** Это сообщение больше не повторят. */
  forget(letter: Letter): void {
    this.doubts.delete(letter);
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const mine = this.turn.then(work);
    this.turn = mine.catch(() => {});
    return mine;
  }

  /** Что с полем делать следующей строке: ждущее и посланное эта уже не отправит. */
  past(): Field {
    const { draft, unsent } = this.host;
    const { unsure } = this;
    const sending = this.sending && isSaid(this.sending) ? this.sending : null;
    // Пока отправляется другое, о прежнем под полем не сказано ничего.
    const sent = !sending || sending === unsure ? unsure : null;
    return {
      text: draft.get(),
      unsent: sending ? t(($) => $.failure.places.chat) : unsent.get(),
      sent: sent && { text: sent.text, envelopes: [...sent.sent.keys()], dropped: sent.dropped },
    };
  }

  unsay(): void {
    this.stop?.(new DOMException('not waiting for the keys', 'AbortError'));
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
    this.stop?.(new FriendlyError(t(($) => $.failure.places.chat)));
  }

  /**
   * Своё сообщение пришло от ядра: оно принято. Идёт ли ещё отправка или уже кончилась ошибкой, с ним покончено сейчас же:
   * слова о неудаче уходят, а с ними — и текст из поля, если это всё ещё он. Помнить о нём больше нечего: тот же текст
   * потом — новое сообщение.
   */
  arrived(envelope: string): void {
    const mine = [...this.doubts].find(({ sent }) => sent.has(envelope));
    if (!mine) return;
    mine.seq = mine.sent.get(envelope)!;
    if (this.sending === mine) {
      mine.landed = true;
      mine.land();
      return this.unsay();
    }
    mine.landed = true;
    this.stored(mine);
    mine.late();
  }

  /** Принято под этим номером; остальные номера того же сообщения уже не понадобятся. */
  private stored(mine: Letter): void {
    const { chat } = this.host;
    this.doubts.delete(mine);
    if (this.unsure === mine) this.unsure = null;
    chat.settle(mine.seq, 'stored');
    for (const seq of mine.sent.values()) if (seq !== mine.seq) chat.settle(seq, 'refused');
  }

  private said(text: string, { envelopes = [], dropped = false }: Partial<Sent> = {}): Said {
    const late = () => {
      const { draft, unsent } = this.host;
      if (this.latest === said) unsent.set('');
      if (!said.dropped && draft.get().trim() === said.text) draft.set('');
    };
    const letter = this.letter(TEXT, new TextEncoder().encode(text), late, envelopes);
    const said: Said = Object.assign(letter, { text, dropped });
    return said;
  }

  private async field(text: string): Promise<void> {
    if (!text) throw new FriendlyError(t(($) => $.errors.EMPTY_MESSAGE));
    if (text.length > TEXT_MAX) throw new FriendlyError(t(($) => $.errors.INVALID_REQUEST));
    // Текст исправлен или стёрт — это другое сообщение, а номер прежнего сгорает: ядро могло его и принять.
    const again = this.unsure?.text === text && !this.unsure.dropped ? this.unsure : null;
    const mine = again ?? this.said(text);
    this.latest = mine;
    await this.deliver(mine);
  }

  /** Решается, только когда сообщение принято: ответом ядра или тем, что оно пришло событием. */
  private async deliver(mine: Letter, stop?: AbortSignal): Promise<void> {
    stop?.throwIfAborted();
    const landed = new Promise<void>((resolve) => (mine.land = resolve));
    let giveUp = () => {};
    const given = new Promise<never>((_, reject) => {
      giveUp = () => {
        // Ушедшее не вернуть, но ждать его и повторять больше не будут.
        this.unsay();
        this.forget(mine);
        reject(new DOMException('the message is given up', 'AbortError'));
      };
    });
    stop?.addEventListener('abort', giveUp);
    this.sending = mine;
    try {
      await Promise.race([this.attempt(mine), landed, given]);
    } finally {
      stop?.removeEventListener('abort', giveUp);
      this.sending = null;
    }
    this.stored(mine);
  }

  private async attempt(mine: Letter): Promise<void> {
    const { chat, send } = this.host;
    const again = this.doubts.has(mine);
    // Другой конверт тому же сообщению — под тем же номером: принят будет только один из них.
    if (again) chat.settle(mine.seq, 'refused');
    const { envelope, seq } = await this.sealed(mine, again);
    if (mine.landed) return chat.settle(seq, 'refused');
    const numbers = [...mine.sent.values()];
    const former = mine.seq;
    mine.sent.set(envelope, seq);
    mine.seq = seq;
    if (isSaid(mine)) {
      if (this.unsure && this.unsure !== mine) this.forget(this.unsure);
      this.unsure = mine;
    }
    this.doubts.add(mine);
    this.doubtful = Math.max(this.doubtful, seq);
    try {
      await send({ commandId: mine.commandId, type: 'message.send', envelope });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'COMMAND_REUSED') {
        // У ядра уже есть конверт с этим номером команды: приняло прежний — и под его номером.
        if (numbers.includes(seq)) return;
        mine.seq = former;
        return this.free(seq);
      }
      // Отказ повтору о прежнем конверте не говорит ничего.
      if (!again && !mine.landed && refusal(error)) {
        this.forget(mine);
        if (this.unsure === mine) this.unsure = null;
        this.free(seq);
      }
      throw error;
    }
  }

  /** Под этим номером ядро точно ничего не приняло. */
  private free(seq: number): void {
    this.host.chat.settle(seq, 'refused');
    this.doubtful = Math.min(this.doubtful, seq - 1);
  }

  /** Запечатать ключом, которого не знает ушедший: старым — никогда, сколько бы ни пришлось ждать нового. */
  private async sealed({ kind, payload }: Letter, same: boolean): Promise<{ envelope: string; seq: number }> {
    const { chat, env, waiting } = this.host;
    if (this.closed) throw new FriendlyError(t(($) => $.failure.places.chat));
    const stopped = new Promise<never>((_, reject) => (this.stop = reject));
    stopped.catch(() => {});
    const began = env.now();
    // Пока сеанс не поднялся, ждут его первых ключей.
    let why: ChatWait = 'keys';
    let shown = false;
    const waits = (next: ChatWait) => {
      why = next;
      if (shown) waiting.set(why);
    };
    const timers = [
      env.timer(began + WAIT_SHOWN_MS, () => {
        shown = true;
        waiting.set(why);
      }),
      env.timer(began + WAIT_MAX_MS, () => {
        const late = new FriendlyError(t(($) => $.encryption.chat.changing));
        this.stop?.(Object.assign(late, { late: true as const }) satisfies KeysLate);
      }),
    ];
    try {
      await Promise.race([this.started, stopped]);
      for (;;) {
        const sealed = await this.unlessStopped(chat.seal(kind, payload, waits), stopped);
        if (sealed.ok) {
          if (same || sealed.seq > this.doubtful) return sealed;
        } else if (sealed.why !== 'hold') throw new FriendlyError(t(($) => $.failure.places.chat));
      }
    } finally {
      this.stop = null;
      for (const cancel of timers) cancel();
      // Сеанс о прежнем ещё скажет: его сообщение запечатают и тогда, когда ждать перестали.
      shown = false;
      waiting.set(null);
    }
  }

  /** Ждать перестали, а конверт всё же запечатан: никому он не нужен, и номер — назад. */
  private async unlessStopped(sealing: Promise<Sealed>, stopped: Promise<never>): Promise<Sealed> {
    try {
      return await Promise.race([sealing, stopped]);
    } catch (why) {
      void sealing.then((late) => late.ok && this.host.chat.settle(late.seq, 'refused'));
      throw why;
    }
  }
}

const isSaid = (letter: Letter): letter is Said => 'text' in letter;

/** Ядро ответило, и ответ — «нет». Свой сбой ядра или того, кто перед ним, не говорит, дошла ли команда. */
const refusal = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
