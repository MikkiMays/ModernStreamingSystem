import { startWorker, type WorkerScope } from '../media/engine';
import { FrameObserver, type ObserverMode, type PipeNote } from './observer';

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

// Слушатель поставлен раньше, чем `startWorker` назначит свой `onmessage`, — поэтому порт до него не доходит.
addEventListener('message', (event) => {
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
