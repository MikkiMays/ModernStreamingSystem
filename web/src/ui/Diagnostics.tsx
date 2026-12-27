import { useEffect, useId, useState, type ReactNode } from 'react';
import { Track } from 'livekit-client';
import { ClipboardCopy, Headset, MessageSquareWarning, RotateCcw, Wifi } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Meeting } from '../core/meeting';
import { publicApi } from '../api/client';
import { encryptionDebug, type EncryptionDebug } from '../core/meeting-encryption';
import { callReportText, diagnosticsText } from '../core/support';
import { Store } from '../core/store';
import { locale, type Translate } from '../i18n';
import type { CameraEvent } from '../media/camera-log';
import type { MusicPlayerState } from '../media/music-player';
import { StatsSampler, type Sample } from '../media/diagnostics';
import type { CodecInfo, PublishSource } from '../media/codec-planner';
import { gradeName, pathName } from '../media/link-quality';
import { nodeCountry, nodeProbe } from '../media/node-probe';
import { useStore } from './primitives';
import { Button, Dialog, Flag } from './kit';
import { DeviceCheck } from './DeviceCheck';
import './diagnostics.css';

const NO_CAMERA_EVENTS = new Store<readonly CameraEvent[]>([]);

/** Причины, которыми браузер объясняет ограничение передачи; незнакомую показываем как есть. */
const LIMITS = ['none', 'cpu', 'bandwidth', 'unknown'] as const;
type Limit = (typeof LIMITS)[number];
const isLimit = (value: string): value is Limit => (LIMITS as readonly string[]).includes(value);

/** Железо или процессор — словом из каталога (`diagnostics.engine`). */
const engineKey = (value: boolean | null | undefined) =>
  value === true ? 'hw' : value === false ? 'sw' : 'unknown';

/** Строка «подпись — значение» сводки: подпись слева приглушённо, значение справа. */
function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="diagnostics-metric">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const engineWord = (value: boolean | null | undefined) =>
  value === true ? 'hw' : value === false ? 'sw' : 'hw?';

/**
 * Дорожка строкой для «Скопировать отчёт о звонке» (R29, MEDIA-DIAGNOSIS §8): вид, направление и
 * числа — без имени участника и адресов. Ключи по-английски, как у диагностики обращения.
 */
export function sampleLine(sample: Sample): string {
  const ms = (value: number | null) => (value === null ? 'n/a' : `${Math.round(value)} ms`);
  return [
    `track: ${sample.kind} ${sample.outbound ? 'send' : 'receive'}`,
    `${Math.round(sample.mbps * 1000)} kbps`,
    `loss ${sample.loss === null ? 'n/a' : `${sample.loss.toFixed(1)}%`}`,
    `rtt ${ms(sample.rttMs)}`,
    `buffer ${ms(sample.bufferMs)}`,
    ...(sample.kind === 'video'
      ? [`${sample.width}x${sample.height}@${sample.fps.toFixed(0)}`]
      : sample.outbound
        ? []
        : [`concealment ${sample.concealmentEvents}`, ...(sample.silentSource ? ['silent source'] : [])]),
    sample.codec,
    // Кодек видео целиком (R152): профиль, слои, железо или процессор, мс на кадр.
    ...(sample.kind === 'video'
      ? [
          ...(sample.fmtp ? [sample.fmtp] : []),
          ...(sample.scalabilityMode ? [sample.scalabilityMode] : []),
          engineWord(sample.powerEfficient),
          sample.implementation,
          `${sample.outbound ? 'encode' : 'decode'} ${sample.processingMs === null ? 'n/a' : `${sample.processingMs.toFixed(1)} ms`}`,
        ]
      : []),
  ].join(' · ');
}

/** Выбор кодека своей отдачи строкой для отчёта: кодек, железо, слои, причина, смены (R152). */
export function codecLine(source: PublishSource, info: CodecInfo): string {
  const { decision } = info;
  return [
    `codec ${source}: ${decision.codec} ${decision.hw ? 'hw' : 'sw'}`,
    decision.scalabilityMode ?? 'L1T1',
    decision.simulcast ? 'simulcast' : 'single',
    `backup ${decision.backup || 'none'}${decision.backupActive ? ' active' : ''}`,
    `reason ${decision.reason}`,
    `fallbacks ${info.fallbacks}`,
    `switches ${info.switches}`,
  ].join(' · ');
}

/** Смещение часов музыки до службы и оборот сверки, мс (`MediaSession.musicClockEstimate`). */
type ClockEstimate = { offset: number; rtt: number } | null;

/**
 * Музыка строкой для отчёта (план музыки по общим часам): с устройства — расхождение с общим местом со знаком
 * (минус — отстаёт), подгрузки за встречу, запас загрузки и сверка часов; живой дорожкой — причина отката.
 * Латиницей, как остальные строки.
 */
export function musicLine(mode: 'local' | 'live', player: MusicPlayerState, clock: ClockEstimate): string {
  const ms = (value: number) => `${Math.round(value)}ms`;
  const drift = player.driftAvgMs ?? player.driftMs;
  const clockText = `clock=${clock ? `${ms(clock.offset)}/${ms(clock.rtt)}` : 'n/a'}`;
  if (mode === 'local')
    return [
      'music: local',
      `drift=${drift === null ? 'n/a' : ms(drift)}`,
      `stalls=${player.stalls}`,
      `ahead=${Math.round(player.aheadS)}s`,
      clockText,
      ...(player.buffering ? ['buffering'] : []),
    ].join(' ');
  return [
    'music: live',
    ...(player.fallback ? [`(${player.fallback})`] : []),
    ...(player.stalls ? [`stalls=${player.stalls}`] : []),
    clockText,
  ].join(' ');
}

/**
 * Строка «Музыка»: с устройства — расхождение с общим местом (сглаженное, по модулю) и подгрузки; живой
 * дорожкой — почему (откат плеера); без причины — с устройства этому слушателю нельзя.
 */
function musicText(t: Translate, mode: 'local' | 'live', player: MusicPlayerState): string {
  const drift = player.driftAvgMs ?? player.driftMs;
  const fallback = player.fallback;
  const parts =
    mode === 'local'
      ? [
          drift === null
            ? t(($) => $.diagnostics.music.device)
            : t(($) => $.diagnostics.music.local, { ms: Math.round(Math.abs(drift)) }),
        ]
      : [
          t(($) => $.diagnostics.music.live),
          ...(fallback ? [t(($) => $.diagnostics.music.reasons[fallback])] : []),
        ];
  if (mode === 'local' || player.stalls > 0)
    parts.push(t(($) => $.diagnostics.music.stalls, { count: player.stalls }));
  return parts.join(' · ');
}

/** Чья это дорожка отдачи — камера или показ; у остального выбора кодека нет. */
const publishSourceOf = (source: Track.Source): PublishSource | null =>
  source === Track.Source.Camera ? 'camera' : source === Track.Source.ScreenShare ? 'screen' : null;

/** Служебные сведения о шифровании строками «имя — значение»: вид встречи поимённо, счётчики — как есть. */
async function encryptionLines(debug: EncryptionDebug): Promise<[name: string, value: string][]> {
  const { view = null, ...state } = debug.state() ?? {};
  const told = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
  const lines = (prefix: string, from: object) =>
    Object.entries(from).map(([name, value]): [string, string] => [`${prefix}${name}`, told(value)]);
  return [
    ...lines('state.', state),
    ...lines('state.view.', view ?? {}),
    ...lines('', await debug.metrics()),
  ];
}

/** Шифрование встречи под флагом разработчика (Р-194): латиницей, как строки отчёта, — людям этого раздела не видно. */
function EncryptionDebugCard({ titleId }: { titleId: string }) {
  const [lines, setLines] = useState<[string, string][]>([]);
  useEffect(() => {
    let disposed = false;
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      const debug = encryptionDebug();
      if (!debug) return setLines([]);
      busy = true;
      void encryptionLines(debug)
        .then((next) => {
          if (!disposed) setLines(next);
        })
        .finally(() => {
          busy = false;
        });
    }, 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, []);
  if (!lines.length) return null;
  return (
    <section className="diagnostics-card" aria-labelledby={titleId}>
      <h3 className="diagnostics-card__title" id={titleId}>
        E2EE
      </h3>
      <ul className="diagnostics-camera-log">
        {lines.map(([name, value]) => (
          <li key={name} data-testid="diagnostics-e2ee">
            <code>{name}</code> {value}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * «Диагностика» встречи: проверка своих устройств, сеть, подробности каждой дорожки и «зависло».
 *
 * Окно набора (`Dialog`, слой 50), без подзаголовка (R47). Подробности аудио и видео — обычный
 * раздел, а не сворачиваемый `<details>` с системным ▼ (R48): прятать нечего, это и есть ответ на
 * «почему лагает». У принятого звука видно и тишину издателя, и пропуски, которые браузер заполнил
 * заглушкой (R09, R29), а «Скопировать отчёт о звонке» кладёт в буфер то, что просит поддержка, — без
 * имён и адресов. Разделы — карточками на токенах отступов (R29). Подвал: «Сообщить о проблеме» и
 * «Поддержка» закрывают диагностику и открывают поддержку (`onReport`, `onHelp`, R49, R79): окна
 * заменяют друг друга, а не ложатся стопкой.
 */
export default function Diagnostics({
  meeting,
  onClose,
  onHelp,
  onReport,
}: {
  meeting: Meeting;
  onClose: () => void;
  onHelp: () => void;
  onReport: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [samples, setSamples] = useState<(Sample & { name: string; source: Track.Source; local: boolean })[]>(
    [],
  );
  const [codecs, setCodecs] = useState<Partial<Record<PublishSource, CodecInfo>>>({});
  const [network, setNetwork] = useState<{ running: boolean; times: number[]; failures: number }>({
    running: false,
    times: [],
    failures: 0,
  });
  const [targets, setTargets] = useState<ReturnType<Meeting['media']['playoutTargets']>>([]);
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);
  const preferences = useStore(meeting.media.preferences);
  const media = useStore(meeting.media.state);
  const link = useStore(meeting.media.link);
  const control = useStore(meeting.control.state);
  const snapshot = useStore(meeting.snapshot);
  // Паузы видео от SFU (R117): их причина — всегда наш собственный канал приёма, поэтому и сказать
  // о них место здесь, в «Сети», а не у собеседника.
  const pausedNow = useStore(meeting.media.videoPaused);
  // Задержка доски (R159): от штриха соседа до этого экрана, пока доска на сцене.
  const board = useStore(meeting.boardLatency);
  const pauses = useStore(meeting.media.videoPauseCount);
  // Журнал камеры (R189, И7): что сторож заметил и чем кончилось — без текста и имён.
  const cameraEvents = useStore(meeting.media.cameraLog?.events ?? NO_CAMERA_EVENTS);
  // Журнал микрофона (R191): что задержало включение.
  const micEvents = useStore(meeting.media.micLog?.events ?? NO_CAMERA_EVENTS);
  const stalls = useStore(meeting.media.videoStallCount);
  // Как этот слушатель слышит музыку встречи: с устройства по общим часам или живой дорожкой бота.
  const musicMode = useStore(meeting.media.musicMode);
  const musicPlayer = useStore(meeting.media.music.state);
  useEffect(() => {
    let disposed = false;
    let busy = false;
    const sampler = new StatsSampler();
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      setTargets(meeting.media.playoutTargets());
      setCodecs({
        camera: meeting.media.codecInfo('camera') ?? undefined,
        screen: meeting.media.codecInfo('screen') ?? undefined,
      });
      void Promise.all(
        meeting.media.tracks.get().map(async (tile) =>
          (await sampler.sample(tile.track).catch(() => [])).map((sample) => ({
            ...sample,
            name: tile.name,
            source: tile.source,
            local: tile.local,
          })),
        ),
      )
        .then((result) => {
          if (!disposed) setSamples(result.flat());
        })
        .finally(() => {
          busy = false;
        });
    }, 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [meeting]);
  const testNetwork = async () => {
    if (network.running) return;
    const times: number[] = [];
    let failures = 0;
    setNetwork({ running: true, times, failures });
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      try {
        await publicApi.capabilities();
        times.push(performance.now() - start);
      } catch {
        failures++;
      }
      setNetwork({ running: i < 4, times: [...times], failures });
    }
  };
  const copyReport = async () => {
    const text = [
      diagnosticsText(),
      callReportText(meeting.media.callReport()),
      // Путь прямо сейчас (`direct-udp`, `relay-tls`…), а не преобладавший за звонок, как `path` выше (R149).
      `path now: ${link.path}`,
      ...(meeting.media.relayOnly ? ['relay only: tls'] : []),
      ...(media.blocked ? [`media blocked: ${media.blocked.tls ? 'turn-tls offered' : 'no turn-tls'}`] : []),
      ...targets.map((target) => `playout: ${target.kind} ${target.targetMs} ms`),
      ...(musicMode === 'idle'
        ? []
        : [musicLine(musicMode, musicPlayer, meeting.media.musicClockEstimate())]),
      ...(pauses ? [`video paused by sfu: ${pauses}`] : []),
      ...(stalls ? [`video stalled, cause unknown: ${stalls}`] : []),
      ...Object.entries(meeting.media.cameraHealReport()).map(
        ([action, count]) => `camera self-heal: ${action} ${count}`,
      ),
      ...(['camera', 'screen'] as const).flatMap((source) => {
        const info = codecs[source];
        return info ? [codecLine(source, info)] : [];
      }),
      ...(board ? [`board latency: p50 ${board.p50} ms, p95 ${board.p95} ms (${board.count})`] : []),
      `media node: ${snapshot.mediaNode}`,
      ...samples.map(sampleLine),
      ...(meeting.media.cameraLog?.lines() ?? []),
      ...(meeting.media.micLog?.lines() ?? []),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied('done');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t(($) => $.diagnostics.title)}
      size="lg"
      className="diagnostics-dialog"
      footer={
        <>
          <Button size="sm" variant="quiet" icon={<MessageSquareWarning />} onClick={onReport}>
            {t(($) => $.diagnostics.report)}
          </Button>
          <Button size="sm" variant="quiet" icon={<Headset />} onClick={onHelp}>
            {t(($) => $.support.open)}
          </Button>
        </>
      }
    >
      <div className="diagnostics">
        <DeviceCheck preferences={preferences} />
        <section className="diagnostics-card" aria-labelledby={`${id}-network`}>
          <div className="diagnostics-card__head">
            <h3 className="diagnostics-card__title" id={`${id}-network`}>
              <Wifi aria-hidden="true" /> {t(($) => $.diagnostics.network)}
            </h3>
            {/* Узел встречи и флаг — ненавязчиво сверху карточки (R200, владелец: «невзначай сверху»). */}
            {snapshot.mediaNode && (
              <span className="diagnostics-card__node" data-testid="diagnostics-node">
                <Flag country={nodeCountry(snapshot.mediaNode)} />
                <span>
                  {nodeProbe.latency(snapshot.mediaNode) === null
                    ? nodeProbe.title(snapshot.mediaNode, locale(t))
                    : t(($) => $.diagnostics.nodeMs, {
                        node: nodeProbe.title(snapshot.mediaNode, locale(t)),
                        ms: nodeProbe.latency(snapshot.mediaNode),
                      })}
                </span>
              </span>
            )}
          </div>
          <dl className="diagnostics-metrics">
            <Metric label={t(($) => $.diagnostics.media.label)}>
              {media.status === 'connected'
                ? t(($) => $.diagnostics.media.connected)
                : media.status === 'recovering'
                  ? t(($) => $.diagnostics.media.recovering)
                  : media.blocked
                    ? t(($) => $.diagnostics.media.blocked)
                    : t(($) => $.diagnostics.media.disconnected)}
            </Metric>
            <Metric label={t(($) => $.diagnostics.control.label)}>
              {control === 'connected'
                ? t(($) => $.diagnostics.control.connected)
                : control === 'closed'
                  ? t(($) => $.diagnostics.control.closed)
                  : t(($) => $.diagnostics.control.connecting)}
            </Metric>
            <Metric label={t(($) => $.diagnostics.quality.label)}>
              {t(($) => $.diagnostics.quality.values[media.quality])}
            </Metric>
            <Metric label={t(($) => $.diagnostics.path)}>
              {pathName(t, link.path)} · {gradeName(t, link.grade)}
            </Metric>
            {/* Узел медиа встречи (R195) и измеренный до него путь с этого устройства. */}
            <Metric label={t(($) => $.diagnostics.node)}>
              {nodeProbe.latency(snapshot.mediaNode) === null
                ? nodeProbe.title(snapshot.mediaNode, locale(t))
                : t(($) => $.diagnostics.nodeMs, {
                    node: nodeProbe.title(snapshot.mediaNode, locale(t)),
                    ms: nodeProbe.latency(snapshot.mediaNode),
                  })}
            </Metric>
            <Metric label={t(($) => $.diagnostics.jitter.label)}>
              {link.jitterMs === null
                ? t(($) => $.diagnostics.noData)
                : t(($) => $.diagnostics.jitter.value, { ms: Math.round(link.jitterMs) })}
            </Metric>
            <Metric label={t(($) => $.diagnostics.buffer.label)}>
              {targets.length
                ? targets
                    .map((target) =>
                      t(($) => $.diagnostics.buffer.target, {
                        kind: t(($) => $.diagnostics.buffer.kinds[target.kind]),
                        ms: target.targetMs,
                      }),
                    )
                    .join(' · ')
                : t(($) => $.diagnostics.buffer.none)}
            </Metric>
            {musicMode !== 'idle' && (
              <Metric label={t(($) => $.diagnostics.music.label)}>
                {musicText(t, musicMode, musicPlayer)}
              </Metric>
            )}
            {board && (
              <Metric label={t(($) => $.diagnostics.board.label)}>
                {t(($) => $.diagnostics.board.value, { p50: board.p50, p95: board.p95 })}
              </Metric>
            )}
          </dl>
          {/* Сеть не пропускает звонок (R149): техника — здесь, а не на плашке встречи (R180). */}
          {media.blocked && (
            <p className="diagnostics-card__note" data-tone="warning" role="status">
              {media.blocked.tls
                ? t(($) => $.diagnostics.media.blockedTls)
                : t(($) => $.diagnostics.media.blockedNoTls)}
            </p>
          )}
          {/* Рычаг поддержки (`media/turn-tls.ts`): видно, что путь выбран руками, а не сетью. */}
          {meeting.media.relayOnly ? (
            <p className="diagnostics-card__note" data-tone="warning" role="status">
              {t(($) => $.diagnostics.relayOnly)}
            </p>
          ) : (
            link.ordered && (
              <p className="diagnostics-card__note" data-tone="warning" role="status">
                {t(($) => $.diagnostics.ordered)}
              </p>
            )
          )}
          {pauses > 0 && (
            <p
              className="diagnostics-card__note"
              data-tone={Object.values(pausedNow).includes('sfu') ? 'warning' : undefined}
              role="status"
            >
              {t(($) => $.diagnostics.videoPaused, { count: pauses })}
            </p>
          )}
          <div className="diagnostics-card__actions">
            <Button size="sm" loading={network.running} onClick={() => void testNetwork()}>
              {network.running ? t(($) => $.diagnostics.checking) : t(($) => $.diagnostics.check)}
            </Button>
            {!!(network.times.length + network.failures) && (
              <p role="status" className="diagnostics-card__result">
                {t(($) => $.diagnostics.result.text, {
                  answer: network.times.length
                    ? t(($) => $.diagnostics.result.average, {
                        average: Math.round(network.times.reduce((a, b) => a + b, 0) / network.times.length),
                        min: Math.round(Math.min(...network.times)),
                        max: Math.round(Math.max(...network.times)),
                      })
                    : t(($) => $.diagnostics.result.none),
                  ok: network.times.length,
                  total: network.times.length + network.failures,
                })}
              </p>
            )}
          </div>
          <p className="diagnostics-card__note">{t(($) => $.diagnostics.footnote)}</p>
        </section>
        <section className="diagnostics-card" aria-labelledby={`${id}-details`}>
          <h3 className="diagnostics-card__title" id={`${id}-details`}>
            {t(($) => $.diagnostics.details)}
          </h3>
          {!samples.length && <p className="diagnostics-card__note">{t(($) => $.diagnostics.noTracks)}</p>}
          {samples.map((sample, i) => (
            <article className="diagnostics-track" key={`${sample.name}-${i}`}>
              <h4 className="diagnostics-track__title">
                {sample.name} ·{' '}
                {sample.kind === 'audio' ? t(($) => $.diagnostics.audio) : t(($) => $.diagnostics.video)} ·{' '}
                {sample.direction}
              </h4>
              <dl className="diagnostics-metrics">
                {sample.kind === 'video' && (
                  <>
                    <Metric label={t(($) => $.diagnostics.resolution)}>
                      {sample.width} × {sample.height}
                    </Metric>
                    <Metric label={t(($) => $.diagnostics.fps)}>{sample.fps.toFixed(1)}</Metric>
                  </>
                )}
                <Metric label={t(($) => $.diagnostics.bitrate)}>
                  {t(($) => $.diagnostics.kbps, { value: (sample.mbps * 1000).toFixed(0) })}
                </Metric>
                <Metric label={t(($) => $.diagnostics.loss)}>
                  {sample.loss === null ? t(($) => $.diagnostics.noData) : `${sample.loss.toFixed(1)}%`}
                </Metric>
                <Metric label={t(($) => $.diagnostics.connection)}>{sample.transport}</Metric>
                <Metric label={t(($) => $.diagnostics.rtt)}>
                  {sample.rttMs === null
                    ? t(($) => $.diagnostics.noData)
                    : t(($) => $.diagnostics.ms, { value: sample.rttMs.toFixed(0) })}
                </Metric>
                <Metric label={t(($) => $.diagnostics.codec)}>{sample.codec}</Metric>
                {sample.kind === 'video' && sample.fmtp && (
                  <Metric label={t(($) => $.diagnostics.profile)}>{sample.fmtp}</Metric>
                )}
                {sample.kind === 'video' && sample.outbound && (
                  <Metric label={t(($) => $.diagnostics.layers)}>
                    {sample.scalabilityMode ?? t(($) => $.diagnostics.singleLayer)}
                  </Metric>
                )}
                <Metric label={t(($) => $.diagnostics.bufferRx)}>
                  {sample.bufferMs === null
                    ? t(($) => $.diagnostics.noData)
                    : t(($) => $.diagnostics.ms, { value: sample.bufferMs.toFixed(0) })}
                </Metric>
                {/* Принятый звук (R09, R29): идёт ли что-то от издателя и сколько пропусков заполнил браузер. */}
                {sample.kind === 'audio' && !sample.outbound && (
                  <>
                    <Metric label={t(($) => $.diagnostics.source.label)}>
                      {sample.silentSource
                        ? t(($) => $.diagnostics.source.silent)
                        : t(($) => $.diagnostics.source.sound)}
                    </Metric>
                    <Metric label={t(($) => $.diagnostics.concealment)}>{sample.concealmentEvents}</Metric>
                  </>
                )}
                {sample.kind === 'video' && (
                  <>
                    <Metric
                      label={
                        sample.outbound ? t(($) => $.diagnostics.encode) : t(($) => $.diagnostics.decode)
                      }
                    >
                      {sample.processingMs === null
                        ? t(($) => $.diagnostics.noData)
                        : t(($) => $.diagnostics.ms, { value: sample.processingMs.toFixed(1) })}
                    </Metric>
                    <Metric label={t(($) => $.diagnostics.implementation)}>
                      {t(($) => $.diagnostics.engine[engineKey(sample.powerEfficient)])} ·{' '}
                      {sample.implementation}
                    </Metric>
                    <Metric label={t(($) => $.diagnostics.limitation)}>
                      {isLimit(sample.limitation)
                        ? t(($) => $.diagnostics.limits[sample.limitation as Limit])
                        : sample.limitation}
                    </Metric>
                  </>
                )}
                {/* Почему этот кодек и сколько раз сторож отступал (R152) — у своей камеры и показа. */}
                {sample.kind === 'video' &&
                  sample.outbound &&
                  sample.local &&
                  (() => {
                    const kind = publishSourceOf(sample.source);
                    const info = kind ? codecs[kind] : undefined;
                    if (!info) return null;
                    return (
                      <>
                        <Metric label={t(($) => $.diagnostics.choice.label)}>
                          {t(($) => $.diagnostics.choice[info.decision.reason])}
                          {info.decision.backupActive && info.decision.backup
                            ? ` · ${t(($) => $.diagnostics.choice.backup, { codec: info.decision.backup === 'h264' ? 'H.264' : 'VP8' })}`
                            : ''}
                        </Metric>
                        <Metric label={t(($) => $.diagnostics.fallbacks)}>
                          {t(($) => $.diagnostics.fallbacksValue, {
                            fallbacks: info.fallbacks,
                            switches: info.switches,
                          })}
                        </Metric>
                      </>
                    );
                  })()}
              </dl>
            </article>
          ))}
          <div className="diagnostics-card__actions">
            <Button size="sm" icon={<ClipboardCopy />} onClick={() => void copyReport()}>
              {t(($) => $.diagnostics.copyReport)}
            </Button>
            {copied && (
              <p role="status" className="diagnostics-card__result">
                {copied === 'done' ? t(($) => $.diagnostics.copied) : t(($) => $.diagnostics.copyFailed)}
              </p>
            )}
          </div>
        </section>
        {cameraEvents.length > 0 && (
          <section className="diagnostics-card" aria-labelledby={`${id}-camera`}>
            <h3 className="diagnostics-card__title" id={`${id}-camera`}>
              {t(($) => $.diagnostics.cameraLog)}
            </h3>
            <ul className="diagnostics-camera-log">
              {cameraEvents.map((event, i) => (
                <li key={`${event.at}-${i}`}>
                  <time dateTime={new Date(event.at).toISOString()}>
                    {new Date(event.at).toLocaleTimeString(locale(t), { hour12: false })}
                  </time>{' '}
                  <code>{event.kind}</code>
                  {event.detail ? ` ${event.detail}` : ''}
                </li>
              ))}
            </ul>
          </section>
        )}
        {micEvents.length > 0 && (
          <section className="diagnostics-card" aria-labelledby={`${id}-mic`}>
            <h3 className="diagnostics-card__title" id={`${id}-mic`}>
              {t(($) => $.diagnostics.micLog)}
            </h3>
            <ul className="diagnostics-camera-log">
              {micEvents.map((event, i) => (
                <li key={`${event.at}-${i}`}>
                  <time dateTime={new Date(event.at).toISOString()}>
                    {new Date(event.at).toLocaleTimeString(locale(t), { hour12: false })}
                  </time>{' '}
                  <code>{event.kind}</code>
                  {event.detail ? ` ${event.detail}` : ''}
                </li>
              ))}
            </ul>
          </section>
        )}
        <EncryptionDebugCard titleId={`${id}-e2ee`} />
        <section className="diagnostics-card" aria-labelledby={`${id}-stuck`}>
          <h3 className="diagnostics-card__title" id={`${id}-stuck`}>
            {t(($) => $.diagnostics.stuck.title)}
          </h3>
          <p className="diagnostics-card__note">{t(($) => $.diagnostics.stuck.text)}</p>
          <div className="diagnostics-card__actions">
            <Button
              size="sm"
              icon={<RotateCcw />}
              disabled={media.status !== 'connected'}
              onClick={() => void meeting.media.returnToLive()}
            >
              {t(($) => $.diagnostics.stuck.button)}
            </Button>
          </div>
        </section>
      </div>
    </Dialog>
  );
}
