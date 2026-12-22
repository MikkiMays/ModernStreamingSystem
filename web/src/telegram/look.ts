import { applyTheme, CORD_SURFACE, CORD_TEXT, cordTheme, type CordTheme, type TelegramTheme } from './theme';

/**
 * Облик Mini App (волна оформления, 22.12.2026): `cord` — фирменный, по умолчанию; `telegram` — «Как в Telegram»,
 * цвета темы клиента (`theme.ts`). Облик меняет гамму и краску плаката (`art/art.css`); раскладка, маскоты и движение
 * у обоих общие.
 *
 * Фирменная гамма — из плакатов владельца: ночной синий `#111830` и ярко-синий `#2b55dd`. Схема (ночь или день) — та
 * же, что у темы Telegram: человек, включивший в Telegram ночной режим, получает ночной Cord. Гамма перекрывает токены
 * E16 у корня тем же путём, что и тема Telegram (`applyTheme`); цветов в компонентах нет. Каждая пара «текст — фон»
 * из `scripts/check-contrast.mjs` у обеих схем — не ниже AA (`look.test.ts`).
 */
export type Look = 'cord' | 'telegram';
export const LOOKS = ['cord', 'telegram'] as const satisfies readonly Look[];
export const DEFAULT_LOOK: Look = 'cord';

type Scheme = 'light' | 'dark';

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

/** Гамма фирменного облика: токены E16, которые он перекрывает; остальные — токены Cord своей схемы. */
export const CORD_LOOK: Record<Scheme, Record<string, string>> = {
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

/** Тема облика: фирменная гамма в схеме темы Telegram или сама тема Telegram. */
export function lookTheme(look: Look, params: TelegramTheme): CordTheme {
  const telegram = cordTheme(params);
  if (look === 'telegram') return telegram;
  const vars = CORD_LOOK[telegram.scheme];
  return { scheme: telegram.scheme, vars, background: vars['--bg']! };
}

/**
 * Образцы обоих обликов для переключателя в «Профиле»: фон, карточка, текст и синий каждого — переменными
 * `--look-<облик>-<часть>` у корня. Образец «Как в Telegram» виден и тогда, когда выбран «Cord», поэтому берётся из
 * темы, а не из действующих токенов.
 */
const SAMPLE: Record<string, (theme: CordTheme) => string> = {
  bg: (theme: CordTheme) => theme.background,
  card: (theme: CordTheme) => theme.vars['--surface-1'] ?? CORD_SURFACE[theme.scheme],
  ink: (theme: CordTheme) => theme.vars['--text'] ?? CORD_TEXT[theme.scheme],
  // Синий Cord по умолчанию (`--accent-fill`, `--palette-blue-500`) — если тема Telegram своей кнопки не дала.
  accent: (theme: CordTheme) => theme.vars['--accent-fill'] ?? '#3564f3',
  // Лист плаката: у фирменного — от ночного синего к яркому, у «Как в Telegram» — ровная поверхность темы.
  'sheet-from': (theme: CordTheme) => theme.vars['--poster-from'] ?? SAMPLE.card!(theme),
  'sheet-to': (theme: CordTheme) => theme.vars['--poster-to'] ?? SAMPLE.card!(theme),
  'sheet-ink': (theme: CordTheme) => theme.vars['--poster-ink'] ?? SAMPLE.ink!(theme),
  'sheet-button': (theme: CordTheme) => theme.vars['--poster-button'] ?? SAMPLE.accent!(theme),
};

/**
 * Применить облик к документу: `data-look`, тема (схема, токены, фон под страницей — `applyTheme`) и образцы обоих
 * обликов. Возвращает применённую тему — по её фону красятся шапка и низ Telegram.
 */
export function applyLook(
  look: Look,
  params: TelegramTheme,
  root: HTMLElement = document.documentElement,
): CordTheme {
  const theme = lookTheme(look, params);
  root.dataset.look = look;
  applyTheme(theme, root);
  for (const name of LOOKS) {
    const sample = name === look ? theme : lookTheme(name, params);
    for (const [part, pick] of Object.entries(SAMPLE))
      root.style.setProperty(`--look-${name}-${part}`, pick(sample));
  }
  return theme;
}

/** Выбор облика и когда он сделан (мс): время решает, чья запись новее — устройства или облака Telegram. */
export interface LookChoice {
  look: Look;
  at: number;
}

/** Ключ устройства. Не профиль устройства Cord (`cord:profile:v1`): его Mini App не заводит. */
export const LOOK_KEY = 'cord:tg:look';
/** Ключ `CloudStorage` Telegram: 1–128 знаков из `A-Z a-z 0-9 _ -`. */
export const LOOK_CLOUD_KEY = 'look';

const isLook = (value: string): value is Look => (LOOKS as readonly string[]).includes(value);

/** Запись выбора — `<облик>.<время>`: и в `localStorage`, и в облаке. */
export const formatChoice = (choice: LookChoice) => `${choice.look}.${choice.at}`;

/** Разбор записи; чужое, пустое или испорченное — `null` (тогда облик по умолчанию). */
export function parseChoice(raw: string | null | undefined): LookChoice | null {
  const [, look = '', at = ''] = /^([a-z]+)\.(\d{1,15})$/.exec(raw ?? '') ?? [];
  return isLook(look) ? { look, at: Number(at) } : null;
}

/** Выбор, запомненный на устройстве; хранилища нет (частный режим WebView) — `null`. */
export function readChoice(): LookChoice | null {
  try {
    return parseChoice(localStorage.getItem(LOOK_KEY));
  } catch {
    return null;
  }
}

export function writeChoice(choice: LookChoice) {
  try {
    localStorage.setItem(LOOK_KEY, formatChoice(choice));
  } catch {
    /* Хранилища нет — облик держится до закрытия Mini App. */
  }
}
