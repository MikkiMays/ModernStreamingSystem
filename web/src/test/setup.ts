import '@testing-library/jest-dom/vitest';
import { afterAll } from 'vitest';
// Слой переводов по-русски, как в приложении до выбора языка: тесты читают русский текст.
import '../i18n';

/*
  Таймеры страницы кончаются вместе с ней — в браузере. Здесь страница — jsdom, а таймеры — Node: заведённое тестом и не
  снятое (отправка аналитики через пять секунд, повтор, срок) срабатывало, когда страницы уже нет, и прогон кончался
  `window is not defined` без единого упавшего теста. Поэтому и здесь страница, закрываясь, снимает своё.
*/
const { clearTimeout: drop } = globalThis;
const armed = new Set<ReturnType<typeof setTimeout>>();
for (const name of ['setTimeout', 'setInterval'] as const) {
  const arm = globalThis[name] as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>;
  const counted = (...args: unknown[]) => {
    const timer = arm(...args);
    armed.add(timer);
    return timer;
  };
  globalThis[name] = Object.assign(counted, arm) as never;
}
afterAll(() => armed.forEach((timer) => drop(timer)));
