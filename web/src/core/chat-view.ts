import type { Cargo } from './uploader';

/**
 * Чат шифрованной встречи глазами интерфейса (Р-204). Только типы: сама логика лежит в связке шифрования, и открытая
 * встреча её не загружает.
 */

/**
 * `opening` — ключа ещё ждут; `unreadable` — не дождались, но строка откроется, если он придёт; `newer` — открыто, а вид
 * сообщения этой странице незнаком: его покажет новая.
 */
export type ChatBody =
  | { state: 'text'; text: string }
  /** Имя назвал отправитель, а вычистила эта страница: под ним файл и сохранится. Размер — настоящий, без дополнения. */
  | { state: 'file'; name: string; size: number; executable: boolean }
  | { state: 'opening' | 'unreadable' | 'newer' };

/**
 * Что стало с файлом переписки, когда его попросили скачать; нет записи — ничего. `progress` — доля; `null` — скачивается
 * небольшой, и говорить об этом ещё рано.
 * `damaged` — пришло не то, что отправляли: ничего не сохранено. `gone` — на сервере его больше нет.
 */
export type FileSave =
  | { state: 'saving'; progress: number | null }
  | { state: 'damaged' | 'gone' }
  | { state: 'failed'; why: string };

/** Вложение над полем ввода; `leaving` — уже отправляется. */
export interface Attached {
  id: string;
  file: File;
  leaving?: true;
}

/**
 * Имя — из карточки автора, а не от сервера; `null` — карточки ещё нет. `linked` — доказала ли она, что автор вошёл по
 * ссылке; это свойство сообщения: автор уйдёт, а оно останется. `at` — время ядра.
 */
export type ChatRow =
  | {
      kind: 'message';
      id: string;
      author: string;
      own: boolean;
      name: string | null;
      linked: boolean | null;
      at: number;
      body: ChatBody;
    }
  /** Автор послал ещё `count` сообщений, а сюда они не дошли. */
  | { kind: 'gap'; id: string; author: string; name: string | null; at: number; count: number };

export interface ChatView {
  /** По порядку ядра, от старых к новым. Неизменившаяся строка — тот же предмет, что в прошлый раз. */
  rows: readonly ChatRow[];
  /** Прежние страницы. */
  earlier: 'none' | 'more' | 'loading' | 'failed';
  /**
   * Сказанное раньше, чего прочитать нельзя: `code` — вошёл по коду, и чат у него с мига входа; `nobody` — по ссылке, но
   * тех, у кого есть ключи, сейчас нет.
   */
  before: { count: number; why: 'code' | 'nobody' } | null;
}

/**
 * Что сказать под полем о не ушедшем сообщении: слова, пусто — нечего. `unadmitted` — его некому прочитать, пока человек не
 * впустит вошедших: кого именно, видно по ключам сейчас, и фразу собирает экран — имя в ней чужое.
 */
export type Unsent = string | { unadmitted: true };

/**
 * Чего ждёт моё сообщение: `left` — кто-то вышел, и ключи меняются; `readers` — ключ дойдёт до всех, кто здесь; `keys` —
 * первых ключей. Решает это связка, и догадываться по состоянию ключей экрану не нужно.
 */
export type ChatWait = 'left' | 'readers' | 'keys';

/** Ключей для сообщения ждали и не дождались. */
export type KeysLate = Error & { late: true };

/** Чат, каким его даёт встрече связка шифрования. */
export interface SealedChat {
  /**
   * Запечатать и отправить; решено — ядро приняло, а строка придёт событием. Отклонено — не ушло: словами для человека
   * (`KeysLate` — не дождалось ключей) либо `AbortError`, если он сам не стал ждать.
   */
  say(text: string): Promise<void>;
  /** Помещается ли файл в предел сервера — запечатанным он чуть больше. */
  fits(size: number): boolean;
  /** Файл, каким его повезёт загрузчик: запечатанным, без имени, и с сообщением о нём следом. */
  pack(file: File): Cargo;
  /** Скачать и сохранить файл этой строки. Чем кончилось, говорит `Meeting.saves`. */
  save(row: string): Promise<void>;
  /** Прочитать ещё страницу прежнего. Чем кончилось, говорит `ChatView.earlier`. */
  earlier(): Promise<void>;
  /** Больше не ждать смены ключей. */
  unsay(): void;
  /** Встречу разобрали: со страницы уходит и прочитанное. */
  dispose(): void;
}
