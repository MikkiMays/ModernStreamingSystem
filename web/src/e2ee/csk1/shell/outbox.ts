import {
  buildBeat,
  buildKey,
  buildNeed,
  type Bytes,
  type Card,
  compare,
  continuedGeneration,
  equal,
  freshGeneration,
  type OwnGeneration,
  sealBox,
  type SignedKey,
  uuidToBytes,
} from '..';
import type { Effect, Member } from '../state';
import type { Cards } from './cards';
import { fromHex } from './hex';
import type { Identity } from './identity';
import type { Env, PostCommand, PostResult, Transport } from './ports';
import type { Vault } from './vault';

type Post<T extends Effect['type']> = Extract<Effect, { type: T }>;
type Answer = Exclude<PostResult, 'lost'>;

const FRESH_BYTES = 32;
const IV_BYTES = 12;

/** Последняя команда `key`: повтор идёт её байтами, повторная выдача — под её телом. */
interface Last {
  id: number;
  body: SignedKey;
  command: PostCommand;
}

/**
 * Исходящие сообщения: действия `post.*` модуля состояния → байты и команды ядру (§5, §7.4, §9).
 *
 * Действие исполняется буквально или не исполняется вовсе: нет секрета, карточки или последней команды — исключение, и
 * сеанс останавливается закрыто. Отправку не ждут: действие исполнено, когда команда отдана порту; ответ `lost` —
 * тишина, повтор назначит модуль.
 */
export class Outbox {
  private last: Last | null = null;

  constructor(
    private readonly identity: Identity,
    private readonly cards: Cards,
    private readonly vault: Vault,
    private readonly transport: Pick<Transport, 'post'>,
    private readonly env: Env,
    private readonly posted: (id: number, result: Answer) => void,
  ) {}

  /** Своя карточка. Каждый раз — те же байты: подпись второй раз не делается. */
  postCard(): Promise<PostResult> {
    return this.transport.post({ kind: 'card', data: this.identity.card.bytes });
  }

  async key({ id, g, run, list, boxes }: Post<'post.key'>): Promise<void> {
    this.last = null;
    const generation = await this.build(g, run);
    // До любой отправки: из этого поколения выводят следующие, отправлено оно или нет.
    this.vault.putOwn(generation);
    if (!list.length) return;
    const { card, ik } = this.identity;
    const body = await buildKey({ g, run, list: list.map(hidBytes) }, card, ik.privateKey);
    // Все получатели сверены раньше первого запечатывания.
    const recipients = boxes.map((member) => ({ member, card: this.recipient(member, body) }));
    const sealed = new Map<Member, Uint8Array>();
    for (const to of recipients) sealed.set(to.member, await this.seal(to.member, to.card, body));
    const command: PostCommand = { kind: 'key', data: body.bytes, boxes: sealed, only: false };
    this.last = { id, body, command };
    this.send(this.last);
  }

  /** Та же команда теми же байтами: те же пакеты, тот же `iv` (§7.4). */
  again(id: number): void {
    if (this.last?.id !== id) throw new Error('csk1 shell: only the last key command is repeated');
    this.send(this.last);
  }

  /** То же тело, новый пакет одному (§9.2). `iv` — новый: ключ пакета прежний. Ответ модулю не нужен. */
  async reissue(g: number, to: Member): Promise<void> {
    if (this.last?.body.g !== g) throw new Error('csk1 shell: only the last key command is reissued');
    const { body } = this.last;
    const box = await this.seal(to, this.recipient(to, body), body);
    void this.transport.post({ kind: 'key', data: body.bytes, boxes: new Map([[to, box]]), only: true });
  }

  need({ asks, vias }: Post<'post.need'>): void {
    const { room, member } = this.identity;
    const entries = asks.map((ask) => ({ ...ask, sender: rowBytes(ask.member) }));
    const hints = vias.map((via) => ({ ...via, voucher: rowBytes(via.member) }));
    entries.sort((a, b) => compare(a.sender, b.sender));
    hints.sort((a, b) => compare(a.voucher, b.voucher));
    const { bytes } = buildNeed(room, member, entries, hints);
    void this.transport.post({ kind: 'need', data: bytes, to: entries.map((ask) => ask.member) });
  }

  /** Отметка: «я на поколении `g`, последнее моё сообщение чата — `chatSeq`» (§10.5). */
  async beat(g: number, chatSeq: number): Promise<void> {
    const { room, member } = this.identity;
    const { bytes } = await buildBeat(room, member, g, chatSeq, this.own(g).beat);
    void this.transport.post({ kind: 'beat', data: bytes });
  }

  /** Конец сеанса: команду повторять больше некому. */
  forget(): void {
    this.last = null;
  }

  /** Свежее — из порта случайности, продолженное — из своего предыдущего. Другого источника у своего ключа нет. */
  private async build(g: number, run: number): Promise<OwnGeneration> {
    if (run !== g) return continuedGeneration(this.own(g - 1));
    const drawn = this.env.random(FRESH_BYTES);
    const secret = new Uint8Array(drawn);
    drawn.fill(0);
    try {
      return await freshGeneration(this.identity.room, this.identity.card.helloId, g, secret);
    } finally {
      secret.fill(0);
    }
  }

  private own(g: number): OwnGeneration {
    const generation = this.vault.own(g);
    if (!generation) throw new Error('csk1 shell: no own generation to use');
    return generation;
  }

  /**
   * Закреплённая карточка получателя, если она в подписанном списке: секрет поколения запечатывается только тому, кого
   * назвало его тело (§5.2, §9.2, инвариант 7).
   */
  private recipient(member: Member, body: SignedKey): Card {
    const card = this.cards.get(member);
    if (!card) throw new Error('csk1 shell: no pinned card to seal to');
    if (!body.list.some((hid) => equal(hid, card.hid)))
      throw new Error('csk1 shell: the recipient is not in the signed list');
    return card;
  }

  private async seal(member: Member, card: Card, body: SignedKey): Promise<Bytes> {
    const iv = new Uint8Array(this.env.random(IV_BYTES));
    const pair = await this.cards.pair(member);
    // Из хранилища — заново на каждый пакет: сеанс мог кончиться, пока считался предыдущий.
    return sealBox(pair, body, card, this.own(body.g), iv);
  }

  private send({ id, command }: Last): void {
    void this.transport.post(command).then((result) => {
      if (result !== 'lost') this.posted(id, result);
    });
  }
}

function hidBytes(hid: string): Bytes {
  const bytes = fromHex(hid);
  if (!bytes) throw new Error('csk1 shell: not a hid');
  return bytes;
}

function rowBytes(member: Member): Bytes {
  const bytes = uuidToBytes(member);
  if (!bytes) throw new Error('csk1 shell: not a row');
  return bytes;
}
