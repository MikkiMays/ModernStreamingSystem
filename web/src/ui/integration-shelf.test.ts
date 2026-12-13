import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { SHELF, musicHint, shelfHint, shelfName, telegramOpens } from './integration-shelf';

describe('витрина интеграций (T30, T12, T13, R158)', () => {
  it('порядок: игры, кинозал, музыка, затем «Скоро», Telegram — в самом низу', () => {
    expect(SHELF.map((item) => item.id)).toEqual([
      'games',
      'cinema',
      'music',
      'standup',
      'board',
      'telegram',
    ]);
    expect(SHELF.filter((item) => !item.soon).map((item) => item.id)).toEqual([
      'games',
      'cinema',
      'music',
      'board',
    ]);
    expect(SHELF.at(-1)).toMatchObject({ id: 'telegram', soon: true, apart: true });
    expect(SHELF.filter((item) => item.apart).map((item) => item.id)).toEqual(['telegram']);
  });

  it('у каждой «Скоро» — одна строка о том, что это будет', () => {
    const soon = SHELF.filter((item) => item.soon);
    expect(soon.map((item) => shelfName(t, item.id))).toEqual(['Сцена стендап', 'Telegram']);
    for (const item of soon) {
      expect(shelfHint(t, item.id).length).toBeGreaterThan(10);
      expect(shelfHint(t, item.id)).not.toContain('\n');
    }
  });

  it('доска (R159) — готовая карточка со своим цветом', () => {
    expect(SHELF.find((item) => item.id === 'board')).toMatchObject({ soon: false, brand: 'board' });
    expect(shelfName(t, 'board')).toBe('Доска рисования');
  });

  it('Telegram открывается создателю при готовой службе — или когда встреча уже привязана (шаг 4б)', () => {
    const ready = { ready: true };
    const off = { ready: false };
    expect(telegramOpens(true, ready, false)).toBe(true);
    // Не создателю — никогда: служба всё равно откажет.
    expect(telegramOpens(false, ready, true)).toBe(false);
    // Привязка выключена: новую не начать, а привязанную — отвязать можно.
    expect(telegramOpens(true, off, false)).toBe(false);
    expect(telegramOpens(true, off, true)).toBe(true);
    // Службы нет (каталог — null) или ответа ещё нет — «Скоро».
    expect(telegramOpens(true, null, true)).toBe(false);
    expect(telegramOpens(true, undefined, false)).toBe(false);
  });

  it('подсказка музыки называет включённые источники', () => {
    expect(musicHint(t, ['upload', 'telegram', 'yandex', 'youtube', 'soundcloud'])).toBe(
      'YouTube, SoundCloud, Яндекс Музыка и свои файлы',
    );
    expect(musicHint(t, ['upload', 'yandex'])).toBe('Яндекс Музыка и свои файлы');
    expect(musicHint(t, ['youtube'])).toBe('YouTube');
    expect(musicHint(t, ['upload'])).toBe('Свои аудиофайлы');
    expect(musicHint(t, [])).toBe('Общая очередь на всю встречу');
  });
});
