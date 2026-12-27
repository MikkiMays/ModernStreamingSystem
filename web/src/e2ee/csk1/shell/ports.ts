import type { Effect, Input, Member, Ms, SnapshotRow, View } from '../state';

/**
 * Порты сеанса шифрования: всё, что оболочке нужно от мира, — ядро, слой медиа, часы и случайность, вызывающий.
 *
 * Заданы планом шага и меняются только вместе с ним: по ним пишутся адаптеры к настоящему сокету и воркеру.
 *
 * **Оболочка перед портами.** `Transport.post` и `MediaPort` зовутся только из очереди сеанса, по порядку действий
 * модуля состояния (запреты и пределы — вперёд прочих, `types.ts`, обещание 11). После `stop()` и после конца сеанса
 * порты не зовутся ни разу, подписки сняты. Ключ слою медиа отдаётся байтами хранилища: порт берёт свою копию до
 * возврата, чужих байтов не меняет и потом не читает.
 *
 * **Порты перед оболочкой.**
 * - `Transport`: `socket {connected: true}` — сокет встречи вошёл (ядро подтвердило вход), а не открылось соединение.
 *   Дорога команды — по тому, откуда придёт ответ (Р-198): `key` и карточку, которым отвечает само ядро, без сокета
 *   везёт запрос; `need`, на который отвечают сокетом, мимо сокета не уходит. Ждать сокета в очереди адаптера не вправе
 *   ни одна: ответ — `lost`, повтор назначит модуль состояния, а отложенная ушла бы дважды. `rejected` на свою
 *   карточку — только когда у строки уже есть другая. На каждый `readSnapshot()` приходит событие `snapshot` со списком
 *   не старше просьбы — или сокет оборван. После `gap` и после `connected: true` сеанс просит снимок сам; отдавать
 *   снимки без просьбы транспорт тоже вправе. Буфер события снова принадлежит транспорту, как только слушатель вернул
 *   управление: сеанс держит свою копию.
 * - `MediaPort` готов принимать ключи с мига, когда сеанс создан: первый запуск воркера — дело того, кто создаёт сеанс,
 *   и события о нём нет. `started` значит одно — воркер запущен **заново**. Ключи приёма, их сроки, нижние границы окон
 *   и пределы отправки слой медиа отдаёт новому воркеру сам; от оболочки тому нужен только ключ отправки поколения,
 *   построенного после запуска.
 */

export type PostKind = 'card' | 'key' | 'need' | 'beat';
export interface PostCommand {
  kind: PostKind;
  data: Uint8Array; // двоичное сообщение; base64url — дело адаптера транспорта
  boxes?: ReadonlyMap<Member, Uint8Array>; // только у key
  only?: boolean; // только у key
  to?: readonly Member[]; // только у need
}
/** ok — ядро приняло; rate — отказ по частоте; rejected — отказ, который повтор не исправит; lost — ответа не
 *  будет (обрыв, срок). Какой код ядра чем считать, решает адаптер транспорта, а не оболочка. */
export type PostResult = 'ok' | 'rate' | 'rejected' | 'lost';

export type TransportEvent =
  | { type: 'socket'; connected: boolean }
  | { type: 'gap' } // события ядра пришли с пропуском
  | { type: 'snapshot'; seq: number; rows: SnapshotRow[]; telegram: boolean } // rows — все строки снимка
  | { type: 'card'; member: Member; card: Uint8Array } // member — за кого отдало ядро
  | { type: 'packet'; kind: 'key' | 'need' | 'beat'; from: Member; data: Uint8Array; box: Uint8Array | null };

export interface Transport {
  post(command: PostCommand): Promise<PostResult>; // не отклоняется никогда
  /** Карточки названных строк; `null` — чтение не удалось. `member` каждой записи — за кого отдало ядро. */
  readCards(members: readonly Member[]): Promise<{ member: Member; card: Uint8Array }[] | null>;
  readSnapshot(): void; // ответ придёт событием snapshot
  /** При подписке транспорт сразу отдаёт состояние сокета и, если есть, последний принятый снимок. */
  subscribe(listener: (event: TransportEvent) => void): () => void;
}

export type MediaEvent =
  | { type: 'started' } // воркер запущен заново: ключ отправки у него потерян
  | { type: 'counter'; generation: number } // счётчик ключа отправки дошёл до 2^31
  | { type: 'no-key'; member: Member; kid: number } // повторяется, пока кадры идут без ключа: сеанс берёт не каждое
  | { type: 'first-open'; member: Member; generation: number; at: Ms } // at — по часам `Env.now()`: слой медиа перевёл
  | { type: 'exhausted'; member: Member; generation: number }
  | { type: 'key-refused'; member: Member; generation: number };

export interface MediaPort {
  /** `sent` — ключ ушёл воркеру. `off` — воркера сейчас нет (перезапуск): не сбой, ключ не использован, после
   *  запуска придёт `started`. `old` (поколение не больше уже отданного) и `reused` (эти байты уже были ключом
   *  отправки на этой странице) — отказ: ошибка оболочки или модуля. */
  setSendKey(generation: number, key: Uint8Array): 'sent' | 'old' | 'reused' | 'off';
  expireSendKeys(upTo: number, at: Ms): void;
  requestKeyFrame(): void;
  setPublish(allowed: boolean): void;
  addReceiveKey(member: Member, generation: number, key: Uint8Array): void;
  setReceiveKeyTimes(
    member: Member,
    generation: number,
    times: { silentAt: Ms | null; dropAt: Ms | null },
  ): void;
  removeReceiveKey(member: Member, generation: number): void;
  forget(member: Member): void; // всё состояние отправителя — снять
  subscribe(listener: (event: MediaEvent) => void): () => void;
}

export interface Env {
  now(): Ms; // монотонные часы страницы: performance.now()
  random(length: number): Uint8Array;
  timer(at: Ms, fire: () => void): () => void; // возвращает отмену
  /** Исключительная блокировка Web Locks без ожидания: функция освобождения, `null` — занята,
   *  `'unsupported'` — блокировок в этом браузере нет. */
  lock(name: string): Promise<(() => void) | null | 'unsupported'>;
}

export interface SessionOptions {
  room: string; // UUID встречи
  member: Member; // своя строка
  name: string; // имя, с которым клиент вошёл: в карточку
  avatar: Uint8Array | null; // SHA-256 картинки; null — картинки нет
  link: { k: Uint8Array; gen: number } | null; // секрет ссылки; свою копию k сеанс затирает
  rejoins: { count: number; lastAt: Ms | null };
  transport: Transport;
  media: MediaPort;
  env: Env;
  onView?(view: View): void;
  onRejoin?(): void; // модуль велел вернуться новой строкой
  onEnd?(why: 'ended' | 'failed' | 'stopped'): void;
  /** Наблюдатель каждого `feed` — тестам и странице самопроверки; секретов во входах и действиях модуля нет. */
  onFeed?(input: Input, effects: readonly Effect[], view: View): void;
}
export type StartResult =
  { ok: true } | { ok: false; reason: 'unsupported' | 'locked' | 'card-rejected' | 'stopped' };
export interface Session {
  start(): Promise<StartResult>;
  approve(member: Member): void; // человек нажал «Впустить»
  view(): View;
  /** Из закреплённой карточки: имя и картинку участника интерфейс берёт отсюда, а не у сервера. */
  peer(member: Member): { name: string; avatar: Uint8Array; linked: boolean } | null;
  metrics(): Readonly<Record<string, number>>;
  stop(): void;
}
