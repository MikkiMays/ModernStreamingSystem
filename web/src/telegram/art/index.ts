import cheer from './cheer.webp';
import couch from './couch.webp';
import firm from './firm.webp';
import point from './point.webp';
import present from './present.webp';
import ready from './ready.webp';
import sad from './sad.webp';
import wave from './wave.webp';

/*
  Картинки Mini App из файлов владельца (происхождение и способ получения — `README.md` рядом). Импортом: в сборке у
  каждой имя с хэшем. Размеры — настоящие, в пикселях файла: по ним браузер знает пропорции до загрузки, и вёрстка не
  прыгает.
*/

/** Поза маскота — по смыслу экрана (`README.md`). */
export type Pose = 'cheer' | 'firm' | 'point' | 'present' | 'ready' | 'sad' | 'wave';

export interface Picture {
  src: string;
  width: number;
  height: number;
}

export const MASCOTS: Record<Pose, Picture> = {
  cheer: { src: cheer, width: 320, height: 560 },
  firm: { src: firm, width: 222, height: 560 },
  point: { src: point, width: 288, height: 560 },
  present: { src: present, width: 302, height: 560 },
  ready: { src: ready, width: 254, height: 560 },
  sad: { src: sad, width: 226, height: 560 },
  wave: { src: wave, width: 314, height: 560 },
};

/** Друзья на диване смотрят фильм — «Друзей пока нет». */
export const COUCH: Picture = { src: couch, width: 716, height: 400 };
