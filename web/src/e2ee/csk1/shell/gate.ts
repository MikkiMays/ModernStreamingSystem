import type { Env, MediaPort, PostResult, SessionOptions, Transport } from './ports';

type Ports = Pick<SessionOptions, 'transport' | 'media' | 'env'>;

/**
 * Порты сеанса, пока он жив.
 *
 * Порт — чужой код, и сеанс может кончиться прямо внутри его вызова. Поэтому каждый вызов проходит здесь: до него — жив
 * ли сеанс, после него — жив ли ещё. Кончился — исключение: оно обрывает всё, что стояло за вызовом, — следующий порт,
 * таймер, подписку, — и глушит его очередь, сбоем оно не считается. Взятое последним вызовом тут же возвращено: таймер и
 * подписка сняты, случайные байты затёрты.
 *
 * Часы и отправка исключения не знают: после конца время стоит, а ответ на команду — `lost`. Обещание, данное портом, —
 * блокировка, карточки — дожидается тот, кто просил: он и смотрит, жив ли сеанс.
 */
export class Gate implements Ports {
  private shut = false;
  private last = 0;

  constructor(
    private readonly ports: Ports,
    /** Что ответило ядро; незнакомый ответ — всё равно что никакого. */
    private readonly result: (answer: unknown) => PostResult,
  ) {}

  /** Конец: с этого мига порты не зовутся. */
  close(): void {
    this.shut = true;
  }

  readonly transport: Transport = {
    // Порт, вопреки договору бросивший или отклонивший обещание, — тоже «ответа не будет».
    post: (command) =>
      this.shut
        ? Promise.resolve('lost')
        : this.asked(() => this.ports.transport.post(command)).then(this.result, () => 'lost'),
    readCards: (members) => {
      this.alive();
      return this.asked(() => this.ports.transport.readCards(members));
    },
    readSnapshot: () => this.call(() => this.ports.transport.readSnapshot()),
    subscribe: (listener) => this.taken(() => this.ports.transport.subscribe(listener)),
  };

  readonly media: MediaPort = {
    setSendKey: (...args) => this.call(() => this.ports.media.setSendKey(...args)),
    expireSendKeys: (...args) => this.call(() => this.ports.media.expireSendKeys(...args)),
    requestKeyFrame: () => this.call(() => this.ports.media.requestKeyFrame()),
    setPublish: (allowed) => this.call(() => this.ports.media.setPublish(allowed)),
    addReceiveKey: (...args) => this.call(() => this.ports.media.addReceiveKey(...args)),
    setReceiveKeyTimes: (...args) => this.call(() => this.ports.media.setReceiveKeyTimes(...args)),
    removeReceiveKey: (...args) => this.call(() => this.ports.media.removeReceiveKey(...args)),
    forget: (member) => this.call(() => this.ports.media.forget(member)),
    subscribe: (listener) => this.taken(() => this.ports.media.subscribe(listener)),
  };

  readonly env: Env = {
    now: () => (this.shut ? this.last : (this.last = this.ports.env.now())),
    random: (length) => {
      this.alive();
      const drawn = this.ports.env.random(length);
      if (this.shut) drawn.fill(0);
      this.alive();
      return drawn;
    },
    timer: (at, fire) => this.taken(() => this.ports.env.timer(at, fire)),
    lock: (name) => {
      this.alive();
      return this.ports.env.lock(name);
    },
  };

  private alive(): void {
    if (this.shut) throw new Error('csk1 shell: the session is over');
  }

  private call<T>(port: () => T): T {
    this.alive();
    const answer = port();
    this.alive();
    return answer;
  }

  /** Вызов, который ждёт ответа: бросил порт сразу или отклонил обещание — одно и то же. Ответ — без промедления. */
  private asked<T>(port: () => Promise<T>): Promise<T> {
    try {
      return Promise.resolve(port());
    } catch (error) {
      return Promise.reject(error as Error);
    }
  }

  /** Вызов, который берёт: вернуть взятое, если держать его уже некому. */
  private taken(port: () => () => void): () => void {
    this.alive();
    const giveBack = port();
    try {
      if (this.shut) giveBack();
    } finally {
      this.alive();
    }
    return giveBack;
  }
}
