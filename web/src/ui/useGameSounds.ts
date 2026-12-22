import { useEffect, useRef, type RefObject } from 'react';
import type { ChessTable, GameVisualEvent, GarticTable } from '../api/types';
import type { Meeting } from '../core/meeting';
import type { GameKind } from '../core/preferences';
import {
  EventCursor,
  cardCues,
  chessCue,
  garticCues,
  playGameSound,
  preloadGameSounds,
  tickSecond,
  type GameSound,
} from '../core/game-sounds';
import { useMediaQuery, useStore } from './primitives';

const EMPTY: GameVisualEvent[] = [];

/**
 * Вместе с картами: дождаться, пока браузер правда начал их полёт. CSS-анимация отсчитывает задержки от своего
 * первого кадра, а первый кадр раздачи — тяжёлый, стол целиком: звук, заведённый сразу, обгонял карты на 50–170 мс.
 * Вкладка в фоне кадров не рисует, полётов может и не быть — тогда ждём не дольше 400 мс. `run` получает, сколько полёт уже идёт: весть о начале приходит кадром позже.
 */
function withFlights(run: (flown: number) => void) {
  if (document.hidden) {
    run(0);
    return;
  }
  let done = false;
  const once = (flown = 0) => {
    if (done) return;
    done = true;
    clearTimeout(fallback);
    run(flown);
  };
  const fallback = setTimeout(once, 400);
  const look = () => {
    if (done) return;
    const flight = [...document.querySelectorAll('.game-card-flight')].at(-1)?.getAnimations?.()[0];
    // Уже начатый полёт — прошлой раздачи: свой ещё не вставлен или ждёт первого кадра.
    if (flight?.pending)
      void flight.ready.then(
        () => once(Math.max(0, performance.now() - Number(flight.startTime ?? performance.now()))),
        () => once(),
      );
    else requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

/** Карты и фишки звучат от тех же событий снимка, от которых летят (`CardMotion`, `DurakMotion`). */
export function useCardSounds(meeting: Meeting, game: 'poker' | 'durak', events: GameVisualEvent[] = EMPTY) {
  const connection = useStore(meeting.control.state);
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const cursor = useRef<EventCursor | null>(null);
  cursor.current ??= new EventCursor();
  useEffect(() => preloadGameSounds(game), [game]);
  useEffect(() => {
    const now = meeting.serverNow();
    const fresh = cursor.current!.take(events, connection === 'connected', now);
    const cues = cardCues(game, fresh, now, still);
    if (!cues.length) return;
    const play = (flown = 0) => {
      for (const cue of cues) playGameSound(game, cue.sound, Math.max(0, cue.delay - flown));
    };
    if (!still && fresh.some((event) => event.type === 'deal' || event.type === 'draw')) withFlights(play);
    else play();
  }, [events, connection, meeting, game, still]);
}

/**
 * Часы своего хода тикают последние пять секунд. Срок — серверный, поэтому тикает ровно тогда,
 * когда кольцо хода доходит до конца, а не по своим часам браузера.
 */
export function useTurnTicks(meeting: Meeting, game: GameKind, deadline: number, active: boolean) {
  useEffect(() => {
    if (!active || deadline <= 0) return;
    let last: number | null = null;
    const check = () => {
      const second = tickSecond(deadline, meeting.serverNow());
      if (second !== null && second !== last) playGameSound(game, 'tick');
      last = second;
    };
    check();
    const timer = setInterval(check, 200);
    return () => clearInterval(timer);
  }, [meeting, game, deadline, active]);
}

/** Звук один раз на событие: снимок приходит на каждое чужое действие. */
function useOnce(game: GameKind, key: string | number | null | undefined, sound: GameSound | null) {
  const played = useRef(key);
  useEffect(() => {
    if (key === null || key === undefined || played.current === key) return;
    played.current = key;
    if (sound) playGameSound(game, sound);
  }, [game, key, sound]);
}

/** Итог партии у карточного стола: победа или проигрыш этого зрителя, остальным — ничего. */
export function useResultSound(
  game: GameKind,
  at: number | null | undefined,
  outcome: 'win' | 'lose' | null,
) {
  useOnce(game, at || null, outcome);
}

/** Шахматы: ход, взятие, шах и мат — по последней записи партии; конец партии — колокольчик. */
export function useChessSounds(
  meeting: Meeting,
  table: ChessTable,
  myTurn: boolean,
  /** Когда едущая фигура ляжет (`useChessMotion`): удар звучит в этот миг, а не в начале пути. */
  landsAt?: RefObject<number>,
) {
  const previous = useRef<ChessTable | null>(null);
  const connection = useStore(meeting.control.state);
  useEffect(() => {
    const prior = previous.current;
    previous.current = table;
    if (connection !== 'connected' || !prior) return;
    const cue = chessCue(prior, table);
    if (cue) {
      const wait = (landsAt?.current ?? 0) - performance.now();
      playGameSound('chess', cue, Math.min(400, Math.max(0, wait)));
    }
  }, [table, connection, landsAt]);
  useTurnTicks(meeting, 'chess', table.phase === 'playing' ? table.deadline : 0, myTurn);
}

/**
 * Фишки покера. Ставок нет среди событий движения карт, поэтому звук считается по разнице двух
 * снимков, как и полёт фишек (`useChipFlights`): ставка выросла — фишка легла, ва-банк — столбик,
 * банк собрали в конце круга — столбик, банк ушёл победителю — горсть.
 */
export function usePokerChipSounds(
  meeting: Meeting,
  table: {
    handNumber: number;
    pot: number;
    seats: { index: number; bet: number; allIn: boolean }[];
    result: { at: number } | null;
  },
) {
  const connection = useStore(meeting.control.state);
  const previous = useRef(table);
  useEffect(() => {
    const prior = previous.current;
    previous.current = table;
    if (connection !== 'connected' || prior === table || prior.handNumber !== table.handNumber) return;
    if (table.result && prior.result?.at !== table.result.at) {
      playGameSound('poker', 'collect');
      return;
    }
    const before = new Map(prior.seats.map((seat) => [seat.index, seat]));
    let raised = false;
    let allIn = false;
    for (const seat of table.seats) {
      const was = before.get(seat.index);
      if (!was || seat.bet <= was.bet) continue;
      raised = true;
      allIn ||= seat.allIn && !was.allIn;
    }
    if (raised) playGameSound('poker', allIn ? 'chips' : 'chip');
    else if (table.pot > prior.pot) playGameSound('poker', 'chips');
  }, [table, connection]);
}

/** Gartic: новый раунд, верная догадка, раскрытие и конец игры; часы — последние пять секунд. */
export function useGarticSounds(meeting: Meeting, table: GarticTable, playing: boolean) {
  const previous = useRef<GarticTable | null>(null);
  const connection = useStore(meeting.control.state);
  useEffect(() => {
    const prior = previous.current;
    previous.current = table;
    if (connection !== 'connected' || !prior) return;
    garticCues(prior, table).forEach((cue, index) => playGameSound('gartic', cue, index * 160));
  }, [table, connection]);
  useTurnTicks(
    meeting,
    'gartic',
    table.deadline,
    playing && ['drawing', 'prompt', 'describing'].includes(table.phase),
  );
}
