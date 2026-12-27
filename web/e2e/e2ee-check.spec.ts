import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Item, Report } from '../src/e2ee/check/judge';

/**
 * Самопроверка шифрования (`/e2ee-check`): два соединения на одной странице, настоящие кодировщики и декодеры браузера,
 * боевой шифратор. Ни сервера, ни входа. Набор кодеков у сборок Chromium разный, поэтому сверяется каждый, какой есть.
 */
test('страница доходит до итога, и кадры сходятся', async ({ page, browserName }) => {
  // Прогон идёт больше минуты, с H.264 — полторы: запас — на медленную машину, а не на везение.
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    const kept = window as unknown as { copied?: string };
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => void (kept.copied = text) },
    });
  });
  const start = page.getByRole('button', { name: 'Проверить' });
  // Сменился сетевой интерфейс машины — Chromium обрывает все загрузки, и страница из модулей остаётся пустой. Проверка
  // не об этом: загрузка повторяется, прогон — нет.
  await expect(async () => {
    await page.goto('/e2ee-check?quick=1');
    await expect(start).toBeVisible({ timeout: 15_000 });
  }).toPass({ timeout: 60_000 });
  if (browserName === 'firefox')
    // Без устройства вывода Firefox не запускает AudioContext: тон здесь — у поддельного микрофона движка.
    await page.evaluate(async () => {
      const tone = await navigator.mediaDevices.getUserMedia({ audio: true });
      AudioContext.prototype.resume = function () {
        Object.defineProperty(this, 'state', { value: 'running' });
        return Promise.resolve();
      };
      Object.defineProperty(MediaStreamAudioDestinationNode.prototype, 'stream', { get: () => tone.clone() });
    });
  await start.click();
  const copy = page.getByRole('button', { name: 'Скопировать отчёт' });
  await expect(copy).toBeVisible({ timeout: 170_000 });
  await copy.click();
  await expect(page.getByRole('button', { name: 'Отчёт скопирован' })).toBeVisible();

  const text = await page.evaluate(() => (window as unknown as { copied: string }).copied);
  const report = JSON.parse(text) as Report;
  expect(report).toMatchObject({ v: 1, quick: true });
  expect(report.items.map(({ id }) => id)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
  const item = (name: Item['name']) => report.items.find((one) => one.name === name)!;
  const said = (name: Item['name']) => `${name}: ${JSON.stringify(item(name))}`;

  const vectors = item('vectors').data as { passed: number; total: number };
  expect(vectors.passed, said('vectors')).toBe(vectors.total);
  expect(vectors.total).toBeGreaterThan(80);

  // Без преобразования Chromium молчит — а рядом, без признака, медиа идёт. Firefox признака не знает, и сказано об этом.
  const silence = item('closedFailure');
  if (browserName === 'chromium') {
    expect(silence.outcome, said('closedFailure')).toBe('pass');
    expect(silence.data).toMatchObject({ packetsSent: [0, 0] });
  } else
    expect(silence, said('closedFailure')).toMatchObject({
      outcome: 'skip',
      reason: 'open-without-transform',
    });

  type Numbers = Record<
    'in' | 'opened' | 'emitted' | 'empty' | 'sfu' | 'repeated' | 'auth' | 'malformed',
    number
  >;
  const { loops } = item('codecs').data as {
    loops: {
      codec: string;
      same?: boolean;
      error?: string;
      verdict?: { data: { media: string; numbers: Numbers }[] };
    }[];
  };
  expect(loops.length).toBeGreaterThan(0);
  // Каждая петля шла тем кодеком, которым названа.
  expect(report.loops, said('codecs')).toEqual({ ran: loops.length, named: loops.length });
  for (const { codec, same, verdict } of loops) {
    expect(verdict, `${codec}: ${said('codecs')}`).toBeDefined();
    expect(same, codec).toBe(true);
    for (const { media, numbers } of verdict!.data) {
      const where = `${codec}, ${media}: ${JSON.stringify(numbers)}`;
      expect(numbers.opened, where).toBeGreaterThan(0);
      expect(numbers.opened, where).toBe(numbers.in - numbers.empty - numbers.sfu - numbers.repeated);
      expect(numbers.emitted, where).toBe(numbers.opened + numbers.empty + numbers.sfu);
      expect(numbers.auth + numbers.malformed, where).toBe(0);
    }
  }

  // Пропущенное этот браузер либо не умеет вовсе — либо сказано «проверено не всё».
  const verdict = !report.ok ? 'Есть замечания' : report.whole ? 'Всё в порядке' : 'Проверено не всё';
  await expect(page.getByRole('status')).toContainText(verdict);
  expect(item('sendKey').data).toMatchObject({ reused: 'old', repeated: 'reused' });

  for (const name of [
    'bypass',
    'reuse',
    'noKey',
    'restart',
    'guard',
    'sendKey',
    'deadWorker',
    'order',
    'afterEnd',
  ] as const)
    expect(item(name).outcome, said(name)).toBe('pass');
  // H.264 есть не в каждой сборке; нет — пункт пропущен, и сказано почему.
  for (const name of ['parameterSets', 'setsMemory', 'delay', 'packetization'] as const) {
    expect(item(name).outcome, said(name)).not.toBe('fail');
    if (item(name).outcome === 'skip') expect(item(name).reason, said(name)).toBeTruthy();
  }

  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(violations).toEqual([]);
});
