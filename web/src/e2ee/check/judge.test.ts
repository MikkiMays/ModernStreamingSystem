// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildReport,
  codecChecks,
  combine,
  cost,
  gap,
  judge,
  longestPause,
  median,
  named,
  naming,
  passedBy,
  passedGap,
  worst,
  type CodecNumbers,
  type GapCase,
  type Item,
  type Reason,
  type Report,
} from './judge';

const good: CodecNumbers = {
  framesEncoded: 100,
  framesDecoded: 95,
  sealed: 100,
  in: 100,
  opened: 94,
  empty: 2,
  sfu: 1,
  emitted: 97,
  repeated: 3,
  auth: 0,
  malformed: 0,
  timed: 200,
  slow: 10,
};

describe('зачёт', () => {
  it('всё сошлось — pass, иначе fail с именами', () => {
    expect(judge({ a: true, b: true })).toEqual({ outcome: 'pass' });
    expect(judge({ a: true, b: false, c: false })).toEqual({ outcome: 'fail', failed: ['b', 'c'] });
  });

  it.each([
    ['opened', { opened: 93, emitted: 96 }],
    ['only', { emitted: 98 }],
    ['only', { emitted: 96 }],
    ['clean', { auth: 1 }],
    ['clean', { malformed: 1 }],
    ['decoded', { framesDecoded: 94 }],
    ['flowed', { framesEncoded: 0, framesDecoded: 0 }],
    ['flowed', { in: 0, opened: 0, empty: 0, sfu: 0, emitted: 0, repeated: 0 }],
    ['fast', { slow: 11 }],
  ] as const)('кодек: %s', (name, change) => {
    expect(judge(codecChecks(good))).toEqual({ outcome: 'pass' });
    expect(judge(codecChecks({ ...good, ...change })).failed).toEqual([name]);
  });
  it('звук показанных кадров не считает', () => {
    const audio = { ...good, framesEncoded: null, framesDecoded: null };
    expect(judge(codecChecks(audio))).toEqual({ outcome: 'pass' });
    expect(judge(codecChecks({ ...audio, opened: 0, emitted: 3 })).failed).toEqual(['opened']);
  });

  it('мимо воркера — больше трёх кадров на любой стороне, и только в сторону недостачи', () => {
    const flow = { sent: 100, sealed: 97, received: 100, seen: 97 };
    expect(passedBy(flow)).toEqual({ sender: 3, receiver: 3 });
    expect(judge({ ok: passedBy(flow).sender <= 3 }).outcome).toBe('pass');
    expect(passedBy({ ...flow, sealed: 120 }).sender).toBe(-20);
  });

  it('худший из нескольких: fail сильнее pass, pass сильнее skip', () => {
    expect(worst([])).toBe('skip');
    expect(worst(['skip', 'pass'])).toBe('pass');
    expect(worst(['pass', 'fail', 'skip'])).toBe('fail');
  });

  describe('кодек, который шёл на самом деле', () => {
    const pass = { outcome: 'pass' } as const;
    it('тот же — вердикт как есть; другой — пропуск со своей причиной, но не провала', () => {
      const failed = { outcome: 'fail' as const, failed: ['opened'] };
      expect(named(pass, true)).toEqual(pass);
      expect(named(pass, false)).toEqual({ outcome: 'skip', reason: 'other-codec' });
      expect(named(failed, false)).toEqual(failed);
    });
    it('движок не говорит, чем шёл, — зачесть нечего', () => {
      expect(named(pass, null)).toEqual({ outcome: 'skip', reason: 'no-method' });
    });

    const [other, unseen, missing] = (['other-codec', 'not-seen', 'no-method'] as const).map((reason) => ({
      outcome: 'skip' as const,
      reason,
    }));
    it.each([
      ['ничего не было', [], { outcome: 'skip', reason: 'no-codec' }],
      ['одна петля шла не тем — пункт не сошёлся целиком', [pass, other!, pass], other],
      [
        'провал сильнее',
        [other!, { outcome: 'fail', reason: 'error' }],
        { outcome: 'fail', reason: 'error' },
      ],
      ['чего в браузере нет вовсе, сошедшемуся не мешает', [missing!, pass], pass],
      ['а что не случилось — мешает', [pass, missing!, unseen!], unseen],
      ['и важнее того, чего нет', [missing!, other!], other],
      ['одни пропуски — причина первого', [missing!, missing!], missing],
    ] as const)('вместе: %s', (_, results, expected) => {
      expect(combine(results)).toEqual(expected);
    });
  });
});

describe('кадры называют свой кодек', () => {
  const ends = (...rows: [frames: number, unnamed: number][]) =>
    rows.map(([frames, unnamed]) => ({ frames, unnamed }));
  it('названы все, с обеих сторон, — сошлось', () => {
    expect(naming(ends([300, 0], [298, 0]))).toEqual({ outcome: 'pass' });
  });
  it('один безымянный среди сотен — уже провал, и своими словами', () => {
    expect(naming(ends([300, 0], [298, 1]))).toEqual({ outcome: 'fail', reason: 'unnamed' });
  });
  it('безымянное не ушло дальше отправителя, и второй стороне судить не о чем — всё равно провал', () => {
    expect(naming(ends([300, 300], [0, 0]))).toEqual({ outcome: 'fail', reason: 'unnamed' });
  });
  it('кадров не было — ни у всех, ни у одного конца — пропуск, а не «сошлось»', () => {
    const unseen = { outcome: 'skip', reason: 'not-seen' };
    expect(naming([])).toEqual(unseen);
    expect(naming(ends([0, 0], [0, 0]))).toEqual(unseen);
    expect(naming(ends([300, 0], [0, 0]))).toEqual(unseen);
  });
});

describe('воркер преобразования не запущен', () => {
  const silent = { video: { bytes: 0, frames: 0 }, audio: { bytes: 0, packets: 0 } };
  const control = {
    send: { video: { bytes: 90_000, frames: 30 }, audio: { bytes: 7000, packets: 70 } },
    receive: { video: { frames: 28 }, audio: { samples: 48_000 } },
  };
  const one = (rest: Partial<GapCase> = {}): GapCase => ({
    end: 'send',
    worker: 'loading',
    roomMs: 900,
    passed: silent,
    ...rest,
  });

  it('ничего не прошло, а идти было чему — сошлось', () => {
    expect(gap(control, [one(), one({ end: 'receive', worker: 'dead' })])).toEqual({ outcome: 'pass' });
  });
  it.each([
    ['видео', { ...silent, video: { bytes: 1200, frames: 0 } }],
    ['один пакет звука', { ...silent, audio: { bytes: 0, packets: 1 } }],
  ])('прошло хоть что-то (%s) хоть в одном случае — провал, и своими словами', (_, passed) => {
    expect(gap(control, [one(), one({ passed })])).toEqual({ outcome: 'fail', reason: 'open-before-start' });
  });
  it('прошедшее важнее случая, который сорвался или не успел', () => {
    const leak = one({ passed: { ...silent, video: { bytes: 1, frames: 0 } } });
    const broken = one({ passed: null, error: 'TimeoutError' });
    expect(gap(control, [broken, one({ roomMs: 0 }), leak]).reason).toBe('open-before-start');
    expect(gap(control, [broken, one()])).toEqual({ outcome: 'fail', reason: 'error' });
  });
  it('воркер поднялся раньше, чем кадрам стало куда идти, — ничего не доказано', () => {
    expect(gap(control, [one(), one({ roomMs: 199 })])).toEqual({ outcome: 'skip', reason: 'not-seen' });
    expect(gap(control, [one(), one({ roomMs: 200 })])).toEqual({ outcome: 'pass' });
  });
  it('рядом, без преобразования, тоже ничего не шло — тишина ничего не значит', () => {
    const mute = { ...control, send: { ...control.send, audio: { bytes: 0, packets: 0 } } };
    expect(gap(mute, [one()])).toEqual({ outcome: 'skip', reason: 'not-seen' });
    const blind = { ...control, receive: { ...control.receive, video: { frames: 0 } } };
    expect(gap(blind, [one()])).toEqual({ outcome: 'skip', reason: 'not-seen' });
  });
  it('движок не дал преобразования на мёртвом воркере — конец не соединён, проходить нечему', () => {
    const refused = one({ worker: 'dead', roomMs: null, refused: 'InvalidStateError' });
    expect(gap(control, [one(), refused])).toEqual({ outcome: 'pass' });
  });

  it('считают за преобразованием: отправителя — по дошедшему, приёмника — по отданному декодеру', () => {
    const video = { packetsReceived: 120, bytesReceived: 50_000, framesReceived: 14, framesDecoded: 3 };
    const audio = { packetsReceived: 29, bytesReceived: 2000, jitterBufferEmittedCount: 960 };
    const flows = { video, audio } as unknown as Parameters<typeof passedGap>[1];
    expect(passedGap('send', flows)).toEqual({
      video: { bytes: 50_000, frames: 14 },
      audio: { bytes: 2000, packets: 29 },
    });
    // До преобразования приёмника кадры дошли — это не утечка; утечка — то, что взял декодер.
    expect(passedGap('receive', flows)).toEqual({ video: { frames: 3 }, audio: { samples: 960 } });
    expect(passedGap('receive', { video: {}, audio: {} } as never)).toEqual({
      video: { frames: 0 },
      audio: { samples: 0 },
    });
  });
});

describe('цена шифра', () => {
  it('среднее — по всем кадрам, а не по петлям; дольше всего — наибольшее; медленные — вместе', () => {
    expect(
      cost([
        { sum: 30, count: 300, max: 1.25, slow: 0 },
        { sum: 40, count: 50, max: 7.5, slow: 2 },
        { sum: 10, count: 50, max: 3, slow: 0 },
      ]),
    ).toEqual({ frames: 400, meanMs: 0.2, maxMs: 7.5, slow: 2 });
  });
  it('тысячные миллисекунды видны: шифр укладывается и в них', () => {
    expect(cost([{ sum: 1, count: 24, max: 0.1, slow: 0 }]).meanMs).toBe(0.042);
  });
  it('кадров не было — среднего нет, и это не `NaN` и не ноль', () => {
    const none = { frames: 0, meanMs: null, maxMs: null, slow: 0 };
    expect(cost([])).toEqual(none);
    expect(cost([{ sum: 0, count: 0, max: 0, slow: 0 }])).toEqual(none);
  });
});

describe('числа', () => {
  it('медиана', () => {
    expect(median([])).toBeNull();
    expect(median([9, 1, 5])).toBe(5);
    expect(median([4, 1, 2, 9])).toBe(3);
  });
  it('самая долгая остановка счётчика — и та, что в конце', () => {
    const at = (values: number[]) => values.map((value, i) => ({ at: i * 100, value }));
    expect(longestPause(at([0, 1, 2, 3]))).toBe(100);
    expect(longestPause(at([0, 1, 1, 1, 2]))).toBe(300);
    expect(longestPause(at([0, 1, 2, 2, 2, 2]))).toBe(300);
    expect(longestPause([])).toBe(0);
  });
});

describe('отчёт', () => {
  const item = (id: number, outcome: Item['outcome']): Item => ({ id, name: 'codecs', outcome, data: {} });
  it('вторая версия; «всё в порядке» — ни одного fail', () => {
    const report = buildReport({
      quick: true,
      environment: { api: 'script' },
      items: [item(1, 'pass'), item(2, 'skip')],
    });
    expect(report).toMatchObject({ v: 2, quick: true, ok: true });
    expect(buildReport({ ...report, items: [item(1, 'pass'), item(2, 'fail')] }).ok).toBe(false);
  });
  it('пункты — по номерам, а не по порядку прогона', () => {
    const items = [item(16, 'skip'), item(2, 'pass')];
    expect(buildReport({ quick: false, environment: {}, items }).items.map(({ id }) => id)).toEqual([2, 16]);
  });
  it('собирается и в старом браузере, где массив не умеет `toSorted`: его отчёт и нужен', () => {
    const own = Object.getOwnPropertyDescriptor(Array.prototype, 'toSorted')!;
    Reflect.deleteProperty(Array.prototype, 'toSorted');
    try {
      const items = [item(16, 'skip'), item(2, 'pass')];
      const report = buildReport({ quick: false, environment: {}, items });
      expect(report.items.map(({ id }) => id)).toEqual([2, 16]);
      expect(items.map(({ id }) => id)).toEqual([16, 2]);
      expect(median([9, 1, 5])).toBe(5);
    } finally {
      Object.defineProperty(Array.prototype, 'toSorted', own);
    }
  });
  it('сколько петель шли тем, чем названы, — в отчёте', () => {
    const report = { quick: false, environment: {}, items: [item(1, 'pass')] };
    expect(buildReport({ ...report, loops: { ran: 5, named: 7 } }).loops).toEqual({ ran: 5, named: 7 });
    expect(buildReport(report).loops).toEqual({ ran: 0, named: 0 });
  });
  it('цена шифра — в отчёте по сторонам и по видам; не мерили — так и сказано', () => {
    const report = { quick: false, environment: {}, items: [item(1, 'pass')] };
    const none = { frames: 0, meanMs: null, maxMs: null, slow: 0 };
    expect(buildReport(report).cost).toEqual({
      seal: { video: none, audio: none },
      open: { video: none, audio: none },
    });
    const timed = { sum: 9, count: 90, max: 2, slow: 0 };
    const empty = { video: [], audio: [] };
    const { cost: said } = buildReport({
      ...report,
      timings: { seal: { video: [timed], audio: [] }, open: { ...empty, audio: [timed, timed] } },
    });
    expect(said.seal).toEqual({ video: { frames: 90, meanMs: 0.1, maxMs: 2, slow: 0 }, audio: none });
    expect(said.open).toEqual({ video: none, audio: { frames: 180, meanMs: 0.1, maxMs: 2, slow: 0 } });
  });
  describe('проверено всё', () => {
    const whole = (loops: Report['loops'], ...items: Item[]) =>
      buildReport({ quick: false, environment: {}, items, loops }).whole;
    const skip = (reason: Reason): Item => ({ ...item(3, 'skip'), reason });
    const SAME = { ran: 6, named: 6 };
    it.each(['no-api', 'old-api', 'no-codec', 'no-method', 'open-without-transform'] as const)(
      'пропуск того, чего в браузере нет, — `%s` — ничего не скрывает',
      (reason) => expect(whole(SAME, item(1, 'pass'), skip(reason))).toBe(true),
    );
    it.each(['not-seen', 'not-decoded', 'other-codec', 'error'] as const)(
      'пропуск того, что браузер делает обычно, — `%s` — уже не «всё»',
      (reason) => expect(whole(SAME, item(1, 'pass'), skip(reason))).toBe(false),
    );
    it('и петля не тем кодеком, и пропуск без причины — тоже', () => {
      expect(whole({ ran: 5, named: 6 }, item(1, 'pass'))).toBe(false);
      expect(whole(SAME, item(1, 'pass'), item(2, 'skip'))).toBe(false);
    });
  });
  it('пустой прогон — не «всё в порядке»', () => {
    expect(buildReport({ quick: false, environment: {}, items: [] }).ok).toBe(false);
    expect(buildReport({ quick: false, environment: {}, items: [item(1, 'skip')] }).ok).toBe(false);
  });
});
