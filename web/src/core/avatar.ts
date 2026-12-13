import { useState, useSyncExternalStore } from 'react';
import { t } from '../i18n';
import { FriendlyError } from './failure';

/**
 * Everything the room sees has to fit the server's budget for a picture.
 *
 * Это число знает и ядро (`RoomService.AVATAR_URI`), и оно там **одно**: байтовая граница
 * считается из него, а не назначается отдельно. Пока их было две, они разошлись — и картинка,
 * влезавшая сюда, отвергалась комнатой.
 */
export const avatarMaxLength = 3500;

/**
 * Картинка службы Telegram со своего домена — тот же образец, что принимает ядро
 * (`TelegramController.AVATAR`): путь и ключ из 22 знаков, без запроса, хвоста и переходов.
 */
const telegramMedia = /^\/api\/v1\/telegram\/media\/[A-Za-z0-9_-]{22}$/;

/**
 * Что из картинки человека браузер покажет.
 *
 * Картинку называет другой участник — через комнату, — поэтому она не может назвать адрес, за которым этот
 * браузер пошёл бы куда угодно. Проходят два вида: свой data URI (картинка, выбранная на устройстве) и путь
 * службы Telegram на своём домене (шаг 4а: фото человека из Telegram). Всё прочее — `null`, и вместо картинки
 * буква. Откуда человек (`via`), здесь не важно: у человека из Telegram бывает и data URI (`profile.avatar`).
 */
export function avatarSource(src: string | null | undefined): string | null {
  if (!src) return null;
  return src.startsWith('data:image/') || telegramMedia.test(src) ? src : null;
}

/**
 * Цвет буквы, когда картинки нет: одна из пяти пар `--avatar-N-*` по имени — у человека (`Avatar`) и у беседы (знак
 * места в хабе, `PlaceSign`). Одно имя — всегда один цвет.
 */
export function avatarTone(name: string): number {
  return [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 5;
}

/**
 * Адреса картинок службы, которые на этой странице не загрузились, — одна память на лица (`Avatar`) и знаки мест
 * (`PlaceSign`, шаг 5, Ruling 4). Промах служба считает в общий предел отказов с адреса человека (31-й за 10 минут —
 * 429), а «картинки нет» не кэшируется: без памяти каждая новая аватарка с тем же адресом — список закрыли и открыли,
 * опрос хаба перерисовал строки — спросила бы его снова.
 *
 * Сеть вернулась (`online`) — память забыта, и каждая картинка спрашивается ещё раз: хаб бывает открыт часами, и одно
 * моргание сети не должно оставлять его с буквами до перезагрузки. Свой data URI (картинка с устройства) сюда не идёт:
 * сервер его не спрашивает, а строка в 3,5 КБ — не то, что стоит копить.
 */
const unloaded = new Set<string>();
const watchers = new Set<() => void>();
/** Номер состояния памяти: меняется с каждой неудачей и с каждым забыванием — подписчики перерисовываются. */
let generation = 0;
let listening = false;

function changed() {
  generation++;
  for (const watcher of watchers) watcher();
}

function forgetUnloaded() {
  if (!unloaded.size) return;
  unloaded.clear();
  changed();
}

function watch(watcher: () => void): () => void {
  if (!listening && typeof window !== 'undefined') {
    // Один слушатель на страницу и навсегда: забыть надо и тогда, когда картинок на экране в эту минуту нет.
    window.addEventListener('online', forgetUnloaded);
    listening = true;
  }
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

const current = () => generation;

/**
 * Картинка, которую можно показать, и что делать, если она не загрузилась. Показывается только то, что пускает
 * {@link avatarSource}, и не то, что уже не загрузилось на этой странице. Адрес службы, не загрузившийся раз, помнят
 * все картинки страницы до возврата сети; свой data URI — только эта (новый адрес — новая попытка).
 */
export function usePicture(src: string | null | undefined): [shown: string | null, failed: () => void] {
  const picture = avatarSource(src);
  useSyncExternalStore(watch, current, current);
  const [ownFailed, setOwnFailed] = useState<string | null>(null);
  const own = picture?.startsWith('data:') ?? false;
  const shown = picture && !(own ? picture === ownFailed : unloaded.has(picture)) ? picture : null;
  const failed = () => {
    if (!shown) return;
    if (own) return setOwnFailed(shown);
    unloaded.add(shown);
    changed();
  };
  return [shown, failed];
}
/**
 * Сколько пикселей в картинке профиля.
 *
 * ЛЕСТНИЦА, А НЕ ЧИСЛО. Раньше здесь стояло 64 — и это была не экономия, а недоразумение:
 * бюджет комнаты (3500 символов) картинка такого размера не тратила и наполовину, зато на
 * плитке участника она растягивается до ста двадцати шести пикселей, а на экране с двойной
 * плотностью — до двухсот пятидесяти. Отсюда и «ужасное качество»: снимок увеличивали вчетверо.
 *
 * Теперь берётся самый крупный размер, который **влезает в тот же бюджет**: снимок комнаты от
 * этого не растёт ни на байт, а пикселей в картинке становится в девять раз больше.
 */
export const avatarSizes = [192, 160, 128, 96, 64] as const;
export const avatarSize = avatarSizes[0];

/** Бюджет картинки: сколько знаков в data URI и какие стороны квадрата пробовать, от самой подробной. */
export interface AvatarLimits {
  maxLength: number;
  sizes: readonly number[];
}

/** Картинка профиля устройства: живёт строкой в записи комнаты, бюджет — комнаты. */
export const roomAvatarLimits: AvatarLimits = { maxLength: avatarMaxLength, sizes: avatarSizes };

/**
 * Свой аватар в хабе Telegram (шаг 5): служба хранит его у себя, а во встречу идёт адрес, поэтому бюджет комнаты его не
 * держит — квадрат до 320 px, как копия фото Telegram. 52 000 знаков data URI — это не больше 38 982 байт: служба
 * принимает до 40 960 (`app/me`, то же число 52 000 — у неё).
 */
export const hubAvatarLimits: AvatarLimits = { maxLength: 52000, sizes: [320, 256, 192] };

/**
 * Какой кусок снимка попадёт в кружок.
 *
 * ЗАЧЕМ ЭТО ВООБЩЕ ЕСТЬ. Раньше картинка резалась по центру и только по центру. На портрете
 * это отрезает голову, на групповом снимке оставляет чьё-то плечо, а исправить это можно было
 * только в стороннем редакторе — то есть выйти из Cord, чтобы поставить себе аватар.
 *
 * Кадр описан не пикселями, а долями: `zoom` — во сколько раз он ближе вписанного квадрата,
 * `x` и `y` — где его середина в долях ширины и высоты. Так одно и то же описание подходит
 * и снимку с телефона, и картинке в сто пикселей, и ничего не надо пересчитывать при показе.
 */
export interface AvatarCrop {
  /** 1 — вписанный квадрат целиком; больше — ближе. */
  zoom: number;
  x: number;
  y: number;
}
export const wholePicture: AvatarCrop = { zoom: 1, x: 0.5, y: 0.5 };

/** Сторона кадра в пикселях исходника и его левый верхний угол — с поправкой на края. */
export function cropRect(width: number, height: number, crop: AvatarCrop) {
  const side = Math.min(width, height) / Math.max(1, crop.zoom);
  const clamp = (value: number, limit: number) => Math.min(limit - side / 2, Math.max(side / 2, value));
  return {
    side,
    left: clamp(crop.x * width, width) - side / 2,
    top: clamp(crop.y * height, height) - side / 2,
  };
}

export async function openPicture(file: File): Promise<ImageBitmap> {
  if (!file.type.startsWith('image/')) throw new FriendlyError(t(($) => $.avatar.errors.notImage));
  if (file.size > 20 * 1024 * 1024) throw new FriendlyError(t(($) => $.avatar.errors.tooLarge));
  return createImageBitmap(file).catch(() => {
    throw new FriendlyError(t(($) => $.avatar.errors.unreadable));
  });
}

/**
 * Переводит выбранный кадр в квадратный data URI, самый подробный из влезающих в бюджет.
 *
 * ДВЕ ЛЕСТНИЦЫ, А НЕ ОДНА. Сначала снижается качество, потом размер: у плоского логотипа и
 * подробной фотографии бюджет расходуется по-разному, и одна настройка на всех означала бы
 * либо мыло на логотипе, либо отказ на фотографии. Порядок именно такой: 192 пикселя при
 * скромном качестве выглядят лучше, чем 96 при щедром, — резкость границ человек замечает
 * раньше, чем шум внутри них.
 *
 * WebP пробуется первым: он вдвое экономнее JPEG на тех же пикселях, а бюджет здесь и есть
 * ограничение. Бюджет — комнаты, если не назван другой (`limits`, свой аватар хаба Telegram).
 */
export function encodeAvatar(
  bitmap: ImageBitmap,
  crop: AvatarCrop = wholePicture,
  limits: AvatarLimits = roomAvatarLimits,
): string {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new FriendlyError(t(($) => $.avatar.errors.noCanvas));
  const { side, left, top } = cropRect(bitmap.width, bitmap.height, crop);
  // A browser without WebP quietly returns a PNG instead, which would blow the budget on
  // every single step. Asking once is cheaper than discovering it twenty-five times.
  canvas.width = canvas.height = 8;
  const types = canvas.toDataURL('image/webp').startsWith('data:image/webp')
    ? ['image/webp', 'image/jpeg']
    : ['image/jpeg'];
  for (const type of types)
    for (const size of limits.sizes) {
      canvas.width = canvas.height = size;
      context.clearRect(0, 0, size, size);
      context.drawImage(bitmap, left, top, side, side, 0, 0, size, size);
      for (const quality of [0.82, 0.7, 0.58, 0.45, 0.32]) {
        const encoded = canvas.toDataURL(type, quality);
        if (encoded.startsWith(`data:${type}`) && encoded.length <= limits.maxLength) return encoded;
      }
    }
  throw new FriendlyError(t(($) => $.avatar.errors.tooDetailed));
}

/** Файл целиком, кадром по центру: путь для тех, кому выбирать кадр негде. */
export async function readAvatar(file: File): Promise<string> {
  const bitmap = await openPicture(file);
  try {
    return encodeAvatar(bitmap, wholePicture);
  } finally {
    bitmap.close();
  }
}
