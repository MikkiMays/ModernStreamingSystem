import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import type { Meeting } from './meeting';
import { encrypted, encryptMeeting, type EncryptionHost, fileRules, serverFiles } from './meeting-encryption';
import { noteError } from './support';

vi.mock('./support', async (load) => ({
  ...(await load<typeof import('./support')>()),
  noteError: vi.fn(),
}));
const noted = () => vi.mocked(noteError).mock.calls.map(([text]) => text);
beforeEach(() => vi.mocked(noteError).mockClear());

/** Пропуск, у которого в снимке ядра режим шифрования ровно такой. Что пришло мимо контракта — тоже случай. */
const admission = (snapshot: object) => ({ snapshot }) as unknown as Pick<Admission, 'snapshot'>;

describe('шифрованная ли встреча — по снимку пропуска', () => {
  it.each([
    ['число — шифрованная', { e2ee: 1 }, true],
    ['ноль — тоже число: режим назван', { e2ee: 0 }, true],
    ['поля нет — открытая', {}, false],
    ['null — открытая', { e2ee: null }, false],
    ['строка — не слово ядра о режиме', { e2ee: '1' }, false],
  ])('%s', (_, snapshot, expected) => {
    expect(encrypted(admission(snapshot))).toBe(expected);
  });
});

describe('что сервер говорит о файлах', () => {
  afterEach(() => fileRules.set(null));
  it.each([
    ['allow', 'allow'],
    ['warn', 'warn'],
    ['block', 'block'],
    // О запрете прежний сервер не знает вовсе, а новый мог назвать его другим словом.
    [undefined, 'warn'],
    ['quarantine', 'block'],
    ['', 'block'],
  ])('опасные файлы: %j — %s', (said, rule) => {
    serverFiles({ e2eeFiles: true, fileMaxBytes: 100, executableAttachments: said });
    expect(fileRules.get()).toEqual({ offered: true, max: 100, executable: rule });
  });
});

describe('подключить шифрование к встрече', () => {
  type Layer = object;
  interface Attached {
    media: Layer;
    ready: Promise<void>;
  }
  const host: EncryptionHost = { rejoin: vi.fn() };
  const meeting = () => ({
    media: { encryption: null as (() => Promise<Layer>) | null },
    encryptionFailed: vi.fn(),
  });
  const connect = (one: ReturnType<typeof meeting>) => encryptMeeting(one as unknown as Meeting, host);
  /** Связка, которую «загрузит» страница; бросающая — чанк не пришёл. */
  function glue(load: () => { attach: (...args: unknown[]) => Attached }) {
    vi.resetModules();
    vi.doMock('../e2ee/meeting', load);
  }
  afterEach(() => vi.doUnmock('../e2ee/meeting'));

  it('слой медиа обещан сразу, до загрузки связки: встреча, запущенная раньше, открытой не станет', async () => {
    const layer = {};
    let ready!: () => void;
    const attach = vi.fn(() => ({ media: layer, ready: new Promise<void>((done) => (ready = done)) }));
    glue(() => ({ attach }));
    const one = meeting();
    const connected = connect(one);
    expect(one.media.encryption).toBeInstanceOf(Function);
    expect(attach).not.toHaveBeenCalled();
    expect(await one.media.encryption!()).toBe(layer);
    expect(attach.mock.calls).toEqual([[one, host]]);

    // И возвращается не раньше, чем связка готова.
    let returned = false;
    void connected.then(() => (returned = true));
    await new Promise((resolve) => setTimeout(resolve));
    expect(returned).toBe(false);
    ready();
    await connected;
    expect(one.encryptionFailed).not.toHaveBeenCalled();
    expect(noted()).toEqual([]);
  });

  it.each([
    [
      'чанк не пришёл',
      () => {
        throw new TypeError('Failed to fetch dynamically imported module');
      },
      // Вкладка открыта до выкатки: файла прежней сборки на сервере уже нет, и поможет только перезагрузка.
      ['load', 'E2EE_START import'],
    ],
    [
      'связка бросила',
      () => ({
        attach: () => {
          throw new Error('x');
        },
      }),
      ['start', 'E2EE_START attach'],
    ],
  ] as const)(
    '%s — конец словами, а не открытая встреча и не отказ вызвавшему',
    async (_, load, [kind, note]) => {
      glue(load);
      const one = meeting();
      await connect(one);
      expect(one.encryptionFailed.mock.calls).toEqual([[kind]]);
      expect(noted()).toEqual([note]);
      await expect(one.media.encryption!()).rejects.toThrow();
    },
  );

  it('чанк застрял в дороге — через полминуты конец словами; пришёл потом — связке уже нечего поднимать', async () => {
    vi.useFakeTimers();
    try {
      let arrive!: () => void;
      const attach = vi.fn(() => ({ media: {}, ready: Promise.resolve() }));
      const road = new Promise<void>((done) => (arrive = done));
      vi.resetModules();
      vi.doMock('../e2ee/meeting', () => road.then(() => ({ attach })));
      const one = meeting();
      const connected = connect(one);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(one.encryptionFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await connected;
      expect(one.encryptionFailed.mock.calls).toEqual([['load']]);
      expect(noted()).toEqual(['E2EE_START import']);
      arrive();
      await vi.waitFor(() => expect(attach).toHaveBeenCalled());
      expect(one.encryptionFailed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
