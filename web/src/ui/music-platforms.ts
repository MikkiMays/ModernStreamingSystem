import { Disc3, Music2, Send, SquarePlay, type LucideIcon } from 'lucide-react';
import { musicSourceName, type MusicSource } from '../core/services';
import type { Translate } from '../i18n';
import type { MusicQuery } from './music-playback';
import type { PlatformTile } from './PlatformPicker';
import type { BrandId } from './brands';

/**
 * Площадки музыки — вкладки внутри плеера (R44; прежде — экран выбора при входе, T59, В-5).
 *
 * ПОЧЕМУ ПЛОЩАДКА, А НЕ ОДНО ПОЛЕ НА ВСЁ. После E06-B название искалось сразу во всех источниках, и
 * ответ приходил группами вперемешку по важности. Поэтому поиск и
 * ссылки — на выбранной площадке. Владелец попросил, чтобы «внутри плеера» можно было переключаться
 * между площадками и там же искать: выбор — вкладкой в самом плеере, и устройство его помнит. Очередь
 * одна на встречу и от площадки не зависит: смена площадки меняет только то, где ищут, — плеер,
 * очередь и бот остаются как были.
 *
 * Какие площадки есть — решает сервер (`MUSIC_SOURCES` → `catalog.sources`); по умолчанию включено
 * всё. SoundCloud и «Свои файлы» убраны по слову владельца (22.12.2026). Telegram — не площадка выбора: в
 * панели музыки у него нет ни поиска, ни кнопки.
 */
export type MusicPlatform = Extract<MusicSource, 'youtube' | 'yandex'>;

/**
 * Порядок выбора — порядок подсказки витрины (`musicHint`): сначала площадка без аккаунта, которая
 * работает сразу, потом Яндекс (нужен аккаунт комнаты).
 */
export const MUSIC_PLATFORMS: readonly MusicPlatform[] = ['youtube', 'yandex'];

/**
 * Знак и бренд плитки (`ui/brands.ts`, R33). Цвета площадок — их собственные (YouTube — тот же, что
 * у кинозала); на жёлтом Яндекса знак тёмный.
 */
const LOOK: Record<MusicPlatform, Pick<PlatformTile<MusicPlatform>, 'icon' | 'brand'>> = {
  youtube: { icon: SquarePlay, brand: 'youtube' },
  yandex: { icon: Disc3, brand: 'yandex' },
};

/**
 * Бренд источника трека — для знака источника в плеере (R128): это единственное место, где плеер
 * показывает цвет площадки. Игла, громкость, ⏯ и эквалайзер — монохромные.
 */
export function sourceBrand(source: MusicSource): BrandId {
  return source === 'youtube' || source === 'yandex' || source === 'telegram' ? source : 'music';
}

/** Знак источника трека: тот же, что у вкладки площадки; Telegram — бумажный самолётик. */
export function sourceIcon(source: MusicSource): LucideIcon {
  if (isMusicPlatform(source)) return LOOK[source].icon;
  return source === 'telegram' ? Send : Music2;
}

export function isMusicPlatform(value: unknown): value is MusicPlatform {
  return (MUSIC_PLATFORMS as readonly unknown[]).includes(value);
}

/** Площадки, включённые на этом сервере, — в порядке выбора. */
export function offeredPlatforms(sources: readonly MusicSource[]): MusicPlatform[] {
  return MUSIC_PLATFORMS.filter((id) => sources.includes(id));
}

/** Какую площадку открыть во вкладках плеера: запомненное имя, если такая площадка сейчас есть. */
export function lastPlatform(
  remembered: string | null,
  offered: readonly MusicPlatform[],
): MusicPlatform | null {
  return isMusicPlatform(remembered) && offered.includes(remembered) ? remembered : null;
}

/**
 * Короткое имя для вкладки плеера (R128): «Яндекс». YouTube короче не бывает.
 */
export function platformShort(t: Translate, id: MusicPlatform): string {
  if (id === 'yandex') return t(($) => $.music.platforms.yandex.short);
  return musicSourceName(t, id);
}

/** Плитки и вкладки площадок: имя, строка «что там», знак и цвет. */
export function platformTiles(
  t: Translate,
  offered: readonly MusicPlatform[],
): PlatformTile<MusicPlatform>[] {
  return offered.map((id) => ({
    id,
    name: musicSourceName(t, id),
    short: platformShort(t, id),
    note: t(($) => $.music.platforms[id].hint),
    ...LOOK[id],
  }));
}

/**
 * Что делать с набранным в поле площадки.
 *
 * - `search` — слова: поиск только на этой площадке;
 * - `link` — ссылка этой площадки: YouTube ставит трек в очередь, ссылка Яндекса уходит
 *   в его поиск (там трек проверяется на доступность аккаунту);
 * - `elsewhere` — ссылка другой включённой площадки: её не добавляют молча здесь, а предлагают
 *   перейти туда — иначе «поиск и ссылки только на выбранной площадке» был бы неправдой;
 * - `off` — ссылка площадки, выключенной на этом сервере;
 * - `foreign` — ссылка, которую музыка не открывает вовсе.
 */
export type QueryRoute =
  | { kind: 'empty' }
  | { kind: 'search'; text: string }
  | { kind: 'link'; url: string }
  | { kind: 'elsewhere'; platform: MusicPlatform; url: string }
  | { kind: 'off'; platform: MusicPlatform }
  | { kind: 'foreign' };

export function routeQuery(
  query: MusicQuery,
  platform: MusicPlatform,
  offered: readonly MusicPlatform[],
): QueryRoute {
  switch (query.kind) {
    case 'empty':
    case 'foreign':
      return query;
    case 'text':
      return { kind: 'search', text: query.text };
    case 'link':
      if (query.source === platform) return { kind: 'link', url: query.url };
      return offered.includes(query.source)
        ? { kind: 'elsewhere', platform: query.source, url: query.url }
        : { kind: 'off', platform: query.source };
  }
}
