import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanName } from './participant-name';
import { executable, fileName } from './file-name';

describe('имя файла', () => {
  it.each([
    ['отчёт за май.pdf', 'отчёт за май.pdf'],
    ['  два   пробела\u00a0и\u3000ещё .txt', 'два пробела и ещё .txt'],
    ['../../etc/passwd', '.._.._etc_passwd'],
    ['C:\\Users\\a.txt', 'C:_Users_a.txt'],
    ['счёт\u202efdp.exe', 'счётfdp.exe'],
    ['a\u2066b\u2069c\u200e\u200f\u061cd.txt', 'abcd.txt'],
    ['строка\nдругая\tтретья.txt', 'строка другая третья.txt'],
    ['a\u0000\u0007\u009fb\u2028c\u2029d.txt', 'abcd.txt'],
    ['a\u200b\u2060\ufeff\u00ad\u034f\u3164\u{e0041}b.txt', 'ab.txt'],
    ['половина \ud83d.txt', 'половина .txt'],
    ['клетки\u2800\u2800\u2800.txt', 'клетки .txt'],
    ['setup.exe. . .', 'setup.exe'],
    ['setup.exe\u202e. ', 'setup.exe'],
    ['e\u0301.txt', '\u00e9.txt'],
    ['.gitignore', '.gitignore'],
  ])('%j → %j', (given, clean) => expect(fileName(given)).toBe(clean));

  it.each(['', '   ', '\u202e\u200b', '...', '\u2800'])('ничего не осталось (%j) — «файл»', (given) =>
    expect(fileName(given)).toBe('файл'),
  );

  it('чистое остаётся собой: вычистить второй раз — то же имя', () => {
    for (const given of ['a/b\\c .exe .', 'x'.repeat(300) + '.exe.' + 'y'.repeat(300), 'я . . . б', ' .a. '])
      expect(fileName(fileName(given))).toBe(fileName(given));
  });

  it('длинное укорочено, а расширение — прежнее; знак пополам не режется', () => {
    expect(fileName('я'.repeat(400) + '.exe')).toBe('я'.repeat(196) + '.exe');
    expect(fileName('a' + '😀'.repeat(200))).toBe('a' + '😀'.repeat(99));
    expect(fileName('a'.repeat(500)).length).toBe(200);
  });

  it('помещается в сообщение, каким бы ни было', () => {
    for (const sign of ['я', '€', '😀', 'a'])
      expect(new TextEncoder().encode(fileName(sign.repeat(1000))).length).toBeLessThanOrEqual(1024);
  });

  it('строже имени человека: чего нет там, не бывает и здесь', () => {
    for (let code = 1; code < 0x3000; code++) {
      const sign = String.fromCharCode(code);
      if (!cleanName(`a${sign}b`).includes(sign)) expect(fileName(`a${sign}b`)).not.toContain(sign);
    }
  });
});

describe('опасное расширение', () => {
  it('список — тот же, что у ядра', () => {
    const java = join('..', 'server/src/main/java/dev/mikki/stream/attachment/AttachmentService.java');
    const list = /EXECUTABLE =\s+java\.util\.Set\.of\(([^)]+)\)/.exec(readFileSync(java, 'utf8'))![1]!;
    const extensions = [...list.matchAll(/"([^"]+)"/g)].map(([, extension]) => extension!);
    expect(extensions.length).toBeGreaterThan(50);
    for (const extension of extensions) expect(executable(`a.${extension}`)).toBe(true);
    const own = /'(exe msi[^']+)' \+\s+'([^']+)'/.exec(readFileSync('src/core/file-name.ts', 'utf8'))!;
    expect(`${own[1]}${own[2]}`.split(' ').sort()).toEqual(extensions.sort());
  });

  it('решает последнее, регистр и пробелы не важны', () => {
    expect(['a.pdf.EXE', 'a. exe', '.exe'].map(executable)).toEqual([true, true, true]);
    expect(['a.exe.pdf', 'exe', 'a.', ''].map(executable)).toEqual([false, false, false, false]);
  });

  it('спрятанное за скрытыми знаками и хвостом видно: пометка — у того имени, под которым сохранят', () => {
    for (const name of [
      'a.e\u200dxe',
      'a.exe.',
      'a.exe \u202e',
      'a.exe\u2800',
      `${'x'.repeat(196)}.exe.${'b'.repeat(99)}`,
    ])
      expect(executable(fileName(name))).toBe(true);
  });
});
