import { prefixLayout } from '../layout';

/**
 * Первый байт заголовка VP9: метка (2 бита) ‖ профиль (младший, старший) ‖ [запасной бит — только у профиля 3] ‖
 * `show_existing_frame` ‖ `frame_type` ‖ … Ключевой — `frame_type = 0` у кадра, который не повторяет показанный.
 */
function isKey(frame: Uint8Array): boolean {
  if (frame.length === 0) return false;
  const shift = (frame[0]! & 0x30) === 0x30 ? 1 : 0;
  return ((frame[0]! << shift) & 0x0c) === 0;
}

/**
 * VP9: сервер узнаёт ключевой кадр по первому байту нагрузки. Каждый пространственный слой SVC приходит отдельным
 * кадром и шифруется отдельно.
 */
export const vp9 = prefixLayout(() => 1, isKey);
