import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import {
  Pause,
  Play,
  Repeat2,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  coverUrl,
  MUSIC_PUBLISHER_LEAD_MS,
  musicSourceName,
  type MusicSource,
  type MusicState,
} from '../core/services';
import type { Translate } from '../i18n';
import { paint } from './brands';
import { IconButton, Slider } from './kit';
import { MusicCover } from './MusicCover';
import {
  afterPrevious,
  afterSkip,
  followClock,
  formatDuration,
  legacyNeedle,
  needlePosition,
  type NeedleAnchor,
} from './music-playback';
import { sourceBrand, sourceIcon } from './music-platforms';

export type PlayerAction = 'play' | 'pause' | 'skip' | 'previous' | 'shuffle' | 'repeat';

/**
 * Как этот слушатель слышит музыку: способ (`MediaSession.musicMode`: `local` — файл с устройства по общим
 * часам, `live` — живая дорожка бота, `idle` — музыки нет) и подгружается ли файл (`MediaSession.music`).
 */
export interface MusicHearing {
  mode: 'idle' | 'local' | 'live';
  buffering: boolean;
}

/** Музыка у этого слушателя играет с устройства, а не живой дорожкой бота. */
const fromDevice = (local: MusicHearing | undefined): local is MusicHearing => local?.mode === 'local';

/** Что сейчас со звуком — словами. «Играет» — только когда звук и правда идёт. */
export function playerStatus(t: Translate, state: MusicState, local?: MusicHearing): string {
  const current = state.queue[0];
  const device = fromDevice(local);
  // Голодающий источник и переподключение издателя (R09/R04) на слух — тишина, и подпись обязана это
  // говорить, а не «Играет». Слушатель, у которого музыка играет с устройства, их не слышит: бот у него молчит.
  if (state.status === 'connecting') return t(($) => $.music.player.status.connecting);
  if (state.status === 'reconnecting' && !device) return t(($) => $.music.player.status.reconnecting);
  if (!current) return t(($) => $.music.player.status.empty);
  if (state.paused) return t(($) => $.music.player.status.paused);
  // Файлу с устройства не хватает данных: у этого слушателя тишина, у остальных музыка идёт.
  if (device && local.buffering) return t(($) => $.music.player.status.buffering);
  if (state.status === 'starved' && !device) return t(($) => $.music.player.status.starved);
  return t(($) => $.music.player.status.playing);
}

/**
 * Звук идёт прямо сейчас: есть трек и не пауза; у живой дорожки — служба играет, у файла с устройства — он не
 * подгружается (что с издателем, такой слушатель не слышит).
 */
export function soundsNow(state: MusicState, local?: MusicHearing): boolean {
  if (fromDevice(local)) return !!state.queue[0] && !state.paused && !local.buffering;
  return !!state.queue[0] && state.status === 'playing' && !state.paused;
}

/** Чем считать иглу: запас буфера живой дорожки, способ слушателя и общие часы службы. */
export interface PlaybackClocks {
  /** На сколько миллисекунд мы слышим живую дорожку позже издателя (`MediaSession.musicPlayoutMs`). */
  behind?: () => number;
  local?: MusicHearing;
  /** Время службы по общим часам, мс (`MediaSession.musicClockNow`); `null` — не сверены. */
  clockNow?: () => number | null;
}

/**
 * Игла трека с ходом времени между ответами службы. Есть общие часы (`state.clock`) и они сверены — место по
 * часам, одно у всех слушателей (`needlePosition`): и с устройства, и у живой дорожки — издатель идёт впереди
 * часов на свою фору (`MUSIC_PUBLISHER_LEAD_MS`) ровно затем, чтобы звук дошёл до уха к часам, вычитать запас
 * её буфера нельзя. Иначе — позиция из ответа плюс прошедшее
 * (`legacyNeedle`): лента отвечает только на перемены (долгий опрос), позиция в ответе бывает и 20-секундной
 * давности, а игла идёт плавно. `behind` — на сколько мы слышим живую дорожку позже издателя у службы без часов:
 * игла совпадает со звуком, а не с тем, что издатель уже отправил (R03).
 *
 * Время читается здесь же, в отрисовке, а такт раз в 250 мс её только будит: часы службы и машины — одного
 * кадра. Отсчёт без часов — в `ref`: он переживает кадры и продолжает с места, которое игла показала по часам.
 */
export function usePlayback(state: MusicState, { behind, local, clockNow }: PlaybackClocks = {}) {
  const current = state.queue[0];
  const playing = soundsNow(state, local);
  const clock = state.clock ?? null;
  // По часам игла идёт, пока трек идёт по расписанию службы, — и пока у этого слушателя файл подгружается.
  const moving = playing || (!!clock && !clock.paused);
  const [, setFrame] = useState(0);
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => setFrame((frame) => frame + 1), 250);
    return () => clearInterval(timer);
  }, [moving, current?.id]);
  const anchor = useRef<NeedleAnchor | null>(null);
  const now = Date.now();
  const legacy = legacyNeedle(anchor.current, {
    served: state.position,
    trackId: current?.id,
    playing,
    now,
    limit: current?.duration ?? state.position,
    // Что вычесть из позиции издателя, чтобы попасть на слышимое. У службы с часами (ключ `clock`) он идёт впереди
    // часов на свою фору, а часы — то, что слышно: вычитается фора — и конец сверки часов иглу не сдвигает. У службы
    // постарше — запас буфера приёма (R03). Нужен и на паузе: отсчёт берёт показанное место.
    behindMs: 'clock' in state ? MUSIC_PUBLISHER_LEAD_MS : (behind?.() ?? 0),
  });
  const serverNow = clock ? (clockNow?.() ?? null) : null;
  const position = needlePosition(state, serverNow, legacy.position);
  const timed = !!clock && serverNow !== null && clock.trackId === current?.id;
  anchor.current = timed ? followClock(legacy.anchor, position, now, !clock.paused) : legacy.anchor;
  return position;
}

/**
 * «Сейчас играет» (R44, R128): обложка крупно, название, исполнитель и одна тихая строка — знак
 * источника, площадка и что со звуком (эквалайзер или «На паузе»); игла с временем под ней;
 * shuffle · ⏮ · ⏯ · ⏭ · repeat; громкость у себя.
 *
 * Монохром (R128, владелец: «внутри плеера стало ужасно пестро»): игла, громкость и круг ⏯ —
 * цветом текста, а не площадки; цвет площадки — только у крошечного знака источника. Круг ⏯ —
 * сплошной: в тёмной теме светлый, в светлой — тёмный. Подсветка карточки — размытая обложка
 * (`data-backdrop`), едва заметная: текст на ней остаётся AA в обеих темах.
 *
 * ⏮ — как у любого плеера: дольше трёх секунд трека — с начала, иначе предыдущий трек (служба помнит
 * сыгранные, `previous`). Перетаскивание иглы не шлёт `seek`, пока её не отпустили.
 */
export function MusicPlayer({
  state,
  canUse,
  volume,
  onVolume,
  onCommand,
  onSeek,
  behind,
  local,
  clockNow,
}: {
  state: MusicState;
  canUse: boolean;
  volume: number;
  onVolume: (value: number) => void;
  onCommand: (action: PlayerAction, extra?: { enabled?: boolean }, patch?: Partial<MusicState>) => void;
  onSeek: (position: number) => void;
  /** На сколько миллисекунд мы слышим живую дорожку позже издателя. */
  behind?: () => number;
  /** Как этот слушатель слышит музыку: с устройства или живой дорожкой, подгружается ли файл. */
  local?: MusicHearing;
  /** Время службы по общим часам, мс; `null` — не сверены. */
  clockNow?: () => number | null;
}) {
  const { t } = useTranslation();
  const id = useId();
  const current = state.queue[0];
  const playing = soundsNow(state, local);
  const [dragging, setDragging] = useState<number | null>(null);
  const position = usePlayback(state, { behind, local, clockNow });
  const commit = (value: number) => {
    setDragging(null);
    onSeek(value);
  };
  const percent = Math.round(volume * 100);
  const backdrop = current?.cover
    ? ({ '--music-cover': `url("${coverUrl(current.cover)}")` } as CSSProperties)
    : undefined;
  const paused = state.paused || !current;
  return (
    <section
      className="music-now"
      aria-labelledby={`${id}-label`}
      data-playing={playing || undefined}
      data-empty={!current || undefined}
      data-backdrop={current?.cover ? 'true' : undefined}
      style={backdrop}
    >
      <h4 className="music-now__label" id={`${id}-label`}>
        {t(($) => $.music.player.label)}
      </h4>
      <div className="music-now__head">
        <MusicCover track={current} size="lg" />
        <div className="music-now__meta">
          <div className="music-now__line">
            <strong className="music-now__title">
              {current?.title ?? t(($) => $.music.player.firstTrack)}
            </strong>
          </div>
          <span className="music-now__artist">
            {current
              ? current.artist || t(($) => $.music.player.addedBy, { name: current.addedBy })
              : t(($) => $.music.player.emptyHint)}
          </span>
          {current && (
            <span className="music-now__source">
              <SourceMark source={current.source} />
              <span className="music-now__from">{musicSourceName(t, current.source)}</span>
              <span className="music-now__status" data-sounding={playing || undefined}>
                {playing ? (
                  <>
                    <Equalizer />
                    <span className="music-now__said">{playerStatus(t, state, local)}</span>
                  </>
                ) : (
                  playerStatus(t, state, local)
                )}
              </span>
            </span>
          )}
        </div>
      </div>
      {current && (
        <div className="music-now__progress">
          <Slider
            className="music-scrub"
            min={0}
            max={Math.max(1, current.duration)}
            step={1}
            disabled={!canUse}
            label={t(($) => $.music.player.position)}
            value={dragging ?? position}
            onChange={(e) => setDragging(Number(e.target.value))}
            onValueCommitted={commit}
          />
          <span className="music-now__time">{formatDuration(dragging ?? position)}</span>
          <span className="music-now__time">{formatDuration(current.duration)}</span>
        </div>
      )}
      {/* Пусто — карточка зовёт добавить трек, а не показывает пульт, которым нечего играть. */}
      {current && (
        <div className="music-now__controls">
          <IconButton
            label={t(($) => $.music.player.shuffle)}
            className="music-now__toggle"
            disabled={!canUse || state.queue.length < 3}
            onClick={() => onCommand('shuffle')}
          >
            <Shuffle />
          </IconButton>
          <IconButton
            label={t(($) => $.music.player.previous)}
            className="music-now__step"
            disabled={!canUse || !current}
            onClick={() => onCommand('previous', undefined, afterPrevious(position))}
          >
            <SkipBack fill="currentColor" />
          </IconButton>
          <IconButton
            label={state.paused ? t(($) => $.music.player.resume) : t(($) => $.music.player.pause)}
            className="music-play"
            data-icon={paused ? 'play' : 'pause'}
            disabled={!canUse || !current}
            onClick={() =>
              onCommand(state.paused ? 'play' : 'pause', undefined, {
                paused: !state.paused,
                status: state.paused ? 'playing' : 'paused',
              })
            }
          >
            {paused ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}
          </IconButton>
          <IconButton
            label={t(($) => $.music.player.next)}
            className="music-now__step"
            disabled={!canUse || !current}
            onClick={() => onCommand('skip', undefined, afterSkip(state))}
          >
            <SkipForward fill="currentColor" />
          </IconButton>
          <IconButton
            label={t(($) => $.music.player.repeat)}
            className="music-now__toggle"
            aria-pressed={state.repeat}
            data-on={state.repeat || undefined}
            disabled={!canUse}
            onClick={() => onCommand('repeat', { enabled: !state.repeat }, { repeat: !state.repeat })}
          >
            <Repeat2 />
          </IconButton>
        </div>
      )}
      {current && state.participantId && (
        <div className="music-now__volume" title={`${t(($) => $.music.player.volume)}: ${percent}%`}>
          {percent === 0 ? <VolumeX aria-hidden="true" /> : <Volume1 aria-hidden="true" />}
          {/*
            Музыке усиление не положено. Тихий собеседник — это случайность его микрофона, и
            её честно исправлять усилением; трек же приходит сведённым и на своём уровне, и
            всё сверх 100 % — это не «громче», а клиппинг. Потолок в 200 % остаётся у людей.
          */}
          <Slider
            className="music-scrub"
            min={0}
            max={100}
            step={1}
            value={percent}
            label={t(($) => $.music.player.volume)}
            onChange={(e) => onVolume(Number(e.target.value) / 100)}
          />
          <Volume2 aria-hidden="true" />
        </div>
      )}
    </section>
  );
}

/**
 * Знак источника — единственное место цвета площадки в плеере (R128): квадратик 16 с её знаком,
 * рядом с её именем. Кнопки, вкладки, игла и круг ⏯ площадку не повторяют.
 */
export function SourceMark({ source }: { source: MusicSource }) {
  const Icon = sourceIcon(source);
  return (
    <span className="music-source-mark" style={paint(sourceBrand(source))} aria-hidden="true">
      <Icon />
    </span>
  );
}

/** Три полоски цветом текста рядом: единственное, что движется само, — потому что это звук. */
export function Equalizer() {
  return (
    <span className="music-eq" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}
