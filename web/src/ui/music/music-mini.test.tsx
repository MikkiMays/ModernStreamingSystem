import { afterEach, describe, expect, it, vi } from 'vitest';
import { Profiler } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Snapshot } from '../../api/types';
import type { Meeting } from '../../core/meeting';
import { readPreferences, type Preferences } from '../../core/preferences';
import type { MusicState } from '../../core/services';
import { Store } from '../../core/store';
import type { MusicPlayerState } from '../../media/music-player';
import { IntegrationBarSlot } from '../IntegrationBar';
import { StageOverlay } from '../StageOverlay';
import { MusicFeed } from '../../core/music-feed';
import { MUSIC_PUBLISHER_LEAD_MS, MusicApi } from '../../core/services';

/*
  Музыка поверх звонка (R31): идёт игра, музыки нет — «Включить музыку»; играет — мини-плеер с ⏮ ⏯ ⏭;
  по нажатию — виджет плеера (вкладки площадок, поиск, очередь), панель интеграций не открывается.
*/

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const PLAYING: MusicState = {
  roomId: 'room',
  enabled: true,
  paused: false,
  position: 30,
  revision: 2,
  status: 'playing',
  error: null,
  participantId: 'bot',
  repeat: false,
  queue: [
    {
      id: 'a',
      title: 'Put On',
      artist: 'Young Jeezy',
      duration: 326,
      addedBy: 'Аня',
      source: 'yandex',
      cover: null,
    },
    {
      id: 'b',
      title: 'Nights',
      artist: 'Frank Ocean',
      duration: 307,
      addedBy: 'Аня',
      source: 'youtube',
      cover: null,
    },
  ],
};

/** Служба музыки; `answer` — её состояние после первой команды (по умолчанию то же). */
function serve(state: MusicState = PLAYING, answer?: MusicState) {
  const writes: { url: string; body: unknown }[] = [];
  let current = state;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const command = !!init?.method && init.method !== 'GET';
      if (command) writes.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
      if (command && answer) current = answer;
      const body = url.endsWith('/services/catalog')
        ? {
            services: [],
            sources: ['youtube', 'upload'],
          }
        : url.includes('/music')
          ? current
          : null;
      return new Response(JSON.stringify(body), {
        status: body ? 200 : 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
  return writes;
}

const person = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  status: 'CONNECTED',
  ...extra,
});
const poker = { seats: [{ memberId: 'me' }, { memberId: 'ann' }] };

/** Плеер музыки с устройства (`MediaSession.music`): по умолчанию молчит — музыка идёт живой дорожкой. */
const PLAYER: MusicPlayerState = {
  mode: 'idle',
  buffering: false,
  fallback: null,
  needsGesture: false,
  driftMs: null,
  driftAvgMs: null,
  stalls: 0,
  aheadS: 0,
};

/**
 * Как слушатель слышит музыку: способ (`MediaSession.musicMode`), состояние плеера с устройства и общие
 * часы службы (`musicClockNow`, `null` — не сверены).
 */
interface Hearing {
  mode?: 'idle' | 'local' | 'live';
  player?: Partial<MusicPlayerState>;
  clockNow?: () => number | null;
  /** Запас буфера приёма живой дорожки, мс (`musicPlayoutMs`). */
  behindMs?: number;
  /** Встреча зашифрована — по слову ядра. */
  e2ee?: number;
}

function meeting(extra: Record<string, unknown> = {}, hearing: Hearing = {}) {
  const preferences = new Store<Preferences>(readPreferences());
  const mode = hearing.mode ?? 'live';
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'token', snapshot: { e2ee: hearing.e2ee } },
    encryption: new Store(null),
    // Лента музыки встречи (`core/music-feed.ts`): её читает `useMusic`.
    music: new MusicFeed(
      new MusicApi({ roomId: 'room', participantId: 'me', credential: 'token' } as Meeting['admission']),
    ),
    snapshot: new Store({
      participants: [person('me', { owner: true })],
      integrationsAllowed: true,
      watch: null,
      poker: null,
      durak: null,
      chess: null,
      gartic: null,
      ...extra,
    } as unknown as Snapshot),
    viewing: new Store(null),
    stageAway: new Store(null),
    cinema: new Store(null),
    ended: new Store<string | null>(null),
    media: {
      preferences,
      saveSettings: (patch: Partial<Preferences>) => preferences.set({ ...preferences.get(), ...patch }),
      volumes: new Store({}),
      setVolume: vi.fn(),
      musicPlayoutMs: () => hearing.behindMs ?? 0,
      musicMode: new Store(mode),
      music: {
        state: new Store<MusicPlayerState>({
          ...PLAYER,
          mode: mode === 'local' ? 'local' : 'idle',
          ...hearing.player,
        }),
      },
      musicClockNow: hearing.clockNow ?? (() => null),
    },
    refresh: vi.fn(async () => {}),
  } as unknown as Meeting;
}

function show(room: Meeting, onOpenServices = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <StageOverlay meeting={room} onOpenServices={onOpenServices} />
    </QueryClientProvider>,
  );
  return onOpenServices;
}

describe('предложение включить музыку', () => {
  it('идёт игра, музыки нет — «Включить музыку»; нажатие добавляет её и открывает виджет, не панель', async () => {
    const writes = serve({ ...PLAYING, enabled: false, queue: [], status: 'disabled' });
    const onOpenServices = show(meeting({ poker }));
    fireEvent.click(screen.getByRole('button', { name: 'Включить музыку' }));
    await waitFor(() =>
      expect(writes.map((write) => write.url)).toContain('/api/v1/services/rooms/room/music/enable'),
    );
    expect(await screen.findByRole('dialog', { name: 'Музыка' })).toBeInTheDocument();
    expect(onOpenServices).not.toHaveBeenCalled();
  });

  it('без игры, в кинозале или без права добавить — не предлагает; крестик скрывает до конца встречи', () => {
    serve();
    show(meeting());
    expect(screen.queryByRole('button', { name: 'Включить музыку' })).toBeNull();
    cleanup();
    show(meeting({ poker, watch: { provider: 'youtube', title: 'Фильм' } }));
    expect(screen.queryByRole('button', { name: 'Включить музыку' })).toBeNull();
    cleanup();
    show(meeting({ poker, you: { can: ['music.control'] } }));
    expect(screen.queryByRole('button', { name: 'Включить музыку' })).toBeNull();
    cleanup();
    const room = meeting({ poker });
    show(room);
    fireEvent.click(screen.getByRole('button', { name: 'Не предлагать до конца встречи' }));
    expect(screen.queryByRole('button', { name: 'Включить музыку' })).toBeNull();
    cleanup();
    // Слой сцены собрали заново (другая раскладка) — предложение не вернулось.
    show(room);
    expect(screen.queryByRole('button', { name: 'Включить музыку' })).toBeNull();
  });
});

describe('мини-плеер', () => {
  const withMusic = (hearing: Hearing = {}) =>
    meeting(
      { poker, participants: [person('me', { owner: true }), person('bot', { service: 'music' })] },
      hearing,
    );
  const playerOf = (room: Meeting) =>
    (room.media as unknown as { music: { state: Store<MusicPlayerState> } }).music.state;
  /** Трек без исполнителя: полоса показывает под названием то, что со звуком. */
  const nameless = (patch: Partial<MusicState> = {}): MusicState => ({
    ...PLAYING,
    queue: [{ ...PLAYING.queue[0]!, artist: '' }, PLAYING.queue[1]!],
    ...patch,
  });

  it('музыка с устройства подгружается — «Подгружается» вместо исполнителя и без эквалайзера; способ — в data-music-mode', async () => {
    serve();
    const room = withMusic({ mode: 'local', player: { buffering: true } });
    show(room);
    const bar = await screen.findByRole('group', { name: 'Мини-плеер' });
    expect(bar).toHaveClass('music-mini');
    expect(bar).toHaveAttribute('data-music-mode', 'local');
    expect(bar).toHaveTextContent('Подгружается');
    expect(bar).not.toHaveTextContent('Young Jeezy');
    expect(bar.querySelector('.music-eq')).toBeNull();
    expect(bar).not.toHaveAttribute('data-playing');
    // Данные пришли — звук идёт: снова исполнитель и эквалайзер.
    act(() => playerOf(room).set({ ...playerOf(room).get(), buffering: false }));
    expect(bar).toHaveTextContent('Young Jeezy');
    expect(bar).not.toHaveTextContent('Подгружается');
    expect(bar.querySelector('.music-eq')).not.toBeNull();
  });

  it('живая дорожка: «подгружается» плеера с устройства её не касается, способ — live', async () => {
    serve(nameless());
    show(withMusic({ mode: 'live', player: { buffering: true } }));
    const bar = await screen.findByRole('group', { name: 'Мини-плеер' });
    expect(bar).toHaveAttribute('data-music-mode', 'live');
    expect(bar).toHaveTextContent('Играет');
    expect(bar.querySelector('.music-eq')).not.toBeNull();
  });

  it('издатель не успевает: у живой дорожки — «Источник не успевает», с устройства — «Играет»: бота не слышно', async () => {
    serve(nameless({ status: 'starved' }));
    show(withMusic({ mode: 'live' }));
    let bar = await screen.findByRole('group', { name: 'Мини-плеер' });
    expect(bar).toHaveTextContent('Источник не успевает');
    expect(bar.querySelector('.music-eq')).toBeNull();
    cleanup();
    show(withMusic({ mode: 'local' }));
    bar = await screen.findByRole('group', { name: 'Мини-плеер' });
    expect(bar).toHaveTextContent('Играет');
    expect(bar).not.toHaveTextContent('Источник не успевает');
    expect(bar.querySelector('.music-eq')).not.toBeNull();
  });

  const needleOf = (widget: HTMLElement) =>
    Number((within(widget).getByRole('slider', { name: 'Позиция трека' }) as HTMLInputElement).value);
  const openWidget = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Put On — Young Jeezy — открыть плеер' }));
    return screen.findByRole('dialog', { name: 'Музыка' });
  };

  /*
    Часы службы уже учитывают запас живой дорожки: издатель идёт впереди часов на свою фору
    (`playback.PUBLISHER_LEAD_MS`, ≈ 0,8 с), и её съедают запуск ffmpeg, сеть и буфер слушателя (0,6 с). Вычесть
    запас ещё раз — игла на 0,6 с позади звука.
  */
  it('игла — по общим часам службы: и у живой дорожки с запасом 600 мс, и с устройства', async () => {
    const clock = { trackId: 'a', position: 30, anchor: 1_000_000, paused: false, url: null, next: null };
    for (const hearing of [
      { mode: 'live', behindMs: 600 },
      { mode: 'local', behindMs: 0 },
    ] as const) {
      serve({ ...PLAYING, clock });
      show(withMusic({ ...hearing, clockNow: () => 1_005_000 }));
      const widget = await openWidget();
      expect(needleOf(widget)).toBe(35);
      expect(widget).toHaveTextContent('0:35');
      cleanup();
    }
  });

  /*
    Пока часы не сверены — позиция из ответа плюс прошедшее. У службы с часами издатель идёт впереди часов на
    свою фору (`playback.PUBLISHER_LEAD_MS`, ≈ 0,8 с — от команды до звука у слушателя живой дорожки), и сообщает
    место впереди на столько же; из неё вычитается эта фора, а не запас буфера: сверка кончилась — игла не прыгает.
    Фора — замер (копия службы сверяется в `core/services.test.ts`), поэтому место издателя — от константы.
  */
  it('часы не сверены — позиция издателя минус его фора; сверились — игла на том же месте', async () => {
    const clock = { trackId: 'a', position: 30, anchor: 1_000_000, paused: false, url: null, next: null };
    serve({ ...PLAYING, position: 30 + MUSIC_PUBLISHER_LEAD_MS / 1000, clock });
    let server: number | null = null;
    const started = Date.now();
    show(withMusic({ behindMs: 600, clockNow: () => server }));
    const widget = await openWidget();
    const before = needleOf(widget);
    expect(before).toBeGreaterThanOrEqual(30);
    // Граница — от прошедшего на деле, а не 0,5 с: под нагрузкой полного прогона открытие виджета дольше полсекунды
    // (30,526 при пороге 30,5). Не вычтенная фора издателя (≈ 0,8 с) всё равно выходит за эту границу.
    expect(before).toBeLessThan(30 + (Date.now() - started) / 1000 + 0.1);
    server = 1_000_000 + (Date.now() - started);
    await waitFor(() => expect(needleOf(widget)).not.toBe(before), { timeout: 2000 });
    expect(Math.abs(needleOf(widget) - before)).toBeLessThan(0.5);
  });

  it('перемотка: игла сразу на месте перемотки и не прыгает ни на ответе, ни до старта по часам', async () => {
    let server = 1_005_000;
    const clock = { trackId: 'a', position: 30, anchor: 1_000_000, paused: false, url: null, next: null };
    // Служба ставит место перемотки и назначает старт на 1,5 с вперёд.
    const answer = {
      ...PLAYING,
      revision: 3,
      position: 100,
      clock: { ...clock, position: 100, anchor: server + 1500 },
    };
    const writes = serve({ ...PLAYING, clock }, answer);
    show(withMusic({ behindMs: 600, clockNow: () => server }));
    const widget = await openWidget();
    expect(needleOf(widget)).toBe(35);
    const slider = within(widget).getByRole('slider', { name: 'Позиция трека' });
    fireEvent.input(slider, { target: { value: '100' } });
    fireEvent.change(slider);
    // До ответа службы — предсказание нажатия: стоящие часы на месте перемотки.
    expect(needleOf(widget)).toBe(100);
    await waitFor(() => expect(writes.at(-1)?.body).toMatchObject({ action: 'seek', position: 100 }));
    // Ответ службы пришёл: её часы, старт впереди — игла стоит на месте перемотки.
    await waitFor(() => expect(widget).toHaveTextContent('1:40'));
    expect(needleOf(widget)).toBe(100);
    server += 2000;
    await waitFor(() => expect(needleOf(widget)).toBe(100.5), { timeout: 2000 });
  });

  it('«пауза» до ответа службы: игла стоит там, где была по часам, а не на позиции из последнего ответа', async () => {
    const clock = { trackId: 'a', position: 30, anchor: 1_000_000, paused: false, url: null, next: null };
    // Позиция из ответа отстала от часов: с долгим опросом ей бывает и 20 с.
    serve({ ...PLAYING, position: 12, clock });
    show(withMusic({ clockNow: () => 1_005_000 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Put On — Young Jeezy — открыть плеер' }));
    const widget = await screen.findByRole('dialog', { name: 'Музыка' });
    const needle = () =>
      Number((within(widget).getByRole('slider', { name: 'Позиция трека' }) as HTMLInputElement).value);
    expect(needle()).toBe(35);
    fireEvent.click(within(widget).getByRole('button', { name: 'Пауза музыки' }));
    expect(within(widget).getByRole('button', { name: 'Продолжить музыку' })).toBeInTheDocument();
    expect(needle()).toBeGreaterThanOrEqual(35);
    expect(needle()).toBeLessThan(36);
  });

  /*
    Плеер с устройства обновляет своё состояние каждый такт (расхождение, запас — четыре раза в секунду). Виджету
    и полосе из него нужна только подгрузка: иначе поиск и очередь перерисовывались бы четыре раза в секунду.
  */
  it('расхождение и запас плеера с устройства не перерисовывают ни полосу, ни виджет; подгрузка — перерисовывает', async () => {
    serve();
    const room = withMusic({ mode: 'local' });
    let commits = 0;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <Profiler id="music" onRender={() => commits++}>
        <QueryClientProvider client={client}>
          <StageOverlay meeting={room} onOpenServices={vi.fn()} />
        </QueryClientProvider>
      </Profiler>,
    );
    await openWidget();
    const player = playerOf(room);
    const before = commits;
    act(() => player.set({ ...player.get(), driftMs: 5, driftAvgMs: 4, aheadS: 20, stalls: 1 }));
    expect(commits).toBe(before);
    act(() => player.set({ ...player.get(), buffering: true }));
    expect(commits).toBeGreaterThan(before);
    expect(screen.getByRole('group', { name: 'Мини-плеер' })).toHaveTextContent('Подгружается');
  });

  it('ползунок громкости в виджете — громкость бота музыки у этого слушателя, как у живой дорожки', async () => {
    serve();
    const room = withMusic({ mode: 'local' });
    show(room);
    fireEvent.click(await screen.findByRole('button', { name: 'Put On — Young Jeezy — открыть плеер' }));
    const widget = await screen.findByRole('dialog', { name: 'Музыка' });
    fireEvent.change(within(widget).getByRole('slider', { name: 'Громкость музыки у вас' }), {
      target: { value: '50' },
    });
    expect(room.media.setVolume).toHaveBeenCalledWith('bot', 0.5);
  });

  it('играет трек — название, эквалайзер и ⏮ ⏯ ⏭ прямо над звонком', async () => {
    const writes = serve();
    show(withMusic());
    const bar = await screen.findByRole('group', { name: 'Мини-плеер' });
    expect(bar).toHaveTextContent('Put On');
    expect(bar).toHaveTextContent('Young Jeezy');
    expect(bar.querySelector('.music-eq')).not.toBeNull();
    // Монохром (R128): цвета площадки у полосы нет, шеврона «раскрыть» — тоже.
    expect(bar.getAttribute('style') ?? '').not.toContain('--brand');
    expect(screen.queryByRole('button', { name: 'Открыть плеер' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Пауза музыки' }));
    expect(screen.getByRole('button', { name: 'Продолжить музыку' })).toBeInTheDocument();
    await waitFor(() => expect(writes.at(-1)?.body).toMatchObject({ action: 'pause' }));
    fireEvent.click(screen.getByRole('button', { name: 'Предыдущий трек' }));
    await waitFor(() => expect(writes.at(-1)?.body).toMatchObject({ action: 'previous' }));
    // Быстрые кнопки виджет не открывают — открывает сам трек.
    expect(screen.queryByRole('dialog', { name: 'Музыка' })).toBeNull();
  });

  it('нажатие на трек открывает виджет плеера: площадки, поиск и очередь — без переключения панели', async () => {
    serve();
    const onOpenServices = show(withMusic());
    // Обложка, название и исполнитель — одна кнопка (R128): имя говорит, что откроется.
    const track = await screen.findByRole('button', { name: 'Put On — Young Jeezy — открыть плеер' });
    expect(track).toHaveAttribute('aria-haspopup', 'dialog');
    expect(track).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(track);
    const widget = await screen.findByRole('dialog', { name: 'Музыка' });
    expect(widget.querySelector('[role="tablist"]')).not.toBeNull();
    expect(await screen.findByText('Nights')).toBeInTheDocument();
    expect(onOpenServices).not.toHaveBeenCalled();
  });

  it('зашифрованная встреча: чей это звук, говорят имя полосы и подпись в виджете; в открытой их нет', async () => {
    serve();
    show(withMusic({ e2ee: 1 }));
    const mini = await screen.findByRole('group', { name: 'Музыка, звук сервера' });
    expect(within(mini).queryByText('Звук сервера')).toBeNull();
    fireEvent.click(within(mini).getByRole('button', { name: /открыть плеер$/ }));
    const widget = await screen.findByRole('dialog');
    expect(within(widget).getByText('Звук сервера')).toBeInTheDocument();
    expect(within(widget).getByRole('button', { name: /^Музыку играет сервер Cord/ })).toBeInTheDocument();
    cleanup();
    show(withMusic());
    fireEvent.click(await screen.findByRole('button', { name: /открыть плеер$/ }));
    await screen.findByRole('dialog');
    expect(screen.getByRole('group', { name: 'Мини-плеер' })).toBeInTheDocument();
    expect(screen.queryByText('Звук сервера')).toBeNull();
  });

  it('за столом игры — в шапке стола, а не плашкой поверх сцены (R128)', async () => {
    serve();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <StageOverlay meeting={withMusic()} onOpenServices={vi.fn()} />
        <header data-testid="table-bar">
          <IntegrationBarSlot />
        </header>
      </QueryClientProvider>,
    );
    const bar = await screen.findByRole('group', { name: 'Мини-плеер' });
    expect(screen.getByTestId('table-bar')).toContainElement(bar);
    expect(bar).toHaveAttribute('data-placement', 'bar');
    // Слой над сценой пуст — и диктору его не слышно.
    expect(document.querySelector('.stage-overlay')).toHaveAttribute('aria-hidden', 'true');
  });
});
