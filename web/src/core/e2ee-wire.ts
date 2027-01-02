import type { Ack, Attachment, Command, Message, MessagePage, Snapshot } from '../api/types';

/**
 * Что канал встречи отдаёт связке шифрования и чем та говорит с ядром (Р-192). Только типы: сама связка живёт в
 * `e2ee/meeting` и знает встречу по этому договору, а встреча о ней не знает ничего. Содержимого сообщений канал не
 * читает: для него это строки.
 */

/** Сообщение участника, которое ядро передало как есть; `box` — часть, предназначенная этой строке. */
export interface E2eePacket {
  kind: string;
  from: string;
  data: string;
  box: string | null;
}

export type WireSignal =
  /** `connected` — ядро подтвердило вход сокета, а не открылось соединение. */
  | { type: 'socket'; connected: boolean }
  /** События могли пройти мимо: сокет принёс снимок вместо них. */
  | { type: 'gap' }
  | { type: 'snapshot'; snapshot: Snapshot }
  /** Событие `e2ee.card`: у строки появилась карточка. */
  | { type: 'card'; member: string; data: string }
  | { type: 'packet'; packet: E2eePacket }
  /** Сообщение чата, `text` — конверт. `live` — сказано сейчас, а не досказано после обрыва. */
  | { type: 'message'; message: Message; live: boolean }
  /** Переписка целиком, от старых к новым, — из снимка ядра, которое страниц ещё не знает (Р-202). */
  | { type: 'history'; messages: readonly Message[] };

export interface SendOptions {
  /** Ответ придёт только сокетом: мимо него команда не уходит, и без него она — сбой связи (Р-198). */
  socketOnly?: boolean;
}

export interface Wire {
  /**
   * Команда ядру дорогой команд встречи: сокетом, пока он отвечает, иначе запросом. Отказ ядра — `ApiError`, сбой
   * связи — любая другая ошибка.
   */
  send(command: Command, options?: SendOptions): Promise<Ack>;
  /** Карточки названных строк (не больше 64 за вызов), как отдало ядро. */
  cards(members: readonly string[]): Promise<{ member: string; card: string }[]>;
  /** Страница переписки, от новых к старым; `before` — указатель `older` прежней, без него — самые новые. */
  messages(before?: string): Promise<MessagePage>;
  /** Файлы встречи: для канала это байты без имени. */
  files: {
    /** Место под столько байт шифртекста. Повтор той же просьбы — с тем же номером команды. */
    reserve(size: number, commandId: string): Promise<Attachment>;
    /** Готовые — чьи угодно, недогруженные — только свои. */
    list(): Promise<Attachment[]>;
    cancel(id: string): Promise<void>;
    /** Байты файла по мере прихода. Читать их можно и после конца встречи, пока ядро отдаёт. */
    content(id: string, stop: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
    /** Почему файл не скачался — словами для человека; сама ошибка уходит в учёт страницы, как любая другая. */
    failed(error: unknown): string;
  };
  /** Снимок, прочитанный запросом, начатым не раньше вызова; `null` — прочесть не вышло. */
  reread(): Promise<Snapshot | null>;
  /**
   * Сразу при подписке — состояние сокета и нынешний снимок. Возвращает отписку. Слушатель, который бросил, ни
   * остальных, ни встречу не роняет; после конца встречи сигналов нет.
   */
  subscribe(listener: (signal: WireSignal) => void): () => void;
}
