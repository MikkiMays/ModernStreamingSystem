/**
 * Байты CSK1: сборка, чтение с проверкой границ и текстовые виды (`csk1-wire.md`, §1).
 *
 * Правило всего модуля: чужие байты читают так, что нарушение формата даёт `null`, а не исключение, — сообщение
 * просто отбрасывается, и уронить разбором нечего. Сборку зовёт наш код, поэтому неверный вход там — ошибка
 * программы, `RangeError`. Самих значений в тексте ошибки нет: среди них бывают секреты.
 */

/** Буфер — обычный, не общий между потоками: другой WebCrypto не принимает. */
export type Bytes = Uint8Array<ArrayBuffer>;

function checked(value: number, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError('csk1: number out of range');
  return value;
}

export function u8(value: number): Bytes {
  return Uint8Array.of(checked(value, 0xff));
}

/** Числа протокола беззнаковые, старшим байтом вперёд (§1). */
export function u16(value: number): Bytes {
  checked(value, 0xffff);
  return Uint8Array.of(value >>> 8, value);
}

export function u32(value: number): Bytes {
  checked(value, 0xffffffff);
  return Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value);
}

export function concat(...parts: Bytes[]): Bytes {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/**
 * Метка протокола: ASCII и нулевой байт в конце (§1). Нуль в конце и запрет управляющих знаков внутри делают метки
 * беспрефиксными: «csk1 chat» и «csk1 chat next» расходятся на девятом байте.
 */
export function label(text: string): Bytes {
  if (!/^[\x20-\x7e]+$/.test(text)) throw new RangeError('csk1: label must be printable ASCII');
  return Uint8Array.from({ length: text.length + 1 }, (_, i) => (i < text.length ? text.charCodeAt(i) : 0));
}

/** Равенство за постоянное время: смотрит все байты, где бы ни было первое расхождение. Длина — не секрет. */
export function equal(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
}

/**
 * Порядок всех списков протокола: как байты без знака, начиная с первого (§1); начало меньше целого. Сравнение чисел
 * со знаком, как у `java.util.UUID`, дало бы другой порядок. Не для секретов.
 */
export function compare(a: Bytes, b: Bytes): number {
  const common = Math.min(a.length, b.length);
  for (let i = 0; i < common; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

/** Список протокола в порядке: строго по возрастанию, то есть и без повторов (§1). */
export function ascending(keys: readonly Bytes[]): boolean {
  return keys.every((key, i) => i === 0 || compare(keys[i - 1]!, key) < 0);
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const DIGITS = new Map(Array.from(ALPHABET, (sign, digit) => [sign, digit]));

/** base64url без дополнения. */
export function toBase64Url(bytes: Bytes): string {
  const signs: string[] = [];
  let bits = 0;
  let pending = 0;
  for (const byte of bytes) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      signs.push(ALPHABET[(pending >>> bits) & 63]!);
    }
    pending &= (1 << bits) - 1;
  }
  if (bits > 0) signs.push(ALPHABET[(pending << (6 - bits)) & 63]!);
  return signs.join('');
}

/**
 * Строгий разбор: чужой знак, дополнение `=`, длина `4k + 1` и ненулевые хвостовые биты — `null`. Поэтому у одних и
 * тех же байтов ровно один текстовый вид, и конверт нельзя переписать, не меняя его байтов. Не строка — тоже `null`:
 * значение приходит из JSON, и тип его никто не обещал.
 */
export function fromBase64Url(text: string): Bytes | null {
  if (typeof text !== 'string' || text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let at = 0;
  let bits = 0;
  let pending = 0;
  for (const sign of text) {
    const digit = DIGITS.get(sign);
    if (digit === undefined) return null;
    pending = (pending << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = pending >>> bits;
      pending &= (1 << bits) - 1;
    }
  }
  return pending === 0 ? bytes : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Номер встречи или строки — 16 байт UUID в порядке записи, слева направо (§1, RFC 9562). Только канонический вид в
 * нижнем регистре; иначе, как и не строка, — `null`.
 */
export function uuidToBytes(uuid: string): Bytes | null {
  if (typeof uuid !== 'string' || !UUID.test(uuid)) return null;
  const digits = uuid.replaceAll('-', '');
  return Uint8Array.from({ length: 16 }, (_, i) => Number.parseInt(digits.slice(2 * i, 2 * i + 2), 16));
}

export function bytesToUuid(bytes: Bytes): string {
  if (bytes.length !== 16) throw new RangeError('csk1: uuid must be 16 bytes');
  const digits = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/**
 * Чтение подряд с проверкой границ. Первая неудача портит читателя: дальше любое чтение — `null`, а `done` не
 * наступит. Разбору хватает одной проверки `done` в конце: она ловит и нехватку байтов, и лишние.
 */
export class Reader {
  private readonly bytes: Bytes;
  private at = 0;
  private failed = false;

  constructor(bytes: Bytes) {
    this.bytes = bytes;
  }

  /** Копия, а не вид на общий буфер: чужая правка исходных байтов прочитанного не меняет. */
  take(length: number): Bytes | null {
    if (this.failed || !Number.isInteger(length) || length < 0 || length > this.bytes.length - this.at) {
      this.failed = true;
      return null;
    }
    this.at += length;
    return this.bytes.slice(this.at - length, this.at);
  }

  u8(): number | null {
    return this.number(1);
  }

  u16(): number | null {
    return this.number(2);
  }

  u32(): number | null {
    return this.number(4);
  }

  /** Всё, что осталось; у испорченного читателя — пусто. */
  rest(): Bytes {
    return this.take(this.bytes.length - this.at) ?? new Uint8Array(0);
  }

  get done(): boolean {
    return !this.failed && this.at === this.bytes.length;
  }

  private number(length: number): number | null {
    // Умножение, а не сдвиг: сдвиг вернул бы у старшего бита `u32` отрицательное число.
    return this.take(length)?.reduce((value, byte) => value * 256 + byte, 0) ?? null;
  }
}
