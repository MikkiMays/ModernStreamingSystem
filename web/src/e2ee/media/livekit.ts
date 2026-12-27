import {
  ParticipantEvent,
  RoomEvent,
  Track,
  type LocalVideoTrack,
  type RemoteTrack,
  type Participant,
  type Room,
  type TrackPublication,
} from 'livekit-client';
import { KIND, type Kind } from '../cfe1/core';
import type { MediaCipher } from './host';
import type { Mode } from './pipes';

/** Единственное место медиа-слоя, которое знает о SDK: чей это отправитель и чей приёмник. */

const KIND_OF_SOURCE: Partial<Record<Track.Source, Kind>> = {
  [Track.Source.Microphone]: KIND.microphone,
  [Track.Source.ScreenShareAudio]: KIND.screenAudio,
  [Track.Source.Camera]: KIND.camera,
  [Track.Source.ScreenShare]: KIND.screen,
};

/**
 * Подписаться на комнату — до соединения; возвращает отписку. `modeOf` решает, кто служебный (открытый звук), и решает по
 * данным ядра: слову медиасервера здесь веры нет. Источник без вида оставляет отправителя без привязки — он молчит.
 */
export function attachRoom(cipher: MediaCipher, room: Room, modeOf: (identity: string) => Mode): () => void {
  const local = room.localParticipant;
  const created = (sender: RTCRtpSender, { source }: Pick<Track, 'source'>) => {
    const kind = KIND_OF_SOURCE[source];
    if (kind !== undefined) cipher.bindSender(sender, kind);
  };
  // О конце дорожки SDK говорит, уже забыв её приёмник, а к опоздавшей отписке приёмник бывает отдан другому: что именно
  // привязано, помним сами — приёмник вместе с потоком.
  const given = new WeakMap<RemoteTrack, { receiver: RTCRtpReceiver; stream: string }>();
  const subscribed = (track: RemoteTrack, { source }: TrackPublication, { identity }: Participant) => {
    const { receiver, mediaStream } = track;
    const kind = KIND_OF_SOURCE[source];
    if (!receiver || !mediaStream || kind === undefined) return;
    given.set(track, { receiver, stream: mediaStream.id });
    cipher.bindReceiver(receiver, identity, kind, modeOf(identity), mediaStream.id);
  };
  const unsubscribed = (track: RemoteTrack) => {
    const one = given.get(track);
    if (one) cipher.unbindReceiver(one.receiver, one.stream);
    given.delete(track);
  };
  // Запасной кодек: SDK клонирует дорожку, кладёт клон сюда и только потом заводит отправителя — события о нём не будет.
  const resolve = (_: RTCRtpSender, track: MediaStreamTrack): Kind | null => {
    for (const { source, track: published } of local.trackPublications.values())
      for (const { mediaStreamTrack } of (
        published as LocalVideoTrack | undefined
      )?.simulcastCodecs?.values() ?? [])
        if (mediaStreamTrack === track) return KIND_OF_SOURCE[source] ?? null;
    return null;
  };
  local.on(ParticipantEvent.LocalSenderCreated, created);
  room.on(RoomEvent.TrackSubscribed, subscribed).on(RoomEvent.TrackUnsubscribed, unsubscribed);
  cipher.resolveSender = resolve;
  return () => {
    local.off(ParticipantEvent.LocalSenderCreated, created);
    room.off(RoomEvent.TrackSubscribed, subscribed).off(RoomEvent.TrackUnsubscribed, unsubscribed);
    if (cipher.resolveSender === resolve) cipher.resolveSender = null;
  };
}
