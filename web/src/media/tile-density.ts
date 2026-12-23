/**
 * Сколько пикселей плитка просит у SFU.
 *
 * ЗАЧЕМ. `adaptiveStream` с `pixelDensity: 'screen'` просит столько, сколько физических пикселей занимает плитка, а SFU
 * даёт слой не мельче просьбы. На экране ×2 плитка сетки 3×3 — это 412 пикселей: слой 360 «мал», следующий — 720, и
 * девять человек стоили 20 Мбит/с, хотя на обычном мониторе та же плитка получает 360 и выглядит хорошо. Замер —
 * `docs/codecs.md`, «Плитки и слои».
 *
 * ЧТО ДЕЛАЕТ. Больше {@link CROWD} человек — плитка сетки просит в {@link STRETCH} раза меньше, но не меньше своего
 * размера в CSS-пикселях (обычный монитор не теряет ничего) и не меньше {@link GRID_FLOOR}: слой 360 у сетки остаётся.
 * Мелочь — лента лиц и сетка больше {@link GRID} человек — второго предела не имеет, ей хватает 180, как у Zoom в сетке
 * 5×5. Закреплённый, крупный говорящий и показ экрана — все пиксели экрана при любом числе людей; встреча до
 * четырёх — как была.
 *
 * Меняет это только просьбу зрителя: у отправителя ничего не переопубликовывается, а слой, который больше никому не
 * нужен, dynacast гасит сам.
 */
export const CROWD = 4;
/** До скольких человек сетка держит слой 360. */
export const GRID = 16;
/** Во сколько раз мелкой плитке можно растянуть кадр: 1,5, а с допуском SFU (0,9) — до 1,67. */
export const STRETCH = 1.5;
/** Просьба, с которой SFU ещё даёт слой 360, а не 180 (180 / 0,9 = 200, с запасом), и 240, а не 480. */
export const GRID_FLOOR = 240;

/** `full` — все пиксели экрана; `grid` — плитка большой сетки; `small` — лента лиц и сетка больше {@link GRID}. */
export type TileSize = 'full' | 'grid' | 'small';

export function tileSize(people: number, inGrid: boolean, spotlight: boolean): TileSize {
  if (people <= CROWD || spotlight) return 'full';
  return inGrid && people <= GRID ? 'grid' : 'small';
}

/** Во сколько раз больше CSS-размера просить: `ratio` — плотность экрана, `height` — высота плитки в CSS-пикселях. */
export function tileDensity(ratio: number, height: number, size: TileSize): number {
  if (size === 'full' || !(height > 0)) return ratio;
  const full = height * ratio;
  const enough = Math.max(height, full / STRETCH, size === 'grid' ? GRID_FLOOR : 0);
  return Math.min(full, enough) / height;
}

/** Внутренности `RemoteVideoTrack` (livekit-client 2.26.3, сверяет `sdk-internals.test.ts`). */
interface Internals {
  adaptiveStreamSettings?: { pixelDensity?: number | 'screen'; pauseVideoInBackground?: boolean };
  debouncedHandleResize?: () => void;
  attachedElements?: HTMLElement[];
}

/**
 * Просить у этой дорожки по своей плотности: `density` получает плотность экрана и высоту плитки. LiveKit держит настройку одну на
 * комнату, поэтому дорожке ставится своя копия. Пересчёт — тем же отложенным вызовом, что и на смену размера: переезд
 * плитки с новой плотностью — одно сообщение SFU, а не два. Своей дорожке просить нечего — без действия.
 *
 * @returns вернуть дорожке настройку комнаты
 */
export function askWith(track: object, density: (ratio: number, height: number) => number): () => void {
  const internals = track as Internals;
  const before = internals.adaptiveStreamSettings;
  if (!before) return () => {};
  const own: Internals['adaptiveStreamSettings'] = {
    ...before,
    get pixelDensity() {
      const height = Math.max(
        0,
        ...(internals.attachedElements ?? []).map((element) => element.clientHeight),
      );
      return density(window.devicePixelRatio || 1, height);
    },
  };
  internals.adaptiveStreamSettings = own;
  internals.debouncedHandleResize?.();
  return () => {
    if (internals.adaptiveStreamSettings !== own) return;
    internals.adaptiveStreamSettings = before;
    internals.debouncedHandleResize?.();
  };
}
