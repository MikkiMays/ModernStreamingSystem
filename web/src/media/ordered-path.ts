import type { VideoSource } from './freeze-stats';
import { isOrdered, type LinkPath } from './link-quality';
import type { PlayoutClass, PlayoutSample } from './playout';

/**
 * Упорядоченный путь, которому плохо (К2, решение владельца 20.12.2026).
 *
 * ЗАЧЕМ. Расследование замираний камеры (20.12.2026): с 17.12 больше половины звонков шли по TCP — напрямую или
 * внутри VPN. TCP доставляет по порядку: один потерянный сегмент задерживает всё, что шло следом, и картинка
 * подвисает при почти нулевых потерях (634 замирания за 48 минут при потерях 0,03–0,11 %). Переезд ядра в Москву
 * лечит это людям без VPN; людям под VPN (в Telegram Mini App — всем) медиа остаётся в туннеле.
 *
 * ЧТО ДЕЛАЕМ. Пока путь упорядоченный **и на нём видна беда**, своя камера идёт ступенью ниже — тем же
 * `setParameters` на месте, что и при перегрузке процессора (`camera-load.ts`): меньше пакетов — меньше очередь за
 * потерянным сегментом. Человеку — тихая подсказка, что связь идёт через VPN или запасным путём (`PathHint`).
 * Путь стал прямым UDP или минуту держится без беды — всё возвращается.
 *
 * ОТСТУПЛЕНИЕ ОТ X10 И R192. Правило «канал кадр не трогает» остаётся для UDP: там узкий канал — дело кодировщика
 * и распределителя полосы SFU. На упорядоченном пути их оценки врут (пакеты не теряются, а опаздывают), и ждать
 * от них нечего; исключение разрешено владельцем только для `link.ordered`. Кодек камеры при этом не меняется
 * (R189), лестница кодеков не трогается.
 *
 * Здесь только решение — без LiveKit и без статистики: замер собирает сессия из того, что уже читает.
 */
export interface PathSample {
  path: LinkPath;
  rttMs: number | null;
  /** Пик джиттера приёма (`LinkState.jitterMs`). */
  jitterMs: number | null;
  /** Замираний чужих камер с прошлого замера (показ экрана не в счёт: застывший экран — не беда пути). */
  cameraFreezes: number;
  /** Свою отдачу душит канал (`starvedUplink`). */
  starved: boolean;
}

/** Оборот и джиттер, с которых упорядоченный путь считается плохим, — те же, что у оценки канала (`gradeLink`). */
export const TROUBLE_RTT_MS = 250;
export const TROUBLE_JITTER_MS = 60;
/** Столько плохих замеров за {@link TROUBLE_WINDOW_MS} — уже беда, а не всплеск. */
export const TROUBLE_SAMPLES = 3;
export const TROUBLE_WINDOW_MS = 30_000;
/** Столько без единого плохого замера — путь снова здоров. */
export const CALM_MS = 60_000;
/** Потолок терпения: сорвалось вскоре после возврата — следующий возврат вдвое терпеливее, но не дольше этого. */
export const MAX_CALM_MS = 480_000;
/** Путь стал UDP — здоров через столько: смена пути не мигает, но и ждать минуту незачем. */
export const DIRECT_MS = 6_000;
/** Беда в течение стольких после возврата — срыв этого возврата. */
const RELAPSE_MS = 60_000;

/** Плохой ли это замер. Только на упорядоченном пути: на UDP и на неизвестном пути беды здесь не бывает. */
export function pathTroubled(sample: PathSample): boolean {
  if (!isOrdered(sample.path)) return false;
  return (
    (sample.rttMs ?? 0) >= TROUBLE_RTT_MS ||
    (sample.jitterMs ?? 0) >= TROUBLE_JITTER_MS ||
    sample.cameraFreezes > 0 ||
    sample.starved
  );
}

export class OrderedPath {
  /** Путь упорядоченный, и ему плохо: камера идёт ступенью ниже, человеку показана подсказка. */
  troubled = false;
  /** Когда были плохие замеры — в пределах окна. */
  private bad: number[] = [];
  private lastBadAt: number | null = null;
  private directSince: number | null = null;
  private patience = CALM_MS;
  private restoredAt: number | null = null;

  /** Очередной замер пути. @returns `true` — {@link troubled} изменился. */
  observe(sample: PathSample, now: number): boolean {
    // Путь неизвестен — отчёт не пришёл: ни беда, ни здоровье этим не доказаны.
    if (sample.path === 'unknown') return false;
    if (!isOrdered(sample.path)) {
      this.bad = [];
      if (!this.troubled) return false;
      this.directSince ??= now;
      return now - this.directSince >= DIRECT_MS ? this.restore(now) : false;
    }
    this.directSince = null;
    this.bad = this.bad.filter((at) => now - at < TROUBLE_WINDOW_MS);
    if (!pathTroubled(sample))
      return this.troubled && this.lastBadAt !== null && now - this.lastBadAt >= this.patience
        ? this.restore(now)
        : false;
    this.lastBadAt = now;
    this.bad.push(now);
    if (this.troubled || this.bad.length < TROUBLE_SAMPLES) return false;
    // Качание туда-сюда хуже, чем чуть более долгая ступень (как у `CameraLoad`).
    if (this.restoredAt !== null && now - this.restoredAt <= RELAPSE_MS)
      this.patience = Math.min(this.patience * 2, MAX_CALM_MS);
    this.troubled = true;
    return true;
  }

  private restore(now: number) {
    this.troubled = false;
    this.restoredAt = now;
    this.directSince = null;
    this.bad = [];
    return true;
  }
}

/**
 * Ступень камеры на лестнице `cameraLoadLadder`: ступень нагрузки процессора (R192) и ещё одна ниже, пока путь
 * бедствует. `deepest` — номер нижней ступени: глубже лестницы не бывает.
 */
export function cameraStep(loadStep: number, troubled: boolean, deepest: number): number {
  return Math.min(loadStep + (troubled ? 1 : 0), deepest);
}

/**
 * Замирания чужих камер с прошлого замера — признак беды пути для {@link OrderedPath}. Только камеры: статичный
 * показ экрана браузер тоже считает замиранием, а кинозал идёт своим путём. Первый замер дорожки и счётчик,
 * пошедший заново, — точка отсчёта, а не замирания.
 */
export class CameraFreezes {
  private counts = new Map<string, number>();

  take(
    observations: readonly { id: string; kind: PlayoutClass; source?: VideoSource; sample: PlayoutSample }[],
  ): number {
    let fresh = 0;
    const live = new Set<string>();
    for (const { id, kind, source, sample } of observations) {
      if (kind !== 'video' || (source ?? 'camera') !== 'camera') continue;
      const count = sample.freezeCount;
      if (typeof count !== 'number' || !Number.isFinite(count)) continue;
      live.add(id);
      const before = this.counts.get(id);
      this.counts.set(id, count);
      if (before !== undefined && count > before) fresh += count - before;
    }
    for (const id of this.counts.keys()) if (!live.has(id)) this.counts.delete(id);
    return fresh;
  }
}

/** Сколько подсказка о пути видна с начала беды. */
export const HINT_SHOW_MS = 20_000;
/** Не чаще этого подсказка повторяется, пока беда длится или возвращается. */
export const HINT_REPEAT_MS = 600_000;

/**
 * Когда показывать человеку тихую строку «связь идёт через VPN или запасным путём» (К2).
 *
 * Строка — не тревога: она объясняет подвисания и говорит, что можно сделать. Поэтому она появляется, только
 * когда путь и правда бедствует ({@link OrderedPath.troubled}), висит недолго, повторяется редко, а закрытая
 * человеком — не возвращается до конца встречи. Когда всё хорошо, её нет.
 */
export class PathHint {
  private shownAt: number | null = null;
  private visible = false;
  private dismissed = false;

  /** Очередной замер. @returns видна ли строка сейчас. */
  observe(troubled: boolean, now: number): boolean {
    if (this.dismissed) return false;
    if (!troubled) return (this.visible = false);
    if (this.visible) return (this.visible = now - this.shownAt! < HINT_SHOW_MS);
    if (this.shownAt !== null && now - this.shownAt < HINT_REPEAT_MS) return false;
    this.shownAt = now;
    return (this.visible = true);
  }

  /** Человек закрыл строку: во встрече её больше нет. */
  dismiss() {
    this.dismissed = true;
    this.visible = false;
  }
}
