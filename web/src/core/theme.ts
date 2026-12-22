/**
 * Тема оформления: что выбрал человек, где это хранится и что видит документ.
 *
 * Выбор — одно значение: «как в системе», светлая, тёмная или палитра (`PALETTES`). Палитра стоит на светлой или
 * тёмной основе и меняет только сырые ступени цвета (`[data-palette]` в `styles/tokens.css`), поэтому всё, что
 * умеет тёмная тема, она умеет сама. На `<html>` — `data-theme` (основа) и `data-palette` (палитра, если выбрана).
 *
 * Хранятся порознь: `cord:theme` — основа, `cord:palette` — палитра. Клиент Windows знает только три основы и пишет
 * свою в `cord:theme` при каждом запуске: палитра, чья основа с ней разошлась, не действует, а совпавшая — остаётся.
 */
export type ThemeBase = 'system' | 'light' | 'dark';

export const PALETTES = {
  wave: 'dark',
  newyear: 'dark',
  dusk: 'dark',
  mint: 'light',
} as const satisfies Record<string, 'light' | 'dark'>;

export type Palette = keyof typeof PALETTES;
export type Theme = ThemeBase | Palette;

const THEME_KEY = 'cord:theme';
const PALETTE_KEY = 'cord:palette';
/** Отметка, что тему выбрал человек (22.12.2026): до неё основа писалась сама при каждом открытии, без выбора. */
const CHOSEN_KEY = 'cord:theme:chosen';

/** Тема по умолчанию: в декабре и январе — новогодняя (слово владельца 22.12.2026), в остальное время — тёмная. */
export function defaultTheme(now = new Date()): Theme {
  const month = now.getMonth();
  return month === 11 || month === 0 ? 'newyear' : 'dark';
}

export function isBase(value: unknown): value is ThemeBase {
  return value === 'system' || value === 'light' || value === 'dark';
}
export function isPalette(value: unknown): value is Palette {
  return typeof value === 'string' && Object.hasOwn(PALETTES, value);
}

export function isTheme(value: unknown): value is Theme {
  return isBase(value) || isPalette(value);
}

/** Основа темы: у палитры — та, на которой она стоит. Её и знает клиент Windows. */
export function themeBase(theme: Theme): ThemeBase {
  return isPalette(theme) ? PALETTES[theme] : theme;
}

/**
 * Тема устройства: выбранная человеком, иначе — по умолчанию. Светлая без отметки — тоже выбор: сама она не писалась
 * никогда. Тёмная и «как в системе» без отметки сезону уступают: `system` прежний веб писал сам, `dark` приходит и от
 * клиента Windows, а новогодняя стоит на той же тёмной основе. Выбравший тёмную до 22.12.2026 увидит новогоднюю один
 * раз — и выберет прежнюю в «Оформлении», уже с отметкой.
 */
export function readTheme(now = new Date()): Theme {
  const fallback = defaultTheme(now);
  try {
    const base = localStorage.getItem(THEME_KEY);
    if (!isBase(base)) return fallback;
    if (!localStorage.getItem(CHOSEN_KEY)) return base === 'light' ? base : fallback;
    const palette = localStorage.getItem(PALETTE_KEY);
    return isPalette(palette) && PALETTES[palette] === base ? palette : base;
  } catch {
    return fallback;
  }
}

/** Запомнить выбор человека на устройстве; без хранилища тема действует до перезагрузки. */
export function saveTheme(theme: Theme) {
  try {
    localStorage.setItem(THEME_KEY, themeBase(theme));
    localStorage.setItem(CHOSEN_KEY, '1');
    if (isPalette(theme)) localStorage.setItem(PALETTE_KEY, theme);
    else localStorage.removeItem(PALETTE_KEY);
  } catch {
    // Приватный режим без хранилища.
  }
}

/** Показать тему документу. */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement) {
  root.dataset.theme = themeBase(theme);
  if (isPalette(theme)) root.dataset.palette = theme;
  else delete root.dataset.palette;
}

/** Основа, которую прислал клиент Windows: палитра на той же основе остаётся, иначе — сама основа. */
export function withBase(theme: Theme, base: ThemeBase): Theme {
  return themeBase(theme) === base ? theme : base;
}
