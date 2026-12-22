import type {
  PokerAction,
  PokerGame,
  PokerMode,
  PokerPlayer,
  PokerResult,
  PokerSeat,
  PokerTable,
} from '../api/types';
import { locale, type Translate } from '../i18n';

/**
 * Стол, посчитанный до того, как его нарисовали.
 *
 * Здесь нет ни одного правила игры — они на сервере, и второй их копии быть не должно. Здесь
 * только то, что нужно, чтобы показать: где чьё место на овале, сколько осталось на ход, какие
 * ставки предложить одной кнопкой и насколько громко праздновать. Всё это считается из снимка и
 * **серверных часов**, поэтому у десяти человек получается одинаково, а не «примерно одинаково».
 */
export const SEATS = 10;

/** Сколько летят карты в начале раздачи. То же число, что и в ядре: {@code Table.DEAL_MS}. */
export const DEAL_MS = 1600;

/** Задержка между картами при раздаче: по ней и читается, что их раздают по одной. */
export const DEAL_STEP_MS = 90;

/** Сколько длится перелёт фишек в банк в конце круга. */
export const COLLECT_MS = 520;

export type SeatSide = 'bottom' | 'left' | 'right' | 'top';
export interface SeatSpot {
  index: number;
  /** Позиция на овале в процентах ширины и высоты стола. */
  x: number;
  y: number;
  /** Куда от места смотрит «наружу»: этим разворачиваются ставки, пузыри и подписи. */
  side: SeatSide;
  /** Место зрителя всегда внизу: 0 — оно и есть. */
  slot: number;
}

/**
 * Где какое место.
 *
 * ГЛАВНОЕ ПРАВИЛО: своё место — всегда внизу по центру. За настоящим столом человек сидит на
 * своём стуле, а не смотрит на себя со стороны; стол, который «прокручивается» под зрителя, —
 * это то, что отличает игру от таблицы с номерами мест.
 */
export function seatLayout(mySeat: number | null, seats = SEATS): SeatSpot[] {
  const anchor = mySeat ?? 0;
  return Array.from({ length: seats }, (_, index) => {
    const slot = (index - anchor + seats) % seats;
    const angle = (Math.PI / 2 + (slot * 2 * Math.PI) / seats) % (2 * Math.PI);
    const x = 50 + 46 * Math.cos(angle);
    const y = 50 + 43 * Math.sin(angle);
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const side: SeatSide = sin > 0.5 ? 'bottom' : sin < -0.5 ? 'top' : cos > 0 ? 'right' : 'left';
    return { index, x, y, side, slot };
  });
}

/**
 * Фишки словами.
 *
 * Разряды разделяются узким неразрывным пробелом, а не запятой: «1 250» читается с одного
 * взгляда, «1250» приходится разбирать. Сокращение появляется только там, где число перестаёт
 * помещаться в кружок места, — миллионы за домашним столом это уже не счёт, а масштаб.
 *
 * Знаки — языка каталога (`locale(t)`): разделитель разрядов и дробной части у каждого свой.
 * Округление миллионов — прежнее, `toFixed`, а `Intl` только расставляет знаки: у него своё
 * округление половин, и «1,15 млн» превратилось бы в «1,2» вместо «1,1».
 */
export function chips(t: Translate, amount: number): string {
  const value = Math.round(amount);
  if (!Number.isFinite(value)) return '0';
  if (Math.abs(value) >= 1_000_000) {
    const millions = value / 1_000_000;
    const digits = millions >= 10 ? 0 : 1;
    const shown = Number(millions.toFixed(digits)).toLocaleString(locale(t), {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    return t(($) => $.poker.millions, { value: shown });
  }
  return value.toLocaleString(locale(t)).replace(/ /g, ' ');
}

const ACTIONS: readonly string[] = ['fold', 'check', 'call', 'bet', 'raise', 'allin'] satisfies PokerAction[];

/** Как называется то, что человек сделал. Сумма добавляется только там, где она есть. */
export function actionLabel(t: Translate, action: string, amount = 0): string {
  if (!ACTIONS.includes(action)) return '';
  const word = t(($) => $.poker.actions[action as PokerAction]);
  if (action === 'fold' || action === 'check') return word;
  return amount > 0 ? `${word} ${chips(t, amount)}` : word;
}

/** Как называется игра в истории беседы: день и время, когда она кончилась. */
export function gameTitle(t: Translate, game: PokerGame): string {
  return new Date(game.finishedAt).toLocaleString(locale(t), {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Кто в этой игре первый.
 *
 * В турнире это место, в дружеской игре мест нет — и первым считается верхний в таблице, а её
 * ядро уже отсортировало по прибыли.
 */
export function winnerOf(game: PokerGame): PokerPlayer | undefined {
  return game.players.find((player) => player.place === 1) ?? game.players[0];
}

const PHASES = ['lobby', 'preflop', 'flop', 'turn', 'river', 'showdown', 'over'] as const;
type Phase = (typeof PHASES)[number];

export function phaseLabel(t: Translate, phase: string): string {
  return (PHASES as readonly string[]).includes(phase) ? t(($) => $.poker.phases[phase as Phase]) : '';
}

export interface TurnClock {
  /** Сколько осталось, мс. */
  remaining: number;
  /** Доля от всего времени на ход: по ней рисуется кольцо. */
  fraction: number;
  total: number;
  /** Последние секунды: кольцо краснеет, и это единственное, что здесь про цвет. */
  urgent: boolean;
}

/**
 * Сколько осталось на ход — по часам сервера, а не по своим.
 *
 * Раздача началась с запасом на анимацию: первый ход ждёт, пока долетят карты, и часы всё это
 * время показывают полный круг. Считается это само собой, потому что и начало отсчёта, и конец
 * приехали из одного снимка.
 */
export function turnClock(table: PokerTable, serverNow: number): TurnClock {
  const total = Math.max(1, table.deadline - table.actionAt);
  const remaining = Math.max(0, table.deadline - serverNow);
  return {
    remaining,
    total,
    fraction: Math.max(0, Math.min(1, remaining / total)),
    urgent: remaining > 0 && remaining <= 5000,
  };
}

export interface BetStep {
  id: 'third' | 'half' | 'threequarters' | 'pot' | 'allin';
  label: string;
  amount: number;
}

/**
 * Ставки в одно нажатие.
 *
 * Считаются от банка, как о них и думают за столом: «половину банка», «банк». Числа
 * округляются до малого блайнда — иначе кнопка предлагала бы поставить 337, и человек каждый
 * раз лез бы поправлять ползунок. Шаг, который не отличается от минимального повышения или от
 * ва-банка, не показывается: две кнопки с одинаковым действием хуже одной.
 */
export function betSteps(t: Translate, table: PokerTable): BetStep[] {
  const you = table.you;
  if (!you) return [];
  const opening = table.betToCall === 0;
  const live = table.pot + table.seats.reduce((sum, seat) => sum + seat.bet, 0);
  const afterCall = live + you.callAmount;
  const shares: [Exclude<BetStep['id'], 'allin'>, number][] = opening
    ? [
        ['third', 1 / 3],
        ['half', 1 / 2],
        ['pot', 1],
      ]
    : [
        ['half', 1 / 2],
        ['threequarters', 3 / 4],
        ['pot', 1],
      ];
  const step = Math.max(1, table.smallBlind);
  const steps: BetStep[] = [];
  for (const [id, share] of shares) {
    const raw = table.betToCall + afterCall * share;
    const amount = Math.min(you.maxRaiseTo, Math.max(you.minRaiseTo, Math.round(raw / step) * step));
    if (amount >= you.maxRaiseTo) continue;
    if (steps.some((existing) => existing.amount === amount)) continue;
    steps.push({ id, label: t(($) => $.poker.steps[id]), amount });
  }
  steps.push({ id: 'allin', label: t(($) => $.poker.actions.allin), amount: you.maxRaiseTo });
  return steps;
}

/**
 * Насколько крупно выиграли — и, значит, насколько громко это показывать.
 *
 * Решает **сервер**: у всех за столом должна сработать одна и та же анимация, а не у каждого
 * своя по своим числам. Здесь только слова к ней.
 */
export interface Celebration {
  level: 'normal' | 'big' | 'huge';
  /** Подпись над столом, или пусто — обычный банк объявлять незачем. */
  label: string;
  knockout: boolean;
}

export function celebration(t: Translate, result: PokerResult | null | undefined): Celebration | null {
  if (!result) return null;
  const knockout = result.busted.length > 0;
  const level = (result.drama as Celebration['level']) ?? 'normal';
  const label =
    level === 'huge'
      ? knockout
        ? t(($) => $.poker.celebration.knockout)
        : t(($) => $.poker.celebration.huge)
      : level === 'big'
        ? t(($) => $.poker.celebration.big)
        : '';
  return { level, label, knockout };
}

/**
 * Режимы стола — те же, что знает ядро.
 *
 * Список повторён здесь ради одного: показать выбор **до** того, как стол создан, — сервер про
 * него в этот момент ещё ничего не знает. Правила из этих чисел не следуют: их применяет ядро,
 * а несовпадение ловится тестом, который пересчитывает блайнды теми же числами.
 *
 * Название и пояснение режима — в каталоге по его `id` (`poker.modes`).
 */
export interface PokerModeInfo {
  id: PokerMode;
  stack: number;
  /** Во сколько больших блайндов оценён стартовый стек: от него считаются блайнды. */
  depth: number;
  turnSeconds: number;
}

export const POKER_MODES: PokerModeInfo[] = [
  {
    id: 'friendly',
    stack: 5000,
    depth: 100,
    turnSeconds: 45,
  },
  {
    id: 'tournament',
    stack: 10000,
    depth: 100,
    turnSeconds: 30,
  },
  {
    id: 'turbo',
    stack: 3000,
    depth: 30,
    turnSeconds: 15,
  },
];

export const MIN_STACK = 200;
export const MAX_STACK = 1_000_000;

/** Ровное число: 1, 2, 5 и их десятки. Тот же расчёт, что и в ядре. */
export function niceChips(value: number): number {
  if (value <= 1) return 1;
  let power = 1;
  while (power * 10 <= value) power *= 10;
  const lead = Math.floor(value / power);
  const rounded = lead >= 7 ? 10 : lead >= 4 ? 5 : lead >= 2 ? 2 : 1;
  return rounded * power;
}

/**
 * Какими будут блайнды при таком стеке.
 *
 * Меняют одно число — стек, — а блайнды считаются от него, сохраняя глубину режима. Иначе
 * «раздайте по десять тысяч» означало бы игру, в которой первая ставка ничего не решает.
 */
export function blindsFor(mode: PokerMode, stack: number): { small: number; big: number } {
  const preset = POKER_MODES.find((item) => item.id === mode) ?? POKER_MODES[0]!;
  const wanted = Math.max(MIN_STACK, Math.min(MAX_STACK, Math.round(stack) || preset.stack));
  const big = Math.max(2, niceChips(Math.floor(wanted / preset.depth)));
  return { small: Math.max(1, Math.floor(big / 2)), big };
}

/**
 * Фишки, как они лежат на сукне.
 *
 * ПОЧЕМУ НЕ ОДИН КРУЖОК С ЧИСЛОМ. За столом размер ставки узнают не чтением, а взглядом: по
 * высоте стопки и по цветам. Цвета взяты казиношные — те, к которым привыкли: белый единица,
 * красный пятёрка, синий десятка, зелёный четвертак, чёрный сотня, фиолетовый пятьсот, оранжевый
 * тысяча. Число рядом остаётся, потому что игровые стеки бывают любыми.
 */
export interface ChipDisc {
  value: number;
  tone: string;
}

const DENOMINATIONS: [number, string][] = [
  [25000, '#f2f4f8'],
  [5000, '#e8c33c'],
  [1000, '#e8862c'],
  [500, '#8a5cf6'],
  [100, '#23282f'],
  [25, '#1f9d63'],
  [10, '#3564f3'],
  [5, '#e04b4b'],
  [1, '#e9edf4'],
];

/**
 * Во что раскладывается сумма. Стопка ограничена по высоте: двадцать фишек в кружке места
 * нарисовать негде, а «много» читается и с шести.
 */
export function chipPile(amount: number, limit = 6): ChipDisc[] {
  const discs: ChipDisc[] = [];
  let left = Math.max(0, Math.round(amount));
  for (const [value, tone] of DENOMINATIONS) {
    while (left >= value && discs.length < limit) {
      discs.push({ value, tone });
      left -= value;
    }
    if (discs.length >= limit) break;
  }
  if (!discs.length && amount > 0) discs.push({ value: 1, tone: '#e9edf4' });
  return discs;
}

export interface ChipColumn {
  value: number;
  /** Сколько фишек этого номинала. Рисуется не больше {@link COLUMN_HEIGHT}, остальное — числом. */
  count: number;
  tone: string;
}

/** Сколько фишек в столбике видно глазом. Выше — уже не «высокая стопка», а частокол. */
export const COLUMN_HEIGHT = 5;

/**
 * Стек человека фишками, а не числом.
 *
 * ГЛАВНАЯ ЗДЕСЬ МЫСЛЬ — РАЗМЕН. Пять фишек за пять единиц нарисовать можно, пять тысяч за пять
 * тысяч — нельзя, и не нужно: за настоящим столом крупные суммы лежат крупными номиналами, и
 * «много» читается по цвету верхней фишки, а не по высоте до потолка. Поэтому сумма раскладывается
 * по номиналам сверху вниз, и остаются только самые крупные из получившихся столбиков — мелочь
 * ниже них глазу всё равно ничего не говорит, а точное число стоит рядом цифрами.
 *
 * Отсюда же и предел: не больше {@code columns} столбиков и не больше {@link COLUMN_HEIGHT} фишек
 * в каждом, а сколько их там на самом деле, подписывается числом. Так пятёрка остаётся одной
 * фишкой, а пятьдесят тысяч — четырьмя столбиками, и одно от другого отличается с одного взгляда.
 */
export function chipColumns(amount: number, columns = 4): ChipColumn[] {
  let left = Math.max(0, Math.round(amount));
  if (left <= 0) return [];
  const all: ChipColumn[] = [];
  for (const [value, tone] of DENOMINATIONS) {
    const count = Math.floor(left / value);
    if (count > 0) {
      all.push({ value, count, tone });
      left -= count * value;
    }
  }
  if (!all.length) return [];
  // Крупные номиналы первыми: они и есть размер стека. Мелочь, не попавшую в предел, не
  // показываем вовсе — врать она не может, потому что сумма всё равно написана рядом.
  return all.slice(0, columns).reverse();
}

/**
 * Куда человек двигает свои фишки.
 *
 * Не в середину стола и не под себя, а к линии ставок — на пятую часть пути к центру. Это и есть
 * ставка «на сукне»: она уже не в стеке, но ещё не в банке, и в конце круга её сгребают туда.
 */
export function betSpot(spot: { x: number; y: number }, share = 0.22): { x: number; y: number } {
  return { x: spot.x + (50 - spot.x) * share, y: spot.y + (50 - spot.y) * share };
}

/**
 * Сколько стоит ответ относительно банка.
 *
 * Без жаргона: не «шансы банка 3 к 1», а доля банка, которую придётся доложить. Это то же
 * число, только его не нужно переводить в уме.
 */
export function callShare(table: PokerTable): number | null {
  const you = table.you;
  if (!you || you.callAmount <= 0) return null;
  const live = table.pot + table.seats.reduce((sum, seat) => sum + seat.bet, 0) + you.callAmount;
  if (live <= 0) return null;
  return Math.round((you.callAmount / live) * 100);
}

/**
 * Что светится на вскрытии, а что гаснет.
 *
 * ГЛАВНОЕ ПРАВИЛО: СВЕТИТСЯ ТОЛЬКО ТО, ЧЕМ ВЫИГРАЛИ. Раньше живой считалась любая карта, вошедшая
 * хоть в чью-нибудь пятёрку, — и на вскрытии горел почти весь борд, потому что проигравший тоже
 * что-то из него собрал. Смотреть при этом нужно ровно на пять карт: то, что победитель взял со
 * стола, и то, что у него было на руках. Всё остальное — и чужие руки, и лишние карты борда —
 * уходит в серое, как за настоящим столом, где их просто убирают из виду.
 *
 * Победителей бывает двое: разделённый банк освещает обе пятёрки. Одна карта — одно состояние, и
 * возвращается оно картой (`Map`), а не двумя наборами: «светится» и «погашена» исключают друг
 * друга, и хранить их порознь значит однажды получить обе сразу.
 */
export type CardState = 'winning' | 'dead';

/** Имя карты на столе: у места — своё, потому что одна и та же двойка бывает у двоих. */
export function cardKey(card: string, seat?: number): string {
  return seat === undefined ? card : `${seat}:${card}`;
}

export function showdownCards(table: PokerTable): Map<string, CardState> {
  const state = new Map<string, CardState>();
  if (table.phase !== 'showdown') return state;
  // Пятёрки победителей: из них и состоит всё, что на вскрытии горит.
  const combos = new Set<string>();
  for (const award of table.result?.awards ?? []) for (const card of award.handCards) combos.add(card);
  // Банк забрали без вскрытия — гасить нечего: карт на столе и так никто не видел.
  if (!combos.size) return state;
  for (const card of table.board) state.set(cardKey(card), combos.has(card) ? 'winning' : 'dead');
  /*
    Карта на руках горит, если она вошла в победную пятёрку. Проверять, чья это рука, не нужно:
    колода одна, и карта проигравшего в чужой комбинации оказаться не может.
  */
  for (const seat of table.seats)
    for (const card of seat.cards)
      state.set(cardKey(card, seat.index), combos.has(card) ? 'winning' : 'dead');
  return state;
}

/** Сколько человек за столом готовы играть: сидят, при фишках и не отошли. */
export function readyCount(table: PokerTable): number {
  return table.seats.filter((seat) => seat.memberId && seat.stack > 0 && !seat.away).length;
}

/**
 * Лестница комбинаций — от сильной к слабой.
 *
 * Нужна ровно там, где за домашним столом тянутся к телефону: «а флеш старше стрита?». Живёт
 * рядом с игрой, а не в документации, и открывается одной кнопкой из меню стола.
 *
 * Название и пояснение комбинации — в каталоге по её `id` (`poker.handRanks`).
 */
export const HAND_RANKS = [
  { id: 'royalFlush', cards: ['As', 'Ks', 'Qs', 'Js', 'Ts'] },
  { id: 'straightFlush', cards: ['9h', '8h', '7h', '6h', '5h'] },
  { id: 'quads', cards: ['Qs', 'Qh', 'Qd', 'Qc', '7s'] },
  { id: 'fullHouse', cards: ['Js', 'Jh', 'Jd', '4s', '4h'] },
  { id: 'flush', cards: ['Ad', 'Jd', '9d', '6d', '3d'] },
  { id: 'straight', cards: ['Ts', '9h', '8d', '7c', '6s'] },
  { id: 'set', cards: ['8s', '8h', '8d', 'Kc', '2s'] },
  { id: 'twoPair', cards: ['Ks', 'Kh', '5d', '5c', '9s'] },
  { id: 'pair', cards: ['As', 'Ah', 'Jd', '7c', '3s'] },
  { id: 'highCard', cards: ['Ad', 'Qh', '9s', '5c', '2d'] },
] as const satisfies readonly { id: string; cards: readonly string[] }[];

/** Карта разобранная: чем рисовать и каким цветом. */
export interface CardFace {
  rank: string;
  suit: '♠' | '♥' | '♦' | '♣';
  red: boolean;
}

const SUITS: Record<string, CardFace['suit']> = { s: '♠', h: '♥', d: '♦', c: '♣' };

export function cardFace(card: string): CardFace {
  const rank = card.slice(0, 1).replace('T', '10');
  const suit = SUITS[card.slice(1, 2)] ?? '♠';
  return { rank, suit, red: suit === '♥' || suit === '♦' };
}

/**
 * Кому какая карта прилетает и когда.
 *
 * Сдвиг считается от момента начала раздачи **по серверным часам**, поэтому у всех карты летят
 * одновременно, а тот, кто открыл вкладку в середине раздачи, видит их уже на месте: задержка
 * уходит в минус, и анимация начинается с конца. Это и есть весь секрет синхронности здесь —
 * ни одного сообщения «начать анимацию» в комнату не отправляется.
 */
export function dealDelay(table: PokerTable, seat: PokerSeat, cardIndex: number, serverNow: number): number {
  const order = dealOrder(table);
  const place = order.indexOf(seat.index);
  if (place < 0) return 0;
  const position = place + cardIndex * order.length;
  return position * DEAL_STEP_MS - Math.max(0, serverNow - table.handStartedAt);
}

/** Порядок сдачи: по одной, начиная слева от кнопки — как за настоящим столом. */
export function dealOrder(table: PokerTable): number[] {
  const order: number[] = [];
  for (let step = 1; step <= SEATS; step++) {
    const index = (table.button + step) % SEATS;
    if (table.seats[index]?.inHand) order.push(index);
  }
  return order;
}

/**
 * Кто платит блайнды в этой раздаче.
 *
 * Считается от кнопки, а не берётся из ленты: лента короткая и к риверу забывает начало
 * раздачи, а кнопка и состав играющих известны всегда. Голова к голове малый блайнд платит
 * сама кнопка — это то место в правилах, где все и ошибаются.
 */
export function blindSeats(table: PokerTable): { small: number; big: number } | null {
  const order = dealOrder(table);
  if (order.length < 2) return null;
  if (order.length === 2) return { small: table.button, big: order[0]! };
  return { small: order[0]!, big: order[1]! };
}

/** Идёт ли торговля: по этому решается, показывать ли кнопки и часы. */
export function playing(table: PokerTable): boolean {
  return ['preflop', 'flop', 'turn', 'river'].includes(table.phase);
}

/** Кто за столом прямо сейчас — те, у кого есть фишки и кого не выбило. */
export function players(table: PokerTable): PokerSeat[] {
  return table.seats.filter((seat) => seat.memberId);
}

// --- Честность --------------------------------------------------------------------------

/**
 * Та же тасовка, что и в ядре, — повторённая здесь, чтобы её можно было проверить.
 *
 * Байты берутся из `SHA-256(зерно:счётчик)`, склеенных подряд; перестановка — Фишер-Йетс с
 * конца, очередное число — четыре байта с отбрасыванием неровного хвоста. Слово в слово то же,
 * что в `Cards.java`: если эти двадцать строк разойдутся, проверка начнёт врать — поэтому на
 * них стоит тест с колодой, посчитанной ядром.
 */
export async function shuffle(seed: string): Promise<number[]> {
  const cards = Array.from({ length: 52 }, (_, card) => card);
  const stream = new ByteStream(seed);
  for (let i = 51; i > 0; i--) {
    const j = await stream.below(i + 1);
    const swap = cards[i]!;
    cards[i] = cards[j]!;
    cards[j] = swap;
  }
  return cards;
}

class ByteStream {
  private block = new Uint8Array(0);
  private offset = 0;
  private counter = 0;
  constructor(private seed: string) {}
  private async next(): Promise<number> {
    if (this.offset >= this.block.length) {
      const source = new TextEncoder().encode(`${this.seed}:${this.counter++}`);
      this.block = new Uint8Array(await crypto.subtle.digest('SHA-256', source));
      this.offset = 0;
    }
    return this.block[this.offset++]!;
  }
  async below(bound: number): Promise<number> {
    const limit = 2 ** 32 - (2 ** 32 % bound);
    for (;;) {
      const value =
        (await this.next()) * 2 ** 24 +
        (await this.next()) * 2 ** 16 +
        (await this.next()) * 2 ** 8 +
        (await this.next());
      if (value < limit) return value % bound;
    }
  }
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const RANKS = '23456789TJQKA';
const SUIT_ORDER = 'shdc';

export function cardText(card: number): string {
  if (card < 0 || card > 51) return '??';
  return `${RANKS[Math.floor(card / 4)]}${SUIT_ORDER[card % 4]}`;
}

/** Итог проверки. Причина — код, а не текст: слова к ней подбирает {@link verdictText}. */
export type Verdict =
  | { state: 'ok'; cards: number }
  | { state: 'mismatch'; reason: 'commitment' }
  | { state: 'mismatch'; reason: 'hole' | 'board'; card: string }
  | { state: 'unavailable'; reason: 'unrevealed' | 'notStarted' };

/** Итог проверки словами. */
export function verdictText(t: Translate, verdict: Verdict): string {
  switch (verdict.state) {
    case 'ok':
      return t(($) => $.poker.verdict.ok, { cards: verdict.cards, count: verdict.cards });
    case 'unavailable':
      return t(($) => $.poker.verdict[verdict.reason]);
    default:
      return verdict.reason === 'commitment'
        ? t(($) => $.poker.verdict.commitment)
        : t(($) => $.poker.verdict[verdict.reason], { card: verdict.card });
  }
}

/**
 * Сошлась ли раздача с обещанием, данным до неё.
 *
 * Перед раздачей стол объявляет `commitment` — отпечаток зерна. После раздачи он показывает
 * само зерно. Здесь из зерна заново собирается колода, из неё — карты в том порядке, в каком
 * они сдавались, и всё это сверяется с тем, что видно на столе. Подменить карту посреди
 * раздачи сервер не может: отпечаток уже у всех на руках, а другое зерно даст другой отпечаток.
 */
export async function verifyDeal(table: PokerTable): Promise<Verdict> {
  if (!table.seed || !table.commitment) return { state: 'unavailable', reason: 'unrevealed' };
  if ((await sha256(table.seed)) !== table.commitment) return { state: 'mismatch', reason: 'commitment' };
  const deck = await shuffle(table.seed);
  const order = dealOrder(table);
  if (order.length < 2) return { state: 'unavailable', reason: 'notStarted' };
  let checked = 0;
  for (const [place, index] of order.entries()) {
    const seat = table.seats[index];
    if (!seat?.cards.length) continue;
    for (const [card, text] of seat.cards.entries()) {
      const expected = cardText(deck[place + card * order.length] ?? -1);
      if (expected !== text) return { state: 'mismatch', reason: 'hole', card: text };
      checked++;
    }
  }
  // Борд лежит за картами игроков, и перед каждой улицей сжигается одна карта.
  const afterHoles = order.length * 2;
  const board = [1, 2, 3, 5, 7].map((shift) => deck[afterHoles + shift] ?? -1);
  for (const [index, text] of table.board.entries()) {
    if (cardText(board[index] ?? -1) !== text) return { state: 'mismatch', reason: 'board', card: text };
    checked++;
  }
  return { state: 'ok', cards: checked };
}

/**
 * Как называется режим стола. Слова — из каталога: `modeName` ядра всегда по-русски, и на немецком столе в
 * шапке стояло «Дружеская игра». Незнакомый режим (ядро новее вкладки) — как назвало ядро.
 */
export function pokerModeName(t: Translate, table: { mode: string; modeName: string }): string {
  switch (table.mode) {
    case 'friendly':
      return t(($) => $.poker.modes.friendly.name);
    case 'tournament':
      return t(($) => $.poker.modes.tournament.name);
    case 'turbo':
      return t(($) => $.poker.modes.turbo.name);
    default:
      return table.modeName;
  }
}
