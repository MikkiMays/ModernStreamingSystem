// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { FlowWatch, flowOf, StartWatch, type Counts, type Flow } from './watch';

describe('мимо воркера', () => {
  /** Снимок: `[счётчик движка, увидел воркер, отдал декодеру]`; воркер до и после движка — одинаков. */
  const watching = (exact: boolean, name: 'frames' | 'packets') => {
    const watch = new FlowWatch(exact);
    return (flow: number, seen: number, handed = 0) => {
      const counts = { seen, handed };
      return watch.judge({ [name]: flow }, counts, counts);
    };
  };

  it.each([
    ['frames', 3],
    ['packets', 20],
  ] as const)('%s: считается сумма с того мига, как воркер замолчал; предел — %i', (name, limit) => {
    const at = watching(false, name);
    expect(at(100, 50)).toBe(0);
    for (let i = 1; i <= limit; i++) expect(at(100 + i, 50)).toBe(0);
    expect(at(101 + limit, 50)).toBe(limit + 1);
    expect(at(151 + limit, 50)).toBe(limit + 51);
  });

  it('медленнее некуда: ровно порог за опрос, сто тридцать опросов подряд, — не молчание', () => {
    const at = watching(false, 'packets');
    const answers = Array.from({ length: 130 }, (_, i) => at(i * 20, 7));
    expect(answers.findIndex((missed) => missed > 0)).toBe(2);
    expect(answers.slice(2).every((missed) => missed > 0)).toBe(true);
  });

  it('воркер увидел хоть один кадр — счёт заново, с того же снимка', () => {
    const at = watching(false, 'packets');
    at(100, 50);
    expect(at(115, 50)).toBe(0);
    expect(at(1000, 51)).toBe(0);
    expect(at(1020, 51)).toBe(0);
    expect(at(1021, 51)).toBe(21);
  });

  it('кадр попал между вопросами воркеру: такой снимок счёта не начинает', () => {
    const watch = new FlowWatch(false);
    const [one, two] = [50, 51].map((seen) => ({ seen, handed: 0 })) as [Counts, Counts];
    watch.judge({ packets: 100 }, one, two);
    expect(watch.judge({ packets: 200 }, two, two)).toBe(0);
    expect(watch.judge({ packets: 300 }, two, two)).toBe(100);
    // Вопрос «до» застал прежнее число, «после» — новое: воркер жив.
    expect(watch.judge({ packets: 400 }, two, { seen: 52, handed: 0 })).toBe(0);
  });

  it('счётчик движка упал или пропал — считать не от чего', () => {
    const at = watching(false, 'packets');
    at(5000, 50);
    expect(at(40, 50)).toBe(0);
    expect(at(60, 50)).toBe(0);
    expect(at(61, 50)).toBe(21);
    const watch = new FlowWatch(false);
    const still = { seen: 5, handed: 0 };
    watch.judge({ packets: 10, bytes: 1000 }, still, still);
    expect(watch.judge({ packets: 100 }, still, still)).toBe(0);
    expect(watch.judge({ packets: 200, frames: 50 }, still, still)).toBe(0);
    // Поток на время исчез из отчёта и вернулся с прежним числом.
    for (let i = 0; i < 2; i++) expect(watch.judge({}, still, still)).toBe(0);
    expect(watch.judge({ packets: 1000 }, still, still)).toBe(0);
    expect(watch.judge({ packets: 1021 }, still, still)).toBe(21);
    // И поток, который пропал, ничего ещё не насчитав.
    const early = new FlowWatch(false);
    for (const flow of [{ packets: 0 }, {}, { packets: 1000 }])
      expect(early.judge(flow, still, still)).toBe(0);
  });

  it('счётчики одного конца обязаны расти вместе: повторы и заполнение — не кадры', () => {
    const watch = new FlowWatch(false);
    const still = { seen: 5, handed: 0 };
    const at = (frames: number, packets: number, bytes: number) =>
      watch.judge({ frames, packets, bytes }, still, still);
    at(50, 100, 9000);
    expect(at(50, 400, 90_000)).toBe(0);
    expect(at(80, 400, 9000)).toBe(0);
    expect(at(80, 100, 90_000)).toBe(0);
    expect(at(80, 400, 90_000)).toBe(30);
  });

  it('у воркера такого конца нет — это тоже молчание; появился — счёт заново', () => {
    const at = watching(false, 'packets');
    at(0, -1);
    expect(at(100, -1)).toBe(100);
    expect(at(200, 0)).toBe(0);
  });

  describe('в декодер — только отданное воркером', () => {
    it('чужая единица среди честных видна, хотя воркер не молчит', () => {
      const at = watching(true, 'frames');
      let [frames, handed] = [0, 0];
      const answers = Array.from({ length: 8 }, () => {
        handed += 10;
        frames += 11;
        return at(frames, handed, handed);
      });
      expect(answers).toEqual([0, 0, 0, 4, 5, 6, 7, 8]);
    });

    it('с самого начала: единицы, вошедшие до первого снимка, тоже посчитаны', () => {
      expect(watching(true, 'frames')(4, 0, 0)).toBe(4);
      expect(watching(true, 'frames')(3, 0, 0)).toBe(0);
      expect(watching(false, 'frames')(4, 0, 0)).toBe(0);
    });

    it('поток исчез из отчёта и вернулся с прежним числом — не чужие кадры', () => {
      const watch = new FlowWatch(true);
      const at = (flow: Flow, handed: number) => {
        const counts = { seen: handed, handed };
        return watch.judge(flow, counts, counts);
      };
      expect(at({}, 0)).toBe(0);
      expect(at({ frames: 40 }, 40)).toBe(0);
      watch.reset();
      expect(at({ frames: 60 }, 60)).toBe(0);
      expect(at({}, 60)).toBe(0);
      expect(at({ frames: 60 }, 61)).toBe(0);
      expect(at({ frames: 65 }, 61)).toBe(5);
    });

    it('единицы, которые движок выбросил, — не долг', () => {
      const at = watching(true, 'frames');
      expect(at(10, 100, 100)).toBe(0);
      expect(at(100, 190, 190)).toBe(0);
    });

    it('движок опрошен между вопросами: судят по последнему ответу, считают от первого', () => {
      const watch = new FlowWatch(true);
      const counts = (one: number) => ({ seen: one, handed: one });
      expect(watch.judge({ frames: 8 }, counts(0), counts(10))).toBe(0);
      watch.reset();
      expect(watch.judge({ frames: 105 }, counts(100), counts(110))).toBe(0);
      expect(watch.judge({ frames: 125 }, counts(110), counts(120))).toBe(0);
      expect(watch.judge({ frames: 129 }, counts(120), counts(120))).toBe(4);
    });

    it.each<[string, (watch: FlowWatch) => void, number]>([
      ['счётчик движка упал', () => {}, 2],
      ['новый воркер или новая привязка', (watch) => watch.reset(), 500],
    ])('%s — счёт от этого снимка', (_, change, frames) => {
      const watch = new FlowWatch(true);
      const at = (flow: number, handed: number) => {
        const counts = { seen: handed, handed };
        return watch.judge({ frames: flow }, counts, counts);
      };
      at(400, 400);
      change(watch);
      expect(at(frames, 3)).toBe(0);
      expect(at(frames + 10, 13)).toBe(0);
      expect(at(frames + 24, 23)).toBe(4);
    });
  });

  it('наибольшее расхождение помнится, и честное тоже', () => {
    const watch = new FlowWatch(false);
    const at = (packets: number, seen: number) =>
      watch.judge({ packets }, { seen, handed: 0 }, { seen, handed: 0 });
    at(0, 1);
    at(7, 1);
    at(9, 2);
    at(12, 2);
    expect(watch.largest).toBe(7);
  });
});

describe('что прошло через конец', () => {
  const rows = [
    {
      packetsSent: 10,
      retransmittedPacketsSent: 2,
      bytesSent: 900,
      retransmittedBytesSent: 100,
      framesEncoded: 3,
    },
    { packetsSent: 5, bytesSent: 50, framesEncoded: 2 },
  ];

  it('отправитель — по всем слоям, без повторов; у видео — и кадры кодировщика', () => {
    expect(flowOf('send', 'video', rows)).toEqual({ packets: 13, bytes: 850, frames: 5 });
    expect(flowOf('send', 'audio', [{ packetsSent: 7, bytesSent: 70 }])).toEqual({ packets: 7, bytes: 70 });
  });
  it('приёмник звука — принятое; видео — собранные после преобразования кадры', () => {
    const inbound = [{ packetsReceived: 70, bytesReceived: 700, framesReceived: 9, framesDecoded: 7 }];
    expect(flowOf('receive', 'audio', inbound)).toEqual({ packets: 70, bytes: 700 });
    expect(flowOf('receive', 'video', inbound)).toEqual({ frames: 9 });
    expect(flowOf('receive', 'video', [{ framesDecoded: 7 }])).toEqual({ frames: 7 });
  });
  it('счётчика нет ни в одной строке — его нет и в ответе', () => {
    expect(flowOf('send', 'video', [{ packetsSent: 1 }])).toEqual({ packets: 1 });
    expect(flowOf('receive', 'video', [])).toEqual({});
  });
});

describe('сторож старта', () => {
  /** Снимки раз в 500 мс: `[отдано декодеру, показано]`. Ответы — подряд. */
  function run(samples: [number, number][], options?: ConstructorParameters<typeof StartWatch>[0]) {
    const watch = new StartWatch(options);
    const answers = samples.map(([emitted, decoded], i) => watch.sample(i * 500, emitted, decoded));
    return { watch, answers };
  }
  const repeat = (length: number, make: (i: number) => [number, number]) =>
    Array.from({ length }, (_, i) => make(i));

  it('честный старт: ни одной просьбы, конец — на третьем снимке с ростом', () => {
    const { watch, answers } = run(repeat(4, (i) => [i * 15, i * 15]));
    expect(answers).toEqual(['wait', 'wait', 'wait', 'done']);
    expect([watch.requests, watch.stalls]).toEqual([0, 0]);
  });

  it('замирание: просьба через секунду, повтор через две, после третьей — конец', () => {
    const { watch, answers } = run(repeat(17, (i) => [i * 15, i === 0 ? 0 : 1]));
    const at = (answer: string) => answers.flatMap((one, i) => (one === answer ? [i * 500] : []));
    // Последний рост — на 500 мс.
    expect(at('request')).toEqual([1500, 3500, 5500]);
    expect(at('done')[0]).toBe(7500);
    expect(watch.requests).toBe(3);
    expect(watch.stalls).toBe(1);
  });

  it('видео пошло после первой просьбы — больше просьб нет', () => {
    const { watch, answers } = run([
      [1, 0],
      [15, 1],
      [30, 1],
      [45, 1],
      [60, 16],
      [75, 31],
      [90, 46],
    ]);
    expect(answers).toEqual(['wait', 'wait', 'wait', 'request', 'wait', 'wait', 'done']);
    expect([watch.requests, watch.stalls]).toEqual([1, 1]);
  });

  it('рост обязан быть в трёх снимках подряд', () => {
    const { answers } = run([
      [1, 0],
      [15, 1],
      [30, 2],
      [30, 2],
      [45, 3],
      [60, 4],
      [75, 5],
    ]);
    expect(answers.indexOf('done')).toBe(6);
  });

  it('пауза отправителя: просьб нет, конец — по окну', () => {
    const { watch, answers } = run(repeat(21, () => [1, 1]));
    expect(answers.slice(0, 20)).toEqual(Array(20).fill('wait'));
    expect(answers[20]).toBe('done');
    expect([watch.requests, watch.stalls]).toEqual([0, 0]);
  });

  it('показ экрана с редкими кадрами: единица, отданная только что, — ещё не замирание', () => {
    // Кадр раз в две секунды: снимок застаёт его уже отданным, но ещё не показанным.
    const { watch } = run(repeat(20, (i) => [1 + Math.floor(i / 4), 1 + Math.floor((i - 1) / 4)]));
    expect(watch.requests).toBe(0);
  });

  it('счётчик показанного упал — это рост с нового числа, без просьбы', () => {
    const { watch, answers } = run([
      [1, 500],
      [15, 500],
      [30, 3],
      [45, 18],
      [60, 33],
    ]);
    expect(answers).toEqual(['wait', 'wait', 'wait', 'wait', 'done']);
    expect(watch.requests).toBe(0);
  });

  it('сроки и пределы можно задать', () => {
    const { answers } = run(
      repeat(6, (i) => [i, 0]),
      { stallMs: 500, repeatMs: 500, limit: 2, windowMs: 9000 },
    );
    expect(answers).toEqual(['wait', 'wait', 'request', 'request', 'done', 'done']);
  });
});
