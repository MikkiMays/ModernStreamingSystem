import { hex, unhex } from '../cfe1/bytes';
import { deriveFrameKeys, ReceiveKeys, SendKey } from '../cfe1/core';
import { FrameOpener, FrameSealer } from '../cfe1/frame';
import { isSfuFrame } from '../cfe1/sfu-frames';
import type { FrameVector, RefusalVector, StubVector } from '../cfe1/vectors';

/** Эталоны формата на WebCrypto этого браузера: другой движок обязан дать те же байты и так же отказать. */

export interface VectorFiles {
  frames: FrameVector[];
  refusals: RefusalVector[];
  stubs: StubVector[];
}
export interface VectorResult {
  passed: number;
  total: number;
  /** Имена не сошедшихся. */
  failed: string[];
}

const json = <T>(file: { default: unknown }) => file.default as T[];
/** Полмегабайта эталонов — только по нажатию кнопки. */
export async function loadVectors(): Promise<VectorFiles> {
  const [refusals, stubs, ...frames] = await Promise.all([
    import('../cfe1/vectors/refuse.json'),
    import('../cfe1/vectors/stubs.json'),
    import('../cfe1/vectors/opus.json'),
    import('../cfe1/vectors/red.json'),
    import('../cfe1/vectors/vp8.json'),
    import('../cfe1/vectors/vp9.json'),
    import('../cfe1/vectors/h264.json'),
    import('../cfe1/vectors/h265.json'),
    import('../cfe1/vectors/av1.json'),
  ]);
  return {
    frames: frames.flatMap((file) => json<FrameVector>(file)),
    refusals: json(refusals),
    stubs: json(stubs),
  };
}

const quiet = () => {};
const listener = () => new ReceiveKeys({ firstOpen: quiet, exhausted: quiet, noKey: quiet });
/** Счётчик подводится к вектору впустую; до миллиардов его не досчитать — такие только расшифровываются. */
const REACHABLE = 1000;

async function sealsTo(v: FrameVector): Promise<boolean> {
  if (v.counter >= REACHABLE) return true;
  const key = new SendKey(quiet);
  key.activate(await deriveFrameKeys(unhex(v.material), v.generation));
  const sealer = new FrameSealer(key, v.kind);
  let next = 0;
  let wire: Uint8Array | null = null;
  for (const one of [...(v.before ?? []), v]) {
    if (!('unsent' in one)) for (; next < one.counter; next++) await key.take(0);
    wire = await sealer.seal(v.codec, unhex(one.input), one);
    if (wire) next++;
  }
  return (wire && hex(wire)) === v.output;
}
async function opensTo(v: FrameVector): Promise<boolean> {
  if (v.output === null) return true;
  const keys = listener();
  keys.add(await deriveFrameKeys(unhex(v.material), v.generation));
  const opened = await new FrameOpener(keys, v.kind).open(v.codec, unhex(v.output));
  return opened.ok && hex(opened.data) === v.opened;
}
async function refuses(v: RefusalVector): Promise<boolean> {
  const keys = listener();
  for (const { material, generation } of v.keys) keys.add(await deriveFrameKeys(unhex(material), generation));
  const opened = await new FrameOpener(keys, v.kind).open(v.codec, unhex(v.wire));
  return !opened.ok && opened.reason === v.reason;
}

export async function checkVectors({ frames, refusals, stubs }: VectorFiles): Promise<VectorResult> {
  const failed: string[] = [];
  const check = async (name: string, run: () => Promise<boolean> | boolean) => {
    if (
      !(await Promise.resolve()
        .then(run)
        .catch(() => false))
    )
      failed.push(name);
  };
  for (const v of frames) await check(v.name, async () => (await sealsTo(v)) && (await opensTo(v)));
  for (const v of refusals) await check(v.name, () => refuses(v));
  for (const { name, codec, frame } of stubs) await check(name, () => isSfuFrame(codec, unhex(frame)));
  const total = frames.length + refusals.length + stubs.length;
  return { passed: total - failed.length, total, failed };
}
