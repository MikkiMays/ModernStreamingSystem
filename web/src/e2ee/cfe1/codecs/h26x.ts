import { concat, own as copy, type Bytes } from '../bytes';
import type { CodecLayout, Layout } from '../layout';

/**
 * Общее для H.264 и H.265: Annex B, чтение полей поверх байтов эмуляции и экранирование единицы (§5.2).
 *
 * Из раскладки выходит один NAL слайса: `00 00 00 01 ‖ head ‖ escape(единица) ‖ 80`. Всё, что в исходном кадре стояло
 * после `head` — вместе с остальными слайсами и их стартовыми кодами, — лежит в единице одним куском. Что ставится
 * перед слайсом, решает кадр целиком (`frame.ts`): это не то, что стояло в самом кадре, а наборы из `psets`.
 */

const START_CODE = new Uint8Array([0, 0, 0, 1]);
/** Последний байт NAL не должен быть нулём: нули в его конце движки срезают. */
const TERMINATOR = 0x80;
/** Стартовых кодов в кадре, считая те, за которыми пустой NAL: разбор идёт до проверки ключа, и цена его ограничена. */
const MAX_START_CODES = 4096;
/** Поля до номера PPS вместе с заголовком и байтами эмуляции занимают не больше сорока байт. */
const HEAD_WINDOW = 64;

/** Склеить NAL, поставив перед каждым стартовый код в четыре байта. */
export const joinNals = (nals: readonly Uint8Array[]): Bytes =>
  concat(nals.flatMap((nal) => [START_CODE, nal]));

/** Читает биты прямо из NAL, пропуская `03` эмуляции, и помнит, сколько сырых байт понадобилось. */
export class RbspReader {
  private readonly data: Uint8Array;
  private next: number;
  private zeros = 0;
  private current = 0;
  private left = 0;

  constructor(data: Uint8Array, start: number) {
    this.data = data;
    this.next = start;
  }

  /** Сколько сырых байт от начала NAL покрывает всё прочитанное. */
  get covered(): number {
    return this.next;
  }

  bit(): number | null {
    if (this.left === 0) {
      if (this.zeros >= 2 && this.data[this.next] === 3) {
        this.next++;
        this.zeros = 0;
      }
      if (this.next >= this.data.length) return null;
      this.current = this.data[this.next++]!;
      this.zeros = this.current === 0 ? this.zeros + 1 : 0;
      this.left = 8;
    }
    this.left--;
    return (this.current >> this.left) & 1;
  }

  /** `false` — столько бит нет. */
  skip(count: number): boolean {
    for (; count > 0; count--) if (this.bit() === null) return false;
    return true;
  }

  /** Беззнаковый код Голомба: `n` нулей, единица, `n` бит. `null` — оборван или длиннее 32 бит. */
  ue(): number | null {
    let zeros = 0;
    for (;;) {
      const bit = this.bit();
      if (bit === null) return null;
      if (bit === 1) break;
      if (++zeros > 31) return null;
    }
    let value = 1;
    for (; zeros > 0; zeros--) {
      const bit = this.bit();
      if (bit === null) return null;
      value = value * 2 + bit;
    }
    return value - 1;
  }
}

/** Начало следующего NAL (первый байт после `00 00 01`), считая с `from`; −1 — больше нет. */
function nextNal(data: Uint8Array, from: number): number {
  for (let i = from; i + 2 < data.length; i++) {
    if (data[i + 2]! > 1) i += 2;
    else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) return i + 3;
  }
  return -1;
}

/**
 * Начала всех NAL кадра — места сразу за стартовыми кодами. Код сверх предела счёт останавливает (`whole: false`):
 * дальше кадр не читается вовсе.
 */
function nalStarts(frame: Uint8Array): { starts: number[]; whole: boolean } {
  const starts: number[] = [];
  for (let at = nextNal(frame, 0); at >= 0; at = nextNal(frame, at)) {
    if (starts.length === MAX_START_CODES) return { starts, whole: false };
    starts.push(at);
  }
  return { starts, whole: true };
}

/** То же для строгого разбора (§5.2): `null` — кодов нет, их больше предела или до первого стоят не только нули. */
function strictStarts(frame: Uint8Array): number[] | null {
  const { starts, whole } = nalStarts(frame);
  if (!whole || starts.length === 0) return null;
  for (let i = 0; i < starts[0]! - 3; i++) if (frame[i] !== 0) return null;
  return starts;
}

/** Сколько нулей стоит в конце `data`, но не больше двух: столько помнит правило экранирования. */
function trailingZeros(data: Uint8Array): number {
  let zeros = 0;
  while (zeros < 2 && zeros < data.length && data[data.length - 1 - zeros] === 0) zeros++;
  return zeros;
}

/** `00 00 0x` (x ≤ 3) → `00 00 03 0x`. `zeros` — нули, стоящие перед `data`. В конец дописывает `80`. */
export function escapeRbsp(data: Uint8Array, zeros: number): Bytes {
  let extra = 0;
  let run = zeros;
  for (const byte of data) {
    if (run >= 2 && byte <= 3) {
      extra++;
      run = 0;
    }
    run = byte === 0 ? run + 1 : 0;
  }
  const out = new Uint8Array(data.length + extra + 1);
  if (extra === 0) out.set(data);
  else {
    let at = 0;
    run = zeros;
    for (const byte of data) {
      if (run >= 2 && byte <= 3) {
        out[at++] = 3;
        run = 0;
      }
      out[at++] = byte;
      run = byte === 0 ? run + 1 : 0;
    }
  }
  out[out.length - 1] = TERMINATOR;
  return out;
}

/** Обратное к {@link escapeRbsp}; `null` — нет завершающего `80` или после двух нулей стоит байт меньше `03`. */
export function unescapeRbsp(data: Uint8Array, zeros: number): Bytes | null {
  if (data.length === 0 || data[data.length - 1] !== TERMINATOR) return null;
  const end = data.length - 1;
  const out = new Uint8Array(end);
  let at = 0;
  let run = zeros;
  for (let i = 0; i < end; i++) {
    const byte = data[i]!;
    if (run >= 2) {
      if (byte < 3) return null;
      if (byte === 3) {
        run = 0;
        continue;
      }
    }
    out[at++] = byte;
    run = byte === 0 ? run + 1 : 0;
  }
  return out.subarray(0, at);
}

/** Чем H.264 и H.265 отличаются для раскладки. */
export interface NalRules {
  /** Тип NAL — по первому байту его заголовка. */
  type(header: number): number;
  isVcl(type: number): boolean;
  isKey(type: number): boolean;
  isParameterSet(type: number): boolean;
  /** Тип разделителя единицы доступа и его длина. */
  delimiter: number;
  delimiterBytes: number;
  /** Сколько байт слайса открыть, чтобы приёмный движок прочитал своё до расшифровки, и номер PPS в нём. */
  head(slice: Uint8Array): { covered: number; pps: number } | null;
}

/** Раскладка отправителя: `Layout` слайса и то, что стояло в кадре до него. */
export interface NalLayout extends Layout {
  /** Наборы параметров до первого слайса, в порядке кадра (`own` спецификации, §5.3). */
  own: Uint8Array[];
  /** Разделитель единицы доступа — если кадр с него начинался и он не длиннее положенного. */
  delimiter: Uint8Array | null;
  /** Номер PPS из заголовка первого слайса. */
  slicePps: number;
}

export interface NalCodecLayout extends CodecLayout {
  plain(frame: Uint8Array, tail: number): NalLayout | null;
  /** Наборы до первого слайса — и у кадра, который раскладка не разобрала, в том числе без слайса вовсе. */
  own(frame: Uint8Array): Uint8Array[];
}

export function nalLayout(rules: NalRules): NalCodecLayout {
  const typeOf = (nal: Uint8Array) => rules.type(nal[0]!);
  /** Где кончается NAL номер `i`: перед следующим стартовым кодом. Нули в конце — ещё не его. */
  const endOf = (frame: Uint8Array, starts: readonly number[], i: number) =>
    i + 1 < starts.length ? starts[i + 1]! - 3 : frame.length;

  /**
   * Номер первого NAL слайса среди `starts`; −1 — его нет. Пустой NAL (два стартовых кода подряд) пропускается: типа у
   * него нет, а у H.265 нули на месте заголовка читались бы как слайс типа 0.
   */
  const firstSlice = (frame: Uint8Array, starts: readonly number[]) =>
    starts.findIndex((start, i) => {
      if (!rules.isVcl(rules.type(frame[start]!))) return false;
      const end = endOf(frame, starts, i);
      while (start < end && frame[start] === 0) start++;
      return start < end;
    });
  /** Слайс и всё, что в кадре за ним. */
  const sliceOf = (frame: Uint8Array, starts: readonly number[]) => {
    const at = firstSlice(frame, starts);
    return at < 0 ? null : frame.subarray(starts[at]);
  };
  /** Непустые NAL до первого слайса — без стартовых кодов и нулей в конце; нет слайса — все. */
  const before = (frame: Uint8Array, starts: readonly number[]) => {
    const at = firstSlice(frame, starts);
    return (at < 0 ? starts : starts.slice(0, at))
      .map((start, i) => trim(frame.subarray(start, endOf(frame, starts, i))))
      .filter((nal) => nal.length > 0);
  };
  const setsOf = (nals: Uint8Array[]) => nals.filter((nal) => rules.isParameterSet(typeOf(nal)));

  /** Разделитель стоит на проводе открытым и меткой не проверяется, поэтому длиннее положенного он туда не идёт. */
  const isDelimiter = (nal: Uint8Array) =>
    typeOf(nal) === rules.delimiter && nal.length <= rules.delimiterBytes;

  /** Поля читаются только из самого слайса: оборванный не должен дочитываться байтами следующего NAL. */
  const head = (slice: Uint8Array) => {
    const window = slice.subarray(0, HEAD_WINDOW);
    const next = nextNal(window, 0);
    return rules.head(next < 0 ? window : trim(window.subarray(0, next - 3)));
  };

  const slicePart = (open: Uint8Array, rest: Uint8Array) => concat([START_CODE, open, rest]);

  return {
    plain(frame) {
      const starts = strictStarts(frame);
      if (!starts) return null;
      const slice = sliceOf(frame, starts);
      const fields = slice && head(slice);
      if (!fields) return null;
      const open = copy(slice.subarray(0, fields.covered));
      const nals = before(frame, starts);
      const first = nals[0];
      return {
        aad: open,
        body: slice.subarray(fields.covered),
        key: rules.isKey(typeOf(slice)),
        own: setsOf(nals),
        delimiter: first && isDelimiter(first) ? first : null,
        slicePps: fields.pps,
        join: (unit) => slicePart(open, escapeRbsp(unit, trailingZeros(open))),
      };
    },
    // О том, что стояло на проводе до слайса, приёмнику не говорится ничего: это копии для сервера и сборщика кадра, и
    // менять их сервер волен (§6.6).
    sealed(frame, tail) {
      const starts = strictStarts(frame);
      const slice = starts && sliceOf(frame, starts);
      const fields = slice && head(slice);
      if (!fields) return null;
      const open = copy(slice.subarray(0, fields.covered));
      const body = unescapeRbsp(slice.subarray(fields.covered), trailingZeros(open));
      if (!body || body.length < tail) return null;
      return {
        aad: open,
        body,
        key: rules.isKey(typeOf(slice)),
        join: (rest) => slicePart(open, rest),
      };
    },
    key(frame) {
      const slice = sliceOf(frame, nalStarts(frame).starts);
      return slice !== null && rules.isKey(typeOf(slice));
    },
    own(frame) {
      const starts = strictStarts(frame);
      return starts ? setsOf(before(frame, starts)) : [];
    },
  };
}

function trim(nal: Uint8Array): Uint8Array {
  let end = nal.length;
  while (end > 0 && nal[end - 1] === 0) end--;
  return nal.subarray(0, end);
}
