/**
 * Край живого эфира: как далеко от него держаться.
 *
 * ПОЧЕМУ НЕ ПО ОБЪЯВЛЕННОЙ ДЛИНЕ. hls.js держит запас до края в `liveSyncDurationCount` кусков, а длину куска
 * берёт из `#EXT-X-TARGETDURATION` — это потолок, а не правда. Twitch объявляет 5 с при кусках по 2,0 с (замер
 * 07.12.2026), и три «куска» превращались в 15 с вместо 6: LIVE при отставании 14 с не сдвигал видео вовсе.
 * Поэтому запас — по настоящей длине последних кусков; где объявленная с ней сходится (YouTube, VK), всё как было.
 *
 * Куда вести LIVE, здесь больше не решается: у площадок с часами комнаты — на общую секунду (`live-clock.ts`), у
 * остальных — к краю в обе стороны, как до 07.12 (`useRoomSync.resync`). Правило «к краю только вперёд» (07.12)
 * оставляло устройство «на своём краю» там, где оно было, — и LIVE у него не делал ничего (замер на продукте).
 */

/** Запас до края — во столько настоящих длин куска (как `liveSyncDurationCount` у hls.js). */
const LATENCY_COUNT = 3;
/** Но не меньше, секунды: при совсем коротких кусках один опоздавший кусок — уже остановка. */
const LATENCY_MIN = 4;
/** Объявленная длина больше настоящей во столько раз и меньше — поправка не нужна, у hls.js и так верно. */
const LOOSE = 1.5;
/** Средняя — по стольким последним кускам: длина у площадки может меняться посреди эфира. */
const RECENT = 10;

/**
 * Запас до края в секундах по объявленной длине куска (`targetDuration`) и настоящим длинам кусков списка —
 * или `null`, если поправка не нужна (объявленная сходится с настоящей) или считать не по чему.
 */
export function liveLatency(targetDuration: number, durations: readonly number[]): number | null {
  const recent = durations.filter((length) => Number.isFinite(length) && length > 0).slice(-RECENT);
  if (!recent.length || !Number.isFinite(targetDuration) || targetDuration <= 0) return null;
  const mean = recent.reduce((sum, length) => sum + length, 0) / recent.length;
  if (targetDuration <= LOOSE * mean) return null;
  return Math.max(LATENCY_MIN, LATENCY_COUNT * mean);
}
