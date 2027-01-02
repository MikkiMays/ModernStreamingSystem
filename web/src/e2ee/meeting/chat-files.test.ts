import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomApi } from '../../api/client';
import type { Attachment } from '../../api/types';
import type { FileSave } from '../../core/chat-view';
import { failureText, FriendlyError } from '../../core/failure';
import { fileRules } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { type TusRequest } from '../../core/testing-tus';
import { Uploader } from '../../core/uploader';
import { type Bytes, type FileNote, openFile, readFileNote, sealedSize, uuidToBytes } from '../csk1';
import { type FilePast, Files, SealedFile } from './chat-files';
import type { Letter } from './chat-send';
import { openRoom, pass, type RoomCore } from './testing-room';
import { type Seals, watchSeals } from './testing-seals';

/*
  Файл одной страницы: настоящие загрузчик, `tus` и криптография над ядром и службой загрузок, которые говорят, как
  настоящие. Подставная здесь отправка сообщения — у неё свои тесты.
*/

/** Сборка для браузера: без разметки `exports` тестам достаётся та, что для Node. */
vi.mock('tus-js-client', () =>
  vi.importActual('../../../node_modules/tus-js-client/lib.es5/browser/index.js'),
);

const ME = '00000001-0000-4000-8000-000000000000';
const ANNA = '00000002-0000-4000-8000-000000000000';
const PIECE = 512 * 1024;
const CHUNK = 65_552;
const NAME = 'отчёт за май.pdf';

let core: RoomCore;
let seals: Seals;
/** Сообщения о файлах, которые «ушли», и чем отвечает отправка. */
let posted: Letter[];
let post: (letter: Letter, stop: AbortSignal) => Promise<void>;
let letters: Letter[];
let forgotten: Letter[];
let saved: { name: string; type: string; bytes: Promise<Uint8Array> }[];

const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + (i >> 8) * 13) & 0xff);
const fileOf = (size: number, name = NAME) => new File([bytesOf(size)], name, { type: 'text/html' });
const same = (a: Uint8Array | null | undefined, b: Uint8Array) =>
  !!a && Buffer.from(a).equals(Buffer.from(b));

function page(past: FilePast | null = null) {
  const admission = core.enter(ME, 'Я');
  const api = new RoomApi(admission);
  const saves = new Store<ReadonlyMap<string, FileSave>>(new Map());
  const uploader: Uploader = new Uploader(
    api,
    () => {},
    (file) => files.pack(file),
  );
  const files: Files = new Files(
    {
      ...{ me: ME, roomId: core.id, uploader, saves, accepted: async () => {} },
      files: {
        ...{ reserve: api.reserveSealed, list: api.files, cancel: api.cancel, content: api.content },
        failed: (error) => failureText(error, 'files', 'Файл не скачался — попробуйте ещё раз'),
      },
      env: {
        now: () => performance.now(),
        timer: (at, fire) => {
          const timer = setTimeout(fire, at - performance.now());
          return () => clearTimeout(timer);
        },
      },
      sender: {
        letter: (kind, payload, late, sent = []) => {
          const letter: Letter = {
            ...{ kind, payload, late, commandId: '', seq: 0, landed: false, land: () => {} },
            sent: new Map(sent.map((envelope) => [envelope, 0])),
          };
          letters.push(letter);
          return letter;
        },
        post: (letter, stop) => post(letter, stop),
        forget: (letter) => void forgotten.push(letter),
      },
    },
    past,
  );
  return { api, uploader, files, saves, status: () => uploader.state.get().status };
}

beforeEach(() => {
  seals = watchSeals();
  core = openRoom(2, () => Promise.reject(new Error('no pages here')));
  core.latency = { http: 5, socket: 5 };
  [posted, letters, forgotten, saved] = [[], [], [], []];
  post = async (letter) => void posted.push(letter);
  fileRules.set({ offered: true, max: 100 * 1024 * 1024, executable: 'warn' });
  URL.createObjectURL = vi.fn((blob: Blob) => {
    saved.push({ name: '', type: blob.type, bytes: blob.arrayBuffer().then((all) => new Uint8Array(all)) });
    return 'blob:x';
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.at(-1)!.name = this.download;
  });
});
afterEach(() => {
  // Один кусок под одним ключом — один раз, какой бы дорогой файл ни шёл.
  expect(new Set(seals.pairs).size).toBe(seals.pairs.length);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  seals.stop();
  fileRules.set(null);
});

const until = async (ready: () => boolean, ms = 60_000) => {
  for (let spent = 0; spent < ms && !ready(); spent += 50) await pass(50);
  expect(ready()).toBe(true);
};
const noteOf = (letter: Letter | undefined) => readFileNote(new Uint8Array(letter!.payload)) as FileNote;
/** Что откроет получатель: байты с сервера по слову сообщения. */
async function received(note: FileNote): Promise<Uint8Array | null> {
  const parts: Bytes[] = [];
  const { bytes } = core.tusd.stored.get(note.id)!;
  async function* pieces() {
    yield bytes;
  }
  const whole = await openFile(
    note,
    uuidToBytes(core.id)!,
    pieces(),
    (part) => void parts.push(part.slice()),
  );
  return whole ? new Uint8Array(Buffer.concat(parts)) : null;
}
const patches = () => core.tusd.seen.filter(({ method }) => method === 'PATCH');
const offsets = () => patches().map(({ headers }) => Number(headers['Upload-Offset']));
const places = () => core.asked.filter((line) => line.endsWith('POST /attachments')).length;
/** Испортить один запрос к службе загрузок — который подойдёт первым. */
const once = (
  fits: (request: TusRequest) => boolean,
  trouble: () => ReturnType<NonNullable<RoomCore['tusd']['trouble']>>,
) => {
  let done = false;
  core.tusd.trouble = (request) => {
    if (done || !fits(request)) return null;
    done = true;
    return trouble();
  };
};

describe('загрузка', () => {
  it.each([0, 1, 1024, 65_535, 65_536, 65_537, PIECE, 1_500_000])('файл в %i байт', async (size) => {
    const { uploader, status } = page();
    void uploader.start(fileOf(size));
    await until(() => status() === 'done');
    const note = noteOf(posted[0]);
    expect([posted.length, posted[0]!.kind, note.size, note.name]).toEqual([1, 2, size, NAME]);
    expect(same(await received(note), bytesOf(size))).toBe(true);
    expect(seals.pairs).toHaveLength(Math.ceil(core.attachments.get(note.id)!.size / CHUNK));
    expect(uploader.state.get()).toEqual({ name: NAME, progress: 1, status: 'done' });
  });

  it('ядро и служба загрузок узнают номер и размер со ступенью — ни имени, ни вида, ни настоящего размера', async () => {
    const { uploader, status } = page();
    void uploader.start(fileOf(1000, 'тайна.html'));
    await until(() => status() === 'done');
    const { id, key } = noteOf(posted[0]);
    const asked = core.out.find((line) => line.includes('"commandId"'))!;
    expect(JSON.parse(asked.slice(asked.lastIndexOf('{')))).toEqual({
      size: sealedSize(1024),
      commandId: expect.any(String),
    });
    expect(core.tusd.seen[0]!.headers).toEqual({
      ...{ 'Tus-Resumable': '1.0.0', Authorization: `Bearer ${ME}`, 'Upload-Length': '1040' },
      'Upload-Metadata': `attachmentId ${btoa(id)}`,
    });
    const all = [
      ...core.out,
      ...core.tusd.seen.map(
        ({ headers, body }) => JSON.stringify(headers) + Buffer.from(body ?? []).toString('latin1'),
      ),
    ].join('\n');
    const secrets = [
      'тайна',
      'html',
      Buffer.from('тайна').toString('latin1'),
      Buffer.from('тайна').toString('base64'),
    ];
    for (const secret of [...secrets, Buffer.from(key).toString('latin1'), Buffer.from(key).toString('hex')])
      expect(all).not.toContain(secret);
  });

  it.each([0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 300_000, PIECE - 1, PIECE])(
    'обрыв после %i байт куска: продолжается с принятого, и повторённое — те же байты',
    async (cut) => {
      const { uploader, status } = page();
      let left = 3;
      core.tusd.trouble = ({ method }) => (method === 'PATCH' && left-- > 0 ? { cut } : null);
      void uploader.start(fileOf(2_500_000));
      await until(() => status() === 'done');
      expect(places()).toBe(1);
      expect(same(await received(noteOf(posted[0])), bytesOf(2_500_000))).toBe(true);
    },
  );

  it('ответ на кусок пропал, кусок не дошёл, служба занята — то же', async () => {
    const { uploader, status } = page();
    const troubles = ['deaf', 'lost', { status: 423 }, { status: 500 }] as const;
    let at = 0;
    core.tusd.trouble = ({ method }) =>
      method === 'PATCH' && at < 8 ? (at++ % 2 ? null : troubles[(at - 1) / 2]!) : null;
    void uploader.start(fileOf(3_000_000));
    await until(() => status() === 'done');
    expect([places(), at]).toEqual([1, 8]);
    expect(same(await received(noteOf(posted[0])), bytesOf(3_000_000))).toBe(true);
  });

  it('пауза и продолжение — с принятого места; нажали посреди чтения файла — тоже', async () => {
    const { uploader, status } = page();
    const file = fileOf(3_000_000);
    const slice = file.slice.bind(file);
    let reads = 0;
    file.slice = (...range) => {
      // Чтение, посреди которого нажали «Приостановить» и тут же «Продолжить».
      if (++reads === 20) void uploader.pause().then(() => uploader.resume());
      return slice(...range);
    };
    void uploader.start(file);
    await until(() => offsets().length === 2);
    await uploader.pause();
    await pass(5000);
    const before = core.tusd.seen.length;
    await pass(5000);
    expect([core.tusd.seen.length, status()]).toEqual([before, 'paused']);
    void uploader.resume();
    await until(() => status() === 'done');
    expect(places()).toBe(1);
    expect(reads).toBeGreaterThan(20);
    expect(same(await received(noteOf(posted[0])), bytesOf(3_000_000))).toBe(true);
  });
});

it('запечатанное ждёт в памяти, только пока сервер его не подтвердил', async () => {
  const note = { id: ANNA, key: crypto.getRandomValues(new Uint8Array(32)) };
  const trip = { restart: vi.fn(), fail: vi.fn() };
  const source = new SealedFile(fileOf(5_000_000), 5_000_000, note, uuidToBytes(core.id)!, trip);
  const { kept } = source as unknown as { kept: Map<number, unknown> };
  const most: number[] = [];
  for (let from = 0; from < source.size; from += PIECE) {
    await source.slice(from, from + PIECE);
    most.push(kept.size);
  }
  expect(Math.max(...most)).toBeLessThanOrEqual(Math.ceil(PIECE / CHUNK) + 1);
  source.close();
  expect([kept.size, trip.restart.mock.calls.length]).toEqual([0, 0]);
});

describe('сначала — с новым ключом и новым местом', () => {
  /** Чем кончилось: загружен второй раз, прежнее место освобождено, сообщение — о втором. */
  const anew = async (size: number) => {
    const note = noteOf(posted[0]);
    expect([posted.length, places(), seals.keys.size]).toEqual([1, 2, 2]);
    expect([...core.attachments.keys()]).toEqual([note.id]);
    expect(same(await received(note), bytesOf(size))).toBe(true);
  };

  it('сервер просит то, что уже подтвердил', async () => {
    const { uploader, status } = page();
    once(
      ({ method, headers }) => method === 'PATCH' && Number(headers['Upload-Offset']) === 2 * PIECE,
      () => {
        for (const upload of core.tusd.stored.values()) upload.bytes = upload.bytes.slice(0, 1000);
        return 'lost';
      },
    );
    void uploader.start(fileOf(2_000_000));
    await until(() => status() === 'done');
    await anew(2_000_000);
  });

  it('сервер загрузку забыл', async () => {
    const { uploader, status } = page();
    once(
      ({ method, headers }) => method === 'PATCH' && Number(headers['Upload-Offset']) === PIECE,
      () => {
        core.tusd.stored.clear();
        return 'lost';
      },
    );
    void uploader.start(fileOf(2_000_000));
    await until(() => status() === 'done');
    await anew(2_000_000);
  });

  it.each([
    ['часть', 3 * PIECE],
    ['всё', Infinity],
  ])('сервер говорит, что у него уже есть %s, — а этого ему не давали', async (_, claimed) => {
    const { uploader, status } = page();
    once(
      ({ method }) => method === 'PATCH',
      () => {
        for (const upload of core.tusd.stored.values())
          upload.bytes = new Uint8Array(Math.min(claimed, upload.size));
        return 'lost';
      },
    );
    void uploader.start(fileOf(2_000_000));
    await until(() => status() === 'done');
    await anew(2_000_000);
  });

  it('и так без конца — ошибка словами, а «Повторить» начинает заново', async () => {
    const { uploader, status } = page();
    let broken = true;
    core.tusd.trouble = ({ method, headers }) => {
      if (!broken || method !== 'PATCH' || headers['Upload-Offset'] === '0') return null;
      for (const upload of core.tusd.stored.values()) upload.bytes = new Uint8Array(0);
      return 'lost';
    };
    void uploader.start(fileOf(2_000_000));
    await until(() => status() === 'error');
    expect(uploader.state.get().error).toBe('Файл не загрузился — попробуйте ещё раз');
    await pass(1000);
    expect([places(), core.attachments.size, posted.length]).toEqual([3, 0, 0]);
    broken = false;
    void uploader.resume();
    await until(() => status() === 'done');
    expect(seals.keys.size).toBe(4);
    expect(same(await received(noteOf(posted[0])), bytesOf(2_000_000))).toBe(true);
  });

  it.each([
    ['отдал меньше', () => new Blob([new Uint8Array(100)])],
    [
      'отказал',
      () =>
        Object.assign(new Blob([]), {
          arrayBuffer: () => Promise.reject(new DOMException('x', 'NotReadableError')),
        }),
    ],
  ])('диск %s — «файл изменился», и место свободно', async (_, broken) => {
    const { uploader, status } = page();
    const file = fileOf(2_000_000);
    const slice = file.slice.bind(file);
    file.slice = (from, to) => (from! >= 1_000_000 ? broken() : slice(from, to));
    void uploader.start(file);
    await until(() => status() === 'error');
    expect(uploader.state.get().error).toBe('Файл изменился, пока загружался — прикрепите его ещё раз');
    await pass(1000);
    expect([core.attachments.size, posted.length]).toEqual([0, 0]);
    file.slice = slice;
    void uploader.resume();
    await until(() => status() === 'done');
    expect([places(), seals.keys.size]).toEqual([2, 2]);
  });
});

describe('место', () => {
  it('держит незаконченная загрузка прежней страницы — она отменяется молча; чужое и готовое не тронуто', async () => {
    const stale = { uploadId: null, completedAt: null, name: '', size: 5000 } as unknown as Attachment;
    for (const [id, ownerId, completedAt] of [
      ['a', ME, null],
      ['b', ME, 1],
      ['c', ANNA, null],
    ] as const)
      core.attachments.set(id, { ...stale, id, ownerId, completedAt: completedAt as number });
    const { uploader, status } = page();
    void uploader.start(fileOf(1000));
    await until(() => status() === 'done');
    expect([...core.attachments.keys()].slice(0, 2)).toEqual(['b', 'c']);
    expect(uploader.state.get().error).toBeUndefined();
  });

  it('ответ пропал — просьба та же, и место то же', async () => {
    const { uploader, status } = page();
    const real = core.fetch;
    let lost = true;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const answer = await real(path, init);
      if (init.method !== 'POST' || !lost) return answer;
      lost = false;
      throw new TypeError('Failed to fetch');
    });
    void uploader.start(fileOf(1000));
    await until(() => status() === 'error');
    void uploader.resume();
    await until(() => status() === 'done');
    expect([core.attachments.size, posted.length]).toEqual([1, 1]);
  });

  it('номер не тот, каким его пишет ядро, — ничего не запечатано', async () => {
    const { uploader, status } = page();
    const real = core.fetch;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const answer = await real(path, init);
      if (init.method !== 'POST') return answer;
      const place = (await answer.json()) as Attachment;
      return new Response(JSON.stringify({ ...place, id: place.id.toUpperCase() }));
    });
    void uploader.start(fileOf(1000));
    await until(() => status() === 'error');
    expect([seals.pairs, core.tusd.seen]).toEqual([[], []]);
  });

  it('файл не помещается, опасен при запрете, файлы выключены — слова, и ни места, ни байта', async () => {
    const { uploader, files, status } = page();
    const refused = async (file: File) => {
      await Promise.all([uploader.start(file), pass(6000)]);
      expect(status()).toBe('error');
      return uploader.state.get().error;
    };
    fileRules.set({ offered: true, max: 1_000_000, executable: 'block' });
    expect([files.fits(900_000), files.fits(999_740), files.fits(999_750), files.fits(0)]).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(await refused(fileOf(999_750))).toBe('Максимальный размер файла — 100 МиБ');
    expect(await refused(fileOf(10, 'setup.exe .'))).toMatch(/^Такие файлы на этом сервере не принимаются/);
    expect(places()).toBe(0);
    core.files.e2eeFiles = false;
    expect(await refused(fileOf(10))).toBe('not in an encrypted meeting');
    expect([core.attachments.size, core.tusd.seen.length]).toEqual([0, 0]);
  });

  it('правил сервера ещё не знают — спросят; не ответил — не отправляют', async () => {
    fileRules.set(null);
    core.files.executableAttachments = 'block';
    const { uploader, status } = page();
    void uploader.start(fileOf(10, 'setup.exe'));
    await until(() => status() === 'error');
    expect(uploader.state.get().error).toMatch(/^Такие файлы/);
  });
});

describe('сообщение о файле', () => {
  it('уходит не раньше, чем ядро сказало «готов»; не сказало за полминуты — загружен, но не отправлен', async () => {
    const { uploader, status } = page();
    core.tusd.finishAfter = 40_000;
    void uploader.start(fileOf(1000));
    await until(() => status() === 'sending');
    await until(() => status() === 'unsent');
    const [patched, asked] = [patches().length, core.asked.length];
    expect([posted.length, uploader.state.get().error]).toEqual([0, undefined]);
    expect(asked).toBeLessThan(25);
    await pass(10_000);
    void uploader.resume();
    await until(() => status() === 'done');
    // Второй раз ушло только сообщение.
    expect([posted.length, patches().length, places()]).toEqual([1, patched, 1]);
  });

  it('встреча кончилась — больше не спрашивают', async () => {
    core.tusd.finishAfter = 600_000;
    const { uploader, files, status } = page();
    void uploader.start(fileOf(10));
    await until(() => status() === 'sending');
    files.close();
    await pass(3000);
    const asked = core.asked.length;
    await pass(30_000);
    expect([status(), core.asked.length, posted]).toEqual(['unsent', asked, []]);
  });

  it('спросить не вышло — спрашивают дальше', async () => {
    const { uploader, status } = page();
    core.tusd.finishAfter = 3000;
    void uploader.start(fileOf(1000));
    await until(() => status() === 'sending');
    core.offline.add(ME);
    await pass(5000);
    expect(status()).toBe('sending');
    core.offline.delete(ME);
    await until(() => status() === 'done');
  });

  it('место тем временем убрали — загрузка начинается сначала', async () => {
    const { uploader, status } = page();
    core.tusd.finishAfter = 100_000;
    void uploader.start(fileOf(1000));
    await until(() => status() === 'sending');
    core.attachments.clear();
    core.tusd.finishAfter = 50;
    await until(() => status() === 'done');
    expect([places(), posted.length]).toEqual([2, 1]);
  });

  it('не приняли — «Повторить» шлёт то же сообщение; пришло без ответа — готово', async () => {
    const { uploader, status } = page();
    post = () => Promise.reject(new FriendlyError('ключи меняются'));
    void uploader.start(fileOf(1000));
    await until(() => status() === 'unsent');
    expect(uploader.state.get()).toEqual({
      name: NAME,
      progress: 1,
      status: 'unsent',
      error: 'ключи меняются',
    });
    const asked = core.asked.length;
    const tried: Letter[] = [];
    post = (letter) => (tried.push(letter), Promise.reject(new TypeError('Failed to fetch')));
    await uploader.resume();
    expect([status(), tried, core.asked.length]).toEqual(['unsent', letters, asked]);
    letters[0]!.late();
    expect([status(), uploader.state.get().error]).toEqual(['done', undefined]);
  });

  it('загруженный, но не отправленный — впереди нового файла', async () => {
    const { uploader, status } = page();
    post = () => Promise.reject(new TypeError('Failed to fetch'));
    const [first] = await Promise.all([uploader.send(fileOf(10, 'раз.txt')), pass(3000)]);
    expect(first).toBe(false);
    expect(await uploader.send(fileOf(10, 'два.txt'))).toBe(false);
    expect([uploader.state.get().name, places()]).toEqual(['раз.txt', 1]);
    post = async (letter) => void posted.push(letter);
    const both = uploader.send(fileOf(10, 'два.txt'));
    await until(() => posted.length === 2);
    expect([await both, status()]).toEqual([true, 'done']);
    expect(posted.map((letter) => noteOf(letter).name)).toEqual(['раз.txt', 'два.txt']);
    expect(forgotten).toEqual([letters[0]]);
  });
});

describe('отмена', () => {
  let flying = false;
  it.each<[string, (status: string) => boolean]>([
    ['место ещё просят', () => places() === 1],
    ['загрузка ещё создаётся', () => core.tusd.seen.length === 1 && patches().length === 0],
    ['идёт', () => patches().length === 2],
    ['сервер принял всё, а ядро не отметило', (status) => status === 'sending'],
    ['сообщение в пути', () => letters.length === 1 && flying],
  ])('%s — файла на сервере нет, сообщения нет', async (_, moment) => {
    const { uploader, status } = page();
    flying = false;
    let given = false;
    post = (_letter, stop) => {
      flying = true;
      return new Promise((_resolve, reject) =>
        stop.addEventListener('abort', () => {
          given = true;
          reject(stop.reason as Error);
        }),
      );
    };
    void uploader.start(fileOf(2_000_000));
    for (let spent = 0; spent < 10_000 && !moment(status()); spent++) await pass(1);
    expect(moment(status())).toBe(true);
    const sent = flying;
    void uploader.cancel();
    await pass(3000);
    expect([core.attachments.size, posted.length, given]).toEqual([0, 0, sent]);
    expect(uploader.state.get()).toEqual({ name: '', progress: 0, status: 'idle' });
    post = async (letter) => void posted.push(letter);
    void uploader.start(fileOf(10));
    await until(() => status() === 'done');
    expect(noteOf(posted[0]).size).toBe(10);
  });

  it('не отправленный — с сервера уходит и он', async () => {
    const { uploader, status } = page();
    post = () => Promise.reject(new TypeError('Failed to fetch'));
    void uploader.start(fileOf(1000));
    await until(() => status() === 'unsent');
    await Promise.all([uploader.cancel(), pass(1000)]);
    expect([core.attachments.size, status()]).toEqual([0, 'idle']);
    // Пришло бы теперь событие о нём — трогать уже нечего.
    letters[0]!.late();
    expect(status()).toBe('idle');
  });

  it('уже отправленный «Скрыть» не трогает', async () => {
    const { uploader, status } = page();
    void uploader.start(fileOf(1000));
    await until(() => status() === 'done');
    await Promise.all([uploader.cancel(), pass(1000)]);
    expect([core.attachments.size, status()]).toEqual([1, 'idle']);
  });
});

describe('возврат новой строкой', () => {
  it('недогруженное ждёт «Повторить» и начинается с начала', async () => {
    const first = page();
    core.tusd.trouble = ({ headers }) => (Number(headers['Upload-Offset']) > 0 ? 'lost' : null);
    const file = fileOf(2_000_000);
    void first.uploader.start(file);
    await until(() => offsets().length > 2);
    const past = first.files.past();
    expect(past).toEqual({ file });
    void first.uploader.pause();
    core.tusd.trouble = null;
    const next = page(past);
    expect(next.uploader.state.get()).toEqual({
      ...{ name: NAME, progress: 0, status: 'error' },
      error: 'Файл не загрузился — попробуйте ещё раз',
    });
    await pass(5000);
    expect(places()).toBe(1);
    void next.uploader.resume();
    await until(() => next.status() === 'done');
    expect(seals.keys.size).toBe(2);
    expect(same(await received(noteOf(posted[0])), bytesOf(2_000_000))).toBe(true);
  });

  it('загруженному не хватает одного сообщения: его и шлют, а пришло прежнее — слать нечего', async () => {
    const first = page();
    post = (letter) => {
      letter.sent.set('e1:прежний', 3);
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    void first.uploader.start(fileOf(1000));
    await until(() => first.status() === 'unsent');
    const past = first.files.past()!;
    post = async (letter) => void posted.push(letter);
    const next = page(past);
    expect(next.uploader.state.get()).toEqual({ name: NAME, progress: 1, status: 'unsent' });
    expect([...letters[1]!.sent.keys()]).toEqual(['e1:прежний']);
    void next.uploader.resume();
    await until(() => next.status() === 'done');
    expect([places(), posted]).toEqual([1, [letters[1]]]);
    expect(noteOf(letters[1])).toEqual(noteOf(letters[0]));

    const third = page(past);
    letters[2]!.late();
    expect(third.status()).toBe('done');
  });

  it('нечего и передавать', async () => {
    const { uploader, files, status } = page();
    expect(files.past()).toBeNull();
    void uploader.start(fileOf(1000));
    await until(() => status() === 'done');
    expect(files.past()).toBeNull();
  });
});

describe('скачивание', () => {
  /** Файл на сервере и слово о нём. */
  const stored = async (size: number, name = NAME) => {
    const made = page();
    void made.uploader.start(fileOf(size, name));
    await until(() => made.status() === 'done');
    return { ...made, note: noteOf(posted.at(-1)) };
  };
  const over = async (one: { saves: ReturnType<typeof page>['saves'] }, row = 'row') => {
    await until(() => one.saves.get().get(row)?.state !== 'saving');
    return one.saves.get().get(row);
  };

  it.each([0, 10, 65_536, 700_000])(
    'файл в %i байт сохранён под своим именем и никаким видом',
    async (size) => {
      const made = await stored(size);
      void made.files.save('row', made.note);
      expect(made.saves.get().get('row')).toEqual({ state: 'saving', progress: null });
      expect(await over(made)).toBeUndefined();
      expect(saved).toEqual([expect.objectContaining({ name: NAME, type: 'application/octet-stream' })]);
      expect(same(await saved[0]!.bytes, bytesOf(size))).toBe(true);
    },
  );

  it('имя — чужое: вычищено и при сохранении', async () => {
    const made = await stored(10);
    void made.files.save('row', { ...made.note, name: '../счёт\u202efdp.exe. ' });
    await over(made);
    expect(saved[0]!.name).toBe('.._счётfdp.exe');
  });

  it.each<[string, (bytes: Uint8Array) => Uint8Array]>([
    ['изменён байт', (bytes) => ((bytes[100_000]! ^= 1), bytes)],
    ['обрезан', (bytes) => bytes.slice(0, CHUNK)],
    [
      'куски переставлены',
      (bytes) =>
        new Uint8Array(
          Buffer.concat([bytes.slice(CHUNK, 2 * CHUNK), bytes.slice(0, CHUNK), bytes.slice(2 * CHUNK)]),
        ),
    ],
    ['дописан', (bytes) => new Uint8Array(Buffer.concat([bytes, new Uint8Array(1)]))],
    ['пуст', () => new Uint8Array(0)],
  ])('%s — «повреждён», и не сохранено ничего', async (_, spoil) => {
    const made = await stored(700_000);
    core.serve = (_id, bytes) => spoil(bytes);
    void made.files.save('row', made.note);
    expect(await over(made)).toEqual({ state: 'damaged' });
    expect(saved).toEqual([]);
    // Виноват мог быть путь: второй раз скачать можно.
    core.serve = (_id, bytes) => bytes;
    void made.files.save('row', made.note);
    expect(await over(made)).toBeUndefined();
    expect(saved).toHaveLength(1);
  });

  it('срок вышел — «удалён»; сети нет — словами, и можно ещё раз', async () => {
    const made = await stored(1000);
    core.serve = () => null;
    void made.files.save('row', made.note);
    expect(await over(made)).toEqual({ state: 'gone' });
    core.offline.add(ME);
    void made.files.save('row', made.note);
    expect(await over(made)).toEqual({ state: 'failed', why: 'Нет связи с сервером — попробуйте ещё раз' });
    expect(saved).toEqual([]);
  });

  /** Тело файла приходит так: `pull` зовут за каждой порцией. */
  const arrives = (pull: (at: number, bytes: Uint8Array) => Promise<Uint8Array | null>) => {
    const real = core.fetch;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const answer = await real(path, init);
      if (!path.endsWith('/content')) return answer;
      const bytes = new Uint8Array(await answer.arrayBuffer());
      let at = 0;
      return new Response(
        new ReadableStream({
          pull: async (stream) => {
            const piece = await pull(at++, bytes);
            if (piece) stream.enqueue(piece);
            else stream.close();
          },
        }),
      );
    });
    return () => void vi.stubGlobal('fetch', real);
  };
  const never = () => new Promise<never>(() => {});
  const downloads = () => core.asked.filter((line) => line.endsWith('/content')).length;

  it.each<[string, (at: number, bytes: Uint8Array) => Promise<Uint8Array | null>]>([
    ['с начала', never],
    ['с середины', (at, bytes) => (at ? never() : Promise.resolve(bytes.slice(0, 200_000)))],
  ])('полминуты ни байта (%s) — словами, и можно ещё раз', async (_, pull) => {
    const made = await stored(700_000);
    const healed = arrives(pull);
    void made.files.save('row', made.note);
    await pass(29_000);
    expect(made.saves.get().get('row')?.state).toBe('saving');
    await pass(2000);
    const why = 'Файл не скачался — попробуйте ещё раз';
    expect(made.saves.get().get('row')).toEqual({ state: 'failed', why });
    healed();
    void made.files.save('row', made.note);
    expect(await over(made)).toBeUndefined();
    expect([downloads(), saved.length]).toEqual([2, 1]);
    expect(same(await saved[0]!.bytes, bytesOf(700_000))).toBe(true);
  });

  it('полминуты нет и ответа — то же; запрос брошен', async () => {
    const made = await stored(1000);
    const real = core.fetch;
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
      if (!path.endsWith('/content')) return real(path, init);
      signal = init.signal;
      return never();
    });
    void made.files.save('row', made.note);
    await pass(29_000);
    expect(signal?.aborted).toBe(false);
    await pass(2000);
    expect([made.saves.get().get('row')?.state, signal?.aborted]).toEqual(['failed', true]);
  });

  it('медленный, но живой не обрывается, сколько бы ни шёл', async () => {
    const made = await stored(700_000);
    arrives(async (at, bytes) => {
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      const piece = bytes.slice(at * 50_000, (at + 1) * 50_000);
      return piece.length ? piece : null;
    });
    void made.files.save('row', made.note);
    await pass(200_000);
    expect(made.saves.get().get('row')?.state).toBe('saving');
    await pass(150_000);
    expect(made.saves.get().size).toBe(0);
    expect(same(await saved[0]!.bytes, bytesOf(700_000))).toBe(true);
  });

  it('небольшой скачивается дольше секунды — видно и его', async () => {
    const made = await stored(700_000);
    arrives((at, bytes) => (at ? never() : Promise.resolve(bytes.slice(0, 200_000))));
    void made.files.save('row', made.note);
    await pass(900);
    expect(made.saves.get().get('row')).toEqual({ state: 'saving', progress: null });
    await pass(200);
    // Открыты три куска из одиннадцати: последнему из пришедших нужен следующий байт.
    expect(made.saves.get().get('row')).toEqual({ state: 'saving', progress: 0.28 });
    made.files.dispose();
  });

  it('связь пропала посреди файла — это не «повреждён»', async () => {
    const made = await stored(700_000);
    const real = core.fetch;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const answer = await real(path, init);
      if (!path.endsWith('/content')) return answer;
      const bytes = new Uint8Array(await answer.arrayBuffer());
      let at = 0;
      return new Response(
        new ReadableStream({
          pull: (stream) =>
            at++ ? stream.error(new TypeError('network error')) : stream.enqueue(bytes.slice(0, 200_000)),
        }),
      );
    });
    void made.files.save('row', made.note);
    expect(await over(made)).toEqual({ state: 'failed', why: 'Файл не скачался — попробуйте ещё раз' });
    expect(saved).toEqual([]);
  });

  it('опасный при запрете — не сохраняется и не скачивается', async () => {
    const made = await stored(10, 'setup.exe');
    fileRules.set({ offered: true, max: 1e8, executable: 'block' });
    const asked = core.asked.length;
    void made.files.save('row', made.note);
    expect(await over(made)).toMatchObject({ state: 'failed', why: expect.stringMatching(/^Такие файлы/) });
    expect([saved, core.asked.length]).toEqual([[], asked]);
  });

  it('нажали дважды — скачивается раз; у крупного видно, сколько уже есть', async () => {
    const made = await stored(6 * 1024 * 1024);
    const seen: (number | null)[] = [];
    made.saves.subscribe(() => {
      const now = made.saves.get().get('row');
      if (now?.state === 'saving') seen.push(now.progress);
    });
    void made.files.save('row', made.note);
    void made.files.save('row', made.note);
    await over(made);
    expect(saved).toHaveLength(1);
    expect([seen[0], seen.at(-1)]).toEqual([0, 1]);
    expect(seen.length).toBeGreaterThan(50);
    expect(seen.length).toBeLessThanOrEqual(101);
    expect(seen).toEqual([...seen].sort((a, b) => a! - b!));
  });

  it('страницу закрыли — скачивание брошено, слов нет', async () => {
    const made = await stored(1000);
    void made.files.save('row', made.note);
    made.files.dispose();
    await over(made);
    expect([saved, made.saves.get().size]).toEqual([[], 0]);
  });
});
