import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { SHELF, musicHint, shelfHint, shelfName, telegramFact, telegramOpens } from './integration-shelf';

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
      'telegram',
    ]);
    expect(SHELF.at(-1)).toMatchObject({ id: 'telegram', soon: false, apart: true });
    expect(SHELF.filter((item) => item.apart).map((item) => item.id)).toEqual(['telegram']);
  });

  it('у каждой «Скоро» — одна строка о том, что это будет', () => {
    const soon = SHELF.filter((item) => item.soon);
    expect(soon.map((item) => shelfName(t, item.id))).toEqual(['Сцена стендап']);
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
    // Службы нет (каталог — null) или ответа ещё нет — не кнопка.
    expect(telegramOpens(true, null, true)).toBe(false);
    expect(telegramOpens(true, undefined, false)).toBe(false);
  });

  it('кому панель Telegram не открыть — видит, что есть, и нигде не «Скоро» (владелец, 22.12.2026)', () => {
    const ready = { ready: true };
    // Каталог спрашивает только создатель: у остальных его ответа нет никогда.
    expect(telegramFact(t, false, undefined, false)).toBe('Подключает создатель встречи');
    expect(telegramFact(t, false, undefined, true)).toBe('Встреча привязана к беседе Telegram');
    expect(telegramFact(t, true, null, true)).toBe('Встреча привязана к беседе Telegram');
    expect(telegramFact(t, true, null, false)).toBe('Сейчас недоступно на этом сервере');
    expect(telegramFact(t, true, { ready: false }, false)).toBe('Сейчас недоступно на этом сервере');
    // Ответа ещё нет — обычная подсказка, а не «недоступно» на миг перед кнопкой.
    expect(telegramFact(t, true, undefined, false)).toBe(shelfHint(t, 'telegram'));
    expect(telegramOpens(true, ready, false)).toBe(true);
  });

  it('подсказка музыки называет включённые источники', () => {
    expect(musicHint(t, ['telegram', 'yandex', 'youtube'])).toBe('YouTube, Яндекс Музыка');
    expect(musicHint(t, ['yandex'])).toBe('Яндекс Музыка');
    expect(musicHint(t, ['youtube'])).toBe('YouTube');
    expect(musicHint(t, [])).toBe('Общая очередь на всю встречу');
  });
});
