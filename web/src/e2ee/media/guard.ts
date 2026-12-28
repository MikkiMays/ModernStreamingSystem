import { seatStartHint } from '../../media/start-hint';
import { type PipeOptions } from './messages';
import type { Media } from './pipes';
import { withoutSingleNal } from './sdp';

/**
 * Охрана соединений — одна на страницу. Соединение, которое слой однажды взял, остаётся под ней до закрытия, что бы ни
 * стало с экземпляром `MediaCipher`, который его взял: перехваты ставятся один раз и не снимаются, преобразование с
 * покрытого конца не снимает никто, а когда за соединение отвечать некому, у него больше нет согласования.
 *
 * Перехваты стоят на конструкторе и прототипах, поэтому и память здесь — модуля, а не экземпляра: сеанс ключей
 * кончается раньше, чем страница, и соединение вправе его пережить.
 */

export type Role = PipeOptions['role'];
export type End = RTCRtpSender | RTCRtpReceiver;

/** Кому принадлежат соединения — экземпляр `MediaCipher` глазами охраны. */
export interface Keeper {
  /** Сеанс кончен: покрывать нечем. */
  readonly gone: boolean;
  /** Взято ещё одно соединение. */
  claimed(): void;
  /** Поставить преобразование; `false` — не встало, и владелец об этом уже сказал. */
  cover(end: End, pc: RTCPeerConnection, role: Role, media: Media): boolean;
  /** Конец остался без преобразования и остановлен. */
  uncovered(end: End, role: Role, media: Media, error: string): void;
  /** Приёмник отдан под эти потоки. */
  given(receiver: RTCRtpReceiver, streams: string[]): void;
  /** Покрывать пока нечем, но будет; обещание — когда это решится. */
  pause(): Promise<void> | null;
  /** У отправителя появилась дорожка. */
  resolve(sender: RTCRtpSender, track: MediaStreamTrack): void;
  /** Кто-то, кроме слоя, пробовал сменить или снять преобразование. */
  foreign(): void;
}

interface Claim {
  keeper: Keeper;
  /** Медиа этого соединения могло бы пойти открытым: согласования у него больше нет. */
  refused: boolean;
}
type Hooked = 'addTransceiver' | 'addTrack' | 'setLocalDescription' | 'setRemoteDescription';
type Streams = () => { readable: ReadableStream; writable: WritableStream };
/** Родное — таким, каким оно было до наших перехватов. */
interface Native {
  setTransform: ((this: End, value: unknown) => void) | null;
  streams: ((this: End) => ReturnType<Streams>) | null;
}

/** Заявки на новые соединения; действует верхняя — последняя поставленная. */
const stack: { keeper: Keeper }[] = [];
let claims = new WeakMap<RTCPeerConnection, Claim>();
/** Живые взятые соединения. */
const connections = new Set<WeakRef<RTCPeerConnection>>();
/** На ком преобразование стоит — до конца жизни конца. */
let covered = new WeakMap<End, { keeper: Keeper; pc: WeakRef<RTCPeerConnection> }>();
/** Концы без преобразования, которые уже остановлены. */
let strays = new WeakSet<End>();
/** Отправители, которым слой дорожку больше не вернёт. */
let stopped = new WeakSet<End>();
/** Выключенные слоем дорожки приёмников: какими их хочет видеть страница. */
let muted = new WeakMap<MediaStreamTrack, { wish: boolean }>();
/** Кому сказать о закрытии соединения: события о нём движок закрывшему не шлёт. */
let closers = new WeakMap<RTCPeerConnection, Set<() => void>>();
const natives: Record<Role, Native> = {
  send: { setTransform: null, streams: null },
  receive: { setTransform: null, streams: null },
};
/** Как вернуть прототипы; `null` — перехватов ещё нет. */
let undo: (() => void)[] | null = null;

const closed = (pc: RTCPeerConnection | undefined) => pc?.connectionState === 'closed';

/** Позвать, когда соединение закроют; возвращённое — уже не нужно. */
export function onClose(pc: RTCPeerConnection, run: () => void): () => void {
  const waiting = closers.get(pc) ?? new Set();
  closers.set(pc, waiting.add(run));
  return () => void waiting.delete(run);
}

// --- Заявка ---

/**
 * Новые соединения — этому экземпляру; взятое прежним остаётся у прежнего. Возвращённое снимает ровно эту заявку, где бы
 * в стопке она ни стояла, и больше её не снимает ничто: конец сеанса ключей — не разрешение отправлять открытым, а
 * соединения SDK открывает и сам.
 */
export function claim(keeper: Keeper): () => void {
  undo ??= hook();
  const mine = { keeper };
  stack.push(mine);
  return () => {
    const at = stack.indexOf(mine);
    if (at >= 0) stack.splice(at, 1);
  };
}
/** Без согласования: конец, который не удалось покрыть, иначе отдал бы медиа открытым. */
export function refuse(pc: RTCPeerConnection) {
  const known = claims.get(pc);
  if (known) known.refused = true;
}

/**
 * Чьё это соединение: заявки, которая была верхней при его рождении, — и ничьей другой до конца его жизни. Рождения слой
 * не видел — соединение старше него, согласованное или нет: что из него ушло и поздно ли ставить преобразование, не знает
 * никто. Такое не берут, а останавливают.
 */
function enter(pc: RTCPeerConnection, born = false): Claim | null {
  if (closed(pc)) return null;
  const known = claims.get(pc);
  const claimer = stack.at(-1)?.keeper;
  if (known || !claimer) return known ?? null;
  const taken = { keeper: claimer, refused: !born };
  claims.set(pc, taken);
  for (const ref of connections) if (closed(ref.deref()) || !ref.deref()) connections.delete(ref);
  connections.add(new WeakRef(pc));
  // `track` приходит в том же отрезке, что и применение чужого описания, — раньше первого кадра. SDK слушает его тоже, и
  // подписался он раньше; `capture` ставит нас первыми, но опираться на это нельзя — порядок бывает любым.
  pc.addEventListener(
    'track',
    ({ receiver, streams }) => {
      sweep(pc, taken);
      if (covered.has(receiver))
        taken.keeper.given(
          receiver,
          streams.map(({ id }) => id),
        );
    },
    { capture: true },
  );
  taken.keeper.claimed();
  return taken;
}

/**
 * Обе стороны каждого трансивера, каким бы ни было направление: SDK возвращает снятую с публикации секцию в `recvonly` и
 * может отдать её под приём, а `addTrack` занимает отправителя такой секции.
 */
function sweep(pc: RTCPeerConnection, taken: Claim) {
  if (closed(pc)) return;
  for (const { sender, receiver } of pc.getTransceivers()) {
    const media = receiver.track.kind as Media;
    for (const [end, role] of [
      [sender, 'send'],
      [receiver, 'receive'],
    ] as const) {
      if (covered.has(end) || strays.has(end)) continue;
      const { keeper } = taken;
      if (taken.refused || keeper.gone) {
        if (stray(end, role, pc)) keeper.uncovered(end, role, media, 'OperationError');
      } else if (keeper.cover(end, pc, role, media)) covered.set(end, { keeper, pc: new WeakRef(pc) });
      else stray(end, role, pc);
    }
  }
}

/** Чей это конец. SDK вправе назвать приёмник раньше, чем до события `track` дошла очередь у нас. */
export function keeperOf(end: End): Keeper | null {
  if (!covered.has(end) && !strays.has(end))
    for (const ref of connections) {
      const pc = ref.deref();
      const taken = pc && claims.get(pc);
      if (taken) sweep(pc, taken);
    }
  return covered.get(end)?.keeper ?? null;
}

// --- Остановка ---

/**
 * Остановить конец: отправителю — без дорожки, приёмнику — выключить её. Дорожку отправителя выключаем, только если снять
 * её не дали: она может быть камерой человека, которую он видит и сам. У закрытого соединения её не трогаем вовсе.
 */
export function stop(end: End, role: Role, pc: RTCPeerConnection | undefined) {
  if (role === 'receive') return mute((end as RTCRtpReceiver).track);
  const sender = end as RTCRtpSender;
  const { track } = sender;
  stopped.add(sender);
  void sender.replaceTrack(null).catch(() => {
    if (track && !closed(pc)) track.enabled = false;
  });
}
/** Остановить конец, за который слой не отвечает; `false` — уже остановлен или соединения больше нет. */
export function stray(end: End, role: Role, pc = covered.get(end)?.pc.deref()): boolean {
  if (strays.has(end) || closed(pc)) return false;
  strays.add(end);
  stop(end, role, pc);
  return true;
}

/** `enabled` страница пишет и сама (так SDK снимает и возвращает звук): выключенное слоем её запись не включает. */
function mute(track: MediaStreamTrack) {
  if (muted.has(track)) return;
  const state = { wish: track.enabled };
  muted.set(track, state);
  track.enabled = false;
  Object.defineProperty(track, 'enabled', {
    configurable: true,
    enumerable: true,
    get: () => false,
    set: (value: unknown) => void (state.wish = !!value),
  });
}

/** Включить приёмник, который выключил слой. Выключенное страницей так и останется выключенным. */
export function resume({ track }: RTCRtpReceiver) {
  const state = muted.get(track);
  if (!state) return;
  muted.delete(track);
  Reflect.deleteProperty(track, 'enabled');
  track.enabled = state.wish;
}

// --- Перехваты ---

/** Чужое описание без того, с чем шифр не работает (`sdp.ts`). Нечего менять — тот же объект. */
function understood(description: unknown): unknown {
  const { sdp } = (description ?? {}) as { sdp?: unknown };
  if (typeof sdp !== 'string') return description;
  const next = withoutSingleNal(sdp);
  if (next === sdp) return description;
  const init = { type: (description as RTCSessionDescriptionInit).type, sdp: next };
  const wrapped = typeof RTCSessionDescription === 'function' && description instanceof RTCSessionDescription;
  return wrapped ? new RTCSessionDescription(init) : init;
}

export const setTransform = (end: End, role: Role, transform: unknown) => {
  const { setTransform: native } = natives[role];
  if (native) native.call(end, transform);
  else (end as unknown as { transform: unknown }).transform = transform;
};
export const encodedStreams = (end: End, role: Role): ReturnType<Streams> => {
  const { streams } = natives[role];
  return streams
    ? streams.call(end)
    : (end as unknown as { createEncodedStreams: Streams }).createEncodedStreams();
};

function hook(): (() => void)[] {
  // Описания правит и страница (`start-hint.ts`, Р-206). Её место — под охраной, у самого браузера, кто бы из двоих ни
  // пришёл первым: правка видит описание, когда охрана уже покрыла концы и не отказала. Обещание охраны от неё не зависит.
  seatStartHint();
  const steps: (() => void)[] = [];
  /** Свойство прототипа — нашим; прежнее возвращает только тест. */
  const put = (owner: object, name: string, next: PropertyDescriptor) => {
    const before = Object.getOwnPropertyDescriptor(owner, name)!;
    Object.defineProperty(owner, name, { ...before, ...next });
    steps.push(() => Object.defineProperty(owner, name, before));
  };
  const wrap = <Name extends Hooked>(
    name: Name,
    around: (
      pc: RTCPeerConnection,
      taken: Claim,
      args: unknown[],
      native: () => ReturnType<RTCPeerConnection[Name]>,
    ) => ReturnType<RTCPeerConnection[Name]>,
  ) => {
    const owner = RTCPeerConnection.prototype as unknown as Record<
      string,
      (...args: unknown[]) => ReturnType<RTCPeerConnection[Name]>
    >;
    const original = owner[name]!;
    const value = function (this: RTCPeerConnection, ...args: unknown[]) {
      const native = () => original.apply(this, args);
      const taken = enter(this);
      return taken ? around(this, taken, args, native) : native();
    };
    put(owner, name, { value });
  };
  /** Покрыть всё, что есть; дальше — только если соединение ещё под ответом. */
  const refusal = (pc: RTCPeerConnection, taken: Claim) => {
    sweep(pc, taken);
    return taken.refused || taken.keeper.gone
      ? new DOMException('e2ee: connection is not covered', 'OperationError')
      : null;
  };

  // Чьё соединение, решает миг его рождения, а не первый вызов: между ними верхняя заявка может смениться.
  const Native = RTCPeerConnection;
  const Ours: typeof Native = new Proxy(Native, {
    construct(target, args: [RTCConfiguration?], self: typeof Native) {
      const pc = Reflect.construct(target, args, self === Ours ? target : self);
      enter(pc, true);
      return pc;
    },
  });
  globalThis.RTCPeerConnection = Ours;
  steps.push(() => {
    if (globalThis.RTCPeerConnection === Ours) globalThis.RTCPeerConnection = Native;
  });

  wrap('addTransceiver', (pc, taken, [track], native) => {
    const error = refusal(pc, taken);
    if (error) throw error;
    const transceiver = native();
    sweep(pc, taken);
    if (typeof track !== 'string') taken.keeper.resolve(transceiver.sender, track as MediaStreamTrack);
    return transceiver;
  });
  wrap('addTrack', (pc, taken, [track], native) => {
    const error = refusal(pc, taken);
    if (error) throw error;
    const sender = native();
    sweep(pc, taken);
    taken.keeper.resolve(sender, track as MediaStreamTrack);
    return sender;
  });
  /**
   * Описание применяют, когда каждому концу есть чем быть покрытым. Это вторая черта, а не первая: одного ожидания мало —
   * движок вправе не заметить преобразования, поставленного позже, чем конец появился. Ставят его сразу (`host.ts`).
   */
  const applied = (pc: RTCPeerConnection, taken: Claim, native: () => Promise<void>): Promise<void> => {
    const error = refusal(pc, taken);
    if (error) return Promise.reject(error);
    const pause = taken.keeper.pause();
    return pause ? pause.then(() => applied(pc, taken, native)) : native();
  };
  wrap('setLocalDescription', (pc, taken, _, native) => applied(pc, taken, native));
  wrap('setRemoteDescription', (pc, taken, args, native) => {
    args[0] = understood(args[0]);
    return applied(pc, taken, native).then(() => sweep(pc, taken));
  });

  /**
   * Снять или сменить наше преобразование не может никто. Это не предосторожность: SDK делает `receiver.transform = null`
   * на каждой видеоподписке там, где берёт `RTCRtpScriptTransform`, — кадры после этого шли бы мимо воркера в декодер.
   */
  for (const [role, owner] of [
    ['send', RTCRtpSender.prototype],
    ['receive', RTCRtpReceiver.prototype],
  ] as const) {
    const native = natives[role];
    const set = Object.getOwnPropertyDescriptor(owner, 'transform')?.set;
    if (set) {
      native.setTransform = set;
      put(owner, 'transform', {
        set(this: End, value: unknown) {
          const known = covered.get(this);
          if (!known) set.call(this, value);
          else if (!known.keeper.gone) known.keeper.foreign();
        },
      });
    }
    const streams = Object.getOwnPropertyDescriptor(owner, 'createEncodedStreams')
      ?.value as Native['streams'];
    if (streams) {
      native.streams = streams;
      put(owner, 'createEncodedStreams', {
        value(this: End) {
          if (covered.has(this)) throw new DOMException('e2ee: the end is covered', 'InvalidStateError');
          return streams.call(this);
        },
      });
    }
  }
  const { close } = RTCPeerConnection.prototype;
  put(RTCPeerConnection.prototype, 'close', {
    value(this: RTCPeerConnection) {
      close.call(this);
      for (const run of closers.get(this) ?? []) run();
    },
  });
  const { replaceTrack } = RTCRtpSender.prototype;
  put(RTCRtpSender.prototype, 'replaceTrack', {
    value(this: RTCRtpSender, track: MediaStreamTrack | null) {
      return track && stopped.has(this)
        ? Promise.reject(new DOMException('e2ee: the sender is stopped', 'InvalidStateError'))
        : replaceTrack.call(this, track);
    },
  });
  return steps;
}

/** Чистая страница: прототипы и память — как до первого `install()`. Только для тестов. */
export function resetGuard() {
  for (const step of (undo ?? []).reverse()) step();
  undo = null;
  stack.length = 0;
  claims = new WeakMap();
  connections.clear();
  covered = new WeakMap();
  strays = new WeakSet();
  stopped = new WeakSet();
  muted = new WeakMap();
  closers = new WeakMap();
  for (const native of Object.values(natives)) native.setTransform = native.streams = null;
}
