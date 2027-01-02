import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pendingFailures, resetFailures } from './core/failure';

/*
  Граница стоит вокруг всего приложения (Р-213): и вокруг рабочего места, и вокруг страниц со своей дверью. Сам экран —
  `ui/app-boundary.test.tsx`.
*/
const broken = () => {
  throw new Error('упало');
};
vi.mock('./core/session', async (original) => {
  const { Store } = await import('./core/store');
  return {
    ...(await original<typeof import('./core/session')>()),
    session: new Store({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false }),
    greetHostConnection: () => {},
  };
});
vi.mock('./ui/Home', async (original) => ({
  ...(await original<typeof import('./ui/Home')>()),
  Home: broken,
}));
vi.mock('./ui/Download', () => ({ Download: broken }));
vi.mock('./ui/support/HelpHost', () => ({ HelpHost: () => null }));

const { default: App } = await import('./App');

beforeEach(() => {
  resetFailures();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
  resetFailures();
  vi.restoreAllMocks();
});

it.each(['/', '/download'])('упало на %s — не пустая страница, а слова и кнопка', async (path) => {
  history.replaceState(null, '', path);
  render(<App />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Страница сломалась');
  expect(screen.getByRole('button', { name: 'Перезагрузить' })).toBeInTheDocument();
  expect(pendingFailures()).toEqual([{ place: 'app', code: 'bug', count: 1 }]);
});
