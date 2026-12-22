import { useId, type ReactNode } from 'react';
import { MASCOTS, type Picture, type Pose } from './index';
import './art.css';

/*
  Маскот Cord и плакат (волна оформления, 22.12.2026). Приём один на весь Mini App, с плакатов владельца: синий лист в
  волнах, крупный заголовок в две строки с маленькой подписью, человечек справа, срезанный краем. Большой плакат
  (`Poster`) — главное на вкладке хаба; окошко (`MascotWindow`) — тот же лист малым размером на экранах вне хаба и в
  пустых состояниях: человечек выглядывает из него по пояс.

  Краску листа задаёт облик (`look.ts`, переменные `--poster-*`): у «Cord» — градиент и волны, у «Как в Telegram» —
  тихая поверхность темы. Картинки — рисунок: `alt=""`, читалке о них не говорится, смысл экрана в тексте.
*/

/** Рисунок: размеры файла — в разметке, чтобы место под картинку было до её загрузки. */
function Drawing({ picture, className }: { picture: Picture; className: string }) {
  return (
    <img
      className={className}
      src={picture.src}
      width={picture.width}
      height={picture.height}
      alt=""
      decoding="async"
      draggable={false}
    />
  );
}

/**
 * Окошко с маскотом: лист 136×112, человечек выше его края и срезан его низом. `badge` — значок на углу листа: знак
 * беседы у экранов места, значок причины у отказов.
 */
export function MascotWindow({ pose, badge }: { pose: Pose; badge?: ReactNode }) {
  return (
    <span className="tg-window" data-pose={pose}>
      <span className="tg-window__sheet" aria-hidden="true" />
      <span className="tg-window__figure" aria-hidden="true">
        <Drawing picture={MASCOTS[pose]} className="tg-window__mascot" />
      </span>
      {badge && <span className="tg-window__badge">{badge}</span>}
    </span>
  );
}

/**
 * Плакат: над заголовком — строка состояния (`lead`: «идёт» и число), заголовок до двух строк, подпись, под ними —
 * содержимое (лица, кнопка). Маскот — справа, срезан краем листа; текст идёт в колонке слева от него. `level` —
 * уровень заголовка: плакат внутри раздела — `3`, сам по себе — `2`.
 */
export function Poster({
  pose,
  title,
  caption,
  captionLine = false,
  lead,
  level = 2,
  name = false,
  tall = false,
  children,
}: {
  pose: Pose;
  title: string;
  /** Заголовок — название беседы (чужие слова любой длины): кегль меньше, чтобы в две строки вошло больше. */
  name?: boolean;
  /** Высокий плакат с крупным человечком — когда он один на вкладке. */
  tall?: boolean;
  caption?: ReactNode;
  /** Подпись в одну строку с многоточием (беседа темы), а не абзацем. */
  captionLine?: boolean;
  lead?: ReactNode;
  level?: 2 | 3;
  children?: ReactNode;
}) {
  const id = useId();
  const Title = level === 2 ? 'h2' : 'h3';
  return (
    <article
      className={tall ? 'tg-poster tg-poster--tall' : 'tg-poster'}
      aria-labelledby={id}
      data-pose={pose}
    >
      <span className="tg-poster__waves" aria-hidden="true" />
      <span className="tg-poster__figure" aria-hidden="true">
        <Drawing picture={MASCOTS[pose]} className="tg-poster__mascot" />
      </span>
      <div className="tg-poster__body">
        {lead}
        <Title id={id} className={name ? 'tg-poster__title tg-poster__title--name' : 'tg-poster__title'}>
          {title}
        </Title>
        {caption && (
          <p className={captionLine ? 'tg-poster__caption tg-poster__caption--line' : 'tg-poster__caption'}>
            {caption}
          </p>
        )}
        {children}
      </div>
    </article>
  );
}

/** Сцена-картинка в пустом состоянии («Друзья»): скруглённая, во всю ширину колонки, пропорции файла. */
export function Scene({ picture }: { picture: Picture }) {
  return <Drawing picture={picture} className="tg-scene" />;
}
