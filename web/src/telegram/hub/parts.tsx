import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { LucideIcon } from 'lucide-react';
import { Avatar } from '../../ui/primitives';
import type { HubFace } from '../api';

/*
  Общие части вкладок хаба (шаг 5): раздел с заголовком, пустое состояние, знак «идёт» с числом и ряд лиц в кольце
  «идёт». Облик — `hub.css`.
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

/**
 * Встреча идёт: точка «идёт» (зелёная, дышит) и сколько людей сидит. Число — цветом текста, а не зелёным: `--success`
 * на чужой теме Telegram контраст текста не обещает, точке хватает 3:1. Читалке — одной фразой.
 */
export function LiveCount({ people }: { people: number }) {
  const { t } = useTranslation();
  return (
    <span
      className="tg-live-count"
      role="img"
      aria-label={t(($) => $.telegram.hub.live.people, { count: people })}
    >
      <span className="tg-live-dot" />
      {people}
    </span>
  );
}

/**
 * Лица сидящих в кольце «идёт» — главный знак хаба (как кольцо голоса на плитке участника). До `limit` лиц внахлёст;
 * `more` — сколько людей сверх показанных (кружок «+N»). `named` — список для читалки (имена скрытым текстом), иначе
 * ряд — рисунок рядом с числом, и читалке не нужен.
 */
export function Faces({
  faces,
  limit,
  more = 0,
  named = false,
  small = false,
}: {
  faces: HubFace[];
  limit: number;
  more?: number;
  named?: boolean;
  small?: boolean;
}) {
  const { t } = useTranslation();
  const shown = faces.slice(0, limit);
  if (!shown.length && !more) return null;
  return (
    <span
      className={small ? 'tg-faces tg-faces--small' : 'tg-faces'}
      role={named ? 'list' : undefined}
      aria-hidden={named ? undefined : true}
    >
      {shown.map((face, index) => (
        <span key={`${index}:${face.name}`} className="tg-face" role={named ? 'listitem' : undefined}>
          <Avatar name={face.name} src={face.avatar} />
          {named && <span className="tg-hub__hidden">{face.name}</span>}
        </span>
      ))}
      {more > 0 && (
        <span
          className="tg-face tg-face--more"
          role={named ? 'listitem' : undefined}
          aria-label={named ? t(($) => $.telegram.hub.live.more, { count: more }) : undefined}
        >
          +{more}
        </span>
      )}
    </span>
  );
}
