import { deriveFrameKeys, KIND, ReceiveKeys, SendKey } from '../../../cfe1/core';
import { FrameOpener, FrameSealer } from '../../../cfe1/frame';
import vectors from '../../../cfe1/vectors/opus.json';
import type { Member, Ms } from '../../state';
import { fromHex, toHex } from '../hex';
import type { MediaEvent, MediaPort } from '../ports';
import type { FakeClock, Worker } from '../testing';

/** Кадр Opus из эталонных векторов формата. */
const FRAME = fromHex(vectors[0]!.input)!;

interface Peer {
  keys: ReceiveKeys;
  opener: FrameOpener;
  times: Map<number, { silentAt: Ms | null; dropAt: Ms | null }>;
}

/**
 * Только для тестов: слой медиа на настоящем шифраторе кадров — в том же потоке, без воркера.
 *
 * Держит то же, что обещает настоящий: берёт копию ключа до возврата, поколение или байты, уже бывшие ключом отправки,
 * не принимает, сроки сверяет по часам в миг кадра, а после перезапуска воркера сам возвращает ему ключи приёма и
 * пределы отправки. Вывод ключа кадра асинхронен, поэтому всё, кроме пределов отправки, идёт одной очередью.
 */
export class FrameMedia implements MediaPort, Worker {
  publishing = false;
  keyFrames = 0;
  /** Поколения, чьи ключи отправки приняты. */
  readonly sent: number[] = [];
  private readonly used = new Set<string>();
  private readonly limits: { upTo: number; at: Ms }[] = [];
  private readonly peers = new Map<Member, Peer>();
  private readonly listeners = new Set<(event: MediaEvent) => void>();
  private key: SendKey;
  private sealer: FrameSealer;
  private up = true;
  private pending = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly now = () => this.clock.now;

  constructor(private readonly clock: FakeClock) {
    this.key = this.newKey();
    this.sealer = new FrameSealer(this.key, KIND.microphone, { waitMs: 0, now: this.now });
  }

  // --- порт --------------------------------------------------------------------------------------------------

  setSendKey(generation: number, key: Uint8Array): 'sent' | 'old' | 'reused' | 'off' {
    const material = copied(key);
    if (generation <= (this.sent.at(-1) ?? 0)) return 'old';
    if (this.used.has(toHex(material))) return 'reused';
    if (!this.up) return 'off';
    this.sent.push(generation);
    this.used.add(toHex(material));
    const target = this.key;
    this.queue(async () => {
      const keys = await deriveFrameKeys(material, generation);
      if (!target.activate(keys)) throw new Error('frames: the send key was not activated');
    });
    return 'sent';
  }

  expireSendKeys(upTo: number, at: Ms): void {
    this.limits.push({ upTo, at });
    this.key.expire(upTo, at);
  }

  requestKeyFrame(): void {
    this.keyFrames++;
  }

  setPublish(allowed: boolean): void {
    this.publishing = allowed;
  }

  addReceiveKey(member: Member, generation: number, key: Uint8Array): void {
    const material = copied(key);
    this.queue(async () => {
      const keys = await deriveFrameKeys(material, generation);
      if (this.peer(member).keys.add(keys) !== 'installed')
        throw new Error('frames: the key was not installed');
    });
  }

  setReceiveKeyTimes(
    member: Member,
    generation: number,
    times: { silentAt: Ms | null; dropAt: Ms | null },
  ): void {
    this.queue(() => this.peer(member).times.set(generation, times));
  }

  removeReceiveKey(member: Member, generation: number): void {
    this.queue(() => {
      const peer = this.peer(member);
      peer.times.delete(generation);
      peer.keys.remove(generation);
    });
  }

  forget(member: Member): void {
    this.queue(() => this.peers.delete(member));
  }

  subscribe(listener: (event: MediaEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  // --- воркер и кадры ----------------------------------------------------------------------------------------

  /** Воркер упал: ключ отправки потерян вместе с ним. */
  crash(): void {
    this.up = false;
    this.key = this.newKey();
    this.sealer = new FrameSealer(this.key, KIND.microphone, { waitMs: 0, now: this.now });
  }

  /** Новый воркер готов: пределы отправки и ключи приёма у него уже есть. */
  revive(): void {
    for (const { upTo, at } of this.limits) this.key.expire(upTo, at);
    this.up = true;
    this.emit({ type: 'started' });
  }

  /** Счётчик ключа отправки дошёл до смены. */
  counterFull(): void {
    this.emit({ type: 'counter', generation: this.sent.at(-1)! });
  }

  /** Кадр своей дорожки: байты для провода, `null` — наружу не идёт ничего. */
  seal(): Promise<Uint8Array | null> {
    return this.queue(() => (this.publishing && this.up ? this.sealer.seal('opus', FRAME) : null));
  }

  /** Кадр строки открылся, и в нём ровно то, что было сказано. */
  open(from: Member, wire: Uint8Array): Promise<boolean> {
    return this.queue(async () => {
      const peer = this.peer(from);
      for (const [generation, { silentAt, dropAt }] of peer.times) {
        const [silent, dropped] = [silentAt, dropAt].map((at) => at !== null && this.clock.now >= at);
        if (dropped) peer.keys.remove(generation);
        else peer.keys.silence(generation, silent!);
      }
      const opened = await peer.opener.open('opus', wire);
      return opened.ok && toHex(opened.data) === toHex(FRAME);
    });
  }

  get busy(): boolean {
    return this.pending > 0;
  }

  async idle(): Promise<void> {
    while (this.pending) await this.tail;
  }

  private newKey(): SendKey {
    return new SendKey((generation) => this.emit({ type: 'counter', generation }), { now: this.now });
  }

  private peer(member: Member): Peer {
    const known = this.peers.get(member);
    if (known) return known;
    const events = {
      firstOpen: (generation: number) =>
        this.emit({ type: 'first-open', member, generation, at: this.clock.now }),
      exhausted: (generation: number) => this.emit({ type: 'exhausted', member, generation }),
      noKey: (kid: number) => this.emit({ type: 'no-key', member, kid }),
    };
    const keys = new ReceiveKeys(events, { now: this.now });
    const peer: Peer = { keys, opener: new FrameOpener(keys, KIND.microphone), times: new Map() };
    this.peers.set(member, peer);
    return peer;
  }

  private emit(event: MediaEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  private queue<T>(job: () => Promise<T> | T): Promise<T> {
    this.pending++;
    const done = this.tail.then(job);
    this.tail = done
      .catch((error: unknown) => {
        this.failures.push(String(error));
      })
      .finally(() => this.pending--);
    return done;
  }

  /** Что слой ключей не исполнил: в честной встрече — пусто. */
  readonly failures: string[] = [];
}

function copied(key: Uint8Array): Uint8Array {
  if (key.length !== 32 || key.every((byte) => byte === 0)) throw new RangeError('frames: wiped key');
  return key.slice();
}
