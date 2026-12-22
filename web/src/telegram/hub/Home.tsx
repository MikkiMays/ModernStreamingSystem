import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { UserPlus } from 'lucide-react';
import { Button } from '../../ui/kit';
import { Faces, LiveCount } from '../../ui/people/Faces';
import type { HubLive, HubPlace, TelegramHub } from '../api';
import { Poster } from '../art/Mascot';
import { PlaceSign, placeTitle } from '../Place';
import { Section } from './parts';

/** Лиц на плакате самой людной встречи и в строке места. */
const CARD_FACES = 5;
const ROW_FACES = 5;

/**
 * «Главная» хаба (шаг 5): где сейчас мои люди и куда зайти. Вид без запросов — ответ хаба приходит готовым (`useHub`).
 *
 * Первый экран — плакат (`art/Mascot.tsx`), и он всегда отвечает на «что делать сейчас»:
 * - идёт встреча — самая людная: название места заголовком, лица сидящих в кольце «идёт» и «Войти»;
 * - беседы есть, а никто не сидит — «Сейчас тихо» и «Зайти первым» в ту беседу со встречей, где человек был последним;
 * - бесед ещё нет — как сюда попасть и (шаг 4б) «Добавить Cord в беседу» (`onAddCord`: бот назвался — каталог службы
 *   ответил его именем).
 *
 * Под плакатом — остальные идущие строками (столбцом, а не каруселью: все видны сразу, без жеста вбок рядом с жестом
 * «назад» iOS) и «Мои беседы» — места, где человек открывал Cord, свежие сверху. В строке места, где кто-то сидит, под
 * названием — маленькие лица сидящих (слово владельца 22.12.2026), справа — точка «идёт» и число. Нажатие —
 * `onOpenPlace` с номером места; номеров людей и встреч в ответе хаба нет вовсе.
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
  // Служба шлёт идущие по убыванию числа; плакат — самая людная и без этого (сортировка устойчива).
  const running = hub.live.filter((live) => places.has(live.place)).sort((a, b) => b.people - a.people);
  const seated = new Map(running.map((live) => [live.place, live]));
  const mine = hub.places
    .filter((place) => place.openedAt)
    .sort((a, b) => Date.parse(b.openedAt!) - Date.parse(a.openedAt!));
  const [busiest, ...others] = running;
  const add = onAddCord && (
    <Button variant="primary" size="lg" icon={<UserPlus />} className="tg-poster__action" onClick={onAddCord}>
      {t(($) => $.telegram.connect.addBot)}
    </Button>
  );

  if (!busiest && !mine.length)
    return (
      <Poster
        pose="wave"
        title={t(($) => $.telegram.hub.places.empty.title)}
        caption={t(($) => $.telegram.hub.places.empty.body)}
      >
        {add}
      </Poster>
    );
  // «Зайти первым» ведёт туда, где встреча уже есть: место без встречи открыло бы экран «Встречи пока нет».
  const quiet = mine.find((place) => place.meeting);
  return (
    <div className="tg-hub__sections">
      {busiest ? (
        // Заголовок раздела — читалке: глазами «идёт» говорит сам плакат.
        <Section title={t(($) => $.telegram.hub.live.title)} quiet>
          <LivePoster live={busiest} place={places.get(busiest.place)!} onOpen={onOpenPlace} />
          {others.length > 0 && (
            <ul className="tg-hub__group tg-hub__group--places">
              {others.map((live) => (
                <li key={live.place}>
                  <PlaceRow place={places.get(live.place)!} live={live} onOpen={onOpenPlace} />
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : (
        <Poster
          pose="ready"
          title={t(($) => $.telegram.hub.idle.title)}
          caption={quiet ? t(($) => $.telegram.hub.idle.body) : t(($) => $.telegram.hub.idle.bodyNone)}
        >
          {quiet ? (
            <>
              <span className="tg-poster__place">
                <PlaceSign place={quiet} size={28} />
                <span>{placeTitle(t, quiet).name}</span>
              </span>
              <Button
                variant="primary"
                size="lg"
                className="tg-poster__action"
                onClick={() => onOpenPlace(quiet.id)}
              >
                {t(($) => $.telegram.hub.idle.enter)}
              </Button>
            </>
          ) : (
            add
          )}
        </Poster>
      )}
      {mine.length > 0 && (
        <Section title={t(($) => $.telegram.hub.places.title)}>
          <ul className="tg-hub__group tg-hub__group--places">
            {mine.map((place) => (
              <li key={place.id}>
                <PlaceRow place={place} live={seated.get(place.id)} onOpen={onOpenPlace}>
                  {!place.meeting && (
                    <span className="tg-hub__row-note">{t(($) => $.telegram.hub.places.noMeeting)}</span>
                  )}
                </PlaceRow>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

/**
 * Самая людная идущая встреча — плакатом: строка «идёт» с числом людей словами, название места заголовком (две
 * строки, дальше многоточие), беседа темы подписью, лица сидящих в кольце «идёт» с «+N» и «Войти». Плакат называет
 * место, а не встречу: встреча беседы и так называется как беседа или тема.
 */
function LivePoster({
  live,
  place,
  onOpen,
}: {
  live: HubLive;
  place: HubPlace;
  onOpen: (place: string) => void;
}) {
  const { t } = useTranslation();
  const { name, chat } = placeTitle(t, place);
  const shown = Math.min(live.faces.length, CARD_FACES);
  return (
    <Poster
      pose="cheer"
      level={3}
      name
      title={name}
      caption={chat}
      captionLine
      lead={
        <span className="tg-poster__lead">
          <span className="tg-live-dot" aria-hidden="true" />
          <span>{t(($) => $.telegram.hub.live.people, { count: live.people })}</span>
        </span>
      }
    >
      <Faces faces={live.faces} limit={CARD_FACES} more={Math.max(0, live.people - shown)} named />
      <Button variant="primary" size="lg" className="tg-poster__action" onClick={() => onOpen(place.id)}>
        {t(($) => $.telegram.hub.live.enter)}
      </Button>
    </Poster>
  );
}

/**
 * Строка места в группе — нажимается вся: знак места (фото беседы или буква, у темы — значок), название крупно,
 * беседа темы мелко; кто-то сидит (`live`) — под ними маленькие лица сидящих с «+N», справа точка «идёт» и число.
 * `children` — что сказать справа, когда никто не сидит («Встречи пока нет»).
 */
function PlaceRow({
  place,
  live,
  onOpen,
  children,
}: {
  place: HubPlace;
  live?: HubLive;
  onOpen: (place: string) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { name, chat } = placeTitle(t, place);
  const shown = Math.min(live?.faces.length ?? 0, ROW_FACES);
  return (
    <button type="button" className="tg-hub__row" onClick={() => onOpen(place.id)}>
      <PlaceSign place={place} size={48} />
      <span className="tg-hub__row-text">
        <span className="tg-hub__row-name">{name}</span>
        {chat && <span className="tg-hub__row-chat">{chat}</span>}
        {/* Лиц служба не назвала — «+N» рядом с тем же числом справа ничего не добавит. */}
        {live && shown > 0 && (
          <Faces faces={live.faces} limit={ROW_FACES} more={Math.max(0, live.people - shown)} tiny />
        )}
      </span>
      {live ? <LiveCount people={live.people} /> : children}
    </button>
  );
}
