import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EncryptionState } from '../../core/meeting-encryption';
import { signal } from '../../core/sounds';
import { Store } from '../../core/store';
import { deskOf } from './desk';
import { encryptionState as state, tilesOf } from './testing';

vi.mock('../../core/sounds', () => ({ signal: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(signal).mockClear();
});
afterEach(() => vi.useRealTimers());

const opened: (() => void)[] = [];
afterEach(() => opened.splice(0).forEach((close) => close()));
const open = (value: EncryptionState | null) => {
  const source = new Store(value);
  const desk = deskOf(source);
  opened.push(desk.start());
  const has = (key: string) => desk.moments.get().elapsed.has(key);
  return { source, desk, has };
};
const quiet = (member = 'mama') => state({ view: { tiles: tilesOf({ [member]: 'waiting' }) } });
const asking = (id: string, over: Parameters<typeof state>[0] = {}) =>
  state({ ...over, view: { ask: [id], tiles: tilesOf({ [id]: 'waiting' }), ...over?.view } });

describe('сроки: что продержалось достаточно, чтобы о нём сказать', () => {
  it('условие отстояло свой срок — отмечено, ушло — забыто сразу', () => {
    const { source, has } = open(quiet());
    vi.advanceTimersByTime(1499);
    expect(has('quiet:mama')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(has('quiet:mama')).toBe(true);
    expect(has('entry')).toBe(true);
    source.set(state());
    expect(has('quiet:mama')).toBe(false);
    expect(has('entry')).toBe(true);
  });

  it('перерисовка состояния срок не начинает заново, а перерыв — начинает', () => {
    const { source, has } = open(quiet());
    vi.advanceTimersByTime(1000);
    source.set(quiet());
    vi.advanceTimersByTime(500);
    expect(has('quiet:mama')).toBe(true);
    source.set(state());
    source.set(quiet());
    vi.advanceTimersByTime(1499);
    expect(has('quiet:mama')).toBe(false);
  });

  it('встреча стала открытой или кончилась — ни отметок, ни таймеров', () => {
    const { source, desk } = open(quiet());
    vi.advanceTimersByTime(1500);
    source.set(null);
    expect(desk.moments.get().elapsed.size).toBe(0);
    source.set(quiet());
    source.set(state({ phase: 'ended' }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('без смотрящих таймеров нет; второй смотрящий ничего не удваивает', () => {
    const source = new Store<EncryptionState | null>(quiet());
    const desk = deskOf(source);
    expect(deskOf(source)).toBe(desk);
    expect(vi.getTimerCount()).toBe(0);
    const first = desk.start();
    const count = vi.getTimerCount();
    const second = desk.start();
    expect(vi.getTimerCount()).toBe(count);
    first();
    expect(vi.getTimerCount()).toBe(count);
    second();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('чьё имя пока только со слов сервера', () => {
  const inside = (over: Parameters<typeof state>[0] = {}) =>
    state({ view: { tiles: tilesOf({ mama: 'waiting' }) }, ...over });

  it('возврат ключей помеченное имя не «подтверждает»: второй раз срок не отстаивается', () => {
    const { source, has } = open(inside());
    vi.advanceTimersByTime(1500);
    expect(has('name:mama')).toBe(true);
    source.set(state({ phase: 'rejoining', view: null }));
    expect(has('name:mama')).toBe(true);
    vi.advanceTimersByTime(1500);
    source.set(inside());
    expect(has('name:mama')).toBe(true);
  });

  it('карточек не было с самого начала — помечен сразу, а вошедший позже отстаивает своё', () => {
    const { source, has } = open(state({ phase: 'starting', view: null }));
    vi.advanceTimersByTime(1500);
    source.set(inside());
    expect(has('name:mama')).toBe(true);
    source.set(inside({ view: { tiles: tilesOf({ mama: 'waiting', dima: 'waiting' }) } }));
    expect(has('name:dima')).toBe(false);
    vi.advanceTimersByTime(1500);
    expect(has('name:dima')).toBe(true);
  });

  it('карточка пришла — пометки нет', () => {
    const { source, has } = open(state({ phase: 'starting', view: null }));
    vi.advanceTimersByTime(1500);
    source.set(inside({ peers: { mama: { name: 'Мама', linked: true } } }));
    expect(has('name:mama')).toBe(false);
  });
});

describe('«Впустить»', () => {
  it('зовёт approve один раз и ждёт, пока гость не перестанет проситься', () => {
    const approve = vi.fn();
    const { source, desk } = open(asking('g1', { approve }));
    desk.admit('g1');
    desk.admit('g1');
    expect(approve.mock.calls).toEqual([['g1']]);
    expect(desk.moments.get().admitting.has('g1')).toBe(true);
    source.set(state({ view: { rcp: ['g1'], tiles: tilesOf({ g1: 'ok' }) } }));
    expect(desk.moments.get()).toMatchObject({
      admitting: new Set(),
      failed: new Set(),
      said: [{ kind: 'admitted', id: 'g1' }],
    });
    vi.advanceTimersByTime(5000);
    expect(desk.moments.get().failed.size).toBe(0);
  });

  it('пять секунд без ответа — не получилось; следующее нажатие начинает заново', () => {
    const approve = vi.fn();
    const { desk } = open(asking('g2', { approve }));
    desk.admit('g2');
    vi.advanceTimersByTime(4999);
    expect(desk.moments.get().failed.has('g2')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(desk.moments.get()).toMatchObject({ admitting: new Set(), failed: new Set(['g2']) });
    desk.admit('g2');
    expect(desk.moments.get()).toMatchObject({ admitting: new Set(['g2']), failed: new Set() });
    expect(approve).toHaveBeenCalledTimes(2);
  });

  it('гость ушёл, не дождавшись, — «во встрече» не объявляется', () => {
    const { source, desk } = open(asking('g3'));
    desk.admit('g3');
    source.set(state());
    expect(desk.moments.get()).toMatchObject({ admitting: new Set(), said: [] });
  });

  it('впустил кто-то другой — об этом не объявляем: нажимали не здесь', () => {
    const { source, desk } = open(asking('g4'));
    source.set(state({ view: { rcp: ['g4'], tiles: tilesOf({ g4: 'ok' }) } }));
    expect(desk.moments.get().said).toEqual([]);
  });

  it('ключи остановились, пока ждали ответа, — «во встрече» не объявляется', () => {
    const { source, desk } = open(asking('g13'));
    desk.admit('g13');
    source.set(asking('g13', { view: { phase: 'ended', publish: false } }));
    expect(desk.moments.get()).toMatchObject({ admitting: new Set(), said: [] });
  });

  it('смотреть перестали до ответа — кнопка не остаётся занятой навсегда', () => {
    const source = new Store<EncryptionState | null>(asking('g6'));
    const desk = deskOf(source);
    const close = desk.start();
    desk.admit('g6');
    close();
    expect(vi.getTimerCount()).toBe(0);
    opened.push(desk.start());
    expect(desk.moments.get().admitting.has('g6')).toBe(false);
  });

  it('не просится — и впускать нечего', () => {
    const approve = vi.fn();
    const { desk } = open(state({ approve }));
    desk.admit('g5');
    expect(approve).not.toHaveBeenCalled();
    expect(desk.moments.get().admitting.size).toBe(0);
  });
});

describe('«Не впускать»', () => {
  it('помнит строку участника и после возврата новой строкой, ключей при этом не касается', () => {
    const approve = vi.fn();
    const { desk } = open(asking('g6', { approve }));
    desk.refuse('g6');
    expect(desk.moments.get().denied.has('g6')).toBe(true);
    expect(approve).not.toHaveBeenCalled();
    // Возврат новой строкой — это новая встреча с новым хранилищем.
    expect(open(asking('g6')).desk.moments.get().denied.has('g6')).toBe(true);
  });
});

describe('звук у двери', () => {
  it('один раз на гостя, и после возврата новой строкой тоже', () => {
    const { source, desk } = open(state());
    source.set(asking('g7'));
    source.set(asking('g7'));
    expect(desk.moments.get().said).toEqual([{ kind: 'asks', id: 'g7' }]);
    expect(vi.mocked(signal).mock.calls).toEqual([['knock']]);
    open(asking('g7'));
    expect(signal).toHaveBeenCalledTimes(1);
  });

  it('трое сразу — один стук, а сказать нужно о каждом', () => {
    const { source, desk } = open(state({ view: { ask: ['g8', 'g9', 'g10'] } }));
    expect(signal).toHaveBeenCalledTimes(1);
    const said = () => desk.moments.get().said.map(({ id }) => id);
    expect(said()).toEqual(['g8', 'g9', 'g10']);
    source.set(state({ view: { ask: ['g8', 'g10'] } }));
    expect(said()).toEqual(['g8', 'g10']);
  });

  it('меня самого не впустили: вошедшие раньше не стучат', () => {
    const elders = new Set(['g11']);
    const { source } = open(asking('g11', { hasLink: false, elders, view: { overall: 'waiting' } }));
    expect(signal).not.toHaveBeenCalled();
    source.set(
      state({
        hasLink: false,
        elders,
        view: { overall: 'waiting', ask: ['g11', 'g12'], tiles: tilesOf({ g11: 'waiting', g12: 'waiting' }) },
      }),
    );
    expect(signal).toHaveBeenCalledTimes(1);
  });
});
