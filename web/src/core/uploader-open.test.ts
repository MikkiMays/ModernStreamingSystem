import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoomApi } from '../api/client';
import type { Admission, Attachment } from '../api/types';
import { Tusd } from './testing-tus';
import { Uploader } from './uploader';

/*
  Загрузка файла в открытой встрече: что уходит с этой страницы ядру и службе загрузок — до байта, вместе с порядком
  заголовков. Загрузчик теперь общий с шифрованной встречей, и открытая этого замечать не должна.
*/

/** Сборка службы загрузок для браузера: без разметки `exports` тестам достаётся та, что для Node. */
vi.mock('tus-js-client', () => vi.importActual('../../node_modules/tus-js-client/lib.es5/browser/index.js'));

const ID = '11111111-2222-4333-8444-555555555555';
const COMMAND = 'c0c0c0c0-0000-4000-8000-000000000000';
const PIECE = 512 * 1024;
const admission = { roomId: 'room', participantId: 'me', credential: 'pass' } as unknown as Admission;

/** Каждый байт на своём месте узнаётся. */
const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + (i >> 8) * 13) & 0xff);
const fileOf = (size: number) => new File([bytesOf(size)], 'отчёт за май.pdf', { type: 'application/pdf' });

let tusd: Tusd;
/** Запросы к ядру и к службе загрузок — одной лентой. */
let log: string[];
let answers: ((path: string, method: string) => Response | null)[];

const attachment = (extra: Partial<Attachment> = {}) =>
  ({ id: ID, uploadId: null, completedAt: null, ...extra }) as Attachment;

beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  answers = [];
  tusd = new Tusd({ create: () => ({ id: ID }) });
  const take = tusd.take.bind(tusd);
  tusd.take = (request) => {
    const { method, path, headers, body } = request;
    const sent = body && `${body.length} байт с ${headers['Upload-Offset']}`;
    if (body) {
      const from = Number(headers['Upload-Offset']);
      expect(Buffer.from(body).equals(Buffer.from(bytesOf(from + body.length).subarray(from)))).toBe(true);
    }
    log.push([method, path, JSON.stringify(headers), sent].filter(Boolean).join(' '));
    return take(request);
  };
  vi.stubGlobal('XMLHttpRequest', tusd.xhr());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, { method = 'GET', headers, body }: RequestInit) => {
      log.push([method, path, JSON.stringify(headers), body].filter(Boolean).join(' '));
      for (const answer of answers) {
        const given = answer(path, method);
        if (given) return given;
      }
      return method === 'DELETE'
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify(attachment()));
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = () => {
  const complete = vi.fn();
  return { complete, uploader: new Uploader(new RoomApi(admission), complete) };
};
/** Ждать загрузчика: запросы идут по подставным часам. */
const until = async (ready: () => boolean) => {
  for (let step = 0; step < 4000 && !ready(); step++) await vi.advanceTimersByTimeAsync(5);
  expect(ready()).toBe(true);
};

const PASS = { Authorization: 'Bearer pass', 'X-Cord-Client': 'web' };
const CORE = JSON.stringify(PASS);
const WITH_BODY = JSON.stringify({ 'Content-Type': 'application/json', ...PASS });
const RESERVE = (size: number) =>
  `POST /api/v1/rooms/room/attachments ${WITH_BODY} {"name":"отчёт за май.pdf","size":${size},"commandId":"${COMMAND}"}`;
const CREATE = (size: number) =>
  `POST /uploads/ {"Tus-Resumable":"1.0.0","Authorization":"Bearer pass","Upload-Length":"${size}","Upload-Metadata":"attachmentId ${btoa(ID)}"}`;
const ASK = `HEAD /uploads/${ID} {"Tus-Resumable":"1.0.0","Authorization":"Bearer pass"}`;
const PATCH = (from: number, size: number) =>
  `PATCH /uploads/${ID} {"Tus-Resumable":"1.0.0","Authorization":"Bearer pass","Upload-Offset":"${from}","Content-Type":"application/offset+octet-stream"} ${size} байт с ${from}`;
const LIST = `GET /api/v1/rooms/room/attachments ${CORE}`;
const DROP = `DELETE /api/v1/attachments/${ID} ${CORE}`;

it('место — с именем и размером файла, дальше — его байты по 512 КиБ', async () => {
  const { uploader, complete } = open();
  const size = 2 * PIECE + 1000;
  void uploader.start(fileOf(size), COMMAND);
  await until(() => uploader.state.get().status === 'done');
  expect(log).toEqual([
    RESERVE(size),
    CREATE(size),
    PATCH(0, PIECE),
    PATCH(PIECE, PIECE),
    PATCH(2 * PIECE, 1000),
  ]);
  expect(uploader.state.get()).toEqual({ name: 'отчёт за май.pdf', progress: 1, status: 'done' });
  expect(complete).toHaveBeenCalledOnce();
  expect(Buffer.from(tusd.stored.get(ID)!.bytes).equals(Buffer.from(bytesOf(size)))).toBe(true);
});

it('пауза и продолжение: сначала спрашивают, сколько принято', async () => {
  const { uploader } = open();
  const size = 2 * PIECE;
  void uploader.start(fileOf(size), COMMAND);
  await until(() => log.length === 3);
  await uploader.pause();
  await vi.advanceTimersByTimeAsync(5000);
  expect(log).toHaveLength(3);
  void uploader.resume();
  await until(() => uploader.state.get().status === 'done');
  expect(log).toEqual([RESERVE(size), CREATE(size), PATCH(0, PIECE), ASK, PATCH(PIECE, PIECE)]);
});

it('обрыв посреди куска: продолжается с принятого байта', async () => {
  const { uploader } = open();
  tusd.trouble = (_, at) => (at === 2 ? { cut: 70_001 } : null);
  void uploader.start(fileOf(PIECE + 5), COMMAND);
  await until(() => uploader.state.get().status === 'done');
  expect(log).toEqual([
    RESERVE(PIECE + 5),
    CREATE(PIECE + 5),
    PATCH(0, PIECE),
    ASK,
    PATCH(70_001, PIECE - 69_996),
  ]);
});

it('место занято — та же просьба ещё раз; отмена убирает файл с сервера', async () => {
  const { uploader, complete } = open();
  const busy = () => new Response(JSON.stringify({ code: 'UPLOAD_BUSY', detail: 'Занято' }), { status: 409 });
  let refusals = 2;
  answers.push((path, method) =>
    method === 'POST' && path.endsWith('/attachments') && refusals-- > 0 ? busy() : null,
  );
  void uploader.start(fileOf(PIECE * 3), COMMAND);
  await until(() => log.length === 5);
  await uploader.cancel();
  await vi.advanceTimersByTimeAsync(5000);
  expect(log).toEqual([
    ...[RESERVE(PIECE * 3), RESERVE(PIECE * 3), RESERVE(PIECE * 3)],
    ...[CREATE(PIECE * 3), PATCH(0, PIECE), DROP],
  ]);
  expect(uploader.state.get()).toEqual({ name: '', progress: 0, status: 'idle' });
  expect(complete).toHaveBeenCalledOnce();
});

it('ответ на создание пропал: продолжение узнаёт адрес из списка файлов встречи', async () => {
  const { uploader } = open();
  answers.push((path, method) =>
    method === 'GET' && path.endsWith('/attachments')
      ? new Response(JSON.stringify([attachment({ uploadId: ID })]))
      : null,
  );
  tusd.trouble = ({ method }) => (method === 'POST' ? 'deaf' : null);
  void uploader.start(fileOf(100), COMMAND);
  await until(() => uploader.state.get().status === 'error');
  const creates = log.length - 1;
  expect(log).toEqual([RESERVE(100), ...Array.from({ length: creates }, () => CREATE(100))]);
  expect(uploader.state.get().error).toBe('Файл не загрузился — попробуйте ещё раз');
  void uploader.resume();
  await until(() => uploader.state.get().status === 'done');
  expect(log.slice(1 + creates)).toEqual([LIST, ASK, PATCH(0, 100)]);
});
