import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCameraEvidence } from '../core/failure';
import {
  BACKOFF_MS,
  CameraGuard,
  cameraEvidence,
  captureState,
  ENDED_GRACE_MS,
  MUTED_FOR_MS,
  OWN_DEVICE_TRIES,
  STALL_MS,
  STARVED_PATIENCE_MS,
  STARVED_SAFETY_MS,
  type CameraKind,
  type CameraLook,
  type HealRequest,
} from './camera-guard';

function harness(overrides: Partial<CameraLook> = {}) {
  const look: CameraLook = {
    raw: { readyState: 'live', muted: false },
    silenced: false,
    framesEncoded: 0,
    watched: true,
    capture: 'unknown',
    starved: false,
    ...overrides,
  };
  const notes: { kind: CameraKind; detail?: string }[] = [];
  const healing: boolean[] = [];
  const starving: boolean[] = [];
  const heals: HealRequest[] = [];
  const state = { wanted: true, busy: false, connected: true, visible: true };
  const heal = vi.fn(async (request: HealRequest) => {
    heals.push(request);
  });
  // Неудачная попытка — тоже попытка: считаем по вызовам, а не по успешным записям.
  const tries = () => heal.mock.calls.length;
  const denied = vi.fn();
  const guard = new CameraGuard({
    look: () => look,
    wanted: () => state.wanted,
    busy: () => state.busy,
    connected: () => state.connected,
    visible: () => state.visible,
    heal,
    denied,
    note: (kind, detail) => notes.push({ kind, detail }),
    healing: (active) => healing.push(active),
    starving: (active) => starving.push(active),
    now: () => Date.now(),
  });
  /** Прошло `ms` по такту раз в секунду, как в сессии. */
  const ticks = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      await guard.check();
    }
  };
  return { guard, look, notes, healing, starving, heals, heal, denied, state, ticks, tries };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('сторож камеры (R189, И4)', () => {
  it('живая камера — ничего не делает и ничего не пишет', async () => {
    const { guard, look, notes, heal } = harness();
    for (let i = 0; i < 10; i++) {
      look.framesEncoded = i * 30;
      await guard.check();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(heal).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
    expect(guard.active).toBe(false);
  });

  it('заглушённая не человеком публикация — перезахват сразу, запись в журнал, «переподключается»', async () => {
    const h = harness({ silenced: true });
    await h.guard.check();
    expect(h.heals).toEqual([{ reason: 'silenced', failures: 0, anyDevice: false }]);
    expect(h.notes).toEqual([{ kind: 'camera-silenced', detail: undefined }]);
    expect(h.healing).toEqual([true]);
    // Следующий такт подтверждает: камера жива — эпизод закрыт, «вылечена».
    h.look.silenced = false;
    await h.guard.check();
    expect(h.notes.at(-1)).toEqual({ kind: 'camera-healed', detail: 'silenced' });
    expect(h.healing).toEqual([true, false]);
    expect(h.guard.active).toBe(false);
  });

  it('захват кончился: перезахват после короткой льготы', async () => {
    const h = harness({ raw: { readyState: 'ended', muted: false } });
    await h.guard.check();
    expect(h.heal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(ENDED_GRACE_MS);
    await h.guard.check();
    expect(h.heals.map((r) => r.reason)).toEqual(['ended']);
    expect(h.notes[0]).toEqual({ kind: 'camera-ended', detail: undefined });
  });

  it('заглушка системы дольше порога при видимой странице — перезахват; в фоне — ждём', async () => {
    const h = harness({ raw: { readyState: 'live', muted: true } });
    h.state.visible = false;
    await h.ticks(MUTED_FOR_MS + 2000);
    expect(h.heal).not.toHaveBeenCalled();
    h.state.visible = true;
    await h.guard.check();
    expect(h.heals.map((r) => r.reason)).toEqual(['muted']);
    expect(h.notes[0]?.kind).toBe('camera-muted');
  });

  it('короткая заглушка (кадры вернулись) — не повод', async () => {
    const h = harness({ raw: { readyState: 'live', muted: true } });
    await h.guard.check();
    await vi.advanceTimersByTimeAsync(MUTED_FOR_MS - 500);
    await h.guard.check();
    h.look.raw = { readyState: 'live', muted: false };
    await h.ticks(5000);
    expect(h.heal).not.toHaveBeenCalled();
  });

  it('кадры не кодируются при живом подписчике — перезахват; без подписчика или спящем слое — нет', async () => {
    const h = harness({ framesEncoded: 100, watched: false });
    await h.ticks(STALL_MS + 2000);
    expect(h.heal).not.toHaveBeenCalled();
    h.look.watched = true;
    await h.ticks(STALL_MS + 1000);
    expect(h.heals.map((r) => r.reason)).toEqual(['stalled']);
    expect(h.notes[0]?.kind).toBe('camera-stalled');
  });

  /**
   * 05.12.2026. «Смотрят ли» сессия теперь берёт и из параметров отправителя (`upstreamWatched`): в Firefox
   * и Safari выключенный dynacast слой приходил сюда как `watched: true`, и камера перезахватывалась на
   * глазах у зрителей. Сам сторож не менялся — эти два теста закрепляют, что решает именно `watched`.
   */
  it('смотрят, а кадры стоят `STALL_MS` — перезахват с причиной `stalled`, не раньше срока', async () => {
    const h = harness({ framesEncoded: 100, watched: true });
    // Первый такт запоминает счётчик, второй замечает, что он стоит: срок идёт со второго.
    await h.ticks(STALL_MS + 1000);
    expect(h.heal).not.toHaveBeenCalled();
    await h.ticks(1000);
    expect(h.heals).toEqual([{ reason: 'stalled', failures: 0, anyDevice: false }]);
    expect(h.notes).toEqual([{ kind: 'camera-stalled', detail: undefined }]);
  });

  it('не смотрят при тех же стоящих кадрах — это не поломка: ни перезахвата, ни записи', async () => {
    const h = harness({ framesEncoded: 100, watched: false });
    await h.ticks(STALL_MS * 5);
    expect(h.heal).not.toHaveBeenCalled();
    expect(h.notes).toEqual([]);
    expect(h.healing).toEqual([]);
    expect(h.guard.active).toBe(false);
  });

  it('публикации нет, хотя камера нужна и связь есть, — публикуем заново; без связи — ждём', async () => {
    const h = harness({ raw: null });
    h.state.connected = false;
    await h.guard.check();
    expect(h.heal).not.toHaveBeenCalled();
    h.state.connected = true;
    await h.guard.check();
    expect(h.heals.map((r) => r.reason)).toEqual(['missing']);
  });

  it('отступ 1/2/4/8/15 с без предела, с третьей неудачи — любая камера; «вылечена» один раз в конце', async () => {
    const h = harness({ silenced: true });
    h.heal.mockRejectedValue(new DOMException('busy', 'NotReadableError'));
    await h.guard.check();
    const expected = [...BACKOFF_MS, 15_000, 15_000, 15_000];
    for (const gap of expected) {
      const before = h.tries();
      await h.ticks(gap - 1000);
      expect(h.tries()).toBe(before);
      await h.ticks(1000);
      expect(h.tries()).toBe(before + 1);
    }
    expect(h.heal.mock.calls.map(([r]) => r.anyDevice)).toEqual([
      false,
      false,
      false,
      ...Array(expected.length - OWN_DEVICE_TRIES + 1).fill(true),
    ]);
    expect(h.notes.filter((n) => n.kind === 'camera-heal-failed')).toHaveLength(expected.length + 1);
    expect(h.notes.filter((n) => n.kind === 'camera-silenced')).toHaveLength(1);
    // Устройство вернулось.
    h.heal.mockResolvedValue(undefined);
    await h.ticks(15_000);
    h.look.silenced = false;
    await h.guard.check();
    expect(h.notes.at(-1)?.kind).toBe('camera-healed');
    expect(h.healing).toEqual([true, false]);
  });

  it('перезахват прошёл, а камера снова мёртвая — это неудача, а не новый эпизод', async () => {
    const h = harness({ silenced: true });
    await h.guard.check();
    expect(h.heals).toHaveLength(1);
    // Подтверждающий такт: всё ещё заглушена.
    await vi.advanceTimersByTimeAsync(1000);
    await h.guard.check();
    expect(h.heals).toHaveLength(1);
    expect(h.notes.map((n) => n.kind)).toEqual(['camera-silenced', 'camera-heal-failed']);
    await h.ticks(BACKOFF_MS[0]);
    expect(h.heals).toHaveLength(2);
    expect(h.notes.filter((n) => n.kind === 'camera-silenced')).toHaveLength(1);
  });

  it('`devicechange` и возврат на вкладку — попытка сразу, не дожидаясь отступа', async () => {
    const h = harness({ silenced: true });
    h.heal.mockRejectedValueOnce(new DOMException('busy', 'NotReadableError'));
    await h.guard.check();
    await h.ticks(BACKOFF_MS[0]);
    await h.ticks(BACKOFF_MS[1] - 1000);
    expect(h.tries()).toBe(2);
    await h.guard.poke();
    expect(h.tries()).toBe(3);
  });

  it('отказ в разрешении не лечится: камера выключается, сторож молчит до следующего нажатия', async () => {
    const h = harness({ silenced: true });
    h.heal.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    await h.guard.check();
    expect(h.denied).toHaveBeenCalledOnce();
    expect(h.notes.map((n) => n.kind)).toEqual(['camera-silenced', 'camera-denied']);
    expect(h.healing).toEqual([true, false]);
    await h.ticks(60_000);
    expect(h.tries()).toBe(1);
    // Человек нажал на камеру снова — сторож опять в деле.
    h.guard.reset();
    h.heal.mockResolvedValue(undefined);
    await h.guard.check();
    expect(h.tries()).toBe(2);
  });

  it('не вмешивается, пока сессия занята камерой, и ничего не делает, когда камера не нужна', async () => {
    const h = harness({ silenced: true });
    h.state.busy = true;
    await h.ticks(5000);
    expect(h.heal).not.toHaveBeenCalled();
    h.state.busy = false;
    h.state.wanted = false;
    await h.ticks(5000);
    expect(h.heal).not.toHaveBeenCalled();
    expect(h.notes).toEqual([]);
  });

  it('человек выключил камеру посреди лечения — эпизод закрыт без «вылечена»', async () => {
    const h = harness({ silenced: true });
    h.heal.mockRejectedValue(new DOMException('busy', 'NotReadableError'));
    await h.guard.check();
    h.state.wanted = false;
    await h.guard.check();
    expect(h.healing).toEqual([true, false]);
    expect(h.guard.active).toBe(false);
    expect(h.notes.map((n) => n.kind)).not.toContain('camera-healed');
  });

  it('лечение не накладывается: пока идёт перезахват, следующий такт ждёт', async () => {
    const h = harness({ silenced: true });
    let finish!: () => void;
    h.heal.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const first = h.guard.check();
    await h.guard.check();
    expect(h.heal).toHaveBeenCalledOnce();
    finish();
    await first;
  });
});

/**
 * К4 (20.12.2026). 18.12 один iPhone в Telegram дал семь `camera-stalled` за пять минут при нулевых потерях: кадры
 * не кодировались шесть секунд, сторож перезахватывал камеру — у зрителей каждый раз новая пауза. Часть таких
 * остановок — не камера: кодировщику на пути TCP просто не дали полосы, и перезахват тут ничего не лечит.
 */
describe('кадры стоят: захват встал или кодировщику не дали полосы (К4)', () => {
  it('источник кадров молчит — захват встал: перезахват, как прежде, даже при голодной полосе', async () => {
    const h = harness({ framesEncoded: 100, capture: 'stopped', starved: 'measured' });
    await h.ticks(STALL_MS + 2000);
    expect(h.heals).toEqual([{ reason: 'stalled', failures: 0, anyDevice: false }]);
    expect(h.notes).toEqual([{ kind: 'camera-stalled', detail: undefined }]);
    expect(h.starving).toEqual([]);
  });

  it('источник идёт, а полосы нет по замеру — перезахвата нет до страховочного срока: запись и знак зрителям', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: 'measured' });
    await h.ticks(STALL_MS + 2000);
    expect(h.heal).not.toHaveBeenCalled();
    expect(h.notes).toEqual([{ kind: 'camera-starved', detail: undefined }]);
    expect(h.starving).toEqual([true]);
    expect(h.healing).toEqual([]);
    // Захват исправен, лечить нечего — почти две минуты.
    await h.ticks(STARVED_SAFETY_MS - STALL_MS - 4000);
    expect(h.heal).not.toHaveBeenCalled();
    expect(h.notes).toHaveLength(1);
    expect(h.guard.active).toBe(false);
  });

  /*
    Ревью волны (20.12.2026): «бессрочно» держало камеру стоящей, если свидетели ошиблись (захват встал, а счёт кадров
    источника браузер отдаёт неверно). Сильному свидетельству — страховочный перезахват около двух минут.
  */
  it('полосы нет по замеру и источник идёт — через `STARVED_SAFETY_MS` всё же страховочный перезахват', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: 'measured' });
    await h.ticks(STARVED_SAFETY_MS);
    expect(h.heal).not.toHaveBeenCalled();
    await h.ticks(3000);
    expect(h.heals.map((request) => request.reason)).toEqual(['stalled']);
    expect(h.starving).toEqual([true, false]);
  });

  it('о голоде сказал только браузер (`bandwidth`), а замер полосу видит — придержка не дольше 30 с, как «неизвестно»', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: 'named' });
    await h.ticks(STARVED_PATIENCE_MS);
    expect(h.heal).not.toHaveBeenCalled();
    expect(h.starving).toEqual([true]);
    await h.ticks(3000);
    expect(h.heals.map((request) => request.reason)).toEqual(['stalled']);
  });

  it('кадры пошли — знак зрителям снят; следующая остановка — новая запись', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: 'measured' });
    await h.ticks(STALL_MS + 2000);
    h.look.framesEncoded = 130;
    await h.ticks(1000);
    expect(h.starving).toEqual([true, false]);
    await h.ticks(STALL_MS + 2000);
    expect(h.starving).toEqual([true, false, true]);
    expect(h.notes.map((note) => note.kind)).toEqual(['camera-starved', 'camera-starved']);
    expect(h.heal).not.toHaveBeenCalled();
  });

  it('полосы нет, а об источнике неизвестно — придержка не дольше `STARVED_PATIENCE_MS`, потом перезахват', async () => {
    const h = harness({ framesEncoded: 100, capture: 'unknown', starved: 'measured' });
    await h.ticks(STARVED_PATIENCE_MS);
    expect(h.heal).not.toHaveBeenCalled();
    expect(h.starving).toEqual([true]);
    await h.ticks(3000);
    expect(h.heals.map((request) => request.reason)).toEqual(['stalled']);
    // Перезахват начался — пометка «нет полосы» снята: зрителям теперь говорит эпизод лечения.
    expect(h.starving).toEqual([true, false]);
    expect(h.notes.map((note) => note.kind).slice(0, 2)).toEqual(['camera-starved', 'camera-stalled']);
  });

  it('полоса есть, источник идёт, а кадры стоят — кодировщик завис: перезахват, как прежде', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: false });
    await h.ticks(STALL_MS + 2000);
    expect(h.heals.map((request) => request.reason)).toEqual(['stalled']);
    expect(h.starving).toEqual([]);
  });

  it('полосу вернули, а кадры всё стоят — придержка кончилась: перезахват', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: 'measured' });
    await h.ticks(STALL_MS + 2000);
    h.look.starved = false;
    await h.ticks(1000);
    expect(h.heals.map((request) => request.reason)).toEqual(['stalled']);
    expect(h.starving).toEqual([true, false]);
  });

  it('камеру выключили во время придержки — знак зрителям снят', async () => {
    const h = harness({ framesEncoded: 100, capture: 'flowing', starved: 'measured' });
    await h.ticks(STALL_MS + 2000);
    h.state.wanted = false;
    await h.ticks(1000);
    expect(h.starving).toEqual([true, false]);
  });
});

describe('свидетели остановки камеры: источник кадров и подробность события (К4, М2)', () => {
  it('источник кадров между двумя замерами отдачи: идёт, стоит или неизвестно', () => {
    expect(captureState(100, 190)).toBe('flowing');
    expect(captureState(190, 190)).toBe('stopped');
    // Счётчик пошёл заново (новый захват) — не остановка.
    expect(captureState(190, 12)).toBe('flowing');
    expect(captureState(null, 190)).toBe('unknown');
    expect(captureState(190, null)).toBe('unknown');
  });

  it('любые свидетели сторожа — в том виде, что пропускает аналитика (`isCameraEvidence`)', () => {
    for (const availableBps of [null, 0, 84_400, 2_500_000_000])
      for (const limitation of ['none', 'cpu', 'bandwidth', 'other', 'unknown', 'странное'])
        for (const visible of [true, false])
          for (const capture of ['flowing', 'stopped', 'unknown'] as const)
            expect(isCameraEvidence(cameraEvidence({ availableBps, limitation, visible, capture }))).toBe(
              true,
            );
  });

  it('подробность события — машинной строкой: полоса в кбит/с, причина, видимость, источник', () => {
    expect(
      cameraEvidence({ availableBps: 84_400, limitation: 'bandwidth', visible: true, capture: 'flowing' }),
    ).toBe('bwe=84 lim=bandwidth vis=1 src=flowing');
    expect(
      cameraEvidence({ availableBps: null, limitation: 'unknown', visible: false, capture: 'unknown' }),
    ).toBe('bwe=na lim=unknown vis=0 src=unknown');
    // Причину называет браузер: чужое слово в аналитику не уходит.
    expect(
      cameraEvidence({ availableBps: 0, limitation: 'что-то новое', visible: true, capture: 'stopped' }),
    ).toBe('bwe=0 lim=other vis=1 src=stopped');
  });
});
