/** Что у движка есть для шифрования кадров. */
export interface CipherSupport {
  /** `script` — `RTCRtpScriptTransform`; `streams` — прежнее API Chromium; `null` — нечем. */
  api: 'script' | 'streams' | null;
  /**
   * Соединение с `encodedInsertableStreams` молчит, пока у конца нет преобразования, — так делает только Chromium. В
   * остальных движках такой конец отдаёт кадры открытыми, и «преобразование не встало» обязано остановить согласование.
   */
  closedFailure: boolean;
}

export function cipherSupport(): CipherSupport {
  const scope = globalThis as unknown as Record<string, { prototype: object } | undefined>;
  const { RTCPeerConnection: Connection, RTCRtpSender: Sender, RTCRtpReceiver: Receiver } = scope;
  if (!Connection || !Sender || !Receiver) return { api: null, closedFailure: false };
  const both = (name: string) => name in Sender.prototype && name in Receiver.prototype;
  const api =
    typeof scope.RTCRtpScriptTransform === 'function' && both('transform')
      ? 'script'
      : both('createEncodedStreams')
        ? 'streams'
        : null;
  return { api, closedFailure: readsFlag() };
}

/** Движок, который знает признак, читает его из словаря; незнакомый член словаря WebIDL не трогает вовсе. */
function readsFlag(): boolean {
  let read = false;
  const config = {
    get encodedInsertableStreams() {
      read = true;
      return true;
    },
  };
  try {
    new RTCPeerConnection(config as RTCConfiguration).close();
  } catch {
    return false;
  }
  return read;
}
