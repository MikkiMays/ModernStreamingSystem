import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import { ApiError } from '../api/client';
import { PROFILE_KEY } from './identity';
import { getRecent, rememberMeeting } from './recent';
import { listRecent } from './recent-meetings';
import {
  accountApi,
  accountEntryOf,
  enteredByAccount,
  forgetAccountEntries,
  forgetAccountLocally,
  hideLoginHint,
  importAsked,
  loginHintHidden,
  loginResultText,
  markAccountEntry,
  previewOn,
  enablePreview,
  sessionGone,
  signedOutAnswer,
  setLoginNavigation,
  setSignedHint,
  signedHint,
  rememberImport,
  takeLoginResult,
  takeLoginReturn,
  unmarkAccountEntry,
} from './telegram-account';
import { t } from '../i18n';

/*
  Аккаунт Telegram на сайте (шаг 6, задача 7): клиент службы — `credentials: 'same-origin'` (сессия — cookie
  `__Host-cord-tg`, её ставит служба, веб её не видит), `X-Cord-Web: 1` (решение 9) и слово клиента (решение 18).
  Отметки устройства: «здесь входили» (`cord:tg-signed:v1`), показ входа проверяющим (`cord:tg-login-preview`),
  «вход начат здесь» (`cord:tg-pending:v1`, Ruling 5); вход во встречу из аккаунта — только отметкой вкладки.
*/
const ROOM = '0b7c2f1e-5d4a-4c3b-9a8e-7f6d5c4b3a21';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const call = (index = 0) => {
  const [url, init] = fetchMock.mock.calls[index]!;
  return {
    url,
    method: init?.method ?? 'GET',
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    init,
  };
};
const navigate = vi.fn<(url: string) => void>();
const LOGIN_URL = 'https://oauth.telegram.org/auth?client_id=1&state=s&code_challenge=c';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  fetchMock.mockReset();
  navigate.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  setLoginNavigation(navigate);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('клиент аккаунта', () => {
  it('каждый запрос — со своего источника: X-Cord-Web: 1, слово клиента и cookie того же источника', async () => {
    fetchMock.mockImplementation(async (url) =>
      url.endsWith('/login') ? json({ url: LOGIN_URL }) : new Response(null, { status: 204 }),
    );
    void accountApi.login('home');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
    await accountApi.logout();
    await accountApi.me();
    await accountApi.editMe({ invisible: true });
    await accountApi.erase();
    await accountApi.home();
    await accountApi.save({ roomId: ROOM, credential: 'room-pass' });
    await accountApi.edit(ROOM, { pinned: true, alias: 'Своя' });
    await accountApi.remove(ROOM);
    await accountApi.importDevice();
    await accountApi.enter({ room: ROOM }, 'Ника', 'command-1');
    const base = '/api/v1/telegram/web';
    expect(fetchMock.mock.calls.map((_, i) => `${call(i).method} ${call(i).url}`)).toEqual([
      `POST ${base}/login`,
      `POST ${base}/logout`,
      `GET ${base}/me`,
      `PATCH ${base}/me`,
      `DELETE ${base}/me`,
      `GET ${base}/home`,
      `PUT ${base}/shelf/${ROOM}`,
      `PATCH ${base}/shelf/${ROOM}`,
      `DELETE ${base}/shelf/${ROOM}`,
      `POST ${base}/shelf/import`,
      `POST ${base}/enter`,
    ]);
    for (const [i] of fetchMock.mock.calls.entries()) {
      expect(call(i).headers['X-Cord-Web']).toBe('1');
      expect(call(i).headers['X-Cord-Client']).toBe('web');
      expect(call(i).init?.credentials).toBe('same-origin');
      // Сессия — cookie службы: ни пропуска, ни токена веб сам не шлёт.
      expect(call(i).headers.Authorization).toBeUndefined();
    }
  });

  it('тела запросов: куда вернуть, пропуск звезды, секрет профиля переноса, цель входа', async () => {
    localStorage.setItem(PROFILE_KEY, 'p'.repeat(43));
    fetchMock.mockImplementation(async (url) =>
      url.endsWith('/login') ? json({ url: LOGIN_URL }) : new Response(null, { status: 204 }),
    );
    void accountApi.login('settings');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(LOGIN_URL));
    await accountApi.save({ roomId: ROOM, credential: 'room-pass' });
    await accountApi.importDevice();
    await accountApi.enter({ room: ROOM }, 'Ника', 'command-1', 'other-room');
    await accountApi.enter({ place: 'pAAAA' }, '', 'command-2');
    await accountApi.edit(ROOM, { alias: '' });
    expect(call(0).body).toEqual({ return: 'settings' });
    expect(call(1).body).toEqual({ credential: 'room-pass' });
    expect(call(2).body).toEqual({ profile: 'p'.repeat(43) });
    expect(call(3).body).toEqual({ room: ROOM, name: 'Ника', commandId: 'command-1', leave: 'other-room' });
    // Во встречу беседы — имя из Telegram: своё имя службе не уходит.
    expect(call(4).body).toEqual({ place: 'pAAAA', commandId: 'command-2' });
    expect(call(5).body).toEqual({ alias: '' });
  });

  it('вход уходит только к Telegram и только после отметки «вход начат здесь»', async () => {
    fetchMock.mockResolvedValueOnce(json({ url: 'https://evil.example/auth?state=s' }));
    await expect(accountApi.login('home')).rejects.toThrow();
    expect(navigate).not.toHaveBeenCalled();
    expect(localStorage.getItem('cord:tg-pending:v1')).toBeNull();
    fetchMock.mockResolvedValueOnce(json({ url: LOGIN_URL }));
    let settled = false;
    void accountApi.login('home').finally(() => (settled = true));
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(LOGIN_URL));
    expect(localStorage.getItem('cord:tg-pending:v1')).not.toBeNull();
    // Страница уходит: обещание не исполняется, интерфейс не успевает показать «готово».
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it('отказ — ApiError с кодом службы; отказ ядра без фразы — словами каталога (LINKED_ELSEWHERE)', async () => {
    fetchMock.mockResolvedValueOnce(json({ code: 'LINKED_ELSEWHERE', detail: '' }, 403));
    const linked = await accountApi.save({ roomId: ROOM, credential: 'room-pass' }).catch((e: unknown) => e);
    expect(linked).toBeInstanceOf(ApiError);
    expect((linked as ApiError).code).toBe('LINKED_ELSEWHERE');
    expect((linked as ApiError).message).toBe(
      'Эта встреча на этом устройстве уже связана с другим аккаунтом Telegram',
    );
    fetchMock.mockResolvedValueOnce(
      json({ code: 'TG_WEB_SESSION', detail: 'Вход через Telegram закончился. Войдите ещё раз' }, 401),
    );
    const gone = await accountApi.home().catch((e: unknown) => e);
    expect(sessionGone(gone)).toBe(true);
    expect(signedOutAnswer(gone)).toBe(true);
    // Служба без шага 6: 404 вовсе без кода — «не вошёл» только в ответ на «кто вошёл» и главную; у правки строки
    // полки тот же 404 — «такой строки нет», а не конец сессии (решение контролёра 13).
    fetchMock.mockResolvedValueOnce(new Response('404 page not found', { status: 404 }));
    const absent = await accountApi.me().catch((e: unknown) => e);
    expect(signedOutAnswer(absent)).toBe(true);
    expect(sessionGone(absent)).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(sessionGone(await accountApi.edit(ROOM, { pinned: true }).catch((e: unknown) => e))).toBe(false);
    fetchMock.mockResolvedValueOnce(
      json({ code: 'TG_OFF', detail: 'Cord в Telegram сейчас недоступен' }, 503),
    );
    expect(signedOutAnswer(await accountApi.home().catch((e: unknown) => e))).toBe(false);
  });
});

describe('итог входа в адресе главной', () => {
  it('возвращает итог и оставляет адрес «/»; «отменён» — фразой каталога', () => {
    history.replaceState(null, '', '/?tg=cancelled');
    expect(takeLoginResult()).toBe('cancelled');
    expect(location.pathname + location.search).toBe('/');
    expect(loginResultText(t, 'cancelled')).toBe('Вход отменён');
    expect(loginResultText(t, 'expired')).toBe('Вход не завершён — начните ещё раз');
    expect(loginResultText(t, 'failed')).toBe('Не получилось войти через Telegram. Попробуйте ещё раз');
    expect(loginResultText(t, 'closed')).toBe('Вход через Telegram пока открыт не всем');
    expect(takeLoginResult()).toBeNull();
  });

  it('ok после своего начала входа — отметка «здесь входили» стоит; раздел возврата из адреса уходит', async () => {
    fetchMock.mockResolvedValueOnce(json({ url: LOGIN_URL }));
    void accountApi.login('settings');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
    history.replaceState(null, '', '/?tg=ok&open=accounts');
    expect(signedHint()).toBe(false);
    expect(takeLoginResult()).toBe('ok');
    expect(signedHint()).toBe(true);
    expect(location.pathname + location.search).toBe('/');
    expect(localStorage.getItem('cord:tg-pending:v1')).toBeNull();
  });

  it('ok без своего начала (ссылку подсунули) или старше 10 минут — отметки нет (Ruling 5)', () => {
    history.replaceState(null, '', '/?tg=ok');
    expect(takeLoginResult()).toBeNull();
    expect(signedHint()).toBe(false);
    localStorage.setItem('cord:tg-pending:v1', String(Date.now() - 11 * 60_000));
    history.replaceState(null, '', '/?tg=ok');
    expect(takeLoginResult()).toBeNull();
    expect(signedHint()).toBe(false);
    expect(localStorage.getItem('cord:tg-pending:v1')).toBeNull();
  });

  it('вход в двух вкладках: первая — expired, вторая следом — ok, и отметка «здесь входили» стоит', async () => {
    fetchMock.mockImplementation(async () => json({ url: LOGIN_URL }));
    void accountApi.login('home');
    void accountApi.login('home');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
    // Человек подтвердил первую вкладку — её якорь вторая затёрла.
    history.replaceState(null, '', '/?tg=expired');
    expect(takeLoginResult()).toBe('expired');
    expect(localStorage.getItem('cord:tg-pending:v1')).not.toBeNull();
    history.replaceState(null, '', '/?tg=ok');
    expect(takeLoginResult()).toBe('ok');
    expect(signedHint()).toBe(true);
    expect(localStorage.getItem('cord:tg-pending:v1')).toBeNull();
  });

  it('незнакомый итог — ничего, но адрес чистый; чужие параметры остаются', () => {
    history.replaceState(null, '', '/?tg=weird&x=1');
    expect(takeLoginResult()).toBeNull();
    expect(location.search).toBe('?x=1');
  });

  it('раздел возврата (`open=accounts`) — только у своего `ok`: прочим итогам и подсунутой ссылке его нет (В-3)', () => {
    localStorage.setItem('cord:tg-pending:v1', String(Date.now()));
    history.replaceState(null, '', '/?tg=ok&open=accounts');
    expect(takeLoginReturn()).toEqual({ result: 'ok', open: 'accounts' });
    expect(location.search).toBe('');
    history.replaceState(null, '', '/?tg=ok&open=accounts');
    expect(takeLoginReturn()).toEqual({ result: null, open: null });
    history.replaceState(null, '', '/?tg=failed&open=accounts');
    expect(takeLoginReturn()).toEqual({ result: 'failed', open: null });
    history.replaceState(null, '', '/?open=accounts');
    expect(takeLoginReturn()).toEqual({ result: null, open: null });
    // Чужой параметр без итога входа — не наш, адрес не трогаем.
    expect(location.search).toBe('?open=accounts');
  });

  it('tg-preview=1 ставит показ входа на устройстве, tg-preview=0 снимает', () => {
    history.replaceState(null, '', '/?tg-preview=1');
    expect(takeLoginResult()).toBeNull();
    expect(previewOn()).toBe(true);
    expect(location.search).toBe('');
    history.replaceState(null, '', '/?tg-preview=0');
    takeLoginResult();
    expect(previewOn()).toBe(false);
  });
});

describe('вход во встречу из аккаунта — отметкой вкладки', () => {
  const admission = (roomId: string) =>
    ({
      roomId,
      credential: `${roomId}.secret`,
      participantId: `${roomId}-me`,
      inviteUrl: null,
      recoverySeconds: 30,
      snapshot: { id: roomId, title: 'Встреча', code: '123456789', closedAt: null, participants: [] },
    }) as unknown as Admission;

  it('помнит цель входа; снятая отметка — снова встреча устройства', () => {
    markAccountEntry('room-a', { place: 'pAAAA' });
    markAccountEntry('room-b', { room: 'room-b' });
    expect(accountEntryOf('room-a')).toEqual({ place: 'pAAAA' });
    expect(enteredByAccount('room-b')).toBe(true);
    expect(localStorage.length).toBe(0);
    unmarkAccountEntry('room-b');
    expect(enteredByAccount('room-b')).toBe(false);
    expect(accountEntryOf('room-c')).toBeNull();
  });

  it('забыть входы аккаунта — стереть и допуски этих встреч во вкладке; допуск встречи устройства цел', () => {
    markAccountEntry('room-a', { room: 'room-a' });
    rememberMeeting(admission('room-a'));
    rememberMeeting(admission('room-d'));
    forgetAccountEntries();
    expect(getRecent('room-a')).toBeUndefined();
    expect(getRecent('room-d')).toBeDefined();
    expect(sessionStorage.getItem('cord:tg-entered:v1')).toBeNull();
    expect(accountEntryOf('room-a')).toBeNull();
    // Встреча может идти и после «Выйти» (решение 20): её допуск вкладки пишется снова, но в «Недавние» устройства
    // пропуск аккаунта не попадает, пока жива вкладка, — и после перезагрузки (Review Focus 1).
    expect(enteredByAccount('room-a')).toBe(true);
    expect(sessionStorage.getItem('cord:tg-passes:v1')).toContain('room-a');
    rememberMeeting(admission('room-a'));
    expect(listRecent().map((entry) => entry.roomId)).toEqual(['room-d']);
    // Второй «Выйти» стирает и этот допуск вкладки.
    forgetAccountEntries();
    expect(getRecent('room-a')).toBeUndefined();
  });

  it('выход на устройстве: отметки «здесь входили» и «вход начат» сняты, отметки устройства остаются (В-4)', () => {
    setSignedHint(true);
    localStorage.setItem('cord:tg-pending:v1', String(Date.now()));
    localStorage.setItem('cord:tg-login-preview', '1');
    rememberImport('kept');
    hideLoginHint('signed');
    markAccountEntry('room-a', { place: 'pAAAA' });
    forgetAccountLocally();
    expect(signedHint()).toBe(false);
    expect(localStorage.getItem('cord:tg-pending:v1')).toBeNull();
    expect(accountEntryOf('room-a')).toBeNull();
    // Показ входа, ответ о переносе полки и подсказка под «Недавними» — устройства, а не аккаунта.
    expect(previewOn()).toBe(true);
    expect(importAsked()).toBe(true);
    expect(loginHintHidden()).toBe(true);
  });

  it('подсказку закрывают один раз: второй повод её не переписывает', () => {
    expect(loginHintHidden()).toBe(false);
    hideLoginHint('closed');
    hideLoginHint('signed');
    expect(localStorage.getItem('cord:tg-hint:v1')).toBe('closed');
  });
});

describe('показ входа проверяющему в приложении (шаг 6.1)', () => {
  it('ссылка cord://settings/tgpreview включает тот же показ, что ?tg-preview=1 на сайте', () => {
    expect(previewOn()).toBe(false);
    enablePreview();
    expect(previewOn()).toBe(true);
    expect(localStorage.getItem('cord:tg-login-preview')).toBe('1');
  });
});
