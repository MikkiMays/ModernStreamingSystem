import { verifies, type EncryptionState, type EncryptionView } from '../../core/meeting-encryption';
import { shownName } from '../../core/participant-name';

/**
 * Состояние сеанса ключей → что нарисовать. Здесь нет ни React, ни времени: «длится дольше полутора секунд» решает
 * `desk.ts`, сюда приходит уже набор того, что отстояло свой срок.
 *
 * О доверии интерфейс ничего не вычисляет: кто проверен, кто получает ключ и чьего ключа нет — слова модуля состояния.
 */

/** Ключи обычно встают за доли секунды: раньше этого срока об ожидании не говорим. */
export const QUIET_MS = 1500;

/** Снимок ядра честно опаздывает: о скрытом получателе — только если он не пропал за это время. */
export const HIDDEN_MS = 5000;

/** Дольше этого «Впустить» без ответа — неудача. */
export const ADMIT_MS = 5000;

type Elapsed = ReadonlySet<string>;

/** «Карточки участника нет»; `name:*` — нет ни у кого: пока модуль не работает, кто внутри, неизвестно. */
const nameless = (id: string) => `name:${id}`;
const NAMELESS = nameless('*');

/**
 * Что и сколько должно продержаться, прежде чем человек об этом узнает. Имя условия → срок. `elapsed` — что свой срок уже
 * отстояло: запуск и возврат ключей не повод ждать его заново с именем, которого участник так и не подтвердил.
 */
export function waits(state: EncryptionState, elapsed: Elapsed = new Set()): Map<string, number> {
  const lasting = new Map<string, number>();
  if (over(state)) return lasting;
  lasting.set('entry', QUIET_MS);
  const kind = kindOf(state);
  if (kind === 'settling') lasting.set('settling', QUIET_MS);
  const view = running(state);
  if (!view) {
    lasting.set(NAMELESS, QUIET_MS);
    for (const key of elapsed)
      if (key.startsWith(nameless('')) && !state.peer(key.slice(nameless('').length)))
        lasting.set(key, QUIET_MS);
    return lasting;
  }
  for (const { member, tile } of view.tiles) {
    if (!state.peer(member)) lasting.set(nameless(member), elapsed.has(NAMELESS) ? 0 : QUIET_MS);
    if (tile === 'waiting' && view.overall !== 'waiting' && !view.ask.includes(member))
      lasting.set(`quiet:${member}`, QUIET_MS);
  }
  for (const warning of view.warnings) lasting.set(hiddenKey(warning), HIDDEN_MS);
  return lasting;
}

type Warning = EncryptionView['warnings'][number];

const hiddenKey = ({ sender, hid }: Warning) => `hidden:${sender}:${hid}`;

/**
 * Все, кого я не вижу среди получателей участника, вышли только что, и уход видело само устройство: ждём от него новый
 * ключ, а не бьём тревогу. Хоть один другой — и слова прежние. Звук и видео приостановлены в обоих случаях.
 */
const calm = (view: EncryptionView, sender: string) =>
  !view.warningsMore && view.warnings.every((warning) => warning.sender !== sender || warning.recent);

/** Отстоявшие свой срок: о других человеку ещё не говорим. */
const due = (view: EncryptionView, elapsed: Elapsed) =>
  view.warnings.filter((warning) => elapsed.has(hiddenKey(warning)));

/**
 * Вид сеанса, пока по нему можно судить об участниках, — то есть пока работает сам модуль. При запуске и возврате вида
 * ещё или уже нет; остановившийся модуль последний свой вид оставляет, но говорить по нему «Зашифровано» нечем.
 */
const running = ({ phase, view }: EncryptionState) =>
  phase === 'running' && view?.phase === 'running' && view.publish ? view : null;

/**
 * То же состояние глазами встречи: `away` — кто по снимку переподключается. Модуль ключей снимка связи не знает и зовёт
 * это «нет ключа», а помочь здесь может только их возвращение. Нет ключа только у таких да у тех, от кого после ухода
 * третьего ждём новый ({@link calm}), — общей беды с ключами нет, и «Переподключиться» предлагать не из-за чего.
 */
export function amid(state: EncryptionState, away: ReadonlySet<string>): EncryptionState {
  const view = running(state);
  const mute = view?.tiles.filter(({ tile }) => tile === 'no-key') ?? [];
  const waited = (member: string) =>
    view!.warnings.some(({ sender }) => sender === member) && calm(view!, member);
  if (!view || !mute.some(({ member }) => away.has(member) || waited(member))) return state;
  const tiles = view.tiles.map((row) =>
    row.tile === 'no-key' && away.has(row.member) ? { ...row, tile: 'reconnect' as const } : row,
  );
  const excused = mute.every(({ member }) => away.has(member) || waited(member));
  return { ...state, view: { ...view, tiles, overall: excused ? 'ok' : view.overall } };
}

/** Шифрует ли устройство уже своим ключом. Иначе сообщение ждёт первых ключей, а не смены прежних. */
export const sends = (state: EncryptionState): boolean => !!running(state)?.send?.active;

const over = ({ phase }: EncryptionState) => phase === 'failed' || phase === 'ended';

export type MarkKind = 'secured' | 'mixed' | 'unchecked' | 'settling' | 'asking' | 'nokey';

function kindOf(state: EncryptionState): MarkKind | null {
  if (over(state)) return null;
  const view = running(state);
  if (!view) return 'settling';
  if (view.overall === 'no-key') return 'nokey';
  // `waiting` модуль говорит и одинокому: опоры нет ни от кого. Впускать некому — значит, и ждать некого.
  if (view.overall === 'waiting' && view.tiles.length) return state.telegram ? 'settling' : 'asking';
  if (!view.send?.active) return 'settling';
  if (!verifies(state)) return 'unchecked';
  return view.rcp.every((id) => state.peer(id)?.linked) ? 'secured' : 'mixed';
}

/** Знак в шапке; `quiet` — место занято значком, но слов ещё нет. */
export function markOf(state: EncryptionState, elapsed: Elapsed): { kind: MarkKind; quiet: boolean } | null {
  const kind = kindOf(state);
  if (!kind) return null;
  return { kind, quiet: !elapsed.has('entry') || (kind === 'settling' && !elapsed.has('settling')) };
}

const LOUD: ReadonlySet<MarkKind | null> = new Set<MarkKind>(['mixed', 'asking', 'nokey']);

/** Что сказать диктору: переходы в «не все проверены», «ждём», «нет ключа» и возврат из них — по одному разу. */
export function heard(last: MarkKind | null, kind: MarkKind | null): MarkKind | null {
  if (!kind || kind === 'settling') return last;
  return LOUD.has(kind) || LOUD.has(last) ? kind : last;
}

export type TileNoteKind = 'hidden' | 'renewing' | 'asks' | 'quiet' | 'nokey' | 'reconnect';

/** Плашка на плитке участника. Пока не впустили меня самого, об этом говорит сцена, а не каждая плитка. */
export function tileNote(state: EncryptionState, elapsed: Elapsed, member: string): TileNoteKind | null {
  const view = running(state);
  if (!view || view.overall === 'waiting') return null;
  if (due(view, elapsed).some(({ sender }) => sender === member))
    return calm(view, member) ? 'renewing' : 'hidden';
  const tile = view.tiles.find((row) => row.member === member)?.tile;
  if (tile === 'no-key') return 'nokey';
  if (tile === 'reconnect') return 'reconnect';
  if (tile !== 'waiting') return null;
  if (view.ask.includes(member)) return 'asks';
  return elapsed.has(`quiet:${member}`) ? 'quiet' : null;
}

/** Кто вышел, а ключи участника ещё прежние: первый из таких — второе имя фразы «ждём новые ключи». */
export const partedOf = (state: EncryptionState, elapsed: Elapsed, member: string): string | null =>
  (state.view && due(state.view, elapsed).find(({ sender }) => sender === member)?.name) ?? null;

/**
 * Может ли кого-то быть не слышно из-за ключей — всегда, кроме одного случая: модуль работает, предупреждений нет, и
 * ключ есть от каждого. Пока нет связи с сервером, обещать звук и видео можно только в нём. Спрашивать — о том, что
 * сказал модуль, а не после {@link amid}: переподключается отправитель или нет, ключа от него нет.
 */
export function unkeyed(state: EncryptionState | null): boolean {
  const view = state && running(state);
  return !view || view.warnings.length > 0 || view.tiles.some(({ tile }) => tile !== 'ok');
}

/** «Без проверки» у имени: там, где не проверен никто, знак на каждой плитке ничего не сообщает — это говорит шапка. */
export function unverified(state: EncryptionState, member: string): boolean {
  return verifies(state) && state.peer(member)?.linked === false;
}

/** Просится ли участник: ему можно предложить «Впустить». */
export const asks = (state: EncryptionState, member: string) => running(state)?.ask.includes(member) ?? false;

/** Внутри ли участник по словам модуля. */
export const inside = (state: EncryptionState, id: string) =>
  running(state)?.tiles.some(({ member }) => member === id) ?? false;

/** Модуль сортирует участников по идентификатору; человеку привычнее порядок списка участников. */
function inOrder<T>(rows: readonly T[], id: (row: T) => string, order: readonly string[]): T[] {
  const place = (row: T) => {
    const at = order.indexOf(id(row));
    return at < 0 ? order.length : at;
  };
  return [...rows].sort((a, b) => place(a) - place(b));
}

/**
 * О ком спрашивать у двери. Пока не впустили меня самого, о вошедших раньше не спрашиваем: это я у них прошусь, и моё
 * нажатие ничего бы не ускорило.
 */
export function askers(state: EncryptionState, denied: ReadonlySet<string>): string[] {
  const view = running(state);
  if (!view) return [];
  return view.ask.filter((id) => !denied.has(id) && !(view.overall === 'waiting' && state.elders.has(id)));
}

const CARDS = 2;

/**
 * Вопросы у двери. Вошедший позже встаёт в конец списка участников, и карточка под рукой не подменяется новой. `room` —
 * сколько карточек сцена вынесет: в узком окне две закрыли бы её всю.
 */
export function doorOf(
  state: EncryptionState,
  denied: ReadonlySet<string>,
  order: readonly string[],
  room = CARDS,
): { cards: string[]; more: number; plain: boolean } {
  const cards = inOrder(askers(state, denied), (id) => id, order);
  return { cards: cards.slice(0, room), more: Math.max(0, cards.length - room), plain: !verifies(state) };
}

const ROWS = 6;

/**
 * Почему участник меня не слышит. `elder` — вошёл раньше и может впустить меня: ждёт не он, а я. `unkeyed` — карточка
 * пришла, но ключа у него нет и спрашивать не о чем: например, получателей слишком много.
 */
type DeafReason = 'asks' | 'elder' | 'joining' | 'unkeyed';

function deafReason(state: EncryptionState, id: string): DeafReason {
  if (asks(state, id)) return awaiting(state) && state.elders.has(id) ? 'elder' : 'asks';
  return state.peer(id) ? 'unkeyed' : 'joining';
}

export interface PanelView {
  kind: MarkKind;
  hidden: Warning[];
  hiddenMore: number;
  /** Получатели, вышедшие только что: от их отправителей ждём новых ключей. */
  renewing: Warning[];
  /** Буквально получатели ключа отправки (`view.rcp`); `null` — ключей нет вовсе или меня не впустили и он ни у кого. */
  hear: { count: number; rows: { id: string; linked: boolean }[] } | null;
  deaf: { id: string; reason: DeafReason }[];
  /** Поместились не все: остальные — во вкладке «Участники». */
  all: boolean;
  note: 'noLink' | 'telegram' | 'mixed' | null;
  /** «Без проверки» — исключение среди проверенных, а не свойство всей встречи. */
  alarming: boolean;
}

export function panelOf(
  state: EncryptionState,
  elapsed: Elapsed,
  order: readonly string[],
): PanelView | null {
  const kind = kindOf(state);
  if (!kind) return null;
  const view = running(state);
  const alarming = verifies(state);
  const hears = inOrder(view?.rcp ?? [], (id) => id, order).map((id) => ({
    id,
    linked: state.peer(id)?.linked ?? false,
  }));
  const deaf = inOrder(view?.tiles ?? [], ({ member }) => member, order)
    .filter(({ member }) => !view?.rcp.includes(member))
    .map(({ member: id }) => ({ id, reason: deafReason(state, id) }));

  // В шесть строк первыми попадают те, о ком нужно решать: просящиеся и непроверенные среди проверенных.
  const kept = new Set(
    [
      ...deaf.filter(({ reason }) => reason === 'asks'),
      ...hears.filter(({ linked }) => alarming && !linked),
      ...hears,
      ...deaf,
    ].map(({ id }) => id),
  );
  const shown = new Set([...kept].slice(0, ROWS));

  const warnings = view ? due(view, elapsed) : [];
  return {
    kind,
    hidden: warnings.filter(({ sender }) => !calm(view!, sender)),
    hiddenMore: view && warnings.length === view.warnings.length ? view.warningsMore : 0,
    renewing: warnings.filter(({ sender }) => calm(view!, sender)),
    hear:
      view && (kind !== 'asking' || hears.length > 0)
        ? { count: hears.length, rows: hears.filter(({ id }) => shown.has(id)) }
        : null,
    deaf: deaf.filter(({ id }) => shown.has(id)),
    all: kept.size > shown.size,
    note: state.telegram ? 'telegram' : !state.hasLink ? 'noLink' : kind === 'mixed' ? 'mixed' : null,
    alarming,
  };
}

export type KeyBanner =
  | { kind: 'rejoining' }
  | { kind: 'nokey' }
  | { kind: 'overflow' }
  | { kind: 'hidden'; sender: string }
  | { kind: 'renewing'; sender: string; name: string | null };

/** Одна плашка о ключах за раз: важнее та, без которой не помогут остальные. */
export function bannerOf(state: EncryptionState, elapsed: Elapsed): KeyBanner | null {
  if (state.phase === 'rejoining') return { kind: 'rejoining' };
  const view = running(state);
  if (!view) return null;
  if (view.overall === 'no-key') return { kind: 'nokey' };
  const warnings = due(view, elapsed);
  const hidden = warnings.find(({ sender }) => !calm(view, sender));
  if (hidden) return { kind: 'hidden', sender: hidden.sender };
  if (warnings[0]) return { kind: 'renewing', sender: warnings[0].sender, name: warnings[0].name };
  return view.overflow ? { kind: 'overflow' } : null;
}

/** Меня самого ещё не впустили: вместо сцены — экран ожидания. */
export const awaiting = (state: EncryptionState) => kindOf(state) === 'asking';

/** Ключа моей отправки нет ни у кого: услышать меня некому, что бы ни уходило с устройства. */
export const unheard = (state: EncryptionState) => !state.view?.rcp.length;

/**
 * Кого я ещё не впустил, а моё сообщение ждёт только этого: ключа моего нет ни у кого, и проверить вошедших ссылкой нечем.
 * Имена — из карточек: без карточки не просятся.
 */
export const unadmitted = (state: EncryptionState): string[] =>
  state.hasLink || !unheard(state) ? [] : askers(state, new Set()).map((id) => state.peer(id)?.name ?? '');

/** Вошёл по коду, а во встрече никого: тех, кто придёт, впускать мне. */
export function alone(state: EncryptionState): boolean {
  const view = running(state);
  return !!view && !state.hasLink && !state.telegram && view.tiles.length === 0;
}

/**
 * Имя участника зашифрованной встречи: из его карточки, а пока её нет — со слов сервера, с пометкой. Карточка обычно
 * приходит раньше полутора секунд, и до этого срока пометки нет; ждущему у двери ведущего прислать её ещё неоткуда —
 * его имя помечено сразу. При запуске и возврате ключей карточек нет ни у кого, и помечены так же все.
 */
export function nameOf(
  state: EncryptionState,
  elapsed: Elapsed,
  id: string,
  server: string,
): { name: string | null; marked: boolean } {
  const card = state.peer(id);
  const unknown = running(state) ? !inside(state, id) : elapsed.has(NAMELESS);
  return {
    name: shownName(card ? card.name : server),
    marked: !card && !over(state) && (unknown || elapsed.has(nameless(id))),
  };
}
