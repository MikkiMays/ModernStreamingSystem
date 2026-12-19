import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MessagesSquare, UserPlus } from 'lucide-react';
import { Button } from '../../ui/kit';
import type { HubLive, HubPlace, TelegramHub } from '../api';
import { PlaceSign, placeTitle } from '../Place';
import { Faces, LiveCount } from '../../ui/people/Faces';
import { Empty, Section } from './parts';

/** Лиц в карточке самой людной встречи и в строке остальных. */
const CARD_FACES = 5;
const ROW_FACES = 3;

/**
 * «Главная» хаба (шаг 5): где сейчас мои люди и куда зайти. Вид без запросов — ответ хаба приходит готовым (`useHub`).
 *
 * «Сейчас идут» — столбцом, а не каруселью (все видны сразу, без жеста вбок рядом с жестом «назад» iOS): самая людная
 * встреча — карточкой с лицами сидящих в кольце «идёт» и кнопкой «Войти», остальные — строками под ней. «Мои беседы» —
 * места, где человек открывал Cord, свежие сверху. Ни того, ни другого — как сюда попасть и (шаг 4б) «Добавить Cord в
 * беседу» (`onAddCord`: бот назвался — каталог службы ответил его именем). Нажатие — `onOpenPlace` с номером места;
 * номеров людей и встреч в ответе хаба нет вовсе.
 */
export function Home({
  hub,
  onOpenPlace,
  onAddCord,
}: {
  hub: TelegramHub;
  onOpenPlace: (place: string) => void;
  /** Добавить бота в беседу (`startgroup`); нет — каталог службы не ответил, и кнопки нет. */
  onAddCord?: () => void;
}) {
  const { t } = useTranslation();
  const places = new Map(hub.places.map((place) => [place.id, place]));
  // Служба шлёт идущие по убыванию числа; карточка — самая людная и без этого (сортировка устойчива).
  const running = hub.live.filter((live) => places.has(live.place)).sort((a, b) => b.people - a.people);
  const people = new Map(running.map((live) => [live.place, live.people]));
  const mine = hub.places
    .filter((place) => place.openedAt)
    .sort((a, b) => Date.parse(b.openedAt!) - Date.parse(a.openedAt!));
  const [busiest, ...others] = running;

  if (!busiest && !mine.length)
    return (
      <Empty
        icon={MessagesSquare}
        title={t(($) => $.telegram.hub.places.empty.title)}
        body={t(($) => $.telegram.hub.places.empty.body)}
      >
        {onAddCord && (
          <Button variant="primary" size="lg" icon={<UserPlus />} onClick={onAddCord}>
            {t(($) => $.telegram.connect.addBot)}
          </Button>
        )}
      </Empty>
    );
  return (
    <div className="tg-hub__sections">
      {busiest && (
        <Section title={t(($) => $.telegram.hub.live.title)}>
          <LiveCard live={busiest} place={places.get(busiest.place)!} onOpen={onOpenPlace} />
          {others.length > 0 && (
            <ul className="tg-hub__group tg-hub__group--places">
              {others.map((live) => (
                <li key={live.place}>
                  <PlaceRow place={places.get(live.place)!} onOpen={onOpenPlace}>
                    <span className="tg-hub__row-end">
                      <Faces faces={live.faces} limit={ROW_FACES} small />
                      <LiveCount people={live.people} />
                    </span>
                  </PlaceRow>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
      {mine.length > 0 && (
        <Section title={t(($) => $.telegram.hub.places.title)}>
          <ul className="tg-hub__group tg-hub__group--places">
            {mine.map((place) => {
              const seated = people.get(place.id);
              return (
                <li key={place.id}>
                  <PlaceRow place={place} onOpen={onOpenPlace}>
                    {seated ? (
                      <LiveCount people={seated} />
                    ) : (
                      !place.meeting && (
                        <span className="tg-hub__row-note">{t(($) => $.telegram.hub.places.noMeeting)}</span>
                      )
                    )}
                  </PlaceRow>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
    </div>
  );
}

/**
 * Самая людная идущая встреча — карточкой (`article`): лица сидящих в кольце «идёт» и «+N», справа точка и число;
 * ниже — название места (две строки, дальше многоточие), беседа темы и «Войти» во всю ширину. Карточка называет место,
 * а не встречу: встреча беседы и так называется как беседа или тема.
 */
function LiveCard({
  live,
  place,
  onOpen,
}: {
  live: HubLive;
  place: HubPlace;
  onOpen: (place: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { name, chat } = placeTitle(t, place);
  const shown = Math.min(live.faces.length, CARD_FACES);
  return (
    <article className="tg-live" aria-labelledby={id}>
      <div className="tg-live__top">
        <Faces faces={live.faces} limit={CARD_FACES} more={Math.max(0, live.people - shown)} named />
        <LiveCount people={live.people} />
      </div>
      <h3 id={id} className="tg-live__name">
        {name}
      </h3>
      {chat && <p className="tg-live__chat">{chat}</p>}
      <Button variant="primary" size="lg" full className="tg-live__enter" onClick={() => onOpen(place.id)}>
        {t(($) => $.telegram.hub.live.enter)}
      </Button>
    </article>
  );
}

/**
 * Строка места в группе — нажимается вся: знак места (фото беседы или буква, у темы — значок), название крупно,
 * беседа темы мелко; справа — что идёт (`children`).
 */
function PlaceRow({
  place,
  onOpen,
  children,
}: {
  place: HubPlace;
  onOpen: (place: string) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { name, chat } = placeTitle(t, place);
  return (
    <button type="button" className="tg-hub__row" onClick={() => onOpen(place.id)}>
      <PlaceSign place={place} size={48} />
      <span className="tg-hub__row-text">
        <span className="tg-hub__row-name">{name}</span>
        {chat && <span className="tg-hub__row-chat">{chat}</span>}
      </span>
      {children}
    </button>
  );
}
