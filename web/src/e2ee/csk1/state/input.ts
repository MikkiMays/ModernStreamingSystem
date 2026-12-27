import { FRESH_REQUEST, VIAS_MAX } from './constants';
import type { Input } from './types';

/**
 * Вход похож на договор: виды полей на месте, числа — числа. Смысл (знакома ли строка, свежо ли поколение) здесь не
 * проверяется.
 *
 * Разбор недоверенного — дело оболочки, но исключение в модуле состояния остановило бы шифрование встречи, поэтому
 * негодный вход отбрасывается, а не бросает.
 */
export function wellFormed(input: Input): boolean {
  switch (input.type) {
    case 'tick':
    case 'armed':
    case 'gap':
    case 'fault':
      return true;
    case 'snapshot':
      return (
        whole(input.seq) &&
        typeof input.telegram === 'boolean' &&
        every(input.rows, (row) => typeof row.member === 'string' && typeof row.inside === 'boolean')
      );
    case 'card': {
      const { card } = input;
      return (
        typeof card === 'object' &&
        card !== null &&
        text(card.member, card.helloId, card.hid, card.name) &&
        typeof card.linked === 'boolean'
      );
    }
    case 'cards':
      return whole(input.request) && typeof input.ok === 'boolean';
    case 'approve':
      return text(input.member);
    case 'held':
      return text(input.from) && whole(input.id);
    case 'key':
      return (
        text(input.from, input.helloId, input.hash) &&
        // Наибольшее число — просьба «начните свежее» (§9.1), а не поколение.
        u32(input.g) &&
        input.g !== FRESH_REQUEST &&
        u32(input.run) &&
        every(input.list, (hid) => typeof hid === 'string') &&
        (input.box === 'opened' || input.box === 'failed' || input.box === 'absent')
      );
    case 'need':
      return (
        text(input.from) &&
        u32(input.haveList) &&
        u32(input.haveKey) &&
        every(input.vias, (via) => typeof via.member === 'string' && u32(via.g)) &&
        input.vias.length <= VIAS_MAX
      );
    case 'ahead':
      return text(input.from) && u32(input.g);
    case 'posted':
      return (
        whole(input.id) && (input.result === 'ok' || input.result === 'rate' || input.result === 'rejected')
      );
    case 'socket':
      return typeof input.connected === 'boolean';
    case 'worker':
      return workerEvent(input.event);
    default:
      return false;
  }
}

function workerEvent(event: Extract<Input, { type: 'worker' }>['event']): boolean {
  switch (event?.kind) {
    case 'started':
      return true;
    case 'counter':
      return u32(event.g);
    case 'no-key':
      return text(event.from) && u32(event.kid) && event.kid <= 0xff;
    case 'first-open':
      return text(event.from) && u32(event.g) && Number.isFinite(event.openedAt);
    case 'exhausted':
      return text(event.from) && u32(event.g);
    default:
      return false;
  }
}

const text = (...values: unknown[]) => values.every((value) => typeof value === 'string');
const whole = (value: unknown) => Number.isSafeInteger(value);
const u32 = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= FRESH_REQUEST;

/** Развёрнутый массив пропусков не имеет: `every` их обошёл бы молча, а дальше по модулю они — `undefined`. */
function every<T>(items: T[], good: (item: NonNullable<T>) => boolean): boolean {
  return (
    Array.isArray(items) &&
    [...items].every((item) => item !== null && typeof item !== 'undefined' && good(item))
  );
}
