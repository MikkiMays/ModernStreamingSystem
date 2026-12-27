// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import { linkFragment } from './link-fragment';
import type { Expectation } from './meeting-mode';

const KEY = 'cord:e2ee:rooms:v1';
const K = 'TGluay1zZWNyZXQtay0xNg';
const K2 = 'QUFBQUFBQUFBQUFBQUFBQQ';
const DAY = 24 * 60 * 60 * 1000;
const ORIGIN = 'https://cord.test';
const room = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const [ROOM, OTHER] = [room(1), room(2)];
const invite = (id = ROOM) => `${ORIGIN}/join/${id}#invite=${'a'.repeat(43)}`;

/** Хранилище устройства: одно на все «страницы» теста. Сломанное бросает, как у запрета сайта и переполнения. */
class Disk {
  readonly items = new Map<string, string>();
  broken: 'read' | 'write' | 'both' | null = null;
  getItem(key: string) {
    if (this.broken === 'read' || this.broken === 'both') throw new DOMException('denied', 'SecurityError');
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.broken === 'write' || this.broken === 'both')
      throw new DOMException('full', 'QuotaExceededError');
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

let disk: Disk;
/** Новая загрузка страницы: память прежней пропала, хранилище устройства — то же. */
const page = () => {
  vi.resetModules();
  return import('./meeting-mode');
};
const admission = (e2ee?: unknown, roomId = ROOM) =>
  ({ roomId, snapshot: e2ee === undefined ? {} : { e2ee } }) as unknown as Admission;
const stored = () => disk.items.get(KEY) ?? '';
/** Дорога, которая не знает ничего, и создание шифрованной встречи. */
const NOTHING: Expectation = { room: null, encrypted: null };
const CREATED: Expectation = { room: null, encrypted: 'created' };

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2027, 0, 10) });
  disk = new Disk();
  vi.stubGlobal('localStorage', disk);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('память режима встречи', () => {
  it('шифрованная помнится и после перезагрузки — с секретом своей ссылки', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: '3' });
    first.rememberMode(ROOM, 1);
    const second = await page();
    expect(second.rememberedMode(ROOM)).toBe(1);
    expect(second.secretFor(ROOM)).toEqual({ k: K, kg: '3' });
    expect(second.rememberedMode(OTHER)).toBeNull();
    expect(second.secretFor(OTHER)).toBeNull();
  });

  it('вошли по коду — режим помнится, секрета нет', async () => {
    (await page()).rememberMode(ROOM, 1);
    const later = await page();
    expect(later.rememberedMode(ROOM)).toBe(1);
    expect(later.secretFor(ROOM)).toBeNull();
  });

  it('вход без ссылки прежнего секрета не стирает, новая ссылка — заменяет', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    first.rememberMode(ROOM, 1);
    const second = await page();
    second.rememberMode(ROOM, 1);
    expect(second.secretFor(ROOM)).toEqual({ k: K, kg: null });
    const third = await page();
    third.noteLinkSecret(ROOM, { k: K2, kg: '2' });
    expect(third.secretFor(ROOM)).toEqual({ k: K2, kg: '2' });
    third.rememberMode(ROOM, 1);
    expect((await page()).secretFor(ROOM)).toEqual({ k: K2, kg: '2' });
  });

  it('секрет ссылки, пока режим не назван, живёт только в памяти страницы', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    expect(first.secretFor(ROOM)).toEqual({ k: K, kg: null });
    expect(first.modeRefusal(admission(), NOTHING)).toBe('link');
    // Запомнена другая встреча — секрет этой вместе с ней в хранилище не уходит.
    first.rememberMode(OTHER, 1);
    expect([...disk.items.values()].join()).not.toContain(K);
    expect((await page()).secretFor(ROOM)).toBeNull();
  });

  it('открытая встреча не запоминается, что бы ни пришло вместо режима', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    for (const wrong of [0, -1, Number.NaN, 1.5, null, undefined, '1'] as unknown as number[])
      it.rememberMode(ROOM, wrong);
    expect(disk.items.size).toBe(0);
    expect(it.rememberedMode(ROOM)).toBeNull();
  });

  it('срок — 90 дней с последнего входа; чтение стирает просроченное с устройства', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    first.rememberMode(ROOM, 1);
    first.rememberMode(OTHER, 1);
    vi.advanceTimersByTime(60 * DAY);
    (await page()).rememberMode(OTHER, 1);
    vi.advanceTimersByTime(30 * DAY - 1);
    expect((await page()).rememberedMode(ROOM)).toBe(1);
    vi.advanceTimersByTime(1);
    const late = await page();
    expect(late.rememberedMode(OTHER)).toBe(1);
    expect(stored()).not.toContain(ROOM);
    expect(stored()).not.toContain(K);
    expect(stored()).toContain(OTHER);
    expect(late.rememberedMode(ROOM)).toBeNull();
    // Срок один и для памяти страницы, которую не закрывали.
    expect(first.rememberedMode(ROOM)).toBeNull();
  });

  it('не больше 300 встреч: лишние — самые давние', async () => {
    const all = await page();
    for (let n = 0; n < 305; n++) {
      all.rememberMode(room(n), 1);
      vi.advanceTimersByTime(1000);
    }
    const later = await page();
    expect(later.rememberedMode(room(4))).toBeNull();
    expect(later.rememberedMode(room(5))).toBe(1);
    expect(later.rememberedMode(room(304))).toBe(1);
    expect(Object.keys(JSON.parse(stored()) as object)).toHaveLength(300);
  });

  it('соседняя вкладка записала своё — обе встречи целы', async () => {
    const [first, second] = [await page(), await page()];
    first.rememberMode(ROOM, 1);
    second.rememberMode(OTHER, 1);
    const later = await page();
    expect([later.rememberedMode(ROOM), later.rememberedMode(OTHER)]).toEqual([1, 1]);
  });
});

describe('имя, под которым человек вошёл', () => {
  it('шифрованной встречи — помнит и устройство; возврат имени не набирает и прежнего не стирает', async () => {
    const first = await page();
    expect(first.typedName(ROOM)).toBeNull();
    first.noteName(ROOM, 'Анна');
    expect(first.typedName(ROOM)).toBe('Анна');
    // Режим не назван — на устройство не легло ничего.
    expect(disk.items.size).toBe(0);
    first.rememberMode(ROOM, 1);
    const second = await page();
    expect([second.typedName(ROOM), second.typedName(OTHER)]).toEqual(['Анна', null]);
    second.rememberMode(ROOM, 1);
    expect((await page()).typedName(ROOM)).toBe('Анна');
  });

  it('новый вход: другое имя заменяет прежнее, имя от службы Telegram — стирает', async () => {
    const first = await page();
    first.noteName(ROOM, 'Анна');
    first.rememberMode(ROOM, 1);
    const second = await page();
    second.noteName(ROOM, 'Ника');
    second.rememberMode(ROOM, 1);
    const third = await page();
    expect(third.typedName(ROOM)).toBe('Ника');
    third.noteName(ROOM, null);
    expect(third.typedName(ROOM)).toBeNull();
    third.rememberMode(ROOM, 1);
    expect((await page()).typedName(ROOM)).toBeNull();
  });

  it('чужая запись — не имя', async () => {
    disk.items.set(KEY, JSON.stringify({ [ROOM]: { mode: 1, at: Date.now(), name: 7, code: [] } }));
    const it = await page();
    expect([it.typedName(ROOM), it.rememberedMode(ROOM)]).toEqual([null, 1]);
  });
});

describe('хранилище недоступно или испорчено', () => {
  it.each(['read', 'write', 'both'] as const)('запрет (%s): память до закрытия страницы', async (broken) => {
    disk.broken = broken;
    const it = await page();
    expect(it.rememberedMode(ROOM)).toBeNull();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.rememberMode(ROOM, 1);
    expect(it.rememberedMode(ROOM)).toBe(1);
    expect(it.secretFor(ROOM)).toEqual({ k: K, kg: null });
    expect(it.modeRefusal(admission(undefined, OTHER), NOTHING)).toBeNull();
    expect(it.shareLink(invite(OTHER), OTHER)).toBe(invite(OTHER));
  });

  it('хранилища нет вовсе', async () => {
    vi.stubGlobal('localStorage', undefined);
    const it = await page();
    it.rememberMode(ROOM, 1);
    expect(it.rememberedMode(ROOM)).toBe(1);
    expect(it.modeRefusal(admission(), NOTHING)).toBe('remembered');
  });

  it.each([
    ['не JSON', '{'],
    ['null', 'null'],
    ['число', '5'],
    ['список', '[1]'],
    ['чужие поля', `{"${ROOM}":{"mode":"1","at":"вчера"}}`],
    ['записи — не объекты', `{"${ROOM}":null,"${OTHER}":7}`],
    ['режим не режим', `{"${ROOM}":{"mode":0,"at":${Date.UTC(2027, 0, 9)}}}`],
  ])('чужая запись (%s) — как пустая, и следующая ложится поверх', async (_, text) => {
    disk.items.set(KEY, text);
    const it = await page();
    expect(it.rememberedMode(ROOM)).toBeNull();
    expect(it.secretFor(ROOM)).toBeNull();
    expect(it.modeRefusal(admission(), NOTHING)).toBeNull();
    it.rememberMode(ROOM, 1);
    expect(it.rememberedMode(ROOM)).toBe(1);
    expect((await page()).rememberedMode(ROOM)).toBe(1);
  });

  it('одна испорченная запись не отнимает остальных, испорченный секрет — не секрет', async () => {
    const at = Date.now();
    const record = {
      [ROOM]: { mode: 1, link: `k=${K.slice(1)}`, at },
      [OTHER]: { mode: 1, link: 5, at },
      x: 1,
    };
    disk.items.set(KEY, JSON.stringify(record));
    const it = await page();
    expect([it.rememberedMode(ROOM), it.rememberedMode(OTHER)]).toEqual([1, 1]);
    expect([it.secretFor(ROOM), it.secretFor(OTHER)]).toEqual([null, null]);
  });
});

describe('вправе ли устройство войти', () => {
  it('режим назван — вправе, чего бы человек ни ждал', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.rememberMode(ROOM, 1);
    for (const expected of [CREATED, NOTHING, it.towards(ROOM)])
      expect(it.modeRefusal(admission(1), expected)).toBeNull();
  });

  it('открытая встреча, о которой ничего не известно, — вправе', async () => {
    const it = await page();
    for (const e2ee of [undefined, null, 0, '1']) expect(it.modeRefusal(admission(e2ee), NOTHING)).toBeNull();
  });

  it('режим не назван: просили шифрованную, пришли по ссылке с секретом, встреча запомнена — отказ', async () => {
    const first = await page();
    expect(first.modeRefusal(admission(), CREATED)).toBe('created');
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    expect(first.modeRefusal(admission(), CREATED)).toBe('created');
    expect(first.modeRefusal(admission(), NOTHING)).toBe('link');
    first.rememberMode(ROOM, 1);
    expect(first.modeRefusal(admission(), NOTHING)).toBe('link');
    const second = await page();
    for (const e2ee of [undefined, null, 0, '1'])
      expect(second.modeRefusal(admission(e2ee), NOTHING)).toBe('remembered');
    expect(second.modeRefusal(admission(undefined, OTHER), NOTHING)).toBeNull();
  });

  it('просили другую встречу — отказ, шифрована открытая или нет; свою — по прежним правилам', async () => {
    const it = await page();
    for (const e2ee of [undefined, 1]) {
      expect(it.modeRefusal(admission(e2ee, OTHER), it.towards(ROOM))).toBe('room');
      expect(it.modeRefusal(admission(e2ee), it.towards(ROOM))).toBeNull();
    }
  });

  it('обязана быть шифрованной — и без номера: так велит дорога, даже если устройство о встрече не знает', async () => {
    const it = await page();
    for (const encrypted of ['link', 'remembered', 'created'] as const) {
      expect(it.modeRefusal(admission(), { room: null, encrypted })).toBe(encrypted);
      expect(it.modeRefusal(admission(1), { room: null, encrypted })).toBeNull();
    }
  });

  it('чего ждать, входя в эту встречу: знает ссылка, устройство или сама страница', async () => {
    const first = await page();
    expect(first.towards(ROOM)).toEqual({ room: ROOM, encrypted: null });
    expect(first.towards(ROOM, true)).toEqual({ room: ROOM, encrypted: 'remembered' });
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    expect(first.towards(ROOM, true)).toEqual({ room: ROOM, encrypted: 'link' });
    first.rememberMode(ROOM, 1);
    expect((await page()).towards(ROOM)).toEqual({ room: ROOM, encrypted: 'remembered' });
  });

  it('код ведёт туда, где под ним уже были: набранный важнее названного сервером, и позже его не подменить', async () => {
    const first = await page();
    first.rememberMode(ROOM, 1, { typed: '111222333', told: '999888777' });
    first.rememberMode(OTHER, 1, { told: '444555666' });
    // Возврат кода не набирает, а сервер назвал другой.
    first.rememberMode(ROOM, 1, { told: '000000000' });
    const later = await page();
    expect(later.towardsCode('111222333')).toEqual({ room: ROOM, encrypted: 'remembered' });
    expect(later.towardsCode('444555666')).toEqual({ room: OTHER, encrypted: 'remembered' });
    for (const unknown of ['999888777', '000000000']) expect(later.towardsCode(unknown)).toEqual(NOTHING);
    vi.advanceTimersByTime(90 * DAY);
    expect((await page()).towardsCode('111222333')).toEqual(NOTHING);
  });

  it('сам вопрос ничего не запоминает и не стирает', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    first.rememberMode(ROOM, 1);
    const before = stored();
    vi.advanceTimersByTime(91 * DAY);
    const later = await page();
    expect(later.modeRefusal(admission(1), NOTHING)).toBeNull();
    expect(later.modeRefusal(admission(undefined, OTHER), NOTHING)).toBeNull();
    expect(later.modeRefusal(admission(), NOTHING)).toBeNull();
    expect([later.towards(ROOM).encrypted, later.towardsCode('1').room]).toEqual([null, null]);
    expect(stored()).toBe(before);
  });
});

describe('ссылка для показа и буфера', () => {
  it('к приглашению дописан секрет этой встречи; поколение 0 не пишется', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.noteLinkSecret(OTHER, { k: K2, kg: '4' });
    it.rememberMode(ROOM, 1);
    it.rememberMode(OTHER, 1);
    expect(it.shareLink(invite(), ROOM)).toBe(`${invite()}&k=${K}`);
    expect(it.shareLink(invite(OTHER), OTHER)).toBe(`${invite(OTHER)}&k=${K2}&kg=4`);
    expect((await page()).shareLink(invite(), ROOM)).toBe(`${invite()}&k=${K}`);
  });

  it('как есть: нет ссылки, ссылка-код, секрет уже в ней, встреча без секрета', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.rememberMode(ROOM, 1);
    it.rememberMode(OTHER, 1);
    expect(it.shareLink(null, ROOM)).toBeNull();
    for (const url of [
      `${ORIGIN}/join/123456789`,
      `${ORIGIN}/room/${ROOM}`,
      `${invite()}&k=${K2}`,
      `${invite()}&kg=1&k=${K2}`,
      '',
    ])
      expect(it.shareLink(url, ROOM), url).toBe(url);
    expect(it.shareLink(invite(OTHER), OTHER)).toBe(invite(OTHER));
  });

  it('дописанное читается обратно тем же разбором', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: '200' });
    expect(linkFragment(new URL(it.shareLink(invite(), ROOM)!).hash)).toEqual({ k: K, kg: '200' });
  });
});
