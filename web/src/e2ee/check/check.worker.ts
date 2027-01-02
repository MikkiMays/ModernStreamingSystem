import { startWorker, type Transformer, type WorkerScope } from '../media/engine';
import type { PipeOptions, ToWorker } from '../media/messages';
import { FrameObserver, onRead, type ObserverMode, type PipeNote } from './observer';

/**
 * Воркер страницы самопроверки: боевой шифрователь (`startWorker`), за кадрами которого смотрят. Во встречах его нет.
 *
 * Разговор с наблюдателем — по своему порту: протокол шифрователя чужих сообщений не прощает, на них он перестаёт
 * отправлять.
 */

export interface ObserverAnswer {
  notes: PipeNote[];
  /** Что есть у преобразования: спросить можно только в воркере. */
  generateKeyFrame: boolean;
  sendKeyFrameRequest: boolean;
}

const observer = new FrameObserver();
const { RTCRtpScriptTransformer: Transformer } = self as unknown as {
  RTCRtpScriptTransformer?: { prototype: object };
};
const has = (method: string) => Transformer !== undefined && method in Transformer.prototype;

const watch = (readable: Transformer['readable'], options: PipeOptions) =>
  onRead(readable, (frame) => observer.arrive(options, frame));

// Слушатели поставлены раньше, чем `startWorker` назначит свои `onmessage` и `onrtctransform`: порт до него не доходит, а
// потоки кадров он получает уже под наблюдением.
addEventListener('rtctransform', (event) => {
  const { transformer } = event as unknown as { transformer: Transformer };
  watch(transformer.readable, transformer.options!);
});
addEventListener('message', (event: MessageEvent<ToWorker | null>) => {
  if (event.data?.t === 'streams') watch(event.data.readable, event.data);
  const [port] = event.ports;
  if (!port) return;
  event.stopImmediatePropagation();
  port.onmessage = ({ data }: MessageEvent<ObserverMode | null>) => {
    if (data) observer.setMode(data);
    port.postMessage({
      notes: observer.notes(),
      generateKeyFrame: has('generateKeyFrame'),
      sendKeyFrameRequest: has('sendKeyFrameRequest'),
    } satisfies ObserverAnswer);
  };
});

startWorker(self as unknown as WorkerScope, {
  tap: observer.tap,
  tamper: observer.tamper,
  strip: observer.strip,
});
