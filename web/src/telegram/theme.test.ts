import { describe, expect, it } from 'vitest';
import { applyTheme, BOOT_BACKGROUND, contrast, cordTheme, THEME_VARS, type TelegramTheme } from './theme';

// Темы Telegram по умолчанию (Android, 2026): ночная и дневная — как их присылает `themeParams`.
const NIGHT = {
  bg_color: '#212d3b',
  secondary_bg_color: '#151e27',
  section_bg_color: '#1d2733',
  text_color: '#ffffff',
  hint_color: '#7d8b99',
  link_color: '#5eabe1',
  accent_text_color: '#64b5ef',
  button_color: '#2481cc',
  button_text_color: '#ffffff',
  destructive_text_color: '#ee686f',
  section_separator_color: '#0d1620',
};
const DAY = {
  bg_color: '#ffffff',
  secondary_bg_color: '#f0f0f0',
  text_color: '#000000',
  hint_color: '#707579',
  link_color: '#3390ec',
  button_color: '#3390ec',
  button_text_color: '#ffffff',
};
/** Дневная iOS: секции белые, как фон; списки Telegram лежат на вторичном фоне #efeff4. */
const IOS_DAY = {
  bg_color: '#ffffff',
  secondary_bg_color: '#efeff4',
  section_bg_color: '#ffffff',
  text_color: '#000000',
  hint_color: '#707579',
  link_color: '#007aff',
  button_color: '#007aff',
  button_text_color: '#ffffff',
};
/** Ночная iOS: фон чёрный, секция и вторичный фон — один цвет #1c1c1d. */
const IOS_NIGHT = {
  bg_color: '#000000',
  secondary_bg_color: '#1c1c1d',
  section_bg_color: '#1c1c1d',
  text_color: '#ffffff',
  hint_color: '#98989e',
  link_color: '#3e88f7',
  accent_text_color: '#3e88f7',
  button_color: '#3e88f7',
  button_text_color: '#ffffff',
  destructive_text_color: '#eb5545',
  section_separator_color: '#545458',
};
/** Светлая тема, где группы — #f0f0f0 прямо в `section_bg_color`. */
const GREY_GROUPS = {
  bg_color: '#ffffff',
  secondary_bg_color: '#f0f0f0',
  section_bg_color: '#f0f0f0',
  text_color: '#000000',
  hint_color: '#707579',
};
/** Токены Cord по умолчанию (`styles/tokens.css`): второй план и поверхность каждой схемы. */
const CORD_MUTED = { light: '#5f6878', dark: '#939daf' } as const;
const CORD_SURFACE = { light: '#ffffff', dark: '#1a1f28' } as const;
const CORD_SURFACE_2 = { light: '#eef0f5', dark: '#222834' } as const;
/** Что страница возьмёт за второй план и за поверхность групп: цвет Telegram или токен Cord своей схемы. */
const muted = (vars: Record<string, string>, scheme: 'light' | 'dark') =>
  vars['--muted'] ?? CORD_MUTED[scheme];
const surface = (vars: Record<string, string>, scheme: 'light' | 'dark') =>
  vars['--surface-1'] ?? CORD_SURFACE[scheme];
const second = (vars: Record<string, string>, scheme: 'light' | 'dark') =>
  vars['--surface-2'] ?? CORD_SURFACE_2[scheme];
/** Смесь `a` с долей `share` поверх `b` — как `color-mix(in srgb, a share, b)`. */
const mix = (a: string, b: string, share: number) =>
  '#' +
  [1, 3, 5]
    .map((at) =>
      Math.round(parseInt(a.slice(at, at + 2), 16) * share + parseInt(b.slice(at, at + 2), 16) * (1 - share))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');

describe('тема Telegram → токены E16', () => {
  it('ночная тема Telegram — тёмная схема Cord с цветами Telegram', () => {
    const theme = cordTheme(NIGHT);
    expect(theme.scheme).toBe('dark');
    expect(theme.background).toBe('#212d3b');
    expect(theme.vars).toMatchObject({
      '--bg': '#212d3b',
      '--loader-bg': '#212d3b',
      '--text': '#ffffff',
      '--surface-1': '#1d2733',
      '--surface-2': '#151e27',
      '--accent': '#64b5ef',
      '--danger': '#ee686f',
      '--line': '#0d1620',
    });
  });

  it('дневная — светлая схема; цвет без контраста AA остаётся токеном Cord', () => {
    const theme = cordTheme(DAY);
    expect(theme.scheme).toBe('light');
    expect(theme.vars['--text']).toBe('#000000');
    // Ссылка #3390ec на белом — 3,6:1: акцент остаётся синим Cord.
    expect(theme.vars['--accent']).toBeUndefined();
    // Белый текст на кнопке #3390ec — 3,6:1: кнопки остаются синими Cord.
    expect(theme.vars['--accent-fill']).toBeUndefined();
    expect(theme.vars['--on-accent']).toBeUndefined();
  });

  it('каждый принятый цвет текста читается на своём фоне (4,5:1)', () => {
    for (const params of [NIGHT, DAY, IOS_DAY, GREY_GROUPS]) {
      const { vars } = cordTheme(params);
      for (const name of ['--text', '--muted', '--accent', '--danger'] as const)
        if (vars[name]) expect(contrast(vars[name], vars['--bg']!), name).toBeGreaterThanOrEqual(4.5);
      if (vars['--on-accent'])
        expect(contrast(vars['--on-accent'], vars['--accent-fill']!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  /*
    Хаб (шаг 5, Ruling 27): второй план (`--muted`) стоит не только на фоне, но и в группах строк и на стекле панели
    вкладок (`--surface-1`). Подсказка дневной темы Telegram #707579 на белом — 4,66:1, а на сером #f0f0f0 — 4,09:1,
    ниже AA: Telegram её даёт, но читать её в группе нельзя — вместо неё второй план Cord.
  */
  describe('второй план (hint_color) — читается и на фоне, и в группе', () => {
    it.each([
      ['дневная Android (группы #f0f0f0)', DAY],
      ['группы #f0f0f0 названы прямо (section_bg_color)', GREY_GROUPS],
      ['дневная iOS (группы белые, как фон)', IOS_DAY],
      ['ночная', NIGHT],
    ])('%s: --muted ≥ 4,5:1 на --bg, --surface-1 и --surface-2', (_name, params) => {
      const { vars, scheme } = cordTheme(params);
      const ink = muted(vars, scheme);
      expect(contrast(ink, vars['--bg']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ink, surface(vars, scheme))).toBeGreaterThanOrEqual(4.5);
      // Подпись размера файла во встрече (`.file-row small`) — второй план на втором слое.
      expect(contrast(ink, second(vars, scheme))).toBeGreaterThanOrEqual(4.5);
    });

    it('подсказка Telegram, нечитаемая в группе #f0f0f0, — не берётся: второй план Cord', () => {
      expect(contrast('#707579', '#f0f0f0')).toBeLessThan(4.5);
      expect(cordTheme(GREY_GROUPS).vars['--muted']).toBeUndefined();
      expect(cordTheme(DAY).vars['--muted']).toBeUndefined();
    });

    it('подсказка, читаемая и на фоне, и в группе, — берётся как есть', () => {
      const { vars } = cordTheme({ ...GREY_GROUPS, hint_color: '#5e6266' });
      expect(vars['--muted']).toBe('#5e6266');
    });

    it('ни подсказка, ни второй план Cord не читаются — подсказка темнеет к тексту, пока не прочтётся', () => {
      // Фон и группы — серые: и #8a8f94, и второй план Cord (#5f6878) на #d8d8d8 ниже 4,5:1.
      const params = {
        bg_color: '#e4e4e4',
        section_bg_color: '#d8d8d8',
        text_color: '#000000',
        hint_color: '#8a8f94',
      };
      const { vars } = cordTheme(params);
      expect(vars['--muted']).toBeDefined();
      expect(vars['--muted']).not.toBe('#8a8f94');
      expect(contrast(vars['--muted']!, '#e4e4e4')).toBeGreaterThanOrEqual(4.5);
      expect(contrast(vars['--muted']!, '#d8d8d8')).toBeGreaterThanOrEqual(4.5);
    });
  });

  /*
    Группы строк хаба и панель вкладок — цвет «секции» Telegram (`--surface-1`) на фоне (`--bg`). В дневных темах
    Telegram секция часто белая, как и фон (iOS: section_bg_color = bg_color = #ffffff): группа слилась бы с фоном.
    Тогда поверхность — вторичный фон Telegram (#efeff4), как у его собственных списков.
  */
  describe('группы и панель отличимы от фона', () => {
    const DISTINCT = 1.05;

    it('секция = фон (#ffffff) — поверхность — вторичный фон Telegram, отличимый от фона', () => {
      const { vars } = cordTheme(IOS_DAY);
      expect(vars['--surface-1']).toBe('#efeff4');
      expect(contrast(vars['--surface-1']!, vars['--bg']!)).toBeGreaterThanOrEqual(DISTINCT);
    });

    it('группы #f0f0f0 на белом — как есть', () => {
      expect(cordTheme(GREY_GROUPS).vars['--surface-1']).toBe('#f0f0f0');
      expect(cordTheme(DAY).vars['--surface-1']).toBe('#f0f0f0');
    });

    it('ночная: секция #1d2733 на фоне #212d3b — своя, отличима', () => {
      const { vars } = cordTheme(NIGHT);
      expect(vars['--surface-1']).toBe('#1d2733');
      expect(contrast(vars['--surface-1']!, vars['--bg']!)).toBeGreaterThanOrEqual(DISTINCT);
    });

    it('и секция, и вторичный фон — как фон: поверхность Cord, если она отличима; иначе — тоже не фон', () => {
      const { vars, scheme } = cordTheme({
        bg_color: '#ffffff',
        section_bg_color: '#ffffff',
        secondary_bg_color: '#ffffff',
        text_color: '#000000',
      });
      expect(contrast(surface(vars, scheme), vars['--bg']!)).toBeGreaterThanOrEqual(DISTINCT);
    });

    /*
      Второй слой (`--surface-2`) лежит на поверхности и на фоне: чужие сообщения, строки файлов и загрузка в листе
      встречи, кнопки `secondary`, переключатели, тихие кружки экранов. Поверхностью стал вторичный фон Telegram (секция
      цвета фона) — второй слой не может остаться тем же цветом: сообщения потеряли бы заливку.
    */
    it.each([
      ['дневная iOS (секция = фон)', IOS_DAY],
      ['группы #f0f0f0 в секции', GREY_GROUPS],
      ['дневная Android (секции нет)', DAY],
      ['ночная', NIGHT],
    ])('%s: --surface-2 отличим и от --surface-1, и от --bg; текст на нём читается', (_name, params) => {
      const { vars, scheme } = cordTheme(params);
      const layer = second(vars, scheme);
      expect(contrast(layer, surface(vars, scheme))).toBeGreaterThanOrEqual(DISTINCT);
      expect(contrast(layer, vars['--bg']!)).toBeGreaterThanOrEqual(DISTINCT);
      expect(contrast(vars['--text'] ?? '#000000', layer)).toBeGreaterThanOrEqual(4.5);
    });

    it('ночная: вторичный фон Telegram отличим от секции — второй слой он и есть', () => {
      expect(cordTheme(NIGHT).vars['--surface-2']).toBe('#151e27');
    });

    it.each([
      ['дневная Android', DAY],
      ['дневная iOS', IOS_DAY],
      ['ночная', NIGHT],
    ])('%s: стекло панели (поверхность на 78 процентов над фоном) отличимо от фона', (_name, params) => {
      const { vars, scheme } = cordTheme(params);
      const glass = mix(surface(vars, scheme), vars['--bg']!, 0.78);
      expect(contrast(glass, vars['--bg']!)).toBeGreaterThan(1.04);
    });
  });

  it('без фона или с мусором — тёмная тема Cord и цвет загрузки', () => {
    expect(cordTheme({})).toEqual({ scheme: 'dark', vars: {}, background: BOOT_BACKGROUND });
    expect(cordTheme({ bg_color: 'red', text_color: '#fff' }).vars).toEqual({});
    expect(cordTheme({ bg_color: '#FFF', text_color: '#000' }).vars['--bg']).toBe('#ffffff');
    expect(cordTheme({ bg_color: '#fff', text_color: 'url(x)' }).vars['--text']).toBeUndefined();
  });

  /*
    Итоговая проверка шага 5 (I-1): тема Telegram меняется при открытом Mini App (ночной режим iOS включается сам).
    Переменная, которой новая тема не дала, должна вернуться к токену Cord, а не остаться от прежней: день iOS → ночь
    iOS оставлял второй слой дня (#e8e8ed) под белым текстом — 1,22:1.
  */
  describe('смена темы на ходу — у корня только переменные последней темы', () => {
    /** Переменные темы у корня — те, что из списка `cordTheme`. */
    const applied = (root: HTMLElement) =>
      Object.fromEntries(
        THEME_VARS.map((name) => [name, root.style.getPropertyValue(name)] as const).filter(
          ([, value]) => value,
        ),
      );

    it.each([
      ['iOS', IOS_DAY, IOS_NIGHT],
      ['Android', DAY, NIGHT],
      ['iOS день → Android ночь', IOS_DAY, NIGHT],
    ] as [string, TelegramTheme, TelegramTheme][])('%s: день → ночь → день', (_name, day, night) => {
      const root = document.createElement('div');
      for (const params of [day, night, day, night, day]) {
        const theme = cordTheme(params);
        applyTheme(theme, root);
        expect(root.dataset.theme).toBe(theme.scheme);
        expect(applied(root)).toEqual(theme.vars);
        // Текст читается на втором слое — тем, что страница возьмёт: переменной или токеном Cord своей схемы.
        const text = theme.vars['--text'] ?? (theme.scheme === 'dark' ? '#eef0f4' : '#1b1f27');
        expect(contrast(text, second(theme.vars, theme.scheme))).toBeGreaterThanOrEqual(4.5);
        expect(contrast(muted(theme.vars, theme.scheme), theme.vars['--bg']!)).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('день iOS → ночь iOS: второй слой дня у корня не остаётся', () => {
      const root = document.createElement('div');
      applyTheme(cordTheme(IOS_DAY), root);
      const daySecond = root.style.getPropertyValue('--surface-2');
      expect(daySecond).not.toBe('');
      applyTheme(cordTheme(IOS_NIGHT), root);
      expect(root.style.getPropertyValue('--surface-2')).not.toBe(daySecond);
      // Ночь iOS → день iOS: подсказка ночи (#98989e) на белом — 2,87:1 — у корня тоже не остаётся.
      applyTheme(cordTheme(IOS_DAY), root);
      expect(root.style.getPropertyValue('--muted')).not.toBe('#98989e');
    });

    it('тема без фона после темы Telegram — переменных Telegram у корня нет', () => {
      const root = document.createElement('div');
      applyTheme(cordTheme(IOS_DAY), root);
      applyTheme(cordTheme({}), root);
      expect(applied(root)).toEqual({});
      expect(root.dataset.theme).toBe('dark');
    });

    it('cordTheme выставляет только переменные из THEME_VARS', () => {
      for (const params of [NIGHT, DAY, IOS_DAY, IOS_NIGHT, GREY_GROUPS])
        for (const name of Object.keys(cordTheme(params).vars))
          expect(THEME_VARS as readonly string[]).toContain(name);
    });
  });

  it('применяется к документу: схема, переменные, фон под страницей', () => {
    const root = document.createElement('div');
    applyTheme(cordTheme(NIGHT), root);
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--bg')).toBe('#212d3b');
    expect(root.style.background).toBe('rgb(33, 45, 59)');
  });
});
