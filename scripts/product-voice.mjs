// Голос продукта (T54): в том, что видит человек, нет ссылок на исходники и «поставь себе».
//
//   node scripts/product-voice.mjs        # CI: находки — ошибка, по строке на каждую
//
// Cord — продукт, а не open-source (решение владельца 18.10.2026): репозитории приватные, и ссылка
// на них для человека — 404. Проверяются тексты, которые человек читает: каталоги переводов веба,
// `index.html`, манифест и `robots.txt`, тексты отказов ядра (`contracts/errors.json`), строки
// Telegram-бота (`services/telegram`) и адреса в коде веба. Внутренние `docs/` и комментарии не проверяются — их не видят.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Что не говорит продукт — и почему. Слова — корнями: «свой сервер», «своего сервера». */
export const FORBIDDEN = [
  [/github\.com|gitlab\.com|bitbucket\.org|codeberg\.org/i, "ссылка на хостинг исходников"],
  [/исходн\S*\s+код|исходник/i, "«исходный код»"],
  [/open[\s-]?source|опен[\s-]?сорс|открыт\S*\s+исходн/i, "«open-source»"],
  [/постав\S*\s+(себе|у себя)|установ\S*\s+(себе|у себя)\s+(сервер|cord)/i, "«поставь себе»"],
  [/(^|[^а-яё])сво(й|его|ём|ем|ему|им)\s+сервер/i, "«свой сервер»"],
  // «адрес сервера» — просьба ввести адрес; «адрес сервер не хранит» — про приватность, это можно.
  [/адрес\S*\s+сервер(а|ов|у|ом|ах)(?![а-яё])/i, "«адрес сервера»"],
  [/setup\.sh|update\.sh/i, "скрипты развёртывания"],
  [/репозитори/i, "«репозиторий»"],
];

/** Находки в одной строке текста: `[{reason, text}]`. */
export function check(text) {
  return FORBIDDEN.filter(([pattern]) => pattern.test(text)).map(([, reason]) => ({
    reason,
    text,
  }));
}

/** Все строковые значения JSON с путём ключа. */
export function* jsonStrings(value, at = "") {
  if (typeof value === "string") yield [at, value];
  else if (Array.isArray(value))
    for (const [i, item] of value.entries()) yield* jsonStrings(item, `${at}[${i}]`);
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value))
      yield* jsonStrings(item, at ? `${at}.${key}` : key);
}

/**
 * Строковые литералы Go — то, что бот может сказать человеку: `[[номер строки, литерал]]`. Комментарии
 * пропускаются целиком (в них бывают и кавычки, и адреса), пути импорта — тоже: `github.com/…` модуля
 * человек не видит. Импорты gofmt пишет по одному на строку — блок `import (…)` узнаётся по строкам.
 */
export function goText(source) {
  const imports = new Set();
  let block = false;
  source.split("\n").forEach((line, i) => {
    const code = line.trim();
    if (block || /^import\s/.test(code)) imports.add(i + 1);
    if (/^import\s*\($/.test(code)) block = true;
    else if (block && code === ")") block = false;
  });
  const out = [];
  let line = 1;
  for (let i = 0; i < source.length; ) {
    const two = source.slice(i, i + 2);
    let end;
    if (two === "//") end = source.indexOf("\n", i);
    else if (two === "/*") end = source.indexOf("*/", i + 2) + 2;
    else if (source[i] === "`") end = source.indexOf("`", i + 1) + 1;
    else if (source[i] === '"' || source[i] === "'") {
      end = i + 1;
      while (end < source.length && source[end] !== source[i] && source[end] !== "\n")
        end += source[end] === "\\" ? 2 : 1;
      end += 1;
    } else {
      if (source[i] === "\n") line++;
      i++;
      continue;
    }
    if (end <= i) end = source.length;
    const token = source.slice(i, end);
    if ((token[0] === '"' || token[0] === "`") && !imports.has(line)) out.push([line, token]);
    line += token.split("\n").length - 1;
    i = end;
  }
  return out;
}

function* files(dir, test) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "node_modules") yield* files(full, test);
    } else if (test(full)) yield full;
  }
}

/** Все находки по репозиторию: `[{where, reason, text}]`. */
export function findings(root) {
  const out = [];
  const add = (where, text) => {
    for (const found of check(text)) out.push({ where, ...found });
  };
  const rel = (file) => path.relative(root, file).replaceAll("\\", "/");

  const locales = path.join(root, "web/src/i18n/locales");
  for (const file of files(locales, (f) => f.endsWith(".json")))
    for (const [key, text] of jsonStrings(JSON.parse(readFileSync(file, "utf8"))))
      add(`${rel(file)}: ${key}`, text);

  const errors = path.join(root, "contracts/errors.json");
  for (const [key, text] of jsonStrings(JSON.parse(readFileSync(errors, "utf8"))))
    add(`${rel(errors)}: ${key}`, text);

  for (const page of ["web/index.html", "web/public/manifest.webmanifest", "web/public/robots.txt"]) {
    const file = path.join(root, page);
    if (!existsSync(file)) continue;
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => add(`${page}:${i + 1}`, line));
  }

  // Код веба: адреса, которые могли попасть в разметку мимо каталога. Только ссылки — слова в
  // комментариях кода человек не видит.
  for (const file of files(path.join(root, "web/src"), (f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f)))
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (FORBIDDEN[0][0].test(line) && !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"))
          out.push({ where: `${rel(file)}:${i + 1}`, reason: FORBIDDEN[0][1], text: line.trim() });
      });

  // Бот Telegram (`cord-telegram`): описания, приветствие, ответы — строки его кода, без тестов.
  for (const file of files(path.join(root, "services/telegram"), (f) => f.endsWith(".go") && !f.endsWith("_test.go")))
    for (const [n, text] of goText(readFileSync(file, "utf8"))) add(`${rel(file)}:${n}`, text);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const found = findings(root);
  for (const { where, reason, text } of found) console.error(`${where} — ${reason}: ${text.trim()}`);
  console.log(
    found.length
      ? `Голос продукта: находок ${found.length} — Cord не ведёт к исходникам и не просит «поставить себе» (T54)`
      : "Голос продукта: чисто",
  );
  process.exit(found.length ? 1 : 0);
}
