/**
 * Секрет ссылки во фрагменте адреса: `#invite=…&k=<22 знака>` и, для поколения не 0, `&kg=<1…255>` (Р-192).
 *
 * Фрагмент — пары `имя=значение` через `&`, и читаются они как записаны: `URLSearchParams` раскодировал бы проценты и
 * молча взял бы первое из повторов, а запись у секрета одна — иначе двое прочли бы одну ссылку по-разному. Отступление
 * от записи — не ошибка: секрета нет, и человек входит, как вошедший по коду.
 *
 * Правило то же, что у модуля ключей (`e2ee/csk1/link.ts`); своё оно потому, что продукт из `e2ee/` не импортирует.
 * Согласие двух держит тест.
 */

/** Секрет ссылки, как он записан в адресе: `k` — 22 знака, `kg` — десятичное 1…255 или `null` (поколение 0). */
export interface LinkFragment {
  k: string;
  kg: string | null;
}

/** 16 байт: у последнего знака четыре лишних бита, и они — нули. */
const SECRET = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const GENERATION = /^(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/;

/** Новый секрет — для ссылки новой встречи: 16 случайных байт, поколение 0. */
export function freshLinkSecret(): LinkFragment {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const k = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-');
  return { k: k.replaceAll('/', '_').replace(/=+$/, ''), kg: null };
}

/** `hash` — фрагмент с решёткой или без. `null` — секрета нет: человек входит, как вошедший по коду. */
export function linkFragment(hash: string): LinkFragment | null {
  const pairs = hash
    .replace(/^#/, '')
    .split('&')
    .map((pair) => {
      const [name, ...value] = pair.split('=');
      return { name, value: value.join('=') };
    });
  const values = (wanted: string) => pairs.filter(({ name }) => name === wanted).map(({ value }) => value);
  const [k, ...again] = values('k');
  const [kg = null, ...others] = values('kg');
  if (k === undefined || again.length || others.length || !SECRET.test(k)) return null;
  return kg === null || GENERATION.test(kg) ? { k, kg } : null;
}
