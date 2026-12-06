/**
 * Не появилась ли у устройства другая сеть — для Safari, который об этом не сообщает.
 *
 * ЗАЧЕМ (27.10.2026). iPhone на мобильном интернете, включили Wi-Fi в «Пункте управления» — страница
 * не уходила в фон, `navigator.connection` в Safari нет, и сторож пути (`path-retry.ts`) узнал бы о
 * новой сети только на следующей плановой попытке, через минуты, или никогда. Сам iPhone при этом
 * держит звонок на сотовой сети, пока она жива.
 *
 * Как: пустое соединение без STUN/TURN собирает только свои адреса (кандидаты host) — это перебор
 * своих сетевых интерфейсов, в сеть не уходит ни пакета. Отпечаток — набор адресов; спрятанные за
 * mDNS (`….local`, новое имя на каждое соединение) сравниваются по числу. С R195 спрашивается всю встречу,
 * раз в 10 с: VPN, включённый посреди разговора, браузер событием не выдаёт, а новый адрес — выдаёт.
 *
 * ЧТО ИЗМЕНИЛОСЬ (05.12.2026). Отпечаток менялся и без смены сети, а любое отличие сразу закрывало живой
 * сигнальный сокет (`session.ts`, `watchNetworks`): в тихой комнате человек видел «Восстанавливаем связь» с
 * отсчётом, хотя ничего не ломалось. Опрос остался (R195), правил стало два:
 *
 * - одно отличие — только кандидат (`pending`): проверка повторяется через 2 с, и сменой считается
 *   отпечаток, который повторился. Вернулся прежний — кандидат отброшен; пришёл третий — кандидат уже он;
 *   сбор не вышел — кандидат ждёт следующей проверки обычным шагом. Так отсеивается и неполный набор от
 *   сбора, оборванного таймером: сам такой сбор по-прежнему отдаёт то, что успело прийти, — иначе браузер,
 *   который не говорит «кандидаты кончились», остался бы без слежки вовсе;
 * - временные адреса IPv6 меняются сами, раз в часы: если IPv4 есть и до, и после, сравниваются только они.
 *   VPN по-прежнему виден — туннель добавляет свой адрес IPv4. Без IPv4 хотя бы с одной стороны (сеть
 *   только IPv6, адреса за mDNS, IPv4 пропал) сравнение, как раньше, по полному набору.
 *
 * И подтверждённая смена больше не рвёт живой путь: resume просится, только если путь не жив — не идут ни
 * байты RTP, ни STUN выбранной пары (`session.ts`, `pathAlive`). Смена помнится 10 с: умер путь за это
 * время — resume, прожил — ничего (`watchNetworks`).
 *
 * В тот же день, после ревью: `navigator.connection` — повод посмотреть раньше срока (`expedite`), а не
 * свидетельство. Его событие `change` Chromium шлёт и на новую оценку скорости и задержки, а сессия по
 * каждому просила resume — сама рвала себе сигнал. Теперь событие только приближает проверку отпечатка, и
 * смену, как и прежде, называет подтверждённый отпечаток. И после восстановления связи отпечаток берётся
 * заново (`reset`, сессия зовёт его по `connected`): прежний, из сети до обрыва, «подтверждал» смену уже на
 * новом пути — второй resume сразу после восстановления.
 */

/** Раз в 10 с, всю встречу (R195, §6.3): ни пакета в сеть, а VPN без события виден по новому адресу. */
export const NETWORK_CHECK_MS = 10_000;
/** Через сколько перепроверить отпечаток, который отличился: один замер — ещё не смена сети. */
export const NETWORK_CONFIRM_MS = 2_000;
/** Сколько ждать конца кандидатов; не дождались — отпечаток из того, что успело прийти. */
export const GATHER_MS = 2000;

type Create = (config: RTCConfiguration) => RTCPeerConnection;
const native: Create = (config) => new RTCPeerConnection(config);

/** Отпечаток своих сетей; `null` — собрать не вышло. */
export async function localNetworks(create: Create = native): Promise<string | null> {
  let pc: RTCPeerConnection | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    pc = create({ iceServers: [] });
    const addresses = new Set<string>();
    const gathered = new Promise<void>((resolve) => {
      pc!.onicecandidate = ({ candidate }) => {
        if (!candidate) return resolve();
        if (candidate.type === 'host' && candidate.address) addresses.add(candidate.address);
      };
      timer = setTimeout(resolve, GATHER_MS);
    });
    pc.createDataChannel('local-networks');
    await pc.setLocalDescription(await pc.createOffer());
    await gathered;
    const named = [...addresses].filter((address) => !address.endsWith('.local')).sort();
    if (named.length) return named.join(' ');
    return addresses.size ? `mdns×${addresses.size}` : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    pc?.close();
  }
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const ipv4 = (fingerprint: string) =>
  fingerprint
    .split(' ')
    .filter((address) => IPV4.test(address))
    .join(' ');

/** Те же ли это сети: по IPv4, если они есть в обоих отпечатках, иначе — по полному набору. */
function sameNetworks(before: string, after: string) {
  const [a, b] = [ipv4(before), ipv4(after)];
  return a && b ? a === b : before === after;
}

export class LocalNetworks {
  /** Отпечаток, с которым сравниваем: первый собранный или последний подтверждённый. */
  private last: string | null = null;
  /** Отпечаток, который отличился один раз и ждёт подтверждения следующей проверкой. */
  private pending: string | null = null;
  private nextAt = 0;
  /** Когда начат последний сбор: чаще {@link NETWORK_CONFIRM_MS} не смотрим и по поводу (`expedite`). */
  private checkedAt = -Infinity;
  /** Сбор идёт: второй рядом не начинается — два замера одного мига сошли бы за подтверждение. */
  private gathering = false;
  /**
   * Номер эпохи слежки: растёт со сбросом (`reset`). Сбор, начатый до сброса, мерил сеть до восстановления —
   * его результат не становится ни исходным отпечатком, ни кандидатом (задача 7, повторная проверка).
   */
  private epoch = 0;

  constructor(private create: Create = native) {}

  /** @returns `true` — появилась или пропала сеть, и следующая проверка это подтвердила. */
  async changed(now: number): Promise<boolean> {
    if (this.gathering || now < this.nextAt) return false;
    this.nextAt = now + NETWORK_CHECK_MS;
    this.checkedAt = now;
    this.gathering = true;
    const epoch = this.epoch;
    let current: string | null;
    try {
      current = await localNetworks(this.create);
    } finally {
      this.gathering = false;
    }
    // Пока собирали, слежку сбросили: замер — из прежней сети, исходным станет следующий.
    if (epoch !== this.epoch) return false;
    // Собрать не вышло: кандидат не подтверждён и не отброшен.
    if (current === null) return false;
    if (this.last === null || sameNetworks(this.last, current)) {
      this.last = current;
      this.pending = null;
      return false;
    }
    if (this.pending !== null && sameNetworks(this.pending, current)) {
      this.last = current;
      this.pending = null;
      return true;
    }
    this.pending = current;
    this.nextAt = now + NETWORK_CONFIRM_MS;
    return false;
  }

  /**
   * Есть повод посмотреть раньше срока — браузер сказал, что с сетью что-то изменилось. Следующая проверка
   * пройдёт сразу, но не чаще {@link NETWORK_CONFIRM_MS} после прошлой: поводы идут пачками, а чаще, чем
   * слежка сама перепроверяет кандидата, смотреть незачем. Смену этим не назвать — её называет `changed`.
   */
  expedite() {
    this.nextAt = Math.min(this.nextAt, this.checkedAt + NETWORK_CONFIRM_MS);
  }

  /** Путь снова хороший: следующая слежка начнёт с нового отпечатка. */
  reset() {
    this.epoch++;
    this.last = null;
    this.pending = null;
    this.nextAt = 0;
  }
}
