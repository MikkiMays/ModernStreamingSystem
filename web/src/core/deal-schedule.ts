import type { GameVisualEvent } from '../api/types';

/**
 * Расписание раздачи — одно на движение и на звук.
 *
 * Раньше карта летела по одному счёту (шаг 35 мс, полёт 420 мс), щелчок звучал по другому (шаг 70 мс, не больше
 * шести), а поверх шла запись тасовки на три секунды: карты давно лежали, а стол всё шуршал (владелец, 22.12.2026:
 * «должен быть ровно по количеству разданных карт»). Теперь и `CardMotion`, и `cardCues`, и веер своей руки
 * спрашивают одно и то же: какая карта, когда вылетела, когда легла.
 */

/** Сколько летит одна карта. То же число отдаёт в CSS `CardMotion` (`--flight`). */
export const FLIGHT_MS = 320;
/** Шаг между картами, пока их немного: по нему и читается, что раздают по одной. */
export const FLIGHT_STEP_MS = 70;
/** Вся раздача, от первой карты до приземления последней: столько держит её ядро (`Durak.DEAL_MS`). */
export const DEAL_SPAN_MS = 1400;
/** Больше рубашек от одного события не летит: дальше это уже стопка. */
const EVENT_CARDS = 12;

/** Шаг для такого числа карт: на шестерых карт тридцать шесть, и они ложатся чаще, а не дольше. */
export function flightStep(cards: number): number {
  return cards < 2 ? 0 : Math.min(FLIGHT_STEP_MS, (DEAL_SPAN_MS - FLIGHT_MS) / (cards - 1));
}

export interface CardFlight {
  event: GameVisualEvent;
  /** Какая карта этого события. */
  index: number;
  /** Вылет и приземление относительно `now`, мс. Отрицательное — уже случилось. */
  start: number;
  land: number;
}

/** Полёты карт по порядку событий, от серверного «сейчас»: опоздавший снимок не сдвигает раздачу. */
export function cardFlights(events: readonly GameVisualEvent[], now: number): CardFlight[] {
  const cards = events.flatMap((event) =>
    Array.from({ length: Math.min(event.count, EVENT_CARDS) }, (_, index) => ({ event, index })),
  );
  const step = flightStep(cards.length);
  return cards.map(({ event, index }, order) => {
    const start = Math.round(order * step) - Math.max(0, now - event.at);
    return { event, index, start, land: start + FLIGHT_MS };
  });
}

/** Что рисует `CardMotion`: у дурака — раздачу и добор (бросок и «бито» рисует сам стол), у покера — всё. */
export function flies(game: 'poker' | 'durak', event: GameVisualEvent): boolean {
  return game === 'poker' || event.type === 'deal' || event.type === 'draw';
}

/** Когда ложатся карты этого места в раздаче, начатой в `dealtAt`, мс от её начала. */
export function seatLandings(
  events: readonly GameVisualEvent[],
  seat: number | null,
  dealtAt: number,
): number[] {
  return cardFlights(
    events.filter((event) => event.type === 'deal' && event.at >= dealtAt),
    dealtAt,
  )
    .filter((flight) => flight.event.toSeat === seat)
    .map((flight) => flight.land);
}
