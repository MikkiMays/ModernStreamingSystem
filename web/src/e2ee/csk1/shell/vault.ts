import type { Generation, OwnGeneration, ReceivedGeneration } from '..';
import { type Member, PINNED_MAX, SECRETS_MAX } from '../state';

/**
 * Страховка от ошибки модуля состояния, а не правило: сколько секретов держать, решает он (`secret.keep`,
 * `secret.derive`, `secret.drop`). Числа заведомо выше того, что он держит по праву, — иначе страховка сама стала бы
 * способом остановить сеанс. Поэтому общий предел выводится из пределов модуля, а не назван отдельно.
 */
export const PEER_SECRETS_MAX = 4 * SECRETS_MAX;
export const PEERS_SECRETS_MAX = 2 * PINNED_MAX * SECRETS_MAX;

/** Затереть поколение на месте. `room` и `sender` не секрет. */
export function wipeGeneration(generation: Generation): void {
  const { gs, cc, bk, media, preview, beat, chat } = generation;
  for (const secret of [gs, cc, bk, media, preview, beat, chat]) secret.fill(0);
}

/**
 * Секреты поколений: свои и чужие. Наружу — только само поколение по номеру, перечня нет.
 *
 * Положенное принадлежит хранилищу и живёт до сброса, перехода шифратора дальше или конца сеанса — и тогда затирается
 * на месте. То, что положить не вышло из-за предела или закрытия, затирается тоже: держать его больше некому.
 */
export class Vault {
  private readonly mine = new Map<number, OwnGeneration>();
  private readonly peers = new Map<Member, Map<number, ReceivedGeneration>>();
  private newest = 0;
  private held = 0;
  private closed = false;

  constructor(
    /**
     * Поколение принято и ещё цело: здесь из него берут то, что должно пережить его ключи (`content.ts`). Своё — с `null`.
     * Зовётся на каждое принятое, каким бы путём оно ни пришло: другой двери в хранилище нет.
     */
    private readonly kept: (from: Member | null, generation: Generation) => void = () => {},
  ) {}

  putOwn(generation: OwnGeneration): void {
    if (this.closed) return this.refuse(generation, 'csk1 shell: the vault is closed');
    if (this.mine.has(generation.g)) throw new Error('csk1 shell: own generation is already kept');
    this.mine.set(generation.g, generation);
    this.newest = Math.max(this.newest, generation.g);
    this.kept(null, generation);
  }

  own(g: number): OwnGeneration | null {
    return this.mine.get(g) ?? null;
  }

  /**
   * Шифратор перешёл на `g`: свои поколения меньше `g` больше не нужны никому (§7.4). Последнее построенное остаётся
   * всегда: из него выводят следующее.
   */
  retireOwnBelow(g: number): void {
    for (const [number, generation] of this.mine) {
      if (number >= g || number === this.newest) continue;
      this.mine.delete(number);
      wipeGeneration(generation);
    }
  }

  put(from: Member, generation: ReceivedGeneration): void {
    if (this.closed) return this.refuse(generation, 'csk1 shell: the vault is closed');
    const kept = this.peers.get(from) ?? new Map<number, ReceivedGeneration>();
    if (kept.has(generation.g)) throw new Error('csk1 shell: this generation is already kept');
    if (kept.size >= PEER_SECRETS_MAX || this.held >= PEERS_SECRETS_MAX)
      return this.refuse(generation, 'csk1 shell: too many secrets are kept');
    kept.set(generation.g, generation);
    this.peers.set(from, kept);
    this.held++;
    this.kept(from, generation);
  }

  get(from: Member, g: number): ReceivedGeneration | null {
    return this.peers.get(from)?.get(g) ?? null;
  }

  /** Наибольшее поколение с живым секретом; `0` — нет ни одного. */
  highest(from: Member): number {
    return Math.max(0, ...(this.peers.get(from)?.keys() ?? []));
  }

  /** Ближайший снизу к `g` секрет того же отрезка — основа вывода вперёд; `0` — выводить не из чего. */
  base(from: Member, g: number, run: number): number {
    const kept = [...(this.peers.get(from)?.values() ?? [])];
    return Math.max(0, ...kept.filter((it) => it.run === run && it.g < g).map((it) => it.g));
  }

  /** Затереть. Чего нет, то уже затёрто: повторный сброс ничего не меняет. */
  drop(from: Member, g: number): void {
    const kept = this.peers.get(from);
    const generation = kept?.get(g);
    if (!kept || !generation) return;
    wipeGeneration(generation);
    kept.delete(g);
    if (!kept.size) this.peers.delete(from);
    this.held--;
  }

  /** Конец сеанса: затереть всё и ничего больше не принимать. */
  wipe(): void {
    this.closed = true;
    for (const generation of this.mine.values()) wipeGeneration(generation);
    for (const kept of this.peers.values())
      for (const generation of kept.values()) wipeGeneration(generation);
    this.mine.clear();
    this.peers.clear();
    this.held = 0;
  }

  /** Сколько секретов живо — метрикам и тестам. */
  counts(): { own: number; peers: number } {
    return { own: this.mine.size, peers: this.held };
  }

  private refuse(generation: Generation, why: string): never {
    wipeGeneration(generation);
    throw new Error(why);
  }
}
