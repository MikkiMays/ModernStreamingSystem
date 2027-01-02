import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import type { EncryptionState } from '../../core/meeting-encryption';
import { shownName } from '../../core/participant-name';
import type { Translate } from '../../i18n';
import { Avatar } from '../primitives';
import type { Moments } from './desk';
import { useEncryption, type Sealed } from './use-encryption';
import { nameOf } from './view';

/** Кого как назвал сервер — в порядке списка участников. */
export type Named = { id: string; name: string };

/** Кого рисуем: участник и то, что о нём знает сеанс ключей. */
type Peer = Named & { state: EncryptionState; moments: Moments };

/** Имя, готовое к показу; `marked` — его пока назвал только сервер. */
type Shown = { name: string; marked?: boolean };

/** Имя участника зашифрованной встречи: из его карточки, до неё — со слов сервера и с пометкой об этом. */
export function named(t: Translate, { state, moments, id, name }: Peer): Shown {
  const shown = nameOf(state, moments.elapsed, id, name);
  return { ...shown, name: shown.name ?? t(($) => $.encryption.name.empty) };
}

/** То же имя строкой — подписям для диктора и буквам вместо картинки. */
export const cardName = (t: Translate, peer: Peer) => named(t, peer).name;

/** `whole` — имя может не поместиться: целиком оно в подсказке. */
function Name({ name, marked = false, whole = false }: Shown & { whole?: boolean }) {
  const { t } = useTranslation();
  const hints = [whole && name, marked && t(($) => $.encryption.name.fromServer)].filter(Boolean);
  return (
    <bdi
      className="peer-name"
      data-from={marked ? 'server' : undefined}
      title={hints.length ? hints.join('\n') : undefined}
    >
      {name}
    </bdi>
  );
}

/** Имя участника отдельной надписью: подпись, строка списка. Внутри фразы — `Phrase`. */
export function CardName(peer: Peer) {
  const { t } = useTranslation();
  return <Name {...named(t, peer)} />;
}

/**
 * Лицо участника там, где решают о доверии: только буква его имени из карточки. Картинку называет сервер, и сверить её
 * пока не с чем.
 */
export function CardFace(peer: Peer) {
  const { t } = useTranslation();
  return <Avatar name={cardName(t, peer)} />;
}

/**
 * Имя участника там, где встреча может быть и открытой: плитка, список. В открытой — слово сервера голым текстом, как
 * всегда; в зашифрованной — `CardName`. Своё имя (`own`) человек назвал сам: подтверждать его некому.
 */
export function PeerName({
  meeting,
  id,
  name,
  said = name,
  own = false,
}: {
  meeting: Sealed;
  id: string;
  /** Имя для показа и слово сервера о нём — из `useNames`; в открытой встрече они одно. */
  name: string;
  said?: string;
  own?: boolean;
}) {
  const { t } = useTranslation();
  const encryption = useEncryption(meeting);
  if (!encryption) return name;
  if (own) return <Name name={shownName(name) ?? t(($) => $.encryption.name.empty)} />;
  return <CardName state={encryption.state} moments={encryption.moments} id={id} name={said} />;
}

/** «Вера больше не во встрече, а новых ключей от Ани ещё нет»: имя вышедшего — из карточки, запомненной устройством. */
export function Parted({ sender, name }: { sender: Shown; name: string | null }) {
  const { t } = useTranslation();
  return (
    <Phrase
      text={(slots) => t(($) => $.encryption.renewing.text, slots)}
      parts={{ sender, name: { name: shownName(name) ?? t(($) => $.encryption.name.empty) } }}
    />
  );
}

const SLOTS = 0xe000;

/**
 * Фраза каталога с именами участников. Имя задаёт чужой человек, и говорить за интерфейс оно не должно: стоит отдельным
 * предметом на своей подложке, одной строкой, а слова интерфейса — вокруг него и легче. Идёт оно мимо перевода:
 * `<Trans>` разобрал бы как разметку и его.
 */
export function Phrase<K extends string>({
  text,
  parts,
}: {
  text: (slots: Record<K, string>) => string;
  parts: Record<K, Shown>;
}) {
  const keys = Object.keys(parts) as K[];
  const slots = Object.fromEntries(keys.map((key, at) => [key, String.fromCharCode(SLOTS + at)]));
  const pieces = text(slots as Record<K, string>).split(/([\ue000-\uf8ff])/);
  return (
    <span className="named-phrase">
      {pieces.map((piece, at) => {
        const key = keys[piece.charCodeAt(0) - SLOTS];
        return <Fragment key={at}>{key ? <Name {...parts[key]} whole /> : piece}</Fragment>;
      })}
    </span>
  );
}
