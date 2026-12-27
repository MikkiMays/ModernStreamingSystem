// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  vi.stubGlobal('location', { origin: ORIGIN });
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

  it('секрет встречи — от первой ссылки: ни вход без ссылки, ни чужая ссылка его не меняют (Р-196)', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    first.rememberMode(ROOM, 1);
    const second = await page();
    second.rememberMode(ROOM, 1);
    expect(second.secretFor(ROOM)).toEqual({ k: K, kg: null });
    // Другая ссылка в ту же встречу: ни на странице, ни на устройстве, ни после входа. Другое поколение — другая.
    for (const foreign of [
      { k: K2, kg: null },
      { k: K, kg: '2' },
    ]) {
      const third = await page();
      third.noteLinkSecret(ROOM, foreign);
      expect(third.secretFor(ROOM)).toEqual({ k: K, kg: null });
      expect(third.towards(ROOM).encrypted).toBe('remembered');
      third.rememberMode(ROOM, 1);
      expect((await page()).secretFor(ROOM)).toEqual({ k: K, kg: null });
    }
    // Та же ссылка — просто она же: и слова отказа те же, что у ссылки.
    const again = await page();
    again.noteLinkSecret(ROOM, { k: K, kg: null });
    expect(again.towards(ROOM).encrypted).toBe('link');
    expect(again.secretFor(ROOM)).toEqual({ k: K, kg: null });
  });

  it('встреча известна без секрета (входили по коду) — ссылка его сама не даёт: берёт человек (Р-199)', async () => {
    (await page()).rememberMode(ROOM, 1);
    const link = { k: K, kg: null };
    const later = await page();
    later.noteLinkSecret(ROOM, link);
    // Не выбрано — нет ни ключам, ни «Пригласить», ни хранилищу; а чего ждать от сервера, ссылка сказала.
    expect(later.secretFor(ROOM)).toBeNull();
    expect(later.shareLink(invite(), ROOM)).toBe(invite());
    expect(later.towards(ROOM).encrypted).toBe('link');
    later.rememberMode(ROOM, 1);
    expect(later.secretFor(ROOM)).toBeNull();
    expect(stored()).not.toContain(K);
    // Выбрано — с этого входа он закреплён, как от первой ссылки.
    later.rememberMode(ROOM, 1, { link });
    expect([later.secretFor(ROOM), (await page()).secretFor(ROOM)]).toEqual([link, link]);
    later.rememberMode(ROOM, 1, { link: { k: K2, kg: null } });
    expect((await page()).secretFor(ROOM)).toEqual(link);
  });

  it('испорченная запись о секрете — не секрет: встреча известна без него', async () => {
    const first = await page();
    first.noteLinkSecret(ROOM, { k: K, kg: null });
    first.rememberMode(ROOM, 1);
    disk.items.set(KEY, stored().replace(K, 'не секрет'));
    const broken = await page();
    broken.noteLinkSecret(ROOM, { k: K2, kg: null });
    expect(broken.secretFor(ROOM)).toBeNull();
    expect(broken.linkAgainst(ROOM, { k: K2, kg: null })).toBe('asks');
  });

  it('пока ссылка ждала на экране входа, соседняя вкладка вошла по коду — секрет ссылки сам не берётся', async () => {
    const waiting = await page();
    waiting.noteLinkSecret(ROOM, { k: K, kg: null });
    expect(waiting.secretFor(ROOM)).toEqual({ k: K, kg: null });
    (await page()).rememberMode(ROOM, 1);
    expect(waiting.secretFor(ROOM)).toBeNull();
    waiting.rememberMode(ROOM, 1);
    expect(stored()).not.toContain(K);
  });

  it('что ссылка меняет: незнакомая встреча и своя ссылка — ничего; у устройства другой секрет; секрета нет', async () => {
    const it = await page();
    const [own, foreign] = [
      { k: K, kg: null },
      { k: K2, kg: null },
    ];
    expect(it.linkAgainst(ROOM, own)).toBeNull();
    // Встречу видела сама страница, а память устройства её не взяла: в ней уже были.
    expect(it.linkAgainst(ROOM, own, true)).toBe('asks');
    it.rememberMode(OTHER, 1);
    expect(it.linkAgainst(OTHER, own)).toBe('asks');
    it.noteLinkSecret(ROOM, own);
    it.rememberMode(ROOM, 1);
    expect(it.linkAgainst(ROOM, own)).toBeNull();
    // Другое поколение того же секрета — другая ссылка.
    for (const other of [foreign, { k: K, kg: '2' }]) expect(it.linkAgainst(ROOM, other)).toBe('other');
  });

  it('отвергнутую ссылку страница забывает', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.dropLinkSecret(ROOM);
    expect([it.secretFor(ROOM), it.towards(ROOM).encrypted]).toEqual([null, null]);
  });

  it('до входа ссылка ничего не закрепляет: открыли одну, передумали, вошли по другой', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K2, kg: null });
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.rememberMode(ROOM, 1);
    expect(it.secretFor(ROOM)).toEqual({ k: K, kg: null });
  });

  it('пока чужая ссылка ждала на экране входа, соседняя вкладка вошла по своей — верен её секрет', async () => {
    const waiting = await page();
    waiting.noteLinkSecret(ROOM, { k: K2, kg: null });
    const neighbour = await page();
    neighbour.noteLinkSecret(ROOM, { k: K, kg: null });
    neighbour.rememberMode(ROOM, 1);
    expect(waiting.secretFor(ROOM)).toEqual({ k: K, kg: null });
    waiting.rememberMode(ROOM, 1);
    expect((await page()).secretFor(ROOM)).toEqual({ k: K, kg: null });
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

  it('вошли по незнакомому коду, а встречу здесь помнят под другим — не та: код у встречи один на всю жизнь', async () => {
    const first = await page();
    first.rememberMode(ROOM, 1, { told: '111222333' });
    const later = await page();
    const expected = later.towardsCode('444555666');
    for (const e2ee of [1, undefined]) expect(later.modeRefusal(admission(e2ee), expected)).toBe('room');
    expect(later.modeRefusal(admission(1, OTHER), expected)).toBeNull();
    // Со ссылкой с секретом — то же, и сама сверка ничего не меняет.
    expect(later.modeRefusal(admission(1), { ...expected, encrypted: 'link' })).toBe('room');
    expect(later.towardsCode('111222333').room).toBe(ROOM);
  });

  it('кода встречи устройство не знает — по коду она не та: ядро называет его каждому, и ждущему у двери', async () => {
    const it = await page();
    it.rememberMode(ROOM, 1);
    expect(it.modeRefusal(admission(1), it.towardsCode('444555666'))).toBe('room');
    expect(it.modeRefusal(admission(1), it.towards(ROOM))).toBeNull();
  });

  it('пока один экран входа ждал с кодом, соседняя вкладка вошла в ту же встречу — вправе и он', async () => {
    const waiting = await page();
    const before = waiting.towardsCode('111222333');
    expect(before.room).toBeNull();
    (await page()).rememberMode(ROOM, 1, { told: '111222333' });
    for (const expected of [before, waiting.towardsCode('111222333')])
      expect(waiting.modeRefusal(admission(1), expected)).toBeNull();
  });

  it('новой не может быть встреча, которую здесь помнят, под каким бы кодом ни помнили', async () => {
    const it = await page();
    for (const encrypted of [null, 'created'] as const) {
      const expected = { ...it.NEW, encrypted };
      expect(it.modeRefusal(admission(1), expected)).toBeNull();
      expect(it.modeRefusal(admission(), expected)).toBe(encrypted);
    }
    it.rememberMode(ROOM, 1, { told: '111222333' });
    it.rememberMode(OTHER, 1);
    for (const room of [ROOM, OTHER])
      for (const e2ee of [1, undefined])
        expect(it.modeRefusal(admission(e2ee, room), { ...it.NEW, encrypted: 'created' })).toBe('room');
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
    for (const code of ['999888777', '000000000'])
      expect(later.towardsCode(code)).toEqual({ ...NOTHING, code });
    vi.advanceTimersByTime(90 * DAY);
    expect((await page()).towardsCode('111222333')).toEqual({ ...NOTHING, code: '111222333' });
  });

  it('код набрали для одной встречи, а сервер назвал его же у другой — ведёт к первой, что бы ни было новее', async () => {
    const first = await page();
    first.rememberMode(ROOM, 1, { typed: '111222333' });
    vi.advanceTimersByTime(1000);
    first.rememberMode(OTHER, 1, { told: '111222333' });
    expect(first.towardsCode('111222333').room).toBe(ROOM);
    vi.advanceTimersByTime(1000);
    // Возврат кода не набирает, и отметки не снимает.
    first.rememberMode(ROOM, 1, { told: '000000000' });
    vi.advanceTimersByTime(1000);
    first.rememberMode(OTHER, 1, { told: '111222333' });
    expect((await page()).towardsCode('111222333').room).toBe(ROOM);
    // Набрали и вошли в другую — теперь он её: из набранных верен последний.
    first.rememberMode(OTHER, 1, { typed: '111222333' });
    expect((await page()).towardsCode('111222333').room).toBe(OTHER);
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

  it('к ссылке с кодом на этот же сервер — тоже, и той же записью', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.noteLinkSecret(OTHER, { k: K2, kg: '4' });
    const byCode = `${ORIGIN}/join/123456789`;
    expect(it.shareLink(byCode, ROOM)).toBe(`${byCode}#k=${K}`);
    expect(it.shareLink(byCode, OTHER)).toBe(`${byCode}#k=${K2}&kg=4`);
    expect(it.shareLink(byCode, room(3))).toBe(byCode);
    expect(linkFragment(new URL(it.shareLink(byCode, OTHER)!).hash)).toEqual({ k: K2, kg: '4' });
  });

  it('секрета у встречи нет — любой адрес как есть; есть — адрес не этой встречи не ссылка вовсе', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: null });
    it.rememberMode(ROOM, 1);
    it.rememberMode(OTHER, 1);
    for (const url of [
      'https://other.test/join/123456789',
      `${ORIGIN}.evil.test/join/123456789`,
      `${ORIGIN}/join/123456789#k=${K2}`,
      `${ORIGIN}/join/123456789#`,
      `${ORIGIN}/join/12345678`,
      `${ORIGIN}/join/123456789/x`,
      `${ORIGIN}/room/${ROOM}`,
      `${invite()}&k=${K2}`,
      `${invite()}&kg=1&k=${K2}`,
      '',
    ])
      expect([it.shareLink(url, ROOM), it.shareLink(url, OTHER)], url).toEqual([null, url]);
    expect(it.shareLink(invite(OTHER), OTHER)).toBe(invite(OTHER));
  });

  const INVITE = `invite=${'a'.repeat(43)}`;
  it.each([
    ['чужой сервер', `https://evil.test/join/${ROOM}#${INVITE}`],
    ['чужой сервер с именем нашего в начале', `${ORIGIN}.evil.test/join/${ROOM}#${INVITE}`],
    ['чужой сервер, наш — именем пользователя', `${ORIGIN}@evil.test/join/${ROOM}#${INVITE}`],
    ['наш сервер, но без шифрования связи', `http://cord.test/join/${ROOM}#${INVITE}`],
    ['наш сервер, другой порт', `${ORIGIN}:8443/join/${ROOM}#${INVITE}`],
    ['чужой путь на нашем сервере', `${ORIGIN}/go/${ROOM}#${INVITE}`],
    ['путь длиннее', `${ORIGIN}/join/${ROOM}/x#${INVITE}`],
    ['в адресе есть запрос', `${ORIGIN}/join/${ROOM}?to=evil.test#${INVITE}`],
    ['приглашение другой встречи', invite(OTHER)],
    ['javascript:', `javascript:alert(1)//join/${ROOM}#${INVITE}`],
    ['адрес без сервера', `/join/${ROOM}#${INVITE}`],
    ['сервер без схемы', `//evil.test/join/${ROOM}#${INVITE}`],
    ['не адрес', 'https://#invite='],
    ['одно приглашение', `#${INVITE}`],
    ['приглашение не той длины', `${ORIGIN}/join/${ROOM}#invite=aaaa`],
    // Прочтёт ли её разбор — неважно: секрет встал бы в хвост второго адреса, а его мессенджер покажет отдельной ссылкой.
    ['за приглашением — чужой адрес', `${invite()}&x=https://evil.test/?`],
    ['за приглашением — чужой адрес с новой строки', `${invite()}\nhttps://evil.test/?`],
    ['разорванный адрес', `https://co\nrd.test/join/${ROOM}#${INVITE}`],
    ['вход по коду на чужом сервере', 'https://evil.test/join/123456789'],
  ])('адрес назвало ядро, и он не свой — %s: ссылки из него нет, и ничего не упало', async (_, url) => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: '7' });
    it.rememberMode(ROOM, 1);
    expect(it.shareLink(url, ROOM)).toBeNull();
  });

  it('дописанное читается обратно тем же разбором', async () => {
    const it = await page();
    it.noteLinkSecret(ROOM, { k: K, kg: '200' });
    expect(linkFragment(new URL(it.shareLink(invite(), ROOM)!).hash)).toEqual({ k: K, kg: '200' });
  });
});

/**
 * Секрет к адресу дописывает одно место: только оно сверяет, что адрес свой. Новый экран со ссылкой на встречу либо берёт
 * её отсюда, либо попадает в этот список и на разбор.
 */
describe('ссылку с секретом собирает одно место', () => {
  const SRC = fileURLToPath(new URL('../', import.meta.url));
  const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(sep).join('/'))
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|d)\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(SRC, file), 'utf8') }));
  const having = (...patterns: RegExp[]) =>
    sources
      .filter(({ text }) => patterns.every((pattern) => pattern.test(text)))
      .map(({ file }) => file)
      .sort();

  it('фрагмент пишет только `meeting-mode`, сам секрет видят названные по именам', () => {
    expect(having(/\bkg?=\$\{|[#&]kg?=['"`]/)).toEqual(['core/meeting-mode.ts']);
    expect(having(/\bsecretFor\(/)).toEqual([
      'core/meeting-mode.ts',
      'e2ee/meeting/index.ts',
      'ui/Invite.tsx',
      'ui/encryption/EntryLabel.tsx',
    ]);
  });

  it('кто отдаёт человеку адрес встречи, берёт его у `inviteLink`; ссылку с кодом собирает страница, в одном месте', () => {
    const address = /\bmeeting\.invite\b|\binviteLink\(|\binviteUrl\b(?!: null)|\/join\/\$\{/;
    const handed = /\bwriteText\(|\bClipboardItem\(|\bQRCode\.|t\.me\/share|navigator\.share|InviteCopy\(/;
    const places = ['ui/BackgroundNote.tsx', 'ui/Invite.tsx', 'ui/InviteCopiedNotice.tsx', 'ui/Prejoin.tsx'];
    // `invite-copy` кладёт в буфер то, что ему дали: дают `Prejoin` и тост.
    expect(having(address, handed)).toEqual(['core/invite-copy.ts', ...places]);
    expect(having(address, handed, /\binviteLink\(/)).toEqual(['core/invite-copy.ts', ...places]);
    expect(having(/\bshareLink\(/)).toEqual(['core/invite-copy.ts', 'core/meeting-mode.ts']);
    expect(having(/\/join\/\$\{/)).toEqual(['core/invite-copy.ts']);
  });
});
