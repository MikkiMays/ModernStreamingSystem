import { afterEach, describe, expect, it } from 'vitest';
import { applyTheme, readTheme, saveTheme, themeBase, withBase } from './theme';

afterEach(() => localStorage.clear());

describe('тема', () => {
  it('по умолчанию зимой новогодняя, в остальное время тёмная', () => {
    expect(readTheme(new Date(2026, 11, 22))).toBe('newyear');
    expect(readTheme(new Date(2027, 0, 31))).toBe('newyear');
    expect(readTheme(new Date(2027, 1, 1))).toBe('dark');
  });
  it('основа без отметки о выборе — записалась сама: действует тема по умолчанию; светлая — выбор', () => {
    for (const base of ['system', 'dark']) {
      localStorage.setItem('cord:theme', base);
      expect(readTheme(new Date(2027, 5, 1))).toBe('dark');
      expect(readTheme(new Date(2026, 11, 22))).toBe('newyear');
    }
    localStorage.setItem('cord:theme', 'light');
    expect(readTheme(new Date(2026, 11, 22))).toBe('light');
  });
  it('выбранное человеком сезон не меняет', () => {
    for (const theme of ['system', 'dark', 'light', 'dusk'] as const) {
      saveTheme(theme);
      expect(readTheme(new Date(2026, 11, 22))).toBe(theme);
    }
  });
  it('палитра хранится рядом с основой и переживает запуск клиента Windows', () => {
    saveTheme('newyear');
    expect(localStorage.getItem('cord:theme')).toBe('dark');
    expect(readTheme()).toBe('newyear');
    localStorage.setItem('cord:theme', 'light');
    expect(readTheme()).toBe('light');
  });
  it('команда клиента Windows меняет основу, но не сбрасывает палитру на той же основе', () => {
    expect(withBase('dusk', 'dark')).toBe('dusk');
    expect(withBase('dusk', 'light')).toBe('light');
    expect(themeBase('mint')).toBe('light');
  });
  it('документ получает основу и палитру; обычная тема палитру снимает', () => {
    const root = document.createElement('html');
    applyTheme('wave', root);
    expect(root.dataset).toMatchObject({ theme: 'dark', palette: 'wave' });
    applyTheme('light', root);
    expect(root.dataset.palette).toBeUndefined();
  });
  it('чужое значение — тема по умолчанию', () => {
    localStorage.setItem('cord:theme', 'neon');
    expect(readTheme(new Date(2027, 5, 1))).toBe('dark');
  });
});
