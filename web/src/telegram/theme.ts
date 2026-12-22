/**
 * Тема Mini App: фирменная гамма Cord поверх токенов E16 (`styles/tokens.css`).
 *
 * Гамма — из плакатов владельца: ночной синий `#111830` и ярко-синий `#2b55dd`. Клиент Telegram решает только схему
 * (ночь или день): включил человек в Telegram ночной режим — получает ночной Cord; цвета темы Telegram не берутся.
 * Цветов в компонентах нет, каждая пара «текст — фон» из `scripts/check-contrast.mjs` у обеих схем — не ниже AA
 * (`theme.test.ts`). Сцена встречи (`--stage-*`) не трогается: видео — на тёмном в любой теме.
 */
type Scheme = 'light' | 'dark';

/** Что нужно от `themeParams` Telegram: по яркости фона узнаётся схема. */
export interface TelegramTheme {
  bg_color?: string;
}

export interface CordTheme {
  scheme: Scheme;
  /** CSS-переменные для `:root`. */
  vars: Record<string, string>;
  /** Цвет шапки, фона и нижней панели Telegram — фон страницы, чтобы шва не было. */
  background: string;
}

/**
 * Плакат — синий в обеих схемах: это знак Cord, а не поверхность. Текст на нём — белый и `#dbe4ff` (подпись: 4,8:1 на
 * самом светлом краю), кнопка — белая с чернилами ночного синего.
 */
const POSTER = {
  '--poster-from': '#111830',
  '--poster-mid': '#1d3aa3',
  '--poster-to': '#2b55dd',
  '--poster-ink': '#ffffff',
  '--poster-muted': '#dbe4ff',
  '--poster-button': '#ffffff',
  '--poster-button-ink': '#111830',
  '--poster-live': '#8ff0b8',
} as const;

/** Гамма Mini App: токены E16, которые она перекрывает; остальные — токены Cord своей схемы. */
export const GAMMA: Record<Scheme, Record<string, string>> = {
  dark: {
    '--bg': '#0e1428',
    '--loader-bg': '#0e1428',
    '--surface-1': '#161f3d',
    '--surface-2': '#1e2950',
    '--surface-3': '#263362',
    '--text': '#f1f4ff',
    '--text-secondary': '#c2cbea',
    '--muted': '#9aa6d0',
    '--text-disabled': '#5d6a96',
    '--line': '#263156',
    '--line-strong': '#34427a',
    '--accent': '#8fabff',
    '--accent-hover': '#b3c6ff',
    '--accent-fill': '#3564f3',
    '--accent-fill-hover': '#2b55dd',
    '--accent-fill-active': '#2347b8',
    '--accent-soft': '#1d2c66',
    '--on-accent': '#ffffff',
    ...POSTER,
  },
  light: {
    '--bg': '#eef2fb',
    '--loader-bg': '#eef2fb',
    '--surface-1': '#ffffff',
    '--surface-2': '#e4eaf8',
    '--surface-3': '#ffffff',
    '--text': '#111830',
    '--text-secondary': '#3b4670',
    '--muted': '#56618a',
    '--text-disabled': '#9aa5c4',
    '--line': '#d5ddf0',
    '--line-strong': '#b9c5e3',
    '--accent': '#2b55dd',
    '--accent-hover': '#2347b8',
    '--accent-fill': '#2b55dd',
    '--accent-fill-hover': '#2549c4',
    '--accent-fill-active': '#1f3ea8',
    '--accent-soft': '#dde6ff',
    '--on-accent': '#ffffff',
    // Предупреждение Cord (`#9a6700`) на голубоватом фоне дня даёт 4,35:1 — темнее на шаг.
    '--warning': '#8a5c00',
    ...POSTER,
  },
};

/** Относительная яркость цвета `#rrggbb` по WCAG 2.2. */
function luminance(color: string): number {
  const channel = (offset: number) => {
    const c = parseInt(color.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** Тема Cord в схеме темы Telegram. Фона клиент не назвал или прислал не цвет — ночь: загрузка `tg.html` тоже тёмная. */
export function cordTheme({ bg_color }: TelegramTheme): CordTheme {
  const bg = (bg_color ?? '').trim().replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3');
  const scheme = /^#[0-9a-f]{6}$/i.test(bg) && luminance(bg) >= 0.18 ? 'light' : 'dark';
  const vars = GAMMA[scheme];
  return { scheme, vars, background: vars['--bg']! };
}

/**
 * Применить к документу: схема, переменные, фон под страницей (видно при перетягивании). Тема Telegram меняется на
 * ходу, и переменная, которой в новой схеме нет (`--warning` дня), снимается, а не остаётся от прежней.
 */
export function applyTheme(theme: CordTheme, root: HTMLElement = document.documentElement) {
  root.dataset.theme = theme.scheme;
  for (const name of Object.keys({ ...GAMMA.dark, ...GAMMA.light }))
    if (!(name in theme.vars)) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(theme.vars)) root.style.setProperty(name, value);
  // `tg.html` красит `html` и `body` тёмным до JS — оба и перекрашиваются.
  root.style.background = theme.background;
  if (root === document.documentElement) document.body.style.background = theme.background;
}
