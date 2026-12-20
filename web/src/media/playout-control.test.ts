import { describe, expect, it } from 'vitest';
import { PlayoutController, type PlayoutTrack } from './playout-control';
import { profileFor } from './playout';

type Stat = Record<string, unknown> & { id: string; type: string };
const RATE = 48000;

function statsOf(stats: Stat[]) {
  return new Map(stats.map((s) => [s.id, s])) as unknown as RTCStatsReport;
}
function path(protocol = 'udp', candidateType = 'srflx'): Stat[] {
  return [
    { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
    {
      id: 'pair',
      type: 'candidate-pair',
      state: 'succeeded',
      localCandidateId: 'local',
      remoteCandidateId: 'remote',
      currentRoundTripTime: 0.2,
    },
    { id: 'local', type: 'local-candidate', candidateType, protocol, relayProtocol: protocol },
    { id: 'remote', type: 'remote-candidate', candidateType: 'host', protocol },
  ];
}
function inbound(seconds: number, extra: Record<string, unknown> = {}): Stat {
  return {
    id: 'in',
    type: 'inbound-rtp',
    kind: 'audio',
    timestamp: seconds * 1000,
    totalSamplesReceived: Math.round(seconds * RATE),
    concealedSamples: 0,
    silentConcealedSamples: 0,
    concealmentEvents: 0,
    packetsLost: 0,
    removedSamplesForAcceleration: 0,
    jitterBufferEmittedCount: Math.round(seconds * RATE),
    jitterBufferDelay: 0,
    jitter: 0,
    ...extra,
  };
}

class FakeReceiver {
  jitterBufferTarget = 0;
  writes = 0;
  set target(value: number) {
    this.jitterBufferTarget = value;
  }
}
function track(
  id: string,
  kind: PlayoutTrack['kind'],
  stats: () => RTCStatsReport,
): PlayoutTrack & {
  receiver: FakeReceiver;
} {
  const receiver = new FakeReceiver();
  return {
    id,
    kind,
    receiver: receiver as unknown as RTCRtpReceiver & FakeReceiver,
    stats: async () => stats(),
  } as PlayoutTrack & { receiver: FakeReceiver };
}

describe('контроллер запаса', () => {
  it('заглушённая дорожка (R191): хвост заглушки её выключения не поднимает запас, а знание о ней остаётся', async () => {
    const controller = new PlayoutController();
    let seconds = 0;
    let extra: Record<string, unknown> = {};
    let muted = false;
    const voice = {
      ...track('voice', 'conversation', () => statsOf([...path(), inbound(seconds, extra)])),
      muted: () => muted,
    };
    await controller.tick([voice], 0);
    const start = profileFor('conversation').startMs;
    expect(voice.receiver.jitterBufferTarget).toBe(start);
    // Цифры опроса из живого замера: 51 событие по 1–2 мс.
    muted = true;
    controller.muteChanged('voice');
    seconds = 2;
    extra = { concealedSamples: 44541, silentConcealedSamples: 40320, concealmentEvents: 51 };
    const [report] = await controller.tick([voice], 2000);
    expect(report).toMatchObject({ trouble: 'none', targetMs: start });
    expect(voice.receiver.jitterBufferTarget).toBe(start);
    expect(controller.targetFor('voice')).toBe(start);
  });

  it('в одной комнате разговор остаётся быстрым, а музыка получает секундный запас', async () => {
    const controller = new PlayoutController();
    let seconds = 0;
    const voice = track('voice', 'conversation', () => statsOf([...path(), inbound(seconds)]));
    const music = track('music', 'media', () => statsOf([...path(), inbound(seconds)]));
    await controller.tick([voice, music], 0);
    seconds = 2;
    await controller.tick([voice, music], 2000);
    expect(voice.receiver.jitterBufferTarget).toBe(profileFor('conversation').startMs);
    expect(music.receiver.jitterBufferTarget).toBe(profileFor('media').startMs);
    expect(music.receiver.jitterBufferTarget).toBeGreaterThan(voice.receiver.jitterBufferTarget * 4);
  });

  it('на упорядоченном пути поднимает пол для всех дорожек сразу', async () => {
    const controller = new PlayoutController();
    let protocol = 'udp';
    let type = 'srflx';
    const voice = track('voice', 'conversation', () => statsOf([...path(protocol, type), inbound(0)]));
    await controller.tick([voice], 0);
    expect(controller.link.ordered).toBe(false);
    const direct = voice.receiver.jitterBufferTarget;
    // Сеть отрезала UDP, ICE перешёл на TURN поверх TLS. Прежний запас там бесполезен.
    protocol = 'tls';
    type = 'relay';
    await controller.tick([voice], 2000);
    expect(controller.link.path).toBe('relay-tls');
    expect(voice.receiver.jitterBufferTarget).toBeGreaterThan(direct);
    expect(voice.receiver.jitterBufferTarget).toBeGreaterThanOrEqual(300);
  });

  it('принимать нечего — путь читается по своей отдаче, а приём важнее', async () => {
    const controller = new PlayoutController();
    let sending = 'tcp';
    const outbound = async () => statsOf(path(sending, 'prflx'));
    await controller.tick([], 0, outbound);
    expect(controller.link).toMatchObject({ path: 'direct-tcp', ordered: true, ice: 'unknown' });
    sending = 'udp';
    await controller.tick([], 2000, outbound);
    expect(controller.link.ordered).toBe(false);
    const voice = track('voice', 'conversation', () => statsOf([...path('tls', 'relay'), inbound(0)]));
    await controller.tick([voice], 4000, outbound);
    expect(controller.link.path).toBe('relay-tls');
  });

  it('заглушка в звуке поднимает запас именно у пострадавшей дорожки', async () => {
    const controller = new PlayoutController();
    let broken = false;
    const good = track('good', 'conversation', () => statsOf([...path(), inbound(seconds())]));
    const bad = track('bad', 'conversation', () =>
      statsOf([
        ...path(),
        inbound(
          seconds(),
          broken ? { concealedSamples: 0.02 * seconds() * RATE, concealmentEvents: 5 * seconds() } : {},
        ),
      ]),
    );
    let tickAt = 0;
    const seconds = () => tickAt / 1000;
    await controller.tick([good, bad], tickAt);
    broken = true;
    tickAt = 2000;
    const reports = await controller.tick([good, bad], tickAt);
    expect(reports.find((r) => r.id === 'bad')!.trouble).toBe('jitter');
    expect(bad.receiver.jitterBufferTarget).toBeGreaterThan(good.receiver.jitterBufferTarget);
  });

  /**
   * Это и есть ответ на «картинка отстаёт от звука». Замирания у видео случаются и от
   * перегруженного декодера, а запас против них не помогает — зато уводит кадр от голоса
   * ровно на столько, на сколько его подняли.
   */
  it('видео держится запаса своего звука, а не набирает свой от замираний', async () => {
    const controller = new PlayoutController();
    let at = 0;
    let freezes = 0;
    const frames = () => Math.round(at / 40);
    const camera = {
      ...track('cam', 'video', () =>
        statsOf([
          ...path(),
          {
            id: 'in',
            type: 'inbound-rtp',
            kind: 'video',
            timestamp: at,
            framesDecoded: frames(),
            freezeCount: freezes,
            jitter: 0,
            jitterBufferEmittedCount: frames(),
            jitterBufferDelay: 0,
          },
        ]),
      ),
      group: 'bob:camera',
    };
    const voice = {
      ...track('voice', 'conversation', () => statsOf([...path(), inbound(at / 1000)])),
      group: 'bob:camera',
    };
    await controller.tick([voice, camera], at);
    for (let tick = 0; tick < 10; tick++) {
      at += 2000;
      freezes += 2;
      await controller.tick([voice, camera], at);
    }
    expect(camera.receiver.jitterBufferTarget).toBe(voice.receiver.jitterBufferTarget);

    // Молчащая демонстрация — единственный случай, где видео считает запас само.
    const alone = new PlayoutController();
    const lonely = { ...camera, id: 'screen', group: undefined };
    at = 0;
    freezes = 0;
    await alone.tick([lonely], at);
    const started = lonely.receiver.jitterBufferTarget;
    for (let tick = 0; tick < 5; tick++) {
      at += 2000;
      freezes += 2;
      await alone.tick([lonely], at);
    }
    expect(lonely.receiver.jitterBufferTarget).toBeGreaterThan(started);
  });

  it('новую дорожку обеспечивает запасом сразу, не дожидаясь первой статистики', () => {
    const controller = new PlayoutController();
    const music = track('music', 'media', () => statsOf([]));
    expect(controller.prime(music, 0)).toBe(profileFor('media').startMs);
    expect(music.receiver.jitterBufferTarget).toBe(profileFor('media').startMs);
  });

  it('переподписка сохраняет уже набранный запас, а не начинает с нуля', async () => {
    const controller = new PlayoutController();
    let tickAt = 0;
    const music = track('music', 'media', () =>
      statsOf([
        ...path(),
        inbound(
          tickAt / 1000,
          tickAt ? { concealedSamples: 0.05 * (tickAt / 1000) * RATE, concealmentEvents: 10 } : {},
        ),
      ]),
    );
    await controller.tick([music], 0);
    tickAt = 2000;
    await controller.tick([music], tickAt);
    const raised = controller.targetFor('music');
    expect(raised).toBeGreaterThan(profileFor('media').startMs);
    const again = track('music', 'media', () => statsOf([]));
    expect(controller.prime(again, 4000)).toBe(raised);
  });

  it('участник, переставший быть ботом, не наследует музыкальный запас', async () => {
    const controller = new PlayoutController();
    let tickAt = 0;
    const stats = () => statsOf([...path(), inbound(tickAt / 1000)]);
    await controller.tick([track('one', 'media', stats)], 0);
    tickAt = 2000;
    await controller.tick([track('one', 'media', stats)], tickAt);
    expect(controller.targetFor('one')).toBe(profileFor('media').startMs);
    tickAt = 4000;
    await controller.tick([track('one', 'conversation', stats)], tickAt);
    expect(controller.targetFor('one')).toBe(profileFor('conversation').startMs);
  });

  it('ушедшую дорожку забывает, чтобы не копить состояние комнаты', async () => {
    const controller = new PlayoutController();
    const stats = () => statsOf([...path(), inbound(0)]);
    await controller.tick([track('a', 'conversation', stats), track('b', 'conversation', stats)], 0);
    expect(controller.targets()).toHaveLength(2);
    await controller.tick([track('a', 'conversation', stats)], 2000);
    expect(controller.targets().map((t) => t.id)).toEqual(['a']);
  });

  it('дорожка без статистики никого не роняет и ничего не портит', async () => {
    const controller = new PlayoutController();
    const silent: PlayoutTrack = {
      id: 'silent',
      kind: 'conversation',
      stats: async () => {
        throw new Error('нет отчёта');
      },
    };
    await expect(controller.tick([silent], 0)).resolves.toEqual([]);
  });

  it('отчёты соединений с узлом собираются на каждом опросе — и когда дорожек нет вовсе', async () => {
    const controller = new PlayoutController();
    expect(controller.transports).toEqual([]);
    const own = statsOf(path());
    await controller.tick([], 0, undefined, async () => [{ id: 'publisher', report: own }]);
    expect(controller.reports).toEqual([]);
    expect(controller.transports).toEqual([{ id: 'publisher', report: own }]);
    // Отчёты дорожек при этом — отдельно: счёт приёма по ним не должен задвоиться.
    const voice = track('voice', 'conversation', () => statsOf([...path(), inbound(0)]));
    await controller.tick([voice], 2000, undefined, async () => [{ id: 'publisher', report: own }]);
    expect(controller.reports).toHaveLength(1);
    expect(controller.transports).toHaveLength(1);
  });

  it('соединения не ответили — свидетеля на этом опросе нет, а запас дорожек считается как обычно', async () => {
    const controller = new PlayoutController();
    const voice = track('voice', 'conversation', () => statsOf([...path(), inbound(0)]));
    const own = statsOf(path());
    await controller.tick([voice], 0, undefined, async () => [{ id: 'publisher', report: own }]);
    const decided = await controller.tick([voice], 2000, undefined, async () => {
      throw new Error('нет отчёта');
    });
    expect(decided).toHaveLength(1);
    expect(controller.transports).toEqual([]);
    await controller.tick([voice], 4000);
    expect(controller.transports).toEqual([]);
  });

  it('опрос, которого не дождались, ничего не меняет своим опоздавшим ответом', async () => {
    const controller = new PlayoutController();
    const voice = track('voice', 'conversation', () => statsOf([...path(), inbound(0)]));
    await controller.tick([voice], 0);
    const before = {
      reports: controller.reports,
      link: controller.link,
      target: controller.targetFor('voice'),
    };
    let answer!: (report: RTCStatsReport) => void;
    const slow: PlayoutTrack = {
      id: 'slow',
      kind: 'media',
      stats: () => new Promise<RTCStatsReport>((resolve) => (answer = resolve)),
    };
    const hung = controller.tick([voice, slow], 2000);
    controller.abandon();
    answer(statsOf([...path('tls', 'relay'), inbound(2)]));
    await expect(hung).resolves.toEqual([]);
    expect(controller.reports).toBe(before.reports);
    expect(controller.link).toBe(before.link);
    expect(controller.targets().map((entry) => entry.id)).toEqual(['voice']);
    expect(controller.targetFor('voice')).toBe(before.target);
    // Следующий опрос — обычный.
    await expect(controller.tick([voice], 4000)).resolves.toHaveLength(1);
  });

  it('сброс забывает и путь, и накопленные цели', async () => {
    const controller = new PlayoutController();
    await controller.tick([track('a', 'conversation', () => statsOf([...path(), inbound(0)]))], 0);
    expect(controller.link.path).toBe('direct-udp');
    controller.reset();
    expect(controller.link.path).toBe('unknown');
    expect(controller.targets()).toHaveLength(0);
  });

  /** «Одна секунда для всех» (R03): разная история потерь не разводит слушателей. */
  it('двое слушателей с разными потерями через две минуты отличаются не больше чем на 200 мс', async () => {
    const controller = new PlayoutController();
    let at = 0;
    let lost = 0;
    let events = 0;
    let concealed = 0;
    const clean = track('clean', 'media', () => statsOf([...path(), inbound(at / 1000)]));
    const lossy = track('lossy', 'media', () =>
      statsOf([
        ...path(),
        inbound(at / 1000, { packetsLost: lost, concealmentEvents: events, concealedSamples: concealed }),
      ]),
    );
    await controller.tick([clean, lossy], at);
    for (let tick = 0; tick < 60; tick++) {
      at += 2000;
      lost += 2;
      events += 2;
      concealed += 0.04 * RATE;
      await controller.tick([clean, lossy], at);
    }
    const spread = Math.abs(clean.receiver.jitterBufferTarget - lossy.receiver.jitterBufferTarget);
    expect(spread).toBeLessThanOrEqual(200);
    expect(lossy.receiver.jitterBufferTarget).toBeLessThanOrEqual(profileFor('media').ceilingMs);
  });

  it('опоздавший стартует с 600 мс — как все', () => {
    const controller = new PlayoutController();
    const late = track('late', 'media', () => statsOf([]));
    expect(controller.prime(late, 120000)).toBe(600);
    expect(late.receiver.jitterBufferTarget).toBe(600);
  });
});

describe('замеры дорожек для сводки и сторожа пути', () => {
  it('у замера — чья это дорожка (`group`): замирания камер считаются по людям (К2)', async () => {
    const controller = new PlayoutController();
    const camera = {
      ...track('TR_cam', 'video', () =>
        statsOf([...path('tcp'), { ...inbound(1), kind: 'video', freezeCount: 2 }]),
      ),
      source: 'camera' as const,
      group: 'ann:camera',
    };
    await controller.tick([camera], 0);
    expect(controller.samples).toEqual([
      expect.objectContaining({ id: 'TR_cam', kind: 'video', source: 'camera', group: 'ann:camera' }),
    ]);
  });
});
