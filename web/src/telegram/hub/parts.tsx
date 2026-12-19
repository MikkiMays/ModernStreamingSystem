import { useId, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

/*
  Общие части вкладок хаба (шаг 5): раздел с заголовком и пустое состояние. Облик — `hub.css`. Знак «идёт» с числом и
  ряд лиц в кольце «идёт» рисует и сайт (главная вошедшего, шаг 6) — они в `ui/people/Faces.tsx`.
*/

/** Раздел вкладки: заголовок называет его и для читалки (`region`). */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="tg-hub__section" aria-labelledby={id}>
      <h2 id={id} className="tg-hub__title">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** Пустое состояние вкладки — по центру: значок в тихом круге, что здесь будет и как сюда попасть. */
export function Empty({
  icon: Icon,
  title,
  body,
  children,
}: {
  icon: LucideIcon;
  title: string;
  body?: string;
  children?: ReactNode;
}) {
  return (
    <div className="tg-hub__empty">
      <span className="tg-hub__empty-icon" aria-hidden="true">
        <Icon size={24} />
      </span>
      <h2>{title}</h2>
      {body && <p>{body}</p>}
      {children}
    </div>
  );
}
