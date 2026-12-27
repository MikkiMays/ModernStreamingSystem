import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Clapperboard,
  Club,
  Crown,
  MonitorUp,
  Music2,
  Pencil,
  Presentation,
  Spade,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import { presentations } from '../core/presentation';
import type { MusicState } from '../core/services';
import type { Translate } from '../i18n';
import { useIntegrationBarSlot } from './IntegrationBar';
import { MusicMini, useMusicMini } from './music/MusicMini';
import { useNames } from './encryption/use-names';
import { useStageView } from './useStageView';
import './stage-overlay.css';

/**
 * Активные интеграции поверх звонка (R30).
 *
 * Владелец: «если боты добавлены, то отображать их справа сверху, но не отдельным блоком, а
 * полупрозрачным поверх звонка». Раньше музыка жила отдельной непрозрачной колонкой справа от сетки —
 * и только в разговоре: на столе и в кинозале её не было вовсе, а сетка теряла 220 px. Теперь слой
 * один над всеми ветками сцены (разговор, чужой экран, столы, кинозал): чипы-«стекло» — игра, кино,
 * музыка; нажатие открывает панель интеграций. Пустой слой не видно и диктору не слышно.
 *
 * Музыка здесь — мини-плеер (R31, `music/MusicMini`): играет трек — полоса с ⏮ ⏯ ⏭ и виджетом плеера по
 * нажатию на трек; идёт игра, а музыки нет, — предложение её включить. За столом игры мини-плеер и
 * предложение уходят в шапку стола (`IntegrationBarSlot`, R128). `children` — ещё что-то в тот же ряд.
 *
 * С R121 интеграцию, которая занимает сцену, здесь чипом не показывают: у ушедшего к участникам и поверх
 * чужого экрана её показывает чёлка сверху по центру (`StageNotch`). Интеграция на сцене одна (`stageBusy`
 * ядра), поэтому чипы игр и кино остаются только для снимка, где сцену делят двое.
 */
export type ChipKind = 'poker' | 'durak' | 'chess' | 'gartic' | 'board' | 'cinema' | 'music';

export interface StageChip {
  kind: ChipKind;
  /** Видимая подпись — она же имя кнопки. */
  label: string;
  /** Полностью — подсказкой: подпись в чипе обрезается. */
  title: string;
  /** Музыка звучит прямо сейчас — у чипа эквалайзер. */
  playing?: boolean;
}

/** Музыка комнаты: есть ли её бот во встрече и что отвечает служба. */
export interface MusicPresence {
  present: boolean;
  state?: MusicState;
  failed?: boolean;
}

/** Знаки интеграций — общие у чипов и чёлки (R121). */
export const ICONS: Record<ChipKind, LucideIcon> = {
  poker: Spade,
  durak: Club,
  chess: Crown,
  gartic: Pencil,
  board: Presentation,
  cinema: Clapperboard,
  music: Music2,
};

const seated = (seats: readonly { memberId?: string | null }[] | undefined) =>
  (seats ?? []).filter((seat) => !!seat.memberId).length;

function game(t: Translate, name: string, count: number): string {
  return count > 0 ? t(($) => $.services.roster.seated, { name, count }) : name;
}

/**
 * Что показать чипами — по снимку комнаты и ответу службы музыки. Порядок: игра, кино, музыка.
 *
 * `onStage` — то, что занимает сцену (`core/stage-view.ts`): его чип не нужен никогда. В интеграции он
 * повторял бы её и закрывал бы её же кнопки, а у ушедшего к участникам (R121) и поверх чужого экрана
 * интеграцию показывает чёлка сверху по центру — с живым состоянием и возвратом одним нажатием.
 */
export function stageChips(
  t: Translate,
  snapshot: Snapshot,
  music: MusicPresence,
  onStage: ChipKind | null = null,
): StageChip[] {
  const chips: StageChip[] = [];
  const add = (kind: ChipKind, label: string, title = label, playing?: boolean) => {
    if (kind !== onStage) chips.push({ kind, label, title, ...(playing === undefined ? {} : { playing }) });
  };
  if (snapshot.poker)
    add(
      'poker',
      game(
        t,
        t(($) => $.services.games.poker),
        seated(snapshot.poker.seats),
      ),
    );
  if (snapshot.durak)
    add(
      'durak',
      game(
        t,
        t(($) => $.services.games.durak),
        seated(snapshot.durak.seats),
      ),
    );
  if (snapshot.chess) {
    const { white, black } = snapshot.chess as { white?: unknown; black?: unknown };
    add(
      'chess',
      game(
        t,
        t(($) => $.services.games.chess),
        [white, black].filter(Boolean).length,
      ),
    );
  }
  if (snapshot.gartic) {
    const players = (snapshot.gartic as { players?: unknown[] }).players ?? [];
    add('gartic', game(t, 'Gartic', players.length));
  }
  if (snapshot.board)
    add(
      'board',
      t(($) => $.board.name),
    );
  if (snapshot.watch) {
    const cinema = t(($) => $.services.roster.cinema);
    const title = snapshot.watch.title?.trim();
    if (title)
      add(
        'cinema',
        title,
        t(($) => $.services.roster.titled, { name: cinema, title }),
      );
    else add('cinema', cinema);
  }
  if (music.present) {
    const name = t(($) => $.services.roster.music);
    const state = music.state;
    const current = state?.enabled ? state.queue[0] : undefined;
    const playing = !!current && state?.status === 'playing' && !state.paused;
    if (playing && current) {
      const title = current.artist ? `${current.title} — ${current.artist}` : current.title;
      add(
        'music',
        current.title,
        t(($) => $.services.roster.titled, { name, title }),
        true,
      );
    } else {
      const status = music.failed
        ? t(($) => $.services.status.unavailable)
        : !state
          ? t(($) => $.services.status.loading)
          : t(
              ($) =>
                $.services.status[state.status === 'idle' && !state.queue.length ? 'empty' : state.status],
            );
      add(
        'music',
        t(($) => $.services.roster.status, { name, status }),
        undefined,
        false,
      );
    }
  }
  return chips;
}

export function StageOverlay({
  meeting,
  onOpenServices,
  children,
}: {
  meeting: Meeting;
  onOpenServices: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { room: snapshot } = useNames(meeting);
  // Музыка — мини-плеером или предложением её включить (R31), а не чипом, который открывал панель:
  // виджет управляет музыкой, не переключая интеграции. Чипы — игра и кино.
  const mini = useMusicMini(meeting);
  /*
    Сцену занимает стол игры — у его шапки есть место для музыки (R128): мини-плеер встаёт туда
    порталом, частью шапки, а не плашкой поверх стола. Состояние и открытый виджет — те же.
  */
  const slot = useIntegrationBarSlot();
  /*
    Ушедшему к участникам (R121) стол спрятан, но смонтирован — и его место в шапке тоже: мини-плеер туда
    не идёт, он остаётся на слое сцены, как в обычной встрече.
  */
  const { occupant, view } = useStageView(meeting);
  const bar = view === 'integration' ? slot : null;
  const chips = stageChips(t, snapshot, { present: false }, occupant?.kind ?? null);
  /*
    Чужой показ при интеграции на сцене (R183): крупно сам он не встаёт — у столов ход по часам, фильм идёт
    для всех, — поэтому о нём говорит чип, и одно нажатие открывает его крупно. Чёлка вернёт к интеграции.
  */
  const shows =
    view === 'integration'
      ? presentations(snapshot.participants, meeting.admission.participantId, false).filter(
          (show) => !show.own && show.ready,
        )
      : [];
  const empty = chips.length === 0 && shows.length === 0 && (mini.view.kind === 'none' || !!bar) && !children;
  const music = <MusicMini meeting={meeting} mini={mini} placement={bar ? 'bar' : 'stage'} />;
  return (
    <div
      className="stage-overlay"
      role={empty ? undefined : 'region'}
      aria-label={empty ? undefined : t(($) => $.services.roster.label)}
      aria-hidden={empty || undefined}
      data-empty={empty || undefined}
    >
      {shows.map((show) => (
        <button
          key={show.screenId}
          type="button"
          className="stage-chip media-stage"
          data-kind="screen"
          onClick={() => meeting.openStream(show.participantId)}
        >
          <span className="stage-chip__brand" aria-hidden="true">
            <MonitorUp />
          </span>
          <span className="stage-chip__label">
            {t(($) => $.stage.presentation.chip, { name: show.name })}
          </span>
          <span className="stage-chip__live" aria-hidden="true">
            LIVE
          </span>
        </button>
      ))}
      {chips.map((chip) => {
        const Icon = ICONS[chip.kind];
        return (
          <button
            key={chip.kind}
            type="button"
            className="stage-chip media-stage"
            data-kind={chip.kind}
            title={chip.title}
            onClick={onOpenServices}
          >
            <span className="stage-chip__brand" aria-hidden="true">
              <Icon />
            </span>
            <span className="stage-chip__label">{chip.label}</span>
            {chip.playing && (
              <span className="stage-chip__eq" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            )}
          </button>
        );
      })}
      {bar ? createPortal(music, bar) : music}
      {children}
    </div>
  );
}
