import { unverifiedCardIds } from '../..';
import {
  type Config,
  ContractChecker,
  type Effect,
  type Input,
  type Member,
  type Ms,
  type View,
} from '../../state';
import { toHex } from '../hex';
import { ShellSession } from '../session';
import { FakeClock, FakeEnv, type Locks } from '../testing';
import { Core, type CoreTransport } from './core';
import { FrameMedia } from './frames';

export const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const LINK = Uint8Array.from({ length: 16 }, (_, i) => 0x40 + i);

export interface MeetingOptions {
  seed?: number;
  latencyMs?: Ms;
  /** Раз в столько каждый внутри говорит один кадр; `null` — кадры шлёт только сам тест. */
  frameMs?: Ms | null;
}

interface Fed {
  input: Input;
  effects: Effect[];
  view: View;
}

/** Участник: сеанс оболочки со своими портами и сторожем обязательств модуля. */
export class Participant {
  readonly session: ShellSession;
  readonly media: FrameMedia;
  readonly env: FakeEnv;
  readonly start: ReturnType<ShellSession['start']>;
  /** Чем кончился сеанс. */
  readonly ends: string[] = [];
  readonly violations: string[] = [];
  /** Последние сроки ключей приёма, которые назвал модуль. */
  readonly times = new Map<string, { silentAt: Ms | null; dropAt: Ms | null }>();
  /** Каждый вход: вид и, у `key`, судьба пакета. */
  readonly inputs: string[] = [];
  private checker: ContractChecker | null = null;
  private readonly early: Fed[] = [];

  constructor(
    readonly member: Member,
    readonly name: string,
    readonly transport: CoreTransport,
    clock: FakeClock,
    seed: number,
    readonly linked: boolean,
    locks: Locks,
  ) {
    this.env = new FakeEnv(seed, clock, locks);
    this.media = new FrameMedia(clock);
    this.session = new ShellSession({
      room: ROOM,
      member,
      name,
      avatar: null,
      link: linked ? { k: LINK.slice(), gen: 0 } : null,
      rejoins: { count: 0, lastAt: null },
      transport,
      media: this.media,
      env: this.env,
      onEnd: (why) => this.ends.push(why),
      onRejoin: () => this.ends.push('rejoin'),
      onFeed: (input, effects, view) => this.watch({ input, effects: [...effects], view }),
    });
    clock.watch(this.session);
    clock.watch(this.media);
    this.start = this.session.start();
  }

  /** Сеанс жив, и действует ключ отправки. */
  get speaking(): boolean {
    return this.ends.length === 0 && this.media.publishing;
  }

  /** Наблюдатель сеанса: каждый `feed` проходит через проверку договора модуля. */
  watch(fed: Fed): void {
    const { input, effects } = fed;
    this.inputs.push(input.type === 'key' ? `key ${input.box}` : input.type);
    for (const effect of effects)
      if (effect.type === 'receive.set')
        this.times.set(`${effect.from} ${effect.g}`, { silentAt: effect.silentAt, dropAt: effect.dropAt });
    if (this.checker) this.check(this.checker, fed);
    else this.early.push(fed);
  }

  /** Сторожу нужна своя карточка сеанса, а видна она тесту не раньше, чем ушла ядру. */
  async arm(): Promise<void> {
    const card = this.transport.posted.find(({ kind }) => kind === 'card');
    if (this.checker || !card) return;
    const ids = (await unverifiedCardIds(new Uint8Array(card.data)))!;
    const config: Config = {
      me: this.member,
      hid: toHex(ids.hid),
      helloId: toHex(ids.helloId),
      hasLink: this.linked,
      rejoins: { count: 0, lastAt: null },
    };
    const checker = new ContractChecker(config);
    for (const fed of this.early.splice(0)) this.check(checker, fed);
    this.checker = checker;
  }

  private check(checker: ContractChecker, { input, effects, view }: Fed): void {
    for (const { rule, detail } of checker.step(input, effects, view))
      this.violations.push(`${this.name}: ${rule} ${detail}`);
  }
}

/**
 * Только для тестов: встреча в памяти — настоящие сеансы, WebCrypto, модуль состояния и шифратор кадров; ядро и часы
 * подставные.
 */
export class Meeting {
  readonly clock = new FakeClock();
  readonly core: Core;
  readonly participants: Participant[] = [];
  private readonly frameMs: Ms | null;
  private readonly seed: number;
  private state: number;
  private pumping = false;

  constructor({ seed = 1, latencyMs = 60, frameMs = 250 }: MeetingOptions = {}) {
    [this.seed, this.state, this.frameMs] = [seed, seed * 7919, frameMs];
    this.core = new Core(this.clock, () => this.random(), latencyMs);
  }

  /** mulberry32 от зерна встречи. */
  random(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }

  below(limit: number): number {
    return Math.floor(this.random() * limit);
  }

  /** Вошёл новый участник — или, с `member`, новая загрузка страницы прежней строки. */
  join(options: { linked?: boolean; member?: Member; locks?: Locks; name?: string } = {}): Participant {
    const number = this.participants.length + 1;
    const member = options.member ?? `${String(number).padStart(8, '0')}-0000-4000-8000-000000000000`;
    const transport = this.core.transport(member);
    if (!this.core.rows.has(member)) this.core.enter(member);
    const participant = new Participant(
      member,
      options.name ?? `P${number}`,
      transport,
      this.clock,
      this.seed * 1000 + number,
      options.linked ?? true,
      options.locks ?? new Set(),
    );
    this.participants.push(participant);
    transport.connect();
    this.pump();
    return participant;
  }

  /** Ушёл сам: страница закрыла сеанс, ядро убрало строку. */
  leave(participant: Participant): void {
    participant.session.stop();
    this.core.transport(participant.member);
    this.core.remove(participant.member, false);
  }

  inside(): Participant[] {
    return this.participants.filter(({ ends, member }) => !ends.length && this.core.rows.get(member)?.inside);
  }

  async run(ms: Ms): Promise<void> {
    for (let left = ms; left > 0; left -= 1000) {
      await this.clock.advance(Math.min(left, 1000));
      for (const participant of this.participants) await participant.arm();
    }
  }

  /** Кадр, запечатанный сейчас, открывается у получателя. */
  async hears(receiver: Participant, sender: Participant): Promise<boolean> {
    const wire = await sender.media.seal();
    return wire !== null && receiver.media.open(sender.member, wire);
  }

  /** Пары «получатель не слышит отправителя». */
  async deaf(among: readonly Participant[] = this.inside()): Promise<string[]> {
    const pairs: string[] = [];
    for (const sender of among) {
      const wire = await sender.media.seal();
      for (const receiver of among) {
        if (receiver === sender) continue;
        if (!wire || !(await receiver.media.open(sender.member, wire)))
          pairs.push(`${receiver.name} <- ${sender.name}`);
      }
    }
    return pairs;
  }

  /** Всё, чего в честной встрече не бывает. */
  faults(): string[] {
    return this.participants.flatMap(({ violations, media, session, ends, name }) => [
      ...violations,
      ...media.failures.map((it) => `${name}: ${it}`),
      ...['fault', 'action_error', 'prepare_error', 'lane_error', 'end_error', 'observer_error', 'chat_error']
        .filter((metric) => session.metrics()[metric])
        .map((metric) => `${name}: ${metric}`),
      ...(ends.includes('failed') ? [`${name}: failed`] : []),
    ]);
  }

  /** Медиасервер: кадр каждого говорящего — всем, кто внутри, мимо сокета ядра. */
  private pump(): void {
    if (this.pumping || this.frameMs === null) return;
    this.pumping = true;
    const beat = () => {
      this.clock.timer(this.clock.now + this.frameMs!, beat);
      for (const sender of this.inside()) if (sender.speaking) void this.relay(sender);
    };
    beat();
  }

  private async relay(sender: Participant): Promise<void> {
    const wire = await sender.media.seal();
    if (!wire) return;
    this.clock.timer(this.clock.now + 20 + this.below(80), () => {
      for (const receiver of this.inside())
        if (receiver !== sender) void receiver.media.open(sender.member, wire);
    });
  }
}
