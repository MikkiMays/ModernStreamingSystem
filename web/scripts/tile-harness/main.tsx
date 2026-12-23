/**
 * Настоящая сцена (`ui/Stage.tsx` со всем каскадом стилей) и настоящие дорожки LiveKit — без ядра.
 * Без `sfu` в адресе — только размеры, которые плитки попросят (`../tile-probe.mjs`); с `sfu` и `token` — комната
 * лабораторного SFU, и видно, какой слой пришёл (`../tile-sfu-probe.mjs`).
 */
import { createRoot } from 'react-dom/client';
import { RemoteVideoTrack, Room, RoomEvent, Track, TrackEvent } from 'livekit-client';
import '../../src/i18n';
import '../../src/app-styles';
import '../../src/ui/meeting-header.css';
import { Store } from '../../src/core/store';
import type { Meeting } from '../../src/core/meeting';
import type { Snapshot } from '../../src/api/types';
import type { MediaTile } from '../../src/media/session';
import { Stage } from '../../src/ui/Stage';

const query = new URLSearchParams(location.search);
const count = Number(query.get('n') ?? 9);
const scene = query.get('scene') ?? 'grid';
const sfu = query.get('sfu');

function picture(width: number, height: number) {
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const paint = canvas.getContext('2d')!;
  let hue = 0;
  setInterval(() => {
    paint.fillStyle = `hsl(${(hue += 40)} 40% 40%)`;
    paint.fillRect(0, 0, width, height);
  }, 200);
  return canvas.captureStream(5).getVideoTracks()[0]!;
}
const camera = picture(320, 180);
const asked: Record<string, { width: number; height: number; visible: boolean }> = {};

function tileOf(id: string, source: Track.Source): MediaTile {
  const track = new RemoteVideoTrack(camera.clone(), id, undefined as unknown as RTCRtpReceiver, {
    pixelDensity: 'screen',
  });
  asked[id] = { width: 0, height: 0, visible: false };
  track.on(TrackEvent.VideoDimensionsChanged, (size) => Object.assign(asked[id]!, size));
  track.on(TrackEvent.VisibilityChanged, (visible) => (asked[id]!.visible = visible));
  return {
    id,
    participantId: id.replace('screen-', ''),
    name: id,
    source,
    local: id === 'p0',
    muted: false,
    track,
  } as unknown as MediaTile;
}
const people = Array.from({ length: count }, (_, index) => ({
  id: `p${index}`,
  name: `Участник ${index}`,
  avatar: '',
  status: 'CONNECTED',
  owner: false,
  generation: 0,
  recoveryDeadline: null,
  screen: scene === 'share' && index === 1,
  service: null,
}));
const tracks = sfu ? [] : people.map((person) => tileOf(person.id, Track.Source.Camera));
if (!sfu && scene === 'share') tracks.push(tileOf('screen-p1', Track.Source.ScreenShare));
const pinned = new Store<string | null>(scene === 'pinned' ? 'p1' : null);
const shown = new Store(tracks);
const snapshot = new Store({
  participants: people,
  integrationsAllowed: true,
  watch: null,
  poker: null,
  durak: null,
} as unknown as Snapshot);
const meeting = {
  admission: { roomId: 'room', participantId: 'p0', credential: 'x' },
  snapshot,
  viewing: new Store(scene === 'share' ? { screenId: 'screen-p1', participantId: 'p1' } : null),
  stageAway: new Store(null),
  pinnedCamera: pinned,
  cinema: new Store(null),
  cinemaAt: new Store(null),
  media: {
    tracks: shown,
    speaking: new Store<string[]>(scene === 'speaker' ? ['p1'] : []),
    screenPreviews: new Store({}),
    videoPaused: new Store({}),
    volumes: new Store({}),
    preferences: new Store({ layout: scene === 'speaker' ? 'speaker' : 'grid' }),
    levels: { watch: () => () => {}, tier: () => 0 },
    setVolume() {},
    toggleParticipantMute() {},
  },
  pinCamera: (id: string) => pinned.set(id),
  unpinCamera: () => pinned.set(null),
  screenPlaying() {},
  command: () => Promise.resolve(),
} as unknown as Meeting;
Object.assign(window, { asked, meeting });
if (sfu) {
  // Как в `media/session.ts`: те же настройки приёма.
  const room = new Room({ adaptiveStream: { pixelDensity: 'screen' }, dynacast: true });
  const refresh = () => {
    const remote = [...room.remoteParticipants.values()].filter((p) => p.videoTrackPublications.size);
    snapshot.set({
      ...snapshot.get(),
      participants: [people[0]!, ...remote.map((p) => ({ ...people[0]!, id: p.identity, name: p.identity }))],
    } as unknown as Snapshot);
    shown.set(
      remote.flatMap((p) =>
        [...p.videoTrackPublications.values()]
          .filter((publication) => publication.track)
          .map((publication) => ({
            id: publication.trackSid,
            participantId: p.identity,
            name: p.identity,
            source: Track.Source.Camera,
            local: false,
            muted: false,
            track: publication.track,
          })),
      ) as unknown as MediaTile[],
    );
  };
  room.on(RoomEvent.TrackSubscribed, refresh).on(RoomEvent.TrackUnsubscribed, refresh);
  Object.assign(window, { room });
  await room.connect(sfu, query.get('token')!);
}
createRoot(document.getElementById('root')!).render(
  <div className="meeting-page">
    <header className="meeting-header" />
    <div className="meeting-body">
      <main className="stage-wrap">
        <Stage meeting={meeting} />
      </main>
    </div>
  </div>,
);
