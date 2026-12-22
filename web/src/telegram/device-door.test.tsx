import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramShell } from './sdk';
import { TelegramApp } from './TelegramApp';

/*
  Дверь Mini App для входа приложения по коду (шаг 6.1): ссылка `t.me/<бот>?startapp=d…` (QR приложения Windows,
  «Открыть Telegram» на Android) открывает не место беседы, а вопрос «Войти в Cord для …?». Человек известен Telegram
  (`initData`), входить на сайте не нужно; сессии службы Mini App не заводит — `app/session` не зовётся.
*/
const LINK_CODE = 'd' + 'B'.repeat(22);
const USER = encodeURIComponent(JSON.stringify({ id: 8000000099, first_name: 'Вера', last_name: 'Котова' }));
const INIT = `auth_date=1&hash=x&user=${USER}&start_param=${LINK_CODE}`;

const requests: { url: string; auth: string; body: unknown }[] = [];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function shell(initData = INIT): TelegramShell & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    initData,
    platform: 'android',
    language: 'ru',
    theme: () => 'dark',
    onTheme: () => () => {},
    look: () => 'cord',
    onLook: () => () => {},
    setLook: (look) => calls.push('look:' + look),
    back: () => {},
    haptic: (kind) => calls.push('haptic:' + kind),
    confirmClosing: () => {},
    openExternal: () => {},
    openTelegram: () => {},
    scanQr: async () => null,
    requestChat: async () => false,
    close: () => calls.push('close'),
  };
}

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({
        url: String(url),
        auth: headers.Authorization ?? '',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (String(url).endsWith('/device/look'))
        return json({
          client: 'desktop',
          platform: 'Windows',
          createdAt: '2026-12-20T14:05:00Z',
          expiresIn: 500,
          choices: ['KMNP-QRST', 'ABCD-EFGH', 'WXYZ-2345'],
        });
      if (String(url).endsWith('/device/confirm')) return new Response(null, { status: 204 });
      return json({ code: 'TG_PLACE_UNKNOWN', detail: 'нет' }, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Mini App: вход приложения по коду (шаг 6.1)', () => {
  it('ссылка с кодом — вопрос о приложении по initData, а не место; «Подтвердить» — готово, «Закрыть» закрывает', async () => {
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByRole('heading', { name: 'Войти в Cord для Windows?' })).toBeInTheDocument();
    expect(screen.getByText(/Приложение войдёт в аккаунт Вера Котова/)).toBeInTheDocument();
    expect(requests).toEqual([
      { url: '/api/v1/telegram/app/device/look', auth: `tma ${INIT}`, body: { code: LINK_CODE } },
    ]);
    // По ссылке — выбор кода со своего экрана (ревью безопасности): без него «Подтвердить» не нажать.
    expect(screen.getByRole('button', { name: 'Подтвердить' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'ABCD-EFGH' }));
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    expect(await screen.findByRole('heading', { name: 'Вход подтверждён' })).toBeInTheDocument();
    expect(requests[1]).toEqual({
      url: '/api/v1/telegram/app/device/confirm',
      auth: `tma ${INIT}`,
      body: { code: LINK_CODE, approve: true, pick: 'ABCD-EFGH' },
    });
    expect(requests.some((r) => r.url.includes('/app/session'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
  });

  it('«Отклонить» — отказ службе и «Вход отклонён»', async () => {
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Отклонить' }));
    expect(await screen.findByRole('heading', { name: 'Вход отклонён' })).toBeInTheDocument();
    expect(requests[1]!.body).toEqual({ code: LINK_CODE, approve: false });
  });

  it('код устарел — фраза службы и «Закрыть»', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () =>
      json({ code: 'TG_CODE_EXPIRED', detail: 'Код устарел. Получите новый в Cord' }, 410),
    );
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByText('Код устарел. Получите новый в Cord')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
  });

  it('прочий старт (место беседы) — прежний поток через app/session', async () => {
    render(<TelegramApp shell={shell('auth_date=1&hash=x&start_param=pAAAA')} />);
    await vi.waitFor(() => expect(requests.some((r) => r.url.endsWith('/app/session'))).toBe(true));
    expect(requests.some((r) => r.url.includes('/device/'))).toBe(false);
  });
});
