import { describe, expect, it } from 'vitest';
import {
  EPISODE_END_MS,
  MAX_ATTEMPTS,
  ORDERED_RETRY_MS,
  PathRetry,
  RETRY_VERDICT_MS,
  RetryLog,
  STARVED_RETRY_MS,
  starvedUplink,
  WAKE_GAP_MS,
  type WakeSource,
} from './path-retry';

const tcp = { connected: true, ordered: true, starved: false };
const udp = { connected: true, ordered: false, starved: false };
const narrow = { ...udp, starved: true };

/** Когда случатся перезапуски за `ms`, если замер — раз в две секунды (мс от начала). */
function restarts(retry: PathRetry, signals: (now: number) => typeof tcp, from: number, ms: number) {
  const at: number[] = [];
  for (let now = from; now <= from + ms; now += 2000)
    if (retry.observe(signals(now), now)) at.push(now - from);
  return at;
}
const always = (signals: typeof tcp) => () => signals;

describe('возврат медиа на хороший путь', () => {
  it('на TCP — четыре попытки за пять минут, дальше молчит хоть десять часов', () => {
    const at = restarts(new PathRetry(), always(tcp), 0, 10 * 3600_000);
    expect(at).toHaveLength(MAX_ATTEMPTS);
    expect(at[0]).toBe(ORDERED_RETRY_MS);
    expect(at.slice(1).map((value, index) => value - at[index]!)).toEqual([40_000, 80_000, 160_000]);
  });

  it('на хорошем UDP за десять часов — ни одной попытки', () => {
    expect(restarts(new PathRetry(), always(udp), 0, 10 * 3600_000)).toEqual([]);
  });

  it('пока ICE не connected, молчит: переподключение — дело SDK', () => {
    expect(restarts(new PathRetry(), always({ ...tcp, connected: false }), 0, 3600_000)).toEqual([]);
  });

  it('узкий канал — первая попытка не раньше 45 с', () => {
    const [first] = restarts(new PathRetry(), always(narrow), 0, 60_000);
    expect(first).toBeGreaterThanOrEqual(STARVED_RETRY_MS);
    expect(first).toBeLessThan(STARVED_RETRY_MS + 2000);
  });

  it('мигающий «канал душит» не начинает серию заново: попыток всё так же четыре', () => {
    const flapping = (now: number) => (Math.floor(now / 6000) % 2 ? narrow : udp);
    expect(restarts(new PathRetry(), flapping, 0, 10 * 3600_000)).toHaveLength(MAX_ATTEMPTS);
  });

  it('событие после молчания — новая серия, и первая попытка сразу', () => {
    const retry = new PathRetry();
    restarts(retry, always(tcp), 0, 3600_000);
    retry.wake('network', 3600_000);
    const at = restarts(retry, always(tcp), 3600_000 + 2000, 3600_000);
    expect(at[0]).toBe(0);
    expect(at).toHaveLength(MAX_ATTEMPTS);
  });

  it('два пробуждения подряд на плохом пути — одна попытка', () => {
    const retry = new PathRetry();
    const bad = { connected: true, ordered: true, starved: false };
    retry.observe(bad, 0);
    retry.wake('network', 500);
    expect(retry.observe(bad, 1_000)).toBe(true);
    retry.wake('network', 1_500);
    expect(retry.observe(bad, 2_000)).toBe(false);
    expect(retry.observe(bad, 1_000 + WAKE_GAP_MS)).toBe(true);
  });

  it('первое пробуждение даёт попытку сразу, как раньше', () => {
    const retry = new PathRetry();
    const bad = { connected: true, ordered: false, starved: true };
    retry.observe(bad, 0);
    retry.wake('visible', 50);
    expect(retry.observe(bad, 100)).toBe(true);
  });

  it('своё переподключение вскоре после попытки отброшено: следующая — по расписанию', () => {
    const retry = new PathRetry();
    expect(restarts(retry, always(tcp), 0, ORDERED_RETRY_MS)).toEqual([ORDERED_RETRY_MS]);
    retry.wake('reconnect', ORDERED_RETRY_MS + 2000);
    // Плановая — через 40 с после первой, далеко за интервалом пробуждения.
    expect(restarts(retry, always(tcp), ORDERED_RETRY_MS + 4000, 40_000)).toEqual([36_000]);
  });

  it('смена сети вскоре после попытки ждёт интервал и начинает новую серию', () => {
    const retry = new PathRetry();
    restarts(retry, always(tcp), 0, ORDERED_RETRY_MS);
    retry.wake('network', ORDERED_RETRY_MS + 2000);
    // Попытка — через WAKE_GAP_MS после прошлой; следующая через 40 с, то есть счётчик снова 1.
    const from = ORDERED_RETRY_MS + 4000;
    expect(restarts(retry, always(tcp), from, 60_000)).toEqual([
      ORDERED_RETRY_MS + WAKE_GAP_MS - from,
      ORDERED_RETRY_MS + WAKE_GAP_MS + 2 * ORDERED_RETRY_MS - from,
    ]);
  });

  it('перезапуск → resume → переподключение не кормит сам себя: попыток всё так же четыре', () => {
    const retry = new PathRetry();
    const at: number[] = [];
    let reconnectAt = -1;
    for (let now = 0; now <= 10 * 60_000; now += 2000) {
      if (now === reconnectAt) retry.wake('reconnect', now);
      if (retry.observe(tcp, now)) {
        at.push(now);
        reconnectAt = now + 2000;
      }
    }
    expect(at).toHaveLength(MAX_ATTEMPTS);
  });

  it('переподключение без прошлой попытки — попытка сразу: после настоящего обрыва серия начинается', () => {
    const retry = new PathRetry();
    expect(retry.observe(tcp, 0)).toBe(false);
    retry.wake('reconnect', 1000);
    expect(retry.observe(tcp, 2000)).toBe(true);
  });

  it('переподключение позже интервала после попытки приближает следующую', () => {
    const retry = new PathRetry();
    restarts(retry, always(tcp), 0, ORDERED_RETRY_MS);
    const late = ORDERED_RETRY_MS + WAKE_GAP_MS + 2000;
    retry.wake('reconnect', late);
    expect(retry.observe(tcp, late)).toBe(true);
  });

  it('смена сети после исчерпанной серии, внутри интервала — одна попытка после него и серия с начала', () => {
    const retry = new PathRetry();
    const spent = restarts(retry, always(tcp), 0, 3600_000);
    expect(spent).toHaveLength(MAX_ATTEMPTS);
    const last = spent[MAX_ATTEMPTS - 1]!;
    retry.wake('network', last + 2000);
    const at = restarts(retry, always(tcp), last + 2000, 3600_000);
    expect(at[0]).toBe(WAKE_GAP_MS - 2000);
    expect(at).toHaveLength(MAX_ATTEMPTS);
    expect(at.slice(1).map((value, index) => value - at[index]!)).toEqual([40_000, 80_000, 160_000]);
  });

  it('пять смен сети за один интервал — одна попытка после него', () => {
    const retry = new PathRetry();
    restarts(retry, always(tcp), 0, ORDERED_RETRY_MS);
    const at: number[] = [];
    // До плановой следующей (через 40 с после попытки по событию).
    const until = ORDERED_RETRY_MS + WAKE_GAP_MS + 2 * ORDERED_RETRY_MS;
    for (let now = ORDERED_RETRY_MS + 2000; now < until; now += 2000) {
      if (now <= ORDERED_RETRY_MS + 10_000) retry.wake('network', now);
      if (retry.observe(tcp, now)) at.push(now);
    }
    expect(at).toEqual([ORDERED_RETRY_MS + WAKE_GAP_MS]);
  });

  it('событие на хорошем пути ничего не запускает', () => {
    const retry = new PathRetry();
    retry.wake('network', 0);
    expect(restarts(retry, always(udp), 0, 60_000)).toEqual([]);
  });

  it('минута хорошего пути заканчивает эпизод: новый плохой — с короткой паузы', () => {
    const retry = new PathRetry();
    restarts(retry, always(tcp), 0, 3600_000);
    restarts(retry, always(udp), 3600_000 + 2000, EPISODE_END_MS);
    expect(restarts(retry, always(tcp), 3600_000 + EPISODE_END_MS + 4000, 60_000)[0]).toBe(ORDERED_RETRY_MS);
  });
  it('медленное переподключение (30 с) после каждой попытки не кормит цикл: попыток всё так же четыре', () => {
    const retry = new PathRetry();
    const at: number[] = [];
    const reconnects: number[] = [];
    for (let now = 0; now <= 30 * 60_000; now += 2000) {
      if (reconnects.includes(now)) retry.wake('reconnect', now);
      if (retry.observe(tcp, now)) {
        at.push(now);
        reconnects.push(now + 30_000);
      }
    }
    expect(at).toHaveLength(MAX_ATTEMPTS);
  });

  it('переподключение через 30 с после первой попытки — вторая попытка той же серии', () => {
    const retry = new PathRetry();
    expect(restarts(retry, always(tcp), 0, ORDERED_RETRY_MS)).toEqual([ORDERED_RETRY_MS]);
    const late = ORDERED_RETRY_MS + 30_000;
    retry.wake('reconnect', late);
    expect(retry.observe(tcp, late)).toBe(true);
    // Это была вторая: дальше — ещё две, и планировщик молчит.
    expect(restarts(retry, always(tcp), late + 2000, 3600_000)).toHaveLength(MAX_ATTEMPTS - 2);
  });

  it('переподключение после исчерпанной серии, за интервалом, — ни одной попытки', () => {
    const retry = new PathRetry();
    const spent = restarts(retry, always(tcp), 0, 3600_000);
    const late = spent[MAX_ATTEMPTS - 1]! + WAKE_GAP_MS + 2000;
    retry.wake('reconnect', late);
    expect(restarts(retry, always(tcp), late, 3600_000)).toEqual([]);
  });

  it('смена сети после исчерпанной серии, за интервалом, — попытка сразу и серия с начала', () => {
    const retry = new PathRetry();
    const spent = restarts(retry, always(tcp), 0, 3600_000);
    const late = spent[MAX_ATTEMPTS - 1]! + WAKE_GAP_MS + 2000;
    retry.wake('network', late);
    const at = restarts(retry, always(tcp), late, 3600_000);
    expect(at[0]).toBe(0);
    expect(at).toHaveLength(MAX_ATTEMPTS);
  });

  it('минута хорошего пути после исчерпанной серии — новый плохой путь получает все четыре попытки', () => {
    const retry = new PathRetry();
    restarts(retry, always(tcp), 0, 3600_000);
    restarts(retry, always(udp), 3600_000 + 2000, EPISODE_END_MS);
    expect(restarts(retry, always(tcp), 3600_000 + EPISODE_END_MS + 4000, 3600_000)).toHaveLength(
      MAX_ATTEMPTS,
    );
  });
  it('смена сети, затем переподключение за интервалом — одна попытка, а не две подряд', () => {
    const retry = new PathRetry();
    const L = ORDERED_RETRY_MS;
    expect(restarts(retry, always(tcp), 0, L)).toEqual([L]);
    retry.wake('network', L + 5000);
    retry.wake('reconnect', L + 21_000);
    expect(retry.observe(tcp, L + 22_000)).toBe(true);
    expect(retry.observe(tcp, L + 24_000)).toBe(false);
    // Новая серия: следующая — по расписанию, через 40 с после попытки по событию.
    const next = L + 22_000 + 2 * ORDERED_RETRY_MS;
    expect(restarts(retry, always(tcp), L + 26_000, next - (L + 26_000))).toEqual([next - (L + 26_000)]);
  });

  it('смена сети и переподключение до первой попытки — одна попытка, следующая не раньше интервала', () => {
    const retry = new PathRetry();
    expect(retry.observe(tcp, 0)).toBe(false);
    retry.wake('network', 500);
    retry.wake('reconnect', 1000);
    expect(retry.observe(tcp, 2000)).toBe(true);
    const [next] = restarts(retry, always(tcp), 4000, 3600_000);
    expect(next! + 4000 - 2000).toBeGreaterThanOrEqual(WAKE_GAP_MS);
  });

  it('пробуждения вперемешку раз в 1–3 с: попытки не чаще WAKE_GAP_MS, без внешних — не больше четырёх', () => {
    const patterns: { sources: WakeSource[]; spacing: number[] }[] = [
      { sources: ['reconnect'], spacing: [1000, 2000, 3000] },
      { sources: ['reconnect', 'reconnect', 'network'], spacing: [3000, 1000] },
      { sources: ['network', 'reconnect', 'visible'], spacing: [1000, 2000, 3000] },
      { sources: ['visible', 'reconnect'], spacing: [2000, 2000, 1000] },
      { sources: ['network', 'network', 'reconnect', 'reconnect'], spacing: [1000, 3000] },
    ];
    for (const { sources, spacing } of patterns) {
      const wakes = new Map<number, WakeSource>();
      for (let t = 0, i = 0; t < 5 * 60_000; i++) {
        t += spacing[i % spacing.length]!;
        wakes.set(t, sources[i % sources.length]!);
      }
      const retry = new PathRetry();
      const at: number[] = [];
      for (let now = 0; now <= 5 * 60_000; now += 1000) {
        const source = wakes.get(now);
        if (source) retry.wake(source, now);
        if (now % 2000 === 0 && retry.observe(tcp, now)) at.push(now);
      }
      const gaps = at.slice(1).map((value, index) => value - at[index]!);
      expect(
        gaps.every((gap) => gap >= WAKE_GAP_MS),
        `${sources}: ${at}`,
      ).toBe(true);
      if (sources.every((source) => source === 'reconnect'))
        expect(at.length).toBeLessThanOrEqual(MAX_ATTEMPTS);
    }
  });
});

describe('отдачу душит канал', () => {
  const sending = {
    limitation: 'none',
    fps: 60,
    targetFps: 60,
    sourceFps: 60,
    settling: false,
    dormant: false,
  };

  it('Chrome и Firefox называют причину сами', () => {
    expect(starvedUplink({ ...sending, limitation: 'bandwidth', fps: 50 })).toBe(true);
    expect(starvedUplink({ ...sending, limitation: 'cpu', fps: 5 })).toBe(false);
    expect(starvedUplink({ ...sending, limitation: 'none', fps: 5 })).toBe(false);
  });

  it('Safari причину не называет — признак по частоте: меньше половины ожидаемой', () => {
    const safari = { ...sending, limitation: 'unknown' };
    expect(starvedUplink({ ...safari, fps: 5 })).toBe(true);
    expect(starvedUplink({ ...safari, fps: 40 })).toBe(false);
    // Камера сама даёт 30 при выставленных 60 — это не канал.
    expect(starvedUplink({ ...safari, fps: 28, sourceFps: 30 })).toBe(false);
    expect(starvedUplink({ ...safari, fps: 10, sourceFps: 30 })).toBe(true);
  });

  it('разгон, спящий слой, ноль кадров и нет видео — не повод', () => {
    const safari = { ...sending, limitation: 'unknown', fps: 5 };
    expect(starvedUplink({ ...safari, settling: true })).toBe(false);
    expect(starvedUplink({ ...safari, dormant: true })).toBe(false);
    expect(starvedUplink({ ...safari, fps: 0 })).toBe(false);
    expect(starvedUplink({ ...sending, limitation: 'bandwidth', settling: true })).toBe(false);
    expect(starvedUplink(null)).toBe(false);
  });
});

describe('путь плохой — следим, не появилась ли другая сеть', () => {
  it('плохой замер — неприятности; минута хорошего — кончились', () => {
    const retry = new PathRetry();
    expect(retry.troubled).toBe(false);
    retry.observe(tcp, 0);
    expect(retry.troubled).toBe(true);
    retry.observe(udp, 2000);
    expect(retry.troubled).toBe(true);
    retry.observe(udp, 2000 + EPISODE_END_MS);
    expect(retry.troubled).toBe(false);
  });
});

describe('чем кончилась попытка сторожа пути (М2)', () => {
  it('путь стал хорошим после перезапуска — recovered, один раз', () => {
    const log = new RetryLog();
    log.started(0);
    log.observe(true, 2_000);
    expect(log.take()).toEqual([]);
    log.observe(false, 4_000);
    log.observe(false, 6_000);
    expect(log.take()).toEqual(['recovered']);
    expect(log.take()).toEqual([]);
  });

  it('путь всё ещё плохой через срок вердикта — unchanged', () => {
    const log = new RetryLog();
    log.started(0);
    log.observe(true, RETRY_VERDICT_MS - 1);
    expect(log.take()).toEqual([]);
    log.observe(true, RETRY_VERDICT_MS);
    expect(log.take()).toEqual(['unchanged']);
    // Позже путь наладился сам — к той попытке это уже не относится.
    log.observe(false, RETRY_VERDICT_MS + 60_000);
    expect(log.take()).toEqual([]);
  });

  it('новая попытка закрывает прежнюю как unchanged; проба UDP «закрыт» — skipped', () => {
    const log = new RetryLog();
    log.started(0);
    log.started(5_000);
    log.skipped();
    expect(log.take()).toEqual(['unchanged', 'skipped']);
    log.observe(false, 6_000);
    expect(log.take()).toEqual(['recovered']);
  });

  it('без попытки замеры ничего не дают', () => {
    const log = new RetryLog();
    log.observe(false, 0);
    log.observe(true, 2_000);
    expect(log.take()).toEqual([]);
  });
});
