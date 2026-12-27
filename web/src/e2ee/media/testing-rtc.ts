import { vi } from 'vitest';
import { resetGuard } from './guard';
import { resetMarks } from './marks';
import type { FromWorker, PipeOptions, ToWorker } from './messages';
import type { Media } from './pipes';

/** Подставной движок для `host.ts` и `livekit.ts`. В сборку не попадает: импортируют его только тесты. */

type Loose = Record<string, unknown>;

/** Сообщение воркера; показание его часов тест вправе не называть. */
type Said<T> = T extends { now: number } ? Omit<T, 'now'> & { now?: number } : T;

/** Воркер, которого нет: копит сообщения такими, какими их получил бы настоящий, — копией. */
export class FakeWorker {
  /** Насколько часы страницы впереди часов воркера. */
  ahead = 0;
  readonly posted: ToWorker[] = [];
  terminated = false;
  onmessage: ((event: { data: FromWorker }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  postMessage(message: ToWorker, transfer: Transferable[] = []) {
    this.posted.push(
      message.t === 'streams'
        ? { ...message }
        : structuredClone(message, { transfer } as StructuredSerializeOptions),
    );
  }
  terminate() {
    this.terminated = true;
  }
  say(message: Said<FromWorker>) {
    this.onmessage?.({ data: { now: performance.now() - this.ahead, ...message } as FromWorker });
  }
  of<T extends ToWorker['t']>(t: T) {
    return this.posted.filter((message): message is Extract<ToWorker, { t: T }> => message.t === t);
  }
}

export interface FakeTransform {
  worker: unknown;
  options: PipeOptions;
}
export interface RtcOptions {
  api?: 'script' | 'streams' | null;
  /** Движок читает `encodedInsertableStreams`: конец без преобразования молчит. */
  closedFailure?: boolean;
  /** Движок собирает преобразование и на остановленном воркере: умеют не все. */
  corpses?: boolean;
}

/** Подставные `RTCPeerConnection` и всё вокруг — ровно то, к чему прикасается `host.ts`. */
export function fakeRtc({ api = 'script', closedFailure = true, corpses = closedFailure }: RtcOptions = {}) {
  resetGuard();
  resetMarks();
  const state = {
    /** Бросать при создании преобразования. */
    failTransform: false as boolean | ((options: PipeOptions) => boolean),
    applied: [] as string[],
    /** Доводы, с которыми движок звали применить чужое описание. */
    remote: [] as unknown[][],
    made: [] as FakeTransform[],
  };
  const fails = (options: PipeOptions) =>
    typeof state.failTransform === 'function' ? state.failTransform(options) : state.failTransform;

  class End {
    native: unknown = null;
    /** Конец держит своё соединение, как в движках: иначе в тесте его унёс бы сборщик мусора. */
    connection: unknown = null;
    stats: Loose[] = [];
    track: { kind: Media; id: string; enabled: boolean } | null = null;
    getStats = () => Promise.resolve(new Map(this.stats.map((one, i) => [String(i), one])));
  }
  class Sender extends End {
    replaced: unknown[] = [];
    /** Как в движке: у закрытого соединения дорожку уже не сменить. */
    replaceTrack(track: unknown) {
      if ((this.connection as Connection | null)?.connectionState === 'closed')
        return Promise.reject(new DOMException('x', 'InvalidStateError'));
      this.replaced.push(track);
      this.track = track as End['track'];
      return Promise.resolve();
    }
  }
  class Receiver extends End {}
  for (const { prototype } of [Sender, Receiver]) {
    if (api === 'script')
      Object.defineProperty(prototype, 'transform', {
        configurable: true,
        enumerable: true,
        get(this: End) {
          return this.native;
        },
        set(this: End, value: unknown) {
          this.native = value;
        },
      });
    // Прежнее API в Chromium живо и рядом с новым.
    if (api)
      (prototype as unknown as Loose).createEncodedStreams = () => {
        if (fails({ id: 0, role: 'send', media: 'video' })) throw new DOMException('x', 'InvalidStateError');
        return { readable: 'readable', writable: 'writable' };
      };
  }
  class ScriptTransform implements FakeTransform {
    constructor(
      readonly worker: unknown,
      readonly options: PipeOptions,
    ) {
      if (fails(options) || (!corpses && (worker as FakeWorker).terminated))
        throw new DOMException('x', 'InvalidStateError');
      state.made.push(this);
    }
  }
  let tracks = 0;
  let streams = 0;
  const trackOf = (kind: Media) => ({ kind, id: `track-${tracks++}`, enabled: true });
  class Connection extends EventTarget {
    connectionState = 'new';
    /** Сколько раз спрашивали всё соединение. */
    asked = 0;
    private readonly transceivers: {
      mid: string;
      sender: Sender;
      receiver: Receiver;
      currentDirection: RTCRtpTransceiverDirection | null;
    }[] = [];
    constructor(readonly config: Loose = {}) {
      super();
      if (closedFailure) void config.encodedInsertableStreams;
    }
    getConfiguration() {
      return closedFailure ? { encodedInsertableStreams: !!this.config.encodedInsertableStreams } : {};
    }
    private make(kind: Media) {
      const one: (typeof this.transceivers)[number] = {
        mid: String(this.transceivers.length),
        sender: new Sender(),
        receiver: new Receiver(),
        currentDirection: null,
      };
      one.receiver.track = trackOf(kind);
      one.sender.connection = one.receiver.connection = this;
      this.transceivers.push(one);
      return one;
    }
    addTransceiver(trackOrKind: Media | { kind: Media }) {
      if (this.connectionState === 'closed') throw new DOMException('x', 'InvalidStateError');
      const one = this.make(typeof trackOrKind === 'string' ? trackOrKind : trackOrKind.kind);
      if (typeof trackOrKind !== 'string') one.sender.track = trackOrKind as End['track'];
      return one;
    }
    addTrack(track: { kind: Media }) {
      const one = this.make(track.kind);
      one.sender.track = track as End['track'];
      return one.sender;
    }
    /** Трансивер, появившийся в обход перехватов. */
    sneak(kind: Media) {
      return this.make(kind);
    }
    getTransceivers() {
      return [...this.transceivers];
    }
    getStats = () => {
      this.asked++;
      const rows = this.transceivers.flatMap(({ mid, sender, receiver }) =>
        [...sender.stats, ...receiver.stats].map((row) => ({ mid, ...row })),
      );
      return Promise.resolve(new Map(rows.map((row, i) => [String((row as Loose).id ?? i), row])));
    };
    /** Обмен описаниями закончен: по секциям пошло медиа. */
    private settled({ type }: { type?: string } = {}) {
      if (type === 'answer') for (const one of this.transceivers) one.currentDirection = 'sendrecv';
    }
    setLocalDescription(description?: { type?: string }) {
      state.applied.push('local');
      this.settled(description);
      return Promise.resolve();
    }
    /**
     * `sdp` — просто список видов новых секций; `track` приходит раньше, чем исполнится обещание. `~` перед видом — секция,
     * по которой нам ничего не отправляют: события у неё нет.
     */
    setRemoteDescription(...args: [{ type?: string; sdp?: string } | undefined, ...unknown[]]) {
      const { type, sdp = '' } = args[0] ?? {};
      state.applied.push('remote');
      state.remote.push(args);
      for (const word of sdp.startsWith('v=') ? [] : sdp.split(' ').filter(Boolean)) {
        const one = this.make(word.replace('~', '') as Media);
        if (!word.startsWith('~')) this.give(one, `stream-${streams++}`);
      }
      this.settled({ type });
      return Promise.resolve();
    }
    /** Событие `track`: секцию отдали под потоки с этими именами. */
    give(transceiver: { receiver: unknown }, ...ids: string[]) {
      const { receiver } = transceiver;
      this.dispatchEvent(
        Object.assign(new Event('track'), { transceiver, receiver, streams: ids.map((id) => ({ id })) }),
      );
    }
    close() {
      this.connectionState = 'closed';
    }
  }
  vi.stubGlobal('RTCPeerConnection', Connection);
  vi.stubGlobal('RTCRtpSender', Sender);
  vi.stubGlobal('RTCRtpReceiver', Receiver);
  vi.stubGlobal('RTCRtpScriptTransform', api === 'script' ? ScriptTransform : undefined);
  type Seen = RTCPeerConnection & Pick<Connection, 'sneak' | 'give' | 'asked' | 'connectionState'>;
  /** Соединение, каким его откроет страница, — теми типами, какими его видит вызывающий. */
  const connect = (config: Loose = { encodedInsertableStreams: true }) =>
    new RTCPeerConnection(config as RTCConfiguration) as Seen;
  /** Соединение, рождения которого слой не видел: открыто до него или родным классом. */
  const unseen = (config: Loose = { encodedInsertableStreams: true }) =>
    new Connection(config) as unknown as Seen;
  const transformOf = (end: unknown) => (end as End).native as FakeTransform | null;
  const idOf = (end: unknown) => transformOf(end)!.options.id;
  const track = (kind: Media) => trackOf(kind) as unknown as MediaStreamTrack;
  /** Что ставили отправителю: `null` — дорожка снята. */
  const replaced = (sender: unknown) => (sender as Sender).replaced;
  return { state, connect, unseen, transformOf, idOf, track, replaced, Connection, Sender, Receiver };
}
export type FakeRtc = ReturnType<typeof fakeRtc>;
