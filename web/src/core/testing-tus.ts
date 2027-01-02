/**
 * Только для тестов: служба загрузок (tusd) и `XMLHttpRequest` к ней — какими их видит настоящий `tus-js-client`. Байты
 * хранятся, смещения сверяются, крюки ядра зовутся там же, где их зовёт tusd. В сборку не попадает.
 */
export interface TusRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

/** Что случается с куском: `lost` — не дошёл, `deaf` — принят, а ответ пропал, `cut` — принято столько байт, и обрыв. */
export type Trouble = 'lost' | 'deaf' | { cut: number } | { status: number };

export interface TusHooks {
  /** Крюк `pre-create`: номер загрузки или отказ. */
  create(attachmentId: string, credential: string, size: number): { id: string } | { status: number };
  /** Пропуск к загрузке: спрашивается перед каждым запросом к ней. */
  allow?(id: string, credential: string, method: string): boolean;
  /** Крюк `post-finish`: приходит уже после ответа на последний кусок. */
  finish?(id: string, bytes: Uint8Array): void;
}

export class Tusd {
  /** Сколько идёт запрос в одну сторону и через сколько после ответа приходит крюк о конце. */
  latency = 5;
  finishAfter = 50;
  readonly seen: TusRequest[] = [];
  readonly stored = new Map<string, { size: number; bytes: Uint8Array }>();
  trouble: ((request: TusRequest, at: number) => Trouble | null) | null = null;

  constructor(readonly hooks: TusHooks) {}

  private answer(request: TusRequest): { status: number; headers: Record<string, string> } {
    const { method, path, headers, body } = request;
    const credential = headers.Authorization?.replace('Bearer ', '') ?? '';
    const refuse = (status: number) => ({ status, headers: {} });
    if (method === 'POST') {
      const size = Number(headers['Upload-Length']);
      const metadata = new Map(
        (headers['Upload-Metadata'] ?? '').split(',').map((pair) => {
          const [name, value = ''] = pair.split(' ');
          return [name!, atob(value)] as const;
        }),
      );
      const made = this.hooks.create(metadata.get('attachmentId') ?? '', credential, size);
      if ('status' in made) return refuse(made.status);
      this.stored.set(made.id, { size, bytes: new Uint8Array(0) });
      return { status: 201, headers: { Location: `${location.origin}/uploads/${made.id}` } };
    }
    const id = path.split('/').at(-1)!;
    const upload = this.stored.get(id);
    if (!upload) return refuse(404);
    if (this.hooks.allow?.(id, credential, method) === false) return refuse(403);
    const at = () => ({ 'Upload-Offset': String(upload.bytes.length) });
    if (method === 'HEAD') return { status: 200, headers: { ...at(), 'Upload-Length': String(upload.size) } };
    if (Number(headers['Upload-Offset']) !== upload.bytes.length) return refuse(409);
    this.store(id, body ?? new Uint8Array(0));
    return { status: 204, headers: at() };
  }

  private store(id: string, body: Uint8Array): void {
    const upload = this.stored.get(id)!;
    const bytes = new Uint8Array(upload.bytes.length + body.length);
    bytes.set(upload.bytes);
    bytes.set(body, upload.bytes.length);
    upload.bytes = bytes;
    if (bytes.length === upload.size) setTimeout(() => this.hooks.finish?.(id, bytes), this.finishAfter);
  }

  /** Принять запрос; `null` — ответа не будет. */
  take(request: TusRequest): { status: number; headers: Record<string, string> } | null {
    this.seen.push(request);
    const trouble = this.trouble?.(request, this.seen.length) ?? null;
    if (trouble === 'lost') return null;
    if (trouble && typeof trouble === 'object') {
      if ('status' in trouble) return { status: trouble.status, headers: {} };
      this.store(request.path.split('/').at(-1)!, request.body!.slice(0, trouble.cut));
      return null;
    }
    const answer = this.answer(request);
    return trouble === 'deaf' ? null : answer;
  }

  /** `XMLHttpRequest` к этой службе: `vi.stubGlobal('XMLHttpRequest', tusd.xhr())`. */
  xhr() {
    const pause = (after: () => void) => setTimeout(after, this.latency);
    const take = (request: TusRequest) => this.take(request);
    return class {
      upload: { onprogress: ((event: object) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: ((event: object) => void) | null = null;
      status = 0;
      responseText = '';
      private readonly request: TusRequest = { method: '', path: '', headers: {}, body: null };
      private answered: Record<string, string> = {};
      private gone = false;
      open(method: string, url: string) {
        Object.assign(this.request, { method, path: url.replace(location.origin, '') });
      }
      setRequestHeader(name: string, value: string) {
        this.request.headers[name] = value;
      }
      getResponseHeader(name: string) {
        return this.answered[name] ?? null;
      }
      send(body: Blob | null) {
        // Отменённый до отправки запрос браузер всё равно отправит: отменять было ещё нечего.
        this.gone = false;
        void (async () => {
          if (body) this.request.body = new Uint8Array(await body.arrayBuffer());
          pause(() => {
            if (this.gone) return;
            this.upload.onprogress?.({ lengthComputable: true, loaded: body?.size ?? 0 });
            const answer = take(this.request);
            pause(() => {
              if (this.gone) return;
              if (!answer) return this.onerror?.({ type: 'error' });
              [this.status, this.answered] = [answer.status, answer.headers];
              this.onload?.();
            });
          });
        })();
      }
      abort() {
        this.gone = true;
      }
    };
  }
}
