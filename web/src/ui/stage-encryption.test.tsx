import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Track } from 'livekit-client';
import type { Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import type { EncryptionState } from '../core/meeting-encryption';
import { Store } from '../core/store';
import type { MediaTile } from '../media/session';
import { encryptionState as state, tilesOf } from './encryption/testing';
import { Stage } from './Stage';

/*
  Плитка в зашифрованной встрече (e2ee-ui §5, §7): имя — из карточки участника, плашка — о его ключах. Сроки и сами
  состояния проверяют `encryption/view.test.ts` и `desk.test.ts`; здесь — что и где видно и кто кого главнее.
*/

const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  avatar: '',
  status: 'CONNECTED',
  owner: false,
  generation: 0,
  recoveryDeadline: null,
  screen: false,
  service: null,
  ...extra,
});

function fakeMeeting(encryption: EncryptionState | null, ann: Record<string, unknown> = {}) {
  const camera = {
    id: 'TR_cam',
    participantId: 'ann',
    name: 'ann',
    source: Track.Source.Camera,
    local: false,
    muted: false,
    track: { kind: Track.Kind.Video, attach: vi.fn(), detach: vi.fn(), on: vi.fn(), off: vi.fn() },
  } as unknown as MediaTile;
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token', snapshot: {} },
    encryption: new Store(encryption),
    snapshot: new Store({
      participants: [person('me', 'Я'), person('ann', 'Анна с сервера', ann)],
      integrationsAllowed: true,
      watch: null,
      poker: null,
      durak: null,
    } as unknown as Snapshot),
    viewing: new Store(null),
    stageAway: new Store(null),
    pinnedCamera: new Store(null),
    cinema: new Store(null),
    cinemaAt: new Store(null),
    media: {
      tracks: new Store([camera]),
      speaking: new Store<string[]>([]),
      screenPreviews: new Store({}),
      videoPaused: new Store<Record<string, string>>({ TR_cam: 'sfu' }),
      volumes: new Store({}),
      preferences: new Store({ layout: 'grid' }),
      levels: { watch: () => () => {}, tier: () => 0 },
      setVolume: vi.fn(),
      toggleParticipantMute: vi.fn(),
    },
    screenPlaying: vi.fn(),
    command: vi.fn(() => Promise.resolve()),
  } as unknown as Meeting;
}

const tile = () => document.querySelector<HTMLElement>('.person-tile[data-person="ann"]')!;
const show = (encryption: EncryptionState | null, ann?: Record<string, unknown>) => {
  const meeting = fakeMeeting(encryption, ann);
  render(<Stage meeting={meeting} />);
  act(() => vi.advanceTimersByTime(5000));
  return meeting;
};
const peers = { ann: { name: 'Аня', linked: true } };
const guest = { ann: { name: 'Мама', linked: false } };
const PAUSED = 'Видео приостановлено: слабая связь';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('плашка о ключах на плитке', () => {
  it.each([
    [
      'просится',
      state({ peers: guest, view: { ask: ['ann'], tiles: tilesOf({ ann: 'waiting' }) } }),
      'Ждёт, пока впустят',
      'Ждёт, пока впустят',
      null,
    ],
    [
      'ключ не пришёл',
      state({ peers, view: { tiles: tilesOf({ ann: 'waiting' }) } }),
      'Пока не слышно',
      'Ключ от этого участника ещё не пришёл',
      null,
    ],
    [
      'ключа нет',
      state({ peers, view: { tiles: tilesOf({ ann: 'no-key' }) } }),
      'Нет ключа',
      'Не получается расшифровать этого участника. Cord запрашивает ключ заново',
      'warning',
    ],
    [
      'возвращается',
      state({ peers, view: { tiles: tilesOf({ ann: 'reconnect' }) } }),
      'Переподключается…',
      'Переподключается…',
      null,
    ],
    [
      'скрытый получатель',
      state({
        peers,
        view: {
          tiles: tilesOf({ ann: 'ok' }),
          warnings: [{ sender: 'ann', hid: 'h', name: null, reason: 'unknown' }],
        },
      }),
      'Скрытый получатель',
      'Его звук и видео на вашем устройстве приостановлены, пока списки не сойдутся.',
      'warning',
    ],
    [
      'получатель только что вышел',
      state({
        peers,
        view: {
          tiles: tilesOf({ ann: 'no-key' }),
          warnings: [{ sender: 'ann', hid: 'h', name: 'Вера', reason: 'departed', recent: true }],
        },
      }),
      'Ждём новые ключи',
      'Вера больше не во встрече, а новых ключей от Аня ещё нет. Звук и видео вернутся, когда они придут.',
      null,
    ],
  ])('%s', (_name, value, text, hint, tone) => {
    show(value);
    const note = within(tile()).getByText(text).parentElement!;
    expect(note).toHaveAttribute('title', hint);
    expect(note.getAttribute('data-tone')).toBe(tone);
    // Двух плашек не бывает: о ключах — важнее, чем «картинка на паузе».
    expect(within(tile()).queryByText(PAUSED)).toBeNull();
  });

  it('ключ есть — плашки нет, а «картинка на паузе» видна как всегда', () => {
    show(state({ peers, view: { tiles: tilesOf({ ann: 'ok' }) } }));
    expect(tile().querySelectorAll('.video-paused')).toHaveLength(1);
    expect(within(tile()).getByText(PAUSED)).toBeInTheDocument();
  });

  it('участник переподключается — «Восстанавливаем связь…» главнее плашки о ключах', () => {
    show(state({ peers, view: { tiles: tilesOf({ ann: 'no-key' }) } }), { status: 'RECOVERING' });
    expect(within(tile()).getByText('Восстанавливаем связь…')).toBeInTheDocument();
    expect(within(tile()).queryByText('Нет ключа')).toBeNull();
  });
});

describe('имя в подписи плитки', () => {
  const caption = () => tile().querySelector<HTMLElement>('.person-caption')!;

  it('открытая встреча: имя сервера, без изоляции и пометок', () => {
    show(null);
    expect(caption()).toHaveTextContent('Анна с сервера');
    expect(caption().querySelector('bdi')).toBeNull();
    expect(within(caption()).queryByRole('img')).toBeNull();
  });

  it('зашифрованная: имя из карточки, непроверенный — со знаком', () => {
    show(state({ peers: guest, view: { rcp: ['ann'], tiles: tilesOf({ ann: 'ok' }) } }));
    expect(caption().querySelector('bdi')).toHaveTextContent('Мама');
    expect(within(caption()).getByRole('img', { name: 'Без проверки: вошёл по коду' })).toBeInTheDocument();
  });

  it('у проверенного и там, где не проверен никто, знака нет', () => {
    show(state({ peers, view: { rcp: ['ann'], tiles: tilesOf({ ann: 'ok' }) } }));
    expect(within(caption()).queryByRole('img')).toBeNull();
    cleanup();
    show(state({ hasLink: false, peers: guest, view: { rcp: ['ann'], tiles: tilesOf({ ann: 'ok' }) } }));
    expect(within(caption()).queryByRole('img')).toBeNull();
  });
});

describe('меню плитки', () => {
  const menu = () => {
    fireEvent.click(within(tile()).getByRole('button', { name: /Действия|действия/ }));
    return screen.getByRole('menu');
  };

  it('кто просится — «Впустить» первым пунктом, имя из карточки', () => {
    const approve = vi.fn();
    show(state({ approve, peers: guest, view: { ask: ['ann'], tiles: tilesOf({ ann: 'waiting' }) } }));
    const list = menu();
    expect(list).toHaveTextContent(/^Мама/);
    const [first] = within(list).getAllByRole('menuitem');
    expect(first).toHaveTextContent('Впустить');
    fireEvent.click(first!);
    expect(approve.mock.calls).toEqual([['ann']]);
  });

  it('получатель только что вышел — в меню то же, что в подсказке: пальцем её не прочесть', () => {
    const warnings = [{ sender: 'ann', hid: 'h', name: 'Вера', reason: 'departed', recent: true }] as const;
    show(state({ peers, view: { tiles: tilesOf({ ann: 'ok' }), warnings: [...warnings] } }));
    expect(menu()).toHaveTextContent('Вера больше не во встрече, а новых ключей от Аня ещё нет.');
  });

  it('причина плашки — первой строкой, не действием', () => {
    show(state({ peers, view: { tiles: tilesOf({ ann: 'no-key' }) } }));
    const list = menu();
    expect(list).toHaveTextContent(
      'Не получается расшифровать этого участника. Cord запрашивает ключ заново',
    );
    expect(within(list).getAllByRole('menuitem')[0]).not.toHaveTextContent('Не получается');
    expect(within(list).queryByRole('menuitem', { name: 'Впустить' })).toBeNull();
  });
});
