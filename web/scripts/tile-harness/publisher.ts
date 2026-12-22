/** Издатель лаборатории плиток: камера Chrome с теми же опциями, что у Cord (`profiles.ts` → `cameraOptions`). */
import {
  createLocalVideoTrack,
  Room,
  type LocalVideoTrack,
  type RemoteTrackPublication,
} from 'livekit-client';
import { cameraOptions, type Resolution } from '../../src/media/profiles';
import type { PublishShape } from '../../src/media/codec-policy';

let camera: LocalVideoTrack;
/** `h264` — слоями по rid; `vp9` и `vp9x2` — K-SVC одним потоком, три и два размера; `one` — VP9 без слоёв. */
const KSVC = { vp9: 'L3T3_KEY', vp9x2: 'L2T3_KEY', one: 'L1T3' } as const;
async function publish(url: string, token: string, form: 'h264' | keyof typeof KSVC, resolution: Resolution) {
  const room = new Room({ dynacast: true });
  await room.connect(url, token);
  const width = resolution === 480 ? 854 : 1280;
  camera = await createLocalVideoTrack({ resolution: { width, height: resolution, frameRate: 30 } });
  const shape: PublishShape =
    form === 'h264'
      ? { codec: 'h264', simulcast: true, backup: false }
      : {
          codec: 'vp9',
          simulcast: false,
          backup: false,
          scalabilityMode: KSVC[form] as PublishShape['scalabilityMode'],
        };
  await room.localParticipant.publishTrack(camera, {
    ...cameraOptions({ resolution, fps: 30 }, shape),
    source: camera.source,
  });
}
/** Что отдаёт кодировщик: высота и включён ли слой. */
async function layers() {
  const report = await camera.sender!.getStats();
  return [...report.values()]
    .filter((s) => s.type === 'outbound-rtp')
    .map((s) => `${s.frameHeight ?? '—'}:${s.active ? 'вкл' : 'выкл'}`);
}
let seen: RemoteTrackPublication;
/** Зритель без сцены: просит ровно названный размер — проверка правила выбора слоя у настоящего SFU. */
async function watch(url: string, token: string) {
  const room = new Room();
  const subscribed = new Promise<void>((resolve) => {
    room.on('trackSubscribed', (track, publication) => {
      seen = publication;
      track.attach(document.body.appendChild(document.createElement('video')));
      resolve();
    });
  });
  await room.connect(url, token);
  await subscribed;
}
function ask(height: number) {
  seen.setVideoDimensions({ width: Math.round((height * 16) / 9), height });
}
async function got() {
  const report = await (seen.track as unknown as { receiver: RTCRtpReceiver }).receiver.getStats();
  for (const s of report.values())
    if (s.type === 'inbound-rtp')
      return { at: performance.now(), height: s.frameHeight, bytes: s.bytesReceived };
}
Object.assign(window, { publish, layers, watch, ask, got });
