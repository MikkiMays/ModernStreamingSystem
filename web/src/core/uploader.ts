import { Upload, type UploadOptions } from 'tus-js-client';
import { ApiError, type RoomApi } from '../api/client';
import type { Attachment } from '../api/types';
import { Store } from './store';
import { t } from '../i18n';
import { failureDetail, failureText } from './failure';

/** Почему файл не ушёл — фразой для человека: отказ ядра его словами, прочее — «не удалось загрузить». */
const uploadFailure = (error: unknown) =>
  failureText(
    error,
    'files',
    t(($) => $.chat.uploadFailed),
  );

/**
 * Паузы перед повтором резерва при `409 UPLOAD_BUSY`: пять пауз, ≈4,7 с, и шестая попытка. Загрузка у нас «готова», как только tus
 * отдал последний кусок, а ядро отмечает её готовой, только когда придёт крюк tusd: следующий файл подряд
 * («Сохранить в чат» доски — картинка и сам файл, R154) мог застать в ядре ещё «идущую» загрузку.
 */
const BUSY_RETRY_MS = [150, 300, 600, 1200, 2400];
/** Столько раз за одну просьбу человека груз начинают везти сначала. */
const RESTARTS = 2;

/** Что груз говорит загрузчику, пока тот его везёт. */
export interface Trip {
  /** Дальше эти байты везти нельзя, а с начала — можно: новое место и новые байты. */
  restart(): void;
  /** Нельзя вовсе; место освобождается. */
  fail(error: Error): void;
  /** Дошло до людей, хотя ответ об этом потерялся. */
  delivered(): void;
}

/** Байты одной загрузки. */
export interface Load {
  input: ConstructorParameters<typeof Upload>[0];
  options?: Partial<UploadOptions>;
  /** Пауза: начатому чтению отвечать уже не надо. */
  hold?(): void;
  /** Байты на сервере; осталось то, без чего файла не увидят. Отклонено — загружен, но не отправлен, и повторить можно. */
  deliver?(stop: AbortSignal): Promise<void>;
}

/** Что везут: открытая встреча — файл как есть, шифрованная — запечатанное и сообщение о нём следом. */
export interface Cargo {
  /** Имя в полосе загрузки. */
  name: string;
  /** Место у ядра. Повтор той же просьбы — с тем же номером команды. */
  reserve(commandId: string): Promise<Attachment>;
  load(place: Attachment, trip: Trip): Load;
}

const asIs =
  (api: RoomApi) =>
  (file: File): Cargo => ({
    name: file.name,
    reserve: (commandId) => api.reserve(file.name, file.size, commandId),
    load: () => ({ input: file }),
  });

export interface UploadState {
  name: string;
  progress: number;
  /** `sending` и `unsent` — загружен, и о нём ещё надо сказать: так бывает только в шифрованной встрече. */
  status: 'idle' | 'uploading' | 'paused' | 'sending' | 'unsent' | 'done' | 'error';
  error?: string;
}

const BUSY: readonly UploadState['status'][] = ['uploading', 'paused', 'sending'];

export class Uploader {
  readonly state = new Store<UploadState>({ name: '', progress: 0, status: 'idle' });
  private upload?: Upload;
  private load?: Pick<Load, 'hold' | 'deliver'>;
  /** Прервать отправку сообщения о файле. */
  private delivering?: AbortController;
  private restarts = 0;
  private attachmentId?: string;
  private stopped = false;
  private congestionPaused = false;
  private networkPoor = false;
  private generation = 0;
  private pending?: { file: File; commandId: string };
  private reserving = false;
  private aborting: Promise<void> = Promise.resolve();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private api: RoomApi,
    private onComplete: () => void,
    private pack: (file: File) => Cargo = asIs(api),
  ) {}
  async start(file: File, commandId: string = crypto.randomUUID()) {
    if (this.busy()) return;
    if (['error', 'unsent'].includes(this.state.get().status) && this.pending?.file !== file)
      await this.cancel();
    this.restarts = 0;
    await this.begin(file, commandId);
  }
  private busy() {
    return BUSY.includes(this.state.get().status);
  }
  private async begin(file: File, commandId: string, paused = false) {
    const cargo = this.pack(file);
    const generation = ++this.generation;
    this.stopped = false;
    this.pending = { file, commandId };
    this.forget();
    this.reserving = true;
    this.congestionPaused = this.networkPoor;
    this.state.set({
      name: cargo.name,
      progress: 0,
      status: this.networkPoor || paused ? 'paused' : 'uploading',
    });
    try {
      const attachment = await this.reserve(cargo, commandId, generation);
      if (this.stopped || generation !== this.generation) {
        await this.api.cancel(attachment.id);
        return;
      }
      this.attachmentId = attachment.id;
      const load = cargo.load(attachment, this.trip(generation));
      this.load = load;
      this.upload = new Upload(load.input, {
        endpoint: `${location.origin}/uploads/`,
        uploadUrl: attachment.uploadId ? `${location.origin}/uploads/${attachment.uploadId}` : undefined,
        headers: { Authorization: `Bearer ${this.api.credential}` },
        metadata: { attachmentId: attachment.id },
        chunkSize: 512 * 1024,
        retryDelays: [0, 500, 1000, 2000, 3000],
        removeFingerprintOnSuccess: true,
        storeFingerprintForResuming: false,
        onProgress: (sent, total) => {
          if (generation === this.generation)
            this.state.update((s) => ({ ...s, progress: total ? sent / total : 0 }));
        },
        onSuccess: () => {
          if (generation !== this.generation) return;
          if (load.deliver) void this.deliver();
          else this.finish();
        },
        // Текст tus — английский, с адресом и смещением: человеку — фраза, остальное — в журнал (R180).
        onError: (error) => {
          if (generation === this.generation)
            this.state.update((s) => ({ ...s, status: 'error', error: uploadFailure(error) }));
        },
        ...load.options,
      });
      if (this.state.get().status === 'uploading') this.upload.start();
    } catch (error) {
      if (generation !== this.generation) return;
      this.state.update((s) => ({
        ...s,
        status: 'error',
        error: uploadFailure(error),
      }));
    } finally {
      if (generation === this.generation) this.reserving = false;
    }
  }
  /** Файл, который человек послал, а сервер целиком ещё не принял. */
  unfinished(): File | null {
    const { status } = this.state.get();
    return ['uploading', 'paused', 'error'].includes(status) ? (this.pending?.file ?? null) : null;
  }
  /**
   * Взять оставшееся от прежней строки этого же человека. Недогруженное начнётся с начала — и только по «Повторить»: место
   * осталось за той строкой. Загруженному не хватает одного сообщения.
   */
  restore(name: string, left: { file: File } | Required<Pick<Load, 'deliver'>>): Trip {
    this.generation++;
    if ('file' in left) {
      this.pending = { file: left.file, commandId: crypto.randomUUID() };
      this.state.set({ name, progress: 0, status: 'error', error: t(($) => $.chat.uploadFailed) });
    } else {
      this.load = left;
      this.state.set({ name, progress: 1, status: 'unsent' });
    }
    return this.trip(this.generation);
  }
  /** От прежней загрузки у загрузчика не остаётся ничего. */
  private forget() {
    this.upload = undefined;
    this.load = undefined;
    this.attachmentId = undefined;
  }
  private finish() {
    this.state.update(({ name }) => ({ name, status: 'done', progress: 1 }));
    this.onComplete();
  }
  private trip(generation: number): Trip {
    const current = () => generation === this.generation;
    return {
      restart: () => {
        if (!current()) return;
        if (++this.restarts > RESTARTS) void this.fail(new Error('the upload keeps starting over'));
        else void this.again();
      },
      fail: (error) => {
        if (current()) void this.fail(error);
      },
      delivered: () => {
        if (current() && ['sending', 'unsent'].includes(this.state.get().status)) this.finish();
      },
    };
  }
  /** Эту загрузку дальше не везти, а место освободить: иначе следующей его не дадут. */
  private async drop() {
    const place = this.attachmentId;
    void this.upload?.abort();
    this.forget();
    if (place) await this.api.cancel(place).catch(() => {});
  }
  private async again() {
    const { file } = this.pending!;
    const generation = ++this.generation;
    this.reserving = true;
    this.state.update((s) => ({ ...s, progress: 0 }));
    await this.drop();
    if (generation !== this.generation) return;
    await this.begin(file, crypto.randomUUID(), this.state.get().status === 'paused');
  }
  private async fail(error: Error) {
    this.generation++;
    // «Повторить» начнёт с начала, с новым местом.
    this.pending = { file: this.pending!.file, commandId: crypto.randomUUID() };
    this.state.update((s) => ({ ...s, status: 'error', error: uploadFailure(error) }));
    await this.drop();
  }
  private async deliver() {
    const { generation, load } = this;
    const stop = new AbortController();
    this.delivering = stop;
    this.state.update(({ name }) => ({ name, status: 'sending', progress: 1 }));
    const current = () => generation === this.generation && this.state.get().status === 'sending';
    try {
      await load!.deliver!(stop.signal);
      if (current()) this.finish();
    } catch (error) {
      // Ждать перестал сам человек — говорить ему не о чем.
      const aborted = (error as { name?: unknown } | null)?.name === 'AbortError';
      if (current())
        this.state.update((s) => ({
          ...s,
          status: 'unsent',
          error: aborted ? undefined : failureDetail(error, 'files'),
        }));
    }
  }
  /**
   * Резерв места под файл. Любой `UPLOAD_BUSY` повторяется коротко с тем же `commandId` (ядро не помнит
   * отказы): чаще всего это гонка с крюком tusd сразу после своей же загрузки; настоящая занятость (вкладка
   * с незаконченной загрузкой) после повторов остаётся ошибкой, как раньше.
   */
  private async reserve(cargo: Cargo, commandId: string, generation: number) {
    for (const pause of BUSY_RETRY_MS) {
      try {
        return await cargo.reserve(commandId);
      } catch (error) {
        const busy = error instanceof ApiError && error.code === 'UPLOAD_BUSY';
        if (!busy || this.stopped || generation !== this.generation) throw error;
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
    return cargo.reserve(commandId);
  }
  /**
   * Загрузить файл и дождаться конца (R94): вложение из превью над полем уходит первым, подпись к нему —
   * следом. Идущую загрузку сначала дожидается: загрузчик везёт один файл за раз. `true` — файл в
   * ленте; `false` — отказ, отмена или ошибка (её «Повторить» остаётся в полосе загрузки).
   *
   * `taken` — загрузчик взялся за этот файл. Передаёт его тот, у кого файл до этого ждёт над полем: сначала пробуют ещё
   * раз прежний, не дошедший, и не пройдёт он — не уйдёт и этот. Кому ждать негде, тот прежний заменяет.
   */
  send(file: File, taken?: () => void): Promise<boolean> {
    // Очередью: два вложения подряд не должны оба застать загрузчик свободным.
    const run = this.queue.then(async () => {
      await this.settled();
      // Не дошедший — первым: следующий его молча не отменяет и вперёд него не идёт.
      const { status } = this.state.get();
      if (status === 'unsent' || (status === 'error' && taken && this.pending?.file !== file)) {
        await this.resume();
        await this.settled();
        if (this.state.get().status !== 'done') return false;
      }
      taken?.();
      await this.start(file);
      await this.settled();
      return this.state.get().status === 'done';
    });
    this.queue = run.catch(() => false);
    return run;
  }
  /** Загрузчик свободен: не грузит, не стоит на паузе и не отправляет сообщение о файле. */
  private settled() {
    return new Promise<void>((resolve) => {
      if (!this.busy()) return resolve();
      const stop = this.state.subscribe(() => {
        if (this.busy()) return;
        stop();
        resolve();
      });
    });
  }
  async pause(congestion = false) {
    if (this.state.get().status !== 'uploading') return;
    this.congestionPaused = congestion;
    this.state.update((s) => ({ ...s, status: 'paused' }));
    this.load?.hold?.();
    this.aborting = this.upload?.abort() ?? Promise.resolve();
    await this.aborting;
  }
  async resume() {
    if (this.stopped) return;
    if (this.state.get().status === 'unsent') return this.deliver();
    if (!['paused', 'error'].includes(this.state.get().status)) return;
    this.restarts = 0;
    await this.aborting;
    if (this.networkPoor) {
      this.congestionPaused = true;
      this.state.update((s) => ({ ...s, status: 'paused' }));
      return;
    }
    if (!this.upload && this.pending) {
      if (this.reserving) {
        this.state.update((s) => ({ ...s, status: 'uploading' }));
        return;
      }
      this.state.update((s) => ({ ...s, status: 'error' }));
      await this.start(this.pending.file, this.pending.commandId);
      return;
    }
    if (!this.upload) return;
    const generation = this.generation;
    this.congestionPaused = false;
    try {
      if (!this.upload.url && this.attachmentId) {
        const stored = (await this.api.files()).find((file) => file.id === this.attachmentId);
        if (generation !== this.generation) return;
        if (stored?.uploadId) this.upload.url = `${location.origin}/uploads/${stored.uploadId}`;
      }
      // Пока спрашивали, продолжить могли и без этой просьбы: «Повторить» и «Отправить» нажимают подряд.
      if (generation !== this.generation || this.state.get().status === 'uploading') return;
      this.state.update((s) => ({ ...s, status: 'uploading', error: undefined }));
      this.upload.start();
    } catch (error) {
      if (generation === this.generation)
        this.state.update((s) => ({ ...s, status: 'error', error: uploadFailure(error) }));
    }
  }
  async congestion(poor: boolean) {
    this.networkPoor = poor;
    if (poor) await this.pause(true);
    else if (this.congestionPaused && this.state.get().status === 'paused') await this.resume();
  }
  async cancel() {
    this.stopped = true;
    this.generation++;
    this.pending = undefined;
    this.delivering?.abort();
    await this.upload?.abort();
    if (this.attachmentId && this.state.get().status !== 'done')
      await this.api.cancel(this.attachmentId).catch(() => {});
    this.forget();
    this.state.set({ name: '', progress: 0, status: 'idle' });
    this.onComplete();
  }
}
