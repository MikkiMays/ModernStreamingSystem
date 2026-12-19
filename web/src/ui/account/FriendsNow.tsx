import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccountHome, AccountPlace } from '../../core/telegram-account';
import type { HubFriend } from '../../telegram/api';
import { placeTitle } from '../../telegram/Place';
import { Button } from '../kit';
import { Avatar } from '../primitives';
import '../people/people.css';
import './account.css';

/**
 * «Друзья во встречах» на главной вошедшего (шаг 6, задача 11, выбор владельца П2) — под «Сейчас идут»: люди, с
 * которыми человек был во встречах бесед и которые сидят сейчас во встрече его беседы. Строка — лицо, имя, «в DOTA ·
 * Игры по вечерам» с точкой «идёт» и «Зайти» — экран входа с целью `place` (читалке — «Зайти к Маша»). Место служба
 * называет, только если это беседа человека с подтверждённым членством и друг не «Невидимка» — их «где» в ответе нет
 * вовсе, и здесь их нет; место, которого нет среди мест ответа, — как без места. Никого — раздела нет.
 *
 * Облик — тот же список-карточка, что «Недавние»: поверхность с тенью, строка 56.
 */
export function FriendsNow({ home, onEnter }: { home: AccountHome; onEnter: (place: AccountPlace) => void }) {
  const { t } = useTranslation();
  const title = useId();
  const places = new Map(home.places.map((place) => [place.id, place]));
  const where = (friend: HubFriend) => (friend.place ? places.get(friend.place) : undefined);
  const here = home.friends.filter((friend) => where(friend));
  if (!here.length) return null;
  return (
    <section className="home-friends" aria-labelledby={title}>
      <h2 id={title} className="home-live__title">
        {t(($) => $.account.home.friends)}
      </h2>
      <ul className="home-friends__list">
        {here.map((friend) => (
          <FriendRow key={friend.id} friend={friend} place={where(friend)!} onEnter={onEnter} />
        ))}
      </ul>
    </section>
  );
}

function FriendRow({
  friend,
  place,
  onEnter,
}: {
  friend: HubFriend;
  place: AccountPlace;
  onEnter: (place: AccountPlace) => void;
}) {
  const { t } = useTranslation();
  const title = placeTitle(t, place);
  return (
    <li className="home-friend">
      <span className="people-face home-friend__face">
        <Avatar name={friend.name} src={friend.avatar} />
      </span>
      <span className="home-friend__text">
        <span className="home-friend__name">{friend.name}</span>
        <span className="home-friend__where">
          <span className="people-live-dot" aria-hidden="true" />
          <span className="home-friend__place">
            {title.chat
              ? t(($) => $.telegram.hub.friends.whereTopic, { topic: title.name, chat: title.chat })
              : t(($) => $.telegram.hub.friends.where, { place: title.name })}
          </span>
        </span>
      </span>
      <Button
        size="sm"
        className="home-friend__join"
        aria-label={t(($) => $.telegram.hub.friends.joinTo, { name: friend.name })}
        onClick={() => onEnter(place)}
      >
        {t(($) => $.telegram.hub.friends.join)}
      </Button>
    </li>
  );
}
