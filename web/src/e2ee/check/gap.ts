import type { Media } from '../media/pipes';
import { passedGap, type GapCase, type Passed } from './judge';
import { Link, sleep, until, type Flow, type Leg } from './loop';
import { play } from './source';

/**
 * Пункт 20: что движок делает с кадрами, пока воркер преобразования не работает. Преобразование здесь глотает всё
 * (`gap.worker.ts`), поэтому всё, что прошло, прошло мимо него. Четыре случая: отправитель и приёмник, которым дали
 * преобразование воркера, который ещё грузится, — и преобразование воркера, которого уже нет.
 *
 * Меряется только движок, без шифра Cord и его защиты. Свой барьер на это время — следующий шаг; его проверка встанет
 * рядом с этим пунктом, а не вместо него.
 */

/** Сколько воркер стоит после того, как медиа уже шло бы. */
const HOLD_MS = 700;
/** Кадры, бывшие в дороге, когда воркер поднялся. */
const SETTLE_MS = 300;
const WORKER_MS = 15_000;

export interface GapData {
  /** То же соединение без преобразований: через сколько оно установилось и через сколько пошло всё, мс от начала. */
  control: Record<GapCase['end'], Passed> & { connectedMs: number; mediaMs: number };
  /** Сколько стоял воркер, мс. */
  holdMs: number;
  cases: GapCase[];
}

/** Отказ движка — только именем: в полных словах Firefox стоит и адрес страницы, а ему в отчёте не место. */
const nameOf = (error: unknown) => (error as Partial<Error> | null)?.name ?? 'Error';

/** Воркер, который «загружается» `ms`; `upAt` — когда он сказал, что работает. */
function spawn(ms: number) {
  const worker = new Worker(new URL('./gap.worker.ts', import.meta.url), {
    type: 'module',
    name: String(ms),
  });
  const state: { worker: Worker; upAt: number | null } = { worker, upAt: null };
  worker.onmessage = () => (state.upAt ??= performance.now());
  return state;
}
const up = (state: { upAt: number | null }) => until(() => state.upAt !== null, WORKER_MS, 'gap worker');

/** Что дошло и что показано у принимающей стороны — по видам. */
async function received(link: Link): Promise<Record<Media, Flow>> {
  const flows = await link.flows();
  const of = (media: Media) => flows[link.legs.findIndex(({ track }) => track.kind === media)]!.received;
  return { video: of('video'), audio: of('audio') };
}

/**
 * Соединение страницы; `cover` ставит преобразование на каждый конец нужной стороны — в том же синхронном отрезке, в котором
 * конец появился, как и слой во встрече (Р-180). Поставленное позже движок вправе не заметить, и проверка приняла бы за
 * пропуск собственное опоздание.
 */
async function connect(legs: readonly Leg[], end?: GapCase['end'], cover?: (end: End) => void) {
  const link = new Link(legs, {}, {});
  let stop = () => {};
  const close = () => {
    stop();
    link.close();
  };
  try {
    if (end === 'receive') link.to.addEventListener('track', ({ receiver }) => cover!(receiver));
    const added = link.add();
    if (end === 'send') for (const sender of link.senders) cover!(sender);
    await added;
    await link.negotiate();
    // Часть движков не декодирует то, что никто не играет.
    stop = play(
      document.createElement('video'),
      link.receivers.map(({ track }) => track),
    );
    await link.connected();
    return { link, connectedAt: performance.now(), close };
  } catch (error) {
    close();
    throw error;
  }
}
type End = RTCRtpSender | RTCRtpReceiver;

async function measureControl(legs: readonly Leg[]): Promise<GapData['control']> {
  const began = performance.now();
  const { link, connectedAt, close } = await connect(legs);
  try {
    const passed = async () => {
      const flows = await received(link);
      return { send: passedGap('send', flows), receive: passedGap('receive', flows) };
    };
    const all = (one: Awaited<ReturnType<typeof passed>>) =>
      Object.values(one).every(({ video, audio }) =>
        [video, audio].every((numbers) => Object.values(numbers).every((n) => n > 0)),
      );
    // Не пошло — решит зачёт: он увидит нули.
    await until(async () => all(await passed()), 5000, 'media').catch(() => {});
    const mediaMs = performance.now() - began;
    return {
      ...(await passed()),
      connectedMs: Math.round(connectedAt - began),
      mediaMs: Math.round(mediaMs),
    };
  } finally {
    close();
  }
}

async function measureCase(
  legs: readonly Leg[],
  { end, worker: what }: Pick<GapCase, 'end' | 'worker'>,
  { holdMs, leadMs }: { holdMs: number; leadMs: number },
): Promise<GapCase> {
  const dead = what === 'dead';
  const state = spawn(dead ? 0 : holdMs);
  try {
    if (dead) {
      await up(state);
      state.worker.terminate();
    }
    const began = performance.now();
    const transforms: RTCRtpScriptTransform[] = [];
    try {
      for (const _ of legs) transforms.push(new RTCRtpScriptTransform(state.worker, {}));
    } catch (error) {
      return { end, worker: what, roomMs: null, passed: null, refused: nameOf(error) };
    }
    const { link, connectedAt, close } = await connect(legs, end, (one) => {
      one.transform = transforms.pop()!;
    });
    try {
      // Воркера нет совсем — ждут столько же, сколько грузился бы живой.
      if (dead) await sleep(began + holdMs - performance.now());
      else await up(state);
      const idleUntil = dead ? performance.now() : state.upAt!;
      await sleep(SETTLE_MS);
      const passed = passedGap(end, await received(link));
      return { end, worker: what, roomMs: Math.round(idleUntil - connectedAt - leadMs), passed };
    } finally {
      close();
    }
  } catch (error) {
    return { end, worker: what, roomMs: null, passed: null, error: String(error) };
  } finally {
    state.worker.terminate();
  }
}

/** Отправители — вместе, приёмники — вместе: все четыре сразу слабому телефону не под силу. */
export async function measureGap(legs: () => Leg[]): Promise<GapData> {
  const control = await measureControl(legs());
  const { connectedMs, mediaMs } = control;
  // Двум соединениям сразу нужно больше времени, чем одному.
  const holdMs = HOLD_MS + 2 * mediaMs;
  const times = { holdMs, leadMs: mediaMs - connectedMs };
  const cases: GapCase[] = [];
  for (const end of ['send', 'receive'] as const)
    cases.push(
      ...(await Promise.all(
        (['loading', 'dead'] as const).map((worker) => measureCase(legs(), { end, worker }, times)),
      )),
    );
  return { control, holdMs, cases };
}
