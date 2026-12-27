// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Граница шифрования. Открытой встрече оно не стоит ни байта, пока ни один файл снаружи не импортирует его статически:
 * сборщик унёс бы слой в общую часть страницы. Продукт о нём и не знает — ни значением, ни видом: связка знает встречу,
 * а встреча отдаёт ей канал (`core/e2ee-wire.ts`). А связка медиа со встречей ничего не знает об оболочке ключей — между
 * ними только договор `MediaKeys`.
 */

const SRC = fileURLToPath(new URL('../../', import.meta.url));

interface Imports {
  /** `import … from`, `export … from`; виды тоже: договор живёт на стороне `media/`, и оттуда сюда не ссылаются. */
  fixed: string[];
  /** `import(…)` — и значением, и видом; `new URL('…', import.meta.url)` — адрес воркера. */
  lazy: string[];
}

/** Что импортирует файл; относительные пути — от `src/`. */
function importsOf(file: string, text: string): Imports {
  const found: Imports = { fixed: [], lazy: [] };
  const from = (node: ts.Node | undefined) => {
    if (!node || !ts.isStringLiteralLike(node)) return [];
    return [node.text.startsWith('.') ? posix.join(posix.dirname(file), node.text) : node.text];
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      found.fixed.push(...from(node.moduleSpecifier));
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      found.lazy.push(...from(node.arguments[0]));
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      found.lazy.push(...from(node.argument.literal));
    else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const [address] = from(node.arguments?.[0]);
      if (address?.startsWith('e2ee/')) found.lazy.push(address);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false));
  return found;
}

const files = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .map((file) => ({ file, text: readFileSync(join(SRC, file), 'utf8') }))
  // Разбирать есть смысл только те, где граница вообще названа.
  .filter(({ file, text }) => file.startsWith('e2ee/') || text.includes('e2ee'))
  .map(({ file, text }) => ({ file, ...importsOf(file, text) }));

const CHECK_PAGE = 'ui/e2ee-check/';
const inside = (file: string) => file.startsWith('e2ee/') || file.startsWith(CHECK_PAGE);

/** Тест, который сверяет разбор ссылки в продукте с разбором модуля ключей: в страницу он не попадает. */
const AGREEMENT = 'core/link-fragment.test.ts';
/** Соседи связки в `core/`: их зовёт она, а не они её. */
const NEIGHBOURS = ['core/e2ee-wire.ts', 'core/link-fragment.ts', 'core/meeting-mode.ts'];
/** Сторона ключей в связке — поимённо: транспорт сеанса и проверка умения. Всё прочее об оболочке ключей не знает. */
const KEYS = ['e2ee/meeting/transport', 'e2ee/meeting/capability'];
const onKeysSide = (file: string) =>
  KEYS.some((name) => [`${name}.ts`, `${name}.test.ts`, `${name}-shell.test.ts`].includes(file));

describe('граница шифрования', () => {
  it('разбор видит все способы импортировать и не путает статический с ленивым', () => {
    const text = [
      "import { a } from '../e2ee/one';",
      "import type { B } from '../e2ee/two';",
      "import '../e2ee/three';",
      "export * from '../e2ee/four';",
      "const five = () => import('../e2ee/five');",
      "type Six = import('../e2ee/six').Six;",
      "import x from 'package';",
      "// import y from '../e2ee/comment';",
      'const z = "import q from \'../e2ee/string\'";',
      "new Worker(new URL('../e2ee/seven.ts', import.meta.url));",
      "new URL('../e2ee-wire', here);",
    ].join('\r\n');
    expect(importsOf('media/some.ts', text)).toEqual({
      fixed: ['e2ee/one', 'e2ee/two', 'e2ee/three', 'e2ee/four', 'package'],
      lazy: ['e2ee/five', 'e2ee/six', 'e2ee/seven.ts'],
    });
    expect(files.length).toBeGreaterThan(50);
  });

  it('снаружи шифрование статически не импортирует никто', () => {
    const crossing = files
      .filter(({ file }) => !inside(file) && file !== AGREEMENT)
      .flatMap(({ file, fixed }) => fixed.filter(inside).map((what) => `${file} → ${what}`));
    expect(crossing).toEqual([]);
  });

  it('продукт не зовёт его и лениво: страница самопроверки — единственная дверь', () => {
    const crossing = files
      .filter(({ file }) => !inside(file) && !/\.test\.tsx?$/.test(file))
      .flatMap(({ file, lazy }) =>
        lazy.filter((what) => what.startsWith('e2ee/')).map((what) => `${file} → ${what}`),
      );
    expect(crossing).toEqual([]);
  });

  it.each(NEIGHBOURS)('%s — на стороне продукта: из шифрования не импортирует ничего', (file) => {
    const { fixed, lazy } = importsOf(file, readFileSync(join(SRC, file), 'utf8'));
    expect([...fixed, ...lazy].filter(inside)).toEqual([]);
  });

  it('странице самопроверки — только сама самопроверка', () => {
    const used = files
      .filter(({ file }) => file.startsWith(CHECK_PAGE))
      .flatMap(({ fixed, lazy }) => [...fixed, ...lazy])
      .filter((what) => what.startsWith('e2ee/'));
    expect([...new Set(used)].sort()).toEqual(['e2ee/check/judge', 'e2ee/check/run']);
  });

  it('связка медиа не знает об оболочке ключей', () => {
    const crossing = files
      .filter(({ file }) => file.startsWith('e2ee/meeting/') && !onKeysSide(file))
      .flatMap(({ file, fixed, lazy }) =>
        [...fixed, ...lazy]
          // И через соседа со стороны ключей — тоже нельзя.
          .filter((what) => /^e2ee\/csk1(\/|$)/.test(what) || KEYS.includes(what))
          .map((what) => `${file} → ${what}`),
      );
    expect(crossing).toEqual([]);
  });
});
