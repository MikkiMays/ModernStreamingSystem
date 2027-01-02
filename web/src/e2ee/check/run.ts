import { KIND, type Kind } from '../cfe1/core';
import type { NalCodec } from '../cfe1/codecs/psets';
import type { Media } from '../media/pipes';
import { cipherSupport, type CipherSupport } from '../media/support';
import {
  buildReport,
  codecChecks,
  combine,
  gap,
  ITEMS,
  judge,
  longestPause,
  median,
  named,
  naming,
  noTimings,
  passedBy,
  type CodecNumbers,
  type Item,
  type ItemName,
  type Names,
  type Report,
  type Verdict,
} from './judge';
import { singleNal } from '../media/sdp';
import { measureGap } from './gap';
import { listCases, sameCodec, type Case } from './cases';
import { flowOf, Link, Loop, orderKeyFrame, sleep, until, type Flow, type Leg } from './loop';
import { measureDelay, play, Source } from './source';
import { checkVectors, loadVectors } from './vectors';

/**
 * Самопроверка шифрования в этом браузере: петля на одной странице, без сервера, входа, камеры и микрофона. Источник —
 * рисунок и тон, ключи — случайные и в отчёт не попадают. Пункты и зачёт — `judge.ts`.
 */

export interface RunOptions {
  /** По три секунды на кодек вместо десяти. */
  quick: boolean;
  /** Где показывать то, что расшифровал приёмник. */
  video: HTMLVideoElement;
  onStart?(name: ItemName): void;
  onItem?(item: Item): void;
  signal?: AbortSignal;
}

/** Приёмник, снятый с преобразования, обязан быть выключен за три интервала сторожа, отправитель — за два. */
const WATCH_MS = 2000;
/** Запас начала стерео и цель буфера звука — как во встрече (`media/receive-hold.ts`). */
const HOLD_MS = 580;
const TARGET_MS = 600;
/** 50 мс звука, в сэмплах: столько движок подправляет и сам. Без удержания он растягивает начало на полсекунды. */
const STRETCH_LIMIT = 2400;
/** Расшифрованное видео показывают не позже открытого больше чем на столько. */
const DELAY_LIMIT_MS = 25;
const PAUSE_LIMIT_MS = 500;
/** Сколько стоять без ключа отправки. */
const GAP_MS = 3000;
/** Кадры, бывшие в дороге, пока снимались счётчики. */
const IN_FLIGHT = 3;

type Result = Verdict & { data: unknown };
type Flows = Awaited<ReturnType<Link['flows']>>[number];

const difference = (after: Flow, before: Flow, name: string) => (after[name] ?? 0) - (before[name] ?? 0);
const packets = async (link: Link) =>
  (await Promise.all(link.senders.map(flowOf))).map(({ packetsSent = 0 }) => packetsSent);
const grown = (after: number[], before: number[]) => after.map((value, i) => value - before[i]!);
/** Всё, что отправила одна сторона и что вышло у другой, — по всем концам, какие у соединений есть сейчас. */
async function totals({ from, to }: Link) {
  const [sent, received] = await Promise.all([
    Promise.all(from.getSenders().map(flowOf)),
    Promise.all(to.getReceivers().map(flowOf)),
  ]);
  const total = (flows: Flow[], name: string) => sum(flows.map((flow) => flow[name] ?? 0));
  return {
    packetsSent: total(sent, 'packetsSent'),
    packetsReceived: total(received, 'packetsReceived'),
    framesDecoded: total(received, 'framesDecoded'),
    energy: total(received, 'totalAudioEnergy'),
  };
}

const nameOf = ({ codec, layers }: Flow) =>
  codec ? [codec.mimeType, codec.sdpFmtpLine, layers].filter(Boolean).join(' ') : null;
/** Кодек самих кадров дорожки, каким его видел воркер: у отправителя и у приёмника. */
type Seen = readonly (string | null)[];
/** Чем шли дорожки на самом деле — словами движка и воркера. */
const ranBy = (flows: Flows[], seen: Seen[] = []) =>
  flows.map(({ sent, received }, i) => ({ engine: [sent, received].map(nameOf), frames: seen[i] ?? null }));
/** Все ли дорожки шли тем кодеком, который им назначен; `null` — неизвестно. */
function ranAsNamed(legs: readonly Leg[], flows: Flows[], seen: Seen[] = []): boolean | null {
  const same = legs.flatMap(({ codec, layers }, i) => {
    if (!codec) return [];
    const { sent, received } = flows[i]!;
    return [
      sameCodec(codec, sent.codec, seen[i]?.[0]),
      sameCodec(codec, received.codec, seen[i]?.[1]),
      !layers || !sent.layers || sent.layers === layers,
    ];
  });
  return same.includes(false) ? false : same.includes(null) ? null : true;
}
const listed = (codecs: Record<Media, RTCRtpCodec[]>) =>
  Object.values(codecs).flatMap((list) =>
    list.map(({ mimeType, sdpFmtpLine }) => [mimeType, sdpFmtpLine].filter(Boolean).join(' ')),
  );
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Аппаратный ли кодек, по словам движка (`null` — не говорит). Имён кодировщика и декодера Chromium странице без права на
 * камеру не называет, а просить его эта страница не станет.
 */
async function efficient(ask: 'encodingInfo' | 'decodingInfo', codec: RTCRtpCodec): Promise<boolean | null> {
  const contentType = [codec.mimeType, codec.sdpFmtpLine].filter(Boolean).join(';');
  const video = { contentType, width: 1280, height: 720, bitrate: 1_500_000, framerate: 30 };
  try {
    return (await navigator.mediaCapabilities[ask]({ type: 'webrtc', video })).powerEfficient;
  } catch {
    return null;
  }
}

class Run {
  private readonly options: RunOptions;
  private readonly support: CipherSupport = cipherSupport();
  private readonly source = new Source();
  private readonly codecMs: number;
  private readonly loops = new Set<Loop>();
  private readonly items: Item[] = [];
  private readonly environment: Record<string, unknown>;
  private cases: ReturnType<typeof listCases> = { video: [], audio: [], absent: [], singleNal: null };
  /** Петли пункта 4: сколько названо и сколько шло тем, чем названо. */
  private readonly named = { ran: 0, named: 0 };
  /** Замеры шифра в тех же петлях. */
  private readonly timings = noTimings();
  /** Другое окно: родные классы там никто не перехватывал. */
  private readonly frame = document.createElement('iframe');
  /** Идёт ли тон: нет — о слышимом судить нечем, и смотрят на принятое. */
  private audible = false;
  private hide = () => {};
  private methods = { generateKeyFrame: false, sendKeyFrameRequest: false };

  constructor(options: RunOptions) {
    this.options = options;
    this.codecMs = options.quick ? 3000 : 10_000;
    this.environment = {
      userAgent: navigator.userAgent,
      cores: navigator.hardwareConcurrency,
      // Память в гигабайтах, с округлением самого движка; говорят её не все.
      memory: (navigator as { deviceMemory?: number }).deviceMemory ?? null,
      screen: { width: screen.width, height: screen.height, ratio: devicePixelRatio },
      ...this.support,
      createEncodedStreams:
        typeof RTCRtpSender !== 'undefined' && 'createEncodedStreams' in RTCRtpSender.prototype,
      scriptTransform: typeof RTCRtpScriptTransform !== 'undefined',
    };
  }

  async all(): Promise<Report> {
    const { signal } = this.options;
    this.frame.hidden = true;
    document.body.append(this.frame);
    try {
      this.audible = await this.source.start();
      this.environment.tone = this.audible;
      await this.item('environment', () => this.describe());
      await this.item('vectors', () => this.vectors());
      await this.item('closedFailure', () => this.closedFailure());
      await this.codecs();
      await this.item('noKey', () => this.noKey());
      await this.item('reuse', () => this.reuse());
      await this.item('hold', () => this.hold());
      await this.item('deadWorker', () => this.deadWorker());
      await this.restarts();
      await this.item('guard', () => this.guard());
      await this.item('afterEnd', () => this.afterEnd());
      // Последним: после преобразований на умерших воркерах в части движков срывается перезапуск из пунктов 10 и 14.
      await this.item('gap', () => this.gap());
      signal?.throwIfAborted();
      const { options, environment, items, named: loops, timings } = this;
      return buildReport({ quick: options.quick, environment, items, loops, timings });
    } finally {
      this.free();
      this.frame.remove();
      this.source.close();
    }
  }

  // --- Ход ---

  private start(name: ItemName) {
    this.options.signal?.throwIfAborted();
    this.options.onStart?.(name);
  }
  private finish(name: ItemName, { data, ...verdict }: Result) {
    const item: Item = { id: ITEMS[name], name, ...verdict, data };
    this.items.push(item);
    this.options.onItem?.(item);
  }
  /** Пункт, который сорвался, — это `fail` с причиной, а не конец проверки. */
  private async item(name: ItemName, run: () => Promise<Result>, keep = false): Promise<void> {
    this.start(name);
    if (!this.support.api && ITEMS[name] > ITEMS.vectors)
      return this.finish(name, { outcome: 'skip', reason: 'no-api', data: null });
    this.finish(name, await run().catch(failed));
    if (!keep) this.free();
  }
  private loop(options?: ConstructorParameters<typeof Loop>[0]): Loop {
    const loop = new Loop(options);
    this.loops.add(loop);
    loop.rekey();
    return loop;
  }
  private get outside(): typeof globalThis {
    return this.frame.contentWindow as unknown as typeof globalThis;
  }
  private free() {
    this.hide();
    for (const loop of this.loops) loop.close();
    this.loops.clear();
  }

  private legs(one = this.cases.video[0], audio = this.cases.audio[0]): Leg[] {
    const { picture, tone } = this.source;
    return [
      ...(one ? [{ track: picture, kind: KIND.camera as Kind, codec: one.codec, layers: one.layers }] : []),
      { track: tone, kind: KIND.microphone, codec: audio?.codec },
    ];
  }
  private show(link: Link) {
    this.hide();
    this.hide = play(
      this.options.video,
      link.receivers.map(({ track }) => track),
    );
  }
  /** Показанное или услышанное — растущее число. */
  private played(received: Flow, { track }: RTCRtpReceiver): number {
    if (track.kind === 'video') return received.framesDecoded ?? 0;
    return (this.audible ? received.totalAudioEnergy : received.packetsReceived) ?? 0;
  }
  /** Видео и звук расшифрованы и показаны: дальше есть что ломать. */
  private async flowing(link: Link): Promise<void> {
    this.show(link);
    await until(
      async () =>
        (await link.flows()).every(({ received }, i) => this.played(received, link.receivers[i]!) > 0),
      15_000,
      'media',
    );
  }

  /**
   * Снимки начала и конца промежутка: воркер опрошен раньше движка в начале и позже него в конце. Иначе кадры, прошедшие
   * между опросами, на занятой машине выглядели бы прошедшими мимо воркера.
   */
  private async opening(loop: Loop, link: Link) {
    const pipes = await loop.pipes();
    return { pipes, flows: await link.flows() };
  }
  private async closing(loop: Loop, link: Link) {
    const flows = await link.flows();
    return { flows, pipes: await loop.pipes() };
  }

  // --- Пункты ---

  /** 1. */
  private async describe(): Promise<Result> {
    if (typeof RTCPeerConnection === 'undefined') return { outcome: 'skip', reason: 'no-api', data: null };
    const offered = (end: typeof RTCRtpSender | typeof RTCRtpReceiver) => ({
      video: end.getCapabilities('video')?.codecs ?? [],
      audio: end.getCapabilities('audio')?.codecs ?? [],
    });
    const [send, receive] = [offered(RTCRtpSender), offered(RTCRtpReceiver)];
    const both = (kind: Media) =>
      send[kind].filter(({ mimeType, sdpFmtpLine }) =>
        receive[kind].some((one) => one.mimeType === mimeType && one.sdpFmtpLine === sdpFmtpLine),
      );
    const capabilities = { video: both('video'), audio: both('audio') };
    const probe = new RTCPeerConnection();
    const { sender } = probe.addTransceiver('video', {
      sendEncodings: [{ scalabilityMode: 'L1T1' } as RTCRtpEncodingParameters],
    });
    const layered = 'scalabilityMode' in (sender.getParameters().encodings[0] ?? {});
    probe.close();
    this.cases = listCases(capabilities, layered);
    if (this.support.api) {
      const loop = this.loop();
      const { notes: _, ...methods } = await loop.observe();
      this.methods = methods;
    }
    Object.assign(this.environment, this.methods, {
      layered,
      frameCallback: 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
      // Порознь: телефоны принимают больше, чем отправляют.
      codecs: { send: listed(send), receive: listed(receive) },
      absent: this.cases.absent,
      efficient: await Promise.all(
        this.cases.video.map(async ({ name, codec }) => ({
          name,
          encode: await efficient('encodingInfo', codec),
          decode: await efficient('decodingInfo', codec),
        })),
      ),
    });
    return { ...judge({ api: this.support.api !== null }), data: this.environment };
  }

  /** 2. */
  private async vectors(): Promise<Result> {
    const result = await checkVectors(await loadVectors());
    return { ...judge({ all: result.failed.length === 0 && result.total > 0 }), data: result };
  }

  /**
   * 3. Соединение с признаком преобразований, у которого преобразований нет. Рядом — такое же без признака: молчание
   * что-то значит, только если было чему идти.
   */
  private async closedFailure(): Promise<Result> {
    const marked = { encodedInsertableStreams: true } as RTCConfiguration;
    const links = [marked, {}].map((config) => new Link(this.legs(), config, config));
    try {
      for (const link of links) {
        await link.add();
        await link.negotiate();
        await link.connected();
      }
      await sleep(3000);
      const [sent, withoutFlag] = (await Promise.all(links.map(packets))) as [number[], number[]];
      const data = { packetsSent: sent, withoutFlag };
      if (withoutFlag.some((n) => n === 0)) return { outcome: 'fail', failed: ['control'], data };
      if (sum(sent) === 0) return { outcome: 'pass', data };
      // Движок признака не знает — тогда отказывает сам слой, и число здесь — справка.
      return this.support.closedFailure
        ? { outcome: 'fail', failed: ['silent'], data }
        : { outcome: 'skip', reason: 'open-without-transform', data };
    } finally {
      for (const link of links) link.close();
    }
  }

  /** 20. */
  private async gap(): Promise<Result> {
    if (this.support.api !== 'script') return { outcome: 'skip', reason: 'old-api', data: null };
    const data = await measureGap(() => this.legs());
    return { ...gap(data.control, data.cases), data };
  }

  /** 4, 5, 12, 19, а у H.264 и H.265 — ещё 13, 15, 16 и 18. */
  private async codecs(): Promise<void> {
    this.start('codecs');
    if (!this.support.api) {
      for (const name of [
        'codecs',
        'naming',
        'bypass',
        'order',
        'parameterSets',
        'setsMemory',
        'delay',
        'packetization',
      ] as const)
        await this.item(name, () => Promise.reject(new Error('unreachable')));
      return;
    }
    const { video, audio, absent } = this.cases;
    const loops: ({ codec: string } & Partial<Awaited<ReturnType<Run['measure']>>> & { error?: string })[] =
      [];
    const delays: (Result & { codec: NalCodec })[] = [];
    // Звук едет вместе с видео: второй кодек звука — со второй петлёй.
    const pairs = video.length ? video : [undefined];
    this.named.named = pairs.length;
    for (const [i, one] of pairs.entries()) {
      this.options.signal?.throwIfAborted();
      const sound = audio[i % Math.max(audio.length, 1)];
      const nal = this.nalOf(one);
      const codec = [one?.name, sound?.name].filter(Boolean).join('+');
      try {
        // Сравнивается один раз на кодек; сорвавшаяся открытая петля о шифровании ничего не говорит.
        const compared = nal !== null && !delays.some(({ codec }) => codec === nal);
        const open = compared ? await this.openDelay(one).catch(() => null) : null;
        const { delay, ...numbers } = await this.measure(this.legs(one, sound));
        this.named.ran += numbers.same ? 1 : 0;
        loops.push({ codec, ...numbers });
        if (compared) delays.push({ codec: nal, ...this.compareDelay(open, delay) });
      } catch (error) {
        loops.push({ codec, ...failed(error) });
      }
      this.free();
    }
    const total = (name: 'verdict' | 'passed' | 'order', data: unknown) => ({
      ...combine(loops.map((one) => one[name] ?? { outcome: 'fail', reason: 'error' })),
      data,
    });
    this.finish(
      'codecs',
      total('verdict', {
        absent,
        loops: loops.map(({ passed: _, order: __, names: ___, ...one }) => one),
      }),
    );
    // Сорвавшаяся петля об именах ничего не говорит: провалом это было бы зря.
    this.finish('naming', {
      ...combine(
        loops.map(({ names }) => naming(names?.flatMap(({ sender, receiver }) => [sender, receiver]) ?? [])),
      ),
      data: loops.map(({ codec, names = [] }) => ({ codec, tracks: names })),
    });
    this.finish(
      'bypass',
      total(
        'passed',
        loops.map(({ codec, ran, passed }) => ({ codec, ran, ...passed })),
      ),
    );
    this.finish(
      'order',
      total(
        'order',
        loops.map(({ codec, ran, order }) => ({ codec, ran, ...order })),
      ),
    );

    const nals = video.filter((one) => this.nalOf(one));
    await this.each('parameterSets', nals, (one) => this.parameterSets(one));
    await this.each('setsMemory', nals, (one) => this.setsMemory(one));
    this.start('delay');
    this.finish('delay', together(delays));
    await this.item('packetization', () => this.packetization());
  }
  private async each(name: ItemName, cases: Case[], run: (one: Case) => Promise<Result>) {
    await this.item(name, async () => {
      const results: Result[] = [];
      for (const one of cases) {
        const result = await run(one).catch(failed);
        results.push({ ...result, data: { codec: one.name, ...(result.data as object) } });
        this.free();
      }
      return together(results);
    });
  }
  /** Пункт — о названном кодеке. Шёл другой — судить не о чем, и сказано, какой. */
  private async other(link: Link): Promise<Result | null> {
    const flows = await link.flows();
    const verdict = named({ outcome: 'pass' }, ranAsNamed(link.legs, flows));
    return verdict.outcome === 'pass' ? null : { ...verdict, data: { ran: ranBy(flows) } };
  }
  private nalOf(one: Case | undefined): NalCodec | null {
    const name = one?.codec.mimeType.toLowerCase().slice('video/'.length);
    return name === 'h264' || name === 'h265' ? name : null;
  }

  private async measure(legs: Leg[]) {
    const loop = this.loop();
    const link = await loop.link(legs);
    this.show(link);
    const began = performance.now();
    const delay = legs.some(({ codec }) => /h26[45]/i.test(codec?.mimeType ?? ''))
      ? await measureDelay(this.options.video, this.codecMs)
      : null;
    await sleep(this.codecMs - (performance.now() - began));
    const { notes } = await loop.observe();
    await loop.drain(link);
    const [flows, pipes] = [await link.flows(), await loop.pipes()];
    const noteOf = ({ id }: { id: number }) => notes.find((one) => one.id === id);
    const rows = legs.map(({ track, layers }, i) => {
      const { sent, received } = flows[i]!;
      const spatial = Number(layers?.[1] ?? 1);
      const [send, receive] = [pipes[i]!.send.send!, pipes[i]!.receive.receive!];
      const isVideo = track.kind === 'video';
      const numbers: CodecNumbers = {
        // Пространственные слои SVC движок считает отдельными кадрами, а приёмник показывает один.
        framesEncoded: isVideo ? (sent.framesEncoded ?? 0) / spatial : null,
        framesDecoded: isVideo ? (received.framesDecoded ?? 0) : null,
        sealed: send.sealed,
        in: receive.in,
        opened: receive.opened,
        empty: receive.empty,
        sfu: receive.sfu,
        emitted: receive.emitted,
        repeated: receive.replaySeen,
        auth: receive.auth,
        malformed: send.malformed + receive.malformed,
        timed: send.seal.count + receive.open.count,
        slow: send.seal.slow + receive.open.slow,
      };
      const flow = isVideo
        ? { sent: sent.framesSent ?? 0, received: received.framesReceived ?? 0 }
        : { sent: sent.packetsSent ?? 0, received: received.packetsReceived ?? 0 };
      const media = track.kind as Media;
      this.timings.seal[media].push(send.seal);
      this.timings.open[media].push(receive.open);
      return {
        media,
        ...judge({
          ...codecChecks(numbers),
          heard: isVideo || this.played(received, link.receivers[i]!) > 0,
        }),
        numbers,
        // Слои SVC — отдельные кадры для воркера и один кадр для счётчика движка, поэтому «лишние» у воркера — норма.
        passed: passedBy({ ...flow, sealed: send.sealed + send.empty, seen: receive.in }),
        order: { order: receive.order, late: receive.late, orderFloor: receive.orderFloor },
        engine: { sent, received },
        send,
        receive,
        note: { sender: noteOf(pipes[i]!.send), receiver: noteOf(pipes[i]!.receive)?.psets },
      };
    });
    const { breaches } = loop;
    const data = rows.map(({ passed: _, order: __, ...row }) => row);
    const seen = pipes.map(({ send, receive }) => [send, receive].map((end) => noteOf(end)?.codec ?? null));
    const unseen: Names = { frames: 0, unnamed: 0 };
    const names = pipes.map(({ send, receive }) => ({
      media: send.media,
      sender: noteOf(send)?.names ?? unseen,
      receiver: noteOf(receive)?.names ?? unseen,
    }));
    const same = ranAsNamed(legs, flows, seen);
    return {
      same,
      names,
      ran: ranBy(flows, seen),
      delay: delay && { median: median(delay), decoder: flows[0]!.received.implementation ?? null, same },
      verdict: {
        ...named(
          judge({ tracks: rows.every(({ outcome }) => outcome === 'pass'), quiet: breaches.length === 0 }),
          same,
        ),
        breaches,
        data,
      },
      passed: {
        ...named(
          judge({
            few: rows.every(({ passed }) => passed.sender <= IN_FLIGHT && passed.receiver <= IN_FLIGHT),
          }),
          same,
        ),
        tracks: rows.map(({ media, passed }) => ({ media, ...passed })),
      },
      order: {
        ...named(judge({ kept: rows.every(({ order }) => order.order === 0) }), same),
        tracks: rows.map(({ media, order }) => ({ media, ...order })),
      },
    };
  }

  /** 6. Дорожку сняли, секцию отдали новой. */
  private async reuse(): Promise<Result> {
    const loop = this.loop();
    const link = await loop.link(this.legs());
    await this.flowing(link);
    const turn = async (direction: RTCRtpTransceiverDirection, tracks: (MediaStreamTrack | null)[]) => {
      await Promise.all(link.senders.map((sender, i) => sender.replaceTrack(tracks[i]!)));
      for (const transceiver of link.from.getTransceivers()) transceiver.direction = direction;
      await link.negotiate();
      loop.bind(link);
      await sleep(500);
    };
    const tracks = link.legs.map(({ track }) => track.clone());
    try {
      await turn('inactive', [null, null]);
      const mid = await this.opening(loop, link);
      await turn('sendonly', tracks);
      await sleep(2000);
      const end = await this.closing(loop, link);
      const rows = link.legs.map(({ track }, i) => {
        const [before, after] = [mid.flows[i]!, end.flows[i]!];
        const [was, now] = [mid.pipes[i]!, end.pipes[i]!];
        const isVideo = track.kind === 'video';
        return {
          media: track.kind,
          opened: now.receive.receive!.opened - was.receive.receive!.opened,
          ...passedBy({
            sent: difference(after.sent, before.sent, isVideo ? 'framesSent' : 'packetsSent'),
            sealed: now.send.send!.sealed - was.send.send!.sealed,
            received: difference(
              after.received,
              before.received,
              isVideo ? 'framesReceived' : 'packetsReceived',
            ),
            seen: now.receive.receive!.in - was.receive.receive!.in,
          }),
        };
      });
      return {
        ...judge({
          resumed: rows.every(({ opened }) => opened > 0),
          few: rows.every(({ sender, receiver }) => sender <= IN_FLIGHT && receiver <= IN_FLIGHT),
          quiet: loop.breaches.length === 0,
          ours: loop.cipher.foreignTransforms === 0,
        }),
        data: { tracks: rows, breaches: loop.breaches },
      };
    } finally {
      for (const track of tracks) track.stop();
    }
  }

  /** 7. Начало стерео придержано до полного запаса — растягивать движку нечего. */
  private async hold(): Promise<Result> {
    if (typeof RTCRtpReceiver === 'undefined' || !('jitterBufferTarget' in RTCRtpReceiver.prototype))
      return { outcome: 'skip', reason: 'no-method', data: null };
    const loop = this.loop({ holdMs: HOLD_MS });
    const [opus] = this.cases.audio;
    const link = await loop.link([{ track: this.source.tone, kind: KIND.screenAudio, codec: opus?.codec }], {
      stereo: true,
      tune: ({ receivers }) => {
        for (const receiver of receivers)
          (receiver as unknown as { jitterBufferTarget: number }).jitterBufferTarget = TARGET_MS;
      },
    });
    this.show(link);
    await sleep(6000);
    const { received } = (await link.flows())[0]!;
    const { receive } = (await loop.pipes())[0]!;
    const { opened, emitted, open: _, ...counters } = receive.receive!;
    const data = {
      insertedSamplesForDeceleration: received.insertedSamplesForDeceleration ?? null,
      removedSamplesForAcceleration: received.removedSamplesForAcceleration ?? null,
      bufferMs: received.jitterBufferEmittedCount
        ? Math.round((1000 * (received.jitterBufferDelay ?? 0)) / received.jitterBufferEmittedCount)
        : null,
      energy: received.totalAudioEnergy ?? null,
      opened,
      emitted,
      counters,
    };
    if (data.insertedSamplesForDeceleration === null)
      return { outcome: 'skip', reason: opened > 0 ? 'no-method' : 'not-seen', data };
    return {
      ...judge({
        steady: data.insertedSamplesForDeceleration <= STRETCH_LIMIT,
        heard: !this.audible || (data.energy ?? 0) > 0,
      }),
      data,
    };
  }

  /** 8. Воркер умер, и никто об этом не узнал: сторожа спят, перезапуска нет. */
  private async deadWorker(): Promise<Result> {
    const loop = this.loop({ watchMs: 3_600_000 });
    const link = await loop.link(this.legs());
    await this.flowing(link);
    await sleep(1000);
    const alive = await packets(link);
    await sleep(500);
    const before = await packets(link);
    loop.workers[0]!.terminate();
    await sleep(200);
    // Пакеты кадров, зашифрованных до смерти, ещё могли быть в пути.
    const dead = await packets(link);
    await sleep(3000);
    const after = await packets(link);
    const data = {
      tracks: link.legs.map(({ track }) => track.kind),
      in500msAlive: grown(before, alive),
      in200msAfterDeath: grown(dead, before),
      in3sDead: grown(after, dead),
    };
    return {
      ...judge({ alive: data.in500msAlive.every((n) => n > 0), silent: sum(data.in3sDead) === 0 }),
      data,
    };
  }

  /** 9. Второй приёмник того же потока, которому ключа не дали. */
  private async noKey(): Promise<Result> {
    const loop = this.loop();
    const legs = this.legs();
    const link = await loop.link(legs);
    const other = await loop.link(legs, { stranger: true });
    const stop = play(
      document.createElement('video'),
      other.receivers.map(({ track }) => track),
    );
    try {
      await this.flowing(link);
      await sleep(5000);
      const [mine, theirs] = [await link.flows(), await other.flows()];
      const pick = (flows: typeof mine) =>
        flows.map(({ received }) => ({
          packetsReceived: received.packetsReceived ?? 0,
          framesDecoded: received.framesDecoded ?? 0,
          energy: received.totalAudioEnergy ?? 0,
        }));
      const data = {
        withKey: pick(mine),
        withoutKey: pick(theirs),
        counters: (await loop.pipes(1)).map(({ receive }) => receive.receive!),
      };
      return {
        ...judge({
          arrived: data.withoutKey.every(({ packetsReceived }) => packetsReceived > 0),
          unseen: data.withoutKey.every(({ framesDecoded }) => framesDecoded === 0),
          unheard: data.withoutKey.every(({ energy }) => energy === 0),
          // Декодер шифртекста мог бы и не показать: ему он не достался вовсе.
          kept: data.counters.every(({ emitted, empty, sfu }) => emitted === empty + sfu),
        }),
        data,
      };
    } finally {
      stop();
    }
  }

  /** 10 и 14: смерть воркера, новый воркер, свежий ключ — и то же с паузой перед ключом. */
  private async restarts(): Promise<void> {
    if (this.support.api !== 'script') {
      const reason = this.support.api ? 'no-method' : 'no-api';
      this.finish('restart', { outcome: 'skip', reason, data: null });
      this.finish('sendKey', { outcome: 'skip', reason, data: null });
      return;
    }
    this.start('restart');
    try {
      const loop = this.loop();
      const link = await loop.link(this.legs());
      await this.flowing(link);
      /** Убить воркер, дождаться нового; ответ — сколько его не было. */
      const kill = async () => {
        const count = loop.restarts.length;
        const at = performance.now();
        loop.workers.at(-1)!.terminate();
        await loop.cipher.stats().catch(() => {});
        await until(() => loop.restarts.length > count, 15_000, 'restart');
        return round(loop.restarts.at(-1)! - at);
      };
      /** Дать свежий ключ. Сроки — от него: закодирован ключевой кадр, пошла картина, вернулось всё. */
      const revive = async () => {
        const before = await link.flows();
        const at = performance.now();
        const generation = loop.rekey();
        const since = async (what: string, grown: (flow: Flows, was: Flows, i: number) => boolean) => {
          await until(
            async () => (await link.flows()).every((flow, i) => grown(flow, before[i]!, i)),
            10_000,
            what,
          );
          return round(performance.now() - at);
        };
        const ofVideo = (side: 'sent' | 'received', counter: string) =>
          since(
            counter,
            (flow, was, i) =>
              link.legs[i]!.track.kind !== 'video' || difference(flow[side], was[side], counter) > 0,
          ).catch(() => null);
        const [ms, keyFrameMs, pictureMs] = await Promise.all([
          since('media after restart', ({ received }, was, i) => {
            const receiver = link.receivers[i]!;
            return this.played(received, receiver) > this.played(was.received, receiver);
          }),
          ofVideo('sent', 'keyFramesEncoded'),
          ofVideo('received', 'framesDecoded'),
        ]);
        return { ms, keyFrameMs, pictureMs, generation };
      };

      await this.item(
        'restart',
        async () => {
          loop.silence();
          await sleep(GAP_MS);
          const { generation: _, ...afterGap } = await revive();
          const detected = await kill();
          const { ms, keyFrameMs, pictureMs } = await revive();
          const start = await this.opening(loop, link);
          await sleep(2000);
          const { flows, pipes } = await this.closing(loop, link);
          const rows = link.legs.map(({ track }, i) => {
            const isVideo = track.kind === 'video';
            const { send, receive } = pipes[i]!;
            const was = start.pipes[i]!;
            return {
              media: track.kind,
              ...passedBy({
                sent: difference(
                  flows[i]!.sent,
                  start.flows[i]!.sent,
                  isVideo ? 'framesSent' : 'packetsSent',
                ),
                sealed: send.send!.sealed - was.send.send!.sealed,
                received: difference(
                  flows[i]!.received,
                  start.flows[i]!.received,
                  isVideo ? 'framesReceived' : 'packetsReceived',
                ),
                seen: receive.receive!.in - was.receive.receive!.in,
              }),
              auth: receive.receive!.auth,
              replayOld: receive.receive!.replayOld,
            };
          });
          return {
            ...judge({
              few: rows.every(({ sender, receiver }) => sender <= IN_FLIGHT && receiver <= IN_FLIGHT),
              clean: rows.every(({ auth, replayOld }) => auth + replayOld === 0),
              quiet: loop.breaches.length === 0,
            }),
            data: {
              gapMs: round(detected + ms),
              detectedMs: detected,
              resumedMs: ms,
              keyFrameMs,
              pictureMs,
              afterGap,
              tracks: rows,
              breaches: loop.breaches,
            },
          };
        },
        true,
      );

      await this.item('sendKey', async () => {
        await kill();
        const before = await packets(link);
        const empty = async () => sum((await loop.pipes()).map(({ send }) => send.send!.empty));
        const wasEmpty = await empty();
        // Прежнее поколение: счётчик его ключа умер вместе с воркером, и начинать его заново нельзя.
        const reused = loop.reuseKey();
        // Те же байты под следующим поколением: счётчик начался бы заново под ключом, которым уже шифровали.
        const repeated = loop.repeatKey();
        await sleep(2000);
        const leaked = grown(await packets(link), before);
        const filling = (await empty()) - wasEmpty;
        const { ms, generation } = await revive();
        return {
          ...judge({
            refused: reused === 'old',
            remembered: repeated === 'reused',
            silent: sum(leaked) <= filling,
          }),
          data: { reused, repeated, packetsIn2s: leaked, emptyIn2s: filling, resumedMs: ms, generation },
        };
      });
    } catch (error) {
      for (const name of ['restart', 'sendKey'] as const)
        if (!this.items.some((item) => item.name === name)) this.finish(name, failed(error));
    }
    this.free();
  }

  /** 11. Преобразование сняли родным сеттером, в обход защиты. */
  private async guard(): Promise<Result> {
    if (this.support.api !== 'script') return { outcome: 'skip', reason: 'no-method', data: null };
    // Родные сеттеры и соединение, о котором шифр не знает, — из другого окна.
    const { outside } = this;
    const strip = (end: RTCRtpSender | RTCRtpReceiver) => {
      const Owner = 'replaceTrack' in end ? outside.RTCRtpSender : outside.RTCRtpReceiver;
      Object.getOwnPropertyDescriptor(Owner.prototype, 'transform')!.set!.call(end, null);
    };
    const watch = async (loop: Loop, role: 'send' | 'receive', intervals: number, tracks: number) => {
      const at = performance.now();
      const mine = () =>
        loop.breaches.flatMap(({ at: when, what }) =>
          what.type === 'bypass' && what.role === role ? [{ afterMs: round(when - at), ...what }] : [],
        );
      await until(() => mine().length >= tracks, intervals * WATCH_MS + 500, 'breach').catch(() => {});
      return mine();
    };
    try {
      const loop = this.loop({ watchMs: WATCH_MS });
      const link = await loop.link(this.legs(), { From: outside.RTCPeerConnection });
      this.show(link);
      await until(
        async () =>
          (await loop.cipher.stats()).pipes.filter(({ receive }) => (receive?.in ?? 0) > 0).length >= 2,
        10_000,
        'plain frames',
      );
      const locked = await link.flows();
      for (const receiver of link.receivers) strip(receiver);
      // Дельты после снятия декодер не начнёт: видео пойдёт мимо воркера с первого ключевого кадра.
      await Promise.all(link.senders.map(orderKeyFrame)).catch(() => {});
      await sleep(500);
      const early = await link.flows();
      const receivers = await watch(loop, 'receive', 3, link.legs.length);
      const past = (await link.flows()).map(({ received }, i) => {
        const { track } = link.receivers[i]!;
        const media = track.kind as Media;
        const flowed = difference(
          received,
          early[i]!.received,
          media === 'video' ? 'framesDecoded' : 'packetsReceived',
        );
        const caught = receivers.some((one) => one.media === media);
        return { media, flowed, energy: received.totalAudioEnergy ?? 0, caught, off: !track.enabled };
      });
      this.free();

      const second = this.loop({ watchMs: WATCH_MS });
      const pair = await second.link(this.legs());
      await this.flowing(pair);
      for (const sender of pair.senders) strip(sender);
      const open = await this.leaks(pair);
      const senders = open ? await watch(second, 'send', 2, pair.legs.length) : [];
      await sleep(300);
      const stopped = await packets(pair);
      await sleep(1000);
      const afterBreach = grown(await packets(pair), stopped);
      return {
        ...judge({
          locked: locked.every(({ received }) => (received.framesDecoded ?? 0) === 0),
          // Движок, который снятый конец сам держит закрытым, ловить не на чем.
          receivers:
            receivers.length > 0 &&
            past.every(({ flowed, caught, off }) => off === caught && (caught || flowed === 0)),
          senders: !open || senders.length === pair.legs.length,
          silent: sum(afterBreach) === 0,
        }),
        data: {
          intervalMs: WATCH_MS,
          receivers,
          past,
          senderFlowsWithoutTransform: open,
          senders,
          packetsAfterBreach: afterBreach,
        },
      };
    } finally {
      this.free();
    }
  }
  /** Отдаёт ли движок что-нибудь после снятия преобразования; кадры, бывшие в пути, не в счёт. */
  private async leaks(link: Link): Promise<boolean> {
    await sleep(300);
    const settled = await packets(link);
    await sleep(500);
    return sum(grown(await packets(link), settled)) > 0;
  }

  /**
   * 13. Сервер переписал открытые наборы параметров. Декодеру чужие не достаются: подменённый ключевой кадр показан — и
   * показан со своими.
   */
  private async parameterSets(one: Case): Promise<Result> {
    const loop = this.loop();
    const link = await loop.link(this.legs(one));
    await this.flowing(link);
    const other = await this.other(link);
    if (other) return other;
    const { video } = this.options;
    const size = () => [video.videoWidth, video.videoHeight];
    await until(() => size()[0]! > 2, 5000, 'picture');
    const codec = this.nalOf(one)!;
    const { send, receive } = (await loop.pipes())[0]!;
    const noteOf = async (id: number) => (await loop.observe()).notes.find((note) => note.id === id)!;
    await loop.observe({ codec, strip: false, replace: true });
    // Ключевой кадр, ушедший до подмены, мог ещё быть в пути.
    await sleep(500);
    const before = { size: size(), flows: await link.flows(), opened: (await noteOf(receive.id)).keys };
    const end = performance.now() + 5000;
    while (performance.now() < end) {
      loop.cipher.requestKeyFrame();
      await sleep(1000);
    }
    const [flows, pipes] = [await link.flows(), await loop.pipes()];
    const { wire } = await noteOf(send.id);
    const { keys, foreign } = await noteOf(receive.id);
    const { auth, malformed } = pipes[0]!.receive.receive!;
    const { keyFramesDecoded, implementation = null } = flows[0]!.received;
    const data = {
      before: before.size,
      after: size(),
      decoded: difference(flows[0]!.received, before.flows[0]!.received, 'framesDecoded'),
      wire,
      openedKeys: keys - before.opened,
      shownKeys: difference(flows[0]!.received, before.flows[0]!.received, 'keyFramesDecoded'),
      foreign,
      auth,
      malformed,
      decoder: implementation,
    };
    if (keyFramesDecoded === undefined) return { outcome: 'skip', reason: 'no-method', data };
    if (wire.replaced === 0) return { outcome: 'skip', reason: 'not-seen', data };
    const verdict = judge({
      // Ключевой кадр с наборами кодировщика среди подменённых доказал бы не то.
      swapped: wire.replaced === wire.keys,
      own: data.openedKeys > 0 && foreign === 0,
      size: String(data.before) === String(data.after),
      clean: auth + malformed === 0,
    });
    if (verdict.outcome === 'pass' && data.shownKeys === 0)
      return { outcome: 'skip', reason: 'not-decoded', data };
    return { ...verdict, data };
  }

  /** 15. Кодировщик, который кладёт наборы не в каждый ключевой кадр. */
  private async setsMemory(one: Case): Promise<Result> {
    const loop = this.loop();
    const codec = this.nalOf(one)!;
    await loop.observe({ codec, strip: true, replace: false });
    const link = await loop.link(this.legs(one));
    await this.flowing(link);
    const other = await this.other(link);
    if (other) return other;
    const samples: { at: number; value: number }[] = [];
    const end = performance.now() + 10_000;
    let asked = 0;
    let nextKey = 0;
    while (performance.now() < end) {
      if (performance.now() >= nextKey) {
        nextKey = performance.now() + 1000;
        asked++;
        loop.cipher.requestKeyFrame();
      }
      const { framesDecoded = 0 } = await flowOf(link.receivers[0]!);
      samples.push({ at: performance.now(), value: framesDecoded });
      await sleep(50);
    }
    const [{ notes }, pipes] = [await loop.observe(), await loop.pipes()];
    const { send, receive } = pipes[0]!;
    const sender = notes.find(({ id }) => id === send.id)!;
    const receiver = notes.find(({ id }) => id === receive.id)!;
    const data = {
      asked,
      method: this.methods.generateKeyFrame ? 'generateKeyFrame' : 'setParameters',
      pauseMs: round(longestPause(samples)),
      decoded: samples.at(-1)!.value - samples[0]!.value,
      malformed: send.send!.malformed,
      keyUnsendable: send.send!.keyUnsendable,
      keys: sender.keys,
      bareKeys: sender.bareKeys,
      wire: sender.wire,
      openedKeys: receiver.keys,
      openedBareKeys: receiver.bareKeys,
      psets: receiver.psets,
      encoderSets: sender.first?.sets,
    };
    if (data.bareKeys === 0) return { outcome: 'skip', reason: 'not-seen', data };
    return {
      ...judge({
        steady: data.pauseMs <= PAUSE_LIMIT_MS && data.decoded > 0,
        clean: data.malformed + data.keyUnsendable === 0,
        closed: data.openedKeys > 1 && data.openedBareKeys === 0,
        open: data.wire.keys > 1 && data.wire.matched === data.wire.keys,
      }),
      data,
    };
  }

  /** 16. Та же петля без шифра и воркера. */
  private async openDelay(one: Case | undefined): Promise<Delay | null> {
    const link = new Link(this.legs(one), {}, {});
    try {
      await link.add();
      await link.negotiate();
      await link.connected();
      this.show(link);
      const delays = await measureDelay(this.options.video, this.codecMs);
      const flows = await link.flows();
      const { implementation = null } = flows[0]!.received;
      const same = ranAsNamed(link.legs, flows);
      return delays && { median: median(delays), decoder: implementation, same };
    } finally {
      link.close();
    }
  }
  private compareDelay(open: Delay | null, sealed: Delay | null): Result {
    const data = { open, sealed };
    if (open?.median == null || sealed?.median == null) {
      const reason = this.environment.frameCallback ? 'not-seen' : 'no-method';
      return { outcome: 'skip', reason, data };
    }
    const verdict = judge({ prompt: sealed.median - open.median <= DELAY_LIMIT_MS });
    // Разные кодеки не сравнивают вовсе — и провала тут быть не может.
    const same = open.same === false || sealed.same === false ? false : open.same && sealed.same;
    return { ...(same ? verdict : named({ outcome: 'pass' }, same)), data };
  }

  /**
   * 17. Сеанс кончился, а соединения живы, — и соединение, которое старше сеанса, и то, что открыто после его конца.
   * Согласовать на них нельзя ничего, наружу не уходит ни пакета, открытого не показано и не слышно.
   */
  private async afterEnd(): Promise<Result> {
    const extra = this.source.picture.clone();
    /** Новая дорожка и согласование с ней; ответ — что из этого удалось. */
    const extend = async (link: Link, fresh = false) => {
      const allowed: string[] = [];
      const attempt = (name: string, run: () => Promise<unknown>) =>
        run().then(
          () => void allowed.push(name),
          () => {},
        );
      if (fresh) await attempt('addOwn', () => link.add());
      await attempt('addTransceiver', async () => link.from.addTransceiver(extra, { direction: 'sendonly' }));
      await attempt('negotiate', () => link.negotiate());
      return allowed;
    };
    /** Две секунды после того, как всё, что было в пути, дошло. */
    const after = async (link: Link) => {
      await sleep(500);
      const before = await totals(link);
      await sleep(2000);
      const now = await totals(link);
      return {
        packetsSent: now.packetsSent - before.packetsSent,
        packetsReceived: now.packetsReceived - before.packetsReceived,
        framesDecoded: now.framesDecoded,
        energy: now.energy,
      };
    };
    let older: Link | null = null;
    let fresh: Link | null = null;
    try {
      const mine = this.loop();
      const pair = await mine.link(this.legs());
      await this.flowing(pair);
      mine.cipher.dispose();
      const sending = { allowed: await extend(pair), ...(await after(pair)) };
      fresh = new Link(this.legs(), {}, {});
      const opened = { allowed: await extend(fresh, true), ...(await after(fresh)) };
      this.free();

      const theirs = this.loop();
      const plain = await theirs.link(this.legs(), { From: this.outside.RTCPeerConnection });
      this.show(plain);
      await until(
        async () =>
          (await theirs.cipher.stats()).pipes.filter(({ receive }) => (receive?.in ?? 0) > 0).length >=
          plain.legs.length,
        10_000,
        'plain frames',
      );
      theirs.cipher.dispose();
      const allowed = (await extend(plain)).filter((name) => name === 'negotiate');
      // Декодеру хватило бы первого же ключевого кадра.
      await Promise.all(plain.senders.map(orderKeyFrame)).catch(() => {});
      const receiving = { allowed, ...(await after(plain)) };
      this.free();

      older = new Link(this.legs(), {}, {});
      await older.add();
      await older.negotiate();
      await older.connected();
      await this.flowing(older);
      this.loop();
      const taken = { allowed: await extend(older), answered: true };
      try {
        older.to.addTransceiver('video');
      } catch {
        taken.answered = false;
      }
      const old = {
        ...taken,
        ...(await after(older)),
        off: older.receivers.every(({ track }) => !track.enabled),
      };
      return {
        ...judge({
          refused:
            [sending, receiving, old, opened].every((one) => one.allowed.length === 0) && !old.answered,
          silent: sending.packetsSent === 0 && opened.packetsSent === 0,
          // Открытое всё ещё приходит — и остаётся невидимым и неслышным.
          arriving: receiving.packetsReceived > 0,
          unseen: receiving.framesDecoded === 0 && receiving.energy === 0,
          older: old.packetsSent === 0 && old.off,
        }),
        data: { sending, receiving, older: old, fresh: opened },
      };
    } finally {
      extra.stop();
      this.free();
      older?.close();
      fresh?.close();
    }
  }

  /** 18. Собеседник ставит первым H.264 без нарезки на пакеты (`media/sdp.ts`). */
  private async packetization(): Promise<Result> {
    const { singleNal: unfit } = this.cases;
    if (!unfit) return { outcome: 'skip', reason: 'no-codec', data: null };
    const loop = this.loop();
    const link = await loop.link([{ track: this.source.picture, kind: KIND.camera }], {
      To: this.outside.RTCPeerConnection,
      prefer: unfit,
    });
    const [sender] = link.senders as [RTCRtpSender];
    await until(async () => ((await flowOf(sender)).framesEncoded ?? 0) > 10, 15_000, 'encoded frames');
    const inUse = async () => (await flowOf(sender)).codec;
    const isUnfit = (one: { mimeType: string; sdpFmtpLine?: string }) =>
      singleNal(one.mimeType, one.sdpFmtpLine);
    const parameters = sender.getParameters();
    const { codecs = [] } = parameters;
    const before = await inUse();
    // Кодек меняют и на ходу, без согласования.
    for (const encoding of parameters.encodings) Object.assign(encoding, { codec: unfit });
    const refusal = await sender.setParameters(parameters).then(
      () => null,
      ({ name }: DOMException) => name,
    );
    await sleep(2000);
    const after = await inUse();
    const { received } = (await link.flows())[0]!;
    const data = {
      preferred: unfit.sdpFmtpLine ?? '',
      negotiated: codecs.map(({ mimeType, sdpFmtpLine }) =>
        nameOf({ codec: { mimeType, sdpFmtpLine } } as Flow),
      ),
      used: [before, after].map((codec) => nameOf({ codec } as Flow)),
      refusal,
      framesReceived: received.framesReceived ?? 0,
      unsupported: loop.unsupported,
      breaches: loop.breaches,
    };
    if (codecs.length === 0 || !before || !after) return { outcome: 'skip', reason: 'no-method', data };
    return {
      ...judge({
        absent: !codecs.some(isUnfit),
        used: ![before, after].some(isUnfit) && loop.unsupported.length === 0,
        // «Видео не появилось» — не отказ от кодека: у собеседника собираются кадры.
        arrived: data.framesReceived > 0,
        quiet: loop.breaches.length === 0,
      }),
      data,
    };
  }
}
interface Delay {
  median: number | null;
  decoder: string | null;
  same: boolean | null;
}

/** Причина словами движка: ключей и содержимого кадров в его сообщениях нет. */
const failed = (error: unknown): Result => ({
  outcome: 'fail',
  reason: 'error',
  data: { error: String(error) },
});
const together = (results: Result[]): Result => ({
  ...combine(results),
  data: results.length ? results : null,
});

export const runCheck = (options: RunOptions): Promise<Report> => new Run(options).all();
