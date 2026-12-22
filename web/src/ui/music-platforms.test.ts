import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { classifyQuery, offeredSources } from './music-playback';
import {
  isMusicPlatform,
  lastPlatform,
  offeredPlatforms,
  platformTiles,
  routeQuery,
  type MusicPlatform,
} from './music-platforms';

/*
  Выбор площадки музыки (T59): что предложить, что открыть, что отметить и куда вести набранное.
*/

describe('какие площадки предложить', () => {
  it('по умолчанию — все; SoundCloud, файлы и Telegram — не площадки выбора', () => {
    // Сервер не ответил или не ограничил источники — `MUSIC_SOURCES` по умолчанию включает всё.
    expect(offeredPlatforms(offeredSources(undefined))).toEqual(['youtube', 'yandex']);
    // Служба постарше ещё называет убранные источники — вкладок у них нет.
    expect(
      offeredPlatforms(offeredSources(['upload', 'telegram', 'yandex', 'youtube', 'soundcloud'])),
    ).toEqual(['youtube', 'yandex']);
  });

  it('`MUSIC_SOURCES` по-прежнему ограничивает', () => {
    expect(offeredPlatforms(offeredSources(['yandex']))).toEqual(['yandex']);
    expect(offeredPlatforms(offeredSources(['telegram']))).toEqual([]);
    expect(offeredPlatforms(offeredSources([]))).toEqual([]);
  });

  it('плитки — в том же порядке, со своими именами', () => {
    const tiles = platformTiles(t, ['youtube', 'yandex']);
    expect(tiles.map((tile) => tile.name)).toEqual(['YouTube', 'Яндекс Музыка']);
    expect(tiles.every((tile) => tile.note && tile.brand && !tile.disabled)).toBe(true);
  });
});

describe('какую площадку открыть и отметить', () => {
  it('«Последний выбор» — только знакомая и включённая площадка', () => {
    expect(lastPlatform('yandex', ['youtube', 'yandex'])).toBe('yandex');
    expect(lastPlatform('yandex', ['youtube'])).toBeNull();
    // Память устройства о площадке, которой больше нет.
    expect(lastPlatform('soundcloud', ['youtube'])).toBeNull();
    expect(lastPlatform('telegram', ['youtube'])).toBeNull();
    expect(lastPlatform('rutube', ['youtube'])).toBeNull();
    expect(lastPlatform(null, ['youtube'])).toBeNull();
    expect(isMusicPlatform('upload')).toBe(false);
    expect(isMusicPlatform('telegram')).toBe(false);
  });
});

describe('куда вести набранное в поле площадки', () => {
  const all = ['youtube', 'yandex'] as const;
  const route = (text: string, platform: MusicPlatform, offered: readonly MusicPlatform[] = all) =>
    routeQuery(classifyQuery(text), platform, offered);

  it('слова — поиск на этой площадке', () => {
    expect(route('  ночной   город ', 'yandex')).toEqual({ kind: 'search', text: 'ночной город' });
    expect(route('   ', 'youtube')).toEqual({ kind: 'empty' });
  });

  it('ссылка своей площадки — сюда', () => {
    expect(route('https://youtu.be/dQw4w9WgXcQ', 'youtube')).toEqual({
      kind: 'link',
      url: 'https://youtu.be/dQw4w9WgXcQ',
    });
    expect(route('https://music.yandex.ru/album/1/track/2', 'yandex')).toEqual({
      kind: 'link',
      url: 'https://music.yandex.ru/album/1/track/2',
    });
  });

  it('ссылка другой включённой площадки — перейти туда, выключенной — отказ', () => {
    expect(route('https://music.yandex.ru/album/1/track/2', 'youtube')).toEqual({
      kind: 'elsewhere',
      platform: 'yandex',
      url: 'https://music.yandex.ru/album/1/track/2',
    });
    expect(route('https://music.youtube.com/watch?v=x', 'yandex')).toEqual({
      kind: 'elsewhere',
      platform: 'youtube',
      url: 'https://music.youtube.com/watch?v=x',
    });
    expect(route('https://music.yandex.ru/album/1/track/2', 'youtube', ['youtube'])).toEqual({
      kind: 'off',
      platform: 'yandex',
    });
  });

  it('чужая ссылка — чужая на любой площадке', () => {
    expect(route('https://example.com/song.mp3', 'youtube')).toEqual({ kind: 'foreign' });
    expect(route('https://soundcloud.com/a/b', 'youtube')).toEqual({ kind: 'foreign' });
  });
});
