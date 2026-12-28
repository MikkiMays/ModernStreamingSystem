import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Meeting } from '../../core/meeting';
import type { EncryptionState, MeetingKeys } from '../../core/meeting-encryption';
import { noteLinkSecret } from '../../core/meeting-mode';
import { cleanName } from '../../core/participant-name';
import { Store } from '../../core/store';
import { noteError } from '../../core/support';
import { cardName } from '../csk1';
import type { Session, SessionOptions, StartResult, TransportEvent } from '../csk1/shell';
import { FakeClock, FakeEnv } from '../csk1/shell/testing';
import { REJOIN_EVERY_MS, REJOIN_MAX, type View } from '../csk1/state';
import { attach } from './index';
import type { EncryptedMedia, MediaKeys } from './media';
import { mayRejoin, noteRejoin, rejoinsOf } from './rejoins';
import type { WireTransport } from './transport';

vi.mock('../../core/support', async (load) => ({
  ...(await load<typeof import('../../core/support')>()),
  noteError: vi.fn(),
}));

/**
 * Связка на подменах: что, в каком порядке и по скольку раз она говорит встрече, слою медиа, транспорту и сеансу ключей.
 * Настоящие части вместе — в `together.test.ts`.
 */
const ME = '00000001-0000-4000-8000-000000000000';
const SECRET = { k: 'AAAAAAAAAAAAAAAAAAAAAA', kg: null };
const fail = (): never => {
  throw new Error('x');
};
const view = (phase: View['phase'] = 'running') => ({ phase, warnings: [] as View['warnings'] }) as View;

let rooms = 0;
function stand({ broken }: { broken?: 'media' | 'transport' | 'session' | 'start' } = {}) {
  const clock = new FakeClock();
  const env = new FakeEnv(1, clock);
  const log: string[] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void log.push([name, ...args].join(' '));

  // Слой медиа: зовёт того, кого просили остановить, — раз, а после конца — сразу.
  let stopKeys: (() => void) | null = null;
  const layer = {
    keys: {} as MediaKeys,
    onClosing: (stop: () => void) => (log.push('onClosing'), (stopKeys = stop)),
    stats: async () => ({}),
  } as unknown as EncryptedMedia;

  const listeners = new Set<(event: TransportEvent) => void>();
  const transport = {
    subscribe: (listener: (event: TransportEvent) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stats: () => ({}),
    close: note('transport.close'),
  } as unknown as WireTransport;

  let options!: SessionOptions;
  let machine: View['phase'] = 'running';
  let answer!: (result: StartResult) => void;
  const session: Session = {
    start: () => {
      log.push('start');
      return broken === 'start' ? Promise.reject(new Error('x')) : new Promise((done) => (answer = done));
    },
    approve: note('approve'),
    view: () => view(machine),
    peer: () => null,
    chat: {} as Session['chat'],
    metrics: () => ({}),
    stop: () => {
      log.push('stop');
      options.onEnd?.('stopped');
    },
  };

  const roomId = `room-${rooms++}`;
  let [raised, refused] = [() => {}, (_: unknown) => {}];
  const state = new Store<{ status: string }>({ status: 'idle' });
  const ended = new Store<string | null>(null);
  /** Как у встречи: медиа кончено сразу, слова — после последнего снимка. */
  const end = (name: string) => (kind?: string) => {
    log.push(kind ? `${name} ${kind}` : name);
    state.set({ status: 'ended' });
  };
  const meeting = {
    admission: {
      ...{ roomId, participantId: ME, credential: 'x' },
      snapshot: {
        e2ee: 1,
        participants: [
          { id: 'other', name: 'Борис' },
          { id: ME, name: 'Анна' },
        ],
      },
    },
    wire: {},
    encryption: new Store<EncryptionState | null>(null),
    keys: null as MeetingKeys | null,
    ended,
    media: {
      state,
      raise: () => {
        log.push('raise');
        return new Promise<void>((done, no) => ([raised, refused] = [done, no]));
      },
    },
    encryptionFailed: end('failed'),
    encryptionElsewhere: end('elsewhere'),
  };
  const host = { rejoin: vi.fn(() => void log.push('host.rejoin')) };
  const go = () =>
    attach(meeting as unknown as Meeting, host, {
      env,
      media: () => (log.push('media'), broken === 'media' ? fail() : layer),
      transport: (wire) => {
        log.push(wire === (meeting.wire as unknown) ? 'transport' : 'transport to nowhere');
        return broken === 'transport' ? fail() : transport;
      },
      session: (given) => {
        log.push('session');
        options = given;
        return broken === 'session' ? fail() : session;
      },
    });
  /** Поднять связку до запуска сеанса. */
  const up = async () => {
    const { ready } = go();
    raised();
    await ready;
    return ready;
  };
  const settle = () => clock.settle();
  return {
    ...{ clock, log, meeting, host, layer, transport, go, up, settle, roomId },
    raised: () => raised(),
    refused: (error: unknown) => refused(error),
    get options() {
      return options;
    },
    says: async (result: StartResult) => {
      answer(result);
      await settle();
    },
    /** Модуль остановился сам: как в оболочке, сначала вид, и тут же — чем кончилось. */
    ends: (why: 'ended' | 'failed' | 'rejoin') => {
      machine = why === 'failed' ? 'failed' : 'ended';
      options.onView?.(view(machine));
      if (why === 'rejoin') options.onRejoin?.();
      else options.onEnd?.(why);
    },
    socket: (connected: boolean) => {
      for (const listener of [...listeners]) listener({ type: 'socket', connected });
    },
    emit: (event: TransportEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
    layerCloses: () => {
      const stop = stopKeys;
      stopKeys = null;
      stop?.();
    },
    listening: () => listeners.size,
    phase: () => meeting.encryption.get()?.phase,
    failure: () => meeting.encryption.get()?.failure,
    of: (...names: string[]) => log.filter((line) => names.some((name) => line.startsWith(name))),
  };
}
const noted = () => vi.mocked(noteError).mock.calls.map(([text]) => text);
beforeEach(() => vi.mocked(noteError).mockClear());

describe('подъём', () => {
  it('по порядку: слой, соединения страницы, транспорт, сеанс, кого остановить, запуск — и запуска не ждёт', async () => {
    const all = stand();
    const { media, ready } = all.go();
    // Слой отдан сразу: `MediaSession` просит его, пока связка ждёт подъёма.
    expect(media).toBe(all.layer);
    expect(all.phase()).toBe('starting');
    expect(all.log).toEqual(['media', 'raise']);
    all.raised();
    await ready;
    expect(all.log).toEqual(['media', 'raise', 'transport', 'session', 'onClosing', 'start']);
    expect(all.phase()).toBe('starting');
    await all.says({ ok: true });
    expect(all.phase()).toBe('running');
    expect(noted()).toEqual([]);
    expect(all.of('failed', 'elsewhere', 'host')).toEqual([]);
  });

  it('сеансу — своя строка и её имя, порт ключей слоя, часы страницы и счёт возвратов', async () => {
    const all = stand();
    noteRejoin(all.roomId, 5);
    await all.up();
    expect(all.options).toMatchObject({
      ...{ room: all.roomId, member: ME, name: 'Анна', avatar: null, link: null },
      rejoins: { count: 1, lastAt: 5 },
    });
    expect(all.options.media).toBe(all.layer.keys);
    expect(all.options.transport).toBe(all.transport);
    expect(all.meeting.encryption.get()!.hasLink).toBe(false);
  });

  it('секрет ссылки устройство помнит — сеанс его получает; негодный — человек «вошёл по коду»', async () => {
    const all = stand();
    noteLinkSecret(all.roomId, SECRET);
    await all.up();
    expect(all.options.link).toEqual({ k: new Uint8Array(16), gen: 0 });
    expect(all.meeting.encryption.get()!.hasLink).toBe(true);

    const other = stand();
    noteLinkSecret(other.roomId, { k: 'не секрет', kg: null });
    await other.up();
    expect(other.options.link).toBeNull();
    expect(other.meeting.encryption.get()!.hasLink).toBe(false);
  });

  it('«Впустить» — от встречи и от интерфейса — одному и тому же сеансу', async () => {
    const all = stand();
    await all.up();
    all.meeting.keys!.approve('ann');
    all.meeting.encryption.get()!.approve('boris');
    expect(all.of('approve')).toEqual(['approve ann', 'approve boris']);
  });
});

describe('сбой на каждом шаге подъёма', () => {
  it('слой не создан — бросает сразу: кончает встречу тот, кто звал', () => {
    const all = stand({ broken: 'media' });
    expect(() => all.go()).toThrow();
    expect(all.log).toEqual(['media']);
  });

  it('медиа не поднялось — слова уже сказало оно само, связка только останавливается', async () => {
    const all = stand();
    const { ready } = all.go();
    all.meeting.media.state.set({ status: 'ended' });
    all.refused(new DOMException('x', 'TimeoutError'));
    await ready;
    expect(all.log).toEqual(['media', 'raise']);
    expect(all.phase()).toBe('failed');
    expect(noted()).toEqual(['E2EE_START raise']);
  });

  it('человек ушёл, пока медиа поднималось, — не сбой: ни счётчика, ни слов', async () => {
    const all = stand();
    const { ready } = all.go();
    all.meeting.media.state.set({ status: 'ended' });
    all.refused(new DOMException('the session has ended', 'AbortError'));
    await ready;
    expect(all.log).toEqual(['media', 'raise']);
    expect(all.phase()).toBe('ended');
    expect(noted()).toEqual([]);
  });

  it.each([
    ['transport', []],
    ['session', ['transport.close']],
    ['start', ['stop', 'transport.close']],
  ] as const)('бросил шаг «%s» — конец словами, поднятое закрыто', async (broken, closed) => {
    const all = stand({ broken });
    await all.up();
    await all.settle();
    expect(all.of('failed')).toEqual(['failed start']);
    expect(all.of('stop', 'transport.close')).toEqual(closed);
    expect(all.phase()).toBe('failed');
    expect(all.meeting.keys).toBeNull();
    expect(all.listening()).toBe(0);
    expect(all.clock.pending).toEqual([]);
  });
});

describe('встреча кончилась раньше связки', () => {
  it('ещё до неё — не поднимается ничего', async () => {
    const all = stand();
    all.meeting.ended.set('Вход во встречу закончился');
    await all.go().ready;
    expect(all.log).toEqual(['media']);
    expect(all.phase()).toBe('ended');
  });

  it.each<[string, (all: ReturnType<typeof stand>) => void]>([
    ['кончена', ({ meeting }) => meeting.ended.set('Вы вышли из встречи')],
    ['разобрана', ({ meeting }) => meeting.media.state.set({ status: 'ended' })],
  ])('%s посреди подъёма — оставшиеся шаги не исполняются', async (_, end) => {
    const all = stand();
    const { ready } = all.go();
    end(all);
    // Медиа могло успеть подняться в тот же миг.
    all.raised();
    await ready;
    expect(all.log).toEqual(['media', 'raise']);
    expect(all.phase()).toBe('ended');
  });
});

describe('чем кончился запуск сеанса', () => {
  it.each([
    ['unsupported', 'failed unsupported'],
    ['locked', 'elsewhere'],
  ] as const)('%s — встреча кончена, причина в хранилище и в счётчике', async (reason, end) => {
    const all = stand();
    await all.up();
    await all.says({ ok: false, reason });
    expect(all.of('failed', 'elsewhere')).toEqual([end]);
    expect([all.phase(), all.failure()]).toEqual(['failed', reason]);
    expect(noted()).toEqual([`E2EE_START ${reason}`]);
    expect(all.host.rejoin).not.toHaveBeenCalled();
    expect(all.of('stop', 'transport.close')).toEqual(['stop', 'transport.close']);
  });

  it('карточка у строки чужая — возврат новой строкой; предел исчерпан — конец словами', async () => {
    const all = stand();
    await all.up();
    await all.says({ ok: false, reason: 'card-rejected' });
    expect(all.host.rejoin.mock.calls).toEqual([[all.meeting]]);
    expect(all.phase()).toBe('rejoining');
    expect(all.of('failed')).toEqual([]);
    expect(rejoinsOf(all.roomId)).toEqual({ count: 1, lastAt: all.clock.now });
    expect(noted()).toEqual(['E2EE_REJOIN card']);

    const spent = stand();
    for (let n = 0; n < REJOIN_MAX; n++) noteRejoin(spent.roomId, n * REJOIN_EVERY_MS);
    await spent.up();
    vi.mocked(noteError).mockClear();
    await spent.says({ ok: false, reason: 'card-rejected' });
    expect(spent.host.rejoin).not.toHaveBeenCalled();
    expect(spent.of('failed')).toEqual(['failed start']);
    expect([spent.phase(), spent.failure()]).toEqual(['failed', 'card-rejected']);
    expect(noted()).toEqual(['E2EE_START card-rejected']);
  });

  it('остановлен до ответа — ничего', async () => {
    const all = stand();
    await all.up();
    await all.says({ ok: false, reason: 'stopped' });
    expect(all.of('failed', 'elsewhere', 'host')).toEqual([]);
    expect(noted()).toEqual([]);
  });
});

describe('срок запуска: 45 секунд на связи', () => {
  it('ответ на 44-й — встреча идёт, и срок снят насовсем: сокет, вернувшийся потом, его не заводит', async () => {
    const all = stand();
    await all.up();
    all.socket(true);
    await all.clock.advance(44_000);
    await all.says({ ok: true });
    all.socket(false);
    all.socket(true);
    await all.clock.advance(600_000);
    expect(all.of('failed')).toEqual([]);
    expect(all.phase()).toBe('running');
    expect(all.clock.pending).toEqual([]);
  });

  it('ответа нет — на 45-й конец словами', async () => {
    const all = stand();
    await all.up();
    all.socket(true);
    await all.clock.advance(44_999);
    expect(all.of('failed')).toEqual([]);
    await all.clock.advance(1);
    expect(all.of('failed')).toEqual(['failed start']);
    expect(noted()).toEqual(['E2EE_START slow']);
    expect(all.of('stop', 'transport.close')).toEqual(['stop', 'transport.close']);
    expect(all.clock.pending).toEqual([]);
  });

  it('время без сокета не в счёт, а прожитое на связи не забыто', async () => {
    const all = stand();
    await all.up();
    all.socket(false);
    await all.clock.advance(600_000);
    all.socket(true);
    // Повторное слово о том же счёта не начинает заново.
    await all.clock.advance(10_000);
    all.socket(true);
    await all.clock.advance(20_000);
    all.socket(false);
    await all.clock.advance(60_000);
    all.socket(true);
    await all.clock.advance(14_000);
    expect(all.of('failed')).toEqual([]);
    await all.clock.advance(1000);
    expect(all.of('failed')).toEqual(['failed start']);
  });
});

describe('возврат новой строкой', () => {
  it('велел модуль — в счёт; второй раз за встречу — ничего', async () => {
    const all = stand();
    await all.up();
    await all.says({ ok: true });
    all.options.onRejoin!();
    all.options.onRejoin!();
    all.meeting.encryption.get()!.rejoin();
    expect(all.host.rejoin).toHaveBeenCalledTimes(1);
    expect(all.phase()).toBe('rejoining');
    expect(rejoinsOf(all.roomId).count).toBe(1);
    expect(noted()).toEqual(['E2EE_REJOIN auto']);
    await all.clock.advance(60_000);
    expect(all.of('failed')).toEqual([]);
  });

  it('нажал человек — без предела и не в счёт, но пауза начата заново', async () => {
    const all = stand();
    for (let n = 0; n < REJOIN_MAX; n++) noteRejoin(all.roomId, all.clock.now);
    await all.up();
    await all.says({ ok: true });
    all.meeting.encryption.get()!.rejoin();
    expect(all.host.rejoin).toHaveBeenCalledTimes(1);
    expect(rejoinsOf(all.roomId)).toEqual({ count: REJOIN_MAX, lastAt: all.clock.now });
    expect(noted()).toEqual(['E2EE_REJOIN human']);
  });

  it.each(['ended', 'failed'] as const)(
    'возврат начат, а сеанс кончился (%s) — идёт возврат',
    async (why) => {
      const all = stand();
      await all.up();
      await all.says({ ok: true });
      all.meeting.encryption.get()!.rejoin();
      all.options.onEnd!(why);
      expect(all.phase()).toBe('rejoining');
      await all.clock.advance(60_000);
      expect(all.of('failed')).toEqual([]);
      expect(noted()).toEqual(['E2EE_REJOIN human']);
    },
  );

  it('велел модуль, а предел исчерпан — конец словами, а не ещё один круг', async () => {
    const all = stand();
    noteRejoin(all.roomId, all.clock.now);
    expect(mayRejoin(all.roomId, all.clock.now)).toBe(false);
    await all.up();
    await all.says({ ok: true });
    all.options.onRejoin!();
    expect(all.host.rejoin).not.toHaveBeenCalled();
    expect(all.of('failed')).toEqual(['failed lost']);
  });

  it('встреча кончена — возвращаться не из чего', async () => {
    const all = stand();
    await all.up();
    const { rejoin } = all.meeting.encryption.get()!;
    all.meeting.ended.set('Вы вышли из встречи');
    rejoin();
    expect(all.host.rejoin).not.toHaveBeenCalled();
    expect(noted()).toEqual([]);
  });
});

describe('сеанс ключей кончился сам', () => {
  it('сбой — конец словами сразу', async () => {
    const all = stand();
    await all.up();
    await all.says({ ok: true });
    all.options.onEnd!('failed');
    expect(all.of('failed')).toEqual(['failed lost']);
    expect(all.phase()).toBe('failed');
    expect(noted()).toEqual(['E2EE_END failed']);
  });

  it('строка ушла из встречи — кончает встреча; за пять секунд не кончила — словами', async () => {
    const all = stand();
    await all.up();
    await all.says({ ok: true });
    all.options.onEnd!('ended');
    expect(all.phase()).toBe('ended');
    await all.clock.advance(4999);
    expect(all.of('failed')).toEqual([]);
    await all.clock.advance(1);
    expect(all.of('failed')).toEqual(['failed lost']);

    const over = stand();
    await over.up();
    over.options.onEnd!('ended');
    over.meeting.ended.set('Встреча завершена');
    expect(over.clock.pending).toEqual([]);
    await over.clock.advance(60_000);
    expect(over.of('failed')).toEqual([]);
  });

  it('остановлен связкой — ничего', async () => {
    const all = stand();
    await all.up();
    await all.says({ ok: true });
    all.options.onEnd!('stopped');
    await all.clock.advance(60_000);
    expect(all.of('failed')).toEqual([]);
  });
});

describe('модуль остановился — ход связки сменился тут же', () => {
  /** Всё, что увидел интерфейс, словами «ход/вид». */
  const watched = (all: ReturnType<typeof stand>) => {
    const seen: string[] = [];
    const { encryption } = all.meeting;
    encryption.subscribe(() => {
      const { phase, view: shown } = encryption.get()!;
      seen.push(`${phase}/${shown?.phase}`);
    });
    return seen;
  };

  it.each([
    ['ended', 'ended', 'ended'],
    ['failed', 'failed', 'failed'],
    ['rejoin', 'rejoining', 'ended'],
  ] as const)('%s — «%s» в том же такте', async (why, phase, last) => {
    const all = stand();
    await all.up();
    await all.says({ ok: true });
    const seen = watched(all);
    all.ends(why);
    expect(all.phase()).toBe(phase);
    await new Promise((resolve) => setTimeout(resolve));
    expect(new Set(seen)).toEqual(new Set([`${phase}/${last}`]));
  });

  it.each([
    ['ended', 'ended'],
    ['rejoin', 'rejoining'],
  ] as const)('ответ на запуск пришёл следом за концом (%s) — ход назад не идёт', async (why, phase) => {
    const all = stand();
    await all.up();
    const seen = watched(all);
    const answered = all.says({ ok: true });
    all.ends(why);
    await answered;
    expect(all.phase()).toBe(phase);
    expect(seen.filter((line) => line.startsWith('running'))).toEqual([]);
  });
});

describe('разборка — по разу, в любом порядке', () => {
  type Step = (all: ReturnType<typeof stand>) => void;
  const steps: Record<string, Step> = {
    'слова конца': ({ meeting }) => meeting.ended.set('Вы вышли из встречи'),
    'медиа кончено': ({ meeting }) => meeting.media.state.set({ status: 'ended' }),
    'слой закрылся': ({ layerCloses }) => layerCloses(),
    'сеанс кончился сам': ({ options }) => options.onEnd!('ended'),
    'сеанс сорвался': ({ options }) => options.onEnd!('failed'),
  };
  /** Все порядки первых трёх — и сеанс, успевший раньше или позже каждого. */
  const orders = (names: string[]): string[][] =>
    names.length < 2
      ? [names]
      : names.flatMap((name) =>
          orders(names.filter((other) => other !== name)).map((rest) => [name, ...rest]),
        );
  const three = ['слова конца', 'медиа кончено', 'слой закрылся'];

  it.each([
    ...orders(three),
    ...orders([...three, 'сеанс кончился сам']),
    ...orders([...three, 'сеанс сорвался']),
  ])('%s, %s, %s %s', async (...order) => {
    const all = stand();
    await all.up();
    await all.says({ ok: true });
    all.socket(true);
    for (const name of order) {
      if (name) steps[name]!(all);
      await all.settle();
    }
    await all.clock.advance(60_000);
    expect(all.of('stop', 'transport.close')).toEqual(['stop', 'transport.close']);
    expect(all.of('failed').length).toBeLessThanOrEqual(1);
    expect(all.listening()).toBe(0);
    expect(all.clock.pending).toEqual([]);
    expect(all.meeting.keys).toBeNull();
    expect(['ended', 'failed']).toContain(all.phase());
  });

  it('после конца — ни согласия, ни срока, ни слов сеансу', async () => {
    const all = stand();
    await all.up();
    all.socket(true);
    const { approve } = all.meeting.encryption.get()!;
    all.meeting.ended.set('Вы вышли из встречи');
    approve('ann');
    all.emit({ type: 'snapshot', seq: 1, rows: [{ member: ME, inside: true }], telegram: true });
    await all.clock.advance(600_000);
    expect(all.of('approve', 'failed')).toEqual([]);
    expect(all.meeting.encryption.get()!.telegram).toBe(false);
  });
});

it('снимки транспорта — хранилищу: кто был внутри, встреча ли это беседы', async () => {
  const all = stand();
  await all.up();
  const rows = [ME, 'ann'].map((member) => ({ member, inside: true }));
  all.emit({ type: 'snapshot', seq: 1, rows, telegram: true });
  await vi.waitFor(() => expect(all.meeting.encryption.get()!.telegram).toBe(true));
  expect([...all.meeting.encryption.get()!.elders]).toEqual([ME, 'ann']);
});

/**
 * Имя чистят трое: ядро, карточка и продукт (`core/participant-name.ts`). Что вышло из рук продукта, карточка обязана взять
 * без изменений — иначе устройство подписало бы не то имя, которое человек видит у себя, или не подписало бы никакого.
 */
describe('имя для карточки', () => {
  it('карточка берёт вычищенное имя как есть — с любым знаком внутри, по краям и из одного этого знака', () => {
    const wrong: string[] = [];
    for (let point = 0; point <= 0x1ffff; point++) {
      const sign = String.fromCodePoint(point);
      for (const typed of [sign, `${sign}Анна${sign}`, `Ан${sign}на`]) {
        const name = cleanName(typed);
        if (!name || cardName(name) !== name) wrong.push(`${point.toString(16)} ${JSON.stringify(typed)}`);
      }
    }
    expect(wrong).toEqual([]);
    // Четыреста тысяч имён — секунды и на свободной машине.
  }, 60_000);

  it('и самое длинное: сорок знаков продукта — не больше ста двадцати байт карточки', () => {
    for (const sign of ['a', 'я', '字', '😀', 'é'.normalize('NFD')]) {
      const name = cleanName(sign.repeat(200));
      expect(name.length).toBeGreaterThan(38);
      expect(cardName(name)).toBe(name);
    }
  });
});
