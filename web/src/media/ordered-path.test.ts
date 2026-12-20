import { describe, expect, it } from 'vitest';
import {
  CALM_MS,
  CameraFreezes,
  cameraStep,
  DIRECT_MS,
  HINT_REPEAT_MS,
  HINT_SHOW_MS,
  MAX_CALM_MS,
  OrderedPath,
  PathHint,
  pathTroubled,
  TROUBLE_JITTER_MS,
  TROUBLE_RTT_MS,
  TROUBLE_WINDOW_MS,
  type PathSample,
} from './ordered-path';

const sample = (patch: Partial<PathSample> = {}): PathSample => ({
  path: 'direct-tcp',
  rttMs: 30,
  jitterMs: 5,
  cameraFreezes: 0,
  starved: false,
  ...patch,
});
const frozen = sample({ cameraFreezes: 2 });
const calm = sample();
const udp = sample({ path: 'direct-udp' });

/** Замеры раз в две секунды, как в сессии: `count` штук начиная с `from`; возвращает время после последнего. */
function feed(path: OrderedPath, what: PathSample, from: number, count: number) {
  let now = from;
  for (let i = 0; i < count; i++, now += 2000) path.observe(what, now);
  return now;
}

describe('признаки беды на упорядоченном пути (К2)', () => {
  it('беда — только на TCP/TLS: большой оборот, джиттер, замирания чужих камер или голодная отдача', () => {
    expect(pathTroubled(calm)).toBe(false);
    expect(pathTroubled(sample({ rttMs: TROUBLE_RTT_MS }))).toBe(true);
    expect(pathTroubled(sample({ jitterMs: TROUBLE_JITTER_MS }))).toBe(true);
    expect(pathTroubled(frozen)).toBe(true);
    expect(pathTroubled(sample({ starved: true }))).toBe(true);
    expect(pathTroubled(sample({ path: 'relay-tls', cameraFreezes: 1 }))).toBe(true);
    expect(pathTroubled(sample({ path: 'relay-tcp', rttMs: null, jitterMs: null }))).toBe(false);
  });

  it('на UDP канал кадр не трогает, как бы плохо ни было (X10 в силе)', () => {
    const bad = { rttMs: 800, jitterMs: 200, cameraFreezes: 9, starved: true };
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
    feed(fresh, sample({ path: 'unknown', cameraFreezes: 5 }), 0, 300);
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

describe('замирания чужих камер с прошлого замера (К2)', () => {
  const video = (id: string, source: 'camera' | 'screen' | 'cinema' | undefined, freezeCount?: number) => ({
    id,
    kind: 'video' as const,
    source,
    sample: { timestamp: 0, freezeCount },
  });

  it('считается только камера: показ и кинозал — не признак пути; первый замер дорожки — точка отсчёта', () => {
    const freezes = new CameraFreezes();
    expect(freezes.take([video('TR_a', 'camera', 7), video('TR_s', 'screen', 3)])).toBe(0);
    expect(
      freezes.take([video('TR_a', 'camera', 9), video('TR_s', 'screen', 30), video('TR_c', 'cinema', 4)]),
    ).toBe(2);
    expect(freezes.take([video('TR_a', 'camera', 9), video('TR_b', undefined, 5)])).toBe(0);
    expect(freezes.take([video('TR_a', 'camera', 10), video('TR_b', undefined, 6)])).toBe(2);
  });

  it('счётчик пошёл заново или браузер его не отдаёт (Firefox) — не замирания', () => {
    const freezes = new CameraFreezes();
    freezes.take([video('TR_a', 'camera', 9), video('TR_f', 'camera')]);
    expect(freezes.take([video('TR_a', 'camera', 1), video('TR_f', 'camera')])).toBe(0);
    expect(freezes.take([video('TR_a', 'camera', 2)])).toBe(1);
  });

  it('звук в счёт не идёт', () => {
    const freezes = new CameraFreezes();
    const audio = { id: 'TR_m', kind: 'conversation' as const, sample: { timestamp: 0, freezeCount: 1 } };
    freezes.take([audio]);
    expect(freezes.take([{ ...audio, sample: { timestamp: 0, freezeCount: 5 } }])).toBe(0);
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
