import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  avatarMaxLength,
  avatarSizes,
  avatarSource,
  cropRect,
  encodeAvatar,
  hubAvatarLimits,
  roomAvatarLimits,
  wholePicture,
} from './avatar';

it('без приближения берёт вписанный квадрат по центру', () => {
  expect(cropRect(1000, 600, wholePicture)).toEqual({ side: 600, left: 200, top: 0 });
});

it('приближение уменьшает кадр вокруг выбранной точки', () => {
  expect(cropRect(1000, 600, { zoom: 2, x: 0.25, y: 0.5 })).toEqual({ side: 300, left: 100, top: 150 });
});

it('кадр не выходит за края: угол снимка остаётся углом', () => {
  // Просят кадр за левым краем — отдаётся крайний возможный, а не отрицательный.
  expect(cropRect(1000, 600, { zoom: 2, x: 0, y: 0 })).toEqual({ side: 300, left: 0, top: 0 });
  expect(cropRect(1000, 600, { zoom: 2, x: 1, y: 1 })).toEqual({ side: 300, left: 700, top: 300 });
});

/**
 * Кодека в jsdom нет, поэтому здесь стоит его грубая модель: «байт» тем больше, чем больше
 * площадь и щедрее качество. Проверяется не сжатие, а лестница — то, из-за чего аватар и был
 * пиксельным: раньше размер был один и маленький, сколько бы места ни оставалось в бюджете.
 */
function pretendCanvas(costPerPixel: number, webp = true) {
  const tried: { size: number; quality: number }[] = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ clearRect: () => {}, drawImage: () => {} }),
    toDataURL(type: string, quality = 1) {
      if (!webp && type === 'image/webp') return 'data:image/png;base64,AAAA';
      if (canvas.width === 8) return `data:${type};base64,AAAA`;
      tried.push({ size: canvas.width, quality });
      const bytes = Math.round(canvas.width * canvas.width * quality * costPerPixel);
      return `data:${type};base64,${'A'.repeat(bytes)}`;
    },
  };
  vi.spyOn(document, 'createElement').mockReturnValue(canvas as unknown as HTMLElement);
  return tried;
}
const picture = { width: 900, height: 700, close: () => {} } as unknown as ImageBitmap;
afterEach(() => vi.restoreAllMocks());

it('берёт самый крупный размер, который влезает в бюджет комнаты', () => {
  const tried = pretendCanvas(0.2);
  const encoded = encodeAvatar(picture, wholePicture);
  expect(encoded.length).toBeLessThanOrEqual(avatarMaxLength);
  // Начинает с самого подробного и останавливается, как только уложился.
  expect(tried[0]?.size).toBe(avatarSizes[0]);
  expect(tried.at(-1)?.size).toBe(avatarSizes[0]);
  expect(encoded.startsWith('data:image/webp')).toBe(true);
});

it('дорогому снимку уступает размером, а не отказом', () => {
  const tried = pretendCanvas(0.6);
  const encoded = encodeAvatar(picture, wholePicture);
  expect(encoded.length).toBeLessThanOrEqual(avatarMaxLength);
  const chosen = tried.at(-1)?.size ?? 0;
  expect(chosen).toBeLessThan(avatarSizes[0]);
  // Но и не до прежних 64 пикселей: место в бюджете ещё было.
  expect(chosen).toBeGreaterThan(64);
});

it('без WebP уходит в JPEG, а не отдаёт PNG сверх бюджета', () => {
  pretendCanvas(0.2, false);
  expect(encodeAvatar(picture, wholePicture).startsWith('data:image/jpeg')).toBe(true);
});

/*
  Шаг 5: свой аватар хаба Telegram живёт в хранилище службы (адрес, а не строка в записи комнаты), поэтому у него свой
  бюджет — квадрат до 320 px и data URI до 52 000 знаков (≤ 38 982 байт: служба принимает до 40 960). Бюджет комнаты
  без `limits` — прежний.
*/
describe('бюджет картинки', () => {
  it('без limits — прежний бюджет комнаты 3500 и размеры 192…64', () => {
    expect(roomAvatarLimits).toEqual({ maxLength: 3500, sizes: [192, 160, 128, 96, 64] });
    // Снимок, который в 3500 не влезает ни на одном размере, — отказ, а не строка сверх бюджета.
    const tried = pretendCanvas(5);
    expect(() => encodeAvatar(picture)).toThrow();
    expect([...new Set(tried.map((step) => step.size))]).toEqual([192, 160, 128, 96, 64]);
    vi.restoreAllMocks();
    const fits = pretendCanvas(0.2);
    expect(encodeAvatar(picture).length).toBeLessThanOrEqual(3500);
    expect(fits[0]?.size).toBe(192);
  });

  it('hubAvatarLimits — первая попытка 320 px, строка не длиннее 52 000', () => {
    expect(hubAvatarLimits).toEqual({ maxLength: 52000, sizes: [320, 256, 192] });
    const tried = pretendCanvas(0.4);
    const encoded = encodeAvatar(picture, wholePicture, hubAvatarLimits);
    expect(tried[0]?.size).toBe(320);
    expect(encoded.length).toBeLessThanOrEqual(52000);
    // 320 × 320 × 0,82 × 0,4 ≈ 33 600 знаков: влезает с первого раза, крупнее бюджета комнаты в десять раз.
    expect(tried).toHaveLength(1);
    expect(encoded.length).toBeGreaterThan(avatarMaxLength);
  });

  it('hubAvatarLimits уступает размером до 192, а не уходит ниже', () => {
    const tried = pretendCanvas(5);
    expect(() => encodeAvatar(picture, wholePicture, hubAvatarLimits)).toThrow();
    expect([...new Set(tried.map((step) => step.size))]).toEqual([320, 256, 192]);
  });
});

/*
  Откуда комната может показать картинку (шаг 4а). Картинку называет чужой человек — через комнату, — поэтому
  браузер идёт только туда, куда пускает образец: свой data URI или картинка службы Telegram со своего домена по
  ключу из 22 знаков. Любой другой адрес — буква, а не запрос.
*/
describe('avatarSource', () => {
  const key = 'aB3_-xYz0123456789ABcd';
  it('data URI и картинка службы Telegram проходят как есть', () => {
    expect(avatarSource('data:image/webp;base64,AAAA')).toBe('data:image/webp;base64,AAAA');
    expect(avatarSource(`/api/v1/telegram/media/${key}`)).toBe(`/api/v1/telegram/media/${key}`);
  });
  it.each([
    ['чужой сайт', 'https://evil.example/a.png'],
    ['адрес без схемы', `//evil.example/api/v1/telegram/media/${key}`],
    ['другой путь своего домена', '/api/v1/rooms/x'],
    ['путь с запросом', `/api/v1/telegram/media/${key}?v=1`],
    ['путь с переходом вверх', `/api/v1/telegram/media/../../rooms/${key}`],
    ['ключ в 21 знак', `/api/v1/telegram/media/${key.slice(1)}`],
    ['ключ в 23 знака', `/api/v1/telegram/media/${key}x`],
    ['перевод строки после ключа', `/api/v1/telegram/media/${key}\n`],
    ['javascript:', 'javascript:alert(1)'],
    ['data URI не картинки', 'data:text/html,<b>x</b>'],
    ['пусто', ''],
  ])('%s — нет картинки', (_, src) => {
    expect(avatarSource(src)).toBeNull();
  });
  it('без адреса — нет картинки', () => {
    expect(avatarSource(null)).toBeNull();
    expect(avatarSource(undefined)).toBeNull();
  });
});
