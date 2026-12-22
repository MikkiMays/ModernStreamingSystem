import { useTranslation } from 'react-i18next';
import { Avatar } from '../primitives';
import type { HubFace } from '../../telegram/api';
import './people.css';

/*
  Люди во встрече — общие части хаба Mini App (шаг 5) и главной вошедшего на сайте (шаг 6, задача 11): ряд лиц в
  кольце «идёт» и знак «идёт» с числом. Облик — `people.css`, только токены: в Mini App их задаёт тема Telegram
  (`telegram/theme.ts`), на сайте — тема Cord, и части выглядят своими там и там.
*/

/**
 * Встреча идёт: точка «идёт» (зелёная, дышит) и сколько людей сидит. Число — цветом текста, а не зелёным: `--success`
 * на чужой теме Telegram контраст текста не обещает, точке хватает 3:1. Читалке — одной фразой.
 */
export function LiveCount({ people }: { people: number }) {
  const { t } = useTranslation();
  return (
    <span
      className="people-live-count"
      role="img"
      aria-label={t(($) => $.telegram.hub.live.people, { count: people })}
    >
      <span className="people-live-dot" />
      {people}
    </span>
  );
}

/**
 * Лица сидящих в кольце «идёт» — главный знак хаба и «Сейчас идут» сайта (как кольцо голоса на плитке участника). До
 * `limit` лиц внахлёст; `more` — сколько людей сверх показанных (кружок «+N»). `named` — список для читалки (имена
 * скрытым текстом), иначе ряд — рисунок рядом с числом, и читалке не нужен. `tiny` — маленькие лица под названием
 * беседы в строке хаба Mini App: 20 px, без зелёного кольца («идёт» там говорит точка с числом), «+N» — числом рядом.
 */
export function Faces({
  faces,
  limit,
  more = 0,
  named = false,
  small = false,
  tiny = false,
}: {
  faces: HubFace[];
  limit: number;
  more?: number;
  named?: boolean;
  small?: boolean;
  tiny?: boolean;
}) {
  const { t } = useTranslation();
  const shown = faces.slice(0, limit);
  if (!shown.length && !more) return null;
  return (
    <span
      className={
        tiny ? 'people-faces people-faces--tiny' : small ? 'people-faces people-faces--small' : 'people-faces'
      }
      role={named ? 'list' : undefined}
      aria-hidden={named ? undefined : true}
    >
      {shown.map((face, index) => (
        <span key={`${index}:${face.name}`} className="people-face" role={named ? 'listitem' : undefined}>
          <Avatar name={face.name} src={face.avatar} />
          {named && <span className="people-hidden">{face.name}</span>}
        </span>
      ))}
      {more > 0 && (
        <span
          className="people-face people-face--more"
          role={named ? 'listitem' : undefined}
          aria-label={named ? t(($) => $.telegram.hub.live.more, { count: more }) : undefined}
        >
          +{more}
        </span>
      )}
    </span>
  );
}
