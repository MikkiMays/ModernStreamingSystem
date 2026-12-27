import type { Admission, Participant, Snapshot } from '../api/types';
import { t } from '../i18n';
import { encrypted, type EncryptionState } from './meeting-encryption';
import { typedName } from './meeting-mode';
import { cleanName } from './participant-name';
import type { Store } from './store';

/**
 * Имена участников зашифрованной встречи (Р-195, Р-199). Имя человека там — из его карточки, а слово сервера — только
 * с пометкой «имя сообщил сервер»; пометке есть место в подписи плитки, в списке и в меню (`ui/encryption/names.tsx`).
 * Везде, где его нет, — подпись для диктора, буква вместо картинки, «Экран: …», стол игры, уведомление — до карточки
 * пишется «Участник»: молча чужое слово за имя не выдаётся.
 *
 * Открытой встречи всё это не касается: ей возвращается то же самое, что пришло.
 */

// Пробелы, управляющие и метки направления, заполнители хангыля, пустая клетка Брайля, знаки над отсутствующей буквой.
const BLANK = /[\s\p{C}\p{Z}\p{M}\u115f\u1160\u2800\u3164\uffa0]/gu;

// Знаки направления: U+2069 вывел бы имя из `<bdi>` и переставил слова рядом. В карточке их не бывает, у сервера — могут.
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Имя, каким его можно показать; пустое на вид — `null`: вместо него пишется «Участник». */
export function shownName(name: string | null): string | null {
  const shown = (name ?? '').replace(DIRECTION, '');
  return shown.replace(BLANK, '') ? shown : null;
}

/** Каким именем участника назвал сервер — тем, кто покажет его с пометкой. */
export const told = ({ name, said }: Pick<Participant, 'name' | 'said'>): string => said ?? name;

/** Кого как звать: `said` — слово сервера, `shown` — что показывать; `null` — подтверждённого имени пока нет. */
interface Known {
  id: string;
  said: string;
  shown: string | null;
}

/** Я в этой встрече; `typed` — имя, которое набрал сам: `null` — его дал сервер (вход из Telegram) или оно забыто. */
interface Self {
  id: string;
  typed: string | null;
}
export function selfIn({ roomId, participantId }: Pick<Admission, 'roomId' | 'participantId'>): Self {
  const typed = typedName(roomId);
  // Каким его увидят другие: в карточке оно такое же.
  return { id: participantId, typed: typed === null ? null : cleanName(typed) };
}

/**
 * Справочник встречи. Служебную строку назвал и пометил служебной один сервер: карточки у неё не бывает, а значит, и
 * имени — ни за столом, ни в очереди музыки.
 */
export function namesIn(
  participants: readonly Pick<Participant, 'id' | 'name' | 'service'>[],
  self: Self,
  state: Pick<EncryptionState, 'peer'> | null,
): Known[] {
  const own = (name: string) => self.typed ?? name;
  const card = (id: string) => state?.peer(id)?.name ?? null;
  return participants.map(({ id, name, service }) => ({
    id,
    said: name,
    shown: shownName(id === self.id ? own(name) : service ? null : card(id)),
  }));
}

export interface Names {
  /** Снимок встречи с этими именами — у участников и в играх. */
  room(snapshot: Snapshot): Snapshot;
  /** То же — для любого куска состояния, который прислал сервер: стола, итогов игры, трека. */
  rename<T>(value: T): T;
}

/** Открытая встреча: имена называет сервер, и подменять нечего. */
export const AS_IS: Names = { room: (snapshot) => snapshot, rename: (value) => value };

/** Поля с именем человека: рядом с каким номером они стоят. */
const NAMED = { name: 'memberId', ownerName: 'ownerId', authorName: 'authorId', foolName: '', addedBy: '' };

/** Игроки в записи шахматной партии: `[White "…"]` и `[Black "…"]`; кавычки и черта в имени — с чертой. */
const PLAYER = /^\[(White|Black) .*$/gm;
const player = (color: string, name: string) =>
  `[${color} "${name.replace(/\p{Cc}/gu, ' ').replace(/[\\"]/g, '\\$&')}"]`;
const playerIn = (tag: string) => (/"(.*)"/.exec(tag)?.[1] ?? '').replace(/\\(.)/g, '$1');
/** Так ядро пишет о пустом месте. */
const NOBODY = '?';

/** Заменить слова сервера именами справочника; неизвестного зовут `unknown`. */
export function renamer(known: readonly Known[], unknown: string): Names {
  const byId = new Map(known.map(({ id, shown }) => [id, shown]));
  const bySaid = new Map<string, Set<string | null>>();
  for (const { said, shown } of known) bySaid.set(said, (bySaid.get(said) ?? new Set()).add(shown));
  /** Итоги игр номеров не хранят. Одним именем сервер мог назвать двоих: зовутся они по-разному — не угадываем. */
  const whom = (said: string): string | null => {
    const [shown = null, ...others] = bySaid.get(said) ?? [];
    return others.length ? null : shown;
  };
  const nameOf = (node: Record<string, unknown>, field: keyof typeof NAMED): string => {
    const [said, id] = [node[field] as string, node[NAMED[field]]];
    if (!said) return said;
    return (typeof id === 'string' ? byId.get(id) : whom(said)) ?? unknown;
  };
  // Где имён нет, остаётся тот же предмет: по нему экраны узнают, что рисунок или колода не менялись.
  const rename = <T>(value: T): T => {
    if (Array.isArray(value)) {
      const list = value.map(rename);
      return list.some((inner, at) => inner !== value[at]) ? (list as T) : value;
    }
    if (typeof value !== 'object' || value === null) return value;
    const node = value as Record<string, unknown>;
    const renamed = Object.fromEntries(Object.entries(node).map(([field, inner]) => [field, rename(inner)]));
    for (const field of Object.keys(NAMED) as (keyof typeof NAMED)[])
      if (typeof node[field] === 'string') renamed[field] = nameOf(node, field);
    // Места по порядку — одними именами.
    if (Array.isArray(node.places))
      renamed.places = node.places.map((said: unknown) =>
        typeof said === 'string' ? (whom(said) ?? unknown) : rename(said),
      );
    // Запись партии человек сохранит файлом. Место мог уже занять другой: имя с доски — только если играл он.
    if (typeof node.pgn === 'string')
      renamed.pgn = node.pgn.replace(PLAYER, (tag, color: string) => {
        const said = playerIn(tag);
        if (said === NOBODY) return tag;
        const [seat, shown] = [node, renamed].map(
          (table) => (table[color.toLowerCase()] as { name?: string } | null | undefined)?.name,
        );
        return player(color, (seat === said ? shown : whom(said)) ?? unknown);
      });
    // Строка журнала стола: фразу составило ядро, и начинается она с того же имени.
    const { name, text } = node;
    if (
      'seat' in node &&
      name &&
      typeof name === 'string' &&
      typeof text === 'string' &&
      text.startsWith(name)
    )
      renamed.text = `${renamed.name as string}${text.slice(name.length)}`;
    return Object.keys(node).some((field) => renamed[field] !== node[field]) ? (renamed as T) : value;
  };
  return {
    rename,
    room: (snapshot) => ({
      ...snapshot,
      ...{ poker: rename(snapshot.poker), durak: rename(snapshot.durak) },
      ...{ chess: rename(snapshot.chess), gartic: rename(snapshot.gartic) },
      participants: snapshot.participants.map((person) => {
        const shown = byId.get(person.id) ?? unknown;
        const invitedBy = person.invitedBy && whom(person.invitedBy);
        return { ...person, name: shown, said: person.name, invitedBy } as Participant;
      }),
    }),
  };
}

/** Встреча, какой её видит тот, кому нужны имена. */
export interface NamedMeeting {
  admission: Pick<Admission, 'roomId' | 'participantId' | 'snapshot'>;
  snapshot: Store<Snapshot>;
  encryption: Store<EncryptionState | null>;
}

/** Имена этой встречи сейчас — вне React; компонентам — `useNames` (`ui/encryption/use-names.ts`). */
export function namesOf({ admission, snapshot, encryption }: NamedMeeting): Names {
  if (!encrypted(admission)) return AS_IS;
  const known = namesIn(snapshot.get().participants, selfIn(admission), encryption.get());
  return renamer(
    known,
    t(($) => $.encryption.name.empty),
  );
}
