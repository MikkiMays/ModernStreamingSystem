import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteAudioTrack, Track } from 'livekit-client';
import { pendingFailures, resetFailures } from '../core/failure';
import type { MediaTile } from '../media/session';
import { applyVolumeNow } from '../media/volume';
import { AudioLayer } from './Stage';

/*
  Чужой звук, который не взял WebAudio (Р-213). Дорожка — настоящая, из livekit-client: что `attach` успел сделать с
  элементом, прежде чем бросить, решает SDK, и подделка этого не показала бы. Подделан движок под ней: контекст, поток
  и элемент — ровно то, чего нет в jsdom.
*/
class Stream {
  constructor(private tracks: { kind: string }[] = []) {}
  getTracks = () => [...this.tracks];
  getAudioTracks = () => this.tracks.filter((track) => track.kind === 'audio');
  addTrack = (track: { kind: string }) => void this.tracks.push(track);
  removeTrack = (track: { kind: string }) => void (this.tracks = this.tracks.filter((one) => one !== track));
}
const refusal = () =>
  new DOMException(
    'AudioContext.createMediaStreamSource: Connecting AudioNodes from AudioContexts with different sample-rate is currently not supported.',
    'NotSupportedError',
  );
const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
function context(takes: boolean) {
  const gains: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> }[] = [];
  return {
    state: 'running',
    destination: {},
    gains,
    createMediaStreamSource: vi.fn(() => {
      if (!takes) throw refusal();
      return node();
    }),
    createGain: vi.fn(() => {
      const gain = { value: 1, setTargetAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
      gains.push(gain);
      return { ...node(), gain };
    }),
  };
}

let count = 0;
function voice(mix: ReturnType<typeof context>) {
  const media = Object.assign(new EventTarget(), { kind: 'audio', enabled: true, readyState: 'live' });
  const sid = `TR_${++count}`;
  const track = new RemoteAudioTrack(
    media as unknown as MediaStreamTrack,
    sid,
    {} as RTCRtpReceiver,
    mix as unknown as AudioContext,
  );
  const tile = {
    id: sid,
    participantId: 'ann',
    source: Track.Source.Microphone,
    local: false,
    muted: false,
    track,
  } as unknown as MediaTile;
  return { media, track, tile };
}

const blocked = vi.fn();
const layer = (tile: MediaTile | null, volumes: Record<string, number> = {}, deafened = false) => (
  <AudioLayer tracks={tile ? [tile] : []} onBlocked={blocked} volumes={volumes} deafened={deafened} />
);
const element = () => document.querySelector('audio')!;
const counted = () => pendingFailures().map(({ place, code, count }) => `${place} ${code} ×${count}`);

beforeEach(() => {
  vi.stubGlobal('MediaStream', Stream);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetFailures();
  blocked.mockClear();
});
afterEach(() => {
  cleanup();
  resetFailures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WebAudio не взял дорожку', () => {
  it('страница жива, дорожку играет сам элемент', () => {
    const { media, tile } = voice(context(false));
    render(layer(tile, { ann: 0.4 }));
    const audio = element();
    expect((audio.srcObject as unknown as Stream).getTracks()).toEqual([media]);
    expect(audio.muted).toBe(false);
    expect(audio.volume).toBeCloseTo(0.4);
    expect(audio.play).toHaveBeenCalled();
  });

  it('громкость идёт в элемент, выше единицы — единицей, а не исключением', () => {
    const { tile } = voice(context(false));
    const { rerender } = render(layer(tile, { ann: 1.7 }));
    expect(element().volume).toBe(1);
    rerender(layer(tile, { ann: 0.25 }));
    expect(element().volume).toBeCloseTo(0.25);
    rerender(layer(tile, { ann: 2 }));
    expect(element().volume).toBe(1);
    rerender(layer(tile, { ann: 2 }, true));
    expect(element().volume).toBe(0);
  });

  it('сессия, которая ставит громкость сама, тоже не падает', () => {
    const { track, tile } = voice(context(false));
    render(layer(tile));
    // Пересборка сведения в моно и возврат бота музыки зовут `applyVolumeNow` мимо плитки.
    expect(() => track.setWebAudioPlugins([node() as unknown as AudioNode])).not.toThrow();
    applyVolumeNow(track as unknown as Parameters<typeof applyVolumeNow>[0], 1.5);
    expect(element().volume).toBe(1);
  });

  it('отказ сосчитан один раз на дорожку — и после повторного подключения', () => {
    const mix = context(false);
    const first = voice(mix);
    const { rerender } = render(layer(first.tile));
    expect(counted()).toEqual(['speaker unsupported ×1']);
    rerender(layer(first.tile, { ann: 0.5 }));
    rerender(layer(null));
    rerender(layer(first.tile, { ann: 1.5 }));
    expect(element().muted).toBe(false);
    expect(element().volume).toBe(1);
    expect(counted()).toEqual(['speaker unsupported ×1']);
    // Другая дорожка — другой отказ.
    rerender(layer(voice(mix).tile));
    expect(counted()).toEqual(['speaker unsupported ×2']);
  });

  it('громче единицы сказали ещё до подключения — оно не падает', () => {
    const { track, tile } = voice(context(false));
    track.setVolume(1.6);
    render(layer(tile, { ann: 1.6 }));
    expect(element().muted).toBe(false);
    expect(element().volume).toBe(1);
  });

  it('сняли с экрана — ничего не играет', () => {
    const { track, tile } = voice(context(false));
    const { unmount } = render(layer(tile));
    const audio = element();
    unmount();
    expect(audio.srcObject).toBeNull();
    expect(track.attachedElements).toEqual([]);
  });

  it('автозапуск запрещён — кнопка «Включить звук», как у всех', async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValue(new DOMException('', 'NotAllowedError'));
    const { tile } = voice(context(false));
    render(layer(tile));
    await act(async () => {});
    expect(blocked).toHaveBeenCalled();
  });
});

it('WebAudio взял дорожку — всё по-прежнему: элемент молчит, громкость у узла', () => {
  const mix = context(true);
  const { tile } = voice(mix);
  const { rerender } = render(layer(tile, { ann: 1.7 }));
  expect(element().muted).toBe(true);
  expect(element().volume).toBe(0);
  expect(mix.createMediaStreamSource).toHaveBeenCalledTimes(1);
  // Узел родился на 1 — громкость поставлена сразу, без плавного хода (T49), и ею же ведёт ползунок.
  expect(mix.gains).toHaveLength(1);
  expect(mix.gains[0]!.value).toBe(1.7);
  rerender(layer(tile, { ann: 0.3 }));
  expect(mix.gains[0]!.setTargetAtTime).toHaveBeenLastCalledWith(0.3, 0, 0.1);
  rerender(layer(tile, { ann: 1.5 }));
  expect(mix.gains[0]!.setTargetAtTime).toHaveBeenLastCalledWith(1.5, 0, 0.1);
  expect(element().muted).toBe(true);
  expect(element().volume).toBe(0);
  expect(counted()).toEqual([]);
});
