import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Cost, Item, Report } from '../../e2ee/check/judge';
import type { RunOptions } from '../../e2ee/check/run';
import { E2eeCheck } from './E2eeCheck';

/** Прогон под рукой теста: что пришло от страницы и чем он кончится. */
interface End {
  resolve(value: unknown): void;
  reject(error: Error): void;
}
const run = vi.hoisted(() => ({ calls: [] as { options: unknown; end: End }[] }));
vi.mock('../../e2ee/check/run', () => ({
  runCheck: (options: unknown) =>
    new Promise((resolve, reject) => run.calls.push({ options, end: { resolve, reject } })),
}));
const client = vi.hoisted(() => ({ layer: 'chromium' }));
vi.mock('../../media/layer-class', () => ({ layerClassOf: () => client.layer }));
/** Класс подставной, а имя и версию браузера проверка читает и сама (`core/class-checked.test.ts`). */
const browser = (layer: string, name: string) => {
  client.layer = layer;
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`Mozilla/5.0 (Windows NT 10.0) ${name}`);
};
const last = () => {
  const { options, end } = run.calls.at(-1)!;
  return { options: options as RunOptions, end };
};
const item = (id: number, name: Item['name'], rest: Partial<Item> = {}): Item => ({
  id,
  name,
  outcome: 'pass',
  data: null,
  ...rest,
});
const NONE: Cost = { frames: 0, meanMs: null, maxMs: null, slow: 0 };
const report = (
  ok: boolean,
  loops = { ran: 6, named: 6 },
  whole = true,
  video: Cost = { frames: 900, meanMs: 0.214, maxMs: 3.5, slow: 0 },
): Report => ({
  v: 2,
  quick: false,
  ok,
  whole,
  loops,
  cost: { seal: { video, audio: NONE }, open: { video: NONE, audio: NONE } },
  environment: {},
  items: [item(1, 'environment')],
});

const written = vi.fn(async (_: string) => {});
beforeEach(() => {
  localStorage.clear();
  browser('chromium', 'Chrome/143.0.0.0');
  run.calls.length = 0;
  written.mockReset();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: written } });
});
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

const start = () => fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));

it('до нажатия ничего не запускается: заголовок, кнопка, пункты', () => {
  render(<E2eeCheck />);
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Проверка шифрования');
  expect(run.calls).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Скопировать отчёт' })).toBeNull();
});

it('идёт пункт за пунктом: нынешний назван, готовый — со своим итогом и причиной', async () => {
  render(<E2eeCheck />);
  start();
  expect(screen.getByRole('button', { name: 'Проверяем…' })).toBeDisabled();
  act(() => {
    last().options.onStart?.('vectors');
  });
  const row = (name: string) => screen.getByText(name).closest('li')!;
  expect(row('Шифр считает верно')).toHaveAttribute('aria-current', 'step');
  act(() => {
    last().options.onItem?.(item(2, 'vectors'));
    last().options.onItem?.(item(16, 'delay', { outcome: 'skip', reason: 'no-codec' }));
    last().options.onItem?.(item(4, 'codecs', { outcome: 'fail', failed: ['opened'] }));
  });
  expect(row('Шифр считает верно')).not.toHaveAttribute('aria-current');
  expect(within(row('Шифр считает верно')).getByText('Сошлось')).toBeInTheDocument();
  expect(row('Шифрование не задерживает показ')).toHaveTextContent('нет нужного кодека');
  expect(row('Каждый кодек — туда и обратно')).toHaveTextContent('Не сошлось');
});

it('всё в порядке — итог словами, отчёт копируется целиком', async () => {
  render(<E2eeCheck />);
  start();
  await act(async () => last().end.resolve(report(true)));
  expect(screen.getByRole('status')).toHaveTextContent('Всё в порядке');
  expect(screen.getByRole('status')).toHaveTextContent('Проверено сочетаний кодеков: 6 из 6');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Скопировать отчёт' })));
  expect(JSON.parse(written.mock.calls[0]![0])).toEqual(report(true));
  expect(screen.getByRole('button', { name: 'Отчёт скопирован' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Проверить ещё раз' })).toBeEnabled();
});

it('во что шифр обошёлся — одной строкой; не мерили — и строки нет', async () => {
  render(<E2eeCheck />);
  start();
  await act(async () => last().end.resolve(report(true)));
  expect(screen.getByRole('status')).toHaveTextContent(
    'Шифрование кадра видео: в среднем 0,21 мс, дольше всего 3,5 мс.',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Проверить ещё раз' }));
  await act(async () => last().end.resolve(report(true, undefined, true, NONE)));
  expect(screen.getByRole('status')).toHaveTextContent('Всё в порядке');
  expect(screen.getByRole('status')).not.toHaveTextContent('мс');
});

it('провал, причину которого человеку можно назвать, назван; прочие — как были', async () => {
  render(<E2eeCheck />);
  start();
  act(() => {
    last().options.onItem?.(item(19, 'naming', { outcome: 'fail', reason: 'unnamed' }));
    last().options.onItem?.(item(20, 'gap', { outcome: 'fail', reason: 'open-before-start' }));
    last().options.onItem?.(item(4, 'codecs', { outcome: 'fail', reason: 'error' }));
  });
  const row = (name: string) => screen.getByText(name).closest('li')!;
  expect(row('Кадры называют свой кодек')).toHaveTextContent(
    'кадры не называют свой кодек — нужна более новая версия браузера или системы',
  );
  expect(row('До запуска шифрования кадры не проходят')).toHaveTextContent(
    'этот движок пропускает кадры открыто, пока воркер не запущен',
  );
  expect(row('Каждый кодек — туда и обратно')).toHaveTextContent(/Не сошлось$/);
});

it('браузер взял не те кодеки — это не «всё в порядке», и сказано, сколько проверено', async () => {
  render(<E2eeCheck />);
  start();
  act(() => {
    last().options.onItem?.(item(4, 'codecs', { outcome: 'skip', reason: 'other-codec' }));
  });
  expect(screen.getByText('Каждый кодек — туда и обратно').closest('li')).toHaveTextContent(
    'браузер взял другой кодек',
  );
  await act(async () => last().end.resolve(report(true, { ran: 1, named: 6 }, false)));
  expect(screen.getByRole('status')).toHaveTextContent('Проверено не всё');
  expect(screen.getByRole('status')).toHaveTextContent('Проверено сочетаний кодеков: 1 из 6');
  expect(screen.getByRole('status')).not.toHaveTextContent('Всё в порядке');
});

it('пункт, который этот браузер проходит обычно, не состоялся — тоже «не всё», и сказано, какой', async () => {
  render(<E2eeCheck />);
  start();
  act(() => {
    last().options.onItem?.(item(15, 'setsMemory', { outcome: 'skip', reason: 'not-seen' }));
  });
  expect(screen.getByText('то, что проверяется, не случилось')).toBeInTheDocument();
  await act(async () => last().end.resolve(report(true, undefined, false)));
  expect(screen.getByRole('status')).toHaveTextContent('Проверено не всё');
});

it('петель не было вовсе — и считать нечего', async () => {
  render(<E2eeCheck />);
  start();
  await act(async () => last().end.resolve(report(false, { ran: 0, named: 0 })));
  expect(screen.getByRole('status')).toHaveTextContent('Есть замечания');
  expect(screen.getByRole('status')).not.toHaveTextContent('сочетаний');
});

it('есть замечания; копировать не дали — сказано, и отчёт можно выделить', async () => {
  written.mockRejectedValue(new Error('denied'));
  render(<E2eeCheck />);
  start();
  await act(async () => last().end.resolve(report(false)));
  expect(screen.getByRole('status')).toHaveTextContent('Есть замечания');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Скопировать отчёт' })));
  const text = screen.getByRole('textbox', { name: 'Отчёт' });
  expect(JSON.parse((text as HTMLTextAreaElement).value)).toEqual(report(false));
});

it('проверка не дошла до конца — сказано, и её можно начать снова', async () => {
  render(<E2eeCheck />);
  start();
  await act(async () => last().end.reject(new Error('NotAllowedError')));
  expect(screen.getByRole('status')).toHaveTextContent('Проверка прервалась');
  expect(screen.getByRole('status')).not.toHaveTextContent('NotAllowedError');
  fireEvent.click(screen.getByRole('button', { name: 'Проверить ещё раз' }));
  expect(run.calls).toHaveLength(2);
});

it('короткий прогон — по адресу; уход со страницы его останавливает', () => {
  history.replaceState(null, '', '/e2ee-check?quick=1');
  const { unmount } = render(<E2eeCheck />);
  start();
  const { options } = last();
  expect(options.quick).toBe(true);
  expect(options.video).toBeInstanceOf(HTMLVideoElement);
  unmount();
  expect(options.signal?.aborted).toBe(true);
  cleanup();
  history.replaceState(null, '', '/e2ee-check');
  render(<E2eeCheck />);
  start();
  expect(last().options.quick).toBe(false);
});

it.each([
  ['chromium', 'Chrome/125.0.0.0', /chromium.*проверены/],
  ['firefox', 'Firefox/151.0', /firefox.*проверены/],
  ['mobile', 'Chrome/143.0.0.0 Mobile', /mobile.*ещё не проверяли/],
  ['safari', 'Version/18.5 Safari/605.1.15', /safari.*ещё не проверяли/],
])('класс браузера %s (%s) назван, и сказано, проверяли ли в нём встречи', (layer, name, words) => {
  browser(layer, name);
  render(<E2eeCheck />);
  expect(screen.getByText(/^Класс этого браузера/)).toHaveTextContent(words);
});

it.each([
  ['chromium', 'Chrome/109.0.0.0'],
  ['firefox', 'Firefox/142.0'],
])('старый %s (%s): сказано, что мешает версия и какие годятся', (layer, name) => {
  browser(layer, name);
  render(<E2eeCheck />);
  const line = screen.getByText(/^Класс этого браузера/);
  expect(line).toHaveTextContent(
    `Класс этого браузера — ${layer}: его версия слишком старая для шифрованных встреч. Подойдут Chrome и Edge 125 и новее, Firefox 151 и новее или свежий Яндекс Браузер.`,
  );
  // «Ещё не проверяли» о нём неправда: проверяли, и картинки там нет.
  expect(line).not.toHaveTextContent('не проверяли');
});

it('флаг разработчика ставится и снимается здесь же: у телефона консоли нет', () => {
  render(<E2eeCheck />);
  const flag = screen.getByRole('switch', { name: /Входить и без живой проверки/ });
  expect(flag).not.toBeChecked();
  fireEvent.click(flag);
  expect(flag).toBeChecked();
  expect(localStorage.getItem('cord:dev:e2ee')).toBe('1');
  cleanup();
  render(<E2eeCheck />);
  const kept = screen.getByRole('switch', { name: /Входить и без живой проверки/ });
  expect(kept).toBeChecked();
  fireEvent.click(kept);
  expect(kept).not.toBeChecked();
  expect(localStorage.getItem('cord:dev:e2ee')).toBeNull();
});
