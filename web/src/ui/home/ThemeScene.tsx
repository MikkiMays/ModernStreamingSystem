import { WinterWall } from './WinterDecor';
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

/**
 * Декорация главной у тем с характером: у «Новогодней» — свет лампочек на стене, снег и ёлки, у «Волны» — линии волн, у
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
      <WinterWall />
    </div>
  );
}
