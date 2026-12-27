// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Lane } from './lane';
import { FakeClock } from './testing';

/** Обещание, которое решает тест: длительность заданий задаётся им, а не часами машины. */
function gate(): { open(): void; passed: Promise<void> } {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
}

function lane() {
  const clock = new FakeClock();
  clock.now = 100;
  const log: string[] = [];
  const errors: unknown[] = [];
  const timer = vi.fn((at: number, fire: () => void) => clock.timer(at, fire));
  const queue = new Lane({ now: () => clock.now, timer }, (error) => errors.push(error));
  /** Задание, которое пишет начало, ждёт и пишет конец. */
  const job = (name: string, wait?: Promise<void>) => async (at: number) => {
    log.push(`${name} at ${at}`);
    await wait;
    if (wait) log.push(`${name} done`);
  };
  /** Задание, занявшее столько времени. */
  const takes = (name: string, ms: number) => () => {
    log.push(name);
    clock.now += ms;
  };
  return { clock, log, errors, queue, job, takes, timer };
}

describe('очередь сеанса [О1]', () => {
  it('задания идут по одному и по порядку, сколько бы ни длилось каждое', async () => {
    const { log, queue, job } = lane();
    const [slow, quick] = [gate(), gate()];
    queue.push('ordinary', job('first', slow.passed));
    queue.push('ordinary', job('second', quick.passed));
    queue.push('ordinary', job('third'));
    quick.open();
    await quick.passed;
    expect(log).toEqual(['first at 100']);
    slow.open();
    await queue.idle();
    expect(log).toEqual(['first at 100', 'first done', 'second at 100', 'second done', 'third at 100']);
  });

  it('постановка ничего не исполняет сама: подписка вправе отдать событие, пока её ещё оформляют', async () => {
    const { log, queue, job } = lane();
    queue.push('ordinary', job('first'));
    expect(log).toEqual([]);
    await queue.idle();
    expect(log).toEqual(['first at 100']);
  });

  it('миг задания — миг постановки, а не исполнения', async () => {
    const { clock, log, queue, job } = lane();
    const slow = gate();
    queue.push('ordinary', job('first', slow.passed));
    queue.push('ordinary', job('second'));
    clock.now = 130;
    queue.push('ordinary', job('third'));
    slow.open();
    clock.now = 500;
    await queue.idle();
    expect(log).toEqual(['first at 100', 'first done', 'second at 100', 'third at 130']);
  });

  it('миг не убывает, даже если часы отстали: берётся миг предыдущего задания', async () => {
    const { clock, log, queue, job } = lane();
    queue.push('ordinary', job('first'));
    clock.now = 90;
    queue.push('ordinary', job('second'));
    clock.now = 101;
    queue.push('ordinary', job('third'));
    await queue.idle();
    expect(log).toEqual(['first at 100', 'second at 100', 'third at 101']);
  });

  it('выпущенное идёт сразу за исполняемым и с его мигом, а ждавшие — со своим', async () => {
    const { clock, log, queue, job } = lane();
    queue.push('ordinary', (at) => {
      log.push(`first at ${at}`);
      queue.release(job('released'));
    });
    clock.now = 120;
    queue.push('ordinary', job('second'));
    clock.now = 300;
    await queue.idle();
    expect(log).toEqual(['first at 100', 'released at 100', 'second at 120']);
  });

  it('срочное идёт сразу за исполняемым, сколько бы обычных ни ждало; у каждого рода порядок прихода', async () => {
    const { log, queue, job } = lane();
    const slow = gate();
    queue.push('ordinary', job('first', slow.passed));
    for (const name of ['a', 'b', 'c']) queue.push('ordinary', job(name));
    await Promise.resolve();
    for (const name of ['X', 'Y']) queue.push('urgent', job(name));
    queue.push('ordinary', job('d'));
    slow.open();
    await queue.idle();
    expect(log.map((line) => line.replace(' at 100', ''))).toEqual([
      ...['first', 'first done', 'X', 'Y', 'a', 'b', 'c', 'd'],
    ]);
  });

  it('срочное, пришедшее во время срочного или обычного, — впереди всех ждущих обычных', async () => {
    const { log, queue, job } = lane();
    queue.push('ordinary', () => {
      log.push('first');
      queue.push('urgent', () => {
        log.push('X');
        queue.push('urgent', job('Y'));
      });
    });
    queue.push('ordinary', job('second'));
    await queue.idle();
    expect(log).toEqual(['first', 'X', 'Y at 100', 'second at 100']);
  });

  it('обогнанное обычное исполняется в миге обогнавшего: миг не убывает', async () => {
    const { clock, log, queue, job } = lane();
    const slow = gate();
    queue.push('ordinary', job('first', slow.passed));
    queue.push('ordinary', job('early'));
    await Promise.resolve();
    clock.now = 120;
    queue.push('urgent', job('snapshot'));
    clock.now = 130;
    queue.push('ordinary', job('late'));
    slow.open();
    await queue.idle();
    expect(log).toEqual(['first at 100', 'first done', 'snapshot at 120', 'early at 120', 'late at 130']);
  });

  it('выпущенное — во главе обычных, за срочными, с мигом выпустившего', async () => {
    const { clock, log, queue, job } = lane();
    queue.push('ordinary', (at) => {
      log.push(`first at ${at}`);
      queue.release(job('released 2'));
      queue.release(job('released 1'));
    });
    queue.push('ordinary', job('second'));
    clock.now = 120;
    queue.push('urgent', () => {});
    queue.push('ordinary', job('third'));
    await queue.idle();
    // Срочное ушло вперёд ещё до первого: его миг и стал мигом остальных.
    expect(log).toEqual([
      ...['first at 120', 'released 1 at 120', 'released 2 at 120', 'second at 120', 'third at 120'],
    ]);
  });

  it('род называют всегда: без него постановка не собирается', () => {
    const { queue } = lane();
    const unnamed = () => {
      // @ts-expect-error — умолчания нет: новый вход не станет срочным молча.
      queue.push(() => {});
    };
    expect(unnamed).toBeTypeOf('function');
  });

  it('исключение — и сразу, и позже — уходит в onError, а очередь продолжает', async () => {
    const { log, errors, queue, job } = lane();
    queue.push('ordinary', () => {
      throw new Error('now');
    });
    queue.push('ordinary', async () => {
      await Promise.resolve();
      throw new Error('later');
    });
    queue.push('ordinary', job('third'));
    await queue.idle();
    expect(errors).toEqual([new Error('now'), new Error('later')]);
    expect(log).toEqual(['third at 100']);
  });

  it('idle решается после последнего задания, а у пустой очереди — сразу', async () => {
    const { log, queue, job } = lane();
    await queue.idle();
    expect(queue.busy).toBe(false);
    const slow = gate();
    queue.push('ordinary', job('first', slow.passed));
    expect(queue.busy).toBe(true);
    const idle = queue.idle().then(() => log.push('idle'));
    slow.open();
    await idle;
    expect(log).toEqual(['first at 100', 'first done', 'idle']);
    expect(queue.busy).toBe(false);
  });

  it('после close стоящие брошены, новых не берут, а idle всё равно решается', async () => {
    const { log, queue, job } = lane();
    const slow = gate();
    queue.push('ordinary', job('first', slow.passed));
    queue.push('ordinary', job('second'));
    await Promise.resolve();
    queue.close();
    queue.push('ordinary', job('third'));
    queue.release(job('fourth'));
    slow.open();
    await queue.idle();
    expect(log).toEqual(['first at 100', 'first done']);
  });

  it('очередь закрыли внутри самих часов — задание, ради которого на них смотрели, не берётся', async () => {
    const job = vi.fn();
    const now = () => (queue.close(), 100);
    const queue: Lane = new Lane({ now, timer: () => () => {} }, () => {});
    queue.push('urgent', job);
    await queue.idle();
    expect(job).not.toHaveBeenCalled();
  });
});

describe('сроки', () => {
  /** Очередь, чьи таймеры сами не срабатывают: `late()` — страница дошла до них наконец. */
  function deaf() {
    const all = lane();
    const armed: { at: number; fire: () => void; cancelled: boolean }[] = [];
    all.timer.mockImplementation((at, fire) => {
      const timer = { at, fire, cancelled: false };
      armed.push(timer);
      return () => (timer.cancelled = true);
    });
    return { ...all, armed, late: () => armed.forEach(({ fire }) => fire()) };
  }

  it('настал посреди работы — очередь сама зовёт его между заданиями, и ровно раз', async () => {
    const { log, queue, job, takes, armed, late } = deaf();
    queue.alarm(130, () => {
      log.push('rung');
      queue.push('urgent', job('tick'));
    });
    for (const name of ['a', 'b', 'c', 'd']) queue.push('ordinary', takes(name, 15));
    await queue.idle();
    expect(log).toEqual(['a', 'b', 'rung', 'tick at 130', 'c', 'd']);
    // Таймер, до которого страница дошла после, ничего не находит — даже если снять его не вышло.
    expect(armed).toMatchObject([{ at: 130, cancelled: true }]);
    late();
    await queue.idle();
    expect(log).toHaveLength(6);
  });

  it('обычное задание срока встаёт за обычными, что уже ждут', async () => {
    const { log, queue, job, takes } = deaf();
    queue.alarm(110, () => queue.push('ordinary', job('beat')));
    for (const name of ['a', 'b']) queue.push('ordinary', takes(name, 15));
    await queue.idle();
    expect(log).toEqual(['a', 'b', 'beat at 115']);
  });

  it('очередь пуста — срок зовёт таймер, тоже раз; ещё не настал — не зовёт никто', async () => {
    const { clock, log, queue, job } = lane();
    queue.alarm(200, () => log.push('rung'));
    queue.push('ordinary', job('a'));
    await queue.idle();
    expect(log).toEqual(['a at 100']);
    await clock.advance(99);
    expect(log).toHaveLength(1);
    await clock.advance(1);
    expect(log).toEqual(['a at 100', 'rung']);
    queue.push('ordinary', job('b'));
    await queue.idle();
    expect(log).toHaveLength(3);
  });

  it('порт зовёт прямо из вызова — срок сработал раз, уже после него', async () => {
    const { log, errors } = lane();
    const now = () => 100;
    const queue = new Lane({ now, timer: (_, fire) => (fire(), () => {}) }, (error) => errors.push(error));
    queue.alarm(90, () => log.push('rang'));
    expect(log).toEqual([]);
    await queue.idle();
    expect([log, errors]).toEqual([['rang'], []]);
  });

  it('снятый не зовётся никем, снять дважды и снять сработавший — ничего', async () => {
    const { clock, log, queue, takes, armed, late } = deaf();
    const cancel = queue.alarm(110, () => log.push('rung'));
    const fired = queue.alarm(120, () => log.push('second'));
    cancel();
    cancel();
    queue.push('ordinary', takes('a', 50));
    queue.push('ordinary', takes('b', 0));
    await queue.idle();
    fired();
    clock.now = 500;
    late();
    expect(log).toEqual(['a', 'second', 'b']);
    expect(armed.every(({ cancelled }) => cancelled)).toBe(true);
  });

  it('с концом очереди сроки сняты', async () => {
    const { log, queue, armed, late } = deaf();
    queue.alarm(110, () => log.push('rung'));
    queue.close();
    late();
    await queue.idle();
    expect(armed).toMatchObject([{ cancelled: true }]);
    expect(log).toEqual([]);
  });
});
