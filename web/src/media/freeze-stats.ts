/**
 * Что именно замирало и надолго ли (М2, расследование замираний камеры 20.12.2026).
 *
 * ЗАЧЕМ. Сводка приёма и итог звонка несли одно число — замирания всех видеодорожек разом. По нему нельзя было
 * отличить подвисшую камеру собеседника от застывшего показа экрана (статичный экран браузер честно считает
 * замиранием: встреча без камеры с показом на 80 минут дала 761) и «подвисло на треть секунды» от остановки на
 * пять. Пауза видео от SFU не считалась вовсе: клиент её видел и молчал.
 *
 * Здесь только счёт — без LiveKit и без статистики браузера: разности счётчиков приносит тот же опрос, что и
 * раньше (`rx-quality.ts`, `call-quality.ts`), события паузы — сессия.
 */

/** Чьё видео: камера человека, показ экрана или служебный участник (кинозал и прочие интеграции). */
export type VideoSource = 'camera' | 'screen' | 'cinema';

/** Источник видео: служебный участник — кинозал, чем бы он ни публиковал; показ экрана — показ; иначе камера. */
export function videoSourceOf(track: { service: boolean; screen: boolean }): VideoSource {
  return track.service ? 'cinema' : track.screen ? 'screen' : 'camera';
}

/** Границы корзин длительности замирания, с: до 0,3 / до 1 / до 3 / дольше. Граница входит в меньшую корзину. */
export const FREEZE_EDGES_S = [0.3, 1, 3] as const;

/** Потолок счёта в одном поле — тот же, что у замираний в сводке и итоге (`RxQuality.Net`, `ClientQuality.Report`). */
export const MAX_FREEZES = 100_000;

export interface FreezeTally {
  camera: number;
  screen: number;
  cinema: number;
  /** Сколько замираний попало в каждую корзину длительности ({@link FREEZE_EDGES_S}). */
  lengths: [number, number, number, number];
  /** Сколько раз приём дорожки начинался заново ({@link rebuilt}). */
  rebuilds: number;
}

export const emptyTally = (): FreezeTally => ({
  camera: 0,
  screen: 0,
  cinema: 0,
  lengths: [0, 0, 0, 0],
  rebuilds: 0,
});

/** Поля inbound-rtp, по которым виден новый поток прежней дорожки. */
export interface StreamStart {
  trackIdentifier?: string;
  packetsReceived?: number;
}

/**
 * Поток завели заново: у той же дорожки браузера счётчик принятых пакетов упал (Р-206). Картинка при этом стоит, пока не
 * придёт ключевой кадр, а `freezeCount` этого не видит: у нового потока он начинается с нуля.
 *
 * Считается само событие, без секунд: когда между двумя опросами кончился прежний поток, `getStats()` не говорит, и
 * честно вышло бы только «не дольше промежутка между опросами», а он две секунды. Два раза между опросами — одно событие.
 * Другая дорожка — переподписка, а не это.
 */
export function rebuilt(before: StreamStart, now: StreamStart): boolean {
  return (
    now.trackIdentifier !== undefined &&
    now.trackIdentifier === before.trackIdentifier &&
    typeof before.packetsReceived === 'number' &&
    typeof now.packetsReceived === 'number' &&
    now.packetsReceived < before.packetsReceived
  );
}

/**
 * Учесть `count` замираний источника, длившихся вместе `seconds` секунд (разности `freezeCount` и
 * `totalFreezesDuration` между двумя опросами). Браузер прибавляет оба счётчика, когда замирание кончилось, так
 * что одно замирание за опрос известно точно; несколько — делят длительность поровну. `seconds` ≤ 0 — браузер
 * длительность не отдал: замирания считаются по источнику, а в корзины не идут — длину не выдумываем.
 */
export function tallyFreezes(tally: FreezeTally, source: VideoSource, count: number, seconds: number) {
  if (!(count > 0)) return;
  tally[source] += count;
  if (!(seconds > 0)) return;
  const each = seconds / count;
  const bucket = FREEZE_EDGES_S.findIndex((edge) => each <= edge);
  tally.lengths[bucket < 0 ? FREEZE_EDGES_S.length : bucket]! += count;
}

/** Разрезы замираний — полями сводки приёма и итога звонка. Имена общие с ядром и службой аналитики. */
export interface FreezeFields {
  freezesCamera?: number;
  freezesScreen?: number;
  freezesCinema?: number;
  /** Замираний не длиннее 0,3 с, 1 с, 3 с и длиннее трёх секунд. */
  freezeLe300?: number;
  freezeLe1s?: number;
  freezeLe3s?: number;
  freezeGt3s?: number;
  /** Сколько раз поток чужого видео заводили заново ({@link rebuilt}); ядро, которое поля не знает, его пропускает. */
  videoRebuilds?: number;
}

/** Поля из счёта: нулевых нет вовсе, остальные — целые не больше {@link MAX_FREEZES}. */
export function freezeFields(tally: FreezeTally): FreezeFields {
  const fields: FreezeFields = {};
  const put = (key: keyof FreezeFields, value: number) => {
    if (value > 0) fields[key] = Math.min(MAX_FREEZES, Math.round(value));
  };
  put('freezesCamera', tally.camera);
  put('freezesScreen', tally.screen);
  put('freezesCinema', tally.cinema);
  put('freezeLe300', tally.lengths[0]);
  put('freezeLe1s', tally.lengths[1]);
  put('freezeLe3s', tally.lengths[2]);
  put('freezeGt3s', tally.lengths[3]);
  put('videoRebuilds', tally.rebuilds);
  return fields;
}

/** Сколько пауз началось и сколько секунд они длились за промежуток. */
export interface PauseCount {
  count: number;
  seconds: number;
}

/**
 * Паузы видео от SFU (`TrackStreamStateChanged`, R117): сколько их началось и сколько секунд картинку не слали.
 * Считается каждая, а не только дошедшая до надписи (`video-pause.ts` ждёт 0,7 с, чтобы не мигать): для вопроса
 * «сколько замираний дала пауза SFU» важны и короткие.
 */
export class PauseMeter {
  /** Дорожка → с какого момента её пауза ещё не засчитана. */
  private open = new Map<string, number>();
  private count = 0;
  private ms = 0;

  begin(id: string, now: number) {
    if (this.open.has(id)) return;
    this.open.set(id, now);
    this.count++;
  }

  end(id: string, now: number) {
    const since = this.open.get(id);
    if (since === undefined) return;
    this.open.delete(id);
    this.ms += Math.max(0, now - since);
  }

  /** Оставить только подписанные дорожки: отписка — конец паузы. */
  retain(ids: ReadonlySet<string>, now: number) {
    for (const id of [...this.open.keys()]) if (!ids.has(id)) this.end(id, now);
  }

  /** Связь с узлом пересобирается: дорожки будут новые, о паузе SFU скажет заново. */
  endAll(now: number) {
    for (const id of [...this.open.keys()]) this.end(id, now);
  }

  /** Счёт с прошлого вызова; идущая пауза засчитана до `now` и продолжается в следующем промежутке. */
  take(now: number): PauseCount {
    for (const [id, since] of this.open) {
      this.ms += Math.max(0, now - since);
      this.open.set(id, now);
    }
    const taken = { count: this.count, seconds: this.ms / 1000 };
    this.count = 0;
    this.ms = 0;
    return taken;
  }
}
