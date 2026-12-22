import { useId, type ReactNode } from 'react';
import './winter-decor.css';

/*
  Новогоднее убранство главной: нити лампочек на стене (свет ложится на неё), ёлки у пола и стеклянные шары,
  которые свисают сверху перед плитой «Новая встреча». Рисунок свой, только вектор: резкий на любом экране и без
  единого запроса. Где его показывать, решает CSS по `data-palette`.
*/

/** Нить: где висит (% ширины), её длина и сдвиг рисунка; `wide` — только на просторном экране, `narrow` — только на
    узком: там сверху полоса с меню, и нити висят между её кнопками и маркой, а не поверх них. */
const STRANDS = [
  { at: 1.6, length: 420, seed: 3 },
  { at: 9, length: 96, seed: 11, wide: true },
  { at: 12.8, length: 70, seed: 5, narrow: true },
  { at: 18, length: 70, seed: 5, wide: true },
  { at: 28, length: 104, seed: 17, wide: true },
  { at: 38.5, length: 62, seed: 8, wide: true },
  { at: 45, length: 84, seed: 8, narrow: true },
  { at: 49, length: 92, seed: 23, wide: true },
  { at: 60, length: 74, seed: 14 },
  { at: 71, length: 108, seed: 2, wide: true },
  { at: 81, length: 66, seed: 19 },
  { at: 90, length: 98, seed: 7, wide: true },
  { at: 98.2, length: 520, seed: 12 },
];

interface Bulb {
  x: number;
  y: number;
  side: number;
}

/**
 * Два перевитых провода и лампочки по сторонам: синусы с разным шагом — живая нить, а не линейка. К концу провода
 * сходятся в один патрон, и нить заканчивается висящей лампочкой (`side: 0`), а не обрезанными проводами.
 */
function strand(length: number, seed: number) {
  const sway = (y: number) => 7 * Math.sin(y / 46 + seed) + 3 * Math.sin(y / 17 + seed * 2.3);
  const wire = (phase: number) => {
    const points: string[] = [];
    const twist = (y: number) => 1.8 * Math.min(1, (length - y) / 30) * Math.sin(y / 9 + phase);
    for (let y = -4; y < length; y += 6) points.push(`${(sway(y) + twist(y)).toFixed(1)} ${y}`);
    points.push(`${sway(length).toFixed(1)} ${length}`);
    return `M${points.join('L')}`;
  };
  const bulbs: Bulb[] = [];
  for (
    let y = 24 + (seed % 4) * 5, side = seed % 2 ? 1 : -1;
    y <= length - 26;
    y += 42 + ((seed * y) % 14), side = -side
  )
    bulbs.push({ x: sway(y), y, side });
  bulbs.push({ x: sway(length), y: length, side: 0 });
  return { wires: [wire(0), wire(Math.PI)], bulbs };
}
const DRAWN = STRANDS.map((item) => ({ ...item, ...strand(item.length, item.seed) }));

/** Слой нитей: провода с лампочками или свет одной из двух групп — группы дышат по очереди. */
function Strands({ part }: { part: 'wires' | 0 | 1 }) {
  const id = useId();
  return (
    <svg className="winter__strands" data-part={part} width="100%" height="640">
      {part !== 'wires' && (
        <defs>
          <radialGradient id={id}>
            <stop offset="0" className="winter__light" stopOpacity="0.42" />
            <stop offset="0.28" className="winter__light" stopOpacity="0.17" />
            <stop offset="0.62" className="winter__light" stopOpacity="0.05" />
            <stop offset="1" className="winter__light" stopOpacity="0" />
          </radialGradient>
        </defs>
      )}
      {DRAWN.map((item) => (
        <svg
          key={item.at}
          x={`${item.at}%`}
          overflow="visible"
          data-wide={item.wide || undefined}
          data-narrow={item.narrow || undefined}
        >
          {part === 'wires' ? item.wires.map((d) => <path key={d} d={d} className="winter__wire" />) : null}
          {item.bulbs.map((bulb, index) => {
            const x = bulb.x + bulb.side * 13;
            const y = bulb.y + (bulb.side ? 6 : 13);
            if (part === 'wires')
              return (
                <g key={bulb.y}>
                  <path
                    d={`M${bulb.x} ${bulb.y}L${x - bulb.side * 4} ${y - (bulb.side ? 2 : 4)}`}
                    className="winter__socket"
                  />
                  <circle cx={x} cy={y} r="3.6" className="winter__bulb" />
                  <circle cx={x} cy={y} r="2.1" className="winter__spark" />
                </g>
              );
            return index % 2 === part ? (
              <g key={bulb.y}>
                <circle cx={x} cy={y} r="92" fill={`url(#${id})`} />
                <circle cx={x} cy={y} r="17" fill={`url(#${id})`} />
              </g>
            ) : null;
          })}
        </svg>
      ))}
    </svg>
  );
}

/** Ярус ёлки: лапы с волнистым краем; `cx` — ствол. */
const tier = (cx: number, top: number, half: number, height: number) => {
  const base = top + height;
  const step = half / 3;
  let d = `M${cx} ${top}Q${cx + half * 0.42} ${top + height * 0.62} ${cx + half} ${base}`;
  for (let i = 0; i < 6; i += 1) {
    const from = cx + half - i * step;
    d += `Q${from - step / 2} ${base + 9} ${from - step} ${base}`;
  }
  return `${d}Q${cx - half * 0.42} ${top + height * 0.62} ${cx} ${top}Z`;
};

function Tree({ x, scale, star }: { x: number; scale: number; star?: boolean }) {
  const lights = [
    [-9, 62, 'gold'],
    [8, 70, 'red'],
    [-20, 98, 'blue'],
    [2, 104, 'gold'],
    [21, 98, 'red'],
    [-31, 141, 'red'],
    [-10, 148, 'gold'],
    [12, 148, 'blue'],
    [32, 141, 'gold'],
  ] as const;
  return (
    <g transform={`translate(${x} ${200 - 176 * scale}) scale(${scale})`}>
      <rect x="-7" y="148" width="14" height="30" rx="2" className="winter__trunk" />
      <path d={tier(0, 84, 50, 66)} className="winter__fir" data-tone="low" />
      <path d={tier(0, 48, 38, 56)} className="winter__fir" data-tone="mid" />
      <path d={tier(0, 16, 25, 46)} className="winter__fir" data-tone="top" />
      <path d="M-13 57Q4 70 17 60M-25 95Q2 116 28 97M-38 138Q0 164 40 139" className="winter__tinsel" />
      {lights.map(([cx, cy, color]) => (
        <circle key={`${cx}:${cy}`} cx={cx} cy={cy} r="2.6" data-color={color} />
      ))}
      {star && (
        <path
          d="M0 4L3.4 11.4L11.4 12.3L5.5 17.7L7.1 25.6L0 21.6L-7.1 25.6L-5.5 17.7L-11.4 12.3L-3.4 11.4Z"
          className="winter__star"
        />
      )}
    </g>
  );
}

/** Стена за содержимым главной: свет, провода с лампочками и снег в два слоя. */
export function WinterWall() {
  return (
    <div className="winter">
      <Strands part={0} />
      <Strands part={1} />
      <Strands part="wires" />
      <div className="winter__snow" data-depth="far" />
      <div className="winter__snow" data-depth="near" />
    </div>
  );
}

/** Ёлки у пола — в конце страницы, над подвалом: под карточками их не видно ни при какой длине списка. */
export function WinterTrees() {
  return (
    <svg className="winter-trees" viewBox="0 0 360 200" aria-hidden="true">
      <ellipse cx="184" cy="198" rx="172" ry="15" className="winter__drift" />
      <Tree x={84} scale={0.62} />
      <Tree x={286} scale={0.74} />
      <Tree x={188} scale={1} star />
    </svg>
  );
}

/** Шары: место от левого края связки, длина нитки, радиус, цвет стекла и узор. */
const BAUBLES = [
  { x: 40, drop: 96, r: 27, glass: 'red', pattern: 'snowflake' },
  { x: 104, drop: 158, r: 31, glass: 'gold', pattern: 'stripes' },
  { x: 170, drop: 74, r: 25, glass: 'blue', pattern: 'waves' },
  { x: 232, drop: 126, r: 29, glass: 'green', pattern: 'stars' },
] as const;

const star = (x: number, y: number, r: number) =>
  `M${Array.from({ length: 10 }, (_, i) => {
    const angle = (Math.PI / 5) * i - Math.PI / 2;
    const reach = i % 2 ? r * 0.44 : r;
    return `${(x + reach * Math.cos(angle)).toFixed(1)} ${(y + reach * Math.sin(angle)).toFixed(1)}`;
  }).join('L')}Z`;

/** Узоры — в круге радиуса 30, светлым по стеклу. */
const PATTERNS: Record<(typeof BAUBLES)[number]['pattern'], ReactNode> = {
  snowflake: (
    <g fill="none" strokeWidth="2.4" strokeLinecap="round">
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <path key={angle} d="M0 0V-17M0 -9L-5 -14M0 -9L5 -14" transform={`rotate(${angle})`} />
      ))}
    </g>
  ),
  stripes: (
    <g fill="none" strokeWidth="5">
      <path d="M0 -30V30M-3 -30Q-24 0 -3 30M3 -30Q24 0 3 30" />
    </g>
  ),
  waves: (
    <g fill="none" strokeWidth="2.6">
      <path d="M-32 -8q5.3 -7 10.6 0t10.6 0t10.6 0t10.6 0t10.6 0t10.6 0M-32 8q5.3 -7 10.6 0t10.6 0t10.6 0t10.6 0t10.6 0t10.6 0" />
    </g>
  ),
  stars: (
    <g>
      <path d={[star(-17, 0, 5), star(0, 0, 6.5), star(17, 0, 5)].join('')} stroke="none" />
      <path d="M-32 -13H32M-32 13H32" fill="none" strokeWidth="2.4" />
    </g>
  ),
};

/** Стеклянные шары на нитках — перед плитой «Новая встреча», у её свободного угла. */
export function Baubles() {
  const id = useId();
  return (
    <div className="winter-baubles" aria-hidden="true">
      {BAUBLES.map(({ x, drop, r, glass, pattern }, index) => (
        <svg
          key={glass}
          className="winter-bauble"
          data-glass={glass}
          viewBox="-40 -1000 80 1080"
          width="80"
          height="1080"
          style={{ left: x - 40, top: drop - 1000, animationDelay: `${index * -1.7}s` }}
        >
          <defs>
            <radialGradient id={`${id}${glass}`} cx="0.36" cy="0.3" r="0.78">
              <stop offset="0" className="winter-bauble__lit" />
              <stop offset="0.45" className="winter-bauble__body" />
              <stop offset="1" className="winter-bauble__deep" />
            </radialGradient>
            <clipPath id={`${id}${glass}c`}>
              <circle r="30" />
            </clipPath>
          </defs>
          <path d={`M0 -1000V${-r - 11}`} className="winter-bauble__thread" />
          <g transform={`scale(${r / 30})`}>
            <circle cy="-39" r="3.6" className="winter-bauble__ring" />
            <path d="M-7 -36H7V-28Q0 -25 -7 -28Z" className="winter-bauble__cap" />
            <circle r="30" fill={`url(#${id}${glass})`} />
            <g clipPath={`url(#${id}${glass}c)`} className="winter-bauble__pattern">
              {PATTERNS[pattern]}
            </g>
            <ellipse
              cx="-11"
              cy="-14"
              rx="8"
              ry="5"
              transform="rotate(-38 -11 -14)"
              className="winter-bauble__shine"
            />
            <path d="M12 24A27 27 0 0 0 26 7" className="winter-bauble__rim" />
          </g>
        </svg>
      ))}
    </div>
  );
}
