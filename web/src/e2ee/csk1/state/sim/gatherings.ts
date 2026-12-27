import type { Ms } from '../types';
import type { Meeting } from './checks';
import type { Device, Outage } from './device';

/** Связь с ядром пропала на столько. Молчащий сокет страница замечает не сразу — а то и не успевает заметить. */
function cut({ world }: Meeting, device: Device, outage: Outage, duration: Ms): void {
  device.disconnect(outage);
  if (outage === 'silent') world.after(world.below(20_000), () => device.notice());
  world.after(duration, () => device.connect());
}

/**
 * Случайная честная встреча: от двух до 34 устройств, часть без ссылки, вход разом или вразнобой, уходы, исключения,
 * перезагрузки, обрывы до 25 с, молчащие, и люди, которые нажимают «Впустить» не всегда. Всё кончается к 65-й секунде.
 */
export function gathering(
  meeting: Meeting,
  {
    sleepy = false,
    count = 2 + Math.floor(meeting.world.below(33)),
    outage = 'offline',
  }: { sleepy?: boolean; count?: number; outage?: Outage } = {},
): void {
  const { world } = meeting;
  const unlinked = [0, 0.25, 0.5, 0.75, 1][Math.floor(world.below(5))]!;
  const atOnce = world.random();
  for (let i = 0; i < count; i++) {
    const traits = {
      linked: world.random() >= unlinked,
      muted: world.random() < 0.2,
      clicks: world.random() < 0.1 ? 0 : 0.9,
      ...(sleepy && world.random() < 0.5 ? { sleepyUntil: world.now + 60_000 } : {}),
    };
    const entry = world.random() < atOnce ? world.below(300) : world.below(20_000);
    const between = (from: Ms, to: Ms) => entry + from + world.below(Math.max(0, to - from - entry));
    world.after(entry, () => {
      let device = meeting.join(traits);
      const later = (at: Ms, act: () => void) => world.after(at - entry, act);
      const fate = world.random();
      if (fate < 0.2) later(between(5000, 45_000), () => device.leave());
      else if (fate < 0.24) later(between(5000, 45_000), () => meeting.core.remove(device.row));
      if (world.random() < 0.1)
        later(between(3000, 40_000), () => {
          if (!device.inside()) return;
          device.leave();
          device = meeting.join(traits);
        });
      if (world.random() < 0.15)
        later(between(2000, 40_000), () => {
          cut(meeting, device, outage, 200 + world.below(world.random() < 0.6 ? 1800 : 24_800));
        });
    });
  }
}

/** Большая встреча: 34 устройства со ссылкой входят за 40 с и до 78-й секунды уходят, перезагружаются и рвут связь. */
export function crowd(meeting: Meeting, outage: Outage = 'offline'): void {
  const { world } = meeting;
  for (let i = 0; i < 34; i++)
    world.after(world.below(i < 20 ? 1000 : 40_000), () => void meeting.join({ linked: true }));
  for (let i = 0; i < 30; i++) {
    world.after(5000 + world.below(65_000), () => {
      const inside = meeting.inside();
      const device = inside[Math.floor(world.below(inside.length))];
      if (!device) return;
      const roll = world.random();
      if (roll < 0.3 && inside.length > 5) return device.leave();
      if (roll < 0.6) {
        // Перезагрузка страницы: прежняя строка ушла, новая — с новым модулем.
        device.leave();
        return void meeting.join({ linked: true });
      }
      cut(meeting, device, outage, 200 + world.below(8000));
    });
  }
}
