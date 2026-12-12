import type { ReactNode } from 'react';
import { Logo } from '../ui/kit';
import { BootGate } from '../ui/loader/BootGate';

/**
 * Экран Mini App вне встречи: знак Cord сверху, по центру — знак экрана (место беседы или значок отказа),
 * заголовок, пояснение и действия. Один облик на все экраны потока — от прежнего «скоро» (`telegram.css`):
 * фон и кнопки — темы Telegram (`theme.ts`), отступы — его безопасных зон (`insets.ts`).
 */
export function Screen({
  mark,
  title,
  body,
  children,
}: {
  /** Что над заголовком: место беседы (`PlaceMark`) или значок отказа (`ScreenIcon`). */
  mark?: ReactNode;
  title: string;
  body?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="tg-screen">
      <Logo className="tg-screen__logo" />
      <section className="tg-screen__card" aria-labelledby="tg-screen-title">
        {mark}
        <h1 id="tg-screen-title">{title}</h1>
        {body && <p>{body}</p>}
        <div className="tg-screen__actions">{children}</div>
      </section>
      <BootGate />
    </main>
  );
}

/** Значок экрана отказа — в тихом круге: экран объясняет, а не пугает. */
export function ScreenIcon({ children }: { children: ReactNode }) {
  return (
    <span className="tg-screen__icon" aria-hidden="true">
      {children}
    </span>
  );
}
