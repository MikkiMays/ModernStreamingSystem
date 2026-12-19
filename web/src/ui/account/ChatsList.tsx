import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccountHome, AccountPlace } from '../../core/telegram-account';
import { PlaceSign, placeTitle } from '../../telegram/Place';
import { LiveCount } from '../people/Faces';
import './account.css';

/**
 * «Беседы» в панели главной вошедшего (шаг 6, задача 11, выбор владельца П2) — над «Избранным»: места, где человек
 * открывал Cord, свежие сверху (как «Мои беседы» хаба: место, пришедшее только из «Сейчас идут» или от друзей, — не
 * его беседа). Строка — как встреча избранного: знак места 28 (фото беседы или буква, у темы — значок), тема крупно,
 * беседа мелко; идёт — точка и число справа; встречи нет — «Встречи пока нет», и строка не открывается (создают
 * встречу беседы в Telegram). Нажатие — экран входа с целью `place`. Бесед нет — как сюда попасть.
 *
 * `stage` — те же строки на сцене главной (круг правок 1, Ruling 33.4: владелец с телефона не видел встреч бесед — на
 * узком экране панель спрятана под бургером): раздел «Беседы» карточкой-списком, как «Недавние», после «Сейчас идут» —
 * порядок хаба Mini App на телефоне («Сейчас идут», затем «Мои беседы»). Бесед нет — на сцене раздела нет (как сюда
 * попасть, говорит панель).
 */
export function ChatsList({
  home,
  onEnter,
  stage = false,
}: {
  home: AccountHome;
  onEnter: (place: AccountPlace) => void;
  stage?: boolean;
}) {
  const { t } = useTranslation();
  const title = useId();
  const people = new Map(home.live.map((live) => [live.place, live.people]));
  const mine = home.places
    .filter((place) => place.openedAt)
    .sort((a, b) => Date.parse(b.openedAt!) - Date.parse(a.openedAt!));
  const rows = mine.map((place) => (
    <ChatRow key={place.id} place={place} people={people.get(place.id) ?? 0} onEnter={onEnter} />
  ));
  if (stage)
    return mine.length ? (
      <section className="home-chats" aria-labelledby={title}>
        <h2 id={title} className="home-live__title">
          {t(($) => $.account.home.chats.title)}
        </h2>
        <ul className="home-nav__rooms home-chats__list">{rows}</ul>
      </section>
    ) : null;
  return (
    <nav className="home-nav__chats" aria-label={t(($) => $.account.home.chats.title)}>
      <div className="home-nav__heading">
        <h2 className="home-nav__title">{t(($) => $.account.home.chats.title)}</h2>
      </div>
      {mine.length ? (
        <ul className="home-nav__rooms">{rows}</ul>
      ) : (
        <p className="home-nav__note home-chats__empty">{t(($) => $.account.home.chats.empty)}</p>
      )}
    </nav>
  );
}

function ChatRow({
  place,
  people,
  onEnter,
}: {
  place: AccountPlace;
  people: number;
  onEnter: (place: AccountPlace) => void;
}) {
  const { t } = useTranslation();
  const { name, chat } = placeTitle(t, place);
  const open = place.meeting || people > 0;
  return (
    <li className="home-room home-chat" data-live={people > 0 || undefined}>
      <button
        type="button"
        className="home-room__open"
        // Не `disabled`: строку читают и с клавиатуры — «Встречи пока нет» говорит, почему она не открывается.
        aria-disabled={!open || undefined}
        title={name}
        onClick={() => {
          if (open) onEnter(place);
        }}
      >
        <PlaceSign place={place} size={28} />
        <span className="home-room__text">
          <span className="home-room__name">{name}</span>
          {(chat || !open) && (
            <span className="home-room__code home-chat__sub">
              {chat}
              {chat && !open && ' · '}
              {!open && t(($) => $.telegram.hub.places.noMeeting)}
            </span>
          )}
        </span>
        {people > 0 && <LiveCount people={people} />}
      </button>
    </li>
  );
}
