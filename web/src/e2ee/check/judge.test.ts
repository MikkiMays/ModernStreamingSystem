// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildReport,
  codecChecks,
  combine,
  judge,
  longestPause,
  median,
  named,
  passedBy,
  worst,
  type CodecNumbers,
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
  it('первая версия; «всё в порядке» — ни одного fail', () => {
    const report = buildReport({
      quick: true,
      environment: { api: 'script' },
      items: [item(1, 'pass'), item(2, 'skip')],
    });
    expect(report).toMatchObject({ v: 1, quick: true, ok: true });
    expect(buildReport({ ...report, items: [item(1, 'pass'), item(2, 'fail')] }).ok).toBe(false);
  });
  it('пункты — по номерам, а не по порядку прогона', () => {
    const items = [item(16, 'skip'), item(2, 'pass')];
    expect(buildReport({ quick: false, environment: {}, items }).items.map(({ id }) => id)).toEqual([2, 16]);
  });
  it('сколько петель шли тем, чем названы, — в отчёте', () => {
    const report = { quick: false, environment: {}, items: [item(1, 'pass')] };
    expect(buildReport({ ...report, loops: { ran: 5, named: 7 } }).loops).toEqual({ ran: 5, named: 7 });
    expect(buildReport(report).loops).toEqual({ ran: 0, named: 0 });
  });
  describe('проверено всё', () => {
    const whole = (loops: Report['loops'], ...items: Item[]) =>
      buildReport({ quick: false, environment: {}, items, loops }).whole;
    const skip = (reason: Reason): Item => ({ ...item(3, 'skip'), reason });
    const SAME = { ran: 6, named: 6 };
    it.each(['no-api', 'no-codec', 'no-method', 'open-without-transform'] as const)(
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
