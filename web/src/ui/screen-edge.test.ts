import { beforeEach, describe, expect, it } from 'vitest';
import { installScreenEdge } from './screen-edge';

function phone(page: number, size = { width: 430, height: 932 }, landscape = false) {
  const root = document.createElement('div');
  Object.defineProperty(root, 'clientHeight', { value: page, configurable: true });
  const target = Object.assign(new EventTarget(), {
    screen: size,
    innerWidth: landscape ? 932 : 430,
    innerHeight: page,
    localStorage: window.localStorage,
  });
  const read = () => [root.style.getPropertyValue('--edge-cut'), root.style.getPropertyValue('--edge-reach')];
  const touch = (clientY: number) =>
    target.dispatchEvent(Object.assign(new Event('touchstart'), { touches: [{ clientY }] }));
  return { root, target: target as unknown as Window, read, touch };
}

describe('низ экрана в приложении с экрана «Домой»', () => {
  beforeEach(() => window.localStorage.clear());

  it('страница короче экрана на строку состояния — отрезанное известно', () => {
    const { root, target, read } = phone(873);
    installScreenEdge(true, target, root);
    expect(read()).toEqual(['59px', '0px']);
  });

  it('полная высота, боком и окно на iPad — ничего не отрезано', () => {
    for (const { root, target, read } of [
      phone(932),
      phone(430, undefined, true),
      phone(700, { width: 1024, height: 1366 }),
    ]) {
      installScreenEdge(true, target, root);
      expect(read()).toEqual(['0px', '0px']);
    }
  });

  it('в браузере не вмешивается', () => {
    const { root, target, read } = phone(873);
    installScreenEdge(false, target, root);
    expect(read()).toEqual(['', '']);
  });

  it('касание в полосе доказывает, что она своя, — и это помнится', () => {
    const first = phone(873);
    installScreenEdge(true, first.target, first.root);
    first.touch(860);
    first.touch(876);
    expect(first.read()).toEqual(['59px', '0px']);
    first.touch(910);
    expect(first.read()).toEqual(['0px', '59px']);
    const next = phone(873);
    installScreenEdge(true, next.target, next.root);
    expect(next.read()).toEqual(['0px', '59px']);
  });
});
