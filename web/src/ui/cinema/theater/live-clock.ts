import type { ProviderId } from '../../../core/cinema';
import { CATCH_UP_LEAD } from '../../../core/watch';
import type { AdBreak, AdFragment } from './ad-breaks';

/**
 * Часы эфира комнаты: у эфира все устройства комнаты показывают одну и ту же секунду.
 *
 * ПОЧЕМУ. Владелец 07.12.2026: «кнопка Live всегда должна работать»; «в прошлом варианте … кнопка лайва работала
 * и все могли встать на одну секунду … нужно вернуть логику просмотра в одну секунду, это важно». До этого у эфира
 * каждый смотрел свой край (`liveSyncPosition`), и устройства не сверялись вовсе: замер — два устройства постоянно
 * в 1,1 с друг от друга, iPhone с подвисаниями — в 5–10 с; LIVE у устройства «на своём краю» не делал ничего.
 *
 * КАК. Сеанс площадки у комнаты один, куски у всех одни, и у каждого куска Twitch есть время эфира
 * (`EXT-X-PROGRAM-DATE-TIME`, у hls.js — `playingDate`). Часы службы тоже общие (`meeting.serverNow()`). Значит,
 * общая секунда — это время эфира {@link liveTarget}: часы службы минус задержка площадки ({@link LIVE_DELAY_S}).
 * Каждое устройство само сравнивает время своего кадра с ней и подтягивается так же, как запись к секунде
 * комнаты (`core/watch.ts`): мелкое — скоростью, крупное — перемоткой ({@link liveStep}). Приоритет владельца — все
 * на одной секунде (решение контролёра 07.12.2026): место общей секунды загружено — перемотка уже дальше 1 с, она там
 * дешёвая; скорость — только для долей секунды или когда перематывать нельзя. Никаких сообщений в комнату: как и у
 * записи, свою секунду каждый считает сам.
 *
 * РЕКЛАМА. Площадка вставляет её в сам поток (R150). Автоматика её не пропускает и не повторяет: вперёд — не через
 * начало рекламы ({@link spansAdStart}), назад — не в рекламу и не мимо неё ({@link touchesAd}); тогда только
 * скоростью. LIVE — нажатие человека — ставит на общую секунду и вперёд через рекламу: сеанс у комнаты один, и
 * реклама сеансу уже показана; назад — не в рекламу ({@link liveBack}).
 *
 * СТЫКИ. На выходе из рекламы у Twitch время кадра непрерывно (+0,00 с, замер 07.12.2026); вход в рекламу (мидролл)
 * не мерен. Если время на стыке всё же скачет, то у всех одинаково — на одном и том же куске, — и одна секунда у
 * устройств сохраняется; а чтобы скачок вперёд не превратился в перемотку назад по кругу (назад в эфир перед
 * рекламой — снова в рекламу — снова скачок), перемотка назад мимо рекламы запрещена так же, как в неё. Общая секунда
 * в самом пропуске времени ({@link locate}) — ничего не делаем: её места на шкале нет, а «начало следующего куска»
 * возвращало бы туда раз за разом.
 */

/**
 * На сколько секунд общая секунда эфира позади часов службы — у площадок с часами комнаты.
 *
 * Twitch: край эфира у него на 2,6–4,6 с позади часов (замер 07.12.2026), и 12 с — это ещё около 8 с запаса до края
 * на подвисания (у iPhone их 1–2 за 30 с при запасе ≈ 6 с). Остальные площадки — как прежде, каждый у своего края.
 */
export const LIVE_DELAY_S: Readonly<Partial<Record<ProviderId, number>>> = { twitch: 12 };

/** Ближе этого к общей секунде, секунды, — уже на ней: шевелиться дороже, чем отставать. */
export const LIVE_DEAD_S = 0.4;
/** Место общей секунды не загружено: дальше этого — перемотка, ближе — скорость, секунды. */
export const LIVE_RATE_S = 3;
/**
 * Место общей секунды загружено: дальше этого — перемотка, ближе — скорость, секунды. Перемотка внутри загруженного
 * дешёвая (без ожидания сети), а скорость 1,05 тянет 3 с целую минуту — всё это время устройства не на одной секунде.
 */
export const LIVE_NEAR_S = 1;
/**
 * Подтяжку в мёртвой зоне доводим до стольких секунд, а не до её края: иначе каждое устройство останавливалось бы
 * у своего края зоны, и двое, пришедших с разных сторон, стояли бы в 0,8 с друг от друга.
 */
export const LIVE_SETTLED_S = 0.15;
/** Скорость вдогонку и в ожидании: на слух не заметно, а 3 с уходят за минуту. */
export const LIVE_FASTER = 1.05;
export const LIVE_SLOWER = 0.95;

/**
 * Поправка перемотки внутри загруженного на свой промах, секунды. Перемотка встаёт не мгновенно: декодер
 * перезапускается от ключевого кадра, кадр стоит, а общая секунда уходит — и устройство, вставшее ровно в неё,
 * оказывается на эту задержку позади (у телевизора без честной скорости при задержке больше 1 с это снова перемотка
 * — и так по кругу, повторная проверка 07.12.2026). Поэтому цель — общая секунда плюс медиана своих промахов таких
 * перемоток, не больше {@link LIVE_NEAR_S}; до первого замера — 0,4 с, как `CATCH_UP_LEAD` у записи.
 */
export function seekAim(misses: readonly number[]): number {
  if (!misses.length) return CATCH_UP_LEAD / 1000;
  const sorted = [...misses].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.min(LIVE_NEAR_S, Math.max(0, median));
}

/** Общая секунда эфира — время эфира (мс эпохи), на котором сейчас должны быть все: часы службы минус задержка. */
export function liveTarget(serverNow: number, delayS: number): number {
  return serverNow - delayS * 1000;
}

/** Решение такта: стоять до общей секунды, скорость, перемотка к ней или ничего. */
export type LiveStep =
  { kind: 'hold' } | { kind: 'seek' } | { kind: 'none' } | { kind: 'rate'; rate: number };

/**
 * Что сделать с плеером на этом такте.
 *
 * `offsetS` — время своего кадра минус общая секунда (плюс — впереди). `inAdAhead` — между позицией и общей
 * секундой начинается реклама (для перемотки вперёд). `targetInAd` — перемотка назад попала бы в рекламу или прошла
 * бы мимо неё (общая секунда в рекламе или реклама между ней и позицией). `starting` — общая секунда раньше начала
 * доступного окна (совсем новый сеанс: список начинается с преролла позже неё) — стоим на начале окна до неё.
 * `buffered` — место общей секунды уже загружено (тогда перемотка — дальше {@link LIVE_NEAR_S}, а не
 * {@link LIVE_RATE_S}, и у устройства без честной скорости тоже). `stalled` — начатая подтяжка не тянет (`catchUp`):
 * перемотка, как у записи, если её ничто не держит. `canSeek` — перемотка вдогонку сейчас разрешена (прошлая была
 * давно). `rate` — своя скорость сейчас.
 */
export function liveStep(input: {
  offsetS: number;
  inAdAhead: boolean;
  targetInAd: boolean;
  rateSafe: boolean;
  starting: boolean;
  buffered?: boolean;
  stalled?: boolean;
  canSeek?: boolean;
  rate?: number;
}): LiveStep {
  const { offsetS, inAdAhead, targetInAd, rateSafe, starting } = input;
  const canSeek = input.canSeek ?? true;
  const rate = input.rate ?? 1;
  const reach = input.buffered ? LIVE_NEAR_S : LIVE_RATE_S;
  const away = Math.abs(offsetS);
  const behind = offsetS < 0;
  if (starting && offsetS > LIVE_DEAD_S) return { kind: 'hold' };
  const ordinary: LiveStep = rate === 1 ? { kind: 'none' } : { kind: 'rate', rate: 1 };
  if (away <= LIVE_DEAD_S) {
    // Подтяжка в ту же сторону ещё не довела до середины — пусть доводит; проскочили — обычная скорость.
    const pulling = rateSafe && (behind ? rate > 1 : rate < 1);
    return pulling && away > LIVE_SETTLED_S ? { kind: 'none' } : ordinary;
  }
  const blocked = behind ? inAdAhead : targetInAd;
  /*
    Подтяжка, которая не тянет, уступает перемотке (как у записи). Перемотать нельзя (реклама, только что
    перематывали) — скорость остаётся как есть, а не снимается на такт и ставится снова: так она мигала бы раз в 5 с.
  */
  if ((away > reach || input.stalled) && !blocked && canSeek) return { kind: 'seek' };
  // Скорость здесь не честная (телевизор, старый движок) — расхождение до перемотки терпим, как у записи.
  if (!rateSafe) return ordinary;
  const wanted = behind ? LIVE_FASTER : LIVE_SLOWER;
  return Math.abs(rate - wanted) < 0.01 ? { kind: 'none' } : { kind: 'rate', rate: wanted };
}

/** Кусок эфира так, как его видят часы: начало на шкале `<video>`, длина и время эфира. */
export type LiveFragment = Pick<AdFragment, 'start' | 'duration' | 'programDateTime'>;

/**
 * Где на шкале `<video>` время эфира `date` (мс) — по кускам списка; `null` — раньше начала окна, позже края или
 * поток без времени. `gap` — такого времени в списке нет (пропуск на стыке с рекламой), и `position` — начало
 * следующего за пропуском куска.
 *
 * Берётся первый по списку кусок, который кончается позже `date`: внутри него — по его времени, а если он
 * начинается позже (пропуск во времени на стыке с рекламой) — его начало. Так позиция с часами идёт только вперёд,
 * и одно и то же время, если оно на стыке записано дважды (скачок назад), у всех устройств ведёт в одно место —
 * первое по списку.
 */
export function locate(
  fragments: readonly LiveFragment[],
  date: number,
): { position: number; gap: boolean } | null {
  const start = windowStart(fragments);
  if (!start || date < start.date) return null;
  for (const fragment of fragments) {
    if (fragment.programDateTime === null) continue;
    if (fragment.programDateTime + fragment.duration * 1000 <= date) continue;
    const gap = date < fragment.programDateTime;
    return { position: fragment.start + (gap ? 0 : (date - fragment.programDateTime) / 1000), gap };
  }
  return null;
}

/** Позиция на шкале `<video>` со временем эфира `date` (мс) — см. {@link locate}. */
export function positionOf(fragments: readonly LiveFragment[], date: number): number | null {
  return locate(fragments, date)?.position ?? null;
}

/** Начало доступного окна: позиция и время эфира первого куска со временем; `null` — таких нет. */
export function windowStart(fragments: readonly LiveFragment[]): { position: number; date: number } | null {
  const first = fragments.find((fragment) => fragment.programDateTime !== null);
  return first ? { position: first.start, date: first.programDateTime! } : null;
}

/** Начинается ли реклама между позицией `here` и целью `target` впереди неё (перемотка вперёд её пропустила бы). */
export function spansAdStart(breaks: readonly AdBreak[], here: number, target: number): boolean {
  return breaks.some((entry) => entry.start > here && entry.start <= target);
}

/** Задевает ли рекламу перемотка назад с `here` на `target`: цель в рекламе или реклама между ними. */
export function touchesAd(breaks: readonly AdBreak[], here: number, target: number): boolean {
  return breaks.some((entry) => entry.start < here && entry.end > target);
}

/**
 * Куда встать, перематывая вперёд к `target` с упреждением `leadS` на своё ожидание данных: упреждение кончается у
 * начала ближайшей рекламы впереди цели — иначе перемотка вдогонку перескочила бы её начало, а это пропуск рекламы
 * автоматикой. Встать на само начало рекламы — не пропуск: её покажут целиком.
 */
export function landing(breaks: readonly AdBreak[], target: number, leadS: number): number {
  const ahead = breaks.filter((entry) => entry.start > target).map((entry) => entry.start);
  return Math.min(target + leadS, ...ahead);
}

/**
 * Куда LIVE ведёт назад — с позиции `here` к общей секунде на `target` позади неё: туда же, если по пути рекламы
 * нет; иначе на конец последней рекламы по пути, если он позади нас (ближе к комнате, не входя в рекламу); `null` —
 * мы сами в рекламе, и назад — это смотреть её снова: не трогаем.
 */
export function liveBack(breaks: readonly AdBreak[], here: number, target: number): number | null {
  const crossed = breaks.filter((entry) => entry.start < here && entry.end > target);
  if (!crossed.length) return target;
  const end = Math.max(...crossed.map((entry) => entry.end));
  return end < here ? end : null;
}
