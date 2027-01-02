import type { KeysLate, Unsent } from '../../core/chat-view';
import { failureText } from '../../core/failure';
import type { Meeting } from '../../core/meeting';
import { Store } from '../../core/store';
import type { Uploader } from '../../core/uploader';
import { unadmitted } from './view';

type Talk = Pick<Meeting, 'draft' | 'attached' | 'unsent' | 'encryption' | 'say' | 'unsay'> & {
  uploader: Pick<Uploader, 'send'>;
};

/**
 * Моё сообщение в пути — и файлы к нему. Живёт у встречи, а не у панели: смены ключей ждут до полминуты, и панель за это время закроют и
 * откроют снова. Помнила бы это она — второе нажатие отправило бы тот же текст ещё раз, а отказа никто бы не увидел.
 */
export class Outgoing {
  readonly sending = new Store(false);
  /** Что не вышло. Держится, пока не отправят снова — или пока не окажется, что сообщение всё же принято. */
  readonly error: Store<Unsent>;
  private stopped = false;

  constructor(private readonly meeting: Talk) {
    this.error = meeting.unsent;
  }

  /** Отправить вложения, а следом набранное; `true` — ядро приняло всё. Не принятое остаётся в поле и над ним. */
  async send(): Promise<boolean> {
    const { draft, attached } = this.meeting;
    const text = draft.get();
    if ((!text.trim() && !attached.get().length) || this.sending.get()) return false;
    this.stopped = false;
    this.sending.set(true);
    this.error.set('');
    try {
      if (attached.get().length && !(await this.files())) return false;
      if (!text.trim()) return true;
      await this.meeting.say(text);
      // Пока ждали, могли дописать — стирается только отправленное.
      if (draft.get() === text) draft.set('');
      return true;
    } catch (error) {
      // Ждать перестал сам человек: говорить ему об этом нечего.
      if (!this.stopped || (error as { name?: unknown } | null)?.name !== 'AbortError')
        this.error.set(this.why(error));
      return false;
    } finally {
      this.sending.set(false);
    }
  }

  /**
   * Вложения — по одному: загрузчик везёт один файл за раз. Не дошёл очередной — о нём говорит полоса загрузки, а за
   * кого загрузчик не взялся, снова ждут над полем.
   */
  private async files(): Promise<boolean> {
    const { attached, uploader } = this.meeting;
    const queue = attached.get();
    attached.update((all) => all.map((one) => ({ ...one, leaving: true as const })));
    for (const { id, file } of queue) {
      const taken = () => attached.update((all) => all.filter((one) => one.id !== id));
      if (await uploader.send(file, taken)) continue;
      attached.update((all) => all.map(({ id, file }) => ({ id, file })));
      return false;
    }
    return true;
  }

  private why(error: unknown): Unsent {
    const words = failureText(error, 'chat');
    const keys = this.meeting.encryption.get();
    const late = (error as Partial<KeysLate> | null)?.late;
    return late && keys && unadmitted(keys).length ? { unadmitted: true } : words;
  }

  /** Другая неудача того же чата: место для слов у них одно. */
  readonly tell = (text: string): void => this.error.set(text);

  /** «Отменить»: не ждать смены ключей. */
  stop(): void {
    this.stopped = true;
    this.meeting.unsay();
  }
}

const known = new WeakMap<Talk, Outgoing>();
export function outgoingOf(meeting: Talk): Outgoing {
  let outgoing = known.get(meeting);
  if (!outgoing) known.set(meeting, (outgoing = new Outgoing(meeting)));
  return outgoing;
}
