import { isFirefox } from './platform';

/**
 * Свой `AudioContext` для звука собеседников, а не созданный SDK.
 *
 * ЗАЧЕМ (E12). SDK создаёт контекст сам при каждом подключении и закрывает его при обрыве: после
 * полного переподключения — а на телефоне оно случается после фона — новый контекст рождается без
 * жеста человека и на iOS молчит до первого касания. Свой контекст живёт всю встречу, переживает
 * переподключения, и разбудить его после фона или обычного звонка можем мы сами (`AudioWaker`).
 * `latencyHint` — как у SDK.
 *
 * 48 кГц (R147): обработчик шумодава (`CordAudioProcessor`) работает на этом же контексте, а при
 * другой частоте (Android — 44,1, гарнитура Bluetooth — 16) заводил свой, второй, — и его в фоне не
 * будил никто: отправитель слал тишину при «живом» микрофоне. Один контекст — один будильник.
 *
 * ГДЕ 48 НЕЛЬЗЯ (Р-213). Firefox до 148 не сводит частоты: поток одной частоты в контекст другой не
 * подключается — `createMediaStreamSource` бросает. Чужой голос и свой микрофон идут там на частоте
 * звуковой карты, и при карте не на 48 кГц к такому контексту не подключить ничего. Тогда контекст — на
 * частоте карты. Версию не спрашиваем: ответ даёт сам движок, и только Firefox. У остальных предела нет, а
 * лишний контекст на iPhone может помешать звуку встречи.
 */
const LATENCY = { latencyHint: 'interactive' } as const;

type ContextClass = typeof AudioContext;
function contextClass(): ContextClass | undefined {
  return typeof window !== 'undefined'
    ? (window.AudioContext ?? (window as { webkitAudioContext?: ContextClass }).webkitAudioContext)
    : undefined;
}
const close = (context: AudioContext | null | undefined) => void context?.close().catch(() => {});

/** Последний ответ движка. Спрашивает каждая встреча: звуковую карту могли сменить. */
let bridged: boolean | undefined;

/** Берёт ли контекст поток на частоте звуковой карты. Спросить не вышло — считаем, что берёт, как раньше. */
function takesNativeRate(context: AudioContext, Context: ContextClass): boolean {
  let native: AudioContext | undefined;
  try {
    native = new Context();
    if (native.sampleRate !== context.sampleRate)
      context.createMediaStreamSource(native.createMediaStreamDestination().stream);
    return true;
  } catch {
    return !native;
  } finally {
    close(native);
  }
}

/** Контекст на 48 кГц; `null` — движок его не дал или ничего к нему не подключит. */
function contextAt48(Context: ContextClass): AudioContext | null {
  let context: AudioContext;
  try {
    context = new Context({ ...LATENCY, sampleRate: 48000 });
  } catch {
    return null;
  }
  if (!isFirefox()) return context;
  bridged = takesNativeRate(context, Context);
  if (bridged) return context;
  close(context);
  return null;
}

/** Контекст встречи: 48 кГц, а где нельзя — на частоте звуковой карты. `null` — в браузере нет WebAudio. */
export function createAudioContext(): AudioContext | null {
  const Context = contextClass();
  if (!Context) return null;
  const context = contextAt48(Context);
  if (context) return context;
  try {
    return new Context(LATENCY);
  } catch {
    return null;
  }
}

/**
 * Сводит ли движок частоты: можно ли подать микрофон в контекст на 48 кГц. Без этого RNNoise не работает
 * (`audio.ts`). До первой встречи об этом спрашивают настройки и предвход — тогда проба своя, одна на страницу.
 */
export function bridgesRates(): boolean {
  if (!isFirefox()) return true;
  const Context = contextClass();
  if (bridged === undefined && Context) close(contextAt48(Context));
  return bridged ?? true;
}

/** Только для тестов: забыть ответ движка. */
export function forgetRatesForTests() {
  bridged = undefined;
}
