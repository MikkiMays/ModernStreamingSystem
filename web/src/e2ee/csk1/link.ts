import { type Bytes, fromBase64Url, toBase64Url } from './bytes';
import { LINK_SECRET_BYTES, sized } from './derive';

/**
 * Секрет ссылки в её адресе: `#…&k=<22 знака>` и, для поколения не 0, `&kg=<число>` (`csk1-wire.md`, §2).
 *
 * Запись у секрета и у поколения одна. Иначе два клиента прочли бы одну ссылку по-разному: один вошёл бы с секретом, а
 * другой — без него. Адрес на части делит вызывающий; сам секрет ни в ошибку, ни в журнал не попадает.
 */

const GEN_MAX = 255;

/**
 * Секрет ссылки из фрагмента адреса (§2): `k` — ровно 22 знака base64url, лишние биты — нули; `kg` — нет либо
 * десятичное 1…255 без ведущих нулей. Иначе `null`: секрета ссылки у клиента нет.
 */
export function readLinkSecret(k: string, kg: string | null): { k: Bytes; gen: number } | null {
  const secret = fromBase64Url(k);
  if (secret?.length !== LINK_SECRET_BYTES) return null;
  if (kg === null) return { k: secret, gen: 0 };
  // `kg=0` не пишется: у нулевого поколения запись одна — без `kg`.
  if (typeof kg !== 'string' || !/^[1-9][0-9]{0,2}$/.test(kg) || Number(kg) > GEN_MAX) return null;
  return { k: secret, gen: Number(kg) };
}

/** Обратная запись; `kg: null` — поколение 0, в ссылку оно не пишется. */
export function writeLinkSecret(k: Bytes, gen: number): { k: string; kg: string | null } {
  if (!Number.isInteger(gen) || gen < 0 || gen > GEN_MAX)
    throw new RangeError('csk1: link generation must be within 0 and 255');
  return { k: toBase64Url(sized(k, LINK_SECRET_BYTES, 'link secret')), kg: gen === 0 ? null : String(gen) };
}
