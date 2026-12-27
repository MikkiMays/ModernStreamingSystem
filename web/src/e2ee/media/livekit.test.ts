import { EventEmitter } from 'node:events';
import {
  ParticipantEvent,
  RemoteAudioTrack,
  RemoteTrackPublication,
  RemoteVideoTrack,
  RoomEvent,
  Track,
  TrackEvent,
  type Room,
} from 'livekit-client';
import { TrackInfo, TrackSource, TrackType } from '@livekit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KIND } from '../cfe1/core';
import { MediaCipher, type CipherOptions } from './host';
import { attachRoom } from './livekit';
import { fakeRtc, FakeWorker } from './testing-rtc';

beforeEach(() => {
  vi.stubGlobal(
    'MediaStream',
    class {
      private readonly tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = tracks;
      }
      getTracks = () => this.tracks;
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

/** Комната, какой её видит слой: события и публикации. */
function room() {
  const localParticipant = Object.assign(new EventEmitter(), {
    trackPublications: new Map<string, unknown>(),
  });
  const one = Object.assign(new EventEmitter(), { localParticipant });
  return { one, room: one as unknown as Room, localParticipant };
}
function bench() {
  const web = fakeRtc();
  const worker = new FakeWorker();
  const cipher = new MediaCipher({
    createWorker: () => worker as unknown as Worker,
    events: { breach() {} } as unknown as CipherOptions['events'],
  });
  cipher.install();
  const all = room();
  const detach = attachRoom(cipher, all.room, (identity) => (identity === 'bot' ? 'service' : 'user'));
  return { web, worker, cipher, detach, ...all, pc: web.connect() };
}
type Bench = ReturnType<typeof bench>;
type Section = ReturnType<Bench['pc']['addTransceiver']>;

const SOURCES = {
  audio: [TrackSource.MICROPHONE, TrackType.AUDIO, Track.Kind.Audio, RemoteAudioTrack],
  video: [TrackSource.CAMERA, TrackType.VIDEO, Track.Kind.Video, RemoteVideoTrack],
} as const;
let sids = 0;

/** Подписка так, как её проводит SDK: его дорожка, его публикация, его события. */
function subscribe({ one }: Bench, { receiver }: Section, identity: string, media: 'audio' | 'video') {
  const [source, type, kind, Remote] = SOURCES[media];
  const sid = `TR_${sids++}`;
  const mediaTrack = Object.assign(new EventTarget(), {
    kind: media,
    id: sid,
    enabled: true,
    muted: false,
    getConstraints: () => ({}),
    getSettings: () => ({}),
    stop() {},
  });
  const stream = Object.assign(new EventTarget(), {
    id: `stream-${sid}`,
    getTracks: () => [mediaTrack],
    getAudioTracks: () => [mediaTrack],
  });
  const track = new Remote(mediaTrack as never, sid, receiver);
  track.setMediaStream(stream as unknown as MediaStream);
  const publication = new RemoteTrackPublication(kind, new TrackInfo({ sid, source, type }), true);
  const participant = { identity };
  publication.on(TrackEvent.Subscribed, (next) =>
    one.emit(RoomEvent.TrackSubscribed, next, publication, participant),
  );
  publication.on(TrackEvent.Unsubscribed, (previous) =>
    one.emit(RoomEvent.TrackUnsubscribed, previous, publication, participant),
  );
  return {
    stream: stream.id,
    track,
    start: () => publication.setTrack(track),
    /** Секцию сняли согласованием: SDK забывает приёмник раньше, чем говорит об отписке. */
    ended: () => stream.dispatchEvent(Object.assign(new Event('removetrack'), { track: mediaTrack })),
    /** Участник ушёл или снял публикацию: приёмник у дорожки ещё есть. */
    unpublished: () => publication.setTrack(undefined),
  };
}

describe('связка с SDK', () => {
  it('вид отправителя — по источнику дорожки; у неизвестного источника вида нет', () => {
    const { web, worker, localParticipant, pc } = bench();
    const sources = [
      [Track.Source.Microphone, KIND.microphone],
      [Track.Source.Camera, KIND.camera],
      [Track.Source.ScreenShare, KIND.screen],
      [Track.Source.ScreenShareAudio, KIND.screenAudio],
    ] as const;
    const senders = sources.map(([source]) => {
      const { sender } = pc.addTransceiver('video');
      localParticipant.emit(ParticipantEvent.LocalSenderCreated, sender, { source });
      return sender;
    });
    localParticipant.emit(ParticipantEvent.LocalSenderCreated, pc.addTransceiver('video').sender, {
      source: Track.Source.Unknown,
    });
    expect(worker.of('bind-sender')).toEqual(
      sources.map(([, kind], i) => ({ t: 'bind-sender', id: web.idOf(senders[i]), kind })),
    );
  });

  describe.each(['audio', 'video'] as const)('подписка, %s', (media) => {
    const kind = media === 'audio' ? KIND.microphone : KIND.camera;

    it.each(['ended', 'unpublished'] as const)('привязывает приёмник; отписка (%s) отвязывает его', (end) => {
      const all = bench();
      const { web, worker, pc } = all;
      const section = pc.addTransceiver(media);
      const id = web.idOf(section.receiver);
      const one = subscribe(all, section, 'a', media);
      pc.give(section, one.stream);
      one.start();
      expect(worker.of('bind-receiver')).toEqual([
        { t: 'bind-receiver', id, identity: 'a', kind, mode: 'user' },
      ]);
      one[end]();
      expect(one.track.receiver === undefined).toBe(end === 'ended');
      expect(worker.of('unbind-receiver')).toEqual([{ t: 'unbind-receiver', id }]);
    });

    it('приёмник уже отдан другому: опоздавшая отписка прежней дорожки его не отвязывает', () => {
      const all = bench();
      const { worker, pc } = all;
      const section = pc.addTransceiver(media);
      const [first, second] = ['a', 'b'].map((identity) => subscribe(all, section, identity, media));
      pc.give(section, first!.stream);
      first!.start();
      pc.give(section, second!.stream);
      second!.start();
      first!.unpublished();
      expect(
        worker.posted.flatMap((one) =>
          one.t === 'bind-receiver' ? [one.identity] : one.t === 'unbind-receiver' ? ['—'] : [],
        ),
      ).toEqual(['a', '—', 'b']);
    });
  });

  it('у дорожки нет ни приёмника, ни потока — привязывать нечего; повторная отписка ничего не снимает', () => {
    const all = bench();
    const { one, worker, pc } = all;
    const section = pc.addTransceiver('video');
    const source = { source: Track.Source.Camera };
    const { receiver } = section;
    for (const track of [{ receiver }, { mediaStream: { id: 's' } }])
      one.emit(RoomEvent.TrackSubscribed, track, source, { identity: 'a' });
    expect(worker.of('bind-receiver')).toEqual([]);
    const [first, second] = [0, 1].map(() => ({ receiver, mediaStream: { id: 's' } }));
    pc.give(section, 's');
    one.emit(RoomEvent.TrackSubscribed, first, source, { identity: 'a' });
    one.emit(RoomEvent.TrackUnsubscribed, first);
    one.emit(RoomEvent.TrackSubscribed, second, source, { identity: 'b' });
    one.emit(RoomEvent.TrackUnsubscribed, first);
    expect(worker.of('bind-receiver')).toHaveLength(2);
    expect(worker.of('unbind-receiver')).toHaveLength(1);
  });

  it('служебный участник — открытым звуком; источник без вида не привязывается', () => {
    const all = bench();
    const { worker, pc } = all;
    const music = subscribe(all, pc.addTransceiver('audio'), 'bot', 'audio');
    music.start();
    expect(worker.of('bind-receiver')).toMatchObject([{ identity: 'bot', mode: 'service' }]);
    const odd = subscribe(all, pc.addTransceiver('audio'), 'a', 'audio');
    all.one.emit(RoomEvent.TrackSubscribed, odd.track, { source: Track.Source.Unknown }, { identity: 'a' });
    all.one.emit(RoomEvent.TrackUnsubscribed, odd.track, { source: Track.Source.Unknown }, { identity: 'a' });
    expect(worker.of('bind-receiver')).toHaveLength(1);
    expect(worker.of('unbind-receiver')).toHaveLength(0);
  });

  it('уход участника ключей не снимает: ими распоряжается слой ключей', () => {
    const { worker, one } = bench();
    one.emit(RoomEvent.ParticipantDisconnected, { identity: 'a' });
    expect(worker.of('forget')).toEqual([]);
  });

  it('запасной кодек узнаётся по клону дорожки в миг создания отправителя', () => {
    const { web, worker, localParticipant, pc } = bench();
    const clone = web.track('video');
    localParticipant.trackPublications.set('1', { source: Track.Source.Camera, track: undefined });
    localParticipant.trackPublications.set('2', {
      source: Track.Source.ScreenShare,
      track: { simulcastCodecs: new Map([['vp8', { mediaStreamTrack: clone }]]) },
    });
    const { sender } = pc.addTransceiver(clone);
    pc.addTransceiver(web.track('video'));
    expect(worker.of('bind-sender')).toEqual([{ t: 'bind-sender', id: web.idOf(sender), kind: KIND.screen }]);
  });

  it('снятие связки: комната больше ничего не говорит слою', () => {
    const all = bench();
    const { worker, cipher, detach, localParticipant, pc } = all;
    detach();
    const section = pc.addTransceiver('video');
    localParticipant.emit(ParticipantEvent.LocalSenderCreated, section.sender, {
      source: Track.Source.Camera,
    });
    subscribe(all, section, 'a', 'video').start();
    expect(worker.posted).toHaveLength(1);
    expect(cipher.resolveSender).toBeNull();
  });

  it('снятие прежней связки не трогает ту, что встала после неё', () => {
    const { cipher, detach } = bench();
    const next = () => null;
    cipher.resolveSender = next;
    detach();
    expect(cipher.resolveSender).toBe(next);
  });
});
