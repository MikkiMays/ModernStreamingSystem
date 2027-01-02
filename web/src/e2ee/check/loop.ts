import type { Kind } from '../cfe1/core';
import { MediaCipher, type Breach, type HostStats, type SendKeyAnswer } from '../media/host';
import type { ObserverAnswer } from './check.worker';
import type { ObserverMode } from './observer';

/** Петля самопроверки: два соединения на одной странице, один шифр, случайные ключи. Сервера и участников нет. */

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export async function until(met: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = performance.now() + ms;
  while (!(await met())) {
    if (performance.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
}

export interface Leg {
  track: MediaStreamTrack;
  kind: Kind;
  codec?: RTCRtpCodec;
  /** `scalabilityMode`. */
  layers?: string;
}
/** Счётчики движка по одному концу — сумма по потокам нужного вида. */
export type Flow = Record<string, number> & {
  implementation?: string;
  /** Чем поток закодирован на самом деле. */
  codec?: { mimeType: string; sdpFmtpLine?: string };
  layers?: string;
};

const SUMMED = {
  'outbound-rtp': ['packetsSent', 'framesEncoded', 'framesSent', 'keyFramesEncoded', 'pliCount'],
  'inbound-rtp': [
    'packetsReceived',
    'bytesReceived',
    'framesReceived',
    'framesDecoded',
    'framesDropped',
    'keyFramesDecoded',
    'freezeCount',
    'totalAudioEnergy',
    'totalSamplesReceived',
    'insertedSamplesForDeceleration',
    'removedSamplesForAcceleration',
    'jitterBufferDelay',
    'jitterBufferEmittedCount',
  ],
} as const;

export async function flowOf(end: RTCRtpSender | RTCRtpReceiver): Promise<Flow> {
  const type = 'track' in end && 'replaceTrack' in end ? 'outbound-rtp' : 'inbound-rtp';
  const flow: Flow = {} as Flow;
  const stats = (await end.getStats()) as unknown as Map<string, Record<string, unknown>>;
  stats.forEach((row) => {
    if (row.type !== type) return;
    for (const name of SUMMED[type])
      if (typeof row[name] === 'number') flow[name] = (flow[name] ?? 0) + row[name];
    const name = row.encoderImplementation ?? row.decoderImplementation;
    if (typeof name === 'string') flow.implementation = name;
    if (typeof row.scalabilityMode === 'string') flow.layers = row.scalabilityMode;
    const { mimeType, sdpFmtpLine } = stats.get(String(row.codecId)) ?? {};
    if (typeof mimeType === 'string')
      flow.codec = { mimeType, ...(typeof sdpFmtpLine === 'string' ? { sdpFmtpLine } : {}) };
  });
  return flow;
}

/** Чужие классы соединений вместо здешних. */
export interface Ends {
  From?: typeof RTCPeerConnection;
  To?: typeof RTCPeerConnection;
}

const stereo = (sdp: string) =>
  sdp.replace(/(a=fmtp:\d+ [^\r\n]*useinbandfec=1)/g, '$1;stereo=1;sprop-stereo=1');

/** Пара соединений: у каждой дорожки свой отправитель слева и свой приёмник справа. */
export class Link {
  readonly from: RTCPeerConnection;
  readonly to: RTCPeerConnection;
  readonly legs: readonly Leg[];
  senders: RTCRtpSender[] = [];
  receivers: RTCRtpReceiver[] = [];
  /** Поток, под которым приёмник получил свою дорожку. */
  readonly streams = new Map<RTCRtpReceiver, string>();

  /** `From` и `To` — чьи соединения: на странице самопроверки бывают и такие, о которых шифр не знает. */
  constructor(
    legs: readonly Leg[],
    from: RTCConfiguration,
    to: RTCConfiguration,
    { From = RTCPeerConnection, To = RTCPeerConnection }: Ends = {},
  ) {
    this.legs = legs;
    this.from = new From(from);
    this.to = new To(to);
    for (const [one, other] of [
      [this.from, this.to],
      [this.to, this.from],
    ] as const)
      one.onicecandidate = ({ candidate }) =>
        void other.addIceCandidate(candidate ?? undefined).catch(() => {});
    this.to.addEventListener('track', ({ receiver, streams: [stream] }) =>
      this.streams.set(receiver, stream?.id ?? ''),
    );
  }

  /** Добавить дорожки; секции появятся на второй стороне с {@link negotiate}. */
  async add(): Promise<void> {
    this.senders = this.legs.map(({ track, codec, layers }) => {
      const sendEncodings: (RTCRtpEncodingParameters & { scalabilityMode?: string })[] | undefined =
        track.kind === 'video'
          ? [{ maxBitrate: 1_500_000, ...(layers ? { scalabilityMode: layers } : {}) }]
          : undefined;
      const transceiver = this.from.addTransceiver(track, {
        direction: 'sendonly',
        sendEncodings,
        streams: [new MediaStream()],
      });
      if (codec) {
        const { codecs = [] } = RTCRtpReceiver.getCapabilities(track.kind) ?? {};
        const side = track.kind === 'video' ? /\/rtx$/i : /\/opus$/i;
        transceiver.setCodecPreferences([
          codec,
          ...codecs.filter((one) => side.test(one.mimeType) && one.mimeType !== codec.mimeType),
        ]);
      }
      return transceiver.sender;
    });
    // Размер картинки не подстраивать под канал: проверки сравнивают его до и после.
    for (const sender of this.senders) {
      const parameters = { ...sender.getParameters(), degradationPreference: 'maintain-resolution' };
      await sender.setParameters(parameters as RTCRtpSendParameters).catch(() => {});
    }
  }

  async negotiate(edit = (sdp: string) => sdp): Promise<void> {
    const offer = await this.from.createOffer();
    await this.from.setLocalDescription(offer);
    await this.to.setRemoteDescription({ type: 'offer', sdp: edit(offer.sdp!) });
    const answer = await this.to.createAnswer();
    await this.to.setLocalDescription(answer);
    this.receivers = this.to.getTransceivers().map(({ receiver }) => receiver);
    await this.from.setRemoteDescription({ type: 'answer', sdp: edit(answer.sdp!) });
  }

  connected(): Promise<void> {
    return until(
      () => [this.from, this.to].every(({ connectionState }) => connectionState === 'connected'),
      10_000,
      'connection',
    );
  }
  flows(): Promise<{ sent: Flow; received: Flow }[]> {
    return Promise.all(
      this.legs.map(async (_, i) => ({
        sent: await flowOf(this.senders[i]!),
        received: await flowOf(this.receivers[i]!),
      })),
    );
  }
  close(): void {
    this.from.close();
    this.to.close();
  }
}

export interface LoopOptions {
  watchMs?: number;
  holdMs?: number;
}
type PipeRow = HostStats['pipes'][number];
type Endless<T> = T extends { end: unknown } ? Omit<T, 'end'> : T;
export type BreachRow = Endless<Breach>;

/**
 * Ключевой кадр, которого воркер добиться не может, — параметрами отправителя. Соединения здесь свои, и спорить за эти
 * параметры не с кем; рядом с SDK так нельзя (`MediaCipher.requestKeyFrame`).
 */
export async function orderKeyFrame(sender: RTCRtpSender): Promise<void> {
  if (sender.track?.kind !== 'video') return;
  const parameters = sender.getParameters();
  const encodingOptions = parameters.encodings.map(() => ({ keyFrame: true }));
  const set = sender.setParameters.bind(sender) as (...args: unknown[]) => Promise<void>;
  await set(parameters, { encodingOptions });
}

/** Шифр страницы и всё, что под ним собрано. */
export class Loop {
  readonly cipher: MediaCipher;
  readonly workers: Worker[] = [];
  readonly breaches: { at: number; what: BreachRow }[] = [];
  /** Кодеки, о которых слой сказал, что шифр с ними не работает. */
  readonly unsupported: { mimeType: string; fmtp: string }[] = [];
  readonly refused: number[] = [];
  /** Когда поднимались новые воркеры. */
  readonly restarts: number[] = [];
  /** Кто ждёт воркера ({@link ready}): `true` — поднялся новый, `false` — его не будет. */
  private readonly waiting = new Set<(up: boolean) => void>();
  private readonly links: Link[] = [];
  private port: MessagePort | null = null;
  private generation = 0;
  /** Байты последнего ключа; ключи здесь случайные и живут, пока жива петля. */
  private readonly last = new Uint8Array(32);
  /** Снять заявку: дальше страница обычная. */
  private readonly uninstall: () => void;

  constructor({ watchMs, holdMs }: LoopOptions = {}) {
    const quiet = () => {};
    this.cipher = new MediaCipher({
      createWorker: () => this.createWorker(),
      watchMs,
      holdMs,
      events: {
        rotate: quiet,
        firstOpen: quiet,
        exhausted: quiet,
        noKey: quiet,
        restarted: () => {
          this.restarts.push(performance.now());
          this.tell(true);
        },
        keyRefused: (_, generation) => this.refused.push(generation),
        keyFrame: (sender) => void orderKeyFrame(sender).catch(() => {}),
        unsupportedCodec: (_, codec) => this.unsupported.push(codec),
        unwatched: quiet,
        // Сам конец в отчёте ни к чему: он — объект движка.
        breach: (what) => {
          const row = Object.fromEntries(Object.entries(what).filter(([name]) => name !== 'end'));
          this.breaches.push({ at: performance.now(), what: row as BreachRow });
          if (what.type === 'worker-lost') this.tell(false);
        },
      },
    });
    this.uninstall = this.cipher.install();
  }

  private createWorker(): Worker {
    const worker = new Worker(new URL('./check.worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    this.port?.close();
    this.port = port1;
    worker.postMessage(null, [port2]);
    this.workers.push(worker);
    return worker;
  }

  private tell(up: boolean) {
    for (const answer of this.waiting) answer(up);
    this.waiting.clear();
  }
  /**
   * Воркер работает. Ждут его так же, как во встрече (`ready()` в `meeting/media.ts`), и за тем же: пока он грузится, за
   * кадры отвечает движок, а не шифр, — и страница показывала бы открытые кадры собственного изготовления. Отказ на
   * вопрос о счётчиках — ещё не ответ: на место умершего воркера встаёт новый.
   */
  private async ready(): Promise<void> {
    const up = await new Promise<boolean>((resolve) => {
      if (this.breaches.some(({ what }) => what.type === 'worker-lost')) return resolve(false);
      this.waiting.add(resolve);
      this.cipher.stats().then(
        () => resolve(true),
        () => {},
      );
    });
    if (!up) throw new Error('the worker has not come up');
  }

  /** Задать наблюдателю дело (`null` — не менять) и получить всё, что он заметил. */
  observe(mode: ObserverMode | null = null): Promise<ObserverAnswer> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out: observer')), 5000);
      this.port!.onmessage = ({ data }: MessageEvent<ObserverAnswer>) => {
        clearTimeout(timer);
        resolve(data);
      };
      this.port!.postMessage(mode);
    });
  }

  /** Следующий ключ — случайный, известный обеим сторонам петли. Возвращает его поколение. */
  rekey(): number {
    const generation = ++this.generation;
    const key = crypto.getRandomValues(new Uint8Array(32));
    this.cipher.addReceiveKey('peer', generation, key);
    this.cipher.setSendKey(generation, key);
    this.last.set(key);
    key.fill(0);
    return generation;
  }

  /** Ключа отправки больше нет, а следующего ещё не дали. */
  silence(): void {
    this.cipher.expireSendKeys(this.generation, MediaCipher.clock());
  }

  /** Назначить ключ отправки прежним поколением — слой обязан ответить `old`. */
  reuseKey(): SendKeyAnswer {
    return this.cipher.setSendKey(this.generation, crypto.getRandomValues(new Uint8Array(32)));
  }
  /** Назначить те же байты следующим поколением — слой обязан ответить `reused`. */
  repeatKey(): SendKeyAnswer {
    const answer = this.cipher.setSendKey(this.generation + 1, this.last);
    if (answer === 'sent') this.generation++;
    return answer;
  }

  /**
   * Дождаться воркера, собрать пару и дождаться соединения. `stranger` — приёмник, которому ключа не дали; `From` —
   * отправитель, о котором шифр не знает: его кадры идут открытыми; `To` — такой же получатель: он ничего не откроет.
   * `prefer` — что получатель ставит первым в своём ответе.
   */
  async link(
    legs: readonly Leg[],
    options: {
      stranger?: boolean;
      stereo?: boolean;
      prefer?: RTCRtpCodec;
      tune?(link: Link): void;
    } & Ends = {},
  ): Promise<Link> {
    const { stranger = false, prefer, From, To } = options;
    await this.ready();
    const config = this.cipher.rtcConfig({});
    const link = new Link(legs, From ? {} : config, To ? {} : config, { From, To });
    this.links.push(link);
    this.cipher.resolveSender = (_, track) => legs.find((leg) => leg.track === track)?.kind ?? null;
    await link.add();
    link.to.addEventListener('track', ({ transceiver, track: { kind } }) => {
      if (!To) this.bind(link, stranger);
      if (!prefer || kind !== 'video') return;
      const { codecs = [] } = RTCRtpReceiver.getCapabilities(kind) ?? {};
      const first = (one: RTCRtpCodec) =>
        one.mimeType === prefer.mimeType && one.sdpFmtpLine === prefer.sdpFmtpLine;
      transceiver.setCodecPreferences([...codecs.filter(first), ...codecs.filter((one) => !first(one))]);
    });
    await link.negotiate(options.stereo ? stereo : undefined);
    options.tune?.(link);
    await link.connected();
    return link;
  }
  /** Назвать приёмники: чей поток и какого вида. */
  bind(link: Link, stranger = false): void {
    link.to.getTransceivers().forEach(({ receiver }, i) => {
      const leg = link.legs[i];
      const stream = link.streams.get(receiver);
      if (leg && stream !== undefined)
        this.cipher.bindReceiver(receiver, stranger ? 'stranger' : 'peer', leg.kind, 'user', stream);
    });
  }

  /** Счётчики воркера по дорожкам: `order` — которая по счёту пара. */
  async pipes(order = 0): Promise<{ send: PipeRow; receive: PipeRow }[]> {
    const link = this.links[order]!;
    const { pipes } = await this.cipher.stats();
    const nth = (role: PipeRow['role'], kind: Kind) =>
      pipes.filter((one) => one.role === role && one.kind === kind)[order]!;
    return link.legs.map(({ kind }) => ({ send: nth('send', kind), receive: nth('receive', kind) }));
  }

  /** Остановить источники и дождаться, пока всё отправленное дойдёт: только тогда счётчики обеих сторон сравнимы. */
  async drain(link: Link): Promise<void> {
    await Promise.all(link.senders.map((sender) => sender.replaceTrack(null)));
    let before = '';
    let still = 0;
    await until(
      async () => {
        await sleep(100);
        const { pipes } = await this.cipher.stats();
        const now = JSON.stringify([
          pipes.map(({ send, receive }) => [send?.in, receive?.in, receive?.opened]),
        ]);
        still = now === before && pipes.every(({ waiting }) => waiting === 0) ? still + 1 : 0;
        before = now;
        return still >= 3;
      },
      5000,
      'drain',
    );
  }

  close(): void {
    for (const link of this.links) link.close();
    this.cipher.dispose();
    this.uninstall();
    this.last.fill(0);
    this.port?.close();
  }
}
