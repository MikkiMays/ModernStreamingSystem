import type { FileSource } from 'tus-js-client';
import { ApiError } from '../../api/client';
import type { Attachment } from '../../api/types';
import type { FileSave } from '../../core/chat-view';
import type { Wire } from '../../core/e2ee-wire';
import { FriendlyError } from '../../core/failure';
import { executable, fileName } from '../../core/file-name';
import { type FileRules, fileRules } from '../../core/meeting-encryption';
import { saveBlob } from '../../core/save-blob';
import { serverInfo } from '../../core/session';
import type { Store } from '../../core/store';
import { noteError } from '../../core/support';
import type { Cargo, Trip, Uploader } from '../../core/uploader';
import { t } from '../../i18n';
import {
  buildFileNote,
  type Bytes,
  contentSize,
  FILE_CHUNK_BYTES,
  type FileNote,
  openFile,
  sealedSize,
  sealFileChunk,
  uuidToBytes,
} from '../csk1';
import type { Env } from '../csk1/shell';
import type { Member, Ms } from '../csk1/state';
import { FILE, type Letter, type Sender } from './chat-send';

const KEY_BYTES = 32;
/** Кусок вместе с меткой: по таким границам разложен файл на сервере. */
const SEALED_CHUNK_BYTES = sealedSize(FILE_CHUNK_BYTES);
/** Ядро отмечает загрузку готовой чуть позже, чем отвечает служба загрузок; спрашивают его всё реже и не дольше этого. */
const ASK_MS: Ms = 150;
const ASK_REST_MS: Ms = 2000;
const ASK_MAX_MS: Ms = 30_000;
/** Меньшие файлы открываются раньше, чем человек прочтёт полосу; не успели за это время — видно и их. */
const PROGRESS_FROM_BYTES = 5 * 1024 * 1024;
const PROGRESS_FROM_MS: Ms = 1000;
/** Столько нет ни байта — связь пропала. Сколько файл идёт в целом, не важно: медленный, но живой не обрывают. */
const SILENCE_MAX_MS: Ms = 30_000;

const never = () => new Promise<never>(() => {});
const answered = (error: unknown, ...statuses: number[]) =>
  error instanceof ApiError && statuses.includes(error.status);

/**
 * Запечатанный файл для загрузчика (Р-209): куски готовятся по мере того, как их просят.
 *
 * Каждый запечатывают один раз: под одним ключом и номером другого содержимого быть не должно, а файл на диске за это
 * время мог перемениться. Поэтому {@link next} только растёт, а запечатанное ждёт здесь, пока сервер его не подтвердит, —
 * повтор берёт готовое. Просят то, что уже отпущено или до чего очередь не дошла, — эти байты больше не везут: загрузка
 * начинается сначала, с новым ключом и новым местом.
 */
export class SealedFile implements FileSource {
  readonly size: number;
  private readonly kept = new Map<number, Promise<Bytes>>();
  private next = 0;
  /** Сколько раз останавливали: начатому до этого чтению не отвечают. */
  private held = 0;
  private spoiled = false;

  constructor(
    private readonly file: File,
    private readonly content: number,
    private readonly note: Pick<FileNote, 'id' | 'key'>,
    private readonly room: Bytes,
    private readonly trip: Pick<Trip, 'restart' | 'fail'>,
  ) {
    this.size = sealedSize(content);
  }

  /** Запечатано и отдано всё. */
  get whole(): boolean {
    return this.next * FILE_CHUNK_BYTES >= this.content;
  }

  /** Остановили: прежнее чтение уже никому не нужно, а второй такой же запрос сбил бы счёт. */
  readonly hold = (): void => void this.held++;

  /** Просят всегда с места, которое подтвердил сервер: что до него — больше не понадобится. */
  async slice(from: number, to: number): Promise<{ value: Blob; done: boolean }> {
    const { held, size } = this;
    const end = Math.min(to, size);
    const first = Math.floor(from / SEALED_CHUNK_BYTES);
    for (const index of this.kept.keys()) if (index < first) this.kept.delete(index);
    const asked: Promise<Bytes>[] = [];
    for (let index = first; index * SEALED_CHUNK_BYTES < end; index++) {
      const chunk = this.chunk(index);
      if (!chunk) return this.spoil(() => this.trip.restart());
      asked.push(chunk);
    }
    let chunks: Bytes[];
    try {
      chunks = await Promise.all(asked);
    } catch {
      // Диск отказал или отдал не то: за время загрузки файл переписали или убрали.
      if (held !== this.held) return never();
      return this.spoil(() => this.trip.fail(new FriendlyError(t(($) => $.encryption.chat.file.changed))));
    }
    if (held !== this.held) return never();
    const start = first * SEALED_CHUNK_BYTES;
    return { value: new Blob(chunks).slice(from - start, end - start), done: end >= size };
  }

  close(): void {
    this.kept.clear();
  }

  /** `tus` принял бы отказ за обрыв сети и просил бы снова: ответа он не получает, а загрузку кончает загрузчик. */
  private spoil(say: () => void): Promise<never> {
    if (!this.spoiled) say();
    this.spoiled = true;
    this.close();
    return never();
  }

  private chunk(index: number): Promise<Bytes> | null {
    const kept = this.kept.get(index);
    if (kept) return kept;
    if (index !== this.next || this.spoiled) return null;
    this.next++;
    const sealed = this.seal(index);
    // Ждут их все вместе, и отказ одного не должен остаться ничьим.
    sealed.catch(() => {});
    this.kept.set(index, sealed);
    return sealed;
  }

  private async seal(index: number): Promise<Bytes> {
    const from = index * FILE_CHUNK_BYTES;
    const plain = new Uint8Array(Math.min(FILE_CHUNK_BYTES, this.content - from));
    const expected = Math.min(plain.length, Math.max(0, this.file.size - from));
    if (expected > 0) {
      const read = new Uint8Array(await this.file.slice(from, from + expected).arrayBuffer());
      if (read.length !== expected) throw new Error('the file has changed');
      plain.set(read);
    }
    const { key, id } = this.note;
    return sealFileChunk(key, { room: this.room, id }, index, from + plain.length === this.content, plain);
  }
}

/** Что остаётся от файла прежней строки: сам файл — или одно недошедшее сообщение о загруженном. */
export type FilePast = { file: File } | { note: FileNote; payload: Uint8Array; envelopes: readonly string[] };

export interface FilesHost {
  me: Member;
  roomId: string;
  files: Wire['files'];
  env: Pick<Env, 'now' | 'timer'>;
  uploader: Pick<Uploader, 'state' | 'restore' | 'unfinished'>;
  sender: Pick<Sender, 'letter' | 'post' | 'forget'>;
  saves: Store<ReadonlyMap<string, FileSave>>;
  /** Узнать у ядра, что из посланного прежней строкой принято; об этом сообщении скажет сама отправка. */
  accepted(): Promise<void>;
}

/** Сообщение о файле, который уже на сервере. */
interface Uploaded {
  note: FileNote;
  letter: Letter;
  /** Ядро подтвердило, что файл у него целиком: раньше этого скачать его никто не сможет. */
  complete: boolean;
}

/**
 * Файлы в чате шифрованной встречи (Р-209): запечатать и отдать загрузчику, сказать о файле сообщением — и обратно,
 * скачать, проверить, открыть, сохранить. Ключ и имя файла живут в сообщении на странице и больше нигде.
 */
export class Files {
  private readonly room: Bytes;
  private last: Uploaded | null = null;
  private closed = false;
  private readonly leaving = new AbortController();

  constructor(
    private readonly host: FilesHost,
    past: FilePast | null,
  ) {
    this.room = uuidToBytes(host.roomId)!;
    if (past) this.restore(past);
  }

  // --- отправка ---------------------------------------------------------------------------------------------------

  /** Поместится ли: предел сервера — о шифртексте, а он чуть больше файла. */
  fits(size: number): boolean {
    return contentSize(size, fileRules.get()?.max) !== null;
  }

  pack(file: File): Cargo {
    const name = fileName(file.name);
    const { files } = this.host;
    let content = 0;
    return {
      name,
      reserve: async (commandId) => {
        const rules = await this.rules();
        if (rules.executable === 'block' && executable(name))
          throw new FriendlyError(t(($) => $.errors.FILE_TYPE_BLOCKED));
        const size = contentSize(file.size, rules.max);
        if (size === null) throw new FriendlyError(t(($) => $.errors.FILE_TOO_LARGE));
        content = size;
        try {
          return await files.reserve(sealedSize(content), commandId);
        } catch (error) {
          if (error instanceof ApiError && error.code === 'UPLOAD_BUSY') await this.clear();
          throw error;
        }
      },
      load: ({ id }, trip) => {
        const key = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
        const note: FileNote = { id, key, size: file.size, name };
        const payload = buildFileNote(note);
        const source = new SealedFile(file, content, note, this.room, trip);
        if (this.last) this.host.sender.forget(this.last.letter);
        const letter = this.host.sender.letter(FILE, payload, trip.delivered);
        const mine: Uploaded = { note, letter, complete: false };
        this.last = mine;
        return {
          input: file,
          // Отпечаток нужен, чтобы продолжить после перезагрузки: здесь это невозможно — ключ был в памяти.
          options: { fileReader: { openFile: async () => source }, fingerprint: async () => '' },
          hold: source.hold,
          deliver: async (stop) => {
            if (!source.whole) return void trip.restart();
            await this.tell(mine, stop, trip.restart);
          },
        };
      },
    };
  }

  /**
   * Место держит загрузка, начатая до перезагрузки страницы: ключ её был в памяти, продолжить её нечем. Своя нынешняя
   * здесь не попадётся — о месте просят, когда её уже нет.
   */
  private async clear(): Promise<void> {
    const { files, me } = this.host;
    try {
      const stale = (await files.list()).filter((file) => !file.completedAt && file.ownerId === me);
      for (const { id } of stale) await files.cancel(id);
    } catch {
      // Просьба о месте повторится и без того.
    }
  }

  /** Сказать о файле — когда он у ядра целиком. `lost` — его там больше нет. */
  private async tell(mine: Uploaded, stop: AbortSignal, lost: () => void): Promise<void> {
    if (!mine.complete) await this.completed(mine.note.id, stop, lost);
    mine.complete = true;
    await this.host.sender.post(mine.letter, stop);
  }

  private async completed(id: string, stop: AbortSignal, lost: () => void): Promise<void> {
    const { files, env } = this.host;
    const until = env.now() + ASK_MAX_MS;
    for (let rest = ASK_MS; ; rest = Math.min(2 * rest, ASK_REST_MS)) {
      let listed: Attachment[] | null = null;
      try {
        listed = await files.list();
      } catch (error) {
        if (this.closed || answered(error, 401, 403, 404, 410)) throw error;
      }
      stop.throwIfAborted();
      if (this.closed) throw new FriendlyError(t(($) => $.failure.places.chat));
      const mine = listed?.find((file) => file.id === id);
      if (mine?.completedAt) return;
      if (listed && !mine) {
        lost();
        throw new FriendlyError(t(($) => $.encryption.chat.file.gone));
      }
      if (env.now() >= until) throw new Error('the upload is not confirmed yet');
      await this.rest(rest, stop);
    }
  }

  private rest(ms: Ms, stop: AbortSignal): Promise<void> {
    const { env } = this.host;
    return new Promise((resolve, reject) => {
      const over = () => {
        cancel();
        reject(stop.reason as Error);
      };
      const cancel = env.timer(env.now() + ms, () => {
        stop.removeEventListener('abort', over);
        resolve();
      });
      stop.addEventListener('abort', over, { once: true });
    });
  }

  // --- возврат новой строкой --------------------------------------------------------------------------------------

  past(): FilePast | null {
    const file = this.host.uploader.unfinished();
    if (file) return { file };
    if (!this.last || !['sending', 'unsent'].includes(this.host.uploader.state.get().status)) return null;
    const { note, letter } = this.last;
    return { note, payload: letter.payload, envelopes: [...letter.sent.keys()] };
  }

  private restore(past: FilePast): void {
    const { uploader, sender } = this.host;
    if ('file' in past) return void uploader.restore(fileName(past.file.name), past);
    const { note, payload, envelopes } = past;
    const letter = sender.letter(FILE, payload, () => trip.delivered(), envelopes);
    const mine: Uploaded = { note, letter, complete: false };
    this.last = mine;
    const trip = uploader.restore(note.name, {
      deliver: async (stop) => {
        // Прежняя строка могла и успеть. Не узнав этого, второй раз о файле не говорят.
        if (envelopes.length) await this.host.accepted();
        await this.tell(mine, stop, () => {});
      },
    });
  }

  // --- скачивание -------------------------------------------------------------------------------------------------

  /** Скачать, проверить, открыть и сохранить. Чем кончилось, говорит `saves`; сохраняется только целое. */
  async save(row: string, note: FileNote): Promise<void> {
    const { files, saves, env } = this.host;
    const { signal: left } = this.leaving;
    if (saves.get().get(row)?.state === 'saving' || left.aborted) return;
    const name = fileName(note.name);
    let [shown, given, percent] = [note.size >= PROGRESS_FROM_BYTES, 0, 0];
    const say = () => this.saving(row, { state: 'saving', progress: shown ? percent / 100 : null });
    say();
    const cancel = env.timer(env.now() + PROGRESS_FROM_MS, () => {
      if (shown) return;
      shown = true;
      say();
    });
    const request = new AbortController();
    try {
      if (executable(name) && (await this.rules()).executable === 'block')
        throw new FriendlyError(t(($) => $.errors.FILE_TYPE_BLOCKED));
      const body = await this.soon(files.content(note.id, AbortSignal.any([left, request.signal])));
      const parts: Blob[] = [];
      const whole = await openFile(note, this.room, this.coming(body), (plain) => {
        parts.push(new Blob([plain]));
        given += plain.length;
        const now = Math.floor((given / note.size) * 100);
        if (now === percent) return;
        percent = now;
        if (shown) say();
      });
      // Ушёл, пока файл ещё открывался: сохранять уже некому.
      left.throwIfAborted();
      if (!whole) {
        noteError('E2EE_FILE damaged');
        return this.saving(row, { state: 'damaged' });
      }
      // Что это за файл, сказал отправитель, а не браузер: открывать его на месте нечему.
      saveBlob(new Blob(parts, { type: 'application/octet-stream' }), name);
      this.saving(row, null);
    } catch (error) {
      request.abort();
      if (left.aborted) return this.saving(row, null);
      if (answered(error, 404, 410)) return this.saving(row, { state: 'gone' });
      this.saving(row, { state: 'failed', why: files.failed(error) });
    } finally {
      cancel();
    }
  }

  private async *coming(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    const pieces = body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const { done, value } = await this.soon(pieces.next());
        if (done) return;
        yield value;
      }
    } finally {
      // Не дожидаясь: замолчавшее тело ответит, только когда запрос оборвут.
      void pieces.return?.();
    }
  }

  /** Дождаться следующих байтов — или решить, что их не будет. */
  private async soon<T>(bytes: Promise<T>): Promise<T> {
    const { env } = this.host;
    let cancel = () => {};
    const silence = new Promise<never>((_, reject) => {
      cancel = env.timer(env.now() + SILENCE_MAX_MS, () => reject(new Error('the download has gone silent')));
    });
    try {
      return await Promise.race([bytes, silence]);
    } finally {
      cancel();
    }
  }

  private saving(row: string, now: FileSave | null): void {
    const saves = new Map(this.host.saves.get());
    if (now) saves.set(row, now);
    else saves.delete(row);
    this.host.saves.set(saves);
  }

  /** Встреча кончилась: говорить о файле некому. Скачать прежние ещё можно. */
  close(): void {
    this.closed = true;
  }

  /** Страница уходит со встречи совсем. */
  dispose(): void {
    this.leaving.abort();
  }

  /** Что сервер говорит о файлах. Не ответил — спросить: запрет опасных файлов в такой встрече держит только страница. */
  private async rules(): Promise<FileRules> {
    if (!fileRules.get()) await serverInfo();
    return fileRules.get()!;
  }
}
