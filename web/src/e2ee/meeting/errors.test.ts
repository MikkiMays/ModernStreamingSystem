// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Ошибки шифрования содержимого не называют (Р-198). Необработанную ошибку страница пишет в журнал браузера, в недавние
 * ошибки и в отчёт — словами, именем, причиной и следом, — поэтому ни в одной из них не должно быть, откуда взяться
 * байтам ключа, секрету ссылки или карточке. Здесь это видно по самому коду: слова ошибки написаны заранее, а
 * подставляется в них только то, что названо поимённо ниже. Ошибки движка держит `together.test.ts`.
 */
const E2EE = fileURLToPath(new URL('../', import.meta.url));

/** Что можно подставить в слова: имена полей, числа и ответы из коротких списков. */
const WORDS: Record<string, readonly string[]> = {
  // Имя поля и его длина по спецификации; «чьи секреты»: `generation`, `pair`.
  'csk1/derive.ts': ['field', 'length', 'what'],
  // Ответ слоя: `old` или `reused`.
  'csk1/shell/media.ts': ['answer'],
  // Чего не дождалась страница проверки.
  'check/loop.ts': ['what'],
  // Причина отказа — из перечислений `StartResult` и `RejoinWhy`.
  'meeting/index.ts': ['reason', 'why'],
};
/** Помощники, которые бросают словами вызвавшего: слова обязаны быть написаны в каждом вызове. */
const HELPERS: Record<string, { name: string; words: string }> = {
  'csk1/shell/vault.ts': { name: 'this.refuse', words: 'why' },
};
/** Ошибка, пойманная не `catch`, а иначе: отказ соседнего вывода и отказ охраны, собранный строкой выше из слов. */
const CAUGHT: Record<string, string> = { 'csk1/derive.ts': 'failed.reason', 'media/guard.ts': 'error' };
/** Кто вправе отдать странице чужую ошибку, пойманную у слушателя: ему отдают номера строк и поколений, но не байты. */
const HANDS_OVER = ['media/host.ts', 'meeting/media.ts'];
/** Сборщики образцов: в продукт не попадают. */
const WORKSHOP = /(^|\/)(testing|vectors|test-kit)(\/|[-.\w]*\.ts$)/;

const files = readdirSync(E2EE, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
  .map((entry) => relative(E2EE, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .filter((file) => !WORKSHOP.test(file));

/** Где в коде ошибка могла бы назвать содержимое. */
function told(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const no = (node: ts.Node, why: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${file}:${line + 1} ${why}: ${node.getText().replace(/\s+/g, ' ').slice(0, 100)}`);
  };
  const literal = (node: ts.Expression | undefined): boolean => {
    if (!node) return false;
    if (ts.isStringLiteralLike(node) || node.getText() === HELPERS[file]?.words) return true;
    // Слова из каталога — без вставок: их тоже написали заранее.
    if (ts.isCallExpression(node) && node.expression.getText() === 't')
      return node.arguments.length === 1 && ts.isArrowFunction(node.arguments[0]!);
    return (
      ts.isTemplateExpression(node) &&
      node.templateSpans.every(({ expression }) => WORDS[file]?.includes(expression.getText()))
    );
  };
  /** Имя, которое дал ошибке ближайший `catch`. */
  const caught = (node: ts.Node, name: string): boolean => {
    for (let at: ts.Node = node; at; at = at.parent)
      if (ts.isCatchClause(at) && at.variableDeclaration?.name.getText() === name) return true;
    return false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && /(Error|Exception)$/.test(node.expression.getText())) {
      const [message, more, ...rest] = node.arguments ?? [];
      const named = node.expression.getText() === 'DOMException' ? literal(more) : !more;
      if (!literal(message) || !named || rest.length) no(node, 'words of the error');
    }
    if (ts.isThrowStatement(node) && !ts.isNewExpression(node.expression))
      if (!caught(node, node.expression.getText()) && node.expression.getText() !== CAUGHT[file])
        no(node, 'thrown');
    if (ts.isCallExpression(node)) {
      const called = node.expression.getText();
      const [first] = node.arguments;
      if (called === HELPERS[file]?.name && !node.arguments.some(ts.isStringLiteralLike))
        no(node, 'words of the helper');
      if (/^(globalThis\.|self\.|window\.)?console\b/.test(called)) no(node, 'console');
      if (/\bnoteFailure$|\bfailureText$|\bfailureDetail$/.test(called)) no(node, 'failure log');
      if (/\bnoteError$/.test(called) && !literal(first)) no(node, 'recent errors');
      if (/\breportError$/.test(called))
        if (!HANDS_OVER.includes(file) || !caught(node, first?.getText() ?? '')) no(node, 'handed over');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('ошибки шифрования содержимого не называют', () => {
  it('слова каждой написаны в коде, а подставлено в них только названное поимённо', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.flatMap((file) => told(file, readFileSync(join(E2EE, file), 'utf8')))).toEqual([]);
  });

  it.each([
    ['байты в словах', 'throw new Error(`bad key ${key}`);'],
    ['слова — переменной', 'throw new RangeError(text);'],
    ['вставка в слова из каталога', 'throw new FriendlyError(t(($) => $.chat.failed, { name }));'],
    ['причина приложена', "throw new Error('bad key', { cause: key });"],
    ['имя — переменной', "throw new DOMException('bad key', name);"],
    ['брошена не ошибка', 'throw key;'],
    ['журнал браузера', "console.warn('bad key', key);"],
    ['недавние ошибки', 'noteError(`E2EE ${key}`);'],
    ['журнал ошибок', "noteFailure('app', 'bug', error);"],
    ['чужая ошибка — странице', 'try { run(); } catch (error) { reportError(error); }'],
  ])('проверка видит: %s', (_, code) => {
    expect(told('csk1/key.ts', code)).toHaveLength(1);
  });

  it('проверка видит слова, которые помощнику дал вызвавший', () => {
    expect(told('csk1/shell/vault.ts', 'this.refuse(generation, text);')).toHaveLength(1);
  });

  it('проверка пропускает законное: слова, имя вида, пойманное и брошенное дальше', () => {
    const code = `
      try { run(); } catch (error) { throw error; }
      throw new DOMException('e2ee: no worker', 'InvalidStateError');
      throw new FriendlyError(t(($) => $.failure.places.chat));
      throw new RangeError(\`csk1: \${field} must be \${length} bytes\`);`;
    expect(told('csk1/derive.ts', code)).toEqual([]);
  });
});
