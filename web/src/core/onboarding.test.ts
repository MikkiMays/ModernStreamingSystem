import { beforeEach, describe, expect, it } from 'vitest';
import {
  ONBOARDING_KEY,
  TOUR,
  markSeen,
  onboarding,
  readOnboarding,
  replayOnboarding,
  tourSteps,
} from './onboarding';

describe('onboarding', () => {
  beforeEach(() => {
    localStorage.clear();
    onboarding.set(readOnboarding());
  });

  it('a fresh device has seen nothing, and what it has seen stays seen', () => {
    expect(onboarding.get()).toEqual({ tour: false });
    markSeen('tour');
    expect(onboarding.get().tour).toBe(true);
    expect(JSON.parse(localStorage.getItem(ONBOARDING_KEY)!)).toMatchObject({ tour: true });
    // Перезапуск — то же устройство: прочитанное с диска совпадает.
    expect(readOnboarding()).toEqual({ tour: true });
  });

  it('«Пройти знакомство» shows everything again', () => {
    markSeen('tour');
    replayOnboarding();
    expect(onboarding.get()).toEqual({ tour: false });
    expect(readOnboarding().tour).toBe(false);
  });

  it('an unreadable record means a fresh device, not a crash', () => {
    localStorage.setItem(ONBOARDING_KEY, '{oops');
    expect(readOnboarding()).toEqual({ tour: false });
    localStorage.setItem(ONBOARDING_KEY, JSON.stringify({ tour: 'yes', meeting: true }));
    expect(readOnboarding()).toEqual({ tour: false });
  });

  it('прежние подсказки встречи (R27) из старой записи не читаются, тур — читается', () => {
    localStorage.setItem(ONBOARDING_KEY, JSON.stringify({ tour: true, meeting: false, integrations: false }));
    expect(readOnboarding()).toEqual({ tour: true });
  });
});

describe('tourSteps', () => {
  it('walks the real buttons in order and stays within six steps', () => {
    const all = tourSteps(() => true);
    expect(all.length).toBeGreaterThanOrEqual(3);
    expect(all.length).toBeLessThanOrEqual(6);
    expect(all[0]).toBe('create');
    expect(TOUR).toContain('menu');
  });

  it('skips a step whose button is not on screen', () => {
    // Телефон: избранное, настройки и помощь — в меню под бургером, шаг ведёт к бургеру.
    const phone = tourSteps((id) => ['create', 'join', 'menu'].includes(id));
    expect(phone).toEqual(['create', 'join', 'menu']);
    // Стол: меню нет, есть сами кнопки.
    const desk = tourSteps((id) => id !== 'menu' && id !== 'sealed');
    expect(desk).toEqual(['create', 'join', 'favorites', 'settings', 'help']);
  });

  it('плита «Шифрованная встреча» на экране — шаг сразу за «Новой встречей», и остальные на месте (Р-210)', () => {
    expect(tourSteps((id) => id !== 'menu')).toEqual([
      'create',
      'sealed',
      'join',
      'favorites',
      'settings',
      'help',
    ]);
  });

  it('узко, с бургером, знакомство прежнее: без шага о ней', () => {
    expect(tourSteps((id) => ['create', 'sealed', 'join', 'menu'].includes(id))).toEqual([
      'create',
      'join',
      'menu',
    ]);
  });

  it('has nothing to show when the main buttons are not there', () => {
    expect(tourSteps((id) => id === 'help')).toEqual([]);
  });
});
