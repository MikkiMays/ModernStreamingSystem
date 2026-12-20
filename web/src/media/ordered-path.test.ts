import { describe, expect, it } from 'vitest';
import { LinkMonitor } from './link-quality';
import {
  CALM_MS,
  CameraFreezes,
  cameraStep,
  DIRECT_MS,
  FORGIVE_MS,
  HINT_REPEAT_MS,
  HINT_SHOW_MS,
  MAX_CALM_MS,
  OrderedPath,
  PathHint,
  pathTroubled,
  TROUBLE_JITTER_MS,
  TROUBLE_RTT_MS,
  TROUBLE_WINDOW_MS,
  UNEVEN_JITTER_MS,
  UNEVEN_RTT_MS,
  type PathSample,
} from './ordered-path';

const sample = (patch: Partial<PathSample> = {}): PathSample => ({
  path: 'direct-tcp',
  rttMs: 30,
  jitterMs: 5,
  frozenPeople: 0,
  playingPeople: 2,
  starved: false,
  ...patch,
});
/** Камеры всех, кого принимаем, замерли разом — подпись своего пути. */
const frozen = sample({ frozenPeople: 2, playingPeople: 2 });
const calm = sample();
const udp = sample({ path: 'direct-udp' });

/** Замеры раз в две секунды, как в сессии: `count` штук начиная с `from`; возвращает время после последнего. */
function feed(path: OrderedPath, what: PathSample, from: number, count: number) {
  let now = from;
  for (let i = 0; i < count; i++, now += 2000) path.observe(what, now);
  return now;
}

describe('признаки беды на упорядоченном пути (К2)', () => {
  it('беда — только на TCP/TLS: большой оборот, джиттер, замирания камер разом или голодная отдача', () => {
    expect(pathTroubled(calm)).toBe(false);
    expect(pathTroubled(sample({ rttMs: TROUBLE_RTT_MS }))).toBe(true);
    expect(pathTroubled(sample({ jitterMs: TROUBLE_JITTER_MS }))).toBe(true);
    expect(pathTroubled(frozen)).toBe(true);
    expect(pathTroubled(sample({ starved: true }))).toBe(true);
    expect(pathTroubled(sample({ path: 'relay-tls', frozenPeople: 2 }))).toBe(true);
    expect(pathTroubled(sample({ path: 'relay-tcp', rttMs: null, jitterMs: null }))).toBe(false);
  });

  it('на UDP канал кадр не трогает, как бы плохо ни было (X10 в силе)', () => {
    const bad = { rttMs: 800, jitterMs: 200, frozenPeople: 9, playingPeople: 9, starved: true };
    expect(pathTroubled(sample({ ...bad, path: 'direct-udp' }))).toBe(false);
    expect(pathTroubled(sample({ ...bad, path: 'relay-udp' }))).toBe(false);
    expect(pathTroubled(sample({ ...bad, path: 'unknown' }))).toBe(false);
    const path = new OrderedPath();
    feed(path, sample({ ...bad, path: 'direct-udp' }), 0, 300);
    expect(path.troubled).toBe(false);
  });
});

describe('когда путь считается бедствующим и когда — снова здоровым (К2)', () => {
  it('здоровый TCP — оборот 30 мс, замираний нет — хоть час: не беда', () => {
    const path = new OrderedPath();
    feed(path, calm, 0, 1800);
    expect(path.troubled).toBe(false);
  });

  it('одно замирание — не беда; три плохих замера за полминуты — беда, и об этом сказано один раз', () => {
    const path = new OrderedPath();
    expect(path.observe(frozen, 0)).toBe(false);
    feed(path, calm, 2000, 20);
    expect(path.troubled).toBe(false);
    // Два плохих замера далеко друг от друга и третий — уже за окном первого: всё ещё не беда.
    path.observe(frozen, 100_000);
    path.observe(frozen, 100_000 + TROUBLE_WINDOW_MS - 2000);
    expect(path.observe(frozen, 100_000 + TROUBLE_WINDOW_MS + 2000)).toBe(false);
    expect(path.troubled).toBe(false);
    // Третий внутри окна.
    expect(path.observe(frozen, 100_000 + TROUBLE_WINDOW_MS + 4000)).toBe(true);
    expect(path.troubled).toBe(true);
    expect(path.observe(frozen, 100_000 + TROUBLE_WINDOW_MS + 6000)).toBe(false);
  });

  it('минута без плохих замеров на том же пути — снова здоров; плохой замер начинает минуту заново', () => {
    const path = new OrderedPath();
    let now = feed(path, frozen, 0, 3);
    expect(path.troubled).toBe(true);
    now = feed(path, calm, now, 20);
    path.observe(frozen, now);
    feed(path, calm, now + 2000, CALM_MS / 2000 - 1);
    expect(path.troubled).toBe(true);
    expect(path.observe(calm, now + CALM_MS)).toBe(true);
    expect(path.troubled).toBe(false);
  });

  it('путь стал прямым UDP — здоров через несколько секунд, а не через минуту', () => {
    const path = new OrderedPath();
    const now = feed(path, frozen, 0, 3);
    expect(path.observe(udp, now)).toBe(false);
    expect(path.observe(udp, now + DIRECT_MS - 2000)).toBe(false);
    expect(path.observe(udp, now + DIRECT_MS)).toBe(true);
    expect(path.troubled).toBe(false);
  });

  it('путь неизвестен (отчёт не пришёл) — ничего не меняется: ни беды, ни возврата', () => {
    const path = new OrderedPath();
    const now = feed(path, frozen, 0, 3);
    feed(path, sample({ path: 'unknown', rttMs: null, jitterMs: null }), now, 300);
    expect(path.troubled).toBe(true);
    const fresh = new OrderedPath();
    feed(fresh, sample({ path: 'unknown', frozenPeople: 5, playingPeople: 5 }), 0, 300);
    expect(fresh.troubled).toBe(false);
  });

  it('сорвалось вскоре после возврата — следующий возврат вдвое терпеливее, но не бесконечно', () => {
    const path = new OrderedPath();
    let now = feed(path, frozen, 0, 3);
    // Первый возврат — через минуту.
    now = feed(path, calm, now, CALM_MS / 2000 + 1);
    expect(path.troubled).toBe(false);
    // Срыв сразу после возврата.
    now = feed(path, frozen, now, 3);
    expect(path.troubled).toBe(true);
    now = feed(path, calm, now, CALM_MS / 2000 + 1);
    expect(path.troubled).toBe(true);
    now = feed(path, calm, now, CALM_MS / 2000);
    expect(path.troubled).toBe(false);
    // Срывы подряд: терпение растёт до предела и дальше не растёт.
    for (let i = 0; i < 6; i++) {
      now = feed(path, frozen, now, 3);
      now = feed(path, calm, now, MAX_CALM_MS / 2000 + 1);
      expect(path.troubled).toBe(false);
    }
  });
});

describe('чьи камеры замирали с прошлого замера (К2)', () => {
  const video = (
    id: string,
    source: 'camera' | 'screen' | 'cinema' | undefined,
    freezeCount?: number,
    framesDecoded?: number,
    group?: string,
  ) => ({
    id,
    kind: 'video' as const,
    source,
    group,
    sample: { timestamp: 0, freezeCount, framesDecoded },
  });

  it('считается только камера: показ и кинозал — не признак пути; первый замер дорожки — точка отсчёта', () => {
    const freezes = new CameraFreezes();
    expect(freezes.take([video('TR_a', 'camera', 7, 100), video('TR_s', 'screen', 3, 10)])).toEqual({
      people: 0,
      playing: 0,
    });
    expect(
      freezes.take([
        video('TR_a', 'camera', 9, 150),
        video('TR_s', 'screen', 30, 20),
        video('TR_c', 'cinema', 4, 5),
      ]),
    ).toEqual({ people: 1, playing: 1 });
    expect(freezes.take([video('TR_a', 'camera', 9, 200), video('TR_b', undefined, 5, 10)])).toEqual({
      people: 0,
      playing: 1,
    });
    expect(freezes.take([video('TR_a', 'camera', 10, 250), video('TR_b', undefined, 6, 20)])).toEqual({
      people: 2,
      playing: 2,
    });
  });

  it('счёт — по людям, а не по дорожкам: две дорожки одного человека — один человек', () => {
    const freezes = new CameraFreezes();
    freezes.take([
      video('TR_a1', 'camera', 1, 10, 'ann:camera'),
      video('TR_a2', 'camera', 1, 10, 'ann:camera'),
    ]);
    expect(
      freezes.take([
        video('TR_a1', 'camera', 2, 20, 'ann:camera'),
        video('TR_a2', 'camera', 3, 20, 'ann:camera'),
      ]),
    ).toEqual({ people: 1, playing: 1 });
  });

  it('камера без новых кадров (пауза SFU, спящий слой) не играет: «половина» считается от играющих', () => {
    const freezes = new CameraFreezes();
    freezes.take([video('TR_a', 'camera', 1, 10), video('TR_b', 'camera', 1, 10)]);
    expect(freezes.take([video('TR_a', 'camera', 2, 20), video('TR_b', 'camera', 1, 10)])).toEqual({
      people: 1,
      playing: 1,
    });
  });

  it('счётчик пошёл заново или браузер его не отдаёт (Firefox) — не замирания', () => {
    const freezes = new CameraFreezes();
    freezes.take([video('TR_a', 'camera', 9, 10), video('TR_f', 'camera')]);
    expect(freezes.take([video('TR_a', 'camera', 1, 20), video('TR_f', 'camera')]).people).toBe(0);
    expect(freezes.take([video('TR_a', 'camera', 2, 30)]).people).toBe(1);
  });

  it('звук в счёт не идёт', () => {
    const freezes = new CameraFreezes();
    const audio = { id: 'TR_m', kind: 'conversation' as const, sample: { timestamp: 0, freezeCount: 1 } };
    freezes.take([audio]);
    expect(freezes.take([{ ...audio, sample: { timestamp: 0, freezeCount: 5 } }])).toEqual({
      people: 0,
      playing: 0,
    });
  });
});

/*
  Ревью волны (20.12.2026): К2 срабатывал от чужих бед. Здоровый TCP (оборот 40 мс) и один собеседник со слабой
  отдачей, у которого пачка замираний раз в 90 с, держали свою камеру ступенью ниже 99 % часа и раз в 10 минут
  советовали человеку без VPN «выключить VPN». Замирание камеры одного человека — чаще беда его отдачи, а не нашего
  пути; подпись своего пути — когда замирают все, кого принимаем, или когда неровен сам путь.
*/
describe('чужие беды — не беда своего пути (К2)', () => {
  it('здоровый TCP и один собеседник с пачкой замираний раз в 90 с — час без ступени и без подсказки', () => {
    const path = new OrderedPath();
    const hint = new PathHint();
    let lowered = 0;
    let hinted = 0;
    for (let t = 0; t < 3600; t += 2) {
      const k = t % 90;
      const frozenPeople = k === 0 || k === 2 || k === 4 ? 1 : 0;
      path.observe(
        sample({ path: 'relay-tcp', rttMs: 40, jitterMs: 20, frozenPeople, playingPeople: 1 }),
        t * 1000,
      );
      if (path.troubled) lowered++;
      if (hint.observe(path.troubled, t * 1000)) hinted++;
    }
    expect(lowered).toBe(0);
    expect(hinted).toBe(0);
  });

  it('всплеск джиттера 95 мс разово — один плохой замер, а не три: ни ступени, ни подсказки', () => {
    // Путь relay-tcp, оборот 40 мс; джиттер входящей дорожки 20 мс, на одном опросе — 95.
    const report = (jitter: number, n: number) => {
      const stats = [
        { id: 'T', type: 'transport', selectedCandidatePairId: 'P', iceState: 'connected' },
        {
          id: 'P',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'L',
          remoteCandidateId: 'R',
          currentRoundTripTime: 0.04,
        },
        { id: 'L', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tcp' },
        { id: 'R', type: 'remote-candidate', candidateType: 'host', protocol: 'udp' },
        { id: 'V', type: 'inbound-rtp', kind: 'video', jitter, packetsReceived: 1000 * n, packetsLost: 0 },
      ];
      return new Map(stats.map((stat) => [stat.id, stat])) as unknown as RTCStatsReport;
    };
    for (const spike of [0.095, 0.12, 0.3]) {
      const link = new LinkMonitor();
      const path = new OrderedPath();
      const hint = new PathHint();
      for (let i = 0; i < 60; i++) {
        const state = link.observe(report(i === 3 ? spike : 0.02, i));
        path.observe(
          {
            path: state.path,
            rttMs: state.rttMs,
            jitterMs: state.jitterNowMs,
            frozenPeople: 0,
            playingPeople: 1,
            starved: false,
          },
          i * 2000,
        );
        expect(path.troubled).toBe(false);
        expect(hint.observe(path.troubled, i * 2000)).toBe(false);
      }
    }
  });

  it('камеры всех, кого принимаем, замирают разом — подпись своего пути; двое из восьми — ещё нет', () => {
    expect(pathTroubled(sample({ frozenPeople: 2, playingPeople: 2 }))).toBe(true);
    expect(pathTroubled(sample({ frozenPeople: 2, playingPeople: 3 }))).toBe(true);
    expect(pathTroubled(sample({ frozenPeople: 2, playingPeople: 8 }))).toBe(false);
    expect(pathTroubled(sample({ frozenPeople: 4, playingPeople: 8 }))).toBe(true);
    // Один человек — даже если он единственный, кого принимаем.
    expect(pathTroubled(sample({ frozenPeople: 1, playingPeople: 1 }))).toBe(false);
  });

  it('замирает один, а свой путь неровный (джиттер или оборот выше обычного) — засчитывается', () => {
    expect(pathTroubled(sample({ frozenPeople: 1, playingPeople: 1, jitterMs: UNEVEN_JITTER_MS }))).toBe(
      true,
    );
    expect(pathTroubled(sample({ frozenPeople: 1, playingPeople: 1, rttMs: UNEVEN_RTT_MS }))).toBe(true);
    expect(pathTroubled(sample({ frozenPeople: 1, playingPeople: 1, starved: true }))).toBe(true);
    // Неровный путь сам по себе, без замираний, — ещё не беда.
    expect(pathTroubled(sample({ jitterMs: UNEVEN_JITTER_MS, rttMs: UNEVEN_RTT_MS }))).toBe(false);
    expect(UNEVEN_JITTER_MS).toBeLessThan(TROUBLE_JITTER_MS);
    expect(UNEVEN_RTT_MS).toBeLessThan(TROUBLE_RTT_MS);
  });

  it('после десяти минут без беды терпение снова минута: давний срыв не держит ступень вечно', () => {
    const path = new OrderedPath();
    let now = feed(path, frozen, 0, 3);
    now = feed(path, calm, now, CALM_MS / 2000 + 1);
    // Срыв сразу после возврата — терпение вдвое.
    now = feed(path, frozen, now, 3);
    now = feed(path, calm, now, CALM_MS / 2000 + 1);
    expect(path.troubled).toBe(true);
    now = feed(path, calm, now, CALM_MS / 2000);
    expect(path.troubled).toBe(false);
    // Десять минут тишины — и новая беда снова отпускает через минуту.
    now = feed(path, calm, now, FORGIVE_MS / 2000 + 1);
    now = feed(path, frozen, now, 3);
    expect(path.troubled).toBe(true);
    feed(path, calm, now, CALM_MS / 2000 + 1);
    expect(path.troubled).toBe(false);
  });

  it('принимать нечего (один во встрече) — через несколько секунд не бедствует: ступень и подсказка никому', () => {
    const path = new OrderedPath();
    const now = feed(path, frozen, 0, 3);
    expect(path.troubled).toBe(true);
    expect(path.idle(now)).toBe(false);
    expect(path.idle(now + DIRECT_MS - 2000)).toBe(false);
    expect(path.troubled).toBe(true);
    expect(path.idle(now + DIRECT_MS)).toBe(true);
    expect(path.troubled).toBe(false);
    // Замер с дорожками между пустыми начинает отсчёт заново.
    const again = new OrderedPath();
    let at = feed(again, frozen, 0, 3);
    again.idle(at);
    again.observe(calm, (at += 2000));
    expect(again.idle(at + DIRECT_MS - 2000)).toBe(false);
    expect(again.troubled).toBe(true);
  });
});

describe('когда показывать подсказку о пути (К2)', () => {
  it('пока беды нет — подсказки нет', () => {
    const hint = new PathHint();
    for (let now = 0; now < 600_000; now += 2000) expect(hint.observe(false, now)).toBe(false);
  });

  it('беда началась — подсказка видна `HINT_SHOW_MS` и гаснет сама', () => {
    const hint = new PathHint();
    expect(hint.observe(true, 1000)).toBe(true);
    expect(hint.observe(true, 1000 + HINT_SHOW_MS - 2000)).toBe(true);
    expect(hint.observe(true, 1000 + HINT_SHOW_MS)).toBe(false);
  });

  it('беда кончилась раньше — подсказка гаснет сразу: когда всё хорошо, её нет', () => {
    const hint = new PathHint();
    hint.observe(true, 0);
    expect(hint.observe(false, 4000)).toBe(false);
  });

  it('беда длится или вернулась — подсказка повторяется не чаще раза в `HINT_REPEAT_MS`', () => {
    const hint = new PathHint();
    hint.observe(true, 0);
    hint.observe(false, 30_000);
    // Беда вернулась через минуту: недавно уже говорили.
    expect(hint.observe(true, 60_000)).toBe(false);
    expect(hint.observe(true, HINT_REPEAT_MS - 2000)).toBe(false);
    expect(hint.observe(true, HINT_REPEAT_MS)).toBe(true);
    expect(hint.observe(true, HINT_REPEAT_MS + HINT_SHOW_MS)).toBe(false);
  });

  it('человек закрыл подсказку — до конца встречи её больше нет', () => {
    const hint = new PathHint();
    expect(hint.observe(true, 0)).toBe(true);
    hint.dismiss();
    expect(hint.observe(true, 2000)).toBe(false);
    expect(hint.observe(true, 10 * HINT_REPEAT_MS)).toBe(false);
  });
});

describe('ступень камеры: нагрузка процессора и путь вместе (К2)', () => {
  it('путь добавляет одну ступень к ступени нагрузки, но глубже лестницы не бывает', () => {
    // Лестница 1080p60 → 720p60 → 480p60 → 480p15: нижняя ступень — третья.
    expect(cameraStep(0, false, 3)).toBe(0);
    expect(cameraStep(0, true, 3)).toBe(1);
    expect(cameraStep(2, true, 3)).toBe(3);
    expect(cameraStep(3, true, 3)).toBe(3);
    // Лестница из одной ступени (480p15): ниже некуда.
    expect(cameraStep(0, true, 0)).toBe(0);
  });
});
