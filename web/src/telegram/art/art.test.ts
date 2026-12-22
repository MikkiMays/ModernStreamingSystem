import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COUCH, MASCOTS } from './index';

/*
  Картинки Mini App (волна оформления, 22.12.2026) — в бюджете: Mini App открывают на телефоне по мобильной сети.
  Одна картинка — не больше 45 КБ; первый экран («Главная»: волны листа и один маскот) — не больше 90 КБ; остальные
  приходят только со своим экраном. Происхождение каждой — `README.md` рядом.
*/
const DIR = join(process.cwd(), 'src', 'telegram', 'art');
const files = readdirSync(DIR).filter((name) => /\.(webp|avif|png|jpe?g|svg)$/.test(name));
const size = (name: string) => statSync(join(DIR, name)).size;
const KB = 1024;

/** Размер картинки WebP (VP8/VP8L/VP8X) из заголовка файла — чтобы сверить его с тем, что стоит в разметке. */
function webpSize(name: string): { width: number; height: number } {
  const bytes = readFileSync(join(DIR, name));
  const chunk = bytes.toString('latin1', 12, 16);
  if (chunk === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  if (chunk === 'VP8L') {
    const bits = bytes.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
}

describe('картинки Mini App: вес и происхождение', () => {
  it('только webp — и каждая не тяжелее 45 КБ', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      expect(name, 'формат').toMatch(/\.webp$/);
      expect(size(name), name).toBeLessThanOrEqual(45 * KB);
    }
  });

  it('первый экран — волны листа и самый тяжёлый маскот «Главной» — не тяжелее 90 КБ', () => {
    // «Главная» показывает один плакат: радуется (идёт встреча), готов (тихо) или машет (бесед нет).
    const heaviest = Math.max(...['cheer', 'ready', 'wave'].map((pose) => size(`${pose}.webp`)));
    expect(size('waves.webp') + heaviest).toBeLessThanOrEqual(90 * KB);
  });

  it('у каждой позы — свой файл; размеры в разметке — настоящие размеры файла (вёрстка не прыгает)', () => {
    for (const [pose, picture] of Object.entries({ ...MASCOTS, couch: COUCH })) {
      expect(files, pose).toContain(`${pose}.webp`);
      expect({ width: picture.width, height: picture.height }, pose).toEqual(webpSize(`${pose}.webp`));
      expect(picture.src, pose).toBeTruthy();
    }
  });

  it('лишних картинок в папке нет: каждая чем-то показана', () => {
    expect(files.sort()).toEqual(
      [...Object.keys(MASCOTS), 'couch', 'waves'].map((name) => `${name}.webp`).sort(),
    );
  });

  it('происхождение каждой картинки записано в README', () => {
    const readme = readFileSync(join(DIR, 'README.md'), 'utf8');
    for (const name of files) expect(readme, name).toContain(name);
  });
});
