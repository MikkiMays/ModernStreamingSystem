import { EyeOff, KeyRound } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { verifies, type EncryptionState } from '../../core/meeting-encryption';
import type { Meeting } from '../../core/meeting';
import { readPresenceBy } from '../abuse/Presence';
import { Button, PHONE_QUERY, useMediaQuery } from '../kit';
import { useStore } from '../primitives';
import { AdmitButton } from './AdmitButton';
import type { Desk, Moments } from './desk';
import { CardFace, cardName, named, Parted, Phrase, type Named } from './names';
import { pressable, useSteady } from './steady';
import { useEncryption } from './use-encryption';
import { alone, bannerOf, doorOf, type KeyBanner } from './view';

/**
 * Ключи встречи на сцене: плашка о них, вопросы у двери и строка тому, кто вошёл по коду первым. `silent` — связи нет,
 * и об этом уже сказано на том же месте: ключи без связи не чинятся.
 */
export function KeyNotices({
  meeting,
  silent,
  onPeople,
}: {
  meeting: Meeting;
  silent: boolean;
  onPeople: () => void;
}) {
  const encryption = useEncryption(meeting);
  if (!encryption) return null;
  return <MeetingNotices {...encryption} meeting={meeting} silent={silent} onPeople={onPeople} />;
}

function MeetingNotices({
  state,
  moments,
  desk,
  meeting,
  silent,
  onPeople,
}: {
  state: EncryptionState;
  moments: Moments;
  desk: Desk;
  meeting: Meeting;
  silent: boolean;
  onPeople: () => void;
}) {
  const { t } = useTranslation();
  const snapshot = useStore(meeting.snapshot);
  const { participants } = snapshot;
  // «Вы ещё здесь?» стоит на том же месте и срочнее. Ответили — карточки появляются заново, а не открываются под пальцем.
  const asked = readPresenceBy(snapshot) !== null;
  const line = (kind: 'asks' | 'admitted', name: string) => {
    if (kind === 'admitted') return t(($) => $.encryption.door.admitted, { name });
    // «По коду» знает только тот, кто проверяет сам.
    return verifies(state)
      ? t(($) => $.encryption.door.announce, { name })
      : t(($) => $.encryption.door.plain.announce, { name });
  };
  return (
    <>
      {/* Строка на объявление: диктор читает прибавившуюся, а не все заново, и тёзка от первого гостя отличим. */}
      <span className="stage-announce" role="status" aria-atomic="false">
        {moments.said.map(({ kind, id }) => (
          <span key={`${kind} ${id}`}>
            {line(kind, cardName(t, { state, moments, id, name: nameIn(participants, id) }))}
          </span>
        ))}
      </span>
      {!silent && !asked && (
        <Notices
          state={state}
          moments={moments}
          people={participants}
          onAdmit={(id) => desk.admit(id)}
          onRefuse={(id) => desk.refuse(id)}
          onPanel={() => desk.panel.set(true)}
          onPeople={onPeople}
        />
      )}
    </>
  );
}

const nameIn = (people: readonly Named[], id: string) =>
  people.find((person) => person.id === id)?.name ?? '';

interface NoticesProps {
  state: EncryptionState;
  moments: Moments;
  /** Участники в порядке списка и их имена со слов сервера. */
  people: readonly Named[];
  onAdmit: (id: string) => void;
  onRefuse: (id: string) => void;
  onPanel: () => void;
  onPeople: () => void;
}

/** Плашка, карточки и строка по готовому состоянию — встрече и витрине. */
export function Notices({ state, moments, people, onAdmit, onRefuse, onPanel, onPeople }: NoticesProps) {
  const { t } = useTranslation();
  const narrow = useMediaQuery(PHONE_QUERY);
  const banner = bannerOf(state, moments.elapsed);
  const door = doorOf(
    state,
    moments.denied,
    people.map(({ id }) => id),
    narrow ? 1 : undefined,
  );
  const first = alone(state) && moments.elapsed.has('entry');
  if (!banner && !door.cards.length && !first) return null;
  const peer = (id: string) => ({ state, moments, id, name: nameIn(people, id) });
  return (
    <div className="key-notices">
      {banner && (
        // Спокойные слова сменились тревогой — это новая плашка: иначе диктор её не прочтёт.
        <Banner
          key={banner.kind}
          banner={banner}
          sender={'sender' in banner ? named(t, peer(banner.sender)) : null}
          onRejoin={() => state.rejoin()}
          onPanel={onPanel}
        />
      )}
      {door.cards.map((id, place) => (
        <DoorCard
          key={id}
          place={place}
          peer={peer(id)}
          plain={door.plain}
          onAdmit={onAdmit}
          onRefuse={onRefuse}
        />
      ))}
      {door.more > 0 && (
        <button type="button" className="key-notices__more" onClick={onPeople}>
          {t(($) => $.encryption.door.more, { n: door.more })}
        </button>
      )}
      {first && <p className="key-notices__line">{t(($) => $.encryption.waiting.alone)}</p>}
    </div>
  );
}

/** Связи с сервером нет, и кого-то из-за этого не слышно: вместо «аудио и видео продолжают работать» (`ControlNotice`). */
export function KeysOutage() {
  const { t } = useTranslation();
  return (
    <div className="control-banner control-banner--hold media-stage" role="status">
      {t(($) => $.encryption.outage)}
    </div>
  );
}

/** Плашка о ключах — семейства «Возвращаемся в разговор». Продолжить без шифрования она не предлагает никогда. */
function Banner({
  banner,
  sender,
  onRejoin,
  onPanel,
}: {
  banner: KeyBanner;
  /** Чьи ключи не сходятся со списком участников. */
  sender: ReturnType<typeof named> | null;
  onRejoin: () => void;
  onPanel: () => void;
}) {
  const { t } = useTranslation();
  if (banner.kind === 'rejoining')
    return (
      <div className="recovery-banner media-stage" role="status">
        <KeyRound size={20} aria-hidden="true" />
        <strong>{t(($) => $.encryption.nokey.rejoining)}</strong>
      </div>
    );
  const { kind } = banner;
  const Icon = kind === 'hidden' ? EyeOff : KeyRound;
  return (
    <div
      className="recovery-banner media-stage"
      role={kind === 'overflow' || kind === 'renewing' ? 'status' : 'alert'}
    >
      <Icon size={20} aria-hidden="true" />
      <div>
        <strong>
          {sender ? (
            <Phrase
              text={(slots) =>
                kind === 'renewing'
                  ? t(($) => $.encryption.renewing.title, slots)
                  : t(($) => $.encryption.hidden.title, slots)
              }
              parts={{ sender }}
            />
          ) : (
            t(($) => $.encryption[kind].title)
          )}
        </strong>
        <span>
          {kind === 'renewing' ? (
            <Parted sender={sender!} name={banner.name} />
          ) : (
            t(($) => $.encryption[kind].text)
          )}
        </span>
      </div>
      <button type="button" className="recovery-banner__more" onClick={sender ? onPanel : onRejoin}>
        {sender ? t(($) => $.encryption.hidden.more) : t(($) => $.encryption.nokey.action)}
      </button>
    </div>
  );
}

/**
 * Вопрос у двери: вошедший по коду просит ключ. Это вопрос, а не тревога, и фокус он не забирает — человек в это время
 * говорит или печатает.
 */
function DoorCard({
  place,
  peer,
  plain,
  onAdmit,
  onRefuse,
}: {
  /** Которая по счёту: место ушедшей занимает следующая. */
  place: number;
  peer: Named & { state: EncryptionState; moments: Moments };
  /** Устройство само не может проверить никого: слова другие. */
  plain: boolean;
  onAdmit: (id: string) => void;
  onRefuse: (id: string) => void;
}) {
  const { t } = useTranslation();
  const title = useId();
  const [card, steady] = useSteady<HTMLDivElement>(place);
  const { id, moments } = peer;
  return (
    <div ref={card} className="door-card media-stage" role="group" aria-labelledby={title}>
      <CardFace {...peer} />
      <div className="door-card__text">
        <strong id={title}>
          <Phrase
            text={(slots) =>
              plain
                ? t(($) => $.encryption.door.plain.title, slots)
                : t(($) => $.encryption.door.title, slots)
            }
            parts={{ name: named(t, peer) }}
          />
        </strong>
        <span>{plain ? t(($) => $.encryption.door.plain.text) : t(($) => $.encryption.door.text)}</span>
        {moments.failed.has(id) && (
          <span className="door-card__failed" role="alert">
            {t(($) => $.encryption.door.failed)}
          </span>
        )}
      </div>
      <div className="door-card__actions">
        <Button size="sm" {...pressable(steady, () => onRefuse(id))}>
          {t(($) => $.encryption.door.deny)}
        </Button>
        <AdmitButton
          id={id}
          name={cardName(t, peer)}
          moments={moments}
          steady={steady}
          size="sm"
          variant="primary"
          onAdmit={onAdmit}
        />
      </div>
    </div>
  );
}
