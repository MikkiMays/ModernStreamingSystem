import type { KindPair, Kind } from '../cfe1/core';
import type { Media, Mode, ReceiveStats, SendStats } from './pipes';

/**
 * Протокол между страницей (`host.ts`) и воркером (`engine.ts`). Ключи идут байтами: передача `CryptoKey` между потоками
 * на iOS с заблокированным экраном бросает исключение.
 *
 * Все миги здесь — по часам воркера: переводит их страница, и до `ready` ей нечем. Поэтому с мигами воркер знакомит
 * отдельное сообщение `arm`, и пока его нет, он не шифрует и не открывает ничего.
 */

export interface PipeOptions {
  id: number;
  role: 'send' | 'receive';
  media: Media;
}
/** Наибольшая отданная пара вида дорожки отправителя — нижняя граница порядка (`cfe1-wire.md` §6.3, §6.7). */
export interface OrderFloor extends KindPair {
  identity: string;
}
export interface KeyLimit {
  upTo: number;
  at: number;
}
export type Order = Record<Media, 'count' | 'enforce'>;
/** Сроки ключа приёма: с `silentAt` молчит, с `dropAt` его нет; `null` — срока нет. */
export interface KeyTimes {
  silentAt: number | null;
  dropAt: number | null;
}
export interface KeyTerm extends KeyTimes {
  identity: string;
  generation: number;
}
/** Показание часов воркера в миг отправки: по нему страница узнаёт, насколько её часы впереди (`clock.ts`). */
interface Dated {
  now: number;
}

export type ToWorker =
  /** Первое сообщение; границы пусты у первого воркера. */
  | { t: 'init'; holdMs: number; order: Order; floors: OrderFloor[] }
  /** Ответ на `ready` — всегда, и пустой тоже: пределы отправки и сроки ключей приёма. С него начинается работа. */
  | { t: 'arm'; expires: KeyLimit[]; terms: KeyTerm[] }
  | { t: 'send-key'; generation: number; key: Uint8Array }
  /** Поколениями не больше `upTo` после мига `at` не шифровать. */
  | ({ t: 'send-expire' } & KeyLimit)
  /** Ключевой кадр от каждого отправителя видео. */
  | { t: 'send-key-frame' }
  | {
      t: 'receive-key';
      identity: string;
      generation: number;
      key: Uint8Array;
      floor?: number;
      silent?: boolean;
    }
  | { t: 'silence-key'; identity: string; generation: number; silent: boolean }
  | { t: 'drop-key'; identity: string; generation: number }
  | ({ t: 'key-times' } & KeyTerm)
  | { t: 'forget'; identity: string }
  | { t: 'bind-sender'; id: number; kind: Kind }
  | { t: 'bind-receiver'; id: number; identity: string; kind: Kind; mode: Mode }
  | { t: 'unbind-receiver'; id: number }
  | { t: 'hold'; ms: number; id?: number }
  | { t: 'release'; id: number }
  /** Просьба ключевого кадра у отправителя этого приёмника. */
  | { t: 'key-frame'; id: number }
  /** Конца больше нет: движок поток закрытого соединения сам не закрывает. */
  | { t: 'end'; id: number }
  | ({ t: 'streams'; readable: ReadableStream; writable: WritableStream } & PipeOptions)
  | { t: 'stats'; request: number };

export type FromWorker =
  | ({ t: 'ready' } & Dated)
  | { t: 'rotate'; generation: number }
  /** `ok: false` — ключ не включён: поколение не больше включавшегося или его сменило следующее. */
  | { t: 'send-key-set'; generation: number; ok: boolean }
  /** `ok: false` — ключ не поставлен (§6.2), и повторять незачем. */
  | { t: 'receive-key-set'; identity: string; generation: number; ok: boolean }
  /** `at` — миг, когда метка сошлась, а не миг отправки сообщения. */
  | ({ t: 'first-open'; identity: string; generation: number; at: number } & Dated)
  | { t: 'exhausted'; identity: string; generation: number }
  /** Нет работающего ключа; не чаще раза в 250 мс на номер. */
  | { t: 'no-key'; identity: string; kid: number }
  /** Первая расшифрованная единица видео этой привязки отдана декодеру. */
  | { t: 'first-emit'; id: number }
  /** Отправителю нужен ключевой кадр, а преобразование добиться его не может: метода нет или вызов отклонён. */
  | { t: 'key-frame-unmet'; id: number }
  /** Раз в секунду, только изменившиеся; о снятом ключе — сразу. */
  | ({
      t: 'tops';
      tops: { identity: string; generation: number; top: number }[];
      floors: OrderFloor[];
    } & Dated)
  /** Состояние отправителя снято: всё, что придёт о нём дальше, — уже о новом устройстве. */
  | { t: 'forgotten'; identity: string }
  /** Сообщение не применено; из его полей здесь только вид. */
  | { t: 'failed'; about: ToWorker['t'] | 'unknown' }
  | ({ t: 'stats'; request: number; stats: CipherStats } & Dated);

export interface PipeStats extends PipeOptions {
  api: 'script' | 'streams';
  kind: Kind | null;
  mode: Mode | null;
  /** Кадров в очереди. */
  waiting: number;
  writeErrors: number;
  /** Просьбы ключевого кадра, которых движок не исполнил: метода нет или вызов отклонён. */
  keyFrameUnavailable: number;
  send: SendStats | null;
  receive: ReceiveStats | null;
}
/** Только числа, виды и признаки: ни ключей, ни строк участников, ни байт кадров. */
export interface CipherStats {
  generation: number | null;
  /** Сообщение отправки не применилось: до конца жизни воркера наружу не уходит ничего. */
  halted: boolean;
  /** Сообщения, которые не применились. */
  failed: number;
  /** Сообщения концу, который так и не появился. */
  dropped: number;
  pipes: PipeStats[];
}
