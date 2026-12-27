import type { EncryptionState } from '../../core/meeting-encryption';
import type { Store } from '../../core/store';
import type { Session } from '../csk1/shell';
import type { Env } from '../csk1/shell/ports';
import { LEAVE_MS, MEMORY_MAX, type Member, type Ms, type SnapshotRow } from '../csk1/state';

/** Что связка знает и умеет сама; остальное приходит по ходу встречи. */
type Own = Pick<EncryptionState, 'hasLink' | 'approve' | 'rejoin'>;

/**
 * Сколько после ухода участника чужой ключ, в котором он ещё числится, — опоздание отправителя, а не повод для тревоги
 * (Р-199). Предел обязателен: назвать ушедшим того, кто остался и слушает, может и сервер.
 */
const RECENT_MS: Ms = 60_000;

/** Строка, которую устройство видело внутри: имя из её карточки и миг, с которого её там нет. */
interface Seen {
  name: string | null;
  left: Ms | null;
}

/**
 * Хранилище встречи, из которого интерфейс узнаёт о шифровании: вид модуля ключей, ход связки, имена из закреплённых
 * карточек. Само ничего не решает и о доверии не судит — складывает сказанное другими.
 *
 * Сеанс ключей меняет вид пачками, поэтому интерфейс видит не каждое его слово, а не больше одного обновления за оборот
 * очереди событий. Ход связки ({@link phase}) виден сразу: за ним — конец встречи или возврат, и ждать оборота нечего.
 */
export class Shown {
  /** Сеанс ключей, когда он создан. */
  session: Pick<Session, 'view' | 'peer'> | null = null;
  private state: Omit<EncryptionState, 'view'>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Кого устройство видело внутри. Записи не забываются: иначе повторный «уход» начал бы минуту заново. */
  private readonly seen = new Map<Member, Seen>();
  /** Конец ближайшей из идущих минут. */
  private cancelRecent: (() => void) | null = null;

  constructor(
    private readonly store: Store<EncryptionState | null>,
    private readonly me: Member,
    { hasLink, approve, rejoin }: Own,
    private readonly env: Pick<Env, 'now' | 'timer'>,
  ) {
    this.state = {
      ...{ phase: 'starting', failure: null, hasLink, telegram: false, elders: new Set() },
      ...{ approve, rejoin },
      peer: (id) => {
        const card = this.session?.peer(id);
        return card ? { name: card.name, linked: card.linked } : null;
      },
    };
    this.show();
  }

  /** Ход связки. */
  phase(phase: EncryptionState['phase'], failure: EncryptionState['failure'] = null): void {
    if (this.closed) return;
    this.state = { ...this.state, phase, failure };
    this.show();
  }

  /** Снимок встречи глазами транспорта: из него — встреча ли это беседы и кто был внутри раньше меня. */
  heard(rows: readonly SnapshotRow[], telegram: boolean): void {
    const { elders, telegram: known } = this.state;
    const inside = rows.filter((row) => row.inside).map(({ member }) => member);
    this.watch(new Set(inside));
    // Свой номер среди старших и значит, что они уже названы: первый снимок, где я внутри, был.
    const arrived = !elders.has(this.me) && inside.includes(this.me);
    if (!arrived && telegram === known) return;
    this.state = { ...this.state, telegram, elders: arrived ? new Set(inside) : elders };
    this.changed();
  }

  /** Вид сеанса ключей изменился. */
  changed(): void {
    if (this.closed) return;
    this.timer ??= setTimeout(() => this.show());
  }

  /** Связка кончила. Отказ и возврат сказали о конце сами. */
  close(): void {
    const { phase } = this.state;
    if (phase === 'failed' || phase === 'rejoining') this.show();
    else this.phase('ended');
    this.closed = true;
    this.cancelRecent?.();
  }

  private show(): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.meet();
    const view = this.withRecent(this.session?.view() ?? null);
    const { phase } = this.state;
    const going = phase === 'starting' || phase === 'running';
    // Модуль остановился, а связка о конце ещё не слышала: «идёт» с видом остановившегося интерфейс не увидит никогда.
    if (going && (view?.phase === 'ended' || view?.phase === 'failed'))
      this.state = { ...this.state, phase: view.phase };
    this.store.set({ ...this.state, view });
  }

  // --- минута после ухода ------------------------------------------------------------------------------------------

  /** Кто есть и кого не стало. Пропавший меньше чем на секунду не уходил — так же судит и модуль. */
  private watch(inside: ReadonlySet<Member>): void {
    if (this.closed) return;
    const now = this.env.now();
    // Имя — раньше ухода: карточку ушедшего модуль забывает.
    this.meet();
    for (const [member, seen] of this.seen) {
      if (!inside.has(member)) seen.left ??= now;
      else if (seen.left !== null && now - seen.left < LEAVE_MS) seen.left = null;
    }
    for (const member of inside)
      if (member !== this.me && !this.seen.has(member) && this.seen.size < MEMORY_MAX)
        this.seen.set(member, { name: null, left: null });
  }

  /** Запомнить имена пришедших карточек. */
  private meet(): void {
    for (const [member, seen] of this.seen) seen.name ??= this.session?.peer(member)?.name ?? null;
  }

  /**
   * Пометить предупреждения о тех, кто вышел только что. Модуль называет получателя именем из карточки, без номера
   * строки, поэтому все ушедшие, о ком он мог сказать, обязаны были уйти меньше минуты назад — и тёзки, и не назвавшиеся.
   */
  private withRecent(view: EncryptionState['view']): EncryptionState['view'] {
    this.cancelRecent?.();
    this.cancelRecent = null;
    if (!view?.warnings.length || this.seen.size >= MEMORY_MAX) return view;
    const now = this.env.now();
    const gone = [...this.seen.values()].flatMap(({ name, left }) => (left === null ? [] : [{ name, left }]));
    let end = Infinity;
    const warnings = view.warnings.map((warning) => {
      const { name, reason } = warning;
      if (reason !== 'departed' || name === null || !gone.some((one) => one.name === name)) return warning;
      const first = Math.min(
        ...gone.filter((one) => one.name === name || one.name === null).map((one) => one.left),
      );
      if (now >= first + RECENT_MS) return warning;
      end = Math.min(end, first + RECENT_MS);
      return { ...warning, recent: true as const };
    });
    if (end < Infinity) this.cancelRecent = this.env.timer(end, () => this.show());
    return { ...view, warnings };
  }
}
