import type { Bytes } from '..';
import type { Member } from '../state';

/** Ключей сообщений помнится не больше: сверх — уходит открытое раньше прочих. */
export const MESSAGES_MAX = 2000;

/** Ключ одного сообщения — `K_msg` — и всё, что решает, кому его можно отдать. */
export interface KnownMessage {
  author: Member;
  /** `helloId` карточки автора. */
  hello: string;
  g: number;
  key: Bytes;
  /** Когда это устройство открыло сообщение — или запечатало своё: миг по счёту `Authors.moment`. */
  opened: number;
}

/**
 * Ключи сообщений, которые это устройство открыло или отправило (`csk1-wire.md` §10.4): только ими и делятся.
 *
 * Ключ открывает одно сообщение и ничего рядом с ним. Имя сообщения — хэш конверта, `id_msg`.
 *
 * Живёт в памяти страницы и затирается вместе с сеансом.
 */
export class MessageKeys {
  /** В порядке открытия. */
  private readonly known = new Map<string, KnownMessage>();
  private closed = false;

  /** Сообщение открылось этим ключом. Миг первого открытия остаётся, ключ — своя копия. */
  keep(id: string, message: KnownMessage): void {
    if (this.closed || this.known.has(id)) return;
    this.known.set(id, { ...message, key: message.key.slice() });
    if (this.known.size <= MESSAGES_MAX) return;
    const [oldest, { key }] = this.known.entries().next().value!;
    key.fill(0);
    this.known.delete(oldest);
  }

  /** Известное о сообщении. Ключ принадлежит хранилищу. */
  get(id: string): Readonly<KnownMessage> | null {
    return this.known.get(id) ?? null;
  }

  /** Конец сеанса: затереть всё и ничего больше не брать. */
  wipe(): void {
    this.closed = true;
    for (const { key } of this.known.values()) key.fill(0);
    this.known.clear();
  }

  get size(): number {
    return this.known.size;
  }
}
