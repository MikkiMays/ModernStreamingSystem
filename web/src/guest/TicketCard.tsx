import type { ReactNode } from 'react';
import './ticket.css';

/**
 * Гостевой пропуск, нарисованный билетом (шаг 4б, «Облик экранов») — единственное смелое место шага: карточка из двух
 * частей с полукруглыми вырезами по краям линии отрыва и пунктиром между «кто приглашает и куда» (`lead` и `children`)
 * и «что сделать» (`aside`, корешок). Один билет на лист «Пригласить гостя» в Mini App и на страницу гостя `/g`,
 * поэтому стили импортирует сам компонент (`ticket.css`): он нужен обоим входам сборки.
 *
 * `along` — куда идёт билет: `row` — корешок справа, отрыв вертикальный (лист); `column` — корешок снизу, отрыв
 * горизонтальный (страница гостя: внизу поле имени и «Войти гостем»). `torn` — корешок оторван: ответ на
 * «Скопировать ссылку» и «Поделиться» (уезжает на 6 px и гаснет; без движения при `prefers-reduced-motion`).
 */
export function TicketCard({
  lead,
  aside,
  children,
  along = 'row',
  torn = false,
  className,
}: {
  lead: ReactNode;
  aside: ReactNode;
  children?: ReactNode;
  along?: 'row' | 'column';
  torn?: boolean;
  className?: string;
}) {
  return (
    <div
      className={className ? `ticket ${className}` : 'ticket'}
      data-along={along}
      data-torn={torn || undefined}
    >
      <div className="ticket__main">
        {lead}
        {children}
      </div>
      <div className="ticket__aside">{aside}</div>
    </div>
  );
}
