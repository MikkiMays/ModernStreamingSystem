import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Track } from 'livekit-client';
import type { Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import type { MediaTile } from '../media/session';
import { Store } from '../core/store';
import { Stage } from './Stage';

/*
  Сколько пикселей плитка просит у SFU (`media/tile-density.ts`). Больше четырёх человек — мелкие плитки просят меньше;
  закреплённый, крупный говорящий и показ экрана — всегда в полную силу экрана.
*/
const person = (id: string) => ({
  id,
  name: id,
  avatar: '',
  status: 'CONNECTED',
  owner: false,
  generation: 0,
  recoveryDeadline: null,
  screen: false,
  service: null,
});
const tile = (participantId: string, source: Track.Source = Track.Source.Camera) =>
  ({
    id: `${source}:${participantId}`,
    participantId,
    name: participantId,
    source,
    local: false,
    muted: false,
    track: {
      kind: Track.Kind.Video,
      attach: vi.fn(),
      detach: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      adaptiveStreamSettings: { pixelDensity: 'screen' },
      debouncedHandleResize: vi.fn(),
      // Плитка 200 CSS-пикселей высотой: на экране ×3 — 600 настоящих, мелкой хватает 400.
      attachedElements: [{ clientHeight: 200 }],
    },
  }) as unknown as MediaTile;
const names = (count: number) => ['me', 'ann', 'misha', 'olga', 'petr', 'vera'].slice(0, count);

function fakeMeeting(count: number, patch: { pinned?: string; speaking?: string; share?: string } = {}) {
  const pinnedCamera = new Store<string | null>(patch.pinned ?? null);
  const tracks = names(count).map((id) => tile(id));
  if (patch.share) tracks.push(tile(patch.share, Track.Source.ScreenShare));
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token', snapshot: {} },
    encryption: new Store(null),
    snapshot: new Store({
      participants: names(count).map(person),
      integrationsAllowed: true,
      watch: null,
      poker: null,
      durak: null,
    } as unknown as Snapshot),
    viewing: new Store(patch.share ? { screenId: 's', participantId: patch.share } : null),
    stageAway: new Store(null),
    pinnedCamera,
    cinema: new Store(null),
    cinemaAt: new Store(null),
    media: {
      tracks: new Store(tracks),
      speaking: new Store<string[]>(patch.speaking ? [patch.speaking] : []),
      screenPreviews: new Store({}),
      videoPaused: new Store({}),
      volumes: new Store({}),
      preferences: new Store({ layout: patch.speaking ? 'speaker' : 'grid' }),
      levels: { watch: () => () => {}, tier: () => 0 },
      setVolume: vi.fn(),
      toggleParticipantMute: vi.fn(),
    },
    screenPlaying: vi.fn(),
    command: vi.fn(() => Promise.resolve()),
  } as unknown as Meeting & { pinnedCamera: Store<string | null> };
}
/** Во сколько раз больше CSS-размера просит плитка. */
const density = (meeting: Meeting, participantId: string, source: Track.Source = Track.Source.Camera) => {
  const found = meeting.media.tracks
    .get()
    .find((item) => item.participantId === participantId && item.source === source)!;
  const { pixelDensity } = (
    found.track as unknown as { adaptiveStreamSettings: { pixelDensity: number | 'screen' } }
  ).adaptiveStreamSettings;
  return pixelDensity === 'screen' ? window.devicePixelRatio : pixelDensity;
};

beforeEach(() => {
  window.devicePixelRatio = 3;
});
afterEach(() => {
  cleanup();
  window.devicePixelRatio = 1;
});

describe('качество по размеру плитки', () => {
  it('до четырёх человек — все пиксели экрана, в сетке и в ленте', () => {
    const grid = fakeMeeting(4);
    render(<Stage meeting={grid} />);
    for (const id of names(4)) expect(density(grid, id)).toBe(3);
    cleanup();
    const pinned = fakeMeeting(4, { pinned: 'ann' });
    render(<Stage meeting={pinned} />);
    for (const id of names(4)) expect(density(pinned, id)).toBe(3);
  });

  it('пятеро — плитки сетки просят меньше; закрепили — он в полную силу, открепили — снова как все', () => {
    const meeting = fakeMeeting(5);
    render(<Stage meeting={meeting} />);
    for (const id of names(5)) expect(density(meeting, id)).toBe(2);
    act(() => meeting.pinnedCamera.set('ann'));
    expect(density(meeting, 'ann')).toBe(3);
    expect(density(meeting, 'misha')).toBe(2);
    act(() => meeting.pinnedCamera.set(null));
    expect(density(meeting, 'ann')).toBe(2);
  });

  it('крупный говорящий — в полную силу', () => {
    const meeting = fakeMeeting(6, { speaking: 'olga' });
    render(<Stage meeting={meeting} />);
    expect(density(meeting, 'olga')).toBe(3);
    expect(density(meeting, 'ann')).toBe(2);
  });

  it('пятый ушёл — у оставшихся снова все пиксели', () => {
    const meeting = fakeMeeting(5);
    render(<Stage meeting={meeting} />);
    const snapshot = meeting.snapshot as Store<Snapshot>;
    act(() => snapshot.set({ ...snapshot.get(), participants: snapshot.get().participants.slice(0, 4) }));
    expect(density(meeting, 'ann')).toBe(3);
  });

  it('плитки не стало (стол, оверлей) — дорожка просит как обычно', () => {
    const meeting = fakeMeeting(5);
    const view = render(<Stage meeting={meeting} />);
    view.unmount();
    expect(density(meeting, 'ann')).toBe(3);
  });

  it('показ экрана не понижается, сколько бы людей ни было, а с лупой просит крупнее', () => {
    const meeting = fakeMeeting(6, { share: 'ann' });
    render(<Stage meeting={meeting} />);
    expect(density(meeting, 'ann', Track.Source.ScreenShare)).toBe(3);
    expect(density(meeting, 'ann')).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'Увеличить' }));
    fireEvent.click(screen.getByRole('button', { name: 'Увеличить' }));
    expect(density(meeting, 'ann', Track.Source.ScreenShare)).toBe(6);
  });
});
