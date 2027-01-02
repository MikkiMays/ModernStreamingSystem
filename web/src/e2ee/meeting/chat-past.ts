import type { Attached, Unsent } from '../../core/chat-view';
import type { FilePast } from './chat-files';
import type { Env } from '../csk1/shell';
import type { Member, Ms } from '../csk1/state';
import type { Item, Writer } from './chat-list';
import type { Sent } from './chat-send';

/** Поле ввода: набранное, слова под ним — и посланное, о котором ядро так и не ответило. */
export interface Field {
  text: string;
  unsent: Unsent;
  sent: Sent | null;
}

/**
 * Чат строки, из которой человек возвращается новой: открытое, ещё ждущее, свои прежние строки, слова карточек и поле ввода.
 */
export interface ChatPast {
  items: readonly Item[];
  /** Строка и `helloId` карточки, под которой он в ней был. */
  mine: readonly (readonly [Member, string])[];
  writers: readonly (readonly [Member, Writer])[];
  field: Field;
  attached: readonly Attached[];
  /** Файл, который прежняя строка не довезла или о котором не успела сказать. */
  file: FilePast | null;
}

/** Возврат длится секунды. Не вышел — открытому тексту в памяти страницы делать больше нечего. */
const KEEP_MS: Ms = 60_000;

let kept: { roomId: string; past: ChatPast; forget: () => void } | null = null;

/**
 * Возврат новой строкой (Р-194) разбирает встречу целиком, а прочитанное и недописанное остаётся с человеком: следующая встреча этой же
 * страницы берёт его отсюда. Только в памяти и только на время возврата. Ключей встречи здесь нет — у новой строки они
 * свои; ключи файлов — есть: они часть прочитанного.
 */
export function keepPast(roomId: string, past: ChatPast, env: Pick<Env, 'now' | 'timer'>): void {
  kept?.forget();
  const mine = { roomId, past, forget: () => {} };
  const cancel = env.timer(env.now() + KEEP_MS, () => {
    if (kept === mine) kept = null;
  });
  mine.forget = cancel;
  kept = mine;
}

/** Взять — один раз; чужой встрече не достанется, а память о прежней на этом кончается. */
export function takePast(roomId: string): ChatPast | null {
  const { past = null, forget } = kept?.roomId === roomId ? kept : { forget: kept?.forget };
  forget?.();
  kept = null;
  return past;
}
