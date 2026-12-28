import { bytesToUuid, type Card } from '..';
import type { Member, View } from '../state';
import type { Cards } from './cards';
import { toHex } from './hex';
import type { Identity } from './identity';

/** Ушедших авторов помнится не больше: карточку забытого ядро отдаст ещё раз. */
export const AUTHORS_MAX = 512;

/** Что об авторах говорит сеанс: кто мой получатель и кто внутри — сейчас. */
type Around = Pick<View, 'rcp' | 'tiles'>;

/**
 * Авторы сообщений чата: чьей карточкой проверять подпись, чьё имя показать и кого это устройство впустило
 * (`csk1-wire.md` §10.4).
 *
 * Кто во встрече, того карточку держит сеанс. Карточка ушедшего через минуту открепляется, а его сообщения остаются:
 * поэтому карточки ушедших помнятся здесь. Кто ушёл раньше, чем это устройство вошло, того карточку отдаёт ядро:
 * проверена она как всякая, но модулю состояния о ней не говорят — ключей по ней не выдают.
 *
 * **Впущенный** — кто хоть раз был моим получателем. Уход этого не отменяет: вернётся он другой строкой. Сообщения
 * невпущенного не открываются ничем, пока он внутри (§13, правило 6). Об авторе, которого здесь не застали, ручается
 * проверенный участник: ключом из его ответа открылось сообщение этого автора.
 */
export class Authors {
  private readonly me: Member;
  /** От давно не нужных к недавним. */
  private readonly past = new Map<Member, Card>();
  /** `helloId` каждой карточки, под которой строку здесь знали, — до конца сеанса: другой у неё не бывает. */
  private readonly hellos = new Map<Member, string>();
  private readonly vouched = new Set<Member>();
  /** Когда строка впервые стала моим получателем. Не меняется и не забывается. */
  private readonly since = new Map<Member, number>();
  /** Счёт событий, а не часы: приём и открытие сообщения упорядочены всегда. */
  private clock = 0;
  /** Кто был внутри, когда смотрели в последний раз, — и в первый, когда хоть кто-то был. */
  private inner: Around['tiles'] = [];
  private first: Around['tiles'] = [];
  private readonly claims = new Map<Member, number>();

  constructor(
    private readonly identity: Identity,
    private readonly cards: Cards,
    private readonly around: () => Around,
    /** Впущен ещё один — или кого-то внутри больше нет. Зовётся посреди чужого дела: ответить можно только позже. */
    private readonly on: { admitted: (member: Member) => void; left: (member: Member) => void },
    private readonly count: (metric: string) => void,
  ) {
    this.me = bytesToUuid(identity.member);
  }

  card(member: Member): Card | null {
    if (member === this.me) return this.identity.card;
    const pinned = this.cards.get(member);
    if (pinned) return pinned;
    const past = this.past.get(member);
    if (past) renew(this.past, member, past);
    return past ?? null;
  }

  /** Доказательство ссылки в карточке автора проверено этим устройством. */
  linked(member: Member): boolean {
    if (member === this.me) return this.identity.linkProofKey !== null;
    const card = this.card(member);
    return card !== null && this.cards.proves(card);
  }

  /** Карточка строки сейчас будет откреплена. */
  leaving(member: Member): void {
    const card = this.cards.get(member);
    if (!card) return;
    this.hellos.set(member, toHex(card.helloId));
    renew(this.past, member, card);
  }

  /** Карточка автора от ядра; `false` — не принята. */
  async admit(member: Member, bytes: Uint8Array): Promise<boolean> {
    if (this.card(member)) return true;
    const card = await this.cards.read(member, bytes);
    if (!card) return false;
    const known = this.hellos.get(member);
    if (known !== undefined && known !== toHex(card.helloId)) {
      this.count('card_conflict');
      return false;
    }
    // Пока проверялась подпись, строка могла и сама закрепиться у сеанса: её карточка идёт первой.
    renew(this.past, member, card);
    return true;
  }

  // --- кого впустили ----------------------------------------------------------------------------------------------

  /** Вид мог перемениться: у новых получателей записан миг приёма, о вышедших сказано. */
  noticed(): void {
    const { rcp, tiles } = this.around();
    const were = this.inner;
    this.inner = tiles;
    if (!this.first.length) this.first = tiles;
    for (const member of rcp) {
      if (this.since.has(member)) continue;
      this.since.set(member, ++this.clock);
      this.on.admitted(member);
    }
    if (tiles === were) return;
    const inner = new Set(tiles.map(({ member }) => member));
    for (const { member } of were) if (!inner.has(member)) this.on.left(member);
  }

  /** Миг «сейчас». Получатели читаются в этом же шаге: приём, который уже случился, всегда раньше. */
  moment(): number {
    this.noticed();
    return ++this.clock;
  }

  /** Впустило ли его это устройство само. */
  accepted(member: Member): boolean {
    return member === this.me || this.since.has(member);
  }

  /** Когда он стал моим получателем; `0` — не был им. */
  acceptedAt(member: Member): number {
    return this.since.get(member) ?? 0;
  }

  /** Внутри, а мной не впущен. */
  barred(member: Member): boolean {
    return !this.accepted(member) && this.inside(member);
  }

  /** Был внутри, когда это устройство впервые осмотрелось: пришёл раньше меня. */
  wasHere(member: Member): boolean {
    return this.first.some((it) => it.member === member);
  }

  inside(member: Member): boolean {
    return this.around().tiles.some((it) => it.member === member);
  }

  /** Можно ли открывать его сообщения: впущен мной — или здесь его уже нет, а поручился проверенный участник. */
  admitted(member: Member): boolean {
    return this.accepted(member) || (this.vouched.has(member) && !this.inside(member));
  }

  /** Сообщение автора открылось ключом из ответа проверенного участника. */
  vouch(member: Member, card: Card): void {
    this.vouched.add(member);
    this.hellos.set(member, toHex(card.helloId));
  }

  // --- номера сообщений -------------------------------------------------------------------------------------------

  /** Верная отметка автора назвала номер его последнего сообщения. */
  claim(member: Member, seq: number): void {
    renew(this.claims, member, Math.max(seq, this.claimed(member)));
  }

  /** Номер последнего сообщения автора, который он сам назвал; `0` — не назвал или сообщений не было. */
  claimed(member: Member): number {
    return this.claims.get(member) ?? 0;
  }

  clear(): void {
    for (const one of [this.past, this.hellos, this.vouched, this.since, this.claims]) one.clear();
    this.inner = this.first = [];
  }
}

/** Положить последним; сверх предела забыть первое. */
function renew<T>(map: Map<Member, T>, member: Member, value: T): void {
  map.delete(member);
  map.set(member, value);
  if (map.size > AUTHORS_MAX) map.delete(map.keys().next().value!);
}
