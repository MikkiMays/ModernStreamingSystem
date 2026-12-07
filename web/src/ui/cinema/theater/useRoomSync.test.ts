import { act, renderHook } from '@testing-library/react';
import { CATCH_UP_COOLDOWN, NUDGE } from '../../../core/watch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Watch } from '../../../api/types';
import type { Meeting } from '../../../core/meeting';
import type { AdBreak } from './ad-breaks';
import type { Playback } from './engines/playback';
import type { Playhead } from './playhead';
import { SUPPRESS_MS, useEcho, useRoomSync } from './useRoomSync';
import type { Status } from './useSource';

const T0 = 1_790_000_000_000;

const watch = (patch: Partial<Watch> = {}): Watch => ({
  provider: 'youtube',
  kind: 'video',
  contentId: 'dQw4w9WgXcQ',
  title: null,
  openedBy: 'someone',
  paused: false,
  positionMs: 60_000,
  anchorAt: T0,
  revision: 1,
  ...patch,
});

/** `<video>` без медиа: только то, что читает и пишет синхронизация. */
function element(patch: Partial<Record<string, unknown>> = {}) {
  const video = {
    currentTime: 0,
    duration: 212,
    paused: false,
    ended: false,
    readyState: 4,
    playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => 90 },
    play: vi.fn(() => {
      video.paused = false;
      return Promise.resolve();
    }),
    pause: vi.fn(() => {
      video.paused = true;
    }),
    ...patch,
  };
  return video;
}

function room() {
  return {
    serverNow: () => Date.now(),
    command: vi.fn(() => Promise.resolve()),
    media: { report: vi.fn() },
    admission: { participantId: 'me' },
  };
}

type Props = {
  watch: Watch;
  live: boolean;
  canControl: boolean;
  liveBreaks?: AdBreak[];
  rateSafe?: boolean;
  playhead?: Playhead;
};

function setup(video = element(), initial: Partial<Props> = {}, edge?: Partial<Playback>) {
  const meeting = room();
  const playback = { current: (edge ?? null) as Playback | null };
  const wake = vi.fn();
  const setStatus = vi.fn();
  const hook = renderHook(
    (props: Props) => {
      const echo = useEcho();
      return {
        echo,
        sync: useRoomSync({
          ...props,
          meeting: meeting as unknown as Meeting,
          video: { current: video as unknown as HTMLVideoElement },
          playback,
          echo,
          wake,
          setStatus,
        }),
      };
    },
    { initialProps: { watch: watch(), live: false, canControl: true, ...initial } },
  );
  return { hook, video, meeting, playback, wake, setStatus };
}

/**
 * Двойник движка эфира со временем кадра: 30 кусков по 2 с с позиции 0, время эфира у позиции 0 — `base`.
 * По умолчанию общая секунда (часы минус 12 с) в начале теста — на позиции 40 и дальше идёт на секунду в секунду.
 * `shift` — сдвиг времени эфира у куска по номеру (скачок на стыке, если он бывает); время кадра — как у hls.js, по куску.
 */
function clockEngine(
  video: { currentTime: number },
  {
    base = T0 - 52_000,
    edge = 54,
    shift = () => 0,
  }: { base?: number; edge?: number; shift?: (index: number) => number } = {},
) {
  const fragments = Array.from({ length: 30 }, (_, index) => ({
    start: index * 2,
    duration: 2,
    programDateTime: base + index * 2000 + shift(index),
  }));
  return {
    liveSyncPosition: edge,
    reload: vi.fn(),
    get playingDate() {
      const piece = fragments[Math.min(fragments.length - 1, Math.floor(video.currentTime / 2))]!;
      return new Date(piece.programDateTime + (video.currentTime - piece.start) * 1000);
    },
    liveFragments: fragments,
  } satisfies Partial<Playback>;
}

/**
 * `<video>`, который играет сам по часам теста, а каждая перемотка стоит ему `seekMs` мс: декодер перезапускается от
 * ключевого кадра, и всё это время кадр стоит (телевизоры, слабые устройства — R216). `targets` — куда и когда его
 * перематывали; `freeze` — подвисание на `ms` мс; `pulls: false` — скорость ставится, но кадры теряются, и позиция
 * идёт как на 1 (задача 9).
 */
function running(start: number, seekMs: number, pulls = true) {
  const video = element({ currentTime: start });
  let anchor = { position: start, at: Date.now() };
  let rate = 1;
  const targets: { value: number; at: number }[] = [];
  const now = () => anchor.position + (Math.max(0, Date.now() - anchor.at) / 1000) * (pulls ? rate : 1);
  Object.defineProperty(video, 'currentTime', {
    get: now,
    set: (value: number) => {
      targets.push({ value, at: Date.now() });
      anchor = { position: value, at: Date.now() + seekMs };
    },
  });
  Object.defineProperty(video, 'playbackRate', {
    get: () => rate,
    set: (value: number) => {
      anchor = { position: now(), at: Math.max(Date.now(), anchor.at) };
      rate = value;
    },
  });
  const freeze = (ms: number) => {
    anchor = { position: now(), at: Date.now() + ms };
  };
  return { video, targets, freeze };
}

/** Где общая секунда на шкале двойника в момент `at` (по умолчанию в начале теста — на 40). */
const roomAt = (at: number) => 40 + (at - T0) / 1000;

/** Загружено только `[from, to]` секунд. */
const loadedOnly = (from: number, to: number) => ({ length: 1, start: () => from, end: () => to });

/** Сторож позиции, который ждёт данные после перемотки `resumeMs` мс и ни разу не стоял. */
const watcher = (resumeMs: number | null) =>
  ({
    resumeMs,
    resumes: 0,
    lastResumeMs: null,
    stalledMs: () => 0,
    playedMs: () => 60_000,
  }) as unknown as Playhead;

/** Эфир Twitch — площадка с часами комнаты. */
const twitch = (patch: Partial<Props> = {}): Partial<Props> => ({
  live: true,
  watch: watch({ provider: 'twitch', kind: 'channel' }),
  ...patch,
});

/** Проходит `ms` миллисекунд — с тиками синхронизации, если они выпадают на этот отрезок. */
const pass = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
  });

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useRoomSync: свой плеер догоняет комнату раз в секунду', () => {
  it('отстали дальше 2,5 с — перемотка с упреждением, и 1200 мс после неё своё эхо не трогают', async () => {
    const { hook, video } = setup(element({ currentTime: 50 }));
    await pass(1000);
    // Цель — 61 000 мс, догоняем с запасом в 400 мс: пока перемотка доедет, уйдёт ещё столько же.
    expect(video.currentTime).toBeCloseTo(61.4, 6);
    expect(video.playbackRate).toBe(1);
    expect(hook.result.current.sync.drift).toBe(-11_000);
    expect(hook.result.current.sync.position).toBe(50_000);
    expect(hook.result.current.sync.buffered).toBe(90_000);
    expect(hook.result.current.echo.quiet()).toBe(true);

    video.currentTime = 50;
    await pass(1000);
    // Окно ещё идёт (перемотка была 1000 мс назад, окно — SUPPRESS_MS): это наше эхо, не трогаем.
    expect(SUPPRESS_MS).toBe(1200);
    expect(video.currentTime).toBe(50);

    await pass(1000);
    // Только что догоняли (R216): следующая перемотка — не раньше CATCH_UP_COOLDOWN, а не очередью раз в
    // секунду. Пока — скорость (если она честная), картинка остаётся там, где её уже грузят.
    expect(video.currentTime).toBe(50);
    expect(video.playbackRate).toBeCloseTo(1 + NUDGE, 6);
    await pass(CATCH_UP_COOLDOWN - 2000);
    expect(video.currentTime).toBeCloseTo(67.4, 6);
  });

  it('разошлись меньше чем на 2,5 с — подтяжка скоростью, и окна тишины после неё нет', async () => {
    const { hook, video } = setup(element({ currentTime: 60 }));
    await pass(1000);
    // Цель 61 000, мы на 60 000: отстаём на секунду — чуть быстрее.
    expect(video.playbackRate).toBe(1 + NUDGE);
    expect(hook.result.current.echo.quiet()).toBe(false);

    // Через секунду уже далеко позади — и перемотка случается сразу, без ожидания окна.
    video.currentTime = 40;
    await pass(1000);
    expect(video.currentTime).toBeCloseTo(62.4, 6);
    expect(video.playbackRate).toBe(1);

    // После перемотки окно тишины: тик через секунду молчит, следующий видит, что мы впереди на
    // секунду (цель 64 000, мы на 65 000), — и чуть притормаживает.
    video.currentTime = 65;
    await pass(1000);
    expect(video.playbackRate).toBe(1);
    await pass(1000);
    expect(video.playbackRate).toBe(1 - NUDGE);
  });

  it('комната играет, а мы стоим — play; браузер не дал — «Смотреть вместе» вместо пульта', async () => {
    const { video, setStatus } = setup(element({ currentTime: 61, paused: true }));
    await pass(1000);
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(setStatus).not.toHaveBeenCalled();

    video.paused = true;
    video.play.mockImplementationOnce(() => Promise.reject(new Error('NotAllowedError')));
    await pass(2000);
    expect(video.play).toHaveBeenCalledTimes(2);
    const update = setStatus.mock.calls[0]![0] as (current: Status) => Status;
    expect(update('ready')).toBe('blocked');
    expect(update('loading')).toBe('loading');
  });

  it('пуск после паузы: отставший включается с секунды комнаты, а не с места, где стоял', async () => {
    // Замер на стенде (задача 11a): пуск доходил до второго за 0,1–1 с, проверка случалась ещё
    // до секунды спустя, и он включался с кадра паузы, отставая на 1,9 с; скорость отыгрывала
    // это 41–43 с.
    const video = element({ currentTime: 30, paused: true });
    const { hook } = setup(video, { watch: watch({ paused: true, positionMs: 30_000 }) });
    await pass(1000);
    expect(video.currentTime).toBe(30);
    // Комнату пустили 900 мс назад: снимок пришёл только сейчас, ближайшая проверка — через секунду.
    hook.rerender({
      watch: watch({ paused: false, positionMs: 30_000, anchorAt: Date.now() - 900, revision: 2 }),
      live: false,
      canControl: true,
    });
    await pass(1000);
    expect(video.play).toHaveBeenCalledTimes(1);
    // Цель — 31 900 мс, и встаём с тем же запасом в 400 мс, что и при перемотке отставшего.
    expect(video.currentTime).toBeCloseTo(32.3, 6);
    expect(video.playbackRate).toBe(1);
    expect(hook.result.current.echo.quiet()).toBe(true);
  });

  it('досмотрели: последний кадр стоит, пока комната сама не вернётся назад', async () => {
    // Раньше `play()` у кончившегося ролика начинал его заново, а проверка тут же отправляла в
    // конец: на стенде оба браузера крутили «первые две секунды — конец» каждые четыре секунды.
    const video = element({ currentTime: 212, paused: true, ended: true });
    const { hook } = setup(video, { watch: watch({ positionMs: 211_500 }) });
    await pass(3000);
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(212);
    // Комната «ушла» за конец ролика, но это не отставание: ни «Догоняем комнату…», ни жёлтой
    // кнопки, а сама кнопка не запускает ролик заново.
    expect(hook.result.current.sync.drift).toBe(0);
    act(() => hook.result.current.sync.resync());
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(212);

    hook.rerender({
      watch: watch({ positionMs: 100_000, anchorAt: Date.now(), revision: 2 }),
      live: false,
      canControl: true,
    });
    await pass(1000);
    expect(video.currentTime).toBeCloseTo(101, 6);
    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it('«включить» после конца — заново с начала, и так же для всех', async () => {
    const video = element({ currentTime: 212, paused: true, ended: true });
    const { hook, meeting } = setup(video, { watch: watch({ paused: true, positionMs: 212_000 }) });
    act(() => hook.result.current.sync.command('watch.play'));
    expect(video.currentTime).toBe(0);
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(meeting.command).toHaveBeenCalledWith('watch.play', undefined, undefined, { positionMs: 0 });
  });

  it('досмотрели вместе с комнатой — `over`: пульт зовёт это «Включить», и включение гасит его сразу', async () => {
    // Комната не на паузе: паузы никто не ставил, её секунда просто ушла за конец ролика.
    const video = element({ currentTime: 212, paused: true, ended: true });
    const { hook, meeting } = setup(video, { watch: watch({ positionMs: 211_500 }) });
    expect(hook.result.current.sync.over).toBe(false);
    await pass(1000);
    expect(hook.result.current.sync.over).toBe(true);

    act(() => hook.result.current.sync.command('watch.play'));
    expect(meeting.command).toHaveBeenCalledWith('watch.play', undefined, undefined, { positionMs: 0 });
    expect(video.currentTime).toBe(0);
    // Не дожидаясь проверки: ролик уже пошёл заново, и пульт не должен ещё секунду звать его «Включить».
    expect(hook.result.current.sync.over).toBe(false);
  });

  it('`over` — только у досмотренного: ни у отставшего с кончившимся роликом, ни у эфира', async () => {
    // Свой ролик кончился, а комната ещё в середине: это расхождение, а не конец.
    const behind = setup(element({ currentTime: 212, paused: true, ended: true }), {
      watch: watch({ positionMs: 100_000, anchorAt: Date.now() }),
    });
    await pass(1000);
    expect(behind.hook.result.current.sync.over).toBe(false);

    const live = setup(element({ currentTime: 212, paused: true, ended: true }), {
      live: true,
      watch: watch({ kind: 'channel' }),
    });
    await pass(1000);
    expect(live.hook.result.current.sync.over).toBe(false);
  });

  it('подтяжка, которая не двигает картинку, через пять секунд уступает перемотке', async () => {
    // Задача 9: на 1,05 устройство теряло кадры и шло в 1,003 реального времени — полторы секунды
    // отставания уходили бы так восемь минут. Здесь скорость «стоит», а кадры идут как шли.
    const video = element({ currentTime: 60 });
    const { hook } = setup(video);
    await pass(1000);
    expect(video.playbackRate).toBe(1 + NUDGE);
    for (let second = 0; second < 5; second++) {
      video.currentTime += 1;
      await pass(1000);
    }
    expect(video.playbackRate).toBe(1 + NUDGE);
    video.currentTime += 1;
    await pass(1000);
    // Цель 67 000, мы на 66 000: перемотка с тем же запасом, что и у большого разрыва.
    expect(video.currentTime).toBeCloseTo(67.4, 6);
    expect(video.playbackRate).toBe(1);
    expect(hook.result.current.echo.quiet()).toBe(true);
  });

  it('перевод своих часов назад посреди подтяжки не снимает её с присмотра', async () => {
    // Часы сервера здесь верные (поправку перемерили), а свои переводят на час назад.
    const video = element({ currentTime: 60 });
    const { meeting } = setup(video);
    const origin = performance.now();
    meeting.serverNow = () => T0 + (performance.now() - origin);
    await pass(1000);
    video.currentTime += 1;
    await pass(1000);
    vi.setSystemTime(Date.now() - 3_600_000);
    for (let second = 0; second < 5; second++) {
      video.currentTime += 1;
      await pass(1000);
    }
    expect(video.currentTime).toBeCloseTo(67.4, 6);
    expect(video.playbackRate).toBe(1);
  });

  it('подтяжка, которая тянет, так и доводит до цели — без единой перемотки', async () => {
    const video = element({ currentTime: 60 });
    setup(video);
    await pass(1000);
    expect(video.playbackRate).toBe(1 + NUDGE);
    let expected = 60;
    for (let second = 0; second < 25; second++) {
      const step = video.playbackRate;
      video.currentTime += step;
      expected += step;
      await pass(1000);
    }
    expect(video.currentTime).toBeCloseTo(expected, 6);
    expect(video.playbackRate).toBe(1);
  });

  it('комната на паузе, а мы играем — пауза ровно в её секунде', async () => {
    const { hook, video } = setup(element({ currentTime: 29, playbackRate: 1.05 }), {
      watch: watch({ paused: true, positionMs: 30_000 }),
    });
    await pass(1000);
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(video.playbackRate).toBe(1);
    expect(video.currentTime).toBe(30);
    // На паузе расхождение не показывают: догонять нечего, пока никто не играет.
    expect(hook.result.current.sync.drift).toBe(0);
  });

  it('пока `<video>` не готов, его не двигают', async () => {
    const { video } = setup(element({ currentTime: 5, readyState: 1 }));
    await pass(3000);
    expect(video.currentTime).toBe(5);
    expect(video.play).not.toHaveBeenCalled();
  });

  it('своё эхо в комнату не уходит, а нажатие человека — уходит', async () => {
    const { hook, meeting } = setup(element({ currentTime: 30, paused: true }), {
      watch: watch({ paused: true, positionMs: 30_000 }),
    });
    act(() => hook.result.current.echo.suppress());
    hook.result.current.sync.played();
    expect(meeting.command).not.toHaveBeenCalled();

    await pass(SUPPRESS_MS);
    act(() => hook.result.current.sync.played());
    expect(meeting.command).toHaveBeenCalledWith('watch.play', undefined, undefined, { positionMs: 30_000 });
  });

  it('остановку человека рассылает, а конец ролика, эфир и чужие руки — нет', async () => {
    const video = element({ currentTime: 61 });
    const { hook, meeting } = setup(video);
    act(() => hook.result.current.sync.paused());
    expect(meeting.command).toHaveBeenLastCalledWith('watch.pause', undefined, undefined, {
      positionMs: 61_000,
    });
    await pass(SUPPRESS_MS);
    meeting.command.mockClear();
    video.ended = true;
    act(() => hook.result.current.sync.paused());
    video.ended = false;
    hook.rerender({ watch: watch(), live: true, canControl: true });
    act(() => hook.result.current.sync.paused());
    hook.rerender({ watch: watch(), live: false, canControl: false });
    act(() => hook.result.current.sync.paused());
    expect(meeting.command).not.toHaveBeenCalled();
  });

  it('эфир: отставание от края видно числом, а дальше двенадцати секунд — прыжок к краю', async () => {
    const edge = { liveSyncPosition: 100 } as Partial<Playback>;
    const { hook, video } = setup(
      element({ currentTime: 95 }),
      { live: true, watch: watch({ kind: 'channel' }) },
      edge,
    );
    await pass(1000);
    expect(hook.result.current.sync.lag).toBe(5);
    expect(video.currentTime).toBe(95);

    video.currentTime = 80;
    await pass(1000);
    expect(hook.result.current.sync.lag).toBe(20);
    expect(video.currentTime).toBe(100);
    expect(hook.result.current.echo.quiet()).toBe(true);
  });

  it('«встать на секунду комнаты»: запись — к цели, эфир — к краю или заново с края', async () => {
    const video = element({ currentTime: 10, paused: true });
    const { hook } = setup(video);
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(60);
    expect(video.play).toHaveBeenCalledTimes(1);

    const reload = vi.fn();
    const live = setup(element({ currentTime: 10 }), { live: true }, { reload } as Partial<Playback>);
    act(() => live.hook.result.current.sync.resync());
    expect(reload).toHaveBeenCalledOnce();
    live.playback.current = { liveSyncPosition: 42 } as Playback;
    act(() => live.hook.result.current.sync.resync());
    expect(live.video.currentTime).toBe(42);
  });

  it('площадка без часов комнаты — LIVE к краю (`liveSyncPosition`) и назад тоже, как до 07.12', () => {
    // Время кадра есть, но площадки нет в `LIVE_DELAY_S`: часы комнаты не включаются.
    const video = element({ currentTime: 18, paused: true });
    const engine = clockEngine(video, { edge: 10 });
    const { hook } = setup(video, { live: true, watch: watch({ kind: 'channel' }) }, engine);
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(10);
    expect(engine.reload).not.toHaveBeenCalled();
    expect(video.play).toHaveBeenCalledTimes(1);

    (engine as { liveSyncPosition: number }).liveSyncPosition = 30;
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(30);
  });

  it('нажатие пультом: сначала комнате, одно за раз, и только у кого есть право', async () => {
    const video = element({ currentTime: 61 });
    const { hook, meeting, wake } = setup(video);
    act(() => hook.result.current.sync.command('watch.seek', 5000));
    expect(video.currentTime).toBe(5);
    expect(wake).toHaveBeenCalled();
    expect(meeting.command).toHaveBeenCalledWith('watch.seek', undefined, undefined, { positionMs: 5000 });
    // Пока первая команда в пути, вторая не уходит.
    act(() => hook.result.current.sync.command('watch.pause'));
    expect(meeting.command).toHaveBeenCalledTimes(1);
    await act(async () => {});
    act(() => hook.result.current.sync.skip(-15000));
    expect(meeting.command).toHaveBeenLastCalledWith('watch.seek', undefined, undefined, { positionMs: 0 });

    const guest = setup(element(), { canControl: false });
    act(() => guest.hook.result.current.sync.command('watch.play'));
    expect(guest.meeting.command).not.toHaveBeenCalled();
  });

  it('метаданные: встать туда, где комната, а открывшему — включить через полсекунды, один раз на видео', async () => {
    const video = element({ currentTime: 0, paused: true });
    const opened = watch({ paused: true, positionMs: 0, openedBy: 'me' });
    const { hook, meeting } = setup(video, { watch: opened });
    act(() => hook.result.current.sync.loaded());
    expect(hook.result.current.sync.duration).toBe(212_000);
    await pass(499);
    expect(meeting.command).not.toHaveBeenCalled();
    await pass(1);
    expect(meeting.command).toHaveBeenCalledWith('watch.play', undefined, undefined, { positionMs: 0 });

    await act(async () => {});
    act(() => hook.result.current.sync.loaded());
    await pass(600);
    expect(meeting.command).toHaveBeenCalledTimes(1);

    // Другое видео — снова «открывший включает», и расхождение начинается с нуля.
    hook.rerender({ watch: { ...opened, contentId: 'aqz-KE-bpKQ' }, live: false, canControl: true });
    act(() => hook.result.current.sync.loaded());
    await pass(500);
    expect(meeting.command).toHaveBeenCalledTimes(2);
  });
});

/*
  Часы эфира комнаты (`live-clock.ts`): у Twitch все устройства на одной секунде — часы службы минус 12 с.
  Владелец 07.12.2026: «кнопка Live всегда должна работать», «все могли встать на одну секунду … это важно».
*/
describe('useRoomSync: эфир с часами комнаты — все на одной секунде', () => {
  it('позади на 5 с — одна перемотка на общую секунду, дальше вровень', async () => {
    const video = element({ currentTime: 36 });
    const { hook } = setup(video, twitch(), clockEngine(video));
    await pass(1000);
    // Через секунду общая секунда — на позиции 41; место загружено — 0,4 с на перезапуск декодера, пока свой промах
    // не мерили (как `CATCH_UP_LEAD` у записи).
    expect(video.currentTime).toBeCloseTo(41.4, 9);
    expect(video.playbackRate).toBe(1);
    expect(hook.result.current.sync.lag).toBe(5);
    for (let second = 0; second < 3; second++) {
      video.currentTime += 1;
      await pass(1000);
    }
    expect(video.currentTime).toBeCloseTo(44.4, 9);
    expect(hook.result.current.sync.lag).toBe(0);
  });

  it('впереди на 0,8 с — скорость 0,95, а у самой общей секунды — снова 1', async () => {
    const video = element({ currentTime: 41.8 });
    const { hook } = setup(video, twitch(), clockEngine(video));
    await pass(1000);
    expect(video.playbackRate).toBe(0.95);
    expect(video.currentTime).toBe(41.8);
    // Подтяжка — не команда плееру: окна тишины после неё нет.
    expect(hook.result.current.echo.quiet()).toBe(false);
    expect(hook.result.current.sync.lag).toBe(0);
    video.currentTime = 42.1;
    await pass(1000);
    expect(video.playbackRate).toBe(1);
    expect(video.currentTime).toBe(42.1);
  });

  it('впереди на 2 с, а общая секунда в буфере, — перемотка назад ровно на неё, и без честной скорости тоже', async () => {
    // Решение контролёра 07.12.2026: перемотка внутри загруженного дешёвая — дальше 1 с не тянем минуту скоростью.
    const video = element({ currentTime: 43 });
    setup(video, twitch({ rateSafe: false }), clockEngine(video));
    await pass(1000);
    expect(video.currentTime).toBeCloseTo(41.4, 9);
    expect(video.playbackRate).toBe(1);
  });

  it('впереди на 2 с, а общей секунды в буфере нет, — скорость 0,95', async () => {
    const video = element({ currentTime: 43, buffered: loadedOnly(42, 90) });
    setup(video, twitch(), clockEngine(video));
    await pass(1000);
    expect(video.currentTime).toBe(43);
    expect(video.playbackRate).toBe(0.95);
  });

  it('отставание — от общей секунды, а не от своего края: к краю сам не прыгает', async () => {
    // Край в 13 с впереди (дальше прежних 12 с автопрыжка), но устройство на общей секунде.
    const video = element({ currentTime: 41 });
    const { hook } = setup(video, twitch(), clockEngine(video));
    await pass(1000);
    expect(hook.result.current.sync.lag).toBe(0);
    expect(video.currentTime).toBe(41);
  });

  it('вперёд через начало рекламы автоматика не перематывает — только скорость', async () => {
    const video = element({ currentTime: 35 });
    setup(video, twitch({ liveBreaks: [{ start: 38, end: 50 }] }), clockEngine(video));
    await pass(1000);
    expect(video.currentTime).toBe(35);
    expect(video.playbackRate).toBe(1.05);
  });

  it('назад мимо рекламы автоматика не перематывает: смотреть её начало снова нельзя', async () => {
    // Мы в рекламе, общая секунда — до неё: назад — значит смотреть её начало снова.
    const video = element({ currentTime: 46 });
    setup(video, twitch({ liveBreaks: [{ start: 43, end: 60 }] }), clockEngine(video));
    await pass(1000);
    expect(video.currentTime).toBe(46);
    expect(video.playbackRate).toBe(0.95);
  });

  it('скорость менять нельзя, общая секунда вне буфера — до 3 с ничего, дальше перемотка с упреждением', async () => {
    const video = element({ currentTime: 39, buffered: loadedOnly(0, 39.5) });
    setup(video, twitch({ rateSafe: false }), clockEngine(video));
    await pass(1000);
    expect(video.playbackRate).toBe(1);
    expect(video.currentTime).toBe(39);
    video.currentTime = 30;
    await pass(1000);
    // Место не загружено: 0,4 с упреждения (своё ожидание данных ещё не мерили).
    expect(video.currentTime).toBeCloseTo(42.4, 9);
  });

  it('скорость менять нельзя, общая секунда в буфере — перемотка уже дальше 1 с', async () => {
    const video = element({ currentTime: 39 });
    setup(video, twitch({ rateSafe: false }), clockEngine(video));
    await pass(1000);
    expect(video.currentTime).toBeCloseTo(41.4, 9);
  });

  it('перемотка вперёд с упреждением не перескакивает начало рекламы', async () => {
    // Позади на 6 с, реклама с T + 1, место не загружено, ожидание данных 1,5 с: было приземление в T + 1,9.
    const video = element({ currentTime: 35, buffered: loadedOnly(0, 36) });
    setup(
      video,
      twitch({ liveBreaks: [{ start: 42, end: 60 }], playhead: watcher(1500) }),
      clockEngine(video),
    );
    await pass(1000);
    expect(video.currentTime).toBe(42);
  });

  it('подтяжка, которая не тянет, через пять секунд уступает перемотке — без мигания скорости', async () => {
    // Устройство теряет кадры: на 1,05 расхождение не сокращается (задача 9 у записи).
    const video = element({ currentTime: 40.2 });
    setup(video, twitch(), clockEngine(video));
    await pass(1000);
    expect(video.playbackRate).toBe(1.05);
    for (let second = 0; second < 5; second++) {
      video.currentTime += 1;
      await pass(1000);
      expect(video.playbackRate).toBe(1.05);
    }
    video.currentTime += 1;
    await pass(1000);
    expect(video.currentTime).toBeCloseTo(47.4, 9);
    expect(video.playbackRate).toBe(1);
  });

  it('общая секунда в пропуске времени на стыке — ничего: не возвращаемся раз за разом на начало следующего куска', async () => {
    // С куска 20 время эфира на 5 с впереди (скачок на входе в рекламу, если он бывает): общая секунда — в пропуске.
    const video = element({ currentTime: 44 });
    setup(video, twitch(), clockEngine(video, { shift: (index) => (index >= 20 ? 5000 : 0) }));
    await pass(1000);
    expect(video.currentTime).toBe(44);
    expect(video.playbackRate).toBe(1);
  });

  it('перемотка вдогонку — не чаще раза в шесть секунд: между ними скорость', async () => {
    const video = element({ currentTime: 36 });
    setup(video, twitch(), clockEngine(video));
    await pass(1000);
    expect(video.currentTime).toBeCloseTo(41.4, 9);
    // Перемотка встала без задержки — через 2 с на 43,4 (промах 0): следующая — уже без поправки.
    video.currentTime = 43.4;
    await pass(2000);
    // Снова отстали (подвисание): сразу второй перемотки нет — сначала скорость.
    video.currentTime = 38;
    await pass(1000);
    expect(video.currentTime).toBe(38);
    expect(video.playbackRate).toBe(1.05);
    await pass(CATCH_UP_COOLDOWN - 3000);
    expect(video.currentTime).toBe(47);
    expect(video.playbackRate).toBe(1);
  });

  /*
    Круг перемоток у медленной перемотки (повторная проверка 07.12.2026): перемотка в загруженное встаёт в T, но
    декодер перезапускается от ключевого кадра, и устройство оказывается на эту задержку позади — без честной скорости
    при задержке больше 1 с это снова перемотка, раз в 6–7 с, без конца.
  */
  it('перемотка стоит 1,5 с: одна перемотка, промах больше 1 с — и дальше тишина, а не круг', async () => {
    const { video, targets } = running(38, 1500);
    setup(video, twitch({ rateSafe: false }), clockEngine(video));
    for (let second = 0; second < 30; second++) await pass(1000);
    expect(targets.length).toBeLessThanOrEqual(2);
    expect(targets.at(-1)!.at).toBeLessThan(T0 + 10_000);
  });

  it('перемотка стоит 1,5 с, а скорость не тянет: неподтянувшаяся скорость не зовёт перемотку по кругу', async () => {
    // Слабое устройство с «честной» скоростью: на 1,05 теряет кадры, и `catchUp` звал бы перемотку раз в 6–7 с.
    const { video, targets } = running(38, 1500, false);
    setup(video, twitch(), clockEngine(video));
    for (let second = 0; second < 30; second++) await pass(1000);
    expect(targets.length).toBeLessThanOrEqual(2);
    expect(targets.at(-1)!.at).toBeLessThan(T0 + 10_000);
  });

  it('перемотка стоит 0,3 с: следующая целится с поправкой на свой промах — и круга нет', async () => {
    const { video, targets, freeze } = running(38, 300);
    setup(video, twitch(), clockEngine(video));
    await pass(10_000);
    expect(targets).toHaveLength(1);
    // Первая — с поправкой 0,4 с, пока промах не мерили.
    expect(targets[0]!.value).toBeCloseTo(roomAt(targets[0]!.at) + 0.4, 9);
    freeze(2500);
    for (let second = 0; second < 20; second++) await pass(1000);
    expect(targets).toHaveLength(2);
    // Вторая — с поправкой на измеренный промах 0,3 с.
    expect(targets[1]!.value).toBeCloseTo(roomAt(targets[1]!.at) + 0.3, 6);
    expect(Math.abs(video.currentTime - roomAt(Date.now()))).toBeLessThan(0.4);
  });

  it('LIVE у устройства «на своём краю», но позади комнаты на 3 с — на общую секунду', () => {
    const video = element({ currentTime: 37 });
    const { hook } = setup(video, twitch(), clockEngine(video, { edge: 37 }));
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(40);
    expect(video.playbackRate).toBe(1);
  });

  it('LIVE вперёд — и через рекламу: сеанс у комнаты один, реклама ему уже показана', () => {
    const video = element({ currentTime: 30 });
    const { hook } = setup(video, twitch({ liveBreaks: [{ start: 32, end: 36 }] }), clockEngine(video));
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(40);
  });

  it('LIVE назад, а общая секунда в рекламе, — позиция не уходит внутрь рекламы', () => {
    const video = element({ currentTime: 47 });
    const { hook } = setup(video, twitch({ liveBreaks: [{ start: 38, end: 44 }] }), clockEngine(video));
    act(() => hook.result.current.sync.resync());
    // Конец рекламы: ближе к комнате, не входя в неё.
    expect(video.currentTime).toBe(44);
    // Сами в рекламе впереди комнаты: назад — значит смотреть её снова; не трогаем.
    video.currentTime = 42;
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(42);
    // Без рекламы на пути — назад ровно на общую секунду.
    hook.rerender({ ...(twitch() as Props), canControl: true, liveBreaks: [] });
    video.currentTime = 47;
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(40);
  });

  it('метаданные: опоздавший встаёт сразу на общую секунду — и в рекламе, которую смотрит комната', () => {
    // Движок начал у своего края; комната сейчас в рекламе — своей рекламы у опоздавшего нет, сеанс общий.
    const video = element({ currentTime: 52, paused: true });
    const { hook } = setup(video, twitch({ liveBreaks: [{ start: 30, end: 45 }] }), clockEngine(video));
    act(() => hook.result.current.sync.loaded());
    // Место загружено — 0,4 с на первый кадр, как у записи.
    expect(video.currentTime).toBeCloseTo(40.4, 9);
  });

  it('метаданные: кусок пришёл быстрее запаса — опоздавший не мотает назад сразу, остаток добирает скоростью', async () => {
    // Запас на первую загрузку 1,4 с, а кусок пришёл почти сразу: на первой проверке впереди больше 1 с.
    const video = element({ currentTime: 25, paused: true, buffered: loadedOnly(24, 31) });
    const { hook } = setup(video, twitch(), clockEngine(video));
    act(() => hook.result.current.sync.loaded());
    expect(video.currentTime).toBeCloseTo(41.4, 9);
    video.buffered = loadedOnly(0, 90);
    video.currentTime = 43.4;
    await pass(2000);
    // Было: перемотка назад на 42 — видимый повтор. Пауза перемоток после `loaded` — 6 с, а пока — скорость.
    expect(video.currentTime).toBeCloseTo(43.4, 9);
    expect(video.playbackRate).toBe(0.95);
  });

  it('метаданные: место общей секунды не загружено — встаём с запасом на свою первую загрузку, как запись', () => {
    // Было: ровно в T — и ожидание куска (0,5–3 с) оставляло опоздавшего позади, а догонял он скоростью минуту.
    const late = element({ currentTime: 25, paused: true, buffered: loadedOnly(24, 31) });
    const first = setup(late, twitch(), clockEngine(late));
    act(() => first.hook.result.current.sync.loaded());
    expect(late.currentTime).toBeCloseTo(41.4, 9);

    const measured = element({ currentTime: 25, paused: true, buffered: loadedOnly(24, 31) });
    const second = setup(measured, twitch({ playhead: watcher(2000) }), clockEngine(measured));
    act(() => second.hook.result.current.sync.loaded());
    expect(measured.currentTime).toBeCloseTo(42.4, 9);

    // Запас не перескакивает начало рекламы впереди.
    const ad = element({ currentTime: 25, paused: true, buffered: loadedOnly(24, 31) });
    const third = setup(ad, twitch({ liveBreaks: [{ start: 41, end: 50 }] }), clockEngine(ad));
    act(() => third.hook.result.current.sync.loaded());
    expect(ad.currentTime).toBe(41);
  });

  it('новый сеанс: общая секунда раньше начала окна — стоим на его начале с «Открываем…» и пускаемся ровно с ней', async () => {
    // Окно (преролл нового сеанса) начинается на 5 с позже общей секунды.
    const video = element({ currentTime: 6, paused: true });
    const { hook, setStatus } = setup(video, twitch(), clockEngine(video, { base: T0 - 7000 }));
    act(() => hook.result.current.sync.loaded());
    expect(video.currentTime).toBe(0);
    const hold = setStatus.mock.calls.at(-1)![0] as (current: Status) => Status;
    expect(hold('ready')).toBe('loading');
    await pass(4000);
    expect(video.play).not.toHaveBeenCalled();
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(0);
    // Общая секунда дошла до начала окна — пуск, и «Открываем…» уходит.
    await pass(1000);
    expect(video.play).toHaveBeenCalledTimes(1);
    const release = setStatus.mock.calls.at(-1)![0] as (current: Status) => Status;
    expect(release('loading')).toBe('ready');
    expect(video.currentTime).toBe(0);
  });

  it('в ожидании движок на миг не знает времени кадра — всё равно ждём, без пуска раньше общей секунды', async () => {
    const video = element({ currentTime: 6, paused: true });
    const engine = clockEngine(video, { base: T0 - 7000 });
    const { hook } = setup(video, twitch(), engine);
    act(() => hook.result.current.sync.loaded());
    Object.defineProperty(engine, 'playingDate', { get: () => null });
    await pass(3000);
    expect(video.play).not.toHaveBeenCalled();
    expect(video.paused).toBe(true);
    await pass(2000);
    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it('LIVE в ожидании нового сеанса — на начале окна, без пуска раньше общей секунды', () => {
    const video = element({ currentTime: 6, paused: true });
    const { hook } = setup(video, twitch(), clockEngine(video, { base: T0 - 7000 }));
    act(() => hook.result.current.sync.resync());
    expect(video.currentTime).toBe(0);
    expect(video.play).not.toHaveBeenCalled();
  });
});
