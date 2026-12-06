import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.join(process.cwd(), 'src', 'admin');

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* sources(full);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) yield full;
  }
}

/**
 * Слой переводов приложения в пульте не поднимается: компонент, который зовёт `useTranslation`, пишет в консоль
 * предупреждение и показывает сырой ключ. Пульт берёт набор продукта только по файлам без слов (`kit/index.ts`).
 */
describe('набор пульта', () => {
  const files = [...sources(root)];

  it('ни один файл пульта не зовёт react-i18next и не берёт набор продукта целиком', () => {
    const offenders = files.filter((file) => {
      const code = readFileSync(file, 'utf8');
      return (
        /from 'react-i18next'/.test(code) ||
        /from '(\.\.\/)+ui\/kit'/.test(code) ||
        /from '(\.\.\/)+ui\/lazy-part'/.test(code)
      );
    });
    expect(offenders.map((file) => path.relative(root, file))).toEqual([]);
  });

  it('файлы набора продукта, которые берёт пульт, сами не зовут react-i18next', () => {
    const kit = readFileSync(path.join(root, 'kit/index.ts'), 'utf8');
    const borrowed = [...kit.matchAll(/from '\.\.\/\.\.\/ui\/kit\/(\w+)'/g)].map((m) => m[1]);
    expect(borrowed.length).toBeGreaterThan(5);
    const kitDir = path.join(root, '../ui/kit');
    for (const name of borrowed) {
      const file = ['.tsx', '.ts']
        .map((ext) => path.join(kitDir, name + ext))
        .find((f) => {
          try {
            return statSync(f).isFile();
          } catch {
            return false;
          }
        })!;
      const code = readFileSync(file, 'utf8');
      expect(code, name).not.toMatch(/react-i18next/);
      // И то, что этот файл сам берёт из набора, — тоже без переводов (Switch → HintIcon).
      for (const [, dep] of code.matchAll(/from '\.\/(\w+)'/g)) {
        const depFile = ['.tsx', '.ts']
          .map((ext) => path.join(kitDir, dep + ext))
          .find((f) => {
            try {
              return statSync(f).isFile();
            } catch {
              return false;
            }
          });
        if (depFile) expect(readFileSync(depFile, 'utf8'), `${name} → ${dep}`).not.toMatch(/react-i18next/);
      }
    }
  });
});
