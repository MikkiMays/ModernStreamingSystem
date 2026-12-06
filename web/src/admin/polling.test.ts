import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Один ключ запроса — один интервал опроса (найдено при переносе пульта, 06.12.2026). Экраны держат общие ключи
 * (`['live']`, `['now', id]`, `['support-counts']`): у react-query кэш один, а интервалы были разные — 5 с на одном
 * экране и 10–15 с на другом, и частота запросов зависела от того, какой экран открыт последним.
 */
const ROOT = join(process.cwd(), 'src', 'admin');

function sources(): { file: string; text: string }[] {
  const files = ['AdminApp.tsx', ...readdirSync(join(ROOT, 'screens')).map((f) => join('screens', f))];
  return files
    .filter((f) => f.endsWith('.tsx') && !f.includes('.test.'))
    .map((file) => ({ file, text: readFileSync(join(ROOT, file), 'utf8') }));
}

/** `queryKey` → интервалы опроса из всех `useQuery`; пауза экрана (`paused ? false : X`) — тот же интервал X. */
function intervals(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const { text } of sources()) {
    for (const block of text.split('useQuery({').slice(1)) {
      const body = block.slice(0, block.indexOf('});'));
      const key = /queryKey: (\[[^\]]*\])/.exec(body)?.[1]?.replace(/\s+/g, ' ');
      const interval = /refetchInterval: ([^\n]+?),?\n/.exec(body)?.[1];
      if (!key || !interval) continue;
      const bare = interval.replace(/^paused \? false : /, '');
      if (!out.has(key)) out.set(key, new Set());
      out.get(key)!.add(bare);
    }
  }
  return out;
}

describe('опрос пульта', () => {
  it('у одного ключа запроса один интервал на всех экранах', () => {
    const found = intervals();
    expect(found.size).toBeGreaterThan(5);
    const mixed = [...found]
      .filter(([, set]) => set.size > 1)
      .map(([key, set]) => `${key}: ${[...set].join(' / ')}`);
    expect(mixed).toEqual([]);
  });

  it('ряды «за полчаса» — один ключ на обзоре и в Live', () => {
    const keys = sources()
      .flatMap(({ text }) =>
        [...text.matchAll(/queryKey: (\['live-history'[^\]]*\]|LIVE_HISTORY_KEY)/g)].map((m) => m[1]),
      )
      .filter(Boolean);
    expect(new Set(keys)).toEqual(new Set(['LIVE_HISTORY_KEY']));
  });
});
