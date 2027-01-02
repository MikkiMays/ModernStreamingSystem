import { ApiError } from '../../api/client';
import type { Ack, Command } from '../../api/types';
import type { ChatWait, KeysLate, Unsent } from '../../core/chat-view';
import { FriendlyError } from '../../core/failure';
import type { Store } from '../../core/store';
import { t } from '../../i18n';
import type { Env, Sealed, SessionChat } from '../csk1/shell';
import type { Ms } from '../csk1/state';
import type { Field } from './chat-past';

/** Вид тела «текст»; незнакомые виды покажет новая страница. */
export const TEXT = 1;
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

/** Посланное, об исходе которого ядро не сказало: по конвертам узнаётся, что оно принято. */
export interface Sent {
  text: string;
  envelopes: readonly string[];
  /** Человек стёр его из поля: тот же текст потом — другое сообщение. */
  dropped: boolean;
}

/** Сообщение и его попытки: конверт у каждой свой, а номер и команда — одни. */
interface Attempt extends Sent {
  commandId: string;
  seq: number;
  /** Пришло событием — значит, принято, что бы ни стало с ответом. */
  landed: boolean;
  land: () => void;
}

/**
 * Отправка в чат шифрованной встречи (Р-204), по одному. Конверт запечатывается заново к каждой попытке: за время, что
 * прежняя шла, кто-то мог уйти. Поэтому повтор узнаёт только ядро — по номеру команды.
 */
export class Sender {
  private turn: Promise<unknown> = Promise.resolve();
  /** Послано, а приняло ли ядро, неизвестно. */
  private unsure: Attempt | null;
  /** Отправляемое сейчас — и то, что отправляли последним: слова под полем — о нём. */
  private sending: Attempt | null = null;
  private latest: Attempt | null;
  /** Наибольший номер, который, может быть, уже у ядра: другому тексту он не достанется. */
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
    this.unsure = this.latest = sent && attemptAt(sent.text, sent);
    this.started = new Promise((resolve) => (this.start = resolve));
    this.unsubscribe = host.draft.subscribe(() => {
      if (host.draft.get().trim()) return;
      for (const one of [this.unsure, this.sending]) if (one) one.dropped = true;
    });
  }

  say(text: string): Promise<void> {
    const mine = this.turn.then(() => this.deliver(text.trim()));
    this.turn = mine.catch(() => {});
    return mine;
  }

  /** Что с полем делать следующей строке: ждущее и посланное эта уже не отправит. */
  past(): Field {
    const { draft, unsent } = this.host;
    const { unsure, sending } = this;
    // Пока отправляется другое, о прежнем под полем не сказано ничего.
    const sent = !sending || sending === unsure ? unsure : null;
    return {
      text: draft.get(),
      unsent: sending ? t(($) => $.failure.places.chat) : unsent.get(),
      sent: sent && { text: sent.text, envelopes: [...sent.envelopes], dropped: sent.dropped },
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
    const mine = this.unsure;
    if (!mine?.envelopes.includes(envelope)) return;
    if (this.sending === mine) {
      mine.landed = true;
      mine.land();
      return this.unsay();
    }
    this.unsure = null;
    this.host.chat.settle(mine.seq, 'stored');
    const { draft, unsent } = this.host;
    if (this.latest === mine) unsent.set('');
    if (!mine.dropped && draft.get().trim() === mine.text) draft.set('');
  }

  /** Решается, только когда сообщение принято: ответом ядра или тем, что оно пришло событием. */
  private async deliver(text: string): Promise<void> {
    if (!text) throw new FriendlyError(t(($) => $.errors.EMPTY_MESSAGE));
    if (text.length > TEXT_MAX) throw new FriendlyError(t(($) => $.errors.INVALID_REQUEST));
    const { chat } = this.host;
    // Текст исправлен или стёрт — это другое сообщение, а номер прежнего сгорает: ядро могло его и принять.
    const again = this.unsure?.text === text && !this.unsure.dropped ? this.unsure : null;
    const mine = again ?? attemptAt(text);
    const landed = new Promise<void>((resolve) => (mine.land = resolve));
    this.sending = this.latest = mine;
    try {
      await Promise.race([this.attempt(mine, again !== null), landed]);
    } catch (error) {
      // Отказ повтору о прежнем конверте не говорит ничего.
      if (!again && refusal(error)) {
        this.unsure = null;
        chat.settle(mine.seq, 'refused');
        this.doubtful = 0;
      }
      throw error;
    } finally {
      this.sending = null;
    }
    this.unsure = null;
    chat.settle(mine.seq, 'stored');
  }

  private async attempt(mine: Attempt, again: boolean): Promise<void> {
    const { chat, send } = this.host;
    // Другой конверт тому же тексту — под тем же номером: принят будет только один из них.
    if (again) chat.settle(mine.seq, 'refused');
    const { envelope, seq } = await this.sealed(new TextEncoder().encode(mine.text), again);
    if (mine.landed) return chat.settle(seq, 'refused');
    mine.envelopes = [...mine.envelopes, envelope];
    mine.seq = seq;
    this.unsure = mine;
    this.doubtful = Math.max(this.doubtful, seq);
    try {
      await send({ commandId: mine.commandId, type: 'message.send', envelope });
    } catch (error) {
      // `COMMAND_REUSED` — у ядра уже есть конверт с этим номером команды: приняло прежний.
      if (!(error instanceof ApiError && error.code === 'COMMAND_REUSED')) throw error;
    }
  }

  /** Запечатать ключом, которого не знает ушедший: старым — никогда, сколько бы ни пришлось ждать нового. */
  private async sealed(payload: Uint8Array, same: boolean): Promise<{ envelope: string; seq: number }> {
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
        const sealed = await this.unlessStopped(chat.seal(TEXT, payload, waits), stopped);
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

const attemptAt = (text: string, { envelopes, dropped }: Partial<Sent> = {}): Attempt => ({
  ...{ text, commandId: crypto.randomUUID(), seq: 0, envelopes: envelopes ?? [], dropped: dropped ?? false },
  ...{ landed: false, land: () => {} },
});

/** Ядро ответило, и ответ — «нет». Свой сбой ядра или того, кто перед ним, не говорит, дошла ли команда. */
const refusal = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
