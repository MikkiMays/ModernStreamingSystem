import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, publicApi } from '../../api/client';
import { setChannelFactory, type Channel } from '../../core/active-meeting';
import * as clientKind from '../../core/client-kind';
import * as desktop from '../../core/desktop';
import { favoriteApi, type Favorite } from '../../core/favorites';
import { favoriteGroupApi } from '../../core/favorite-groups';
import {
  accountApi,
  setSignedHint,
  signedHint,
  type AccountMe,
  type LoginResult,
} from '../../core/telegram-account';
import * as link from '../../core/telegram-link';
import { Home } from '../Home';
import { forgetPanelWidths, ToastProvider } from '../kit';
import { AccountsSection } from '../settings/AccountsSection';
import { ProfileSection } from '../settings/ProfileSection';
import { readPreferences } from '../../core/preferences';
import { markSeen } from '../../core/onboarding';

/*
  Облик входа через Telegram (шаг 6, задача 10, выбор владельца В1): строка аккаунта внизу панели главной, подсказка
  под «Недавними», «Настройки → Аккаунты → Telegram», строка «Профиля», итог возврата и вопрос о переносе полки.
  Служба и ядро — подменой (`accountApi`, каталог), сеть — заглушкой, которая записывает каждый запрос: «Оставить
  только здесь» не шлёт ни одного.
*/
vi.mock('../Settings', () => ({
  Settings: ({ open, section }: { open: boolean; section?: string }) =>
    open ? <div role="dialog" aria-label="Настройки">{`раздел: ${section ?? '—'}`}</div> : null,
}));
vi.mock('../../core/download', () => ({ windowsRelease: async () => null }));

const me: AccountMe = {
  name: 'Ника Сорокина',
  username: 'nika',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-1',
  invisible: false,
};
const favorite = (n: number): Favorite => ({
  roomId: `00000000-0000-4000-8000-00000000000${n}`,
  title: `Своя ${n}`,
  code: '111222333',
  savedAt: n,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
});

const requests: string[] = [];
const clients: QueryClient[] = [];
function providers() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}
function home(extra: { login?: LoginResult | null; loginQuiet?: boolean; onLoginShown?: () => void } = {}) {
  return render(<Home onCreate={vi.fn()} onJoin={vi.fn()} theme="light" setTheme={vi.fn()} {...extra} />, {
    wrapper: providers(),
  });
}
function settings(section: 'accounts' | 'profile', inMeeting = false) {
  const Wrapper = providers();
  const change = vi.fn(async () => {});
  return render(
    <Wrapper>
      <ToastProvider>
        {section === 'accounts' ? (
          <AccountsSection preferences={readPreferences()} change={change} inMeeting={inMeeting} />
        ) : (
          <ProfileSection preferences={readPreferences()} change={change} inMeeting={inMeeting} />
        )}
      </ToastProvider>
    </Wrapper>,
  );
}
/** Вход на сайте открыт всем (`catalog.login`) или нет. */
function catalog(login: boolean) {
  vi.spyOn(link, 'telegramCatalog').mockResolvedValue({ username: 'cord_online_bot', ready: true, login });
}
function signedIn(profile: AccountMe = me) {
  setSignedHint(true);
  vi.spyOn(accountApi, 'me').mockResolvedValue(profile);
}
const tgOff = () => new ApiError(503, 'TG_OFF', 'Вход через Telegram сейчас выключен', { code: 'TG_OFF' });
const panel = () => screen.getByRole('complementary', { name: 'Боковая панель' });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetPanelWidths();
  // Знакомство пройдено: до его конца подсказка под «Недавними» ждёт (задача 11).
  markSeen('tour');
  requests.length = 0;
  const silent: Channel = {
    postMessage() {},
    addEventListener() {},
    removeEventListener() {},
    close() {},
  };
  setChannelFactory(() => silent);
  // Широкий экран: панель — своя колонка, а не выдвижное меню.
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query.includes('min-width'),
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      // Аналитика уходит по своему таймеру и на медленной машине попадала в чужую проверку.
      if (String(url) !== '/api/v1/t') requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
      return new Response(null, { status: 204 });
    }),
  );
  vi.spyOn(publicApi, 'capabilities').mockResolvedValue({ favoritesMax: 10 } as never);
  vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
  vi.spyOn(favoriteGroupApi, 'list').mockResolvedValue([]);
  vi.spyOn(accountApi, 'home').mockResolvedValue({
    me: { name: me.name, avatar: null },
    live: [],
    places: [],
    friends: [],
    shelf: [],
  });
  catalog(true);
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('строка аккаунта в панели главной', () => {
  it('сайт без входа (каталог без login) — строки нет, подсказки тоже', async () => {
    catalog(false);
    home();
    await waitFor(() => expect(link.telegramCatalog).toHaveBeenCalled());
    await act(async () => {});
    expect(within(panel()).queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
    expect(screen.queryByRole('region', { name: /на всех ваших устройствах/ })).toBeNull();
  });

  it('не вошёл — тихая строка «Войти через Telegram» над «Настройками»; вход зовёт signIn("home") и занимает её', async () => {
    const login = vi.spyOn(accountApi, 'login').mockReturnValue(new Promise<never>(() => {}));
    home();
    const row = await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
    // Первая в подвале панели — над «Настройками».
    const foot = row.closest('.home-nav__foot')!;
    expect(foot.querySelector('button')).toBe(row);
    fireEvent.click(row);
    expect(login).toHaveBeenCalledWith('home');
    const busy = await within(panel()).findByRole('button', { name: 'Открываем Telegram…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('отказ службы при входе — тостом, строка снова свободна', async () => {
    vi.spyOn(accountApi, 'login').mockRejectedValue(tgOff());
    home();
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Войти через Telegram' }));
    expect(await screen.findByText('Вход через Telegram сейчас выключен')).toBeInTheDocument();
    expect(within(panel()).getByRole('button', { name: 'Войти через Telegram' })).toBeEnabled();
  });

  it('вошёл — лицо и имя; меню: «Невидимка», «Аккаунт» (Настройки → Аккаунты), «Выйти»', async () => {
    signedIn();
    home();
    const trigger = await within(panel()).findByRole('button', { name: 'Аккаунт Telegram: Ника Сорокина' });
    expect(trigger).toHaveTextContent('Ника Сорокина');
    fireEvent.click(trigger);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Невидимка/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(menu).getByRole('menuitem', { name: 'Выйти' })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Аккаунт' }));
    expect(await screen.findByRole('dialog', { name: 'Настройки' })).toHaveTextContent('раздел: accounts');
  });

  it('«Невидимка» в меню — правка профиля службой, переключатель включён сразу', async () => {
    signedIn();
    const edit = vi.spyOn(accountApi, 'editMe').mockResolvedValue({ ...me, invisible: true });
    home();
    fireEvent.click(await within(panel()).findByRole('button', { name: /^Аккаунт Telegram/ }));
    const item = await screen.findByRole('menuitemcheckbox', { name: /Невидимка/ });
    fireEvent.click(item);
    expect(edit).toHaveBeenCalledWith({ invisible: true });
    await waitFor(() => expect(item).toHaveAttribute('aria-checked', 'true'));
  });

  it('«Выйти» — без вопроса: тост, «не вошёл», фокус остаётся на строке', async () => {
    signedIn();
    const logout = vi.spyOn(accountApi, 'logout').mockResolvedValue(undefined);
    home();
    fireEvent.click(await within(panel()).findByRole('button', { name: /^Аккаунт Telegram/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Выйти' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('Вы вышли. Встречи этого устройства остались здесь')).toBeInTheDocument();
    expect(logout).toHaveBeenCalledOnce();
    expect(signedHint()).toBe(false);
    const row = await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it('«Выйти везде» в меню аккаунта (шаг 6.1) — служба закрывает все сессии, здесь — «не вошёл»', async () => {
    signedIn();
    const all = vi.spyOn(accountApi, 'logoutAll').mockResolvedValue(undefined);
    home();
    fireEvent.click(await within(panel()).findByRole('button', { name: /^Аккаунт Telegram/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Выйти везде' }));
    expect(await screen.findByText('Вы вышли на всех устройствах')).toBeInTheDocument();
    expect(all).toHaveBeenCalledOnce();
    expect(signedHint()).toBe(false);
  });

  it('M9: отметка есть, а служба ответила 503 TG_OFF — строка остаётся, в меню «Выйти»; после него фокус на «Настройках»', async () => {
    catalog(false);
    setSignedHint(true);
    vi.spyOn(accountApi, 'me').mockRejectedValue(tgOff());
    const logout = vi.spyOn(accountApi, 'logout').mockResolvedValue(undefined);
    home();
    // Сбой службы повторяется один раз (через секунду) — до него «проверяем».
    const trigger = await within(panel()).findByRole(
      'button',
      { name: 'Аккаунт Telegram: Telegram' },
      { timeout: 3000 },
    );
    fireEvent.click(trigger);
    expect(
      await screen.findByText('Аккаунт Telegram сейчас недоступен. Выйти можно и сейчас'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('menuitemcheckbox', { name: /Невидимка/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Выйти' }));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(within(panel()).queryByRole('button', { name: /^Аккаунт Telegram/ })).toBeNull(),
    );
    expect(signedHint()).toBe(false);
    await waitFor(() =>
      expect(document.activeElement).toBe(within(panel()).getByRole('button', { name: 'Настройки' })),
    );
  });

  it('в клиенте Windows (шаг 6.1) строка входа — по каталогу `device`; без него строки нет', async () => {
    vi.spyOn(clientKind, 'clientKind').mockReturnValue('desktop');
    // Каталог службы до шага 6.1: `login` есть, `device` нет — вход сайта в приложении не работает.
    const view = home();
    await waitFor(() => expect(link.telegramCatalog).toHaveBeenCalled());
    await act(async () => {});
    expect(within(panel()).queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
    view.unmount();
    clients.splice(0).forEach((client) => client.clear());
    vi.spyOn(link, 'telegramCatalog').mockResolvedValue({
      username: 'cord_online_bot',
      ready: true,
      login: true,
      device: true,
    });
    const login = vi.spyOn(accountApi, 'login');
    home();
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Войти через Telegram' }));
    // Страница никуда не уходит: окно с кодом.
    expect(await screen.findByRole('dialog', { name: 'Вход через Telegram' })).toBeInTheDocument();
    expect(login).not.toHaveBeenCalled();
    expect(requests).toContain('POST /api/v1/telegram/web/device');
  });

  it('в клиенте Windows вошедший (шаг 6.1) — имя и меню, служба о входе спрашивается', async () => {
    vi.spyOn(clientKind, 'clientKind').mockReturnValue('desktop');
    signedIn();
    home();
    expect(
      await within(panel()).findByRole('button', { name: 'Аккаунт Telegram: Ника Сорокина' }),
    ).toBeInTheDocument();
    expect(accountApi.me).toHaveBeenCalled();
  });
});

describe('подсказка под «Недавними»', () => {
  const hint = () => screen.queryByRole('region', { name: 'Встречи и беседы — на всех ваших устройствах' });

  it('не вошедшему при открытом входе; вход из неё — signIn("home"); закрытие помнится', async () => {
    const login = vi.spyOn(accountApi, 'login').mockReturnValue(new Promise<never>(() => {}));
    const view = home();
    const region = await screen.findByRole('region', {
      name: 'Встречи и беседы — на всех ваших устройствах',
    });
    fireEvent.click(within(region).getByRole('button', { name: 'Войти через Telegram' }));
    expect(login).toHaveBeenCalledWith('home');
    fireEvent.click(within(region).getByRole('button', { name: 'Скрыть подсказку' }));
    expect(hint()).toBeNull();
    view.unmount();
    home();
    await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
    expect(hint()).toBeNull();
  });

  it('вошедшему её нет, и после «Выйти» она не возвращается: здесь уже входили', async () => {
    signedIn();
    vi.spyOn(accountApi, 'logout').mockResolvedValue(undefined);
    home();
    fireEvent.click(await within(panel()).findByRole('button', { name: /^Аккаунт Telegram/ }));
    expect(hint()).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Выйти' }));
    await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
    expect(hint()).toBeNull();
  });
});

describe('итог возврата от Telegram и вопрос о переносе полки', () => {
  it('ok — «Вы вошли как …» и следом вопрос одним окном; фокус на «Оставить только здесь», ответ без запросов', async () => {
    signedIn();
    vi.mocked(favoriteApi.list).mockResolvedValue([favorite(1), favorite(2), favorite(3)]);
    const importDevice = vi.spyOn(accountApi, 'importDevice');
    const shown = vi.fn();
    home({ login: 'ok', onLoginShown: shown });
    // Приветствие — заголовком вопроса, а не тостом поверх его кнопок (на телефоне вопрос — лист снизу).
    const dialog = await screen.findByRole('dialog', { name: 'Вы вошли как Ника Сорокина' });
    expect(screen.getAllByText('Вы вошли как Ника Сорокина')).toHaveLength(1);
    expect(dialog).toHaveTextContent('На этом устройстве 3 встречи в избранном. Добавить их в аккаунт?');
    const keep = within(dialog).getByRole('button', { name: 'Оставить только здесь' });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    requests.length = 0;
    fireEvent.click(keep);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Вы вошли как Ника Сорокина' })).toBeNull(),
    );
    expect(importDevice).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(localStorage.getItem('cord:tg-import:v1')).toBe('kept');
    expect(shown).toHaveBeenCalled();
  });

  it('вход по коду в приложении (шаг 6.1) — приветствие уже сказало окно: вопрос о полке без «Вы вошли как»', async () => {
    signedIn();
    vi.mocked(favoriteApi.list).mockResolvedValue([favorite(1), favorite(2)]);
    home({ login: 'ok', loginQuiet: true });
    const dialog = await screen.findByRole('dialog', { name: 'Избранное этого устройства' });
    expect(dialog).toHaveTextContent('На этом устройстве 2 встречи в избранном. Добавить их в аккаунт?');
    expect(screen.queryByText('Вы вошли как Ника Сорокина')).toBeNull();
  });

  it('«Добавить» — перенос службой и «Добавлено: N»; вопрос на устройстве больше не задаётся', async () => {
    signedIn();
    vi.mocked(favoriteApi.list).mockResolvedValue([favorite(1), favorite(2)]);
    const importDevice = vi.spyOn(accountApi, 'importDevice').mockResolvedValue({ added: 2, rooms: [] });
    const view = home({ login: 'ok' });
    const dialog = await screen.findByRole('dialog', { name: 'Вы вошли как Ника Сорокина' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));
    expect(await screen.findByText('Добавлено: 2')).toBeInTheDocument();
    expect(importDevice).toHaveBeenCalledOnce();
    view.unmount();
    home({ login: 'ok' });
    expect(await screen.findByText('Вы вошли как Ника Сорокина')).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Оставить только здесь' })).toBeNull();
  });

  it('«Добавить», а нового нет (всё уже в аккаунте) — не «Добавлено: 0»', async () => {
    signedIn();
    vi.mocked(favoriteApi.list).mockResolvedValue([favorite(1)]);
    vi.spyOn(accountApi, 'importDevice').mockResolvedValue({ added: 0, rooms: [] });
    home({ login: 'ok' });
    const dialog = await screen.findByRole('dialog', { name: 'Вы вошли как Ника Сорокина' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));
    expect(
      await screen.findByText('Ничего нового — эти встречи уже в аккаунте или не переносятся'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Добавлено: 0')).toBeNull();
  });

  it('без итога входа в адресе главная ничего лишнего не спрашивает — и избранное в клиенте Windows (WinUI) тоже', async () => {
    vi.spyOn(desktop, 'hasFeature').mockImplementation((name) => name === 'sidebar');
    home();
    await act(async () => {});
    await act(async () => {});
    expect(favoriteApi.list).not.toHaveBeenCalled();
  });

  it('пустая полка устройства — вопроса нет никогда, и позже с избранным тоже', async () => {
    signedIn();
    const shown = vi.fn();
    const view = home({ login: 'ok', onLoginShown: shown });
    expect(await screen.findByText('Вы вошли как Ника Сорокина')).toBeInTheDocument();
    await waitFor(() => expect(shown).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Оставить только здесь' })).toBeNull();
    view.unmount();
    vi.mocked(favoriteApi.list).mockResolvedValue([favorite(1)]);
    home({ login: 'ok' });
    expect(await screen.findByText('Вы вошли как Ника Сорокина')).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Оставить только здесь' })).toBeNull();
  });

  it('M8: прочие итоги — тостом, только если вход на сайте есть; подсунутый ?tg=failed без входа — ничего', async () => {
    const shown = vi.fn();
    const view = home({ login: 'failed', onLoginShown: shown });
    expect(
      await screen.findByText('Не получилось войти через Telegram. Попробуйте ещё раз'),
    ).toBeInTheDocument();
    view.unmount();
    catalog(false);
    const quiet = vi.fn();
    home({ login: 'failed', onLoginShown: quiet });
    await waitFor(() => expect(quiet).toHaveBeenCalled());
    expect(screen.queryByText('Не получилось войти через Telegram. Попробуйте ещё раз')).toBeNull();
  });
});

describe('«Настройки → Аккаунты → Telegram»', () => {
  it('вошёл — «Выйти везде» с пояснением (шаг 6.1): все сессии закрыты, здесь — «не вошёл»', async () => {
    signedIn();
    const all = vi.spyOn(accountApi, 'logoutAll').mockResolvedValue(undefined);
    settings('accounts');
    expect(
      await screen.findByText('Закроет вход через Telegram на всех ваших устройствах — и здесь'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Выйти везде' }));
    expect(await screen.findByText('Вы вышли на всех устройствах')).toBeInTheDocument();
    expect(all).toHaveBeenCalledOnce();
    expect(signedHint()).toBe(false);
  });

  const row = () =>
    document.getElementById('setting-account-telegram') ??
    screen.getByText('Telegram').closest('.setting-row')!;

  it('не вошёл — «Войти через Telegram» (возврат в настройки) и пояснение', async () => {
    const login = vi.spyOn(accountApi, 'login').mockReturnValue(new Promise<never>(() => {}));
    settings('accounts');
    const button = await screen.findByRole('button', { name: 'Войти через Telegram' });
    expect(row()).toHaveTextContent('Встречи и беседы — на всех ваших устройствах');
    fireEvent.click(button);
    expect(login).toHaveBeenCalledWith('settings');
    expect(await screen.findByRole('button', { name: 'Открываем Telegram…' })).toBeDisabled();
  });

  it('ступень off (вход закрыт): «Скоро» справа, как до шага 6 — плашка серая, строка не раскладывается в столбик', async () => {
    catalog(false);
    settings('accounts');
    await waitFor(() => expect(row()).toHaveTextContent('Скоро'));
    expect(row()).not.toHaveAttribute('data-stack');
    expect((row() as HTMLElement).style.getPropertyValue('--platform')).toBe('');
  });

  it('каталог ещё не ответил — плашка серая, ни синего, ни кнопки, ни «Скоро»', async () => {
    vi.mocked(link.telegramCatalog).mockReturnValue(new Promise(() => {}));
    settings('accounts');
    await waitFor(() => expect(link.telegramCatalog).toHaveBeenCalled());
    await act(async () => {});
    expect((row() as HTMLElement).style.getPropertyValue('--platform')).toBe('');
    expect(row()).not.toHaveAttribute('data-stack');
    expect(row()).toHaveAttribute('aria-busy', 'true');
    expect(row()).not.toHaveTextContent('Скоро');
    expect(screen.queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
  });

  it('вход открыт — синяя плашка и кнопка, в узком окне кнопка под подписью (`data-stack`)', async () => {
    settings('accounts');
    await screen.findByRole('button', { name: 'Войти через Telegram' });
    expect(row()).toHaveAttribute('data-stack');
    expect((row() as HTMLElement).style.getPropertyValue('--platform')).toBe('var(--brand-telegram)');
  });

  it('вход закрыт — «Скоро»; в приложении Windows без `device` в каталоге — тоже «Скоро»', async () => {
    catalog(false);
    const view = settings('accounts');
    await waitFor(() => expect(row()).toHaveTextContent('Скоро'));
    expect(screen.queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
    view.unmount();
    vi.spyOn(clientKind, 'clientKind').mockReturnValue('desktop');
    catalog(true);
    settings('accounts');
    await waitFor(() => expect(row()).toHaveTextContent('Скоро'));
    expect(screen.queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
  });

  it('в приложении Windows с `device` (шаг 6.1) — «Войти через Telegram» и во встрече: окно с кодом', async () => {
    vi.spyOn(clientKind, 'clientKind').mockReturnValue('desktop');
    vi.spyOn(link, 'telegramCatalog').mockResolvedValue({
      username: 'cord_online_bot',
      ready: true,
      login: true,
      device: true,
    });
    settings('accounts', true);
    fireEvent.click(await screen.findByRole('button', { name: 'Войти через Telegram' }));
    expect(await screen.findByRole('dialog', { name: 'Вход через Telegram' })).toBeInTheDocument();
    expect(row()).not.toHaveTextContent('Скоро');
  });

  it('во встрече кнопки входа нет — вход увёл бы страницу от разговора', async () => {
    settings('accounts', true);
    await waitFor(() => expect(row()).toHaveTextContent('Войти можно на главной — вне встречи'));
    expect(screen.queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
  });

  it('вошёл — имя, «Выйти» и панель: «Невидимка» с пояснением, «Удалить мои данные»', async () => {
    signedIn();
    settings('accounts');
    expect(await screen.findByText('Ника Сорокина')).toBeInTheDocument();
    expect(row()).toHaveTextContent('Вы вошли через Telegram');
    expect(screen.getByRole('button', { name: 'Выйти' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Невидимка/ })).not.toBeChecked();
    expect(row()).toHaveTextContent('не видят здесь, в какой вы встрече');
    expect(screen.getByRole('button', { name: 'Удалить мои данные' })).toBeInTheDocument();
  });

  it('«Удалить мои данные» — только после подтверждения, затем «не вошёл»', async () => {
    signedIn();
    const erase = vi.spyOn(accountApi, 'erase').mockResolvedValue(undefined);
    settings('accounts');
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить мои данные' }));
    const dialog = await screen.findByRole('dialog', { name: 'Удалить мои данные?' });
    expect(dialog).toHaveTextContent('Избранное этого устройства останется');
    expect(erase).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Не удалять' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(erase).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить мои данные' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: 'Удалить мои данные?' })).getByRole('button', {
        name: 'Удалить мои данные',
      }),
    );
    await waitFor(() => expect(erase).toHaveBeenCalledOnce());
    expect(
      await screen.findByText('Данные удалены. Избранное этого устройства осталось здесь'),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Войти через Telegram' })).toBeInTheDocument();
    expect(signedHint()).toBe(false);
  });

  it('«Удалить мои данные», а сессии уже нет (401 TG_WEB_SESSION) — не «Данные удалены», а «войдите снова»', async () => {
    signedIn();
    vi.spyOn(accountApi, 'erase').mockRejectedValue(
      new ApiError(401, 'TG_WEB_SESSION', 'Войдите ещё раз', { code: 'TG_WEB_SESSION' }),
    );
    settings('accounts');
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить мои данные' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: 'Удалить мои данные?' })).getByRole('button', {
        name: 'Удалить мои данные',
      }),
    );
    expect(
      await screen.findByText(
        'Вход через Telegram здесь уже закончился. Войдите снова, чтобы удалить данные',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Данные удалены/)).toBeNull();
    expect(await screen.findByRole('button', { name: 'Войти через Telegram' })).toBeInTheDocument();
    expect(signedHint()).toBe(false);
  });

  it('«Выйти» — без вопроса; фокус остаётся на строке Telegram', async () => {
    signedIn();
    vi.spyOn(accountApi, 'logout').mockResolvedValue(undefined);
    settings('accounts');
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }));
    expect(await screen.findByText('Вы вышли. Встречи этого устройства остались здесь')).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Войти через Telegram' });
    await waitFor(() => expect(document.activeElement).toBe(row()));
  });

  it('M9: вход приостановлен (503 TG_OFF) — «Выйти» всё равно есть', async () => {
    catalog(false);
    setSignedHint(true);
    vi.spyOn(accountApi, 'me').mockRejectedValue(tgOff());
    const logout = vi.spyOn(accountApi, 'logout').mockResolvedValue(undefined);
    settings('accounts');
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }, { timeout: 3000 }));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    await waitFor(() => expect(row()).toHaveTextContent('Скоро'));
  });
});

describe('«Настройки → Профиль»', () => {
  it('не вошёл — «Войти через Telegram» под карточкой; вошёл — «Вы вошли как …» и «Выйти»', async () => {
    const login = vi.spyOn(accountApi, 'login').mockReturnValue(new Promise<never>(() => {}));
    const view = settings('profile');
    fireEvent.click(await screen.findByRole('button', { name: 'Войти через Telegram' }));
    expect(login).toHaveBeenCalledWith('settings');
    view.unmount();
    signedIn();
    settings('profile');
    expect(await screen.findByText('Вы вошли как Ника Сорокина')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Выйти' })).toBeInTheDocument();
  });

  it('сайт без входа — строки нет', async () => {
    catalog(false);
    settings('profile');
    await waitFor(() => expect(link.telegramCatalog).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Войти через Telegram' })).toBeNull();
  });
});
