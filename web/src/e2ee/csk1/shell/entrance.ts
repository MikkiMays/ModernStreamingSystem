import { type Bytes, uuidToBytes } from '..';
import type { Member, SnapshotRow } from '../state';
import type { MediaEvent, PostResult, TransportEvent } from './ports';

export type PacketKind = Extract<TransportEvent, { type: 'packet' }>['kind'];
type Answer = { member: Member; card: Bytes }[];

/** Больше карточки не бывает (`csk1-wire.md` §11). */
export const CARD_BYTES_MAX = 418;

const KINDS: readonly unknown[] = ['key', 'need', 'beat', 'ask', 'hist'] satisfies PacketKind[];
const RESULTS: readonly unknown[] = ['ok', 'rate', 'rejected', 'lost'] satisfies PostResult[];

/** Номер строки — канонический UUID, тот же вид, что принимает протокол (`csk1-wire.md` §1). Другого имени нет. */
export const isRow = (name: unknown): name is Member => uuidToBytes(name as string) !== null;

const isKind = (kind: unknown): kind is PacketKind => KINDS.includes(kind);
const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;
/**
 * Своя копия чужих байтов; `null` — не прочесть: буфер уже отдан другому. Берётся до возврата тому, кто их принёс: что
 * станет с его буфером дальше, неважно.
 */
export function ownBytes(bytes: Uint8Array): Bytes | null {
  try {
    return new Uint8Array(bytes);
  } catch {
    return null;
  }
}
const ownCard = (value: unknown) =>
  isBytes(value) && value.length <= CARD_BYTES_MAX ? ownBytes(value) : null;
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
/** Поля того, что пришло; у не-объекта их нет. */
const fields = (value: unknown) => Object(value) as Record<string, unknown>;

/**
 * Вход оболочки: что бы ни назвали ядро, другая строка или адаптер, дальше идёт только то, чей вид известен.
 *
 * Имя строки становится ключом памяти, полем команды ядру и предметом действий модуля, вид пакета — выбором кода.
 * Поэтому проверены они здесь, один раз и до всего остального: негодное отброшено и посчитано, исключения не бывает.
 * Подлинность — не здесь: её проверяют `cards.ts` и `inbox.ts`.
 */
export class Entrance {
  constructor(private readonly count: (metric: string) => void) {}

  /** Событие ядра — своим объектом из одних известных полей. */
  transport(event: TransportEvent): TransportEvent | null {
    const it = fields(event);
    switch (it.type) {
      case 'gap':
        return { type: 'gap' };
      case 'socket':
        if (typeof it.connected !== 'boolean') break;
        return { type: 'socket', connected: it.connected };
      case 'snapshot': {
        const { seq, rows, telegram } = it;
        if (!Number.isSafeInteger(seq) || !Array.isArray(rows) || typeof telegram !== 'boolean') break;
        return { type: 'snapshot', seq: seq as number, rows: this.rows(rows), telegram };
      }
      case 'card': {
        const { member } = it;
        if (!this.row(member)) return null;
        const card = ownCard(it.card);
        if (!card) break;
        return { type: 'card', member, card };
      }
      case 'packet': {
        const { kind, from, data, box } = it;
        if (!isKind(kind)) break;
        if (!this.row(from)) return null;
        if (!isBytes(data) || !(box === null || isBytes(box))) break;
        return { type: 'packet', kind, from, data, box };
      }
    }
    return this.refuse('event_bad');
  }

  /** Событие слоя медиа — так же. */
  media(event: MediaEvent): MediaEvent | null {
    const { type, member, generation, kid, at } = fields(event);
    switch (type) {
      case 'started':
        return { type };
      case 'counter':
        if (!isCount(generation)) break;
        return { type, generation };
      case 'no-key':
        if (!this.row(member)) return null;
        if (!isCount(kid) || kid > 0xff) break;
        return { type, member, kid };
      case 'first-open':
        if (!this.row(member)) return null;
        if (!isCount(generation) || !Number.isFinite(at)) break;
        return { type, member, generation, at: at as number };
      case 'exhausted':
      case 'key-refused':
        if (!this.row(member)) return null;
        if (!isCount(generation)) break;
        return { type, member, generation };
    }
    return this.refuse('event_bad');
  }

  /** Ответ на чтение карточек: только спрошенные строки; `null` — чтение не удалось. */
  cards(answer: unknown, asked: readonly Member[]): Answer | null {
    if (answer === null) return null;
    if (!Array.isArray(answer)) return this.refuse('event_bad');
    const wanted = new Set(asked);
    return answer.flatMap((entry): Answer => {
      const { member, card: bytes } = fields(entry);
      if (!this.row(member)) return [];
      const card = wanted.has(member) ? ownCard(bytes) : null;
      if (card) return [{ member, card }];
      this.count(wanted.has(member) ? 'event_bad' : 'card_unasked');
      return [];
    });
  }

  /** Ответ ядра на команду; незнакомый — всё равно что никакого. */
  result(result: unknown): PostResult {
    if (RESULTS.includes(result)) return result as PostResult;
    this.count('event_bad');
    return 'lost';
  }

  /** Имя строки годно; негодное посчитано. */
  row(name: unknown): name is Member {
    if (isRow(name)) return true;
    this.count('row_bad');
    return false;
  }

  private rows(rows: readonly unknown[]): SnapshotRow[] {
    return rows.flatMap((row): SnapshotRow[] => {
      const { member, inside } = fields(row);
      if (isRow(member) && typeof inside === 'boolean') return [{ member, inside }];
      this.count('row_bad');
      return [];
    });
  }

  private refuse(metric: string): null {
    this.count(metric);
    return null;
  }
}
