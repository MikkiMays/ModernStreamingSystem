import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { check, contrast, declarations, mix, resolve, theme } from '../../scripts/check-contrast.mjs';
import { PALETTES } from '../core/theme';
import tokens from './tokens.css?raw';

/**
 * Токены — договор для всех экранных эпиков: имена, обе темы, контраст. Тёмная тема записана
 * дважды (ручной выбор и «как в системе»), и расхождение между блоками никто не заметил бы
 * глазами — только так.
 */
describe('tokens.css', () => {
  it('два тёмных блока совпадают дословно', () => {
    const manual = declarations(tokens, (s) => s === "[data-theme='dark']");
    const system = declarations(tokens, (s) => s === ":root:not([data-theme='light'])");
    expect(Object.keys(manual).length).toBeGreaterThan(20);
    expect(system).toEqual(manual);
  });

  it('светлая тема задаёт те же смысловые имена, что и тёмная', () => {
    const light = declarations(tokens, (s) => s === ":root,\n[data-theme='light']");
    const dark = declarations(tokens, (s) => s === "[data-theme='dark']");
    expect(Object.keys(light).sort()).toEqual(Object.keys(dark).sort());
  });

  it('прежние имена продолжают работать в обеих темах', () => {
    for (const name of ['light', 'dark'] as const) {
      const vars = theme(tokens, name);
      for (const legacy of [
        '--bg',
        '--surface',
        '--surface-2',
        '--text',
        '--muted',
        '--line',
        '--blue',
        '--blue-hover',
        '--blue-soft',
        '--shadow',
        '--radius',
        '--speaking',
        '--select-arrow',
      ])
        expect(resolve(vars, vars[legacy] ?? ''), `${legacy} (${name})`).toMatch(/^(#|rgb|url|\d|inset)/);
    }
  });

  it('сырые цвета читает только сам файл токенов', () => {
    const others = ['styles.css', 'accessibility.css'].map((file) =>
      readFileSync(join(process.cwd(), 'src', file), 'utf8'),
    );
    for (const css of others) expect(css).not.toMatch(/--palette-/);
  });

  it('контраст WCAG 2.2 AA выполнен в обеих темах и на сцене', () => {
    const failed = check(tokens).filter((row) => !row.ok);
    expect(
      failed,
      failed.map((r) => `${r.theme} ${r.fg} на ${r.bg}: ${r.ratio.toFixed(2)}`).join('\n'),
    ).toEqual([]);
  });

  it.each(['stage', ...Object.keys(PALETTES).map((palette) => `${palette}/stage`)])(
    'плашки, подпись и карточки шифрования читаются и поверх белого кадра: %s',
    (name) => {
      const vars = theme(tokens, name);
      const color = (name: string) => resolve(vars, vars[name]!);
      // Доля фона сцены в подложке: плашка плитки (`.video-paused`), подпись (`.person-caption`), карточка у двери
      // (`--stage-glass-strong`). Хуже белого под ними кадра не бывает.
      const over = (share: number) => mix(color('--stage-bg'), '#ffffff', share);
      const banner = mix(color('--warning'), color('--stage-tile'), 0.16);
      const texts: [string, string, number][] = [
        ['--stage-text', over(0.75), 4.5],
        ['--warning', over(0.75), 4.5],
        ['--stage-text', over(0.82), 4.5],
        ['--muted', over(0.82), 4.5],
        ['--warning', over(0.82), 4.5],
        ['--stage-text', banner, 4.5],
        ['--stage-muted', banner, 4.5],
        ['--stage-text', color('--stage-tile-2'), 4.5],
        // Имя в подписи и знак «без проверки» при нём.
        ['--stage-text', over(0.62), 4.5],
      ];
      const weak = texts
        .map(([text, back, min]) => ({ text, back, min, ratio: contrast(color(text), back) }))
        .filter(({ ratio, min }) => ratio < min);
      expect(weak).toEqual([]);
    },
  );

  it.each(['light', 'dark', ...Object.keys(PALETTES)])(
    'плита «Шифрованная встреча» читается — и под курсором, где её тон светлее: %s',
    (name) => {
      const vars = theme(tokens, name);
      const color = (name: string) => resolve(vars, vars[name]!);
      const fill = color('--sealed-fill');
      // `color-mix` в таблице пар не разбирается: доля белого берётся из самого токена.
      const white = /^color-mix\(in srgb, var\(--palette-white\) (\d+)%, var\(--sealed-fill\)\)$/;
      const hover = mix('#ffffff', fill, Number(white.exec(vars['--sealed-fill-hover']!)![1]) / 100);
      const weak = ['--on-sealed', '--sealed-quiet']
        .flatMap((text) => [fill, hover].map((back) => ({ text, back, ratio: contrast(color(text), back) })))
        .filter(({ ratio }) => ratio < 4.5);
      expect(weak).toEqual([]);
      expect(hover).not.toBe(fill);
    },
  );

  it('z-index: меню 40, диалоги 50 — как договорено', () => {
    const vars = theme(tokens, 'light');
    expect(vars['--z-menu']).toBe('40');
    expect(vars['--z-dialog']).toBe('50');
    expect(Number(vars['--z-loader'])).toBeGreaterThan(50);
    expect(Number(vars['--z-toast'])).toBeGreaterThan(Number(vars['--z-loader']));
  });
});
