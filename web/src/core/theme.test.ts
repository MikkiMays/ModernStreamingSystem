import { afterEach, describe, expect, it } from 'vitest';
import { applyTheme, readTheme, saveTheme, themeBase, withBase } from './theme';

afterEach(() => localStorage.clear());

describe('тема', () => {
  it('по умолчанию тёмная — и у того, кому «как в системе» записалось само', () => {
    expect(readTheme()).toBe('dark');
    localStorage.setItem('cord:theme', 'system');
    expect(readTheme()).toBe('dark');
  });
  it('выбранное «как в системе» и светлая остаются', () => {
    saveTheme('system');
    expect(readTheme()).toBe('system');
    localStorage.clear();
    localStorage.setItem('cord:theme', 'light');
    expect(readTheme()).toBe('light');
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
  it('чужое значение — тёмная', () => {
    localStorage.setItem('cord:theme', 'neon');
    expect(readTheme()).toBe('dark');
  });
});
