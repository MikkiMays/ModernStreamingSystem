import { afterEach, describe, expect, it } from 'vitest';
import { contrast, layer, PAIRS, resolve, theme } from '../../scripts/check-contrast.mjs';
import tokens from '../styles/tokens.css?raw';
import {
  applyLook,
  CORD_LOOK,
  DEFAULT_LOOK,
  formatChoice,
  LOOK_KEY,
  LOOKS,
  lookTheme,
  parseChoice,
  readChoice,
  writeChoice,
} from './look';
import { THEME_VARS } from './theme';

/*
  Облик Mini App (волна оформления, 22.12.2026): фирменный «Cord» и «Как в Telegram». Фирменная гамма перекрывает
  токены E16 — значит, обязана держать тот же договор о контрасте, что и сами токены (`scripts/check-contrast.mjs`,
  WCAG 2.2 AA), в обеих схемах; плакат — свои пары. Выбор облика — запись `<облик>.<время>` на устройстве.
*/
const NIGHT = { bg_color: '#212d3b', text_color: '#ffffff', button_color: '#2481cc' } as const;
const DAY = { bg_color: '#ffffff', text_color: '#000000', button_color: '#3390ec' } as const;
const SCHEMES = ['dark', 'light'] as const;

describe('фирменная гамма: контраст', () => {
  for (const scheme of SCHEMES) {
    const vars: Record<string, string> = { ...theme(tokens, scheme), ...CORD_LOOK[scheme] };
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

  it('гамма перекрывает только то, что `applyTheme` умеет снять: иначе смена облика оставила бы след', () => {
    for (const scheme of SCHEMES)
      for (const name of Object.keys(CORD_LOOK[scheme]))
        expect(THEME_VARS, `${scheme} ${name}`).toContain(name);
  });

  it('обе схемы задают одни и те же имена (кроме поправки предупреждения у дня)', () => {
    const names = (scheme: 'dark' | 'light') =>
      Object.keys(CORD_LOOK[scheme])
        .filter((name) => name !== '--warning')
        .sort();
    expect(names('light')).toEqual(names('dark'));
  });
});

describe('тема облика', () => {
  it('фирменный — гамма Cord в схеме темы Telegram; «Как в Telegram» — сама тема клиента', () => {
    expect(lookTheme('cord', NIGHT)).toMatchObject({ scheme: 'dark', background: '#0e1428' });
    expect(lookTheme('cord', DAY)).toMatchObject({ scheme: 'light', background: '#eef2fb' });
    expect(lookTheme('telegram', NIGHT)).toMatchObject({ scheme: 'dark', background: '#212d3b' });
    expect(lookTheme('telegram', NIGHT).vars['--poster-from']).toBeUndefined();
    expect(DEFAULT_LOOK).toBe('cord');
    expect(LOOKS).toEqual(['cord', 'telegram']);
  });
});

describe('applyLook', () => {
  const root = document.createElement('div');
  afterEach(() => {
    root.removeAttribute('style');
    delete root.dataset.look;
  });

  it('ставит облик, схему и гамму; смена облика снимает прежнюю гамму целиком', () => {
    applyLook('cord', NIGHT, root);
    expect(root.dataset.look).toBe('cord');
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--bg')).toBe('#0e1428');
    expect(root.style.getPropertyValue('--poster-from')).toBe('#111830');
    expect(root.style.getPropertyValue('--line-strong')).toBe('#34427a');
    applyLook('telegram', NIGHT, root);
    expect(root.dataset.look).toBe('telegram');
    expect(root.style.getPropertyValue('--bg')).toBe('#212d3b');
    for (const name of Object.keys(CORD_LOOK.dark).filter((name) => name.startsWith('--poster-')))
      expect(root.style.getPropertyValue(name), name).toBe('');
    // Чего тема Telegram не задаёт, то возвращается токенам Cord, а не остаётся от фирменной гаммы.
    expect(root.style.getPropertyValue('--line-strong')).toBe('');
    expect(root.style.getPropertyValue('--surface-3')).toBe('');
  });

  it('образцы обоих обликов — у корня, каждый своими цветами, какой бы ни был выбран', () => {
    for (const look of LOOKS) {
      applyLook(look, NIGHT, root);
      expect(root.style.getPropertyValue('--look-cord-bg')).toBe('#0e1428');
      expect(root.style.getPropertyValue('--look-cord-sheet-from')).toBe('#111830');
      expect(root.style.getPropertyValue('--look-cord-sheet-to')).toBe('#2b55dd');
      expect(root.style.getPropertyValue('--look-cord-sheet-button')).toBe('#ffffff');
      expect(root.style.getPropertyValue('--look-telegram-bg')).toBe('#212d3b');
      // У «Как в Telegram» лист — ровная поверхность темы, кнопка — цвета кнопок клиента.
      expect(root.style.getPropertyValue('--look-telegram-sheet-from')).toBe(
        root.style.getPropertyValue('--look-telegram-sheet-to'),
      );
      expect(root.style.getPropertyValue('--look-telegram-sheet-from')).toBe(
        root.style.getPropertyValue('--look-telegram-card'),
      );
      expect(root.style.getPropertyValue('--look-telegram-sheet-button')).not.toBe('');
    }
    applyLook('cord', DAY, root);
    expect(root.style.getPropertyValue('--look-cord-bg')).toBe('#eef2fb');
    expect(root.style.getPropertyValue('--look-telegram-bg')).toBe('#ffffff');
  });
});

describe('запись выбора', () => {
  afterEach(() => localStorage.clear());

  it('`<облик>.<время>` туда и обратно', () => {
    expect(formatChoice({ look: 'telegram', at: 1766400000000 })).toBe('telegram.1766400000000');
    expect(parseChoice('telegram.1766400000000')).toEqual({ look: 'telegram', at: 1766400000000 });
    expect(parseChoice('cord.0')).toEqual({ look: 'cord', at: 0 });
  });

  it('пустое, чужое и испорченное — null: облик по умолчанию, а не падение', () => {
    for (const raw of [
      null,
      undefined,
      '',
      'cord',
      'cord.',
      'neon.12',
      'cord.-1',
      'cord.1e3',
      'cord.12.3',
      'cord.99999999999999999999',
      '{"look":"cord"}',
      'telegram.<script>',
    ])
      expect(parseChoice(raw), String(raw)).toBeNull();
  });

  it('устройство: запись читается обратно; ключ — свой, не профиль устройства Cord', () => {
    expect(readChoice()).toBeNull();
    writeChoice({ look: 'telegram', at: 42 });
    expect(localStorage.getItem(LOOK_KEY)).toBe('telegram.42');
    expect(readChoice()).toEqual({ look: 'telegram', at: 42 });
    expect(LOOK_KEY).toBe('cord:tg:look');
    expect(Object.keys(localStorage)).toEqual([LOOK_KEY]);
  });
});
