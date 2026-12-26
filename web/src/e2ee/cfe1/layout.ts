import { concat, own, type Bytes } from './bytes';

/**
 * Раскладка кадра: что остаётся открытым, что идёт под шифр и как собрать кадр обратно.
 *
 * Форма у обеих сторон одна, поэтому кадру целиком (`frame.ts`) почти ничего не нужно знать о кодеках:
 *  - на отправке `body` — открытый текст, `join` получает единицу;
 *  - на приёме `body` — единица, `join` получает расшифрованное.
 * `aad` обязан совпасть у обеих сторон байт в байт — это «открытое» (`open`) спецификации.
 *
 * Открытые байты раскладка копирует сразу, и `join` берёт их из копии: шифр асинхронный, а буфер кадра принадлежит
 * вызывающему. Иначе в собранном кадре могли бы стоять не те байты, что вошли в проверенные данные.
 */
export interface Layout {
  aad: Uint8Array;
  body: Uint8Array;
  /** Ключевая ли единица. Прочитано из открытых байт, вошедших в `aad`: после сошедшейся метки этому можно верить. */
  key: boolean;
  join(body: Uint8Array): Bytes;
}

/** Раскладка кодека. `tail` — сколько байт добавит шифр: метка и хвост. `null` — кадр не разобран. */
export interface CodecLayout {
  plain(frame: Uint8Array, tail: number): Layout | null;
  sealed(frame: Uint8Array, tail: number): Layout | null;
  /** Ключевой ли кадр, насколько это видно, — и у кадра, который раскладка не разобрала: о нём отправитель просит. */
  key(frame: Uint8Array): boolean;
}

/** Простейший случай: первые `open(frame)` байт открыты, остальное — под шифром, хвост в конце. */
export function prefixLayout(
  open: (frame: Uint8Array) => number,
  key: (frame: Uint8Array) => boolean,
): CodecLayout {
  const split = (frame: Uint8Array, tail: number): Layout | null => {
    const clear = open(frame);
    if (frame.length < clear + tail) return null;
    const head = own(frame.subarray(0, clear));
    return { aad: head, body: frame.subarray(clear), key: key(frame), join: (body) => concat([head, body]) };
  };
  return { plain: (frame) => split(frame, 0), sealed: split, key };
}
