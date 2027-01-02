// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { row } from '../testing';
import { Meeting, type MeetingOptions } from './checks';
import type { Device } from './device';
import { crowd, gathering } from './gatherings';

/**
 * Честные встречи на виртуальных часах: каждый сценарий — на нескольких зёрнах, зерно видно в имени упавшей проверки.
 * Обычный прогон берёт первые три; полный — `E2EE_STATE_SEEDS=10` — обязателен для любой правки модуля, его ведёт CI.
 */
const COUNT = Number(process.env.E2EE_STATE_SEEDS ?? 3);
if (!Number.isSafeInteger(COUNT) || COUNT < 1)
  throw new Error('E2EE_STATE_SEEDS: a positive integer expected');
const SEEDS = Array.from({ length: COUNT }, (_, index) => index + 1);
const each = (
  name: string,
  play: (meeting: Meeting) => void,
  { timeout, ...options }: MeetingOptions & { timeout?: number } = {},
) =>
  it.each(SEEDS)(
    `${name} — зерно %i`,
    (seed) => {
      const meeting = new Meeting(seed, options);
      play(meeting);
      expect(meeting.faults()).toEqual([]);
    },
    timeout,
  );

/** Встреча из `count` устройств со ссылкой, которая уже успокоилась. */
function gathered(meeting: Meeting, count: number, linked = true): Device[] {
  const devices = Array.from({ length: count }, () => meeting.join({ linked }));
  meeting.run(10_000);
  meeting.expectAllHear(devices);
  return devices;
}

describe('встреча: вход', () => {
  each('трое со ссылкой входят по очереди', (meeting) => {
    const devices: Device[] = [];
    for (let i = 0; i < 3; i++) {
      devices.push(meeting.join({ linked: true }));
      meeting.run(3000);
    }
    meeting.run(5000);
    meeting.expectAllHear(devices);
  });

  each('пятеро входят за 200 мс', (meeting) => {
    const devices: Device[] = [];
    for (let i = 0; i < 5; i++) {
      devices.push(meeting.join({ linked: true }));
      meeting.run(40);
    }
    meeting.run(10_000);
    meeting.expectAllHear(devices);
  });

  each('гость без ссылки: клик у одного, якорь, остальные — по поручительству', (meeting) => {
    const devices = gathered(meeting, 3);
    const guest = meeting.join({ linked: false });
    meeting.run(5000);
    expect(guest.view().rcp).toEqual([]);
    expect(devices[0]!.view().ask).toEqual([guest.row]);
    devices[0]!.approve(guest.row);
    meeting.run(8000);
    meeting.expectAllHear([...devices, guest]);
    expect(guest.view().overall).toBe('ok');
  });

  each(
    'беседа Telegram без ссылок',
    (meeting) => {
      const devices = gathered(meeting, 4, false);
      devices.push(meeting.join({ linked: false }));
      meeting.run(8000);
      meeting.expectAllHear(devices);
    },
    { telegram: true },
  );
});

describe('встреча: уход', () => {
  each('ядро работает: прежние ключи умерли, ушедший не знает ни одной новой метки', (meeting) => {
    const [leaver, ...left] = gathered(meeting, 4) as [Device, ...Device[]];
    const before = left.map((device) => device.view().send!.built);
    leaver.leave();
    meeting.run(5000);
    left.forEach((device, index) => {
      expect(device.view().send!.active).toBeGreaterThan(before[index]!);
      expect(meeting.knows(leaver.row, device)).toBe(false);
      for (const other of left) if (other !== device) expect(device.liveKeys(other.row)).toHaveLength(1);
      expect(device.liveKeys(leaver.row)).toEqual([]);
    });
    meeting.expectAllHear(left);
  });

  each('ядро не отвечает отправителю 10 с: переход по пределу, потом получатели догоняют', (meeting) => {
    const [leaver, sender, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    const { active } = sender.view().send!;
    meeting.core.ignore(sender.row, 10_000);
    leaver.leave();
    // Снимок дошёл, секунда, 3 с предела.
    meeting.run(4600);
    expect(sender.view().send!.active).toBeGreaterThan(active);
    expect(meeting.knows(leaver.row, sender)).toBe(false);
    expect(left.some((device) => device.hears(sender))).toBe(false);
    meeting.run(15_000);
    meeting.expectAllHear([sender, ...left]);
  });

  each('своя строка исключена: публикация прекращена сразу, остальные продолжают', (meeting) => {
    const [kicked, ...left] = gathered(meeting, 3) as [Device, ...Device[]];
    meeting.core.remove(kicked.row);
    meeting.run(500);
    expect(kicked.view()).toMatchObject({ phase: 'ended', publish: false });
    const { framesSent } = kicked;
    meeting.run(8000);
    expect(kicked.framesSent).toBe(framesSent);
    meeting.expectAllHear(left);
  });
});

describe('встреча: страница спит', () => {
  each(
    'два ухода через 600 мс, и странице не дают времени 2,6 с: ушедших не называет ни одно поколение',
    (meeting) => {
      const [first, second, sender, ...left] = gathered(meeting, 5) as [Device, Device, Device, ...Device[]];
      const { built } = sender.view().send!;
      first.leave();
      meeting.run(600);
      second.leave();
      meeting.run(250);
      // Обе секунды истекут во сне, а предел перехода от первого ухода — ещё нет.
      sender.sleep(2600);
      meeting.run(2700);
      expect(sender.view().send!.built).toBe(built + 1);
      meeting.run(8000);
      meeting.expectAllHear([sender, ...left]);
    },
  );
});

describe('встреча: предел у воркера заранее', () => {
  each('странице не дают времени с самого снимка: ключом, известным ушедшему, не шифруют', (meeting) => {
    const [leaver, sender, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    leaver.leave();
    meeting.run(250);
    sender.sleep(8000);
    meeting.run(7900);
    expect(sender.activeLabel()).toBeNull();
    meeting.run(5000);
    meeting.expectAllHear([sender, ...left]);
  });

  each('новичок принят внутри чужой секунды, и страница уснула — предел тот же', (meeting) => {
    const [leaver, sender, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    const { built } = sender.view().send!;
    const late = meeting.join({ linked: true });
    leaver.leave();
    // Приём построен, а секунда ушедшего ещё идёт.
    for (let i = 0; i < 100 && sender.view().send!.built === built; i++) meeting.run(10);
    expect(sender.view()).toMatchObject({ hold: false, send: { built: built + 1 } });
    meeting.run(160);
    sender.sleep(8000);
    meeting.run(7900);
    expect(sender.activeLabel()).toBeNull();
    meeting.run(5000);
    meeting.expectAllHear([sender, late, ...left]);
  });

  each(
    'строка моргнула в снимке — одно свежее поколение, передача не прерывается, её слышат и она слышит',
    (meeting) => {
      const devices = gathered(meeting, 4);
      const [blinker, ...left] = devices as [Device, ...Device[]];
      const built = left.map((device) => device.view().send!.built);
      meeting.core.blink(blinker.row, 600);
      for (let i = 0; i < 60; i++) {
        meeting.run(100);
        for (const device of left) expect(device.activeLabel()).not.toBeNull();
      }
      expect(left.map((device) => device.view().send!.built)).toEqual(built.map((g) => g + 1));
      meeting.run(3000);
      meeting.expectAllHear(devices);
    },
  );
});

describe('встреча: воркер перезапущен', () => {
  each('в любой миг смены поколения: прежнего ключа новому воркеру не дают, все слышат всех', (meeting) => {
    const [leaver, sender, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    leaver.leave();
    meeting.run(1000 + meeting.world.below(800));
    const { built } = sender.view().send!;
    sender.restartWorker();
    for (let i = 0; i < 40; i++) {
      meeting.run(100);
      expect(sender.activeLabel()?.g ?? Infinity).toBeGreaterThan(built);
    }
    meeting.run(5000);
    meeting.expectAllHear([sender, ...left]);
  });
});

describe('встреча: потери', () => {
  each('у получателя оборван сокет на время смены поколения — догоняет после переподключения', (meeting) => {
    const [late, leaver, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    late.disconnect();
    leaver.leave();
    meeting.run(6000);
    expect(left.some((device) => late.hears(device))).toBe(false);
    late.connect();
    meeting.run(3000);
    meeting.expectAllHear([late, ...left]);
  });

  each(
    'молчащий отправитель, тело свежего поколения потеряно — догоняет по отметке не позже 17 с',
    (meeting) => {
      const [sender, receiver, other] = gathered(meeting, 3) as [Device, Device, Device];
      sender.muted = true;
      meeting.core.loseNextKey(sender.row, receiver.row);
      sender.restartWorker();
      meeting.run(2000);
      expect(receiver.hears(sender)).toBe(false);
      expect(other.hears(sender)).toBe(true);
      meeting.run(15_000);
      meeting.expectAllHear([sender, receiver, other]);
    },
  );

  each('перезапуск воркера отправителя: свежее поколение, и слышат все', (meeting) => {
    const devices = gathered(meeting, 3);
    const { active } = devices[0]!.view().send!;
    devices[0]!.restartWorker();
    meeting.run(4000);
    expect(devices[0]!.view().send!.active).toBeGreaterThan(active);
    meeting.expectAllHear(devices);
  });

  each(
    'карточки вошедшего не застал, а отправитель проспал его уход: чья запись в списке, узнать неоткуда',
    (meeting) => {
      const [sender, receiver, other] = gathered(meeting, 3) as [Device, Device, Device];
      const { built } = sender.view().send!;
      const guest = meeting.join({ linked: true });
      // Строка в снимке уже есть, а карточка до ядра ещё не дошла — и пока дойдёт, связи нет уже у получателя.
      guest.disconnect();
      while (!receiver.view().tiles.some(({ member }) => member === guest.row)) meeting.run(10);
      receiver.disconnect();
      guest.connect();
      while (sender.view().send!.active === built) meeting.run(10);
      guest.leave();
      sender.sleep(8000);
      meeting.run(300);
      receiver.connect();
      // Карточку он спросит снова, а ответа нет, пока строка не забыта.
      meeting.core.ignore(receiver.row, 2500);
      meeting.run(7700);
      // Проснувшись, он сначала отвечает на просьбу — тем поколением, где ушедший ещё назван.
      meeting.run(8000);
      meeting.expectAllHear([sender, receiver, other]);
    },
  );
});

/*
  Связь с ядром пропала, а медиа живо (Р-198): у медиа свой путь, и человека по-прежнему должны слышать. Свои ключи он
  отдаёт запросами; чужих без сокета не получает — их он просит, вернувшись.
*/
describe('встреча: сокета нет, а запросы доходят', () => {
  each(
    'третий ушёл: оставшиеся слышат человека без сокета не прерываясь, а он их — вернувшись',
    (meeting) => {
      const [cut, leaver, ...left] = gathered(meeting, 5) as [Device, Device, ...Device[]];
      cut.disconnect('no-socket');
      meeting.run(500);
      meeting.timePauses();
      leaver.leave();
      meeting.run(15_000);
      for (const device of left) expect(device.longestPause(cut.row)).toBeLessThan(500);
      expect(meeting.knows(leaver.row, cut)).toBe(false);
      // Принятая цена: новые ключи остальных до него не доходили.
      expect(left.some((device) => cut.hears(device))).toBe(false);
      cut.connect();
      meeting.run(5000);
      meeting.expectAllHear([cut, ...left]);
      expect(meeting.capped()).toBe(0);
    },
  );

  each('первый запрос с ключом пропал — повтор успевает раньше предела, и паузы нет', (meeting) => {
    const [cut, leaver, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    cut.disconnect('no-socket');
    meeting.run(500);
    const { built } = cut.view().send!;
    leaver.leave();
    while (cut.view().send!.built === built) meeting.run(10);
    meeting.core.ignore(cut.row, 300);
    meeting.timePauses();
    meeting.run(10_000);
    for (const device of left) expect(device.longestPause(cut.row)).toBeLessThan(500);
  });

  each('новичок вошёл: он слышит человека без сокета и слышен ему, когда тот вернулся', (meeting) => {
    const [cut, ...left] = gathered(meeting, 3) as [Device, ...Device[]];
    cut.disconnect('no-socket');
    const late = meeting.join({ linked: true });
    meeting.run(6000);
    expect([late, ...left].filter((device) => !device.hears(cut))).toEqual([]);
    cut.connect();
    meeting.run(5000);
    meeting.expectAllHear([cut, late, ...left]);
  });
});

describe('встреча: сокет умер молча', () => {
  each('третий ушёл: страница заметила обрыв — её снова слышат, а вернулась — слышит и она', (meeting) => {
    const [cut, leaver, ...left] = gathered(meeting, 5) as [Device, Device, ...Device[]];
    cut.disconnect('silent');
    meeting.run(1000);
    leaver.leave();
    meeting.run(8000 + meeting.world.below(8000));
    // Об уходе устройство не знает, и список его ключа называет ушедшего: остальным слушать его нельзя.
    expect(left.some((device) => device.hears(cut))).toBe(false);
    cut.notice();
    meeting.run(6000);
    expect(left.filter((device) => !device.hears(cut))).toEqual([]);
    cut.connect();
    meeting.run(5000);
    meeting.expectAllHear([cut, ...left]);
    // Просьбы, на которые некуда ответить, предела повторных выдач не тратят.
    expect(meeting.capped()).toBe(0);
  });

  each('уход замечен, а ключ ушёл уже в мёртвый сокет: запрос довозит его, и паузы нет', (meeting) => {
    const [cut, leaver, ...left] = gathered(meeting, 4) as [Device, Device, ...Device[]];
    leaver.leave();
    meeting.run(900);
    cut.disconnect('silent');
    meeting.timePauses();
    meeting.run(8000);
    for (const device of left) expect(device.longestPause(cut.row)).toBeLessThan(500);
  });
});

describe('встреча: тишина', () => {
  each('после ухода и перезагрузки никто никого ни о чём не просит', (meeting) => {
    const [leaver, reloaded, ...rest] = gathered(meeting, 5) as [Device, Device, ...Device[]];
    leaver.leave();
    reloaded.leave();
    const devices = [...rest, meeting.join({ linked: true })];
    meeting.run(30_000);
    meeting.expectAllHear(devices);
    expect(meeting.needRate(15_000)).toBe(0);
  });

  each('свои секреты стёрты, а последний построенный цел: выпуск повторяется и продолжается', (meeting) => {
    const [first, second] = gathered(meeting, 2) as [Device, Device];
    for (let i = 0; i < 4; i++) {
      meeting.join({ linked: true });
      meeting.run(300);
    }
    second.disconnect();
    meeting.run(2000);
    second.connect();
    meeting.run(10_000);
    expect(first.ownSecrets()).toEqual([first.view().send!.built]);
    meeting.expectAllHear(meeting.inside());
  });
});

describe('встреча: случайная честная', () => {
  for (const [name, sleepy] of [
    ['страницы не спят', false],
    ['половине страниц то и дело не дают времени', true],
  ] as const)
    each(
      `ядро отказывает по частоте и ошибается, ${name} — глухих пар нет`,
      (meeting) => {
        gathering(meeting, { sleepy });
        meeting.run(85_000);
        meeting.expectMutualHear();
        // Проснувшаяся страница вправе перечитать снимок: сроки у неё вышли раньше, чем дошла очередь.
        if (!sleepy) expect(meeting.readsPerDeparture()).toBeLessThan(0.5);
      },
      { frameMs: 250, latencyMs: 400, flaky: 0.01, timeout: 60_000 },
    );
});

describe('встреча: случайная, и связь с ядром рвётся по-разному', () => {
  for (const [name, outage] of [
    ['сокета нет, а запросы доходят', 'no-socket'],
    ['сокет умирает молча', 'silent'],
  ] as const) {
    each(
      `${name} — глухих пар нет`,
      (meeting) => {
        gathering(meeting, { outage });
        meeting.run(85_000);
        meeting.expectMutualHear();
      },
      { frameMs: 250, latencyMs: 400, flaky: 0.01, timeout: 60_000 },
    );
    each(
      `толпа: ${name} — слышат все и всех`,
      (meeting) => {
        crowd(meeting, outage);
        meeting.run(100_000);
        meeting.expectAllHear(meeting.inside());
        expect(meeting.needRate(15_000)).toBe(0);
      },
      { frameMs: 250, latencyMs: 400, timeout: 60_000 },
    );
  }
});

describe('встреча: толпа', () => {
  each(
    '34 устройства, 70 с входов, уходов, перезагрузок и обрывов',
    (meeting) => {
      crowd(meeting);
      meeting.run(70_000);
      // Последний обрыв кончается не позже 78-й секунды; дальше — опора, повторы и запас запросов.
      meeting.run(30_000);
      const inside = meeting.inside();
      expect(inside.length).toBeGreaterThan(5);
      meeting.expectAllHear(inside);
      // Обычно 3–4 %; к шести не подходит ни одно зерно из шестидесяти.
      expect(meeting.unheardShare()).toBeLessThan(0.06);
      // Все слышат всех — и просить больше не о чем.
      expect(meeting.needRate(15_000)).toBe(0);
      // Уход сам по себе снимка не перечитывает: иначе вышло бы не меньше одного чтения на уход. То, что есть, — от
      // отправителей, у которых связь пропала, пока кто-то выходил; их доля зависит от зерна.
      expect(meeting.readsPerDeparture()).toBeLessThan(0.75);
    },
    { frameMs: 250, latencyMs: 400, timeout: 60_000 },
  );
});

describe('модель сама себе не верит', () => {
  it('проверки видят нарушение: кадр под меткой, которую знает ушедший', () => {
    const meeting = new Meeting(1, {});
    const [leaver, sender] = gathered(meeting, 2) as [Device, Device];
    const stale = sender.activeLabel()!;
    leaver.leave();
    meeting.run(6000);
    expect(meeting.faults()).toEqual([]);
    meeting.checks.onFrameSent(sender, stale);
    expect(meeting.faults()).toEqual([expect.stringContaining('knows')]);
    expect(leaver.row).toBe(row(1));
  });

  it('проверки видят нарушение: в списке ушедший, чью карточку видели, — срок ему идёт с ухода, а не с этого тела', () => {
    const meeting = new Meeting(3, {});
    const [leaver, sender, receiver] = gathered(meeting, 3) as [Device, Device, Device];
    // Отправитель молчит: до этого тела нечистой его запись никто не видел.
    sender.muted = true;
    leaver.leave();
    meeting.run(7000);
    const label = { from: sender.row, run: 9, g: 9 };
    meeting.checks.onBody(receiver, { ...label, helloId: '', list: [leaver.hid], hash: '' });
    meeting.checks.onFrameOpened(receiver, label);
    expect(meeting.faults()).toEqual([expect.stringContaining(`${leaver.hid} is unclean`)]);
  });

  it('проверки видят нарушение: пакет не тому, кто в списке', () => {
    const meeting = new Meeting(2, {});
    const [first] = gathered(meeting, 2) as [Device];
    meeting.checks.onSealed(first, { run: 9, g: 9, list: [], to: row(2) });
    expect(meeting.faults()).toEqual([expect.stringContaining('not in the list')]);
  });
});
