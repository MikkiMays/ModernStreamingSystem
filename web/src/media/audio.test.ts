import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  audioCapture,
  audioProcessing,
  CordAudioProcessor,
  microphoneOptions,
  needsAudioProcessor,
  suppressionHere,
} from './audio';
import { forgetRatesForTests } from './audio-context';
import type { AudioProcessorOptions } from 'livekit-client';

/** Достаточно того, что читает обработчик: узлы ему нужны только чтобы их соединить. */
function stubAudio() {
  const created: {
    sampleRate: number;
    gains: { channelCount: number; channelCountMode: string; channelInterpretation: string }[];
    destinations: { channelCount: number; channelCountMode: string }[];
  }[] = [];
  const node = () => ({
    connect: vi.fn((next: unknown) => next),
    disconnect: vi.fn(),
    channelCount: 2,
    channelCountMode: 'max',
    channelInterpretation: 'speakers',
  });
  class Fake {
    state = 'running';
    sampleRate: number;
    constructor(options?: { sampleRate?: number }) {
      this.sampleRate = options?.sampleRate ?? 48000;
      created.push(this);
    }
    createMediaStreamSource = vi.fn(node);
    gains: { channelCount: number; channelCountMode: string; channelInterpretation: string }[] = [];
    createGain = vi.fn(() => {
      const gain = { ...node(), gain: { value: 1 } };
      this.gains.push(gain);
      return gain;
    });
    destinations: { channelCount: number; channelCountMode: string }[] = [];
    createMediaStreamDestination = vi.fn(() => {
      const destination = {
        ...node(),
        channelCountMode: 'explicit',
        stream: { getAudioTracks: () => [{ id: 'processed' }], getTracks: () => [] },
      };
      this.destinations.push(destination);
      return destination;
    });
    resume = vi.fn(async () => {});
    close = vi.fn(async () => {
      this.state = 'closed';
    });
  }
  vi.stubGlobal('AudioContext', Fake);
  vi.stubGlobal('MediaStream', class {});
  return { created, Fake };
}
afterEach(() => vi.unstubAllGlobals());

const options = (audioContext?: unknown) =>
  ({ track: { id: 'mic' }, kind: 'audio', audioContext }) as unknown as AudioProcessorOptions;

it('переживает перезапуск без контекста: смена микрофона его не приносит', async () => {
  const { created, Fake } = stubAudio();
  const room = new Fake() as unknown as AudioContext;
  const processor = new CordAudioProcessor({
    suppression: 'off',
    echoCancellation: true,
    autoGainControl: false,
    gain: 1.4,
  });
  await processor.init(options(room));
  expect(created).toHaveLength(1);
  // Ровно то, что делает LiveKit в `LocalTrack.restart`: контекст он не передаёт.
  await expect(processor.restart(options(undefined))).resolves.toBeUndefined();
  expect(processor.processedTrack).toBeDefined();
  // Контекст комнаты остался годным, значит своего заводить не пришлось.
  expect(created).toHaveLength(1);
});

it('заводит свой контекст, когда комната работает не на 48 кГц', async () => {
  const { created, Fake } = stubAudio();
  const room = new Fake({ sampleRate: 44100 }) as unknown as AudioContext;
  const processor = new CordAudioProcessor({
    suppression: 'off',
    echoCancellation: true,
    autoGainControl: false,
    gain: 1,
  });
  await processor.init(options(room));
  expect(created).toHaveLength(2);
  expect(created[1]!.sampleRate).toBe(48000);
  await processor.destroy();
});

it('без контекста вовсе работает на своём', async () => {
  const { created } = stubAudio();
  const processor = new CordAudioProcessor({
    suppression: 'off',
    echoCancellation: true,
    autoGainControl: false,
    gain: 1,
  });
  await expect(processor.init(options(undefined))).resolves.toBeUndefined();
  expect(created).toHaveLength(1);
  await processor.destroy();
});

/**
 * R113: «участника слышно только в левом ухе». Гарнитура или веб-камера отдают микрофон двумя
 * каналами, из которых звучит один; шумоподавление RNNoise (`maxChannels: 1`) обрабатывает только
 * первый канал и оставляет второй нулями, а LiveKit, видя `channelCount: 2`, публикует стерео Opus —
 * у всех слушателей голос в одном ухе. Речь — всегда моно: и в публикации, и после обработки.
 */
it('микрофон публикуется моно, даже если устройство отдаёт два канала', () => {
  expect(microphoneOptions().forceStereo).toBe(false);
  // RED и DTX — явно: для стерео LiveKit выключил бы их сам.
  expect(microphoneOptions()).toMatchObject({ red: true, dtx: true });
  expect(
    audioCapture({ suppression: 'browser', echoCancellation: true, autoGainControl: true, gain: 1 }),
  ).toMatchObject({
    channelCount: 1,
  });
});

it('обработка микрофона сводит вход в моно до шумодава и отдаёт моно', async () => {
  const { created } = stubAudio();
  const processor = new CordAudioProcessor({
    suppression: 'off',
    echoCancellation: true,
    autoGainControl: false,
    gain: 1.4,
  });
  await processor.init(options(undefined));
  const context = created[0]!;
  // Первый узел после источника — сведение: один канал, явно, по правилам «динамиков» ((L+R)/2).
  expect(context.gains[0]).toMatchObject({
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  expect(context.destinations[0]).toMatchObject({ channelCount: 1, channelCountMode: 'explicit' });
  await processor.destroy();
});

/*
  R160: обработчик не пересобирается на каждое включение микрофона. Тот же шумодав «подходит»
  (`serves`), громкость меняется на месте, а смена устройства меняет только вход графа — выход тот же.
*/
it('тот же шумодав подходит и после перезапуска захвата: выход прежний, меняется только вход', async () => {
  const { created, Fake } = stubAudio();
  const room = new Fake() as unknown as AudioContext;
  const processor = new CordAudioProcessor({
    suppression: 'off',
    echoCancellation: true,
    autoGainControl: true,
    gain: 1.2,
  });
  const first = { id: 'mic-1' } as unknown as MediaStreamTrack;
  await processor.init({
    track: first,
    kind: 'audio',
    audioContext: room,
  } as unknown as AudioProcessorOptions);
  // Выход живой — как у настоящего MediaStreamAudioDestinationNode.
  const output = { id: 'processed', readyState: 'live' } as unknown as MediaStreamTrack;
  processor.processedTrack = output;
  expect(processor.input).toBe(first);
  const audio = { suppression: 'off', echoCancellation: true, autoGainControl: true, gain: 0.8 } as const;
  expect(processor.serves(audio)).toBe(true);
  expect(processor.serves({ ...audio, suppression: 'rnnoise' })).toBe(false);
  processor.setGain(0.8);
  expect(created[0]!.gains[1]!).toMatchObject({ gain: { value: 0.8 } });

  const second = { id: 'mic-2' } as unknown as MediaStreamTrack;
  await processor.restart({ track: second, kind: 'audio' } as unknown as AudioProcessorOptions);
  expect(processor.processedTrack).toBe(output);
  expect(processor.input).toBe(second);
  // Ни нового контекста, ни нового назначения: граф тот же.
  expect(created).toHaveLength(1);
  expect(created[0]!.destinations).toHaveLength(1);
  const context = created[0] as unknown as { createMediaStreamSource: ReturnType<typeof vi.fn> };
  expect(context.createMediaStreamSource).toHaveBeenCalledTimes(2);
  await processor.destroy();
  expect(processor.input).toBeUndefined();
});

/*
  Firefox до 148 с картой не на 48 кГц (Р-213): микрофон в контекст на 48 кГц не подать, а RNNoise нужны 48. Шумодав там
  не работает — значит, подавляет сам браузер, и настройки говорят то же.
*/
describe('движок, который не сводит частоты', () => {
  const enhanced = {
    suppression: 'rnnoise',
    echoCancellation: true,
    autoGainControl: true,
    gain: 1,
  } as const;
  /** `bridges` — сводит ли движок частоты; карта на 44,1. */
  function firefox(bridges: boolean) {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0',
    });
    const { created, Fake } = stubAudio();
    class Engine extends Fake {
      asked: AudioContextOptions | undefined;
      constructor(options?: AudioContextOptions) {
        super({ sampleRate: options?.sampleRate ?? 44100 });
        this.asked = options;
        const source = this.createMediaStreamSource;
        this.createMediaStreamSource = vi.fn((...args: unknown[]) => {
          if (!bridges && this.sampleRate !== 44100) throw new DOMException('частоты', 'NotSupportedError');
          return source(...(args as []));
        });
      }
    }
    vi.stubGlobal('AudioContext', Engine);
    return { created: created as unknown as Engine[], Engine };
  }
  afterEach(() => forgetRatesForTests());

  it('«Усиленное» — подавление самого браузера, а не ничего', () => {
    firefox(false);
    expect(suppressionHere(enhanced)).toBe('browser');
    expect(audioCapture(enhanced)).toMatchObject({ noiseSuppression: true, voiceIsolation: false });
    expect(audioProcessing(enhanced)).toMatchObject({ noiseSuppression: true });
    expect(needsAudioProcessor(enhanced)).toBe(false);
  });

  it('выбранное остальное — как выбрано', () => {
    firefox(false);
    expect(audioCapture({ ...enhanced, suppression: 'off' })).toMatchObject({ noiseSuppression: false });
    expect(needsAudioProcessor({ ...enhanced, suppression: 'off' })).toBe(false);
    for (const suppression of ['off', 'browser', 'voice'] as const)
      expect(suppressionHere({ ...enhanced, suppression })).toBe(suppression);
  });

  it('громкость микрофона работает: граф — в контексте встречи, какой он есть, и без шумодава', async () => {
    const { created, Engine } = firefox(false);
    const loud = { ...enhanced, gain: 1.4 };
    expect(needsAudioProcessor(loud)).toBe(true);
    const room = new Engine({ latencyHint: 'interactive' });
    const before = created.length;
    const processor = new CordAudioProcessor(loud);
    await processor.init(options(room));
    expect(created).toHaveLength(before);
    // Сведение в моно и громкость; между ними шумодава нет.
    expect(room.gains).toHaveLength(2);
    expect(room.gains[1]).toMatchObject({ gain: { value: 1.4 } });
    expect(processor.processedTrack).toBeDefined();
    await processor.destroy();
    // Контекст встречи — не его: закрывать нельзя.
    expect(room.state).toBe('running');
  });

  it('без контекста встречи заводит свой — на частоте карты', async () => {
    const { created } = firefox(false);
    const processor = new CordAudioProcessor({ ...enhanced, gain: 0.8 });
    await processor.init(options(undefined));
    expect(created.at(-1)!.asked).toEqual({ latencyHint: 'interactive' });
    await processor.destroy();
    expect(created.every((context) => context.state === 'closed')).toBe(true);
  });

  it('Firefox, который сводит, — всё по-прежнему: шумодав наш, подавление браузера выключено', () => {
    firefox(true);
    expect(suppressionHere(enhanced)).toBe('rnnoise');
    expect(audioCapture(enhanced)).toMatchObject({ noiseSuppression: false });
    expect(needsAudioProcessor(enhanced)).toBe(true);
  });
});
