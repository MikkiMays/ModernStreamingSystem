import { comparePairs, type Pair } from './core';

/**
 * Порядок кадров дорожки в пределах одной привязки приёмника (§6.7). О ключах и кадрах здесь ничего не известно.
 *
 * Время показа кадра приёмник узнаёт из метки RTP, а её переписывает сервер. Счётчик проверен меткой единицы и растёт в
 * порядке отправки, — поэтому метки сверяются с ним. Сравниваются пары «поколение, счётчик»: счётчик у каждого ключа с
 * нуля, а метки времени при смене ключа идут дальше, как шли.
 */

const MEMORY = 128;

/** Метки RTP — 32 бита с переносом: `a` не позже `b`. */
const notLater = (a: number, b: number) => (b - a) >>> 0 < 2 ** 31;

interface Delivered {
  pair: Pair;
  timestamp: number;
}

export class OrderMemory {
  private readonly floor: Pair | null;
  /** Последние отданные, в порядке отдачи; начиная с последней ключевой, если она была. */
  private recent: Delivered[] = [];
  private lastKey: { pair: Pair; timestamp: number | undefined } | null = null;

  /**
   * `floor` — наибольшая пара этого вида дорожки, отданная до привязки: новая подписка вправе начать метки времени с
   * другого места, но не вправе сыграть старое после нового (правило 3).
   */
  constructor(floor: Pair | null) {
    this.floor = floor;
  }

  /**
   * Вердикт для единицы; ничего не запоминает. `late` — не нарушение: видео старше последнего отданного ключевого кадра
   * декодеру уже не нужно, а приходит так повтор потерянного пакета или хвост прежнего слоя. Ключевая старше него, если
   * раньше и её метка, и её пара: одна ранняя метка бывает у ключевого нового слоя, а одна меньшая пара — нарушение.
   * Нет метки времени — правило 1 и `late` не применяются.
   */
  judge(
    pair: Pair,
    timestamp: number | undefined,
    key: boolean,
    video: boolean,
  ): 'ok' | 'order' | 'late' | 'floor' {
    if (this.floor && comparePairs(pair, this.floor) <= 0) return 'floor';
    if (video && this.lastKey) {
      const { pair: last, timestamp: since } = this.lastKey;
      const earlier =
        timestamp !== undefined && since !== undefined && timestamp !== since && notLater(timestamp, since);
      if (earlier && (!key || comparePairs(pair, last) < 0)) return 'late';
      if (comparePairs(pair, last) <= 0) return 'order';
    }
    // Ключевая начинает память заново: при смене слоя симулкаста сервер законно ставит её после более поздних кадров
    // прежнего слоя, и сверять её с ними не нужно.
    if ((video && key) || timestamp === undefined) return 'ok';
    return this.consistent(pair, timestamp) ? 'ok' : 'order';
  }

  /** Правило 1: у ближайшей отданной с меньшей парой метка не позже, у ближайшей с большей — не раньше. */
  private consistent(pair: Pair, timestamp: number): boolean {
    let before: Delivered | undefined;
    let after: Delivered | undefined;
    for (const one of this.recent) {
      const side = comparePairs(one.pair, pair);
      if (side < 0 && (!before || comparePairs(one.pair, before.pair) > 0)) before = one;
      if (side > 0 && (!after || comparePairs(one.pair, after.pair) < 0)) after = one;
    }
    return (
      (!before || notLater(before.timestamp, timestamp)) && (!after || notLater(timestamp, after.timestamp))
    );
  }

  /** Запомнить отданную единицу — после отметки в окне повтора. */
  delivered(pair: Pair, timestamp: number | undefined, key: boolean, video: boolean): void {
    if (video && key) {
      this.recent = [];
      this.lastKey = { pair, timestamp };
    }
    if (timestamp === undefined) return;
    this.recent.push({ pair, timestamp });
    if (this.recent.length > MEMORY) this.recent.shift();
  }
}
