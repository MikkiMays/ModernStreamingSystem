import type { EncryptionState } from '../../core/meeting-encryption';
import type { Store } from '../../core/store';
import type { Session } from '../csk1/shell';
import type { Member, SnapshotRow } from '../csk1/state';

/** Что связка знает и умеет сама; остальное приходит по ходу встречи. */
type Own = Pick<EncryptionState, 'hasLink' | 'approve' | 'rejoin'>;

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

  constructor(
    private readonly store: Store<EncryptionState | null>,
    private readonly me: Member,
    { hasLink, approve, rejoin }: Own,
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
  }

  private show(): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const view = this.session?.view() ?? null;
    const { phase } = this.state;
    const going = phase === 'starting' || phase === 'running';
    // Модуль остановился, а связка о конце ещё не слышала: «идёт» с видом остановившегося интерфейс не увидит никогда.
    if (going && (view?.phase === 'ended' || view?.phase === 'failed'))
      this.state = { ...this.state, phase: view.phase };
    this.store.set({ ...this.state, view });
  }
}
