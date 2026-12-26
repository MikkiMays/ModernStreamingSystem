/**
 * Верхний из двух слоёв объявляется HIGH (Р-174).
 *
 * ЗАЧЕМ. Видео двумя слоями (камера AV1/VP9 по rid, `L2T3_KEY`, любой кодек, кроме H.265, на 480p; показ клиента Windows
 * в H.264) объявляло их LOW и MEDIUM, и зритель без основного кодека не получал ни кадра: Firefox и Safari при AV1
 * видели букву вместо камеры. Копию запасного кодека SFU 1.14.1 просит у издателя всегда качеством HIGH
 * (`subscribedtrack.go`, `OnCodecNegotiated`), а номера слоёв до её публикации не проставлены — у всех 0
 * (`participant.go:1238–1248`). Слоя HIGH в паре нет, запасная ветка отвечает номером 1 (`videolayerutils.go`,
 * `GetSpatialLayerForVideoQuality`), слоя с таким номером тоже нет — издателю уходит «всё выключено», и копию он не
 * публикует.
 *
 * ЧТО ДЕЛАЕТ. Меняет одно поле в `AddTrackRequest`: пара LOW и MEDIUM объявляется как LOW и HIGH. Для SFU это такая же
 * законная пара: те же номера слоёв 0 и 1 и те же rid `q` и `h` (`videolayerutils.go`, `VideoQualityToSpatialLayer`,
 * `SpatialLayerToRid`). Кодировщики, rid, битрейты и число слоёв прежние; слой `h` SDK по-прежнему включает по записи
 * MEDIUM, а SFU при HIGH включает и её (`dynacastmanagervideo.go:240–262`). Три слоя и один работали и так — не меняются.
 *
 * Убрать после обновления SFU с правкой PR livekit #5340 (номера слоёв запасного кодека — сразу при объявлении дорожки).
 */

import type { Room } from 'livekit-client';

/** `VideoQuality` и `TrackType` протокола LiveKit: он не прямая зависимость веба, числа сверяет тест. */
const LOW = 0;
const MEDIUM = 1;
const HIGH = 2;
const VIDEO = 1;

interface LayerLike {
  quality: number;
}
/** То, что правило читает в `AddTrackRequest`. */
interface TrackRequestLike {
  type: number;
  layers: LayerLike[];
  simulcastCodecs: { layers: LayerLike[] }[];
}

/** По качеству, а не по месту: K-SVC объявляет слои сверху вниз. */
function labelTop(layers: LayerLike[]): boolean {
  const top = layers.find((layer) => layer.quality === MEDIUM);
  if (layers.length !== 2 || !top || !layers.some((layer) => layer.quality === LOW)) return false;
  top.quality = HIGH;
  return true;
}

/**
 * У дорожки видео с ровно двумя слоями LOW и MEDIUM верхний объявляется HIGH — в `layers` запроса и в `layers` каждой
 * записи `simulcastCodecs`. Запрос меняется на месте.
 *
 * @returns изменено ли хоть что-то
 */
export function labelTwoLayers(request: TrackRequestLike): boolean {
  if (request.type !== VIDEO) return false;
  return [request, ...request.simulcastCodecs].map(({ layers }) => labelTop(layers)).includes(true);
}

/** Метка на прототипе: разметка уже стоит. */
const LABELED = Symbol('cord.layer-labels');
/** Прототип `SignalClient` (livekit-client 2.26.3, сверяет `sdk-internals.test.ts`): класс SDK наружу не отдаёт. */
interface SignalPrototype {
  sendAddTrack?: (request: TrackRequestLike, ...rest: unknown[]) => unknown;
  [LABELED]?: boolean;
}

/**
 * Поставить разметку на отправку `AddTrackRequest`: через `sendAddTrack` идут и обычная публикация, и подготовленная на
 * связи, и копия запасного кодека. Ставится на прототип — один раз на страницу: после отключения SDK заводит новый
 * движок с новым клиентом сигналинга, и поставленное на экземпляр пропало бы молча.
 *
 * Мимо идёт запрос внутри JOIN — публикация, начатая до связи. Камеру с копией другого кодека SDK туда не кладёт, а без
 * копии нет и дефекта (`sdk-internals.test.ts`).
 *
 * Ошибка разметки публикацию не срывает: запрос уходит, как есть, в журнал — одна строка на страницу. Без разметки
 * камеру не увидит зритель без основного кодека, а исключение отсюда не дало бы её опубликовать вовсе.
 *
 * @returns `false` — внутренности SDK не те: публикация идёт, как шла, без разметки
 */
export function installLayerLabels(room: Room): boolean {
  const client: object | undefined = room.engine?.client;
  const prototype = client && (Object.getPrototypeOf(client) as SignalPrototype);
  const send = prototype?.sendAddTrack;
  if (!prototype || typeof send !== 'function') return false;
  if (prototype[LABELED]) return true;
  prototype[LABELED] = true;
  let warned = false;
  prototype.sendAddTrack = function sendAddTrack(this: unknown, ...args) {
    try {
      labelTwoLayers(args[0]);
    } catch (error) {
      if (!warned) console.warn('[cord] two-layer labels failed, the request goes as is', error);
      warned = true;
    }
    return send.apply(this, args);
  };
  return true;
}
