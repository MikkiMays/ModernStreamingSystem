import type { Meeting } from '../../core/meeting';
import type { EncryptionHost } from '../../core/meeting-encryption';
import { secretFor } from '../../core/meeting-mode';
import { nameFor } from '../../core/participant-name';
import { noteRow, ownRows } from '../../core/recent';
import { noteError } from '../../core/support';
import { readLinkSecret } from '../csk1/link';
import {
  createSession,
  type Env,
  pageEnv,
  type Session,
  type SessionOptions,
  type StartResult,
  type TransportEvent,
} from '../csk1/shell';
import type { Member, Ms } from '../csk1/state';
import { EncryptedChat } from './chat';
import { keepPast, takePast } from './chat-past';
import { exposeDebug } from './debug';
import { createEncryptedMedia, type EncryptedMedia } from './media';
import { mayRejoin, noteRejoin, rejoinsOf } from './rejoins';
import { Shown } from './state';
import { createTransport, type WireTransport } from './transport';

/** С этого режима встреча шифрует и чат (Р-202). */
const CHAT_MODE = 2;
/** Сколько на связи сеанс ключей вправе не ответить на запуск. Отказ карточке, который повтор не исправит, транспорт
 *  отдаёт как «ответа не было», и сеанс повторял бы его без конца: человек сидел бы во встрече без звука. */
const START_MS: Ms = 45_000;
/** Строка ушла из встречи — и сеанс ключей кончился; встречу кончает она сама. Не кончила за это время — кончаем мы. */
const LEFT_BEHIND_MS: Ms = 5000;

export interface Attached {
  /** Слой медиа встречи: отдаётся `MediaSession` сразу, до подъёма. */
  media: EncryptedMedia;
  /** Сеанс ключей создан и запущен — или встреча уже кончается словами. Не отклоняется. */
  ready: Promise<void>;
}

/** Подмены для тестов: те же фабрики, что у настоящих частей. */
export interface AttachOptions {
  media?: () => EncryptedMedia;
  transport?: (wire: Meeting['wire']) => WireTransport;
  session?: (options: SessionOptions) => Session;
  env?: Env;
}

/**
 * Связать встречу с шифрованием (Р-194): слой медиа — её сеансу медиа, сеанс ключей — её каналу. Звать один раз и только
 * для шифрованной встречи; она к этому мигу создана, но не запущена.
 *
 * **Никогда открыто.** Что бы здесь ни сорвалось, встреча для этого человека кончается словами. Медиа до поднятого слоя
 * не соединяется — это держит сам сеанс медиа; связка держит остальное: сеанс ключей, который не запустился, не
 * ответил или кончился, людей во встрече не оставляет.
 *
 * Бросает, только если не создан сам слой: у связки ещё ничего нет, и слова — дело вызвавшего.
 */
export function attach(meeting: Meeting, host: EncryptionHost, options: AttachOptions = {}): Attached {
  const glue = new Glue(meeting, host, options);
  return { media: glue.media, ready: glue.raise() };
}

type RejoinWhy = 'auto' | 'card' | 'human';

class Glue {
  readonly media: EncryptedMedia;
  private readonly env: Env;
  private readonly roomId: string;
  private readonly me: Member;
  private readonly link: SessionOptions['link'];
  private readonly shown: Shown;
  private transport: WireTransport | null = null;
  private session: Session | null = null;
  private chat: EncryptedChat | null = null;
  private closed = false;
  /** Встреча возвращается новой строкой: дальше решает приложение. */
  private returning = false;
  private readonly unsubscribe: (() => void)[] = [];

  /** Время на связи до ответа на запуск: прожитое и начало нынешнего отрезка. */
  private spent: Ms = 0;
  private since: Ms | null = null;
  private answered = false;
  private cancelStart: (() => void) | null = null;
  private cancelLeft: (() => void) | null = null;

  constructor(
    private readonly meeting: Meeting,
    private readonly host: EncryptionHost,
    private readonly options: AttachOptions,
  ) {
    const { roomId, participantId } = meeting.admission;
    [this.roomId, this.me] = [roomId, participantId];
    this.env = options.env ?? pageEnv();
    this.media = (options.media ?? createEncryptedMedia)();
    const secret = secretFor(roomId);
    this.link = secret && readLinkSecret(secret.k, secret.kg);
    const rejoin = () => this.rejoin('human');
    const own = { hasLink: this.link !== null, approve: this.approve, rejoin };
    this.shown = new Shown(meeting.encryption, this.me, own, this.env);
  }

  async raise(): Promise<void> {
    const { meeting } = this;
    this.settle();
    if (this.closed) return;
    try {
      await meeting.media.raise();
    } catch (error) {
      return this.refused(error);
    }
    // До этого места останавливать нечего. Конец встречи и конец медиа — в каком порядке ни приди; слой о своём скажет и
    // сам, но позже: он ждёт комнату.
    this.unsubscribe.push(meeting.ended.subscribe(this.settle), meeting.media.state.subscribe(this.settle));
    this.settle();
    if (this.closed) return;
    try {
      this.open();
    } catch {
      this.fail('start', null);
    }
  }

  private open(): void {
    const { meeting, options, env } = this;
    const transport = (options.transport ?? createTransport)(meeting.wire);
    this.transport = transport;
    this.unsubscribe.push(transport.subscribe(this.heard));
    const session = (options.session ?? createSession)({
      ...{ room: this.roomId, member: this.me, avatar: null, link: this.link },
      // Не то, которым строку назвал сервер: устройство это имя подпишет. Негодным оно отсюда не выходит.
      name: nameFor(meeting.admission),
      rejoins: rejoinsOf(this.roomId),
      ...{ transport, media: this.media.keys, env },
      onView: (view) => {
        this.shown.changed();
        this.chat?.viewed(view);
      },
      onRejoin: () => this.rejoin('auto'),
      onEnd: (why) => this.over(why),
    });
    this.session = session;
    this.shown.session = session;
    this.media.onClosing(() => this.close());
    meeting.keys = { approve: this.approve };
    if (meeting.admission.snapshot.e2ee! >= CHAT_MODE)
      meeting.sealed = this.chat = new EncryptedChat(meeting, {
        ...{ chat: session.chat, env, linked: this.link !== null },
        ...{ past: takePast(this.roomId), rows: ownRows(this.roomId, this.me) },
      });
    this.unsubscribe.push(exposeDebug(meeting.encryption, { session, transport, media: this.media }));
    // Ответа не ждут: сокет откроет сама встреча, а её запускают после связки.
    session.start().then(
      (result) => this.started(result),
      () => this.fail('start', null),
    );
  }

  /** Человек впустил строку — кнопкой встречи или интерфейса шифрования. Больше сеансу этого не говорит никто. */
  private readonly approve = (member: Member): void => {
    if (!this.closed) this.session?.approve(member);
  };

  /** Медиа не поднялось. Слова сказало оно само; его собственный конец — человек ушёл — отказом не считается. */
  private refused(error: unknown): void {
    if ((error as { name?: unknown } | null)?.name !== 'AbortError') {
      noteError('E2EE_START raise');
      this.shown.phase('failed');
    }
    this.close();
  }

  private started(result: StartResult): void {
    this.answered = true;
    this.pauseStart();
    // Ответ доходит позже, чем дан: возврат мог успеть начаться, и ход назад не идёт.
    if (this.closed || this.returning) return;
    if (result.ok) {
      const session = this.session!;
      if (this.chat) {
        // Перезагрузят страницу — по этой записи узнается своё.
        const card = session.chat.author(this.me);
        if (card) noteRow(this.roomId, { id: this.me, hello: card.hello });
        this.chat.started();
        this.chat.viewed(session.view());
      }
      return this.shown.phase('running');
    }
    const { reason } = result;
    if (reason === 'stopped') return;
    if (reason === 'card-rejected') return this.rejoin('card');
    noteError(`E2EE_START ${reason}`);
    if (reason === 'unsupported') return this.fail('unsupported', reason);
    this.shown.phase('failed', reason);
    this.meeting.encryptionElsewhere();
    this.close();
  }

  // --- срок запуска ----------------------------------------------------------------------------------------------

  private readonly heard = (event: TransportEvent): void => {
    if (event.type === 'snapshot') this.shown.heard(event.rows, event.telegram);
    if (event.type !== 'socket' || this.answered) return;
    if (!event.connected) return this.pauseStart();
    if (this.since !== null) return;
    this.since = this.env.now();
    this.cancelStart = this.env.timer(this.since + START_MS - this.spent, () => {
      noteError('E2EE_START slow');
      this.fail('start', null);
    });
  };

  /** Без сокета сеансу ответить нечем: это время не его. */
  private pauseStart(): void {
    if (this.since !== null) this.spent += this.env.now() - this.since;
    this.since = null;
    this.cancelStart?.();
    this.cancelStart = null;
  }

  // --- возврат и конец -------------------------------------------------------------------------------------------

  /**
   * Вернуться новой строкой — раз на встречу. Сама страница возвращается, пока не вышел предел за посещение; человека, чьё
   * это решение, он не держит.
   */
  private rejoin(why: RejoinWhy): void {
    if (this.closed || this.returning) return;
    const now = this.env.now();
    if (why !== 'human' && !mayRejoin(this.roomId, now)) {
      if (why === 'auto') return this.lost();
      noteError('E2EE_START card-rejected');
      return this.fail('start', 'card-rejected');
    }
    this.returning = true;
    this.pauseStart();
    noteRejoin(this.roomId, now, { byPerson: why === 'human' });
    noteError(`E2EE_REJOIN ${why}`);
    // Раньше разборки: в ней ждущее перестаёт ждать.
    if (this.chat) keepPast(this.roomId, this.chat.past(), this.env);
    this.shown.phase('rejoining');
    this.host.rejoin(this.meeting);
  }

  /** Сеанс ключей кончился сам. */
  private over(why: 'ended' | 'failed' | 'stopped'): void {
    if (this.closed || this.returning || why === 'stopped') return;
    if (why === 'failed') return this.lost();
    this.pauseStart();
    this.shown.phase('ended');
    this.cancelLeft = this.env.timer(this.env.now() + LEFT_BEHIND_MS, () => this.fail('lost', null));
  }

  private lost(): void {
    noteError('E2EE_END failed');
    this.fail('lost', null);
  }

  private fail(
    kind: 'start' | 'lost' | 'unsupported',
    failure: 'unsupported' | 'card-rejected' | null,
  ): void {
    if (this.closed) return;
    this.shown.phase('failed', failure);
    this.meeting.encryptionFailed(kind);
    this.close();
  }

  private readonly settle = (): void => {
    const { ended, media } = this.meeting;
    if (ended.get() !== null || media.state.get().status === 'ended') this.close();
  };

  /** Разборка — одна, кто бы ни сказал о конце первым. */
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pauseStart();
    this.cancelLeft?.();
    for (const off of this.unsubscribe.splice(0)) off();
    this.meeting.keys = null;
    this.chat?.close();
    this.session?.stop();
    this.transport?.close();
    this.shown.close();
  }
}
