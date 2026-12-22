import { Gamepad2, MicVocal, Music2, Presentation, Send, Tv, type LucideIcon } from 'lucide-react';
import { musicSourceName, type MusicSource } from '../core/services';
import type { Translate } from '../i18n';
import type { BrandId } from './brands';

/**
 * Витрина интеграций — одним списком, в том порядке, в каком её видит человек (E06-B).
 *
 * ПОРЯДОК — РЕШЕНИЕ ВЛАДЕЛЬЦА. Сверху то, что включают чаще всего и что занимает встречу: игры,
 * кинозал, музыка. Под ними — обещанное («Скоро»): сцена стендап (T12); доска рисования (T13) стала
 * готовой (R159) и встала к ним. «Любую игру» (T08) владелец снял 31.10.2026 (R158). И в самом низу, за
 * чертой, Telegram (T30): он не «ещё одна интеграция во встрече», а связь комнаты с беседой снаружи, и
 * подключает его только создатель встречи.
 *
 * Карточка «Скоро» не нажимается: у неё нет действия, есть одна строка о том, что это будет.
 * Telegram — не «Скоро»: связь с беседой готова (владелец, 22.12.2026). Кому панель «Подключить Telegram»
 * (`ui/telegram/ConnectTelegram`) не открыть — не создателю, — карточка говорит, кто подключает
 * ({@link telegramFact}), без кнопки и без обещания.
 *
 * Здесь — только устройство витрины; имя и строка карточки — в каталоге (`integrations.shelf.<id>`):
 * {@link shelfName} и {@link shelfHint}.
 */
export type ShelfId = 'games' | 'cinema' | 'music' | 'standup' | 'board' | 'telegram';

export interface ShelfItem {
  readonly id: ShelfId;
  readonly icon: LucideIcon;
  readonly soon: boolean;
  /** Цвет плашки значка (`brands.ts`, R33); у «Скоро» плашка серая, пока интеграции нет. */
  readonly brand?: BrandId;
  /** Отдельно, за чертой. */
  readonly apart?: boolean;
}

export const SHELF: readonly ShelfItem[] = [
  { id: 'games', icon: Gamepad2, soon: false, brand: 'games' },
  { id: 'cinema', icon: Tv, soon: false, brand: 'cinema' },
  { id: 'music', icon: Music2, soon: false, brand: 'music' },
  { id: 'standup', icon: MicVocal, soon: true },
  // Доска (R159) — готова: открывается на сцене, как кинозал и игры.
  { id: 'board', icon: Presentation, soon: false, brand: 'board' },
  // Кнопкой — тому, кому открывается панель ({@link telegramOpens}), остальным — строкой ({@link telegramFact}).
  { id: 'telegram', icon: Send, soon: false, apart: true, brand: 'telegram' },
];

/**
 * Карточка Telegram ведёт в панель «Подключить Telegram» (шаг 4б): только создателю (`you.can` — `telegram.link`; не
 * создателю служба всё равно откажет), когда служба Telegram есть (`catalog` не `null`) и готова привязывать
 * (`ready`) — или встреча уже привязана: отвязать её создатель может и при выключенной привязке (`TELEGRAM_BIND_OFF`
 * гасит только выдачу кода). Иначе — строка без нажатия ({@link telegramFact}).
 */
export function telegramOpens(
  creator: boolean,
  catalog: { ready: boolean } | null | undefined,
  bound: boolean,
): boolean {
  return creator && !!catalog && (catalog.ready || bound);
}

/**
 * Что говорит карточка Telegram тому, кому панель не открыть: привязанная встреча — что она привязана (любому);
 * не создателю — что подключает создатель; создателю — что службы сейчас нет. Ответа каталога ещё нет — обычная
 * подсказка: «недоступно», которое через миг станет кнопкой, было бы враньём.
 */
export function telegramFact(
  t: Translate,
  creator: boolean,
  catalog: { ready: boolean } | null | undefined,
  bound: boolean,
): string {
  if (bound) return t(($) => $.integrations.shelf.telegram.boundNote);
  if (!creator) return t(($) => $.integrations.shelf.telegram.creatorOnly);
  if (catalog === undefined) return shelfHint(t, 'telegram');
  return t(($) => $.integrations.shelf.telegram.off);
}

/** Имя карточки. «Telegram» пишется латиницей на любом языке и в каталог не идёт. */
export function shelfName(t: Translate, id: ShelfId): string {
  if (id === 'telegram') return 'Telegram';
  return t(($) => $.integrations.shelf[id].name);
}

/** Что внутри — для готовой группы; что это будет — для «Скоро». Одна строка. */
export function shelfHint(t: Translate, id: ShelfId): string {
  return t(($) => $.integrations.shelf[id].hint);
}

/** Источники, которые подсказка называет по имени, — в этом порядке. */
const NAMED: readonly MusicSource[] = ['youtube', 'yandex'];

/** Подсказка группы «Музыка»: какие источники включены на этом сервере (`catalog.sources`). */
export function musicHint(t: Translate, sources: readonly MusicSource[]): string {
  const names = NAMED.filter((source) => sources.includes(source)).map((source) =>
    musicSourceName(t, source),
  );
  return names.length ? names.join(', ') : t(($) => $.integrations.music.queue);
}
