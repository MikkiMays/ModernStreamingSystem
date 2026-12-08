import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramShell } from './sdk';

const { TelegramApp } = await import('./TelegramApp');

function shell(): TelegramShell & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    initData: 'auth_date=1&hash=x',
    platform: 'ios',
    back: (handler) => calls.push(handler ? 'back:show' : 'back:hide'),
    haptic: (kind) => calls.push('haptic:' + kind),
    confirmClosing: (on) => calls.push('closing:' + on),
    openExternal: (url) => calls.push('open:' + url),
    close: () => calls.push('close'),
  };
}

/*
  Прежний вход E09 (`initData` → служба → встреча беседы) снят вместе со старым ботом. Новый бот уже
  открывает `/tg` кнопкой меню «Cord» и «Открыть Cord», а встреч бесед ещё нет (шаг 3): экран «скоро»
  ни у службы, ни у сервера ничего не спрашивает.
*/
describe('Mini App: до встреч бесед — «скоро»', () => {
  const requests = vi.fn(async () => new Response('{}', { status: 404 }));
  beforeEach(() => {
    requests.mockClear();
    vi.stubGlobal('fetch', requests);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('в Telegram — знак Cord, «Cord в Telegram» и «скоро», без входа и без запросов', () => {
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(screen.getByRole('heading', { name: 'Cord в Telegram' })).toBeVisible();
    expect(screen.getByText('Скоро здесь будут встречи ваших бесед.')).toBeVisible();
    expect(screen.getByRole('img', { name: 'Cord' })).toBeInTheDocument();
    expect(requests).not.toHaveBeenCalled();
    expect(tg.calls).toEqual([]);
  });

  it('«Закрыть» закрывает Mini App', () => {
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toEqual(['close']);
  });

  it('вне Telegram — объяснение и дорога в Cord', () => {
    render(<TelegramApp shell={null} />);
    expect(screen.getByRole('heading', { name: 'Откройте встречу из Telegram' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Открыть Cord' })).toHaveAttribute('href', '/');
    expect(requests).not.toHaveBeenCalled();
  });
});
