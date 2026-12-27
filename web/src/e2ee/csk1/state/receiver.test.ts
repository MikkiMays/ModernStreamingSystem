// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { cardOf, type Harness, hidOf, keyOf, ME, metrics, range, row, snapshotOf, started } from './testing';
import type { Ms, View, WorkerEvent } from './types';

const worker = (event: WorkerEvent) => ({ type: 'worker' as const, event });
const firstOpen = (n: number, g: number, openedAt: Ms) =>
  worker({ kind: 'first-open', from: row(n), g, openedAt });

/** Что сейчас стоит у воркера: сроки ключей строки `n` по номеру поколения — от мига `from`. */
function keys(h: Harness, n: number, from: Ms = 0): Record<number, { silent: Ms | null; drop: Ms | null }> {
  const now: ReturnType<typeof keys> = {};
  const rel = (at: Ms | null) => (at === null ? null : at - from);
  for (const { effect } of h.timed) {
    if (effect.type === 'receive.set' && effect.from === row(n))
      now[effect.g] = { silent: rel(effect.silentAt), drop: rel(effect.dropAt) };
    if (effect.type === 'receive.remove' && effect.from === row(n)) delete now[effect.g];
  }
  return now;
}
/** Какие секреты строки `n` держит оболочка. */
function secrets(h: Harness, n: number): number[] {
  const live = new Set<number>();
  for (const { effect } of h.timed) {
    if ((effect.type === 'secret.keep' || effect.type === 'secret.derive') && effect.from === row(n))
      live.add(effect.g);
    if (effect.type === 'secret.drop' && effect.from === row(n)) live.delete(effect.g);
  }
  return [...live].sort((a, b) => a - b);
}
const clean = { silent: null, drop: null };
const reads = (h: Harness, from: Ms) =>
  h.timed.flatMap(({ at, effect }) => (effect.type === 'read.snapshot' && at >= from ? [at - from] : []));
const warnings = (h: Harness): View['warnings'] => h.machine.view().warnings;

describe('получатель: принятие тела (§8.2)', () => {
  it('первое принятое тело: секрет сохранён, ключ поставлен без сроков', () => {
    const h = started([1]);
    expect(h.feed(keyOf(1, 3, { run: 2 }))).toEqual([
      { type: 'secret.keep', from: row(1), g: 3, run: 2 },
      { type: 'receive.set', from: row(1), g: 3, silentAt: null, dropAt: null },
    ]);
  });

  it('опора: без своей записи, без пакета и с неоткрывшимся пакетом — отказ, и состояние прежнее', () => {
    const h = started([1]);
    for (const box of ['opened', 'failed', 'absent'] as const)
      expect(h.feed(keyOf(1, 5, { mine: false, box }))).toEqual([{ type: 'metric', name: 'no_base' }]);
    for (const box of ['failed', 'absent'] as const)
      expect(h.feed(keyOf(1, 5, { box }))).toEqual([{ type: 'metric', name: 'no_base' }]);
    // Номер отвергнутого тела не запомнен: поколение младше принимается.
    h.feed(keyOf(1, 1));
    expect(secrets(h, 1)).toEqual([1]);
  });

  it('[Р2] то же тело второй раз — ничего; прежнее после нового — stale; то же поколение с другим телом — equivocation', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    expect(h.feed(keyOf(1, 1))).toEqual([]);
    h.feed(keyOf(1, 2));
    expect(h.feed(keyOf(1, 1))).toEqual([{ type: 'metric', name: 'stale' }]);
    expect(h.feed(keyOf(1, 2, { hash: 'other' }))).toEqual([{ type: 'metric', name: 'equivocation' }]);
    expect(h.feed(keyOf(1, 2, { run: 1 }))).toEqual([{ type: 'metric', name: 'equivocation' }]);
    expect(secrets(h, 1)).toEqual([1, 2]);
  });

  it('пакет не открылся — box_fail; повторная выдача того же тела с пакетом — секрет сохранён', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    expect(h.feed(keyOf(1, 2, { box: 'failed' }))).toEqual([{ type: 'metric', name: 'box_fail' }]);
    expect(h.feed(keyOf(1, 2, { box: 'absent' }))).toEqual([]);
    expect(metrics(h.feed(keyOf(1, 2, { box: 'failed' })))).toEqual(['box_fail']);
    expect(h.feed(keyOf(1, 2))).toContainEqual({ type: 'secret.keep', from: row(1), g: 2, run: 2 });
    expect(Object.keys(keys(h, 1))).toEqual(['1', '2']);
  });

  it('меня в списке нет: пакет не принимается, все ключи отправителя живут не дольше 6 с', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    h.feed(keyOf(1, 2, { run: 1, box: 'absent' }));
    const at = h.now();
    expect(h.feed(keyOf(1, 3, { mine: false, box: 'opened' }))).toEqual([
      { type: 'receive.set', from: row(1), g: 1, silentAt: null, dropAt: at + 6000 },
      { type: 'receive.set', from: row(1), g: 2, silentAt: null, dropAt: at + 6000 },
    ]);
    // Повтор того же тела с пакетом его тоже не отдаёт.
    expect(h.feed(keyOf(1, 3, { mine: false, box: 'opened' }))).toEqual([]);
    h.advance(5999);
    expect(secrets(h, 1)).toEqual([1, 2]);
    expect(h.advance(1)).toEqual([
      { type: 'receive.remove', from: row(1), g: 1 },
      { type: 'secret.drop', from: row(1), g: 1 },
      { type: 'receive.remove', from: row(1), g: 2 },
      { type: 'secret.drop', from: row(1), g: 2 },
    ]);
  });

  it('[Р4] от своей строки и от ушедшей — молча отброшено', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1));
    expect(h.feed({ ...keyOf(1, 2), from: ME } as never)).toEqual([]);
    h.feed(snapshotOf(2, [2]));
    h.advance(1000);
    expect(secrets(h, 1)).toEqual([]);
    expect(h.feed(keyOf(1, 2))).toEqual([]);
  });

  it('без закреплённой карточки и с чужой карточкой — sig_card', () => {
    const h = started([1]);
    expect(h.feed(keyOf(2, 1))).toEqual([{ type: 'metric', name: 'sig_card' }]);
    expect(h.feed(keyOf(1, 1, { helloId: 'hello-other' }))).toEqual([{ type: 'metric', name: 'sig_card' }]);
  });

  it('негодный разбор — bad_input, а не исключение', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    const list = [hidOf(2), hidOf(3)];
    for (const bad of [
      keyOf(1, 0, { run: 0 }),
      keyOf(1, 2, { run: 0 }),
      keyOf(1, 2, { run: 3 }),
      keyOf(1, 2, { to: range(10, 65), mine: false }),
      keyOf(1, 2, { list: [...list].reverse() }),
      keyOf(1, 2, { list: [hidOf(2), hidOf(2)] }),
      keyOf(1, 2, { to: [1] }),
      // Наибольшее число занято просьбой «начните свежее» (§9.1): поколением оно не бывает.
      keyOf(1, 0xffff_ffff),
    ])
      expect(h.feed(bad), JSON.stringify(bad)).toEqual([{ type: 'metric', name: 'bad_input' }]);
    expect(secrets(h, 1)).toEqual([1]);
  });
});

describe('получатель: вывод вперёд (§8.2, 5б)', () => {
  const absent = (run: number) => ({ run, box: 'absent' as const });

  it('в том же отрезке — от наибольшего секрета, на 64 поколения и не дальше', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    expect(h.feed(keyOf(1, 2, absent(1)))[0]).toEqual({
      type: 'secret.derive',
      from: row(1),
      base: 1,
      g: 2,
      run: 1,
    });
    expect(h.feed(keyOf(1, 5, absent(1)))[0]).toMatchObject({ type: 'secret.derive', base: 2, g: 5 });
    expect(h.feed(keyOf(1, 69, absent(1)))[0]).toMatchObject({ type: 'secret.derive', base: 5, g: 69 });
    expect(h.feed(keyOf(1, 134, absent(1)))).toEqual([]);
    // Поколения между ними не хранятся.
    expect(secrets(h, 1)).toEqual([1, 2, 5, 69]);
  });

  it('[§14] через границу отрезка не выводится, даже если номер секрета не меньше начала отрезка', () => {
    const h = started([1]);
    h.feed(keyOf(1, 5, { run: 1 }));
    // Отрезок назван начавшимся раньше моего секрета, но секрет — прежнего отрезка.
    expect(h.feed(keyOf(1, 7, absent(4)))).toEqual([]);
    expect(h.feed(keyOf(1, 8, absent(4)))).toEqual([]);
    expect(secrets(h, 1)).toEqual([5]);
    h.feed(keyOf(1, 9, { run: 4 }));
    expect(h.feed(keyOf(1, 10, absent(4)))[0]).toMatchObject({ type: 'secret.derive', base: 9, run: 4 });
  });

  it('снятый секрет основанием не бывает', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    h.feed(keyOf(1, 2, { ...absent(1), mine: false }));
    h.advance(5999);
    expect(secrets(h, 1)).toEqual([1]);
    h.advance(1);
    expect(secrets(h, 1)).toEqual([]);
    expect(h.feed(keyOf(1, 3, absent(1)))).toEqual([]);
  });
});

describe('получатель: сроки прежних ключей (§8.3)', () => {
  it('продолженное: 12 с от установки, 10 с от первого кадра; самый новый ключ срока не имеет', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    const at = h.now();
    h.feed(keyOf(1, 2, { run: 1 }));
    expect(keys(h, 1, at)).toEqual({ 1: { silent: null, drop: 12_000 }, 2: clean });
    h.advance(500);
    h.feed(firstOpen(1, 2, h.now() - 100));
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 10_400 });
    h.advance(20_000);
    expect(keys(h, 1, at)).toEqual({ 2: clean });
    expect(secrets(h, 1)).toEqual([2]);
  });

  it('свежее: 6 с от установки, 2 с от первого кадра', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    const at = h.now();
    h.feed(keyOf(1, 2));
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 6000 });
    h.advance(250);
    h.feed(firstOpen(1, 2, h.now()));
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 2250 });
    h.advance(2000);
    expect(keys(h, 1, at)).toEqual({ 2: clean });
  });

  it('продолженное поколение нового отрезка: прежний отрезок живёт как при свежем — оно было между ними', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    const at = h.now();
    h.feed(keyOf(1, 3, { run: 2 }));
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 6000 });
    h.feed(firstOpen(1, 3, at));
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 2000 });
  });

  it('сроки только приближаются; первый кадр считается один раз и не из будущего', () => {
    const h = started([1]);
    h.feed(keyOf(1, 1));
    const at = h.now();
    h.feed(keyOf(1, 2));
    h.advance(1000);
    h.feed(keyOf(1, 3, { run: 2 }));
    expect(keys(h, 1, at)).toEqual({
      1: { silent: null, drop: 6000 },
      2: { silent: null, drop: 13_000 },
      3: clean,
    });
    h.feed(firstOpen(1, 3, h.now() + 60_000));
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 3000 });
    expect(keys(h, 1, at)[2]).toEqual({ silent: null, drop: 11_000 });
    h.advance(100);
    expect(h.feed(firstOpen(1, 3, h.now()))).toEqual([]);
    // О ключе, которого нет, и о строке, которой нет.
    expect(h.feed(firstOpen(1, 9, h.now()))).toEqual([]);
    expect(h.feed(firstOpen(7, 1, h.now()))).toEqual([]);
  });

  it('[Р1] хозяин опоздал — сроки в действиях те же, а не от его прихода', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2] }));
    const at = h.now();
    h.feed(keyOf(1, 2, { to: [2] }));
    h.feed(firstOpen(1, 2, at + 100), at + 1500);
    expect(keys(h, 1, at)[1]).toEqual({ silent: null, drop: 2100 });
    h.feed(snapshotOf(2, [1]));
    h.feed({ type: 'tick' }, at + 4500);
    // Строка 2 пропала в 1500, ушла в 2500 — молчать ключу в 7500.
    expect(keys(h, 1, at)).toEqual({ 2: { silent: 7500, drop: null } });
  });

  it('[Р3] сорок поколений за секунду — живых секретов 16', () => {
    const h = started([1]);
    const seen: string[] = [];
    for (let g = 1; g <= 40; g++) {
      seen.push(...metrics(h.feed(keyOf(1, g))));
      h.advance(25);
    }
    expect(secrets(h, 1)).toEqual(range(25, 16));
    expect(Object.keys(keys(h, 1)).map(Number)).toEqual(range(25, 16));
    expect(seen).toEqual(Array(24).fill('secrets_cap'));
  });
});

describe('получатель: симметрия (§6 п. 6)', () => {
  it('ключи строки вне Rcp хранятся, но не ставятся; вошла — ставятся все живые; ушла — сняты все', () => {
    const h = started([1], { linked: false });
    h.feed(keyOf(1, 1));
    const at = h.now();
    h.feed(keyOf(1, 2));
    expect(secrets(h, 1)).toEqual([1, 2]);
    expect(h.take('receive.set')).toEqual([]);
    h.feed({ type: 'approve', member: row(1) });
    expect(keys(h, 1, at)).toEqual({ 1: { silent: null, drop: 6000 }, 2: clean });
    h.feed(snapshotOf(2, []));
    expect(secrets(h, 1)).toEqual([1, 2]);
    h.take('receive.remove');
    h.advance(1000);
    expect(h.take('receive.remove').map(({ g }) => g)).toEqual([1, 2]);
    expect(h.take('secret.drop').map(({ g }) => g)).toEqual([1, 2]);
    expect(h.advance(60_000).filter(({ type }) => type.startsWith('receive'))).toEqual([]);
  });

  it('открепление строки, которая не была получателем, снимает её секреты', () => {
    const h = started([]);
    h.feed(snapshotOf(2, [], { door: [1] }));
    h.feed(cardOf(1, { linked: false }));
    h.feed(keyOf(1, 4));
    h.feed(snapshotOf(3, []));
    h.advance(60_000);
    expect(secrets(h, 1)).toEqual([]);
    expect(h.take('receive.remove')).toEqual([]);
  });

  it('конец работы: ключи приёма сняты в самой остановке', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1));
    h.feed(keyOf(2, 1));
    const effects = h.feed(snapshotOf(2, [1, 2], { self: 'absent' }));
    expect(effects.filter(({ type }) => type === 'receive.remove')).toEqual([
      { type: 'receive.remove', from: row(1), g: 1 },
      { type: 'receive.remove', from: row(2), g: 1 },
    ]);
    expect(warnings(h)).toEqual([]);
  });
});

describe('получатель: чистый список (§8.3, инвариант 16)', () => {
  /** Отправитель 1 числит меня и строку 2; прошло 10 с. */
  function listed(to = [2], inside = [1, ...to]): Harness {
    const h = started(inside);
    h.feed(keyOf(1, 1, { to }));
    h.advance(10_000);
    return h;
  }

  it('[Р4] своя запись и записи тех, кто внутри, чисты', () => {
    const h = listed();
    h.advance(60_000);
    expect(keys(h, 1)).toEqual({ 1: clean });
    expect(h.take('read.snapshot')).toEqual([]);
  });

  it('строка пропала — срок сразу от снимка; ушла — на секунду позже', () => {
    const h = listed();
    const at = h.now();
    h.feed(snapshotOf(2, [1]));
    expect(keys(h, 1, at)[1]).toEqual({ silent: 5000, drop: null });
    h.advance(999);
    expect(keys(h, 1, at)[1]).toEqual({ silent: 5000, drop: null });
    h.advance(1);
    expect(keys(h, 1, at)[1]).toEqual({ silent: 6000, drop: null });
    h.advance(4999);
    expect(metrics(h.log)).toEqual([]);
    expect(warnings(h)).toEqual([]);
    h.take('read.snapshot');
    expect(metrics(h.advance(1))).toEqual(['list_unclean:departed']);
    expect(h.take('read.snapshot')).toHaveLength(1);
    expect(warnings(h)).toEqual([{ sender: row(1), hid: hidOf(2), name: 'name-2', reason: 'departed' }]);
    // Один раз на случай, сколько бы он ни длился.
    expect(metrics(h.advance(60_000))).toEqual([]);
  });

  it('строка вернулась через 900 мс — срок снят; пропала снова — срок новый', () => {
    const h = listed();
    h.feed(snapshotOf(2, [1]));
    h.advance(900);
    h.feed(snapshotOf(3, [1, 2]));
    expect(keys(h, 1)).toEqual({ 1: clean });
    h.advance(50);
    const at = h.now();
    h.feed(snapshotOf(4, [1], { door: [2] }));
    expect(keys(h, 1, at)[1]).toEqual({ silent: 5000, drop: null });
  });

  it('тело с ушедшим, принятое через минуту после его ухода, молчит сразу', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1));
    h.feed(snapshotOf(2, [1]));
    h.advance(1000);
    const goneAt = h.now();
    h.advance(60_000);
    const effects = h.feed(keyOf(1, 2, { to: [2] }));
    expect(keys(h, 1, goneAt)[2]).toEqual({ silent: 5000, drop: null });
    expect(metrics(effects)).toEqual(['list_unclean:departed']);
    // Прежний отрезок чист и до своего срока открывает.
    expect(keys(h, 1, goneAt)[1]).toEqual({ silent: null, drop: 66_000 });
    // Карточка строки 2 откреплена, но память о ней прежняя.
    expect(h.machine.pinned(row(2))).toBeNull();
    expect(warnings(h)[0]).toMatchObject({ name: 'name-2', reason: 'departed' });
  });

  it('новое тело того же и нового отрезка срок записи заново не начинает', () => {
    const h = listed();
    const at = h.now();
    h.feed(keyOf(1, 2, { run: 1, to: [2, 9] }));
    expect(keys(h, 1, at)[2]).toEqual({ silent: 5000, drop: null });
    h.advance(2000);
    h.feed(keyOf(1, 3, { run: 1, to: [2, 9] }));
    h.advance(1000);
    h.feed(keyOf(1, 4, { to: [9] }));
    expect(keys(h, 1, at)[4]).toEqual({ silent: 5000, drop: null });
    h.advance(3000);
    h.feed(keyOf(1, 5, { to: [9] }));
    // Запись пропадала из списка и вернулась — срок всё тот же.
    h.feed(keyOf(1, 6, { to: [2] }));
    expect(keys(h, 1, at)[6]).toEqual(clean);
    h.feed(keyOf(1, 7, { to: [9] }));
    expect(keys(h, 1, at)[7]).toEqual({ silent: 5000, drop: null });
  });

  it('список — последнего тела отрезка: чистое тело снимает молчание со всех его ключей', () => {
    const h = listed();
    const at = h.now();
    h.feed(keyOf(1, 2, { run: 1, to: [2, 9] }));
    h.advance(6000);
    expect(keys(h, 1, at)[1]!.silent).toBe(5000);
    expect(warnings(h)).toEqual([{ sender: row(1), hid: hidOf(9), name: null, reason: 'unknown' }]);
    h.feed(keyOf(1, 3, { run: 1, to: [2] }));
    expect(keys(h, 1, at)).toMatchObject({ 1: { silent: null }, 2: { silent: null }, 3: clean });
    expect(warnings(h)).toEqual([]);
  });

  it('незнакомая запись стала чистой, когда строка вошла и пришла её карточка; снова нечиста — срок новый', () => {
    const h = listed();
    h.feed(keyOf(1, 2, { run: 1, to: [2, 9] }));
    h.advance(3000);
    h.feed(snapshotOf(2, [1, 2, 9]));
    expect(keys(h, 1)[2]!.silent).not.toBeNull();
    h.feed(cardOf(9));
    expect(keys(h, 1)[2]).toEqual(clean);
    h.advance(1000);
    const at = h.now();
    h.feed(snapshotOf(3, [1, 2]));
    expect(keys(h, 1, at)[2]).toEqual({ silent: 5000, drop: null });
  });

  it('две нечистые записи: ранняя стала чистой — срок отодвинулся к поздней', () => {
    const h = listed();
    const at = h.now();
    h.feed(keyOf(1, 2, { run: 1, to: [2, 8] }));
    h.advance(1500);
    h.feed(keyOf(1, 3, { run: 1, to: [2, 8, 9] }));
    expect(keys(h, 1, at)[3]).toEqual({ silent: 5000, drop: null });
    h.feed(snapshotOf(2, [1, 2, 8]));
    h.feed(cardOf(8));
    expect(keys(h, 1, at)[3]).toEqual({ silent: 6500, drop: null });
  });

  it('каждая запись показана предупреждением в свой срок', () => {
    const h = listed();
    h.feed(keyOf(1, 2, { run: 1, to: [2, 8] }));
    h.advance(1500);
    h.feed(keyOf(1, 3, { run: 1, to: [2, 8, 9] }));
    h.advance(3500);
    expect(warnings(h).map(({ hid }) => hid)).toEqual([hidOf(8)]);
    h.advance(1500);
    expect(warnings(h).map(({ hid }) => hid)).toEqual([hidOf(8), hidOf(9)]);
  });

  it('строка с карточкой, но у двери — «не внутри»', () => {
    const h = listed();
    h.feed(snapshotOf(2, [1, 2], { door: [9] }));
    h.feed(cardOf(9));
    h.feed(keyOf(1, 2, { run: 1, to: [2, 9] }));
    expect(metrics(h.advance(5000))).toEqual(['list_unclean:outside']);
    expect(warnings(h)).toEqual([{ sender: row(1), hid: hidOf(9), name: 'name-9', reason: 'outside' }]);
  });

  it('нечист список одного отрезка — молчат ключи только его', () => {
    const h = listed();
    h.feed(keyOf(1, 2, { to: [2, 9] }));
    h.advance(1000);
    h.feed(keyOf(1, 3, { to: [2] }));
    expect(keys(h, 1)).toMatchObject({ 1: { silent: null }, 3: clean });
    expect(keys(h, 1)[2]!.silent).not.toBeNull();
  });

  it('нечист только прежний отрезок — его ключи молчат в срок, а отправителя не обвиняют', () => {
    const h = listed();
    const at = h.now();
    h.feed(snapshotOf(2, [1]));
    h.advance(1200);
    // Честный ответ на уход: свежее поколение без ушедшего. Кадров нет, и прежний ключ живёт дольше пяти секунд.
    h.feed(keyOf(1, 2, { to: [] }));
    h.take('read.snapshot');
    h.advance(4000);
    expect(keys(h, 1, at)).toEqual({ 1: { silent: 6000, drop: 7200 }, 2: clean });
    const seen: number[] = [];
    for (let i = 0; i < 400; i++) {
      h.advance(10);
      seen.push(warnings(h).length);
    }
    expect(Math.max(...seen)).toBe(0);
    expect(metrics(h.log)).toEqual([]);
    expect(h.take('read.snapshot')).toEqual([]);
  });

  it('список последнего тела нечист — предупреждение прежнее, сколько бы ни было чистых прежних', () => {
    const h = listed();
    h.feed(keyOf(1, 2, { to: [2, 9] }));
    expect(metrics(h.advance(4999))).toEqual([]);
    expect(metrics(h.advance(1))).toEqual(['list_unclean:unknown']);
    expect(warnings(h)).toEqual([{ sender: row(1), hid: hidOf(9), name: null, reason: 'unknown' }]);
    // Новое тело без этой записи — и предупреждения нет, хотя прежний ключ ещё не снят.
    h.feed(keyOf(1, 3, { to: [2] }));
    expect(keys(h, 1)[2]!.silent).not.toBeNull();
    expect(warnings(h)).toEqual([]);
  });

  it('сроки отключённого ключа обновляются, как у всех: новому воркеру его поставят с последними', () => {
    const h = listed();
    h.feed(worker({ kind: 'exhausted', from: row(1), g: 1 }));
    const at = h.now();
    h.feed(snapshotOf(2, [1]));
    expect(keys(h, 1, at)[1]).toEqual({ silent: 5000, drop: null });
    h.feed(keyOf(1, 2));
    expect(keys(h, 1, at)[1]).toEqual({ silent: 5000, drop: 6000 });
  });

  it('о записи отправителя вне Rcp молчат, но её срок идёт: вошёл — ключи молчат сразу', () => {
    const h = started([1, 2], { cards: [2] });
    h.feed(cardOf(1, { linked: false }));
    h.feed(keyOf(1, 1, { to: [9] }));
    const at = h.now();
    h.advance(20_000);
    expect(metrics(h.log)).toEqual([]);
    expect(warnings(h)).toEqual([]);
    expect(metrics(h.feed({ type: 'approve', member: row(1) }))).toEqual(['list_unclean:unknown']);
    expect(keys(h, 1, at)[1]).toEqual({ silent: 5000, drop: null });
    expect(warnings(h)).toHaveLength(1);
  });
});

describe('получатель: перечитывание снимка (§8.3)', () => {
  it('незнакомая запись: снимок сразу и раз в секунду, не дольше 30 с; та же запись окна не продлевает', () => {
    const h = started([1, 2]);
    h.advance(10_000);
    const at = h.now();
    expect(h.feed(keyOf(1, 1, { to: [9] }))).toContainEqual({ type: 'read.snapshot' });
    h.advance(3000);
    h.feed(keyOf(1, 2, { to: [9] }));
    h.feed(keyOf(2, 1, { to: [9] }));
    h.advance(60_000);
    expect(reads(h, at)).toEqual(range(0, 31).map((n) => n * 1000));
    // Новая незнакомая запись — новое окно.
    const again = h.now();
    h.feed(keyOf(1, 3, { to: [10] }));
    h.advance(60_000);
    expect(reads(h, again)).toHaveLength(31);
  });

  it('запись стала чистой — чтения кончились; тем же мигом, что и первое, читаются недостающие карточки', () => {
    const h = started([1]);
    h.advance(10_000);
    h.feed(snapshotOf(2, [1], { door: [9] }));
    const at = h.now();
    expect(h.feed(keyOf(1, 1, { to: [9] }))).toContainEqual(
      expect.objectContaining({ type: 'read.cards', members: [row(9)] }),
    );
    h.advance(2500);
    h.feed(snapshotOf(3, [1, 9]));
    h.feed(cardOf(9));
    h.advance(60_000);
    expect(reads(h, at)).toEqual([0, 1000, 2000]);
  });

  it('запись, нечистая только в прежнем отрезке, чтений не вызывает; незнакомая в последнем теле — вызывает', () => {
    const h = started([1, 2]);
    h.feed(snapshotOf(2, [1, 2], { door: [9] }));
    h.feed(cardOf(9));
    h.feed(snapshotOf(3, [1, 2, 9]));
    h.feed(keyOf(1, 1, { to: [2, 9] }));
    h.feed(keyOf(1, 2, { to: [2] }));
    h.advance(1000);
    h.take('read.snapshot');
    const at = h.now();
    h.feed(snapshotOf(4, [1, 2]));
    h.advance(500);
    expect(reads(h, at)).toEqual([]);
    h.feed(keyOf(1, 3, { run: 2, to: [2, 10] }));
    expect(reads(h, at)).toEqual([500]);
  });

  it('срок записи прежнего отрезка чтений не возобновляет, даже если между ними сбит шаг', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2, 9] }));
    const at = h.now();
    // Страница опоздала на 300 мс, и чтения с тех пор идут не в такт со сроками записей.
    h.feed({ type: 'tick' }, at + 1300);
    h.advance(3200);
    expect(reads(h, at)).toEqual([0, 1300, 2300, 3300, 4300]);
    h.feed(keyOf(1, 2, { to: [2] }));
    h.advance(20_000);
    expect(reads(h, at)).toHaveLength(5);
  });

  it('новое тело чисто — чтения кончились, хотя прежний отрезок ещё жив', () => {
    const h = started([1, 2]);
    h.advance(10_000);
    const at = h.now();
    h.feed(keyOf(1, 1, { to: [2, 9] }));
    h.advance(1500);
    h.feed(keyOf(1, 2, { to: [2] }));
    h.advance(4000);
    expect(secrets(h, 1)).toEqual([1, 2]);
    expect(reads(h, at)).toEqual([0, 1000]);
  });

  it('уход строки из списка: чтений нет вовсе — этот же снимок о нём и сказал', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2] }));
    h.feed(keyOf(2, 1, { to: [1] }));
    h.advance(10_000);
    const at = h.now();
    h.feed(snapshotOf(2, [1]));
    // Срок записи при этом пошёл как обычно: сперва от снимка, потом от мига ухода.
    expect(keys(h, 1, at)[1]!.silent).toBe(5000);
    h.advance(5999);
    expect(keys(h, 1, at)[1]!.silent).toBe(6000);
    expect(reads(h, at)).toEqual([]);
  });

  it('пока у одной строки идёт секунда ухода, незнакомая запись рядом чтений не лишается', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2] }));
    h.advance(10_000);
    const at = h.now();
    h.feed(snapshotOf(2, [1]));
    h.advance(300);
    h.feed(keyOf(1, 2, { run: 1, to: [2, 9] }));
    h.advance(1000);
    expect(reads(h, at)).toEqual([300, 1300]);
  });
});

describe('получатель: цена опоздания [Р3]', () => {
  /**
   * Сколько раз машина заглянула в свои таблицы за один вызов, проспавший все сроки: `senders` отправителей, у каждого
   * `runs` свежих поколений подряд, в списке каждого 62 прежние незнакомые записи и одна новая. Предупреждения к этому
   * времени уже стоят, а сроки всё идут. Считаются обращения, а не миллисекунды: они одни на любой машине.
   */
  function lateTick(senders: number, runs: number, leavers = 0): { looked: number; fired: number } {
    const h = started(range(1, senders));
    for (let g = 1; g <= runs; g++) {
      for (const n of range(1, senders)) {
        h.feed(keyOf(n, g, { to: [...range(100 * n, 62), 50_000 + 100 * n + g] }));
        h.advance(10);
      }
    }
    h.feed(snapshotOf(2, range(1 + leavers, senders - leavers)));
    const timers = () => (h.machine.debug() as { timers: { live: number } }).timers.live;
    const before = timers();
    const look = vi.spyOn(Map.prototype, 'get');
    h.machine.feed({ type: 'tick', at: h.now() + 7000 });
    const looked = look.mock.calls.length;
    look.mockRestore();
    return { looked, fired: before - timers() };
  }

  it('работа одного срока не растёт ни с числом сроков, ни с числом отправителей', () => {
    const few = lateTick(4, 4);
    const perTimer = few.looked / few.fired;
    for (const [senders, runs] of [
      [4, 16],
      [16, 4],
      [16, 16],
    ] as const) {
      const many = lateTick(senders, runs);
      expect(many.fired, `${senders} ${runs}`).toBeGreaterThan(3 * few.fired);
      expect(many.looked / many.fired, `${senders} ${runs}`).toBeLessThan(1.5 * perTimer);
    }
  });

  /**
   * Лестница сроков: список каждого отправителя растёт на одну незнакомую запись за тело, поэтому срок у каждой записи
   * свой; потом его целиком несут ещё `runs - 1` свежих поколений. Машина — накануне первого из сроков.
   */
  function staircase(senders: number, runs: number, entries: number): Harness {
    const h = started(range(1, senders));
    for (let g = 1; g < entries + runs; g++) {
      for (const n of range(1, senders)) {
        const to = range(1000 * n, Math.min(g, entries));
        h.feed(keyOf(n, g, { run: g <= entries ? 1 : g, to }));
      }
      h.advance(2);
    }
    return h;
  }

  it('лестница сроков: работа одного опоздавшего вызова — не больше постоянной на запись каждого списка', () => {
    const cost = [
      [4, 4, 8],
      [4, 4, 60],
      [16, 4, 60],
      [4, 16, 60],
    ].map(([senders, runs, entries]) => {
      const h = staircase(senders!, runs!, entries!);
      const look = vi.spyOn(Map.prototype, 'get');
      h.machine.feed({ type: 'tick', at: h.now() + 5000 });
      const looked = look.mock.calls.length;
      look.mockRestore();
      expect(warnings(h).length + h.machine.view().warningsMore).toBe(senders! * entries!);
      return looked / (senders! * runs! * entries!);
    });
    expect(Math.max(...cost)).toBeLessThan(12);
  });

  it('лестница сроков: опоздавший вызов приходит туда же, что и вовремя пришедшие, — и посреди лестницы', () => {
    // Ступени идут через две миллисекунды: вызов приходится и на саму ступень, и на миг перед ней.
    for (const late of [4960, 4971, 4990, 5000]) {
      const [punctual, tardy] = [staircase(2, 3, 20), staircase(2, 3, 20)];
      punctual.log.length = tardy.log.length = 0;
      punctual.advance(late);
      tardy.feed({ type: 'tick' }, tardy.now() + late);
      const end = (h: Harness) => ({
        view: h.machine.view(),
        silent: [1, 2].map((n) => keys(h, n)),
        said: metrics(h.log).filter((name) => name.startsWith('list_unclean')),
      });
      expect(end(tardy), `${late}`).toEqual(end(punctual));
      expect(end(tardy).said).toEqual(['list_unclean:unknown', 'list_unclean:unknown']);
      // Следующая ступень — снова в свой миг, хотя прежние пройдены одним вызовом.
      punctual.advance(5);
      tardy.advance(5);
      expect(end(tardy), `${late}`).toEqual(end(punctual));
    }
  });

  it('уход и срок его записи проспаны одним вызовом — о молчании сказано в нём же', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2] }));
    h.advance(10_000);
    h.feed(snapshotOf(2, [1]));
    expect(metrics(h.feed({ type: 'tick' }, h.now() + 6000))).toContain('list_unclean:departed');
    expect(warnings(h)).toMatchObject([{ sender: row(1), hid: hidOf(2), reason: 'departed' }]);
  });

  it('уход пересчитывает только списки с ушедшим: сколько бы их ни пришлось на один вызов', () => {
    const calm = lateTick(16, 16);
    // У ушедших и сроков меньше, и работы: дороже спокойного такой вызов не бывает.
    expect(lateTick(16, 16, 12).looked).toBeLessThan(calm.looked);
  });
});

describe('получатель: действия одного вызова', () => {
  it('опоздавший вызов называет каждый ключ один раз — с последними сроками', () => {
    const inside = range(1, 40);
    const h = started(inside);
    for (let g = 1; g <= 16; g++)
      for (const n of inside.slice(0, 8)) h.feed(keyOf(n, g, { run: 1, to: inside.filter((m) => m !== n) }));
    // Строки пропадают вразнобой, и каждый уход сдвигает сроки у всех ключей.
    for (let gone = 1; gone <= 30; gone++) {
      h.feed(snapshotOf(1 + gone, inside.slice(0, 40 - gone)));
      h.advance(20);
    }
    const effects = h.feed({ type: 'tick' }, h.now() + 2000);
    const slots = effects.flatMap((one) => (one.type === 'receive.set' ? [`${one.from} ${one.g}`] : []));
    expect(slots.length).toBeGreaterThan(100);
    expect(new Set(slots).size).toBe(slots.length);
    expect(slots.length).toBeLessThanOrEqual(8 * 16);
  });

  it('ключи нескольких отправителей за один вызов — по возрастанию строк, а не в порядке прихода', () => {
    const h = started([1, 2, 3, 4]);
    for (const n of [3, 1, 2]) h.feed(keyOf(n, 1, { to: range(1, 4).filter((other) => other !== n) }));
    h.take('receive.set');
    h.feed(snapshotOf(2, [1, 2, 3]));
    expect(h.take('receive.set').map(({ from }) => from)).toEqual([row(1), row(2), row(3)]);
  });

  it('ключ снимают у воркера раньше, чем забывают секрет; не поставленного — и не снимают', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1));
    h.feed(keyOf(1, 2));
    const drops = h
      .advance(6000)
      .filter(({ type }) => type.startsWith('receive') || type.startsWith('secret'));
    expect(drops).toEqual([
      { type: 'receive.remove', from: row(1), g: 1 },
      { type: 'secret.drop', from: row(1), g: 1 },
    ]);
    // Семнадцатое поколение вытесняет первое тем же вызовом, в котором страница проснулась.
    h.feed(snapshotOf(2, [1, 2, 3]));
    h.feed(cardOf(3, { linked: false }));
    h.feed(keyOf(3, 1));
    h.feed(snapshotOf(3, [1, 2]));
    expect(h.advance(1000).filter((one) => 'from' in one && one.from === row(3))).toEqual([
      { type: 'secret.drop', from: row(3), g: 1 },
    ]);
  });

  it('действий опоздавшего вызова не больше, чем состояния: ключ, поставленный и снятый в нём, не назван', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1));
    h.feed(keyOf(2, 1));
    // Мой `hid` вне списка: все ключи умрут через 6 с, а вызов, в котором это случилось, пришёл через минуту.
    h.feed(keyOf(1, 2, { mine: false }));
    const effects = h.feed(keyOf(1, 3), h.now() + 60_000);
    expect(effects.filter(({ type }) => type.startsWith('receive'))).toEqual([
      { type: 'receive.remove', from: row(1), g: 1 },
      { type: 'receive.set', from: row(1), g: 3, silentAt: null, dropAt: null },
    ]);
  });
});

describe('получатель: события воркера о незнакомом [Р3]', () => {
  it('ни строка, которой нет, ни поколение, которого нет, ничего не меняют и сбоем не бывают', () => {
    const h = started([1]);
    h.feed(keyOf(1, 5));
    h.advance(1000);
    const before = JSON.stringify([h.machine.view(), h.machine.deadline(), keys(h, 1)]);
    for (const [n, g] of [
      [1, 4],
      [1, 6],
      [9, 5],
    ] as const) {
      expect(h.feed(firstOpen(n, g, h.now()))).toEqual([]);
      expect(h.feed(worker({ kind: 'exhausted', from: row(n), g }))).toEqual([]);
    }
    expect(h.feed(worker({ kind: 'no-key', from: row(9), kid: 5 }))).toEqual([]);
    expect(h.feed(worker({ kind: 'no-key', from: ME, kid: 5 }))).toEqual([]);
    // О виде, которого в договоре нет, — только метрика.
    const refused = { kind: 'key-refused', from: row(1), g: 5 } as unknown as WorkerEvent;
    expect(h.feed(worker(refused))).toEqual([{ type: 'metric', name: 'bad_input' }]);
    expect(JSON.stringify([h.machine.view(), h.machine.deadline(), keys(h, 1)])).toBe(before);
  });
});

describe('получатель: предупреждения показаны не все [Р3]', () => {
  it('первые 64 по отправителю и записи, об остальных — число; молчат при этом все ключи', () => {
    const h = started([1, 2]);
    h.feed(keyOf(2, 1, { to: range(100, 40) }));
    h.feed(keyOf(1, 1, { to: range(200, 40) }));
    h.advance(5000);
    const shown = warnings(h);
    expect(shown.map(({ sender, hid }) => `${sender} ${hid}`)).toEqual([
      ...range(200, 40).map((n) => `${row(1)} ${hidOf(n)}`),
      ...range(100, 24).map((n) => `${row(2)} ${hidOf(n)}`),
    ]);
    expect(h.machine.view().warningsMore).toBe(16);
    for (const n of [1, 2]) expect(keys(h, n)[1]!.silent).toBe(h.now());
    // Один отправитель исправился — места хватает всем.
    h.feed(keyOf(1, 2));
    expect(warnings(h)).toHaveLength(40);
    expect(h.machine.view().warningsMore).toBe(0);
    // Число остальных — тоже перемена вида.
    h.feed(keyOf(1, 3, { run: 2, to: range(100, 40) }));
    expect(h.advance(5000)).toContainEqual({ type: 'view' });
    expect(h.machine.view().warningsMore).toBe(16);
  });
});

describe('получатель: пределы сроков [Р3]', () => {
  const total = (h: Harness) =>
    (h.machine.debug() as { receiver: { terms: { pairs: number } } }).receiver.terms.pairs;
  /** Списки по 63 незнакомые записи, поколение за поколением. */
  function flood(h: Harness, n: number, count: number, first = 1000): void {
    for (let g = 1; g <= count; g++) {
      h.feed(keyOf(n, g, { to: range(first + 63 * g, 63) }));
      h.advance(1);
    }
  }

  it('две тысячи незнакомых записей одного отправителя: сроков 1024, дальше молчание сразу', () => {
    const h = started([1]);
    flood(h, 1, 32);
    expect(total(h)).toBe(1024);
    const at = h.now();
    h.feed(keyOf(1, 33, { to: [99_999] }));
    expect(keys(h, 1, at)[33]).toEqual({ silent: 0, drop: null });
    h.advance(500);
    h.feed(keyOf(1, 34, { run: 33, to: [99_999] }));
    expect(keys(h, 1, at)[34]).toEqual({ silent: 0, drop: null });
    // Известная записи срок прежний, чистый список открывает.
    h.feed(keyOf(1, 35));
    expect(keys(h, 1)[35]).toEqual(clean);
  });

  it('у устройства — 16 384 на всех отправителей; ушедший свои освобождает', () => {
    const h = started(range(1, 20));
    for (const n of range(1, 20)) flood(h, n, 17);
    expect(total(h)).toBe(16_384);
    h.feed(snapshotOf(2, range(2, 19)));
    h.advance(1000);
    expect(total(h)).toBe(16_384 - 1024);
    // Освободившееся место не даёт пяти секунд заново тому, кому его не хватило.
    const at = h.now();
    h.feed(keyOf(20, 18, { to: [99_999] }));
    expect(keys(h, 20, at)[18]).toEqual({ silent: 0, drop: null });
  });

  it('после переполнения памяти незнакомая запись нечиста сразу, а ушедшая из памяти — по её сроку', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2] }));
    h.feed(snapshotOf(2, [1, 2, ...range(10_000, 4100)]));
    h.feed(snapshotOf(3, [1]));
    h.advance(1000);
    const goneAt = h.now();
    expect(keys(h, 1, goneAt)[1]).toEqual({ silent: 5000, drop: null });
    h.feed(keyOf(1, 2, { to: [9] }));
    expect(keys(h, 1, goneAt)[2]).toEqual({ silent: 0, drop: null });
  });

  it('после переполнения памяти: о пропавшей строке — только чтение при самом молчании, о незнакомой рядом — перечитывание', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1, { to: [2] }));
    h.feed(snapshotOf(2, [1, 2, ...range(10_000, 4100)]));
    h.advance(100);
    const at = h.now();
    h.feed(snapshotOf(3, [1]));
    // Памяти нет — запись нечиста сразу, и молчание объявлено.
    expect(metrics(h.log)).toContain('list_unclean:outside');
    expect(reads(h, at)).toEqual([0]);
    h.advance(500);
    h.feed(keyOf(1, 2, { run: 1, to: [2, 9] }));
    h.advance(1200);
    expect(reads(h, at)).toEqual([0, 500, 1500]);
    // Записи объяснились, а потом появилась новая — о ней спрашивают снова.
    h.feed(keyOf(1, 3, { run: 1, to: [2, 9, 10] }));
    expect(reads(h, at)).toHaveLength(3);
    h.feed(keyOf(1, 4, { run: 4, to: [] }));
    h.advance(100);
    h.feed(keyOf(1, 5, { run: 4, to: [11] }));
    h.feed(keyOf(1, 6, { run: 4, to: [] }));
    h.advance(5000);
    h.take('read.snapshot');
    const again = h.now();
    h.feed(keyOf(1, 7, { run: 4, to: [12] }));
    h.advance(1000);
    expect(reads(h, again)).toEqual([0, 1000]);
  });
});
