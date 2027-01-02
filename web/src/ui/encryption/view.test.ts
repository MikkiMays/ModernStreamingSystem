import { describe, expect, it } from 'vitest';
import type { EncryptionState, EncryptionView } from '../../core/meeting-encryption';
import { encryptionState as state, tilesOf } from './testing';
import {
  amid,
  bannerOf,
  doorOf,
  heard,
  markOf,
  nameOf,
  panelOf,
  tileNote,
  unadmitted,
  unkeyed,
  unverified,
  waits,
  type MarkKind,
  type TileNoteKind,
} from './view';

const linked = (name: string) => ({ name, linked: true });
const byCode = (name: string) => ({ name, linked: false });

/** Прошло всё, чего ждали: тишина входа, установка ключа. */
const late = (value: EncryptionState) => new Set(waits(value).keys());
const nothing = new Set<string>();

const together = { anna: linked('Аня'), boris: linked('Борис') };
const withGuest = { ...together, mama: byCode('Мама') };

describe('знак в шапке (e2ee-ui §3)', () => {
  const rows: [string, EncryptionState, MarkKind | null][] = [
    [
      'секрет есть, все получатели проверены ссылкой',
      state({
        peers: together,
        view: { rcp: ['anna', 'boris'], tiles: tilesOf({ anna: 'ok', boris: 'ok' }) },
      }),
      'secured',
    ],
    ['секрет есть, во встрече никого', state(), 'secured'],
    [
      'среди получателей есть вошедший по коду',
      state({
        peers: withGuest,
        view: { rcp: ['anna', 'mama'], tiles: tilesOf({ anna: 'ok', mama: 'ok' }) },
      }),
      'mixed',
    ],
    [
      'гость просится, но ключа ещё не получил — встречу непроверенной не делает',
      state({
        peers: withGuest,
        view: { rcp: ['anna'], ask: ['mama'], tiles: tilesOf({ anna: 'ok', mama: 'waiting' }) },
      }),
      'secured',
    ],
    [
      'о получателе нет сведений — проверенным он не считается',
      state({ view: { rcp: ['anna'], tiles: tilesOf({ anna: 'ok' }) } }),
      'mixed',
    ],
    [
      'секрета у устройства нет',
      state({ hasLink: false, peers: withGuest, view: { rcp: ['mama'], tiles: tilesOf({ mama: 'ok' }) } }),
      'unchecked',
    ],
    [
      'встреча беседы Telegram',
      state({
        hasLink: false,
        telegram: true,
        peers: withGuest,
        view: { rcp: ['mama'], tiles: tilesOf({ mama: 'ok' }) },
      }),
      'unchecked',
    ],
    ['сеанс начинается', state({ phase: 'starting', view: null }), 'settling'],
    [
      'возврат новой строкой',
      state({ phase: 'rejoining', peers: together, view: { rcp: ['anna'], overall: 'no-key' } }),
      'settling',
    ],
    ['ключа отправки ещё нет', state({ view: { send: null } }), 'settling'],
    [
      'ключ построен, но шифратор на него не перешёл',
      state({ view: { send: { built: 1, active: 0, run: 0 } } }),
      'settling',
    ],
    [
      'меня ещё не впустили',
      state({ hasLink: false, view: { overall: 'waiting', tiles: tilesOf({ anna: 'waiting' }) } }),
      'asking',
    ],
    [
      'ключей нет ни от кого',
      state({ view: { overall: 'no-key', tiles: tilesOf({ anna: 'no-key' }) } }),
      'nokey',
    ],
    // Не из таблицы: `waiting` у модуля — «ещё ни от кого нет опоры», и у вошедшего по коду в пустую встречу он тоже.
    [
      'вошёл по коду, а впускать некому',
      state({ hasLink: false, view: { overall: 'waiting' } }),
      'unchecked',
    ],
    [
      'в беседе Telegram никто никого не впускает — ключ в пути',
      state({
        hasLink: false,
        telegram: true,
        view: { overall: 'waiting', tiles: tilesOf({ anna: 'waiting' }) },
      }),
      'settling',
    ],
    [
      'сбой запуска — отказ входа, а не знак',
      state({ phase: 'failed', failure: 'unsupported', view: null }),
      null,
    ],
    ['встреча кончилась', state({ phase: 'ended', view: null }), null],
  ];

  it.each(rows)('%s', (_name, value, kind) => {
    expect(markOf(value, late(value))).toEqual(kind && { kind, quiet: false });
  });

  it('первые 1,5 с после входа надписи нет ни в одном состоянии', () => {
    for (const [, value, kind] of rows) expect(markOf(value, nothing)).toEqual(kind && { kind, quiet: true });
  });

  it('ключ меняется меньше 1,5 с — надпись не мигает, дольше — появляется', () => {
    const rejoining = state({ phase: 'rejoining' });
    expect(markOf(rejoining, new Set(['entry']))).toEqual({ kind: 'settling', quiet: true });
    expect(markOf(rejoining, new Set(['entry', 'settling']))).toEqual({ kind: 'settling', quiet: false });
    expect(waits(rejoining).get('settling')).toBe(1500);
    expect(waits(rejoining).get('entry')).toBe(1500);
    expect(waits(state()).has('settling')).toBe(false);
  });
});

describe('что знак объявляет диктору', () => {
  /** Последовательность состояний → что было сказано. */
  const said = (kinds: (MarkKind | null)[]) => {
    const words: (MarkKind | null)[] = [];
    let last: MarkKind | null = null;
    for (const kind of kinds) {
      const next = heard(last, kind);
      if (next !== last) words.push(next);
      last = next;
    }
    return words;
  };

  it('обычный вход молчит', () => {
    expect(said(['settling', 'secured', 'secured'])).toEqual([]);
    expect(said(['settling', 'unchecked'])).toEqual([]);
  });

  it('переход в «не все проверены» и обратно — по одному разу', () => {
    expect(said(['secured', 'mixed', 'mixed', 'mixed', 'secured', 'secured'])).toEqual(['mixed', 'secured']);
  });

  it('впустили, пропал ключ, вернулся — каждое один раз; установка ключа между ними не объявляется', () => {
    expect(said(['asking', 'unchecked', 'nokey', 'settling', 'nokey', 'settling', 'unchecked'])).toEqual([
      'asking',
      'unchecked',
      'nokey',
      'unchecked',
    ]);
  });
});

const secret = (sender: string, over: Partial<EncryptionView['warnings'][number]> = {}) => ({
  sender,
  hid: 'h1',
  name: 'Вадим',
  reason: 'departed' as const,
  ...over,
});

/** Вышел только что, и уход видело само устройство. */
const parted = (sender: string, hid = 'h1') => secret(sender, { hid, recent: true });

describe('единственный скрытый получатель — только что вышедший: ждём ключ, а не бьём тревогу (Р-199)', () => {
  const order = ['anna', 'boris'];
  const all = (value: EncryptionState) => ({
    tile: tileNote(value, late(value), 'anna'),
    banner: bannerOf(value, late(value)),
    panel: (({ hidden, renewing }) => [hidden.length, renewing.length])(panelOf(value, late(value), order)!),
  });
  const calm = {
    tile: 'renewing',
    banner: { kind: 'renewing', sender: 'anna', name: 'Вадим' },
    panel: [0, 1],
  };
  const alarm = { tile: 'hidden', banner: { kind: 'hidden', sender: 'anna' } };

  it('плитка, плашка и панель говорят одно и то же, и тоже не раньше пяти секунд', () => {
    const value = state({ peers: together, view: { warnings: [parted('anna')] } });
    expect(all(value)).toEqual(calm);
    const soon = new Set(['entry']);
    expect([tileNote(value, soon, 'anna'), bannerOf(value, soon)]).toEqual([null, null]);
    expect(panelOf(value, soon, order)).toMatchObject({ hidden: [], renewing: [] });
  });

  it('минута прошла — прежние слова сразу: срок показа у них общий', () => {
    const value = state({ view: { warnings: [secret('anna')] } });
    expect(all(value)).toEqual({ ...alarm, panel: [1, 0] });
  });

  it.each([
    ['ушёл давно', [parted('anna'), secret('anna', { hid: 'h2' })], [2, 0]],
    ['никому не известен', [parted('anna'), secret('anna', { hid: 'h2', reason: 'unknown' })], [2, 0]],
    ['по снимку вне встречи', [parted('anna'), secret('anna', { hid: 'h2', reason: 'outside' })], [2, 0]],
  ] as const)('рядом с ним ещё один, и он %s — спокойных слов нет', (_, warnings, panel) => {
    expect(all(state({ view: { warnings: [...warnings] } }))).toEqual({ ...alarm, panel });
  });

  it('второй ещё не отстоял свои пять секунд — о нём молчим, но и спокойно уже не говорим', () => {
    const value = state({ view: { warnings: [parted('anna'), secret('anna', { hid: 'h2' })] } });
    expect(bannerOf(value, new Set(['hidden:anna:h1']))).toEqual(alarm.banner);
  });

  it('вышли двое — оба только что: спокойно; предупреждений больше, чем показано, — нет', () => {
    const warnings = [parted('anna'), parted('anna', 'h2')];
    expect(all(state({ view: { warnings } }))).toEqual({ ...calm, panel: [0, 2] });
    expect(all(state({ view: { warnings, warningsMore: 1 } }))).toEqual({ ...alarm, panel: [2, 0] });
  });

  it('у одного отправителя — вышедший, у другого — чужой: плашка о чужом, панель об обоих', () => {
    const value = state({ view: { warnings: [parted('anna'), secret('boris', { reason: 'unknown' })] } });
    expect(all(value)).toEqual({ ...calm, banner: { kind: 'hidden', sender: 'boris' }, panel: [1, 1] });
    expect(tileNote(value, late(value), 'boris')).toBe('hidden');
  });
});

describe('плашка плитки (e2ee-ui §5)', () => {
  const guest = { ask: ['mama'], tiles: tilesOf({ mama: 'waiting' }) };
  const rows: [string, EncryptionState, TileNoteKind | null, TileNoteKind | null][] = [
    // что, состояние, сразу, когда всё отстоялось
    ['ключ есть', state({ view: { tiles: tilesOf({ mama: 'ok' }) } }), null, null],
    ['просится', state({ peers: withGuest, view: guest }), 'asks', 'asks'],
    ['ключ от него ещё не пришёл', state({ view: { tiles: tilesOf({ mama: 'waiting' }) } }), null, 'quiet'],
    ['ключа нет', state({ view: { tiles: tilesOf({ mama: 'no-key' }) } }), 'nokey', 'nokey'],
    [
      'возвращается новой строкой',
      state({ view: { tiles: tilesOf({ mama: 'reconnect' }) } }),
      'reconnect',
      'reconnect',
    ],
    [
      'шифрует для того, кого здесь не видно',
      state({ view: { tiles: tilesOf({ mama: 'ok' }), warnings: [secret('mama')] } }),
      null,
      'hidden',
    ],
    [
      'скрытый получатель важнее того, что он просится',
      state({ peers: withGuest, view: { ...guest, warnings: [secret('mama')] } }),
      'asks',
      'hidden',
    ],
    [
      'предупреждение о другом участнике его плитки не касается',
      state({ view: { tiles: tilesOf({ mama: 'ok', anna: 'ok' }), warnings: [secret('anna')] } }),
      null,
      null,
    ],
    [
      'меня самого не впустили — одно сообщение на сцене, а не по одному на плитку',
      state({ hasLink: false, view: { ...guest, overall: 'waiting', warnings: [secret('mama')] } }),
      null,
      null,
    ],
    [
      'возврат новой строкой: о нём говорит плашка на сцене',
      state({ phase: 'rejoining', view: { tiles: tilesOf({ mama: 'no-key' }) } }),
      null,
      null,
    ],
    ['о таком участнике модуль не говорит', state(), null, null],
  ];

  it.each(rows)('%s', (_name, value, soon, later) => {
    expect(tileNote(value, nothing, 'mama')).toBe(soon);
    expect(tileNote(value, late(value), 'mama')).toBe(later);
  });

  it('«пока не слышно» ждёт полторы секунды, «скрытый получатель» — пять, и у каждого срок свой', () => {
    const value = state({
      peers: withGuest,
      view: {
        tiles: tilesOf({ mama: 'waiting', anna: 'waiting', boris: 'ok' }),
        ask: ['anna'],
        warnings: [secret('boris'), secret('boris', { hid: 'h2' })],
      },
    });
    expect([...waits(value)]).toEqual([
      ['entry', 1500],
      ['quiet:mama', 1500],
      ['hidden:boris:h1', 5000],
      ['hidden:boris:h2', 5000],
    ]);
  });

  it('отметка «без проверки» — только у непроверенного и только при своём секрете', () => {
    expect(unverified(state({ peers: withGuest }), 'mama')).toBe(true);
    expect(unverified(state({ peers: withGuest }), 'anna')).toBe(false);
    expect(unverified(state({ peers: withGuest }), 'кто-то ещё без карточки')).toBe(false);
    expect(unverified(state({ peers: withGuest, hasLink: false }), 'mama')).toBe(false);
    expect(unverified(state({ peers: withGuest, telegram: true }), 'mama')).toBe(false);
  });
});

describe('модуль ключей остановился, а встреча вокруг ещё «идёт»', async () => {
  // Лениво: статически из шифрования не берёт никто снаружи (`e2ee/meeting/boundary.test.ts`).
  const { cardOf, harness, row, snapshotOf } = await import('../../e2ee/csk1/state/testing');
  /** Настоящий модуль состояния: я со ссылкой, рядом проверенная Аня, ключ ходит. */
  const alive = () => {
    const run = harness({ hasLink: true });
    run.feed({ type: 'socket', connected: true });
    run.feed(snapshotOf(1, [1]));
    run.feed({ type: 'armed' });
    run.feed(cardOf(1));
    run.advance(200);
    return run;
  };
  const seen = (run: ReturnType<typeof alive>) =>
    state({ peers: { [row(1)]: linked('Аня') }, view: run.machine.view() });

  it('пока работает — «Зашифровано»', () => {
    const value = seen(alive());
    expect(markOf(value, late(value))?.kind).toBe('secured');
  });

  it.each([
    ['строка ушла', snapshotOf(2, [1], { self: 'absent' })],
    ['сбой', { type: 'fault' as const }],
  ])('машина кончилась: %s — говорить «Зашифровано» нечем', (_why, last) => {
    const run = alive();
    run.feed(last);
    const value = seen(run);
    expect(value.view?.publish).toBe(false);
    expect(markOf(value, late(value))?.kind).toBe('settling');
  });

  it.each([
    ['ещё не начал', { phase: 'idle' as const, publish: false }],
    ['кончился', { phase: 'ended' as const, publish: false }],
    ['сломался', { phase: 'failed' as const, publish: false }],
    ['ключ наружу не отдаёт', { publish: false }],
    ['кончился, а о ключе сказать не успел', { phase: 'ended' as const, publish: true }],
  ])('%s — по его последнему виду не рисуется ничего', (_name, stopped) => {
    const value = state({
      peers: withGuest,
      view: {
        ...stopped,
        rcp: ['anna'],
        ask: ['mama'],
        tiles: tilesOf({ anna: 'no-key', mama: 'waiting' }),
        warnings: [secret('anna')],
        overflow: true,
      },
    });
    const everything = new Set([...late(value), 'quiet:mama', 'hidden:anna:h1']);
    expect(markOf(value, everything)?.kind).toBe('settling');
    expect(tileNote(value, everything, 'anna')).toBeNull();
    expect(tileNote(value, everything, 'mama')).toBeNull();
    expect(doorOf(value, nothing, ['anna', 'mama']).cards).toEqual([]);
    expect(bannerOf(value, everything)).toBeNull();
    expect(panelOf(value, everything, ['anna', 'mama'])).toMatchObject({ hear: null, deaf: [], hidden: [] });
  });
});

describe('вопросы у двери (e2ee-ui §8.1, §8.3)', () => {
  const ask = ['dima', 'mama', 'oleg', 'yana'];
  const order = ['anna', 'oleg', 'mama', 'dima', 'yana'];
  const tiles = tilesOf({ anna: 'ok', dima: 'waiting', mama: 'waiting', oleg: 'waiting', yana: 'waiting' });
  const crowd = state({ view: { ask, tiles } });

  it('никто не просится — вопросов нет', () => {
    expect(doorOf(state(), new Set(), order)).toEqual({ cards: [], more: 0, plain: false });
  });

  it('две карточки в порядке списка участников, остальные — строкой', () => {
    expect(doorOf(crowd, new Set(), order)).toEqual({ cards: ['oleg', 'mama'], more: 2, plain: false });
  });

  it('в узком окне карточка одна, счёт остальных — от неё', () => {
    expect(doorOf(crowd, new Set(), order, 1)).toEqual({ cards: ['oleg'], more: 3, plain: false });
  });

  it('«не впускать» убирает карточку этой строки, её место занимает следующая', () => {
    expect(doorOf(crowd, new Set(['oleg']), order)).toEqual({
      cards: ['mama', 'dima'],
      more: 1,
      plain: false,
    });
    expect(doorOf(crowd, new Set(ask), order)).toEqual({ cards: [], more: 0, plain: false });
  });

  it('устройство без секрета спрашивает другими словами', () => {
    expect(doorOf(state({ hasLink: false, view: { ask: ['mama'] } }), new Set(), order).plain).toBe(true);
  });

  it('меня самого не впустили: о вошедших раньше не спрашиваем, о вошедших позже — да', () => {
    const outside = state({
      hasLink: false,
      elders: new Set(['anna', 'oleg']),
      view: { ask, tiles, overall: 'waiting' },
    });
    expect(doorOf(outside, new Set(), order)).toEqual({ cards: ['mama', 'dima'], more: 1, plain: true });
  });

  it('меня впустили — порядок входа больше ничего не решает', () => {
    const inside = state({ hasLink: false, elders: new Set(['oleg']), view: { ask, tiles } });
    expect(doorOf(inside, new Set(), order).cards).toEqual(['oleg', 'mama']);
  });

  it('пока ключи обновляются, у двери тихо', () => {
    expect(doorOf(state({ phase: 'rejoining', view: { ask, tiles } }), new Set(), order).cards).toEqual([]);
  });
});

describe('панель «Шифрование» (e2ee-ui §4)', () => {
  const order = ['mama', 'boris', 'anna', 'dima', 'yana', 'oleg', 'lena', 'petr'];
  const lists = (value: EncryptionState) => panelOf(value, late(value), order);

  it('«Вас слышат и видят» — получатели ключа отправки и никто больше, в порядке списка участников', () => {
    const value = state({
      peers: { ...withGuest, dima: byCode('Дима') },
      view: {
        rcp: ['anna', 'boris', 'mama'],
        ask: ['dima'],
        tiles: tilesOf({ anna: 'ok', boris: 'no-key', mama: 'ok', dima: 'waiting', yana: 'waiting' }),
      },
    });
    const panel = lists(value);
    expect(panel?.hear).toEqual({
      count: 3,
      rows: [
        { id: 'mama', linked: false },
        { id: 'boris', linked: true },
        { id: 'anna', linked: true },
      ],
    });
    expect(panel?.deaf).toEqual([
      { id: 'dima', reason: 'asks' },
      { id: 'yana', reason: 'joining' },
    ]);
    expect(panel?.all).toBe(false);
  });

  it('получатель, которого нет ни в списке участников, ни среди плиток, всё равно назван', () => {
    const value = state({ view: { rcp: ['ghost'] } });
    expect(lists(value)?.hear).toEqual({ count: 1, rows: [{ id: 'ghost', linked: false }] });
  });

  it('меня не впустили — раздела «Вас слышат» нет, а «Не слышат вас» есть', () => {
    const value = state({
      hasLink: false,
      view: { overall: 'waiting', ask: ['anna'], tiles: tilesOf({ anna: 'waiting' }) },
    });
    expect(lists(value)?.hear).toBeNull();
    expect(lists(value)?.deaf).toEqual([{ id: 'anna', reason: 'asks' }]);
  });

  it('меня не впустили: вошедший раньше может впустить меня, вошедший позже — ждёт сам', () => {
    const view = { ask: ['anna', 'dima'], tiles: tilesOf({ anna: 'waiting', dima: 'waiting' }) };
    const elders = new Set(['anna']);
    const outside = state({ hasLink: false, elders, view: { ...view, overall: 'waiting' } });
    expect(lists(outside)?.deaf).toEqual([
      { id: 'anna', reason: 'elder' },
      { id: 'dima', reason: 'asks' },
    ]);
    // Меня впустили, а он всё ещё просится: за него моему устройству никто не поручился — вопрос остаётся.
    expect(lists(state({ hasLink: false, elders, view }))?.deaf).toEqual([
      { id: 'anna', reason: 'asks' },
      { id: 'dima', reason: 'asks' },
    ]);
  });

  it('меня не впустили, а мой ключ у кого-то уже есть — он назван', () => {
    const value = state({
      hasLink: false,
      peers: { dima: byCode('Дима') },
      elders: new Set(['anna']),
      view: {
        overall: 'waiting',
        rcp: ['dima'],
        ask: ['anna'],
        tiles: tilesOf({ anna: 'waiting', dima: 'waiting' }),
      },
    });
    expect(lists(value)).toMatchObject({
      kind: 'asking',
      hear: { count: 1, rows: [{ id: 'dima', linked: false }] },
      deaf: [{ id: 'anna', reason: 'elder' }],
    });
  });

  it('«подключается» — пока нет карточки; карточка есть, а ключа не будет — «ключ не выдан»', () => {
    const value = state({
      peers: together,
      view: { rcp: ['anna'], tiles: tilesOf({ anna: 'ok', boris: 'ok', yana: 'waiting' }), overflow: true },
    });
    expect(lists(value)?.deaf).toEqual([
      { id: 'boris', reason: 'unkeyed' },
      { id: 'yana', reason: 'joining' },
    ]);
  });

  it('пока ключей нет вовсе, списков нет', () => {
    const value = state({ phase: 'starting', view: null });
    expect(lists(value)).toMatchObject({ kind: 'settling', hear: null, deaf: [], all: false });
  });

  it('больше шести строк — остаются просящиеся и непроверенные, дальше «Все участники»; счёт прежний', () => {
    const peers = Object.fromEntries(order.map((id) => [id, id === 'petr' ? byCode(id) : linked(id)]));
    const rcp = order.filter((id) => id !== 'lena');
    const value = state({ peers, view: { rcp, ask: ['lena'], tiles: tilesOf({ lena: 'waiting' }) } });
    const panel = lists(value)!;
    expect(panel.hear?.count).toBe(7);
    expect(panel.hear?.rows.map(({ id }) => id)).toEqual(['mama', 'boris', 'anna', 'dima', 'petr']);
    expect(panel.deaf.map(({ id }) => id)).toEqual(['lena']);
    expect(panel.all).toBe(true);
  });

  it('пояснение — только когда оно нужно', () => {
    const mixed = { rcp: ['mama'], tiles: tilesOf({ mama: 'ok' }) };
    expect(lists(state({ peers: withGuest, view: mixed }))?.note).toBe('mixed');
    expect(lists(state({ peers: withGuest, view: { rcp: ['anna'] } }))?.note).toBeNull();
    expect(lists(state({ peers: withGuest, hasLink: false, view: mixed }))?.note).toBe('noLink');
    expect(lists(state({ peers: withGuest, hasLink: false, telegram: true, view: mixed }))?.note).toBe(
      'telegram',
    );
  });

  it('«без проверки» выделено, только когда у устройства есть секрет', () => {
    expect(lists(state())?.alarming).toBe(true);
    expect(lists(state({ hasLink: false }))?.alarming).toBe(false);
    expect(lists(state({ telegram: true }))?.alarming).toBe(false);
  });

  it('скрытые получатели — первыми и только отстоявшие пять секунд', () => {
    const value = state({ view: { warnings: [secret('anna'), secret('boris')], warningsMore: 4 } });
    expect(lists(value)).toMatchObject({ hidden: [{ sender: 'anna' }, { sender: 'boris' }], hiddenMore: 4 });
    const young = panelOf(value, new Set(['entry', 'hidden:boris:h1']), order);
    expect(young).toMatchObject({ hidden: [{ sender: 'boris' }], hiddenMore: 0 });
  });

  it('встреча кончилась — панели нет', () => {
    expect(lists(state({ phase: 'ended' }))).toBeNull();
  });
});

describe('плашки о ключах на сцене (e2ee-ui §9, §10)', () => {
  const hidden = { warnings: [secret('anna')] };

  it('скрытый получатель молчит пять секунд', () => {
    const value = state({ view: hidden });
    expect(bannerOf(value, new Set(['entry']))).toBeNull();
    expect(bannerOf(value, late(value))).toEqual({ kind: 'hidden', sender: 'anna' });
  });

  it('автоматический возврат', () => {
    expect(bannerOf(state({ phase: 'rejoining', view: { overall: 'no-key' } }), nothing)).toEqual({
      kind: 'rejoining',
    });
  });

  it('ключей нет ни от кого', () => {
    expect(bannerOf(state({ view: { overall: 'no-key' } }), nothing)).toEqual({ kind: 'nokey' });
  });

  it('участников сменилось слишком много', () => {
    expect(bannerOf(state({ view: { overflow: true } }), nothing)).toEqual({ kind: 'overflow' });
  });

  it('одна плашка за раз: нет ключа важнее скрытого получателя, он — важнее переполнения', () => {
    const all = state({ view: { ...hidden, overall: 'no-key', overflow: true } });
    expect(bannerOf(all, late(all))?.kind).toBe('nokey');
    const two = state({ view: { ...hidden, overflow: true } });
    expect(bannerOf(two, late(two))?.kind).toBe('hidden');
  });

  it('здоровая, начинающаяся и кончившаяся встреча плашек не имеет', () => {
    for (const value of [state(), state({ phase: 'starting', view: null }), state({ phase: 'ended' })])
      expect(bannerOf(value, late(value))).toBeNull();
  });
});

describe('связи нет — ключи ни при чём (Р-199)', () => {
  const deaf = { overall: 'no-key' as const, rcp: ['anna', 'boris'] };
  const both = tilesOf({ anna: 'no-key', boris: 'no-key' });
  const mute = state({ peers: together, view: { ...deaf, tiles: both } });
  const kinds = (value: EncryptionState) => [
    bannerOf(value, late(value))?.kind ?? null,
    markOf(value, late(value))?.kind,
    panelOf(value, late(value), [])?.kind,
  ];

  it('все, от кого нет ключа, переподключаются — общей плашки нет, знак и панель о ключах не тревожат', () => {
    const value = amid(mute, new Set(['anna', 'boris']));
    expect(kinds(value)).toEqual([null, 'secured', 'secured']);
    expect(tileNote(value, late(value), 'anna')).toBe('reconnect');
  });

  it('хоть один на связи, а ключа от него нет, — плашка как была', () => {
    const value = amid(mute, new Set(['anna']));
    expect(kinds(value)).toEqual(['nokey', 'nokey', 'nokey']);
    expect([tileNote(value, nothing, 'anna'), tileNote(value, nothing, 'boris')]).toEqual([
      'reconnect',
      'nokey',
    ]);
  });

  it('ключа нет, потому что ждём новый после ухода третьего, — плашка об этом; минута прошла — прежняя', () => {
    const waiting = (warning: ReturnType<typeof secret>) =>
      state({ peers: together, view: { ...deaf, tiles: both, warnings: [warning] } });
    expect(kinds(amid(waiting(parted('anna')), new Set(['boris'])))).toEqual([
      'renewing',
      'secured',
      'secured',
    ]);
    expect(kinds(amid(waiting(secret('anna')), new Set(['boris'])))[0]).toBe('nokey');
    expect(kinds(amid(waiting(parted('anna')), nothing))[0]).toBe('nokey');
  });

  it('объяснять нечего — тот же предмет: здоровая встреча, без участников, ещё не начатая', () => {
    const all = new Set(['anna', 'boris']);
    const fine = state({ view: { tiles: tilesOf({ anna: 'ok', boris: 'waiting' }) } });
    for (const value of [
      fine,
      state({ view: { overall: 'no-key' } }),
      state({ phase: 'starting', view: null }),
    ])
      expect(amid(value, all)).toBe(value);
    expect(amid(mute, nothing)).toBe(mute);
  });

  it('обещать звук можно, только когда модуль работает, предупреждений нет и ключ есть от каждого', () => {
    expect(unkeyed(state({ view: { tiles: tilesOf({ anna: 'ok', boris: 'ok' }) } }))).toBe(false);
    expect(unkeyed(state({ view: { tiles: [] } }))).toBe(false);
    expect(unkeyed(mute)).toBe(true);
    for (const tile of ['waiting', 'reconnect'] as const)
      expect(unkeyed(state({ view: { tiles: tilesOf({ anna: 'ok', mama: tile }) } })), tile).toBe(true);
    // Приостановлен и тот, от кого ключ есть, и тот, о ком слова спокойные.
    for (const warning of [secret('anna'), parted('anna')])
      expect(unkeyed(state({ view: { tiles: tilesOf({ anna: 'ok' }), warnings: [warning] } }))).toBe(true);
    // Модуль ещё не начал или уже не ведёт: слышно ли кого-то, неизвестно.
    for (const value of [
      null,
      state({ phase: 'starting', view: null }),
      state({ view: { phase: 'idle', publish: false, tiles: [] } }),
      state({ phase: 'rejoining', view: { tiles: tilesOf({ anna: 'ok' }) } }),
    ])
      expect(unkeyed(value)).toBe(true);
  });
});

describe('имена (e2ee-ui §7)', () => {
  it('имя — из карточки, до неё — со слов сервера; пометка — через полторы секунды', () => {
    const value = state({
      peers: { anna: linked('Аня') },
      view: { tiles: tilesOf({ anna: 'ok', boris: 'waiting' }) },
    });
    expect(nameOf(value, late(value), 'anna', 'Кто-то другой')).toEqual({ name: 'Аня', marked: false });
    expect(nameOf(value, nothing, 'boris', 'Борис')).toEqual({ name: 'Борис', marked: false });
    expect(nameOf(value, late(value), 'boris', 'Борис')).toEqual({ name: 'Борис', marked: true });
    expect(waits(value).get('name:boris')).toBe(1500);
    expect(waits(value).has('name:anna')).toBe(false);
  });

  it.each(['starting', 'rejoining'] as const)(
    '%s: карточек нет ни у кого — имена сервера помечены через те же полторы секунды',
    (phase) => {
      const value = state({ phase, view: null });
      expect(nameOf(value, nothing, 'anna', 'Аня').marked).toBe(false);
      expect(nameOf(value, late(value), 'anna', 'Аня').marked).toBe(true);
      expect([...waits(value).values()]).toEqual(expect.arrayContaining([1500]));
    },
  );

  it.each(['failed', 'ended'] as const)('%s — помечать уже нечего', (phase) => {
    expect(nameOf(state({ phase, view: null }), new Set(['name:*', 'name:anna']), 'anna', 'Аня').marked).toBe(
      false,
    );
  });

  it('знаки направления из имени убраны, остальное — как есть', () => {
    const signs = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
    expect(nameOf(state(), nothing, 'anna', `Ма${signs}ма`).name).toBe('Мама');
    expect(nameOf(state({ peers: { anna: linked(`${signs}אמא`) } }), nothing, 'anna', '').name).toBe('אמא');
    expect(nameOf(state(), nothing, 'anna', '👩\u200d💻').name).toBe('👩\u200d💻');
  });

  it.each([
    ['пробелы', '   '],
    ['корейский заполнитель', '\u3164\u3164'],
    ['нулевая ширина и метки направления', '\u200b\u200e\u202e'],
    ['пустой шрифт Брайля', '\u2800'],
    ['одни знаки над буквой', '\u0301\u0301'],
    ['пусто', ''],
  ])('пустое на вид имя именем не считается: %s', (_name, blank) => {
    expect(nameOf(state({ peers: { anna: linked(blank) } }), nothing, 'anna', 'Аня').name).toBeNull();
    expect(nameOf(state(), nothing, 'anna', blank).name).toBeNull();
  });

  it('обычные имена проходят как есть', () => {
    for (const name of ['Аня', 'أحمد', 'דנה', '李雷', '🦊', 'O’Брайен', 'नेहा'])
      expect(nameOf(state(), nothing, 'anna', name).name).toBe(name);
  });
});

it('кого впустить, чтобы сообщение было кому прочитать: просящихся, пока моего ключа нет ни у кого и ссылки у меня нет', () => {
  const peers = { ann: linked('Аня'), gleb: byCode('Глеб') };
  const view = { rcp: [], ask: ['gleb'], tiles: tilesOf({ gleb: 'waiting' }) };
  const names = (more: Parameters<typeof state>[0] = {}) =>
    unadmitted(state({ hasLink: false, peers, view, ...more }));
  expect(names()).toEqual(['Глеб']);
  // Сообщение их не ждёт: прочтут потом по моему ответу — или ключ уже есть у другого.
  expect(names({ hasLink: true })).toEqual([]);
  expect(names({ view: { ...view, rcp: ['ann'] } })).toEqual([]);
  // Меня самого ещё не впустили: вошедшего раньше впускать не мне, вошедшего позже — мне.
  const waiting = { view: { ...view, ask: ['ann', 'gleb'], overall: 'waiting' as const } };
  expect(names({ ...waiting, elders: new Set(['ann']) })).toEqual(['Глеб']);
  // Модуль не работает — и впускать не предлагают.
  expect(names({ phase: 'rejoining' })).toEqual([]);
});
