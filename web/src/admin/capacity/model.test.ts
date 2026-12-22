import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LATENCY, RUNS, cost, estimate, most } from './model';

const raw = (name: string) =>
  JSON.parse(
    readFileSync(join(process.cwd(), '..', 'docs', 'load', '2026-12-20', `${name}.json`), 'utf8'),
  ) as Record<string, number>;

describe('ёмкость сервера', () => {
  it.each(RUNS)('прогон $id — как в сырых итогах', (run) => {
    const file = raw(run.id);
    expect(run.sfu).toBeCloseTo(file.sfu_cores_avg!, 1);
    expect(Math.abs(run.host - file.host_busy_avg!)).toBeLessThan(1);
    expect(Math.abs(run.mbps - file.sub_mbps_total!)).toBeLessThan(1);
    expect(run.loss).toBeCloseTo(file.loss_pct_max_room!, 1);
  });

  it.each(LATENCY)('задержка $id — как в сырых итогах', (row) => {
    expect(row.p95).toBe(raw(`core/${row.id}`)[row.field]);
  });

  it('цена встречи со слоями — из прогонов', () => {
    expect(cost('twenty', 'layers').mbps).toBeCloseTo(raw('s20').sub_mbps_total!, 0);
    expect(cost('thirty', 'layers').mbps).toBeCloseTo(raw('s40').sub_mbps_total!, 0);
    expect(cost('six', 'layers').mbps * 30).toBeCloseTo(raw('sm30').sub_mbps_total!, 0);
  });

  it('числа отчёта: ≈ 290 звонков, 19 встреч по 6, одна на 20; встреча на 30 в порт не помещается', () => {
    expect(most('call', 'sd')).toBe(291);
    expect(most('six', 'sd')).toBe(19);
    expect(most('twenty', 'sd')).toBe(1);
    expect(estimate({ call: 0, six: 0, twenty: 0, thirty: 1 }, 'sd')).toMatchObject({
      verdict: 'over',
      limit: 'port',
    });
    expect(estimate({ call: 0, six: 0, twenty: 2, thirty: 0 }, 'sd').verdict).toBe('tight');
  });

  it('со слоями первым кончается процессор, а не канал', () => {
    expect(estimate({ call: 0, six: 0, twenty: 2, thirty: 0 }, 'layers')).toMatchObject({
      verdict: 'fits',
      limit: 'cpu',
    });
  });
});
