import type {
  Ack,
  Admission,
  Attachment,
  Capabilities,
  Command,
  E2eeCards,
  DurakGame,
  MessagePage,
  PokerGame,
  Snapshot,
} from './types';
import { entryHeaders, optionalProfile } from '../core/identity';
import { CAPS_HEADER, capsSettling, clientHeaders } from '../core/client-kind';
import { prepareProof, takeProof, type ProofAction } from '../core/proof';
import { saveBlob } from '../core/save-blob';
import { noteError, type SupportReceipt, type SupportTicket } from '../core/support';
import { FriendlyError, OfflineError, type FailureCount } from '../core/failure';
import { noteCapabilities, noteRefused } from '../core/maintenance';
import type { Challenge } from '../core/proof-solve';
import { errorText, locale, t } from '../i18n';
import type { CallReport } from '../media/call-quality';
import type { RxSummary } from '../media/rx-quality';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /**
     * Весь ответ отказа (RFC 7807): кроме `code` и `detail` ядро кладёт туда значения, которые
     * интерфейсу нужны не словами, — `roomId` и `title` у `ALREADY_IN_MEETING`, `max` у
     * `FAVORITES_FULL`.
     */
    readonly problem: Record<string, unknown> = {},
    /**
     * Сколько секунд ждать до повтора — заголовок `Retry-After` отказа (`429` пределов служб); нет его —
     * `undefined`. Панель «Подключить Telegram» по нему выжидает опрос молча, а не показывает ошибку.
     */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/** `Retry-After` в секундах — только целое неотрицательное число (дату HTTP наши службы не шлют). */
function retryAfterOf(response: Response): number | undefined {
  const value = response.headers?.get?.('Retry-After')?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}
/**
 * Where the server session is kept. `sessionStorage` on purpose: the connection lasts as long
 * as the application is open, and a closed tab is a disconnection.
 */
export const SESSION_KEY = 'cord:session:v1';
let bearer = storedToken();
function storedToken(): string | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null') as {
      token?: string;
      expiresAt?: number;
    } | null;
    if (saved?.token && (saved.expiresAt ?? 0) > Date.now() / 1000) return saved.token;
  } catch {
    /* Not connected. */
  }
  return undefined;
}
/** Called by `core/session.ts` whenever the held token changes. */
export function useSession(token?: string) {
  bearer = token;
}

/**
 * Отказ сервера словами для человека.
 *
 * Строку `detail` пишут ядро и служба сами — её и показываем (на другом языке — перевод по `code`,
 * `errorText`). Но FastAPI на неверный ввод (запрос
 * длиннее разрешённого, не то число) отвечает 422 со списком ошибок проверки в том же `detail`, и
 * `new Error(массив)` показывал человеку «[object Object]». Такой список — про форму запроса, а не про
 * смысл отказа, поэтому вместо него одна фраза.
 */
function detailOf(detail: unknown): string {
  if (typeof detail === 'string') return detail;
  if (detail === undefined || detail === null) return t(($) => $.api.requestFailed);
  return t(($) => $.errors.INVALID_REQUEST);
}

/**
 * Срок отказа владельца сервера словами и по часам этого устройства — ядро называет его числом:
 * закрытый адрес или устройство (`403 BLOCKED`, E10-B) и встреча, которую он завершил и которую пока
 * не открыть из избранного (`403 CLOSED_BY_SERVER`).
 */
function ownerUntil(code: 'BLOCKED' | 'CLOSED_BY_SERVER', until: number): string {
  const date = new Date(until).toLocaleString(locale(t), {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
  return code === 'BLOCKED'
    ? t(($) => $.api.blockedUntil, { date })
    : t(($) => $.api.closedByServerUntil, { date });
}

/**
 * Отказ самого `fetch` — словами для человека. Браузер отвечает по-английски и по-своему: срок
 * (`AbortSignal.timeout`) — `TimeoutError` «signal timed out», обрыв сети — `TypeError` «Failed to
 * fetch», — а эти тексты уходили прямо в предвход и окна («signal timed out» вместо «Сервер не
 * ответил вовремя»). Тип ошибки остаётся тем же: `TimeoutError` по-прежнему узнают по имени
 * (`core/session.ts`, кинозал), обрыв — `OfflineError`, тоже `TypeError`, но отличимый от ошибки в
 * коде (`core/failure.ts`). Отмена самим приложением (`AbortError`) — как есть: её никто не
 * показывает.
 */
function transportFailure(error: unknown, method: string, path: string): unknown {
  const where = `${method} ${path.split('?')[0]!.replace(/[0-9a-f-]{36}/g, ':id')}`;
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    noteError(`TIMEOUT ${where}`);
    return new DOMException(
      t(($) => $.failure.timeout),
      'TimeoutError',
    );
  }
  if (error instanceof TypeError) {
    noteError(`OFFLINE ${where}`);
    return new OfflineError(t(($) => $.failure.offline));
  }
  return error;
}

/**
 * Запрос обогнал проверку умений (Р-192). Страница её не ждёт, и первый вход в шифрованную встречу мог уйти без
 * заголовка — ядро отказало клиенту, который на деле всё умеет. Дождаться проверки и сказать, есть ли теперь с чем
 * повторить. Повтор безопасен: ядро отказывает до любых перемен, а команда входа — под тем же номером.
 *
 * Первая проверка могла не успеть, и вместо неё пошла вторая — ждём и её. Третьей не ждём: человеку нужен ответ.
 */
async function capsCameLate(response: Response, sent: Record<string, string>): Promise<boolean> {
  const pending = capsSettling();
  if (!pending || CAPS_HEADER in sent) return false;
  const { code } = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string };
  if (code !== 'E2EE_CLIENT_REQUIRED') return false;
  await pending.catch(() => {});
  const next = capsSettling();
  if (!(CAPS_HEADER in clientHeaders()) && next !== pending) await next?.catch(() => {});
  return CAPS_HEADER in clientHeaders();
}

export async function request<T>(path: string, init: RequestInit = {}, credential?: string): Promise<T> {
  /** Чем клиент назвался в последней отправке. */
  let client: Record<string, string> = {};
  const send = () => {
    client = clientHeaders();
    return fetch(`/api/v1${path}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(8000),
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
        ...(bearer ? { 'X-Cord-Session': bearer } : {}),
        // Тип клиента — для аналитики ядра (R210): слово, без версии и устройства.
        ...client,
        ...init.headers,
      },
    }).catch((error: unknown) => {
      throw transportFailure(error, init.method ?? 'GET', path);
    });
  };
  let response = await send();
  // A lapsed server session is not the caller's problem: shake hands again with the password
  // this device already holds and repeat the request once. Only a server whose password we do
  // not have reaches the interface as an error, and even then a meeting in progress stays up.
  if (response.status === 401 && path !== '/session') {
    const body = (await response
      .clone()
      .json()
      .catch(() => ({}))) as { code?: string };
    if (body.code === 'SERVER_PASSWORD_REQUIRED' && (await (await import('../core/session')).renew()))
      response = await send();
  }
  if (response.status === 409 && (await capsCameLate(response, client))) response = await send();
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      code?: string;
      detail?: unknown;
      until?: unknown;
    };
    // Дверь закрыта на технические работы (R194): страница работ — сразу, с любого запроса.
    if (body.code === 'MAINTENANCE_WINDOW') noteRefused();
    // Код отказа — в последние ошибки для обращения в поддержку; адреса и тексты туда не идут.
    noteError(
      `${response.status} ${body.code ?? 'REQUEST_FAILED'} ${init.method ?? 'GET'} ${path.split('?')[0]!.replace(/[0-9a-f-]{36}/g, ':id')}`,
    );
    throw new ApiError(
      response.status,
      body.code ?? 'REQUEST_FAILED',
      (body.code === 'BLOCKED' || body.code === 'CLOSED_BY_SERVER') && typeof body.until === 'number'
        ? ownerUntil(body.code, body.until)
        : errorText(body.code, detailOf(body.detail)),
      body && typeof body === 'object' ? (body as Record<string, unknown>) : {},
      retryAfterOf(response),
    );
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}
/**
 * Счёт ошибок клиента — ядру в метрики (R180, `core/failure.ts`): место, код и сколько раз, без
 * текстов и адресов. Мимо `request`: неудача здесь не ошибка для человека и не строка в недавних
 * ошибках. `true` — доставлено или повторять незачем (ядро отказало), `false` — не дошло по сети.
 */
export async function sendFailures(errors: readonly FailureCount[], keepalive: boolean): Promise<boolean> {
  try {
    const profile = optionalProfile();
    const response = await fetch('/api/v1/client-errors', {
      method: 'POST',
      keepalive,
      body: JSON.stringify({ errors }),
      // Профиль и тип клиента — чтобы ядро сосчитало «ошибок на сессию» (R210): только число. В Mini App
      // Telegram профиля устройства нет (шаг 3) — счёт уходит без него.
      headers: {
        'Content-Type': 'application/json',
        ...(profile ? { 'X-Cord-Profile': profile } : {}),
        ...clientHeaders(),
        ...(bearer ? { 'X-Cord-Session': bearer } : {}),
      },
      ...(keepalive ? {} : { signal: AbortSignal.timeout(8000) }),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}
const post = (data?: unknown): RequestInit => ({
  method: 'POST',
  ...(data ? { body: JSON.stringify(data) } : {}),
});
/**
 * Вход во встречу: тело то же, что всегда, плюс профиль устройства и — после «Выйти оттуда и войти
 * сюда» — встреча, которую покидают (`core/identity.ts`, T52).
 */
const entry = (data: unknown, leave?: string): RequestInit => ({
  ...post(data),
  headers: entryHeaders(leave),
});
/** Задача «не бот» с сервера; `undefined` — проверка выключена (`204`). */
const challengeFor = (action: ProofAction) => () => request<Challenge | undefined>(`/proof?for=${action}`);
/** Начать решать задачу «не бот» заранее — как только открыта форма создания или входа по коду. */
export const prepareHuman = (action: ProofAction) => prepareProof(action, challengeFor(action));
/**
 * Вход, который сервер пускает только с ответом на задачу «не бот» (E11-B): создание встречи и вход
 * по коду. Ответ одноразовый и живёт пять минут — устаревший сервер отклоняет `PROOF_INVALID`, и вход
 * повторяется один раз со свежей задачей. Человек видит разве что чуть более долгое «Подключаемся».
 */
async function human<T>(action: ProofAction, path: string, init: RequestInit): Promise<T> {
  const send = async () => {
    const proof = await takeProof(action, challengeFor(action));
    return request<T>(path, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), ...(proof ? { 'X-Cord-Proof': proof } : {}) },
    });
  };
  try {
    return await send();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'PROOF_INVALID') return send();
    throw error;
  }
}
export const publicApi = {
  /** Возможности заодно сообщают, идут ли технические работы (R194, `core/maintenance.ts`). */
  capabilities: () =>
    request<Capabilities>('/capabilities').then((capabilities) => {
      noteCapabilities(capabilities);
      return capabilities;
    }),
  create: (
    data: {
      commandId: string;
      title: string;
      name: string;
      approvalRequired: boolean;
      integrationsAllowed?: boolean;
      /** Создать шифрованной или нет (Р-176); без поля решает режим сервера. */
      e2ee?: boolean;
      /** Узел медиа по замеру пути (R195, `media/node-probe.ts`) и сами замеры — для журнала ядра. */
      preferredNode?: string;
      measurements?: { node: string; tcpMs: number | null; udpMs: number | null; udpOpen: boolean }[];
      /** Узел назван человеком в настройках, а не замером (R200): ядро скажет, если даст другой. */
      manual?: boolean;
    },
    leave?: string,
  ) => human<Admission>('create', '/rooms', entry(data, leave)),
  join: (roomId: string, data: { commandId: string; invite: string; name: string }, leave?: string) =>
    request<Admission>(`/rooms/${roomId}/join`, entry(data, leave)),
  joinCode: (data: { commandId: string; code: string; name: string }, leave?: string) =>
    human<Admission>('code', '/rooms/join-by-code', entry(data, leave)),
  /** Обращение в поддержку (E13) — за той же задачей «не бот», открыто и до пароля сервера. */
  support: (data: SupportTicket) => human<SupportReceipt>('support', '/support', post(data)),
};
/** Тело ответа по частям; читать перестали раньше — остальное не качается. */
async function* pieces({ body }: Response): AsyncGenerator<Uint8Array> {
  const reader = body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class RoomApi {
  readonly base: string;
  constructor(readonly admission: Admission) {
    this.base = `/rooms/${admission.roomId}`;
  }
  get credential() {
    return this.admission.credential;
  }
  snapshot = () => request<Snapshot>(this.base, {}, this.credential);
  rejoin = (name: string, commandId: string, leave?: string) =>
    request<Admission>(`${this.base}/rejoin`, entry({ name, commandId }, leave), this.credential);
  resume = () =>
    request<{ reset: boolean; snapshot: Snapshot | null }>(
      `${this.base}/resume`,
      post({ after: -1 }),
      this.credential,
    );
  /**
   * Команда встречи. Уход (`leave`) — с `keepalive`: его шлют, закрывая вкладку, окно или Mini App Telegram (WebView
   * закрывается вместе с запросами страницы), и до ядра он должен дойти. Тело — десятки байт: предел `keepalive`
   * (64 КиБ на все такие запросы страницы) уходу не грозит; прочие команды идут как прежде.
   */
  command = (command: Command) =>
    request<Ack>(
      `${this.base}/commands`,
      { ...post(command), ...(command.type === 'leave' ? { keepalive: true } : {}) },
      this.credential,
    );
  /** Карточки шифрования названных строк; за раз — не больше 64. */
  e2eeCards = (ids: readonly string[]) =>
    request<E2eeCards>(
      `${this.base}/e2ee/cards?ids=${ids.map(encodeURIComponent).join(',')}`,
      {},
      this.credential,
    );
  /** Страница переписки шифрованной встречи, от новых к старым (Р-202). */
  messages = (before?: string) =>
    request<MessagePage>(
      `${this.base}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`,
      {},
      this.credential,
    );
  /**
   * Итог звонка для владельца сервера (docs/observability.md §15): шлётся уходя, поэтому `keepalive` —
   * запрос переживёт закрытие вкладки. Один на вход; ответ никому не нужен.
   */
  clientReport = (report: CallReport) =>
    request<void>(`${this.base}/client-report`, { ...post(report), keepalive: true }, this.credential);
  /** Сводка приёма раз в десять секунд (docs/observability.md §4) — только в метры ядра. */
  quality = (summary: RxSummary) => request<void>(`${this.base}/quality`, post(summary), this.credential);
  /** Название и режим входа встречи, которая уже идёт. Только у ведущего. */
  settings = (settings: { title: string; approvalRequired: boolean }) =>
    request<Snapshot>(
      `${this.base}/settings`,
      { method: 'PUT', body: JSON.stringify(settings) },
      this.credential,
    );
  /**
   * Кому можно приносить во встречу постороннее. Только у ведущего.
   *
   * Отдельная ручка ядра, а не поле настроек встречи: правило это проверяется на каждую
   * команду интеграции, и жило оно всегда здесь. Спрашивают о нём теперь там же, где о
   * названии и о входе, — в настройках встречи, а не на панели музыки.
   */
  integrations = (enabled: boolean) =>
    request<Snapshot>(
      `${this.base}/integrations`,
      { method: 'PUT', body: JSON.stringify({ enabled }) },
      this.credential,
    );
  /**
   * Перевести встречу на другой медиаузел (R200 §3.5) — только создатель (`you.can` `media.move`).
   * Пока это переназначение с восстановлением у всех: пара секунд без звука, затем все на новом узле.
   */
  moveMedia = (to: string, commandId: string) =>
    request<Ack>(`${this.base}/media/move`, post({ commandId, to }), this.credential);
  token = () =>
    request<{ url: string; token: string; expiresAt: number }>(
      `${this.base}/media/token`,
      post(),
      this.credential,
    );
  screen = (enabled: boolean) =>
    request<Ack>(
      `${this.base}/media/screen`,
      post({ enabled, commandId: crypto.randomUUID() }),
      this.credential,
    );
  /**
   * История игр этой беседы: чем кончилась каждая.
   *
   * Спрашивается по требованию, а не приезжает в снимке: итоги десятка игр — это килобайты
   * таблиц, и пересылать их на каждое чужое повышение незачем.
   */
  games = () => request<PokerGame[]>(`${this.base}/games`, {}, this.credential);

  /** То же для дурака: итоги партий вместе со счётом вечера на их момент. */
  durakGames = () => request<DurakGame[]>(`${this.base}/durak-games`, {}, this.credential);
  /**
   * Байты по адресу ядра с пропуском участника — для того, что не JSON: вложение чата и картинка доски.
   * Отказ — словами ядра, как у `request`.
   */
  private async bytes(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(`/api/v1${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.credential}`,
        ...(bearer ? { 'X-Cord-Session': bearer } : {}),
        ...init.headers,
      },
    }).catch((error: unknown) => {
      throw transportFailure(error, init.method ?? 'GET', path);
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { code?: string; detail?: unknown };
      throw new ApiError(
        response.status,
        body.code ?? 'REQUEST_FAILED',
        errorText(body.code, detailOf(body.detail)),
        body && typeof body === 'object' ? (body as Record<string, unknown>) : {},
      );
    }
    return response;
  }
  /** Картинка доски (R159): положить может рисующий, тип — PNG, JPEG, WebP или GIF. */
  putBoardFile = async (fileId: string, blob: Blob) => {
    await this.bytes(`${this.base}/board/files/${encodeURIComponent(fileId)}`, {
      method: 'PUT',
      body: blob,
      headers: { 'Content-Type': blob.type || 'image/png' },
      signal: AbortSignal.timeout(60_000),
    });
  };
  /** Картинка доски, которую положил сосед. */
  boardFile = async (fileId: string): Promise<Blob> =>
    (
      await this.bytes(`${this.base}/board/files/${encodeURIComponent(fileId)}`, {
        signal: AbortSignal.timeout(30_000),
      })
    ).blob();
  /** Вложение чата байтами — «Открыть на доске» (R154). */
  attachment = async (file: Attachment): Promise<Blob> => {
    try {
      return await (await this.bytes(`/attachments/${file.id}/content`)).blob();
    } catch {
      throw new FriendlyError(t(($) => $.api.fileUnavailable));
    }
  };
  files = () => request<Attachment[]>(`${this.base}/attachments`, {}, this.credential);
  reserve = (name: string, size: number, commandId: string) =>
    request<Attachment>(`${this.base}/attachments`, post({ name, size, commandId }), this.credential);
  /** Место под файл шифрованной встречи: его размер — размер шифртекста, а имени ядро не узнаёт. */
  reserveSealed = (size: number, commandId: string) =>
    request<Attachment>(`${this.base}/attachments`, post({ size, commandId }), this.credential);
  cancel = (id: string) => request<void>(`/attachments/${id}`, { method: 'DELETE' }, this.credential);
  async download(file: Attachment) {
    saveBlob(await this.attachment(file), file.name);
  }
  /** Байты вложения по мере прихода. */
  content = async (id: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> =>
    pieces(await this.bytes(`/attachments/${id}/content`, { signal }));
}
