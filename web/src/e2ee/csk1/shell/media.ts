import type { Effect, Member, WorkerEvent } from '../state';
import type { MediaEvent, MediaPort } from './ports';
import type { Vault } from './vault';

/** Действия модуля состояния, которые исполняет слой медиа. */
export type MediaEffect = Extract<
  Effect,
  { type: 'publish' | 'send.use' | 'send.expire' | 'receive.set' | 'receive.remove' }
>;

/**
 * Связь со слоем медиа: действия модуля — вызовы порта, события порта — входы модуля.
 *
 * Ничего не копит и не решает: порядок вызовов равен порядку действий, пределы уходят слою медиа как есть, помнит их он.
 * Своего здесь одно — какие ключи порту уже отданы: каждый уходит ему один раз.
 */
export class MediaLink {
  private readonly sent = new Set<number>();
  private readonly given = new Map<Member, Set<number>>();

  constructor(
    private readonly media: MediaPort,
    private readonly vault: Vault,
    private readonly count: (metric: string) => void,
  ) {}

  apply(effect: MediaEffect): void {
    switch (effect.type) {
      case 'publish':
        return this.media.setPublish(effect.allowed);
      case 'send.use':
        return this.use(effect.g, effect.keyFrame);
      case 'send.expire':
        return this.media.expireSendKeys(effect.upTo, effect.at);
      case 'receive.set': {
        const { from, g, silentAt, dropAt } = effect;
        this.give(from, g);
        return this.media.setReceiveKeyTimes(from, g, { silentAt, dropAt });
      }
      case 'receive.remove':
        this.given.get(effect.from)?.delete(effect.g);
        return this.media.removeReceiveKey(effect.from, effect.g);
    }
  }

  /** Карточка строки откреплена: всё, что слой медиа о ней помнит, снять. */
  forget(member: Member): void {
    this.given.delete(member);
    this.media.forget(member);
  }

  /** Событие порта → событие договора; `null` — модулю не подаётся. */
  event(event: MediaEvent): WorkerEvent | null {
    switch (event.type) {
      case 'started':
        return { kind: 'started' };
      case 'counter':
        return { kind: 'counter', g: event.generation };
      case 'no-key':
        return { kind: 'no-key', from: event.member, kid: event.kid };
      case 'first-open':
        // Миг самого кадра: срок прежнего ключа считается от него, а не от доставки события странице (§8.3).
        return { kind: 'first-open', from: event.member, g: event.generation, openedAt: event.at };
      case 'exhausted':
        return { kind: 'exhausted', from: event.member, g: event.generation };
      case 'key-refused':
        // В договоре такого события нет: модуль увидит эти кадры как кадры без ключа.
        this.count('key_refused');
        return null;
    }
  }

  private use(g: number, keyFrame: boolean): void {
    // Ещё до порта и до хранилища: второй раз тем же ключом шифровать нельзя, кто бы об этом ни попросил (§12).
    if (this.sent.has(g)) throw new Error('csk1 shell: this send key was already given out');
    const own = this.vault.own(g);
    if (!own) throw new Error('csk1 shell: no own generation to send with');
    this.sent.add(g);
    const answer = this.media.setSendKey(g, own.media);
    // `off` — воркера сейчас нет: ключ не использован, а после запуска модуль построит новое поколение.
    if (answer === 'off') this.count('send_key_off');
    else if (answer !== 'sent')
      throw new Error(`csk1 shell: the media layer refused the send key: ${answer}`);
    this.vault.retireOwnBelow(g);
    if (keyFrame) this.media.requestKeyFrame();
  }

  private give(from: Member, g: number): void {
    const given = this.given.get(from) ?? new Set();
    if (given.has(g)) return;
    const received = this.vault.get(from, g);
    if (!received) throw new Error('csk1 shell: no received generation to open with');
    this.media.addReceiveKey(from, g, received.media);
    given.add(g);
    this.given.set(from, given);
  }
}
