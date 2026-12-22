import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/kit';
import { Avatar } from '../../ui/primitives';
import type { HubFriend, HubPlace, TelegramHub } from '../api';
import { COUCH } from '../art';
import { Scene } from '../art/Mascot';
import { placeTitle } from '../Place';
import { Empty, Section } from './parts';
// Лицо и точка «идёт» — классы общих частей (`ui/people/people.css`): их файл подключает «Главная» хаба.
import '../../ui/people/people.css';

/**
 * «Друзья» хаба (шаг 5): люди, с которыми человек был во встречах бесед. Вид без запросов — ответ хаба готов.
 *
 * Кто сейчас во встрече моей беседы — первым: вторая строка «где» с точкой «идёт» и кнопка «Зайти». Место служба
 * называет, только если это моя беседа с подтверждённым членством и друг не «Невидимка» (их «где» в ответе нет
 * вовсе); место, которого нет среди мест хаба, — как без места. Заголовки «Сейчас во встречах» и «Все» — только когда
 * есть обе части. Друзей нет — картинка «друзья на диване», что здесь будет и «К беседам» (`onHome`).
 */
export function Friends({
  hub,
  onOpenPlace,
  onHome,
}: {
  hub: TelegramHub;
  onOpenPlace: (place: string) => void;
  onHome: () => void;
}) {
  const { t } = useTranslation();
  const places = new Map(hub.places.map((place) => [place.id, place]));
  const where = (friend: HubFriend) => (friend.place ? places.get(friend.place) : undefined);
  const inMeetings = hub.friends.filter((friend) => where(friend));
  const others = hub.friends.filter((friend) => !where(friend));

  if (!hub.friends.length)
    return (
      <Empty
        art={<Scene picture={COUCH} />}
        title={t(($) => $.telegram.hub.friends.empty.title)}
        body={t(($) => $.telegram.hub.friends.empty.body)}
      >
        <Button variant="secondary" size="lg" className="tg-hub__empty-action" onClick={onHome}>
          {t(($) => $.telegram.hub.friends.empty.action)}
        </Button>
      </Empty>
    );
  const list = (friends: HubFriend[]) => (
    <ul className="tg-hub__group tg-hub__group--people">
      {friends.map((friend) => (
        <FriendRow key={friend.id} friend={friend} place={where(friend)} onOpen={onOpenPlace} />
      ))}
    </ul>
  );
  if (!inMeetings.length || !others.length)
    return <div className="tg-hub__sections">{list([...inMeetings, ...others])}</div>;
  return (
    <div className="tg-hub__sections">
      <Section title={t(($) => $.telegram.hub.friends.now)}>{list(inMeetings)}</Section>
      <Section title={t(($) => $.telegram.hub.friends.all)}>{list(others)}</Section>
    </div>
  );
}

/**
 * Друг — строка 60 px: лицо 44 (фото или буква на цвете), имя; во встрече — «в DOTA · Игры по вечерам» с точкой
 * «идёт» и «Зайти» (читалке — «Зайти к Маша»). Сама строка не нажимается: действие одно, и оно — кнопка.
 */
function FriendRow({
  friend,
  place,
  onOpen,
}: {
  friend: HubFriend;
  place: HubPlace | undefined;
  onOpen: (place: string) => void;
}) {
  const { t } = useTranslation();
  const title = place && placeTitle(t, place);
  return (
    <li className="tg-friend">
      <span className="people-face">
        <Avatar name={friend.name} src={friend.avatar} />
      </span>
      <span className="tg-hub__row-text">
        <span className="tg-hub__row-name">{friend.name}</span>
        {title && (
          <span className="tg-hub__row-chat tg-friend__where">
            <span className="people-live-dot" aria-hidden="true" />
            <span className="tg-friend__place">
              {title.chat
                ? t(($) => $.telegram.hub.friends.whereTopic, { topic: title.name, chat: title.chat })
                : t(($) => $.telegram.hub.friends.where, { place: title.name })}
            </span>
          </span>
        )}
      </span>
      {place && (
        <Button
          variant="secondary"
          size="sm"
          className="tg-friend__join"
          aria-label={t(($) => $.telegram.hub.friends.joinTo, { name: friend.name })}
          onClick={() => onOpen(place.id)}
        >
          {t(($) => $.telegram.hub.friends.join)}
        </Button>
      )}
    </li>
  );
}
