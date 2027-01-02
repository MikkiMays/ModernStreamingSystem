import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pendingFailures, resetFailures, watchFailures } from '../core/failure';
import { recentErrors } from '../core/support';
import { saveTheme } from '../core/theme';
import { i18next } from '../i18n';
import { AppBoundary } from './AppBoundary';
import { page } from './lazy-part';

/*
  Страница не остаётся пустой (Р-213): любое исключение в отрисовке или эффекте React считает концом всего дерева, и без
  общей границы `#root` пустел — ни слов, ни кнопки.
*/
const TITLE = 'Страница сломалась';
const TEXT =
  'Это ошибка Cord, а не вашего устройства или связи. Перезагрузите страницу — и вы вернётесь туда, где были.';
const SECRET = 'https://cord.test/assets/MeetingView-abc.js:2:43727 token=hunter2';

function InRender(): never {
  throw new TypeError(SECRET);
}
function InEffect() {
  useEffect(() => {
    throw new DOMException(SECRET, 'NotSupportedError');
  }, []);
  return <p>встреча идёт</p>;
}
function InCleanup() {
  useEffect(
    () => () => {
      throw new Error(SECRET);
    },
    [],
  );
  return <p>встреча идёт</p>;
}
const counted = () => pendingFailures().map(({ place, code, count }) => `${place} ${code} ×${count}`);

const reload = vi.fn();
const reloadPage = page.reload;
beforeEach(() => {
  page.reload = reload;
  reload.mockClear();
  resetFailures();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  cleanup();
  page.reload = reloadPage;
  document.body.replaceChildren();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  resetFailures();
  vi.restoreAllMocks();
  await i18next.changeLanguage('ru');
});

describe('приложение упало', () => {
  it.each([
    ['в отрисовке', <InRender key="r" />],
    ['в эффекте', <InEffect key="e" />],
  ])('%s — слова и кнопка вместо пустой страницы, без подробностей', (_where, broken) => {
    render(<AppBoundary>{broken}</AppBoundary>);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(`${TITLE}${TEXT}`);
    expect(screen.getByRole('heading', { level: 1, name: TITLE })).toBeInTheDocument();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['Перезагрузить']);
    expect(buttons[0]).toHaveFocus();
    // Ни текста ошибки, ни стека, ни имён файлов; и самого экрана, который упал, больше нет.
    expect(document.body.textContent).toBe(`${TITLE}${TEXT}Перезагрузить`);
  });

  it('упал эффект, который снимают вместе с экраном, — то же', () => {
    const { rerender } = render(
      <AppBoundary>
        <InCleanup />
      </AppBoundary>,
    );
    rerender(<AppBoundary>{null}</AppBoundary>);
    expect(screen.getByRole('alert')).toHaveTextContent(TITLE);
  });

  it('сама страница не перезагружается — только кнопкой', () => {
    render(
      <AppBoundary>
        <InEffect />
      </AppBoundary>,
    );
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Перезагрузить' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('язык человека не загрузился — по-русски', async () => {
    await i18next.changeLanguage('de');
    const catalog: object = i18next.getResourceBundle('de', 'translation');
    i18next.removeResourceBundle('de', 'translation');
    try {
      render(
        <AppBoundary>
          <InRender />
        </AppBoundary>,
      );
      expect(screen.getByRole('alert')).toHaveTextContent(`${TITLE}${TEXT}`);
      expect(screen.getByRole('button', { name: 'Перезагрузить' })).toBeInTheDocument();
    } finally {
      i18next.addResourceBundle('de', 'translation', catalog);
    }
  });

  it('упала до первого кадра: загрузка уходит, страница под ней живая, фокус на кнопке', async () => {
    document.body.innerHTML =
      '<div id="cord-boot"><div class="fl__fade"></div></div><div id="root" inert aria-busy="true"></div>';
    const root = document.getElementById('root')!;
    render(
      <AppBoundary>
        <InRender />
      </AppBoundary>,
      { container: root },
    );
    expect(root).not.toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: 'Перезагрузить' })).toHaveFocus();
    await vi.waitFor(() => expect(document.getElementById('cord-boot')).toBeNull());
  });

  it('упала раньше, чем страница взяла тему, — экран в теме человека, а не в светлой', () => {
    const look = document.documentElement.dataset;
    saveTheme('newyear');
    render(
      <AppBoundary>
        <InRender />
      </AppBoundary>,
    );
    expect([look.theme, look.palette]).toEqual(['dark', 'newyear']);
  });

  it('страница тему уже взяла — граница её не меняет', () => {
    const look = document.documentElement.dataset;
    saveTheme('newyear');
    look.theme = 'light';
    render(
      <AppBoundary>
        <InRender />
      </AppBoundary>,
    );
    expect([look.theme, look.palette]).toEqual(['light', undefined]);
  });

  it('ничего не упало — граница не видна и ничего не считает', () => {
    render(
      <AppBoundary>
        <p>главная</p>
      </AppBoundary>,
    );
    expect(document.body.textContent).toBe('главная');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(counted()).toEqual([]);
  });
});

/*
  Счёт — на настоящем корне, без `act`: под ним React ведёт себя иначе. Непойманную ошибку он отдаёт окну, и её считает
  `watchFailures`; пойманную границей — только в журнал браузера.
*/
describe('счёт', () => {
  // Слушатели окна ставятся один раз, как во входе приложения: снять их нечем.
  watchFailures();
  const globals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const acting = globals.IS_REACT_ACT_ENVIRONMENT;
  beforeEach(() => void (globals.IS_REACT_ACT_ENVIRONMENT = false));
  afterEach(() => void (globals.IS_REACT_ACT_ENVIRONMENT = acting));

  it.each([
    ['в отрисовке', InRender],
    ['в эффекте', InEffect],
  ])('падение %s — ровно одно `app bug`', async (_where, Broken) => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    root.render(
      <AppBoundary>
        <Broken />
      </AppBoundary>,
    );
    await settle();
    expect(host.textContent).toContain(TITLE);
    expect(counted()).toEqual(['app bug ×1']);
    // Подробности — для поддержки: в «Недавних ошибках», а не на экране.
    expect(recentErrors().at(-1)).toContain('app bug');
    root.unmount();
    await settle();
    expect(counted()).toEqual(['app bug ×1']);
  });
});
