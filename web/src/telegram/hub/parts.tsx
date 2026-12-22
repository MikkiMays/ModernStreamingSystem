import { useId, type ReactNode } from 'react';
import { MascotWindow } from '../art/Mascot';
import type { Pose } from '../art';

/*
  Общие части вкладок хаба (шаг 5): раздел с заголовком и пустое состояние. Облик — `hub.css`. Знак «идёт» с числом и
  ряд лиц в кольце «идёт» рисует и сайт (главная вошедшего, шаг 6) — они в `ui/people/Faces.tsx`.
*/

/**
 * Раздел вкладки: заголовок называет его и для читалки (`region`). `quiet` — заголовок только читалке: глазами раздел
 * называет его первый блок (плакат идущей встречи).
 */
export function Section({
  title,
  quiet = false,
  children,
}: {
  title: string;
  quiet?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="tg-hub__section" aria-labelledby={id}>
      <h2 id={id} className={quiet ? 'tg-hub__title tg-hub__title--quiet' : 'tg-hub__title'}>
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * Пустое состояние вкладки — по центру: рисунок (`art` — маскот в окошке по смыслу или своя картинка), что здесь будет
 * и как сюда попасть, и действие, если оно есть.
 */
export function Empty({
  art,
  title,
  body,
  children,
}: {
  art: Pose | ReactNode;
  title?: string;
  body?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="tg-hub__empty">
      {typeof art === 'string' ? <MascotWindow pose={art as Pose} /> : art}
      {title && <h2>{title}</h2>}
      {body && <p>{body}</p>}
      {children}
    </div>
  );
}
