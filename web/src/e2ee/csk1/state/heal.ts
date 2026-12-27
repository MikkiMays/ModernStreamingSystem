import {
  DERIVE_MAX,
  FRESH_REQUEST,
  LIST_MAX,
  NEED_BATCH_MS,
  NEED_BUDGET_METRIC_MS,
  NEED_BURST,
  NEED_ENTRY_MS,
  NEED_KID_MS,
  NEED_RECONNECT_TRIES,
  NEED_REFILL_MS,
  NEED_RETRY_MS,
  NEED_SENDER_MS,
  OVERALL_MS,
  REJOIN_EVERY_MS,
  REJOIN_MAX,
  REJOIN_MS,
  TILE_MS,
  VIAS_MAX,
} from './constants';
import type { Context } from './machine';
import type { Effect, Member, Ms, Tile, View } from './types';

type Need = Extract<Effect, { type: 'post.need' }>;

/** Что не так с одним отправителем и когда его спросить. */
interface Patient {
  /** Когда вошёл в `Rcp`: от этого мига ждут опору. */
  since: Ms;
  /** Поводы (§9.3) — с мигом, когда запрос по поводу назревает. */
  reasons: Map<string, Ms>;
  /** Номера ключей, под которыми пришли кадры без ключа. */
  kids: Map<number, Ms>;
  /** Наибольшее поколение, названное отметкой `beat`. */
  ahead: number;
  /** Просьба по подсказке (§9.2): одна, без повторов. */
  once: boolean;
  /** Когда назрел следующий запрос; `null` — просить не о чем. */
  nextAt: Ms | null;
  /** Сколько повторов расписания пройдено. */
  step: number;
  askedAt: Ms;
  /** С какого мига нет работающего ключа; `null` — есть. */
  deafSince: Ms | null;
  /** Внутри и выдал мне ключ; из таких — есть ли живой ключ (§9.4, шаг 4). */
  based: boolean;
  alive: boolean;
  /** Внутри, и слышать его положено: выдал ключ или проверен ссылкой (шаг 5). */
  heard: boolean;
}

/**
 * Самолечение (§9.3, §9.4): у кого просить ключ, когда, и что показать человеку.
 *
 * Поводы не копятся событиями, а каждый раз выводятся заново из состояния приёма: повод, который исчез, не может
 * остаться висеть. Сбой — всегда у пары «я ← отправитель»; остальная встреча его не замечает.
 */
export class Heal {
  private readonly patients = new Map<Member, Patient>();
  private connected = false;
  /** Запросы после переподключения или пропуска: кого спросить, когда и сколько ещё раз. */
  private resync: { members: Set<Member>; at: Ms; left: number } | null = null;
  /** Запас сообщений: миг, до которого он исчерпан целиком (одно сообщение — `NEED_REFILL_MS`). */
  private spentUntil: Ms = -Infinity;
  private budgetMetricAt: Ms = -Infinity;
  /** С какого мига ни от кого нет живого ключа (шаг 4) и ни от кого нет работающего (шаг 5). */
  private deadSince: Ms | null = null;
  private deafSince: Ms | null = null;
  /** У кого переменилось то, от чего зависят поводы и плитки; `all` — у всех. */
  private readonly dirty = new Set<Member>();
  private all = false;

  constructor(private readonly ctx: Context) {}

  touch(member?: Member): void {
    if (member === undefined) this.all = true;
    else this.dirty.add(member);
  }

  onSocket(connected: boolean): void {
    this.touch();
    this.connected = connected;
    // Без сокета ни просьба, ни ключ не дойдут: сроки шагов 4 и 5 отсчитываются заново (§9.4). Иначе тревога «нет ключа»
    // встречала бы вернувшегося, хотя ключ уже в пути. Плитка своё говорит и без сокета: участника правда не слышно.
    this.deadSince = null;
    this.deafSince = null;
    if (connected) this.onGap();
    else this.resync = null;
  }

  /** События могли потеряться (§9.3): спросить всех, а не ждать, пока пропажа обнаружится. */
  onGap(): void {
    const { phase, wall, cards } = this.ctx;
    cards.readOnce();
    // До старта получателей нет, а после него об опоре спросит вход (§9.3, вторая строка таблицы).
    if (!this.connected || phase !== 'running') return;
    this.resync = { members: new Set(this.everyone()), at: wall, left: NEED_RECONNECT_TRIES };
  }

  /** Кадры под номером, для которого работающего ключа нет (§12). */
  onNoKey(member: Member, kid: number): void {
    const patient = this.patients.get(member);
    if (!patient || patient.kids.has(kid) || !this.wanting(member, kid)) return;
    patient.kids.set(kid, this.ctx.now + NEED_KID_MS);
    this.touch(member);
  }

  /** Отметка `beat` (§9.3). Она не проверена и даёт только повод спросить. */
  onAhead(member: Member, g: number): void {
    const patient = this.patients.get(member);
    if (!patient || g <= patient.ahead) return;
    patient.ahead = g;
    this.touch(member);
  }

  /** Запрос по подсказке: до меня не дошёл список поручителя (§9.2). */
  askOnce(member: Member): void {
    const patient = this.patients.get(member);
    if (!patient) return;
    patient.once = true;
    patient.nextAt = Math.min(patient.nextAt ?? Infinity, this.ctx.now);
  }

  /** После каждого события: какие поводы появились и исчезли, кто замолчал, что показать и когда проверить снова. */
  refresh(): void {
    if (!this.all && !this.dirty.size) return;
    const { grants, now } = this.ctx;
    for (const member of this.patients.keys()) if (!grants.has(member)) this.patients.delete(member);
    const members = this.all ? [...grants.members()] : [...this.dirty].filter((one) => grants.has(one));
    this.all = false;
    this.dirty.clear();
    for (const member of members) {
      let patient = this.patients.get(member);
      if (!patient) {
        patient = {
          since: now,
          reasons: new Map(),
          kids: new Map(),
          ahead: 0,
          once: false,
          nextAt: null,
          step: 0,
          askedAt: -Infinity,
          deafSince: now,
          based: false,
          alive: false,
          heard: false,
        };
        this.patients.set(member, patient);
      }
      this.examine(member, patient);
    }
    this.climb();
  }

  /** Конец `feed`: выпустить запрос, если назрел. Одно сообщение на `feed`. */
  flush(): void {
    const { timers, wall } = this.ctx;
    timers.clear('need');
    if (!this.connected) return;
    let at = this.nextAsk();
    if (at === null) return;
    if (at <= wall) {
      const roomAt = this.spentUntil - (NEED_BURST - 1) * NEED_REFILL_MS;
      if (roomAt > wall) {
        this.starved();
        return timers.set('need', roomAt);
      }
      this.ask();
      at = this.nextAsk();
    }
    if (at !== null) timers.set('need', at);
  }

  /**
   * Срок шага 4: условие продержалось — вернуться новой строкой (§9.4). У новой строки состояние начинается с нуля,
   * поэтому эта машина здесь и кончается; `rejoin` — первым, чтобы возврат отличался от конца.
   */
  rejoin(): void {
    this.ctx.emit({ type: 'rejoin' });
    this.ctx.end();
  }

  tile(member: Member): Tile {
    const { roster, cards, receiver, now } = this.ctx;
    if (roster.gone(member)) return 'reconnect';
    const patient = this.patients.get(member);
    if (!patient || this.awaiting) return 'waiting';
    if (patient.deafSince === null || now - patient.deafSince < TILE_MS) return 'ok';
    return receiver.hasBase(member) || cards.get(member)?.linked ? 'no-key' : 'waiting';
  }

  get overall(): View['overall'] {
    if (this.awaiting) return 'waiting';
    const deaf = this.deafSince !== null && this.ctx.now - this.deafSince >= OVERALL_MS;
    return this.connected && deaf ? 'no-key' : 'ok';
  }

  debug(): unknown {
    const kids = [...this.patients.values()].reduce((sum, { kids }) => sum + kids.size, 0);
    return {
      patients: this.patients.size,
      kids,
      resync: this.resync && { at: this.resync.at, left: this.resync.left },
      deadSince: this.deadSince,
      deafSince: this.deafSince,
    };
  }

  /** Устройство без ссылки, не принявшее ещё ни одной опоры, ждёт допуска, а не чинится (§9.4). */
  private get awaiting(): boolean {
    return !this.ctx.config.hasLink && !this.ctx.receiver.everBased;
  }

  /** Кого спрашивать после пропуска: получателей, а пока опор нет и ссылки нет — всех, кто внутри. */
  private everyone(): Member[] {
    const { roster, grants } = this.ctx;
    if (!this.awaiting) return grants.list();
    return roster.insiders.filter((member) => !roster.gone(member)).slice(0, LIST_MAX);
  }

  private examine(member: Member, patient: Patient): void {
    const { receiver, roster, cards, now } = this.ctx;
    const inside = roster.inside(member);
    patient.deafSince = receiver.works(member) ? null : (patient.deafSince ?? now);
    patient.based = inside && receiver.hasBase(member);
    patient.alive = patient.based && receiver.alive(member);
    patient.heard = patient.based || (inside && cards.get(member)?.linked === true);

    const reasons = new Map<string, Ms>();
    if (!receiver.hasBase(member)) reasons.set('base', patient.since + NEED_ENTRY_MS);
    for (const trouble of receiver.troubles(member)) reasons.set(trouble, now);
    if (patient.ahead > receiver.accepted(member)) reasons.set('ahead', now);
    for (const [kid, at] of patient.kids) {
      if (this.wanting(member, kid)) reasons.set(`kid:${kid}`, at);
      else patient.kids.delete(kid);
    }
    // Новый повод начинает расписание сначала: ждать остатка чужих десяти секунд ему незачем.
    for (const [reason, at] of reasons) {
      if (patient.reasons.has(reason)) continue;
      patient.step = 0;
      patient.nextAt = Math.min(patient.nextAt ?? Infinity, at);
    }
    patient.reasons = reasons;
    if (!reasons.size && !patient.once) patient.nextAt = null;
  }

  /**
   * Ключ с этим номером есть смысл просить (§9.3): работающего нет, и номер — не прежнего поколения. Номер в кадре —
   * младший байт поколения, поэтому «не прежнего» значит «до 64 вперёд от последнего принятого тела»: дальше секрет и
   * не выводится. Прошлого отправитель не выдаёт, и повод, который ничем не кончится, лишь занимал бы место в пределах
   * ядра, нужное новому поколению.
   */
  private wanting(member: Member, kid: number): boolean {
    const { receiver } = this.ctx;
    const accepted = receiver.accepted(member);
    const ahead = (((kid - accepted) % 256) + 256) % 256;
    return (!accepted || ahead <= DERIVE_MAX) && !receiver.works(member, kid);
  }

  /** Общий сбой (§9.4, шаги 4 и 5) и ближайшая перемена плиток — по тому, что уже выяснено о каждом. */
  private climb(): void {
    const { timers, config, now } = this.ctx;
    const patients = [...this.patients.values()];
    const some = (of: (patient: Patient) => boolean) => patients.some(of);
    const dead = this.connected && !this.awaiting && some((one) => one.based) && !some((one) => one.alive);
    const deaf =
      !this.awaiting && some((one) => one.heard) && !some((one) => one.heard && one.deafSince === null);
    this.deadSince = dead ? (this.deadSince ?? now) : null;
    this.deafSince = deaf ? (this.deafSince ?? now) : null;

    const { count, lastAt } = config.rejoins;
    if (this.deadSince !== null && count < REJOIN_MAX)
      set('rejoin', Math.max(this.deadSince + REJOIN_MS, (lastAt ?? -Infinity) + REJOIN_EVERY_MS));
    else timers.clear('rejoin');

    const next = [
      ...patients.map(({ deafSince }) => deafSince !== null && deafSince + TILE_MS),
      this.deafSince !== null && this.deafSince + OVERALL_MS,
    ];
    const coming = next.filter((at): at is Ms => at !== false && at > now);
    if (coming.length) set('tile', Math.min(...coming));
    else timers.clear('tile');

    function set(key: string, at: Ms): void {
      if (timers.at(key) !== at) timers.set(key, at);
    }
  }

  /** Когда назрел запрос этого отправителя; чаще раза в секунду его не спрашивают. */
  private ripeAt({ nextAt, askedAt }: Patient): Ms | null {
    return nextAt === null ? null : Math.max(nextAt, askedAt + NEED_SENDER_MS);
  }

  /** Ближайшее сообщение: назревшие ждут попутчиков 250 мс, запрос после переподключения не ждёт никого. */
  private nextAsk(): Ms | null {
    let at = this.resync?.at ?? Infinity;
    for (const patient of this.patients.values()) {
      at = Math.min(at, (this.ripeAt(patient) ?? Infinity) + NEED_BATCH_MS);
    }
    return at === Infinity ? null : at;
  }

  private ask(): void {
    const { wall, receiver } = this.ctx;
    const members = new Set<Member>();
    for (const [member, patient] of this.patients) {
      const at = this.ripeAt(patient);
      if (at !== null && at <= wall) members.add(member);
    }
    if (this.resync && this.resync.at <= wall) {
      for (const member of [...this.resync.members, ...this.everyone()]) {
        if (this.askable(member)) members.add(member);
      }
      const { left } = this.resync;
      const pause = NEED_RETRY_MS[NEED_RECONNECT_TRIES - left]!;
      this.resync = left > 1 ? { ...this.resync, at: wall + pause, left: left - 1 } : null;
    }
    if (!members.size) return;

    const asks = [...members]
      .sort()
      .slice(0, LIST_MAX)
      .map((member) => this.entry(member));
    const vias = asks.every(({ member }) => receiver.hasBase(member)) ? [] : this.vias();
    this.ctx.emit({ type: 'post.need', asks, vias });
    this.spentUntil = Math.max(this.spentUntil, wall) + NEED_REFILL_MS;
    for (const { member } of asks) {
      const patient = this.patients.get(member);
      if (!patient) continue;
      patient.askedAt = wall;
      patient.once = false;
      if (patient.nextAt === null || patient.nextAt > wall) continue;
      // Повтор — от мига, когда запрос назрел: сборка в 250 мс расписания не растягивает.
      const from = Math.max(patient.nextAt, wall - NEED_BATCH_MS);
      const pause = NEED_RETRY_MS[Math.min(patient.step++, NEED_RETRY_MS.length - 1)]!;
      patient.nextAt = patient.reasons.size ? from + pause : null;
    }
  }

  /** Спрошенного меньше секунды назад не спрашивают и после переподключения: у него ещё две попытки. */
  private askable(member: Member): boolean {
    const { grants, wall } = this.ctx;
    const patient = this.patients.get(member);
    if (patient) return patient.askedAt + NEED_SENDER_MS <= wall;
    return !grants.has(member) && this.awaiting && this.ctx.roster.inside(member);
  }

  private entry(member: Member): Need['asks'][number] {
    const { receiver } = this.ctx;
    const haveKey = receiver.isExhausted(member) ? FRESH_REQUEST : receiver.newest(member);
    return { member, haveList: receiver.accepted(member), haveKey };
  }

  /** Подсказки тому, кто мне ещё не выдавал: кто меня числит (§9.1). Проверенные ссылкой — первыми. */
  private vias(): Need['vias'] {
    const { grants, receiver, cards, config } = this.ctx;
    const linked = (member: Member) => (cards.get(member)?.linked ? 0 : 1);
    return grants
      .list()
      .filter((member) => receiver.listOf(member).includes(config.hid))
      .sort((a, b) => linked(a) - linked(b) || (a < b ? -1 : 1))
      .slice(0, VIAS_MAX)
      .sort()
      .map((member) => ({ member, g: receiver.accepted(member) }));
  }

  private starved(): void {
    const { wall } = this.ctx;
    if (wall - this.budgetMetricAt < NEED_BUDGET_METRIC_MS) return;
    this.budgetMetricAt = wall;
    this.ctx.metric('need_budget');
  }
}
