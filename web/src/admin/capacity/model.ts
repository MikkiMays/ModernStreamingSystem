/**
 * Ёмкость московского сервера: замеры нагрузочного теста 20.12.2026 и расчёт «поместится ли».
 *
 * Источник — `docs/load/2026-12-20-load-report-ru.md` и сырые итоги рядом с ним; `model.test.ts` сверяет числа
 * прогонов с файлами. Расчёт намеренно осторожный: цена гигабита — верхняя из замеренных для вида встречи.
 */

/** Порт сервера и рабочий предел отдачи: выше 70 % ядро считает узел «горячим». Мбит/с. */
export const PORT = 1000;
export const PORT_WORK = 700;
/** Ядра машины и сколько из них оставлено ядру Cord с базой (прогон k2: 200 человек с чатом — 1,69 + 1,05). */
export const CORES = 8;
export const CORES_APP = 2.7;
export const CORES_SFU = CORES - CORES_APP;

export type Camera = 'sd' | 'hd' | 'layers';
export type Kind = 'call' | 'six' | 'twenty' | 'thirty';
export type Plan = Record<Kind, number>;

export const KINDS: Kind[] = ['call', 'six', 'twenty', 'thirty'];

/** Мбит/с одной пересылки видео: камера 480p30 (по умолчанию) и 720p30, одним слоем. */
const BITRATE = { sd: 1.2, hd: 2.5 };

const SHAPE: Record<Kind, { people: number; forwards: number; coresPerGbit: number }> = {
  call: { people: 2, forwards: 2, coresPerGbit: 4.9 },
  six: { people: 6, forwards: 30, coresPerGbit: 2.8 },
  twenty: { people: 20, forwards: 380, coresPerGbit: 3.4 },
  thirty: { people: 30, forwards: 870, coresPerGbit: 1.8 },
};

/**
 * Цена одной встречи со слоями — прямо из прогонов: sm30 (30 встреч по 6) и s20. Встреча на 30 со слоями не мерилась —
 * взята встреча на 40 (s40), то есть с запасом. Звонку вдвоём слои ничего не дают: собеседник и так на весь экран.
 */
const LAYERED: Partial<Record<Kind, { mbps: number; cores: number }>> = {
  six: { mbps: 582 / 30, cores: 2.24 / 30 },
  twenty: { mbps: 88.7, cores: 1.9 },
  thirty: { mbps: 197.9, cores: 2.47 },
};

/** Отдача и ядра SFU одной встречи. */
export function cost(kind: Kind, camera: Camera): { mbps: number; cores: number } {
  const layered = camera === 'layers' ? LAYERED[kind] : undefined;
  if (layered) return layered;
  const shape = SHAPE[kind];
  const mbps = shape.forwards * BITRATE[camera === 'hd' ? 'hd' : 'sd'];
  return { mbps, cores: (mbps / 1000) * shape.coresPerGbit };
}

export type Verdict = 'fits' | 'tight' | 'over';
export type Estimate = {
  people: number;
  mbps: number;
  cores: number;
  verdict: Verdict;
  /** Что кончается первым. */
  limit: 'port' | 'cpu';
};

export function estimate(plan: Plan, camera: Camera): Estimate {
  let people = 0;
  let mbps = 0;
  let cores = 0;
  for (const kind of KINDS) {
    const one = cost(kind, camera);
    people += plan[kind] * SHAPE[kind].people;
    mbps += plan[kind] * one.mbps;
    cores += plan[kind] * one.cores;
  }
  const verdict =
    mbps > PORT || cores > CORES ? 'over' : mbps > PORT_WORK || cores > CORES_SFU ? 'tight' : 'fits';
  return { people, mbps, cores, verdict, limit: mbps / PORT_WORK >= cores / CORES_SFU ? 'port' : 'cpu' };
}

/** Сколько встреч одного вида помещается в рабочий предел. */
export function most(kind: Kind, camera: Camera): number {
  const one = cost(kind, camera);
  return Math.floor(Math.min(PORT_WORK / one.mbps, CORES_SFU / one.cores));
}

export type Run = {
  /** Имя файла в `docs/load/2026-12-20/`. */
  id: string;
  people: number;
  sfu: number;
  host: number;
  mbps: number;
  loss: number;
};

/** Прогоны медиасервера. Где есть проход 2 (нынешние сетевые настройки) — берётся он. */
export const RUNS: Run[] = [
  { id: 'p100', people: 200, sfu: 1.6, host: 59, mbps: 330, loss: 0 },
  { id: 'p150', people: 300, sfu: 2.26, host: 87, mbps: 495, loss: 0 },
  { id: 'm10', people: 60, sfu: 1.66, host: 57, mbps: 585, loss: 0 },
  { id: 'net2/m20', people: 120, sfu: 2.62, host: 86, mbps: 1178, loss: 0 },
  { id: 'net2/m30', people: 180, sfu: 3.5, host: 100, mbps: 1126, loss: 26.1 },
  { id: 'net2/b20', people: 20, sfu: 2.5, host: 65, mbps: 727, loss: 0 },
  { id: 'net2/b30', people: 30, sfu: 2.49, host: 66, mbps: 1398, loss: 0 },
  { id: 's20', people: 20, sfu: 1.9, host: 54, mbps: 89, loss: 0 },
  { id: 'sm30', people: 180, sfu: 2.24, host: 80, mbps: 582, loss: 0 },
  { id: 'soak', people: 90, sfu: 1.88, host: 65, mbps: 916, loss: 0 },
];

/** Прогоны ядра и доски: p95, мс; критерий — не выше 300. */
export const LATENCY_LIMIT = 300;
export const LATENCY: { id: string; field: string; p95: number }[] = [
  { id: 'core-k5', field: 'join_ms_p95', p95: 57 },
  { id: 'core-k1', field: 'event_ms_p95', p95: 128 },
  { id: 'core-k2', field: 'event_ms_p95', p95: 217 },
  { id: 'core-k3', field: 'event_ms_p95', p95: 267 },
  { id: 'b1', field: 'ops_ms_p95', p95: 40 },
  { id: 'b2', field: 'ops_ms_p95', p95: 102 },
];

/**
 * Запас по ресурсам, доли 0…1. `peak` — наибольшее за минуту с переезда (20–22.12.2026, VictoriaMetrics), вместе с
 * выкатками; `full` — сколько занято, когда канал дошёл до рабочего предела: от встреч до звонков вдвоём.
 */
export const RESOURCES: { id: 'port' | 'cpu' | 'memory' | 'disk'; peak: number; full: [number, number] }[] = [
  { id: 'port', peak: 0.06, full: [0.7, 0.7] },
  { id: 'cpu', peak: 0.16, full: [0.5, 0.76] },
  { id: 'memory', peak: 0.13, full: [0.32, 0.32] },
  { id: 'disk', peak: 0.04, full: [0.04, 0.04] },
];
