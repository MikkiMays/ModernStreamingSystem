import { clientKind } from '../../core/client-kind';
import { classChecked, devEncryption } from '../../core/meeting-encryption';
import { layerClassOf } from '../../media/layer-class';
import { CODEC, deriveFrameKeys, KIND, seal, unseal } from '../cfe1/core';
import { pairKey } from '../csk1/derive';
import * as prim from '../csk1/prim';
import { cipherSupport } from '../media/support';

export type Incapable =
  /** Не страница в браузере: приложения и Telegram получают умение своими шагами. */
  | 'kind'
  /** Класс браузера, на котором шифрованных встреч вживую ещё не проверяли ({@link classChecked}). */
  | 'class'
  /** Незащищённый адрес, нет WebCrypto или в нём не хватает операции. */
  | 'crypto'
  /** Движок не даёт преобразовать кадры. */
  | 'frames'
  /** Нет Web Locks: не узнать, открыта ли встреча во второй вкладке. */
  | 'locks'
  /** Воркер шифрования не поднялся. */
  | 'worker'
  /** Не уложилась в срок. */
  | 'slow';

type Verdict = { ok: true } | { ok: false; why: Incapable };

/**
 * Срок всей проверки. Большая его часть — на файл воркера: он едет по сети, и на медленной связи это секунды. Ждать
 * недорого: запросы проверки не ждут, ждёт только повтор после отказа `E2EE_CLIENT_REQUIRED`.
 */
const LIMIT_MS = 15_000;
/** В этих отказах виновата могла быть сеть: не доехавший файл воркера неотличим от воркера, который не поднялся. */
const PASSING: readonly Incapable[] = ['slow', 'worker'];
/** Идущая проверка или запомненный ответ. */
let answer: Promise<Verdict> | null = null;

/**
 * Может ли эта страница вести шифрованную встречу (Р-192). Судит запуск, а не имя браузера: каждая часть делается
 * по-настоящему, теми же функциями, что и во встрече; имя говорит только, проверяли ли здесь вживую
 * ({@link classChecked}). Не бросает; дольше {@link LIMIT_MS} не идёт. Любая неясность — «не может»: впустить клиента,
 * который откажет на первом ключе, хуже, чем не впустить.
 *
 * Ответ — один на жизнь страницы, кроме {@link PASSING}: после них следующий вызов проверяет заново.
 */
export function probe(): Promise<Verdict> {
  return (answer ??= run().then((verdict) => {
    if (!verdict.ok && PASSING.includes(verdict.why)) answer = null;
    return verdict;
  }));
}

async function run(): Promise<Verdict> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Incapable>((resolve) => {
    timer = setTimeout(() => {
      resolve('slow');
      stop.abort();
    }, LIMIT_MS);
  });
  const why = await Promise.race([lacking(stop.signal), late]);
  clearTimeout(timer);
  return why ? { ok: false, why } : { ok: true };
}

/** Чего не хватает первым; после срока следующая часть уже не начинается. */
async function lacking(stop: AbortSignal): Promise<Incapable | null> {
  const parts: [Incapable, () => boolean | Promise<boolean>][] = [
    ['kind', () => clientKind() === 'web'],
    // Флаг разработчика не спрашивает только о классе: им и проверяют вживую следующие.
    ['class', () => classChecked(layerClassOf()) || devEncryption()],
    ['crypto', () => isSecureContext && cryptoWorks()],
    ['frames', () => cipherSupport().api !== null],
    ['locks', locksWork],
    ['worker', () => workerAnswers(stop)],
  ];
  for (const [why, works] of parts) {
    if (stop.aborted) return 'slow';
    try {
      if (!(await works())) return why;
    } catch {
      return why;
    }
  }
  return null;
}

/**
 * По разу каждая операция WebCrypto, которую зовут модули ключей и кадров, — их же функциями. Ключи здесь случайны,
 * живут до конца проверки и никуда не идут.
 */
async function cryptoWorks(): Promise<boolean> {
  const bytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
  const same = (a: Uint8Array | null, b: Uint8Array) =>
    a !== null && a.length === b.length && a.every((byte, i) => byte === b[i]);
  const data = bytes(48);

  const signer = await prim.generateSignPair();
  const signerKey = await prim.importSignPublic(signer.publicRaw);
  const signature = await prim.sign(signer.privateKey, data);
  if (!signerKey || !(await prim.verify(signerKey, signature, data))) return false;

  const [ours, theirs] = [await prim.generateEcdhPair(), await prim.generateEcdhPair()];
  const theirKey = await prim.importEcdhPublic(theirs.publicRaw);
  if (!theirKey) return false;
  const [salt, info] = [await prim.sha256(data), bytes(16)];
  const key = await prim.hkdfFrom(await pairKey(ours.privateKey, theirKey), salt, info);
  const again = await prim.hkdfFrom(await pairKey(theirs.privateKey, ours.publicKey), salt, info);
  if (!same(again, key)) return false;

  if (!(await prim.hmacVerify(key, data, await prim.hmac(key, data)))) return false;
  const iv = bytes(12);
  if (!same(await prim.aesGcmOpen(key, iv, await prim.aesGcmSeal(key, iv, data, info), info), data))
    return false;

  // Кадры: у звука метка вдвое короче, и движок вправе её не уметь.
  const frame = await deriveFrameKeys(key, 0);
  for (const [kind, codec] of [
    [KIND.microphone, CODEC.opus],
    [KIND.camera, CODEC.vp8],
  ] as const) {
    const unit = await seal(frame, 0, kind, codec, info, data);
    if (!same(await unseal(frame, 0, kind, codec, info, unit), data)) return false;
  }
  return true;
}

/** Блокировка берётся и отпускается. Занята — её держит такая же проверка в соседней вкладке: значит, работает. */
async function locksWork(): Promise<boolean> {
  const { locks } = navigator as { locks?: LockManager };
  if (!locks) return false;
  await locks.request('cord:e2ee:probe', { ifAvailable: true }, () => {});
  return true;
}

/** Воркер слоя кадров поднялся и сказал первое слово; снимается в любом случае. */
function workerAnswers(stop: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('../media/worker.ts', import.meta.url), { type: 'module' });
    const end = (ok: boolean) => {
      worker.terminate();
      resolve(ok);
    };
    worker.onmessage = ({ data }: MessageEvent<{ t?: unknown } | null>) => end(data?.t === 'ready');
    worker.onerror = worker.onmessageerror = () => end(false);
    stop.addEventListener('abort', () => end(false));
  });
}
