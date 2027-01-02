import { setImmediate } from 'node:timers/promises';
import { vi } from 'vitest';
import type { Admission, Attachment, Command, Message, Snapshot } from '../../api/types';
import type { ChatRow } from '../../core/chat-view';
import type { Meeting } from '../../core/meeting';
import type { EncryptionHost } from '../../core/meeting-encryption';
import type { OwnRow } from '../../core/recent';
import { Tusd } from '../../core/testing-tus';

/**
 * Только для тестов: встреча целиком. Страницы — настоящие `Meeting` со связкой и ключами, по одной на участника;
 * подставное — ядро: HTTP и сокет, какими их видит браузер. Правила — настоящего ядра: расписки команд, лента событий
 * вернувшемуся или снимок вместо неё, страницы переписки, пересылка пакетов. В сборку не попадает.
 *
 * Часы — подставные таймеры vitest; пока идёт настоящая криптография, они стоят.
 */

/** Встреча у каждого теста своя: страница помнит о прежних, и открытая после шифрованной ей подозрительна. */
let rooms = 0;
const DAY_MS = 86_400_000;
/** Каким именем чужое сообщение назвал сервер: на экране зашифрованной встречи его быть не должно. */
export const TOLD = 'Told By Server';

interface Person {
  id: string;
  name: string;
  status: string;
  card: string | null;
}
interface Refusal {
  status: number;
  code: string;
}
/** Файл у ядра; `uploadId` появляется, когда служба загрузок спросила разрешения. */
type Stored = Pick<Attachment, 'id' | 'ownerId' | 'name' | 'size' | 'uploadId' | 'completedAt'>;
type Event = { sequence: number; type: string; payload: object } & Record<string, unknown>;

/** Создать встречу и подключить связку — дверью продукта. Это делает сам тест: дорог к встрече в коде считанные. */
type Begin = (admission: Admission, host: EncryptionHost) => Promise<Meeting>;

export class RoomCore {
  /** Ядро до страниц переписки (откат): она — в снимке, а о страницах оно не знает. */
  old = false;
  closedAt: number | null = null;
  /** Сколько идёт запрос и сколько — пакет сокета, в одну сторону. */
  latency = { http: 40, socket: 10 };
  /** У кого нет связи — и до кого ядро не докричится, хотя его самого слышит. */
  readonly offline = new Set<string>();
  readonly deaf = new Set<string>();
  /** Кому не поднять сокет, хотя запросы ходят. */
  readonly socketless = new Set<string>();
  /** Лента событий обрезана: вернувшийся получает снимок. */
  trimmed = false;
  readonly messages: Message[] = [];
  /** Что пришло от страниц: «кто МЕТОД путь» и команды как есть. */
  readonly asked: string[] = [];
  readonly commands: { from: string; command: Command; by: 'http' | 'socket' }[] = [];
  /** Всё, что ушло со страниц, целиком: для проверки, что лишнего там нет. */
  readonly out: string[] = [];
  /** Файлы: выключены ли они у ядра и что ядро делает с опасными. */
  files = { e2eeFiles: true, fileMaxBytes: 100 * 1024 * 1024, executableAttachments: 'warn' };
  readonly attachments = new Map<string, Stored>();
  /** Чем на самом деле ответит сервер на просьбу о файле: по умолчанию — тем, что приняла служба загрузок. */
  serve: (id: string, bytes: Uint8Array) => Uint8Array | null = (_, bytes) => bytes;
  readonly tusd = new Tusd({
    create: (id, credential, size) => {
      const file = this.attachments.get(id);
      if (!file || file.ownerId !== credential || file.size !== size) return { status: 403 };
      file.uploadId = id;
      return { id };
    },
    allow: (id, credential) => this.attachments.get(id)?.ownerId === credential && !this.closedAt,
    finish: (id) => {
      const file = this.attachments.get(id);
      if (file) file.completedAt = Date.now();
    },
  });
  /** Страницы переписки не читаются. */
  pageless = false;
  /** Отказать этой команде. */
  refuse: ((from: string, command: Command) => Refusal | null) | null = null;
  readonly people = new Map<string, Person>();
  readonly id = `${String(++rooms).padStart(8, '0')}-1415-4617-9819-1a1b1c1d1e1f`;
  private sequence = 1;
  private readonly events: Event[] = [];
  private readonly cards = new Map<string, string>();
  private readonly receipts = new Map<string, { body: string; answer: object }>();
  private readonly sockets = new Set<Socket>();

  constructor(
    readonly mode: number,
    readonly begin: Begin,
  ) {
    // Связь у человека одна: пропала — не ходит и загрузка.
    this.tusd.trouble = ({ headers }) =>
      this.offline.has(headers.Authorization!.replace('Bearer ', '')) ? 'lost' : null;
  }

  // --- встреча ----------------------------------------------------------------------------------------------------

  enter(id: string, name: string): Admission {
    this.mend(id);
    this.people.set(id, { id, name, status: 'JOINING', card: null });
    this.publish('room.changed', {});
    return {
      ...{ roomId: this.id, participantId: id, credential: id, inviteUrl: null },
      snapshot: this.snapshot(),
    } as unknown as Admission;
  }

  leave(id: string): void {
    if (this.people.delete(id)) this.publish('room.changed', {});
  }

  finish(): void {
    this.closedAt = Date.now();
    this.publish('room.changed', {});
  }

  /** Связь пропала: и сокет, и запросы. */
  lose(id: string): void {
    this.offline.add(id);
    this.drop(id);
  }

  /** Сокета нет и не поднять, а запросы ходят. */
  unplug(id: string): void {
    this.socketless.add(id);
    this.drop(id);
  }

  private drop(id: string): void {
    for (const socket of [...this.sockets]) if (socket.member === id) socket.drop();
  }

  mend(id: string): void {
    for (const trouble of [this.offline, this.deaf, this.socketless]) trouble.delete(id);
  }

  snapshot(): Snapshot {
    const { sequence, closedAt, messages, old, mode } = this;
    return structuredClone({
      ...{
        id: this.id,
        title: 'Meeting',
        code: '123456789',
        sequence,
        createdAt: 0,
        closedAt,
        e2ee: mode || null,
      },
      ...{ approvalRequired: false, integrationsAllowed: true, mediaNode: 'main', serverTime: Date.now() },
      participants: [...this.people.values()].map(({ id, name, status }) => ({
        ...{ id, name, status, generation: 0, service: null },
      })),
      messages: old || mode < 2 ? messages : [],
      ...(old || mode < 2 ? {} : { chat: { count: messages.length, last: messages.at(-1)?.id ?? null } }),
    }) as unknown as Snapshot;
  }

  // --- команды ----------------------------------------------------------------------------------------------------

  /** Повтор с тем же телом получает прежний ответ, с другим — отказ. */
  take(from: string, command: Command, by: 'http' | 'socket'): object | Refusal {
    this.commands.push({ from, command, by });
    const [key, body] = [`${from} ${command.commandId}`, JSON.stringify(command)];
    const receipt = this.receipts.get(key);
    if (receipt) return receipt.body === body ? receipt.answer : { status: 409, code: 'COMMAND_REUSED' };
    const refusal = this.refuse?.(from, command) ?? this.run(from, command);
    if (refusal) return refusal;
    const answer = { commandId: command.commandId, ok: true, sequence: this.sequence, value: null };
    this.receipts.set(key, { body, answer });
    return answer;
  }

  private run(from: string, command: Command): Refusal | null {
    const person = this.people.get(from);
    if (!person || this.closedAt) return { status: 403, code: 'FORBIDDEN' };
    if (command.type === 'leave') this.leave(from);
    if (command.type === 'message.send') {
      const text = this.mode ? command.envelope : command.text;
      if (!text || (this.mode && (command.text || this.mode < 2)))
        return { status: 409, code: 'E2EE_CONTENT' };
      this.put(from, text);
    }
    if (command.type === 'e2ee.post') this.post(person, command);
    return null;
  }

  /** Сообщение в переписке — каким бы его ни назвал и ни подменил сервер. */
  put(from: string, text: string): void {
    const at = Date.now();
    const message = { id: crypto.randomUUID(), participantId: from, name: TOLD, text, createdAt: at };
    this.messages.push({ ...message, expiresAt: at + DAY_MS });
    this.publish('message.created', { message: this.messages.at(-1) });
  }

  private post(from: Person, { option, data, boxes, only, to }: Command): void {
    if (option === 'card') {
      from.card = data!;
      this.cards.set(from.id, data!);
      return this.publish('e2ee.card', { participantId: from.id, data });
    }
    for (const id of this.people.keys()) {
      const box = boxes?.[id];
      if (id === from.id || (only && !box) || (to && !to.includes(id))) continue;
      this.tell(id, { type: 'e2ee', kind: option, from: from.id, data, ...(box ? { box } : {}) });
    }
  }

  // --- сокеты -----------------------------------------------------------------------------------------------------

  private publish(type: string, payload: object): void {
    const sequence = ++this.sequence;
    const event = {
      ...{ version: 1, eventId: crypto.randomUUID(), roomId: this.id },
      sequence,
      type,
      payload,
    };
    this.events.push(event);
    for (const id of this.people.keys()) this.tell(id, { type: 'event', event });
  }

  private tell(to: string, packet: object): void {
    if (!this.deaf.has(to)) for (const socket of this.sockets) if (socket.member === to) socket.push(packet);
  }

  /** Пакет от страницы. */
  hear(socket: Socket, packet: Record<string, unknown>): void {
    if (packet.type === 'auth') {
      const [id, after] = [packet.credential as string, packet.after as number];
      const person = this.people.get(id);
      if (!person || this.offline.has(id) || this.socketless.has(id)) return socket.drop();
      socket.member = id;
      this.sockets.add(socket);
      socket.push({ type: 'authenticated', participantId: id, liveAfter: this.sequence });
      const missed = this.events.filter(({ sequence }) => sequence > after);
      const whole = after >= 0 && !this.trimmed && (!missed.length || missed[0]!.sequence === after + 1);
      if (!whole) socket.push({ type: 'snapshot', snapshot: this.snapshot() });
      else for (const event of missed) socket.push({ type: 'event', event });
      if (person.status !== 'CONNECTED') {
        person.status = 'CONNECTED';
        this.publish('room.changed', {});
      }
      return;
    }
    const { member } = socket;
    if (!member) return;
    if (packet.type === 'ping') return this.tell(member, { type: 'pong', requestId: packet.requestId });
    if (packet.type !== 'command') return;
    const command = packet.command as Command;
    const answer = this.take(member, command, 'socket');
    if ('code' in answer)
      this.tell(member, { type: 'error', commandId: command.commandId, message: '', ...answer });
    else this.tell(member, { type: 'ack', ack: answer });
  }

  gone(socket: Socket): void {
    this.sockets.delete(socket);
  }

  // --- запросы ----------------------------------------------------------------------------------------------------

  readonly fetch = async (address: string, init: RequestInit = {}): Promise<Response> => {
    const [path, query = ''] = address.replace(`/api/v1/rooms/${this.id}`, '').split('?') as [
      string,
      string?,
    ];
    const from = new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
    const method = init.method ?? 'GET';
    this.asked.push(`${from} ${method} ${path}`.trim());
    this.out.push(`${method} ${address} ${JSON.stringify(init.headers)} ${String(init.body)}`);
    const pause = () => new Promise((resolve) => setTimeout(resolve, this.latency.http));
    await pause();
    if (this.offline.has(from)) throw new TypeError('Failed to fetch');
    const body = init.body ? (JSON.parse(String(init.body)) as Command) : null;
    const content = /^\/api\/v1\/attachments\/(.+)\/content$/.exec(path)?.[1];
    if (content) return this.content(content);
    const [status, answer] = this.answer(from, path, new URLSearchParams(query), body, method);
    await pause();
    if (this.offline.has(from) || this.deaf.has(from)) throw new TypeError('Failed to fetch');
    return new Response(answer === null ? null : JSON.stringify(answer), { status });
  };

  private answer(
    from: string,
    path: string,
    query: URLSearchParams,
    body: Command | null,
    method: string,
  ): [number, object | null] {
    if (path === '/api/v1/capabilities') return [200, { e2ee: 'optin', e2eeChat: true, ...this.files }];
    if (path === '/attachments')
      return method === 'POST'
        ? this.reserve(from, body as unknown as Reserve)
        : [200, [...this.attachments.values()].filter((it) => it.completedAt || it.ownerId === from)];
    const dropped = /^\/api\/v1\/attachments\/(.+)$/.exec(path)?.[1];
    if (dropped) {
      if (this.attachments.get(dropped)?.ownerId !== from) return [403, { code: 'FORBIDDEN' }];
      this.attachments.delete(dropped);
      this.tusd.stored.delete(dropped);
      return [204, null];
    }
    if (path === '') return [200, this.snapshot()];
    if (path.endsWith('/token')) return [200, { url: 'ws://localhost', token: 'x' }];
    if (path === '/commands') {
      const answer = this.take(from, body!, 'http');
      return ['code' in answer ? (answer as Refusal).status : 200, answer];
    }
    if (path === '/e2ee/cards') {
      const ids = query.get('ids')!.split(',');
      return [
        200,
        {
          cards: ids.flatMap((id) =>
            this.cards.has(id) ? [{ participantId: id, card: this.cards.get(id) }] : [],
          ),
        },
      ];
    }
    if (path === '/messages') {
      if (this.old) return [404, { code: 'NOT_FOUND' }];
      if (this.pageless) return [503, { code: 'X' }];
      const { messages } = this;
      const until = query.has('before') ? Number(query.get('before')!.slice(1)) : messages.length;
      const since = Math.max(0, until - 50);
      // Курсор — слово ядра: странице знать, что в нём, незачем.
      return [200, { messages: messages.slice(since, until).reverse(), older: since ? `c${since}` : null }];
    }
    return [204, null];
  }

  // --- файлы ------------------------------------------------------------------------------------------------------

  /** Правила Р-208: имени нет, незаконченная загрузка у человека одна, повтор просьбы — то же место. */
  private reserve(from: string, body: Reserve): [number, object] {
    const [key, text] = [`${from} ${body.commandId}`, JSON.stringify(body)];
    const receipt = this.receipts.get(key);
    if (receipt) return receipt.body === text ? [200, receipt.answer] : [409, { code: 'COMMAND_REUSED' }];
    if (!this.files.e2eeFiles) return [409, { code: 'E2EE_CONTENT', detail: 'not in an encrypted meeting' }];
    if (!this.people.has(from) || this.closedAt) return [403, { code: 'FORBIDDEN' }];
    if (body.name !== undefined) return [400, { code: 'INVALID_REQUEST' }];
    if (body.size > this.files.fileMaxBytes) return [413, { code: 'FILE_TOO_LARGE' }];
    if ([...this.attachments.values()].some((it) => it.ownerId === from && !it.completedAt))
      return [409, { code: 'UPLOAD_BUSY' }];
    const id = crypto.randomUUID();
    const answer: Stored = {
      ...{ id, ownerId: from, name: '', size: body.size },
      ...{ uploadId: null as never, completedAt: null as never },
    };
    this.attachments.set(id, answer);
    this.receipts.set(key, { body: text, answer });
    return [200, answer];
  }

  private content(id: string): Response {
    const bytes = this.attachments.get(id)?.completedAt ? this.tusd.stored.get(id)?.bytes : undefined;
    const served = bytes && this.serve(id, bytes.slice());
    if (!served) return new Response(JSON.stringify({ code: 'FILE_EXPIRED' }), { status: 410 });
    return new Response(served.slice().buffer);
  }
}

interface Reserve {
  commandId: string;
  size: number;
  name?: string;
}

/** Сокет браузера над этим ядром. */
class Socket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = Socket.CONNECTING;
  member: string | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(private readonly core: RoomCore) {
    setTimeout(() => {
      if (this.readyState !== Socket.CONNECTING) return;
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }, core.latency.socket);
  }
  send(data: string): void {
    this.core.out.push(data);
    setTimeout(() => {
      if (this.readyState === Socket.OPEN) this.core.hear(this, JSON.parse(data));
    }, this.core.latency.socket);
  }
  push(packet: object): void {
    const data = JSON.stringify(packet);
    setTimeout(() => {
      if (this.readyState === Socket.OPEN) this.onmessage?.({ data });
    }, this.core.latency.socket);
  }
  close(): void {
    this.readyState = 3;
    this.core.gone(this);
  }
  drop(): void {
    this.close();
    this.onclose?.({ code: 1006 });
  }
}

// --- часы -------------------------------------------------------------------------------------------------------

/** Сколько действий криптографии идёт сейчас: пока идёт хоть одно, часы стоят. */
let busy = 0;
const WORK = [
  ...['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'deriveBits'],
  ...['deriveKey', 'generateKey', 'importKey', 'exportKey'],
] as const;

/** Подставные часы, ядро вместо сети; снять — `vi.unstubAllGlobals`, `vi.restoreAllMocks`, `vi.useRealTimers`. */
export function openRoom(mode: number, begin: Begin): RoomCore {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  busy = 0;
  const subtle = crypto.subtle as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of WORK) {
    const real = subtle[name]!.bind(subtle);
    vi.spyOn(subtle, name).mockImplementation(async (...args) => {
      busy++;
      try {
        return await real(...args);
      } finally {
        busy--;
      }
    });
  }
  const core = new RoomCore(mode, begin);
  const Bound = class extends Socket {
    constructor() {
      super(core);
    }
  };
  vi.stubGlobal('WebSocket', Bound);
  vi.stubGlobal('fetch', core.fetch);
  vi.stubGlobal('XMLHttpRequest', core.tusd.xhr());
  const lock = (_: string, __: object, run: (lock: object) => unknown) => Promise.resolve(run({}));
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: lock } });
  return core;
}

/** Дождаться, пока страницы доделают то, что начали в этот миг. */
export async function settle(): Promise<void> {
  for (let calm = 0; calm < 4; calm = busy ? 0 : calm + 1) await setImmediate();
}

/** Прожить `ms`, не обгоняя работу страниц. */
export async function pass(ms: number): Promise<void> {
  let over = false;
  await settle();
  setTimeout(() => (over = true), ms);
  let [at, stuck] = [performance.now(), 0];
  while (!over) {
    vi.advanceTimersToNextTimer();
    // Таймер, который заводит себя на тот же миг, иначе крутил бы тест до его срока молча.
    stuck = performance.now() === at ? stuck + 1 : 0;
    at = performance.now();
    if (stuck > 5000) throw new Error(`the clock is stuck at ${at}`);
    await settle();
  }
}

// --- страницы ---------------------------------------------------------------------------------------------------

let made = 0;
export const pages: Page[] = [];

/** Страница участника: его встреча — и та, которой он вернулся новой строкой. */
export class Page {
  meeting!: Meeting;
  /** Все строки этой вкладки, от старых к новым. */
  readonly ids: string[] = [];
  /** Что страница записала о своих строках: хранилище в тестах одно на всех, а вкладки у людей разные. */
  readonly tab: OwnRow[] = [];

  private constructor(
    private readonly core: RoomCore,
    readonly name: string,
  ) {}

  /** Войти так, как входит приложение: связка — раньше запуска. `row` — строка, которая во встрече уже была. */
  static async enter(core: RoomCore, name: string, row?: string): Promise<Page> {
    const page = new Page(core, name);
    pages.push(page);
    await page.come(row);
    return page;
  }

  private async come(row?: string): Promise<void> {
    const id = row ?? `${String(++made).padStart(8, '0')}-0000-4000-8000-000000000000`;
    // Об этой строке вкладка могла помнить, что из неё вышли: хранилище в тестах одно на всех.
    if (row) sessionStorage.clear();
    this.ids.push(id);
    const meeting = await this.core.begin(this.core.enter(id, this.name), {
      rejoin: (old) => {
        old.dispose();
        this.core.leave(old.admission.participantId);
        void this.come();
      },
    });
    this.meeting = meeting;
    meeting.start();
  }

  get id(): string {
    return this.meeting.admission.participantId;
  }

  get rows(): readonly ChatRow[] {
    return this.meeting.chat.get()?.rows ?? [];
  }

  /** Переписка словами: «Анна: привет»; вместо текста — состояние, вместо пропавших — «−N». */
  get said(): string[] {
    return this.rows.map((row) => {
      const body =
        row.kind === 'gap'
          ? `−${row.count}`
          : row.body.state === 'text'
            ? row.body.text
            : row.body.state === 'file'
              ? `[${row.body.name}]`
              : row.body.state;
      return `${row.name}: ${body}`;
    });
  }

  /** Сказать — и чем кончилось: `null` или слова ошибки. */
  say(text: string): Promise<string | null> {
    return this.meeting.say(text).then(
      () => null,
      (error: Error) => (error.name === 'AbortError' ? error.name : error.message),
    );
  }

  /** Открыть вкладку заново: от прежней страницы остаётся только то, что в хранилище. */
  async reload(row?: string): Promise<void> {
    this.core.lose(this.id);
    this.meeting.dispose();
    this.core.leave(this.id);
    await this.come(row);
  }

  leave(): void {
    void this.meeting.leave();
    this.meeting.dispose();
  }
}
