import {
  acceptCard,
  type Bytes,
  type Card,
  cardProves,
  pairKey,
  type PairKey,
  unverifiedCardIds,
  uuidToBytes,
} from '..';
import type { CardFact, Machine, Member } from '../state';
import { toHex } from './hex';
import type { Identity } from './identity';

/** Отказы, о которых модуль говорит словом, а считает оболочка (`types.ts`, `verdict`). */
const REFUSED = { conflict: 'card_conflict', gone: 'card_gone', full: 'card_limit' } as const;

/**
 * Карточки чужих строк: приём байтов от ядра и то, что закреплено (§3.1).
 *
 * Вход `card` модуля значит «проверено»: встреча, строка, за которую ядро отдало карточку, оба ключа, подпись. Проверяет
 * это `admit`, и больше никто. Закрепляет не он, а действие `card.pin`: решает модуль.
 */
export class Cards {
  private readonly pinned = new Map<Member, Card>();
  private readonly pairs = new Map<Member, Promise<PairKey>>();
  /** Карточки, чьё доказательство ссылки сошлось здесь: чужому слову «проверен» устройство не верит. */
  private readonly proven = new WeakSet<Card>();

  constructor(
    private readonly identity: Identity,
    private readonly machine: Machine,
    private readonly count: (metric: string) => void,
  ) {}

  /** Карточка от ядра → факт для модуля или `null` — не подавать. */
  async admit(member: Member, bytes: Uint8Array): Promise<{ fact: CardFact; card: Card } | null> {
    // Своя копия: опознано, проверено и сохранено будет одно и то же, что бы ни стало с буфером вызывающего.
    const own = new Uint8Array(bytes);
    const ids = await unverifiedCardIds(own);
    const row = uuidToBytes(member);
    if (!ids || !row) return this.refuse('card_bad');
    const [helloId, hid] = [toHex(ids.helloId), toHex(ids.hid)];

    // Заведомый отказ — раньше подписи: решать по ней уже нечего.
    const verdict = this.machine.verdict(member, helloId, hid);
    if (verdict === 'same' || verdict === 'self') return null;
    if (verdict !== 'pin') return this.refuse(REFUSED[verdict]);

    const card = await this.verified(own, row);
    if (!card) return this.refuse('card_bad');
    return { fact: { member, helloId, hid, linked: this.proves(card), name: card.name }, card };
  }

  /**
   * Карточка автора прежних сообщений (§10.4): проверена как всякая, но не закреплена, и модуль о ней не знает — строки
   * может давно не быть во встрече. `null` — не карточка этой строки.
   */
  async read(member: Member, bytes: Uint8Array): Promise<Card | null> {
    const row = uuidToBytes(member);
    const card = row && (await this.verified(new Uint8Array(bytes), row));
    return card ?? this.refuse('card_bad');
  }

  /** Действие `card.pin`. */
  pin(member: Member, card: Card): void {
    this.pairs.delete(member);
    this.pinned.set(member, card);
  }

  /** Действие `card.unpin`: карточка и парный ключ забыты. */
  unpin(member: Member): void {
    this.pinned.delete(member);
    this.pairs.delete(member);
  }

  /** Конец сеанса: карточки и парные ключи забыты. */
  clear(): void {
    this.pinned.clear();
    this.pairs.clear();
  }

  /** Закреплённая карточка строки. */
  get(member: Member): Card | null {
    return this.pinned.get(member) ?? null;
  }

  isLinked(member: Member): boolean {
    const card = this.pinned.get(member);
    return card !== undefined && this.proves(card);
  }

  /** Доказательство ссылки в этой карточке сошлось здесь. */
  proves(card: Card): boolean {
    return this.proven.has(card);
  }

  /** Строки с закреплённой карточкой. */
  members(): Member[] {
    return [...this.pinned.keys()];
  }

  /** `P(я, member)` (§2): считается один раз на закрепление и живёт неизвлекаемым ключом. */
  async pair(member: Member): Promise<PairKey> {
    const card = this.pinned.get(member);
    if (!card) throw new Error('csk1 shell: no pinned card to agree with');
    const known = this.pairs.get(member);
    if (known) return known;
    const pair = pairKey(this.identity.ek.privateKey, card.ekKey);
    this.pairs.set(member, pair);
    // Неудача не помнится: просьба, пришедшая после неё, считает заново.
    pair.catch(() => {
      if (this.pairs.get(member) === pair) this.pairs.delete(member);
    });
    return pair;
  }

  /** Встреча, строка, ключи и подпись верны; доказательство ссылки сверено тут же. */
  private async verified(own: Bytes, row: Bytes): Promise<Card | null> {
    const { room, linkProofKey, linkGen } = this.identity;
    const card = await acceptCard(own, room, row);
    if (card && linkProofKey && (await cardProves(card, linkProofKey, linkGen))) this.proven.add(card);
    return card;
  }

  private refuse(metric: string): null {
    this.count(metric);
    return null;
  }
}
