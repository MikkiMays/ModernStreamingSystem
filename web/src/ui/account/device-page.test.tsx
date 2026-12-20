import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { accountApi, type AccountMe } from '../../core/telegram-account';
import { deviceApi, type DeviceInfo } from '../../core/telegram-device';
import { DevicePage } from './DevicePage';

/*
  Страница `/device` (шаг 6.1): здесь человек подтверждает вход приложения Cord на другом устройстве. Код приходит в
  адресе (QR, «Войти через браузер») или вводится руками; кто не вошёл на сайте — входит через Telegram, и возврат
  ведёт сюда же с кодом из хранилища вкладки. Перед решением — что за приложение, когда просило и в чей аккаунт
  войдёт, и предупреждение о чужом коде; решение — только кнопкой.
*/
const LINK_CODE = 'd' + 'A'.repeat(22);
const me: AccountMe = {
  name: 'Нина Ильина',
  username: 'nina',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-7',
  invisible: false,
};
const windows: DeviceInfo = {
  client: 'desktop',
  platform: 'Windows',
  createdAt: '2026-12-20T14:05:00Z',
  expiresIn: 540,
};
const signedOut = () =>
  new ApiError(401, 'TG_WEB_SESSION', 'Вход через Telegram закончился. Войдите ещё раз', {
    code: 'TG_WEB_SESSION',
  });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/device');
  vi.spyOn(accountApi, 'me').mockResolvedValue(me);
  vi.spyOn(deviceApi, 'look').mockResolvedValue(windows);
  vi.spyOn(deviceApi, 'confirm').mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('страница /device', () => {
  it('вошёл и код в адресе — что за приложение, в чей аккаунт, предупреждение; «Подтвердить» — готово', async () => {
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    expect(await screen.findByRole('heading', { name: 'Войти в Cord для Windows?' })).toBeInTheDocument();
    expect(deviceApi.look).toHaveBeenCalledWith(LINK_CODE);
    // Код ушёл из адреса: в истории браузера его нет.
    expect(location.search).toBe('');
    expect(screen.getByText(/Приложение войдёт в аккаунт Нина Ильина/)).toBeInTheDocument();
    expect(screen.getByText(/только если вход начали вы сами/)).toBeInTheDocument();
    expect(screen.getByText(/Запрошено в/)).toBeInTheDocument();
    // Спрос ничего не решает: решение — только кнопкой.
    expect(deviceApi.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    expect(await screen.findByRole('heading', { name: 'Вход подтверждён' })).toBeInTheDocument();
    expect(deviceApi.confirm).toHaveBeenCalledWith(LINK_CODE, true);
    expect(sessionStorage.getItem('cord:tg-device:v1')).toBeNull();
  });

  it('«Отклонить» — отказ службе и «Вход отклонён»', async () => {
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Отклонить' }));
    expect(await screen.findByRole('heading', { name: 'Вход отклонён' })).toBeInTheDocument();
    expect(deviceApi.confirm).toHaveBeenCalledWith(LINK_CODE, false);
  });

  it('не вошёл — «Войти через Telegram» с возвратом сюда; код ждёт во вкладке', async () => {
    vi.mocked(accountApi.me).mockRejectedValue(signedOut());
    const login = vi.spyOn(accountApi, 'login').mockReturnValue(new Promise<never>(() => {}));
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    expect(
      await screen.findByText('Чтобы подтвердить вход в приложении, войдите через Telegram здесь'),
    ).toBeInTheDocument();
    expect(deviceApi.look).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Войти через Telegram' }));
    expect(login).toHaveBeenCalledWith('device');
    expect(sessionStorage.getItem('cord:tg-device:v1')).toBe(LINK_CODE);
  });

  it('возврат от Telegram (`?tg=ok`) — код из вкладки, сразу вопрос', async () => {
    sessionStorage.setItem('cord:tg-device:v1', LINK_CODE);
    localStorage.setItem('cord:tg-pending:v1', String(Date.now()));
    history.replaceState(null, '', '/device?tg=ok');
    render(<DevicePage />);
    expect(await screen.findByRole('heading', { name: 'Войти в Cord для Windows?' })).toBeInTheDocument();
    expect(deviceApi.look).toHaveBeenCalledWith(LINK_CODE);
    expect(location.search).toBe('');
  });

  it('возврат с отказом у Telegram — фраза и снова «Войти через Telegram»', async () => {
    vi.mocked(accountApi.me).mockRejectedValue(signedOut());
    sessionStorage.setItem('cord:tg-device:v1', LINK_CODE);
    history.replaceState(null, '', '/device?tg=cancelled');
    render(<DevicePage />);
    expect(await screen.findByText('Вход отменён')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Войти через Telegram' })).toBeInTheDocument();
  });

  it('без кода — поле: код с экрана приложения → вопрос', async () => {
    render(<DevicePage />);
    const field = await screen.findByLabelText('Код из приложения');
    fireEvent.change(field, { target: { value: 'abcd efgh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }));
    expect(await screen.findByRole('heading', { name: 'Войти в Cord для Windows?' })).toBeInTheDocument();
    expect(deviceApi.look).toHaveBeenCalledWith('abcd efgh');
  });

  it('код не подошёл — снова поле и фраза службы', async () => {
    vi.mocked(deviceApi.look).mockRejectedValue(
      new ApiError(404, 'TG_CODE_INVALID', 'Код не подошёл. Проверьте его или получите новый в Cord', {
        code: 'TG_CODE_INVALID',
      }),
    );
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    expect(
      await screen.findByText('Код не подошёл. Проверьте его или получите новый в Cord'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Код из приложения')).toBeInTheDocument();
    expect(sessionStorage.getItem('cord:tg-device:v1')).toBeNull();
  });

  it('приложение Android — так и названо, с версией системы', async () => {
    vi.mocked(deviceApi.look).mockResolvedValue({ ...windows, client: 'android', platform: 'Android 14' });
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    expect(await screen.findByRole('heading', { name: 'Войти в Cord для Android?' })).toBeInTheDocument();
    expect(screen.getByText('Android 14')).toBeInTheDocument();
  });
});

describe('страница /device: решение отказали', () => {
  it('сессия сайта кончилась посреди решения — снова вход', async () => {
    vi.mocked(deviceApi.confirm).mockRejectedValue(signedOut());
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Войти через Telegram' })).toBeInTheDocument(),
    );
    // Код остался ждать во вкладке: после входа вопрос вернётся.
    expect(sessionStorage.getItem('cord:tg-device:v1')).toBe(LINK_CODE);
  });
});

describe('страница /device: правки ревью безопасности', () => {
  const linked: DeviceInfo = { ...windows, choices: ['KMNP-QRST', 'ABCD-EFGH', 'WXYZ-2345'] };

  it('по ссылке — выбор кода со своего экрана; «Подтвердить» — только после выбора и с ним', async () => {
    vi.mocked(deviceApi.look).mockResolvedValue(linked);
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    expect(
      await screen.findByText(
        'Выберите код, который показан на экране вашего приложения. Если вход начали не вы — отклоните.',
      ),
    ).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Подтвердить' });
    expect(confirm).toBeDisabled();
    const group = screen.getByRole('radiogroup', { name: 'Код на экране приложения' });
    for (const code of linked.choices!) expect(group).toHaveTextContent(code);
    fireEvent.click(screen.getByRole('radio', { name: 'ABCD-EFGH' }));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(await screen.findByRole('heading', { name: 'Вход подтверждён' })).toBeInTheDocument();
    expect(deviceApi.confirm).toHaveBeenCalledWith(LINK_CODE, true, 'ABCD-EFGH');
    // Итог — живой областью: его слышит и читалка экрана.
    expect(screen.getByRole('status')).toHaveTextContent('Вернитесь в приложение');
  });

  it('выбрали не тот код — вход отклонён фразой службы, решать больше нечего', async () => {
    vi.mocked(deviceApi.look).mockResolvedValue(linked);
    vi.mocked(deviceApi.confirm).mockRejectedValue(
      new ApiError(
        409,
        'TG_CODE_MISMATCH',
        'Код не совпал с экраном приложения. Вход отклонён — получите в приложении новый код',
        {
          code: 'TG_CODE_MISMATCH',
        },
      ),
    );
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'KMNP-QRST' }));
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    expect(await screen.findByText(/Код не совпал с экраном приложения/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Подтвердить' })).toBeNull();
  });

  it('временный сбой спроса — «Повторить», код не забыт', async () => {
    vi.mocked(deviceApi.look)
      .mockRejectedValueOnce(
        new ApiError(429, 'TG_RATE_LIMIT', 'Слишком часто. Попробуйте чуть позже', { code: 'TG_RATE_LIMIT' }),
      )
      .mockResolvedValueOnce(windows);
    history.replaceState(null, '', `/device?code=${LINK_CODE}`);
    render(<DevicePage />);
    expect(await screen.findByText('Слишком часто. Попробуйте чуть позже')).toBeInTheDocument();
    expect(sessionStorage.getItem('cord:tg-device:v1')).toBe(LINK_CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('heading', { name: 'Войти в Cord для Windows?' })).toBeInTheDocument();
    expect(deviceApi.look).toHaveBeenCalledTimes(2);
  });

  it('пока узнаём, кто вошёл, у страницы есть заголовок', async () => {
    vi.mocked(accountApi.me).mockReturnValue(new Promise(() => {}));
    render(<DevicePage />);
    expect(screen.getByRole('region', { name: 'Вход в приложении Cord' })).toBeInTheDocument();
  });
});

describe('страница /device: повторное ревью (H1)', () => {
  it('короткий код в адресе не ведёт к вопросу: поле пустое, служба не спрошена', async () => {
    history.replaceState(null, '', '/device?code=ABCD-EFGH');
    render(<DevicePage />);
    const field = await screen.findByLabelText('Код из приложения');
    expect(field).toHaveValue('');
    expect(deviceApi.look).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Подтвердить' })).toBeNull();
    expect(location.search).toBe('');
  });
});
