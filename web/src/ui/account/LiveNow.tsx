import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccountHome, AccountPlace } from '../../core/telegram-account';
import type { HubLive } from '../../telegram/api';
import { placeTitle } from '../../telegram/Place';
import { Button } from '../kit';
import { Faces, LiveCount } from '../people/Faces';
import './account.css';

/** Сколько карточек видно сразу; остальные — по «Ещё N». */
const CARDS = 4;
/**
 * Лиц в карточке: четыре и «+N» — в карточке четверти ширины входа (ПК 1280) пять лиц внахлёст и двузначное число в
 * один ряд не влезают; в хабе карточка одна во всю ширину, и там их пять.
 */
const FACES = 4;

/**
 * «Сейчас идут» на главной вошедшего (шаг 6, задача 11, выбор владельца П2) — сразу под входом: встречи бесед, где
 * сейчас сидят люди, самые людные первыми. Карточка — как в хабе Mini App: лица сидящих в кольце «идёт» и число, место
 * крупно (две строки, дальше многоточие), беседа темы мелко и «Войти» — экран входа с целью `place` (`onEnter`). До
 * четырёх карточек, остальные — по «Ещё N». Ответ службы рисуется как есть: «Невидимок» в лицах и числе служба уже не
 * считает. Ничего не идёт — раздела нет.
 *
 * «Войти» — второстепенная кнопка, а не синяя: главное действие главной остаётся одно — плита «Новая встреча».
 */
export function LiveNow({ home, onEnter }: { home: AccountHome; onEnter: (place: AccountPlace) => void }) {
  const { t } = useTranslation();
  const title = useId();
  const [all, setAll] = useState(false);
  const places = new Map(home.places.map((place) => [place.id, place]));
  // Служба шлёт по убыванию числа; порядок — самые людные первыми и без этого (сортировка устойчива).
  const running = home.live.filter((live) => places.has(live.place)).sort((a, b) => b.people - a.people);
  if (!running.length) return null;
  const rest = running.length - CARDS;
  const shown = all ? running : running.slice(0, CARDS);
  return (
    <section className="home-live" aria-labelledby={title}>
      <h2 id={title} className="home-live__title">
        {t(($) => $.telegram.hub.live.title)}
      </h2>
      <ul className="home-live__cards">
        {shown.map((live) => (
          <li key={live.place}>
            <LiveCard live={live} place={places.get(live.place)!} onEnter={onEnter} />
          </li>
        ))}
      </ul>
      {rest > 0 && (
        <Button
          variant="quiet"
          size="sm"
          className="home-live__more"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? t(($) => $.account.home.live.less) : t(($) => $.account.home.live.more, { count: rest })}
        </Button>
      )}
    </section>
  );
}

function LiveCard({
  live,
  place,
  onEnter,
}: {
  live: HubLive;
  place: AccountPlace;
  onEnter: (place: AccountPlace) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { name, chat } = placeTitle(t, place);
  const faces = Math.min(live.faces.length, FACES);
  return (
    <article className="home-live__card" aria-labelledby={id}>
      <div className="home-live__top">
        <Faces faces={live.faces} limit={FACES} more={Math.max(0, live.people - faces)} named />
        <LiveCount people={live.people} />
      </div>
      <div className="home-live__text">
        <h3 id={id} className="home-live__name">
          {name}
        </h3>
        {chat && <p className="home-live__chat">{chat}</p>}
      </div>
      <Button
        full
        className="home-live__enter"
        aria-label={t(($) => $.account.home.live.enter, { name })}
        onClick={() => onEnter(place)}
      >
        {t(($) => $.telegram.hub.live.enter)}
      </Button>
    </article>
  );
}
