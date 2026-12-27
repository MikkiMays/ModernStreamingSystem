import {
  buildCard,
  type Bytes,
  type Card,
  cardName,
  type EcdhPair,
  generateEcdhPair,
  generateSignPair,
  linkProofKey,
  type SignPair,
  uuidToBytes,
} from '..';
import type { SessionOptions } from './ports';

/** Кто такая эта строка: две пары ключей, рождённые в этой загрузке страницы, и подписанная карточка (§2, §3.1). */
export interface Identity {
  member: Bytes;
  room: Bytes;
  /** Личные части неизвлекаемы и никуда не сохраняются: новая загрузка страницы — новая строка. */
  ik: SignPair;
  ek: EcdhPair;
  card: Card;
  /** Чем проверять доказательство ссылки в чужих карточках; `null` — секрета ссылки у устройства нет. */
  linkProofKey: Bytes | null;
  linkGen: number;
}

type Options = Pick<SessionOptions, 'room' | 'member' | 'name' | 'avatar'> & {
  link: { k: Bytes; gen: number } | null;
};

/**
 * Новая личность строки. Секрет ссылки `link.k` принадлежит сеансу и затирается, что бы ни вышло. Второй копии нет:
 * сеанс, кончившийся на полпути, затирает его сам и сразу.
 *
 * Имя вычищает `cardName`; пустое после этого — исключение: слов интерфейса оболочка не знает, и запасное имя
 * подставляет тот, кто собирает `SessionOptions`.
 */
export async function createIdentity({ room, member, name, avatar, link }: Options): Promise<Identity> {
  const secret = link && link.k;
  try {
    // Затёртый секрет ссылки — не секрет: доказательство из нулей посчитал бы всякий, кто знает номер встречи, а
    // устройство со ссылкой верит доказательству.
    if (secret?.every((byte) => byte === 0)) throw new RangeError('csk1 shell: link secret is wiped');
    return await create({ room, member, name, avatar }, secret, link?.gen ?? 0);
  } finally {
    secret?.fill(0);
  }
}

async function create(
  options: Omit<Options, 'link'>,
  secret: Bytes | null,
  linkGen: number,
): Promise<Identity> {
  const [room, member] = [uuidToBytes(options.room), uuidToBytes(options.member)];
  if (!room || !member) throw new RangeError('csk1 shell: room and member must be canonical UUIDs');
  const name = cardName(options.name);
  if (!name) throw new RangeError('csk1 shell: nothing is left of the name');
  const proofKey = secret && (await linkProofKey(secret, room, linkGen));
  try {
    const [ik, ek] = await Promise.all([generateSignPair(), generateEcdhPair()]);
    const avatar = options.avatar ? new Uint8Array(options.avatar) : new Uint8Array(32);
    const core = { room, member, ik: ik.publicRaw, ek: ek.publicRaw, name, avatar, gen: linkGen };
    const card = await buildCard(core, proofKey, ik.privateKey);
    return { member, room, ik, ek, card, linkProofKey: proofKey, linkGen };
  } catch (error) {
    proofKey?.fill(0);
    throw error;
  }
}
