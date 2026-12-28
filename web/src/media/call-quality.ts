import {
  emptyTally,
  freezeFields,
  rebuilt,
  tallyFreezes,
  type PauseCount,
  type StreamStart,
} from './freeze-stats';
import type { LinkPath, LinkState } from './link-quality';
import type { RetryOutcome } from './path-retry';
import { pathFields, type QualityDetail, type RxObservation } from './rx-quality';

/**
 * Итог звонка для владельца сервера (`POST /rooms/{id}/client-report`, docs/observability.md §15).
 *
 * ЧТО УХОДИТ. Только числа и слова из перечислений: секунды звонка, медиана оборота, средние потери и
 * джиттер приёма, средний битрейт приёма, замирания картинки, путь связи и кодек картинки, которую
 * человек смотрел дольше всего, и кодек своей отдачи (R152). Ни имён, ни адресов, ни номеров участников
 * и дорожек — ядро и не примет ничего, кроме этих полей (`ClientQuality.Report`).
 *
 * ОТКУДА. Из того же опроса статистики, что раз в две секунды решает запас буфера
 * (`PlayoutController.tick`): путь, оборот, потери и джиттер — `LinkState`, байты, кодек и замирания —
 * `inbound-rtp` тех же отчётов. Своего опроса getStats здесь нет; кодек отдачи приносит опрос
 * отдачи (`notePublished`).
 *
 * РАЗРЕЗЫ (М1, 20.12.2026). Расследованию замираний не хватило итога по человеку: ядро складывало итоги в сумму на
 * встречу, а сам итог не говорил, что замирало (камера, показ, кинозал), надолго ли, сколько раз видео ставил на
 * паузу SFU и чем кончались попытки сторожа пути. Теперь это поля итога — те же, что в сводке раз в десять секунд
 * (`rx-quality.ts`), но за весь звонок; ядро передаёт итог службе аналитики строкой на вход.
 */
export type VideoCodec = 'vp8' | 'vp9' | 'h264' | 'h265' | 'av1' | 'other';

export interface CallReport {
  seconds: number;
  rttMs: number | null;
  lossPercent: number | null;
  jitterMs: number | null;
  bitrateKbps: number | null;
  freezes: number;
  freezeSeconds: number;
  /** Секунды, когда потери были больше {@link LOSSY_PERCENT}. */
  lossySeconds: number;
  path: LinkPath;
  codec: VideoCodec | null;
  /**
   * Кодек своей отдачи — тот, которым ушло больше всего байт (R152); `null` — видео не публиковали.
   * Старое ядро поле пропускает.
   */
  publishCodec?: VideoCodec | null;
  /**
   * Сессия аналитики этой страницы (`core/insight.ts`) — по ней служба аналитики находит платформу входа: ОС,
   * браузер, страну и сеть (М1). Ядро её не хранит, только передаёт вместе с итогом.
   */
  sid?: string;
  /** Разрезы за весь звонок (М1): что замирало и надолго ли, паузы SFU, исходы сторожа пути. */
  detail?: QualityDetail;
  /**
   * Только у шифрованной встречи, и только если было что сказать (`MediaSession.encryptionTrouble`): сколько своих
   * кодеков шифр не несёт и сколько раз браузер переставал отвечать о соединении. Старое ядро поля пропускает.
   */
  cipherCodecs?: number;
  cipherUnwatched?: number;
}

/** Короче этого — не звонок, а заглянул и ушёл: итог не шлётся. */
export const MIN_SECONDS = 10;
/** Сутки — потолок ядра для одного итога. */
export const MAX_SECONDS = 86_400;
/** Потери выше этого — «минута с потерями» вкладки «Качество». */
export const LOSSY_PERCENT = 5;
/** Промежуток между опросами длиннее этого (вкладка спала, связь пересобиралась) звонком не считается. */
const GAP_MS = 10_000;
/** Сколько последних замеров оборота держится для медианы: час опросов раз в две секунды. */
const RTT_SAMPLES = 1800;

/** Кодек картинки по `mimeType` статистики: `video/VP8` → `vp8`; незнакомый — `other`. */
export function codecOf(mime: unknown): VideoCodec | null {
  if (typeof mime !== 'string' || !mime.toLowerCase().startsWith('video/')) return null;
  const name = mime.slice(6).toLowerCase();
  if (name === 'vp8' || name === 'vp9' || name === 'h264' || name === 'av1') return name;
  if (name === 'h265' || name === 'hevc') return 'h265';
  return 'other';
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export class CallQuality {
  private last: number | null = null;
  private seconds = 0;
  private lossy = 0;
  private rtts: number[] = [];
  private loss = { sum: 0, count: 0 };
  private jitter = { sum: 0, count: 0 };
  private bytes = new Map<string, number>();
  private received = 0;
  private freezes = new Map<string, { count: number; seconds: number }>();
  private codecs = new Map<VideoCodec, number>();
  private sent = new Map<VideoCodec, number>();
  private paths = new Map<LinkPath, number>();
  /** Счётчики замираний дорожек на прошлом опросе — для разрезов; по `trackSid`, а не по номеру отчёта. */
  private frozen = new Map<string, { count: number; seconds: number } & StreamStart>();
  private tally = emptyTally();
  private pauses: PauseCount = { count: 0, seconds: 0 };
  private retries: Record<RetryOutcome, number> = { recovered: 0, unchanged: 0, skipped: 0 };

  /** Своя отдача за интервал: кодек и байты (`MediaSession.sampleUpstream`). */
  notePublished(codec: VideoCodec, bytes: number) {
    if (bytes > 0) this.sent.set(codec, (this.sent.get(codec) ?? 0) + bytes);
  }

  /**
   * Замеры принятого видео с источником (`PlayoutController.samples`) — для разрезов замираний. Первый замер
   * дорожки — точка отсчёта; счётчик пошёл заново — тоже: разность не вычитается.
   */
  observeVideo(observations: readonly RxObservation[]) {
    for (const { id, kind, source, sample } of observations) {
      if (kind !== 'video') continue;
      const now = {
        count: finite(sample.freezeCount) ?? 0,
        seconds: finite(sample.totalFreezesDuration) ?? 0,
        trackIdentifier: sample.trackIdentifier,
        packetsReceived: sample.packetsReceived,
      };
      const before = this.frozen.get(id);
      this.frozen.set(id, now);
      if (before && rebuilt(before, now)) this.tally.rebuilds++;
      if (!before || now.count < before.count) continue;
      tallyFreezes(this.tally, source ?? 'camera', now.count - before.count, now.seconds - before.seconds);
    }
  }

  /** Паузы видео от SFU с прошлого опроса (`PauseMeter.take`). */
  notePauses(paused: PauseCount) {
    this.pauses.count += Math.max(0, paused.count);
    this.pauses.seconds += Math.max(0, paused.seconds);
  }

  /** Чем кончились попытки сторожа пути (`RetryLog.take`). */
  noteRetries(outcomes: readonly RetryOutcome[]) {
    for (const outcome of outcomes) this.retries[outcome]++;
  }

  /** Один опрос: состояние канала и отчёты getStats подписанных дорожек. */
  observe(link: LinkState, reports: readonly RTCStatsReport[], now: number) {
    const dt = this.last === null ? 0 : now - this.last;
    this.last = now;
    const counted = dt > 0 && dt <= GAP_MS;
    if (counted) {
      this.seconds += dt / 1000;
      if (link.lossPercent !== null && link.lossPercent > LOSSY_PERCENT) this.lossy += dt / 1000;
    }
    if (link.rttMs !== null) {
      this.rtts.push(link.rttMs);
      if (this.rtts.length > RTT_SAMPLES) this.rtts.shift();
    }
    if (link.lossPercent !== null) {
      this.loss.sum += link.lossPercent;
      this.loss.count++;
    }
    if (link.jitterMs !== null) {
      this.jitter.sum += link.jitterMs;
      this.jitter.count++;
    }
    if (link.path !== 'unknown') this.paths.set(link.path, (this.paths.get(link.path) ?? 0) + 1);
    for (const report of reports)
      report.forEach((stat) => {
        if (stat.type !== 'inbound-rtp') return;
        const bytes = finite(stat.bytesReceived) ?? 0;
        const before = this.bytes.get(stat.id);
        this.bytes.set(stat.id, bytes);
        const delta = before !== undefined && bytes >= before ? bytes - before : 0;
        if (counted) this.received += delta;
        if ((stat.kind ?? stat.mediaType) !== 'video') return;
        const codec = codecOf(report.get(stat.codecId)?.mimeType);
        if (codec && delta > 0) this.codecs.set(codec, (this.codecs.get(codec) ?? 0) + delta);
        const count = finite(stat.freezeCount);
        if (count !== null) {
          const known = this.freezes.get(stat.id);
          this.freezes.set(stat.id, {
            count: Math.max(known?.count ?? 0, count),
            seconds: Math.max(known?.seconds ?? 0, finite(stat.totalFreezesDuration) ?? 0),
          });
        }
      });
  }

  /** Итог звонка или `null`, если звонка не было (короче {@link MIN_SECONDS}). */
  summary(): CallReport | null {
    if (this.seconds < MIN_SECONDS) return null;
    const seconds = Math.min(MAX_SECONDS, Math.round(this.seconds));
    const sorted = [...this.rtts].sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null;
    let freezes = 0;
    let freezeSeconds = 0;
    for (const value of this.freezes.values()) {
      freezes += value.count;
      freezeSeconds += value.seconds;
    }
    const most = <T>(map: Map<T, number>): T | null =>
      [...map.entries()].reduce<[T, number] | null>(
        (best, entry) => (!best || entry[1] > best[1] ? entry : best),
        null,
      )?.[0] ?? null;
    const detail: QualityDetail = {
      ...freezeFields(this.tally),
      ...pathFields(this.pauses, this.retries, seconds),
    };
    return {
      seconds,
      rttMs: median === null ? null : Math.min(60_000, Math.round(median)),
      lossPercent: this.loss.count
        ? Math.min(100, Math.round((this.loss.sum / this.loss.count) * 10) / 10)
        : null,
      jitterMs: this.jitter.count ? Math.min(60_000, Math.round(this.jitter.sum / this.jitter.count)) : null,
      bitrateKbps:
        this.received > 0 ? Math.min(1_000_000, Math.round((this.received * 8) / 1000 / this.seconds)) : null,
      freezes: Math.min(100_000, Math.round(freezes)),
      freezeSeconds: Math.min(seconds, Math.round(freezeSeconds)),
      lossySeconds: Math.min(seconds, Math.round(this.lossy)),
      path: most(this.paths) ?? 'unknown',
      codec: most(this.codecs),
      publishCodec: most(this.sent),
      ...(Object.keys(detail).length ? { detail } : {}),
    };
  }
}
