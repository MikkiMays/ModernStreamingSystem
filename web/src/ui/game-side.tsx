import { createContext, useContext, useId, useRef, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { PanelRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { readPreferences, savePreferences, type GameKind } from '../core/preferences';
import './game-side.css';

/**
 * Правая колонка у игр (владелец, 22.12.2026: «нужно сделать возможным в играх скрывать правую панель»).
 *
 * У каждого стола справа своё: у покера и дурака — зрители (и лента игры, если её включили), у шахмат — ходы и
 * зрители, у Gartic — счёт и догадки. Кнопка одна на всех — в шапке стола, рядом с «Все участники»: обе про вид,
 * а не про игру. Выбор — у каждой игры свой и помнится на устройстве (`gameSidePanel`).
 *
 * ЧТО ОСТАЁТСЯ. Скрывается то, на что смотрят, а не то, чем играют: у шахмат чей ход, ничья и «Сдаться» уходят
 * строкой к доске, у Gartic поле догадки встаёт под холст (`chess.css`, `gartic.css`, `data-side='hidden'`).
 *
 * ГДЕ. Там, где колонка и правда справа. На телефоне её нет (стоя — под столом, боком в ней кнопки хода), поэтому
 * там нет и кнопки, а выбор, сделанный на большом экране, не действует: у шахмат и Gartic это решает CSS (их
 * раскладку меняет ширина стола, а не окна), у карточных столов — {@link SIDE_COLUMN}.
 */
export const SIDE_COLUMN = '(min-width: 861px) and (min-aspect-ratio: 5 / 4) and (min-height: 501px)';

/** Стоит ли справа от карточного стола колонка зрителей — знает сцена (`Stage`), она их и рисует. */
export const GameWatchersContext = createContext(false);
export const useGameWatchers = () => useContext(GameWatchersContext);

const subscribe = (listener: () => void) => {
  window.addEventListener('cord:preferences', listener);
  return () => window.removeEventListener('cord:preferences', listener);
};
/** Показана ли колонка у этой игры — по выбору на этом устройстве. */
export function useGameSideShown(game: GameKind): boolean {
  return useSyncExternalStore(subscribe, () => readPreferences().gameSidePanel[game]);
}

/** Что едет вместе со столом (`stay`) и что появляется справа (`enter`) — селекторы внутри слоя игры. */
export interface GameSideMotion {
  stay: string[];
  enter: string[];
}
export interface GameSide {
  shown: boolean;
  id: string;
  toggle: (from: HTMLElement) => void;
}

export function useGameSide(game: GameKind, motion: GameSideMotion): GameSide {
  const shown = useGameSideShown(game);
  const id = useId();
  const parts = useRef(motion);
  parts.current = motion;
  return {
    shown,
    id,
    toggle: (from) => {
      const layer = from.closest<HTMLElement>('[data-stage-layer]') ?? from.closest('section');
      const find = (selectors: string[]) =>
        selectors.flatMap((selector) => [...(layer?.querySelectorAll<HTMLElement>(selector) ?? [])]);
      const before = find(parts.current.stay).map((node) => [node, node.getBoundingClientRect()] as const);
      // Сразу, а не в следующем кадре: новое место нужно измерить до того, как его увидят.
      flushSync(() => {
        savePreferences({
          gameSidePanel: { ...readPreferences().gameSidePanel, [game]: !shown },
        });
      });
      glide(before, shown ? [] : find(parts.current.enter));
    },
  };
}

/**
 * Стол переезжает на новое место, а не прыгает (FLIP): раскладка меняется один раз, а движение — только сдвиг и
 * масштаб. Менять ширину колонки кадр за кадром значило бы столько же раз пересчитывать сукно, места и карты —
 * рядом с живыми камерами это рывки. `translate` и `scale` — отдельными свойствами: `transform` у стола свой.
 */
function glide(before: (readonly [HTMLElement, DOMRect])[], entering: HTMLElement[]) {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const style = getComputedStyle(document.documentElement);
  const timing: KeyframeAnimationOptions = {
    duration: 240,
    easing: style.getPropertyValue('--ease-standard').trim() || 'ease-out',
  };
  for (const [node, old] of before) {
    const now = node.getBoundingClientRect();
    if (!node.isConnected || !old.width || !now.width || !node.animate) continue;
    const x = old.left + old.width / 2 - (now.left + now.width / 2);
    const y = old.top + old.height / 2 - (now.top + now.height / 2);
    // Масштаб один на обе стороны: лица и карты не вытягиваются, даже если у стола сменились пропорции.
    const scale = Math.round(Math.sqrt((old.width * old.height) / (now.width * now.height)) * 1000) / 1000;
    node.animate(
      {
        translate: [`${Math.round(x)}px ${Math.round(y)}px`, '0px 0px'],
        scale: [String(scale), '1'],
      },
      timing,
    );
  }
  for (const node of entering)
    node.animate?.({ opacity: [0, 1], translate: ['16px 0px', '0px 0px'] }, timing);
}

/** Кнопка колонки — в шапке игры. `auto` — видна только там, где колонка справа, по CSS самой игры. */
export function GameSideButton({ side, auto = false }: { side: GameSide; auto?: boolean }) {
  const { t } = useTranslation();
  const label = side.shown ? t(($) => $.stage.side.hide) : t(($) => $.stage.side.show);
  return (
    <button
      type="button"
      className="game-side-toggle"
      data-auto={auto || undefined}
      aria-label={label}
      title={label}
      aria-expanded={side.shown}
      // У карточных столов скрытой колонки в документе нет — ссылаться не на что.
      aria-controls={auto ? side.id : undefined}
      onClick={(event) => side.toggle(event.currentTarget)}
    >
      <PanelRight size={16} aria-hidden="true" />
    </button>
  );
}
