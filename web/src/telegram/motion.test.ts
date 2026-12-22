import { describe, expect, it } from 'vitest';
import art from './art/art.css?raw';
import hub from './hub/hub.css?raw';
import css from './motion.css?raw';

/*
  Движение Mini App (волна оформления, 22.12.2026) — `motion.css`. Правила, которые легко нарушить правкой и не
  заметить глазами: двигаются только `transform` и `opacity` (слабый Android), всё движение — под
  `prefers-reduced-motion: no-preference`, пружины `linear()` — под `@supports` с запасной кривой, слабому устройству —
  облегчение.
*/
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Тело блока, который начинается с `head` (до парной закрывающей скобки). */
function block(text: string, head: string): string {
  const start = text.indexOf(head);
  expect(start, head).toBeGreaterThanOrEqual(0);
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === '{') depth++;
    if (text[index] === '}' && --depth === 0) return text.slice(open + 1, index);
  }
  throw new Error(`блок не закрыт: ${head}`);
}

describe('motion.css', () => {
  it('кадры двигают только transform и opacity', () => {
    const frames = [...plain.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)].map((found) => found[1]!);
    expect(frames.length).toBeGreaterThan(5);
    for (const name of frames) {
      const body = block(plain, `@keyframes ${name}`);
      const properties = [...body.matchAll(/([\w-]+)\s*:/g)].map((found) => found[1]);
      for (const property of properties)
        expect(['transform', 'opacity'], `${name}: ${property}`).toContain(property);
    }
  });

  it('переходы — только transform и opacity (и цвет фона кнопки, который не трогает раскладку)', () => {
    for (const [, value] of plain.matchAll(/transition:\s*([^;]+);/g)) {
      const properties = value!
        .split(/,(?![^(]*\))/)
        .map((part) => part.trim().split(/\s+/)[0]!)
        .filter((name) => name !== 'none');
      for (const property of properties)
        expect(['transform', 'opacity', 'background-color', 'color'], value).toContain(property);
    }
  });

  it('вне prefers-reduced-motion: no-preference движения нет: ни animation, ни transition', () => {
    const motion = block(plain, '@media (prefers-reduced-motion: no-preference)');
    const outside = plain.replace(motion, '');
    // Вне блока — только выключатели слабого устройства и короткое проявление вместо въезда.
    for (const [declaration] of outside.matchAll(/(animation|transition)\s*:[^;]+;/g))
      expect(declaration).toMatch(/:\s*(none|tg-fade\b)/);
    expect(motion).toContain('animation:');
    expect(motion).toContain('transition:');
  });

  it('пружины linear() — только под @supports; без него — кривые Безье с тем же именем', () => {
    const supported = block(plain, '@supports (animation-timing-function: linear(0, 1))');
    const fallback = plain.replace(supported, '');
    expect(fallback).not.toMatch(/linear\(\s*0\s*,\s*[\d.]+\s*[\d.%]*\s*,/);
    for (const spring of ['bouncy', 'snap', 'soft']) {
      expect(fallback, spring).toMatch(new RegExp(`--tg-spring-${spring}:\\s*cubic-bezier\\(`));
      expect(supported, spring).toMatch(new RegExp(`--tg-spring-${spring}:\\s*linear\\(`));
      // Кривая и её время ходят парой: у пружины время своё.
      expect(fallback, spring).toMatch(new RegExp(`--tg-spring-${spring}-time:\\s*\\d+ms`));
      expect(supported, spring).toMatch(new RegExp(`--tg-spring-${spring}-time:\\s*\\d+ms`));
    }
  });

  it('пружина приходит ровно в 1: кнопка не остаётся увеличенной', () => {
    const supported = block(plain, '@supports (animation-timing-function: linear(0, 1))');
    for (const [, points] of supported.matchAll(/linear\(([^)]+)\)/g)) {
      const values = points!.split(',').map((point) => Number(point.trim().split(/\s+/)[0]));
      expect(values[0]).toBe(0);
      expect(values.at(-1)).toBe(1);
      // Перелёт есть (это пружина), но небольшой: не дальше четверти пути.
      expect(Math.max(...values)).toBeGreaterThan(1);
      expect(Math.max(...values)).toBeLessThan(1.25);
    }
  });

  it('слабому Android (data-perf="low") — без размытия панели, без бесконечных колец и без въезда маскота', () => {
    expect(plain).toMatch(/:root\[data-perf='low'\] \.tg-tabbar\s*\{[^}]*backdrop-filter:\s*none/);
    expect(plain).toMatch(/:root\[data-perf='low'\] \.tg-live-dot::after\s*\{[^}]*content:\s*none/);
    expect(plain).toMatch(/:root\[data-perf='low'\][^{]*\.tg-poster__mascot[^{]*\{[^}]*animation:\s*none/);
  });

  it('бесконечное движение одно — кольцо точки «идёт» на плакате', () => {
    const endless = [...plain.matchAll(/animation:\s*([\w-]+)[^;]*\binfinite\b/g)].map((found) => found[1]);
    expect(endless).toEqual(['tg-live-ring']);
  });
});

describe('облик в стилях: цвета — токенами и переменными облика', () => {
  it('в стилях плаката, хаба и движения нет цветов числами (кроме маски волн)', () => {
    for (const [name, text] of Object.entries({ art, hub, motion: css })) {
      const body = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/mask-image:[^;]+;/g, '');
      expect(body.match(/#[0-9a-f]{3,8}\b/gi) ?? [], name).toEqual([]);
    }
  });

  it('фирменный плакат — только у data-look="cord": у «Как в Telegram» волны не просятся', () => {
    const body = art.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [rule] of body.matchAll(/[^{}]+\{[^{}]*waves\.webp[^{}]*\}/g))
      expect(rule).toContain(":root[data-look='cord']");
    expect(body).toContain('waves.webp');
  });
});
