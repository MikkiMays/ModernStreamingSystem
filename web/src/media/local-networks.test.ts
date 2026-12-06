import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GATHER_MS,
  LocalNetworks,
  localNetworks,
  NETWORK_CHECK_MS,
  NETWORK_CONFIRM_MS,
} from './local-networks';

type Candidate = { type: string; address?: string | null } | null;
type Made = { configs: RTCConfiguration[]; closed: number };

/** Соединение-пустышка: на `setLocalDescription` отдаёт заданных кандидатов. */
function fake(candidates: () => Candidate[], made: Made) {
  return (config: RTCConfiguration) => {
    made.configs.push(config);
    const pc = {
      onicecandidate: null as ((event: { candidate: Candidate }) => void) | null,
      createDataChannel: () => ({}),
      createOffer: async () => ({ type: 'offer', sdp: '' }),
      setLocalDescription: async () => {
        setTimeout(() => {
          for (const candidate of candidates()) pc.onicecandidate?.({ candidate });
        }, 5);
      },
      close: () => {
        made.closed++;
      },
    };
    return pc as unknown as RTCPeerConnection;
  };
}

/** Полный сбор: адреса и конец кандидатов. */
const hosts = (...addresses: string[]): Candidate[] => [
  ...addresses.map((address) => ({ type: 'host', address })),
  null,
];

/** Слежка, которой каждая проверка отдаёт текущий `list`; `made.configs.length` — сколько раз собирали. */
function watching(first: Candidate[]) {
  const made: Made = { configs: [], closed: 0 };
  const state = { list: first, broken: false };
  const create = fake(() => state.list, made);
  const watch = new LocalNetworks((config) => {
    if (state.broken) throw new Error('нет WebRTC');
    return create(config);
  });
  return { watch, made, state };
}

describe('локальные сети устройства', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('без серверов: в сеть ничего не уходит; отпечаток — свои адреса, соединение закрыто', async () => {
    const made = { configs: [] as RTCConfiguration[], closed: 0 };
    const candidates = () => [
      { type: 'host', address: '10.0.0.7' },
      { type: 'host', address: '192.168.1.5' },
      { type: 'host', address: '10.0.0.7' },
      null,
    ];
    expect(await localNetworks(fake(candidates, made))).toBe('10.0.0.7 192.168.1.5');
    expect(made.configs).toEqual([{ iceServers: [] }]);
    expect(made.closed).toBe(1);
  });

  it('адреса спрятаны за mDNS — отпечаток по их числу', async () => {
    const made = { configs: [] as RTCConfiguration[], closed: 0 };
    const candidates = () => [
      { type: 'host', address: 'a1b2.local' },
      { type: 'host', address: 'c3d4.local' },
      null,
    ];
    expect(await localNetworks(fake(candidates, made))).toBe('mdns×2');
  });

  it('сбор оборван по таймеру до конца кандидатов — отпечаток из того, что успело прийти; ничего не пришло — null', async () => {
    vi.useFakeTimers();
    const made: Made = { configs: [], closed: 0 };
    // Конец кандидатов (`null`) так и не пришёл: браузер, который его не шлёт, слежку не выключает (R195).
    const partial = localNetworks(fake(() => [{ type: 'host', address: '10.0.0.7' }], made));
    await vi.advanceTimersByTimeAsync(GATHER_MS - 1);
    expect(made.closed).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await partial).toBe('10.0.0.7');
    expect(made.closed).toBe(1);
    const empty = localNetworks(fake(() => [], made));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await empty).toBeNull();
    expect(made.closed).toBe(2);
  });

  it('неполный набор от оборванного сбора, увиденный один раз, — не смена сети: его отсеивает подтверждение', async () => {
    vi.useFakeTimers();
    const full = hosts('10.0.0.7', '192.168.1.5');
    const { watch, state } = watching(full);
    /** Проверка под фальшивыми таймерами: ждём сбор до конца, даже если он оборвётся по таймеру. */
    const ask = async (now: number) => {
      const answer = watch.changed(now);
      await vi.advanceTimersByTimeAsync(GATHER_MS);
      return answer;
    };
    let now = 0;
    expect(await ask(now)).toBe(false);
    // Сбор не успел: один адрес и без конца кандидатов.
    state.list = [{ type: 'host', address: '10.0.0.7' }];
    expect(await ask((now += NETWORK_CHECK_MS))).toBe(false);
    state.list = full;
    expect(await ask((now += NETWORK_CONFIRM_MS))).toBe(false);
    expect(await ask((now += NETWORK_CHECK_MS))).toBe(false);
  });

  it('новая сеть появилась — сказать один раз, на подтверждении; проверка не чаще раза в 10 с', async () => {
    const { watch, made, state } = watching(hosts('10.0.0.7'));
    expect(await watch.changed(0)).toBe(false);
    state.list = hosts('10.0.0.7', '192.168.1.5');
    expect(await watch.changed(NETWORK_CHECK_MS - 1)).toBe(false);
    expect(made.configs).toHaveLength(1);
    // Первое отличие — только кандидат: один замер ещё не смена сети.
    expect(await watch.changed(NETWORK_CHECK_MS)).toBe(false);
    expect(await watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS)).toBe(true);
    expect(await watch.changed(2 * NETWORK_CHECK_MS + NETWORK_CONFIRM_MS)).toBe(false);
    expect(made.configs).toHaveLength(4);
  });

  it('отпечаток изменился один раз и вернулся — это не смена сети', async () => {
    const before = hosts('10.0.0.7');
    const blip = hosts('10.0.0.7', '192.168.1.5');
    const { watch, state } = watching(before);
    const said: boolean[] = [];
    let now = 0;
    said.push(await watch.changed(now));
    state.list = blip;
    said.push(await watch.changed((now += NETWORK_CHECK_MS)));
    state.list = before;
    said.push(await watch.changed((now += NETWORK_CONFIRM_MS)));
    // Кандидат отброшен: тот же всплеск ещё раз — снова лишь кандидат, а не подтверждение прежнего.
    state.list = blip;
    said.push(await watch.changed((now += NETWORK_CHECK_MS)));
    state.list = before;
    said.push(await watch.changed((now += NETWORK_CONFIRM_MS)));
    expect(said).toEqual([false, false, false, false, false]);
  });

  it('после первого отличия следующая проверка — через NETWORK_CONFIRM_MS, а не через NETWORK_CHECK_MS', async () => {
    expect(NETWORK_CONFIRM_MS).toBe(2_000);
    expect(NETWORK_CONFIRM_MS).toBeLessThan(NETWORK_CHECK_MS);
    const { watch, made, state } = watching(hosts('10.0.0.7'));
    await watch.changed(0);
    state.list = hosts('192.168.1.5');
    expect(await watch.changed(NETWORK_CHECK_MS)).toBe(false);
    expect(made.configs).toHaveLength(2);
    expect(await watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS - 1)).toBe(false);
    expect(made.configs).toHaveLength(2);
    expect(await watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS)).toBe(true);
    expect(made.configs).toHaveLength(3);
    // Подтверждено — дальше снова обычный шаг.
    expect(await watch.changed(2 * NETWORK_CHECK_MS + NETWORK_CONFIRM_MS - 1)).toBe(false);
    expect(made.configs).toHaveLength(3);
  });

  it('третье значение вместо подтверждения — новый кандидат; подтверждается уже он', async () => {
    const { watch, state } = watching(hosts('10.0.0.7'));
    let now = 0;
    await watch.changed(now);
    state.list = hosts('10.0.0.7', '192.168.1.5');
    expect(await watch.changed((now += NETWORK_CHECK_MS))).toBe(false);
    state.list = hosts('10.0.0.7', '192.168.1.5', '172.16.0.2');
    expect(await watch.changed((now += NETWORK_CONFIRM_MS))).toBe(false);
    expect(await watch.changed((now += NETWORK_CONFIRM_MS))).toBe(true);
  });

  it('сбор не вышел — кандидат не подтверждён и не отброшен; следующая проверка — обычным шагом', async () => {
    const { watch, made, state } = watching(hosts('10.0.0.7'));
    let now = 0;
    await watch.changed(now);
    state.list = hosts('192.168.1.5');
    expect(await watch.changed((now += NETWORK_CHECK_MS))).toBe(false);
    state.broken = true;
    expect(await watch.changed((now += NETWORK_CONFIRM_MS))).toBe(false);
    state.broken = false;
    // Короткий шаг даётся только замеру, который завёл кандидата: сбой не ускоряет опрос.
    expect(await watch.changed(now + NETWORK_CONFIRM_MS)).toBe(false);
    expect(made.configs).toHaveLength(2);
    expect(await watch.changed((now += NETWORK_CHECK_MS))).toBe(true);
  });

  it('отличие только в адресах IPv6 при том же непустом наборе IPv4 — сети те же', async () => {
    const { watch, made, state } = watching(hosts('192.168.1.5', '2a02:6b8::1:aaaa', 'fe80::1c2d'));
    expect(await watch.changed(0)).toBe(false);
    // Временный адрес IPv6 сменился, link-local пропал — IPv4 прежний.
    state.list = hosts('192.168.1.5', '2a02:6b8::2:bbbb');
    expect(await watch.changed(NETWORK_CHECK_MS)).toBe(false);
    // Кандидата не завелось: подтверждающей проверки через NETWORK_CONFIRM_MS нет.
    expect(await watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS)).toBe(false);
    expect(made.configs).toHaveLength(2);
    expect(await watch.changed(2 * NETWORK_CHECK_MS)).toBe(false);
    // А новый адрес IPv4 (туннель VPN) рядом с IPv6 — смена: R195 работает как раньше.
    state.list = hosts('10.8.0.2', '192.168.1.5', '2a02:6b8::3:cccc');
    expect(await watch.changed(3 * NETWORK_CHECK_MS)).toBe(false);
    expect(await watch.changed(3 * NETWORK_CHECK_MS + NETWORK_CONFIRM_MS)).toBe(true);
  });

  it('IPv4 нет хотя бы с одной стороны — сравнение по полному набору: только IPv6, mDNS, пропавший IPv4', async () => {
    const confirmed = async (before: Candidate[], after: Candidate[]) => {
      const { watch, state } = watching(before);
      await watch.changed(0);
      state.list = after;
      return [
        await watch.changed(NETWORK_CHECK_MS),
        await watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS),
      ];
    };
    expect(await confirmed(hosts('2a02:6b8::1'), hosts('2a02:6b8::1', 'fd00::7'))).toEqual([false, true]);
    expect(await confirmed(hosts('a1b2.local'), hosts('c3d4.local', 'e5f6.local'))).toEqual([false, true]);
    expect(await confirmed(hosts('10.0.0.7', '2a02:6b8::1'), hosts('2a02:6b8::1'))).toEqual([false, true]);
    // Те же сети за новыми именами mDNS — не смена.
    expect(await confirmed(hosts('a1b2.local'), hosts('c3d4.local'))).toEqual([false, false]);
  });

  it('после сброса прежний отпечаток забыт: сравнивать не с чем', async () => {
    const made = { configs: [] as RTCConfiguration[], closed: 0 };
    let list: Candidate[] = [{ type: 'host', address: '10.0.0.7' }, null];
    const watch = new LocalNetworks(fake(() => list, made));
    await watch.changed(0);
    watch.reset();
    list = [{ type: 'host', address: '192.168.1.5' }, null];
    expect(await watch.changed(1)).toBe(false);
  });

  it('сброс забывает и кандидата: следующий такой же отпечаток — начало, а не подтверждение', async () => {
    const { watch, state } = watching(hosts('10.0.0.7'));
    await watch.changed(0);
    state.list = hosts('192.168.1.5');
    expect(await watch.changed(NETWORK_CHECK_MS)).toBe(false);
    watch.reset();
    expect(await watch.changed(NETWORK_CHECK_MS + 1)).toBe(false);
  });

  it('сброс посреди сбора: его результат — из сети до сброса и базой не становится (задача 7)', async () => {
    vi.useFakeTimers();
    const { watch, state } = watching(hosts('10.0.0.7'));
    const first = watch.changed(0);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await first).toBe(false);
    // Сбор начат в прежней сети и длится (браузер не говорит «кандидаты кончились»); тем временем связь
    // восстановлена уже в новой — сессия сбрасывает слежку.
    state.list = [{ type: 'host', address: '10.0.0.7' }];
    const stale = watch.changed(NETWORK_CHECK_MS);
    watch.reset();
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await stale).toBe(false);
    // Исходным становится первый замер после сброса — уже новая сеть, и это не смена.
    state.list = hosts('192.168.1.5');
    const base = watch.changed(NETWORK_CHECK_MS + GATHER_MS);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await base).toBe(false);
    const again = watch.changed(NETWORK_CHECK_MS + GATHER_MS + NETWORK_CONFIRM_MS);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await again).toBe(false);
    const later = watch.changed(2 * NETWORK_CHECK_MS + GATHER_MS);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await later).toBe(false);
  });

  /*
    Повод посмотреть раньше срока (`expedite`, 05.12.2026): `navigator.connection` сообщил об изменении. Это не
    свидетельство смены сети — событие приходит и на новую оценку скорости, — а причина не ждать 10 с.
  */
  it('есть повод — следующая проверка раньше срока, но не чаще NETWORK_CONFIRM_MS; смену по-прежнему решает подтверждение', async () => {
    const { watch, made, state } = watching(hosts('10.0.0.7'));
    expect(await watch.changed(0)).toBe(false);
    state.list = hosts('192.168.1.5');
    watch.expedite();
    expect(await watch.changed(NETWORK_CONFIRM_MS - 1)).toBe(false);
    expect(made.configs).toHaveLength(1);
    // Раньше срока, а всё равно только кандидат: один замер — не смена сети.
    expect(await watch.changed(NETWORK_CONFIRM_MS)).toBe(false);
    expect(made.configs).toHaveLength(2);
    expect(await watch.changed(2 * NETWORK_CONFIRM_MS)).toBe(true);
    // Дальше — обычным шагом.
    expect(await watch.changed(3 * NETWORK_CONFIRM_MS)).toBe(false);
    expect(made.configs).toHaveLength(3);
  });

  it('поводов много, сети те же — проверок не больше одной на NETWORK_CONFIRM_MS, и ни одна не говорит о смене', async () => {
    const { watch, made } = watching(hosts('10.0.0.7'));
    const said: boolean[] = [];
    for (let now = 0; now < 10 * NETWORK_CONFIRM_MS; now += NETWORK_CONFIRM_MS / 10) {
      watch.expedite();
      said.push(await watch.changed(now));
    }
    expect(said).not.toContain(true);
    expect(made.configs).toHaveLength(10);
  });

  it('без повода шаг прежний: раз в NETWORK_CHECK_MS', async () => {
    const { watch, made } = watching(hosts('10.0.0.7'));
    for (let now = 0; now < 3 * NETWORK_CHECK_MS; now += NETWORK_CONFIRM_MS) await watch.changed(now);
    expect(made.configs).toHaveLength(3);
  });

  it('сбор уже идёт — второй не начинается, даже если есть повод: два замера одного мига — не подтверждение', async () => {
    vi.useFakeTimers();
    const { watch, made, state } = watching(hosts('10.0.0.7'));
    const first = watch.changed(0);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await first).toBe(false);
    // Браузер не говорит «кандидаты кончились»: сбор длится все GATHER_MS.
    state.list = [{ type: 'host', address: '192.168.1.5' }];
    const slow = watch.changed(NETWORK_CHECK_MS);
    watch.expedite();
    const hurried = watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await hurried).toBe(false);
    expect(await slow).toBe(false);
    expect(made.configs).toHaveLength(2);
    // Подтверждает только следующий, отдельный замер.
    const confirm = watch.changed(NETWORK_CHECK_MS + NETWORK_CONFIRM_MS + GATHER_MS);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(await confirm).toBe(true);
    expect(made.configs).toHaveLength(3);
  });

  it('браузер не дал собрать — не повод', async () => {
    const watch = new LocalNetworks(() => {
      throw new Error('нет WebRTC');
    });
    expect(await watch.changed(0)).toBe(false);
    expect(await watch.changed(NETWORK_CHECK_MS)).toBe(false);
  });
});
