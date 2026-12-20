import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedHint } from '../../core/telegram-account';
import { onDeviceSignIn, type DevicePoll, type DeviceStart } from '../../core/telegram-device';
import { ToastProvider } from '../kit';
import { DeviceLoginDialog } from './DeviceLogin';
import { ScreenSharing } from './sharing';

/*
  Окно входа через Telegram в приложениях (шаг 6.1): приложение заводит код, показывает QR (ссылка Mini App), короткий
  код и обратный отсчёт, опрашивает службу раз в `interval` секунд, пока окно на экране; на Windows — ещё «Войти через
  браузер» (страница `/device`), на Android — без QR и браузера (свой узел оболочка открывает в себе). Одобрили — отметка
  «здесь входили», главная узнаёт, окно закрывается; отказали или код устарел — фраза и «Новый код»; окно закрыли с
  живым кодом — код отменён у службы.
*/
const kind = vi.hoisted(() => ({ value: 'desktop' as 'web' | 'desktop' | 'android' | 'telegram' }));
vi.mock('../../core/client-kind', () => ({
  CLIENT_HEADER: 'X-Cord-Client',
  clientKind: () => kind.value,
  clientHeaders: () => ({ 'X-Cord-Client': kind.value }),
}));
vi.mock('qrcode', () => ({
  default: { toString: vi.fn(async (text: string) => `<svg data-text="${text}"></svg>`) },
}));

const SECRET = 'S'.repeat(43);
const LINK = 'https://cord.online/device?code=dAAAAAAAAAAAAAAAAAAAAAA';
const MINI_APP = 'https://t.me/cord_online_bot?startapp=dAAAAAAAAAAAAAAAAAAAAAA&mode=compact';
const issued = (n = 1): DeviceStart => ({
  device: n === 1 ? SECRET : 'T'.repeat(43),
  code: n === 1 ? 'ABCD-EFGH' : 'KMNP-QRST',
  link: LINK,
  telegram: MINI_APP,
  expiresIn: 600,
  interval: 5,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let polls: DevicePoll[] = [];
let starts: DeviceStart[] = [];
const requests: { route: string; body: unknown }[] = [];
const routes = () => requests.map((r) => r.route);

function Harness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <DeviceLoginDialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) onClose?.();
      }}
    />
  );
}
function show(onClose?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <Harness onClose={onClose} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  kind.value = 'desktop';
  localStorage.clear();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  polls = [];
  starts = [issued(1), issued(2)];
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const route = String(url).replace('/api/v1/telegram/web', '');
      requests.push({ route, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (route === '/device') return json(starts.shift() ?? issued(2));
      if (route === '/device/poll') return json(polls.shift() ?? { status: 'pending', interval: 5 });
      if (route === '/me')
        return json({
          name: 'Нина Ильина',
          username: 'nina',
          avatar: null,
          avatarOwn: false,
          cordNo: '#1',
          invisible: false,
        });
      return new Response(null, { status: 204 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('окно входа по коду — Windows', () => {
  it('заводит код: QR ведёт в Mini App, код словами, «Открыть Telegram» и «Войти через браузер» — наружу', async () => {
    show();
    const dialog = await screen.findByRole('dialog', { name: 'Вход через Telegram' });
    expect(await within(dialog).findByText('ABCD-EFGH')).toBeInTheDocument();
    const qr = await within(dialog).findByRole('img', { name: 'QR-код для входа через Telegram' });
    expect(decodeURIComponent(qr.getAttribute('src')!)).toContain(`data-text="${MINI_APP}"`);
    const telegram = within(dialog).getByRole('link', { name: 'Открыть Telegram' });
    expect(telegram).toHaveAttribute('href', MINI_APP);
    expect(telegram).toHaveAttribute('target', '_blank');
    const browser = within(dialog).getByRole('link', { name: 'Войти через браузер' });
    expect(browser).toHaveAttribute('href', LINK);
    expect(browser).toHaveAttribute('target', '_blank');
    expect(dialog).toHaveTextContent('cord.online/device');
    expect(within(dialog).getByRole('timer')).toHaveTextContent('10:00');
    expect(routes()).toEqual(['/device']);
  });

  it('опрос раз в 5 с; одобрили — «здесь входили», главная узнаёт, в окне «Вы вошли как …», «Готово» закрывает', async () => {
    const heard = vi.fn();
    const stop = onDeviceSignIn(heard);
    const closed = vi.fn();
    polls = [{ status: 'pending', interval: 5 }, { status: 'ok' }];
    show(closed);
    await screen.findByText('ABCD-EFGH');
    await tick(4_000);
    expect(routes()).toEqual(['/device']);
    await tick(1_000);
    expect(requests[1]).toEqual({ route: '/device/poll', body: { device: SECRET } });
    await tick(5_000);
    // Заметно, кем вошли (ревью): окно не исчезает молча, а называет аккаунт.
    expect(await screen.findByText('Вы вошли как Нина Ильина')).toBeInTheDocument();
    expect(signedHint()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Готово' }));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    // Решение забрано: отменять у службы нечего.
    expect(routes()).not.toContain('/device/cancel');
    stop();
  });

  it('отказали — «Вход отклонён» и «Новый код»: новый код — новый QR и опрос', async () => {
    polls = [{ status: 'denied' }];
    show();
    await screen.findByText('ABCD-EFGH');
    await tick(5_000);
    expect(await screen.findByText(/Вход отклонён/)).toBeInTheDocument();
    expect(screen.queryByText('ABCD-EFGH')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Новый код' }));
    expect(await screen.findByText('KMNP-QRST')).toBeInTheDocument();
    expect(routes().filter((r) => r === '/device')).toHaveLength(2);
  });

  it('код устарел — у службы или по своим часам — «Код устарел» и «Новый код»', async () => {
    polls = [{ status: 'expired' }];
    show();
    await screen.findByText('ABCD-EFGH');
    await tick(5_000);
    expect(await screen.findByText(/Код устарел/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Новый код' }));
    await screen.findByText('KMNP-QRST');
    // Служба молчит (сбой) — по своим часам через 10 минут код тоже устаревает, без лишних вопросов.
    vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
    await tick(600_000);
    expect(await screen.findByText(/Код устарел/)).toBeInTheDocument();
  });

  it('slow_down — следующий опрос не раньше нового интервала', async () => {
    polls = [{ status: 'slow_down', interval: 10 }];
    show();
    await screen.findByText('ABCD-EFGH');
    await tick(5_000);
    expect(routes()).toEqual(['/device', '/device/poll']);
    await tick(9_000);
    expect(routes()).toHaveLength(2);
    await tick(1_000);
    expect(routes()).toHaveLength(3);
  });

  it('скрытое окно не опрашивает, а вернулись — спрашивает сразу (подтвердили в Telegram и вернулись)', async () => {
    show();
    await screen.findByText('ABCD-EFGH');
    visibility = 'hidden';
    await tick(30_000);
    expect(routes()).toEqual(['/device']);
    polls = [{ status: 'ok' }];
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(routes().slice(0, 2)).toEqual(['/device', '/device/poll']));
    await waitFor(() => expect(signedHint()).toBe(true));
  });

  it('окно закрыли с живым кодом — код отменён у службы', async () => {
    show();
    await screen.findByText('ABCD-EFGH');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    await waitFor(() =>
      expect(requests.at(-1)).toEqual({ route: '/device/cancel', body: { device: SECRET } }),
    );
  });

  it('служба отказала в выдаче — фраза и «Новый код»', async () => {
    vi.mocked(fetch).mockImplementationOnce(async () =>
      json({ code: 'TG_OFF', detail: 'Cord в Telegram сейчас недоступен. Попробуйте позже' }, 503),
    );
    show();
    expect(
      await screen.findByText('Cord в Telegram сейчас недоступен. Попробуйте позже'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Новый код' }));
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument();
  });
});

describe('окно входа по коду — Android', () => {
  it('без QR и без браузера: «Открыть Telegram» — главное, адрес для другого устройства — словами', async () => {
    kind.value = 'android';
    show();
    const dialog = await screen.findByRole('dialog', { name: 'Вход через Telegram' });
    await within(dialog).findByText('ABCD-EFGH');
    expect(within(dialog).queryByRole('img')).toBeNull();
    expect(within(dialog).queryByRole('link', { name: 'Войти через браузер' })).toBeNull();
    expect(within(dialog).getByRole('link', { name: 'Открыть Telegram' })).toHaveAttribute('href', MINI_APP);
    expect(dialog).toHaveTextContent('cord.online/device');
  });
});

describe('окно входа по коду во время показа экрана', () => {
  it('QR и код скрыты, пока идёт показ экрана во встрече: их увидели бы зрители', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <ScreenSharing.Provider value={true}>
            <Harness />
          </ScreenSharing.Provider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Вход через Telegram' });
    expect(
      await within(dialog).findByText(
        'Код скрыт, пока вы показываете экран. Остановите показ, чтобы увидеть его.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText('ABCD-EFGH')).toBeNull();
    expect(within(dialog).queryByRole('img')).toBeNull();
  });
});
