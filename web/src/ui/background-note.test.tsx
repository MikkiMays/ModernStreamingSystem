import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../core/store';
import type { Meeting } from '../core/meeting';
import type { MicGap } from '../media/background';
import type { Platform } from '../media/platform';
import { ADVICE_DELAY_MS, BackgroundNote } from './BackgroundNote';

function fakeMeeting(platform: Platform, captured = true, titleLocked = false) {
  const media = {
    state: new Store({ status: 'connected', error: null as string | null }),
    captured: new Store(captured),
    micGap: new Store<MicGap | null>(null),
    platform,
  };
  return {
    meeting: {
      media,
      ended: new Store<string | null>(null),
      invite: new Store<string | null>(null),
      snapshot: new Store({ titleLocked }),
    } as unknown as Meeting,
    media,
  };
}

const ANDROID: Platform = {
  os: 'android',
  mobile: true,
  standalone: false,
  app: false,
  telegram: false,
  desktopSafari: false,
};
const IOS_HOME: Platform = { ...ANDROID, os: 'ios', standalone: true };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('честная подсказка о фоне', () => {
  it('Android, Safari и без захвата микрофона — без советов поверх сцены (R27)', () => {
    for (const [platform, captured] of [
      [ANDROID, true],
      [ANDROID, false],
      [{ ...IOS_HOME, standalone: false }, true],
    ] as const) {
      const { meeting } = fakeMeeting(platform, captured);
      const view = render(<BackgroundNote meeting={meeting} />);
      act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
      expect(screen.queryByRole('note')).toBeNull();
      view.unmount();
    }
  });

  it('iPhone «Домой»: одной строкой — открыть в Safari, ссылка кнопкой; скрытая не возвращается', () => {
    const { meeting } = fakeMeeting(IOS_HOME);
    const first = render(<BackgroundNote meeting={meeting} />);
    expect(screen.queryByRole('note')).toBeNull();
    act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
    expect(screen.getByRole('note').textContent).toBe('В фоне разговор держит только Safari');
    expect(screen.getByRole('button', { name: 'Скопировать ссылку' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Скрыть подсказку' }));
    expect(screen.queryByRole('note')).toBeNull();
    first.unmount();
    render(<BackgroundNote meeting={meeting} />);
    act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('Telegram: разговор в фоне держит только браузер — и ссылка для него', () => {
    const { meeting } = fakeMeeting({ ...ANDROID, telegram: true });
    render(<BackgroundNote meeting={meeting} />);
    act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
    expect(screen.getByRole('note').textContent).toBe('В фоне разговор держит только браузер');
    expect(screen.getByRole('button', { name: 'Скопировать ссылку' })).toBeTruthy();
  });

  /*
    Встреча беседы (шаг 3): ссылки на неё нет — приглашение не пускает (`TELEGRAM_ONLY`), а адрес Mini App несёт
    в хэше `initData`, который в чужих руках час открывает Cord от имени человека. Подсказка остаётся, кнопки нет.
  */
  it('встреча беседы Telegram: подсказка без кнопки ссылки', () => {
    const { meeting } = fakeMeeting({ ...ANDROID, telegram: true });
    Object.assign(meeting, { telegram: true });
    render(<BackgroundNote meeting={meeting} />);
    act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
    expect(screen.getByRole('note').textContent).toBe('В фоне разговор держит только браузер');
    expect(screen.queryByRole('button', { name: 'Скопировать ссылку' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Скрыть подсказку' })).toBeTruthy();
  });

  it('по возвращении: когда телефон глушил микрофон — с и до', () => {
    const { meeting, media } = fakeMeeting(ANDROID);
    render(<BackgroundNote meeting={meeting} />);
    const from = new Date(2026, 9, 20, 12, 3).getTime();
    const to = new Date(2026, 9, 20, 12, 7).getTime();
    act(() => media.micGap.set({ from, to }));
    expect(screen.getByRole('status').textContent).toContain('вас не слышали с 12:03 до 12:07');
    fireEvent.click(screen.getByRole('button', { name: 'Скрыть подсказку' }));
    expect(media.micGap.get()).toBeNull();
  });

  it('ПК — подсказки нет', () => {
    const { meeting } = fakeMeeting({
      os: 'other',
      mobile: false,
      standalone: false,
      app: false,
      telegram: false,
      desktopSafari: false,
    });
    render(<BackgroundNote meeting={meeting} />);
    act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
    expect(screen.queryByRole('note')).toBeNull();
  });

  /*
    Решение контролёра 13: встреча Cord, привязанная к беседе (`titleLocked`), по коду и ссылке больше не открывается —
    ядро откажет. Совет остаётся, а ссылки, которая никуда не пустит, нет.
  */
  it('привязанная к беседе встреча — совет без «Скопировать ссылку»', () => {
    const { meeting } = fakeMeeting(IOS_HOME, true, true);
    render(<BackgroundNote meeting={meeting} />);
    act(() => vi.advanceTimersByTime(ADVICE_DELAY_MS));
    expect(screen.getByRole('note').textContent).toBe('В фоне разговор держит только Safari');
    expect(screen.queryByRole('button', { name: 'Скопировать ссылку' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Скрыть подсказку' })).toBeTruthy();
  });
});
