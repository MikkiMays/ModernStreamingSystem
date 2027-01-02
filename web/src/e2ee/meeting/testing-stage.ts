import { vi } from 'vitest';
import type { LinkFragment } from '../../core/link-fragment';
import type { Meeting } from '../../core/meeting';
import type { OwnRow } from '../../core/recent';
import { FakeWorker, fakeRtc } from '../media/testing-rtc';
import { openRoom, Page, pages, pass, type RoomCore } from './testing-room';

/**
 * Только для тестов: то, без чего настоящей встрече не войти в тестовую страницу, — комната SDK, воркер слоя медиа,
 * секрет ссылки и память вкладки. Подменяют ими сами тесты (`vi.mock`): за них это сделать нельзя.
 */

/** Замена `livekit-client`: комната, которая соединяется сразу. */
export async function stillSdk(importOriginal: () => Promise<unknown>) {
  const sdk = (await importOriginal()) as typeof import('livekit-client');
  const { EventEmitter } = await import('node:events');
  class FakeRoom extends EventEmitter {
    state = 'disconnected';
    engine = { client: { sendAddTrack() {} } };
    remoteParticipants = new Map();
    localParticipant = Object.assign(new EventEmitter(), {
      ...{ trackPublications: new Map(), isMicrophoneEnabled: false, isCameraEnabled: false },
      ...{ isScreenShareEnabled: false, getTrackPublication: () => undefined },
    });
    disconnect = async () => void (this.state = 'disconnected');
    connect = async () => {
      this.state = 'connected';
      this.emit(sdk.RoomEvent.Connected);
    };
  }
  return { ...sdk, Room: FakeRoom, createLocalAudioTrack: vi.fn() };
}

export const SECRET = { k: 'S3cretOfTheLink_-0123A', kg: '77' } as LinkFragment;
/** Секрет ссылки — у каждой страницы свой, а хранилище здесь одно на всех. Замена `core/meeting-mode`. */
export const link = { now: null as LinkFragment | null };
export const ownLink = async (importOriginal: () => Promise<unknown>) => ({
  ...((await importOriginal()) as object),
  secretFor: () => link.now,
});
/** Свои прежние строки — тоже у каждой вкладки свои. Замена `core/recent`. */
export const ownTab = async (importOriginal: () => Promise<unknown>) => {
  const tabOf = (row: string) => pages.findLast(({ ids }) => ids.at(-1) === row)!.tab;
  return {
    ...((await importOriginal()) as object),
    ownRows: (_: string, now: string) => tabOf(now).filter(({ id }) => id !== now),
    noteRow: (_: string, row: OwnRow) => void tabOf(row.id).push(row),
  };
};

/** Воркер слоя, который отвечает сразу. */
class LiveWorker extends FakeWorker {
  override postMessage(...args: Parameters<FakeWorker['postMessage']>) {
    super.postMessage(...args);
    const [message] = args;
    const stats = { generation: null, halted: false, failed: 0, dropped: 0, pipes: [] };
    if (message.t === 'init') queueMicrotask(() => this.say({ t: 'ready' }));
    if (message.t === 'stats')
      queueMicrotask(() => this.say({ t: 'stats', request: message.request, stats }));
  }
}

/** Ядро и часы; `begin` — дверь продукта к шифрованию: её тест называет сам. */
export function openStage(mode: number, begin: ConstructorParameters<typeof RoomCore>[1]): RoomCore {
  const core = openRoom(mode, begin);
  fakeRtc();
  vi.stubGlobal('Worker', LiveWorker);
  return core;
}

/** Уйти всем и вернуть странице всё настоящее. */
export async function closeStage(): Promise<void> {
  for (const page of pages.splice(0)) page.meeting.dispose();
  await pass(100);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

/** `row` — войти строкой, которая во встрече уже была. */
export const enterStage = async (
  core: RoomCore,
  name: string,
  { linked = true, row }: { linked?: boolean; row?: string } = {},
) => {
  link.now = linked ? SECRET : null;
  return Page.enter(core, name, row);
};

/** Дождаться работы страницы: её время идёт, только пока его двигает тест. */
export const through = async <T>(work: Promise<T>): Promise<T> => {
  let over = false;
  const done = work.finally(() => (over = true));
  done.catch(() => {});
  do await pass(300);
  while (!over);
  return done;
};

/** Вернуться новой строкой — как по смене ключей или после долгого обрыва. */
export const comeBack = async (page: { id: string; meeting: Meeting }, linked = true, ms = 10_000) => {
  link.now = linked ? SECRET : null;
  const was = page.id;
  page.meeting.encryption.get()!.rejoin();
  await pass(ms);
  if (page.id === was) throw new Error('the page has not come back');
};
