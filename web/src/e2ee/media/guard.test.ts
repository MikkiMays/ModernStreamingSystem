// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { KIND } from '../cfe1/core';
import { onClose, resume, stop } from './guard';
import { advance } from './testing';
import { another, bench, material, page } from './testing-host';
import { fakeRtc, FakeWorker, type FakeRtc } from './testing-rtc';

page();

const ROOT = join(import.meta.dirname, '../..');

const METHODS = ['addTransceiver', 'addTrack', 'setLocalDescription', 'setRemoteDescription'] as const;
type Method = (typeof METHODS)[number];
type Pc = ReturnType<FakeRtc['connect']>;

/** Все четыре перехваченных вызова; отказ — исключением или отклонённым обещанием. */
const call = (web: FakeRtc, pc: Pc, method: Method) =>
  ({
    addTransceiver: async () => void pc.addTransceiver(web.track('video')),
    addTrack: async () => void pc.addTrack(web.track('video')),
    setLocalDescription: () => pc.setLocalDescription(),
    setRemoteDescription: () => pc.setRemoteDescription({ type: 'offer', sdp: 'audio' }),
  })[method]();
const refusedBy = async (web: FakeRtc, pc: Pc, methods: readonly Method[] = METHODS) => {
  const applied = web.state.applied.length;
  const count = pc.getTransceivers().length;
  for (const method of methods)
    await expect(call(web, pc, method), method).rejects.toMatchObject({ name: 'OperationError' });
  expect(web.state.applied).toHaveLength(applied);
  expect(pc.getTransceivers()).toHaveLength(count);
};
/** Соединение, по которому медиа уже идёт, — мимо перехватов. */
const flowing = (web: FakeRtc, pc = web.unseen()) => {
  const audio = pc.sneak('audio');
  const video = pc.sneak('video');
  audio.sender.track = web.track('audio') as never;
  video.sender.track = web.track('video') as never;
  audio.currentDirection = 'sendrecv';
  return { pc, audio, video };
};
const loose = (end: unknown) => end as { transform: unknown; createEncodedStreams(): unknown };
const sender = (end: unknown) => end as RTCRtpSender;
const receiver = (end: unknown) => end as RTCRtpReceiver;

describe('перехваты — одни на страницу', () => {
  it('ставятся первым install и остаются; ничьё соединение они не трогают', async () => {
    const { web, uninstall, breaches } = bench();
    const hooked = METHODS.map((name) => web.Connection.prototype[name] as unknown);
    uninstall();
    another().cipher.install()();
    expect(METHODS.map((name) => web.Connection.prototype[name] as unknown)).toEqual(hooked);
    const { pc, video } = flowing(web);
    for (const method of METHODS) await call(web, pc, method);
    expect(web.state.made).toHaveLength(0);
    expect(web.replaced(video.sender)).toEqual([]);
    loose(video.receiver).transform = 'theirs';
    expect(web.transformOf(video.receiver)).toBe('theirs');
    expect(loose(video.sender).createEncodedStreams()).toEqual({
      readable: 'readable',
      writable: 'writable',
    });
    expect(breaches).toEqual([]);
  });

  it('снятие заявки: взятое соединение остаётся за своим экземпляром, новое — ничьё', async () => {
    const { web, uninstall, worker } = bench();
    const pc = web.connect();
    pc.addTransceiver('video');
    uninstall();
    await pc.setRemoteDescription({ type: 'offer', sdp: 'audio' });
    pc.addTrack(web.track('video'));
    for (const { sender, receiver } of pc.getTransceivers())
      for (const end of [sender, receiver]) {
        expect(web.transformOf(end)).toMatchObject({ worker: worker() });
        loose(end).transform = null;
        expect(web.transformOf(end)).toBeTruthy();
      }
    const made = web.state.made.length;
    web.connect().addTransceiver('video');
    expect(web.state.made).toHaveLength(made);
  });

  it('соединение, взятое без единой секции, — тоже взятое', async () => {
    const { web, uninstall } = bench();
    const pc = web.connect();
    await pc.setLocalDescription();
    uninstall();
    expect(web.transformOf(pc.addTransceiver('video').sender)).toBeTruthy();
  });
});

describe('заявка на новые соединения', () => {
  /** Чьё соединение, открытое сейчас: воркер, `refused` — всем отказано, `nobody` — слой его не касается. */
  const next = async (web: FakeRtc) => {
    const pc = web.connect();
    const made = web.state.made.length;
    try {
      const one = pc.addTransceiver(web.track('video'));
      if (web.state.made.length === made) {
        await pc.setLocalDescription();
        expect(web.replaced(one.sender)).toEqual([]);
        expect(one.receiver.track.enabled).toBe(true);
        return 'nobody';
      }
      return web.transformOf(one.sender)!.worker;
    } catch {
      await refusedBy(web, pc);
      return 'refused';
    }
  };

  it('конец сеанса её не снимает: новому соединению страницы отказано, пока её не снимут', async () => {
    const { web, cipher, uninstall, breaches } = bench();
    cipher.dispose();
    expect(await next(web)).toBe('refused');
    // Конец, появившийся мимо перехватов, остановлен.
    const pc = web.connect();
    const { sender, receiver } = pc.sneak('video');
    sender.track = web.track('video') as never;
    pc.give({ receiver }, 's');
    expect(web.replaced(sender)).toEqual([null]);
    expect(receiver.track!.enabled).toBe(false);
    uninstall();
    expect(await next(web)).toBe('nobody');
    // Рождённое под заявкой остаётся под отказом и после неё.
    await refusedBy(web, pc, ['setLocalDescription', 'setRemoteDescription']);
    expect(breaches).toEqual([]);
  });

  it('поставленная уже после конца сеанса — такая же заявка: отказано, пока не снята', async () => {
    const { web, cipher, uninstall } = bench();
    cipher.dispose();
    uninstall();
    const off = cipher.install();
    expect(await next(web)).toBe('refused');
    off();
    expect(await next(web)).toBe('nobody');
  });

  it('о закрытии соединения сказано каждому, кто ждёт, и никому, кто уже не ждёт', () => {
    const { web } = bench();
    const pc = web.connect();
    const said: number[] = [];
    const [, forget] = [1, 2, 3].map((i) => onClose(pc, () => said.push(i)));
    forget!();
    pc.close();
    expect(said).toEqual([1, 3]);
  });

  it('соединению без единой секции, для одних данных, — тоже отказано', async () => {
    const { web, cipher } = bench();
    cipher.dispose();
    await refusedBy(web, web.connect(), ['setLocalDescription']);
    await refusedBy(web, web.connect(), ['setRemoteDescription']);
  });

  it.each([
    ['верхняя снята первой', 'second', 'first'],
    ['нижняя снята первой', 'first', 'second'],
  ] as const)('две, %s: каждая снимает только себя', async (_, one, other) => {
    const mine = bench();
    const { web } = mine;
    const theirs = another();
    const undo = { first: mine.uninstall, second: theirs.cipher.install() };
    const worker = { first: mine.worker(), second: theirs.worker() };
    expect(await next(web)).toBe(worker.second);
    undo[one]();
    undo[one]();
    expect(await next(web)).toBe(worker[other]);
    undo[other]();
    expect(await next(web)).toBe('nobody');
  });

  it('верхней не стало — решает та, что под ней: живой сеанс берёт, кончившийся отказывает', async () => {
    for (const over of [false, true]) {
      const mine = bench();
      const theirs = another();
      const undo = theirs.cipher.install();
      if (over) mine.cipher.dispose();
      expect(await next(mine.web)).toBe(theirs.worker());
      theirs.cipher.dispose();
      expect(await next(mine.web)).toBe('refused');
      undo();
      expect(await next(mine.web)).toBe(over ? 'refused' : mine.worker());
    }
  });

  it('экземпляр, который пришёл и ушёл, чужой не забирает', async () => {
    const { web, worker } = bench();
    const other = another();
    other.cipher.install()();
    other.cipher.dispose();
    expect(await next(web)).toBe(worker());
  });

  it('соединение принадлежит той, что была верхней при его рождении, — до первого вызова тоже', async () => {
    const mine = bench();
    const { web } = mine;
    const early = web.connect();
    const theirs = another();
    const undo = theirs.cipher.install();
    const late = web.connect();
    undo();
    mine.uninstall();
    expect(web.transformOf(early.addTransceiver('video').sender)!.worker).toBe(mine.worker());
    expect(web.transformOf(late.addTransceiver('video').sender)!.worker).toBe(theirs.worker());
  });

  it('снятая дважды и поставленная дважды: снимает каждая своё', async () => {
    const { web, cipher, uninstall, worker } = bench();
    const again = cipher.install();
    uninstall();
    uninstall();
    expect(await next(web)).toBe(worker());
    again();
    expect(await next(web)).toBe('nobody');
  });

  it('конструктор остаётся конструктором: класс, наследник, настройки', () => {
    const { web, worker } = bench();
    const pc = web.connect({ encodedInsertableStreams: true, bundlePolicy: 'max-bundle' });
    expect(pc).toBeInstanceOf(RTCPeerConnection);
    expect(pc).toBeInstanceOf(web.Connection);
    expect((pc as unknown as { config: unknown }).config).toMatchObject({ bundlePolicy: 'max-bundle' });
    class Mine extends RTCPeerConnection {}
    const mine = new Mine();
    expect(mine).toBeInstanceOf(Mine);
    expect(web.transformOf(mine.addTransceiver('video').sender)!.worker).toBe(worker());
  });
});

describe('соединение старше слоя', () => {
  it.each(METHODS)('первым — %s: в согласовании отказано навсегда, концы остановлены', async (method) => {
    const { web, breaches, uninstall } = bench();
    const { pc, audio, video } = flowing(web);
    await refusedBy(web, pc, [method]);
    for (const { sender, receiver } of [audio, video]) {
      expect(web.replaced(sender)).toEqual([null]);
      expect(receiver.track!.enabled).toBe(false);
      expect(web.transformOf(sender)).toBeNull();
    }
    expect(breaches).toMatchObject([
      { type: 'uncovered', end: audio.sender, role: 'send', media: 'audio' },
      { type: 'uncovered', end: audio.receiver, role: 'receive', media: 'audio' },
      { type: 'uncovered', end: video.sender, role: 'send', media: 'video' },
      { type: 'uncovered', end: video.receiver, role: 'receive', media: 'video' },
    ]);
    uninstall();
    await refusedBy(web, pc);
    expect(breaches).toHaveLength(4);
  });

  it.each(['sendonly', 'recvonly', 'inactive'] as const)(
    'секция согласована хоть как-то — и `%s` значит «старше»',
    async (direction) => {
      const { web } = bench();
      const { pc, audio } = flowing(web);
      audio.currentDirection = direction;
      await refusedBy(web, pc);
    },
  );

  it('приёмник, появившийся на нём позже, тоже выключен', async () => {
    const { web } = bench();
    const { pc } = flowing(web);
    await refusedBy(web, pc, ['setLocalDescription']);
    const late = pc.sneak('video');
    pc.give(late, 's');
    expect(late.receiver.track!.enabled).toBe(false);
    expect(web.replaced(late.sender)).toEqual([null]);
  });

  it('дорожку снять не дали — выключена; соединение тем временем закрыли — дорожка человека цела', async () => {
    const { web } = bench();
    for (const closed of [false, true]) {
      const { pc, video } = flowing(web);
      const track = video.sender.track!;
      video.sender.replaceTrack = () => Promise.reject(new DOMException('x', 'InvalidStateError'));
      await refusedBy(web, pc, []);
      const refused = expect(pc.setLocalDescription()).rejects.toThrow();
      if (closed) pc.close();
      await refused;
      await advance(0);
      expect(track.enabled).toBe(closed);
    }
  });

  it.each(METHODS)('согласования ещё не было — всё равно старше; первым — %s', async (method) => {
    const web = fakeRtc();
    const pc = web.connect();
    const track = web.track('video');
    const early = pc.addTransceiver(track);
    const { cipher, breaches } = another();
    cipher.install();
    await refusedBy(web, pc, [method]);
    expect(web.transformOf(early.sender)).toBeNull();
    expect(web.replaced(early.sender)).toEqual([null]);
    expect([early.receiver.track.enabled, track.enabled]).toEqual([false, true]);
    expect(breaches).toMatchObject([
      { type: 'uncovered', end: early.sender, role: 'send', media: 'video' },
      { type: 'uncovered', end: early.receiver, role: 'receive', media: 'video' },
    ]);
    await refusedBy(web, pc);
    expect(breaches).toHaveLength(2);
  });

  it('и без единой секции — тоже; открытое между двумя заявками — старше второй', async () => {
    const { web, uninstall } = bench();
    await refusedBy(web, web.unseen());
    uninstall();
    const between = web.connect();
    another().cipher.install();
    await refusedBy(web, between);
  });

  it('закрытое не опрашивают и тогда, когда ищут хозяина чужого конца', () => {
    const { web, cipher, breaches } = bench();
    const pc = web.connect();
    pc.addTransceiver('video');
    const late = pc.sneak('video');
    const track = web.track('video');
    late.sender.track = track as never;
    pc.close();
    cipher.bindReceiver(receiver(web.unseen().sneak('audio').receiver), 'a', KIND.microphone, 'user', 's');
    expect(web.transformOf(late.sender)).toBeNull();
    expect(web.replaced(late.sender)).toEqual([]);
    expect(late.receiver.track!.enabled).toBe(true);
    expect(breaches).toMatchObject([{ media: 'audio' }]);
  });

  it('закрытое — молча мимо', async () => {
    const { web, breaches } = bench();
    const { pc, video } = flowing(web);
    pc.close();
    await pc.setLocalDescription();
    expect(web.replaced(video.sender)).toEqual([]);
    expect(video.receiver.track!.enabled).toBe(true);
    expect(breaches).toEqual([]);
  });
});

describe('два экземпляра', () => {
  it('каждое соединение — у того, кто взял его первым', async () => {
    const first = bench();
    const { web } = first;
    const pc = web.connect();
    pc.addTransceiver('video');
    const second = another();
    const release = second.cipher.install();
    await pc.setRemoteDescription({ type: 'offer', sdp: 'audio' });
    pc.addTransceiver('audio');
    const workers = (one: Pc) =>
      new Set(
        one
          .getTransceivers()
          .flatMap(({ sender, receiver }) => [
            web.transformOf(sender)?.worker,
            web.transformOf(receiver)?.worker,
          ]),
      );
    expect(workers(pc)).toEqual(new Set([first.worker()]));
    const next = web.connect();
    next.addTransceiver('video');
    expect(workers(next)).toEqual(new Set([second.worker()]));
    release();
    const again = web.connect();
    again.addTransceiver('video');
    expect(workers(again)).toEqual(new Set([first.worker()]));
    expect(workers(next)).toEqual(new Set([second.worker()]));
  });

  it('снятие заявки прежним не отбирает её у нового', () => {
    const first = bench();
    const second = another();
    second.cipher.install();
    first.uninstall();
    const { sender } = first.web.connect().addTransceiver('video');
    expect(first.web.transformOf(sender)).toMatchObject({ worker: second.worker() });
  });

  it('чужой конец не привязать: он не тронут, событие — InvalidAccessError, одно', () => {
    const first = bench();
    const { web } = first;
    const pc = web.connect();
    const one = pc.addTransceiver(web.track('video'));
    // Этого конца не видел ещё никто: его нашёл бы только опрос соединений.
    const late = pc.sneak('audio');
    const second = another();
    second.cipher.install();
    for (let i = 0; i < 2; i++) {
      second.cipher.bindSender(one.sender, KIND.camera);
      second.cipher.bindReceiver(receiver(late.receiver), 'a', KIND.microphone, 'user', 's');
    }
    expect(second.breaches).toMatchObject([
      { type: 'uncovered', role: 'send', media: 'video', error: 'InvalidAccessError' },
      { type: 'uncovered', role: 'receive', media: 'audio', error: 'InvalidAccessError' },
    ]);
    expect(second.worker().of('bind-sender')).toEqual([]);
    expect(second.worker().of('bind-receiver')).toEqual([]);
    expect(web.replaced(one.sender)).toEqual([]);
    expect(late.receiver.track!.enabled).toBe(true);
    first.cipher.bindSender(one.sender, KIND.camera);
    expect(first.worker().of('bind-sender')).toHaveLength(1);
    expect(first.breaches).toEqual([]);
  });
});

describe('хозяина больше нет', () => {
  it('согласование отклонено, преобразования на месте, и снять их нельзя', async () => {
    const { web, cipher } = bench();
    const pc = web.connect();
    const { sender, receiver } = pc.addTransceiver('video');
    cipher.dispose();
    another().cipher.install();
    await refusedBy(web, pc);
    for (const end of [sender, receiver]) {
      const ours = web.transformOf(end);
      loose(end).transform = null;
      expect(ours).toBeTruthy();
      expect(web.transformOf(end)).toBe(ours);
      expect(() => loose(end).createEncodedStreams()).toThrow(
        expect.objectContaining({ name: 'InvalidStateError' }),
      );
    }
    expect(cipher.foreignTransforms).toBe(0);
  });

  it('концы открытых соединений остановлены раньше воркера; закрытого — не тронуты', async () => {
    const steps: string[] = [];
    class Witness extends FakeWorker {
      override terminate() {
        super.terminate();
        steps.push('terminate');
      }
    }
    const { web, cipher, breaches } = bench({}, {}, () => new Witness());
    const pc = web.connect();
    const track = web.track('video');
    const one = pc.addTransceiver(track);
    const replace = one.sender.replaceTrack.bind(one.sender);
    one.sender.replaceTrack = (value) => {
      steps.push('replaceTrack');
      return replace(value);
    };
    const gone = web.connect();
    const camera = web.track('video');
    const two = gone.addTransceiver(camera);
    gone.close();
    cipher.dispose();
    await advance(0);
    expect(steps).toEqual(['replaceTrack', 'terminate']);
    expect(web.replaced(one.sender)).toEqual([null]);
    expect(one.receiver.track.enabled).toBe(false);
    expect(track.enabled).toBe(true);
    expect(web.replaced(two.sender)).toEqual([]);
    expect(two.receiver.track.enabled).toBe(true);
    expect(camera.enabled).toBe(true);
    expect(breaches).toEqual([]);
  });

  it('описание, которое применялось в этот миг: его приёмники выключены', async () => {
    const { web, cipher } = bench();
    const pc = web.connect();
    pc.addTransceiver('video');
    cipher.dispose();
    const late = pc.sneak('audio');
    pc.give(late, 's');
    expect(late.receiver.track!.enabled).toBe(false);
    expect(web.transformOf(late.receiver)).toBeNull();
  });

  it('живой экземпляр не получит и его конец: остановлен, uncovered один раз', () => {
    const first = bench();
    const { web } = first;
    const { sender, receiver } = web.connect().addTransceiver('video');
    first.cipher.dispose();
    const second = another();
    second.cipher.install();
    for (let i = 0; i < 2; i++) {
      second.cipher.bindSender(sender, KIND.camera);
      second.cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    }
    expect(second.breaches).toMatchObject([
      { type: 'uncovered', role: 'send', error: 'NotFoundError' },
      { type: 'uncovered', role: 'receive', error: 'NotFoundError' },
    ]);
    expect(second.worker().of('bind-sender')).toEqual([]);
    expect(second.worker().of('bind-receiver')).toEqual([]);
    expect(web.replaced(sender)).toEqual([null, null]);
  });

  it('экземпляр ничего не делает и ничего не хранит', async () => {
    const { web, cipher, worker, log, breaches } = bench();
    const { sender, receiver } = web.connect().addTransceiver('video');
    cipher.dispose();
    const posted = worker().posted.length;
    const stored = JSON.stringify(cipher, (_, value: unknown) =>
      value instanceof Map ? [...value] : value instanceof Set ? [...value] : value,
    );
    expect(cipher.setSendKey(1, material(1))).toBe('off');
    cipher.expireSendKeys(1, 5);
    cipher.requestKeyFrame();
    cipher.addReceiveKey('a', 1, material(1));
    cipher.silenceReceiveKey('a', 1, true);
    cipher.setReceiveKeyTimes('a', 1, { silentAt: 1, dropAt: 2 });
    cipher.removeReceiveKey('a', 1);
    cipher.forget('a');
    cipher.bindSender(sender, KIND.camera);
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    cipher.unbindReceiver(receiver, 's');
    cipher.setHold(5);
    cipher.setHold(5, receiver);
    cipher.releaseHold(receiver);
    cipher.install()();
    await expect(cipher.stats()).rejects.toThrow();
    expect(
      JSON.stringify(cipher, (_, value: unknown) =>
        value instanceof Map ? [...value] : value instanceof Set ? [...value] : value,
      ),
    ).toBe(stored);
    expect(worker().posted).toHaveLength(posted);
    expect([log, breaches]).toEqual([[], []]);
    expect(() => web.connect().addTransceiver('video')).toThrow();
    expect(web.state.made).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('конец, за который слой не отвечает', () => {
  it('при привязке остановлен; событие одно на конец', async () => {
    const { web, cipher, breaches, worker } = bench();
    const stray = web.unseen().sneak('video');
    const track = web.track('video');
    stray.sender.track = track as never;
    for (let i = 0; i < 2; i++) {
      cipher.bindSender(sender(stray.sender), KIND.screen);
      cipher.bindReceiver(receiver(stray.receiver), 'a', KIND.camera, 'user', 's');
    }
    expect(web.replaced(stray.sender)).toEqual([null]);
    expect(stray.receiver.track!.enabled).toBe(false);
    expect(track.enabled).toBe(true);
    expect(breaches).toMatchObject([
      { type: 'uncovered', role: 'send', media: 'video', error: 'NotFoundError' },
      { type: 'uncovered', role: 'receive', media: 'video', error: 'NotFoundError' },
    ]);
    expect(worker().of('bind-sender')).toEqual([]);
    expect(worker().of('bind-receiver')).toEqual([]);
  });

  it('секция, по которой нам не отправляют, события не даёт — и покрыта вместе с описанием', async () => {
    const { web, breaches } = bench();
    const pc = web.connect();
    await pc.setRemoteDescription({ type: 'offer', sdp: '~video' });
    const [one] = pc.getTransceivers();
    expect(web.transformOf(one!.sender)).toBeTruthy();
    expect(web.transformOf(one!.receiver)).toBeTruthy();
    expect(breaches).toEqual([]);
  });

  it('соединения больше нет — останавливать нечего, и события нет', async () => {
    const { web, cipher, uninstall } = bench();
    const pc = web.connect();
    const one = pc.addTransceiver(web.track('video'));
    uninstall();
    pc.close();
    cipher.dispose();
    const next = another();
    next.cipher.bindSender(sender(one.sender), KIND.camera);
    next.cipher.bindReceiver(receiver(one.receiver), 'a', KIND.camera, 'user', 's');
    await advance(1000);
    expect(next.breaches).toEqual([]);
    expect(one.receiver.track.enabled).toBe(true);
  });

  it('выключенный дважды включается один раз — и таким, каким его хотела страница', () => {
    const { web } = bench();
    const pc = web.connect();
    for (const wish of [true, false]) {
      const one = receiver(pc.sneak('audio').receiver);
      one.track.enabled = wish;
      for (let i = 0; i < 2; i++) stop(one, 'receive', pc);
      expect(one.track.enabled).toBe(false);
      resume(one);
      expect(one.track.enabled).toBe(wish);
    }
  });

  it('преобразование не встало — конец тоже остановлен, даже там, где он молчит сам', () => {
    const { web } = bench();
    web.state.failTransform = true;
    const one = web.connect().addTransceiver(web.track('video'));
    expect(web.replaced(one.sender)).toEqual([null]);
    expect(one.receiver.track.enabled).toBe(false);
  });

  it('остановленное остаётся остановленным: дорожку не вернуть, приёмник снаружи не включить', async () => {
    const { web, cipher } = bench();
    const stray = web.unseen().sneak('video');
    cipher.bindSender(sender(stray.sender), KIND.camera);
    cipher.bindReceiver(receiver(stray.receiver), 'a', KIND.camera, 'user', 's');
    await expect(stray.sender.replaceTrack(web.track('video'))).rejects.toMatchObject({
      name: 'InvalidStateError',
    });
    await stray.sender.replaceTrack(null);
    expect(web.replaced(stray.sender)).toEqual([null, null]);
    stray.receiver.track!.enabled = true;
    expect(stray.receiver.track!.enabled).toBe(false);
    const honest = web.connect().addTransceiver('video').sender;
    const track = web.track('video');
    await honest.replaceTrack(track);
    expect(web.replaced(honest)).toEqual([track]);
  });

  it('прежнее API на покрытом конце отвечает отказом и при живом хозяине', () => {
    for (const api of ['script', 'streams'] as const) {
      const { web } = bench({ api });
      const { receiver } = web.connect().addTransceiver('video');
      expect(() => loose(receiver).createEncodedStreams()).toThrow(
        expect.objectContaining({
          name: 'InvalidStateError',
          message: expect.stringMatching(/^e2ee/) as string,
        }),
      );
    }
  });
});

describe('сброс памяти страницы', () => {
  /** Имя файла — с `/` на любой системе: обход каталога отдаёт его с разделителем той, на которой идёт. */
  const slashed = (name: string) => name.replaceAll('\\', '/');
  const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
    .map(slashed)
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => ({ name, text: readFileSync(join(ROOT, name), 'utf8') }));
  const isTest = (name: string) => /\.test\.tsx?$|(^|\/)testing(-\w+)?\.ts$/.test(name);

  it('имена файлов — в одном виде, каким бы ни был разделитель системы', () => {
    expect(slashed('e2ee\\media\\testing-host.ts')).toBe('e2ee/media/testing-host.ts');
    expect(slashed('e2ee/media/guard.ts')).toBe('e2ee/media/guard.ts');
    expect(files.map(({ name }) => name).filter((name) => name.includes('\\'))).toEqual([]);
  });

  it('им пользуются только тесты', () => {
    const users = files.filter(({ text }) => /\breset(Guard|Marks)\b/.test(text)).map(({ name }) => name);
    expect(users).toContain('e2ee/media/guard.ts');
    expect(users.filter((name) => !isTest(name) && !/^e2ee\/media\/(guard|marks)\.ts$/.test(name))).toEqual(
      [],
    );
  });

  it('а подставного движка, который его зовёт, не ввозит ни один файл продукта', () => {
    const imports = /\/testing-(rtc|host)'/;
    const inside = files.filter(({ name }) => !isTest(name));
    expect(inside.filter(({ text }) => imports.test(text)).map(({ name }) => name)).toEqual([]);
  });
});

describe('H.264 без нарезки на пакеты не согласуется', () => {
  const line = (sdp: string) => sdp.split('\r\n').find((one) => one.startsWith('m=video'));
  const SDP = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 97 96',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 H264/90000',
    'a=fmtp:97 packetization-mode=0',
    '',
  ].join('\r\n');
  class Description {
    readonly type: string;
    readonly sdp: string;
    constructor({ type, sdp }: { type: string; sdp: string }) {
      this.type = type;
      this.sdp = sdp;
    }
  }

  it('в чужом описании его уже нет, а вызов — той же формы; описание вызывающего не тронуто', async () => {
    vi.stubGlobal('RTCSessionDescription', Description);
    const { web } = bench();
    const pc = web.connect();
    const legacy = pc as unknown as { setRemoteDescription(...args: unknown[]): Promise<void> };
    const init = { type: 'offer', sdp: SDP } as const;
    const object = new Description(init);
    const callbacks = [() => {}, () => {}];
    await pc.setRemoteDescription(init);
    await pc.setRemoteDescription(object as RTCSessionDescriptionInit);
    await legacy.setRemoteDescription(init, ...callbacks);
    for (const [given] of web.state.remote as [{ type: string; sdp: string }][]) {
      expect(given.type).toBe('offer');
      expect(line(given.sdp)).toBe('m=video 9 UDP/TLS/RTP/SAVPF 96');
    }
    expect(web.state.remote.map(([given]) => given instanceof Description)).toEqual([false, true, false]);
    expect(web.state.remote[2]!.slice(1)).toEqual(callbacks);
    expect([init.sdp, object.sdp]).toEqual([SDP, SDP]);
  });

  it('убирать нечего — движку уходит тот же самый объект', async () => {
    const { web } = bench();
    const pc = web.connect();
    const clean = { type: 'answer', sdp: 'v=0\r\n' } as const;
    await pc.setRemoteDescription(clean);
    expect(web.state.remote[0]![0]).toBe(clean);
  });

  it.each([[undefined], [null], [{ type: 'rollback' }], ['v=0']])(
    '%j вместо описания — забота движка',
    async (odd) => {
      const { web } = bench();
      const pc = web.connect() as unknown as { setRemoteDescription(odd: unknown): Promise<void> };
      await pc.setRemoteDescription(odd);
      expect(web.state.remote).toEqual([[odd]]);
    },
  );

  it('своё описание — как есть, а чужое соединение слоя не касается', async () => {
    const { web, uninstall } = bench();
    const pc = web.connect();
    const local = vi.spyOn(pc as never, 'setLocalDescription' as never);
    await pc.setLocalDescription({ type: 'offer', sdp: SDP });
    expect(local).toHaveBeenCalledWith({ type: 'offer', sdp: SDP });
    uninstall();
    const other = web.connect();
    const init = { type: 'offer', sdp: SDP } as const;
    await other.setRemoteDescription(init);
    expect(web.state.remote.at(-1)![0]).toBe(init);
  });
});

/**
 * Описания правит и страница: подсказка начальной скорости — только в секции отправки (`media/start-hint.ts`, Р-206).
 * Охрана снаружи, правка под ней, у самого браузера, — в каком бы порядке их ни ставили.
 */
describe('правка описания стоит под охраной', () => {
  const HINT = ';x-google-start-bitrate=864';
  const offer = (rest: string) =>
    [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 98',
      'a=recvonly',
      `a=fmtp:98 profile-id=0${rest}`,
      'm=video 9 UDP/TLS/RTP/SAVPF 98',
      'a=sendonly',
      `a=fmtp:98 profile-id=0${HINT}`,
      '',
    ].join('\r\n');
  /**
   * Страница, на которой стоят оба; `native` — что и когда дошло до браузера. Она каждый раз новая, вместе с модулями:
   * после отказа браузера правка молчит до перезагрузки.
   */
  const both = async (first: 'правка' | 'охрана', refuses: (sdp?: string) => boolean = () => false) => {
    vi.resetModules();
    const { CHECKED_SDK, installStartHint } = await import('../../media/start-hint');
    const { another } = await import('./testing-host');
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/153.0.0.0 Safari/537.36' });
    const web = fakeRtc();
    const native: { sdp?: string; covered: boolean }[] = [];
    for (const name of ['setLocalDescription', 'setRemoteDescription'] as const) {
      const real = web.Connection.prototype[name] as (...args: unknown[]) => Promise<void>;
      web.Connection.prototype[name] = async function (this: Pc, ...args: unknown[]) {
        const ends = this.getTransceivers().flatMap((one) => [one.sender, one.receiver]);
        native.push({
          sdp: (args[0] as { sdp?: string } | undefined)?.sdp,
          covered: ends.every((end) => web.transformOf(end)),
        });
        if (refuses(native.at(-1)!.sdp)) throw new DOMException('refused', 'InvalidAccessError');
        return real.apply(this, args);
      } as never;
    }
    const hint = () => expect(installStartHint(CHECKED_SDK)).toBe(true);
    if (first === 'правка') hint();
    const one = another();
    const uninstall = one.cipher.install();
    onTestFinished(() => one.cipher.dispose());
    if (first === 'охрана') hint();
    return { web, native, uninstall, ...one };
  };

  describe.each(['правка', 'охрана'] as const)('первой пришла %s', (first) => {
    it('до браузера доходит правленое, и каждый конец к этому мигу покрыт', async () => {
      const { web, native } = await both(first);
      const pc = web.connect();
      pc.addTransceiver(web.track('video'));
      pc.addTransceiver('video');
      pc.sneak('audio');
      await pc.setLocalDescription({ type: 'offer', sdp: offer(HINT) });
      await pc.setLocalDescription();
      expect(native).toEqual([
        { sdp: offer(''), covered: true },
        { sdp: undefined, covered: true },
      ]);
    });

    it('чужое описание правят обе: и H.264 без нарезки, и подсказка', async () => {
      const { web, native } = await both(first);
      const answer = (payloads: string, one: string, hint: string) =>
        `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF ${payloads}\r\na=sendonly\r\na=rtpmap:96 VP8/90000\r\n${one}a=fmtp:96 a=1${hint}\r\n`;
      const single = 'a=rtpmap:97 H264/90000\r\na=fmtp:97 packetization-mode=0\r\n';
      await web.connect().setRemoteDescription({ type: 'answer', sdp: answer('97 96', single, HINT) });
      expect(native.map(({ sdp }) => sdp)).toEqual([answer('96', '', '')]);
    });

    it('охрана отказала — до правки не дошло и описание не прочитано', async () => {
      const { web, native, cipher } = await both(first);
      const pc = web.connect();
      cipher.dispose();
      const read = vi.fn(() => offer(HINT));
      const description = Object.defineProperty({ type: 'offer' }, 'sdp', { get: read });
      await expect(pc.setLocalDescription(description as never)).rejects.toThrow('not covered');
      expect([native.length, read.mock.calls.length]).toEqual([0, 0]);
    });

    it('браузер отказал правленому — второй раз уходит описание охраны, а не сырое, и концы покрыты', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { web, native } = await both(first, (sdp) => !sdp!.includes(HINT));
      const answer = (payloads: string, one: string) =>
        `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF ${payloads}\r\na=sendonly\r\na=rtpmap:96 VP8/90000\r\n${one}a=fmtp:96 a=1${HINT}\r\n`;
      const single = 'a=rtpmap:97 H264/90000\r\na=fmtp:97 packetization-mode=0\r\n';
      const pc = web.connect();
      pc.addTransceiver('video');
      await pc.setRemoteDescription({ type: 'answer', sdp: answer('97 96', single) });
      expect(native).toEqual([
        { sdp: answer('96', '').replace(HINT, ''), covered: true },
        { sdp: answer('96', ''), covered: true },
      ]);
    });

    it('правка не справилась — концы покрыты так же, а описание ушло, каким пришло', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { web, native } = await both(first);
      const pc = web.connect();
      pc.addTransceiver('video');
      const odd = offer(HINT).replace('a=recvonly\r\n', '');
      await pc.setLocalDescription({ type: 'offer', sdp: odd });
      expect(native).toEqual([{ sdp: odd, covered: true }]);
    });
  });
});
