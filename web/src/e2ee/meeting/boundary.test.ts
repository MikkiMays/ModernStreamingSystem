// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Граница шифрования. Открытой встрече оно не стоит ни байта, пока ни один файл снаружи не импортирует его статически:
 * сборщик унёс бы слой в общую часть страницы. Продукт знает о нём один договор — `core/meeting-encryption.ts`, — и
 * оттуда же грузит связку, только для шифрованной встречи, и проверку умения, только когда сервер такие встречи
 * предлагает; ни значений, ни видов из `e2ee/` у него нет. Связка знает встречу, а встреча отдаёт ей канал
 * (`core/e2ee-wire.ts`). Слой медиа со встречей ничего не знает об оболочке ключей — между ними только договор
 * `MediaKeys`.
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

const sources = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .map((file) => ({ file, text: readFileSync(join(SRC, file), 'utf8') }));
/** Сам продукт, без тестов. */
const product = sources.filter(({ file }) => !/\.test\.tsx?$/.test(file));
const files = sources
  // Разбирать есть смысл только те, где граница вообще названа.
  .filter(({ file, text }) => file.startsWith('e2ee/') || text.includes('e2ee'))
  .map(({ file, text }) => ({ file, ...importsOf(file, text) }));

const CHECK_PAGE = 'ui/e2ee-check/';
const inside = (file: string) => file.startsWith('e2ee/') || file.startsWith(CHECK_PAGE);

/** Тест, который сверяет разбор ссылки в продукте с разбором модуля ключей: в страницу он не попадает. */
const AGREEMENT = 'core/link-fragment.test.ts';
/** Соседи связки в `core/`: их зовёт она, а не они её. */
const NEIGHBOURS = [
  'core/chat-view.ts',
  'core/e2ee-wire.ts',
  'core/file-name.ts',
  'core/link-fragment.ts',
  'core/meeting-mode.ts',
  'core/participant-name.ts',
];
/** Сторона ключей в связке — поимённо: сама связка, её память и хранилище, транспорт сеанса, проверка умения. Всё прочее
 *  об оболочке ключей не знает. */
const KEYS = [
  ...['index', 'rejoins', 'state', 'transport', 'capability', 'testing', 'testing-room', 'testing-seals'],
  'testing-stage',
  ...['chat', 'chat-history', 'chat-list', 'chat-past', 'chat-send', 'chat-files'],
].map((name) => `e2ee/meeting/${name}`);
/** Тест, где настоящие части собраны вместе. */
const TOGETHER = ['together', 'chat-together', 'chat-files-together'].map(
  (name) => `e2ee/meeting/${name}.test.ts`,
);
const onKeysSide = (file: string) =>
  TOGETHER.includes(file) ||
  KEYS.some((name) => [`${name}.ts`, `${name}.test.ts`, `${name}-shell.test.ts`].includes(file));
/** Двери продукта к шифрованию: все — ленивые и все — в одном файле. */
const DOORS = ['e2ee/meeting', 'e2ee/meeting/capability'].map(
  (door) => `core/meeting-encryption.ts → ${door}`,
);

/** Кто в связке говорит «впустить»: сеанс ключей слышит это один раз, прочие — передают действие человека связке. */
const APPROVALS = [
  'debug.ts: store.get()?.approve',
  // Одна функция — хранилищу интерфейса и встрече; она и зовёт сеанс.
  'index.ts: this.approve',
  'index.ts: this.approve',
  'index.ts: this.session?.approve',
].map((call) => `e2ee/meeting/${call}`);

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

  it('лениво его зовёт один файл продукта: связку и проверку умения; прочая дверь — страница самопроверки', () => {
    const crossing = files
      .filter(({ file }) => !inside(file) && !/\.test\.tsx?$/.test(file))
      .flatMap(({ file, lazy }) =>
        lazy.filter((what) => what.startsWith('e2ee/')).map((what) => `${file} → ${what}`),
      );
    expect(crossing).toEqual(DOORS);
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

  it('умение объявляет и связку зовёт только основное приложение: гость, Telegram и самопроверка — нет', () => {
    for (const where of ['guest/GuestPage.tsx', 'telegram/TelegramApp.tsx', `${CHECK_PAGE}E2eeCheck.tsx`])
      expect(product.map(({ file }) => file)).toContain(where);
    const naming = product
      .filter(({ text }) => /\b(allowEncryption|encryptMeeting)\b/.test(text))
      .map(({ file }) => file);
    expect(naming.sort()).toEqual(['App.tsx', 'core/meeting-encryption.ts']);
  });

  it('впустить человека сеанс ключей просят в одном месте — там, куда приходит его действие', () => {
    const calls: string[] = [];
    for (const { file, text } of product.filter((one) => one.file.startsWith('e2ee/meeting/'))) {
      const visit = (node: ts.Node) => {
        // И вызов, и взятая ссылка на функцию: дальше её позвал бы кто угодно.
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'approve')
          calls.push(`${file}: ${node.getText()}`);
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    }
    expect(calls.sort()).toEqual(APPROVALS);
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
