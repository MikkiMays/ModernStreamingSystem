import type { Ack, Command, Snapshot } from '../api/types';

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
  | { type: 'packet'; packet: E2eePacket };

export interface Wire {
  /** Команда ядру обычной дорогой команд встречи. Отказ ядра — `ApiError`, сбой связи — любая другая ошибка. */
  send(command: Command): Promise<Ack>;
  /** Карточки названных строк (не больше 64 за вызов), как отдало ядро. */
  cards(members: readonly string[]): Promise<{ member: string; card: string }[]>;
  /** Снимок, прочитанный запросом, начатым не раньше вызова; `null` — прочесть не вышло. */
  reread(): Promise<Snapshot | null>;
  /**
   * Сразу при подписке — состояние сокета и нынешний снимок. Возвращает отписку. Слушатель, который бросил, ни
   * остальных, ни встречу не роняет; после конца встречи сигналов нет.
   */
  subscribe(listener: (signal: WireSignal) => void): () => void;
}
