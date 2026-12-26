import { ascending, type Bytes, concat, Reader, u32, u8 } from './bytes';
import {
  GENERATION_MAX,
  generationNumber,
  hasPrefix,
  isGeneration,
  MEMBER_BYTES,
  prefix,
  sized,
} from './derive';

/**
 * Запрос `need` — «выдайте мне текущий ключ» (`csk1-wire.md`, §9.1).
 *
 * Не подписан и ничего не доказывает: ответ на него — пакет, запечатанный просящему, и выдаётся он только тому, кто
 * уже среди получателей. Когда просить и кому отвечать (§9.2, §9.3) — дело состояния встречи.
 */

const TYPE_NEED = 0x20;
const ASKS_MAX = 64;
const VIAS_MAX = 4;

/** `haveKey` со смыслом «начни свежее поколение»: прежний ключ на приёме отключён (§9.1, §12). */
export const FRESH = 0xffffffff;

export interface Need {
  room: Bytes;
  /** Строка просящего. */
  member: Bytes;
  /** «У меня от `sender` список поколения `haveList` и секрет поколения `haveKey`»; ноль — ничего нет. */
  asks: { sender: Bytes; haveList: number; haveKey: number }[];
  /** Подсказка тому, кто мне ещё не выдавал: «меня числит `voucher` на поколении `g`». */
  vias: { voucher: Bytes; g: number }[];
  bytes: Bytes;
}

/** Записи — по возрастанию `sender`, подсказки — по возрастанию `voucher`, без повторов: иначе `RangeError`. */
export function buildNeed(room: Bytes, member: Bytes, asks: Need['asks'], vias: Need['vias']): Need {
  if (asks.length < 1 || asks.length > ASKS_MAX) throw new RangeError('csk1: need must have 1 to 64 entries');
  if (vias.length > VIAS_MAX) throw new RangeError('csk1: need must have at most 4 hints');
  if (!ascending(asks.map(({ sender }) => sender)) || !ascending(vias.map(({ voucher }) => voucher)))
    throw new RangeError('csk1: need must be sorted and unique');
  if (asks.some(({ haveList }) => haveList > GENERATION_MAX))
    throw new RangeError('csk1: haveList must be at most 0xFFFFFFFE');
  const bytes = concat(
    prefix(TYPE_NEED, room),
    sized(member, MEMBER_BYTES, 'member'),
    u8(asks.length),
    ...asks.flatMap((ask) => [
      sized(ask.sender, MEMBER_BYTES, 'member'),
      u32(ask.haveList),
      u32(ask.haveKey),
    ]),
    u8(vias.length),
    ...vias.flatMap((via) => [sized(via.voucher, MEMBER_BYTES, 'member'), generationNumber(via.g)]),
  );
  return {
    room: room.slice(),
    member: member.slice(),
    asks: asks.map((ask) => ({ ...ask, sender: ask.sender.slice() })),
    vias: vias.map((via) => ({ ...via, voucher: via.voucher.slice() })),
    bytes,
  };
}

export function parseNeed(bytes: Bytes, room: Bytes): Need | null {
  const whole = bytes.slice();
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_NEED, room)) return null;
  const member = reader.take(MEMBER_BYTES);
  const count = reader.u8();
  if (!member || count === null || count < 1 || count > ASKS_MAX) return null;
  const asks: Need['asks'] = [];
  for (let i = 0; i < count; i++) {
    const [sender, haveList, haveKey] = [reader.take(MEMBER_BYTES), reader.u32(), reader.u32()];
    // `0xFFFFFFFF` — знак поля `haveKey`; у списка такого номера не бывает (§9.1).
    if (!sender || haveList === null || haveList > GENERATION_MAX || haveKey === null) return null;
    asks.push({ sender, haveList, haveKey });
  }
  const viaCount = reader.u8();
  if (viaCount === null || viaCount > VIAS_MAX) return null;
  const vias: Need['vias'] = [];
  for (let i = 0; i < viaCount; i++) {
    const [voucher, g] = [reader.take(MEMBER_BYTES), reader.u32()];
    if (!voucher || !isGeneration(g)) return null;
    vias.push({ voucher, g });
  }
  if (!reader.done) return null;
  if (!ascending(asks.map(({ sender }) => sender)) || !ascending(vias.map(({ voucher }) => voucher)))
    return null;
  return { room: room.slice(), member, asks, vias, bytes: whole };
}
