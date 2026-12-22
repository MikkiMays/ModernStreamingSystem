// Картинки бота Telegram: приветствие и приглашения — своё под каждую интеграцию, на русском и английском.
//
//   node scripts/brand/invite-cards.mjs --art /opt/cord-ops/brand
//
// Стиль — макеты владельца (`presentation.svg`, `вариант оформления.svg`): синие волны, знак сверху слева, заголовок в
// две строки снизу слева, маскот справа и режется краем. `--art` — растры, извлечённые из этих файлов (в репозитории их
// нет: сотни мегабайт). Итог — `services/telegram/internal/cards/assets/<вид>-<язык>.jpg`, 1280 × 720.
import { chromium } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DOT_PATH, WORD_PATH, WORD_RIGHT } from '../../src/ui/brand/wordmark-paths.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, '../..');
const args = Object.fromEntries(
  process.argv.slice(2).flatMap((v, i, all) => (v.startsWith('--') ? [[v.slice(2), all[i + 1]]] : [])),
);
const art = path.resolve(args.art ?? '/opt/cord-ops/brand');
const out = path.resolve(args.out ?? path.join(web, '../services/telegram/internal/cards/assets'));
const file = (name) => pathToFileURL(path.join(art, name)).href;
const piece = (name) => pathToFileURL(path.join(web, 'public/games', `chess-${name}.svg`)).href;
const font = pathToFileURL(
  path.join(web, 'node_modules/@fontsource-variable/inter/files/inter-cyrillic-wght-normal.woff2'),
).href;
const latin = font.replace('cyrillic', 'latin');

const card = (rank, suit, style) =>
  `<div class="card ${'♥♦'.includes(suit) ? 'red' : ''}" style="${style}"><b>${rank}</b><i>${suit}</i><em>${suit}</em></div>`;
const chip = (color, style) => `<div class="chip" style="--c:${color};${style}"><span></span></div>`;
const note = (color, style, body = '') =>
  `<div class="note" style="background:${color};${style}">${body}</div>`;

/** Вид → фон (поворот оттенка волн), маскот и реквизит. `photo` — готовая сцена во весь кадр. */
const CARDS = {
  welcome: {
    title: { ru: ['Встречи, игры', 'и кино с друзьями'], en: ['Meetings, games', 'and movies together'] },
    mascot: ['p6.png', 'height:1010px;right:-120px;top:-40px'],
    props: '',
  },
  talk: {
    title: { ru: ['Все уже здесь,', 'не хватает вас'], en: ['Everyone is here,', 'except you'] },
    photo: ['p10.png', 'center 40%'],
  },
  cinema: {
    title: {
      ru: ['Кино начинается,', 'место на диване есть'],
      en: ['Movie time,', 'there is room on the sofa'],
    },
    photo: ['p9.png', 'center 18%'],
  },
  chess: {
    title: { ru: ['Шахматы:', 'ваш ход'], en: ['Chess:', 'your move'] },
    hue: 'hue-rotate(-18deg) saturate(.75) brightness(.8)',
    mascot: ['p5.png', 'height:960px;right:-70px;top:10px'],
    props:
      `<img src="${piece('white-k')}" style="height:400px;left:440px;top:110px;rotate:-9deg">` +
      `<img src="${piece('black-n')}" style="height:300px;left:1010px;top:390px;rotate:9deg">`,
  },
  durak: {
    title: { ru: ['Сдаём карты', 'в «Дурака»'], en: ['Dealing cards', 'for Durak'] },
    hue: 'hue-rotate(120deg) saturate(.8) brightness(.85)',
    mascot: ['p3.png', 'height:900px;right:-70px;top:-50px'],
    props:
      card('6', '♦', 'left:640px;top:330px;rotate:-24deg') +
      card('В', '♠', 'left:600px;top:60px;rotate:16deg;scale:.8') +
      card('Т', '♥', 'left:1130px;top:430px;rotate:18deg') +
      card('Д', '♣', 'left:1140px;top:30px;rotate:-14deg;scale:.72'),
  },
  poker: {
    title: { ru: ['Свободное место', 'за столом ждёт'], en: ['A seat is open', 'at the table'] },
    hue: 'hue-rotate(-75deg) saturate(.7) brightness(.75)',
    mascot: ['p4.png', 'height:960px;right:-130px;top:20px'],
    props:
      card('A', '♠', 'left:600px;top:110px;rotate:-14deg') +
      card('K', '♥', 'left:710px;top:120px;rotate:6deg') +
      chip('#d4323a', 'left:1080px;top:520px;rotate:12deg') +
      chip('#1b1f27', 'left:1000px;top:575px;rotate:-20deg') +
      chip('#3564f3', 'left:1140px;top:400px;scale:.7'),
  },
  gartic: {
    title: { ru: ['Рисуем,', 'а вы угадайте'], en: ['We draw,', 'you guess'] },
    hue: 'hue-rotate(48deg) saturate(.9)',
    mascot: ['p11.png', 'height:900px;right:120px;top:30px'],
    props: `<div class="paper" style="left:965px;top:70px;rotate:5deg;scale:.94"><svg viewBox="0 0 300 300" fill="none" stroke-width="9" stroke-linecap="round" stroke-linejoin="round">
      <path stroke="#1b1f27" d="M66 214c-20-62 12-122 78-126 62-4 104 48 96 104-6 44-44 66-92 66-40 0-70-12-82-44Z"/>
      <path stroke="#f08a24" d="M92 104 70 44l52 38M190 90l44-46 6 66"/>
      <path stroke="#1b1f27" d="M118 152v14M186 150v14M140 196c8 12 20 12 26 0 6 12 20 12 28-2"/>
      <path stroke="#d4323a" d="M148 182h14"/><path stroke="#1b1f27" d="M96 184l-52-8M96 200l-50 14M214 182l50-10M214 198l48 12"/></svg></div>`,
  },
  board: {
    title: { ru: ['Доска открыта,', 'несите идеи'], en: ['The board is open,', 'bring ideas'] },
    hue: 'hue-rotate(-38deg) saturate(.9)',
    mascot: ['p0.png', 'height:920px;right:110px;top:20px'],
    props:
      note(
        '#ffd95e',
        'left:985px;top:70px;rotate:-6deg',
        '<svg viewBox="0 0 100 100"><path d="M50 16a24 24 0 0 0-13 44v10h26V60a24 24 0 0 0-13-44ZM40 80h20"/></svg>',
      ) +
      note(
        '#8fe0b0',
        'left:1100px;top:215px;rotate:7deg',
        '<svg viewBox="0 0 100 100"><path d="M24 52l18 18 34-40"/></svg>',
      ) +
      note(
        '#ff9dac',
        'left:965px;top:480px;rotate:4deg',
        '<svg viewBox="0 0 100 100"><path d="M20 72 42 48l14 14 26-32M64 30h18v18"/></svg>',
      ),
  },
  music: {
    title: { ru: ['Включаем музыку,', 'слушаем вместе'], en: ['Music is on,', 'listen together'] },
    hue: 'hue-rotate(75deg) saturate(1) brightness(.9)',
    mascot: ['p2.png', 'height:950px;right:-90px;top:0'],
    props: `<div class="vinyl" style="left:600px;top:-90px"><span></span></div>`,
  },
};

// Знак и слово — те же контуры, что в шапке продукта (`ui/brand/Logo.tsx`), белым.
const LOGO = `<svg viewBox="0 0 ${Math.ceil(WORD_RIGHT)} 30" height="58" fill="#fff">${[
  [2, 18],
  [12, 29],
  [22, 22],
]
  .map(
    ([x, height]) =>
      `<rect x="${x}" y="${15 - height / 2}" width="6" height="${height}" rx="3" transform="rotate(-15 ${x + 3} 15)"/>`,
  )
  .join('')}<g transform="translate(0 -2.64)"><path d="${WORD_PATH}"/><path d="${DOT_PATH}"/></g></svg>`;

const html = (kind, language) => {
  const c = CARDS[kind];
  const [first, second] = c.title[language];
  return `<!doctype html><style>
@font-face{font-family:I;src:url(${font});font-weight:100 900;unicode-range:U+0400-04FF}
@font-face{font-family:I;src:url(${latin});font-weight:100 900}
*{margin:0;box-sizing:border-box}
body{width:1280px;height:720px;overflow:hidden;position:relative;font-family:I;color:#fff;background:#111830}
body>*,.props>*{position:absolute}
.bg{inset:0;width:100%;height:100%;object-fit:cover;filter:${c.hue ?? 'none'}}
.photo{inset:0;width:100%;height:100%;object-fit:cover;object-position:${c.photo?.[1] ?? 'center'}}
.shade{inset:0;background:linear-gradient(to top right,rgb(8 13 28/.94) 4%,rgb(8 13 28/.55) 34%,transparent 60%)}
.masc{filter:drop-shadow(0 30px 40px rgb(4 8 20/.5))}
.props>*{filter:drop-shadow(0 18px 22px rgb(4 8 20/.45))}
h1{left:56px;bottom:50px;width:760px;font-size:60px;line-height:1.08;letter-spacing:-.03em;font-weight:750;text-wrap:balance}
.logo{left:56px;top:46px;}
.card{width:170px;height:238px;border-radius:18px;background:#fff;color:#1b1f27;font-weight:700}
.card.red{color:#d4323a}.card *{position:absolute;font-style:normal;line-height:1}
.card b{left:16px;top:14px;font-size:46px}.card i{left:16px;top:62px;font-size:38px}.card em{right:20px;bottom:18px;font-size:112px}
.chip{width:150px;height:150px;border-radius:50%;background:repeating-conic-gradient(#fff 0 22deg,var(--c) 22deg 60deg)}
.chip span{position:absolute;inset:20px;border-radius:50%;background:var(--c);border:5px dashed #fff9}
.paper{width:330px;height:400px;border-radius:14px;background:#fffdf6;padding:26px 14px}
.note{width:160px;height:160px;border-radius:10px;padding:26px}
.note svg{fill:none;stroke:#1b1f27;stroke-width:8;stroke-linecap:round;stroke-linejoin:round}
.vinyl{width:430px;height:430px;border-radius:50%;background:repeating-radial-gradient(#15171d 0 5px,#23262f 6px 8px)}
.vinyl span{position:absolute;inset:140px;border-radius:50%;background:radial-gradient(#111 0 12px,#ffc65c 13px)}
</style><body>
${c.photo ? `<img class="photo" src="${file(c.photo[0])}">` : `<img class="bg" src="${file('p7.png')}">`}
${c.mascot ? `<div class="props">${language === 'ru' ? c.props : c.props.replaceAll('<b>В<', '<b>J<').replaceAll('<b>Д<', '<b>Q<').replaceAll('<b>Т<', '<b>A<')}</div><img class="masc" src="${file(c.mascot[0])}" style="${c.mascot[1]}">` : ''}
<div class="shade"></div>
<div class="logo">${LOGO}</div><h1>${first}<br>${second}</h1></body>`;
};
mkdirSync(out, { recursive: true });
const tmp = path.join(out, '.page.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const kinds = args.only ? args.only.split(',') : Object.keys(CARDS);
for (const kind of kinds)
  for (const language of ['ru', 'en']) {
    writeFileSync(tmp, html(kind, language));
    await page.goto(pathToFileURL(tmp).href);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(out, `${kind}-${language}.jpg`), type: 'jpeg', quality: 84 });
  }
rmSync(tmp);
await browser.close();
console.log(out);
