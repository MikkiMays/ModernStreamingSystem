import { describe, expect, it } from 'vitest';
import { contrast, layer, PAIRS, resolve, theme } from '../../scripts/check-contrast.mjs';
import tokens from '../styles/tokens.css?raw';
import { applyTheme, cordTheme, GAMMA } from './theme';

/*
  Тема Mini App: гамма Cord в схеме темы Telegram. Гамма перекрывает токены E16 — значит, обязана держать тот же договор
  о контрасте, что и сами токены (`scripts/check-contrast.mjs`, WCAG 2.2 AA), в обеих схемах; плакат — свои пары.
*/
const SCHEMES = ['dark', 'light'] as const;

describe('гамма Mini App: контраст', () => {
  for (const scheme of SCHEMES) {
    const vars: Record<string, string> = { ...theme(tokens, scheme), ...GAMMA[scheme] };
    const color = (name: string) => resolve(vars, vars[name] ?? name);
    const value = (name: string) => {
      const [top, base] = name.split(' over ');
      return base ? layer(color(top!), color(base)) : color(top!);
    };

    it(`${scheme}: каждая пара договора токенов держит свой порог и с гаммой Cord`, () => {
      const failed = PAIRS[scheme]
        .map(([fg, bg, min]) => ({ fg, bg, min, ratio: contrast(value(fg), value(bg)) }))
        .filter((pair) => pair.ratio < pair.min)
        .map((pair) => `${pair.fg} на ${pair.bg}: ${pair.ratio.toFixed(2)} < ${pair.min}`);
      expect(failed).toEqual([]);
    });

    it(`${scheme}: плакат — текст, подпись и кнопка читаются на всём листе, от тёмного края до светлого`, () => {
      for (const stop of ['--poster-from', '--poster-mid', '--poster-to']) {
        expect(contrast(color('--poster-ink'), color(stop)), `заголовок на ${stop}`).toBeGreaterThanOrEqual(
          4.5,
        );
        expect(contrast(color('--poster-muted'), color(stop)), `подпись на ${stop}`).toBeGreaterThanOrEqual(
          4.5,
        );
        // Точка «идёт» и кольцо лиц — знак, не текст: 3:1 (WCAG 1.4.11).
        expect(contrast(color('--poster-live'), color(stop)), `«идёт» на ${stop}`).toBeGreaterThanOrEqual(3);
        // Белая кнопка видна на листе как фигура.
        expect(contrast(color('--poster-button'), color(stop)), `кнопка на ${stop}`).toBeGreaterThanOrEqual(
          3,
        );
      }
      expect(contrast(color('--poster-button-ink'), color('--poster-button'))).toBeGreaterThanOrEqual(4.5);
    });

    it(`${scheme}: ступени поверхностей различимы — карточка не сливается с фоном, плашка вкладки — с панелью`, () => {
      expect(color('--surface-1')).not.toBe(color('--bg'));
      expect(color('--surface-2')).not.toBe(color('--surface-1'));
      expect(color('--accent-soft')).not.toBe(color('--surface-1'));
    });
  }

  it('обе схемы задают одни и те же имена (кроме поправки предупреждения у дня)', () => {
    const names = (scheme: 'dark' | 'light') =>
      Object.keys(GAMMA[scheme])
        .filter((name) => name !== '--warning')
        .sort();
    expect(names('light')).toEqual(names('dark'));
  });
});

describe('cordTheme: от Telegram — только схема', () => {
  it.each([
    ['ночная Android', '#212d3b'],
    ['ночная iOS', '#000000'],
    ['своя тёмная, три знака', '#123'],
  ])('%s — ночь Cord', (_name, bg_color) => {
    expect(cordTheme({ bg_color })).toEqual({ scheme: 'dark', vars: GAMMA.dark, background: '#0e1428' });
  });

  it.each([
    ['дневная', '#ffffff'],
    ['прописными, три знака', '#FFF'],
    ['своя светлая', '#e4d8c0'],
  ])('%s — день Cord', (_name, bg_color) => {
    expect(cordTheme({ bg_color })).toEqual({ scheme: 'light', vars: GAMMA.light, background: '#eef2fb' });
  });

  it('без фона или с мусором — ночь, как загрузка', () => {
    for (const bg_color of [undefined, '', 'red', 'url(x)', '#ffff', '#gggggg'])
      expect(cordTheme({ bg_color }).scheme, String(bg_color)).toBe('dark');
  });

  it('цвета темы Telegram в гамму не попадают', () => {
    const params = { bg_color: '#ffffff', text_color: '#ff0000', button_color: '#3390ec' };
    expect(cordTheme(params).vars).toEqual(GAMMA.light);
  });
});

describe('applyTheme', () => {
  it('ставит схему, гамму и фон; смена на ходу оставляет у корня только переменные последней схемы', () => {
    const root = document.createElement('div');
    const applied = () =>
      Object.fromEntries(
        Object.keys({ ...GAMMA.dark, ...GAMMA.light })
          .map((name) => [name, root.style.getPropertyValue(name)] as const)
          .filter(([, value]) => value),
      );
    for (const bg_color of ['#ffffff', '#000000', '#ffffff', '#212d3b']) {
      const next = cordTheme({ bg_color });
      applyTheme(next, root);
      expect(root.dataset.theme).toBe(next.scheme);
      expect(applied()).toEqual(next.vars);
    }
    expect(root.style.background).toBe('rgb(14, 20, 40)');
  });
});
