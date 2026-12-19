import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropKey, enter, guestKey, heldKey, keySlot, look, passFromHash } from './guest-api';

/*
  Дверь гостя (шаг 4б, волна 2) со стороны страницы `/g#<пропуск>`: пропуск живёт во фрагменте адреса и уходит
  службе только телом запроса — не путём и не заголовком (адрес попадает в журналы шлюза, фрагмент — нет). Ключ
  гостя — 32 случайных байта устройства (`crypto.getRandomValues`, Ruling 22 проверки задачи 10): служба хранит его
  хэш как `key_hash`, и только этот ключ потом пускает по забранному пропуску. Поэтому он не выводится из пропуска
  и не берётся из `Math.random`, заводится до первого входа и лежит в `localStorage` под именем из хэша пропуска.
*/
const PASS = 'AbCdEfGhIjKlMnOpQrStUv';
const OTHER = 'ZyXwVuTsRqPoNmLkJiHgFe';
/** Память страницы общая на файл: у каждого случая ключа — свой пропуск. */
const THIRD = 'ThIrDpAsStHiRdPaSs_-12';
const FOURTH = 'FoUrThPaSsFoUrThPaSs34';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sent: { url: string; init: RequestInit }[] = [];
const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
  sent.push({ url: String(url), init });
  return json({ inviter: 'Иван', title: 'ДОТА', claimed: false });
});

/** Имя записи ключа: `cord.guest.` и первые 8 знаков SHA-256 пропуска (hex). */
async function slotOf(pass: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pass)));
  return 'cord.guest.' + [...digest.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

beforeEach(() => {
  sent.length = 0;
  localStorage.clear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('пропуск из адреса', () => {
  it('фрагмент — 22 знака base64url; иначе пропуска нет', () => {
    expect(passFromHash(`#${PASS}`)).toBe(PASS);
    expect(passFromHash('')).toBeNull();
    expect(passFromHash('#')).toBeNull();
    expect(passFromHash(`#${PASS.slice(1)}`)).toBeNull();
    expect(passFromHash(`#${PASS}x`)).toBeNull();
    expect(passFromHash('#cord-prefs=eyJ9')).toBeNull();
    expect(passFromHash('#AbCdEfGhIjKlMnOpQrSt/=')).toBeNull();
  });
});

describe('запросы гостя', () => {
  it('look: пропуск — только в теле POST, в адресе его нет; ключа нет — поля нет', async () => {
    expect(await look(PASS)).toEqual({ inviter: 'Иван', title: 'ДОТА', claimed: false });
    const [request] = sent;
    expect(request!.url).toBe('/api/v1/telegram/passes/look');
    expect(request!.init.method).toBe('POST');
    expect(JSON.parse(String(request!.init.body))).toEqual({ pass: PASS });
    const headers = JSON.stringify(request!.init.headers);
    expect(headers).not.toContain(PASS);
    expect(headers).not.toContain('Authorization');
  });

  it('look с ключом устройства — ключ тоже в теле', async () => {
    const key = 'k'.repeat(43);
    await look(PASS, key);
    expect(JSON.parse(String(sent[0]!.init.body))).toEqual({ pass: PASS, key });
  });

  it('enter: пропуск, имя, ключ и `leave` — телом; адрес без пропуска', async () => {
    const key = 'k'.repeat(43);
    await enter(PASS, 'Ольга', key);
    await enter(PASS, 'Ольга', key, '11111111-2222-3333-4444-555555555555');
    expect(sent.map((request) => request.url)).toEqual([
      '/api/v1/telegram/passes/enter',
      '/api/v1/telegram/passes/enter',
    ]);
    expect(JSON.parse(String(sent[0]!.init.body))).toEqual({ pass: PASS, name: 'Ольга', key });
    expect(JSON.parse(String(sent[1]!.init.body))).toEqual({
      pass: PASS,
      name: 'Ольга',
      key,
      leave: '11111111-2222-3333-4444-555555555555',
    });
  });
});

describe('ключ гостя', () => {
  it('32 байта из crypto.getRandomValues: ключ — их base64url (43 знака); Math.random не зовётся', async () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, index) => (index * 37 + 11) & 0xff);
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array: ArrayBufferView) => {
      (array as Uint8Array).set(bytes);
      return array;
    });
    const math = vi.spyOn(Math, 'random');
    const key = await guestKey(PASS);
    expect(random).toHaveBeenCalledOnce();
    const asked = random.mock.calls[0]![0] as unknown as Uint8Array;
    expect(asked).toBeInstanceOf(Uint8Array);
    expect(asked.length).toBe(32);
    expect(key).toBe(base64url(bytes));
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(math).not.toHaveBeenCalled();
  });

  it('не выводится из пропуска: у одного пропуска на двух устройствах ключи разные', async () => {
    const first = await guestKey(PASS);
    localStorage.clear();
    // Новое «устройство»: ни записи, ни памяти страницы — память модуля сбрасывает новый импорт.
    vi.resetModules();
    const fresh = await import('./guest-api');
    const second = await fresh.guestKey(PASS);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
  });

  it('заводится один раз и лежит в localStorage `cord.guest.<8 знаков SHA-256 пропуска>`', async () => {
    expect(await heldKey(THIRD)).toBeUndefined();
    const key = await guestKey(THIRD);
    const slot = await slotOf(THIRD);
    expect(await keySlot(THIRD)).toBe(slot);
    expect(slot).toMatch(/^cord\.guest\.[0-9a-f]{8}$/);
    expect(localStorage.getItem(slot)).toBe(key);
    expect(await guestKey(THIRD)).toBe(key);
    expect(await heldKey(THIRD)).toBe(key);
    // У другого пропуска — свой ключ.
    expect(await guestKey(FOURTH)).not.toBe(key);
  });

  it('два вызова внахлёст — один ключ: одно обещание на пропуск', async () => {
    const pass = 'OvErLaPoVeRlApOvErLa12';
    const random = vi.spyOn(crypto, 'getRandomValues');
    const [first, second, third] = await Promise.all([guestKey(pass), guestKey(pass), guestKey(pass)]);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(random).toHaveBeenCalledOnce();
    expect(localStorage.getItem(await slotOf(pass))).toBe(first);
    // И после того, как обещание исполнилось, — тот же ключ.
    expect(await guestKey(pass)).toBe(first);
  });

  it('dropKey стирает ключ пропуска из хранилища и памяти; чужие ключи не трогает', async () => {
    const pass = 'DrOpKeYdRoPkEyDrOpKe56';
    const key = await guestKey(pass);
    const slot = await slotOf(pass);
    const neighbour = 'NeIgHbOuRnEiGhBoUrNe78';
    const other = await guestKey(neighbour);
    expect(localStorage.getItem(slot)).toBe(key);
    await dropKey(pass);
    expect(localStorage.getItem(slot)).toBeNull();
    expect(await heldKey(pass)).toBeUndefined();
    expect(await heldKey(neighbour)).toBe(other);
    expect(localStorage.getItem(await slotOf(neighbour))).toBe(other);
    // Пропуск, ключ которого стёрт, — новый ключ.
    expect(await guestKey(pass)).not.toBe(key);
  });

  it('ключ из прошлого визита — тот же (запись в localStorage)', async () => {
    const slot = await slotOf(OTHER);
    const saved = 'S'.repeat(43);
    localStorage.setItem(slot, saved);
    expect(await heldKey(OTHER)).toBe(saved);
    expect(await guestKey(OTHER)).toBe(saved);
  });

  it('хранилище недоступно — ключ живёт в памяти страницы и не меняется', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    const pass = 'MeMoRyMeMoRyMeMoRyMeMo';
    const key = await guestKey(pass);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await guestKey(pass)).toBe(key);
    expect(await heldKey(pass)).toBe(key);
  });
});
