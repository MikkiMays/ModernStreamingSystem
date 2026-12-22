import type { ReactNode } from 'react';
import { Logo } from '../ui/kit';
import { BootGate } from '../ui/loader/BootGate';
import type { Pose } from './art';
import { MascotWindow } from './art/Mascot';

/**
 * Экран Mini App вне встречи: знак Cord сверху, по центру — окошко с маскотом в позе по смыслу экрана (`art`; на углу
 * окошка — `badge`: знак беседы или значок причины), заголовок, пояснение и действия. Один облик на все экраны потока
 * (`telegram.css`): фон и кнопки — облика (`look.ts`: фирменного или темы Telegram), отступы — безопасных зон
 * Telegram (`insets.ts`). Экран появляется одним движением, маскот поднимается из-за края окошка (`motion.css`).
 */
export function Screen({
  art,
  badge,
  mark,
  title,
  body,
  children,
}: {
  /** Поза маскота в окошке; нет — экран без рисунка (формы и списки). */
  art?: Pose;
  /** Значок на углу окошка: знак беседы (`PlaceSign`) или значок причины (`ScreenIcon`). */
  badge?: ReactNode;
  /** Что над заголовком: имя места (`PlaceMark`) или, у экрана без маскота, значок (`ScreenIcon`). */
  mark?: ReactNode;
  title: string;
  body?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="tg-screen">
      <Logo className="tg-screen__logo" />
      <section className="tg-screen__card" aria-labelledby="tg-screen-title">
        {art && <MascotWindow pose={art} badge={badge} />}
        {mark}
        <h1 id="tg-screen-title">{title}</h1>
        {body && <p>{body}</p>}
        <div className="tg-screen__actions">{children}</div>
      </section>
      <BootGate />
    </main>
  );
}

/** Значок экрана — в тихом круге: на углу окошка с маскотом или сам по себе. Экран объясняет, а не пугает. */
export function ScreenIcon({ children }: { children: ReactNode }) {
  return (
    <span className="tg-screen__icon" aria-hidden="true">
      {children}
    </span>
  );
}
