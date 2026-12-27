import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Сколько участник должен простоять на своём месте, прежде чем нажатие по его кнопкам считается. */
export const STEADY_MS = 600;

/** Высота элемента на странице — без прокрутки: её человек делает сам. */
function topOf(element: HTMLElement | null): number {
  let top = 0;
  for (let at = element; at; at = at.offsetParent as HTMLElement | null) top += at.offsetTop;
  return top;
}

export interface Steady {
  /** Отстоял ли участник на этом месте — на последней отрисовке. */
  stood: boolean;
  /** Там ли он и сейчас; нет — срок начат заново. Спрашивает нажатие: снаружи сдвигают и без перерисовки. */
  still: () => boolean;
}

/**
 * Отстоял ли участник на этом месте. Карточка или строка, занявшая место ушедшей, встаёт ровно под палец, который уже
 * летит к чужому «Впустить», а отданный ключ назад не взять. `place` — место по порядку; сдвиг, который порядка не
 * меняет (сверху появилась или ушла плашка), виден по высоте.
 */
export function useSteady<T extends HTMLElement>(place: number): [RefObject<T | null>, Steady] {
  const box = useRef<T>(null);
  const [top, setTop] = useState(0);
  const [stood, setStood] = useState<string | null>(null);
  const spot = `${place} ${top}`;
  // При каждой отрисовке: сдвинуть её могло всё, что стоит выше.
  useLayoutEffect(() => setTop(topOf(box.current)));
  useEffect(() => {
    const timer = setTimeout(() => setStood(spot), STEADY_MS);
    return () => {
      clearTimeout(timer);
      setStood(null);
    };
  }, [spot]);
  const still = () => {
    const now = topOf(box.current);
    setTop(now);
    return now === top;
  };
  return [box, { stood: stood === spot, still }];
}

/** Кнопка, которая до срока нажатий не слушает. Не `disabled`: с выключенной кнопки прыгнул бы фокус. */
export const pressable = (steady: Steady, press: () => void) => ({
  'aria-disabled': !steady.stood || undefined,
  onClick: () => {
    if (steady.stood && steady.still()) press();
  },
});
