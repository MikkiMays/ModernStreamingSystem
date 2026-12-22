import { useId } from 'react';
import './theme-scene.css';

/** Линии волны — те же, что на фоне презентации Cord: лента линий, которая то сходится, то раскрывается. */
const WAVES = Array.from({ length: 24 }, (_, line) => {
  const across = line / 23 - 0.5;
  const points = Array.from({ length: 49 }, (_, step) => {
    const x = step * 30;
    const open = 0.28 + 0.72 * Math.sin(x / 520 + 0.4) ** 2;
    const y = 220 + across * 260 * open + 70 * Math.sin(x / 260 + across * 1.7);
    return `${x} ${y.toFixed(1)}`;
  });
  return `M${points.join('L')}`;
});

/** Лампочки на одном провисе шнура (240 × 40): место и цвет; чётные и нечётные мигают по очереди. */
const BULBS = [
  { x: 20, y: 7, color: 'red' },
  { x: 60, y: 15, color: 'gold' },
  { x: 100, y: 19, color: 'green' },
  { x: 140, y: 19, color: 'blue' },
  { x: 180, y: 15, color: 'gold' },
  { x: 220, y: 7, color: 'red' },
] as const;

function Garland({ part }: { part: 'cord' | 0 | 1 }) {
  const id = useId();
  return (
    <svg className="theme-scene__garland" data-part={part} width="100%" height="40">
      <defs>
        <pattern id={id} width="240" height="40" patternUnits="userSpaceOnUse">
          {part === 'cord' ? (
            <path d="M0 1 Q120 38 240 1" className="theme-scene__cord" />
          ) : (
            BULBS.filter((_, index) => index % 2 === part).map((bulb) => (
              <g key={bulb.x} data-color={bulb.color}>
                <circle cx={bulb.x} cy={bulb.y + 7} r="8" className="theme-scene__glow" />
                <ellipse cx={bulb.x} cy={bulb.y + 7} rx="3.5" ry="5" className="theme-scene__bulb" />
              </g>
            ))
          )}
        </pattern>
      </defs>
      <rect width="100%" height="40" fill={`url(#${id})`} />
    </svg>
  );
}

/**
 * Декорация главной у тем с характером: у «Новогодней» — гирлянда на шнуре и снег, у «Волны» — линии волн, у
 * «Сумерек» — свет у горизонта. Что показать, решает CSS по `data-palette`: у обычных тем не рисуется ничего
 * (`display: none`). Рисунок под содержимым, для глаза, — читалке и указателю его нет. Во встрече декорации нет:
 * там видео.
 */
export function ThemeScene() {
  return (
    <div className="theme-scene" aria-hidden="true">
      <svg className="theme-scene__waves" viewBox="0 0 1440 420" preserveAspectRatio="xMidYMax slice">
        {WAVES.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
      <div className="theme-scene__snow" data-depth="far" />
      <div className="theme-scene__snow" data-depth="near" />
      <Garland part="cord" />
      <Garland part={0} />
      <Garland part={1} />
    </div>
  );
}
